// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The pace of the flow of the BOTS screen (src/components/bots/BotsFlow.tsx), from the keyframes of the approved layout
// v130/design/bots-main.dc.html (go, stop, tag; owner 21.12). Pure: tests/v130-anim.test.mjs.

import type { Pulse } from "./botsDesk";

/** the gate's place on a lane, as a part of its width */
export const GATE = 0.49;

/** The pace of the layout's keyframes (bots-main.dc.html: go, stop, tag), as parts of one 4.6 s pass. */
export const FLOW = {
  flyMs: 4_600,
  fade: 0.08,
  from: 0.02,
  to: 0.97,
  gateAt: 0.48,
  redBy: 0.55,
  tag: [0.5, 0.58, 0.88, 1] as const,
  perLane: 6,
  gapMs: 600,
  waiting: 2,
  badgeMs: 2_500,
};
/**
 * A pulse joins a lane's queue (oldest first). Past `cap` waiting the oldest is skipped, never hurried, but never a refusal while anything
 * else waits: on a busy lane the newer orders pushed a refusal out before its turn and "✕ stopped" never showed (film v4, 21.12). Returns
 * how many were skipped.
 */
export function admit(waiting: Pulse[], p: Pulse, cap: number = FLOW.waiting): number {
  waiting.push(p);
  let skipped = 0;
  while (waiting.length > cap) {
    const i = waiting.findIndex((w) => w.kind !== "refusal");
    waiting.splice(i < 0 ? 0 : i, 1);
    skipped += 1;
  }
  return skipped;
}
/**
 * The lanes whose refusal stands at the gate with its tag now ("✕ stopped · ETH · rule markets"), each with that refusal: while it does,
 * the tag is the lane's words, and a newer event's words are not printed over it (film v4, 21.12: "HYPE sell order" overprinted it).
 */
export function taggedLanes<T extends { id: number; pulse: Pulse; start: number }>(flying: T[], now: number): Map<number, Pulse> {
  const out = new Map<number, Pulse>();
  for (const f of flying) {
    const t = (now - f.start) / FLOW.flyMs;
    if (f.pulse.kind !== "refusal" || t < 0 || t >= 1) continue;
    if (flowPoint("refusal", t).tag > 0) out.set(f.id, f.pulse);
  }
  return out;
}
/** CSS's ease-out, cubic-bezier(0, 0, .58, 1), solved for x by bisection: the layout's stop keyframes run on it. */
export function easeOut(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const at = (a: number, b: number, s: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 30; k += 1) {
    const mid = (lo + hi) / 2;
    if (at(0, 0.58, mid) < x) lo = mid;
    else hi = mid;
  }
  return at(0, 1, (lo + hi) / 2);
}

/** Where a dot is and how much of it shows, at the part `t` (0..1) of its pass, as parts of the lane's width; a refusal's red and its tag. */
export function flowPoint(kind: Pulse["kind"], t: number): { x: number; alpha: number; red: number; tag: number } {
  const ramp = (a: number, b: number, v: number) => Math.max(0, Math.min(1, (v - a) / (b - a)));
  if (kind !== "refusal") {
    const [from, to] = kind === "fill" ? [FLOW.to, FLOW.from] : [FLOW.from, FLOW.to];
    const alpha = Math.min(ramp(0, FLOW.fade, t), 1 - ramp(1 - FLOW.fade, 1, t));
    return { x: from + (to - from) * t, alpha, red: 0, tag: 0 };
  }
  const [a, b, c, d] = FLOW.tag;
  const x = FLOW.from + (GATE - FLOW.from) * easeOut(ramp(0, FLOW.gateAt, t));
  const alpha = Math.min(easeOut(ramp(0, 0.1, t)), 1 - easeOut(ramp(FLOW.redBy, 1, t)));
  const tag = Math.min(ramp(a, b, t), 1 - ramp(c, d, t));
  return { x, alpha, red: easeOut(ramp(FLOW.gateAt, FLOW.redBy, t)), tag };
}
