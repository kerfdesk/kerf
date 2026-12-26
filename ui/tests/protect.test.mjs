import assert from "node:assert/strict";
import { test } from "node:test";
import {
  armedText,
  breakevenBeyondBps,
  breakevenPreview,
  breakevenStopPx,
  breakevenWhen,
  DEFAULT_PROTECT,
  protectConfig,
  protectDraft,
  protectLabel,
  protectorTitle,
  protectTriggerPx,
  trailText,
  triggerInUnit,
  triggerPct,
  triggerText,
  triggerWords,
} from "../src/protect.ts";

const draft = (extra = {}) => ({ ...DEFAULT_PROTECT, ...extra });

test("the defaults arm an Auto-BE at +0.8% that covers the fees", () => {
  assert.deepEqual(protectConfig(draft()), { mode: "auto_be", trigger_pct: 0.8, offset_bps: null, cooldown_ms: 3000 });
});

test("Auto-BE with an offset typed in", () => {
  assert.deepEqual(protectConfig(draft({ trigger: "1.5", offset: "3" })), { mode: "auto_be", trigger_pct: 1.5, offset_bps: 3, cooldown_ms: 3000 });
  assert.deepEqual(protectConfig(draft({ offset: "0" })), { mode: "auto_be", trigger_pct: 0.8, offset_bps: 0, cooldown_ms: 3000 });
});

test("the trailing defaults: +1%, 0.5% behind, steps of 20 bps", () => {
  assert.deepEqual(protectConfig(draft({ mode: "trail" })), { mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 });
});

test("values outside the core's ranges are named, not sent", () => {
  for (const trigger of ["", "0", "0.001", "101", "x"]) assert.match(protectConfig(draft({ trigger })), /^Trigger/, `trigger "${trigger}"`);
  for (const offset of ["-1", "501", "x"]) assert.match(protectConfig(draft({ offset })), /^Offset/, `offset "${offset}"`);
  for (const activate of ["", "0", "101"]) assert.match(protectConfig(draft({ mode: "trail", activate })), /^Activate at/, `activate "${activate}"`);
  for (const trail of ["", "0.04", "51"]) assert.match(protectConfig(draft({ mode: "trail", trail })), /^Trail distance/, `trail "${trail}"`);
  for (const minStep of ["", "4", "501"]) assert.match(protectConfig(draft({ mode: "trail", minStep })), /^Min step/, `min step "${minStep}"`);
});

test("the other mode's fields do not block", () => {
  assert.equal(typeof protectConfig(draft({ mode: "auto_be", trail: "", minStep: "" })), "object");
  assert.equal(typeof protectConfig(draft({ mode: "trail", trigger: "", offset: "x" })), "object");
});

test("a protector's config comes back as the fields that made it", () => {
  for (const fields of [draft({ trigger: "1.2", offset: "4" }), draft({ trigger: "0.8", offset: "" }), draft({ mode: "trail", activate: "2", trail: "0.75", minStep: "30" })]) {
    const config = protectConfig(fields);
    assert.deepEqual(protectConfig(protectDraft(config)), config);
  }
});

test("a trail in bps or in price units sends that distance alone", () => {
  assert.deepEqual(protectConfig(draft({ mode: "trail", unit: "bps", trail: "35" })), { mode: "trail", activate_pct: 1, trail_pct: 0, min_step_bps: 20, trail_bps: 35, cooldown_ms: 3000 });
  assert.deepEqual(protectConfig(draft({ mode: "trail", unit: "usd", trail: "1.25" })), { mode: "trail", activate_pct: 1, trail_pct: 0, min_step_bps: 20, trail_usd: 1.25, cooldown_ms: 3000 });
  for (const trail of ["", "4", "5001"]) assert.equal(protectConfig(draft({ mode: "trail", unit: "bps", trail })), "Trail distance: 5 to 5000 bps", `bps "${trail}"`);
  for (const trail of ["", "0", "-1", "x"]) assert.equal(protectConfig(draft({ mode: "trail", unit: "usd", trail })), "Trail distance: a price distance above zero", `usd "${trail}"`);
});

