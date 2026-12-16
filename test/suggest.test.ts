import {test} from 'node:test';
import assert from 'node:assert/strict';
import {suggestFromClaude, suggestFromRuns, rank} from '../src/sources/suggest.ts';
import {buildRunsReport, type RunSummary} from '../src/sources/otel/runs.ts';
import type {Report} from '../src/sources/claude-code/report.ts';

const zero = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0};
const claude = (over: Partial<Report> = {}): Report => ({generated: 0, sessions: [], totals: {sessions: 1, projects: 1, activeMs: 0, prompts: 0, turns: 0, tokens: zero, subagents: 0},
  tools: [], habits: [], rereads: [], loops: [], ...over});

test('suggest/claude: re-read files, loops, edit-run habits and failing tools each produce a fix; temp files and thin evidence do not', () => {
  const s = suggestFromClaude(claude({
    rereads: [{file: '/w/app/ARCH.md', project: 'app', n: 30}, {file: '/var/folders/zz/T/plot.html', project: 'app', n: 20}, {file: '/w/app/small.md', project: 'app', n: 4}],
    loops: [{session: 's', project: 'app', tool: 'Bash', times: 3, at: 0}],
    habits: [{steps: ['Read', 'Edit', 'Bash'], count: 40, turns: 20, sessions: 2, projects: ['app'], cycle: true}],
    tools: [{name: 'Bash', calls: 100, errors: 20}, {name: 'Read', calls: 100, errors: 1}],
  }));
  const ids = s.map(x => x.id).sort();
  assert.deepEqual(ids, ['hook:edit-run', 'loops', 'reread:app:/w/app/ARCH.md', 'tool:Bash']);
  const hook = s.find(x => x.id === 'hook:edit-run')!;
  assert.equal(hook.snippet.kind, 'settings');
  assert.deepEqual(Object.keys(JSON.parse(hook.snippet.text).hooks), ['PostToolUse']);
  assert.match(s.find(x => x.id.startsWith('reread'))!.snippet.text, /read \/w\/app\/ARCH\.md 30 times/);
  assert.deepEqual(suggestFromClaude(claude()), [], 'no evidence, no suggestions');
});

const run = (i: number, over: Partial<RunSummary> = {}): RunSummary => ({id: 'r' + i, service: 'app', start: i, durationMs: 1000, route: ['supervisor', 'researcher', 'supervisor', 'coder', 'supervisor'],
  path: ['researcher', 'coder'], hub: 'supervisor', tokensIn: 900, tokensOut: 100, llmCalls: 5, toolCalls: 2, toolErrors: 0, error: false, retryLoops: 0,
  agents: {supervisor: {visits: 3, tokens: 400, llmCalls: 3, toolCalls: 0, toolErrors: 0}, researcher: {visits: 1, tokens: 300, llmCalls: 1, toolCalls: 1, toolErrors: 0}, coder: {visits: 1, tokens: 300, llmCalls: 1, toolCalls: 1, toolErrors: 0}}, ...over});

test('suggest/runs: costly hub, dominant route and retry loops are suggested; too little history suggests nothing', () => {
  const runs = Array.from({length: 6}, (_, i) => run(i));
  runs.push(run(9, {retryLoops: 1, toolErrors: 3, agents: {...run(0).agents, coder: {visits: 1, tokens: 300, llmCalls: 1, toolCalls: 4, toolErrors: 3}}}));
  const s = rank(suggestFromRuns(buildRunsReport(runs)));
  assert.deepEqual(s.map(x => x.id).sort(), ['hub:app', 'loop:app', 'route:app']);
  assert.match(s.find(x => x.id === 'hub:app')!.evidence, /supervisor used 40% of app's tokens/);
  assert.match(s.find(x => x.id === 'loop:app')!.title, /coder/);
  assert.match(s.find(x => x.id === 'route:app')!.snippet.text, /add_edge\(START, "researcher"\)/);
  assert.deepEqual(suggestFromRuns(buildRunsReport(runs.slice(0, 2))), [], 'two runs are not enough history');
});
