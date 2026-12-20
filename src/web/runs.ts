// Renders /api/otel/runs: totals, flagged runs, routes, per-agent cost and recent runs.
import type {RunsReport, Flag} from '../sources/otel/runs.ts';
import {$, esc} from './util.ts';
import {renderSuggestions} from './suggestions.ts';

const num = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const secs = (ms: number) => ms >= 60_000 ? (ms / 60_000).toFixed(1) + ' min' : (ms / 1000).toFixed(1) + ' s';
const pct = (x: number) => (100 * x).toFixed(0) + '%';
const date = (t: number) => new Date(t).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit'});
const bar = (v: number, max: number) => `<div class="bar"><i style="width:${max ? Math.max(1, 100 * v / max) : 0}%"></i></div>`;
const steps = (path: string[], hub: string | null) => `<div class="steps">${path.map(s => `<span class="step">${esc(s)}</span>`).join('<span class="arrow">→</span>') || '<span class="muted">(no steps)</span>'}${hub ? `<span class="muted">&nbsp;via ${esc(hub)}</span>` : ''}</div>`;
const open = (id: string) => `<a href="./?session=${encodeURIComponent('otel:' + id)}" title="Replay this run on its own">Open</a>`;
const FLAG: Record<Flag, string> = {cost: 'costly', slow: 'slow', 'rare-route': 'unusual route', error: 'error', 'retry-loop': 'retry loop', revisits: 'revisits'};

