// The geometry of the liquidation magnets on the chart: which band a zone gets, how tall (never
// under 3 px), how strong (the largest notional is the strongest), where its label stands, and
// which zone the pointer holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALPHA_MAX, ALPHA_MIN, MIN_BAND_PX, bandAt, bandRect, barOpacity, magnetAlpha, magnetBands, offPaneNotes } from "../src/magnets.ts";

const zone = (extra = {}) => ({ side: "long", lo: 1600, hi: 1610, px: 1605, notional_usd: 12_400_000, wallets: 7, distance_bps: -184, ...extra });

/** a scale of 2 px per price unit, 2000 at y = 0 (so 1600 is at y = 800): only what a test needs */
const yOf = (px) => (2000 - px) * 2;
const PRICE_H = 900;

test("a band runs from the zone's highest price to its lowest, in the pane's pixels", () => {
  const rect = bandRect(zone({ lo: 1950, hi: 1960 }), yOf, PRICE_H);
  assert.deepEqual(rect, { top: 80, height: 20 });
  // a zone with one price is the same band as the zone read the other way round
  assert.deepEqual(bandRect(zone({ lo: 1960, hi: 1950 }), yOf, PRICE_H), rect);
});

test("a band is at least 3 px tall, however narrow its zone, around the middle of its prices", () => {
  assert.equal(MIN_BAND_PX, 3);
  const one = bandRect(zone({ lo: 1900, hi: 1900 }), yOf, PRICE_H);
  assert.equal(one.height, 3);
  assert.equal(one.top, 200 - 1.5, "centred on the zone's price");
  const thin = bandRect(zone({ lo: 1900, hi: 1900.5 }), yOf, PRICE_H);
  assert.equal(thin.height, 3, "a zone of one pixel is made three");
  const wide = bandRect(zone({ lo: 1900, hi: 1905 }), yOf, PRICE_H);
  assert.equal(wide.height, 10, "a zone that is tall enough keeps its own height");
});

test("a band that reaches over an edge of the price area is cut at the edge", () => {
  const over = bandRect(zone({ lo: 1540, hi: 1560 }), yOf, PRICE_H);
  assert.deepEqual(over, { top: 880, height: 20 }, "1560 is at y = 880 and the area ends at 900");
  const above = bandRect(zone({ lo: 1995, hi: 2010 }), yOf, PRICE_H);
  assert.deepEqual(above, { top: 0, height: 10 }, "2010 is above the pane");
  assert.equal(bandRect(zone({ lo: 2100, hi: 2110 }), yOf, PRICE_H), null);
  assert.equal(bandRect(zone({ lo: 1500, hi: 1510 }), yOf, PRICE_H), null);
  assert.equal(bandRect(zone(), () => null, PRICE_H), null, "no place on the scale");
  assert.equal(bandRect(zone(), () => Number.NaN, PRICE_H), null);
});

test("the largest zone is the strongest, the others fade with the square root of their share, none is invisible", () => {
  assert.equal(magnetAlpha(10, 10), ALPHA_MAX);
  assert.equal(magnetAlpha(1, 1), ALPHA_MAX, "one zone alone");
  assert.equal(magnetAlpha(0, 10), ALPHA_MIN);
  assert.equal(magnetAlpha(5, 0), ALPHA_MIN);
  assert.ok(ALPHA_MIN > 0);
  const shares = [0.01, 0.1, 0.25, 0.5, 0.9, 1];
  const alphas = shares.map((share) => magnetAlpha(share * 1000, 1000));
  for (let i = 1; i < alphas.length; i += 1) assert.ok(alphas[i] > alphas[i - 1], "more notional, stronger");
  assert.ok(alphas[0] > ALPHA_MIN && alphas[0] < alphas[1]);
  assert.equal(magnetAlpha(250, 1000), Number((ALPHA_MIN + (ALPHA_MAX - ALPHA_MIN) * 0.5).toFixed(4)), "a quarter of the notional is half way up the range");
  assert.equal(magnetAlpha(5000, 1000), ALPHA_MAX, "never above the strongest");
});

