// GET /api/suggestions[?source=claude|otel] -> ranked suggested fixes (see sources/suggest.ts). Read-only.
import type {Route} from './server.ts';
import type {Report} from '../sources/claude-code/report.ts';
import type {OtelLive} from '../sources/otel/live.ts';
import {rank, suggestFromClaude, suggestFromRuns, type Suggestion} from '../sources/suggest.ts';

export function suggestionRoutes(claudeReport: () => Promise<Report>, otel: OtelLive): Route {
  return async (_req, res, url) => {
    if (url.pathname !== '/api/suggestions') return false;
    const want = url.searchParams.get('source');
    const out: Suggestion[] = [];
    if (want !== 'otel') out.push(...suggestFromClaude(await claudeReport()));
    if (want !== 'claude') out.push(...suggestFromRuns(await otel.runsReport()));
    res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(rank(out)));
    return true;
  };
}
