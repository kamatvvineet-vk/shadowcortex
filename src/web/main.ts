// Viewer entry point: loads a trace, replays it, draws it, and wires up panels and interaction.
import {agentLabel, generate, isActor, mineLibrary, analyze, pairOf, summarizeHabit, wallClock, type AgentId, type AnomalyEvent, type HabitSummary, type LibraryEntry, type Trace} from '../core/index.ts';
import {buildModel, reanalyze, Replay, PULSE, LAND, type Model} from './model.ts';
import {Layout} from './layout.ts';
import {bend, labelAt, onCurve, outline, REGIONS, type Outline, type RegionKey} from './brain.ts';
import {traceBack, traceFwd, lineage, neighbors, shortestPath, type TraceResult} from './trace.ts';
import {createCanvas2D} from './render/canvas2d.ts';
import {createWebGL} from './render/webgl.ts';
import {BACKDROP, DIAMOND, DISC, GLOW, RING, type Backend, type View} from './render/backend.ts';
import {openExportDialog, readPayload} from './export.ts';
import {$, esc, fmtT, fmtTok, rgba, TEAM_COL, KIND_COL, HL_COL, ANOM_NAMES, ANOM_COL, type HighlightKind} from './util.ts';

const STEP = 420;           // ms per hop in the trace reveal animation
const LIB_RUNS = 8;
const EDGE_TARGET = {gl: 9000, '2d': 2500};
type Mode = 'back' | 'fwd' | 'lineage' | 'nbr';

// ---------------- state ----------------
const cv = $<HTMLCanvasElement>('#cv'), ctx = cv.getContext('2d')!;
let G!: Model, S!: Replay, L!: Layout;
let seed = 7, arch: 'orch' | 'leaderless' = 'orch', size = 1000, fuzzOn = true;
let now = 0, playing = true, speed = 2, showHabits = true;
/** Brain view preference, per kind of source: on for real sessions, off for the simulator (team lobes) by default. */
const brainPref = {real: true, sim: false};
let sel: AgentId | null = null, mode: Mode = 'back', hops = 4, pathTo: AgentId | null = null;
let focusMotif: number | null = null, focusRes: string | null = null;
type Highlight = TraceResult & {kind: HighlightKind; col: string; t0: number};
let hl: Highlight | null = null, hlAt = -1, hlKey = '';
let muteToast = false;
const FUZZ = () => fuzzOn ? 0.3 : 0;
// data source: the simulator, or a Claude Code session streamed by the daemon
let source = 'sim', stream: EventSource | null = null, live: Trace | null = null, liveDirty = false, follow = false;
const isSim = () => source === 'sim';
/** A replay file carries its trace; the viewer then runs without any server. */
const REPLAY = readPayload();
/** Export replay needs one run: the two combined views have no single run to save. */
let runReady = false; // a single OpenTelemetry run has finished loading
const syncExport = () => {
  const b = $<HTMLButtonElement>('#exportReplay'), combined = source === 'recent' || source === 'otel', pending = source.startsWith('otel:') && !runReady;
  b.disabled = combined || pending;
  b.title = combined || pending ? combined ? 'Open a single session or run first. This view combines several.' : 'Waiting for the run to load.' : 'Save this run as one HTML file that replays offline. You review what it contains first.';
};
/** Brain view: nodes in anatomical regions by role, instead of team lobes. */
const brainOn = () => brainPref[isSim() ? 'sim' : 'real'];
let brainShape: Outline | null = null;
function newLayout(): Layout { const l = new Layout(G, brainOn()); brainShape = l.brain ? outline(l.rx, l.ry) : null; return l; }

const agentLbl = (i: AgentId) => agentLabel(G.agents[i]);
const groupName = (i: AgentId) => { const t = G.agents[i].team; return t === -2 ? 'Blackboard' : t === -1 ? 'Core' : G.groups[t] ?? 'group ' + t; };
const colorOf = (i: AgentId) => { const t = G.agents[i].team; if (L?.brain && G.agents[i].role !== 'main') return REGIONS[L.region![i]].col; return t === -2 ? '#e2e8f0' : t < 0 ? '#ffffff' : TEAM_COL[t % TEAM_COL.length]; };

// ---------------- loading ----------------
function simulate(s: number): Trace { return generate(s, {failures: $<HTMLInputElement>('#fail').checked, arch, target: size}); }

function load(trace: Trace) {
  syncExport();
  G = buildModel(trace, FUZZ());
  L = newLayout();
  sel = pathTo = focusMotif = focusRes = null; hl = null; hlKey = '';
  now = 0; playing = true; syncPlay();
  resetReplay(); seek(0); refit(); buildStrip(); panelKey = {};
  $('#fail').title = `seed ${seed}`;
  document.querySelectorAll<HTMLElement>('#arch [data-arch]').forEach(b => b.classList.toggle('on', b.dataset.arch === arch));
  for (const id of ['#arch', '#simCtl', '#simCtl2', '#cmpSec', '#libSec']) $(id).hidden = !isSim();
  $('#brain').classList.toggle('on', brainOn());
  renderLegend();
  if (isSim()) { renderCompare(); startLibrary(); } else { libJob++; LIB = null; }
}
const loadSim = (s: number) => { closeStream(); source = 'sim'; seed = s; follow = false; syncLive(); load(simulate(s)); };

// ---------------- Claude Code sessions (via the daemon) ----------------
async function listSessions() {
  type Info = {id: string; project: string; title: string | null; mtime: number; size: number; active: boolean};
  const list: Info[] | null = await fetch('/api/claude/sessions').then(r => r.ok ? r.json() : null).catch(() => null);
  if (!list) { // opened without the daemon (e.g. a static demo): simulator only, no links to server-backed pages
    for (const id of ['#reportLink', '#runsLink']) $(id).hidden = true;
    return;
  }
  const sel = $<HTMLSelectElement>('#source'), when = (ms: number) => new Date(ms).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
  const g = document.createElement('optgroup'); g.label = 'Claude Code (read-only)';
  g.innerHTML = `<option value="recent">All sessions, last 24 h</option>` + list.map(s =>
    `<option value="${esc(s.id)}">${s.active ? '● ' : ''}${esc(s.project)} · ${esc((s.title ?? s.id.slice(0, 8)).slice(0, 48))} · ${when(s.mtime)}</option>`).join('');
  sel.appendChild(g);
  const o = document.createElement('optgroup'); o.label = 'OpenTelemetry (agent frameworks)';
  o.innerHTML = `<option value="otel">Live traces received at /v1/traces</option>`;
  sel.appendChild(o);
  sel.value = source;
}
let runError: string | null = null; // shown in #perf instead of the stats while a single run has failed to load
function closeStream() { stream?.close(); stream = null; live = null; runError = null; }
/** One OpenTelemetry run on its own: no live stream. */
async function openRun(id: string) {
  closeStream(); source = id;
  const sel = $<HTMLSelectElement>('#source');
  if (![...sel.options].some(o => o.value === id)) {
    const o = document.createElement('option'); o.value = id; o.textContent = `OpenTelemetry run ${id.slice(5, 13)}`; sel.appendChild(o);
  }
  sel.value = id;
  load({arch: 'empty', agents: [], events: [], endT: 0, groups: []}); // clear the view; the export button stays disabled until the run has loaded
  runReady = false; syncExport();
  const trace = await fetch(`/api/otel/run?id=${encodeURIComponent(id.slice(5))}`).then(r => r.ok ? r.json() as Promise<Trace> : null).catch(() => null);
  if (source !== id) return; // the user picked something else meanwhile
  if (!trace) { runError = 'That run is no longer available (only the latest 200 runs are kept).'; $('#perf').textContent = runError; return; }
  follow = false; syncLive(); setSpeed(2); load(trace); runReady = true; syncExport(); autoCam = true; fit();
}
/** Playback speed for a newly opened source; a valid `?speed=` link parameter wins. */
function setSpeed(fallback: number) {
  const q = new URLSearchParams(location.search).get('speed');
  const opts = [...$<HTMLSelectElement>('#speed').options].map(o => o.value);
  speed = q !== null && opts.includes(q) ? +q : fallback;
  $<HTMLSelectElement>('#speed').value = String(speed);
}
function openSession(id: string) {
  if (id.startsWith('otel:')) { void openRun(id); return; }
  closeStream(); source = id; $<HTMLSelectElement>('#source').value = id;
  stream = new EventSource(id === 'otel' ? '/api/otel/live' : `/api/claude/live?session=${encodeURIComponent(id)}`);
  stream.addEventListener('snapshot', ev => {
    live = JSON.parse((ev as MessageEvent).data) as Trace;
    setSpeed(id === 'otel' ? 2 : 8); // agent runs are short; Claude Code sessions are long
    load(live);
    follow = true; syncLive(); jumpToEnd(); autoCam = true; fit();
  });
  stream.addEventListener('append', ev => {
    if (!live) return;
    const d = JSON.parse((ev as MessageEvent).data) as Pick<Trace, 'agents' | 'events' | 'endT' | 'groups' | 'timeMap'>;
    live.agents.push(...d.agents); live.events.push(...d.events); live.events.sort((a, b) => a.t - b.t);
    live.endT = d.endT; live.groups = d.groups; live.timeMap = d.timeMap; liveDirty = true;
  });
  stream.onerror = () => { $('#perf').textContent = 'Lost connection to the daemon; retrying…'; };
}
/** Fold newly streamed events in without resetting the view: keep positions, selection and time. */
function applyLive() {
  if (!live || !liveDirty) return;
  liveDirty = false;
  const prevL = L, t = follow ? live.endT : now;
  G = buildModel(live, FUZZ()); L = newLayout(); if (prevL.brain === L.brain) L.adopt(prevL);
  muteToast = true; resetReplay(); S.quiet = true; seek(now = t); muteToast = false;
  buildStrip(); panelKey = {}; if (hl || sel != null) computeHL();
}
function jumpToEnd() { seek(now = G.endT); playing = false; syncPlay(); for (let i = 0; i < 120; i++) L.tick(S, now); }
function syncLive() { const b = $('#live'); b.hidden = isSim() || !!REPLAY; b.classList.toggle('on', follow); b.textContent = follow ? '● Live' : '○ Live'; }
function resetReplay() { S = new Replay(G, {onBorn: (b, p) => L.place(b, p), onAnomaly: toast}); }
function seek(t: number) {
  t = Math.max(0, Math.min(t, G.endT));
  if (t < S.t) { resetReplay(); S.quiet = true; }
  S.advance(t); S.quiet = false;
}

