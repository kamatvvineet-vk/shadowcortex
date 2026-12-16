// Keeps received OpenTelemetry runs across restarts: each completed trace is appended as one JSON line to
// <dir>/<YYYY-MM-DD>.jsonl. What is stored is the already-scrubbed spans (no prompts, completions or tool arguments;
// see otlp.scrub), so the converter can be improved later and old runs re-converted.
// Files are owner-only, outside any repository by default, and pruned by age and total size.
import {appendFile, mkdir, readdir, readFile, stat, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {scrub, type Span} from './otlp.ts';

export const defaultOtelDir = () => join(homedir(), '.agent-shadow', 'otel');
export interface StoreOptions { dir?: string; retentionDays?: number; maxBytes?: number }

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export class OtelStore {
  readonly dir: string; readonly retentionDays: number; readonly maxBytes: number;
  private ready: Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  failed = 0;

  constructor(opts: StoreOptions = {}) {
    this.dir = opts.dir ?? defaultOtelDir();
    this.retentionDays = opts.retentionDays ?? 14;
    this.maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;
    this.ready = mkdir(this.dir, {recursive: true, mode: 0o700}).then(() => undefined);
  }

  /** Append one completed trace. Writes are serialised; a failure is counted, never thrown (fail-open). */
  save(spans: Span[]): Promise<void> {
    if (!spans.length) return this.queue;
    const when = Math.min(...spans.map(s => s.start).filter(Number.isFinite));
    const line = JSON.stringify({v: 1, spans}) + '\n';
    this.queue = this.queue.then(async () => {
      try { await this.ready; await appendFile(join(this.dir, day(Number.isFinite(when) ? when : Date.now()) + '.jsonl'), line, {mode: 0o600}); }
      catch { this.failed++; }
    });
    return this.queue;
  }

  /** Every stored trace within the retention window, oldest file first. Bad lines are skipped. */
  async load({prune = true} = {}): Promise<Span[][]> {
    await this.ready; if (prune) await this.prune();
    const out: Span[][] = [];
    for (const f of (await readdir(this.dir)).filter(f => FILE.test(f)).sort()) {
      for (const line of (await readFile(join(this.dir, f), 'utf8').catch(() => '')).split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as {spans?: Span[]};
          // re-apply the current allow-list: runs stored by an older version may carry attributes since dropped
          if (Array.isArray(r.spans) && r.spans.length) out.push(r.spans.map(sp => ({...sp, attrs: scrub({...sp.attrs})})));
        } catch { /* partial line */ }
      }
    }
    return out;
  }

  /** Delete day files older than the retention window, then the oldest ones while over the size cap. */
  async prune(now = Date.now()): Promise<void> {
    const files = (await readdir(this.dir).catch(() => [] as string[])).filter(f => FILE.test(f)).sort();
    const cutoff = day(now - this.retentionDays * 86_400_000);
    let kept: {f: string; size: number}[] = [];
    for (const f of files) {
      if (f.slice(0, 10) < cutoff) { await unlink(join(this.dir, f)).catch(() => {}); continue; }
      kept.push({f, size: (await stat(join(this.dir, f)).catch(() => ({size: 0}))).size});
    }
    let total = kept.reduce((s, x) => s + x.size, 0);
    while (total > this.maxBytes && kept.length > 1) { const x = kept.shift()!; total -= x.size; await unlink(join(this.dir, x.f)).catch(() => {}); }
    kept = [];
  }
  flush() { return this.queue; }
}
