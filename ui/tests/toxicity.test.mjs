// The Toxicity Guard of the Smart Maker form: its settings, what is wrong with them, the request, and
// how a running task shows the guard. Off by default, and said so honestly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TOXICITY, HOLD_MAX_S, HOLD_MIN_S, TOXICITY_HELP, TOXICITY_HINT, TOXICITY_TAG, toxicityBadge, toxicityBlocked, toxicityConfig, toxicityProblems, toxicityReadings, toxicityStatsText, toxicitySummary } from "../src/toxicity.ts";

const on = (extra = {}) => ({ ...DEFAULT_TOXICITY, enabled: true, ...extra });

test("the guard is off by default, with the core's own thresholds, and sends nothing while it is off", () => {
  assert.deepEqual(DEFAULT_TOXICITY, { enabled: false, vpinHigh: "0.6", vpinPause: "0.8", obiAgainst: "0.3", holdS: "1.5" });
  assert.equal(toxicityConfig(DEFAULT_TOXICITY), null, "absent from the request: the core's default is off");
  assert.equal(toxicityBlocked(DEFAULT_TOXICITY), null);
  assert.equal(toxicitySummary(DEFAULT_TOXICITY), "");
  assert.equal(toxicityBlocked({ ...DEFAULT_TOXICITY, vpinHigh: "banana" }), null, "a field of a guard that is off is nobody's business");
});

test("on: the request carries the four main thresholds and the core's other four settings", () => {
  assert.deepEqual(toxicityConfig(on()), { enabled: true, vpin_high: 0.6, vpin_pause: 0.8, obi_against: 0.3, retreat_ticks: 1, hold_ms: 1500, vpin_release: 0.1, absorption_returns: true });
  assert.deepEqual(toxicityConfig(on({ vpinHigh: "0.5", vpinPause: "0.9", obiAgainst: "0.15", holdS: "3" })), { enabled: true, vpin_high: 0.5, vpin_pause: 0.9, obi_against: 0.15, retreat_ticks: 1, hold_ms: 3000, vpin_release: 0.1, absorption_returns: true });
  // seconds typed with a fraction become whole milliseconds
  assert.equal(toxicityConfig(on({ holdS: "0.4" })).hold_ms, 400);
  assert.equal(toxicityConfig(on({ holdS: "1.2345" })).hold_ms, 1235);
  assert.equal(toxicitySummary(on()), " · Toxicity 0.6/0.8");
});

test("what the core would not take is said next to the field, and the request is not made", () => {
  assert.deepEqual(toxicityProblems(on()), { vpinHigh: null, vpinPause: null, obiAgainst: null, hold: null });
  assert.equal(toxicityProblems(on({ vpinHigh: "" })).vpinHigh, "above 0, at most 1");
  assert.equal(toxicityProblems(on({ vpinHigh: "0" })).vpinHigh, "above 0, at most 1");
  assert.equal(toxicityProblems(on({ vpinHigh: "1.2" })).vpinHigh, "above 0, at most 1");
  assert.equal(toxicityProblems(on({ vpinPause: "0.5" })).vpinPause, "not under VPIN high", "it must not pause before it steps back");
  assert.equal(toxicityProblems(on({ vpinPause: "x" })).vpinPause, "above 0, at most 1");
  assert.equal(toxicityProblems(on({ obiAgainst: "-0.1" })).obiAgainst, "above 0, at most 1");
  assert.equal(toxicityProblems(on({ holdS: "0.1" })).hold, `${HOLD_MIN_S} to ${HOLD_MAX_S} s`);
  assert.equal(toxicityProblems(on({ holdS: "31" })).hold, `${HOLD_MIN_S} to ${HOLD_MAX_S} s`);
  assert.equal(toxicityProblems(on({ holdS: "30" })).hold, null);
  assert.equal(toxicityConfig(on({ vpinPause: "0.4" })), null);
  assert.equal(toxicityBlocked(on({ vpinPause: "0.4" })), "Toxicity Guard, VPIN pause: not under VPIN high.");
  assert.equal(toxicityBlocked(on({ holdS: "" })), "Toxicity Guard, Hold: 0.25 to 30 s.");
  assert.equal(toxicityBlocked(on({ obiAgainst: "2" })), "Toxicity Guard, Book against: above 0, at most 1.");
});

