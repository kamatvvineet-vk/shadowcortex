// Shared helpers for tests that compile the viewer to a temp folder and drive headless Chrome over the DevTools protocol.
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {cp, readdir, mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {extname, join} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);
export const ROOT = join(import.meta.dirname, '..', '..');

/** Compile src/ to a temp folder and copy the static files, like `npm run build` minus the replay step. */
export async function compile(out: string) {
  await run(join(ROOT, 'node_modules/.bin/tsc'), ['-p', ROOT, '--outDir', join(out, 'dist')], {cwd: ROOT, maxBuffer: 64e6}).catch(e => {
    if (!existsSync(join(out, 'dist/web/main.js'))) throw e; // type errors are the typecheck step's business; no output is ours
  });
  const w = join(out, 'dist/web');
  for (const f of await readdir(join(ROOT, 'src/web'), {recursive: true})) {
    if (['.html', '.css', '.svg', '.png'].includes(extname(f))) { await mkdir(join(w, f, '..'), {recursive: true}); await cp(join(ROOT, 'src/web', f), join(w, f)); }
  }
  return w;
}

export function findChrome(): string | null {
  const c = [process.env.CHROME_BIN, process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  return c.find(p => p && existsSync(p)) ?? null;
}
export interface Page { errors: string[]; requests: string[]; evaluate(js: string): Promise<unknown>; browser(method: string, params?: object): Promise<any>; pressKey(key: 'Escape'): Promise<void>; close(): Promise<void> }
export async function openPage(chrome: string, url: string, profile: string): Promise<Page> {
  const proc: ChildProcess = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
  const ws = await new Promise<string>((ok, fail) => {
    let buf = ''; const timer = setTimeout(() => fail(new Error('Chrome did not start: ' + buf)), 30_000);
    proc.stderr!.on('data', d => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(timer); ok(m[1]); } });
    proc.on('exit', c => fail(new Error(`Chrome exited ${c}: ${buf}`)));
  });
  const sock = new WebSocket(ws); await new Promise<void>((ok, fail) => { sock.onopen = () => ok(); sock.onerror = () => fail(new Error('devtools connection failed')); });
  let id = 0; const pending = new Map<number, (r: any) => void>(), errors: string[] = [], requests: string[] = [];
  let session = '';
  sock.onmessage = ev => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); return; }
    switch (m.method) {
      case 'Runtime.exceptionThrown': errors.push('exception: ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)); break;
      case 'Runtime.consoleAPICalled': if (m.params.type === 'error') errors.push('console.error: ' + m.params.args.map((a: any) => a.value ?? a.description).join(' ')); break;
      case 'Log.entryAdded': if (m.params.entry.level === 'error') errors.push(`log: ${m.params.entry.text} ${m.params.entry.url ?? ''}`); break;
      case 'Network.requestWillBeSent': requests.push(m.params.request.url); break;
      case 'Network.loadingFailed': errors.push('request failed: ' + (m.params.errorText ?? '') + ' ' + (m.params.blockedReason ?? '')); break;
    }
  };
  const send = (method: string, params: object = {}, sess = session) => new Promise<any>((ok, fail) => {
    const i = ++id; pending.set(i, r => r.error ? fail(new Error(method + ': ' + r.error.message)) : ok(r.result));
    sock.send(JSON.stringify({id: i, method, params, ...(sess ? {sessionId: sess} : {})}));
  });
  const {targetId} = await send('Target.createTarget', {url: 'about:blank'}, '');
  session = (await send('Target.attachToTarget', {targetId, flatten: true}, '')).sessionId;
  for (const d of ['Runtime', 'Log', 'Network', 'Page']) await send(d + '.enable');
  await send('Page.navigate', {url});
  return {errors, requests,
    async evaluate(js) { const r = await send('Runtime.evaluate', {expression: js, returnByValue: true, awaitPromise: true}); return r.result?.value; },
    browser: (method, params = {}) => send(method, params, ''),
    /** A real key press through the browser's input pipeline (not a synthetic DOM event). */
    async pressKey(key) {
      const k = {key, code: key, windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27};
      await send('Input.dispatchKeyEvent', {type: 'rawKeyDown', ...k}); await send('Input.dispatchKeyEvent', {type: 'keyUp', ...k});
    },
    async close() { sock.close(); proc.stderr?.destroy(); proc.kill(); }};
}
export async function waitFor(page: Page, js: string, ms = 20_000): Promise<unknown> {
  const end = Date.now() + ms; let v: unknown;
  while (Date.now() < end) { v = await page.evaluate(js).catch(() => undefined); if (v) return v; await new Promise(r => setTimeout(r, 200)); }
  return v;
}

