// `agent-shadow report`: the cross-session report in the terminal, saved as JSON outside the repo.
// The report holds file paths and project names from your machine, so it is written with owner-only permissions
// to ~/.agent-shadow/ by default and never anywhere it could be committed by accident.
import {mkdir, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {reportFromDir, type Report, type Tokens} from '../sources/claude-code/report.ts';

export const defaultReportPath = () => join(homedir(), '.agent-shadow', 'report.json');

const num = (n: number) => n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const hours = (ms: number) => ms >= 3.6e6 ? (ms / 3.6e6).toFixed(1) + ' h' : Math.round(ms / 6e4) + ' min';
const pct = (a: number, b: number) => b ? (100 * a / b).toFixed(1) + '%' : '-';
const tok = (t: Tokens) => `${num(t.output)} out · ${num(t.input)} in · ${num(t.cacheRead)} cache read · ${num(t.cacheWrite)} cache write`;
const pad = (s: string, n: number) => s.length >= n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length);

export function formatReport(r: Report, top = 8): string {
  const t = r.totals, L: string[] = [];
  L.push(`Claude Code report · ${t.sessions} session${t.sessions === 1 ? '' : 's'} · ${t.projects} project${t.projects === 1 ? '' : 's'} · ${hours(t.activeMs)} active · ${t.prompts} prompts`);
  L.push(`Tokens: ${tok(t.tokens)}`, '');
  L.push('Projects');
  const byProject = new Map<string, {sessions: number; activeMs: number; out: number; prompts: number}>();
  for (const s of r.sessions) { const p = byProject.get(s.project) ?? {sessions: 0, activeMs: 0, out: 0, prompts: 0}; p.sessions++; p.activeMs += s.activeMs; p.out += s.tokens.output; p.prompts += s.prompts; byProject.set(s.project, p); }
  for (const [name, p] of [...byProject].sort((a, b) => b[1].out - a[1].out))
    L.push(`  ${pad(name, 28)} ${pad(hours(p.activeMs), 9)} ${pad(p.prompts + ' prompts', 13)} ${num(p.out)} output tokens`);
  L.push('', 'Tools (calls · errors)');
  for (const x of r.tools.slice(0, top)) L.push(`  ${pad(x.name, 18)} ${pad(String(x.calls), 7)} ${x.errors ? `${x.errors} (${pct(x.errors, x.calls)})` : '-'}`);
  L.push('', 'Habits: tool sequences that repeat across turns');
  if (!r.habits.length) L.push('  none yet (needs more turns)');
  for (const h of r.habits.slice(0, top)) L.push(`  ${pad(h.count + '×', 6)} ${h.steps.join(' → ')}${h.cycle ? ' ↻' : ''}  (${h.turns} turns, ${h.sessions} session${h.sessions === 1 ? '' : 's'})`);
  L.push('', 'Retry loops');
  if (!r.loops.length) L.push('  none');
  for (const l of r.loops.slice(0, top)) L.push(`  ${new Date(l.at).toLocaleString()}  ${l.project}: the same failing ${l.tool} call ${l.times}×`);
  L.push('', 'Most re-read files (same session)');
  if (!r.rereads.length) L.push('  none');
  for (const f of r.rereads.slice(0, top)) L.push(`  ${pad(f.n + '×', 5)} ${f.project}: ${f.file}`);
  return L.join('\n');
}

export async function runReport(dir: string, out = defaultReportPath(), json = false): Promise<void> {
  const r = await reportFromDir(dir);
  await mkdir(dirname(out), {recursive: true, mode: 0o700});
  await writeFile(out, JSON.stringify(r, null, 1), {mode: 0o600});
  if (json) { console.log(JSON.stringify(r)); return; }
  console.log(formatReport(r));
  console.log(`\nSaved to ${out} (only readable by you; contains local paths, keep it out of git).`);
  console.log('Open http://127.0.0.1:4777/web/report.html with the viewer running for the full report.');
}