test("a trail starts at once, at a profit or at a mark price", () => {
  assert.deepEqual(protectConfig(draft({ mode: "trail", start: "now", activate: "" })), { mode: "trail", activate_pct: 0, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 });
  assert.deepEqual(protectConfig(draft({ mode: "trail", start: "px", activatePx: "131.5" })), { mode: "trail", activate_pct: 0, trail_pct: 0.5, min_step_bps: 20, activate_px: 131.5, cooldown_ms: 3000 });
  for (const activatePx of ["", "0", "-3"]) assert.equal(protectConfig(draft({ mode: "trail", start: "px", activatePx })), "Activate at: a price above zero", `price "${activatePx}"`);
  // the profit field does not block the other two
  assert.equal(typeof protectConfig(draft({ mode: "trail", start: "now", activate: "x" })), "object");
});

test("every kind of trail comes back as the fields that made it", () => {
  for (const fields of [
    draft({ mode: "trail", start: "now", unit: "bps", trail: "40" }),
    draft({ mode: "trail", start: "px", activatePx: "99.5", unit: "usd", trail: "0.8", minStep: "10" }),
    draft({ mode: "trail", start: "pct", activate: "0.6", unit: "pct", trail: "1.2" }),
  ]) {
    const config = protectConfig(fields);
    assert.equal(typeof config, "object");
    assert.deepEqual(protectConfig(protectDraft(config)), config);
  }
  const back = protectDraft({ mode: "trail", activate_pct: 0, trail_pct: 0, trail_usd: 2, activate_px: 120, min_step_bps: 20, cooldown_ms: 3000 });
  assert.deepEqual([back.start, back.activatePx, back.unit, back.trail, trailText(back)], ["px", "120", "usd", "2", "$2"]);
  assert.equal(trailText(protectDraft({ mode: "trail", activate_pct: 1, trail_pct: 0, trail_bps: 25, min_step_bps: 20, cooldown_ms: 3000 })), "25 bps");
});

test("the trigger is the entry moved toward profit", () => {
  assert.equal(protectTriggerPx(100, true, 1), 101);
  assert.equal(protectTriggerPx(100, false, 1), 99);
  assert.ok(Math.abs(protectTriggerPx(130.45, true, 0.8) - 131.4936) < 1e-9);
});

const px = (value) => (value == null ? "-" : String(value));
const be = (extra = {}) => ({ mode: "auto_be", trigger_pct: 0.8, offset_bps: null, cooldown_ms: 3000, ...extra });

test("the default stays an Auto-BE at +0.8% in percent, without the first take-profit", () => {
  assert.equal(DEFAULT_PROTECT.mode, "auto_be");
  assert.deepEqual([DEFAULT_PROTECT.trigger, DEFAULT_PROTECT.triggerUnit, DEFAULT_PROTECT.afterTp1, DEFAULT_PROTECT.offset], ["0.8", "pct", false, ""]);
  // nothing new goes on the wire unless it is used
  assert.deepEqual(Object.keys(protectConfig(draft())).sort(), ["cooldown_ms", "mode", "offset_bps", "trigger_pct"]);
});

test("a trigger in bps sends trigger_bps and a trigger_pct of 0, within 1 to 10000", () => {
  assert.deepEqual(protectConfig(draft({ trigger: "40", triggerUnit: "bps" })), be({ trigger_pct: 0, trigger_bps: 40 }));
  assert.deepEqual(protectConfig(draft({ trigger: "10000", triggerUnit: "bps", offset: "12.5" })), be({ trigger_pct: 0, trigger_bps: 10000, offset_bps: 12.5 }));
  for (const trigger of ["", "0", "0.5", "10001", "x"]) assert.equal(protectConfig(draft({ trigger, triggerUnit: "bps" })), "Trigger: 1 to 10000 bps", `bps "${trigger}"`);
});