// Cross-run library: simulate LIB_RUNS-1 more swarms with the same settings (different seeds), one per timer
// tick so the UI stays responsive, then merge their habits. Cached per setting.
const libCache = new Map<string, HabitSummary[]>();
let libJob = 0, LIB: LibraryEntry[] | null = null, libDone = 0;
function startLibrary() {
  const job = ++libJob, fail = $<HTMLInputElement>('#fail').checked, fz = FUZZ();
  const runs: {habits: HabitSummary[]}[] = [{habits: G.habits.map(summarizeHabit)}];
  const seeds = Array.from({length: LIB_RUNS - 1}, (_, i) => (seed + 1 + i * 7919) >>> 0);
  LIB = null; libDone = 1; panelKey.lib = '';
  const step = () => {
    if (job !== libJob) return;
    if (runs.length < LIB_RUNS) {
      const sd = seeds[runs.length - 1], key = [arch, fail, size, fz, sd].join('|');
      let habits = libCache.get(key);
      if (!habits) { habits = analyze(generate(sd, {failures: fail, arch, target: size}), {fuzz: fz}).habits.map(h => ({...summarizeHabit(h), id: undefined})); libCache.set(key, habits); }
      runs.push({habits}); libDone = runs.length; panelKey.lib = '';
      setTimeout(step, 0); return;
    }
    LIB = mineLibrary(runs, {fuzz: fz}); panelKey.lib = ''; panelKey.hab = '';
  };
  setTimeout(step, 30);
}

// ---------------- highlight / tracing ----------------
function computeHL(force = false) {
  let key: string, r: TraceResult, kind: HighlightKind;
  if (focusMotif != null) {
    const m = G.habits[focusMotif], nodes = new Map<AgentId, number>(), edges: TraceResult['edges'] = [];
    for (const inst of m.insts) {
      if (inst.t1 > now) break;
      nodes.set(inst.P, 0); inst.members.forEach(n => nodes.set(n, 0));
      for (const k of inst.pairs) { const [a, b] = pairOf(k); edges.push({from: a, to: b, d: 0}); }
    }
    r = {nodes, edges}; kind = 'motif'; key = 'm' + focusMotif;
  } else if (focusRes) {
    const res = S.res.get(focusRes), nodes = new Map<AgentId, number>(); if (res) for (const n of res.readers) nodes.set(n, 0);
    r = {nodes, edges: []}; kind = 'res'; key = 'r' + focusRes;
  } else if (sel != null) {
    if (pathTo != null) { r = shortestPath(G, S, sel, pathTo); kind = 'path'; }
    else {
      kind = mode;
      r = mode === 'back' ? traceBack(G, sel, now, hops) : mode === 'fwd' ? traceFwd(G, sel, hops, now) : mode === 'lineage' ? lineage(G, S, sel) : neighbors(G, S, sel);
    }
    key = [sel, mode, hops, pathTo].join('|');
  } else { hl = null; hlKey = ''; return; }
  const t0 = key === hlKey && !force && hl ? hl.t0 : performance.now();
  hl = {...r, kind, col: HL_COL[kind], t0}; hlKey = key; hlAt = now;
}

// ---------------- rendering ----------------
let W = 0, H = 0, DPR = 1, fitS = 1, edgeThr = 200, ltpThr = 0.6, autoCam = true, edgesDrawn = 0;
/** Pathway colours by long-term strength: fresh (cool blue) .. well-worn, myelinated (warm white-gold). */
const MYELIN = ['#9cc7ff', '#a9cdf5', '#c3d3df', '#dcd6bf', '#f0d9a0', '#ffe6a8'];
const cam = {x: 0, y: 0, s: 1};
const glR = createWebGL($<HTMLCanvasElement>('#gl'), () => setRenderer('2d')), cR = createCanvas2D(ctx);
let rend: Backend = glR ?? cR;
function setRenderer(k: string) {
  rend = k === 'gl' && glR ? glR : cR;
  $('#gl').style.display = rend === glR ? 'block' : 'none';
  $<HTMLSelectElement>('#rend').value = rend.kind;
}
if (!glR) { const o = $<HTMLOptionElement>('#rend option[value="gl"]'); o.disabled = true; o.textContent = 'WebGL (unavailable)'; }

function refit() {
  if (!L) return;
  const prev = fitS; fitS = Math.min(W / (L.rx * 2 + 80), H / (L.ry * 2 + 80)) || 1;
  if (cam.s === prev || cam.s === 1) cam.s = fitS;
}
function resize() {
  const r = $('#stage').getBoundingClientRect(); DPR = Math.min(devicePixelRatio || 1, 2);
  W = r.width; H = r.height; cv.width = W * DPR; cv.height = H * DPR;
  glR?.resize?.(W * DPR, H * DPR);
  refit();
  if (G) buildStrip();
}
new ResizeObserver(resize).observe($('#stage'));
const toWorld = (mx: number, my: number) => ({x: (mx - W / 2) / cam.s + cam.x, y: (my - H / 2) / cam.s + cam.y});

function autoFrame(snap = false) {
  if (!autoCam) return;
  const b = L.bounds(S); if (!b) return; // nothing born yet
  const bw = Math.max(260, b.x1 - b.x0), bh = Math.max(200, b.y1 - b.y0);
  const ts = Math.min(W / (bw + 160), H / (bh + 150), fitS * 3), tx = (b.x0 + b.x1) / 2, ty = (b.y0 + b.y1) / 2, k = snap ? 1 : 0.04;
  cam.s += (ts - cam.s) * k; cam.x += (tx - cam.x) * k; cam.y += (ty - cam.y) * k;
}

