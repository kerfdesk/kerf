// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The path of a comet on Orders in flight (owner 21.12, from v130/design/bots-orders-in-flight): a true curve, not two straight pieces
// with a kink at the top. A quadratic Bézier from the bot's box to its price whose highest point is 26 px over the higher of the two ends,
// at 35 % of the way across; the comet's bar turns with the curve. The flight is cut into keyframes of equal length along the curve, each
// with the bar's angle, so one easing over the whole flight (cubic-bezier(.45,.05,.3,1)) sets the pace and the bar never turns in a jump.
// Pure: tests/v130-anim.test.mjs.

export interface Point {
  x: number;
  y: number;
}

export interface PathFrame extends Point {
  /** the bar's angle along the curve, degrees, kept continuous from frame to frame (a sale flies at about 180) */
  angle: number;
  /** the part of the curve's length behind this frame, 0..1: the keyframe's offset */
  offset: number;
}

/** The pace of the layout (bots-orders-in-flight.dc.html, keyframes buy/sell, ring and lab), owner 21.12. */
export const COMET = {
  flyMs: 2_300,
  fadeMs: 400,
  /** the comet shows over its first 0.3 s (6 % of the layout's 5 s) */
  showMs: 300,
  easing: "cubic-bezier(.45,.05,.3,1)",
  lift: 26,
  apexAt: 0.35,
  frames: 32,
  /** comets of one batch leave at least this far apart, and no more than `flying` are in the air */
  gapMs: 400,
  flying: 8,
  ringMs: 1_000,
  labelMs: 1_900,
};

/**
 * The control point of a quadratic Bézier from `a` to `b` whose highest point (smallest y: the screen's y grows down) is `apex`.
 * `apex.y` must be above both ends. With d0, d2 the heights of the ends under the apex, the highest point is at t* = √d0 / (√d0 + √d2), the
 * control point's y is apex.y − √(d0·d2), and its x puts the curve through apex.x at t*.
 */
export function apexControl(a: Point, b: Point, apex: Point): Point {
  const d0 = a.y - apex.y;
  const d2 = b.y - apex.y;
  if (!(d0 > 0 && d2 > 0)) throw new Error("the apex must be above both ends");
  const t = Math.sqrt(d0) / (Math.sqrt(d0) + Math.sqrt(d2));
  const y = apex.y - Math.sqrt(d0 * d2);
  const x = (apex.x - (1 - t) ** 2 * a.x - t * t * b.x) / (2 * t * (1 - t));
  return { x, y };
}

const at = (a: Point, c: Point, b: Point, t: number): Point => ({
  x: (1 - t) ** 2 * a.x + 2 * t * (1 - t) * c.x + t * t * b.x,
  y: (1 - t) ** 2 * a.y + 2 * t * (1 - t) * c.y + t * t * b.y,
});

const slope = (a: Point, c: Point, b: Point, t: number): Point => ({
  x: 2 * (1 - t) * (c.x - a.x) + 2 * t * (b.x - c.x),
  y: 2 * (1 - t) * (c.y - a.y) + 2 * t * (b.y - c.y),
});

/**
 * How many rows the book's ladder moved between two looks (`after[i + k] === before[i]`), when the mid moved: the shift of up to `most`
 * rows that lines up more prices than none does, and at least half of them; 0 when the ladder only changed in place.
 */
export function ladderShift(before: number[], after: number[], most = 3): number {
  const same = (k: number) => before.reduce((n, p, i) => n + (after[i + k] === p ? 1 : 0), 0);
  const still = same(0);
  let best = 0;
  let hits = still;
  for (let k = -most; k <= most; k += 1) {
    if (k === 0) continue;
    const n = same(k);
    if (n > hits) [best, hits] = [k, n];
  }
  return best !== 0 && hits >= Math.min(before.length, after.length) / 2 ? best : 0;
}

/** The comet's curve from `a` to `b`: the apex `lift` px over the higher end at `apexAt` of the way across. */
export function cometCurve(a: Point, b: Point, lift = COMET.lift, apexAt = COMET.apexAt): { a: Point; c: Point; b: Point; apex: Point } {
  const apex = { x: a.x + (b.x - a.x) * apexAt, y: Math.min(a.y, b.y) - lift };
  return { a, c: apexControl(a, b, apex), b, apex };
}

/** `frames` keyframes of equal length along the curve from `a` to `b` (at least 24), each with the bar's angle. */
export function cometFrames(a: Point, b: Point, frames = COMET.frames): PathFrame[] {
  const n = Math.max(24, frames);
  const { c } = cometCurve(a, b);
  const SAMPLES = 400;
  const length: number[] = [0];
  let prev = a;
  for (let k = 1; k <= SAMPLES; k += 1) {
    const p = at(a, c, b, k / SAMPLES);
    length.push(length[k - 1] + Math.hypot(p.x - prev.x, p.y - prev.y));
    prev = p;
  }
  const total = length[SAMPLES] || 1;
  const out: PathFrame[] = [];
  let j = 0;
  let last: number | null = null;
  for (let k = 0; k < n; k += 1) {
    const want = (k / (n - 1)) * total;
    while (j < SAMPLES && length[j + 1] < want) j += 1;
    const span = length[Math.min(SAMPLES, j + 1)] - length[j] || 1;
    const t = Math.min(1, (j + (want - length[j]) / span) / SAMPLES);
    const p = at(a, c, b, t);
    const d = slope(a, c, b, t);
    let angle = (Math.atan2(d.y, d.x) * 180) / Math.PI;
    if (last !== null) while (angle - last > 180) angle -= 360;
    if (last !== null) while (last - angle > 180) angle += 360;
    last = angle;
    out.push({ x: p.x, y: p.y, angle, offset: k / (n - 1) });
  }
  return out;
}
