// Force layout on a uniform grid. Orchestrated traces are pulled toward per-group anchors ("lobes");
// leaderless traces sink busier nodes toward the centre and pull heavy-traffic partners together.
// Brain mode (real agent sessions) pulls each node into an anatomical region by what it does (see brain.ts).
import type {AgentId} from '../core/index.ts';
import type {Model, Replay} from './model.ts';
import {REGIONS, regionArea, regionOf, spot, type RegionKey} from './brain.ts';

const CELL = 20;

export class Layout {
  X: Float32Array; Y: Float32Array; VX: Float32Array; VY: Float32Array; hasPos: Uint8Array;
  /** Half-axes of the "skull" ellipse; scaled so density stays constant at any swarm size. */
  rx: number; ry: number;
  anchors: {x: number; y: number}[];
  private GX0: number; private GY0: number; private GW: number; private GH: number;
  private head: Int32Array; private next: Int32Array;

  readonly m: Model;
  /** Region per node in brain mode, else null. */
  readonly region: RegionKey[] | null;

  constructor(m: Model, brain = false) {
    this.m = m;
    this.region = brain ? m.agents.map(regionOf) : null;
    // brain mode also sizes the head so its most crowded region (grown 1.5x) holds every node at normal spacing
    let need = 0;
    if (this.region) {
      const pop = new Map<RegionKey, number>(); for (const r of this.region) pop.set(r, (pop.get(r) ?? 0) + 1);
      for (const [r, n] of pop) need = Math.max(need, n * (CELL * 1.1) ** 2 / (2.25 * regionArea(r, 560, 420)) * 1000);
    }
    const N = m.agents.length, k = Math.sqrt(Math.max(N, 300, need) / 1000);
    this.rx = 560 * k; this.ry = 420 * k;
    this.X = new Float32Array(N); this.Y = new Float32Array(N); this.VX = new Float32Array(N); this.VY = new Float32Array(N); this.hasPos = new Uint8Array(N);
    const G = Math.max(1, m.groups.length);
    this.anchors = Array.from({length: G}, (_, i) => { const ang = -Math.PI / 2 + i / G * Math.PI * 2; return {x: Math.cos(ang) * this.rx * 0.7, y: Math.sin(ang) * this.ry * 0.7}; });
    this.GX0 = this.rx + 120; this.GY0 = this.ry + 120;
    this.GW = Math.ceil(2 * this.GX0 / CELL); this.GH = Math.ceil(2 * this.GY0 / CELL);
    this.head = new Int32Array(this.GW * this.GH); this.next = new Int32Array(N);
  }
  get anchored() { return this.m.arch === 'orch' && !this.region; }
  get brain() { return this.region != null; }

  /** Brain mode: the spot (world units) node i is drawn toward. */
  private target(i: AgentId, S: Replay, maxFile: number, spread: Map<RegionKey, number>): [number, number] {
    const r = this.region![i], depth = r === 'memory' && maxFile > 1 ? Math.sqrt(Math.max(0, S.traffic[i] - 1) / (maxFile - 1)) : 0;
    const [x, y] = spot(r, i, depth, spread.get(r) ?? 1);
    return [x * this.rx, y * this.ry];
  }

  /** Carry positions over from the previous layout of the same (grown) trace, so live updates don't reshuffle. */
  adopt(prev: Layout) {
    const n = Math.min(prev.X.length, this.X.length);
    this.X.set(prev.X.subarray(0, n)); this.Y.set(prev.Y.subarray(0, n));
    this.VX.set(prev.VX.subarray(0, n)); this.VY.set(prev.VY.subarray(0, n)); this.hasPos.set(prev.hasPos.subarray(0, n));
  }

