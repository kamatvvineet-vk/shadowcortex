# Changelog

Notable changes to shadowcortex. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.1.0 (2026-12-20)

The first public version. The project was called agent-shadow during early development.

### Sources
- Claude Code session logs, live or replayed, including subagents and shared files.
- OpenTelemetry traces over OTLP/HTTP, checked with real LangGraph, OpenAI Agents SDK and CrewAI apps.
- A built-in simulator with up to 5,000 agents.

### Viewer
- Brain view and team view, with scrubbing, replay and live mode.
- Click to trace: back, forward, lineage, neighbours and shortest path.
- Failure detection: retry loops, runaway spawning, stalls, message storms and duplicate work.
- Habit mining, within a run and across runs.
- Agent runs start at 2× speed and Claude Code sessions at 8×. `?speed=` in a link overrides either.

### Reports and feedback
- Runs page: routes, token use per agent and runs that stand out.
- Claude Code report across sessions, in the viewer or the terminal.
- Suggested fixes with the evidence behind them. Nothing is applied for you.
- Optional desktop and webhook alerts, off by default.
- Experimental read-only MCP server for looking up past lessons.

### Sharing and security
- Export one run as a single HTML file that replays offline, after reviewing every name in it.
- The server listens on `127.0.0.1` only and refuses requests with a foreign `Host` header.

### Known issues
- The live view and the Runs page can count retry loops differently in two rare cases: when an agent delegates work
  between failures, and when a call succeeds once and then starts failing again.
- Exported replays have only been checked in Chrome.
