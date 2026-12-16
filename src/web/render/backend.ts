// The scene is described as layers of lines and blobs; a backend rasterises them. Both backends receive the
// identical scene, so switching between them is an apples-to-apples comparison.

/** Camera + viewport, in CSS pixels. Screen = (world - cam) * s + size / 2. */
export interface View { x: number; y: number; s: number; W: number; H: number; DPR: number }

/** 0 glow, 1 disc, 2 diamond, 3 ring (p = stroke width, world units), 4 cortex backdrop (ellipse rx, ry). */
export type Shape = 0 | 1 | 2 | 3 | 4;
export const GLOW = 0, DISC = 1, DIAMOND = 2, RING = 3, BACKDROP = 4;

export interface Backend {
  readonly kind: 'gl' | '2d';
  begin(view: View): void;
  /** Start a new layer. additive = colours add up (glows, pulses); otherwise normal alpha blending. */
  layer(additive: boolean): void;
  /** w = line width in CSS pixels (independent of zoom). */
  line(x0: number, y0: number, x1: number, y1: number, w: number, col: string, a: number): void;
  /** Radii in world units. */
  blob(x: number, y: number, rx: number, ry: number, shape: Shape, col: string, a: number, p?: number): void;
  end(): void;
  /** Block until the frame is actually rendered (benchmarks only). */
  sync(): void;
  resize?(w: number, h: number): void;
}
