// Loaded trace + analysis (immutable per load) and the replay state (a fold over the timeline up to time t).
import {analyze, isActor, pairKey, type AgentId, type Analysis, type AnomalyEvent, type HabitInstance, type MsgEvent, type ReadEvent, type Trace} from '../core/index.ts';
import {ANOM} from './util.ts';

export const PULSE = 650;   // ms an impulse takes to travel a synapse
export const TAU = 7000;    // synapse weight decay
const ACT_TAU = 1500;       // node activity decay
/** Long-term potentiation: how long a pathway stays strong without use. Repeated use strengthens it ("myelin"). */
export const LTP_TAU = 300_000;
/** Impulses stay in `recent` a little past arrival so the landing can flash. */
export const LAND = 0.5;

export interface Model extends Trace, Analysis {
  inMsg: number[][];   // timeline indices of messages received, per agent (time-ordered)
  outMsg: number[][];  // ... sent
  instByAgent: Map<AgentId, HabitInstance[]>;
  nAgents: number;     // actors only (not files, tools, boards, the user)
  actor: Uint8Array;   // 1 = agent, 0 = passive node
  peakT: number;       // moment with the most live agents
}

export function buildModel(trace: Trace, fuzz: number): Model {
  const m = {...trace, ...analyze(trace, {fuzz})} as Model;
  const N = m.agents.length;
  m.inMsg = Array.from({length: N}, () => []); m.outMsg = Array.from({length: N}, () => []);
  m.timeline.forEach((e, i) => { if (e.k === 'msg') { m.inMsg[e.b].push(i); m.outMsg[e.a].push(i); } });
  indexHabits(m);
  m.actor = Uint8Array.from(m.agents, a => isActor(a) ? 1 : 0);
  m.nAgents = m.actor.reduce((s, x) => s + x, 0);
  let alive = 0, peak = 0; m.peakT = 0;
  for (const e of m.events) {
    if (e.k === 'spawn' || (e.k === 'join' && isActor(m.agents[e.a]))) alive++; else if (e.k === 'retire') alive--;
    if (alive > peak) { peak = alive; m.peakT = e.t; }
  }
  return m;
}

/** Re-run the analyzers (e.g. after switching exact/similar habit matching). The timeline order is unchanged. */
export function reanalyze(m: Model, fuzz: number): void {
  Object.assign(m, analyze(m, {fuzz}));
  indexHabits(m);
}
function indexHabits(m: Model) {
  m.instByAgent = new Map();
  for (const h of m.habits) for (const inst of h.insts) for (const id of [inst.P, ...inst.members]) {
    let arr = m.instByAgent.get(id); if (!arr) m.instByAgent.set(id, arr = []); arr.push(inst);
  }
}

/** w = short-term weight (decayed tokens, TAU); ltp = long-term strength (decayed use count, LTP_TAU). */
export interface Edge { a: AgentId; b: AgentId; w: number; tl: number; n: number; ltp: number }
export interface ResourceUse { name: string; readers: Set<AgentId>; tok: number; n: number }

export interface ReplayHooks {
  onBorn(id: AgentId, parent: AgentId): void;
  onAnomaly(a: AnomalyEvent): void;
}

/** Everything known at time t. Seeking backwards rebuilds from zero; forward seeks apply only new events. */
export class Replay {
  idx = 0; t = 0; quiet = false;
  born: Uint8Array; retired: Uint8Array; anom: Uint8Array; why: (AnomalyEvent | undefined)[] = [];
  act: Float32Array; actT: Float32Array; sent: Uint32Array; recv: Uint32Array; tok: Float64Array;
  deg: Uint16Array; traffic: Uint32Array;
  /** For passive nodes (files, tools, user): the first agent that used them. Keeps them near their user in the layout. */
  home: Int32Array;
  edges = new Map<number, Edge>(); recent: MsgEvent[] = []; spawns: {t: number; b: AgentId}[] = [];
  res = new Map<string, ResourceUse>(); anoms: AnomalyEvent[] = [];
  /** Burst anomalies (seizures, retry loops) calm down this long after they fire unless they recur. */
  readonly calmAfter: number;
  private hot: {n: AgentId; until: number}[] = [];
  totalTok = 0; nBorn = 0; nRetired = 0; maxDeg = 1; nMsg = 0; hub = -1;

  readonly m: Model; readonly hooks: ReplayHooks;