test("the bands of a list of zones: those on the pane, each with its strength and its label", () => {
  const zones = [
    zone({ lo: 1500, hi: 1510, notional_usd: 1_000_000 }),
    zone({ lo: 1950, hi: 1960, notional_usd: 4_000_000, wallets: 2, distance_bps: -300 }),
    zone({ lo: 1800, hi: 1800, notional_usd: 16_000_000, wallets: 9, distance_bps: -500, side: "long" }),
    zone({ lo: 1990, hi: 1992, notional_usd: 8_000_000, side: "short", wallets: 3, distance_bps: 120 }),
  ];
  const bands = magnetBands(zones, yOf, PRICE_H);
  assert.equal(bands.length, 3, "the zone below the area is left out");
  assert.deepEqual(bands.map((band) => band.zone.notional_usd), [4_000_000, 16_000_000, 8_000_000], "the zones' own order");
  assert.deepEqual(bands.map((band) => band.alpha), [magnetAlpha(4e6, 16e6), ALPHA_MAX, magnetAlpha(8e6, 16e6)], "strength against the largest zone of all, the one off the pane included");
  assert.deepEqual(
    bands.map((band) => band.label),
    ["$4.0M · 2 · -300 bps", "$16.0M · 9 · -500 bps", "$8.0M · 3 · +120 bps"],
  );
  assert.ok(bands.every((band) => band.height >= MIN_BAND_PX));
});

test("two labels never share a row: the lower one steps down", () => {
  const zones = [zone({ lo: 1900, hi: 1900 }), zone({ lo: 1899.5, hi: 1899.5, notional_usd: 5 }), zone({ lo: 1899, hi: 1899, notional_usd: 6 })];
  const bands = magnetBands(zones, yOf, PRICE_H);
  const ys = bands.map((band) => band.labelY).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i] - ys[i - 1] >= 13, `${ys[i - 1]} and ${ys[i]} are a row apart`);
  assert.equal(Math.min(...ys), Math.min(...bands.map((band) => band.top + band.height / 2)), "the highest label keeps its place");
});

test("the pointer holds the band it is on, a few pixels of slack either side, the thinnest of several", () => {
  const bands = magnetBands([zone({ lo: 1900, hi: 1900 }), zone({ lo: 1850, hi: 1950, notional_usd: 2_000_000 })], yOf, PRICE_H);
  const thin = bands[0];
  const wide = bands[1];
  assert.equal(bandAt(bands, thin.top + 1), thin, "on the narrow band, which lies inside the wide one");
  assert.equal(bandAt(bands, thin.top - 2.5), thin, "slack above");
  assert.equal(bandAt(bands, thin.top + thin.height + 2.5), thin, "and below");
  assert.equal(bandAt(bands, wide.top + 5), wide, "elsewhere in the wide one");
  assert.equal(bandAt(bands, wide.top - 10), null);
  assert.equal(bandAt(bands, wide.top + wide.height + 10), null);
  assert.equal(bandAt([], 100), null);
});

test("the thin bar on the book's and the ladder's edge: the largest zone solid, the others by the square root of their share", () => {
  const zones = [{ notional_usd: 100 }, { notional_usd: 25 }, { notional_usd: 1 }];
  assert.equal(barOpacity(zones[0], zones), 1);
  assert.equal(barOpacity(zones[1], zones), 0.675);
  assert.ok(barOpacity(zones[2], zones) > 0.35 && barOpacity(zones[2], zones) < 0.675);
  assert.equal(barOpacity({ notional_usd: 0 }, [{ notional_usd: 0 }]), 0.35);
});

test("zones beyond the visible prices are counted at the edge they lie past, with the nearest named", () => {
  const zones = [
    zone({ side: "long", lo: 1500, hi: 1505, px: 1502, notional_usd: 2_000_000, wallets: 2, distance_bps: -900 }),
    zone({ side: "long", lo: 1450, hi: 1460, px: 1455, notional_usd: 500_000, wallets: 1, distance_bps: -1200 }),
    zone({ side: "long", lo: 1600, hi: 1610, px: 1605 }),
    zone({ side: "short", lo: 2100, hi: 2110, px: 2105, notional_usd: 1_030_857, wallets: 1, distance_bps: 1011 }),
  ];
  const notes = offPaneNotes(zones, yOf, PRICE_H);
  assert.equal(notes.above, "▲ 1 zone above · nearest $1.0M · 1 · +1011 bps");
  assert.equal(notes.below, "▼ 2 zones below · nearest $2.0M · 2 · -900 bps");
  // every zone on the pane: nothing to say; a price with no place on the scale is left out
  assert.deepEqual(offPaneNotes([zone()], yOf, PRICE_H), { above: null, below: null });
  assert.deepEqual(offPaneNotes(zones, () => null, PRICE_H), { above: null, below: null });
});