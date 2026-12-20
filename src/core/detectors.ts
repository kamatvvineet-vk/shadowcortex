// Failure-pattern detectors. Input is the event log only; nothing here knows how the log was produced.
import {type Agent, type AgentId, type AnomalyEvent, type SwarmEvent, agentLabel, isModel, isReadOnlyTool, pairKey} from './events.ts';

export interface DetectorOptions {
  /** Minimum size of a spawn-but-never-report chain to flag as runaway. */
  runawaySize?: number;
  /** Seizure: this many messages between one pair inside seizureWindow ms. */
  seizureMsgs?: number;
  seizureWindow?: number;
  /** Stalled: silent this long after receiving work, and never retired. */
  stallMs?: number;
  /** Retry loop: the same failing call (same sig) repeated this many times. */
  retryErrors?: number;
}

export function childrenOf(agents: Agent[]): AgentId[][] {
  const kids: AgentId[][] = Array.from({length: agents.length}, () => []);
  for (const a of agents) if (a.parent >= 0) kids[a.parent].push(a.id);
  return kids;
}

export function detect(agents: Agent[], events: SwarmEvent[], endT: number, opts: DetectorOptions = {}): AnomalyEvent[] {
  const {runawaySize = 12, seizureMsgs = 12, seizureWindow = 3000, stallMs = 12000, retryErrors = 3} = opts;
  const N = agents.length, out: AnomalyEvent[] = [], lbl = (i: AgentId) => agentLabel(agents[i]);
  const kids = childrenOf(agents);
  const subtree = (r: AgentId) => { const res: AgentId[] = [], st = [r]; while (st.length) { const x = st.pop()!; res.push(x); for (const k of kids[x]) st.push(k); } return res; };

  // 1) runaway spawning: a connected chain of agents that spawn but have never produced output
  // 2) seizure: one pair exchanging many messages in a short window without anyone else involved
  const productive = new Uint8Array(N), spawner = new Uint8Array(N), seenKids: AgentId[][] = Array.from({length: N}, () => []);
  const flaggedTop = new Set<AgentId>(), inRunaway = new Uint8Array(N), pairTimes = new Map<number, number[]>(), pairFired = new Set<number>();
  for (const e of events) {
    if (e.k === 'msg') {
      if (e.kind !== 'delegate') productive[e.a] = 1;
      const key = pairKey(e.a, e.b); let arr = pairTimes.get(key); if (!arr) pairTimes.set(key, arr = []);
      arr.push(e.t); while (e.t - arr[0] > seizureWindow) arr.shift();
      if (arr.length >= seizureMsgs && !pairFired.has(key)) {
        pairFired.add(key);
        out.push({t: e.t + 200, k: 'anom', type: 'seizure', focus: e.a, nodes: [e.a, e.b],
          text: `${lbl(e.a)} ↔ ${lbl(e.b)} fired ${arr.length} messages in ${seizureWindow / 1000}s without converging`});
      }
    } else if (e.k === 'spawn') {
      spawner[e.a] = 1; seenKids[e.a].push(e.b);
      if (productive[e.a]) continue;
      let top = e.a;
      while (agents[top].parent >= 0 && spawner[agents[top].parent] && !productive[agents[top].parent]) top = agents[top].parent;
      if (flaggedTop.has(top)) continue;
      let size = 0; const st = [top];
      while (st.length) { const x = st.pop()!; if (spawner[x] && !productive[x]) { size++; for (const k of seenKids[x]) st.push(k); } }
      if (size >= runawaySize) {
        flaggedTop.add(top); const nodes = subtree(top); nodes.forEach(n => inRunaway[n] = 1);
        out.push({t: e.t + 200, k: 'anom', type: 'runaway', focus: top, nodes,
          text: `${lbl(top)} grew a chain of ${size} agents that spawn but never report`});
      }
    }
  }
  // 3) stalled: a leaf that received work, then went silent and never retired
  const lastAct = new Float64Array(N).fill(-1), gotWork = new Uint8Array(N), retired = new Uint8Array(N);
  for (const e of events) {
    if (e.k === 'msg') { lastAct[e.a] = e.t; if (e.kind === 'delegate') { gotWork[e.b] = 1; lastAct[e.b] = Math.max(lastAct[e.b], e.t); } }
    else if (e.k === 'read') lastAct[e.a] = e.t;
    else if (e.k === 'retire') retired[e.a] = 1;
  }
  for (let i = 0; i < N; i++)
    if (!kids[i].length && gotWork[i] && !retired[i] && !inRunaway[i] && lastAct[i] + stallMs <= endT)
      out.push({t: lastAct[i] + stallMs, k: 'anom', type: 'stalled', focus: i, nodes: [i],
        text: `${lbl(i)} received work, went silent and never reported`});
  // 4) duplicate work: the same task taken by two different agents (only possible without an arbiter)
  const taken = new Map<number, AgentId>();
  for (const e of events) if (e.k === 'msg' && e.kind === 'take' && e.task != null) {
    const prev = taken.get(e.task);
    if (prev == null) taken.set(e.task, e.a);
    else if (prev !== e.a) out.push({t: e.t + 200, k: 'anom', type: 'duplicate', focus: e.a, nodes: [prev, e.a],
      text: `task #${e.task} taken by both ${lbl(prev)} and ${lbl(e.a)}. Nobody arbitrates, so the work is done twice`});
  }
  // 5) retry loop: the same call (same fingerprint) failing again and again with nothing changed in between; a
  //    slow-motion seizure. When the agent changes something (writes a file, delegates, calls a tool that isn't a
  //    pure lookup) its streaks end and can fire again later: "fail, fix, re-run the same test" is normal work.
  const errs = new Map<string, number>(), loopFired = new Set<string>(), byAgent = new Map<AgentId, Set<string>>();
  for (const e of events) {
    if (e.k !== 'msg') continue;
    const mine = byAgent.get(e.a);
    const to = agents[e.b];
    const changes = e.kind === 'write' || e.kind === 'delegate' || (e.kind === 'call' && !isModel(to) && !isReadOnlyTool(to?.name ?? ''));
    if (mine && changes) // re-running the failing call itself keeps its own streak
      for (const k of [...mine]) if (!(e.kind === 'call' && e.sig && k.endsWith('|' + e.sig))) { errs.delete(k); loopFired.delete(k); mine.delete(k); }
    if (!e.sig) continue;
    const key = e.a + '|' + e.b + '|' + e.sig;
    if (e.kind !== 'error') { errs.delete(key); continue; }
    let set = byAgent.get(e.b); if (!set) byAgent.set(e.b, set = new Set()); set.add(key);
    const n = (errs.get(key) || 0) + 1; errs.set(key, n);
    if (n >= retryErrors && !loopFired.has(key)) {
      loopFired.add(key);
      out.push({t: e.t + 200, k: 'anom', type: 'seizure', focus: e.b, nodes: [e.b, e.a],
        text: `${lbl(e.b)} retried the same failing ${lbl(e.a)} call ${n} times without changing anything`});
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
