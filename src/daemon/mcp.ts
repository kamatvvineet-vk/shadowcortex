// `shadowcortex mcp`: a read-only MCP server (stdio) that lets agents look up lessons from past runs before they
// repeat a mistake. It serves the same content-free statistics and suggested fixes as the Report and Runs pages:
// names, counts, rates and advice, never prompts or file contents. Agents that don't call it are unaffected.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout (the MCP stdio transport). Logs go to stderr only.
import {createInterface} from 'node:readline';
import type {Report} from '../sources/claude-code/report.ts';
import type {RunsReport} from '../sources/otel/runs.ts';
import {rank, suggestFromClaude, suggestFromRuns} from '../sources/suggest.ts';

export interface LessonData { claude(): Promise<Report>; runs(): Promise<RunsReport> }
type Json = Record<string, unknown>;
const VERSION = '0.1.0', LATEST = '2025-06-18';

const TOOLS = [
  {name: 'pitfalls', description: 'Known pitfalls and suggested fixes for a project or agent app, learned from past sessions and runs '
    + '(files that keep getting re-read, commands that keep failing, retry loops, costly routing). Call this before starting a task to avoid repeating past mistakes.',
    inputSchema: {type: 'object', properties: {scope: {type: 'string', description: 'Project directory name or agent app (service) name. Omit for everything.'}}, additionalProperties: false}},
  {name: 'past_runs', description: 'How past runs of an agent app went: the usual routes between agents, their token cost and duration, failure rates, '
    + 'and recent runs that stood out (and why). Use it to plan a route or judge whether the current run is unusual.',
    inputSchema: {type: 'object', properties: {app: {type: 'string', description: 'Agent app (OpenTelemetry service name). Omit to list apps.'}}, additionalProperties: false}},
  {name: 'tool_reliability', description: 'Which tools fail most often (Claude Code sessions and agent apps), with failure rates. Use it to anticipate flaky tools.',
    inputSchema: {type: 'object', properties: {scope: {type: 'string', description: 'Project or app name. Omit for everything.'}}, additionalProperties: false}},
];

const pct = (x: number) => (100 * x).toFixed(0) + '%';
const k = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const match = (scope: unknown, v: string) => typeof scope !== 'string' || !scope.trim() || v.toLowerCase().includes(scope.trim().toLowerCase());

async function pitfalls(d: LessonData, a: Json): Promise<string> {
  const all = rank([...suggestFromClaude(await d.claude()), ...suggestFromRuns(await d.runs())]).filter(s => match(a.scope, s.scope));
  if (!all.length) return `No known pitfalls${typeof a.scope === 'string' ? ` for "${a.scope}"` : ''} yet.`;
  return all.slice(0, 8).map((s, i) => `${i + 1}. ${s.title} (${s.scope})\n   Seen: ${s.evidence}\n   Do: ${s.fix}` +
    (s.snippet.kind === 'claude-md' || s.snippet.kind === 'agent-prompt' ? `\n   Rule: ${s.snippet.text}` : '')).join('\n');
}

async function pastRuns(d: LessonData, a: Json): Promise<string> {
  const r = await d.runs(), apps = [...new Set(r.runs.map(x => x.service))];
  if (!apps.length) return 'No agent runs recorded yet.';
  if (typeof a.app !== 'string' || !a.app.trim()) return `Apps with recorded runs: ${apps.map(s => `${s} (${r.runs.filter(x => x.service === s).length} runs)`).join(', ')}. Call again with "app".`;
  const app = apps.find(s => match(a.app, s));
  if (!app) return `No runs for "${a.app}". Known apps: ${apps.join(', ')}.`;
  const runs = r.runs.filter(x => x.service === app), routes = r.routes.filter(x => x.service === app);
  const lines = [`${app}: ${runs.length} runs, ${runs.filter(x => x.error).length} ended in an error.`, 'Routes (most common first):'];
  for (const x of routes.slice(0, 6)) lines.push(`- ${x.path.join(' → ') || '(none)'}${x.hub ? ` via ${x.hub}` : ''}: ${x.runs} runs (${pct(x.share)}), median ${k(x.tokens.median)} tokens, ${(x.durationMs.median / 1000).toFixed(1)} s${x.errorRate ? `, ${pct(x.errorRate)} errors` : ''}`);
  const agents = r.agents.filter(x => x.service === app), total = agents.reduce((s, x) => s + x.tokens, 0);
  lines.push('Agents by token share: ' + agents.slice(0, 6).map(x => `${x.name} ${total ? pct(x.tokens / total) : '-'}${x.toolErrors ? ` (${x.toolErrors} failed tool calls)` : ''}`).join(', '));
  const odd = r.outliers.filter(o => o.service === app).slice(0, 5);
  if (odd.length) lines.push('Recent runs that stood out:', ...odd.map(o => `- ${new Date(o.start).toISOString().slice(0, 16)}: ${o.flags.map(f => f.detail).join('; ')}`));
  return lines.join('\n');
}