  constructor(m: Model, hooks: ReplayHooks) {
    this.m = m; this.hooks = hooks;
    const N = m.agents.length;
    this.born = new Uint8Array(N); this.retired = new Uint8Array(N); this.anom = new Uint8Array(N);
    this.act = new Float32Array(N); this.actT = new Float32Array(N); this.sent = new Uint32Array(N); this.recv = new Uint32Array(N);
    this.tok = new Float64Array(N); this.deg = new Uint16Array(N); this.traffic = new Uint32Array(N);
    this.home = new Int32Array(N).fill(-1);
    this.calmAfter = 2 * (m.detect?.seizureWindow ?? 3000);
  }
  private bump(i: AgentId, t: number) { this.act[i] = this.act[i] * Math.exp(-(t - this.actT[i]) / ACT_TAU) + 1; this.actT[i] = t; }
  activity(i: AgentId, now: number) { return this.act[i] * Math.exp(-(now - this.actT[i]) / ACT_TAU); }
  edgeWeight(e: Edge, now: number) { return e.w * Math.exp(-(now - e.tl) / TAU); }
  edgeStrength(e: Edge, now: number) { return e.ltp * Math.exp(-(now - e.tl) / LTP_TAU); }

  private apply(e: Model['timeline'][number]) {
    switch (e.k) {
      case 'join': this.born[e.a] = 1; if (isActor(this.m.agents[e.a])) this.nBorn++; this.hooks.onBorn(e.a, -1); this.spawns.push({t: e.t, b: e.a}); break;
      case 'spawn': this.born[e.b] = 1; this.nBorn++; this.hooks.onBorn(e.b, e.a); this.spawns.push(e); this.bump(e.a, e.t); break;
      case 'msg': {
        this.sent[e.a]++; this.recv[e.b]++; this.tok[e.a] += e.tok; this.totalTok += e.tok;
        const k = pairKey(e.a, e.b); let ed = this.edges.get(k);
        if (!ed) {
          this.edges.set(k, ed = {a: Math.min(e.a, e.b), b: Math.max(e.a, e.b), w: 0, tl: e.t, n: 0, ltp: 0});
          this.deg[e.a]++; this.deg[e.b]++; this.maxDeg = Math.max(this.maxDeg, this.deg[e.a], this.deg[e.b]);
        }
        this.nMsg++;
        const act = this.m.actor;
        if (!act[e.a] && act[e.b] && this.home[e.a] < 0) this.home[e.a] = e.b;
        if (!act[e.b] && act[e.a] && this.home[e.b] < 0) this.home[e.b] = e.a;
        for (const x of [e.a, e.b]) { this.traffic[x]++; if (this.hub < 0 || this.traffic[x] > this.traffic[this.hub]) this.hub = x; }
        ed.w = ed.w * Math.exp(-(e.t - ed.tl) / TAU) + e.tok; ed.ltp = ed.ltp * Math.exp(-(e.t - ed.tl) / LTP_TAU) + 1; ed.tl = e.t; ed.n++;
        this.bump(e.a, e.t); this.bump(e.b, e.t); this.recent.push(e); break;
      }
      case 'read': this.read(e); break;
      case 'retire': this.retired[e.a] = 1; this.nRetired++; break;
      case 'anom':
        for (const n of e.nodes) if (!this.anom[n] || ANOM[e.type] < this.anom[n]) { this.anom[n] = ANOM[e.type]; this.why[n] = e; }
        this.anoms.push(e);
        if (e.type === 'seizure') for (const n of e.nodes) this.hot.push({n, until: e.t + this.calmAfter});
        if (!this.quiet) this.hooks.onAnomaly(e);
        break;
    }
  }
  private read(e: ReadEvent) {
    this.tok[e.a] += e.tok; this.totalTok += e.tok; this.bump(e.a, e.t);
    let r = this.res.get(e.res); if (!r) this.res.set(e.res, r = {name: e.res, readers: new Set(), tok: 0, n: 0});
    r.readers.add(e.a); r.tok += e.tok; r.n++;
  }
  /** Expired bursts no longer mark their nodes; any other anomaly a node is still in takes over. */
  private calm(t: number) {
    const done = new Set(this.hot.filter(h => h.until <= t).map(h => h.n));
    this.hot = this.hot.filter(h => h.until > t);
    for (const n of done) {
      if (this.hot.some(h => h.n === n)) continue; // a later burst still holds it
      this.anom[n] = 0; this.why[n] = undefined;
      for (const a of this.anoms) if (a.nodes.includes(n) && (a.type !== 'seizure' || a.t + this.calmAfter > t) && (!this.anom[n] || ANOM[a.type] < this.anom[n])) { this.anom[n] = ANOM[a.type]; this.why[n] = a; }
    }
  }
  /** Advance to t (forward only; use a fresh Replay to go back). */
  advance(t: number) {
    const tl = this.m.timeline;
    while (this.idx < tl.length && tl[this.idx].t <= t) this.apply(tl[this.idx++]);
    this.t = t;
    if (this.hot.length && this.hot.some(h => h.until <= t)) this.calm(t);
    if (this.recent.length) this.recent = this.recent.filter(e => t - e.t < PULSE * (1 + LAND));
    if (this.spawns.length) this.spawns = this.spawns.filter(e => t - e.t < 700);
  }
}
