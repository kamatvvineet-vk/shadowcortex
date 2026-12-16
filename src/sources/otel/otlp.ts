// OTLP/HTTP trace payloads (ExportTraceServiceRequest) -> plain spans. Accepts both encodings exporters use:
// JSON (application/json) and protobuf (application/x-protobuf, the default for Python/Go exporters).
// The protobuf reader is a minimal hand-written decoder for just the trace schema, so there are no dependencies.
//
// Only what the converter needs is kept: ids, parent, name, times, status, and attributes. Span events and links
// (which can hold prompt/completion text in some instrumentations) are skipped entirely, and attributes are reduced
// to an allow-list of names, kinds and counts as each span is decoded - see scrub(). Frameworks add their own fields
// (e.g. CrewAI's crew_tasks holds task text), so anything not explicitly needed is dropped. Tool arguments survive
// only as a hash, for retry-loop detection.

export type AttrValue = string | number | boolean | AttrValue[] | null;
/** FNV-1a; fingerprints only. Not cryptographic. */
export function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** The only attributes kept: what the converter reads (kinds, names, models, token counts). Everything else goes. */
const KEEP = new Set(['openinference.span.kind', 'gen_ai.operation.name', 'gen_ai.agent.name', 'agent.name', 'graph.node.id',
  'gen_ai.tool.name', 'tool.name', 'gen_ai.request.model', 'gen_ai.response.model', 'llm.model_name',
  'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'llm.token_count.prompt', 'llm.token_count.completion',
  // derived by scrub() itself
  'shadow.args_hash', 'langgraph.node', 'langgraph.step', 'langgraph.depth', 'crewai.coworker']);
const HASHED = ['gen_ai.tool.call.arguments', 'input.value'];
/** Drop content-bearing attributes; keep a hash of tool arguments and the LangGraph routing fields from metadata. */
export function scrub(attrs: Record<string, AttrValue>): Record<string, AttrValue> {
  for (const k of HASHED) if (typeof attrs[k] === 'string') { attrs['shadow.args_hash'] = fnv(attrs[k] as string); break; }
  // CrewAI delegates through a "Delegate work to coworker" / "Ask question to coworker" tool; the coworker's role is a
  // routing name (like a LangGraph node), so keep just that field. The task text in the same input is dropped below.
  if (typeof attrs['tool.name'] === 'string' && /coworker/i.test(attrs['tool.name'] as string) && typeof attrs['input.value'] === 'string') {
    const role = findString(attrs['input.value'] as string, 'coworker');
    if (role && role.length <= 80) attrs['crewai.coworker'] = role;
  }
  if (typeof attrs.metadata === 'string') {
    try {
      const m = JSON.parse(attrs.metadata as string) as Record<string, unknown>;
      if (typeof m.langgraph_node === 'string') attrs['langgraph.node'] = m.langgraph_node;
      if (typeof m.langgraph_step === 'number') attrs['langgraph.step'] = m.langgraph_step;
      if (typeof m.langgraph_checkpoint_ns === 'string') attrs['langgraph.depth'] = m.langgraph_checkpoint_ns.split('|').filter(Boolean).length;
    } catch { /* not JSON: ignore */ }
  }
  for (const k of Object.keys(attrs)) if (!KEEP.has(k)) delete attrs[k];
  for (const k of ['gen_ai.agent.name', 'agent.name', 'graph.node.id', 'gen_ai.tool.name', 'tool.name']) // names, not prose
    if (typeof attrs[k] === 'string' && (attrs[k] as string).length > 120) delete attrs[k];
  return attrs;
}

/** The first string value of `key` anywhere in a JSON document (depth-limited), or undefined. */
function findString(json: string, key: string): string | undefined {
  let doc: unknown; try { doc = JSON.parse(json); } catch { return undefined; }
  const walk = (v: unknown, d: number): string | undefined => {
    if (!v || typeof v !== 'object' || d > 6) return undefined;
    for (const [k, x] of Object.entries(v)) {
      if (k === key && typeof x === 'string') return x;
      const r = walk(x, d + 1); if (r) return r;
    }
    return undefined;
  };
  return walk(doc, 0);
}

