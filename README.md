# shadowcortex

**See your agents think, without touching them.**

shadowcortex reads the logs and traces your AI agents already write (Claude Code sessions, and any app instrumented
with OpenTelemetry, such as LangGraph, the OpenAI Agents SDK or CrewAI) and replays each run as a living brain. It
flags what went wrong (retry loops, runaway spawning, stalls, agents looping messages), shows where the time and
tokens went, and suggests fixes for you to apply.

- **Nothing to install in your agents.** It only reads what they already write, and never writes back.
- **Local and content-free.** It serves on `127.0.0.1` only and keeps names, counts and timings: never prompts,
  responses or file contents. No telemetry.
- **No runtime dependencies.** Node.js and a browser.

**Try it in your browser, nothing to install:**
[watch a real LangGraph run](https://kamatvvineet-vk.github.io/demo/langgraph-run.html) with a coder caught in a retry
loop, or [explore 5,000 simulated agents](https://kamatvvineet-vk.github.io/demo/web/?n=5000&brain=1).

https://github.com/user-attachments/assets/396f53a5-7901-40dd-80b4-29cb7cbffeed

> **Status: early (0.1).** Verified on Claude Code sessions (live and replay) and on real LangGraph, OpenAI Agents
> SDK and CrewAI apps over OpenTelemetry. See
> [docs/architecture.md](docs/architecture.md).

## Quick start

Requires Node.js 22 or newer.

```sh
npx shadowcortex     # serves http://127.0.0.1:4777/
```

Open the URL and pick a source from the menu in the footer: a Claude Code session, **OpenTelemetry → Live traces**,
or **Simulated swarm** to try it without any agents (1,000–5,000 simulated agents).

To run it from source, which also gives you the demo apps:

```sh
git clone https://github.com/kamatvvineet-vk/shadowcortex && cd shadowcortex
npm install
npm start            # builds, then serves the same address
npm run otel-demo    # in a second terminal: sends made-up runs, some stuck in a retry loop (no API key needed)
```

## What it does

- **Brain view.** Agents, tools and files sit in brain regions by what they do; messages travel as impulses along
  curved pathways that thicken and turn gold with use, and fade when unused. Scrub, replay or watch live.
- **Failure detection.** Retry loops (the same failing call again and again with nothing changed in between),
  runaway spawning, stalls (an agent goes silent after receiving work), "seizures" (two agents looping messages
  back and forth), duplicate work and files re-read over and over. Optional desktop or webhook alerts.
- **Shareable replays.** Save one run as a single HTML file that plays offline, after reviewing every name in it.
- **Click to trace.** Trace back (who could have influenced this agent, in time order), trace forward, lineage,
  neighbours, and the shortest path between two agents.
- **Runs and reports.** For agent apps: the usual routes, cost per agent and runs that stand out. For Claude Code: a
  cross-session report of tokens, tool failures, retry loops and recurring tool-sequence habits.
- **Suggested fixes.** Each comes with the evidence behind it and a snippet to copy (a CLAUDE.md rule, a hook, a
  cheaper routing step). Nothing is applied for you.
- **Habit mining.** Finds recurring multi-agent episodes without being told what to look for.
- **Fast.** WebGL2 with a Canvas 2D fallback; about 1.5 ms per frame at 5,000 agents on an Apple M4.

## Connect your agents

**Claude Code** needs no setup. Pick a session from the menu in the footer, or **All sessions, last 24 h**. Sessions
marked ● are active, and **Live** follows them as they run.

**LangGraph, the OpenAI Agents SDK, CrewAI** and other apps instrumented with OpenTelemetry: point the exporter at
shadowcortex, then pick **OpenTelemetry → Live traces**.

```sh
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4777/v1/traces
export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf   # or http/json
```

[`examples/`](examples) has a small working app for each of the three frameworks.

## Privacy

shadowcortex reads Claude Code's logs and never writes to them. It keeps names, file paths, token counts and timings,
and drops prompts, responses and file contents as it reads. Nothing leaves your machine unless you turn on a feature
that sends it, such as a webhook alert. [SECURITY.md](SECURITY.md) lists what is kept, where and for how long.

## Documentation

- [Guide](docs/guide.md): how each view works, alerts, reports, replays, link parameters and shortcuts
- [Architecture](docs/architecture.md): how it is built, project layout and known limitations
- [Event format](docs/event-format.md): what a new source has to produce

## Contributing

Bug reports, ideas and new sources are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and please never attach
real session logs to an issue. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Contact

Questions, ideas or bug reports: open an issue, or email kamatvvineet@gmail.com. To report a security problem privately, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Vineet Kamat
