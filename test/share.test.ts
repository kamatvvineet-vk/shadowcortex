// shareTrace: what may leave the machine (design acceptance criteria 1-6). Synthetic data only.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyze, agentLabel, generate, type Agent, type SwarmEvent, type Trace} from '../src/core/index.ts';
import {shareTrace} from '../src/core/share.ts';
import {ClaudeCodeConverter} from '../src/sources/claude-code/convert.ts';
import {OtelConverter} from '../src/sources/otel/convert.ts';
import type {Span} from '../src/sources/otel/otlp.ts';

const M = {project: 'ZZPROJMARK', file: 'ZZFILEMARK', outside: 'ZZOUTSIDEMARK', task: 'ZZTASKMARK', session: 'zzsessmk', sig: 'ZZSIGMARK', service: 'zz-svc-mark'};
const FILE = `src/${M.file}.ts`, OUTSIDE = `…/${M.outside}/notes.md`;

/** A Claude Code shaped trace, as the converter produces it, with one marker in every sensitive field. */
function claude(): Trace {
  const agents: Agent[] = [
    {id: 0, role: 'user', name: 'you', team: -1, parent: -1, depth: 0, born: 0},
    {id: 1, role: 'main', name: `claude · ${M.project} · ${M.session}`, team: 0, parent: -1, depth: 0, born: 0},
    {id: 2, role: 'tool', name: 'Bash', team: 0, parent: -1, depth: 0, born: 0},
    {id: 3, role: 'tool', name: 'srv:lookup', team: 0, parent: -1, depth: 0, born: 0},
    {id: 4, role: 'file', name: FILE, team: -2, parent: -1, depth: 0, born: 20},
    {id: 5, role: 'file', name: OUTSIDE, team: -2, parent: -1, depth: 0, born: 21},
    {id: 6, role: 'subagent:Explore', name: `${M.task} find the thing`, team: 0, parent: 1, depth: 1, born: 30},
  ];
  const events: SwarmEvent[] = agents.map(a => ({t: a.born, k: 'join', a: a.id}));
  events.push({t: 10, k: 'msg', a: 0, b: 1, kind: 'prompt', tok: 50});
  events.push({t: 22, k: 'read', a: 1, res: FILE, tok: 100}, {t: 23, k: 'read', a: 1, res: OUTSIDE, tok: 100});
  events.push({t: 31, k: 'spawn', a: 1, b: 6} as SwarmEvent);
  events.push({t: 32, k: 'msg', a: 1, b: 3, kind: 'call', tok: 20, sig: M.sig}, {t: 33, k: 'msg', a: 3, b: 1, kind: 'result', tok: 20, sig: M.sig});
  for (let i = 0; i < 3; i++) events.push( // a retry loop
    {t: 1000 + i * 100, k: 'msg', a: 1, b: 2, kind: 'call', tok: 30, sig: 'loopsig'},
    {t: 1050 + i * 100, k: 'msg', a: 2, b: 1, kind: 'error', tok: 30, sig: 'loopsig'});
  events.push({t: 5000, k: 'msg', a: 1, b: 2, kind: 'call', tok: 30, sig: 'othersig'}, {t: 5001, k: 'retire', a: 6});
  events.sort((x, y) => x.t - y.t);
  return {arch: 'claude-code', agents, events, endT: 400_000, groups: [M.project], timeMap: [{t: 0, wall: 1_700_000_000_000}, {t: 400_000, wall: 1_700_000_900_000}],
    detect: {seizureWindow: 60_000}};
}

const json = (x: unknown) => JSON.stringify(x);
const ALL = {files: true, projects: true, tasks: true};
const present = (s: {trace: Trace; names: unknown}) => ({
  project: json(s).includes(M.project), file: json(s).includes(M.file), outside: json(s).includes(M.outside), task: json(s).includes(M.task),
  session: json(s).includes(M.session), sig: json(s).includes(M.sig),
});

