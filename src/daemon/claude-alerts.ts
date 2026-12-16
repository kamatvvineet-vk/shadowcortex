// Alerts for Claude Code sessions: follows every recently active session through the same live feed the viewer
// uses, re-runs the detectors every 30 s when something changed, and alerts on anomalies that appear after start-up
// (retry loops, message storms, runaway spawning). "Stalled" is left out: an idle session would trigger it.
import {analyze, type AgentId, type Trace} from '../core/index.ts';
import type {LiveRegistry} from '../sources/claude-code/live.ts';
import type {Alerter} from './alerts.ts';

const CHECK_MS = 30_000;
type Append = Pick<Trace, 'agents' | 'events' | 'endT' | 'groups' | 'timeMap'>;

export class ClaudeAlerts {
  private trace: Trace | null = null;
  private dirty = false;
  private known = new Set<string>();
  private timer: NodeJS.Timeout;
  private off: (() => void) | null = null;
  readonly types: Set<string>;
  private readonly alerter: Alerter;
  private readonly viewerUrl: string;

  constructor(registry: LiveRegistry, alerter: Alerter, viewerUrl: string, types = ['seizure', 'runaway']) {
    this.alerter = alerter; this.viewerUrl = viewerUrl;
    this.types = new Set(types);
    void registry.get('recent').subscribe((event, data) => {
      if (event === 'snapshot') { this.trace = data as Trace; this.check(true); return; }
      if (!this.trace) return;
      const d = data as Append;
      this.trace.agents.push(...d.agents); this.trace.events.push(...d.events);
      this.trace.events.sort((a, b) => a.t - b.t);
      this.trace.endT = d.endT; this.trace.groups = d.groups; this.trace.timeMap = d.timeMap; this.dirty = true;
    }).then(off => { this.off = off; });
    this.timer = setInterval(() => { if (this.dirty) this.check(false); }, CHECK_MS);
    this.timer.unref();
  }

  /** baseline = record what is already there without alerting. */
  check(baseline: boolean) {
    if (!this.trace) return;
    this.dirty = false;
    let anomalies;
    try { anomalies = analyze(this.trace).anomalies; } catch { return; } // fail-open
    for (const a of anomalies) {
      if (!this.types.has(a.type)) continue;
      const name = (id: AgentId) => this.trace!.agents[id]?.name ?? 'agent';
      const key = `claude|${a.type}|${name(a.focus)}|${a.text}|${Math.round(a.t)}`; // same text can recur: the time tells loops apart
      if (this.known.has(key)) continue;
      this.known.add(key);
      if (baseline) continue;
      this.alerter.notify({key, source: 'claude', kind: a.type, title: a.text.includes('retried') ? 'retry loop' : a.type,
        text: a.text, url: `${this.viewerUrl}?session=recent`});
    }
  }
  stop() { clearInterval(this.timer); this.off?.(); }
}