function draw() {
  const N = G.agents.length, A = G.agents, {X, Y} = L, s = cam.s, px = 1 / s, Tn = performance.now(), R = rend;
  const view: View = {...cam, W, H, DPR};
  R.begin(view); R.layer(false);
  const dim = hl ? 0.22 : 1;
  if (brainShape) { // brain silhouette: soft tissue, rim, folds
    R.blob(-L.rx * 0.02, L.ry * 0.05, L.rx * 1.02, L.ry * 0.92, BACKDROP, '#28467a', 0.9);
    for (const c of brainShape.rim) polyline(R, c, 1.3, '#6f93d6', 0.42 * (hl ? 0.6 : 1));
    for (const c of brainShape.folds) polyline(R, c, 0.9, '#6f93d6', 0.2 * (hl ? 0.6 : 1));
  } else R.blob(0, 0, L.rx * 1.15, L.ry * 1.15, BACKDROP, '#28467a', 1);
  // In the brain view most links cross between regions, so lines fade as there are more of them (else a white mass)
  const dens = L.brain ? Math.max(0.07, Math.min(1, 300 / Math.max(1, edgesDrawn))) : 1;
  // lineage (dendrites); in the brain view passive nodes are linked by their synapses instead
  for (let i = 0; i < N; i++) { const p = A[i].parent >= 0 ? A[i].parent : L.brain ? -1 : S.home[i]; if (!S.born[i] || p < 0) continue; R.line(X[p], Y[p], X[i], Y[i], 0.7, TEAM_COL[Math.max(0, A[i].team) % TEAM_COL.length], 0.17 * dim * dens); }
  // synapses, drawn as curved axons. Width/alpha = short-term traffic (decayed tokens); colour and extra width =
  // long-term strength (repeated use "myelinates" a pathway; unused ones fade and are pruned). Adaptive thresholds
  // keep a renderer-dependent number visible.
  const BW = [[0.5, 0.14], [1.1, 0.24], [2, 0.36], [3.4, 0.5]], redA = (0.3 + 0.15 * Math.sin(Tn * 0.01)) * dim, thr = edgeThr, lthr = ltpThr;
  const seg = R.kind === 'gl' ? (S.edges.size < 6000 ? 10 : 4) : S.edges.size < 900 ? 10 : 1;
  let drawn = 0;
  for (const e of S.edges.values()) {
    const w = S.edgeWeight(e, now), h = S.edgeStrength(e, now); if (w < thr && h < lthr) continue;
    drawn++;
    if (L.brain ? S.anom[e.a] && S.anom[e.b] : S.anom[e.a] || S.anom[e.b]) { axon(R, e.a, e.b, seg, 1.2, '#ff3b3b', redA); continue; }
    const b = w < thr ? -1 : w < thr * 4 ? 0 : w < thr * 16 ? 1 : w < thr * 48 ? 2 : 3;
    const my = Math.min(MYELIN.length - 1, Math.floor(Math.log2(1 + h) / 5 * MYELIN.length)); // 0 fresh .. 5 well-worn
    const width = Math.max(b < 0 ? 0.4 : BW[b][0], 0.5 + my * 0.5), al = Math.max(b < 0 ? 0 : BW[b][1], 0.1 + my * 0.09);
    if (my >= 3 && seg > 1) axon(R, e.a, e.b, seg, width * 3, MYELIN[my], al * 0.18 * dim * dens); // sheath glow (skipped when drawing straight, i.e. huge graphs on Canvas 2D)
    axon(R, e.a, e.b, seg, width, MYELIN[my], al * dim * dens);
  }
  const tgt = EDGE_TARGET[R.kind]; edgesDrawn = drawn;
  edgeThr = drawn > tgt ? edgeThr * 1.08 : drawn < tgt * 0.6 ? Math.max(60, edgeThr * 0.95) : edgeThr;
  ltpThr = drawn > tgt ? ltpThr * 1.08 : drawn < tgt * 0.6 ? Math.max(0.6, ltpThr * 0.95) : ltpThr;

  R.layer(true);
  if (showHabits && !hl) { // habit pathways ("myelin"): every completed instance of a mined habit
    for (const m of G.habits) for (const inst of m.insts) {
      if (inst.t1 > now) break;
      for (const k of inst.pairs) { const [a, b] = pairOf(k); R.line(X[a], Y[a], X[b], Y[b], 3.2, '#f5c451', 0.07 * dens); R.line(X[a], Y[a], X[b], Y[b], 0.8, '#f5c451', 0.4 * dens); }
    }
  }
  const pr = Math.max(6, 9 * px); // impulses travel the axon, then flash where they land
  for (const e of S.recent) {
    const p = (now - e.t) / PULSE; if (p < 0 || p >= 1 + LAND) continue;
    const col = S.anom[e.a] === 1 ? '#ff3b3b' : S.anom[e.a] === 2 ? '#ff4fd8' : KIND_COL[e.kind] || '#7cc4ff';
    if (p >= 1) { const q = (p - 1) / LAND, r = pr * (0.8 + q * 1.6); R.blob(X[e.b], Y[e.b], r, r, GLOW, col, (1 - q) * 0.55 * dim); continue; }
    const r = pr * (S.anom[e.a] ? 1.3 : 1), [x, y] = along(e.a, e.b, p);
    R.blob(x, y, r, r, GLOW, col, 0.9 * dim);
  }
  for (const e of S.spawns) { // births
    const q = (now - e.t) / 700; if (q < 0 || q > 1) continue;
    const r = 3 + q * 16; R.blob(X[e.b], Y[e.b], r, r, RING, colorOf(e.b), (1 - q) * 0.8 * dim, 1.2 * px);
  }
  const flick = 0.5 + 0.5 * Math.sin(Tn * 0.05), slow = 0.5 + 0.5 * Math.sin(Tn * 0.006);
  for (let i = 0; i < N; i++) { // glows
    if (!S.born[i]) continue;
    const an = S.anom[i], a = Math.min(S.activity(i, now), 3);
    if (L.brain && !an && !S.retired[i] && G.actor[i] && a < 0.3) { // idle but alive: slow breathing
      const r = A[i].role === 'main' ? 16 : 9, br = 0.5 + 0.5 * Math.sin(Tn * 0.0016 + i * 1.7);
      R.blob(X[i], Y[i], r * (0.85 + br * 0.3), r * (0.85 + br * 0.3), GLOW, colorOf(i), (0.06 + br * 0.1) * dim);
    }
    if (!an && (S.retired[i] || a < 0.04)) continue;
    let col = colorOf(i), al = 0.18 + a * 0.22, r = (A[i].role === 'lead' || A[i].role === 'main' ? 13 : A[i].team === -1 ? 26 : 8) * (0.6 + a * 0.3);
    if (an === 1) { col = ANOM_COL.runaway; al = 0.3 + slow * 0.4; r = 12; }
    else if (an === 2) { col = ANOM_COL.seizure; al = 0.25 + flick * 0.7; r = 16; }
    else if (an === 3) continue;
    else if (an === 4) { col = ANOM_COL.duplicate; al = 0.35 + slow * 0.4; r = 14; }
    r = Math.max(r, 4 * px);
    R.blob(X[i], Y[i], r, r, GLOW, col, Math.min(1, al) * dim);
  }
  R.layer(false); // neuron bodies
  const bodyDim = hl ? 0.35 : 1;
  let maxFile = 1; if (L.brain) for (let i = 0; i < N; i++) if (S.born[i] && A[i].role === 'file' && S.traffic[i] > maxFile) maxFile = S.traffic[i];
  for (let i = 0; i < N; i++) {
    if (!S.born[i]) continue;
    const an = S.anom[i], role = A[i].role;
    let col = colorOf(i), al = 0.95;
    if (an === 1) col = ANOM_COL.runaway; else if (an === 2) { col = ANOM_COL.seizure; al = 0.5 + flick * 0.5; } else if (an === 3) col = '#6b7280';
    else if (an === 4) col = ANOM_COL.duplicate;
    else if (S.retired[i]) al = 0.28;
    if (L.brain && role === 'file' && !an) { // memory: bigger and brighter the more a file is used
      const u = Math.sqrt(S.traffic[i] / maxFile), r = Math.max(2.6 + u * 4.5, 1.3 * px);
      R.blob(X[i], Y[i], r, r, DIAMOND, col, (0.35 + 0.6 * u) * bodyDim); continue;
    }
    const r = Math.max(role === 'board' ? 10 : role === 'main' ? 7 : A[i].team === -1 ? 9 : role === 'tool' ? 5 : role === 'file' ? 4.5 : role === 'lead' || role === 'peer' ? 4.2 : 2.4, 1.3 * px);
    R.blob(X[i], Y[i], r, r, A[i].team === -2 ? DIAMOND : DISC, col, al * bodyDim);
  }
  if (hl) { // highlight overlay, revealed hop by hop
    const el = Tn - hl.t0, staged = hl.kind !== 'motif' && hl.kind !== 'res';
    R.layer(true);
    for (const e of hl.edges) {
      const rv = staged ? e.d * STEP : 0; if (el < rv) continue;
      R.line(X[e.from], Y[e.from], X[e.to], Y[e.to], 1.4, hl.col, 0.7);
      const q = (el - rv) / STEP;
      if (staged && q < 1) { // impulse: backward for trace-back, forward otherwise
        const [s0, s1] = hl.kind === 'back' ? [e.to, e.from] : [e.from, e.to], r = Math.max(7, 10 * px);
        R.blob(X[s0] + (X[s1] - X[s0]) * q, Y[s0] + (Y[s1] - Y[s0]) * q, r, r, GLOW, hl.col, 1);
      }
    }
    for (const [n, d] of hl.nodes) { if ((staged && el < d * STEP) || !S.born[n]) continue; const r = Math.max(8, 11 * px); R.blob(X[n], Y[n], r, r, GLOW, hl.col, 0.9); }
    R.layer(false);
    for (const [n, d] of hl.nodes) { if ((staged && el < d * STEP) || !S.born[n]) continue; const r = Math.max(2.6, 1.8 * px); R.blob(X[n], Y[n], r, r, DISC, '#ffffff', 1); }
  }
  R.layer(false);
  if (sel != null) R.blob(X[sel], Y[sel], 9 * px + 3, 9 * px + 3, RING, '#ffffff', 1, 1.5 * px);
  if (pathTo != null) R.blob(X[pathTo], Y[pathTo], 9 * px + 3, 9 * px + 3, RING, HL_COL.path, 1, 1.5 * px);
  R.end();
  drawLabels();
}

