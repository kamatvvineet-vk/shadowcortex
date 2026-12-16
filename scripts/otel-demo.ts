// Sends realistic multi-agent traces to the OTLP receiver, so the OpenTelemetry source can be tried without an
// agent framework or an API key. Spans use the OpenTelemetry GenAI conventions and are exported when they end,
// like a real SDK's batch exporter.
//   node scripts/otel-demo.ts [--runs 12] [--endpoint http://127.0.0.1:4777] [--seed 1]
import {parseArgs} from 'node:util';
import {randomBytes} from 'node:crypto';

const {values} = parseArgs({options: {runs: {type: 'string', default: '12'}, endpoint: {type: 'string', default: 'http://127.0.0.1:4777'}, seed: {type: 'string', default: '1'}}});
let seed = Number(values.seed) || 1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
const id = (n: number) => randomBytes(n).toString('hex');

interface Sp { traceId: string; spanId: string; parent?: string; name: string; start: number; end: number; attrs: Record<string, string | number>; error?: boolean; service: string }

/** One user request handled by a supervisor and its workers, laid out in time starting at t0. */
function makeRun(t0: number, service: string): Sp[] {
  const traceId = id(16), out: Sp[] = [];
  let t = t0;
  const span = (parent: string | undefined, name: string, dur: number, attrs: Sp['attrs'], error = false): Sp => {
    const s: Sp = {traceId, spanId: id(8), parent, name, start: t, end: t + dur, attrs, error, service}; out.push(s); return s;
  };
  // children finish before the next step starts (awaited calls), so they always end inside their parent agent
  const llm = (parent: string, inTok: number, outTok: number) => { const d = 300 + rnd() * 700; span(parent, 'chat claude', d, {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'claude-sonnet', 'gen_ai.usage.input_tokens': inTok, 'gen_ai.usage.output_tokens': outTok}); t += d + 50 + rnd() * 200; };
  const tool = (parent: string, name: string, args: string, error = false) => { const d = 150 + rnd() * 500; span(parent, 'execute_tool ' + name, d, {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name, 'gen_ai.tool.call.arguments': args}, error); t += d + 50 + rnd() * 200; };
  const agent = (parent: string | undefined, name: string) => span(parent, 'invoke_agent ' + name, 0, {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': name});
  const close = (s: Sp, error = false) => { s.end = t; s.error = error; t += 50; };

  const sup = agent(undefined, 'supervisor'); t += 50;
  llm(sup.spanId, 1500 + rnd() * 2000, 200 + rnd() * 300);
  const res = agent(sup.spanId, 'researcher'); t += 50;
  for (let i = 0, n = 1 + Math.floor(rnd() * 3); i < n; i++) { tool(res.spanId, pick(['web_search', 'web_search', 'fetch_page']), `{"q":${i}}`); llm(res.spanId, 2000 + rnd() * 4000, 150 + rnd() * 400); }
  close(res);
  const cod = agent(sup.spanId, 'coder'); t += 50;
  tool(cod.spanId, 'read_file', `{"path":${Math.floor(rnd() * 5)}}`);
  llm(cod.spanId, 4000 + rnd() * 6000, 600 + rnd() * 1200);
  tool(cod.spanId, 'write_file', '{}');
  const stuck = rnd() < 0.25; // sometimes the coder keeps re-running the same failing tests without changing anything
  let failed = false;
  for (let i = 0, n = stuck ? 4 : 1 + Math.floor(rnd() * 2); i < n; i++) {
    const fail = stuck || (i === 0 && rnd() < 0.3);
    tool(cod.spanId, 'run_tests', '{"suite":"unit"}', fail);
    if (fail && !stuck) { llm(cod.spanId, 3000, 400); tool(cod.spanId, 'write_file', '{"fix":1}'); }
    failed = fail;
  }
  close(cod, stuck && failed);
  if (!stuck) { const rev = agent(sup.spanId, 'reviewer'); t += 50; llm(rev.spanId, 3000 + rnd() * 3000, 200 + rnd() * 300); close(rev); }
  llm(sup.spanId, 2500, 300 + rnd() * 400);
  close(sup, stuck);
  return out;
}

const json = (spans: Sp[]) => ({resourceSpans: [...new Set(spans.map(s => s.service))].map(service => ({
  resource: {attributes: [{key: 'service.name', value: {stringValue: service}}]},
  scopeSpans: [{scope: {name: 'otel-demo'}, spans: spans.filter(s => s.service === service).map(s => ({
    traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parent ?? '', name: s.name, kind: 1,
    startTimeUnixNano: String(BigInt(Math.round(s.start)) * 1_000_000n), endTimeUnixNano: String(BigInt(Math.round(s.end)) * 1_000_000n),
    attributes: Object.entries(s.attrs).map(([key, v]) => ({key, value: typeof v === 'string' ? {stringValue: v} : {intValue: String(Math.round(v))}})),
    status: {code: s.error ? 2 : 1},
  }))}],
}))});

// schedule runs: a new request every 1.5-4 s, from two apps; export finished spans every 500 ms
const runs = Number(values.runs), start = Date.now() + 300, queue: Sp[] = [];
for (let i = 0, t = start; i < runs; i++, t += 1500 + rnd() * 2500) queue.push(...makeRun(t, i % 3 === 2 ? 'support-bot' : 'code-assistant'));
queue.sort((a, b) => a.end - b.end);
const last = queue[queue.length - 1].end;
console.log(`Sending ${runs} runs (${queue.length} spans) to ${values.endpoint}/v1/traces over ~${Math.round((last - start) / 1000)} s…`);
let sent = 0;
const timer = setInterval(async () => {
  const now = Date.now(), batch: Sp[] = [];
  while (queue.length && queue[0].end <= now) batch.push(queue.shift()!);
  if (batch.length) {
    try {
      const r = await fetch(values.endpoint + '/v1/traces', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(json(batch))});
      if (!r.ok) console.error(`export failed: HTTP ${r.status} ${await r.text()}`);
      sent += batch.length;
    } catch (e) { console.error(`export failed: ${(e as Error).message} (is the agent-shadow server running?)`); }
  }
  if (!queue.length) { clearInterval(timer); console.log(`Done: ${sent} spans sent.`); }
}, 500);