test("after TP1 goes with a profit trigger (whichever comes first) or alone, when the trigger is empty", () => {
  assert.deepEqual(protectConfig(draft({ afterTp1: true })), be({ after_tp1: true }));
  assert.deepEqual(protectConfig(draft({ trigger: "40", triggerUnit: "bps", afterTp1: true })), be({ trigger_pct: 0, trigger_bps: 40, after_tp1: true }));
  // alone: no percent, no bps
  const alone = protectConfig(draft({ trigger: "", afterTp1: true }));
  assert.deepEqual(alone, be({ trigger_pct: 0, after_tp1: true }));
  assert.equal("trigger_bps" in alone, false);
  assert.deepEqual(protectConfig(draft({ trigger: "  ", triggerUnit: "bps", afterTp1: true, offset: "20" })), be({ trigger_pct: 0, offset_bps: 20, after_tp1: true }));
  // without it an empty trigger is still refused; a typed one that is out of range is refused with it too
  assert.equal(protectConfig(draft({ trigger: "" })), "Trigger: 0.01 to 100%");
  assert.equal(protectConfig(draft({ trigger: "101", afterTp1: true })), "Trigger: 0.01 to 100%, or empty for the first take-profit alone");
  assert.equal(protectConfig(draft({ trigger: "0", triggerUnit: "bps", afterTp1: true })), "Trigger: 1 to 10000 bps, or empty for the first take-profit alone");
});

test("the offset is bps beyond the fee breakeven: 0 to 500, empty for none", () => {
  assert.equal(protectConfig(draft({ offset: "500" })).offset_bps, 500);
  assert.equal(protectConfig(draft({ offset: "0" })).offset_bps, 0);
  assert.equal(protectConfig(draft({ offset: "" })).offset_bps, null);
  for (const offset of ["-0.1", "500.5", "x"]) assert.equal(protectConfig(draft({ offset })), "Offset: 0 to 500 bps, or empty for the fee breakeven", `offset "${offset}"`);
});

test("every kind of Auto-BE comes back as the fields that made it", () => {
  for (const fields of [
    draft({ trigger: "1.2", offset: "4" }),
    draft({ trigger: "35", triggerUnit: "bps" }),
    draft({ trigger: "35", triggerUnit: "bps", afterTp1: true, offset: "40" }),
    draft({ trigger: "", afterTp1: true }),
    draft({ trigger: "0.5", afterTp1: true, offset: "0" }),
  ]) {
    const config = protectConfig(fields);
    assert.equal(typeof config, "object");
    assert.deepEqual(protectConfig(protectDraft(config)), config, JSON.stringify(fields));
  }
  const alone = protectDraft(be({ trigger_pct: 0, after_tp1: true, offset_bps: 15 }));
  assert.deepEqual([alone.trigger, alone.triggerUnit, alone.afterTp1, alone.offset], ["", "pct", true, "15"]);
  const bps = protectDraft(be({ trigger_pct: 0, trigger_bps: 40 }));
  assert.deepEqual([bps.trigger, bps.triggerUnit, bps.afterTp1], ["40", "bps", false]);
});

test("a config from an older core, without the new fields, reads as an Auto-BE in percent", () => {
  const back = protectDraft({ mode: "auto_be", trigger_pct: 1.5, offset_bps: 3, cooldown_ms: 3000 });
  assert.deepEqual([back.trigger, back.triggerUnit, back.afterTp1, back.offset], ["1.5", "pct", false, "3"]);
  assert.deepEqual(protectConfig({ ...back, triggerUnit: undefined, afterTp1: undefined }), { mode: "auto_be", trigger_pct: 1.5, offset_bps: 3, cooldown_ms: 3000 });
});

test("the trigger unit is switched with the number: 0.8% is 80 bps", () => {
  assert.equal(triggerInUnit(draft(), "bps"), "80");
  assert.equal(triggerInUnit(draft({ trigger: "40", triggerUnit: "bps" }), "pct"), "0.4");
  assert.equal(triggerInUnit(draft({ trigger: "0.01" }), "bps"), "1");
  assert.equal(triggerInUnit(draft({ trigger: "100" }), "bps"), "10000");
  assert.equal(triggerInUnit(draft({ trigger: "1" }), "pct"), "1", "the unit it is already in");
  // nothing to convert: the unit's own default, or nothing when the first take-profit does it alone
  assert.equal(triggerInUnit(draft({ trigger: "" }), "bps"), "80");
  assert.equal(triggerInUnit(draft({ trigger: "x" }), "bps"), "80");
  assert.equal(triggerInUnit(draft({ trigger: "", afterTp1: true }), "bps"), "");
  // and a number made in one unit passes the other's range
  for (const fields of [draft({ trigger: "0.01" }), draft({ trigger: "100" }), draft({ trigger: "1", triggerUnit: "bps" }), draft({ trigger: "10000", triggerUnit: "bps" })]) {
    const unit = fields.triggerUnit === "bps" ? "pct" : "bps";
    assert.equal(typeof protectConfig({ ...fields, triggerUnit: unit, trigger: triggerInUnit(fields, unit) }), "object", JSON.stringify(fields));
  }
});