/** The curved axon between two nodes, as line segments (seg = 1 draws it straight). */
function axon(R: Backend, a: AgentId, b: AgentId, seg: number, w: number, col: string, al: number) {
  const {X, Y} = L;
  if (seg <= 1) { R.line(X[a], Y[a], X[b], Y[b], w, col, al); return; }
  const lo = Math.min(a, b), hi = Math.max(a, b), [cx, cy] = bend(lo, hi, X[lo], Y[lo], X[hi], Y[hi]);
  let px0 = X[lo], py0 = Y[lo];
  for (let k = 1; k <= seg; k++) { const [x, y] = onCurve(X[lo], Y[lo], cx, cy, X[hi], Y[hi], k / seg); R.line(px0, py0, x, y, w, col, al); px0 = x; py0 = y; }
}
/** Position of an impulse travelling a → b, fraction p of the way, on the same curve the axon is drawn with. */
function along(a: AgentId, b: AgentId, p: number): [number, number] {
  const {X, Y} = L, lo = Math.min(a, b), hi = Math.max(a, b), [cx, cy] = bend(lo, hi, X[lo], Y[lo], X[hi], Y[hi]);
  return onCurve(X[lo], Y[lo], cx, cy, X[hi], Y[hi], a === lo ? p : 1 - p);
}
function polyline(R: Backend, pts: [number, number][], w: number, col: string, al: number) {
  for (let k = 1; k < pts.length; k++) R.line(pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1], w, col, al);
}

function drawLabels() { // screen-space text on the 2D canvas (over the WebGL canvas when that is active)
  const N = G.agents.length, A = G.agents, {X, Y} = L, s = cam.s;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.globalAlpha = 1; ctx.textAlign = 'center';
  if (rend.kind === 'gl') ctx.clearRect(0, 0, W, H);
  const scr = (i: AgentId) => [(X[i] - cam.x) * s + W / 2, (Y[i] - cam.y) * s + H / 2] as const;
  if (L.anchored && s < fitS * 3.2) { // region names
    ctx.font = '600 12px ui-sans-serif,system-ui,sans-serif';
    const sums = G.groups.map(() => [0, 0, 0]);
    for (let i = 0; i < N; i++) if (S.born[i] && A[i].team >= 0) { const t = sums[A[i].team]; t[0] += X[i]; t[1] += Y[i]; t[2]++; }
    sums.forEach(([sx, sy, n], t) => {
      if (n < 3) return;
      const cx = sx / n, cy = sy / n, d = Math.hypot(cx, cy) || 1, k = L.rx / 560;
      const x = Math.max(60, Math.min(W - 60, (cx + cx / d * 95 * k - cam.x) * s + W / 2)), y = Math.max(84, Math.min(H - 40, (cy + cy / d * 80 * k - cam.y) * s + H / 2));
      ctx.fillStyle = rgba(TEAM_COL[t % TEAM_COL.length], 0.55 * (hl ? 0.5 : 1)); ctx.fillText(G.groups[t].toUpperCase(), x, y);
    });
  }
  if (L.brain) { // region names, for regions that have something in them
    const seen = new Set<RegionKey>(); for (let i = 0; i < N; i++) if (S.born[i]) seen.add(L.region![i]);
    for (const k of seen) {
      const r = REGIONS[k], [nx, ny] = labelAt(k), x = (nx * L.rx - cam.x) * s + W / 2, y = (ny * L.ry - cam.y) * s + H / 2;
      ctx.font = '600 12px ui-sans-serif,system-ui,sans-serif'; ctx.fillStyle = rgba(r.col, 0.7 * (hl ? 0.5 : 1)); ctx.fillText(r.label, x, y);
      ctx.font = '10px ui-sans-serif,system-ui,sans-serif'; ctx.fillStyle = `rgba(148,163,184,${hl ? 0.35 : 0.65})`; ctx.fillText(r.area, x, y + 13);
    }
  }
  if (!L.anchored) { // label the hubs that emerged
    const top: AgentId[] = [];
    const maxTop = L.brain && G.nAgents > 50 ? 3 : 7;
    for (let i = 0; i < N; i++) { if (!S.born[i] || S.deg[i] < 3) continue; top.push(i); top.sort((a, b) => S.deg[b] - S.deg[a]); if (top.length > maxTop) top.pop(); }
    ctx.font = '600 11px ui-sans-serif,system-ui,sans-serif';
    for (const i of top) { const [x, y] = scr(i); ctx.fillStyle = `rgba(226,232,240,${hl ? 0.4 : 0.85})`; ctx.fillText(`${agentLbl(i)} · ${S.deg[i]} links`, x, y - 14); }
  }
  const labelSet = new Set<AgentId>();
  if (sel != null) labelSet.add(sel); if (pathTo != null) labelSet.add(pathTo);
  if (hl && hl.nodes.size <= 30) for (const n of hl.nodes.keys()) labelSet.add(n);
  if (s > fitS * 5) { let c = 0; for (let i = 0; i < N && c < 250; i++) { if (!S.born[i]) continue; const [x, y] = scr(i); if (x > -20 && y > -20 && x < W + 20 && y < H + 20) { labelSet.add(i); c++; } } }
  ctx.font = '11px ui-sans-serif,system-ui,sans-serif';
  for (const i of labelSet) { if (!S.born[i]) continue; const [x, y] = scr(i); ctx.fillStyle = i === sel ? '#ffffff' : 'rgba(203,213,225,.85)'; ctx.fillText(agentLbl(i), x, y - 10); }
}

