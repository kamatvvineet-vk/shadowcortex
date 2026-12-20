// OpenTelemetry traces from agent frameworks -> the shared event format.
//
// Understands two attribute conventions:
//   - OpenTelemetry GenAI semantic conventions: gen_ai.operation.name = invoke_agent | execute_tool | chat | …,
//     gen_ai.agent.name, gen_ai.tool.name, gen_ai.request.model, gen_ai.usage.input_tokens / output_tokens
//   - OpenInference (Arize; used by many LangChain/LlamaIndex/CrewAI/OpenAI-Agents instrumentations):
//     openinference.span.kind = AGENT | TOOL | LLM | …, tool.name, llm.model_name, llm.token_count.*
//
// Mapping (per trace, once its spans are in):
//   agent span   -> an agent (role = its name). Nested under the nearest ancestor agent: spawn + 'delegate' at
//                   start, 'report' (or 'error') + retire at end. A top-level agent is started by the service's
//                   caller node: 'prompt' in, 'reply' out.
//   tool span    -> call/result (or error) between the owning agent and a shared tool node
//   LLM span     -> call/result between the owning agent and a shared model node, sized by real token counts
//   other spans  -> not drawn, but traversed to find the owning agent
// LangGraph (spans carry langgraph.node, see otlp.scrub) is mapped differently, because there the agents are graph
// nodes and OpenInference's AGENT spans are only the inner ReAct iterations: each top-level graph node is one agent
// per run, the caller prompts the first node, every step from one node to the next is a 'handoff', and the last node
// replies. Tool and model calls belong to the node they ran in.
// Like the Claude Code adapter it keeps names, counts and times only. Tool arguments are fingerprinted (hashed,
// for retry-loop detection), never stored.
import type {Agent, AgentId, SwarmEvent, Trace} from '../../core/index.ts';
import {fnv, type AttrValue, type Span} from './otlp.ts';

const MIN_TOK = 20;
const LLM_OPS = new Set(['chat', 'text_completion', 'generate_content', 'embeddings']);
type Kind = 'agent' | 'tool' | 'llm' | 'other';

const str = (v: AttrValue | undefined) => typeof v === 'string' && v ? v : undefined;
const num = (...vs: (AttrValue | undefined)[]) => { for (const v of vs) if (typeof v === 'number' && Number.isFinite(v)) return v; return 0; };

export type {Kind};
export function kindOf(s: Span): Kind {
  const op = str(s.attrs['gen_ai.operation.name']), oi = str(s.attrs['openinference.span.kind'])?.toUpperCase();
  if (op === 'invoke_agent' || oi === 'AGENT') return 'agent';
  if (op === 'execute_tool' || oi === 'TOOL') return 'tool';
  if ((op && LLM_OPS.has(op)) || oi === 'LLM' || oi === 'EMBEDDING') return 'llm';
  return 'other';
}
const strip = (name: string, prefix: string) => name.startsWith(prefix + ' ') ? name.slice(prefix.length + 1) : name;
export const agentName = (s: Span) => str(s.attrs['crewai.coworker']) ?? str(s.attrs['gen_ai.agent.name']) ?? str(s.attrs['graph.node.id'])
  ?? str(s.attrs['agent.name']) ?? (strip(s.name, 'invoke_agent').replace(/\._[a-z_]+$/, '') || 'agent'); // "X._execute_core" -> "X"
export const toolName = (s: Span) => str(s.attrs['gen_ai.tool.name']) ?? str(s.attrs['tool.name']) ?? (strip(s.name, 'execute_tool') || 'tool');
export const modelName = (s: Span) => str(s.attrs['gen_ai.response.model']) ?? str(s.attrs['gen_ai.request.model']) ?? str(s.attrs['llm.model_name']) ?? 'model';
export const tokIn = (s: Span) => num(s.attrs['gen_ai.usage.input_tokens'], s.attrs['llm.token_count.prompt']);
export const tokOut = (s: Span) => num(s.attrs['gen_ai.usage.output_tokens'], s.attrs['llm.token_count.completion']);

/** Kind of each span in the context of its whole trace, which per-span kindOf can't see:
 *  - OpenAI Agents SDK marks its run wrapper ("Agent workflow") as AGENT too; when a trace names its real agents
 *    (graph.node.id), AGENT spans without one are wrappers, not agents.
 *  - "Agents as tools": a TOOL span that runs an agent inside it is a delegation, drawn as the agent, not a tool. */
