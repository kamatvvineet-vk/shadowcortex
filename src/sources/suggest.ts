// Suggested fixes: turn what the reports found into concrete changes a person can review and apply. Nothing here is
// applied automatically (the shadow guarantee): each suggestion carries its evidence, the fix, a ready-to-copy
// snippet and why it should help. Rules only see names, counts and times, so where a fix needs content (e.g. which
// facts to pin), the snippet is a prompt that asks the agent itself to do that part.
import type {Report} from './claude-code/report.ts';
import type {RunsReport} from './otel/runs.ts';

export type SnippetKind = 'prompt' | 'claude-md' | 'settings' | 'agent-prompt' | 'code';
export interface Suggestion {
  id: string; source: 'claude' | 'otel'; scope: string; title: string;
  evidence: string; fix: string; why: string;
  snippet: {kind: SnippetKind; label: string; text: string};
  /** Rough priority, higher first: frequency × expected saving. */
  score: number;
}

const pct = (x: number) => Math.round(100 * x) + '%';
const base = (p: string) => p.split('/').filter(Boolean).slice(-2).join('/');
/** Throwaway files (temp dirs, scratchpads) aren't worth pinning. */
const temporary = (p: string) => /^\/(private\/)?(tmp|var\/folders)\//.test(p) || /\/scratchpad\//.test(p);

export function suggestFromClaude(r: Report): Suggestion[] {
  const out: Suggestion[] = [];
  // 1. files re-read over and over in one session: context that keeps getting lost
  const perProject = new Map<string, number>();
  for (const f of r.rereads) {
    if (f.n < 8 || temporary(f.file) || (perProject.get(f.project) ?? 0) >= 3) continue;
    perProject.set(f.project, (perProject.get(f.project) ?? 0) + 1);
    out.push({id: `reread:${f.project}:${f.file}`, source: 'claude', scope: f.project, title: `Pin the key facts from ${base(f.file)}`,
      evidence: `${f.file} was read ${f.n} times in a single session of ${f.project}.`,
      fix: `Have Claude write the parts it keeps needing into the project's CLAUDE.md, so they are always in context.`,
      why: 'Every re-read re-sends the whole file. A few lines in CLAUDE.md are loaded once per session.',
      snippet: {kind: 'prompt', label: `Paste into Claude Code, in ${f.project}`, text:
        `You have read ${f.file} ${f.n} times in one session. Read it once more and add a short "Key facts" section to CLAUDE.md ` +
        `with what you keep looking up in it (structure, names, commands, decisions). Keep it under 30 lines and don't copy whole sections.`},
      score: f.n * 2});
  }
  // 2. retry loops: the same failing call repeated without a change
  if (r.loops.length) {
    const projects = [...new Set(r.loops.map(l => l.project))];
    out.push({id: 'loops', source: 'claude', scope: projects.join(', '), title: 'Stop re-running a failing command',
      evidence: `${r.loops.length} retry loop${r.loops.length === 1 ? '' : 's'}: the same failing ${[...new Set(r.loops.map(l => l.tool))].join('/')} call repeated without a change (${projects.join(', ')}).`,
      fix: 'Add a rule to CLAUDE.md (or your user-level ~/.claude/CLAUDE.md to apply it everywhere).',
      why: 'A repeated identical failure costs a full turn each time and never succeeds by itself.',
      snippet: {kind: 'claude-md', label: 'Add to CLAUDE.md', text:
        '- If a command fails twice with the same error, do not run it a third time unchanged. Read the error, change the command or the code, or ask me.'},
      score: 20 * r.loops.length});
  }
  // 3. edit -> run loops: a hook can run the check automatically after each edit
  const reb = r.habits.find(h => h.cycle && h.steps.includes('Edit') && h.steps.includes('Bash') && h.count >= 20);
  if (reb) out.push({id: 'hook:edit-run', source: 'claude', scope: 'all projects', title: 'Run your checks automatically after edits',
    evidence: `${reb.steps.join(' → ')} repeated ${reb.count} times across ${reb.turns} turns.`,
    fix: 'Add a PostToolUse hook so your test or lint command runs after every edit, and Claude sees the result without asking for it.',
    why: 'It removes one tool call from every edit cycle and catches breakage at the edit that caused it.',
    snippet: {kind: 'settings', label: '.claude/settings.json (replace the command with your test/lint command)', text: JSON.stringify(
      {hooks: {PostToolUse: [{matcher: 'Edit|Write|MultiEdit', hooks: [{type: 'command', command: '<your test or lint command>'}]}]}}, null, 2)},
    score: reb.count});
  // 4. a tool that fails often
  for (const t of r.tools) if (t.calls >= 30 && t.errors / t.calls >= 0.1) out.push({id: `tool:${t.name}`, source: 'claude', scope: 'all projects',
    title: `${t.name} fails ${pct(t.errors / t.calls)} of the time`, evidence: `${t.errors} of ${t.calls} ${t.name} calls failed.`,
    fix: `Ask Claude to look at why its ${t.name} calls fail (missing permissions, wrong paths, flaky tests) and record the fix in CLAUDE.md.`,
    why: 'Each failed call is a wasted turn, and the same cause tends to repeat across sessions.',
    snippet: {kind: 'prompt', label: 'Paste into Claude Code', text: `Many of your ${t.name} calls in this project fail. List the common causes you have run into here and add a short "Known pitfalls" section to CLAUDE.md so you avoid them next time.`},
    score: t.errors});
  // 5. very long sessions living off a huge cache
  for (const s of r.sessions) if (s.activeMs > 8 * 3.6e6 && s.tokens.cacheRead > 200e6) out.push({id: `long:${s.id}`, source: 'claude', scope: s.project,
    title: `Split very long sessions in ${s.project}`,
    evidence: `One session was active for ${(s.activeMs / 3.6e6).toFixed(0)} h and re-read ${(s.tokens.cacheRead / 1e6).toFixed(0)}M cached tokens.`,
    fix: 'Start a new session per task, with the essentials in CLAUDE.md, or compact (/compact) when switching topics.',
    why: 'Every turn re-reads the whole conversation. Long sessions make each turn slower and more expensive, and earlier details get lost anyway.',
    snippet: {kind: 'claude-md', label: 'Add to CLAUDE.md', text: '- When a task is done, summarise the decisions and open items here so a fresh session can continue from them.'},
    score: s.activeMs / 3.6e6});
  return out;
}

