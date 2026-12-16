import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Alerter, appleString, type Alert} from '../src/daemon/alerts.ts';
import {ClaudeAlerts} from '../src/daemon/claude-alerts.ts';
import {OtelLive} from '../src/sources/otel/live.ts';
import type {Span} from '../src/sources/otel/otlp.ts';
import type {LiveRegistry, Send} from '../src/sources/claude-code/live.ts';
import type {Trace} from '../src/core/index.ts';

const base = {source: 'otel' as const, kind: 'error', title: 't', text: 'x', url: 'u'};

test('alerter: de-duplicates by key, rate limits, survives a failing channel', async () => {
  const got: Alert[] = [];
  const a = new Alerter({perMinute: 2, sinks: [x => { got.push(x); }, () => { throw new Error('down'); }]});
  assert.ok(a.notify({...base, key: 'a'}, 0));
  assert.ok(!a.notify({...base, key: 'a'}, 1), 'duplicate key');
  assert.ok(a.notify({...base, key: 'b'}, 2));
  assert.ok(!a.notify({...base, key: 'c'}, 3), 'over 2 per minute');
  assert.ok(a.notify({...base, key: 'd'}, 70_000), 'allowed again a minute later');
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(got.map(x => x.key), ['a', 'b', 'd']);
  assert.deepEqual({dropped: a.status().dropped, failed: a.status().failed}, {dropped: 1, failed: 3});
  assert.equal(new Alerter().enabled, false, 'no channels unless asked for');
});

test('alerter: notification text is quoted for AppleScript', () => {
  assert.equal(appleString('say "hi" \\ bye\nnext'), '"say \\"hi\\" \\\\ bye next"');
});

test('otel alerts: a newly received run with a retry loop calls onRun with its flags; restored history does not', async () => {
  const calls: string[][] = [];
  const live = new OtelLive({idleMs: 3000, onRun: (_run, flags) => calls.push(flags.map(f => f.flag))});
  const t0 = Date.now(), tr = 'f'.repeat(32), spans: Span[] = [
    {traceId: tr, spanId: '1'.padStart(16, '0'), name: 'a', start: t0, end: t0 + 5000, error: true, service: 's', attrs: {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'coder'}},
    ...[2, 3, 4].map(i => ({traceId: tr, spanId: String(i).padStart(16, '0'), parentId: '1'.padStart(16, '0'), name: 't', start: t0 + i * 100, end: t0 + i * 100 + 50, error: true, service: 's',
      attrs: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'run_tests', 'shadow.args_hash': 'aa'}})),
  ];
  live.ingest(spans); live.flush(Date.now() + 1000);
  assert.deepEqual(calls, [['error', 'retry-loop']]);
  live.stop();
});

test('claude alerts: anomalies present at start-up are baseline; new ones alert once', async () => {
  let send: Send | null = null;
  const registry = {get: () => ({subscribe: async (s: Send) => { send = s; return () => {}; }})} as unknown as LiveRegistry;
  const got: Alert[] = [];
  const ca = new ClaudeAlerts(registry, new Alerter({sinks: [x => { got.push(x); }]}), 'http://v/');
  const agents = [{id: 0, role: 'main', name: 'claude · demo · 1234', team: 0, parent: -1, depth: 0, born: 0}, {id: 1, role: 'tool', name: 'Bash', team: 0, parent: -1, depth: 0, born: 0}];
  const loop = (t: number) => [0, 1, 2].flatMap(i => [{t: t + i * 100, k: 'msg' as const, a: 0, b: 1, kind: 'call', tok: 20, sig: 's' + t}, {t: t + i * 100 + 50, k: 'msg' as const, a: 1, b: 0, kind: 'error', tok: 20, sig: 's' + t}]);
  const trace: Trace = {arch: 'claude-code', agents, events: [{t: 0, k: 'join', a: 0}, {t: 0, k: 'join', a: 1}, ...loop(1000)], endT: 5000, groups: ['demo']};
  send!('snapshot', trace);
  assert.equal(got.length, 0, 'the loop that was already there does not alert');
  send!('append', {agents: [], events: loop(90_000), endT: 100_000, groups: ['demo'], timeMap: []});
  ca.check(false); ca.check(false);
  await new Promise(r => setTimeout(r, 10)); // channels are called asynchronously
  assert.equal(got.length, 1); assert.equal(got[0].title, 'retry loop'); assert.match(got[0].url, /session=recent/);
  ca.stop();
});
