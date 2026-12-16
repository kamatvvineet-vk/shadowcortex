// Claude Code session logs (~/.claude/projects/<project>/<session>.jsonl) -> the shared event format.
//
// Pure and incremental: push() records as they arrive (batch load or live tail), drain() the new agents/events.
// It never copies message content. It keeps tool names, file paths (relative to the session's cwd, or hashed with
// `redact`), token counts, timestamps and fingerprints (hashes) of tool inputs.
//
// The log format is internal to Claude Code and changes between versions, so everything here is defensive:
// unknown record types are ignored, missing fields fall back, and a bad record never stops the stream.
//
// Mapping:
//   session (main conversation)  -> agent 'main' (one per session), joined at its first record
//   the human                    -> agent 'user' per session; prompt = msg user→main, text answer = msg main→user
//   Task/Agent tool call         -> spawn main→subagent + 'delegate'; tool result = 'report' + retire. A background
//                                   launch (toolUseResult.isAsync) reports + retires on its hand-back attachment instead
//   subagent records             -> isSidechain records / subagents/agent-*.jsonl, attributed to that subagent; bound
//                                   to its spawn by toolUseId (meta.json) or agentId (launch result), else oldest-first
//   Read                         -> file node --'read'--> agent, plus a read event (redundant-reads panel)
//   Edit/Write/MultiEdit/...     -> agent --'write'--> file node (files are shared nodes: two agents touching
//                                   the same file are linked through it)
//   any other tool (Bash, Grep…) -> agent --'call'--> tool node, tool --'result'|'error'--> agent

import type {Agent, AgentId, SwarmEvent, Trace} from '../../core/index.ts';

/** The subset of a Claude Code log record this converter looks at. Everything is optional on purpose. */
export interface CCRecord {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  agentId?: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  message?: {id?: string; model?: string; role?: string; content?: unknown; usage?: Usage};
  toolUseResult?: unknown;
  attachment?: unknown;
}

/** Token usage as logged per API response. The same response is split over several records (one per content
 *  block) that repeat the same usage, so count it once per message id. */
export interface Usage { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }

/** Where a record came from. agentKey is set for records from a subagents/agent-*.jsonl file. */
export interface RecordSource { sessionId: string; agentKey?: string; toolUseId?: string }

export interface ConvertOptions {
  /** Idle gaps longer than this (ms) are shortened to this, so hours-long sessions replay in minutes. */
  maxGap?: number;
  /** Replace file paths with short hashes. */
  redact?: boolean;
}

const FILE_READ = new Set(['Read', 'NotebookRead']);
const FILE_WRITE = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SPAWN = new Set(['Task', 'Agent']);
const HIDDEN = new Set(['SubagentHandback']); // shown as the subagent's 'report' edge instead
const MIN_TOK = 20; // keep tiny exchanges visible as edges

/** FNV-1a; used for fingerprints and redaction. Not cryptographic. */
export function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}
const approxTok = (v: unknown): number => {
  if (v == null) return 0;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return Math.ceil((s?.length ?? 0) / 4);
};
const blocks = (c: unknown): Record<string, unknown>[] => Array.isArray(c) ? c.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object') : [];
const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const LABEL_MAX = 40;

interface SessionCtx { id: string; main: AgentId; user: AgentId; cwd: string; team: number; tools: Map<string, AgentId> }
type Pending =
  | {kind: 'task'; from: AgentId; sub: AgentId}
  | {kind: 'read'; from: AgentId; file: AgentId; path: string}
  | {kind: 'tool'; from: AgentId; tool: AgentId; sig: string};

export class ClaudeCodeConverter {
  readonly agents: Agent[] = [];
  readonly events: SwarmEvent[] = [];
  readonly groups: string[] = [];
  readonly timeMap: {t: number; wall: number}[] = [];
  private readonly opts: Required<ConvertOptions>;
  private sessions = new Map<string, SessionCtx>();
  private files = new Map<string, AgentId>();
  private pending = new Map<string, Pending>();
  private subByKey = new Map<string, AgentId>();      // sessionId|chainKey -> subagent
  private unbound = new Map<string, AgentId[]>();     // sessionId -> spawned subagents waiting for their records
  private chainRoot = new Map<string, string>();      // sidechain uuid -> root uuid (old inline format)
  private subByTool = new Map<string, {sub: AgentId; from: AgentId}>(); // spawning tool_use id -> subagent
  private retired = new Set<AgentId>();
  private counted = new Set<string>(); // message ids whose usage has been counted
  private lastWall = NaN; private lastT = 0;
  private drainedAgents = 0; private drainedEvents = 0;
  skipped = 0;

