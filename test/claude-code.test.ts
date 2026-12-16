import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, appendFile, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ClaudeCodeConverter, parseLines, type CCRecord} from '../src/sources/claude-code/convert.ts';
import {FileCursor, listSessions, subagentFiles} from '../src/sources/claude-code/files.ts';
import {analyze, agentLabel, type Trace} from '../src/core/index.ts';

// Synthetic records shaped like real Claude Code logs (field names as observed; content is placeholder text).
const SID = '11111111-2222-3333-4444-555555555555', CWD = '/work/demo';
let clock = Date.parse('2026-01-01T10:00:00Z'), n = 0;
const at = (dtMs = 1000) => new Date(clock += dtMs).toISOString();
const base = (extra: Partial<CCRecord> = {}): CCRecord => ({uuid: 'u' + n++, sessionId: SID, cwd: CWD, isSidechain: false, timestamp: at(), ...extra});
const prompt = (text: string) => ({...base(), type: 'user', message: {role: 'user', content: text}});
const say = (text: string, extra: Partial<CCRecord> = {}) => ({...base(extra), type: 'assistant', message: {role: 'assistant', content: [{type: 'text', text}], usage: {output_tokens: 40}}});
const use = (id: string, name: string, input: object, extra: Partial<CCRecord> = {}) => ({...base(extra), type: 'assistant', message: {role: 'assistant', content: [{type: 'tool_use', id, name, input}], usage: {output_tokens: 30}}});
const result = (id: string, content: string, isError = false, extra: Partial<CCRecord> = {}) => ({...base(extra), type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: id, content, is_error: isError}]}});

function convert(recs: CCRecord[], src = {sessionId: SID}): Trace {
  const c = new ClaudeCodeConverter();
  for (const r of recs) c.push(r, src);
  return c.snapshot();
}
const byName = (t: Trace, name: string) => t.agents.find(a => a.name === name)!;

test('main session: prompt, reply, tool call/result, file read and write', () => {
  const t = convert([
    prompt('please fix the bug'),
    use('t1', 'Bash', {command: 'npm test'}), result('t1', 'ok'),
    use('t2', 'Read', {file_path: CWD + '/src/a.ts'}), result('t2', 'x'.repeat(4000)),
    use('t3', 'Edit', {file_path: CWD + '/src/a.ts', old_string: 'a', new_string: 'b'}), result('t3', 'done'),
    say('fixed it'),
  ]);
  const roles = t.agents.map(a => a.role).sort();
  assert.deepEqual(roles, ['file', 'main', 'tool', 'user']);
  const file = byName(t, 'src/a.ts'), bash = byName(t, 'Bash'), main = t.agents.find(a => a.role === 'main')!;
  const kinds = t.events.filter(e => e.k === 'msg').map(e => e.k === 'msg' && `${agentLabel(t.agents[e.a])}>${agentLabel(t.agents[e.b])}:${e.kind}`);
  assert.ok(kinds.includes(`you>${agentLabel(main)}:prompt`));
  assert.ok(kinds.includes(`${agentLabel(main)}>Bash:call`) && kinds.includes(`Bash>${agentLabel(main)}:result`));
  assert.ok(kinds.includes(`src/a.ts>${agentLabel(main)}:read`) && kinds.includes(`${agentLabel(main)}>src/a.ts:write`));
  assert.ok(kinds.includes(`${agentLabel(main)}>you:reply`));
  const read = t.events.find(e => e.k === 'read');
  assert.ok(read && read.k === 'read' && read.res === 'src/a.ts' && read.tok === 1000, 'read size estimated from result length');
  assert.equal(file.team, -2); assert.equal(bash.role, 'tool');
  for (let i = 1; i < t.events.length; i++) assert.ok(t.events[i].t >= t.events[i - 1].t);
});

test('no message content is copied into the trace', () => {
  const secret = 'TOP-SECRET-PROMPT-TEXT';
  const t = convert([prompt(secret), use('t1', 'Bash', {command: secret}), result('t1', secret), say(secret)]);
  assert.ok(!JSON.stringify(t).includes(secret));
});

