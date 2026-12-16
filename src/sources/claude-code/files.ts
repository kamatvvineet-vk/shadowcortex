// Finding and tailing Claude Code session logs. Read-only: files are opened for reading and never written,
// locked or moved. Polling (not watching) keeps behaviour identical across platforms.
import {open, readdir, readFile, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, join} from 'node:path';
import {parseLines, type CCRecord, type RecordSource} from './convert.ts';

export const defaultProjectsDir = (): string => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');

export interface SessionInfo {
  id: string;
  project: string;
  /** Short title Claude Code generated for the session, if any (shown only in the local viewer). */
  title: string | null;
  file: string;
  start: number | null;
  mtime: number;
  size: number;
}

const infoCache = new Map<string, {key: string; info: SessionInfo}>();

/** All sessions under the projects dir, most recently active first. Reads only the first 256 KB of each file. */
export async function listSessions(dir = defaultProjectsDir()): Promise<SessionInfo[]> {
  const out: SessionInfo[] = [];
  const projects = await readdir(dir, {withFileTypes: true}).catch(() => []);
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const pdir = join(dir, p.name);
    for (const f of await readdir(pdir).catch(() => [] as string[])) {
      if (!f.endsWith('.jsonl')) continue;
      const file = join(pdir, f), st = await stat(file).catch(() => null); if (!st) continue;
      const key = `${st.mtimeMs}|${st.size}`, cached = infoCache.get(file);
      if (cached?.key === key) { out.push(cached.info); continue; }
      const head = parseLines(await readRange(file, 0, Math.min(st.size, 256 * 1024)));
      const cwd = head.find(r => r.cwd)?.cwd ?? p.name;
      const ts = head.find(r => r.timestamp)?.timestamp;
      const title = (head.find(r => r.type === 'ai-title') as {aiTitle?: string} | undefined)?.aiTitle ?? null;
      const info: SessionInfo = {id: basename(f, '.jsonl'), project: cwd.split('/').filter(Boolean).pop() ?? p.name, title,
        file, start: ts ? Date.parse(ts) : null, mtime: st.mtimeMs, size: st.size};
      infoCache.set(file, {key, info}); out.push(info);
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Subagent logs for a session live next to it: <project>/<session>/subagents/agent-<id>.jsonl, with an optional
 *  agent-<id>.meta.json naming the tool call that spawned it (toolUseId), which lets us bind it exactly. */
export async function subagentFiles(session: SessionInfo): Promise<{file: string; agentKey: string; toolUseId?: string}[]> {
  const dir = join(session.file.slice(0, -'.jsonl'.length), 'subagents');
  const names = await readdir(dir).catch(() => [] as string[]);
  return Promise.all(names.filter(n => n.endsWith('.jsonl')).map(async n => {
    const agentKey = basename(n, '.jsonl').replace(/^agent-/, '');
    const meta = await readFile(join(dir, `agent-${agentKey}.meta.json`), 'utf8').then(JSON.parse).catch(() => null);
    const toolUseId = typeof meta?.toolUseId === 'string' ? meta.toolUseId as string : undefined;
    return toolUseId ? {file: join(dir, n), agentKey, toolUseId} : {file: join(dir, n), agentKey};
  }));
}

async function readBytes(file: string, start: number, end: number): Promise<Buffer> {
  if (end <= start) return Buffer.alloc(0);
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const {bytesRead} = await fh.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead);
  } finally { await fh.close(); }
}
const readRange = async (file: string, start: number, end: number) => (await readBytes(file, start, end)).toString('utf8');

/** Reads only what was appended since the last call. Holds back a trailing partial line until it is complete. */
export class FileCursor {
  private offset = 0; private partial = Buffer.alloc(0);
  readonly file: string; readonly src: RecordSource;
  constructor(file: string, src: RecordSource) { this.file = file; this.src = src; }
  async readNew(): Promise<CCRecord[]> {
    const st = await stat(this.file).catch(() => null);
    if (!st) return [];
    if (st.size < this.offset) { this.offset = 0; this.partial = Buffer.alloc(0); } // file was truncated or replaced
    if (st.size === this.offset) return [];
    const buf = Buffer.concat([this.partial, await readBytes(this.file, this.offset, st.size)]);
    this.offset = st.size;
    const cut = buf.lastIndexOf(0x0a); // split on bytes, so a multi-byte character is never cut in half
    this.partial = cut < 0 ? buf : buf.subarray(cut + 1);
    return cut < 0 ? [] : parseLines(buf.subarray(0, cut).toString('utf8'));
  }
}
