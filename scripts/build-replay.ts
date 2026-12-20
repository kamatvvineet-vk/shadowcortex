// Builds dist/web/replay.html: the viewer as ONE self-contained file (the template for shareable replays).
//   node scripts/build-replay.ts [webDir = dist/web]
// tsc emits separate ES modules and browsers refuse to load those from file://. So each module is stored as a base64
// data: URL in an inline import map, with its relative imports rewritten to bare names (sc/web/model.js). Module
// scope is untouched; only import paths change. CSS is inlined. The build fails rather than produce a file that
// would need the network: dynamic imports, unresolved or bare specifiers, and external scripts or stylesheets.
import {readFile, writeFile} from 'node:fs/promises';
import {join, posix, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export const CSP = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
export const SLOT = '<script type="application/json" id="replay-data">null</script>';

const SPEC = /(\b(?:import|export)\b[^'"`;]*?\bfrom\s*|(?:^|[;}\n])\s*import\s*)(['"])([^'"\n]*)\2/g;

/** Rewrites static import/export specifiers of one module; returns the new source and the module names it needs. */
function rewrite(src: string, name: string, deps: string[]): string {
  const code = src.replace(/\/\/# sourceMappingURL=.*$/gm, '');
  if (/\bimport\s*\(/.test(code)) throw new Error(`${name}: dynamic import() is not supported in the single-file replay`);
  if (/\bimport\.meta\b/.test(code)) throw new Error(`${name}: import.meta is not supported in the single-file replay`);
  const out = code.replace(SPEC, (_m, head: string, q: string, spec: string) => {
    if (!spec.startsWith('./') && !spec.startsWith('../')) throw new Error(`${name}: bare or absolute import "${spec}" cannot be resolved offline`);
    const target = posix.normalize(posix.join(posix.dirname(name), spec));
    if (target.startsWith('..')) throw new Error(`${name}: import "${spec}" leaves the build folder`);
    deps.push(target);
    return `${head}${q}sc/${target}${q}`;
  });
  const left = [...out.matchAll(/\bfrom\s*(['"])([^'"\n]*)\1/g)].filter(m => !m[2].startsWith('sc/'));
  if (left.length) throw new Error(`${name}: unresolved import "${left[0][2]}"`);
  return out;
}

/** The module graph from main.js, keyed by name relative to the folder above webDir (e.g. web/main.js, core/index.js). */
async function collect(webDir: string): Promise<Map<string, string>> {
  const root = resolve(webDir, '..'), base = resolve(webDir).slice(root.length + 1).split('\\').join('/');
  const mods = new Map<string, string>(), todo = [`${base}/main.js`];
  while (todo.length) {
    const name = todo.pop()!;
    if (mods.has(name)) continue;
    let src: string;
    try { src = await readFile(join(root, name), 'utf8'); } catch { throw new Error(`unresolved import: ${name} does not exist`); }
    const deps: string[] = [];
    mods.set(name, rewrite(src, name, deps));
    todo.push(...deps);
  }
  return mods;
}

export async function buildReplayTemplate(webDir: string): Promise<string> {
  let html = await readFile(join(webDir, 'index.html'), 'utf8');
  const mods = await collect(webDir);
  const base = resolve(webDir).split(/[\\/]/).pop()!;

  // stylesheets: inline each local one
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]);
  for (const l of links) {
    const href = /href="([^"]*)"/.exec(l)?.[1];
    if (!/rel="stylesheet"/i.test(l) || !href || /^[a-z]+:|^\/\//i.test(href)) throw new Error(`external or unsupported <link>: ${l}`);
    const css = await readFile(join(webDir, href), 'utf8');
    if (/@import|url\(\s*['"]?(?!data:)/i.test(css)) throw new Error(`${href}: CSS references another file`);
    html = html.replace(l, () => `<style>\n${css.replace(/\/\*# sourceMappingURL=.*?\*\//g, '')}</style>`);
  }
  // scripts: only main.js is expected; it becomes an inline module that imports through the map
  const scripts = [...html.matchAll(/<script\b[^>]*><\/script>/gi)].map(m => m[0]);
  const entry = scripts.filter(s => /\bsrc="\.\/main\.js"/.test(s));
  if (entry.length !== 1 || scripts.length !== 1) throw new Error('index.html must have exactly one script, ./main.js');
  const map: Record<string, string> = {};
  for (const [name, src] of [...mods].sort(([a], [b]) => a.localeCompare(b))) map[`sc/${name}`] = `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`;
  const importMap = JSON.stringify({imports: map});
  html = html.replace(entry[0], () => `${SLOT}\n<script type="importmap">${importMap}</script>\n<script type="module">import 'sc/${base}/main.js';</script>`);
  html = html.replace(/<meta charset="utf-8">/i, m => `${m}\n<meta http-equiv="Content-Security-Policy" content="${CSP}">`);

  if (!html.includes('Content-Security-Policy')) throw new Error('index.html has no <meta charset> to anchor the content security policy');
  const external = /<(?:script|link|img|iframe|source|video|audio)\b[^>]*\b(?:src|href)\s*=\s*["'](?!data:|#)/i.exec(html);
  if (external) throw new Error(`leftover external reference: ${external[0]}`);
  return html;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const webDir = process.argv[2] ?? 'dist/web';
  try {
    const out = await buildReplayTemplate(webDir);
    await writeFile(join(webDir, 'replay.html'), out);
    console.log(`wrote ${join(webDir, 'replay.html')} (${(out.length / 1024).toFixed(0)} KB)`);
  } catch (e) { console.error(`build-replay: ${(e as Error).message}`); process.exit(1); }
}