  constructor(opts: ConvertOptions = {}) { this.opts = {maxGap: 10_000, redact: false, ...opts}; }

  // ---------- time ----------
  private time(rec: CCRecord): number {
    const wall = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
    if (!Number.isFinite(wall)) return this.lastT;
    if (!Number.isFinite(this.lastWall)) { this.lastWall = wall; this.timeMap.push({t: 0, wall}); return 0; }
    const dt = wall - this.lastWall;
    if (dt <= 0) return this.lastT; // out-of-order or simultaneous: never go backwards
    const step = Math.min(dt, this.opts.maxGap);
    this.lastT += step; this.lastWall = wall;
    if (step < dt) this.timeMap.push({t: this.lastT, wall});
    return this.lastT;
  }

  // ---------- entities ----------
  private add(a: Omit<Agent, 'id' | 'depth'>, t: number): AgentId {
    const id = this.agents.length, depth = a.parent >= 0 ? this.agents[a.parent].depth + 1 : 0;
    this.agents.push({id, depth, ...a});
    this.events.push(a.parent >= 0 ? {t, k: 'spawn', a: a.parent, b: id} : {t, k: 'join', a: id});
    return id;
  }
  private session(sessionId: string, rec: CCRecord, t: number): SessionCtx {
    let s = this.sessions.get(sessionId);
    if (s) return s;
    const cwd = rec.cwd ?? '';
    const project = cwd.split('/').filter(Boolean).pop() ?? 'session';
    let team = this.groups.indexOf(project); if (team < 0) { team = this.groups.length; this.groups.push(project); }
    const user = this.add({role: 'user', name: 'you', team: -1, parent: -1, born: t}, t);
    const main = this.add({role: 'main', name: `claude · ${project} · ${sessionId.slice(0, 8)}`, team, parent: -1, born: t}, t);
    s = {id: sessionId, main, user, cwd, team, tools: new Map()};
    this.sessions.set(sessionId, s);
    return s;
  }
  private tool(s: SessionCtx, name: string, t: number): AgentId {
    let id = s.tools.get(name);
    if (id == null) { id = this.add({role: 'tool', name, team: s.team, parent: -1, born: t}, t); s.tools.set(name, id); }
    return id;
  }
  private file(s: SessionCtx, path: string, t: number): AgentId {
    let id = this.files.get(path);
    if (id == null) {
      const rel = s.cwd && path.startsWith(s.cwd + '/') ? path.slice(s.cwd.length + 1) : '…/' + path.split('/').filter(Boolean).slice(-2).join('/');
      const name = this.opts.redact ? 'file:' + fnv(path) : rel;
      id = this.add({role: 'file', name, team: -2, parent: -1, born: t}, t);
      this.files.set(path, id);
    }
    return id;
  }
  private msg(t: number, a: AgentId, b: AgentId, kind: string, tok: number, sig?: string) {
    this.events.push(sig ? {t, k: 'msg', a, b, kind, tok: Math.max(MIN_TOK, Math.round(tok)), sig} : {t, k: 'msg', a, b, kind, tok: Math.max(MIN_TOK, Math.round(tok))});
  }

