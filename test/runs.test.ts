import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Span} from '../src/sources/otel/otlp.ts';
import {buildRunsReport, splitHub, summarizeRun, type RunSummary} from '../src/sources/otel/runs.ts';
import {OtelStore} from '../src/sources/otel/store.ts';
import {OtelLive} from '../src/sources/otel/live.ts';

const T0 = Date.parse('2026-04-01T09:00:00Z');
let ids = 0;
/** A GenAI-convention run: a supervisor invoking workers in order; each worker makes one LLM call (+ tools). */
function run(n: number, workers: string[], opts: {tok?: number; failingTool?: number; error?: boolean; service?: string} = {}): Span[] {
  const trace = n.toString(16).padStart(32, '0'), out: Span[] = [], service = opts.service ?? 'app';
  let t = T0 + n * 60_000;
  const sp = (parent: string | undefined, name: string, attrs: Record<string, string | number>, dur: number, error = false) => {
    const spanId = (++ids).toString(16).padStart(16, '0');
    out.push({traceId: trace, spanId, ...(parent ? {parentId: parent} : {}), name, start: t, end: t + dur, error, service, attrs}); t += 5; return spanId;
  };
  const root = sp(undefined, 'invoke_agent supervisor', {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'supervisor'}, 30_000, opts.error);
  for (const w of workers) {
    const a = sp(root, 'invoke_agent ' + w, {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': w}, 2000);
    sp(a, 'chat', {'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': opts.tok ?? 1000, 'gen_ai.usage.output_tokens': 100}, 500);
    if (w === 'coder') for (let i = 0; i < (opts.failingTool ?? 0); i++)
      sp(a, 'execute_tool run_tests', {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'run_tests', 'shadow.args_hash': 'abcd1234'}, 200, true);
  }
  return out;
}
const summarize = (spans: Span[]) => summarizeRun(spans)!;

test('runs: hub detection reads a supervisor route as its workers', () => {
  assert.deepEqual(splitHub(['supervisor', 'researcher', 'supervisor', 'coder', 'supervisor']), {path: ['researcher', 'coder'], hub: 'supervisor'});
  assert.deepEqual(splitHub(['researcher', 'coder', 'reviewer']), {path: ['researcher', 'coder', 'reviewer'], hub: null});
  assert.deepEqual(splitHub(['a', 'b']), {path: ['a', 'b'], hub: null});
});

test('runs: per-run summary counts tokens, calls and retry loops, per agent', () => {
  const r = summarize(run(1, ['researcher', 'coder'], {failingTool: 3}));
  assert.deepEqual(r.route, ['supervisor', 'researcher', 'coder']);
  assert.equal(r.tokensIn, 2000); assert.equal(r.tokensOut, 200); assert.equal(r.llmCalls, 2);
  assert.equal(r.toolErrors, 3); assert.equal(r.retryLoops, 1);
  assert.deepEqual(r.agents.coder, {visits: 1, tokens: 1100, llmCalls: 1, toolCalls: 3, toolErrors: 3});
  // a write between the failures means the agent changed something: not a retry loop
  const fixing = run(2, ['coder'], {failingTool: 0});
  const coder = fixing.find(x => x.name === 'invoke_agent coder')!;
  let t = coder.start + 100;
  for (let i = 0; i < 4; i++) for (const [tool, err] of [['run_tests', true], ['write_code', false]] as const)
    fixing.push({traceId: coder.traceId, spanId: `fx${i}${tool}`.padEnd(16, '0'), parentId: coder.spanId, name: tool, start: t, end: (t += 50), error: err, service: 'app',
      attrs: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'shadow.args_hash': tool}});
  assert.equal(summarize(fixing).retryLoops, 0);
  // a lookup between the failures changes nothing: still a loop
  const looking = run(3, ['coder'], {failingTool: 0});
  const c3 = looking.find(x => x.name === 'invoke_agent coder')!;
  let t3 = c3.start + 100;
  for (let i = 0; i < 3; i++) for (const [tool, err] of [['run_tests', true], ['search_notes', false]] as const)
    looking.push({traceId: c3.traceId, spanId: `lk${i}${tool}`.padEnd(16, '0'), parentId: c3.spanId, name: tool, start: t3, end: (t3 += 50), error: err, service: 'app',
      attrs: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'shadow.args_hash': tool}});
  assert.equal(summarize(looking).retryLoops, 1);
  assert.equal(summarizeRun([{traceId: 'x', spanId: 'y', name: 'anthropic.messages.create', start: 1, end: 2, error: false, service: 's', attrs: {'gen_ai.operation.name': 'chat'}}]), null,
    'a trace with no agents (e.g. the SDK\'s own span) is not a run');
});

