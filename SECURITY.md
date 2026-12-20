# Security

## Reporting a vulnerability

Please email **kamatvvineet@gmail.com** with "shadowcortex security" in the subject, rather than opening a public
issue. Include the version or commit, what you found and how to reproduce it. You'll get a reply within a few days.
This is a small project maintained by one person, so there is no bug bounty.

Only the latest release is supported.

## What shadowcortex is trusted with

shadowcortex reads data about your AI agents' activity. It is designed so that the data it keeps is low-value
(names, counts and timings) and never leaves your machine unless you turn on a feature that sends it.

### What it reads

- **Claude Code session logs** in `~/.claude/projects/` (or `--claude-dir`). Read-only: it never writes, moves or
  deletes them.
- **OpenTelemetry traces** that your own apps send to `http://127.0.0.1:<port>/v1/traces`.

### What it keeps

- From Claude Code logs: tool names, file paths, token counts, timestamps, session titles, and **hashes** of tool
  inputs (used to spot retry loops). `--redact` hashes file paths too. Prompt, response and file contents are never
  kept.
- From OpenTelemetry spans: an **allow-list** of attributes (span and agent names, kinds, model names, token counts,
  status, timings). Everything else, including prompts, completions, tool arguments and results, is dropped as the
  span is decoded. Span events are never decoded. Tool arguments survive only as a hash.

### Where it stores data

| What | Where | Permissions | How long |
|---|---|---|---|
| Completed agent runs (OpenTelemetry) | `~/.shadowcortex/otel/` | folder `700`, files `600` | 14 days by default (`--otel-retention`); `--no-otel-store` keeps them in memory only |
| Cross-session report | `~/.shadowcortex/report.json` | `600` | until you delete it |

Both are outside any repository. The report contains your local paths and project names, so don't commit or
share it. Claude Code data is otherwise held in memory only.

## The local server

- **Loopback only.** It listens on `127.0.0.1` and never on an external interface.
- **No cross-site access.** It sends no CORS headers, so other websites can't read its responses.
- **DNS rebinding guard.** Requests whose `Host` header isn't `127.0.0.1`, `localhost` or `[::1]` on the server's
  port are refused, so a hostile site can't point its own name at your machine to read the API.
- **No injected spans from web pages.** The trace receiver refuses requests carrying a foreign `Origin` header.
- **No path traversal** when serving the viewer's files.
- **No authentication.** Any program running as any user on the same machine can reach the port. Don't run it on a
  shared machine whose other users you don't trust.

## Features that send data off the machine

All are off by default.

- **`--alert-webhook <url>`** POSTs each alert to that URL. Alerts contain names and counts only (app, agent, tool,
  route), never prompts or content.
- **The lessons MCP server** (`shadowcortex mcp`) answers an agent's questions with names, counts and advice. Those
  answers, including file paths and app names, become part of that agent's conversation with its model provider.
- **The example apps** in `examples/` call the Anthropic API with your own key, kept in the untracked
  `examples/.env`. Their frameworks' own telemetry export is switched off.

## Sharing a replay

**Export replay** writes one HTML file you choose to share. It is built field by field from an allow-list
(`src/core/share.ts`). By default it drops file names, project and app names, subagent task labels (model-written
text), session id prefixes and wall-clock times, and renumbers request fingerprints (the log's hashes are unsalted and
guessable). Agent, tool and model names are always kept, and **they are free text set by your apps**: they can name a
client or a private tool server. The dialog lists every name before saving; review it. Ticking the boxes adds real
file, project or task names. Timing and token patterns remain and could be recognised by someone who knows the run.
`--redact` is not enough for sharing: it leaves project names and session ids. The file carries a content security
policy that blocks all fetches and resource loads, and the file has no links to follow. Saving makes one request to the viewer's own local server for the template.

shadowcortex itself has no telemetry, makes no network calls of its own, and has no runtime dependencies.

## Checks in this repository

`npm run privacy` scans every tracked file and all commit metadata for home paths, usernames, email addresses,
session IDs, secrets and API keys, and large files. It runs in CI on every push. Contact details published on
purpose are listed in `.privacy-public`.
