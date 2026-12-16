// HTTP API for the Claude Code source.
//   GET /api/claude/sessions             -> [{id, project, title, start, mtime, size, active}]
//   GET /api/claude/live?session=<id>    -> Server-Sent Events: one 'snapshot' (a Trace), then 'append' batches
//       session=recent                   -> every session active in the last 24 h, combined
//   GET /api/claude/report               -> cross-session report (metadata only), cached until a log changes
import type {Route} from './server.ts';
import {listSessions} from '../sources/claude-code/files.ts';
import {LiveRegistry} from '../sources/claude-code/live.ts';
import type {ConvertOptions} from '../sources/claude-code/convert.ts';
import {reportFromDir, type Report} from '../sources/claude-code/report.ts';

const SELECTOR = /^(recent|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MAX_BUFFER = 8 * 1024 * 1024; // a viewer that can't keep up is dropped rather than buffered without limit

/** The cross-session report, rebuilt only when a session log changed. Shared by /api/claude/report and suggestions. */
export function reportCache(dir: string): () => Promise<Report> {
  let cached: {key: string; report: Promise<Report>} | null = null;
  return async () => {
    const key = (await listSessions(dir)).map(s => `${s.file}:${s.size}:${s.mtime}`).join('|');
    if (cached?.key !== key) cached = {key, report: reportFromDir(dir)};
    return cached.report.catch(e => { cached = null; throw e; });
  };
}

export function claudeRoutes(dir: string, opts: ConvertOptions, registry = new LiveRegistry(dir, opts), report = reportCache(dir)): Route {
  return async (req, res, url) => {
    if (url.pathname === '/api/claude/report') {
      const r = await report();
      res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(r));
      return true;
    }
    if (url.pathname === '/api/claude/sessions') {
      const list = (await listSessions(dir)).map(({file, ...s}) => ({...s, active: Date.now() - s.mtime < 5 * 60_000}));
      res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-cache'}).end(JSON.stringify(list));
      return true;
    }
    if (url.pathname === '/api/claude/live') {
      const sel = url.searchParams.get('session') ?? '';
      if (!SELECTOR.test(sel)) { res.writeHead(400, {'content-type': 'text/plain'}).end('bad session'); return true; }
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive'});
      const send = (event: string, data: unknown) => {
        if (res.writableLength > MAX_BUFFER) { res.end(); return; }
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      let unsubscribe: (() => void) | null = null, closed = false;
      req.on('close', () => { closed = true; clearInterval(ping); unsubscribe?.(); });
      const off = await registry.get(sel).subscribe(send);
      if (closed) off(); else unsubscribe = off;
      return true;
    }
    return false;
  };
}