test('share (1): defaults remove project, file, outside-project folder, task label, session id and sig markers', () => {
  const s = shareTrace(claude());
  assert.deepEqual(present(s), {project: false, file: false, outside: false, task: false, session: false, sig: false});
  // names that are meant to be shown stay
  const names = s.trace.agents.map(a => a.name);
  assert.ok(names.includes('Bash') && names.includes('srv:lookup'));
  assert.ok(s.trace.agents.some(a => a.role === 'main' && a.name === 'claude'), 'main agent is plain "claude"');
  assert.ok(s.trace.agents.some(a => a.role === 'subagent:Explore'), 'subagent type is kept');
  assert.deepEqual(s.names.tools.slice().sort(), ['Bash', 'srv:lookup']);
  assert.ok(s.names.agents.includes('claude'));
});

test('share (1): files become "file N", the same original always maps to the same name, so reads still match their node', () => {
  const s = shareTrace(claude()), files = s.trace.agents.filter(a => a.role === 'file');
  assert.equal(files.length, 2);
  for (const f of files) assert.match(f.name!, /^file \d+$/);
  assert.equal(new Set(files.map(f => f.name)).size, 2);
  const reads = s.trace.events.filter(e => e.k === 'read').map(e => e.k === 'read' && e.res);
  assert.deepEqual(reads.slice().sort(), files.map(f => f.name).sort());
  const first = s.trace.events.find(e => e.k === 'read')!;
  assert.equal(first.k === 'read' && first.res, files.find(f => f.born === 20)!.name);
});

test('share (1): a task label is dropped, so the subagent falls back to its role label', () => {
  const s = shareTrace(claude()), sub = s.trace.agents.find(a => a.role === 'subagent:Explore')!;
  assert.equal(agentLabel(sub), `subagent:Explore #${sub.id}`);
});

test('share (1): sigs are renumbered s1, s2, ...; equality is kept, distinct values stay distinct', () => {
  const orig = claude(), s = shareTrace(orig);
  const sigs = (t: Trace) => t.events.map(e => e.k === 'msg' ? e.sig : undefined);
  const a = sigs(orig), b = sigs(s.trace);
  for (const x of b) if (x !== undefined) assert.match(x, /^s\d+$/);
  for (let i = 0; i < a.length; i++) {
    assert.equal(a[i] === undefined, b[i] === undefined);
    for (let j = 0; j < a.length; j++) if (a[i] !== undefined && a[j] !== undefined) assert.equal(a[i] === a[j], b[i] === b[j], `sig equality at ${i},${j}`);
  }
});

test('share (1): markers stay out with every option on except those the option reveals; session id and sig never appear', () => {
  const s = shareTrace(claude(), ALL);
  assert.equal(present(s).session, false);
  assert.equal(present(s).sig, false);
  assert.equal(present(s).outside, false, 'the folder above an outside-project file is never shown, only its base name');
  assert.deepEqual([present(s).project, present(s).file, present(s).task], [true, true, true]);
});