test("the profit trigger as a percent of the entry, in either unit; none for the first take-profit alone", () => {
  assert.equal(triggerPct(draft()), 0.8);
  assert.equal(triggerPct(draft({ trigger: "40", triggerUnit: "bps" })), 0.4);
  assert.equal(triggerPct(draft({ trigger: "", afterTp1: true })), null);
  assert.equal(triggerPct(draft({ trigger: "0" })), null);
  assert.equal(triggerText(draft()), "+0.8%");
  assert.equal(triggerText(draft({ trigger: " 40 ", triggerUnit: "bps" })), "+40 bps");
});

test("a protector in a few words: the profit it waits for, the first take-profit, the offset", () => {
  assert.equal(protectLabel(be()), "Auto-BE +0.8%");
  assert.equal(protectLabel(be({ trigger_pct: 0, trigger_bps: 40 })), "Auto-BE +40 bps");
  assert.equal(protectLabel(be({ trigger_pct: 0, trigger_bps: 40, after_tp1: true })), "Auto-BE +40 bps / TP1");
  assert.equal(protectLabel(be({ after_tp1: true })), "Auto-BE +0.8% / TP1");
  assert.equal(protectLabel(be({ trigger_pct: 0, after_tp1: true })), "Auto-BE after TP1");
  assert.equal(protectLabel(be({ trigger_pct: 0, trigger_bps: 40, after_tp1: true, offset_bps: 10 })), "Auto-BE +40 bps / TP1 · fees +10 bps");
  assert.equal(protectLabel(be({ offset_bps: 0 })), "Auto-BE +0.8%");
  assert.equal(protectLabel({ mode: "trail", activate_pct: 1, trail_pct: 0.5, min_step_bps: 20, cooldown_ms: 3000 }), "trail 0.5%");
  assert.equal(protectLabel({ mode: "trail", activate_pct: 0, trail_pct: 0, trail_bps: 35, min_step_bps: 20, cooldown_ms: 3000 }), "trail 35 bps");
  assert.equal(protectLabel({ mode: "trail", activate_pct: 0, trail_pct: 0, trail_usd: 1.2, min_step_bps: 20, cooldown_ms: 3000 }), "trail $1.2");
});

test("the breakeven stop is the entry beyond the round-trip fees, then the offset, rounded toward profit", () => {
  // 100 with 10 bps a side: 100 * 1.001 / 0.999 = 100.2002, up to the tick (0.01 here)
  assert.equal(breakevenStopPx(100, true, 10, 0, 2), 100.21);
  assert.equal(breakevenStopPx(100, true, 10, 40, 2), 100.61, "100.2002 * 1.004 = 100.6010");
  // a short's stop is below the entry, rounded down: 99.8001998, then 99.4009...
  assert.equal(breakevenStopPx(100, false, 10, 0, 2), 99.8);
  assert.equal(breakevenStopPx(100, false, 10, 40, 2), 99.4);
  // the fee the core takes is at most 5% a side
  assert.equal(breakevenStopPx(100, true, 900, 0, 2), breakevenStopPx(100, true, 500, 0, 2));
  for (const entry of [0, -1, NaN]) assert.equal(breakevenStopPx(entry, true, 10, 0, 2), null);
  assert.equal(breakevenStopPx(100, true, NaN, 0, 2), null);
  // the distance from the entry: two fees and a little, and the offset on top
  assert.ok(Math.abs(breakevenBeyondBps(true, 10, 0) - 20.02) < 0.001);
  assert.ok(Math.abs(breakevenBeyondBps(false, 10, 0) - 19.98) < 0.001);
  assert.ok(Math.abs(breakevenBeyondBps(true, 10, 40) - 60.1) < 0.1);
});

