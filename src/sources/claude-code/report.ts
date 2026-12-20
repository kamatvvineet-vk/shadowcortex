// Cross-session report over Claude Code logs: where the tokens go, which tools are used and fail, which files get
// re-read, where retry loops happen, and which tool sequences repeat across turns ("habits").
//
// Same privacy rules as the converter: it keeps tool names, file paths, counts, token usage and timestamps, and
// never message content. The output is meant to stay on this machine (see docs/guide.md).
import {readFile} from 'node:fs/promises';
import {analyze, wallClock} from '../../core/index.ts';
import {ClaudeCodeConverter, parseLines, type CCRecord, type RecordSource} from './convert.ts';
import {listSessions, subagentFiles, type SessionInfo} from './files.ts';

export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ToolStat { calls: number; errors: number }
export interface Loop { session: string; project: string; tool: string; times: number; at: number }
export interface SessionStat {
  id: string; project: string; title?: string; start: number; end: number;
  /** Time with activity: gaps between records longer than IDLE_MS count as idle. */
  activeMs: number;
  prompts: number; tokens: Tokens; models: Record<string, Tokens>; tools: Record<string, ToolStat>;
  subagents: number; filesRead: number; filesWritten: number;
  /** Files read REREAD or more times in this session. */
  rereads: {file: string; n: number}[];
  loops: Loop[]; anomalies: Record<string, number>; skipped: number;
}
/** cycle = the sequence was seen repeating back to back (A→B→C→A→B…), i.e. a loop such as edit → run → re-read. */
export interface ToolHabit { steps: string[]; count: number; turns: number; sessions: number; projects: string[]; cycle: boolean }
export interface Report {
  generated: number; sessions: SessionStat[];
  totals: {sessions: number; projects: number; activeMs: number; prompts: number; turns: number; tokens: Tokens; subagents: number};
  tools: (ToolStat & {name: string})[]; habits: ToolHabit[]; rereads: {file: string; project: string; n: number}[]; loops: Loop[];
}

const IDLE_MS = 5 * 60_000, REREAD = 3;
const zero = (): Tokens => ({input: 0, output: 0, cacheRead: 0, cacheWrite: 0});
const add = (a: Tokens, b: Tokens) => { a.input += b.input; a.output += b.output; a.cacheRead += b.cacheRead; a.cacheWrite += b.cacheWrite; };
const blocks = (c: unknown): Record<string, unknown>[] => Array.isArray(c) ? c.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object') : [];
const toolName = (n: string) => n.startsWith('mcp__') ? n.split('__').slice(1).join(':') : n;

/** A prompt typed by the person (not a tool result, not text the harness injected such as notifications). */
function isPrompt(rec: CCRecord): boolean {
  if (rec.type !== 'user' || rec.isSidechain || rec.isMeta || rec.isCompactSummary) return false;
  const c = rec.message?.content;
  const text = typeof c === 'string' ? c : blocks(c).find(b => b.type === 'text')?.text;
  if (typeof text !== 'string' || !text.trim()) return false;
  return !text.trimStart().startsWith('<'); // only the first character is looked at: <command-…>, <task-notification>, …
}

export interface SessionResult { stat: SessionStat; turns: string[][] }

