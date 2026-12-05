// What the chart's legend row says (src/chartLegends.ts): which notes are warnings, the chip of the notes, and
// the short form of the open interest legend (oiProfile.ts). No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEGEND_MAX_SHARE, legendTitle, noteIsWarning, notesChip, orderedNotes } from "../src/chartLegends.ts";
import { oiLegend } from "../src/oiProfile.ts";

test("a note is a warning when it says something is missing or wrong, and the warnings come first, each note once", () => {
  assert.equal(noteIsWarning("the recording is off: there is nothing to draw"), true);
  assert.equal(noteIsWarning("recording: disk full"), true);
  assert.equal(noteIsWarning("7 records dropped: holes in the flow"), true);
  assert.equal(noteIsWarning("magnets: X-Ray is off (switch it on in X-RAY, WALLETS)"), true);
  assert.equal(noteIsWarning("TPO from Hyperliquid's 30m candles"), false);
  assert.equal(noteIsWarning("magnets: positions read by X-Ray, 2 accounts"), false);
  assert.deepEqual(orderedNotes(["TPO from Hyperliquid's 30m candles", "7 records dropped: holes in the flow", "TPO from Hyperliquid's 30m candles", "OI profile: recorded from 13:46"]), ["7 records dropped: holes in the flow", "TPO from Hyperliquid's 30m candles", "OI profile: recorded from 13:46"]);
  assert.deepEqual(orderedNotes([]), []);
});

test("the chip of the notes counts them, says ! instead of i for a warning, and carries them in its tooltip", () => {
  assert.equal(notesChip([]), null);
  assert.deepEqual(notesChip(["TPO from Hyperliquid's 30m candles"]), { text: "i 1", warn: false, title: "TPO from Hyperliquid's 30m candles" });
  const many = notesChip(["magnets: positions read by X-Ray, 2 accounts", "recording: disk full", "magnets: positions read by X-Ray, 2 accounts"]);
  assert.equal(many.text, "! 2", "the same note twice is one");
  assert.equal(many.warn, true);
  assert.equal(many.title, "2 notes on this chart: recording: disk full · magnets: positions read by X-Ray, 2 accounts");
});

test("the open interest legend has its short form for the chip: the net long and short", () => {
  const totals = { level: 0, new_longs: 5, new_shorts: 3, longs_closing: 1, shorts_closing: 0, volume: 0 };
  const legend = oiLegend(totals);
  assert.equal(legend.short, "OI L +4 S +3");
  assert.equal(legend.net, "net longs +4 · net shorts +3");
  assert.equal(oiLegend({ ...totals, new_longs: 1, longs_closing: 5 }).short, "OI L -4 S +3");
  assert.equal(oiLegend({ ...totals, new_shorts: 0 }).short, "OI L +4 S 0");
});

test("a legend's tooltip is its words in one line, and the row may take a quarter of the candles at most", () => {
  assert.equal(legendTitle({ id: "absorption", items: [{ text: "Absorption" }, { text: "▲ bid held: support" }, { text: "3 in view" }], chip: { text: "Absorption 3" } }), "Absorption · ▲ bid held: support · 3 in view");
  assert.equal(LEGEND_MAX_SHARE, 0.25);
});
