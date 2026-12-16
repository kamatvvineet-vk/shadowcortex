// Habit mining: recurring multi-agent episodes found in the raw log, without being told the templates.
// An episode is a parent plus the leaf children it ran with overlapping lifetimes. Each episode gets a
// role-labelled step sequence; sequences that are identical (exact mode) or within an edit-distance budget
// (similar mode) are grouped into one habit.
import {type Agent, type AgentId, type SwarmEvent, pairKey} from './events.ts';
import {childrenOf} from './detectors.ts';

export interface HabitInstance {
  /** Exact signature (child-index labelled), used for grouping identical forms. */
  sig: string;
  /** Role-labelled steps, comparable across episodes and across runs. */
  toks: string[];
  P: AgentId;
  members: AgentId[];
  t0: number;
  t1: number;
  tok: number;
  pairs: number[];
  motif?: number;
}
export interface Variant { n: number; d: number; diff: {plus: string[]; minus: string[]} }
export interface Habit {
  id: number;
  letter: string;
  name: string;
  /** Steps of the most common exact form. */
  seq: string[];
  /** seq, run-length compressed for display. */
  steps: string[];
  insts: HabitInstance[];
  variants: Variant[];
  /** Every exact form, for cross-run matching. */
  sigs: string[][];
  /** Mean similarity of instances to the main form (1 = all identical). */
  sim: number;
  avgTok: number;
}
export interface HabitOptions {
  /** 0 = exact matching. >0 = max normalised edit distance for two forms to count as one habit. */
  fuzz?: number;
  /** Instances needed to count as a habit. */
  minCount?: number;
}

/** Normalised edit distance (0 = identical, 1 = nothing in common). `cap` allows early exit once it can't beat a caller's best. */
export function seqDist(a: readonly string[], b: readonly string[], cap = 1): number {
  const n = a.length, m = b.length, L = Math.max(n, m); if (!L) return 0;
  if (Math.abs(n - m) / L > cap) return 1;
  let prev = new Uint16Array(m + 1), cur = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i; let rowMin = i;
    for (let j = 1; j <= m; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < rowMin) rowMin = cur[j]; }
    if (rowMin / L > cap) return 1;
    [prev, cur] = [cur, prev];
  }
  return prev[m] / L;
}

/** What a variant adds / drops relative to the main form (multiset difference; enough for a readable summary). */
export function seqDiff(base: readonly string[], v: readonly string[]): {plus: string[]; minus: string[]} {
  const c = new Map<string, number>(); base.forEach(t => c.set(t, (c.get(t) || 0) + 1)); const plus: string[] = [];
  for (const t of v) { const k = c.get(t) || 0; if (k > 0) c.set(t, k - 1); else plus.push(t); }
  const minus: string[] = []; for (const [t, k] of c) for (let i = 0; i < k; i++) minus.push(t);
  return {plus, minus};
}

export const rle = (seq: readonly string[]): string[] => {
  const out: {s: string; n: number}[] = [];
  for (const x of seq) { const l = out[out.length - 1]; if (l && l.s === x) l.n++; else out.push({s: x, n: 1}); }
  return out.map(r => r.n > 1 ? `${r.s} ×${r.n}` : r.s);
};

