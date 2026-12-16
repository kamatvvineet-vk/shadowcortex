// Run-level analysis of OpenTelemetry traces: one summary per run (route through the agents, tokens, tool calls,
// errors), runs grouped by route, and the runs that don't look like the others (cost, duration, rare route, errors,
// retry loops). Works on scrubbed spans, so it sees names, counts and times only.
import {isReadOnlyTool} from '../../core/index.ts';
import {agentName, classify, isLangGraph, langGraphVisits, toolName, tokIn, tokOut} from './convert.ts';
import type {Span} from './otlp.ts';

export interface AgentUse { visits: number; tokens: number; llmCalls: number; toolCalls: number; toolErrors: number }
export interface RunSummary {
  id: string; service: string; start: number; durationMs: number;
  /** Agents in the order they acted (LangGraph: graph-node visits; otherwise agent invocations). */
  route: string[];
  /** The route without its hub (an agent such as a supervisor that every other step returns to), and the hub. */
  path: string[]; hub: string | null;
  tokensIn: number; tokensOut: number; llmCalls: number; toolCalls: number; toolErrors: number;
  error: boolean; retryLoops: number;
  agents: Record<string, AgentUse>;
}
export interface RouteStat {
  key: string; path: string[]; hub: string | null; service: string; runs: number; share: number;
  tokens: {median: number; mean: number}; durationMs: {median: number}; errorRate: number; examples: string[];
}
export type Flag = 'cost' | 'slow' | 'rare-route' | 'error' | 'retry-loop' | 'revisits';
export interface Outlier { id: string; service: string; start: number; flags: {flag: Flag; detail: string}[]; tokens: number; durationMs: number; routeKey: string }
export interface RunsReport {
  generated: number; runs: RunSummary[]; routes: RouteStat[]; outliers: Outlier[];
  agents: (AgentUse & {name: string; service: string; runs: number})[];
  totals: {runs: number; services: number; tokensIn: number; tokensOut: number; llmCalls: number; toolCalls: number; toolErrors: number; errorRuns: number};
}

const RETRY = 3;

/** The hub: one agent that occupies every other step of the route (supervisor / router patterns). */
export function splitHub(route: string[]): {path: string[]; hub: string | null} {
  if (route.length >= 3) for (const off of [0, 1]) {
    const cand = route[off], times = route.filter(r => r === cand).length;
    if (times >= 2 && route.every((r, i) => (i % 2 === off) === (r === cand))) return {path: route.filter(r => r !== cand), hub: cand};
  }
  return {path: route, hub: null};
}

export function summarizeRun(spans: Span[]): RunSummary | null {
  const ok = spans.filter(s => Number.isFinite(s.start) && Number.isFinite(s.end));
  if (!ok.length) return null;
  const byId = new Map(ok.map(s => [s.spanId, s])), kinds = classify(ok), agents: Record<string, AgentUse> = {};
  const use = (name: string) => agents[name] ??= {visits: 0, tokens: 0, llmCalls: 0, toolCalls: 0, toolErrors: 0};
  let route: string[], ownerName: (s: Span) => string | undefined;
  if (isLangGraph(ok)) {
    const {visits, nodeOf} = langGraphVisits(ok);
    route = visits.map(v => v.name);
    ownerName = s => nodeOf(s)?.name;
  } else {
    const agentSpans = ok.filter(s => kinds.get(s.spanId) === 'agent').sort((a, b) => a.start - b.start);
    route = agentSpans.map(agentName);
    const isAgent = new Set(agentSpans.map(s => s.spanId));
    ownerName = s => { for (let p = s.parentId ? byId.get(s.parentId) : undefined, g = 0; p && g < 256; p = p.parentId ? byId.get(p.parentId) : undefined, g++) if (isAgent.has(p.spanId)) return agentName(p); return undefined; };
  }
  if (!route.length) return null; // e.g. the Anthropic SDK's own one-span traces: no agents, nothing to summarise
  for (const r of route) use(r).visits++;
  let tokensIn = 0, tokensOut = 0, llmCalls = 0, toolCalls = 0, toolErrors = 0, retryLoops = 0;
  const streak = new Map<string, number>(); // owner|tool|args -> consecutive failures
  for (const s of ok.slice().sort((a, b) => a.start - b.start)) {
    const k = kinds.get(s.spanId), owner = ownerName(s) ?? `?${s.parentId ?? s.spanId}`; // unowned calls: keep each caller separate
    if (k === 'llm') {
      tokensIn += tokIn(s); tokensOut += tokOut(s); llmCalls++;
      if (agents[owner]) { const u = use(owner); u.llmCalls++; u.tokens += tokIn(s) + tokOut(s); }
    } else if (k === 'tool') {
      toolCalls++; if (s.error) toolErrors++;
      if (agents[owner]) { const u = use(owner); u.toolCalls++; if (s.error) u.toolErrors++; }
      const key = `${owner}|${toolName(s)}|${s.attrs['shadow.args_hash'] ?? ''}`;
      // same rule as the live detector (core/detectors.ts): a call that can change things ends the agent's other
      // streaks; pure lookups (isReadOnlyTool) don't, so "fail, search, fail, search, fail" is still a loop
      if (!isReadOnlyTool(toolName(s))) for (const k2 of streak.keys()) if (k2 !== key && k2.startsWith(`${owner}|`)) streak.delete(k2);
      const n = s.error ? (streak.get(key) ?? 0) + 1 : 0; streak.set(key, n);
      if (n === RETRY) retryLoops++;
    }
  }
  const start = Math.min(...ok.map(s => s.start)), end = Math.max(...ok.map(s => s.end));
  const root = ok.find(s => !s.parentId);
  return {id: ok[0].traceId, service: ok[0].service, start, durationMs: end - start, route, ...splitHub(route),
    tokensIn, tokensOut, llmCalls, toolCalls, toolErrors, error: !!root?.error, retryLoops, agents};
}