function table<T>(rows: T[], cols: [string, (r: T) => string, ('n' | 'w' | '')?][], tip?: (r: T) => string): string {
  if (!rows.length) return '<div class="empty">Nothing yet.</div>';
  return `<div class="wrap"><table class="tbl"><thead><tr>${cols.map(([h, , c]) => `<th class="${c ?? ''}">${esc(h)}</th>`).join('')}</tr></thead><tbody>${
    rows.map(r => `<tr${tip ? ` title="${esc(tip(r))}"` : ''}>${cols.map(([, f, c]) => `<td class="${c ?? ''}">${f(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function render(r: RunsReport) {
  const t = r.totals, tok = t.tokensIn + t.tokensOut;
  $('#meta').textContent = t.runs ? `${t.runs} run${t.runs === 1 ? '' : 's'} from ${t.services} app${t.services === 1 ? '' : 's'} · generated ${date(r.generated)}`
    : 'No runs yet. Point an instrumented agent app at http://127.0.0.1:4777/v1/traces, or run npm run otel-demo.';
  const tile = (v: string, k: string, d = '') => `<div class="tile"><div class="v">${esc(v)}</div><div class="k">${esc(k)}</div>${d ? `<div class="d">${esc(d)}</div>` : ''}</div>`;
  $('#tiles').innerHTML = [
    tile(String(t.runs), 'runs', `${r.routes.length} distinct route${r.routes.length === 1 ? '' : 's'}`),
    tile(num(tok), 'tokens', t.runs ? `${num(tok / t.runs)} per run` : ''),
    tile(String(t.llmCalls), 'model calls'),
    tile(String(t.toolCalls), 'tool calls', t.toolCalls ? `${pct(t.toolErrors / t.toolCalls)} failed` : ''),
    tile(String(t.errorRuns), 'runs with errors'),
    tile(String(r.outliers.length), 'runs that stand out'),
  ].join('');

  // the biggest structural cost worth calling out: how much a hub (supervisor/router) spends just routing
  // hubs are per app: a "supervisor" that routes in one app may be an ordinary parent agent in another
  const hubs = new Set(r.routes.filter(x => x.hub).map(x => x.service + '|' + x.hub));
  const isHub = (a: {service: string; name: string}) => hubs.has(a.service + '|' + a.name);
  const lines: string[] = [];
  for (const svc of new Set(r.agents.filter(isHub).map(a => a.service))) {
    const mine = r.agents.filter(a => a.service === svc), all = mine.reduce((s, a) => s + a.tokens, 0), hub = mine.filter(isHub);
    const ht = hub.reduce((s, a) => s + a.tokens, 0);
    if (all && ht) lines.push(`In ${svc}, ${hub.map(a => a.name).join(', ')} used ${pct(ht / all)} of the app's tokens deciding who acts next.`);
  }
  if (lines.length) {
    const el = $('#insight'); el.hidden = false;
    el.textContent = lines.join(' ') + ' Each routing call re-reads the whole conversation; a shorter routing prompt or summarised history would cut this.';
  }

  $('#outliers').innerHTML = r.outliers.length ? table(r.outliers.slice(0, 30), [
    ['When', o => date(o.start)], ['Route', o => `<span class="muted">${esc(o.routeKey)}</span>`],
    ['Why', o => o.flags.map(f => `<span class="tag" title="${esc(f.detail)}">${esc(FLAG[f.flag])}</span>`).join(' ')],
    ['Tokens', o => num(o.tokens), 'n'], ['Duration', o => secs(o.durationMs), 'n'], ['', o => open(o.id)],
  ], o => o.flags.map(f => f.detail).join('\n')) : '<div class="empty">None. Runs look consistent with each other.</div>';

  const rMax = Math.max(1, ...r.routes.map(x => x.runs));
  $('#routes').innerHTML = table(r.routes, [
    ['Route', x => steps(x.path, x.hub) + (r.totals.services > 1 ? `<div class="muted">${esc(x.service)}</div>` : '')],
    ['Runs', x => String(x.runs), 'n'], ['', x => bar(x.runs, rMax), 'w'], ['Share', x => pct(x.share), 'n'],
    ['Median tokens', x => num(x.tokens.median), 'n'], ['Median time', x => secs(x.durationMs.median), 'n'],
    ['Errors', x => x.errorRate ? `<span class="${x.errorRate >= 0.1 ? 'err-crit' : 'err-warn'}">${pct(x.errorRate)}</span>` : '<span class="muted">–</span>', 'n'],
  ]);

  const aMax = Math.max(1, ...r.agents.map(a => a.tokens));
  $('#agents').innerHTML = table(r.agents, [
    ['Agent', a => `${esc(a.name)}${isHub(a) ? ' <span class="muted">(hub)</span>' : ''}${r.totals.services > 1 ? `<div class="muted">${esc(a.service)}</div>` : ''}`],
    ['Runs', a => String(a.runs), 'n'], ['Visits', a => String(a.visits), 'n'],
    ['Tokens', a => num(a.tokens), 'n'], ['', a => bar(a.tokens, aMax), 'w'], ['Share', a => tok ? pct(a.tokens / tok) : '–', 'n'],
    ['Model calls', a => String(a.llmCalls), 'n'], ['Tool calls', a => String(a.toolCalls), 'n'],
    ['Failed', a => a.toolErrors ? `<span class="err-warn">${a.toolErrors}</span>` : '<span class="muted">–</span>', 'n'],
  ]);

  const flagged = new Map(r.outliers.map(o => [o.id, o]));
  $('#runs').innerHTML = table(r.runs.slice(0, 50), [
    ['When', x => date(x.start)], ['Route', x => steps(x.path, x.hub)],
    ['Tokens', x => num(x.tokensIn + x.tokensOut), 'n'], ['Time', x => secs(x.durationMs), 'n'],
    ['Calls', x => `${x.llmCalls} model · ${x.toolCalls} tool`, 'n'],
    ['', x => flagged.get(x.id)?.flags.map(f => `<span class="tag" title="${esc(f.detail)}">${esc(FLAG[f.flag])}</span>`).join(' ') ?? ''],
    ['', x => open(x.id)],
  ]);
}

void renderSuggestions($('#suggestions'), 'otel');
type AlertList = {status: {channels: string[]; dropped: number; failed: number}; alerts: {source: string; title: string; text: string; url: string; at: number}[]};
fetch('/api/alerts').then(r => r.ok ? r.json() as Promise<AlertList> : null).then(a => {
  const el = $('#alerts');
  if (!a || !a.status.channels.length) { el.innerHTML = '<div class="empty">Alerts are off. Start the server with <code>--alerts</code> (macOS notifications) and/or <code>--alert-webhook &lt;url&gt;</code>.</div>'; return; }
  const note = `<p class="hint">Sent to ${esc(a.status.channels.join(' + '))}${a.status.dropped ? ` · ${a.status.dropped} held back by the rate limit` : ''}${a.status.failed ? ` · ${a.status.failed} failed to send` : ''}.</p>`;
  el.innerHTML = note + (a.alerts.length ? table(a.alerts.slice(0, 20), [
    ['When', x => date(x.at)], ['Source', x => x.source === 'otel' ? 'agent run' : 'Claude Code'], ['Alert', x => `<b>${esc(x.title)}</b> <span class="muted">${esc(x.text)}</span>`],
    ['', x => `<a href="${esc(x.url)}">open</a>`],
  ]) : '<div class="empty">No alerts yet.</div>');
}).catch(() => { /* alerts are optional */ });

fetch('/api/otel/runs').then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<RunsReport>; })
  .then(render)
  .catch(e => { $('#meta').textContent = `Could not load runs: ${(e as Error).message}. Is the shadowcortex server running?`; });
