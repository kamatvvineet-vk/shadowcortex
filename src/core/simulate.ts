// Demo data: a simulated swarm of ~1000 agents that spawn agents, delegate, review, research and report.
// It exists so the viewer and analyzers can be developed and tested without a live system; real sources
// produce the same Trace shape. The episode templates are the "habits" the miner should rediscover blind.
import type {Agent, SwarmEvent, Trace} from './events.ts';

export type Rng = () => number;
/** Small seeded PRNG so every simulated run is reproducible from its seed. */
export function mulberry(a: number): Rng { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
export const TEAMS = ['Auth', 'Billing', 'Search', 'Infra', 'Frontend', 'Data', 'Docs', 'QA'];
export const RES = ['src/auth/session.ts', 'docs/api.md', 'src/db/schema.sql', 'README.md', 'src/core/config.ts', 'package.json',
  'src/api/routes.ts', 'docs/architecture.md', 'src/utils/http.ts', 'tests/fixtures.json', 'src/billing/invoice.ts',
  'src/search/index.ts', 'infra/deploy.yaml', 'src/ui/App.tsx', 'src/data/etl.py', 'CONTRIBUTING.md',
  'src/core/errors.ts', 'src/auth/oauth.ts', 'docs/style-guide.md', 'src/core/logger.ts'];

// Shared building blocks for any architecture: spawn/join, messages, reads, and the episode templates
// (the "habits" the miner should rediscover without being told about them).
interface EpisodeState { stalls: number; pair: boolean }

function makeKit(R: Rng, agents: Agent[], ev: SwarmEvent[]) {
  const rnd = (a: number, b: number) => a + R() * (b - a), ri = (a: number, b: number) => Math.floor(rnd(a, b + 1));
  const pickRes = () => RES[Math.min(RES.length - 1, Math.floor(Math.pow(R(), 2.4) * RES.length))];
  const spawn = (p: number, role: string, team: number, t: number, extra?: Partial<Agent>): number => {
    const id = agents.length;
    agents.push({id, role, team, parent: p, born: Math.round(t), depth: p < 0 ? 0 : agents[p].depth + 1, ...extra});
    ev.push(p >= 0 ? {t: Math.round(t), k: 'spawn', a: p, b: id} : {t: Math.round(t), k: 'join', a: id});
    return id;
  };
  const msg = (t: number, a: number, b: number, kind: string, tok: number, extra?: {task: number}) => ev.push({t: Math.round(t), k: 'msg', a, b, kind, tok: Math.round(tok), ...extra});
  const read = (t: number, a: number) => ev.push({t: Math.round(t), k: 'read', a, res: pickRes(), tok: Math.round(rnd(1500, 6000))});
  const retire = (t: number, a: number) => ev.push({t: Math.round(t), k: 'retire', a});
  function review(L: number, c: number, team: number, opt: {noTester?: boolean; seizure?: boolean} = {}): number {
    const C = spawn(L, 'coder', team, c += rnd(80, 180)), V = spawn(L, 'reviewer', team, c += rnd(80, 180));
    const T = opt.noTester ? -1 : spawn(L, 'tester', team, c += rnd(80, 180));
    msg(c += rnd(200, 350), L, C, 'delegate', rnd(300, 800));
    read(c += rnd(300, 500), C);
    if (R() < 0.15) read(c += rnd(200, 400), C); // natural variation: sometimes a second file
    msg(c += rnd(600, 1000), C, V, 'review', rnd(1500, 3500));
    msg(c += rnd(500, 800), V, C, 'challenge', rnd(400, 1200));
    if (R() < 0.25) { msg(c += rnd(400, 700), C, V, 'fix', rnd(800, 2000)); msg(c += rnd(400, 700), V, C, 'challenge', rnd(300, 900)); } // an extra round
    if (opt.seizure) for (let i = 0; i < 30; i++) { msg(c += rnd(90, 150), C, V, 'fix', rnd(300, 900)); msg(c += rnd(90, 150), V, C, 'challenge', rnd(200, 600)); }
    msg(c += rnd(500, 800), C, V, 'fix', rnd(800, 2000));
    msg(c += rnd(400, 650), V, L, 'report', rnd(300, 700));
    if (T >= 0) { msg(c += rnd(200, 350), C, T, 'delegate', rnd(300, 800)); msg(c += rnd(600, 900), T, L, 'report', rnd(400, 900)); }
    for (const x of [C, V, T]) if (x >= 0) retire(c + rnd(150, 350), x);
    return c + 400;
  }
  function research(L: number, c: number, team: number, opt: {n?: number; stall?: boolean} = {}): number {
    const n = opt.n || 4, rs: number[] = [];
    for (let i = 0; i < n; i++) rs.push(spawn(L, 'researcher', team, c += rnd(60, 130)));
    const S = spawn(L, 'synthesizer', team, c += rnd(60, 130));
    for (const r of rs) msg(c += rnd(120, 200), L, r, 'delegate', rnd(200, 500));
    for (const r of rs) { read(c += rnd(250, 400), r); if (R() < 0.12) read(c += rnd(150, 300), r); }
    rs.forEach((r, i) => { if (!(opt.stall && i === n - 1)) msg(c += rnd(300, 480), r, S, 'report', rnd(600, 1600)); });
    msg(c += rnd(500, 850), S, L, 'report', rnd(800, 1800));
    rs.forEach((r, i) => { if (!(opt.stall && i === n - 1)) retire(c + rnd(150, 350), r); });
    retire(c + rnd(150, 350), S);
    return c + 400;
  }
  function verify(L: number, c: number, team: number): number {
    const Wk = spawn(L, 'worker', team, c += rnd(80, 180)), F = spawn(L, 'verifier', team, c += rnd(80, 180));
    msg(c += rnd(200, 350), L, Wk, 'delegate', rnd(300, 800));
    read(c += rnd(300, 500), Wk);
    msg(c += rnd(500, 900), Wk, F, 'claim', rnd(800, 2000));
    if (R() > 0.2) { msg(c += rnd(400, 700), F, Wk, 'challenge', rnd(300, 900)); msg(c += rnd(400, 700), Wk, F, 'fix', rnd(600, 1500)); } // sometimes accepted first time
    msg(c += rnd(400, 650), F, L, 'report', rnd(300, 700));
    msg(c += rnd(150, 300), Wk, L, 'report', rnd(300, 700));
    retire(c + rnd(150, 350), Wk); retire(c + rnd(150, 350), F);
    return c + 400;
  }
  function pair(L: number, c: number, team: number): number { // pair programming: a habit only some swarms develop
    const D = spawn(L, 'driver', team, c += rnd(80, 180)), Nv = spawn(L, 'navigator', team, c += rnd(80, 180));
    msg(c += rnd(200, 350), L, D, 'delegate', rnd(300, 800));
    read(c += rnd(300, 500), D);
    for (let k = ri(2, 3); k > 0; k--) { msg(c += rnd(400, 700), D, Nv, 'claim', rnd(500, 1400)); msg(c += rnd(300, 600), Nv, D, 'query', rnd(200, 700)); }
    msg(c += rnd(400, 650), D, L, 'report', rnd(400, 1000));
    retire(c + rnd(150, 350), D); retire(c + rnd(150, 350), Nv);
    return c + 400;
  }
  // one episode of work. st = {stalls, pair}: pair is a per-swarm trait, so only some runs show that habit
  function episode(L: number, c: number, team: number, st: EpisodeState): number {
    const r = R();
    if (st.pair && r < 0.15) return pair(L, c, team);
    if (r < 0.5) return review(L, c, team, {noTester: R() < 0.12});
    if (r < 0.83) { const stall = st.stalls < 4 && R() < 0.07; if (stall) st.stalls++; return research(L, c, team, {n: R() < 0.12 ? 3 : 4, stall}); }
    return verify(L, c, team);
  }
  function tumor(L: number, c: number, team: number): number { // a worker that recursively spawns workers and never reports
    const X = spawn(L, 'worker', team, c += 150); msg(c += 120, L, X, 'delegate', rnd(300, 800));
    const grow = (p: number, t: number, d: number): void => {
      for (let j = 0; j < 2; j++) {
        const tt = t + rnd(220, 520) * (j + 1) * 0.7, k = spawn(p, 'worker', team, tt);
        msg(tt + 40, p, k, 'delegate', rnd(200, 600));
        if (d < 5) grow(k, tt + 60, d + 1);
      }
    };
    grow(X, c, 1);
    return c + 1800;
  }
  return {rnd, ri, spawn, msg, read, retire, review, research, verify, pair, episode, tumor};
}

export interface SimOptions {
  arch?: 'orch' | 'leaderless';
  /** Inject failures (runaway spawning, seizure loop, stalls, duplicate work) for the detectors to find. */
  failures?: boolean;
  /** Approximate number of agents. */
  target?: number;
}

export function generate(seed: number, opts: SimOptions = {}): Trace {
  return opts.arch === 'leaderless' ? generateLeaderless(seed, opts) : generateOrchestrated(seed, opts);
}

// Architecture 1: orchestrator → team leads → sub-leads → workers.
export function generateOrchestrated(seed: number, {failures = true, target = 1000}: SimOptions = {}): Trace {
  const R = mulberry(seed), agents: Agent[] = [], ev: SwarmEvent[] = [], K = makeKit(R, agents, ev), {rnd, ri} = K;
  const RESERVE = failures ? 15 : 0, budgetLeft = () => target - RESERVE - agents.length;
  interface LeadJob { id: number; t: number; depth: number; team: number; parent: number; nKids?: number }
  const root = K.spawn(-1, 'orchestrator', -1, 0), leads: {id: number; end: number; depth: number; team: number}[] = [], queue: LeadJob[] = [];
  TEAMS.forEach((_, ti) => {
    const born = 300 + ti * 650 + rnd(0, 200), tl = K.spawn(root, 'lead', ti, born);
    K.msg(born + 30, root, tl, 'delegate', rnd(600, 1400));
    queue.push({id: tl, t: born + 60, depth: 1, team: ti, parent: root, nKids: ri(2, 3)});
  });
  let tumorDone = !failures, seizureDone = !failures;
  const st = {stalls: failures ? 0 : 99, pair: mulberry(seed * 7 + 3)() < 0.4};
  const runLead = (q: LeadJob): void => {
    const {id: L, depth, team, parent} = q; let c = q.t;
    K.msg(c += rnd(100, 200), L, parent, 'plan', rnd(300, 900));
    const spawnChild = (t: number): void => {
      if (budgetLeft() < 40 || depth >= 4) return;
      const k = K.spawn(L, 'lead', team, t); K.msg(t + 40, L, k, 'delegate', rnd(500, 1200));
      queue.push({id: k, t: t + 80, depth: depth + 1, team, parent: L});
    };
    for (let i = 0; i < (q.nKids || 0); i++) spawnChild(c += rnd(150, 400));
    const eps = ri(2, 4);
    for (let i = 0; i < eps && budgetLeft() > 6; i++) {
      c += rnd(300, 900);
      if (!tumorDone && team === 3 && depth === 2 && i === 1) { tumorDone = true; c = K.tumor(L, c, team); continue; }
      if (!seizureDone && team === 6 && depth === 2 && i === 1) { seizureDone = true; c = K.review(L, c, team, {seizure: true}); }
      else c = K.episode(L, c, team, st);
      K.msg(c += rnd(100, 250), L, parent, 'report', rnd(500, 1500));
      if (R() < [0, 0.55, 0.45, 0.3, 0][depth]) spawnChild(c + rnd(200, 600));
    }
    leads.push({id: L, end: c, depth, team});
  };
  while (queue.length) runLead(queue.shift()!);
  let guard = 0;
  while (budgetLeft() > 10 && guard++ < target) { // top up: earliest-finishing leads take on more work
    const cand = leads.filter(l => l.depth < 4).sort((a, b) => a.end - b.end);
    const p = cand[Math.floor(R() * Math.max(1, cand.length / 3))];
    const t = p.end + rnd(300, 1500), k = K.spawn(p.id, 'lead', p.team, t);
    K.msg(t + 40, p.id, k, 'delegate', rnd(500, 1200)); p.end = t + 600;
    queue.push({id: k, t: t + 80, depth: p.depth + 1, team: p.team, parent: p.id});
    while (queue.length) runLead(queue.shift()!);
  }
  const endWork = ev.reduce((m, e) => Math.max(m, e.t), 0), L2 = leads.map(l => l.id);
  for (let i = 0; i < target * 0.7; i++) { // cross-lobe chatter between leads
    const a = L2[Math.floor(R() * L2.length)], b = L2[Math.floor(R() * L2.length)];
    if (a === b || (agents[a].team === agents[b].team && R() < 0.5)) continue;
    const t0 = Math.max(agents[a].born, agents[b].born) + 300, t = t0 + R() * Math.max(0, endWork - t0);
    K.msg(t, a, b, 'query', rnd(200, 700)); K.msg(t + rnd(300, 700), b, a, 'reply', rnd(400, 1500));
  }
  const endT = endWork + 2500;
  for (const l of leads) K.retire(endT - rnd(300, 1500), l.id);
  K.retire(endT, root);
  ev.sort((a, b) => a.t - b.t);
  return {arch: 'orch', agents, events: ev, endT, groups: TEAMS.map(n => n + ' lobe')};
}

// Architecture 2: leaderless. Founders join a shared pool, pull tasks from a blackboard,
// talk peer-to-peer (preferential attachment, so hubs emerge), post findings, recruit helpers.
export function generateLeaderless(seed: number, {failures = true, target = 1000}: SimOptions = {}): Trace {
  const R = mulberry(seed ^ 0x5bd1e995), agents: Agent[] = [], ev: SwarmEvent[] = [], K = makeKit(R, agents, ev), {rnd, ri} = K;
  const [BT, BF, BD, BQ] = ['tasks', 'findings', 'decisions', 'questions'].map(n => K.spawn(-1, 'board', -2, 0, {name: n}));
  const FOUNDERS = 12, RESERVE = failures ? 15 : 0, budgetLeft = () => target - RESERVE - agents.length;
  const peers: number[] = [], ends: number[] = [], peerEnd = new Map<number, number>(), takes: {t: number; task: number; P: number}[] = [], queue: {id: number; t: number}[] = [];
  let nextTask = 1, dups = failures ? 0 : 99, tumorDone = !failures, seizureDone = !failures;
  const st = {stalls: failures ? 0 : 99, pair: mulberry(seed * 7 + 3)() < 0.4};
  const alive = (id: number, t: number) => agents[id].born < t && !(peerEnd.has(id) && peerEnd.get(id)! < t);
  const pickPeer = (t: number, self: number): number => { // 80%: proportional to current degree (rich get richer); 20%: uniform
    for (let k = 0; k < 8; k++) {
      const c = R() < 0.8 && ends.length ? ends[Math.floor(R() * ends.length)] : peers[Math.floor(R() * peers.length)];
      if (c !== self && alive(c, t)) { ends.push(c, self); return c; }
    }
    return -1;
  };
  const pickTask = (t: number, self: number): number => { // with nobody arbitrating, two peers occasionally grab the same task
    if (dups < 5 && R() < 0.06) {
      const near = takes.filter(x => x.P !== self && Math.abs(x.t - t) < 1500);
      if (near.length) { dups++; return near[Math.floor(R() * near.length)].task; }
    }
    return nextTask++;
  };
  const addPeer = (parent: number, team: number, t: number): void => {
    const id = K.spawn(parent, 'peer', team, t); peers.push(id); ends.push(id);
    if (parent >= 0) K.msg(t + 40, parent, id, 'delegate', rnd(300, 900));
    queue.push({id, t: t + 80});
  };
  for (let i = 0; i < FOUNDERS; i++) addPeer(-1, i, 200 + i * 280 + rnd(0, 150));
  const runPeer = ({id: P, t}: {id: number; t: number}): void => {
    let c = t; const team = agents[P].team, n = ri(3, 6);
    for (let i = 0; i < n && budgetLeft() > 6; i++) {
      c += rnd(200, 700);
      K.msg(c, BT, P, 'consult', rnd(200, 600));
      const task = pickTask(c, P); takes.push({t: c, task, P});
      K.msg(c += rnd(80, 150), P, BT, 'take', rnd(50, 150), {task});
      if (R() < 0.6) K.msg(c += rnd(100, 250), BF, P, 'consult', rnd(800, 2500));
      if (R() < 0.7) { const q = pickPeer(c, P); if (q >= 0) { K.msg(c += rnd(100, 200), P, q, 'query', rnd(200, 700)); K.msg(c += rnd(300, 600), q, P, 'reply', rnd(400, 1500)); } }
      c += rnd(200, 500);
      if (!seizureDone && i === 2 && peers.length > 40) {
        const q = pickPeer(c, P);
        if (q >= 0) { seizureDone = true; for (let j = 0; j < 30; j++) { K.msg(c += rnd(90, 150), P, q, 'challenge', rnd(200, 600)); K.msg(c += rnd(90, 150), q, P, 'fix', rnd(300, 900)); } }
      }
      if (!tumorDone && i === 1 && peers.length > 30) { tumorDone = true; c = K.tumor(P, c, team); continue; }
      c = K.episode(P, c, team, st);
      K.msg(c += rnd(100, 250), P, BF, 'post', rnd(600, 2000));
      if (R() < 0.25) K.msg(c += rnd(100, 200), P, BD, 'post', rnd(300, 900));
      if (R() < 0.2) {
        K.msg(c += rnd(100, 200), P, BQ, 'post', rnd(200, 600));
        const q = pickPeer(c + 800, P);
        if (q >= 0) { const t1 = c + rnd(600, 1200); K.msg(t1, BQ, q, 'consult', rnd(200, 600)); K.msg(t1 + rnd(500, 900), q, P, 'reply', rnd(400, 1200)); }
      }
      if (R() < 0.45 && budgetLeft() > 40) addPeer(P, team, c + rnd(100, 400));
    }
    c += rnd(200, 600); K.retire(c, P); peerEnd.set(P, c);
  };
  while (queue.length) runPeer(queue.shift()!);
  let guard = 0, horizon = ev.reduce((m, e) => Math.max(m, e.t), 0);
  while (budgetLeft() > 10 && guard++ < target) { // new agents keep joining the pool
    addPeer(-1, Math.floor(R() * FOUNDERS), rnd(2000, Math.max(3000, horizon * 0.7)));
    while (queue.length) runPeer(queue.shift()!);
  }
  const endT = ev.reduce((m, e) => Math.max(m, e.t), 0) + 2500;
  ev.sort((a, b) => a.t - b.t);
  return {arch: 'leaderless', agents, events: ev, endT, groups: 'ABCDEFGHIJKL'.split('').map(l => 'lineage ' + l)};
}

