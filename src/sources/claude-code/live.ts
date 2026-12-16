// A live view of one session (or of all recently active sessions): loads what exists, then polls for appended
// records and broadcasts the new agents/events to subscribers. Shared by all viewers watching the same thing.
import {ClaudeCodeConverter, type CCRecord, type ConvertOptions, type RecordSource} from './convert.ts';
import {FileCursor, listSessions, subagentFiles, type SessionInfo} from './files.ts';

export type Send = (event: 'snapshot' | 'append', data: unknown) => void;
const RECENT_MS = 24 * 3600_000, RECENT_MAX = 20, POLL_MS = 1000, RESCAN_MS = 5000;

export class LiveSession {
  private conv: ClaudeCodeConverter;
  private cursors = new Map<string, FileCursor>();
  private clients = new Set<Send>();
  private timer: NodeJS.Timeout | null = null;
  private lastRescan = 0;
  private ready: Promise<void>;
  private busy = false;
  idleSince = Date.now();

  /** selector: a session id, or 'recent' for every session active in the last 24 h. */
  readonly selector: string; readonly dir: string;
  constructor(selector: string, dir: string, opts: ConvertOptions = {}) {
    this.selector = selector; this.dir = dir;
    this.conv = new ClaudeCodeConverter(opts);
    this.ready = this.poll(true);
    this.timer = setInterval(() => { void this.poll(false); }, POLL_MS);
  }

  private async sessions(): Promise<SessionInfo[]> {
    const all = await listSessions(this.dir);
    if (this.selector === 'recent') return all.filter(s => Date.now() - s.mtime < RECENT_MS).slice(0, RECENT_MAX);
    return all.filter(s => s.id === this.selector);
  }

  /** Discover files (main + subagent logs), read anything new, feed it to the converter in time order. */
  private async poll(initial: boolean) {
    if (this.busy) return; this.busy = true;
    try {
      if (initial || Date.now() - this.lastRescan > RESCAN_MS) {
        this.lastRescan = Date.now();
        for (const s of await this.sessions()) {
          if (!this.cursors.has(s.file)) this.cursors.set(s.file, new FileCursor(s.file, {sessionId: s.id}));
          for (const sub of await subagentFiles(s))
            if (!this.cursors.has(sub.file)) this.cursors.set(sub.file, new FileCursor(sub.file, {sessionId: s.id, agentKey: sub.agentKey, toolUseId: sub.toolUseId}));
        }
      }
      const batch: {rec: CCRecord; src: RecordSource}[] = [];
      for (const c of this.cursors.values()) for (const rec of await c.readNew()) batch.push({rec, src: c.src});
      if (!batch.length) return;
      batch.sort((x, y) => (Date.parse(x.rec.timestamp ?? '') || 0) - (Date.parse(y.rec.timestamp ?? '') || 0));
      for (const {rec, src} of batch) this.conv.push(rec, src);
      if (!initial) this.broadcast();
    } catch (e) {
      console.warn(`[claude-code] poll failed (will retry): ${(e as Error).message}`); // fail-open
    } finally { this.busy = false; }
  }

  private broadcast() {
    const d = this.conv.drain();
    if (!d.agents.length && !d.events.length) return;
    for (const send of this.clients) send('append', d);
  }

  async subscribe(send: Send): Promise<() => void> {
    await this.ready;
    this.broadcast(); // flush pending changes to existing clients so the new snapshot and later appends don't overlap
    send('snapshot', {...this.conv.snapshot(), skipped: this.conv.skipped});
    this.clients.add(send);
    return () => { this.clients.delete(send); if (!this.clients.size) this.idleSince = Date.now(); };
  }
  get watchers() { return this.clients.size; }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

/** One LiveSession per selector; stopped a minute after its last viewer leaves. */
export class LiveRegistry {
  private live = new Map<string, LiveSession>();
  private sweeper: NodeJS.Timeout;
  readonly dir: string; readonly opts: ConvertOptions;
  constructor(dir: string, opts: ConvertOptions = {}) {
    this.dir = dir; this.opts = opts;
    this.sweeper = setInterval(() => {
      for (const [k, s] of this.live) if (!s.watchers && Date.now() - s.idleSince > 60_000) { s.stop(); this.live.delete(k); }
    }, 15_000);
    this.sweeper.unref();
  }
  get(selector: string): LiveSession {
    let s = this.live.get(selector);
    if (!s) this.live.set(selector, s = new LiveSession(selector, this.dir, this.opts));
    return s;
  }
}