export function suggestFromRuns(r: RunsReport): Suggestion[] {
  const out: Suggestion[] = [];
  const services = new Set(r.runs.map(x => x.service));
  for (const svc of services) {
    const runs = r.runs.filter(x => x.service === svc), ok = runs.filter(x => !x.error);
    if (ok.length < 3) continue; // too little history to say anything
    const agents = r.agents.filter(a => a.service === svc), total = agents.reduce((s, a) => s + a.tokens, 0);
    const routes = r.routes.filter(x => x.service === svc), hubs = new Set(routes.map(x => x.hub).filter(Boolean));
    // 1. the hub (supervisor/router) costs a lot just to decide who goes next
    const hubTok = agents.filter(a => hubs.has(a.name)).reduce((s, a) => s + a.tokens, 0);
    if (total && hubTok / total >= 0.2) {
      const hub = [...hubs][0]!;
      out.push({id: `hub:${svc}`, source: 'otel', scope: svc, title: `Make ${hub}'s routing cheaper`,
        evidence: `${hub} used ${pct(hubTok / total)} of ${svc}'s tokens across ${runs.length} runs, deciding who acts next.`,
        fix: `Give ${hub} only what it needs to route: the task and a one-line summary of each worker's result, not the full conversation.`,
        why: 'Each routing call re-reads everything so far, so its cost grows with every step even though the answer is one word.',
        snippet: {kind: 'code', label: `${hub}: route on a short summary (sketch)`, text:
          `# instead of passing state["messages"] to the router:\n` +
          `summary = [task] + [f"{m.name}: {m.content[:200]}" for m in worker_results]\n` +
          `next_step = router_llm.invoke(ROUTING_PROMPT + "\\n".join(summary) + "\\nWho acts next?")`},
        score: 100 * hubTok / total});
    }
    // 2. one route dominates: a fixed pipeline could replace most routing calls
    const top = routes[0];
    if (top && top.hub && top.share >= 0.5 && top.path.length >= 2) out.push({id: `route:${svc}`, source: 'otel', scope: svc,
      title: `Most ${svc} runs take the same route`,
      evidence: `${pct(top.share)} of runs went ${top.path.join(' → ')} via ${top.hub}.`,
      fix: `Run ${top.path.join(' → ')} as a fixed sequence and call ${top.hub} only when a worker reports a problem.`,
      why: `It saves ${top.path.length + 1} routing calls per run on the common path while keeping flexibility for the rest.`,
      snippet: {kind: 'code', label: 'LangGraph sketch', text: top.path.map((p, i) => i ? `graph.add_edge("${top.path[i - 1]}", "${p}")` : `graph.add_edge(START, "${p}")`).join('\n') +
        `\ngraph.add_conditional_edges("${top.path[top.path.length - 1]}", lambda s: "${top.hub}" if s.get("problem") else END)`},
      score: 60 * top.share});
    // 3. workers stuck re-running a failing tool
    const loopRuns = runs.filter(x => x.retryLoops > 0);
    if (loopRuns.length) {
      const worst = agents.filter(a => a.toolErrors > 0).sort((a, b) => b.toolErrors - a.toolErrors)[0];
      const who = worst?.name ?? 'the worker';
      out.push({id: `loop:${svc}`, source: 'otel', scope: svc, title: `Stop ${who} from re-running failing tools`,
        evidence: `${loopRuns.length} of ${runs.length} runs had a tool fail 3+ times in a row with the same arguments${worst ? ` (${who}: ${worst.toolErrors} failed tool calls)` : ''}.`,
        fix: `Add a rule to ${who}'s prompt, and cap identical retries in code.`,
        why: 'Identical retries never succeed by themselves; they only add tokens and time before the run fails anyway.',
        snippet: {kind: 'agent-prompt', label: `Add to ${who}'s system prompt`, text:
          'If a tool fails twice with the same result, do not call it again with the same input. Change your approach, or stop and report what failed and why.'},
        score: 30 * loopRuns.length / runs.length * 10});
    }
    // 4. a worker handed the task again and again within a run
    const revisit = runs.filter(x => Object.entries(x.agents).some(([n, u]) => n !== x.hub && u.visits >= 3));
    if (revisit.length >= 2) out.push({id: `revisit:${svc}`, source: 'otel', scope: svc, title: 'Workers are sent back repeatedly',
      evidence: `${revisit.length} of ${runs.length} runs handed the same worker the task 3+ times.`,
      fix: 'Have workers state clearly when they are done or blocked, and let the router stop after two attempts.',
      why: 'Ping-pong between a router and a worker usually means neither knows what "done" looks like.',
      snippet: {kind: 'agent-prompt', label: "Add to each worker's system prompt", text: 'End every reply with one line: DONE: <what you finished>, or BLOCKED: <what you need>.'},
      score: 15 * revisit.length});
  }
  return out;
}

export const rank = (xs: Suggestion[]) => xs.slice().sort((a, b) => b.score - a.score);
