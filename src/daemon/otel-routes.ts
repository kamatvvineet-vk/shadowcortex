// HTTP API for the OpenTelemetry source.
//   POST /v1/traces          -> OTLP/HTTP trace export (protobuf or JSON, optionally gzip). Point an exporter at
//                               OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<port>
//   GET  /api/otel/live      -> Server-Sent Events: one 'snapshot', then 'append' batches
//   GET  /api/otel/status    -> counters (spans received, traces converted, pending, late, runs, store)
//   GET  /api/otel/run?id=<traceId> -> one received run as a Trace (404 if unknown or no longer kept)
//   GET  /api/otel/runs      -> run-level report: routes, per-agent cost, runs that stand out
// Requests from web pages (anything with an Origin header from another site) are refused, so a page open in your
// browser cannot inject spans. Real exporters don't send Origin.
import {gunzipSync, inflateSync} from 'node:zlib';
import type {IncomingMessage} from 'node:http';
import type {Route} from './server.ts';
import {OtelLive} from '../sources/otel/live.ts';
import {decodeJson, decodeProtobuf} from '../sources/otel/otlp.ts';

const MAX_BODY = 16 * 1024 * 1024, MAX_BUFFER = 8 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []; let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > MAX_BODY) { reject(new Error('body too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

export function otelRoutes(live: OtelLive, port: number): Route {
  const ownOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  return async (req, res, url) => {
    if (url.pathname === '/v1/traces') {
      if (req.method !== 'POST') { res.writeHead(405, {allow: 'POST'}).end(); return true; }
      const origin = req.headers.origin;
      if (origin && !ownOrigins.has(origin)) { res.writeHead(403, {'content-type': 'text/plain'}).end('cross-origin requests are not accepted'); return true; }
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim();
      const proto = type === 'application/x-protobuf' || type === 'application/protobuf';
      try {
        let body = await readBody(req);
        const enc = String(req.headers['content-encoding'] ?? '').toLowerCase();
        if (enc === 'gzip') body = gunzipSync(body, {maxOutputLength: MAX_BODY * 4});
        else if (enc === 'deflate') body = inflateSync(body, {maxOutputLength: MAX_BODY * 4});
        const spans = proto ? decodeProtobuf(body) : decodeJson(JSON.parse(body.toString('utf8') || '{}'));
        live.ingest(spans);
        if (proto) res.writeHead(200, {'content-type': 'application/x-protobuf'}).end(); // empty ExportTraceServiceResponse
        else res.writeHead(200, {'content-type': 'application/json'}).end('{}');
      } catch (e) {
        res.writeHead(400, {'content-type': 'text/plain'}).end(`could not decode OTLP payload: ${(e as Error).message}`);
      }
      return true;
    }
    if (url.pathname === '/api/otel/run') {
      await live.ready;
      const trace = live.runTrace(url.searchParams.get('id') ?? '');
      if (!trace) res.writeHead(404, {'content-type': 'text/plain'}).end('unknown run');
      else res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(trace));
      return true;
    }
    if (url.pathname === '/api/otel/runs') {
      res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(await live.runsReport()));
      return true;
    }
    if (url.pathname === '/api/otel/status') {
      res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(live.status()));
      return true;
    }
    if (url.pathname === '/api/otel/live') {
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive'});
      const send = (event: string, data: unknown) => {
        if (res.writableLength > MAX_BUFFER) { res.end(); return; }
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      let off: (() => void) | null = null, closed = false;
      req.on('close', () => { closed = true; clearInterval(ping); off?.(); });
      const unsubscribe = await live.subscribe(send);
      if (closed) unsubscribe(); else off = unsubscribe;
      return true;
    }
    return false;
  };
}
