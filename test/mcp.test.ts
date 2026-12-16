import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handle, type LessonData} from '../src/daemon/mcp.ts';
import {buildRunsReport, type RunSummary} from '../src/sources/otel/runs.ts';
import type {Report} from '../src/sources/claude-code/report.ts';

const zero = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0};
const claude: Report = {generated: 0, sessions: [], totals: {sessions: 1, projects: 1, activeMs: 0, prompts: 0, turns: 0, tokens: zero, subagents: 0},
  tools: [{name: 'Bash', calls: 50, errors: 10}], habits: [], rereads: [{file: '/w/app/ARCH.md', project: 'app', n: 20}], loops: []};
const run = (i: number, err = false): RunSummary => ({id: 'r' + i, service: 'bot', start: i, durationMs: 1000, route: ['sup', 'res', 'sup'], path: ['res'], hub: 'sup',
  tokensIn: 900, tokensOut: 100, llmCalls: 2, toolCalls: 1, toolErrors: err ? 1 : 0, error: err, retryLoops: 0,
  agents: {sup: {visits: 2, tokens: 600, llmCalls: 1, toolCalls: 0, toolErrors: 0}, res: {visits: 1, tokens: 400, llmCalls: 1, toolCalls: 1, toolErrors: err ? 1 : 0}}});
const data: LessonData = {claude: async () => claude, runs: async () => buildRunsReport([run(1), run(2), run(3), run(4, true)])};
const call = async (name: string, args = {}) => ((await handle({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name, arguments: args}}, data))!.result as {content: {text: string}[]}).content[0].text;

test('mcp: initialize echoes the protocol version; tools/list; notifications get no reply; unknown methods error', async () => {
  const init = await handle({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}, data);
  assert.deepEqual((init!.result as {protocolVersion: string}).protocolVersion, '2025-03-26');
  const list = await handle({jsonrpc: '2.0', id: 2, method: 'tools/list'}, data);
  assert.deepEqual((list!.result as {tools: {name: string}[]}).tools.map(t => t.name), ['pitfalls', 'past_runs', 'tool_reliability']);
  assert.equal(await handle({jsonrpc: '2.0', method: 'notifications/initialized'}, data), null);
  assert.equal(((await handle({jsonrpc: '2.0', id: 3, method: 'nope'}, data))!.error as {code: number}).code, -32601);
});

test('mcp: tools answer from past sessions and runs, filtered by scope', async () => {
  assert.match(await call('pitfalls', {scope: 'app'}), /Pin the key facts from app\/ARCH\.md/);
  assert.match(await call('pitfalls', {scope: 'unknown-project'}), /No known pitfalls/);
  const runs = await call('past_runs', {app: 'bot'});
  assert.match(runs, /bot: 4 runs, 1 ended in an error/);
  assert.match(runs, /- res via sup: 4 runs \(100%\)/);
  assert.match(await call('past_runs'), /Apps with recorded runs: bot \(4 runs\)/);
  assert.match(await call('tool_reliability'), /Bash 20% failed of 50/);
});