  place(b: AgentId, p: AgentId) {
    const {X, Y, VX, VY} = this;
    if (this.hasPos[b]) return; this.hasPos[b] = 1; VX[b] = VY[b] = 0;
    const a = this.m.agents[b], ang = Math.random() * Math.PI * 2;
    if (this.region && (p < 0 || this.region[b] !== this.region[p])) { // born in its region (a subagent buds off its parent)
      const r = REGIONS[this.region[b]], src = p >= 0 ? [X[p], Y[p]] : [r.x * this.rx, r.y * this.ry];
      X[b] = src[0] + Math.cos(ang) * 8; Y[b] = src[1] + Math.sin(ang) * 8;
    } else if (p < 0) {
      if (a.team === -1 && a.role !== 'board') { X[b] = Y[b] = 0; }
      else if (a.role === 'board') { X[b] = Math.cos(ang) * 50; Y[b] = Math.sin(ang) * 50; }
      else { const r = 0.55 + Math.random() * 0.35; X[b] = Math.cos(ang) * this.rx * r; Y[b] = Math.sin(ang) * this.ry * r; }
    } else if (this.anchored && this.m.agents[p].team < 0 && a.team >= 0) {
      const an = this.anchors[a.team % this.anchors.length], d = Math.hypot(an.x, an.y) || 1; X[b] = an.x / d * 40; Y[b] = an.y / d * 40;
    } else { X[b] = X[p] + Math.cos(ang) * 5; Y[b] = Y[p] + Math.sin(ang) * 5; }
  }