// ---------------- timeline strip ----------------
let stripBg: HTMLCanvasElement | null = null;
function buildStrip() {
  const c = $<HTMLCanvasElement>('#strip'), w = c.clientWidth, h = c.clientHeight; if (!w) return;
  c.width = w * DPR; c.height = h * DPR;
  const off = document.createElement('canvas'); off.width = c.width; off.height = c.height;
  const x = off.getContext('2d')!; x.scale(DPR, DPR);
  const B = Math.max(50, Math.floor(w / 2)), alive = new Float32Array(B), msgs = new Float32Array(B), delta = new Float32Array(B), bw = G.endT / B;
  for (const e of G.events) { const b = Math.min(B - 1, Math.floor(e.t / bw)); if (e.k === 'spawn' || (e.k === 'join' && isActor(G.agents[e.a]))) delta[b]++; else if (e.k === 'retire') delta[b]--; else if (e.k === 'msg') msgs[b]++; }
  let cur = 0; for (let b = 0; b < B; b++) { cur += delta[b]; alive[b] = cur; }
  const mA = Math.max(1, ...alive), mM = Math.max(1, ...msgs);
  x.fillStyle = 'rgba(124,196,255,0.16)'; x.strokeStyle = 'rgba(124,196,255,0.6)'; x.lineWidth = 1;
  x.beginPath(); x.moveTo(0, h); for (let b = 0; b < B; b++) x.lineTo(b / B * w, h - alive[b] / mA * (h - 4)); x.lineTo(w, h); x.fill();
  x.beginPath(); for (let b = 0; b < B; b++) { if (b) x.lineTo(b / B * w, h - alive[b] / mA * (h - 4)); else x.moveTo(0, h - alive[0] / mA * (h - 4)); } x.stroke();
  x.fillStyle = 'rgba(158,240,26,0.35)';
  for (let b = 0; b < B; b++) { const hh = msgs[b] / mM * (h * 0.5); x.fillRect(b / B * w, h - hh, Math.max(1, w / B - 0.5), hh); }
  for (const a of G.anomalies) { x.fillStyle = ANOM_COL[a.type]; x.fillRect(a.t / G.endT * w - 1, 0, 2, h); }
  stripBg = off;
}
function drawStrip() {
  const c = $<HTMLCanvasElement>('#strip'), x = c.getContext('2d')!, w = c.width / DPR, h = c.height / DPR;
  x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, c.width, c.height);
  if (stripBg) x.drawImage(stripBg, 0, 0);
  x.setTransform(DPR, 0, 0, DPR, 0, 0);
  const px = now / G.endT * w; x.fillStyle = 'rgba(255,255,255,0.06)'; x.fillRect(px, 0, w - px, h);
  x.fillStyle = '#fff'; x.fillRect(px - 0.75, 0, 1.5, h);
}

