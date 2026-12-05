import assert from "node:assert/strict";
import { test } from "node:test";
import { addAvwap, addFrvp, analysisChangedElsewhere, analysisKey, AVWAP_TONES, flipSide, formatAnalysis, formatAnalysisChoice, itemCount, loadAnalysis, MAX_AVWAP, MAX_FRVP, newAvwap, newFrvp, NO_ANALYSIS, parseAnalysis, parseAnalysisChoice, removeItem, saveAnalysis, STUDY_MENU } from "../src/analysis.ts";

const memory = () => {
  const map = new Map();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), map };
};

test("a profile takes its range in either order, with the prices it spanned", () => {
  assert.deepEqual(newFrvp(2000, 1000, 120, 100, "x"), { id: "x", from: 1000, to: 2000, lo: 100, hi: 120, side: "right" });
});

test("an anchor takes the next tone in turn, one not in use first", () => {
  assert.equal(newAvwap(1, [], "a").tone, 0);
  const some = [
    { id: "a", t: 1, tone: 0 },
    { id: "b", t: 2, tone: 2 },
  ];
  assert.equal(newAvwap(3, some, "c").tone, 1);
  const all = Array.from({ length: AVWAP_TONES }, (_, i) => ({ id: `t${i}`, t: i, tone: i }));
  assert.equal(newAvwap(9, all, "z").tone, 0, "all in use: it starts over");
});

test("what is kept survives its stored text; what is not an item is dropped, never an error", () => {
  let set = { frvp: [], avwap: [] };
  set = addFrvp(set, newFrvp(1000, 5000, 10, 12, "f1"));
  set = addFrvp(set, newFrvp(2000, 6000, 10.5, 12.5, "f2"));
  set = addAvwap(set, newAvwap(3000, set.avwap, "v1"));
  assert.deepEqual(parseAnalysis(formatAnalysis(set)), set);
  assert.deepEqual(parseAnalysis(null), { frvp: [], avwap: [] });
  assert.deepEqual(parseAnalysis("not json"), { frvp: [], avwap: [] });
  assert.deepEqual(parseAnalysis("[1,2]"), { frvp: [], avwap: [] });
  assert.deepEqual(parseAnalysis("null"), { frvp: [], avwap: [] });
  const mixed = parseAnalysis(
    JSON.stringify({
      frvp: [
        { id: "ok", from: 1, to: 2, lo: 1, hi: 2, side: "left" },
        { id: "backwards", from: 5, to: 2, lo: 1, hi: 2 },
        { id: "no-price", from: 1, to: 2, lo: 0, hi: 2 },
        { id: "inverted", from: 1, to: 2, lo: 3, hi: 2 },
        { id: "ok", from: 1, to: 2, lo: 1, hi: 2 },
        { id: 7, from: 1, to: 2, lo: 1, hi: 2 },
        "junk",
        null,
      ],
      avwap: [{ id: "v", t: 5, tone: 7 }, { id: "w", t: "x" }, { id: "ok", t: 3 }, { t: 3 }],
    }),
  );
  assert.deepEqual(
    mixed.frvp.map((item) => [item.id, item.side]),
    [["ok", "left"]],
  );
  assert.deepEqual(mixed.avwap, [{ id: "v", t: 5, tone: 7 % AVWAP_TONES }], "an id is used once across both lists");
});

test("the oldest go first when a market holds more than it may", () => {
  let set = { frvp: [], avwap: [] };
  for (let i = 0; i < MAX_FRVP + 3; i++) set = addFrvp(set, newFrvp(i * 10, i * 10 + 5, 1, 2, `f${i}`));
  for (let i = 0; i < MAX_AVWAP + 2; i++) set = addAvwap(set, { id: `v${i}`, t: i, tone: 0 });
  assert.equal(set.frvp.length, MAX_FRVP);
  assert.equal(set.frvp[0].id, "f3");
  assert.equal(set.avwap.length, MAX_AVWAP);
  assert.equal(set.avwap[0].id, "v2");
  assert.equal(itemCount(set), MAX_FRVP + MAX_AVWAP);
  assert.equal(parseAnalysis(formatAnalysis(set)).frvp.length, MAX_FRVP);
});