test('share (2): an OTel run drops the service name but keeps agent, tool and model names', () => {
  const T = 1_800_000_000_000, id = 'a'.repeat(32);
  const sp = (n: number, parent: string | undefined, name: string, start: number, end: number, attrs: Span['attrs'], error = false): Span =>
    ({traceId: id, spanId: n.toString(16).padStart(16, '0'), ...(parent ? {parentId: parent} : {}), name, start: T + start, end: T + end, error, service: M.service, attrs});
  const r = '1'.padStart(16, '0');
  const c = new OtelConverter();
  c.pushTrace([
    sp(1, undefined, 'invoke_agent planner', 0, 5000, {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'planner'}),
    sp(2, r, 'chat m', 100, 900, {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-test', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10}),
    sp(3, r, 'execute_tool web_search', 1000, 1500, {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'web_search'}),
  ]);
  const t = c.snapshot();
  assert.ok(json(t).includes(M.service), 'fixture really contains the service name');
  const s = shareTrace(t);
  assert.equal(json(s).includes(M.service), false);
  const names = s.trace.agents.map(a => a.name);
  for (const n of ['planner', 'web_search', 'model-test']) assert.ok(names.includes(n), n);
  assert.ok(s.trace.agents.some(a => a.role === 'user' && a.name === 'caller'), 'caller node is renamed "caller"');
  assert.ok(s.names.agents.includes('planner'));
  assert.ok(s.names.tools.includes('web_search') && s.names.tools.includes('model-test'));
  assert.equal(json(shareTrace(t, {projects: true})).includes(M.service), true, 'projects option reveals the app name');
});

test('share (3): timeMap and fields outside the event format are absent whatever the options', () => {
  const t = claude() as Trace & Record<string, unknown>;
  t.skipped = 'ZZEXTRAMARK-trace'; (t.agents[1] as unknown as Record<string, unknown>).cwd = 'ZZEXTRAMARK-agent';
  (t.events[3] as unknown as Record<string, unknown>).text = 'ZZEXTRAMARK-event';
  for (const opts of [undefined, {}, {files: true}, ALL]) {
    const s = shareTrace(t, opts), out = s.trace as unknown as Record<string, unknown>;
    assert.equal('timeMap' in out, false);
    assert.equal('skipped' in out, false);
    assert.equal(json(s).includes('ZZEXTRAMARK'), false);
    assert.equal(json(s).includes('1700000000000'), false, 'no wall-clock time');
  }
  assert.equal(shareTrace(t).trace.endT, t.endT, 'relative time kept');
});

test('share (3): the allow-list keeps what the replay needs', () => {
  const t = claude(), s = shareTrace(t).trace;
  assert.equal(s.agents.length, t.agents.length);
  assert.equal(s.events.length, t.events.length);
  assert.equal(s.endT, t.endT);
  assert.equal(s.groups.length, t.groups.length, 'team indices still resolve');
  assert.deepEqual(s.detect, t.detect);
  assert.deepEqual(s.events.map(e => [e.t, e.k]), t.events.map(e => [e.t, e.k]));
  assert.deepEqual(s.agents.map(a => [a.id, a.role === 'file' || a.role === 'main' || a.role === 'user' || a.role === 'tool' || a.role.startsWith('subagent') ? a.role : '?', a.team, a.parent, a.born]),
    t.agents.map(a => [a.id, a.role, a.team, a.parent, a.born]));
});

test('share (4): each option reveals only its own category', () => {
  const only = (k: 'files' | 'projects' | 'tasks') => present(shareTrace(claude(), {[k]: true}));
  assert.deepEqual(only('files'), {project: false, file: true, outside: false, task: false, session: false, sig: false});
  assert.deepEqual(only('projects'), {project: true, file: false, outside: false, task: false, session: false, sig: false});
  assert.deepEqual(only('tasks'), {project: false, file: false, outside: false, task: true, session: false, sig: false});
});

test('share (4): with files on, an outside-project path becomes its base name and a project path stays relative', () => {
  const s = shareTrace(claude(), {files: true}), names = s.trace.agents.filter(a => a.role === 'file').map(a => a.name);
  assert.deepEqual(names.slice().sort(), ['notes.md', FILE].sort());
  const res = s.trace.events.filter(e => e.k === 'read').map(e => e.k === 'read' && e.res);
  assert.deepEqual(res.slice().sort(), ['notes.md', FILE].sort(), 'read.res follows the node name');
});

test('share (4): opted-in base names that collide get " (2)"', () => {
  const t = claude();
  t.agents.push({id: 7, role: 'file', name: '…/other/notes.md', team: -2, parent: -1, depth: 0, born: 40});
  t.events.push({t: 41, k: 'read', a: 1, res: '…/other/notes.md', tok: 10});
  const names = shareTrace(t, {files: true}).trace.agents.filter(a => a.role === 'file').map(a => a.name!);
  assert.equal(new Set(names).size, 3);
  assert.ok(names.includes('notes.md') && names.includes('notes.md (2)'), names.join(','));
});

test('share (4): with projects on the main agent shows its project, still without the session id', () => {
  const s = shareTrace(claude(), {projects: true});
  assert.ok(s.trace.agents.some(a => a.role === 'main' && a.name === `claude · ${M.project}`), json(s.trace.agents[1]));
  assert.ok(s.trace.groups.includes(M.project));
});

test('share (4): several main agents are numbered claude 1, claude 2', () => {
  const t = claude();
  t.agents.push({id: 7, role: 'main', name: 'claude · other-proj · zzsess02', team: 1, parent: -1, depth: 0, born: 50});
  t.groups.push('other-proj'); t.events.push({t: 50, k: 'join', a: 7});
  const names = shareTrace(t).trace.agents.filter(a => a.role === 'main').map(a => a.name);
  assert.deepEqual(names, ['claude 1', 'claude 2']);
  assert.deepEqual(shareTrace(t, {projects: true}).trace.agents.filter(a => a.role === 'main').map(a => a.name), [`claude 1 · ${M.project}`, 'claude 2 · other-proj']);
});

test('share (4): simulator board names follow the projects option', () => {
  const t = claude();
  t.agents.push({id: 7, role: 'board', name: 'ZZBOARDMARK', team: 0, parent: -1, depth: 0, born: 5});
  t.events.push({t: 5, k: 'join', a: 7});
  assert.equal(json(shareTrace(t)).includes('ZZBOARDMARK'), false);
  assert.equal(json(shareTrace(t, {projects: true})).includes('ZZBOARDMARK'), true);
  assert.equal(json(shareTrace(t, {files: true, tasks: true})).includes('ZZBOARDMARK'), false);
});

test('share (5): names lists every original name left in the trace and nothing that was replaced', () => {
  const s0 = shareTrace(claude());
  assert.deepEqual([s0.names.files, s0.names.projects, s0.names.tasks], [[], [], []]);
  const all = shareTrace(claude(), ALL);
  assert.ok(all.names.files.includes(FILE) && all.names.files.includes('notes.md'));
  assert.equal(all.names.files.length, 2);
  assert.deepEqual(all.names.projects, [M.project]);
  assert.deepEqual(all.names.tasks, [`${M.task} find the thing`]);
  assert.ok(!all.names.files.includes(OUTSIDE), 'the original outside-project path is not listed');
  const f = shareTrace(claude(), {files: true});
  assert.deepEqual([f.names.projects, f.names.tasks], [[], []]);
  assert.equal(f.names.files.length, 2);
  // every listed name is really in the trace, and every kept tool/agent name is listed
  for (const s of [s0, all, f]) {
    const body = json(s.trace);
    for (const n of Object.values(s.names).flat()) assert.ok(body.includes(json(n).slice(1, -1)), `${n} is in the trace`);
    for (const a of s.trace.agents) if (a.role === 'tool') assert.ok(s.names.tools.includes(a.name!), a.name);
  }
});

test('share (5): an unknown role is treated as an agent name, so the dialog lists it', () => {
  const t = claude();
  t.agents.push({id: 7, role: 'zz-custom-role', team: 0, parent: 1, depth: 1, born: 60});
  t.events.push({t: 60, k: 'join', a: 7});
  assert.ok(shareTrace(t).names.agents.includes('zz-custom-role'));
});

test('share (6): the same anomalies and habits are found before and after, including a retry loop', () => {
  const t = claude(), before = analyze(t), s = shareTrace(t, {}), after = analyze(s.trace);
  const an = (a: ReturnType<typeof analyze>) => a.anomalies.map(x => ({type: x.type, t: x.t, focus: x.focus, nodes: x.nodes}));
  assert.ok(before.anomalies.some(x => x.type === 'seizure'), 'fixture has a retry loop');
  assert.deepEqual(an(after), an(before));
});

for (const arch of ['orch', 'leaderless'] as const) test(`share (6): simulator (${arch}) keeps anomalies and habits (steps, counts); input is unchanged`, () => {
  const t = generate(7, {arch, target: 300}), copy = structuredClone(t);
  const before = analyze(t), s = shareTrace(t), after = analyze(s.trace);
  assert.deepEqual(t, copy, 'input not modified');
  const an = (a: typeof before) => a.anomalies.map(x => ({type: x.type, t: x.t, focus: x.focus, nodes: x.nodes}));
  const hb = (a: typeof before) => a.habits.map(h => ({steps: h.steps, count: h.insts.length}));
  assert.ok(before.anomalies.length > 0 && before.habits.length > 0, 'fixture is not vacuous');
  assert.deepEqual(an(after), an(before));
  assert.deepEqual(hb(after), hb(before));
});

test('share (6): the input trace is not modified for any option set', () => {
  const t = claude(), copy = structuredClone(t);
  for (const o of [undefined, {files: true}, {projects: true}, {tasks: true}, ALL]) shareTrace(t, o);
  assert.deepEqual(t, copy);
});

test('share: edge cases (empty trace, no sigs) do not throw', () => {
  const empty: Trace = {arch: 'claude-code', agents: [], events: [], endT: 0, groups: []};
  const s = shareTrace(empty);
  assert.deepEqual([s.trace.agents, s.trace.events], [[], []]);
  assert.deepEqual(s.names, {agents: [], tools: [], projects: [], files: [], tasks: []});
});

// ---- Round 2: Windows-style paths, names completeness, a literal "main" agent, numeric event fields ----
const WIN = {user: 'zzwinuser', dir: 'zzwinproj'};
const winTrace = (): Trace => {
  const t = claude();
  const wfile = `C:\\Users\\${WIN.user}\\${WIN.dir}\\f.ts`, wout = `…\\${WIN.user}\\g.ts`, wproj = `C:\\Users\\${WIN.user}\\${WIN.dir}`;
  t.agents.push({id: 7, role: 'file', name: wfile, team: -2, parent: -1, depth: 0, born: 40}, {id: 8, role: 'file', name: wout, team: -2, parent: -1, depth: 0, born: 41});
  t.events.push({t: 40, k: 'join', a: 7}, {t: 41, k: 'join', a: 8}, {t: 42, k: 'read', a: 1, res: wfile, tok: 5}, {t: 43, k: 'read', a: 1, res: wout, tok: 5});
  t.agents[1].name = `claude · ${wproj} · ${M.session}`; t.groups = [wproj];
  t.events.sort((x, y) => x.t - y.t);
  return t;
};

test('share (D): with files ticked a Windows-style path never exports the user folder name', () => {
  for (const opts of [{files: true}, {files: true, tasks: true}]) {
    const s = shareTrace(winTrace(), opts), out = json(s);
    assert.equal(out.includes(WIN.user), false, `user folder leaked with ${json(opts)}`);
    assert.equal(out.includes('Users'), false, 'no home-directory prefix');
    assert.ok(s.names.files.includes('f.ts') || s.names.files.some(f => f.endsWith('f.ts')), 'base name is listed');
    assert.ok(s.names.files.includes('g.ts') || s.names.files.some(f => f.endsWith('g.ts')));
  }
});

test('share (D): with projects ticked a Windows-style project path does not expose the user folder', () => {
  for (const opts of [{projects: true}, {projects: true, files: true}, ALL]) {
    const out = json(shareTrace(winTrace(), opts));
    assert.equal(out.includes(WIN.user), false, `user folder leaked with ${json(opts)}`);
    assert.equal(out.includes('Users'), false);
  }
});

test('share (D): by default nothing of the Windows-style paths remains', () => {
  const out = json(shareTrace(winTrace()));
  for (const x of [WIN.user, WIN.dir, 'f.ts', 'g.ts']) assert.equal(out.includes(x), false, x);
});

const otelWith = (agent: string): Trace => {
  const T = 1_800_000_000_000, id = 'b'.repeat(32), r = '1'.padStart(16, '0');
  const sp = (n: number, parent: string | undefined, name: string, start: number, end: number, attrs: Span['attrs']): Span =>
    ({traceId: id, spanId: n.toString(16).padStart(16, '0'), ...(parent ? {parentId: parent} : {}), name, start: T + start, end: T + end, error: false, service: M.service, attrs});
  const c = new OtelConverter();
  c.pushTrace([
    sp(1, undefined, `invoke_agent ${agent}`, 0, 5000, {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent}),
    sp(2, r, 'chat m', 100, 900, {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-test', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10}),
    sp(3, r, 'execute_tool web_search', 1000, 1500, {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'web_search'}),
  ]);
  return c.snapshot();
};

test('share (E): names includes every original name left in the output, including the caller "you"', () => {
  const s = shareTrace(claude());
  assert.ok(s.trace.agents.some(a => a.name === 'you'), 'fixture keeps the caller "you"');
  assert.ok(s.names.agents.includes('you'), '"you" is listed');
  const flat = new Set(Object.values(s.names).flat());
  for (const [sh, filesShown] of [[shareTrace(claude()), false], [shareTrace(claude(), ALL), true], [shareTrace(otelWith('planner')), false], [shareTrace(otelWith('planner'), ALL), true]] as const) {
    const listed = new Set(Object.values(sh.names).flat());
    for (const a of sh.trace.agents) if (a.name !== undefined && (filesShown || a.role !== 'file') && !(a.role === 'user' && a.name === 'caller') && !(a.role === 'main' &&a.name.includes(' · '))) { // "file N" stand-ins are not original names
      assert.ok(listed.has(a.name), `name "${a.name}" (${a.role}) is in names`);
    }
  }
  assert.ok(flat.size > 0);
});

test('share (E): an OTel agent literally named "main" keeps its name', () => {
  const s = shareTrace(otelWith('main'));
  assert.ok(s.trace.agents.some(a => a.name === 'main'), 'agent "main" still present');
  assert.equal(s.trace.agents.some(a => a.name === 'claude' || /^claude \d+$/.test(a.name ?? '')), false, 'not renamed to claude');
  assert.ok(s.names.agents.includes('main'));
});

test('share (E): event fields a and b are numbers in the output', () => {
  for (const t of [claude(), winTrace(), otelWith('planner')]) for (const opts of [undefined, ALL]) {
    for (const e of shareTrace(t, opts).trace.events) {
      assert.equal(typeof e.a, 'number', `a in ${json(e)}`);
      if ('b' in e && e.b !== undefined) assert.equal(typeof e.b, 'number', `b in ${json(e)}`);
    }
  }
});

// ---- Round 3 ----
test('share (R3): real Claude Code converter output keeps neither the session id prefix nor the project name by default', () => {
  const SID = 'zzsess01-2222-3333-4444-555555555555', PROJ = 'zzround3proj', CWD = `/work/${PROJ}`;
  let clock = Date.parse('2026-01-01T10:00:00Z'), n = 0;
  const base = () => ({uuid: 'u' + n++, sessionId: SID, cwd: CWD, isSidechain: false, timestamp: new Date(clock += 1000).toISOString()});
  const c = new ClaudeCodeConverter();
  const recs = [
    {...base(), type: 'user', message: {role: 'user', content: 'hello'}},
    {...base(), type: 'assistant', message: {role: 'assistant', content: [{type: 'tool_use', id: 't1', name: 'Bash', input: {command: 'ls'}}], usage: {output_tokens: 30}}},
    {...base(), type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false}]}},
    {...base(), type: 'assistant', message: {role: 'assistant', content: [{type: 'tool_use', id: 't2', name: 'Read', input: {file_path: `${CWD}/src/zzr3file.ts`}}], usage: {output_tokens: 30}}},
    {...base(), type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 't2', content: 'x'.repeat(400), is_error: false}]}},
  ];
  for (const r of recs) c.push(r as never, {sessionId: SID});
  const t = c.snapshot();
  assert.ok(t.agents.some(a => a.role === 'main'), 'fixture produced a main agent');
  assert.ok(json(t).includes('zzsess01') && json(t).includes(PROJ), 'fixture really carries both markers before sharing');
  const s = shareTrace(t), out = json(s);
  assert.equal(out.includes('zzsess01'), false, 'session id prefix');
  assert.equal(out.includes(PROJ), false, 'project name');
  assert.equal(out.includes('zzr3file'), false, 'file name');
  assert.ok(s.trace.agents.some(a => a.role === 'main' && a.name === 'claude'));
});

