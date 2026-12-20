// Retry loops hidden by model calls (docs/work/2026-12-19-retry-loop-models/design.md, acceptance criteria 1-9).
// Synthetic spans only. Written from the design, not from the implementation.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyze, type Agent, type SwarmEvent, type Trace} from '../src/core/index.ts';
import {isModel} from '../src/core/events.ts';
import {shareTrace} from '../src/core/share.ts';
import {OtelConverter} from '../src/sources/otel/convert.ts';
import {summarizeRun} from '../src/sources/otel/runs.ts';
import type {Span} from '../src/sources/otel/otlp.ts';

const T0 = Date.parse('2026-05-01T10:00:00Z');

/** One step of a coder's work: L = model call, T = run_tests fails (same args), W = write_code ok,
 *  S = search_notes ok (read-only lookup), X = format_code ok (a tool that can change things). */
type Step = 'L' | 'T' | 'W' | 'S' | 'X';
const seq = (s: string): Step[] => s.replace(/\s+/g, '').split('') as Step[];
const TOOL: Record<Exclude<Step, 'L'>, {name: string; error: boolean}> = {
  T: {name: 'run_tests', error: true}, W: {name: 'write_code', error: false},
  S: {name: 'search_notes', error: false}, X: {name: 'format_code', error: false},
};

let counter = 0;
const mk = (trace: string) => {
  const out: Span[] = []; let t = T0;
  const sp = (parent: string | undefined, name: string, attrs: Record<string, string | number>, dur: number, error = false): string => {
    const spanId = (++counter).toString(16).padStart(16, '0');
    out.push({traceId: trace, spanId, ...(parent ? {parentId: parent} : {}), name, start: t, end: t + dur, error, service: 'rl-app', attrs}); t += dur + 20;
    return spanId;
  };
  return {out, sp};
};
const traceId = () => (++counter).toString(16).padStart(32, '0');

