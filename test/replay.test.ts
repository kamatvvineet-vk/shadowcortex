// The single-file replay: template build, payload filling and a real browser load (design acceptance criteria 7-10).
// CI runs tests before `npm run build`, so the viewer is compiled into a temporary folder here instead of using dist/.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {compile, findChrome, openPage, waitFor, ROOT} from './support/browser.ts';
import {cp, mkdtemp, readdir, readFile, rm, writeFile, mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {isActor, type Trace} from '../src/core/index.ts';
import {shareTrace} from '../src/core/share.ts';
import {fillTemplate, type ReplayPayload} from '../src/web/export.ts';

const run = promisify(execFile);
const POLICY = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

let tmp = '', web = '', template = '';
type Builder = {buildReplayTemplate(webDir: string): Promise<string>};
const loadBuilder = async () => await import(pathToFileURL(join(ROOT, 'scripts/build-replay.ts')).href) as Builder;

before(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'shadowcortex-replay-test-'));
  web = await compile(tmp);
  template = await (await loadBuilder()).buildReplayTemplate(web);
}, {timeout: 240_000});
after(async () => { if (tmp) await rm(tmp, {recursive: true, force: true, maxRetries: 10, retryDelay: 300}); });

// ---------- helpers ----------
const SLOT = /<script type="application\/json" id="replay-data">([\s\S]*?)<\/script>/;
function decodeDataUrl(u: string): string {
  const m = /^data:([^,]*?)(;base64)?,([\s\S]*)$/.exec(u); assert.ok(m, `data: URL expected, got ${u.slice(0, 40)}`);
  return m[2] ? Buffer.from(m[3], 'base64').toString('utf8') : decodeURIComponent(m[3]);
}
const importMap = (html: string): Record<string, string> => {
  const m = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html); assert.ok(m, 'an inline import map');
  return (JSON.parse(m[1]) as {imports: Record<string, string>}).imports;
};
const specifiers = (code: string): string[] => [...code.matchAll(/(?:^|[;\s}])(?:import|export)\s*(?:[^'";]*?\sfrom\s*)?(['"])([^'"]+)\1/g)].map(m => m[2]);

