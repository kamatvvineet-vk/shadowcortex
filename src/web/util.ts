// Small DOM, formatting and colour helpers shared by the viewer modules.
import type {AnomalyType} from '../core/index.ts';

export const $ = <T extends HTMLElement = HTMLElement>(s: string): T => {
  const el = document.querySelector<T>(s);
  if (!el) throw new Error(`missing element ${s}`);
  return el;
};
export const esc = (s: unknown): string => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]!));
export const fmtT = (t: number): string => (Math.max(0, t) / 1000).toFixed(1) + 's';
export const fmtTok = (n: number): string => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));

export const TEAM_COL = ['#7cc4ff', '#5eead4', '#b48cff', '#ffb454', '#ff8fab', '#9ef01a', '#f9e27d', '#38bdf8', '#fca5a5', '#a3e635', '#f472b6', '#c084fc'];
export const KIND_COL: Record<string, string> = {delegate: '#7cc4ff', plan: '#e2e8f0', report: '#9ef01a', review: '#b48cff', fix: '#c4b5fd',
  challenge: '#ffb454', claim: '#f9e27d', query: '#5eead4', reply: '#2dd4bf', take: '#fb923c', consult: '#cbd5e1', post: '#fde68a',
  prompt: '#f9e27d', handoff: '#c4b5fd', call: '#7cc4ff', result: '#5eead4', read: '#38bdf8', write: '#ffb454', error: '#ff3b3b'};
export type HighlightKind = 'back' | 'fwd' | 'lineage' | 'nbr' | 'path' | 'motif' | 'res';
export const HL_COL: Record<HighlightKind, string> = {back: '#7dd3fc', fwd: '#fbbf24', lineage: '#c4b5fd', nbr: '#e2e8f0', path: '#a3e635', motif: '#f5c451', res: '#5eead4'};
/** Severity order: lower number wins when an agent is in several anomalies. */
export const ANOM: Record<AnomalyType, number> = {runaway: 1, seizure: 2, stalled: 3, duplicate: 4};
export const ANOM_NAMES = Object.keys(ANOM) as AnomalyType[];
export const ANOM_COL: Record<AnomalyType, string> = {runaway: '#ff3b3b', seizure: '#ff4fd8', stalled: '#9ca3af', duplicate: '#ff9f1c'};

export function rgba(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`;
}
const rgbCache = new Map<string, [number, number, number]>();
/** Hex colour as 0..1 floats (for WebGL). */
export function rgbOf(hex: string): [number, number, number] {
  let c = rgbCache.get(hex);
  if (!c) { const n = parseInt(hex.slice(1), 16); rgbCache.set(hex, c = [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]); }
  return c;
}
const spriteCache = new Map<string, HTMLCanvasElement>();
/** Pre-rendered radial glow, used by the Canvas 2D backend. */
export function sprite(col: string): HTMLCanvasElement {
  let c = spriteCache.get(col);
  if (c) return c;
  c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d')!, gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, rgba(col, 1)); gr.addColorStop(0.25, rgba(col, 0.45)); gr.addColorStop(1, rgba(col, 0));
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  spriteCache.set(col, c);
  return c;
}