export interface Span {
  traceId: string; spanId: string; parentId?: string; name: string;
  /** Wall-clock milliseconds. */
  start: number; end: number;
  error: boolean; attrs: Record<string, AttrValue>; service: string;
}

// ---------- JSON ----------
type JsonAny = {stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number; arrayValue?: {values?: JsonAny[]}; kvlistValue?: unknown; bytesValue?: string};
type JsonKV = {key?: string; value?: JsonAny};
const jsonVal = (v: JsonAny | undefined): AttrValue => {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(jsonVal);
  return null; // kvlist / bytes: not needed
};
const jsonAttrs = (kv: JsonKV[] | undefined): Record<string, AttrValue> => Object.fromEntries((kv ?? []).filter(x => x.key).map(x => [x.key!, jsonVal(x.value)]));
/** OTLP JSON ids are hex; some SDKs send base64 instead. Normalise to lower-case hex. */
const jsonId = (s: unknown): string | undefined => {
  if (typeof s !== 'string' || !s) return undefined;
  if (/^[0-9a-fA-F]+$/.test(s) && (s.length === 16 || s.length === 32)) return s.toLowerCase();
  try { return Buffer.from(s, 'base64').toString('hex') || undefined; } catch { return undefined; }
};
const nanosToMs = (v: unknown): number => typeof v === 'string' ? Number(BigInt(v) / 1000n) / 1000 : typeof v === 'number' ? v / 1e6 : NaN;

export function decodeJson(body: unknown): Span[] {
  const out: Span[] = [];
  const req = body as {resourceSpans?: {resource?: {attributes?: JsonKV[]}; scopeSpans?: {spans?: Record<string, unknown>[]}[]}[]};
  for (const rs of req?.resourceSpans ?? []) {
    const res = jsonAttrs(rs.resource?.attributes), service = String(res['service.name'] ?? 'unknown service');
    for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) {
      const traceId = jsonId(s.traceId), spanId = jsonId(s.spanId); if (!traceId || !spanId) continue;
      const code = (s.status as {code?: number | string} | undefined)?.code;
      const sp: Span = {traceId, spanId, name: String(s.name ?? ''), start: nanosToMs(s.startTimeUnixNano), end: nanosToMs(s.endTimeUnixNano),
        error: code === 2 || code === 'STATUS_CODE_ERROR', attrs: scrub(jsonAttrs(s.attributes as JsonKV[])), service};
      const parent = jsonId(s.parentSpanId); if (parent) sp.parentId = parent;
      out.push(sp);
    }
  }
  return out;
}

