# Contributing

Bug reports, ideas and pull requests are welcome. This is a small project maintained by one person, so for anything
bigger than a fix, please open an issue first. That way you don't spend time on something that doesn't fit.

## What fits

shadowcortex **monitors, traces and gives feedback** on agent runs. Good contributions include:

- a new source (another agent tool's logs, or an OpenTelemetry framework that isn't mapped well yet);
- a better failure detector, or a case where an existing one is wrong;
- fixes and clearer docs.

Out of scope: changing or steering the agents being watched, agent self-learning, and evaluation or prompt tooling.

## Setup

You need Node.js 22 or newer. The browser tests also need Chrome or Chromium, and are skipped if neither is found.

```sh
npm install
npm start             # builds, then serves http://127.0.0.1:4777/
npm run otel-demo     # in a second terminal: sends made-up agent runs, no API key needed
```

Before you open a pull request:

```sh
npm run typecheck
npm test
npm run build
npm run privacy       # looks for home paths, usernames, emails, keys and session ids (commit first: it reads git)
```

CI runs the same checks on Node 22 and 24.

## Rules that don't bend

1. **Read-only.** Never write to the logs or the system being watched, and never sit in its request path.
2. **No content.** Keep names, counts and timings. Never store or show prompts, responses, tool arguments or file
   contents. New OpenTelemetry attributes go through the allow-list.
3. **Local.** The server listens on `127.0.0.1` only. Nothing leaves the machine unless the user turns it on.
4. **No runtime dependencies.** Please ask before adding a development one.
5. **`src/core` stays pure:** no Node or DOM imports, because it runs in both the server and the browser.

Scripts and tests run TypeScript directly through Node's type stripping, so enums and constructor parameter properties
won't work.

## Never include real data

Don't put real session logs, traces or screenshots of your own projects in issues, pull requests or tests. They can hold
file paths, project names and client names. Use made-up data: the tests show how to build small synthetic logs and
spans. If a run is the easiest way to show a problem, use **Export replay** and read the list of names before you share
the file. **Export raw log** isn't meant for sharing.

## Adding a source

Write one adapter in `src/sources/` that turns the system's logs into the shared event format
([docs/event-format.md](docs/event-format.md)). The viewer and detectors work from that format, so they shouldn't need
changes. [docs/architecture.md](docs/architecture.md) explains how the parts fit together.

## Security

Please report vulnerabilities by email, not in a public issue. See [SECURITY.md](SECURITY.md).

By contributing, you agree that your work is released under the [MIT License](LICENSE).