// ---------------- panels ----------------
let panelKey: Record<string, string> = {}, lastPanel = 0;
const setIf = (id: string, key: string, fn: () => void) => { if (panelKey[id] !== key) { panelKey[id] = key; fn(); } };
function renderPanels() {
  let msgs = 0; for (const e of S.recent) if (now - e.t < 1000) msgs++;
  const anomN = S.anoms.length;
  $('#stats').innerHTML = `<b>${S.nBorn - S.nRetired}</b> alive · <b>${S.nBorn}</b>/${G.nAgents} spawned · <b>${Math.round(msgs / (PULSE / 1000))}</b> msg/s · <b>${fmtTok(S.totalTok)}</b> tokens` +
    (S.hub >= 0 ? ` · busiest: <b>${esc(agentLbl(S.hub))}</b> (${Math.round(100 * S.traffic[S.hub] / Math.max(1, S.nMsg))}% of msgs)` : '') +
    (anomN ? ` · <span class="bad">${anomN} anomal${anomN === 1 ? 'y' : 'ies'}</span>` : '');
  const wall = wallClock(G, now);
  $('#time').textContent = wall != null ? new Date(wall).toLocaleTimeString() + (follow ? ' · live' : ` · ${fmtT(now)} / ${fmtT(G.endT)} replay`) : fmtT(now) + ' / ' + fmtT(G.endT);

  const infoKey = sel == null ? 'none' : [sel, mode, hops, pathTo, S.sent[sel], S.recv[sel], S.retired[sel], S.anom[sel], S.born[sel], focusMotif, focusRes].join('|');
  setIf('insp', infoKey, renderInspector);
  const hlText = !hl ? '' : hl.none ? 'No connection between these two agents yet.' :
    hl.kind === 'path' ? `Shortest path: ${hl.nodes.size - 1} hop${hl.nodes.size === 2 ? '' : 's'}` :
    hl.kind === 'back' ? `Trace back reached <b>${hl.nodes.size - 1}</b> upstream agents within ${hops} hops (time-ordered: only messages that arrived before this moment)` :
    hl.kind === 'fwd' ? `Influence reached <b>${hl.nodes.size - 1}</b> downstream agents within ${hops} hops so far` :
    hl.kind === 'lineage' ? `${hl.nodes.size - 1} ancestors + descendants` :
    hl.kind === 'nbr' ? `${hl.nodes.size - 1} direct connections` : '';
  const hi = document.querySelector('#hlinfo'); if (hi && hi.innerHTML !== hlText) hi.innerHTML = hlText;

  // habits in this run
  const counts = G.habits.map(m => { let c = 0; for (const x of m.insts) { if (x.t1 > now) break; c++; } return c; });
  $('#habCount').textContent = String(counts.filter(c => c > 0).length || '');
  setIf('hab', counts.join(',') + '|' + focusMotif + '|' + fuzzOn + '|' + !!LIB, () => {
    $('#fuzzHint').textContent = fuzzOn ? 'near-identical sequences count as one habit' : 'every small difference is a separate habit';
    const fmtDiff = (d: {plus: string[]; minus: string[]}) => [...d.plus.map(t => `<span class="plus">+ ${esc(t)}</span>`), ...d.minus.map(t => `<span class="minus">− ${esc(t)}</span>`)].join(', ') || 'same steps, different order';
    $('#habList').innerHTML = G.habits.map((m, i) => {
      if (!counts[i]) return '';
      const grouped = new Map<string, number>(); // variants that make the same change at different points are shown once
      for (const v of m.variants.slice(1)) { const k = fmtDiff(v.diff); grouped.set(k, (grouped.get(k) || 0) + v.n); }
      const vs = [...grouped].map(([html, n]) => ({html, n})).filter(v => v.n >= 2).sort((a, b) => b.n - a.n).slice(0, 4);
      const le = LIB?.find(e => e.cur === i);
      return `<li data-m="${i}" class="${focusMotif === i ? 'on' : ''}">
        <span class="badge">${m.letter}</span>${esc(m.name)}${counts[i] >= 10 ? '<span class="skill">skill candidate</span>' : ''}
        <div class="meta">${counts[i]}× · ${m.seq.length} steps · ~${fmtTok(m.avgTok)} tokens each · ${fmtTok(counts[i] * m.avgTok)} total</div>
        <div class="meta">${m.variants.length > 1 ? `${m.variants.length} variants, ${Math.round(m.sim * 100)}% alike on average` : 'one exact form'}${le ? ` · seen in ${le.nRuns}/${LIB_RUNS} runs` : ''}</div>
        ${focusMotif === i ? `<div class="seq">${m.steps.map(esc).join('<br>→ ')}</div>${vs.length ? `<div class="var">${vs.map(v => `variant ×${v.n}: ${v.html}`).join('<br>')}</div>` : ''}` : ''}</li>`;
    }).join('') || '<li class="hint" style="cursor:default">No pattern has repeated 5+ times yet…</li>';
  });
  // habits across runs
  setIf('lib', (LIB ? 'done' : libDone) + '|' + focusMotif, () => {
    $('#libCount').textContent = LIB ? String(LIB.length) : '';
    if (!LIB) { $('#libHint').textContent = `Simulating more swarms with the same settings… ${libDone}/${LIB_RUNS}`; $('#libList').innerHTML = ''; return; }
    $('#libHint').textContent = `${LIB_RUNS} swarms, same settings, different seeds. This run is the outlined square. A habit every swarm forms is worth packaging as a reusable skill; one only some swarms form is a local quirk.`;
    $('#libList').innerHTML = LIB.map(e => {
      const tag = e.nRuns === LIB_RUNS ? '<span class="tag every">every run</span>' : e.nRuns === 1 ? '<span class="tag one">one run</span>' : '<span class="tag some">some runs</span>';
      const dots = Array.from({length: LIB_RUNS}, (_, r) => `<i class="${e.runs.has(r) ? 'on' : ''} ${r === 0 ? 'me' : ''}"></i>`).join('');
      const m = e.cur != null ? G.habits[e.cur] : null;
      return `<li ${m ? `data-m="${e.cur}"` : 'style="cursor:default"'} class="${m && focusMotif === e.cur ? 'on' : ''}">
        ${m ? `<span class="badge">${m.letter}</span>` : ''}${esc(e.name)}${tag}
        <div class="meta"><span class="dots">${dots}</span>${e.nRuns}/${LIB_RUNS} runs · ${e.total.toLocaleString()} times · ~${fmtTok(e.avgTok)} tokens each${m ? '' : ' · not in this run'}</div></li>`;
    }).join('');
  });
  // anomalies
  $('#anCount').textContent = String(anomN || '');
  setIf('an', String(anomN), () => {
    $('#anList').innerHTML = S.anoms.slice().reverse().map(a => `<li data-a="${G.anomalies.indexOf(a)}"><span class="atype ${a.type}">${a.type}</span>${esc(a.text)}<div class="meta">${fmtT(a.t)} · ${esc(groupName(a.focus))}</div></li>`).join('') ||
      '<li class="hint" style="cursor:default">None yet.</li>';
  });
  // redundant reads
  const res = [...S.res.values()].sort((a, b) => b.readers.size - a.readers.size).slice(0, 8);
  $('#resCount').textContent = res.length ? res[0].readers.size + '×' : '';
  setIf('res', res.map(r => r.name + r.readers.size).join() + '|' + focusRes, () => {
    $('#resList').innerHTML = res.map(r => `<li data-r="${esc(r.name)}" class="${focusRes === r.name ? 'on' : ''}"><span class="res">${esc(r.name)}</span>
      <div class="meta">read by ${r.readers.size} agents · ${fmtTok(r.tok)} tokens · ${fmtTok(r.tok - r.tok / r.n)} avoidable with shared memory</div></li>`).join('') ||
      '<li class="hint" style="cursor:default">No reads yet.</li>';
  });
}
function renderInspector() {
  const el = $('#insp');
  if (sel == null) { el.innerHTML = '<div class="hint">Click a neuron to trace it. Shift-click a second neuron for the shortest path between them. Drag to pan, scroll to zoom.</div>'; return; }
  const x = sel, a = G.agents[x], st = S.anom[x] ? ANOM_NAMES[S.anom[x] - 1] : !S.born[x] ? 'unborn' : S.retired[x] ? 'retired' : 'alive';
  const insts = G.instByAgent.get(x) || [];
  const habits = [...new Set(insts.map(i => i.motif!))].map(mi => {
    const mm = G.habits[mi], idx = mm.insts.findIndex(i => i.P === x || i.members.includes(x));
    return `<span class="badge" data-m="${mi}" style="cursor:pointer">${mm.letter}</span>${G.kids[x].length ? `ran ${insts.filter(i => i.motif === mi).length}×` : `instance ${idx + 1} of ${mm.insts.length}`}`;
  }).join(' &nbsp; ');
  const kidsBorn = G.kids[x].filter(k => S.born[k]).length;
  el.innerHTML = `<div class="name" style="color:${colorOf(x)}">${esc(agentLbl(x))}<span class="status st-${st}">${st}</span></div>
    <div class="desc">${esc(groupName(x))} · depth ${a.depth}${a.parent >= 0 ? ` · spawned by <a data-go="${a.parent}">${esc(agentLbl(a.parent))}</a>` : a.role === 'board' ? ' · shared memory' : a.role === 'file' ? ' · file (shared by every agent that touches it)' : a.role === 'tool' ? ' · tool' : a.role === 'user' ? ' · the human' : ' · joined on its own'} · ${S.deg[x]} partners · ${kidsBorn} child${kidsBorn === 1 ? '' : 'ren'}</div>
    <div class="stats"><div><span>sent</span>${S.sent[x]}</div><div><span>received</span>${S.recv[x]}</div><div><span>tokens</span>${fmtTok(S.tok[x])}</div><div><span>born</span>${fmtT(a.born)}</div></div>
    ${pathTo != null ? `<div class="row"><span class="hint">Path to</span> <a data-go="${pathTo}" style="color:${HL_COL.path};cursor:pointer">${esc(agentLbl(pathTo))}</a> <button class="btn" data-clearpath>Clear path</button></div>` :
    `<div class="row"><div class="seg">${([['back', 'Trace back'], ['fwd', 'Trace forward'], ['lineage', 'Lineage'], ['nbr', 'Neighbours']] as const).map(([m, l]) => `<button data-mode="${m}" class="${mode === m ? 'on' : ''}">${l}</button>`).join('')}</div>
      ${mode === 'back' || mode === 'fwd' ? `<label class="hint">hops <select id="hops">${[1, 2, 3, 4, 5, 6, 8].map(h => `<option ${h === hops ? 'selected' : ''}>${h}</option>`).join('')}</select></label>` : ''}</div>`}
    <div class="hint" id="hlinfo"></div>
    ${habits ? `<div class="row" style="margin-top:8px"><span class="hint">Habits:</span> ${habits}</div>` : ''}
    ${S.why[x] ? `<div class="why">⚠ ${esc(S.why[x]!.text)}</div>` : ''}`;
}

let toastTimer = 0;
function toast(a: AnomalyEvent) {
  if (muteToast) return;
  const t = $('#toast'); t.innerHTML = `⚠ <b>${esc(a.type)}</b> in ${esc(groupName(a.focus))}: ${esc(a.text)}`; t.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = window.setTimeout(() => t.style.display = 'none', 4500);
}
function renderLegend() {
  const kinds: [string, string][] = [['delegate', KIND_COL.delegate], ['report', KIND_COL.report], ['review / fix', KIND_COL.review], ['challenge', KIND_COL.challenge], ['query / reply', KIND_COL.query]];
  if (G.arch === 'leaderless') kinds.push(['take task', KIND_COL.take], ['blackboard post', KIND_COL.post]);
  if (G.arch === 'claude-code') kinds.splice(0, kinds.length, ['prompt', KIND_COL.prompt], ['reply', KIND_COL.reply], ['tool call', KIND_COL.call], ['tool result', KIND_COL.result],
    ['file read', KIND_COL.read], ['file write', KIND_COL.write], ['error', KIND_COL.error], ['subagent delegate / report', KIND_COL.delegate]);
  $('#legend').innerHTML = kinds.map(([l, c]) => `<span style="--k:${c}">${l}</span>`).join('') +
    `<span class="line" style="--k:#f5c451">habit pathway</span>` + ANOM_NAMES.map(k => `<span style="--k:${ANOM_COL[k]}">${k}</span>`).join('');
}

