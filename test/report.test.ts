import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildReport, collapse, mineToolHabits, sessionStats} from '../src/sources/claude-code/report.ts';
import {ClaudeCodeConverter, type CCRecord} from '../src/sources/claude-code/convert.ts';

const SID = 'aaaaaaaa-0000-0000-0000-000000000000', src = {sessionId: SID};
let clock = Date.parse('2026-02-01T09:00:00Z'), n = 0;
const at = (dt = 2000) => new Date(clock += dt).toISOString();
const prompt = (text: string, dt?: number): CCRecord => ({uuid: 'u' + n++, type: 'user', timestamp: at(dt), message: {role: 'user', content: text}});
/** One API response split over several records, each repeating the same usage (as Claude Code logs it). */
const response = (id: string, tools: [string, string, object][], out = 100): CCRecord[] => tools.map(([tid, name, input]) => ({
  uuid: 'u' + n++, type: 'assistant', timestamp: at(500),
  message: {id, model: 'claude-test', role: 'assistant', content: [{type: 'tool_use', id: tid, name, input}],
    usage: {input_tokens: 10, output_tokens: out, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50}},
}));
const result = (tid: string, isError = false): CCRecord => ({uuid: 'u' + n++, type: 'user', timestamp: at(500), message: {role: 'user', content: [{type: 'tool_result', tool_use_id: tid, content: 'SECRET-OUTPUT', is_error: isError}]}});

function turn(k: number, fail = false): CCRecord[] {
  return [prompt('SECRET-PROMPT ' + k),
    ...response('m' + k + 'a', [['r' + k, 'Read', {file_path: '/w/a.ts'}]]), result('r' + k),
    ...response('m' + k + 'b', [['e' + k, 'Edit', {file_path: '/w/a.ts', old_string: 'x', new_string: 'y'}]]), result('e' + k),
    ...response('m' + k + 'c', [['b' + k, 'Bash', {command: 'npm test'}], ['b' + k + 'x', 'Bash', {command: 'npm test'}]]), result('b' + k, fail), result('b' + k + 'x')];
}

test('report: usage is counted once per response, prompts/turns/errors/re-reads are right, no content kept', () => {
  const recs = [...turn(1), ...turn(2, true), ...turn(3), prompt('<task-notification>injected</task-notification>'), ...turn(4)];
  const {stat, turns} = sessionStats({id: SID, project: 'demo', title: 'Demo'}, recs.map(rec => ({rec, src})));
  assert.equal(stat.prompts, 4, 'injected <…> text is not a prompt');
  assert.equal(turns.length, 4);
  assert.deepEqual(turns[0], ['Read', 'Edit', 'Bash', 'Bash']);
  assert.equal(stat.tokens.output, 4 * 3 * 100, 'the Bash response has two records but its usage counts once');
  assert.equal(stat.tokens.cacheRead, 4 * 3 * 1000);
  assert.deepEqual(stat.tools.Bash, {calls: 8, errors: 1});
  assert.deepEqual(stat.rereads, [{file: '/w/a.ts', n: 4}]);
  assert.ok(stat.activeMs > 0 && stat.activeMs < 60_000);
  const r = buildReport([{stat, turns}]), json = JSON.stringify(r);
  assert.ok(!json.includes('SECRET'), 'no prompt or tool output text in the report');
  assert.ok(!json.includes('npm test'), 'no tool input text in the report');
  assert.deepEqual(r.habits[0].steps, ['Read', 'Edit', 'Bash']);
});

test('converter: output tokens from a split response are counted once', () => {
  const c = new ClaudeCodeConverter();
  for (const rec of [prompt('hi'), ...response('same', [['x1', 'Bash', {command: 'a'}], ['x2', 'Bash', {command: 'b'}], ['x3', 'Bash', {command: 'c'}]], 3000)]) c.push(rec, src);
  const calls = c.snapshot().events.filter(e => e.k === 'msg' && e.kind === 'call');
  assert.equal(calls.reduce((s, e) => s + (e.k === 'msg' ? e.tok : 0), 0) < 2 * 3000 + 300, true, 'not 3 × 3000');
});

test('habits: runs collapse, rotations and repeats of one loop are one cycle', () => {
  assert.deepEqual(collapse(['Read', 'Read', 'Read', 'Edit', 'Edit', 'Bash']), ['Read', 'Edit', 'Bash']);
  const loop = ['Read', 'Edit', 'Bash', 'Read', 'Edit', 'Bash', 'Read', 'Edit', 'Bash'];
  const turns = Array.from({length: 6}, (_, i) => ({seq: i % 2 ? loop.slice(1) : loop, session: 's' + (i % 2), project: 'p'}));
  const h = mineToolHabits(turns);
  const reb = h.filter(x => x.steps.length === 3 && new Set(x.steps).size === 3);
  assert.equal(reb.length, 1, `one entry for the read-edit-bash loop, got ${JSON.stringify(h.map(x => x.steps.join('>')))}`);
  assert.ok(reb[0].cycle);
  assert.ok(!h.some(x => x.steps.length > 3 && x.steps.every((s, i) => s === x.steps[i % 3])), 'no repeated copies of the loop');
});