export function classify(spans: Span[]): Map<string, Kind> {
  // CrewAI: a delegation tool call naming its coworker is that coworker acting (see otlp.scrub)
  const kinds = new Map(spans.map(s => [s.spanId, (typeof s.attrs['crewai.coworker'] === 'string' ? 'agent' : kindOf(s))] as [string, Kind]));
  if (spans.some(s => typeof s.attrs['graph.node.id'] === 'string'))
    for (const s of spans) if (kinds.get(s.spanId) === 'agent' && typeof s.attrs['graph.node.id'] !== 'string' && typeof s.attrs['crewai.coworker'] !== 'string') kinds.set(s.spanId, 'other');
  const byId = new Map(spans.map(s => [s.spanId, s]));
  for (const s of spans) if (kinds.get(s.spanId) === 'agent') // mark tool spans that contain an agent
    for (let p = s.parentId ? byId.get(s.parentId) : undefined, g = 0; p && g < 256; p = p.parentId ? byId.get(p.parentId) : undefined, g++) {
      if (kinds.get(p.spanId) === 'agent') break;
      if (kinds.get(p.spanId) === 'tool') { kinds.set(p.spanId, 'other'); break; }
    }
  return kinds;
}

export const isLangGraph = (spans: Span[]) => spans.some(s => typeof s.attrs['langgraph.node'] === 'string');

/** LangGraph: the top-level graph-node visits of a run, in order, and the visit each span ran inside. */
export function langGraphVisits(spans: Span[]): {visits: Span[]; nodeOf: (s: Span) => Span | undefined} {
  const byId = new Map(spans.map(s => [s.spanId, s]));
  const isNode = (s: Span) => s.attrs['langgraph.node'] === s.name && s.attrs['langgraph.depth'] === 1 && !s.name.startsWith('__');
  const nodeOf = (s: Span): Span | undefined => { // outermost enclosing top-level node span
    let found: Span | undefined;
    for (let p: Span | undefined = s, guard = 0; p && guard < 256; p = p.parentId ? byId.get(p.parentId) : undefined, guard++) if (isNode(p)) found = p;
    return found;
  };
  // one visit per outermost node span (LangGraph nests a subgraph's span inside its node span with the same name)
  return {visits: spans.filter(s => isNode(s) && nodeOf(s) === s).sort((a, b) => a.start - b.start), nodeOf};
}

export interface OtelOptions { maxGap?: number }

export class OtelConverter {
  readonly agents: Agent[] = [];
  readonly events: SwarmEvent[] = [];
  readonly groups: string[] = [];
  readonly timeMap: {t: number; wall: number}[] = [];
  private readonly maxGap: number;
  private callers = new Map<string, AgentId>();     // service -> caller node
  private shared = new Map<string, AgentId>();      // service|tool:name / service|llm:model -> node
  private lastWall = NaN; private lastT = 0;
  private drainedAgents = 0; private drainedEvents = 0;
  traces = 0; spans = 0;

  constructor(opts: OtelOptions = {}) { this.maxGap = opts.maxGap ?? 10_000; }

  private team(service: string) { let i = this.groups.indexOf(service); if (i < 0) { i = this.groups.length; this.groups.push(service); } return i; }
  private add(a: Omit<Agent, 'id' | 'depth'>, t: number): AgentId {
    const id = this.agents.length, depth = a.parent >= 0 ? this.agents[a.parent].depth + 1 : 0;
    this.agents.push({id, depth, ...a});
    this.events.push(a.parent >= 0 ? {t, k: 'spawn', a: a.parent, b: id} : {t, k: 'join', a: id});
    return id;
  }
  private msg(t: number, a: AgentId, b: AgentId, kind: string, tok: number, sig?: string) {
    const e: SwarmEvent = {t, k: 'msg', a, b, kind, tok: Math.max(MIN_TOK, Math.round(tok))};
    if (sig) e.sig = sig;
    this.events.push(e);
  }
  private caller(service: string, t: number) {
    let id = this.callers.get(service);
    if (id == null) this.callers.set(service, id = this.add({role: 'user', name: service, team: -1, parent: -1, born: t}, t));
    return id;
  }
  private node(service: string, key: string, name: string, t: number, model = false) {
    let id = this.shared.get(service + '|' + key);
    if (id == null) this.shared.set(service + '|' + key, id = this.add({role: 'tool', name, team: this.team(service), parent: -1, born: t, ...(model ? {model: true} : {})}, t));
    return id;
  }