// ---------- protobuf ----------
class Reader {
  pos = 0;
  readonly buf: Uint8Array; readonly end: number;
  constructor(buf: Uint8Array, start = 0, end = buf.length) { this.buf = buf; this.pos = start; this.end = end; }
  get done() { return this.pos >= this.end; }
  varint(): bigint {
    let r = 0n, shift = 0n;
    for (;;) {
      if (this.pos >= this.end) throw new Error('truncated varint');
      const b = this.buf[this.pos++]; r |= BigInt(b & 0x7f) << shift; shift += 7n;
      if (!(b & 0x80)) return r;
      if (shift > 70n) throw new Error('bad varint');
    }
  }
  tag(): [number, number] { const t = Number(this.varint()); return [t >>> 3, t & 7]; }
  bytes(): Reader { const n = Number(this.varint()); if (this.pos + n > this.end) throw new Error('truncated'); const r = new Reader(this.buf, this.pos, this.pos + n); this.pos += n; return r; }
  fixed64(): bigint { if (this.pos + 8 > this.end) throw new Error('truncated'); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getBigUint64(0, true); this.pos += 8; return v; }
  double(): number { if (this.pos + 8 > this.end) throw new Error('truncated'); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true); this.pos += 8; return v; }
  skip(wire: number) {
    if (wire === 0) this.varint(); else if (wire === 1) this.pos += 8; else if (wire === 2) this.bytes(); else if (wire === 5) this.pos += 4;
    else throw new Error('unsupported wire type ' + wire);
  }
  str(): string { const r = this.bytes(); return new TextDecoder().decode(r.buf.subarray(r.pos, r.end)); }
  hex(): string { const r = this.bytes(); return Buffer.from(r.buf.subarray(r.pos, r.end)).toString('hex'); }
}
/** Messages are read field by field; unknown fields are skipped. */
function fields(r: Reader, on: (field: number, wire: number) => boolean) {
  while (!r.done) { const [f, w] = r.tag(); if (!on(f, w)) r.skip(w); }
}
function anyValue(r: Reader): AttrValue {
  let v: AttrValue = null;
  fields(r, (f, w) => {
    if (f === 1 && w === 2) { v = r.str(); return true; }
    if (f === 2 && w === 0) { v = r.varint() !== 0n; return true; }
    if (f === 3 && w === 0) { v = Number(BigInt.asIntN(64, r.varint())); return true; }
    if (f === 4 && w === 1) { v = r.double(); return true; }
    if (f === 5 && w === 2) { const arr: AttrValue[] = []; const a = r.bytes(); fields(a, (g, gw) => { if (g === 1 && gw === 2) { arr.push(anyValue(a.bytes())); return true; } return false; }); v = arr; return true; }
    return false;
  });
  return v;
}
function keyValue(r: Reader, into: Record<string, AttrValue>) {
  let k = '', v: AttrValue = null;
  fields(r, (f, w) => { if (f === 1 && w === 2) { k = r.str(); return true; } if (f === 2 && w === 2) { v = anyValue(r.bytes()); return true; } return false; });
  if (k) into[k] = v;
}
function span(r: Reader, service: string): Span | null {
  const s: Span = {traceId: '', spanId: '', name: '', start: NaN, end: NaN, error: false, attrs: {}, service};
  fields(r, (f, w) => {
    switch (f) {
      case 1: if (w === 2) { s.traceId = r.hex(); return true; } break;
      case 2: if (w === 2) { s.spanId = r.hex(); return true; } break;
      case 4: if (w === 2) { s.parentId = r.hex() || undefined; return true; } break;
      case 5: if (w === 2) { s.name = r.str(); return true; } break;
      case 7: if (w === 1) { s.start = Number(r.fixed64() / 1000n) / 1000; return true; } break;
      case 8: if (w === 1) { s.end = Number(r.fixed64() / 1000n) / 1000; return true; } break;
      case 9: if (w === 2) { keyValue(r.bytes(), s.attrs); return true; } break;
      case 15: if (w === 2) { const st = r.bytes(); fields(st, (g, gw) => { if (g === 3 && gw === 0) { s.error = st.varint() === 2n; return true; } return false; }); return true; } break;
    }
    return false; // includes 11 events and 13 links: skipped, never decoded
  });
  scrub(s.attrs);
  return s.traceId && s.spanId ? s : null;
}

export function decodeProtobuf(buf: Uint8Array): Span[] {
  const out: Span[] = [], top = new Reader(buf);
  fields(top, (f, w) => {
    if (f !== 1 || w !== 2) return false;
    const rs = top.bytes(), res: Record<string, AttrValue> = {}, scopes: Reader[] = [];
    fields(rs, (g, gw) => {
      if (g === 1 && gw === 2) { const resource = rs.bytes(); fields(resource, (h, hw) => { if (h === 1 && hw === 2) { keyValue(resource.bytes(), res); return true; } return false; }); return true; }
      if (g === 2 && gw === 2) { scopes.push(rs.bytes()); return true; }
      return false;
    });
    const service = String(res['service.name'] ?? 'unknown service');
    for (const ss of scopes) fields(ss, (g, gw) => {
      if (g === 2 && gw === 2) { const sp = span(ss.bytes(), service); if (sp) out.push(sp); return true; }
      return false;
    });
    return true;
  });
  return out;
}
