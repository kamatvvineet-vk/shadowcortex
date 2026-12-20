// The shared event format. Every source (simulator, Claude Code logs, OpenTelemetry, ...) is converted into
// this shape; everything downstream (replay, layout, tracing, detectors, habit mining) only reads this.
// State at time t is a fold over the events with e.t <= t, so live view, replay and scrubbing share one code path.

export type AgentId = number;

export interface Agent {
  id: AgentId;
  /** What the agent does: 'coder', 'reviewer', 'lead', 'subagent', ... Used for habit signatures. */
  role: string;
  /** Group index into Trace.groups (team, lineage, process...). -1 = core/root, -2 = shared memory. */
  team: number;
  /** Agent that spawned this one, or -1 if it joined on its own. */
  parent: AgentId;
  /** Time (ms from trace start) the agent appeared. */
  born: number;
  depth: number;
  /** Display name for named entities such as blackboards or shared files. */
  name?: string;
  /** A shared model (LLM) node. role stays 'tool' so layout, habits and sharing treat it like any other tool node.
   *  Calling it changes nothing, so it does not end a retry streak. Set by sources; absent = not a model. */
  model?: boolean;
}
export const isModel = (a: Agent | undefined): boolean => a?.model === true;

/** An agent was created by another agent. */
export interface SpawnEvent { t: number; k: 'spawn'; a: AgentId; b: AgentId }
/** An agent appeared without a parent (a root, a peer joining a pool, a shared-memory node). */
export interface JoinEvent { t: number; k: 'join'; a: AgentId }
/**
 * Information moved from a to b. kind is free-form ('delegate', 'report', 'query', 'call', 'error', ...); tok = tokens carried.
 * sig: optional fingerprint of the request (a hash, never content), so repeated identical calls can be recognised.
 */
export interface MsgEvent { t: number; k: 'msg'; a: AgentId; b: AgentId; kind: string; tok: number; task?: number; sig?: string }
/** Agent a consumed an external resource (file, URL, tool output). */
export interface ReadEvent { t: number; k: 'read'; a: AgentId; res: string; tok: number }
/** Agent a finished. */
export interface RetireEvent { t: number; k: 'retire'; a: AgentId }

export type SwarmEvent = SpawnEvent | JoinEvent | MsgEvent | ReadEvent | RetireEvent;

export type AnomalyType = 'runaway' | 'seizure' | 'stalled' | 'duplicate';
/** Derived by the analyzer, merged into the timeline so it replays like any other event. */
export interface AnomalyEvent { t: number; k: 'anom'; type: AnomalyType; focus: AgentId; nodes: AgentId[]; text: string }

export type TimelineEvent = SwarmEvent | AnomalyEvent;

export interface Trace {
  /** Free-form label of how the system is organised ('orch', 'leaderless', 'claude-code', ...). */
  arch: string;
  agents: Agent[];
  /** Sorted by t. */
  events: SwarmEvent[];
  endT: number;
  /** Names for Agent.team indices. */
  groups: string[];
  /** Real sources compress idle gaps; breakpoints map trace time back to wall-clock ms (sorted by t). */
  timeMap?: {t: number; wall: number}[];
  /** Detector thresholds suited to this source (real systems are slower than the simulator). */
  detect?: {runawaySize?: number; seizureMsgs?: number; seizureWindow?: number; stallMs?: number; retryErrors?: number};
}

/** Roles that are not agents themselves: shared memory, files, tools, the human. */
const PASSIVE = new Set(['board', 'file', 'tool', 'user']);
export const isActor = (a: Agent): boolean => !PASSIVE.has(a.role);

/** Wall-clock ms for trace time t, if the trace has a time map. */
export function wallClock(trace: Pick<Trace, 'timeMap'>, t: number): number | null {
  const m = trace.timeMap; if (!m || !m.length) return null;
  let lo = 0, hi = m.length - 1;
  if (t <= m[0].t) return m[0].wall - (m[0].t - t);
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (m[mid].t <= t) lo = mid; else hi = mid - 1; }
  return m[lo].wall + (t - m[lo].t);
}

/** Undirected pair key; valid for ids < 65536. */
export const pairKey = (a: AgentId, b: AgentId): number => a < b ? a * 65536 + b : b * 65536 + a;
export const pairOf = (k: number): [AgentId, AgentId] => [Math.floor(k / 65536), k % 65536];

export const agentLabel = (a: Agent): string => a.name ? (a.role === 'board' ? 'blackboard:' : '') + a.name : `${a.role} #${a.id}`;

/** Tools that only look things up. Calling one between two identical failures doesn't change anything, so it
 *  must not end a retry streak (Grep/Glob/WebSearch in Claude Code; search_*, get_*, list_*, … elsewhere). */
const READ_ONLY = /^(read|grep|glob|ls|websearch|webfetch|notebookread|todowrite|toolsearch|askuserquestion)$|^(search|get|list|fetch|lookup|find|query|read|describe|show|check|view)(_|$)|(^|[_:])(search|lookup|pitfalls|past_runs|tool_reliability)$/i;
export const isReadOnlyTool = (name: string): boolean => READ_ONLY.test(name);