// Same seed, both architectures, compared from their logs alone.
function summarize(t: Trace, anomalies: AnomalyEvent[], habits: Model['habits']) {
  let tok = 0, msgs = 0; const traffic = new Map<AgentId, number>();
  for (const e of t.events) {
    if (e.k === 'read') tok += e.tok;
    if (e.k !== 'msg') continue;
    tok += e.tok; msgs++; for (const x of [e.a, e.b]) traffic.set(x, (traffic.get(x) || 0) + 1);
  }
  let hub = -1; for (const [x, n] of traffic) if (hub < 0 || n > traffic.get(hub)!) hub = x;
  const types: Record<string, number> = {}; anomalies.forEach(x => types[x.type] = (types[x.type] || 0) + 1);
  const habitTok = habits.reduce((s, m) => s + m.insts.reduce((a, i) => a + i.tok, 0), 0);
  return {agents: t.agents.filter(x => x.role !== 'board').length, dur: t.endT, msgs, tok, hubName: hub >= 0 ? agentLabel(t.agents[hub]) : '–',
    hubShare: hub >= 0 ? traffic.get(hub)! / msgs : 0, types, habits: habits.length, habitShare: habitTok / tok};
}
function renderCompare() {
  const archs = ['orch', 'leaderless'] as const;
  const cols = archs.map(ar => {
    if (ar === G.arch) return summarize(G, G.anomalies, G.habits);
    const t = generate(seed, {failures: $<HTMLInputElement>('#fail').checked, arch: ar, target: size}), a = analyze(t, {fuzz: FUZZ()});
    return summarize(t, a.anomalies, a.habits);
  });
  const row = (label: string, f: (c: typeof cols[number]) => string | number) => `<tr><th>${label}</th>${cols.map((c, i) => `<td class="${archs[i] === G.arch ? 'cur' : ''}">${f(c)}</td>`).join('')}</tr>`;
  const an = (t: string) => (c: typeof cols[number]) => c.types[t] || '–';
  $('#cmp').innerHTML = `<table><tr><th></th><th>Orchestrated</th><th>Leaderless</th></tr>
    ${row('Agents', c => c.agents)}${row('Run length', c => fmtT(c.dur))}${row('Messages', c => c.msgs.toLocaleString())}${row('Tokens', c => fmtTok(c.tok))}
    ${row('Busiest node', c => `${esc(c.hubName)}<br><span class="hint">${Math.round(c.hubShare * 100)}% of msgs</span>`)}
    ${row('Runaway', an('runaway'))}${row('Seizure', an('seizure'))}${row('Stalled', an('stalled'))}${row('Duplicate work', an('duplicate'))}
    ${row('Habits found', c => c.habits)}${row('Tokens in habits', c => Math.round(c.habitShare * 100) + '%')}</table>
    <div class="hint" style="margin-top:6px">Both runs are simulated from seed ${seed}, so the numbers reflect this simulation's assumptions. They are not a benchmark. The comparison is computed from each event log alone, so real traces can be compared the same way.</div>`;
}

// ---------------- interaction ----------------
function select(id: AgentId | null, opts: {shift?: boolean} = {}) {
  focusMotif = focusRes = null;
  if (opts.shift && sel != null && id != null && id !== sel) pathTo = id;
  else { sel = id; pathTo = null; }
  computeHL(true);
}
function hit(mx: number, my: number): AgentId | null {
  const w = toWorld(mx, my), R = Math.max(6, 10 / cam.s); let best: AgentId | null = null, bd = R * R;
  for (let i = 0; i < G.agents.length; i++) { if (!S.born[i]) continue; const d = (L.X[i] - w.x) ** 2 + (L.Y[i] - w.y) ** 2; if (d < bd) { bd = d; best = i; } }
  return best;
}
let drag: {x: number; y: number; cx: number; cy: number; moved: boolean} | null = null;
cv.addEventListener('pointerdown', e => { drag = {x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y, moved: false}; cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointermove', e => {
  const r = cv.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, tip = $('#tip');
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) { drag.moved = true; cv.classList.add('drag'); }
    if (drag.moved) { autoCam = false; cam.x = drag.cx - dx / cam.s; cam.y = drag.cy - dy / cam.s; }
    tip.style.display = 'none'; return;
  }
  const h = hit(mx, my);
  if (h == null) { tip.style.display = 'none'; cv.style.cursor = ''; return; }
  cv.style.cursor = 'pointer';
  const st = S.anom[h] ? ANOM_NAMES[S.anom[h] - 1] : S.retired[h] ? 'retired' : 'alive';
  tip.textContent = `${agentLbl(h)} · ${groupName(h)} · ${st}`; tip.style.display = 'block';
  tip.style.left = Math.min(mx + 12, W - tip.offsetWidth - 6) + 'px'; tip.style.top = (my + 14) + 'px';
});
cv.addEventListener('pointerup', e => {
  cv.classList.remove('drag');
  if (drag && !drag.moved) { const r = cv.getBoundingClientRect(); select(hit(e.clientX - r.left, e.clientY - r.top), {shift: e.shiftKey}); }
  drag = null;
});
cv.addEventListener('pointerleave', () => $('#tip').style.display = 'none');
function zoomAt(f: number, mx = W / 2, my = H / 2) {
  autoCam = false;
  const w = toWorld(mx, my), ns = Math.max(fitS * 0.5, Math.min(fitS * 20, cam.s * f));
  cam.s = ns; cam.x = w.x - (mx - W / 2) / ns; cam.y = w.y - (my - H / 2) / ns;
}
cv.addEventListener('wheel', e => { e.preventDefault(); const r = cv.getBoundingClientRect(); zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top); }, {passive: false});
$('#zin').onclick = () => zoomAt(1.4); $('#zout').onclick = () => zoomAt(1 / 1.4);
const fit = () => { autoCam = true; autoFrame(true); };
$('#zfit').onclick = fit;

function syncPlay() { $('#play').textContent = playing ? 'Pause' : 'Play'; }
function togglePlay() { follow = false; syncLive(); if (!playing && now >= G.endT) seek(now = 0); playing = !playing; syncPlay(); }
$('#play').onclick = togglePlay;
$<HTMLSelectElement>('#speed').onchange = e => speed = +(e.target as HTMLSelectElement).value;
$('#habits').onclick = () => { showHabits = !showHabits; $('#habits').classList.toggle('on', showHabits); };
$('#brain').onclick = () => {
  const k = isSim() ? 'sim' : 'real'; brainPref[k] = !brainPref[k]; $('#brain').classList.toggle('on', brainPref[k]);
  L = newLayout(); for (let i = 0; i < G.agents.length; i++) if (S.born[i]) L.place(i, G.agents[i].parent);
  autoCam = true; refit();
};
$('#regen').onclick = () => loadSim(Math.floor(Math.random() * 1e9));
$('#arch').onclick = e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-arch]'); if (!b || b.dataset.arch === arch) return;
  arch = b.dataset.arch as typeof arch; loadSim(seed); autoCam = true;
};
$('#fail').onchange = () => loadSim(seed);
$<HTMLSelectElement>('#source').onchange = e => { const v = (e.target as HTMLSelectElement).value; if (v === 'sim') loadSim(seed); else openSession(v); };
$('#live').onclick = () => { follow = !follow; syncLive(); if (follow) jumpToEnd(); };
$<HTMLSelectElement>('#size').onchange = e => { size = +(e.target as HTMLSelectElement).value; loadSim(seed); autoCam = true; };
$<HTMLSelectElement>('#rend').onchange = e => setRenderer((e.target as HTMLSelectElement).value);
$('#fuzz').onclick = e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-f]'); if (!b || +b.dataset.f! === +fuzzOn) return;
  fuzzOn = b.dataset.f === '1'; focusMotif = null; reanalyze(G, FUZZ());
  document.querySelectorAll('#fuzz [data-f]').forEach(x => x.classList.toggle('on', x === b));
  resetReplay(); S.quiet = true; seek(now); computeHL(true); panelKey = {};
  if (isSim()) { renderCompare(); startLibrary(); }
};
$('#exportReplay').onclick = () => {
  const copy = structuredClone({arch: G.arch, agents: G.agents, events: G.events, endT: G.endT, groups: G.groups, detect: G.detect}) as Trace;
  openExportDialog({trace: copy, sim: isSim(), brain: brainOn(), speed});
};
$('#export').onclick = () => {
  const data = {seed, arch: G.arch, groups: G.groups, agents: G.agents, events: G.events, endT: G.endT};
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], {type: 'application/json'}));
  a.download = `trace-${G.arch}-${seed}.json`; a.click(); URL.revokeObjectURL(a.href);
};
const strip = $('#strip'); let stripDown = false;
const stripSeek = (e: PointerEvent) => { follow = false; syncLive(); const r = strip.getBoundingClientRect(); now = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * G.endT; seek(now); if (hl) computeHL(); };
strip.addEventListener('pointerdown', e => { stripDown = true; strip.setPointerCapture(e.pointerId); stripSeek(e); });
strip.addEventListener('pointermove', e => { if (stripDown) stripSeek(e); });
strip.addEventListener('pointerup', () => stripDown = false);

