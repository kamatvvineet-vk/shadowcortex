// Renders /api/claude/report: tiles for the totals, tables with single-series bars for everything else.
import type {Report, Tokens} from '../sources/claude-code/report.ts';
import {$, esc} from './util.ts';
import {renderSuggestions} from './suggestions.ts';

const num = (n: number) => n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const hours = (ms: number) => ms >= 3.6e6 ? (ms / 3.6e6).toFixed(1) + ' h' : Math.round(ms / 6e4) + ' min';
const date = (t: number) => new Date(t).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const total = (t: Tokens) => t.input + t.output + t.cacheRead + t.cacheWrite;
const bar = (v: number, max: number) => `<div class="bar"><i style="width:${max ? Math.max(1, 100 * v / max) : 0}%"></i></div>`;
const empty = (msg: string) => `<div class="empty">${esc(msg)}</div>`;

/** A table: columns are [header, cell renderer, numeric?]. `tip` gives each row a hover tooltip. */
function table<T>(rows: T[], cols: [string, (r: T) => string, ('n' | 'w' | '')?][], tip?: (r: T) => string): string {
  if (!rows.length) return empty('Nothing yet.');
  const head = cols.map(([h, , c]) => `<th class="${c ?? ''}">${esc(h)}</th>`).join('');
  const body = rows.map(r => `<tr${tip ? ` title="${esc(tip(r))}"` : ''}>${cols.map(([, f, c]) => `<td class="${c ?? ''}">${f(r)}</td>`).join('')}</tr>`).join('');
  return `<div class="wrap"><table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function render(r: Report) {
  const t = r.totals, calls = r.tools.reduce((s, x) => s + x.calls, 0), errs = r.tools.reduce((s, x) => s + x.errors, 0);
  $('#meta').textContent = `${t.sessions} session${t.sessions === 1 ? '' : 's'} across ${t.projects} project${t.projects === 1 ? '' : 's'} · generated ${date(r.generated)}`;
  const tile = (v: string, k: string, d = '') => `<div class="tile"><div class="v">${esc(v)}</div><div class="k">${esc(k)}</div>${d ? `<div class="d">${esc(d)}</div>` : ''}</div>`;
  $('#tiles').innerHTML = [
    tile(hours(t.activeMs), 'active time', 'gaps over 5 min count as idle'),
    tile(String(t.prompts), 'prompts', `${t.turns} turns used tools`),
    tile(num(t.tokens.output), 'output tokens'),
    tile(num(t.tokens.cacheRead), 'cache-read tokens', `${(100 * t.tokens.cacheRead / Math.max(1, total(t.tokens))).toFixed(0)}% of all tokens`),
    tile(num(calls), 'tool calls', `${(100 * errs / Math.max(1, calls)).toFixed(1)}% failed`),
    tile(String(r.loops.length), 'retry loops'),
  ].join('');

  const hMax = Math.max(1, ...r.habits.map(h => h.count));
  $('#habits').innerHTML = table(r.habits.slice(0, 12), [
    ['Sequence', h => `<div class="steps">${h.steps.map(s => `<span class="step">${esc(s)}</span>`).join('<span class="arrow">→</span>')}${h.cycle ? '<span class="loop">↻ loop</span>' : ''}${h.count >= 20 && h.turns >= 10 ? '<span class="tag">automate?</span>' : ''}</div>`],
    ['Times', h => String(h.count), 'n'], ['', h => bar(h.count, hMax), 'w'],
    ['Turns', h => String(h.turns), 'n'], ['Sessions', h => String(h.sessions), 'n'],
  ], h => `${h.count} times in ${h.turns} turns · projects: ${h.projects.join(', ')}`);

  const proj = new Map<string, {sessions: number; activeMs: number; prompts: number; tokens: number; out: number; calls: number}>();
  for (const s of r.sessions) {
    const p = proj.get(s.project) ?? {sessions: 0, activeMs: 0, prompts: 0, tokens: 0, out: 0, calls: 0};
    p.sessions++; p.activeMs += s.activeMs; p.prompts += s.prompts; p.tokens += total(s.tokens); p.out += s.tokens.output;
    p.calls += Object.values(s.tools).reduce((a, x) => a + x.calls, 0); proj.set(s.project, p);
  }
  const projRows = [...proj].sort((a, b) => b[1].tokens - a[1].tokens), pMax = Math.max(1, ...projRows.map(([, p]) => p.tokens));
  $('#projects').innerHTML = table(projRows, [
    ['Project', ([n]) => esc(n)], ['Active', ([, p]) => hours(p.activeMs), 'n'], ['Prompts', ([, p]) => String(p.prompts), 'n'],
    ['All tokens', ([, p]) => num(p.tokens), 'n'], ['', ([, p]) => bar(p.tokens, pMax), 'w'],
  ], ([n, p]) => `${n}: ${p.sessions} session(s), ${num(p.out)} output tokens, ${p.calls} tool calls`);

  const models = new Map<string, Tokens>();
  for (const s of r.sessions) for (const [m, k] of Object.entries(s.models)) {
    const x = models.get(m) ?? {input: 0, output: 0, cacheRead: 0, cacheWrite: 0};
    x.input += k.input; x.output += k.output; x.cacheRead += k.cacheRead; x.cacheWrite += k.cacheWrite; models.set(m, x);
  }
  $('#models').innerHTML = table([...models].filter(([, k]) => total(k) > 0).sort((a, b) => b[1].output - a[1].output), [
    ['Model', ([m]) => `<span class="path">${esc(m)}</span>`], ['Output', ([, k]) => num(k.output), 'n'], ['Input', ([, k]) => num(k.input), 'n'],
    ['Cache read', ([, k]) => num(k.cacheRead), 'n'], ['Cache write', ([, k]) => num(k.cacheWrite), 'n'],
  ]);

  const tMax = Math.max(1, ...r.tools.map(x => x.calls));
  $('#tools').innerHTML = table(r.tools.slice(0, 15), [
    ['Tool', x => esc(x.name)], ['Calls', x => String(x.calls), 'n'], ['', x => bar(x.calls, tMax), 'w'],
    ['Failed', x => { if (!x.errors) return '<span class="muted">–</span>'; const p = 100 * x.errors / x.calls; return `<span class="${p >= 10 ? 'err-crit' : p >= 3 ? 'err-warn' : ''}">${x.errors} · ${p.toFixed(1)}%${p >= 10 ? ' high' : ''}</span>`; }, 'n'],
  ]);

  $('#loops').innerHTML = r.loops.length ? table(r.loops, [
    ['When', l => date(l.at)], ['Project', l => esc(l.project)], ['Tool', l => esc(l.tool)], ['Repeats', l => String(l.times), 'n'],
    ['', l => `<a href="./?session=${encodeURIComponent(l.session)}">replay</a>`],
  ]) : empty('None found.');

  const fMax = Math.max(1, ...r.rereads.map(f => f.n));
  $('#rereads').innerHTML = r.rereads.length ? table(r.rereads.slice(0, 12), [
    ['File', f => `<span class="path">${esc(f.file.split('/').slice(-3).join('/'))}</span>`], ['Reads', f => String(f.n), 'n'], ['', f => bar(f.n, fMax), 'w'],
  ], f => `${f.project}: ${f.file}`) : empty('None found.');

  $('#sessions').innerHTML = table(r.sessions, [
    ['Session', s => `${esc(s.title ?? s.id.slice(0, 8))}<div class="muted">${esc(s.project)}</div>`], ['Started', s => date(s.start), 'n'],
    ['Active', s => hours(s.activeMs), 'n'], ['Prompts', s => String(s.prompts), 'n'], ['Output', s => num(s.tokens.output), 'n'],
    ['Subagents', s => String(s.subagents), 'n'], ['', s => `<a href="./?session=${encodeURIComponent(s.id)}">open in viewer</a>`],
  ]);
}

void renderSuggestions($('#suggestions'), 'claude');
fetch('/api/claude/report').then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<Report>; })
  .then(render)
  .catch(e => { $('#meta').textContent = `Could not build the report: ${(e as Error).message}. Is the shadowcortex server running?`; });