  /** Which agent wrote this record: the session's main agent, or a subagent. */
  private actor(rec: CCRecord, src: RecordSource, s: SessionCtx, t: number): AgentId {
    const side = rec.isSidechain || src.agentKey != null;
    if (!side) return s.main;
    let chain = src.agentKey ?? rec.agentId;
    if (!chain) { // old inline format: group a sidechain by the root of its parentUuid chain
      const root = (rec.parentUuid && this.chainRoot.get(rec.parentUuid)) || rec.uuid || 'sidechain';
      if (rec.uuid) this.chainRoot.set(rec.uuid, root);
      chain = root;
    }
    const key = src.sessionId + '|' + chain;
    let sub = this.subByKey.get(key);
    if (sub == null) {
      // exact binding via the spawning call; otherwise the oldest subagent with no records yet; otherwise a new one
      const exact = src.toolUseId ? this.subByTool.get(src.toolUseId)?.sub : undefined;
      const q = this.unbound.get(src.sessionId) ?? [];
      sub = exact ?? (q.length ? q[0] : this.add({role: 'subagent', team: s.team, parent: s.main, born: t}, t));
      this.bind(src.sessionId, chain, sub);
    }
    return sub;
  }
  private bind(sessionId: string, chain: string, sub: AgentId) {
    this.subByKey.set(sessionId + '|' + chain, sub);
    const q = this.unbound.get(sessionId), i = q ? q.indexOf(sub) : -1;
    if (i >= 0) q!.splice(i, 1);
  }
  private finish(sub: AgentId, to: AgentId, kind: string, tok: number, t: number) {
    if (this.retired.has(sub)) return;
    this.retired.add(sub);
    this.msg(t, sub, to, kind, tok);
    this.events.push({t, k: 'retire', a: sub});
  }

  /** A background subagent handing back its final report (structured attachment; only its length is used). */
  private attachment(rec: CCRecord, src: RecordSource) {
    const a = obj(rec.attachment), o = obj(a.origin), from = str(o.senderTaskId) ?? str(o.from);
    if (a.type !== 'queued_command' || o.kind !== 'peer' || o.handback !== true || !from) return;
    const sub = this.subByKey.get(src.sessionId + '|' + from); if (sub == null) return;
    const t = this.time(rec), parent = this.agents[sub].parent;
    this.finish(sub, parent >= 0 ? parent : sub, 'report', approxTok(o.handbackReportText ?? o.body), t);
  }

  // ---------- records ----------
  push(rec: CCRecord, src: RecordSource): void {
    try { this.pushUnsafe(rec, src); } catch { this.skipped++; } // fail-open: one bad record never stops the stream
  }
  private pushUnsafe(rec: CCRecord, src: RecordSource) {
    if (rec.type === 'attachment') return this.attachment(rec, src);
    if (rec.type !== 'user' && rec.type !== 'assistant') return;
    if (!rec.message || rec.isMeta) return;
    const t = this.time(rec), s = this.session(src.sessionId, rec, t), me = this.actor(rec, src, s, t);
    const content = rec.message.content, bl = blocks(content);

    if (rec.type === 'user') {
      let prompt = typeof content === 'string' ? content.length : 0;
      for (const b of bl) {
        if (b.type === 'text') prompt += str(b.text)?.length ?? 0;
        else if (b.type === 'tool_result') this.result(src.sessionId, str(b.tool_use_id), b.content, b.is_error === true, rec.toolUseResult, t);
      }
      if (prompt && me === s.main && !rec.isCompactSummary) this.msg(t, s.user, s.main, 'prompt', prompt / 4);
      return;
    }
    // assistant
    const mid = rec.message.id, first = !mid || !this.counted.has(mid); if (mid) this.counted.add(mid);
    let outTok = first ? rec.message.usage?.output_tokens ?? 0 : 0, text = 0;
    const share = () => { const x = outTok; outTok = 0; return x; }; // attribute the turn's output tokens once
    for (const b of bl) {
      if (b.type === 'text') text += str(b.text)?.length ?? 0;
      else if (b.type === 'tool_use') this.toolUse(s, me, str(b.id), str(b.name) ?? 'tool', b.input, t, share);
    }
    if (text && me === s.main) this.msg(t, s.main, s.user, 'reply', Math.max(text / 4, share()));
  }

