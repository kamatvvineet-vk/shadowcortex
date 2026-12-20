// Opening a single OpenTelemetry run: OtelLive.runTrace and GET /api/otel/run?id= (design acceptance criterion 11).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {OtelLive} from '../src/sources/otel/live.ts';
import {otelRoutes} from '../src/daemon/otel-routes.ts';
import {startServer} from '../src/daemon/server.ts';
import {agentLabel, type Trace} from '../src/core/index.ts';

const T0 = Date.parse('2026-03-01T12:00:00Z');
const A = 'a1'.repeat(16), B = 'b2'.repeat(16), C = 'c3'.repeat(16);
interface S { n: number; parent?: number; name: string; start: number; end: number; attrs: Record<string, string | number>; error?: boolean }

/** One run: <agent> invokes <tool> and a model. Names differ per run so leaks are visible. */
function runSpans(agent: string, tool: string, base: number): S[] {
  return [
    {n: 1, name: `invoke_agent ${agent}`, start: base, end: base + 6000, attrs: {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent}},
    {n: 2, parent: 1, name: 'chat', start: base + 100, end: base + 900, attrs: {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': `model-of-${agent}`, 'gen_ai.usage.input_tokens': 500, 'gen_ai.usage.output_tokens': 50}},
    {n: 3, parent: 1, name: `execute_tool ${tool}`, start: base + 1000, end: base + 1500, attrs: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'gen_ai.tool.call.arguments': '{"q":"TOP-SECRET-ARGS"}'}},
  ];
}
const hexId = (n: number) => n.toString(16).padStart(16, '0');
function otlp(trace: string, spans: S[]) {
  const val = (v: string | number) => typeof v === 'string' ? {stringValue: v} : {intValue: String(v)};
  return {resourceSpans: [{resource: {attributes: [{key: 'service.name', value: {stringValue: 'demo-app'}}]}, scopeSpans: [{scope: {name: 't'}, spans: spans.map(s => ({
    traceId: trace, spanId: hexId(s.n), parentSpanId: s.parent ? hexId(s.parent) : '', name: s.name, kind: 1,
    startTimeUnixNano: String(BigInt(s.start) * 1_000_000n), endTimeUnixNano: String(BigInt(s.end) * 1_000_000n),
    attributes: Object.entries(s.attrs).map(([key, v]) => ({key, value: val(v)})), status: {code: s.error ? 2 : 1}}))}]}]};
}

async function withServer(fn: (url: string, live: OtelLive) => Promise<void>) {
  const live = new OtelLive({idleMs: 3000}); // no store: the same as --no-otel-store
  const server = await startServer({root: '/nonexistent', port: 0, routes: [otelRoutes(live, 0)]});
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  try {
    // two overlapping runs (same start time) and a third later one
    for (const [id, agent, tool, base] of [[A, 'alpha', 'tool_a', T0], [B, 'beta', 'tool_b', T0 + 500], [C, 'gamma', 'tool_c', T0 + 60_000]] as const) {
      const r = await fetch(url + '/v1/traces', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(otlp(id, runSpans(agent, tool, base)))});
      assert.equal(r.status, 200);
    }
    live.flush(Date.now() + 10_000);
    assert.equal(live.status().traces, 3);
    await fn(url, live);
  } finally { live.stop(); server.close(); }
}

const names = (t: Trace) => t.agents.map(a => a.name).filter(Boolean).sort();

test('otel run (11): /api/otel/run?id= returns only that run, even when runs overlap', async () => {
  await withServer(async url => {
    for (const [id, agent, tool, others] of [[A, 'alpha', 'tool_a', ['beta', 'gamma']], [B, 'beta', 'tool_b', ['alpha', 'gamma']]] as const) {
      const r = await fetch(`${url}/api/otel/run?id=${id}`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /json/);
      const t = await r.json() as Trace, body = JSON.stringify(t);
      assert.deepEqual(names(t), ['demo-app', agent, `model-of-${agent}`, tool].sort(), 'only this run\'s agents');
      for (const o of others) assert.ok(!body.includes(o), `${o} leaked into ${agent}'s run`);
      assert.ok(!body.includes('TOP-SECRET'));
      // events refer only to agents of this trace, and the run has real content
      assert.ok(t.events.length > 5);
      for (const e of t.events) { assert.ok(t.agents[e.a], 'event.a resolves'); if ('b' in e) assert.ok(t.agents[e.b as number], 'event.b resolves'); }
      assert.ok(t.agents.some(a => agentLabel(a) === agent));
      assert.ok(t.events.every(e => e.t >= 0 && e.t <= t.endT));
    }
  });
});

test('otel run (11): an unknown id gives 404; a missing or empty id does not return a trace', async () => {
  await withServer(async url => {
    assert.equal((await fetch(`${url}/api/otel/run?id=${'d4'.repeat(16)}`)).status, 404);
    assert.equal((await fetch(`${url}/api/otel/run?id=not-a-trace-id`)).status, 404);
    assert.equal((await fetch(`${url}/api/otel/run?id=..%2F..%2Fetc%2Fpasswd`)).status, 404);
    for (const q of ['', '?id=']) assert.ok([400, 404].includes((await fetch(`${url}/api/otel/run${q}`)).status), `status for "${q}"`);
  });
});

test('otel run (11): runTrace works without a store and returns null for unknown ids', async () => {
  await withServer(async (_url, live) => {
    const t = live.runTrace(A);
    assert.ok(t && names(t).includes('alpha') && !names(t).includes('beta'));
    assert.equal(live.runTrace('e5'.repeat(16)), null);
    assert.equal(live.status().stored, null, 'no store is in use');
    // asking for a run does not disturb the live combined view
    assert.equal(live.status().traces, 3);
    const got: Trace[] = [];
    const off = await live.subscribe((ev, d) => { if (ev === 'snapshot') got.push(d as Trace); });
    off();
    assert.equal(got[0].agents.filter(a => a.name === 'alpha' || a.name === 'beta' || a.name === 'gamma').length, 3);
  });
});
