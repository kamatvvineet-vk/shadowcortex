# Guide

How each part of shadowcortex works, and its options. For a quick start, see the [README](../README.md).

- [Watching Claude Code](#watching-claude-code)
- [Watching agent frameworks (OpenTelemetry)](#watching-agent-frameworks-opentelemetry)
- [Suggested fixes](#suggested-fixes)
- [Alerts](#alerts)
- [Cross-session report](#cross-session-report)
- [Shareable replay](#shareable-replay)
- [Viewer URL parameters](#viewer-url-parameters)

## Watching Claude Code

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

## Watching agent frameworks (OpenTelemetry)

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

Verified against real apps on Claude Haiku, each in [`examples/`](../examples) (they share one untracked
`examples/.env` for the API key):

| Framework | How it is mapped |
|---|---|
| LangGraph ([demo](../examples/langgraph-demo)) | each top-level graph node is an agent; steps between nodes are handoffs |
| OpenAI Agents SDK ([demo](../examples/openai-agents-demo)) | agents by `graph.node.id`; the "Agent workflow" wrapper is not an agent; agents used as tools are drawn as agents |
| CrewAI ([demo](../examples/crewai-demo)) | the manager plus each coworker it delegates to (the coworker's role is the only field kept from the delegation input); model calls via a version-pinned Anthropic instrumentor |

The demos switch off their frameworks' own trace/telemetry export (OpenAI, CrewAI), so nothing leaves the machine.

**LangGraph** is mapped by graph node rather than span kind: each top-level node (e.g. `supervisor`, `researcher`)
is one agent per run, steps between nodes are handoffs, and each tool/model call belongs to the node it ran in.
[`examples/langgraph-demo`](../examples/langgraph-demo) is a small supervisor/worker app on Claude Haiku that was used to
verify this against real traces.

Span events are never decoded, and each span's attributes are reduced to an **allow-list** of names, kinds, models and
token counts as it is decoded; everything else (prompts, completions, tool arguments and results, framework fields
such as CrewAI's task text) is dropped. Tool arguments survive only as a hash, for retry-loop detection. Requests carrying a foreign `Origin` header are refused, so web
pages can't post spans. Most exporters send a span when it ends, so a run appears once it finishes (or after 20 s of
silence), not step by step.

### Agent runs

Completed runs are kept in `~/.shadowcortex/otel/` (content-free spans, owner-only, 14 days by default; see
`--otel-dir`, `--otel-retention`, `--no-otel-store`) and reloaded when the server starts. **Runs** in the viewer
(`/web/runs.html`) summarises them:

- **Routes**: the order agents acted in, grouped. A hub that every step returns to (a supervisor or router) is shown
  as "via", so `researcher → coder → reviewer via supervisor` reads as the work it describes.
- **Cost per agent**, including how much a hub spends just deciding who goes next.
- **Runs that stand out** compared with others on the same route: much more costly or slower, an unusual route,
  errors, retry loops, or a worker handed the task 3+ times.

## Suggested fixes

The Report and Runs pages list **suggested fixes** with the evidence behind each: pin facts from files that keep
getting re-read, a CLAUDE.md rule against re-running a failing command, a hook that runs your checks after edits,
cheaper routing for a costly supervisor, a fixed pipeline for a dominant route, a retry rule for workers that loop.
Each comes with a snippet to copy. Nothing is applied for you.

**Optional, experimental:** agents can look the same lessons up through a read-only **MCP server**:

```sh
claude mcp add shadowcortex-lessons -- node /path/to/shadowcortex/dist/daemon/cli.js mcp
```

Tools: `pitfalls` (known pitfalls and fixes for a project or app), `past_runs` (usual routes, cost, failure rates and
recent outliers of an agent app), `tool_reliability` (which tools fail most). It reads the same local data as the
reports and returns names, counts and advice only. Note that an agent's answers from it (including file paths and
app names) become part of that agent's conversation with its model provider.

## Alerts

Off by default. Start the server with `--alerts` for macOS notifications and/or `--alert-webhook <url>` to POST
each alert as JSON with a top-level `text` (works with Slack/Discord-style incoming webhooks):

- **Agent runs** (OpenTelemetry): a run that failed, hit a retry loop, cost 2×+ the usual for its route, or handed one
  worker the task 3+ times. Choose with `--alert-on` (also `slow`, `rare-route`).
- **Claude Code**: a session retrying the same failing call, message storms, runaway spawning. Existing anomalies
  are baseline when the server starts; only new ones alert.

Alerts are de-duplicated and rate limited (6 per minute) and listed under **Recent alerts** on the Runs page. They
carry names and counts only (app, agent, tool, route), never prompts or content; note that a webhook sends those
names off this machine.

## Cross-session report

```sh
node dist/daemon/cli.js report   # summary in the terminal (run `npm run build` first)
```

Or open **Report** in the viewer (`/web/report.html`). It covers every local session: active time, token usage by
model (each response counted once), tool calls and failure rates, retry loops, files re-read within a session, and
**habits**: tool sequences that repeat across turns, such as `Read → Edit → Bash ↻`. Frequent ones are
candidates for a command, script or skill.

The report is built on your machine from metadata only (no prompts, replies or file contents). It is saved to
`~/.shadowcortex/report.json` with owner-only permissions, outside any repository. It contains your local paths and
project names, so don't commit or share it.

## Shareable replay

Open one session, one OpenTelemetry run (**Open** on the Runs page) or the simulator, then **Export replay**. A dialog
lists every name the file will contain before anything is saved, and `shadowcortex-replay.html` is one file that
replays offline in a browser, with no server. Its content security policy blocks all fetches and resource loads, and
the file has no links to follow.

- **Shown:** agent, role, tool and model names, event kinds, token counts, relative times, and the same anomalies
  and habits as the original.
- **Hidden unless you tick them:** file names (shown as `file 1`, `file 2`), project and app names, and subagent
  task labels. Session id prefixes, wall-clock times and the request fingerprints are always dropped; fingerprints
  are renumbered, so retry loops are still found.
- **Not hidden:** agent, tool and model names are free text set by your apps and can name a client or product. Read
  the list in the dialog. Timing and token patterns remain.

**Export raw log** is the old JSON export. It keeps real paths and project names and is not for sharing.
Checked in Chrome from `file://`; Firefox and Safari have not been tested.

## Viewer URL parameters

| Param | Example | Meaning |
|---|---|---|
| `seed` | `seed=42` | simulation seed |
| `arch` | `arch=leaderless` | `orch` (orchestrator → leads → workers) or `leaderless` (peers + shared blackboard) |
| `n` | `n=5000` | swarm size |
| `t` | `t=30` | jump to 30 s (runs the layout synchronously; useful for screenshots) |
| `sel`, `mode`, `hops` | `sel=6&mode=back&hops=3` | select an agent and trace it |
| `motif` | `motif=1` | highlight a habit |
| `speed` | `speed=4` | start at this playback speed (0.5–32; default 2×, or 8× for Claude Code sessions) |
| `gl` | `gl=0` | force Canvas 2D |
| `fuzzy` | `fuzzy=0` | exact habit matching |
| `bench` | `bench=1` | time both renderers at the busiest moment |
| `session` | `session=recent` | open a Claude Code session by id, `recent`, `otel` (live traces) or `otel:<traceId>` (one run) |
| `brain` | `brain=1` / `brain=0` | start with the brain view on / off (any source; in a replay file it overrides the saved setting) |

Keys: `Space` play/pause · `←/→` ±2 s · `F` fit · `H` habit pathways · `Esc` clear selection.
