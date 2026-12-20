// Reduces a trace to what may be shared outside the machine. The result is built field by field from an allow-list;
// objects are never copied whole, so a field added to the event format later is not shared by accident.
// Pure: no Node or DOM imports. See docs/work/2026-12-16-replay-export/design.md for the table of what is kept.
import type {Agent, SwarmEvent, Trace} from './events.ts';

export interface ShareOptions { files?: boolean; projects?: boolean; tasks?: boolean } // all default to false
export interface Shared {
  trace: Trace;
  /** Distinct original names that remain in `trace`, for the review dialog. */
  names: {agents: string[]; tools: string[]; projects: string[]; files: string[]; tasks: string[]};
}

const PASSIVE = new Set(['board', 'file', 'tool', 'user']);
const NUM = (x: unknown, d = 0): number => typeof x === 'number' && Number.isFinite(x) ? x : d;

/** Hands out one stable replacement per original string. */
class Namer {
  private map = new Map<string, string>(); private used = new Set<string>();
  private pick: (orig: string, n: number) => string;
  constructor(pick: (orig: string, n: number) => string) { this.pick = pick; }
  get(orig: string): string {
    let v = this.map.get(orig);
    if (v === undefined) {
      const want = this.pick(orig, this.map.size + 1);
      v = want; for (let i = 2; this.used.has(v); i++) v = `${want} (${i})`;
      this.used.add(v); this.map.set(orig, v);
    }
    return v;
  }
}

/** A file name that is safe to show when the user opted in: project-relative as is, outside the project base name only. */
const baseName = (name: string): string => name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1) || name;
const openFile = (name: string): string =>
  /^(…[\\/]|[\\/]|[A-Za-z]:)/.test(name) || name.includes('\\') ? baseName(name) : name;
/** A project name that is safe to show when the user opted in: never a path (also a Windows one), only its last part. */
const openProject = (name: string): string => baseName(String(name));

export function shareTrace(trace: Trace, opts: ShareOptions = {}): Shared {
  const {files = false, projects = false, tasks = false} = opts;
  const fileNames = new Namer(files ? openFile : (_o, n) => `file ${n}`);
  const sigs = new Namer((_o, n) => `s${n}`);
  const group = (i: number): string => projects ? openProject(trace.groups[i]) : `project ${i + 1}`;
  // only the main agents of a Claude Code trace are renamed (decided by trace type, not by name); an OTel agent called "main" is not
  const isClaudeMain = (a: Agent) => trace.arch === 'claude-code' && a.role === 'main';
  const mains = trace.agents.filter(isClaudeMain);
  const mainIdx = new Map(mains.map((a, i) => [a.id, i]));
  const names = {agents: new Set<string>(), tools: new Set<string>(), projects: new Set<string>(), files: new Set<string>(), tasks: new Set<string>()};

  const agents: Agent[] = trace.agents.map(a => {
    const out: Agent = {id: a.id, role: String(a.role), team: NUM(a.team, -1), parent: NUM(a.parent, -1), born: NUM(a.born), depth: NUM(a.depth)};
    const orig = typeof a.name === 'string' ? a.name : undefined;
    if (a.role === 'tool') { if (orig !== undefined) { out.name = orig; names.tools.add(orig); } if (a.model === true) out.model = true; }
    else if (a.role === 'file') { if (orig !== undefined) { out.name = fileNames.get(orig); if (files) names.files.add(out.name); } }
    else if (a.role === 'board') {
      if (orig !== undefined) { out.name = projects ? openProject(orig) : `board ${trace.agents.filter(x => x.role === 'board' && x.id < a.id).length + 1}`; if (projects) names.projects.add(out.name); }
    } else if (a.role === 'user') {
      if (orig !== undefined) {
        if (orig === 'you') { out.name = orig; names.agents.add(orig); }
        else { out.name = projects ? openProject(orig) : 'caller'; if (projects) names.projects.add(out.name); }
      }
    } else if (isClaudeMain(a)) {
      const i = mainIdx.get(a.id)!, base = mains.length > 1 ? `claude ${i + 1}` : 'claude';
      const proj = a.team >= 0 && a.team < trace.groups.length ? openProject(trace.groups[a.team]) : undefined;
      out.name = projects && proj !== undefined ? `${base} · ${proj}` : base;
      names.agents.add(base); if (projects && proj !== undefined) names.projects.add(proj);
    } else if (a.role.startsWith('subagent')) {
      if (orig !== undefined && tasks) { out.name = orig; names.tasks.add(orig); }
    } else if (orig !== undefined) { out.name = orig; names.agents.add(orig); }
    if (!PASSIVE.has(a.role)) names.agents.add(out.role);
    return out;
  });
  if (projects) for (const g of trace.groups) names.projects.add(openProject(g));

  const events: SwarmEvent[] = trace.events.map((e): SwarmEvent => {
    const t = NUM(e.t);
    switch (e.k) {
      case 'spawn': return {t, k: 'spawn', a: NUM(e.a), b: NUM(e.b)};
      case 'join': return {t, k: 'join', a: NUM(e.a)};
      case 'retire': return {t, k: 'retire', a: NUM(e.a)};
      case 'read': return {t, k: 'read', a: NUM(e.a), res: fileNames.get(String(e.res)), tok: NUM(e.tok)};
      case 'msg': {
        const m: SwarmEvent = {t, k: 'msg', a: NUM(e.a), b: NUM(e.b), kind: String(e.kind), tok: NUM(e.tok)};
        if (typeof e.task === 'number') m.task = e.task;
        if (typeof e.sig === 'string') m.sig = sigs.get(e.sig);
        return m;
      }
    }
  });
  // reads of a file the user opted to show are shown by the same name as the node
  if (files) for (const e of events) if (e.k === 'read') names.files.add(e.res);

  const out: Trace = {arch: String(trace.arch), agents, events, endT: NUM(trace.endT), groups: trace.groups.map((_g, i) => group(i))};
  if (trace.detect) {
    const d: NonNullable<Trace['detect']> = {};
    for (const k of ['runawaySize', 'seizureMsgs', 'seizureWindow', 'stallMs', 'retryErrors'] as const) if (typeof trace.detect[k] === 'number') d[k] = trace.detect[k];
    out.detect = d;
  }
  const list = (s: Set<string>) => [...s];
  return {trace: out, names: {agents: list(names.agents), tools: list(names.tools), projects: list(names.projects), files: list(names.files), tasks: list(names.tasks)}};
}