/** One session (main log + subagent logs). `turns` = the main agent's tool sequence per prompt. */
export function sessionStats(info: Pick<SessionInfo, 'id' | 'project' | 'title'>, input: {rec: CCRecord; src: RecordSource}[]): SessionResult {
  const recs = input.slice().sort((a, b) => (Date.parse(a.rec.timestamp ?? '') || 0) - (Date.parse(b.rec.timestamp ?? '') || 0));
  const tokens = zero(), models: Record<string, Tokens> = {}, tools: Record<string, ToolStat> = {};
  const seen = new Set<string>(), useName = new Map<string, string>(), reads = new Map<string, number>(), written = new Set<string>();
  const turns: string[][] = [];
  let cur: string[] | null = null, prompts = 0, subagents = 0, start = Infinity, end = -Infinity, last = NaN, activeMs = 0;
  const conv = new ClaudeCodeConverter({maxGap: 60_000});
  for (const {rec, src} of recs) {
    conv.push(rec, src);
    const t = Date.parse(rec.timestamp ?? '');
    if (Number.isFinite(t)) {
      if (t < start) start = t; if (t > end) end = t;
      if (Number.isFinite(last) && t - last > 0 && t - last <= IDLE_MS) activeMs += t - last;
      last = t;
    }
    const main = !rec.isSidechain && src.agentKey == null, msg = rec.message;
    if (isPrompt(rec)) { prompts++; cur = []; turns.push(cur); continue; }
    if (!msg) continue;
    if (rec.type === 'assistant') {
      const u = msg.usage;
      if (u && msg.id && !seen.has(msg.id)) {
        seen.add(msg.id);
        const k: Tokens = {input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0};
        add(tokens, k); add(models[msg.model ?? 'unknown'] ??= zero(), k);
      }
      for (const b of blocks(msg.content)) {
        if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;
        const name = toolName(b.name), inp = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
        (tools[name] ??= {calls: 0, errors: 0}).calls++;
        if (typeof b.id === 'string') useName.set(b.id, name);
        if (name === 'Agent' || name === 'Task') subagents++;
        const path = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.notebook_path === 'string' ? inp.notebook_path : undefined;
        if (path && (name === 'Read' || name === 'NotebookRead')) reads.set(path, (reads.get(path) ?? 0) + 1);
        if (path && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) written.add(path);
        if (main && cur) cur.push(name);
      }
    } else if (rec.type === 'user') {
      for (const b of blocks(msg.content)) if (b.type === 'tool_result' && b.is_error === true && typeof b.tool_use_id === 'string') {
        const name = useName.get(b.tool_use_id); if (name) tools[name].errors++;
      }
    }
  }
  const trace = conv.snapshot(), a = analyze(trace), anomalies: Record<string, number> = {};
  for (const x of a.anomalies) anomalies[x.type] = (anomalies[x.type] ?? 0) + 1;
  const loops: Loop[] = a.anomalies.flatMap(x => {
    const m = x.type === 'seizure' ? /retried the same failing (.+) call (\d+) times/.exec(x.text) : null;
    return m ? [{session: info.id, project: info.project, tool: m[1], times: +m[2], at: wallClock(trace, x.t) ?? start}] : [];
  });
  const rereads = [...reads].filter(([, n]) => n >= REREAD).map(([file, n]) => ({file, n})).sort((x, y) => y.n - x.n);
  return {
    stat: {id: info.id, project: info.project, title: info.title ?? undefined, start: Number.isFinite(start) ? start : 0, end: Number.isFinite(end) ? end : 0,
      activeMs, prompts, tokens, models, tools, subagents, filesRead: reads.size, filesWritten: written.size, rereads, loops, anomalies, skipped: conv.skipped},
    turns: turns.filter(t => t.length),
  };
}

/** Collapse runs: "Read Read Read Edit" -> "Read Edit" (how many reads in a row varies too much to repeat exactly). */
export function collapse(seq: string[]): string[] {
  return seq.filter((s, i) => s !== seq[i - 1]);
}

