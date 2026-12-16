// WebGL2 backend: every line and blob is one instance of a unit quad. The scene is uploaded once per frame and
// drawn with a handful of instanced calls (one per layer and primitive type), antialiased in the shaders.
import {rgbOf} from '../util.ts';
import type {Backend, Shape, View} from './backend.ts';

const HDR = '#version 300 es\nprecision highp float;\nuniform vec3 cam; uniform vec2 view;\n';
const LINE_VS = HDR + `layout(location=0) in vec2 q; layout(location=1) in vec4 seg; layout(location=2) in vec4 col; layout(location=3) in float w;
out vec4 vCol; out float vAcross; out float vHalf;
void main() {
  vec2 a = (seg.xy - cam.xy) * cam.z, b = (seg.zw - cam.xy) * cam.z, d = b - a;
  float len = length(d); vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0), nrm = vec2(-dir.y, dir.x);
  float ww = max(w, 1.0), hw = ww * 0.5 + 0.75;
  vec2 p = mix(a, b, q.x) + nrm * q.y * hw;
  gl_Position = vec4(p.x / view.x * 2.0, -p.y / view.y * 2.0, 0.0, 1.0);
  vCol = vec4(col.rgb, col.a * min(w, 1.0)); vAcross = q.y * hw; vHalf = ww * 0.5;
}`;
const LINE_FS = HDR + `in vec4 vCol; in float vAcross; in float vHalf; out vec4 o;
void main() { o = vec4(vCol.rgb, vCol.a * clamp(vHalf + 0.5 - abs(vAcross), 0.0, 1.0)); }`;
const BLOB_VS = HDR + `layout(location=0) in vec2 q; layout(location=1) in vec4 geo; layout(location=2) in vec4 col; layout(location=3) in vec2 sp;
out vec2 vUV; out vec4 vCol; flat out int vShape; out float vP; out float vPx;
void main() {
  vec2 c = (geo.xy - cam.xy) * cam.z, r = geo.zw * cam.z;
  vec2 p = c + q * (r + 1.0);
  gl_Position = vec4(p.x / view.x * 2.0, -p.y / view.y * 2.0, 0.0, 1.0);
  vUV = q * (r + 1.0) / r; vCol = col; vShape = int(sp.x + 0.5); vPx = 1.0 / max(r.x, 1e-3); vP = sp.y / max(geo.z, 1e-6);
}`;
const BLOB_FS = HDR + `in vec2 vUV; in vec4 vCol; flat in int vShape; in float vP; in float vPx; out vec4 o;
void main() {
  float d = length(vUV), a;
  if (vShape == 0) a = d < 0.25 ? mix(1.0, 0.45, d / 0.25) : mix(0.45, 0.0, clamp((d - 0.25) / 0.75, 0.0, 1.0));
  else if (vShape == 1) a = clamp((1.0 - d) / vPx + 0.5, 0.0, 1.0);
  else if (vShape == 2) a = clamp((1.0 - abs(vUV.x) - abs(vUV.y)) / vPx + 0.5, 0.0, 1.0);
  else if (vShape == 3) { float hw = max(vP * 0.5, vPx * 0.5); a = clamp((hw - abs(d - (1.0 - vP * 0.5))) / vPx + 0.5, 0.0, 1.0); }
  else a = d < 0.7 ? mix(0.16, 0.07, d / 0.7) : mix(0.07, 0.0, clamp((d - 0.7) / 0.3, 0.0, 1.0));
  if (a <= 0.0) discard;
  o = vec4(vCol.rgb, vCol.a * a);
}`;

export interface GLBackend extends Backend { readonly gl: WebGL2RenderingContext; gpuName(): string }

