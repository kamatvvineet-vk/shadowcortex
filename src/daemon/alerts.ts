// Alerts: tell someone when a run or session needs a look, instead of waiting for them to open the viewer.
// Channels: a macOS notification, a webhook (JSON with a top-level "text", so Slack/Discord-style incoming
// webhooks work as-is), and an in-memory list served at /api/alerts. Everything is opt-in, fail-open (a channel that
// errors is counted and skipped), de-duplicated by key, and rate limited.
// An alert holds names and counts only (app, agent, tool, route), never prompts or content. A webhook sends that off
// this machine, which is why it is only used when configured explicitly.
import {execFile} from 'node:child_process';
import type {Route} from './server.ts';

export interface Alert { key: string; source: 'otel' | 'claude'; kind: string; title: string; text: string; url: string; at: number }
export interface AlertOptions {
  desktop?: boolean;
  webhook?: string;
  /** At most this many alerts per minute across all channels; the rest are counted as dropped. */
  perMinute?: number;
  /** For tests: replace the real channels. */
  sinks?: ((a: Alert) => void | Promise<void>)[];
}

/** AppleScript string literal (the text is ours, but names come from traces: quote properly). */
export const appleString = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ') + '"';

export class Alerter {
  private seen = new Set<string>();
  private times: number[] = [];
  private list: Alert[] = [];
  private sinks: ((a: Alert) => void | Promise<void>)[];
  readonly perMinute: number;
  readonly channels: string[] = [];
  dropped = 0; failed = 0;

  constructor(opts: AlertOptions = {}) {
    this.perMinute = opts.perMinute ?? 6;
    this.sinks = opts.sinks ?? [];
    if (!opts.sinks && opts.desktop && process.platform === 'darwin') {
      this.channels.push('macOS notifications');
      this.sinks.push(a => new Promise<void>((resolve, reject) => execFile('osascript',
        ['-e', `display notification ${appleString(a.text)} with title ${appleString('agent-shadow: ' + a.title)}`],
        {timeout: 5000}, err => err ? reject(err) : resolve())));
    }
    if (!opts.sinks && opts.webhook) {
      const url = opts.webhook;
      this.channels.push('webhook ' + new URL(url).host);
      this.sinks.push(async a => {
        const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({text: `*${a.title}*: ${a.text}\n${a.url}`, title: a.title, detail: a.text, url: a.url, source: a.source, kind: a.kind, at: new Date(a.at).toISOString()})});
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      });
    }
  }
  get enabled() { return this.sinks.length > 0; }

  /** Returns true if the alert was sent (new key, under the rate limit). */
  notify(a: Omit<Alert, 'at'>, now = Date.now()): boolean {
    if (this.seen.has(a.key)) return false;
    this.seen.add(a.key);
    if (this.seen.size > 10_000) this.seen.delete(this.seen.values().next().value!);
    this.times = this.times.filter(t => now - t < 60_000);
    if (this.times.length >= this.perMinute) { this.dropped++; return false; }
    this.times.push(now);
    const alert: Alert = {...a, at: now};
    this.list.unshift(alert); if (this.list.length > 100) this.list.pop();
    for (const sink of this.sinks) Promise.resolve().then(() => sink(alert)).catch(() => { this.failed++; });
    return true;
  }
  recent(): Alert[] { return this.list.slice(); }
  status() { return {channels: this.channels, sent: this.list.length, dropped: this.dropped, failed: this.failed, perMinute: this.perMinute}; }
}

/** GET /api/alerts -> {status, alerts} (most recent first). */
export function alertRoutes(alerter: Alerter): Route {
  return (_req, res, url) => {
    if (url.pathname !== '/api/alerts') return false;
    res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify({status: alerter.status(), alerts: alerter.recent()}));
    return true;
  };
}