/** Find habits. `excluded` marks agents involved in failures, whose episodes shouldn't count as habits. */
export function mineHabits(agents: Agent[], events: SwarmEvent[], excluded: Uint8Array, {fuzz = 0.3, minCount = 5}: HabitOptions = {}): {habits: Habit[]; instances: HabitInstance[]} {
  const N = agents.length, kids = childrenOf(agents);
  const evIdx: number[][] = Array.from({length: N}, () => []);
  events.forEach((e, i) => { evIdx[e.a].push(i); if ('b' in e) evIdx[e.b].push(i); });
  const lastAny = new Float64Array(N);
  for (let i = 0; i < N; i++) for (let j = evIdx[i].length - 1; j >= 0; j--) { const e = events[evIdx[i][j]]; if (e.k !== 'retire') { lastAny[i] = e.t; break; } }

  const instances: HabitInstance[] = [], bySig = new Map<string, HabitInstance[]>();
  const makeInst = (P: AgentId, g: AgentId[]) => {
    if (excluded[P] || g.some(k => excluded[k])) return;
    const lab = new Map<AgentId, string>([[P, 'P']]); g.forEach((k, i) => lab.set(k, 'c' + i));
    const idxs = new Set<number>(); for (const k of g) for (const i of evIdx[k]) idxs.add(i);
    const steps = [...idxs].sort((x, y) => x - y).map(i => events[i])
      .filter(e => e.k === 'read' ? lab.has(e.a) : e.k === 'msg' && lab.has(e.a) && lab.has(e.b)) as Extract<SwarmEvent, {k: 'read' | 'msg'}>[];
    if (steps.length < 3) return;
    const sig = g.map(k => agents[k].role).join(',') + '|' +
      steps.map(e => e.k === 'read' ? lab.get(e.a) + ':read' : lab.get(e.a) + '>' + lab.get(e.b) + ':' + e.kind).join(' ');
    const roleOf = (x: AgentId) => x === P ? 'parent' : agents[x].role;
    const toks = steps.map(e => e.k === 'read' ? roleOf(e.a) + ' read' : roleOf(e.a) + '→' + roleOf(e.b) + ' ' + e.kind);
    const pairs = new Set<number>();
    for (const e of steps) if (e.k === 'msg') pairs.add(pairKey(e.a, e.b));
    g.forEach(k => pairs.add(pairKey(P, k)));
    const inst: HabitInstance = {sig, toks, P, members: g, t0: agents[g[0]].born, t1: Math.max(...g.map(k => lastAny[k])),
      tok: steps.reduce((s, e) => s + e.tok, 0), pairs: [...pairs]};
    instances.push(inst);
    let arr = bySig.get(sig); if (!arr) bySig.set(sig, arr = []); arr.push(inst);
  };
  for (let P = 0; P < N; P++) {
    const leaf = kids[P].filter(k => !kids[k].length).sort((x, y) => agents[x].born - agents[y].born);
    let g: AgentId[] = [], gEnd = -Infinity;
    for (const k of leaf) {
      if (g.length && agents[k].born > gEnd) { makeInst(P, g); g = []; gEnd = -Infinity; }
      g.push(k); gEnd = Math.max(gEnd, lastAny[k]);
    }
    if (g.length) makeInst(P, g);
  }

  // Group exact forms. A form joins the habit holding its nearest form if within `fuzz` (single linkage).
  type Form = {toks: string[]; insts: HabitInstance[]};
  const clusters: {forms: Form[]}[] = [];
  for (const insts of [...bySig.values()].sort((a, b) => b.length - a.length)) {
    const v: Form = {toks: insts[0].toks, insts}; let best: {forms: Form[]} | null = null, bd = Infinity;
    if (fuzz > 0) for (const c of clusters) for (const w of c.forms) { const d = seqDist(v.toks, w.toks, bd); if (d < bd) { bd = d; best = c; } }
    if (best && bd <= fuzz) best.forms.push(v); else clusters.push({forms: [v]});
  }
  const habits = clusters.map(c => ({c, n: c.forms.reduce((s, v) => s + v.insts.length, 0)})).filter(x => x.n >= minCount)
    .sort((a, b) => b.n - a.n).map(({c}, i): Habit => {
      const med = c.forms[0], counts: Record<string, number> = {}; // main form = the most common exact form
      med.insts[0].members.forEach(k => counts[agents[k].role] = (counts[agents[k].role] || 0) + 1);
      const name = Object.entries(counts).map(([r, n]) => n > 1 ? `${n}× ${r}` : r).join(' + ');
      const insts = c.forms.flatMap(v => v.insts).sort((a, b) => a.t1 - b.t1);
      insts.forEach(x => x.motif = i);
      let sim = 0;
      const variants = c.forms.map(v => { const d = seqDist(v.toks, med.toks); sim += (1 - d) * v.insts.length; return {n: v.insts.length, d, diff: seqDiff(med.toks, v.toks)}; });
      return {id: i, letter: String.fromCharCode(65 + i), name, seq: med.toks, steps: rle(med.toks), insts, variants, sigs: c.forms.map(v => v.toks),
        sim: sim / insts.length, avgTok: insts.reduce((s, x) => s + x.tok, 0) / insts.length};
    });
  return {habits, instances};
}

/** Just enough of a Habit to merge it across runs (lets callers cache runs without keeping every instance). */
export interface HabitSummary { id?: number; name: string; steps: string[]; sigs: string[][]; count: number; avgTok: number }
export const summarizeHabit = (h: Habit): HabitSummary => ({id: h.id, name: h.name, steps: h.steps, sigs: h.sigs, count: h.insts.length, avgTok: h.avgTok});

export interface LibraryEntry {
  name: string;
  steps: string[];
  sigs: string[][];
  /** run index -> occurrences in that run. Run 0 is the "current" run. */
  runs: Map<number, number>;
  total: number;
  nRuns: number;
  share: number;
  avgTok: number;
  /** Habit id in run 0, if this habit occurs there. */
  cur: number | null;
}

/**
 * Cross-run habit library. A habit from one run joins an entry when any of its forms is within `fuzz` of any
 * form already in the entry. Separates habits every swarm forms from habits only some swarms form.
 */
export function mineLibrary(runs: {habits: HabitSummary[]}[], {fuzz = 0.3} = {}): LibraryEntry[] {
  type Acc = {name: string; steps: string[]; sigs: string[][]; runs: Map<number, number>; total: number; tok: number; cur: number | null};
  const lib: Acc[] = [];
  runs.forEach((r, ri) => r.habits.forEach(m => {
    let best: Acc | null = null, bd = Infinity;
    for (const e of lib) for (const a of e.sigs.slice(0, 12)) for (const b of m.sigs.slice(0, 6)) { const d = seqDist(a, b, bd); if (d < bd) { bd = d; best = e; } }
    if (!best || bd > fuzz) lib.push(best = {name: m.name, steps: m.steps, sigs: [], runs: new Map(), total: 0, tok: 0, cur: null});
    best.sigs.push(...m.sigs); best.runs.set(ri, (best.runs.get(ri) || 0) + m.count);
    best.total += m.count; best.tok += m.avgTok * m.count;
    if (ri === 0 && best.cur == null && m.id != null) best.cur = m.id;
  }));
  return lib.map(({tok, ...e}) => ({...e, nRuns: e.runs.size, share: e.runs.size / runs.length, avgTok: tok / e.total}))
    .sort((a, b) => b.nRuns - a.nRuns || b.total - a.total);
}