  /** Map one trace's wall clock onto replay time. Idle gaps between traces are shortened to maxGap. */
  private clock(spans: Span[]): (wall: number) => number {
    const w0 = Math.min(...spans.map(s => s.start)), w1 = Math.max(...spans.map(s => s.end));
    let t0: number;
    if (!Number.isFinite(this.lastWall)) { t0 = 0; this.timeMap.push({t: 0, wall: w0}); }
    else if (w0 >= this.lastWall) { const gap = w0 - this.lastWall; t0 = this.lastT + Math.min(gap, this.maxGap); if (gap > this.maxGap) this.timeMap.push({t: t0, wall: w0}); }
    else t0 = Math.max(0, this.lastT - (this.lastWall - w0)); // overlaps time already shown (concurrent runs)
    if (w1 > this.lastWall || !Number.isFinite(this.lastWall)) { this.lastT = Math.max(this.lastT, t0 + (w1 - w0)); this.lastWall = Math.max(Number.isFinite(this.lastWall) ? this.lastWall : -Infinity, w1); }
    return wall => t0 + (wall - w0);
  }

  /** Convert one complete (or given-up-on) trace. Spans whose parent is missing are treated as top-level. */
  pushTrace(spans: Span[]): void {
    const ok = spans.filter(s => Number.isFinite(s.start) && Number.isFinite(s.end));
    if (!ok.length) return;
    this.traces++; this.spans += ok.length;
    if (isLangGraph(ok)) return this.langGraph(ok);
    const kinds = classify(ok);
    const at = this.clock(ok), byId = new Map(ok.map(s => [s.spanId, s]));
    const owner = new Map<string, AgentId>(); // agent span id -> agent
    const ownerOf = (s: Span): {agent: AgentId; span?: Span} | null => { // nearest ancestor agent
      for (let p = s.parentId ? byId.get(s.parentId) : undefined, guard = 0; p && guard < 256; p = p.parentId ? byId.get(p.parentId) : undefined, guard++)
        if (owner.has(p.spanId)) return {agent: owner.get(p.spanId)!, span: p};
      return null;
    };
    const ordered = ok.slice().sort((a, b) => a.start - b.start || a.end - b.end);
    // agents first (in start order, so parents exist before children), then everything they own
    for (const s of ordered) {
      if (kinds.get(s.spanId) !== 'agent') continue;
      const t0 = at(s.start), t1 = at(s.end), up = ownerOf(s), name = agentName(s), team = this.team(s.service);
      if (up) {
        const id = this.add({role: name, name, team, parent: up.agent, born: t0}, t0);
        owner.set(s.spanId, id);
        this.msg(t0, up.agent, id, 'delegate', tokIn(s));
        this.msg(t1, id, up.agent, s.error ? 'error' : 'report', tokOut(s));
        this.events.push({t: t1, k: 'retire', a: id});
      } else {
        const caller = this.caller(s.service, t0), id = this.add({role: name, name, team, parent: -1, born: t0}, t0);
        owner.set(s.spanId, id);
        this.msg(t0, caller, id, 'prompt', tokIn(s));
        this.msg(t1, id, caller, s.error ? 'error' : 'reply', tokOut(s));
        this.events.push({t: t1, k: 'retire', a: id});
      }
    }
    this.calls(ordered, at, s => ownerOf(s)?.agent ?? null, kinds); // a tool/LLM call outside any agent is not drawn
  }

  /** Tool and model calls, attributed to whichever agent `ownerOf` finds for them. */
  private calls(spans: Span[], at: (w: number) => number, ownerOf: (s: Span) => AgentId | null, kinds = classify(spans)) {
    for (const s of spans) {
      const k = kinds.get(s.spanId); if (k !== 'tool' && k !== 'llm') continue;
      const owner = ownerOf(s); if (owner == null) continue;
      const t0 = at(s.start), t1 = at(s.end);
      if (k === 'tool') {
        const name = toolName(s), tool = this.node(s.service, 'tool:' + name, name, t0);
        const sig = fnv(name + String(s.attrs['shadow.args_hash'] ?? ''));
        this.msg(t0, owner, tool, 'call', tokIn(s), sig);
        this.msg(t1, tool, owner, s.error ? 'error' : 'result', tokOut(s), sig);
      } else {
        const model = modelName(s), llm = this.node(s.service, 'llm:' + model, model, t0, true);
        this.msg(t0, owner, llm, 'call', tokIn(s));
        this.msg(t1, llm, owner, s.error ? 'error' : 'result', tokOut(s));
      }
    }
  }