  private toolUse(s: SessionCtx, me: AgentId, id: string | undefined, name: string, input: unknown, t: number, share: () => number) {
    const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (HIDDEN.has(name)) return;
    const inTok = approxTok(input) + share();
    if (SPAWN.has(name)) {
      const type = str(inp.subagent_type), desc = str(inp.description);
      // the short task label the orchestrator wrote (not the prompt); hashed with `redact`
      const name = desc ? (this.opts.redact ? 'task:' + fnv(desc) : desc.slice(0, LABEL_MAX)) : undefined;
      const sub = this.add({role: type ? 'subagent:' + type : 'subagent', ...(name ? {name} : {}), team: s.team, parent: me, born: t}, t);
      this.msg(t, me, sub, 'delegate', inTok);
      let q = this.unbound.get(s.id); if (!q) this.unbound.set(s.id, q = []); q.push(sub);
      if (id) { this.pending.set(id, {kind: 'task', from: me, sub}); this.subByTool.set(id, {sub, from: me}); }
      return;
    }
    const path = str(inp.file_path) ?? str(inp.notebook_path);
    if (path && FILE_READ.has(name)) {
      const file = this.file(s, path, t);
      if (id) this.pending.set(id, {kind: 'read', from: me, file, path: this.agents[file].name ?? path});
      return;
    }
    if (path && FILE_WRITE.has(name)) {
      this.msg(t, me, this.file(s, path, t), 'write', inTok);
      return;
    }
    // fingerprint what the call does, not how it was labelled: an agent stuck in a loop often re-words the
    // description while re-running the exact same command
    const {description: _label, ...what} = inp;
    const tool = this.tool(s, name.startsWith('mcp__') ? name.split('__').slice(1).join(':') : name, t), sig = fnv(name + JSON.stringify(what));
    this.msg(t, me, tool, 'call', inTok, sig);
    if (id) this.pending.set(id, {kind: 'tool', from: me, tool, sig});
  }

  private result(sessionId: string, id: string | undefined, content: unknown, isError: boolean, tur: unknown, t: number) {
    const p = id ? this.pending.get(id) : undefined; if (!p || !id) return;
    this.pending.delete(id);
    const tok = approxTok(content);
    if (p.kind === 'task') {
      const r = obj(tur), agentId = str(r.agentId);
      if (agentId && !this.subByKey.has(sessionId + '|' + agentId)) this.bind(sessionId, agentId, p.sub);
      if (r.isAsync === true && !isError) return; // still running in the background: retire on hand-back
      this.finish(p.sub, p.from, isError ? 'error' : 'report', tok, t);
    }
    else if (p.kind === 'read') { this.events.push({t, k: 'read', a: p.from, res: p.path, tok: Math.max(MIN_TOK, tok)}); this.msg(t, p.file, p.from, isError ? 'error' : 'read', tok); }
    else this.msg(t, p.tool, p.from, isError ? 'error' : 'result', tok, p.sig);
  }

  // ---------- output ----------
  get endT(): number { return this.lastT; }

  /** Everything so far, as a Trace (events sorted). */
  snapshot(): Trace {
    return {arch: 'claude-code', agents: this.agents.slice(), events: this.sorted(this.events), endT: this.lastT + 2000, groups: this.groups.slice(),
      timeMap: this.timeMap.slice(), detect: {stallMs: 5 * 60_000, seizureWindow: 60_000, seizureMsgs: 30}};
  }
  /** Agents/events added since the last drain (or snapshot-then-drain). */
  drain(): {agents: Agent[]; events: SwarmEvent[]; endT: number; groups: string[]; timeMap: {t: number; wall: number}[]} {
    const agents = this.agents.slice(this.drainedAgents), events = this.sorted(this.events.slice(this.drainedEvents));
    this.drainedAgents = this.agents.length; this.drainedEvents = this.events.length;
    return {agents, events, endT: this.lastT + 2000, groups: this.groups.slice(), timeMap: this.timeMap.slice()};
  }
  private sorted(ev: SwarmEvent[]) { return ev.map((e, i) => [e, i] as const).sort((x, y) => x[0].t - y[0].t || x[1] - y[1]).map(x => x[0]); }
}

/** Parse JSONL text into records, skipping lines that aren't valid JSON. */
export function parseLines(text: string): CCRecord[] {
  const out: CCRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (v && typeof v === 'object') out.push(v); } catch { /* partial or corrupt line */ }
  }
  return out;
}
