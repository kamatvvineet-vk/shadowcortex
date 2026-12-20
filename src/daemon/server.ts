// Local HTTP server for the viewer. Binds to loopback only; it never listens on an external interface.
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {readFile, stat} from 'node:fs/promises';
import {extname, join, normalize, sep} from 'node:path';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

/** Returns true if it handled the request. */
export type Route = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
export interface ServerOptions { root: string; host?: string; port?: number; routes?: Route[] }

export function startServer({root, host = '127.0.0.1', port = 4777, routes = []}: ServerOptions): Promise<Server> {
  const base = normalize(root + sep);
  const server = createServer(async (req, res) => {
    // DNS rebinding guard: a hostile site can point its own name at 127.0.0.1, which makes its pages same-origin with
    // this server. Their requests still carry the hostile name in Host, so only our own loopback names are served.
    const p = (server.address() as {port?: number} | null)?.port;
    if (!new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]).has((req.headers.host ?? '').toLowerCase())) {
      res.writeHead(403, {'content-type': 'text/plain'}).end('unexpected Host header');
      return;
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/') { res.writeHead(302, {location: '/web/'}); res.end(); return; }
      for (const r of routes) if (await r(req, res, url)) return;
      let file = normalize(join(base, decodeURIComponent(url.pathname)));
      if (!file.startsWith(base)) { res.writeHead(403).end(); return; } // no path traversal
      if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
      const body = await readFile(file);
      res.writeHead(200, {'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache'});
      res.end(body);
    } catch {
      res.writeHead(404, {'content-type': 'text/plain'}).end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
