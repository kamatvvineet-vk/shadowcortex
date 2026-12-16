# shadowcortex

A shadow observer for multi-agent systems. It shows agent activity as a living brain you can replay, finds failure
patterns, and mines recurring habits. It never touches the system it watches: it only reads what that system
already writes.

> **Status: early.** Works on Claude Code sessions (live, read-only) and on simulated swarms of 1k–5k agents.
> OpenTelemetry is next. See [docs/architecture.md](docs/architecture.md).

## What it does

- **Brain view.** Agents are neurons and messages are impulses. Connections get thicker with traffic and fade
  over time. You can scrub, replay, or watch live.
- **Click to trace.** Trace back (who could have influenced this agent, in time order), trace forward, lineage,
  neighbours, and the shortest path between two agents.
- **Failure detectors:**
  - runaway spawning;
  - seizures, where two agents loop messages back and forth;
  - stalls, where an agent goes silent after receiving work;
  - duplicate work.
- **Habit mining.** Finds recurring multi-agent episodes without being told the templates. Exact or
  similarity-based matching, plus a cross-run library that separates habits every swarm forms from local quirks.
- **Renderers.** WebGL2 with a Canvas 2D fallback. About 1.5 ms per frame at 5,000 agents on an Apple M4.

## Quick start

Requires Node.js 24+.

```sh
npm install
npm start            # builds, then serves http://127.0.0.1:4777/
npm test             # core analyzer tests
```

The server binds to `127.0.0.1` only.

### Watching Claude Code

Pick a session from the source menu in the footer, or **All sessions, last 24 h**. Sessions marked ● are active,
and the **Live** button follows them as they run. The daemon reads `~/.claude/projects/**/*.jsonl` and never writes
to it. From those logs it keeps only:

- tool names, file paths, token counts and timestamps;
- hashes of tool inputs (used to spot retry loops);
- session titles, shown only in your local viewer.

It never keeps prompt, response or file contents. Use `--redact` to hash file paths too, and `--claude-dir` to point
somewhere else. Idle gaps are shortened (`--max-gap`, default 10 s) so long sessions replay in minutes; the clock
shows real wall-clock time.

What you'll see: one session is one agent (Claude), with you, its tools, and every file it touched around it.
Subagents appear as spawned agents. Files are shared nodes, so agents that touch the same file are linked through
it. A call that fails the same way three times in a row is flagged as a retry loop.

**Brain view** (on by default for real sessions, off for the simulator; toggle with the **Brain** button). Nodes sit in regions by what
they do: Claude in *planning* (prefrontal), tools along the *motor strip*, files in *memory* (temporal), subagents
in *helpers* (parietal), and you at the *input* (brainstem). Connections are curved axons that impulses travel along.
Pathways used again and again strengthen: they get thicker and turn from blue to gold. Unused pathways fade out
over a few minutes of replay. Files are bigger and brighter the more they are used, and idle agents breathe slowly.
In the simulator, leads and peers plan, researchers sit in *perception* (occipital), synthesizers in
*integration* (parietal), coders and pairs in *action*, reviewers/testers/verifiers in *checking* (cingulate), and
blackboards in *memory*. Regions grow with their population, and lines fade as there are more of them.

### Watching agent frameworks (OpenTelemetry)

The server also receives OpenTelemetry traces (OTLP/HTTP, protobuf or JSON, optionally gzip) at `/v1/traces`. Point
any instrumented app at it and pick **OpenTelemetry → Live traces** in the viewer:

```sh
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4777/v1/traces
export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf   # or http/json
npm run otel-demo                                          # or: try it without an app or API key
```

It reads the OpenTelemetry GenAI conventions (`gen_ai.operation.name` = `invoke_agent` / `execute_tool` / `chat`, …)
and OpenInference (`openinference.span.kind` = `AGENT` / `TOOL` / `LLM`), which cover the common instrumentations
for LangGraph/LangChain, CrewAI, the OpenAI Agents SDK, LlamaIndex and others. Each agent invocation becomes an agent
nested under the agent that called it; tool and model calls become shared nodes sized by real token counts; error
statuses feed the detectors, so a worker re-running the same failing tool is flagged as a retry loop.

Verified against real apps on Claude Haiku, each in [`examples/`](examples) (they share one untracked
`examples/.env` for the API key):

