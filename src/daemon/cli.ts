#!/usr/bin/env node
// shadowcortex: serves the viewer locally. Live sources (Claude Code logs, OpenTelemetry) plug in here next.
import {parseArgs} from 'node:util';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer} from './server.ts';
import {claudeRoutes, reportCache} from './claude-routes.ts';
import {suggestionRoutes} from './suggest-routes.ts';
import {serveMcp} from './mcp.ts';
import {reportFromDir} from '../sources/claude-code/report.ts';
import {summarizeRun, buildRunsReport} from '../sources/otel/runs.ts';
import {otelRoutes} from './otel-routes.ts';
import {OtelLive} from '../sources/otel/live.ts';
import {OtelStore, defaultOtelDir} from '../sources/otel/store.ts';
import {Alerter, alertRoutes} from './alerts.ts';
import {ClaudeAlerts} from './claude-alerts.ts';
import {LiveRegistry} from '../sources/claude-code/live.ts';
import type {Flag} from '../sources/otel/runs.ts';
import {defaultProjectsDir} from '../sources/claude-code/files.ts';
import {runReport, defaultReportPath} from './report-cli.ts';

const {values, positionals} = parseArgs({allowPositionals: true, options: {
  port: {type: 'string', default: '4777'},
  'claude-dir': {type: 'string'},
  redact: {type: 'boolean', default: false},
  'max-gap': {type: 'string', default: '10'},
  out: {type: 'string'},
  'otel-dir': {type: 'string'},
  'otel-retention': {type: 'string', default: '14'},
  'no-otel-store': {type: 'boolean', default: false},
  alerts: {type: 'boolean', default: false},
  'alert-webhook': {type: 'string'},
  'alert-on': {type: 'string', default: 'error,retry-loop,cost,revisits'},
  json: {type: 'boolean', default: false},
  help: {type: 'boolean', short: 'h', default: false},
}});

if (values.help) {
  console.log(`Usage: shadowcortex [options]
       shadowcortex report [--out <file>] [--json]
       shadowcortex mcp     (read-only MCP server on stdio: lessons from past runs for agents)

Serves the shadowcortex viewer on http://127.0.0.1:<port>/ (loopback only) and streams Claude Code
sessions to it. Session logs are only ever read, never modified. Also receives OpenTelemetry traces
from agent frameworks at http://127.0.0.1:<port>/v1/traces (OTLP/HTTP). Completed runs are
stored locally without content for 14 days; see --otel-retention and --no-otel-store.

'report' summarises every local session (tokens, tools, habits, retry loops, re-read files) and saves it
to ${defaultReportPath()} (owner-only). Metadata only: no prompts, replies or file contents.

Options:
  --port <n>          port (default 4777)
  --claude-dir <dir>  Claude Code projects dir (default $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects)
  --redact            show file paths as hashes
  --max-gap <sec>     shorten idle gaps longer than this when replaying (default 10)
  --otel-dir <dir>    where received runs are kept (default ${defaultOtelDir()}; owner-only)
  --otel-retention <days>  delete stored runs older than this (default 14)
  --no-otel-store     keep received runs in memory only
  --alerts            macOS notifications when a run or session needs a look (off by default)
  --alert-webhook <url>  also POST alerts as JSON {"text": …} (Slack/Discord-style). Sends app/agent
                      names off this machine; never prompts or content
  --alert-on <list>   run flags that alert (default error,retry-loop,cost,revisits; also slow,rare-route)
  --out <file>        (report) where to save the JSON
  --json              (report) print the JSON instead of the summary`);
  process.exit(0);
}

const claudeDir = values['claude-dir'] ?? defaultProjectsDir();
if (positionals[0] === 'mcp') { // computed from disk on demand, cached briefly; no server needed
  const ttl = <T>(f: () => Promise<T>, ms = 30_000) => { let at = 0, v: Promise<T> | null = null; return () => { if (!v || Date.now() - at > ms) { at = Date.now(); v = f(); } return v; }; };
  const otelStore = new OtelStore({dir: values['otel-dir'], retentionDays: Number(values['otel-retention'])});
  await serveMcp({
    claude: ttl(() => reportFromDir(claudeDir)),
    runs: ttl(async () => buildRunsReport((await otelStore.load({prune: false})).map(summarizeRun).filter(r => r !== null))),
  });
  process.exit(0);
}
if (positionals[0] === 'report') {
  await runReport(claudeDir, values.out, values.json);
  process.exit(0);
}
if (positionals.length) { console.error(`Unknown command: ${positionals[0]}. Try --help.`); process.exit(1); }

// dist/daemon/cli.js -> dist/ (holds web/ and core/)
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(values.port);
const base = `http://127.0.0.1:${port}/web/`;
const alerter = new Alerter({desktop: values.alerts, webhook: values['alert-webhook']});
const alertOn = new Set(values['alert-on'].split(',').map(x => x.trim()).filter(Boolean));
const FLAG_TITLE: Record<Flag, string> = {cost: 'costly run', slow: 'slow run', 'rare-route': 'unusual route', error: 'run failed', 'retry-loop': 'retry loop', revisits: 'worker revisited'};
const store = values['no-otel-store'] ? undefined : new OtelStore({dir: values['otel-dir'], retentionDays: Number(values['otel-retention'])});
const otel = new OtelLive({maxGap: Number(values['max-gap']) * 1000, store, onRun: alerter.enabled ? (run, flags) => {
  const hits = flags.filter(f => alertOn.has(f.flag));
  if (hits.length) alerter.notify({key: 'otel|' + run.id, source: 'otel', kind: hits.map(f => f.flag).join(','),
    title: `${run.service}: ${hits.map(f => FLAG_TITLE[f.flag]).join(', ')}`, text: hits.map(f => f.detail).join('; '), url: base + 'runs.html'});
} : undefined});
const convertOpts = {redact: values.redact, maxGap: Number(values['max-gap']) * 1000};
const registry = new LiveRegistry(claudeDir, convertOpts);
const claudeReport = reportCache(claudeDir);
const routes = [claudeRoutes(claudeDir, convertOpts, registry, claudeReport), otelRoutes(otel, port), alertRoutes(alerter), suggestionRoutes(claudeReport, otel)];
if (alerter.enabled) new ClaudeAlerts(registry, alerter, base);
const server = await startServer({root, port, routes}).catch((e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try --port <other>.` : e.message);
  process.exit(1);
});
const addr = server.address();
console.log(`shadowcortex viewer: http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}/`);
console.log(`Reading Claude Code sessions (read-only) from ${claudeDir}${values.redact ? ', file paths redacted' : ''}`);
console.log(`Receiving OpenTelemetry traces: OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${port}  (OTLP/HTTP, protobuf or JSON)`);
console.log(store ? `Keeping received runs (content-free) in ${store.dir} for ${store.retentionDays} days` : 'Received runs are kept in memory only');
console.log(alerter.enabled ? `Alerts on (${alerter.channels.join(' + ')}) for: ${[...alertOn].join(', ')}; Claude Code retry loops and runaways` : 'Alerts off (enable with --alerts and/or --alert-webhook <url>)');