test('share (R3): an OTel agent named "main" still keeps its name', () => {
  const s = shareTrace(otelWith('main'));
  assert.ok(s.trace.agents.some(a => a.name === 'main'));
  assert.equal(s.trace.agents.some(a => a.name === 'claude'), false);
});

test('share (R3): event fields a and b that are strings or objects are coerced to numbers', () => {
  const t = claude() as Trace;
  const evs = t.events as unknown as Record<string, unknown>[];
  // corrupt endpoints on a copy: numeric strings, a non-numeric string, an object, null
  evs.push({t: 6000, k: 'msg', a: '1', b: '2', kind: 'call', tok: 5}, {t: 6001, k: 'msg', a: {x: 'zzobjmark'}, b: 'zzstrmark', kind: 'call', tok: 5},
    {t: 6002, k: 'read', a: '1', res: FILE, tok: 5}, {t: 6003, k: 'msg', a: null, b: [1], kind: 'call', tok: 5});
  for (const opts of [undefined, ALL]) {
    const s = shareTrace(t, opts);
    for (const e of s.trace.events) {
      assert.equal(typeof e.a, 'number', `a in ${json(e)}`);
      if ('b' in e && e.b !== undefined) assert.equal(typeof e.b, 'number', `b in ${json(e)}`);
    }
    assert.equal(json(s).includes('zzobjmark') || json(s).includes('zzstrmark'), false, 'junk values do not leak');
  }
});