| Framework | How it is mapped |
|---|---|
| LangGraph ([demo](examples/langgraph-demo)) | each top-level graph node is an agent; steps between nodes are handoffs |
| OpenAI Agents SDK ([demo](examples/openai-agents-demo)) | agents by `graph.node.id`; the "Agent workflow" wrapper is not an agent; agents used as tools are drawn as agents |
| CrewAI ([demo](examples/crewai-demo)) | the manager plus each coworker it delegates to (the coworker's role is the only field kept from the delegation input); model calls via a version-pinned Anthropic instrumentor |

The demos switch off their frameworks' own trace/telemetry export (OpenAI, CrewAI), so nothing leaves the machine.

**LangGraph** is mapped by graph node rather than span kind: each top-level node (e.g. `supervisor`, `researcher`)
is one agent per run, steps between nodes are handoffs, and each tool/model call belongs to the node it ran in.
[`examples/langgraph-demo`](examples/langgraph-demo) is a small supervisor/worker app on Claude Haiku that was used to
verify this against real traces.

Span events are never decoded, and each span's attributes are reduced to an **allow-list** of names, kinds, models and
token counts as it is decoded; everything else (prompts, completions, tool arguments and results, framework fields
such as CrewAI's task text) is dropped. Tool arguments survive only as a hash, for retry-loop detection. Requests carrying a foreign `Origin` header are refused, so web
pages can't post spans. Most exporters send a span when it ends, so a run appears once it finishes (or after 20 s of
silence), not step by step.

#### Agent runs

Completed runs are kept in `~/.shadowcortex/otel/` (content-free spans, owner-only, 14 days by default; see
`--otel-dir`, `--otel-retention`, `--no-otel-store`) and reloaded when the server starts. **Runs** in the viewer
(`/web/runs.html`) summarises them:

- **Routes**: the order agents acted in, grouped. A hub that every step returns to (a supervisor or router) is shown
  as "via", so `researcher → coder → reviewer via supervisor` reads as the work it describes.
- **Cost per agent**, including how much a hub spends just deciding who goes next.
- **Runs that stand out** compared with others on the same route: much more costly or slower, an unusual route,
  errors, retry loops, or a worker handed the task 3+ times.

### Suggested fixes and lessons for agents

The Report and Runs pages list **suggested fixes** with the evidence behind each: pin facts from files that keep
getting re-read, a CLAUDE.md rule against re-running a failing command, a hook that runs your checks after edits,
cheaper routing for a costly supervisor, a fixed pipeline for a dominant route, a retry rule for workers that loop.
Each comes with a snippet to copy. Nothing is applied for you.

Agents can also look these lessons up themselves through a read-only **MCP server**:

```sh
claude mcp add shadowcortex-lessons -- node /path/to/shadowcortex/dist/daemon/cli.js mcp
```

Tools: `pitfalls` (known pitfalls and fixes for a project or app), `past_runs` (usual routes, cost, failure rates and
recent outliers of an agent app), `tool_reliability` (which tools fail most). It reads the same local data as the
reports and returns names, counts and advice only. Note that an agent's answers from it (including file paths and
app names) become part of that agent's conversation with its model provider.

### Alerts

Off by default. Start the server with `--alerts` for macOS notifications and/or `--alert-webhook <url>` to POST
each alert as JSON with a top-level `text` (works with Slack/Discord-style incoming webhooks):

- **Agent runs** (OpenTelemetry): a run that failed, hit a retry loop, cost 2×+ the usual for its route, or handed one
  worker the task 3+ times. Choose with `--alert-on` (also `slow`, `rare-route`).
- **Claude Code**: a session retrying the same failing call, message storms, runaway spawning. Existing anomalies
  are baseline when the server starts; only new ones alert.

Alerts are de-duplicated and rate limited (6 per minute) and listed under **Recent alerts** on the Runs page. They
carry names and counts only (app, agent, tool, route), never prompts or content; note that a webhook sends those
names off this machine.

### Cross-session report

```sh
npx shadowcortex report          # summary in the terminal
```

Or open **Report** in the viewer (`/web/report.html`). It covers every local session: active time, token usage by
model (each response counted once), tool calls and failure rates, retry loops, files re-read within a session, and
**habits**: tool sequences that repeat across turns, such as `Read → Edit → Bash ↻`. Frequent ones are
candidates for a command, script or skill.

The report is built on your machine from metadata only (no prompts, replies or file contents). It is saved to
`~/.shadowcortex/report.json` with owner-only permissions, outside any repository. It contains your local paths and
project names, so don't commit or share it.

### Viewer URL parameters

| Param | Example | Meaning |
|---|---|---|
| `seed` | `seed=42` | simulation seed |
| `arch` | `arch=leaderless` | `orch` (orchestrator → leads → workers) or `leaderless` (peers + shared blackboard) |
| `n` | `n=5000` | swarm size |
| `t` | `t=30` | jump to 30 s (runs the layout synchronously; useful for screenshots) |
| `sel`, `mode`, `hops` | `sel=6&mode=back&hops=3` | select an agent and trace it |
| `motif` | `motif=1` | highlight a habit |
| `gl` | `gl=0` | force Canvas 2D |
| `fuzzy` | `fuzzy=0` | exact habit matching |
| `bench` | `bench=1` | time both renderers at the busiest moment |
| `session` | `session=recent` | open a Claude Code session by id, or `recent` |
| `brain` | `brain=1` / `brain=0` | start with the brain view on / off (any source) |

Keys: `Space` play/pause · `←/→` ±2 s · `F` fit · `H` habit pathways · `Esc` clear selection.

## Project layout

```
src/
  core/        pure TypeScript, no Node or DOM dependencies; runs in the daemon and the browser
    events.ts      the shared event format every source converts into
    detectors.ts   failure-pattern detectors
    habits.ts      habit mining, similarity matching, cross-run library
    analyze.ts     runs all analyzers → replayable timeline
    simulate.ts    demo data: orchestrated and leaderless swarms
  web/         the viewer (browser)
    main.ts        app: loading, panels, interaction, deep links
    model.ts       loaded trace + replay state (a fold over the timeline)
    layout.ts      force layout
    trace.ts       click-to-trace queries
    render/        backend interface, WebGL2 and Canvas 2D backends
  sources/     adapters that turn a real system's logs into the event format
    claude-code/   convert.ts (pure), files.ts (discovery + tailing), live.ts (shared live sessions)
  daemon/      local server: viewer + /api/claude/* (session list, Server-Sent Events stream)
test/          node:test suites
docs/          architecture, event format, concept notes
prototypes/    the original single-file prototypes, kept for reference
```

## Design rules for sources

Anything that observes a real system must be **out-of-band** (never in the request path), **read-only**,
**fail-open** (if it breaks or falls behind, the system is unaffected; data is dropped, never blocked on), and
**private by default** (metadata such as who, when and token counts; no prompt or file contents unless opted in).

## License

[MIT](LICENSE) © 2026 Vineet Kamat