$('#insp').addEventListener('click', e => {
  const t = e.target as HTMLElement, m = t.closest<HTMLElement>('[data-mode]'), go = t.closest<HTMLElement>('[data-go]'), mo = t.closest<HTMLElement>('[data-m]');
  if (m) { mode = m.dataset.mode as Mode; computeHL(true); }
  else if (go) select(+go.dataset.go!);
  else if (mo) { focusMotif = +mo.dataset.m!; focusRes = null; computeHL(true); }
  else if (t.closest('[data-clearpath]')) { pathTo = null; computeHL(true); }
});
$('#insp').addEventListener('change', e => { const t = e.target as HTMLSelectElement; if (t.id === 'hops') { hops = +t.value; computeHL(true); } });
for (const id of ['#habList', '#libList']) $(id).addEventListener('click', e => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('[data-m]'); if (!li) return;
  const m = +li.dataset.m!; focusMotif = focusMotif === m ? null : m; focusRes = null; computeHL(true);
});
$('#resList').addEventListener('click', e => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('[data-r]'); if (!li) return;
  focusRes = focusRes === li.dataset.r ? null : li.dataset.r!; focusMotif = null; computeHL(true);
});
$('#anList').addEventListener('click', e => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('[data-a]'); if (!li) return;
  const a = G.anomalies[+li.dataset.a!]; playing = false; syncPlay(); seek(now = a.t); mode = 'back'; select(a.focus);
});
document.addEventListener('keydown', e => {
  if (/INPUT|SELECT|TEXTAREA/.test((e.target as HTMLElement).tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'Escape') { sel = pathTo = focusMotif = focusRes = null; computeHL(true); }
  else if (e.key === 'f' || e.key === 'F') fit();
  else if (e.key === 'h' || e.key === 'H') $('#habits').click();
  else if (e.key === 'ArrowRight') { seek(now = Math.min(G.endT, now + 2000)); if (hl) computeHL(); }
  else if (e.key === 'ArrowLeft') { seek(now = Math.max(0, now - 2000)); if (hl) computeHL(); }
});

// ---------------- main loop, perf meter, benchmark ----------------
const perf = {fps: 60, draw: 0, last: performance.now()};
function renderPerf() {
  if (runError) { $('#perf').textContent = runError; return; }
  $('#perf').textContent = `${rend.kind === 'gl' ? 'WebGL' : 'Canvas 2D'} · ${Math.round(perf.fps)} fps · ${perf.draw.toFixed(1)} ms/frame drawing · ${edgesDrawn.toLocaleString()} synapses shown`;
}
let last = performance.now();
function frame(ts: number) {
  const dt = Math.min(ts - last, 50); last = ts;
  applyLive();
  if (follow && now !== G.endT) { seek(now = G.endT); if (hl) computeHL(); }
  if (playing && !stripDown && !follow) {
    now += dt * speed;
    if (now >= G.endT) { now = G.endT; playing = false; syncPlay(); }
    seek(now);
    if (hl && Math.abs(now - hlAt) > 400) computeHL();
  }
  L.tick(S, now); autoFrame();
  const d0 = performance.now(); draw(); perf.draw = perf.draw * 0.9 + (performance.now() - d0) * 0.1;
  perf.fps = perf.fps * 0.9 + (1000 / Math.max(1, ts - perf.last)) * 0.1; perf.last = ts;
  drawStrip();
  if (ts - lastPanel > 200) { lastPanel = ts; renderPanels(); renderPerf(); }
  requestAnimationFrame(frame);
}
/** Run the simulation + layout synchronously to time t (deep links and headless snapshots have no rAF). */
function fastForward(t: number) {
  muteToast = true;
  for (let s = 0; s <= t; s += 100) { seek(now = Math.min(s, t)); L.tick(S, now); L.tick(S, now); }
  seek(now = t); for (let i = 0; i < 60; i++) L.tick(S, now);
  muteToast = false;
}
/** Time N synchronous frames per renderer (draw + GPU flush) at the current moment. */
function bench(frames = 40) {
  const out: Record<string, unknown> = {agents: G.agents.length, arch: G.arch, t: now, alive: S.nBorn - S.nRetired, edges: S.edges.size};
  if (glR) out.gpu = glR.gpuName();
  const t1 = performance.now(); for (let i = 0; i < 20; i++) L.tick(S, now); out.layoutMs = +((performance.now() - t1) / 20).toFixed(2);
  for (const k of ['2d', 'gl'] as const) {
    if (k === 'gl' && !glR) { out.gl = 'unavailable'; continue; }
    setRenderer(k); edgeThr = 200;
    for (let i = 0; i < 40; i++) draw(); // let the adaptive threshold settle
    rend.sync();
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) { draw(); rend.sync(); }
    out[k] = {ms: +((performance.now() - t0) / frames).toFixed(2), synapses: edgesDrawn};
  }
  return out;
}

// Deep links: ?seed=7&arch=leaderless&n=2500&t=30&sel=12&mode=back&hops=4&motif=0&zoom=2&gl=0&fuzzy=0&bench=1
resize();
const qp = new URLSearchParams(location.search);
if (qp.get('arch') === 'leaderless') arch = 'leaderless';
if (qp.has('brain')) brainPref.real = brainPref.sim = qp.get('brain') !== '0';
if (qp.has('n')) { size = +qp.get('n')!; $<HTMLSelectElement>('#size').value = String(size); }
if (qp.get('fuzzy') === '0') { fuzzOn = false; document.querySelectorAll<HTMLElement>('#fuzz [data-f]').forEach(b => b.classList.toggle('on', b.dataset.f === '0')); }
setRenderer(qp.get('gl') === '0' ? '2d' : 'gl');
setSpeed(speed);
if (REPLAY) { // a shared replay file: its own trace, no simulator, no server
  source = 'replay'; if (!qp.has('brain')) brainPref.real = REPLAY.brain; setSpeed(REPLAY.speed);
  for (const id of ['#source', '#live', '#export', '#exportReplay', '#reportLink', '#runsLink', '#simCtl', '#simCtl2', '#arch']) $(id).hidden = true;
  load(REPLAY.trace);
} else {
  loadSim(qp.has('seed') ? +qp.get('seed')! : seed);
  void listSessions().then(() => { const id = qp.get('session'); if (id) openSession(id); });
}
fit();
if (qp.has('t') || qp.has('bench')) {
  fastForward(qp.has('t') ? Math.min(+qp.get('t')! * 1000, G.endT) : G.peakT); playing = false; syncPlay();
  if (qp.has('mode')) mode = qp.get('mode') as Mode;
  if (qp.has('hops')) hops = +qp.get('hops')!;
  if (qp.has('sel')) select(+qp.get('sel')!);
  if (qp.has('motif')) { focusMotif = +qp.get('motif')!; computeHL(true); }
  if (qp.has('zoom')) { autoFrame(true); zoomAt(+qp.get('zoom')!, W / 2, H / 2); }
  const h0 = hl as Highlight | null; if (h0) h0.t0 = -1e9; // skip the reveal animation in snapshots
  if (!qp.has('zoom')) { autoCam = true; autoFrame(true); }
  draw(); drawStrip(); renderPanels(); renderPerf();
  if (qp.has('bench')) {
    const r = bench(), el = document.createElement('pre'); el.id = 'bench'; el.textContent = JSON.stringify(r);
    el.style.cssText = 'position:absolute;right:12px;top:48px;z-index:5;background:#000c;padding:6px;font-size:11px;margin:0';
    $('#stage').appendChild(el); console.log('BENCH', JSON.stringify(r));
  }
}
requestAnimationFrame(frame);
