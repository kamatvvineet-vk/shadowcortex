# Architecture

```
 real system ──writes──▶ logs / OpenTelemetry            (unchanged: we only read)
                              │  read-only
                    ┌─────────▼──────────┐
                    │ source adapters    │  one per source; each converts into the event format
                    │ (src/sources/*)    │
                    └─────────┬──────────┘
                              │  SwarmEvent stream
                    ┌─────────▼──────────┐
                    │ daemon             │  append-only store, bounded buffers (drops, never blocks)
                    │ (src/daemon)       │  serves the viewer + a live event stream on 127.0.0.1
                    └─────────┬──────────┘
                              │  Server-Sent Events
                    ┌─────────▼──────────┐
                    │ viewer (src/web)   │  replay / live, layout, tracing, rendering
                    └────────────────────┘
          src/core (event format, detectors, habits) is shared by daemon and viewer
```

## Principles

1. **One event format.** Everything downstream reads only `Trace` / `SwarmEvent` (see
   [event-format.md](event-format.md)). Adding a source means writing one adapter.
2. **State is a fold over events.** The viewer state at time *t* is the result of applying every event with
   `e.t <= t`. Live view, replay and scrubbing are one code path.
3. **Shadow guarantees.** Sources must be out-of-band, read-only, fail-open and private by default.
4. **Core is pure.** `src/core` has no Node or DOM imports, so the same detectors run in the daemon and the browser.

## Design rules for sources

Anything that observes a real system must be **out-of-band** (never in the request path), **read-only**,
**fail-open** (if it breaks or falls behind, the system is unaffected; data is dropped, never blocked on), and
**private by default** (metadata such as who, when and token counts; no prompt or file contents unless opted in).

## Replay export

`core/share.ts` (`shareTrace`) reduces a trace to a shareable one with an allow-list and stable renamings. The build
step `scripts/build-replay.ts` turns the compiled viewer into `dist/web/replay.html`: each ES module becomes a base64
`data:` URL in an inline import map (browsers won't load separate modules from `file://`), CSS is inlined, and a
content security policy blocks all fetches and resource loads (the file has no links to follow). `web/export.ts` fills the template's data slot (`fillTemplate`) with the
reduced trace. The viewer starts in replay mode when that slot is filled. A single OpenTelemetry run is served by
`GET /api/otel/run?id=` from the latest 200 runs kept in memory (`OtelLive.runTrace`).

## Project layout

```
src/
  core/        pure TypeScript, no Node or DOM dependencies; runs in the daemon and the browser
    events.ts      the shared event format every source converts into
    detectors.ts   failure-pattern detectors
    habits.ts      habit mining, similarity matching, cross-run library
    analyze.ts     runs all analyzers → replayable timeline
    share.ts       reduces a trace to what may be shared (replay export)
    simulate.ts    demo data: orchestrated and leaderless swarms
  web/         the viewer (browser)
    main.ts        app: loading, panels, interaction, deep links
    model.ts       loaded trace + replay state (a fold over the timeline)
    layout.ts      force and brain layouts; brain.ts maps nodes to regions
    trace.ts       click-to-trace queries
    render/        backend interface, WebGL2 and Canvas 2D backends
    export.ts      replay export: review dialog, fills the single-file template
    report.*, runs.*, suggestions.ts   the Report and Runs pages
  sources/     adapters that turn a real system's logs into the event format
    claude-code/   session logs: convert, discover and tail, live sessions, cross-session report
    otel/          OTLP receiver: decode + allow-list, convert, run store, run analysis
    suggest.ts     suggested-fix rules
  daemon/      local server: viewer, /api/claude/*, /v1/traces, runs, alerts, report CLI, MCP server
scripts/       build steps: copy-static, build-replay (single-file template), privacy check, demos
test/          node:test suites
docs/          architecture, event format, concept notes
examples/      LangGraph, OpenAI Agents SDK and CrewAI demo apps (Claude Haiku, fake tools)
prototypes/    the original single-file prototypes, kept for reference
```

## Roadmap

| Step | What | Status |
|---|---|---|
| 1 | Core analyzers + simulator + viewer | done |
| 2 | Claude Code adapter: tail `~/.claude/projects/*.jsonl` read-only; Live mode over SSE | done; subagents verified on real background-agent logs (exact binding via `meta.json` / launch result) |
| 3 | OpenTelemetry receiver (OTLP/HTTP protobuf + JSON; GenAI conventions + OpenInference) | done; verified on real LangGraph, OpenAI Agents SDK and CrewAI apps (Claude Haiku) |
| 4 | Shared files as stigmergy nodes (two agents touching one file = indirect link) | done for Claude Code |
| 5 | Tool-sequence habits (read → edit → test) for single-agent sessions | done: `shadowcortex report` / Report page |
| 6 | Run history + route/cost analysis for OpenTelemetry sources (stored runs, routes, per-agent cost, outliers) | done: Runs page |
| 7 | Alerts (desktop / webhook) when a detector or outlier fires | done (`--alerts`, `--alert-webhook`) |
| 8 | Suggested fixes (human-applied); read-only lessons MCP server | done. Scope stays monitoring, tracing and feedback: agent self-learning is out of scope |

## Known limitations

- Simulated data reflects the simulator's assumptions; the compare panel is not a benchmark.
- Habit matching across runs relies on role names. Sources with different naming need a role mapping.
- The Claude Code log format is not a public, stable API, so its adapter must tolerate unknown and missing fields.