/** Returns null when WebGL2 is unavailable or the shaders fail; callers then fall back to Canvas 2D. */
export function createWebGL(canvas: HTMLCanvasElement, onLost: () => void): GLBackend | null {
  const gl = canvas.getContext('webgl2', {antialias: false, alpha: false, premultipliedAlpha: false, powerPreference: 'high-performance'});
  if (!gl) return null;
  type Prog = {p: WebGLProgram; cam: WebGLUniformLocation | null; view: WebGLUniformLocation | null};
  const prog = (vs: string, fs: string): Prog => {
    const p = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const sh = gl.createShader(type)!; gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader error');
      gl.attachShader(p, sh);
    }
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error');
    return {p, cam: gl.getUniformLocation(p, 'cam'), view: gl.getUniformLocation(p, 'view')};
  };
  let PL: Prog, PB: Prog;
  try { PL = prog(LINE_VS, LINE_FS); PB = prog(BLOB_VS, BLOB_FS); } catch (e) { console.warn('WebGL unavailable, using Canvas 2D', e); return null; }

  type Attr = [loc: number, size: number, offset: number];
  type Vao = {vao: WebGLVertexArrayObject; ibuf: WebGLBuffer; layout: Attr[]; stride: number};
  const mkVao = (corners: number[], ibuf: WebGLBuffer, layout: Attr[], stride: number): Vao => {
    const vao = gl.createVertexArray()!; gl.bindVertexArray(vao);
    const qb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, qb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, ibuf);
    for (const [loc] of layout) { gl.enableVertexAttribArray(loc); gl.vertexAttribDivisor(loc, 1); }
    gl.bindVertexArray(null);
    return {vao, ibuf, layout, stride};
  };
  const LS = 9, BS = 10; // floats per instance
  const lineBuf = gl.createBuffer()!, blobBuf = gl.createBuffer()!;
  const VL = mkVao([0, -1, 1, -1, 0, 1, 1, 1], lineBuf, [[1, 4, 0], [2, 4, 16], [3, 1, 32]], LS * 4);
  const VB = mkVao([-1, -1, 1, -1, -1, 1, 1, 1], blobBuf, [[1, 4, 0], [2, 4, 16], [3, 2, 32]], BS * 4);

  let LB = new Float32Array(LS * 8192), BB = new Float32Array(BS * 8192), nl = 0, nb = 0, additive = false, lost = false;
  type Seg = {type: 0 | 1; add: boolean; start: number; n: number};
  const segs: Seg[] = []; let cur: Seg | null = null;
  const seg = (type: 0 | 1) => { if (!cur || cur.type !== type) segs.push(cur = {type, add: additive, start: type ? nb : nl, n: 0}); cur.n++; };
  let view: View = {x: 0, y: 0, s: 1, W: 1, H: 1, DPR: 1};
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; onLost(); });

  return {
    kind: 'gl', gl,
    gpuName() { const ext = gl.getExtension('WEBGL_debug_renderer_info'); return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)); },
    resize(w, h) { canvas.width = w; canvas.height = h; },
    begin(v) { view = v; nl = nb = 0; segs.length = 0; cur = null; additive = false; },
    layer(a) { additive = a; cur = null; },
    line(x0, y0, x1, y1, w, col, a) {
      if ((nl + 1) * LS > LB.length) { const n = new Float32Array(LB.length * 2); n.set(LB); LB = n; }
      const c = rgbOf(col), o = nl * LS;
      LB[o] = x0; LB[o + 1] = y0; LB[o + 2] = x1; LB[o + 3] = y1; LB[o + 4] = c[0]; LB[o + 5] = c[1]; LB[o + 6] = c[2]; LB[o + 7] = a; LB[o + 8] = w;
      seg(0); nl++;
    },
    blob(x: number, y: number, rx: number, ry: number, shape: Shape, col: string, a: number, p = 0) {
      if ((nb + 1) * BS > BB.length) { const n = new Float32Array(BB.length * 2); n.set(BB); BB = n; }
      const c = rgbOf(col), o = nb * BS;
      BB[o] = x; BB[o + 1] = y; BB[o + 2] = rx; BB[o + 3] = ry; BB[o + 4] = c[0]; BB[o + 5] = c[1]; BB[o + 6] = c[2]; BB[o + 7] = a; BB[o + 8] = shape; BB[o + 9] = p;
      seg(1); nb++;
    },
    end() {
      if (lost) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(5 / 255, 7 / 255, 12 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf); gl.bufferData(gl.ARRAY_BUFFER, LB.subarray(0, nl * LS), gl.STREAM_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, blobBuf); gl.bufferData(gl.ARRAY_BUFFER, BB.subarray(0, nb * BS), gl.STREAM_DRAW);
      for (const P of [PL, PB]) { gl.useProgram(P.p); gl.uniform3f(P.cam, view.x, view.y, view.s); gl.uniform2f(P.view, view.W, view.H); }
      let last: Prog | null = null;
      for (const sg of segs) {
        const P = sg.type ? PB : PL, V = sg.type ? VB : VL;
        if (P !== last) { gl.useProgram(P.p); gl.bindVertexArray(V.vao); gl.bindBuffer(gl.ARRAY_BUFFER, V.ibuf); last = P; }
        gl.blendFunc(gl.SRC_ALPHA, sg.add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
        const base = sg.start * V.stride;
        for (const [loc, n, off] of V.layout) gl.vertexAttribPointer(loc, n, gl.FLOAT, false, V.stride, base + off);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sg.n);
      }
      gl.bindVertexArray(null);
    },
    sync() { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); },
  };
}
