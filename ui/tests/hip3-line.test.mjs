// The HIP-3 line of the ticket: its words, and the sandbox's answers behind it (selected.hip3, /api/venues for a market order against
// crates/hl-engines/src/venue.rs). No browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VenueSet } from "../src/demo/venues.ts";
import { capOf, hip3Facts, hip3Summary } from "../src/hip3Line.ts";

const view = (extra = {}) => ({
  dex: "xyz", dex_name: "XYZ", deployer: null, category: null, about: null,
  oracle: { base: "open", moved: 58, steps: 60, gap_bps: 2 },
  spread_bps: 1.2, usual_spread: { bps: 1, hours: 30 }, oi_usd: 45e6, oi_cap_usd: 100e6,
  taker_bps: 0.9, maker_bps: 0.3, growth_mode: true, warnings: [], ...extra,
});

test("the line says what the base market looks like and the spread against the usual", () => {
  assert.deepEqual(hip3Summary(view()), { base: "base market open", baseTone: "dim", spread: "spread 1.2 bps (usual 1.0)", spreadTone: "dim" });
  const closed = hip3Summary(view({ oracle: { base: "closed", moved: 3, steps: 29, gap_bps: -19.2 }, spread_bps: 3 }));
  assert.deepEqual([closed.base, closed.baseTone, closed.spreadTone], ["base market closed?", "amber", "amber"]);
  assert.equal(hip3Summary(view({ spread_bps: null })).spread, "");
});

test("the facts say how many readings and hours stand behind them, and what is not known yet", () => {
  const facts = Object.fromEntries(hip3Facts(view({ oracle: { base: "closed", moved: 3, steps: 29, gap_bps: -19.2 } })));
  assert.equal(facts.Oracle, "moved in 3 of 29 readings, mark 19.2 bps below");
  assert.equal(facts["Usual spread"], "1.0 bps, the median of 30 h this desk watched it");
  assert.equal(facts.Fees, "taker 0.90 · maker 0.30 bps (growth mode)");
  assert.match(Object.fromEntries(hip3Facts(view({ usual_spread: null })))["Usual spread"], /^not known yet/);
  assert.deepEqual(capOf(view()), { oi: 45e6, cap: 100e6, used: 0.45 });
  assert.equal(capOf(view({ oi_cap_usd: null })), null);
});

test("a market order is compared by the whole fill and the taker fee, as venue.rs has it", () => {
  const quote = (coin, bid, ask, sweepPx, takerFee, extra = {}) => ({ coin, bid, ask, depthUsd: 141_600, sweepPx, sweepComplete: true, makerFee: 0.00015, takerFee, builderFee: 0, funding: 0, growthMode: false, isolatedOnly: false, ...extra });
  const here = quote("xyz:NVDA", 141.6, 141.62, 141.62, 0.00045);
  const there = quote("io:NVDA", 141.61, 141.63, 141.63, 0.000045, { makerFee: 0.000015 });
  const set = new VenueSet(true, 1000, here, [there], true);
  const close = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} against ${b}`);
  close(set.rows()[0].cost.total_bps, 5.206);
  close(set.advise().saves_bps, 3.34);
  assert.equal(new VenueSet(true, 1000, here, [{ ...there, sweepComplete: false }], true).advise(), null);
});