test('runs: routes are grouped; costly, rare, failing and looping runs are flagged', () => {
  const runs: RunSummary[] = [];
  for (let i = 0; i < 10; i++) runs.push(summarize(run(10 + i, ['researcher', 'coder', 'reviewer'])));
  runs.push(summarize(run(30, ['researcher', 'coder', 'reviewer'], {tok: 5000})));            // 5× the tokens
  runs.push(summarize(run(31, ['coder'])));                                                   // unusual route
  runs.push(summarize(run(32, ['researcher', 'coder', 'reviewer'], {failingTool: 4, error: true})));
  const rep = buildRunsReport(runs), flags = (n: number) => rep.outliers.find(o => o.id === n.toString(16).padStart(32, '0'))?.flags.map(f => f.flag) ?? [];
  assert.equal(rep.routes[0].runs, 12); assert.equal(rep.routes[0].key, 'app: supervisor → researcher → coder → reviewer');
  assert.deepEqual(flags(30), ['cost']);
  assert.ok(flags(31).includes('rare-route'));
  assert.deepEqual(flags(32).sort(), ['error', 'retry-loop']);
  assert.equal(flags(12).length, 0, 'ordinary runs are not flagged');
  assert.equal(rep.totals.runs, 13); assert.equal(rep.totals.errorRuns, 1);
  assert.equal(rep.agents.find(a => a.name === 'coder')!.runs, 13);
});

test('store: runs survive a restart, files are owner-only, old days are pruned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'otel-store-'));
  const today = (spans: Span[]) => { const d = Date.now() - spans[0].start; return spans.map(s => ({...s, start: s.start + d, end: s.end + d})); };
  try {
    const store = new OtelStore({dir, retentionDays: 14});
    await store.save(today(run(40, ['researcher']))); await store.save(today(run(41, ['coder'])));
    await writeFile(join(dir, '2020-01-01.jsonl'), JSON.stringify({v: 1, spans: run(42, ['old'])}) + '\n');
    // a run stored by an older version, with an attribute the current allow-list drops
    await writeFile(join(dir, new Date().toISOString().slice(0, 10) + '.jsonl'),
      JSON.stringify({v: 1, spans: today(run(43, ['coder'])).map(x => ({...x, attrs: {...x.attrs, crew_tasks: 'OLD-SECRET'}}))}) + '\n', {flag: 'a'});
    const loaded = await new OtelStore({dir, retentionDays: 14}).load();
    assert.ok(!JSON.stringify(loaded).includes('OLD-SECRET'), 'old stored runs are cleaned on load');
    assert.equal(loaded.length, 3, 'three recent runs back; the 2020 file is pruned');
    assert.ok(!(await readdir(dir)).includes('2020-01-01.jsonl'));
    const f = (await readdir(dir))[0];
    assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    const live = new OtelLive({store: new OtelStore({dir}), idleMs: 3000});
    await live.ready;
    assert.equal(live.status().restored, 3);
    assert.equal((await live.runsReport()).totals.runs, 3);
    live.stop();
  } finally { await rm(dir, {recursive: true, force: true}); }
});