// ---------- 7: the template ----------
test('replay template (7): no external script or stylesheet, no source map references, no dynamic import', async () => {
  assert.ok(template.length > 10_000, 'a real template');
  assert.ok(!/<script\b[^>]*\bsrc\s*=/i.test(template), 'no <script src>');
  assert.ok(!/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(template), 'no <link rel=stylesheet>');
  assert.ok(!/<link\b[^>]*\bhref\s*=/i.test(template), 'no <link href>');
  assert.ok(!/<(img|iframe|source|video|audio|embed|object)\b[^>]*\bsrc\s*=\s*["'](?!data:)/i.test(template), 'no external media');
  assert.ok(!/@import|url\(\s*["']?(?!data:)/i.test(template), 'CSS pulls in nothing');
  assert.ok(!/sourceMappingURL/.test(template), 'no source map references, in the page or any module');
  for (const [name, url] of Object.entries(importMap(template))) assert.ok(!/\bimport\s*\(/.test(decodeDataUrl(url)), `dynamic import in ${name}`);
});

test('replay template (7): every import in the page and its modules resolves in the import map, all as data: URLs', () => {
  const map = importMap(template), keys = Object.keys(map);
  assert.ok(keys.length >= 10, `module graph is in the map (${keys.length})`);
  for (const [k, v] of Object.entries(map)) { assert.ok(!k.startsWith('.') && !k.startsWith('/') && !/^https?:/.test(k), `bare specifier: ${k}`); assert.match(v, /^data:/, k); }
  const inline = [...template.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter(m => /type="module"/.test(m[1]) && !/\bsrc=/.test(m[1]));
  assert.ok(inline.length >= 1, 'an inline entry module');
  const all = [...inline.map(m => m[2]), ...Object.values(map).map(decodeDataUrl)];
  let n = 0;
  for (const code of all) for (const s of specifiers(code)) { n++; assert.ok(s in map, `unresolved import "${s}"`); }
  assert.ok(n >= 10, `found the imports (${n})`);
  assert.ok(inline.some(m => specifiers(m[2]).length > 0), 'the entry imports main');
});

test('replay template (7): the content security policy is the first thing in <head>, before any script', () => {
  const m = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"\s*\/?>/i.exec(template);
  assert.ok(m, 'CSP meta tag');
  assert.equal(m[1].replace(/\s+/g, ' ').trim(), POLICY);
  assert.ok(m.index < template.search(/<script\b/i), 'policy before the first script');
  assert.ok(m.index < (template.search(/<style\b/i) + 1 || Infinity), 'policy before styles');
  assert.ok(template.indexOf('<head') < m.index);
});

test('replay template (7): has the empty payload slot exactly once, and the viewer chrome it needs', () => {
  assert.equal(template.match(/id="replay-data"/g)?.length, 1);
  const m = SLOT.exec(template); assert.ok(m && m[1].trim() === 'null', 'slot starts as null');
  for (const id of ['stage', 'play', 'strip', 'stats']) assert.ok(template.includes(`id="${id}"`), id);
});

test('replay template (7): the CLI writes replay.html next to index.html', async () => {
  const root = join(tmp, 'cli'), w = join(root, 'web'); await cp(join(web, '..'), root, {recursive: true}); // modules import from ../core etc.
  await run(process.execPath, [join(ROOT, 'scripts/build-replay.ts'), w], {cwd: ROOT});
  const out = await readFile(join(w, 'replay.html'), 'utf8');
  assert.equal(out, template);
});

// ---------- 8: the build refuses what would break the file ----------
async function brokenCopy(name: string, patch: (w: string) => Promise<void>) {
  const root = join(tmp, name), w = join(root, 'web'); await cp(join(web, '..'), root, {recursive: true}); await patch(w); return (await loadBuilder()).buildReplayTemplate(w);
}
const append = (file: string, text: string) => async (w: string) => writeFile(join(w, file), (await readFile(join(w, file), 'utf8')) + '\n' + text + '\n');

test('replay build (8): a healthy copy builds, so the failures below are the injected faults', async () => {
  assert.ok((await brokenCopy('healthy', async () => {})).includes('replay-data'));
});
test('replay build (8): fails on a dynamic import, naming it', async () => {
  await assert.rejects(brokenCopy('dyn', append('model.js', "export const late = () => import('./util.js');")), (e: Error) => /dynamic/i.test(e.message) && /model\.js|util\.js/.test(e.message));
});
test('replay build (8): fails on an unresolved relative import, naming it', async () => {
  await assert.rejects(brokenCopy('missing', append('model.js', "import './no-such-module.js';")), (e: Error) => /no-such-module/.test(e.message));
});
test('replay build (8): fails on a bare specifier', async () => {
  await assert.rejects(brokenCopy('bare', append('model.js', "import 'left-pad';")), (e: Error) => /left-pad/.test(e.message));
});
test('replay build (8): fails on a leftover external script or stylesheet', async () => {
  const edit = (from: string, to: string) => async (w: string) => { const p = join(w, 'index.html'), h = await readFile(p, 'utf8'); await writeFile(p, h.replace('</body>', to + '</body>')); void from; };
  await assert.rejects(brokenCopy('extscript', edit('', '<script src="https://cdn.example/x.js"></script>')), (e: Error) => /src|external|script/i.test(e.message));
  await assert.rejects(brokenCopy('extcss', edit('', '<link rel="stylesheet" href="https://cdn.example/x.css">')), (e: Error) => /stylesheet|external|href|css/i.test(e.message));
});

// ---------- 9: payload filling ----------
const NASTY = ['</script><script>alert(1)</script>', '$&', "$'", '$`', '$1', '<!--', ' ', '"quote"\\'];
function payload(): ReplayPayload {
  const t: Trace = {arch: 'claude-code', agents: [
    {id: 0, role: 'user', name: 'you', team: -1, parent: -1, depth: 0, born: 0},
    {id: 1, role: 'main', name: NASTY[0], team: 0, parent: -1, depth: 0, born: 0},
    ...NASTY.slice(1).map((n, i) => ({id: i + 2, role: 'tool', name: n, team: 0, parent: -1, depth: 0, born: 0})),
  ], events: [], endT: 10_000, groups: [NASTY[1]]};
  t.events = t.agents.map(a => ({t: 0, k: 'join' as const, a: a.id}));
  return {trace: t, brain: true, speed: 2};
}
const slotOf = (html: string) => { const all = [...html.matchAll(/<script type="application\/json" id="replay-data">([\s\S]*?)<\/script>/g)]; assert.equal(all.length, 1); return all[0][1]; };
const tpl = '<!doctype html><html><head><meta charset="utf-8"></head><body><script type="application/json" id="replay-data">null</script><script type="module">const x = 1;</script></body></html>';

for (const [label, t] of [['a minimal template', () => tpl], ['the real template', () => template]] as const) {
  test(`fillTemplate (9): names like </script><script> and $& survive as data, ${label}`, () => {
    const p = payload(), out = fillTemplate(t(), p), body = slotOf(out);
    assert.deepEqual(JSON.parse(body), JSON.parse(JSON.stringify(p)), 'payload parses back unchanged');
    assert.ok(!body.includes('<'), 'less-than is escaped inside the slot');
    assert.equal(out.match(/<script\b/g)!.length, t().match(/<script\b/g)!.length, 'no extra script element');
    assert.equal(out.match(/<\/script>/g)!.length, t().match(/<\/script>/g)!.length);
    assert.ok(!out.includes('alert(1)</script>'));
    // everything outside the slot is untouched
    assert.equal(out.replace(SLOT, ''), t().replace(SLOT, ''));
  });
}
test('fillTemplate (9): throws unless the slot is there exactly once', () => {
  assert.throws(() => fillTemplate('<html><body>no slot</body></html>', payload()));
  const slot = '<script type="application/json" id="replay-data">null</script>';
  assert.throws(() => fillTemplate(`<html>${slot}${slot}</html>`, payload()));
});
test('fillTemplate (9): a real shared trace round-trips and carries brain and speed', () => {
  const p = {...payload(), brain: false, speed: 8}, out = JSON.parse(slotOf(fillTemplate(tpl, p))) as ReplayPayload;
  assert.equal(out.brain, false); assert.equal(out.speed, 8);
  assert.deepEqual(out.trace, p.trace);
  void shareTrace;
});

// ---------- 10: headless Chrome from file:// ----------
const chrome = findChrome();
const mustRun = !!process.env.CI; // locally the test is skipped without Chrome; in CI a missing Chrome is a failure
test('replay file (10): opened from file:// in headless Chrome, shows the agent count with no console errors and no network requests', {skip: !chrome && !mustRun ? 'Chrome is not installed' : false, timeout: 120_000}, async () => {
  assert.ok(chrome, 'Chrome is required in CI (set CHROME_BIN if it is not on a standard path)');
  const trace: Trace = {arch: 'claude-code', groups: ['demo'], endT: 20_000, agents: [
    {id: 0, role: 'user', name: 'you', team: -1, parent: -1, depth: 0, born: 0},
    {id: 1, role: 'main', name: 'claude · demo · zzsessmk', team: 0, parent: -1, depth: 0, born: 0},
    {id: 2, role: 'tool', name: 'Bash', team: 0, parent: -1, depth: 0, born: 0},
    {id: 3, role: 'subagent:Explore', name: 'zz label', team: 0, parent: 1, depth: 1, born: 2000},
    {id: 4, role: 'subagent:Plan', team: 0, parent: 1, depth: 1, born: 3000},
    {id: 5, role: 'file', name: 'src/a.ts', team: -2, parent: -1, depth: 0, born: 1000},
  ], events: [
    {t: 0, k: 'join', a: 0}, {t: 0, k: 'join', a: 1}, {t: 0, k: 'join', a: 2},
    {t: 500, k: 'msg', a: 0, b: 1, kind: 'prompt', tok: 100}, {t: 1000, k: 'join', a: 5}, {t: 1100, k: 'read', a: 1, res: 'src/a.ts', tok: 200},
    {t: 1500, k: 'msg', a: 1, b: 2, kind: 'call', tok: 50, sig: 's1'}, {t: 1700, k: 'msg', a: 2, b: 1, kind: 'result', tok: 50, sig: 's1'},
    {t: 2000, k: 'spawn', a: 1, b: 3}, {t: 3000, k: 'spawn', a: 1, b: 4},
    {t: 8000, k: 'retire', a: 3}, {t: 9000, k: 'retire', a: 4}, {t: 19_000, k: 'msg', a: 1, b: 0, kind: 'reply', tok: 100},
  ]};
  const shared = shareTrace(trace).trace, actors = shared.agents.filter(isActor).length;
  assert.equal(actors, 3);
  const dir = await mkdtemp(join(tmpdir(), 'shadowcortex-chrome-')), file = join(dir, 'shadowcortex-replay.html');
  await writeFile(file, fillTemplate(template, {trace: shared, brain: true, speed: 2}));
  const page = await openPage(chrome!, pathToFileURL(file).href + '?t=5&gl=0', join(dir, 'profile'));
  try {
    const stats = await waitFor(page, `(document.querySelector('#stats')||{}).textContent && /spawned/.test(document.querySelector('#stats').textContent) ? document.querySelector('#stats').textContent : ''`);
    assert.ok(stats, `stats never appeared; errors: ${page.errors.join(' | ')}`);
    assert.match(String(stats), new RegExp(`/${actors} spawned`), String(stats));
    await new Promise(r => setTimeout(r, 1000)); // let playback run a moment
    assert.deepEqual(page.errors, [], 'no console errors');
    const external = page.requests.filter(u => !/^(file|data|about|blob):/.test(u));
    assert.deepEqual(external, [], 'no network requests');
    assert.equal(await page.evaluate(`document.body.textContent.includes('zzsessmk')`), false);
  } finally { await page.close(); await rm(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 300}).catch(() => {}); }
});