test("the preview says where the stop goes and what it is made of, or the formula in words", () => {
  const known = { entry: 100, isLong: true, feeBps: 10, szDecimals: 2 };
  assert.equal(breakevenPreview(draft(), known), "stop to $100.21 (entry $100.00 + fees)");
  assert.equal(breakevenPreview(draft({ offset: "40" }), known), "stop to $100.61 (entry $100.00 + fees + 40 bps)");
  assert.equal(breakevenPreview(draft({ offset: "0" }), { ...known, isLong: false }), "stop to $99.800 (entry $100.00 + fees)");
  // an entry that has not filled: the distance from it
  assert.equal(breakevenPreview(draft({ offset: "40" }), { ...known, entry: null }), "stop to entry + fees + 40 bps (+60.1 bps from the entry)");
  assert.equal(breakevenPreview(draft(), { ...known, entry: null, isLong: false }), "stop to entry + fees (-20.0 bps from the entry)");
  // no fees at hand: the formula in words
  assert.equal(breakevenPreview(draft({ offset: "5" }), { ...known, feeBps: null }), "stop to entry + round-trip fees + 5 bps");
  assert.equal(breakevenPreview(draft(), { ...known, feeBps: null, entry: null }), "stop to entry + round-trip fees");
  // an offset that is no number says nothing: the popover shows the problem
  assert.equal(breakevenPreview(draft({ offset: "x" }), known), "");
});

test("when an Auto-BE fires, in words", () => {
  assert.equal(breakevenWhen(draft(), "131.49"), "once the exchange mark reaches 131.49");
  assert.equal(breakevenWhen(draft({ afterTp1: true }), "131.49"), "once the exchange mark reaches 131.49 or the first take-profit fills");
  assert.equal(breakevenWhen(draft({ trigger: "", afterTp1: true }), null), "once the first take-profit fills");
  assert.equal(breakevenWhen(draft({ trigger: "40", triggerUnit: "bps" })), "once the position is +40 bps in profit");
  assert.equal(breakevenWhen(draft({ trigger: "40", triggerUnit: "bps", afterTp1: true })), "once the position is +40 bps in profit or the first take-profit fills");
  assert.equal(breakevenWhen(draft({ trigger: "" })), "");
});

const snapshot = (extra = {}) => ({ coin: "BTC", mode: "auto_be", badge: "BE ARMED", trigger: "profit", trigger_px: 60480, breakeven_px: 60012.5, stop_px: 58000, peak_px: null, moves: 0, message: "", ...extra });

test("the badge's tooltip names what fires the protector and the breakeven it is set to", () => {
  assert.equal(protectorTitle(snapshot(), 60100, px), "exchange mark 60100 · trigger 60480 · breakeven 60012.5 · stop 58000 · peak - · 0 moves\nclick to change or remove");
  assert.equal(triggerWords(snapshot({ trigger: "profit_or_tp1" }), px), "trigger 60480 or after TP1");
  assert.equal(triggerWords(snapshot({ trigger: "tp1", trigger_px: null }), px), "trigger after TP1");
  assert.equal(triggerWords(snapshot({ trigger: "at_once", trigger_px: null, mode: "trail" }), px), "trails from the start");
  assert.equal(triggerWords(snapshot({ trigger: "activation", mode: "trail" }), px), "trigger 60480");
  const waiting = protectorTitle(snapshot({ trigger: "tp1", trigger_px: null, moves: 1, message: "waiting for the mark to clear breakeven at 60012.5" }), null, px);
  assert.equal(waiting, "exchange mark - · trigger after TP1 · breakeven 60012.5 · stop 58000 · peak - · 1 move\nwaiting for the mark to clear breakeven at 60012.5\nclick to change or remove");
  // a trail has no breakeven to show
  assert.ok(!protectorTitle(snapshot({ mode: "trail", breakeven_px: null, trigger: "activation" }), 1, px).includes("breakeven"));
});

test("the toast after arming says what the protector waits for", () => {
  assert.equal(armedText(snapshot(), px), "fires at 60480");
  assert.equal(armedText(snapshot({ trigger: "profit_or_tp1" }), px), "fires at 60480 or when the first take-profit fills");
  assert.equal(armedText(snapshot({ trigger: "tp1", trigger_px: null }), px), "moves the stop to breakeven 60012.5 when the first take-profit fills");
  assert.equal(armedText(snapshot({ badge: "TRAILING", trigger: "at_once", trigger_px: null, mode: "trail" }), px), "follows the best mark from now");
});