async function toolReliability(d: LessonData, a: Json): Promise<string> {
  const lines: string[] = [];
  const c = await d.claude();
  if (match(a.scope, 'claude code') || c.sessions.some(s => match(a.scope, s.project))) {
    const ts = c.tools.filter(t => t.calls >= 10).sort((x, y) => y.errors / y.calls - x.errors / x.calls).slice(0, 6);
    if (ts.length) lines.push('Claude Code tools (all sessions): ' + ts.map(t => `${t.name} ${pct(t.errors / t.calls)} failed of ${t.calls}`).join(', '));
  }
  const r = await d.runs();
  for (const ag of r.agents.filter(x => x.toolCalls >= 3 && match(a.scope, x.service)))
    if (ag.toolErrors) lines.push(`${ag.service} / ${ag.name}: ${ag.toolErrors} of ${ag.toolCalls} tool calls failed (${pct(ag.toolErrors / ag.toolCalls)})`);
  return lines.length ? lines.join('\n') : 'No tool failures recorded for that scope.';
}

/** Handle one JSON-RPC message; returns the response (or null for notifications). Exported for tests. */
export async function handle(msg: Json, data: LessonData): Promise<Json | null> {
  const id = msg.id, method = msg.method, params = (msg.params ?? {}) as Json;
  if (id === undefined || id === null) return null; // notification (e.g. notifications/initialized)
  const ok = (result: unknown) => ({jsonrpc: '2.0', id, result});
  const err = (code: number, message: string) => ({jsonrpc: '2.0', id, error: {code, message}});
  switch (method) {
    case 'initialize': return ok({
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : LATEST,
      capabilities: {tools: {listChanged: false}}, serverInfo: {name: 'shadowcortex-lessons', version: VERSION},
      instructions: 'Read-only lessons from past agent sessions and runs on this machine. Call pitfalls before starting work in a project or app.'});
    case 'ping': return ok({});
    case 'tools/list': return ok({tools: TOOLS});
    case 'tools/call': {
      const name = params.name, args = (params.arguments ?? {}) as Json;
      const fn = name === 'pitfalls' ? pitfalls : name === 'past_runs' ? pastRuns : name === 'tool_reliability' ? toolReliability : null;
      if (!fn) return err(-32602, `unknown tool: ${String(name)}`);
      try { return ok({content: [{type: 'text', text: await fn(data, args)}]}); }
      catch (e) { return ok({content: [{type: 'text', text: `Could not read past runs: ${(e as Error).message}`}], isError: true}); }
    }
    default: return err(-32601, `method not found: ${String(method)}`);
  }
}

/** Serve MCP on stdio until stdin closes. */
export function serveMcp(data: LessonData): Promise<void> {
  const rl = createInterface({input: process.stdin}), pending = new Set<Promise<void>>();
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg: Json;
    try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'parse error'}}) + '\n'); return; }
    const p = handle(msg, data).then(res => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); });
    pending.add(p); void p.finally(() => pending.delete(p));
  });
  // answer every request already received before exiting when the client closes stdin
  return new Promise(resolve => rl.on('close', () => { void Promise.allSettled([...pending]).then(() => resolve()); }));
}