const median = (xs: number[]) => { if (!xs.length) return 0; const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const routeKey = (r: Pick<RunSummary, 'service' | 'path' | 'hub'>) => `${r.service}: ${r.path.join(' → ') || '(no steps)'}${r.hub ? ` via ${r.hub}` : ''}`;

/** Group runs by route and flag the ones that stand out. Comparisons need a few runs to mean anything. */
export function buildRunsReport(runs: RunSummary[], now = Date.now()): RunsReport {
  const byRoute = new Map<string, RunSummary[]>(), byService = new Map<string, RunSummary[]>();
  for (const r of runs) {
    (byRoute.get(routeKey(r)) ?? byRoute.set(routeKey(r), []).get(routeKey(r))!).push(r);
    (byService.get(r.service) ?? byService.set(r.service, []).get(r.service)!).push(r);
  }
  const tok = (r: RunSummary) => r.tokensIn + r.tokensOut;
  const routes: RouteStat[] = [...byRoute].map(([key, rs]) => ({
    key, path: rs[0].path, hub: rs[0].hub, service: rs[0].service, runs: rs.length, share: rs.length / byService.get(rs[0].service)!.length,
    tokens: {median: median(rs.map(tok)), mean: rs.reduce((s, r) => s + tok(r), 0) / rs.length},
    durationMs: {median: median(rs.map(r => r.durationMs))}, errorRate: rs.filter(r => r.error).length / rs.length,
    examples: rs.slice(-3).map(r => r.id),
  })).sort((a, b) => b.runs - a.runs);

  const outliers: Outlier[] = [];
  for (const r of runs) {
    const peers = byRoute.get(routeKey(r))!, svc = byService.get(r.service)!, flags: Outlier['flags'] = [];
    // compare with the same route when it has enough runs, otherwise with the whole service
    const base = peers.length >= 3 ? peers : svc.length >= 3 ? svc : null, what = base === peers ? 'this route' : 'this service';
    if (base) {
      const mt = median(base.map(tok)), md = median(base.map(x => x.durationMs));
      if (mt > 0 && tok(r) > 2 * mt) flags.push({flag: 'cost', detail: `${(tok(r) / mt).toFixed(1)}× the usual tokens for ${what}`});
      if (md > 0 && r.durationMs > 2 * md) flags.push({flag: 'slow', detail: `${(r.durationMs / md).toFixed(1)}× the usual duration for ${what}`});
    }
    if (svc.length >= 5 && peers.length / svc.length < 0.1) flags.push({flag: 'rare-route', detail: `route taken by ${peers.length} of ${svc.length} runs`});
    if (r.error) flags.push({flag: 'error', detail: 'the run ended in an error'});
    if (r.retryLoops) flags.push({flag: 'retry-loop', detail: `${r.retryLoops} tool call(s) failed ${RETRY}+ times in a row with the same arguments`});
    const worst = Object.entries(r.agents).filter(([n]) => n !== r.hub).sort((a, b) => b[1].visits - a[1].visits)[0];
    if (worst && worst[1].visits >= 3) flags.push({flag: 'revisits', detail: `${worst[0]} was handed the task ${worst[1].visits} times`});
    if (flags.length) outliers.push({id: r.id, service: r.service, start: r.start, flags, tokens: tok(r), durationMs: r.durationMs, routeKey: routeKey(r)});
  }
  outliers.sort((a, b) => b.start - a.start);

  const agents = new Map<string, AgentUse & {name: string; service: string; runs: number}>();
  for (const r of runs) for (const [name, u] of Object.entries(r.agents)) {
    const k = r.service + '|' + name, a = agents.get(k) ?? {name, service: r.service, runs: 0, visits: 0, tokens: 0, llmCalls: 0, toolCalls: 0, toolErrors: 0};
    a.runs++; a.visits += u.visits; a.tokens += u.tokens; a.llmCalls += u.llmCalls; a.toolCalls += u.toolCalls; a.toolErrors += u.toolErrors;
    agents.set(k, a);
  }
  const sum = (f: (r: RunSummary) => number) => runs.reduce((s, r) => s + f(r), 0);
  return {
    generated: now, runs: runs.slice().sort((a, b) => b.start - a.start), routes, outliers,
    agents: [...agents.values()].sort((a, b) => b.tokens - a.tokens),
    totals: {runs: runs.length, services: byService.size, tokensIn: sum(r => r.tokensIn), tokensOut: sum(r => r.tokensOut),
      llmCalls: sum(r => r.llmCalls), toolCalls: sum(r => r.toolCalls), toolErrors: sum(r => r.toolErrors), errorRuns: runs.filter(r => r.error).length},
  };
}
