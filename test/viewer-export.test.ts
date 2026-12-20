// The Export replay flow in a real browser, against the compiled viewer served by the real daemon
// (design: Data flow, Replay mode, One OTel run; acceptance criteria 11 and the automatable part of 12).
// Skipped locally without Chrome; a failure in CI.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {cp, mkdir, mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {isActor, type Trace} from '../src/core/index.ts';
import {compile, findChrome, openPage, waitFor, ROOT, type Page} from './support/browser.ts';

const run = promisify(execFile);
const chrome = findChrome();
const skip = !chrome && !process.env.CI ? 'Chrome is not installed' : false;

const T0 = Date.parse('2026-03-01T12:00:00Z');
const A = 'a1'.repeat(16), B = 'b2'.repeat(16), C = 'c3'.repeat(16);
interface S { n: number; parent?: number; name: string; start: number; end: number; attrs: Record<string, string | number> }
const spansOf = (agent: string, tool: string, base: number): S[] => [
  {n: 1, name: `invoke_agent ${agent}`, start: base, end: base + 6000, attrs: {'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent}},
  {n: 2, parent: 1, name: 'chat', start: base + 100, end: base + 900, attrs: {'gen_ai.operation.name': 'chat', 'gen_ai.request.model': `model-of-${agent}`, 'gen_ai.usage.input_tokens': 500, 'gen_ai.usage.output_tokens': 50}},
  {n: 3, parent: 1, name: `execute_tool ${tool}`, start: base + 1000, end: base + 1500, attrs: {'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool}},
];
const hexId = (n: number) => n.toString(16).padStart(16, '0');
const otlp = (trace: string, spans: S[]) => ({resourceSpans: [{resource: {attributes: [{key: 'service.name', value: {stringValue: 'demo-app'}}]}, scopeSpans: [{scope: {name: 't'}, spans: spans.map(s => ({
  traceId: trace, spanId: hexId(s.n), parentSpanId: s.parent ? hexId(s.parent) : '', name: s.name, kind: 1,
  startTimeUnixNano: String(BigInt(s.start) * 1_000_000n), endTimeUnixNano: String(BigInt(s.end) * 1_000_000n),
  attributes: Object.entries(s.attrs).map(([key, v]) => ({key, value: typeof v === 'string' ? {stringValue: v} : {intValue: String(v)}})), status: {code: 1}}))}]}]});

const freePort = () => new Promise<number>((ok, fail) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as {port: number}).port; s.close(() => ok(p)); }).on('error', fail); });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let tmp = '';
const procs: ChildProcess[] = [], pages: Page[] = [];
const urls = {full: '', noTemplate: ''};

async function daemon(distRoot: string): Promise<string> {
  const port = await freePort(), empty = join(tmp, 'empty-claude-' + port);
  await mkdir(empty, {recursive: true});
  const p = spawn(process.execPath, [join(distRoot, 'daemon/cli.js'), '--port', String(port), '--no-otel-store', '--claude-dir', empty],
    {stdio: 'ignore', env: {...process.env, HOME: tmp, CLAUDE_CONFIG_DIR: empty}});
  procs.push(p);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { if (await fetch(url + '/api/otel/status').then(r => r.ok, () => false)) return url; await sleep(100); }
  throw new Error('daemon did not start');
}

before(async () => {
  if (skip) return;
  tmp = await mkdtemp(join(tmpdir(), 'shadowcortex-export-test-'));
  const web = await compile(tmp), dist = join(web, '..');
  await run(process.execPath, [join(ROOT, 'scripts/build-replay.ts'), web], {cwd: ROOT});
  assert.ok(existsSync(join(web, 'replay.html')));
  const dist2 = join(tmp, 'dist2'); await cp(dist, dist2, {recursive: true}); await rm(join(dist2, 'web/replay.html'));
  urls.full = await daemon(dist); urls.noTemplate = await daemon(dist2);
  for (const [id, agent, tool, base] of [[A, 'alpha', 'tool_a', T0], [B, 'beta', 'tool_b', T0 + 500], [C, 'gamma', 'tool_c', T0 + 60_000]] as const) {
    const r = await fetch(urls.full + '/v1/traces', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(otlp(id, spansOf(agent, tool, base)))});
    assert.equal(r.status, 200);
  }
  for (let i = 0; i < 100; i++) { if ((await (await fetch(urls.full + '/api/otel/status')).json() as {runs: number}).runs >= 3) break; await sleep(200); }
}, {timeout: 240_000});
after(async () => {
  for (const p of pages) await p.close().catch(() => {});
  for (const p of procs) p.kill();
  if (tmp) await rm(tmp, {recursive: true, force: true, maxRetries: 10, retryDelay: 300}).catch(() => {});
});

