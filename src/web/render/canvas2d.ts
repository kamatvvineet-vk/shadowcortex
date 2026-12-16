// Canvas 2D backend: batches lines and fills into Path2D objects per colour/alpha/width.
import {rgba, sprite} from '../util.ts';
import type {Backend, Shape, View} from './backend.ts';

export function createCanvas2D(ctx: CanvasRenderingContext2D): Backend {
  type Batch = {p: Path2D; style: string; w: number};
  const lines = new Map<string, Batch>(), fills = new Map<string, Batch>(), rings = new Map<string, Batch>();
  let view: View = {x: 0, y: 0, s: 1, W: 0, H: 0, DPR: 1}, lk = '', lb: Batch | null = null;
  const flush = () => {
    ctx.globalAlpha = 1;
    for (const b of lines.values()) { ctx.lineWidth = b.w / view.s; ctx.strokeStyle = b.style; ctx.stroke(b.p); }
    for (const b of rings.values()) { ctx.lineWidth = b.w; ctx.strokeStyle = b.style; ctx.stroke(b.p); }
    for (const b of fills.values()) { ctx.fillStyle = b.style; ctx.fill(b.p); }
    lines.clear(); fills.clear(); rings.clear(); lk = ''; lb = null;
  };
  const batch = (m: Map<string, Batch>, key: string, style: string, w = 0) => {
    let b = m.get(key); if (!b) m.set(key, b = {p: new Path2D(), style, w}); return b;
  };
  return {
    kind: '2d',
    begin(v) {
      view = v;
      ctx.setTransform(v.DPR, 0, 0, v.DPR, 0, 0); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.fillStyle = '#05070c'; ctx.fillRect(0, 0, v.W, v.H);
      ctx.setTransform(v.DPR * v.s, 0, 0, v.DPR * v.s, v.DPR * (v.W / 2 - v.x * v.s), v.DPR * (v.H / 2 - v.y * v.s));
    },
    layer(additive) { flush(); ctx.globalCompositeOperation = additive ? 'lighter' : 'source-over'; },
    line(x0, y0, x1, y1, w, col, a) {
      const key = col + a + '|' + w;
      if (key !== lk || !lb) { lk = key; lb = batch(lines, key, rgba(col, a), w); }
      lb.p.moveTo(x0, y0); lb.p.lineTo(x1, y1);
    },
    blob(x: number, y: number, rx: number, ry: number, shape: Shape, col: string, a: number, p = 0) {
      if (shape === 0) { ctx.globalAlpha = a; ctx.drawImage(sprite(col), x - rx, y - rx, rx * 2, rx * 2); ctx.globalAlpha = 1; }
      else if (shape === 1) { const b = batch(fills, col + a, rgba(col, a)); b.p.moveTo(x + rx, y); b.p.arc(x, y, rx, 0, Math.PI * 2); }
      else if (shape === 2) { const b = batch(fills, col + a, rgba(col, a)); b.p.moveTo(x, y - rx); b.p.lineTo(x + rx, y); b.p.lineTo(x, y + rx); b.p.lineTo(x - rx, y); b.p.closePath(); }
      else if (shape === 3) { const b = batch(rings, col + a + '|' + p, rgba(col, a), p); b.p.moveTo(x + rx, y); b.p.arc(x, y, rx, 0, Math.PI * 2); }
      else {
        ctx.save(); ctx.translate(x, y); ctx.scale(1, ry / rx);
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        g.addColorStop(0, 'rgba(40,70,120,0.16)'); g.addColorStop(0.7, 'rgba(30,50,90,0.07)'); g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      }
    },
    end() { flush(); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1; },
    sync() { ctx.getImageData(0, 0, 1, 1); },
  };
}