/** Tool sequences (3-6 steps) that recur across turns. Shorter ones fully explained by a longer one are dropped. */
export function mineToolHabits(turns: {seq: string[]; session: string; project: string}[], minCount = 4, top = 20): ToolHabit[] {
  const grams = new Map<string, {steps: string[]; count: number; turns: Set<number>; sessions: Set<string>; projects: Set<string>}>();
  turns.forEach(({seq, session, project}, ti) => {
    const c = collapse(seq);
    for (let n = 3; n <= 6; n++) for (let i = 0; i + n <= c.length; i++) {
      const steps = c.slice(i, i + n); if (new Set(steps).size < 2) continue;
      const key = steps.join('\u0001');
      let g = grams.get(key); if (!g) grams.set(key, g = {steps, count: 0, turns: new Set(), sessions: new Set(), projects: new Set()});
      g.count++; g.turns.add(ti); g.sessions.add(session); g.projects.add(project);
    }
  });
  const keep = [...grams.values()].filter(g => g.count >= minCount && g.turns.size >= 2).sort((a, b) => b.steps.length - a.steps.length);
  type G = (typeof keep)[number] & {cycle?: boolean};
  const out: G[] = [];
  const inside = (s: string[], l: string[]) => { for (let i = 0; i + s.length <= l.length; i++) if (s.every((x, j) => l[i + j] === x)) return true; return false; };
  for (const g of keep) if (!out.some(l => l.count >= g.count * 0.75 && inside(g.steps, l.steps))) out.push(g);
  // rotations of one loop are one habit: keep the most frequent rotation and mark it as a cycle
  const rot = (st: string[]) => st.map((_, i) => [...st.slice(i), ...st.slice(0, i)].join('\u0001')).sort()[0];
  const best = new Map<string, G>();
  for (const g0 of out) {
    // a sequence that just repeats a shorter loop (A B C A B, A B A B) is that loop
    const p = g0.steps.findIndex((_, q) => q >= 2 && g0.steps.every((x, i) => i + q >= g0.steps.length || g0.steps[i + q] === x));
    // (it must go round at least two steps further, so merely returning to the first step, A B C A, isn't a loop)
    const g: G = p > 0 && g0.steps.length >= p + 2 ? {...g0, steps: g0.steps.slice(0, p), cycle: true} : g0;
    const k = rot(g.steps), b = best.get(k);
    if (!b) { best.set(k, g); continue; }
    const w = g.count > b.count ? g : b; // rotations / repeats of one loop: keep the most frequent form
    best.set(k, {...w, cycle: !!(g.cycle || b.cycle)});
  }
  return [...best.values()].sort((a, b) => b.count - a.count || b.steps.length - a.steps.length).slice(0, top)
    .map(g => ({steps: g.steps, count: g.count, turns: g.turns.size, sessions: g.sessions.size, projects: [...g.projects], cycle: !!g.cycle}));
}

/** Build the report from per-session results. Pure, so it can be tested without files. */
export function buildReport(results: SessionResult[]): Report {
  const sessions = results.map(r => r.stat).sort((a, b) => b.end - a.end);
  const tokens = zero(), tools = new Map<string, ToolStat>();
  for (const s of sessions) { add(tokens, s.tokens); for (const [n, t] of Object.entries(s.tools)) { const x = tools.get(n) ?? {calls: 0, errors: 0}; x.calls += t.calls; x.errors += t.errors; tools.set(n, x); } }
  const turns = results.flatMap(r => r.turns.map(seq => ({seq, session: r.stat.id, project: r.stat.project})));
  return {
    generated: Date.now(), sessions,
    totals: {sessions: sessions.length, projects: new Set(sessions.map(s => s.project)).size, activeMs: sessions.reduce((x, s) => x + s.activeMs, 0),
      prompts: sessions.reduce((x, s) => x + s.prompts, 0), turns: turns.length, tokens, subagents: sessions.reduce((x, s) => x + s.subagents, 0)},
    tools: [...tools].map(([name, t]) => ({name, ...t})).sort((a, b) => b.calls - a.calls),
    habits: mineToolHabits(turns),
    rereads: sessions.flatMap(s => s.rereads.map(r => ({...r, project: s.project}))).sort((a, b) => b.n - a.n).slice(0, 25),
    loops: sessions.flatMap(s => s.loops).sort((a, b) => b.at - a.at),
  };
}

/** Read every session under `dir` (read-only) and build the report. */
export async function reportFromDir(dir: string): Promise<Report> {
  const results: SessionResult[] = [];
  for (const s of await listSessions(dir)) {
    const input: {rec: CCRecord; src: RecordSource}[] = [];
    const load = async (file: string, src: RecordSource) => { for (const rec of parseLines(await readFile(file, 'utf8').catch(() => ''))) input.push({rec, src}); };
    await load(s.file, {sessionId: s.id});
    for (const sub of await subagentFiles(s)) await load(sub.file, {sessionId: s.id, agentKey: sub.agentKey, toolUseId: sub.toolUseId});
    results.push(sessionStats(s, input));
  }
  return buildReport(results);
}