async function open(url: string, downloads?: string): Promise<Page> {
  const page = await openPage(chrome!, url, join(tmp, 'profile-' + pages.length)); pages.push(page);
  if (downloads) await page.browser('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: downloads, eventsEnabled: false});
  return page;
}
const errorsOf = (p: Page) => p.errors.filter(e => !/favicon/.test(e));
const $ = (sel: string) => `document.querySelector(${JSON.stringify(sel)})`;
const ready = (p: Page) => waitFor(p, `${$('#stats')}.textContent.includes('spawned') && ${$('#stats')}.textContent`);
/** Wait until the single run `id` (not the simulator the page shows first) is replaying. */
async function runReady(p: Page, id: string, base = urls.full) {
  const expected = (await (await fetch(`${base}/api/otel/run?id=${id}`)).json() as Trace).agents.filter(isActor).length;
  assert.ok(expected > 0 && expected < 10, 'fixture run is small, unlike the simulator');
  const ok = await waitFor(p, `(${$('#stats')}.textContent.match(/\\/${expected} spawned/) || {input: ''}).input`);
  assert.ok(ok, `run did not load: ${await p.evaluate(`${$('#stats')}.textContent`)} ${errorsOf(p).join(' | ')}`);
  return expected;
}
const actorsIn = (stats: unknown) => Number(/\/(\d+) spawned/.exec(String(stats))![1]);
const isHidden = (sel: string) => `(() => { const e = ${$(sel)}; return !e || e.hidden || getComputedStyle(e).display === 'none' || !e.offsetParent; })()`;
const boxes = (p: Page) => p.evaluate(`['#expFiles', '#expProjects', '#expTasks'].map(s => document.querySelector(s).checked)`) as Promise<boolean[]>;
const openDialog = async (p: Page) => { await p.evaluate(`${$('#exportReplay')}.click()`); assert.ok(await waitFor(p, `${$('#exportDlg')}.open`), 'dialog opens'); };
const names = (p: Page) => p.evaluate(`${$('#expNames')}.textContent`) as Promise<string>;
const slot = (html: string) => JSON.parse(/<script type="application\/json" id="replay-data">([\s\S]*?)<\/script>/.exec(html)![1]) as {trace: Trace; brain: boolean; speed: number};
async function saved(dir: string, ms = 10_000): Promise<string | null> {
  const f = join(dir, 'shadowcortex-replay.html'), end = Date.now() + ms;
  while (Date.now() < end) { if (existsSync(f)) { await sleep(300); return readFile(f, 'utf8'); } await sleep(150); }
  return null;
}
async function selectSource(p: Page, label: RegExp) {
  const v = await p.evaluate(`(() => { const o = [...${$('#source')}.options].find(o => ${label}.test(o.textContent)); return o ? o.value : null; })()`);
  assert.ok(v, `a source menu entry matching ${label}`);
  await p.evaluate(`(() => { const s = ${$('#source')}; s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
}

test('export: the buttons read "Export replay" and "Export raw log", and the raw log tooltip says it is not for sharing', {skip, timeout: 90_000}, async () => {
  const p = await open(urls.full + '/web/?gl=0'); await ready(p);
  assert.match(String(await p.evaluate(`${$('#exportReplay')}.textContent`)).trim(), /^Export replay$/);
  assert.match(String(await p.evaluate(`${$('#export')}.textContent`)).trim(), /^Export raw log$/);
  assert.match(String(await p.evaluate(`${$('#export')}.title`)), /not for sharing/i);
});

test('export (12): the simulator dialog has three boxes, all ticked; names are listed and change with each box; Cancel saves nothing', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(urls.full + '/web/?gl=0', dir); await ready(p);
  assert.equal(await p.evaluate(`${$('#exportReplay')}.disabled`), false);
  await openDialog(p);
  assert.deepEqual(await boxes(p), [true, true, true], 'invented simulator names: on');
  const all = await names(p);
  assert.ok(all.includes('Auth'), 'a simulator project name is listed while projects is on');
  await p.evaluate(`${$('#expProjects')}.click()`);
  const noProj = await names(p);
  assert.ok(!noProj.includes('Auth'), 'unticking projects removes its names from the list');
  assert.notEqual(noProj, all);
  await p.evaluate(`${$('#expProjects')}.click()`);
  assert.equal(await names(p), all, 'ticking it again restores them');
  await p.evaluate(`${$('#expCancel')}.click()`);
  assert.equal(await p.evaluate(`${$('#exportDlg')}.open`), false, 'dialog closed');
  await sleep(1500);
  assert.deepEqual(await readdir(dir), [], 'nothing saved');
  assert.deepEqual(errorsOf(p), []);
});

test('export (12): a real Escape key press closes the dialog without saving', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(urls.full + '/web/?gl=0', dir); await ready(p);
  await openDialog(p);
  await p.browser('Target.activateTarget', {targetId: (await p.browser('Target.getTargets')).targetInfos.find((t: {type: string}) => t.type === 'page')?.targetId}).catch(() => {});
  await p.pressKey('Escape');
  assert.ok(await waitFor(p, `${$('#exportDlg')}.open === false`), 'Escape closed the dialog');
  await sleep(1000);
  assert.deepEqual(await readdir(dir), [], 'nothing saved');
  assert.deepEqual(errorsOf(p), []);
});

test('export: Save from the simulator with a box unticked writes a file without that category', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(urls.full + '/web/?gl=0', dir); await ready(p);
  await openDialog(p);
  await p.evaluate(`${$('#expSave')}.click()`);
  const withAll = await saved(dir); assert.ok(withAll, 'a file was downloaded');
  const a = slot(withAll!);
  assert.ok(a.trace.groups.includes('Auth lobe'), 'projects were ticked, so project names are present');
  assert.ok(!('timeMap' in a.trace));
  assert.ok(a.trace.agents.length > 100);
  await rm(join(dir, 'shadowcortex-replay.html'));
  await openDialog(p);
  await p.evaluate(`${$('#expProjects')}.click()`); await p.evaluate(`${$('#expFiles')}.click()`);
  await p.evaluate(`${$('#expSave')}.click()`);
  const b = await saved(dir); assert.ok(b);
  const t = slot(b!).trace;
  assert.ok(!t.groups.some(g => g.includes('Auth')), 'project names gone');
  assert.ok(t.agents.filter(x => x.role === 'file').every(x => /^file \d+$/.test(x.name!)), 'file names replaced');
  assert.ok(!JSON.stringify(t).includes('src/auth/session.ts'));
  assert.equal(t.agents.length, a.trace.agents.length, 'same run, only names differ');
  assert.deepEqual(errorsOf(p), []);
});

test('export (3, 12): a real run opens with every box off; names are listed; saved file has only what was ticked and no other run', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(`${urls.full}/web/?session=${encodeURIComponent('otel:' + A)}&gl=0`, dir);
  await runReady(p, A);
  assert.equal(((await (await fetch(`${urls.full}/api/otel/status`)).json()) as {viewers: number}).viewers, 0, 'no live stream is open for a single run');
  assert.equal(await p.evaluate(`${$('#exportReplay')}.disabled`), false, 'export is enabled for a single run');
  await openDialog(p);
  assert.deepEqual(await boxes(p), [false, false, false], 'real sources: off');
  const before = await names(p);
  for (const n of ['alpha', 'tool_a', 'model-of-alpha']) assert.ok(before.includes(n), `${n} listed`);
  assert.ok(!before.includes('demo-app'), 'app name hidden until ticked');
  await p.evaluate(`${$('#expProjects')}.click()`);
  assert.ok((await names(p)).includes('demo-app'), 'ticking projects lists the app name');
  await p.evaluate(`${$('#expProjects')}.click()`);
  assert.ok(!(await names(p)).includes('demo-app'));
  await p.evaluate(`${$('#expSave')}.click()`);
  const file = await saved(dir); assert.ok(file, 'downloaded');
  const body = JSON.stringify(slot(file!));
  assert.ok(body.includes('alpha'));
  for (const bad of ['demo-app', 'beta', 'gamma', 'tool_b', 'tool_c']) assert.ok(!body.includes(bad), `${bad} must not be in the file`);
  assert.ok(!('timeMap' in slot(file!).trace));
  assert.equal(typeof slot(file!).speed, 'number');
  // ticking the box then saving does include the app name
  await rm(join(dir, 'shadowcortex-replay.html'));
  await openDialog(p); await p.evaluate(`${$('#expProjects')}.click()`); await p.evaluate(`${$('#expSave')}.click()`);
  assert.ok(JSON.stringify(slot((await saved(dir))!)).includes('demo-app'));
  assert.deepEqual(errorsOf(p), []);
});

test('export (12): the saved replay opens from file:// with the run, hides every live and server control, and makes no requests', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(`${urls.full}/web/?session=${encodeURIComponent('otel:' + A)}&gl=0`, dir); await runReady(p, A);
  await openDialog(p); await p.evaluate(`${$('#expSave')}.click()`);
  assert.ok(await saved(dir));
  const r = await open(pathToFileURL(join(dir, 'shadowcortex-replay.html')).href + '?gl=0&t=3');
  const stats = await ready(r); assert.ok(stats, `replay did not start: ${errorsOf(r).join(' | ')}`);
  for (const id of ['#source', '#live', '#export', '#exportReplay', '#reportLink', '#runsLink', '#simCtl', '#simCtl2']) assert.equal(await r.evaluate(isHidden(id)), true, `${id} hidden in replay mode`);
  for (const id of ['#play', '#strip', '#stats']) assert.equal(await r.evaluate(isHidden(id)), false, `${id} still visible`);
  assert.equal(await r.evaluate(`${$('#exportDlg')}.open`), false);
  await sleep(1000);
  assert.deepEqual(errorsOf(r), []);
  assert.deepEqual(r.requests.filter(u => !/^(file|data|about|blob):/.test(u)), []);
});

test('export (12): Export replay is disabled, with an explanatory tooltip, in both combined views and enabled again for one run', {skip, timeout: 90_000}, async () => {
  const p = await open(urls.full + '/web/?gl=0', undefined); await ready(p);
  const state = () => p.evaluate(`({off: ${$('#exportReplay')}.disabled, tip: ${$('#exportReplay')}.title})`) as Promise<{off: boolean; tip: string}>;
  assert.equal((await state()).off, false, 'simulator');
  for (const label of [/all sessions/i, /live traces/i]) {
    await selectSource(p, label); await sleep(1500);
    const s = await state();
    assert.equal(s.off, true, `${label} combined view`);
    assert.match(s.tip, /one run|single run|open (a|one)/i, 'tooltip says to open one run');
  }
  await selectSource(p, /simulat/i); await sleep(1000);
  assert.equal((await state()).off, false, 'back to the simulator');
});

test('export: a failed template fetch says so and saves nothing', {skip, timeout: 90_000}, async () => {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(urls.noTemplate + '/web/?gl=0', dir); await ready(p);
  await openDialog(p);
  await p.evaluate(`${$('#expSave')}.click()`);
  const msg = await waitFor(p, `${$('#expMsg')}.textContent.trim()`);
  assert.ok(msg, 'a message is shown');
  await sleep(1500);
  assert.deepEqual(await readdir(dir), [], 'nothing saved');
  assert.equal(await p.evaluate(`${$('#exportDlg')}.open`), true, 'dialog stays so the user can retry or cancel');
});

test('otel run (11): the Runs page links each run to its own view, and the link opens just that run', {skip, timeout: 90_000}, async () => {
  const p = await open(urls.full + '/web/runs.html'); 
  const links = await waitFor(p, `(() => { const l = [...document.querySelectorAll('a')].filter(a => a.textContent.trim() === 'Open'); return l.length >= 3 ? l.map(a => a.getAttribute('href')) : null; })()`) as string[] | null;
  assert.ok(links, 'Open links on the Runs page');
  const ids = links!.map(h => decodeURIComponent(new URL(h, urls.full + '/web/runs.html').searchParams.get('session')!));
  assert.deepEqual(ids.sort(), [A, B, C].map(i => 'otel:' + i).sort());
  const href = links!.find(h => decodeURIComponent(h).includes(B))!;
  await p.evaluate(`location.href = ${JSON.stringify(new URL(href, urls.full + '/web/runs.html').href)}`);
  const expected = (await (await fetch(`${urls.full}/api/otel/run?id=${B}`)).json() as Trace).agents.filter(isActor).length;
  assert.ok(expected > 0 && expected < 10);
  assert.ok(await waitFor(p, `(${$('#stats')}.textContent.match(/\\/${expected} spawned/) || {input: ''}).input`), 'the opened run replays');
  assert.equal(await p.evaluate(`${$('#exportReplay')}.disabled`), false);
  assert.deepEqual(errorsOf(p), []);
});

test('export (B): the button is disabled while a run loads and stays disabled if loading fails; the previous run is not left showing', {skip, timeout: 90_000}, async () => {
  const p = await open(`${urls.full}/web/?session=${encodeURIComponent('otel:' + A)}&gl=0`);
  const expected = await runReady(p, A);
  assert.equal(await p.evaluate(`${$('#exportReplay')}.disabled`), false, 'enabled once the run is loaded');
  const missing = 'otel:' + 'f'.repeat(32);
  // switch to an id the server does not have; the click must be refused right away (loading) and after the 404
  const during = await p.evaluate(`(() => { const s = ${$('#source')}; const o = document.createElement('option'); o.value = ${JSON.stringify(missing)}; o.textContent = 'missing'; s.appendChild(o); s.value = o.value; s.dispatchEvent(new Event('change', {bubbles: true})); return ${$('#exportReplay')}.disabled; })()`);
  assert.equal(during, true, 'disabled while loading');
  await sleep(2000);
  assert.equal(await p.evaluate(`${$('#exportReplay')}.disabled`), true, 'still disabled after a failed load');
  await p.evaluate(`${$('#exportReplay')}.click()`);
  await sleep(300);
  assert.equal(await p.evaluate(`${$('#exportDlg')}.open`), false, 'no dialog opens');
  const stats = String(await p.evaluate(`${$('#stats')}.textContent`));
  const m = /\/(\d+) spawned/.exec(stats);
  assert.ok(!m || +m[1] === 0, `the previous run is not still shown: ${stats}`);
  // the user is told why the view is empty, and the message survives the frame loop
  await sleep(1500);
  const page = String(await p.evaluate('document.body.innerText'));
  assert.match(page, /no longer available/i, 'a "no longer available" message is visible after the failed load');
});

async function savedReplay(url: string, brainOff: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmp, 'dl-')), p = await open(url, dir);
  await runReady(p, A);
  if (brainOff) await p.evaluate(`${$('#brain')}.click()`);
  assert.equal(await p.evaluate(`${$('#brain')}.classList.contains('on')`), !brainOff);
  await openDialog(p); await p.evaluate(`${$('#expSave')}.click()`);
  assert.ok(await saved(dir), 'downloaded');
  return join(dir, 'shadowcortex-replay.html');
}
const brainIsOn = (p: Page) => p.evaluate(`${$('#brain')}.classList.contains('on')`);

test('replay (C): URL parameters override the saved brain setting, in both directions', {skip, timeout: 120_000}, async () => {
  const sess = `${urls.full}/web/?session=${encodeURIComponent('otel:' + A)}&gl=0`;
  const onFile = await savedReplay(sess, false), offFile = await savedReplay(sess, true);
  assert.equal(slot(await readFile(onFile, 'utf8')).brain, true); assert.equal(slot(await readFile(offFile, 'utf8')).brain, false);
  const cases: [string, string, boolean][] = [[onFile, '', true], [offFile, '', false], [onFile, '&brain=0', false], [offFile, '&brain=1', true]];
  for (const [file, q, want] of cases) {
    const r = await open(pathToFileURL(file).href + '?gl=0' + q);
    assert.ok(await ready(r), `replay starts ${q}`);
    assert.equal(await brainIsOn(r), want, `${file.includes(String(onFile)) ? 'brain-on file' : 'file'} ${q || '(no param)'}: brain view ${want ? 'on' : 'off'}`);
    assert.deepEqual(errorsOf(r), []);
  }
});

test('replay (C): the sel and mode deep-link parameters work in a replay file', {skip, timeout: 120_000}, async () => {
  const file = await savedReplay(`${urls.full}/web/?session=${encodeURIComponent('otel:' + A)}&gl=0`, false);
  const tr = slot(await readFile(file, 'utf8')).trace;
  const id = tr.agents.filter(isActor).sort((x, y) => x.born - y.born)[0].id;
  const base = pathToFileURL(file).href + `?gl=0&t=3&sel=${id}`;
  const none = await open(pathToFileURL(file).href + '?gl=0&t=3'); await ready(none);
  assert.equal(await none.evaluate(`!!${$('#insp')}.querySelector('[data-mode]')`), false, 'nothing selected without sel');
  for (const mode of ['back', 'fwd', 'lineage', 'nbr']) {
    const r = await open(`${base}&mode=${mode}`); await ready(r);
    assert.ok(await waitFor(r, `!!${$('#insp')}.querySelector('[data-mode]')`), `sel=${id} selects the agent`);
    assert.equal(await r.evaluate(`${$('#insp')}.querySelector('[data-mode].on')?.dataset.mode`), mode, `mode=${mode} is active`);
    assert.deepEqual(errorsOf(r), []);
  }
});
