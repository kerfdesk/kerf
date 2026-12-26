// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Toxicity Guard of the Smart Maker form: its settings as typed, what is wrong with them, the
// `toxicity` object `POST /api/chase/start` takes, and how a running task shows the guard (the
// badge, the readings and the counts). It is experimental and off by default: an A/B run in the
// engine's own simulation did not show a clear edge, and every text of it says so. No DOM and no
// React in here, so it is tested on its own (tests/toxicity.test.mjs).

import type { ChaseToxicity, ToxicityConfig } from "./types";

/** The guard's settings as the form keeps them (text, like every other field of the form). */
export interface ToxicityForm {
  enabled: boolean;
  /** VPIN at or above this, with the book against the order: one tick back */
  vpinHigh: string;
  /** VPIN at or above this, with the book against the order: off the book */
  vpinPause: string;
  /** how far the weighted book imbalance must lean against the order, 0 to 1 */
  obiAgainst: string;
  /** seconds a step back or a pause holds at least */
  holdS: string;
}

/** Off by default, with the core's own defaults. */
export const DEFAULT_TOXICITY: ToxicityForm = { enabled: false, vpinHigh: "0.6", vpinPause: "0.8", obiAgainst: "0.3", holdS: "1.5" };

/** What the core's guard takes besides the four fields of the form. */
export const RETREAT_TICKS = 1;
export const VPIN_RELEASE = 0.1;

export const HOLD_MIN_S = 0.25;
export const HOLD_MAX_S = 30;

export interface ToxicityProblems {
  vpinHigh: string | null;
  vpinPause: string | null;
  obiAgainst: string | null;
  hold: string | null;
}

const number = (text: string): number => (text.trim() === "" ? NaN : Number(text));

/** What is wrong with each field, in the words shown next to it (`null`: fine). */
export function toxicityProblems(form: ToxicityForm): ToxicityProblems {
  const high = number(form.vpinHigh);
  const pause = number(form.vpinPause);
  const against = number(form.obiAgainst);
  const hold = number(form.holdS);
  const fraction = (value: number) => Number.isFinite(value) && value > 0 && value <= 1;
  return {
    vpinHigh: fraction(high) ? null : "above 0, at most 1",
    vpinPause: !fraction(pause) ? "above 0, at most 1" : fraction(high) && pause < high ? "not under VPIN high" : null,
    obiAgainst: fraction(against) ? null : "above 0, at most 1",
    hold: Number.isFinite(hold) && hold >= HOLD_MIN_S && hold <= HOLD_MAX_S ? null : `${HOLD_MIN_S} to ${HOLD_MAX_S} s`,
  };
}

const FIELD_NAME: Record<keyof ToxicityProblems, string> = { vpinHigh: "VPIN high", vpinPause: "VPIN pause", obiAgainst: "Book against", hold: "Hold" };

/** Why the form cannot be sent because of the guard, as a sentence for the start button (`null`: ready, or the guard is off). */
export function toxicityBlocked(form: ToxicityForm): string | null {
  if (!form.enabled) return null;
  const problems = toxicityProblems(form);
  const field = (Object.keys(FIELD_NAME) as (keyof ToxicityProblems)[]).find((name) => problems[name]);
  return field ? `Toxicity Guard, ${FIELD_NAME[field]}: ${problems[field]}.` : null;
}

/** The `toxicity` of a start request; `null` (sent as absent) while the guard is off, or its settings cannot be used. */
export function toxicityConfig(form: ToxicityForm): ToxicityConfig | null {
  if (!form.enabled || toxicityBlocked(form)) return null;
  return {
    enabled: true,
    vpin_high: number(form.vpinHigh),
    vpin_pause: number(form.vpinPause),
    obi_against: number(form.obiAgainst),
    retreat_ticks: RETREAT_TICKS,
    hold_ms: Math.round(number(form.holdS) * 1000),
    vpin_release: VPIN_RELEASE,
    absorption_returns: true,
  };
}

/** The guard in the tuning row's summary: nothing while it is off. */
export function toxicitySummary(form: ToxicityForm): string {
  return form.enabled ? ` · Toxicity ${form.vpinHigh}/${form.vpinPause}` : "";
}

/** The tag every switch and name of the guard carries: it is a lab feature, and it is off until you turn it on. */
export const TOXICITY_TAG = "Experimental - off by default";

/** What the guard is worth, in plain words: the help of its switch. It is off by default for this reason. */
export const TOXICITY_HELP =
  `${TOXICITY_TAG}. When the flow turns one-sided (VPIN) and the book leans against your order, the order steps back a tick, or comes off the book when VPIN is very high, and goes back on an absorption at its own side or when the flow calms down. ` +
  "An A/B run in the engine's own simulation (informed flow ahead of 8-15 tick moves) did not show a clear edge: with the guard it took 10-25% less of the adverse moves, but its 5 s markout was not better: -1.46 bps with the guard against -1.28 bps without. " +
  "The first second of a move is its worst, and the signals build up after it. It changes which fills you get; it does not improve them. Not used when the order is split across deployers.";

/** The one line under the switch (the tag is shown beside it). */
export const TOXICITY_HINT = "steps back on one-sided flow · the A/B run did not show a clear edge";

/** The badge of a task's guard: its state in words and how loud it is. `null` while the guard is off. */
export interface ToxicityBadge {
  label: "Armed" | "Retreat" | "Off book";
  /** `quiet`: armed and waiting; `active`: it is holding the order back */
  tone: "quiet" | "active";
  title: string;
}

export function toxicityBadge(toxicity: ChaseToxicity | undefined | null, now: number): ToxicityBadge | null {
  if (!toxicity || !toxicity.enabled) return null;
  const left = toxicity.until_ms != null ? Math.max(0, toxicity.until_ms - now) : null;
  if (toxicity.state === "pause") return { label: "Off book", tone: "active", title: `Toxicity Guard: the order is off the book until the flow calms down${left != null ? ` (held at least ${(left / 1000).toFixed(1)} s more)` : ""}` };
  if (toxicity.state === "retreat") return { label: "Retreat", tone: "active", title: `Toxicity Guard: ${toxicity.ticks} tick${toxicity.ticks === 1 ? "" : "s"} behind the touch${left != null ? ` (held at least ${(left / 1000).toFixed(1)} s more)` : ""}` };
  return { label: "Armed", tone: "quiet", title: "Toxicity Guard on: the flow is not one-sided against this order" };
}

/** "VPIN 0.62 · book -0.31": the readings the guard acts on; "—" for one the desk does not have. */
export function toxicityReadings(toxicity: ChaseToxicity | undefined | null): string {
  const vpin = toxicity?.vpin;
  const obi = toxicity?.obi;
  const sign = (value: number) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${Math.abs(value).toFixed(2)}`;
  return `VPIN ${typeof vpin === "number" ? vpin.toFixed(2) : "—"} · book ${typeof obi === "number" ? sign(obi) : "—"}`;
}

/** "2 retreats · 1 off the book · 3 returns on absorption". */
export function toxicityStatsText(toxicity: ChaseToxicity | undefined | null): string {
  const s = toxicity?.stats ?? { retreats: 0, pauses: 0, absorption_returns: 0 };
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [plural(s.retreats, "retreat", "retreats"), `${s.pauses} off the book`, plural(s.absorption_returns, "return on absorption", "returns on absorption")].join(" · ");
}