/** GenAI-convention run: supervisor > coder, and the coder performs the steps in order. */
function genai(steps: Step[]): Span[] {
  const {out, sp} = mk(traceId());
  const root = sp(undefined, 'invoke_agent supervisor', {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'supervisor'}, 100_000);
  const coder = sp(root, 'invoke_agent coder', {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'coder'}, 50_000);
  for (const s of steps) {
    if (s === 'L') sp(coder, 'chat claude-test', {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'claude-test', 'gen_ai.usage.input_tokens': 500, 'gen_ai.usage.output_tokens': 50}, 300);
    else sp(coder, 'execute_tool ' + TOOL[s].name, {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': TOOL[s].name, 'shadow.args_hash': 'same-args-' + s}, 100, TOOL[s].error);
  }
  return out;
}

/** LangGraph + OpenInference run (as in examples/langgraph-demo): graph node "coder" with LLM and TOOL spans inside. */
function langgraph(steps: Step[]): Span[] {
  const {out, sp} = mk(traceId());
  const lg = (node: string, depth: number) => ({'langgraph.node': node, 'langgraph.step': 1, 'langgraph.depth': depth});
  const root = sp(undefined, 'LangGraph', {'openinference.span.kind': 'CHAIN'}, 100_000);
  const sup = sp(root, 'supervisor', {'openinference.span.kind': 'CHAIN', ...lg('supervisor', 1)}, 200);
  sp(sup, 'ChatAnthropic', {'openinference.span.kind': 'LLM', 'llm.model_name': 'claude-test', 'llm.token_count.prompt': 300, 'llm.token_count.completion': 20, ...lg('supervisor', 1)}, 100);
  const outer = sp(root, 'coder', {'openinference.span.kind': 'CHAIN', ...lg('coder', 1)}, 50_000);
  const inner = sp(outer, 'coder', {'openinference.span.kind': 'CHAIN', ...lg('coder', 1)}, 49_000);
  for (const s of steps) {
    if (s === 'L') {
      const m = sp(inner, 'model', {'openinference.span.kind': 'CHAIN', ...lg('model', 2)}, 400);
      sp(m, 'ChatAnthropic', {'openinference.span.kind': 'LLM', 'llm.model_name': 'claude-test', 'llm.token_count.prompt': 800, 'llm.token_count.completion': 90, ...lg('model', 2)}, 300);
    } else {
      const ts = sp(inner, 'tools', {'openinference.span.kind': 'CHAIN', ...lg('tools', 2)}, 120);
      sp(ts, TOOL[s].name, {'openinference.span.kind': 'TOOL', 'tool.name': TOOL[s].name, 'shadow.args_hash': 'same-args-' + s, ...lg('tools', 2)}, 60, TOOL[s].error);
    }
  }
  return out;
}

const convert = (spans: Span[]): Trace => { const c = new OtelConverter(); c.pushTrace(spans); return c.snapshot(); };
const loops = (t: Trace) => analyze(t).anomalies.filter(a => a.type === 'seizure' && /retried the same failing/.test(a.text));
const FLAVOURS = {genai, langgraph} as const;

// ---------- 1. the mark ----------
for (const [flavour, build] of Object.entries(FLAVOURS)) test(`retry-loop-models (1, ${flavour}): the model node is a tool with model: true; nothing else carries the field`, () => {
  const t = convert(build(seq('T L W L')));
  const model = t.agents.find(a => a.name === 'claude-test')!;
  assert.ok(model, 'model node exists');
  assert.equal(model.role, 'tool');
  assert.equal(model.model, true);
  assert.equal(isModel(model), true);
  const others = t.agents.filter(a => a !== model);
  assert.ok(others.length >= 4, 'caller, agents and tool nodes are present');
  assert.ok(others.some(a => a.role === 'tool' && a.name === 'run_tests'), 'real tool node present');
  assert.ok(others.some(a => a.role === 'user'), 'caller present');
  for (const a of others) {
    assert.ok(!('model' in a), `${a.role} ${a.name} must not have a model field`);
    assert.equal(isModel(a), false);
  }
});

test('retry-loop-models (1): isModel only accepts model === true', () => {
  const base: Agent = {id: 0, role: 'tool', name: 'x', team: 0, parent: -1, depth: 0, born: 0};
  assert.equal(isModel(undefined), false);
  assert.equal(isModel(base), false);
  assert.equal(isModel({...base, model: false}), false);
  assert.equal(isModel({...base, model: true}), true);
});

// ---------- 2, 3. the loop is found even with model calls between attempts ----------
test('retry-loop-models (2): GenAI trace, run_tests fails 3 times with a model call after each: one retry loop', () => {
  const found = loops(convert(genai(seq('T L T L T L'))));
  assert.equal(found.length, 1, JSON.stringify(found.map(a => a.text)));
  assert.match(found[0].text, /retried the same failing run_tests call 3 times/);
});

test('retry-loop-models (3): LangGraph trace, same shape: flagged', () => {
  const found = loops(convert(langgraph(seq('T L T L T L'))));
  assert.equal(found.length, 1, JSON.stringify(found.map(a => a.text)));
  assert.match(found[0].text, /retried the same failing run_tests call 3 times/);
});

test('retry-loop-models (2): model call before the first failure and no trailing call is also flagged', () => {
  for (const build of [genai, langgraph]) assert.equal(loops(convert(build(seq('L T L T L T')))).length, 1);
});

test('retry-loop-models (2): the anomaly text keeps its documented format (agent, tool, count)', () => {
  const [a] = loops(convert(genai(seq('T L T L T L'))));
  assert.match(a.text, /^coder retried the same failing run_tests call 3 times without changing anything/);
});

// ---------- 4. fail, fix, re-run ----------
for (const [flavour, build] of Object.entries(FLAVOURS)) test(`retry-loop-models (4, ${flavour}): fail, fix, re-run is not a retry loop`, () => {
  assert.equal(loops(convert(build(seq('T L W L T L T')))).length, 0);
  assert.equal(loops(convert(build(seq('T L W L T L T L')))).length, 0);
});

// ---------- 5. a second loop after a fix ----------
for (const [flavour, build] of Object.entries(FLAVOURS)) test(`retry-loop-models (5, ${flavour}): after a fix, three more failures are flagged again`, () => {
  const found = loops(convert(build(seq('T L T L T L W L T L T L T L'))));
  assert.equal(found.length, 2, JSON.stringify(found.map(a => a.text)));
  assert.ok(found[1].t > found[0].t);
});

// ---------- 6. read-only vs changing tools, with model calls mixed in ----------
for (const [flavour, build] of Object.entries(FLAVOURS)) test(`retry-loop-models (6, ${flavour}): a lookup between failures keeps the streak; a changing tool ends it`, () => {
  assert.equal(loops(convert(build(seq('T L S L T L S L T L')))).length, 1, 'read-only tool does not end the streak');
  assert.equal(loops(convert(build(seq('T L X L T L T L')))).length, 0, 'format_code ends the streak: only 2 failures since');
  assert.equal(loops(convert(build(seq('T L T L X L T L')))).length, 0, 'a changing tool before the third failure ends it');
});

test('retry-loop-models (6): a failing different tool (same agent) between model calls does not fake a loop', () => {
  assert.equal(loops(convert(genai(seq('T L W L T L W L T L')))).length, 0, 'a write between every failure');
});

// ---------- 7. parity with the Runs analysis ----------
const CASES: Record<string, string> = {
  'loop (2/3)': 'T L T L T L',
  'fail, fix, re-run (4)': 'T L W L T L T',
  'second loop (5)': 'T L T L T L W L T L T L T L',
  'lookup between (6)': 'T L S L T L S L T L',
  'change between (6)': 'T L X L T L T L',
  'no model calls at all': 'T T T',
  'two failures only': 'T L T L',
};
for (const [flavour, build] of Object.entries(FLAVOURS)) for (const [name, steps] of Object.entries(CASES)) test(`retry-loop-models (7, ${flavour}): live detector and Runs agree: ${name}`, () => {
  const spans = build(seq(steps));
  const live = loops(convert(spans)).length, runs = summarizeRun(spans)!.retryLoops;
  assert.equal(live, runs, `live ${live} vs runs ${runs}`);
});

// ---------- 8. sharing ----------
const tool = (id: number, name: string, extra: Partial<Agent> = {}): Agent => ({id, role: 'tool', name, team: 0, parent: -1, depth: 0, born: 0, ...extra});

for (const [flavour, build] of Object.entries(FLAVOURS)) test(`retry-loop-models (8, ${flavour}): shareTrace keeps model: true on model nodes and the loop is still found`, () => {
  const t = convert(build(seq('T L T L T L')));
  const copy = structuredClone(t);
  const s = shareTrace(t);
  assert.deepEqual(t, copy, 'input not modified');
  const sharedModels = s.trace.agents.filter(a => a.model === true);
  assert.equal(sharedModels.length, t.agents.filter(a => a.model === true).length);
  assert.ok(sharedModels.length >= 1);
  for (const a of sharedModels) assert.equal(a.role, 'tool');
  for (const a of s.trace.agents) if (a.model !== undefined) assert.equal(a.model, true, 'only ever true');
  // nothing else is added: every key of every shared agent already existed on the original
  const keys = new Set(t.agents.flatMap(a => Object.keys(a)));
  for (const a of s.trace.agents) for (const k of Object.keys(a)) assert.ok(keys.has(k), `unexpected field ${k}`);
  const before = loops(t), after = loops(s.trace);
  assert.equal(before.length, 1);
  assert.deepEqual(after.map(a => ({type: a.type, t: a.t, text: a.text})), before.map(a => ({type: a.type, t: a.t, text: a.text})));
});

test('retry-loop-models (8): shareTrace never sets model on non-tool roles, even if the input has it', () => {
  const agents: Agent[] = [
    {id: 0, role: 'user', name: 'you', team: -1, parent: -1, depth: 0, born: 0, model: true},
    {id: 1, role: 'main', name: 'claude · proj', team: 0, parent: -1, depth: 0, born: 0, model: true},
    tool(2, 'Bash', {model: true}),
    {id: 3, role: 'file', name: 'src/a.ts', team: -2, parent: -1, depth: 0, born: 0, model: true},
    {id: 4, role: 'subagent:Explore', name: 'find stuff', team: 0, parent: 1, depth: 1, born: 0, model: true},
    {id: 5, role: 'coder', team: 0, parent: -1, depth: 0, born: 0, model: true},
    tool(6, 'Grep', {model: false}),
    tool(7, 'Edit'),
  ];
  const events: SwarmEvent[] = agents.map(a => ({t: a.born, k: 'join', a: a.id}));
  const s = shareTrace({arch: 'claude-code', agents, events, endT: 1000, groups: ['proj']}, {files: true, projects: true, tasks: true});
  for (const a of s.trace.agents) {
    if (a.role === 'tool') continue;
    assert.ok(!('model' in a), `role ${a.role} must not carry model`);
  }
  const tools = s.trace.agents.filter(a => a.role === 'tool');
  assert.equal(tools.find(a => a.name === 'Bash')!.model, true, 'a tool-role node with model: true keeps it');
  assert.ok(!('model' in tools.find(a => a.name === 'Grep')!) || tools.find(a => a.name === 'Grep')!.model !== true, 'model: false is not turned into true');
  assert.ok(!('model' in tools.find(a => a.name === 'Edit')!), 'absent stays absent');
});

// ---------- detector-level behaviour, independent of any source ----------
function handmade(markModel: boolean): Trace {
  const agents: Agent[] = [
    {id: 0, role: 'coder', name: 'coder', team: 0, parent: -1, depth: 0, born: 0},
    tool(1, 'run_tests'),
    tool(2, 'some-model', markModel ? {model: true} : {}),
  ];
  const events: SwarmEvent[] = agents.map(a => ({t: 0, k: 'join', a: a.id}));
  for (let i = 0; i < 3; i++) events.push(
    {t: 100 + i * 100, k: 'msg', a: 0, b: 1, kind: 'call', tok: 10, sig: 'sig1'}, {t: 130 + i * 100, k: 'msg', a: 1, b: 0, kind: 'error', tok: 10, sig: 'sig1'},
    {t: 150 + i * 100, k: 'msg', a: 0, b: 2, kind: 'call', tok: 10}, {t: 180 + i * 100, k: 'msg', a: 2, b: 0, kind: 'result', tok: 10});
  return {arch: 'x', agents, events, endT: 2000, groups: ['g']};
}
test('retry-loop-models: detector skips calls to flagged model nodes only; an unflagged tool-role node still counts as a change', () => {
  assert.equal(loops(handmade(true)).length, 1);
  assert.equal(loops(handmade(false)).length, 0, 'absent flag = not a model (documented), old behaviour');
});

test('retry-loop-models: a call to a model node does not hide a loop, but a delegate or write still ends it', () => {
  const t = handmade(true);
  t.events.push({t: 205, k: 'msg', a: 0, b: 2, kind: 'write', tok: 1});
  t.events.sort((a, b) => a.t - b.t);
  assert.equal(loops(t).length, 0, 'a write in the middle of the streak ends it');
});