  tick(S: Replay, now: number) {
    const {X, Y, VX, VY, head, next, GW, GH, GX0, GY0} = this, A = this.m.agents, N = A.length, orch = this.anchored, brain = this.region;
    let maxFile = 1;
    const spread = new Map<RegionKey, number>();
    if (brain) {
      const pop = new Map<RegionKey, number>();
      for (let i = 0; i < N; i++) if (S.born[i]) {
        pop.set(brain[i], (pop.get(brain[i]) ?? 0) + 1);
        if (brain[i] === 'memory' && S.traffic[i] > maxFile) maxFile = S.traffic[i];
      }
      // grow each region with its population (each node needs about a cell of room), up to 1.5x
      for (const [k, n] of pop) spread.set(k, Math.max(1, Math.min(1.5, Math.sqrt(n * (CELL * 1.1) ** 2 / regionArea(k, this.rx, this.ry)))));
    }
    head.fill(-1);
    const cellOf = (i: number) => {
      const gx = Math.max(0, Math.min(GW - 1, ((X[i] + GX0) / CELL) | 0)), gy = Math.max(0, Math.min(GH - 1, ((Y[i] + GY0) / CELL) | 0));
      return [gx, gy] as const;
    };
    for (let i = 0; i < N; i++) { if (!S.born[i]) continue; const [gx, gy] = cellOf(i), c = gy * GW + gx; next[i] = head[c]; head[c] = i; }
    for (let i = 0; i < N; i++) {
      if (!S.born[i]) continue;
      const [gx, gy] = cellOf(i);
      for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) { // short-range repulsion
        const cx = gx + ox, cy = gy + oy; if (cx < 0 || cy < 0 || cx >= GW || cy >= GH) continue;
        for (let j = head[cy * GW + cx]; j >= 0; j = next[j]) {
          if (j <= i) continue;
          const dx = X[i] - X[j], dy = Y[i] - Y[j], d2 = dx * dx + dy * dy;
          if (d2 >= CELL * CELL) continue;
          const d = Math.sqrt(d2) || 0.01, f = (CELL - d) / d * 0.045;
          VX[i] += dx * f; VY[i] += dy * f; VX[j] -= dx * f; VY[j] -= dy * f;
        }
      }
      const a = A[i], p = a.parent;
      if (brain) { // region pull; subagents also keep a loose tether to whoever spawned them
        const [tx, ty] = this.target(i, S, maxFile, spread), k = brain[i] === 'helpers' ? 0.006 : brain[i] === 'memory' ? 0.01 : 0.02;
        VX[i] += (tx - X[i]) * k; VY[i] += (ty - Y[i]) * k;
        if (p >= 0 && brain[p] === 'helpers') {
          const dx = X[i] - X[p], dy = Y[i] - Y[p], d = Math.hypot(dx, dy) || 0.01, f = (d - 40) / d * 0.01;
          VX[i] -= dx * f; VY[i] -= dy * f;
        }
        continue;
      }
      if (p >= 0) { // spring to parent
        const dx = X[i] - X[p], dy = Y[i] - Y[p], d = Math.hypot(dx, dy) || 0.01;
        const L = a.role === 'lead' ? (a.depth === 1 ? 70 : 30) : a.role === 'peer' ? 45 : 11;
        const f = (d - L) / d * (a.role === 'peer' ? 0.008 : 0.035);
        VX[i] -= dx * f * 0.85; VY[i] -= dy * f * 0.85;
        if (A[p].team >= 0 || !orch) { VX[p] += dx * f * 0.15; VY[p] += dy * f * 0.15; }
      }
      const home = S.home[i];
      if (p < 0 && home >= 0) { // passive node (file, tool, user): orbit the agent that first used it
        const dx = X[i] - X[home], dy = Y[i] - Y[home], d = Math.hypot(dx, dy) || 0.01, L = a.role === 'file' ? 55 : 35;
        const f = (d - L) / d * 0.02; VX[i] -= dx * f; VY[i] -= dy * f;
      } else if (orch) {
        if (a.team >= 0) { const an = this.anchors[a.team % this.anchors.length], k = a.depth === 1 ? 0.01 : 0.0012; VX[i] += (an.x - X[i]) * k; VY[i] += (an.y - Y[i]) * k; }
        else { VX[i] += -X[i] * 0.05; VY[i] += -Y[i] * 0.05; }
      } else if (a.parent < 0 || a.role === 'peer' || a.role === 'board') {
        // nobody is placed at the centre: the more distinct partners a node has, the closer to the centre it sinks
        const c = Math.sqrt(S.deg[i] / S.maxDeg), target = 0.9 - 0.85 * c, e0 = Math.hypot(X[i] / this.rx, Y[i] / this.ry) || 0.001;
        const f = (target - e0) * 0.004 / e0; VX[i] += X[i] * f; VY[i] += Y[i] * f;
      }
      const e = (X[i] / this.rx) ** 2 + (Y[i] / this.ry) ** 2; // soft skull
      if (e > 1) { const f = (Math.sqrt(e) - 1) * 0.4; VX[i] -= X[i] * f * 0.05; VY[i] -= Y[i] * f * 0.05; }
    }
    if (!orch && !brain) for (const e of S.edges.values()) { // traffic pulls partners together (in the brain view regions decide)
      const w = S.edgeWeight(e, now); if (w < 300) continue;
      const dx = X[e.b] - X[e.a], dy = Y[e.b] - Y[e.a], d = Math.hypot(dx, dy) || 0.01, f = (d - 50) / d * 0.0015 * Math.min(1, w / 4000);
      VX[e.a] += dx * f; VY[e.a] += dy * f; VX[e.b] -= dx * f; VY[e.b] -= dy * f;
    }
    for (let i = 0; i < N; i++) {
      if (!S.born[i]) continue;
      VX[i] *= 0.8; VY[i] *= 0.8;
      const v = Math.hypot(VX[i], VY[i]); if (v > 6) { VX[i] *= 6 / v; VY[i] *= 6 / v; }
      X[i] += VX[i]; Y[i] += VY[i];
    }
  }

  bounds(S: Replay) {
    if (this.region) return {x0: -this.rx * 1.02, y0: -this.ry * 1.02, x1: this.rx * 1.02, y1: this.ry * 1.08}; // frame the whole brain
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < this.m.agents.length; i++) if (S.born[i]) {
      const x = this.X[i], y = this.Y[i];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return x0 === Infinity ? null : {x0, y0, x1, y1};
  }
}
