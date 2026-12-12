// The page's own arithmetic against Hyperliquid mainnet, on snapshots taken on 2026-12-02 (public data, no address):
// the price grid and the lot on 264 live books (the file the Rust core is held to as well,
// crates/hl-core/src/mainnet_grid_tests.rs), and the liquidation estimate of the R:R box on the positions of public
// accounts, whose `liquidationPx` is the exchange's own answer.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { snapPx, tickAt } from "../src/chart.ts";
import { pxDecimals } from "../src/format.ts";
import { cutSize, liquidationPx, riskLive } from "../src/rrLive.ts";

const grid = JSON.parse(readFileSync(new URL("../../crates/hl-core/src/testdata/mainnet_grid_2026_12_02.json", import.meta.url), "utf8"));
// The positions of public accounts are a snapshot kept out of git on purpose (tests/data/ is ignored), so a machine that is not the author's does not
// have the file, and the two tests that read it are skipped there with the reason. The data is never committed or copied.
const POSITIONS = new URL("./data/mainnet-positions-2026-12-02.json", import.meta.url);
const havePositions = existsSync(POSITIONS);
const positions = havePositions ? JSON.parse(readFileSync(POSITIONS, "utf8")).positions : [];
const skipPositions = havePositions ? false : "tests/data/mainnet-positions-2026-12-02.json is a snapshot kept out of git on purpose: it is only on the machine that took it";
const maxDecimals = (market) => (market.kind === "spot" ? 8 : 6);

test("every price resting on a mainnet book is on the page's grid and is left where it is", () => {
  let levels = 0;
  for (const market of grid.markets) {
    for (const text of [...market.bids, ...market.asks]) {
      const px = Number(text);
      levels += 1;
      assert.equal(snapPx(px, market.sz_decimals, maxDecimals(market)), px, `${market.coin} ${text}`);
      const decimals = pxDecimals(px, market.sz_decimals, maxDecimals(market));
      assert.ok((text.split(".")[1] ?? "").replace(/0+$/, "").length <= decimals, `${market.coin} ${text}: ${decimals} decimals`);
    }
  }
  assert.ok(levels >= 3000, `${levels} levels`);
});

test("a price off the grid snaps to the price the exchange's rule gives, on every market", () => {
  let checked = 0;
  let ties = 0;
  for (const market of grid.markets) {
    for (const vector of market.vectors) {
      const px = Number(vector.px);
      const got = snapPx(px, market.sz_decimals, maxDecimals(market));
      const [down, up, nearest] = [Number(vector.down), Number(vector.up), Number(vector.nearest)];
      // a price within a billionth of a tick of the middle between two prices: a double cannot say which side it is
      // on, and either neighbour is a valid price
      const tick = up - down;
      if (tick > 0 && Math.abs(px - (down + up) / 2) <= tick * 1e-9 + Number.EPSILON * px * 4) {
        ties += 1;
        assert.ok(got === down || got === up, `${market.coin} ${vector.px} -> ${got}`);
        continue;
      }
      assert.equal(got, nearest, `${market.coin} ${vector.px}`);
      // one tick of the page above a snapped price is a price of the grid again
      const next = got + tickAt(got, market.sz_decimals, maxDecimals(market));
      assert.ok(Math.abs(snapPx(next, market.sz_decimals, maxDecimals(market)) - next) <= next * 1e-12, `${market.coin} ${got} + a tick`);
      checked += 1;
    }
  }
  assert.ok(checked >= 4900 && ties <= 900, `${checked} vectors, ${ties} ties`);
});

test("a size is cut down to the market's lot exactly as the exchange counts it", () => {
  let checked = 0;
  for (const market of grid.markets) {
    for (const vector of market.sizes) {
      const got = cutSize(Number(vector.sz_raw), market.sz_decimals);
      assert.equal(Number(got.toFixed(market.sz_decimals)), Number(vector.sz), `${market.coin} ${vector.sz_raw}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 1500, `${checked} sizes`);
});

const marginOf = (p) => ({
  leverage: p.leverage,
  maxLeverage: p.maxLeverage,
  cross: p.cross,
  accountValue: p.cross ? Number(p.crossAccountValue) : null,
  otherMaintenanceUsd: p.otherMaintenanceUsd,
});

test("the liquidation rule gives the exchange's own liquidationPx for live mainnet positions", { skip: skipPositions }, () => {
  let cross = 0;
  let isolated = 0;
  for (const p of positions) {
    const szi = Number(p.szi);
    const kind = szi > 0 ? "long" : "short";
    const real = Number(p.liquidationPx);
    if (p.cross) {
      // cross: the price of the moment and the account's value at it
      const got = liquidationPx(kind, p.markPx, Math.abs(szi), marginOf(p));
      assert.ok(got != null && Math.abs(got - real) / real < 1e-6, `${p.coin} cross: ${got} against ${real}`);
      cross += 1;
    } else {
      // isolated: the position's own margin; taken at the mark, that margin is what the exchange reports
      const rate = 1 / (2 * p.maxLeverage);
      const side = szi > 0 ? 1 : -1;
      const available = Number(p.marginUsed) - Number(p.positionValue) * rate;
      const got = p.markPx - (side * available) / Math.abs(szi) / (1 - rate * side);
      assert.ok(Math.abs(got - real) / real < 1e-6, `${p.coin} isolated: ${got} against ${real}`);
      isolated += 1;
    }
  }
  assert.ok(cross >= 20 && isolated >= 10, `${cross} cross, ${isolated} isolated`);
});

test("a box that adds to an open cross position is liquidated where the exchange would liquidate the sum", { skip: skipPositions }, () => {
  let checked = 0;
  for (const p of positions.filter((row) => row.cross)) {
    const szi = Number(p.szi);
    const kind = szi > 0 ? "long" : "short";
    const mark = p.markPx;
    const real = Number(p.liquidationPx);
    const margin = marginOf(p);
    // The box adds a sliver at the mark: the position after it is the one the exchange already answers for, so the
    // estimate must be the exchange's liquidationPx - whatever the average entry is.
    const sliver = Math.abs(szi) * 1e-9;
    const stop = kind === "long" ? mark * 0.99 : mark * 1.01;
    const live = riskLive({
      kind, entry: mark, stop, targets: [], risk: { mode: "usd", value: sliver * Math.abs(mark - stop) * 1.01 }, equity: margin.accountValue,
      rates: { makerBps: 0, takerBps: 0, builderBps: 0 }, szDecimals: 12, minNotional: 0,
      position: { szi, entryPx: Number(p.entryPx), markPx: mark }, margin,
    });
    if (!live.liquidation) continue;
    assert.ok(Math.abs(live.liquidation.px - real) / real < 1e-4, `${p.coin}: ${live.liquidation.px} against ${real} (entry ${p.entryPx}, mark ${mark})`);
    checked += 1;
  }
  assert.ok(checked >= 20, `${checked} positions`);
});