test("removing and flipping: by id, from either list; an unknown id changes nothing", () => {
  let set = addAvwap(addFrvp({ frvp: [], avwap: [] }, newFrvp(1, 2, 1, 2, "f")), newAvwap(3, [], "v"));
  assert.equal(flipSide(set, "f").frvp[0].side, "left");
  assert.equal(flipSide(flipSide(set, "f"), "f").frvp[0].side, "right");
  assert.deepEqual(flipSide(set, "nope"), set);
  assert.deepEqual(removeItem(set, "f").frvp, []);
  assert.equal(removeItem(set, "f").avwap.length, 1);
  assert.equal(removeItem(set, "v").avwap.length, 0);
  assert.deepEqual(removeItem(set, "nope"), set);
  // adding an item again replaces it
  set = addFrvp(set, { ...set.frvp[0], to: 99 });
  assert.equal(set.frvp.length, 1);
  assert.equal(set.frvp[0].to, 99);
});

test("kept per market, in the storage the page has; a storage that fails keeps nothing and says so", () => {
  const storage = memory();
  const set = addFrvp({ frvp: [], avwap: [] }, newFrvp(1, 2, 1, 2, "f"));
  assert.equal(saveAnalysis("HYPE", set, storage), true);
  assert.ok(storage.map.has(analysisKey("HYPE")));
  assert.deepEqual(loadAnalysis("HYPE", storage), set);
  assert.deepEqual(loadAnalysis("BTC", storage), { frvp: [], avwap: [] }, "another market has its own");
  assert.equal(saveAnalysis("HYPE", set, null), false);
  assert.deepEqual(loadAnalysis("HYPE", null), { frvp: [], avwap: [] });
  const broken = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  assert.equal(saveAnalysis("HYPE", set, broken), false);
  assert.deepEqual(loadAnalysis("HYPE", broken), { frvp: [], avwap: [] });
});

test("another window's change is the chart's too, but only for its own market", () => {
  const storage = memory();
  const set = addAvwap({ frvp: [], avwap: [] }, newAvwap(5, [], "v"));
  saveAnalysis("HYPE", set, storage);
  assert.deepEqual(analysisChangedElsewhere(analysisKey("HYPE"), "HYPE", storage), set);
  assert.equal(analysisChangedElsewhere(analysisKey("BTC"), "HYPE", storage), null);
  assert.equal(analysisChangedElsewhere(null, "HYPE", storage), null);
  assert.equal(analysisChangedElsewhere("kerf.chart.drawings:HYPE", "HYPE", storage), null, "the drawings are not these");
});

test("the Studies menu's choice survives its stored text; names it does not know are ignored", () => {
  const choice = { ...NO_ANALYSIS, tpo: true, oi: true, markOracle: true };
  assert.equal(formatAnalysisChoice(choice), "tpo,oi,markOracle");
  assert.deepEqual(parseAnalysisChoice(formatAnalysisChoice(choice)), choice);
  assert.deepEqual(parseAnalysisChoice(null), NO_ANALYSIS);
  assert.deepEqual(parseAnalysisChoice("depth,basis,footTable"), { ...NO_ANALYSIS, basis: true, footTable: true });
  // the liquidation magnets are a layer of the same menu, saved like the others
  assert.equal(NO_ANALYSIS.magnets, false);
  assert.deepEqual(parseAnalysisChoice("tpo,magnets"), { ...NO_ANALYSIS, tpo: true, magnets: true });
  assert.equal(formatAnalysisChoice({ ...NO_ANALYSIS, magnets: true, oi: true }), "magnets,oi");
  assert.equal(STUDY_MENU.find((study) => study.id === "magnets").label, "Liquidation magnets");
  assert.deepEqual(
    STUDY_MENU.map((study) => study.id),
    ["tpo", "oiProfile", "footTable", "magnets", "absorption", "whaleVwap", "oi", "funding", "oifund", "basis", "markOracle"],
  );
  // the order flow layers are saved like the others: the profile of open interest is not the OI pane
  assert.deepEqual(parseAnalysisChoice("oiProfile,absorption,whaleVwap"), { ...NO_ANALYSIS, oiProfile: true, absorption: true, whaleVwap: true });
  assert.equal(parseAnalysisChoice("oiProfile").oi, false, "the OI profile on the price is not the OI pane under it");
  assert.equal(formatAnalysisChoice({ ...NO_ANALYSIS, absorption: true, oiProfile: true, whaleVwap: true, oi: true }), "oiProfile,absorption,whaleVwap,oi");
  assert.equal(STUDY_MENU.find((study) => study.id === "oiProfile").label, "OI profile (net longs/shorts)");
  assert.equal(STUDY_MENU.find((study) => study.id === "absorption").label, "Absorption");
  assert.equal(STUDY_MENU.find((study) => study.id === "whaleVwap").label, "Whale VWAP");
  assert.match(STUDY_MENU.find((study) => study.id === "tpo").title, /Hyperliquid's 30m candles/);
  for (const study of STUDY_MENU) assert.ok(study.title.length > 20, `${study.id} says what it is`);
});