test("the help is plain: experimental and off by default, the A/B run in the engine's own simulation did not show a clear edge", () => {
  assert.equal(TOXICITY_TAG, "Experimental - off by default");
  assert.match(TOXICITY_HELP, /^Experimental - off by default\./);
  assert.match(TOXICITY_HELP, /A\/B run in the engine's own simulation.*did not show a clear edge/);
  assert.match(TOXICITY_HELP, /10-25% less of the adverse moves/);
  assert.match(TOXICITY_HELP, /markout was not better: -1\.46 bps with the guard against -1\.28 bps without/);
  assert.match(TOXICITY_HELP, /does not improve them/);
  assert.match(TOXICITY_HELP, /Not used when the order is split/);
  assert.doesNotMatch(TOXICITY_HELP, /protect/i, "it is not called protection");
  assert.match(TOXICITY_HINT, /the A\/B run did not show a clear edge/);
  assert.doesNotMatch(TOXICITY_HINT, /^Experimental/, "the tag is shown beside the hint, not twice");
});

const toxicity = (extra = {}) => ({ enabled: true, state: "none", ticks: 1, until_ms: null, vpin: 0.62, obi: -0.31, stats: { retreats: 2, pauses: 1, absorption_returns: 3 }, ...extra });

test("a task's badge: nothing while the guard is off, ARMED while it waits, RETREAT a tick back, OFF BOOK while it is taken off", () => {
  assert.equal(toxicityBadge(undefined, 0), null, "an older core sends none");
  assert.equal(toxicityBadge(null, 0), null);
  assert.equal(toxicityBadge(toxicity({ enabled: false }), 0), null);
  assert.deepEqual(toxicityBadge(toxicity(), 0), { label: "ARMED", tone: "quiet", title: "Toxicity Guard on: the flow is not one-sided against this order" });
  const retreat = toxicityBadge(toxicity({ state: "retreat", until_ms: 4_500 }), 3_000);
  assert.deepEqual([retreat.label, retreat.tone], ["RETREAT", "active"]);
  assert.match(retreat.title, /1 tick behind the touch \(held at least 1\.5 s more\)/);
  assert.match(toxicityBadge(toxicity({ state: "retreat", ticks: 2 }), 0).title, /2 ticks behind the touch/);
  const off = toxicityBadge(toxicity({ state: "pause", until_ms: 10_000 }), 9_000);
  assert.deepEqual([off.label, off.tone], ["OFF BOOK", "active"]);
  assert.match(off.title, /off the book until the flow calms down \(held at least 1\.0 s more\)/);
  // a hold that has ended reads zero, never a negative
  assert.match(toxicityBadge(toxicity({ state: "retreat", until_ms: 100 }), 5_000).title, /0\.0 s more/);
});

test("the readings and the counts of the task", () => {
  assert.equal(toxicityReadings(toxicity()), "VPIN 0.62 · book -0.31");
  assert.equal(toxicityReadings(toxicity({ obi: 0.05 })), "VPIN 0.62 · book +0.05");
  assert.equal(toxicityReadings(toxicity({ vpin: null, obi: null })), "VPIN — · book —");
  assert.equal(toxicityReadings(undefined), "VPIN — · book —");
  assert.equal(toxicityStatsText(toxicity()), "2 retreats · 1 off the book · 3 returns on absorption");
  assert.equal(toxicityStatsText(toxicity({ stats: { retreats: 1, pauses: 0, absorption_returns: 1 } })), "1 retreat · 0 off the book · 1 return on absorption");
  assert.equal(toxicityStatsText(undefined), "0 retreats · 0 off the book · 0 returns on absorption");
});