  private langGraph(spans: Span[]) {
    const at = this.clock(spans), {visits, nodeOf} = langGraphVisits(spans);
    if (!visits.length) return;
    const service = visits[0].service, team = this.team(service), caller = this.caller(service, at(visits[0].start));
    const root = spans.find(s => !s.parentId), end = at(Math.max(...spans.map(s => s.end)));
    const agents = new Map<string, AgentId>();
    let prev: AgentId = caller;
    for (const v of visits) {
      const t = at(v.start);
      let id = agents.get(v.name);
      if (id == null) agents.set(v.name, id = this.add({role: v.name, name: v.name, team, parent: -1, born: t}, t));
      this.msg(t, prev, id, prev === caller ? 'prompt' : 'handoff', MIN_TOK);
      prev = id;
    }
    this.msg(end, prev, caller, root?.error ? 'error' : 'reply', MIN_TOK);
    for (const id of agents.values()) this.events.push({t: end, k: 'retire', a: id});
    this.calls(spans.slice().sort((a, b) => a.start - b.start), at, s => { const n = nodeOf(s); return n ? agents.get(n.name) ?? null : null; });
  }

  get endT() { return this.lastT; }
  snapshot(): Trace {
    return {arch: 'otel', agents: this.agents.slice(), events: this.sorted(this.events), endT: this.lastT + 2000, groups: this.groups.slice(),
      timeMap: this.timeMap.slice(), detect: {stallMs: 5 * 60_000, seizureWindow: 30_000, seizureMsgs: 60}};
  }
  drain(): {agents: Agent[]; events: SwarmEvent[]; endT: number; groups: string[]; timeMap: {t: number; wall: number}[]} {
    const agents = this.agents.slice(this.drainedAgents), events = this.sorted(this.events.slice(this.drainedEvents));
    this.drainedAgents = this.agents.length; this.drainedEvents = this.events.length;
    return {agents, events, endT: this.lastT + 2000, groups: this.groups.slice(), timeMap: this.timeMap.slice()};
  }
  private sorted(ev: SwarmEvent[]) { return ev.map((e, i) => [e, i] as const).sort((x, y) => x[0].t - y[0].t || x[1] - y[1]).map(x => x[0]); }
}

/** Groups incoming spans by trace and hands a trace to the converter once its root span has arrived (plus a short
 *  grace period, since exporters batch and a few children can land just after the root), or once it has gone quiet
 *  for `idleMs` (some roots never arrive, e.g. a crashed process). Spans of an already converted trace are dropped. */
export class TraceBuffer {
  private open = new Map<string, {spans: Span[]; last: number}>();
  private done = new Set<string>();
  readonly idleMs: number; readonly graceMs: number;
  late = 0;
  // SDK batch exporters send every ~5 s, so a trace must stay open well past that between batches
  constructor(idleMs = 20_000, graceMs = 400) { this.idleMs = idleMs; this.graceMs = graceMs; }
  add(spans: Span[], now = Date.now()) {
    for (const s of spans) {
      if (this.done.has(s.traceId)) { this.late++; continue; }
      let b = this.open.get(s.traceId); if (!b) this.open.set(s.traceId, b = {spans: [], last: now});
      b.spans.push(s); b.last = now;
    }
  }
  ready(now = Date.now()): Span[][] {
    const out: Span[][] = [];
    for (const [id, b] of this.open) {
      const quiet = now - b.last, hasRoot = b.spans.some(s => !s.parentId);
      if ((hasRoot && quiet >= this.graceMs) || quiet >= this.idleMs) {
        out.push(b.spans); this.open.delete(id); this.done.add(id);
        if (this.done.size > 50_000) this.done.delete(this.done.values().next().value!); // bounded memory
      }
    }
    return out;
  }
  get pending() { return this.open.size; }
}