test('subagents: inline sidechain records are attributed to the spawned subagent', () => {
  const t = convert([
    prompt('research this'),
    use('task1', 'Task', {description: 'look around', prompt: 'find things', subagent_type: 'Explore'}),
    {...base({isSidechain: true, parentUuid: null, uuid: 'side-root'}), type: 'user', message: {role: 'user', content: 'find things'}},
    use('s1', 'Grep', {pattern: 'foo'}, {isSidechain: true, parentUuid: 'side-root', uuid: 'side-2'}),
    result('s1', 'matches', false, {isSidechain: true, parentUuid: 'side-2', uuid: 'side-3'}),
    result('task1', 'summary of findings'),
  ]);
  const sub = t.agents.find(a => a.role === 'subagent:Explore')!;
  assert.ok(sub, 'subagent created with its type');
  assert.equal(t.agents.filter(a => a.role.startsWith('subagent')).length, 1, 'sidechain bound to the spawned subagent, not a new one');
  const main = t.agents.find(a => a.role === 'main')!;
  assert.equal(sub.parent, main.id);
  const grep = byName(t, 'Grep');
  assert.ok(t.events.some(e => e.k === 'msg' && e.a === sub.id && e.b === grep.id && e.kind === 'call'), 'subagent made the Grep call');
  assert.ok(t.events.some(e => e.k === 'msg' && e.a === sub.id && e.b === main.id && e.kind === 'report'));
  assert.ok(t.events.some(e => e.k === 'retire' && e.a === sub.id));
});

test('subagents: records from subagents/agent-*.jsonl files bind by agent key', () => {
  const c = new ClaudeCodeConverter();
  c.push(prompt('go'), {sessionId: SID});
  c.push(use('a', 'Agent', {prompt: 'p1', subagent_type: 'general-purpose'}), {sessionId: SID});
  c.push(use('b', 'Agent', {prompt: 'p2', subagent_type: 'general-purpose'}), {sessionId: SID});
  c.push(use('x', 'Bash', {command: 'ls'}, {isSidechain: true}), {sessionId: SID, agentKey: 'aaa'});
  c.push(use('y', 'Bash', {command: 'pwd'}, {isSidechain: true}), {sessionId: SID, agentKey: 'bbb'});
  c.push(use('z', 'Bash', {command: 'ls -la'}, {isSidechain: true}), {sessionId: SID, agentKey: 'aaa'});
  const t = c.snapshot(), subs = t.agents.filter(a => a.role.startsWith('subagent'));
  assert.equal(subs.length, 2);
  const callsBy = (id: number) => t.events.filter(e => e.k === 'msg' && e.a === id && e.kind === 'call').length;
  assert.deepEqual(subs.map(s => callsBy(s.id)), [2, 1]);
});

test('retry loop: the same failing call repeated is flagged; varied calls are not', () => {
  const recs: CCRecord[] = [prompt('build it')];
  for (let i = 0; i < 4; i++) recs.push(use('r' + i, 'Bash', {command: 'make', description: `try build again (${i})`}), result('r' + i, 'error: missing dep', true)); // re-worded label, same command
  for (let i = 0; i < 4; i++) recs.push(use('v' + i, 'Bash', {command: 'try ' + i}), result('v' + i, 'error', true));
  // fail, fix, re-run: the same failing test command with an edit in between each time is normal work, not a loop
  for (let i = 0; i < 4; i++) recs.push(use('f' + i, 'Bash', {command: 'npm test'}), result('f' + i, 'error: 1 failing', true),
    use('e' + i, 'Edit', {file_path: CWD + '/src/x.ts', old_string: 'a' + i, new_string: 'b' + i}), result('e' + i, 'ok'));
  const a = analyze(convert(recs));
  const loops = a.anomalies.filter(x => x.type === 'seizure');
  assert.equal(loops.length, 1);
  assert.match(loops[0].text, /retried the same failing Bash call 3 times/);
});

test('fail-open: malformed lines and records are skipped, not fatal', () => {
  const recs = parseLines('{"type":"user"\nnot json\n\n' + JSON.stringify(prompt('hi')) + '\n');
  assert.equal(recs.length, 1);
  const c = new ClaudeCodeConverter();
  c.push({type: 'assistant', message: {content: [{type: 'tool_use', id: 'q', name: 'Read', input: {file_path: 42}}]}, timestamp: 'garbage'} as CCRecord, {sessionId: SID});
  c.push({type: 'weird-new-type'} as CCRecord, {sessionId: SID});
  c.push(recs[0], {sessionId: SID});
  assert.ok(c.snapshot().agents.length >= 2);
});

test('idle gaps are compressed, and wall-clock time is recoverable', () => {
  const t0 = clock;
  const recs = [prompt('a'), {...say('b'), timestamp: new Date(t0 + 3_600_000).toISOString()}];
  const t = convert(recs);
  assert.ok(t.endT < 60_000, 'an hour-long idle gap replays in seconds');
  assert.ok(t.timeMap && t.timeMap.length === 2);
});

