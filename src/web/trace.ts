// Click-to-trace queries. Each returns the nodes reached (with hop distance) and the edges used, for the
// staged reveal animation.
import type {AgentId} from '../core/index.ts';
import type {Model, Replay} from './model.ts';

export interface TraceEdge { from: AgentId; to: AgentId; d: number }
export interface TraceResult { nodes: Map<AgentId, number>; edges: TraceEdge[]; none?: boolean }
const MAX_EDGES = 5000;

/** Time-respecting causal trace: who could have influenced x before tRef (messages + spawning, hop by hop). */
export function traceBack(m: Model, x: AgentId, tRef: number, maxD: number): TraceResult {
  const nodes = new Map([[x, 0]]), dl = new Map([[x, tRef]]), edges = new Map<string, TraceEdge>();
  let frontier = [x];
  for (let d = 0; d < maxD && frontier.length; d++) {
    const next: AgentId[] = [];
    for (const a of frontier) {
      const lim = dl.get(a)!;
      const visit = (src: AgentId, t: number) => {
        const k = src + '>' + a; if (!edges.has(k) && edges.size < MAX_EDGES) edges.set(k, {from: src, to: a, d});
        if (!nodes.has(src)) { nodes.set(src, d + 1); dl.set(src, t); next.push(src); }
        else if (nodes.get(src) === d + 1 && dl.get(src)! < t) dl.set(src, t);
      };
      for (const i of m.inMsg[a]) { const e = m.timeline[i]; if (e.t > lim) break; if (e.k === 'msg') visit(e.a, e.t); }
      const p = m.agents[a].parent; if (p >= 0 && m.agents[a].born <= lim) visit(p, m.agents[a].born);
    }
    frontier = next;
  }
  return {nodes, edges: [...edges.values()]};
}

/** Who x influenced after it was born, up to now. */
export function traceFwd(m: Model, x: AgentId, maxD: number, now: number): TraceResult {
  const nodes = new Map([[x, 0]]), st = new Map([[x, m.agents[x].born]]), edges = new Map<string, TraceEdge>();
  let frontier = [x];
  for (let d = 0; d < maxD && frontier.length; d++) {
    const next: AgentId[] = [];
    for (const a of frontier) {
      const t0 = st.get(a)!;
      const visit = (dst: AgentId, t: number) => {
        const k = a + '>' + dst; if (!edges.has(k) && edges.size < MAX_EDGES) edges.set(k, {from: a, to: dst, d});
        if (!nodes.has(dst)) { nodes.set(dst, d + 1); st.set(dst, t); next.push(dst); }
      };
      for (const i of m.outMsg[a]) { const e = m.timeline[i]; if (e.t > now) break; if (e.t >= t0 && e.k === 'msg') visit(e.b, e.t); }
      for (const k of m.kids[a]) if (m.agents[k].born >= t0 && m.agents[k].born <= now) visit(k, m.agents[k].born);
    }
    frontier = next;
  }
  return {nodes, edges: [...edges.values()]};
}

/** Ancestors and (born) descendants. */
export function lineage(m: Model, S: Replay, x: AgentId): TraceResult {
  const nodes = new Map([[x, 0]]), edges: TraceEdge[] = [];
  for (let c = x, d = 1; m.agents[c].parent >= 0; c = m.agents[c].parent, d++) { const p = m.agents[c].parent; nodes.set(p, d); edges.push({from: p, to: c, d: d - 1}); }
  const st: [AgentId, number][] = [[x, 0]];
  while (st.length) { const [a, d] = st.pop()!; for (const k of m.kids[a]) if (S.born[k]) { nodes.set(k, d + 1); edges.push({from: a, to: k, d}); st.push([k, d + 1]); } }
  return {nodes, edges};
}

function adjacency(m: Model, S: Replay) {
  const adj = new Map<AgentId, AgentId[]>(), add = (a: AgentId, b: AgentId) => { let l = adj.get(a); if (!l) adj.set(a, l = []); l.push(b); };
  for (const e of S.edges.values()) { add(e.a, e.b); add(e.b, e.a); }
  for (const a of m.agents) if (a.parent >= 0 && S.born[a.id]) { add(a.id, a.parent); add(a.parent, a.id); }
  return adj;
}

export function neighbors(m: Model, S: Replay, x: AgentId): TraceResult {
  const nodes = new Map([[x, 0]]), edges: TraceEdge[] = [];
  for (const b of adjacency(m, S).get(x) || []) if (!nodes.has(b)) { nodes.set(b, 1); edges.push({from: x, to: b, d: 0}); }
  return {nodes, edges};
}

/** Fewest hops between a and b over messages + lineage seen so far. */
export function shortestPath(m: Model, S: Replay, a: AgentId, b: AgentId): TraceResult {
  const adj = adjacency(m, S), prev = new Map([[a, -1]]), q = [a];
  for (let h = 0; h < q.length && !prev.has(b); h++) for (const n of adj.get(q[h]) || []) if (!prev.has(n)) { prev.set(n, q[h]); q.push(n); }
  if (!prev.has(b)) return {nodes: new Map([[a, 0], [b, 0]]), edges: [], none: true};
  const path: AgentId[] = []; for (let c = b; c !== -1; c = prev.get(c)!) path.unshift(c);
  return {nodes: new Map(path.map((n, i) => [n, i])), edges: path.slice(1).map((n, i) => ({from: path[i], to: n, d: i}))};
}
