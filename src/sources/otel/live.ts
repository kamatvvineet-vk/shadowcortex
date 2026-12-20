// Live OpenTelemetry stream: spans come in over OTLP, complete traces are converted, and viewers get the same
// snapshot/append Server-Sent Events protocol as the Claude Code source. With a store, completed runs (scrubbed
// spans only) are also written to disk and reloaded on start, so history survives restarts.
import {OtelConverter, TraceBuffer, type OtelOptions} from './convert.ts';
import {buildRunsReport, summarizeRun, type Outlier, type RunSummary, type RunsReport} from './runs.ts';
import type {OtelStore} from './store.ts';
import type {Span} from './otlp.ts';
import type {Trace} from '../../core/index.ts';

export type Send = (event: 'snapshot' | 'append', data: unknown) => void;
const TICK_MS = 250, MAX_RUNS = 20_000, KEEP_SPANS = 200; // runs whose spans stay in memory so one can be opened alone

export class OtelLive {
  private conv: OtelConverter;
  private convOpts: OtelOptions;
  private recent = new Map<string, Span[]>(); // traceId -> scrubbed spans, oldest first
  private buf: TraceBuffer;
  private clients = new Set<Send>();
  private timer: NodeJS.Timeout;
  private runs: RunSummary[] = [];
  private report: RunsReport | null = null;
  private store?: OtelStore;
  private onRun?: (run: RunSummary, flags: Outlier['flags']) => void;
  readonly ready: Promise<void>;
  received = 0; restored = 0;

  /** onRun: called for each newly received run (not for restored history) with the flags it earned, if any. */
  constructor(opts: OtelOptions & {idleMs?: number; store?: OtelStore; onRun?: (run: RunSummary, flags: Outlier['flags']) => void} = {}) {
    this.onRun = opts.onRun;
    this.convOpts = {maxGap: opts.maxGap};
    this.conv = new OtelConverter(opts);
    this.buf = new TraceBuffer(opts.idleMs);
    this.store = opts.store;
    this.ready = this.restore();
    this.timer = setInterval(() => this.flush(), TICK_MS);
    this.timer.unref();
  }

  /** Reload stored runs (oldest first) before serving anything. A broken store just means no history. */
  private async restore() {
    if (!this.store) return;
    try {
      const traces = await this.store.load();
      traces.sort((a, b) => Math.min(...a.map(s => s.start)) - Math.min(...b.map(s => s.start)));
      for (const spans of traces) this.accept(spans, false);
      this.restored = traces.length;
      this.conv.drain(); // history is part of the first snapshot, not an append
    } catch (e) { console.warn(`[otel] could not load stored runs: ${(e as Error).message}`); }
  }

  ingest(spans: Span[]) { this.received += spans.length; this.buf.add(spans); }

  private accept(spans: Span[], save: boolean) {
    try { this.conv.pushTrace(spans); } catch (e) { console.warn(`[otel] skipped a trace: ${(e as Error).message}`); return; } // fail-open
    const run = summarizeRun(spans);
    if (run) { this.recent.delete(run.id); this.recent.set(run.id, spans); if (this.recent.size > KEEP_SPANS) this.recent.delete(this.recent.keys().next().value!); }
    if (run) { this.runs.push(run); if (this.runs.length > MAX_RUNS) this.runs.shift(); this.report = null; }
    if (save && run) void this.store?.save(spans); // traces with no agents (e.g. bare SDK spans) are not kept
    if (save && run && this.onRun) {
      const flags = (this.report = buildRunsReport(this.runs)).outliers.find(o => o.id === run.id)?.flags ?? [];
      try { this.onRun(run, flags); } catch { /* a listener never breaks ingestion */ }
    }
  }

  /** Convert traces that are ready and push the new agents/events to viewers. */
  flush(now = Date.now()) {
    const ready = this.buf.ready(now);
    if (!ready.length) return;
    for (const spans of ready) this.accept(spans, true);
    const d = this.conv.drain();
    if (d.agents.length || d.events.length) for (const send of this.clients) send('append', d);
  }

  async subscribe(send: Send): Promise<() => void> {
    await this.ready;
    this.flush();
    const d = this.conv.drain(); // anything converted but not yet broadcast goes to existing viewers first
    if (d.agents.length || d.events.length) for (const c of this.clients) c('append', d);
    send('snapshot', this.conv.snapshot());
    this.clients.add(send);
    return () => { this.clients.delete(send); };
  }
  /** One received run on its own (only the latest KEEP_SPANS runs are kept), or null. Does not touch the live stream. */
  runTrace(id: string): Trace | null {
    const spans = this.recent.get(id); if (!spans) return null;
    try { const c = new OtelConverter(this.convOpts); c.pushTrace(spans); return c.snapshot(); } catch { return null; }
  }
  async runsReport(): Promise<RunsReport> { await this.ready; return this.report ??= buildRunsReport(this.runs); }
  status() {
    return {received: this.received, traces: this.conv.traces, spans: this.conv.spans, pending: this.buf.pending, late: this.buf.late,
      viewers: this.clients.size, runs: this.runs.length, restored: this.restored, stored: this.store ? this.store.dir : null, storeErrors: this.store?.failed ?? 0};
  }
  stop() { clearInterval(this.timer); }
}