test('files: cursor reads only appended complete lines; session discovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-test-')), proj = join(dir, '-work-demo');
  try {
    await mkdir(join(proj, SID, 'subagents'), {recursive: true});
    const file = join(proj, SID + '.jsonl');
    await writeFile(file, JSON.stringify(prompt('one')) + '\n' + '{"type":"user","partial');
    await writeFile(join(proj, SID, 'subagents', 'agent-abc.jsonl'), '');
    await writeFile(join(proj, SID, 'subagents', 'agent-abc.meta.json'), JSON.stringify({agentType: 'Explore', toolUseId: 'toolu_1'}));
    const cur = new FileCursor(file, {sessionId: SID});
    assert.equal((await cur.readNew()).length, 1, 'partial trailing line held back');
    await appendFile(file, '":1}\n' + JSON.stringify(prompt('ü multibyte')) + '\n');
    assert.equal((await cur.readNew()).length, 2);
    assert.equal((await cur.readNew()).length, 0);
    const list = await listSessions(dir);
    assert.equal(list.length, 1); assert.equal(list[0].project, 'demo');
    assert.deepEqual((await subagentFiles(list[0])).map(s => [s.agentKey, s.toolUseId]), [['abc', 'toolu_1']]);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('subagents: background launches bind exactly and retire on hand-back, not on the launch result', () => {
  const c = new ClaudeCodeConverter(), S = {sessionId: SID};
  const launched = (id: string, agentId: string) => ({...result(id, 'launched'), toolUseResult: {isAsync: true, status: 'async_launched', agentId}});
  const handback = (agentId: string) => ({...base(), type: 'attachment', attachment: {type: 'queued_command', origin: {kind: 'peer', from: agentId, senderTaskId: agentId, handback: true, handbackReportText: 'r'.repeat(400)}}});
  c.push(prompt('go'), S);
  c.push(use('tA', 'Agent', {description: 'first job', prompt: 'p1', subagent_type: 'Explore', run_in_background: true}), S);
  c.push(use('tB', 'Agent', {description: 'second job', prompt: 'p2', subagent_type: 'Plan', run_in_background: true}), S);
  // the second subagent's file is read first: FIFO would mis-bind it, toolUseId must not
  c.push(use('y', 'Grep', {pattern: 'b'}, {isSidechain: true}), {sessionId: SID, agentKey: 'bbb', toolUseId: 'tB'});
  c.push(launched('tA', 'aaa'), S); c.push(launched('tB', 'bbb'), S);
  c.push(use('x', 'Bash', {command: 'ls'}, {isSidechain: true}), {sessionId: SID, agentKey: 'aaa'}); // no meta: bound via launch result
  let t = c.snapshot();
  const sub = (name: string) => t.agents.find(a => a.name === name)!;
  const callsBy = (id: number) => t.events.filter(e => e.k === 'msg' && e.a === id && e.kind === 'call').map(e => e.k === 'msg' && agentLabel(t.agents[e.b]));
  assert.equal(sub('first job').role, 'subagent:Explore'); assert.equal(sub('second job').role, 'subagent:Plan');
  assert.deepEqual(callsBy(sub('first job').id), ['Bash']);
  assert.deepEqual(callsBy(sub('second job').id), ['Grep']);
  assert.ok(!t.events.some(e => e.k === 'retire'), 'still running after the launch result');
  c.push(handback('bbb'), S);
  t = c.snapshot();
  const main = t.agents.find(a => a.role === 'main')!;
  assert.deepEqual(t.events.filter(e => e.k === 'retire').map(e => e.a), [sub('second job').id]);
  assert.ok(t.events.some(e => e.k === 'msg' && e.a === sub('second job').id && e.b === main.id && e.kind === 'report' && e.tok === 100));
  assert.ok(!JSON.stringify(t).includes('rrrr'), 'report text is never copied');
});

test('retry loop: lookups in between do not hide a loop; a second loop after a fix is reported again', () => {
  const recs: CCRecord[] = [prompt('run it')];
  // fail, grep, fail, grep, fail: nothing changed, it is a loop
  for (let i = 0; i < 3; i++) recs.push(use('g' + i, 'Bash', {command: 'npm test'}), result('g' + i, 'error', true), use('s' + i, 'Grep', {pattern: 'x' + i}), result('s' + i, 'found'));
  // a real fix, then the same failing command three more times: a second, separate loop
  recs.push(use('fix', 'Edit', {file_path: CWD + '/a.ts', old_string: 'a', new_string: 'b'}), result('fix', 'ok'));
  for (let i = 0; i < 3; i++) recs.push(use('h' + i, 'Bash', {command: 'npm test'}), result('h' + i, 'error', true));
  const loops = analyze(convert(recs)).anomalies.filter(x => /retried the same failing Bash/.test(x.text));
  assert.equal(loops.length, 2);
});
