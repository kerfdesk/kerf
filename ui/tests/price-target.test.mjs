// A price goes only to a field of its own market (v1.3.1): every price field against a price of every market, and no field and no
// source in the page's code without its market. In a browser: v131-picked-price-market-visual.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { clearPriceTarget, priceTargetFor, retargetPrice, setPriceTarget, subscribePriceTarget } from "../src/priceTarget.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = readdirSync(SRC, { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f)).map((f) => ({ f: f.replaceAll("\\", "/"), text: readFileSync(join(SRC, f), "utf8") }));
/** every price field of the page as it is written: its id and its market */
const fields = files.flatMap(({ f, text }) => [...text.matchAll(/<PriceInput\b[^>]*?\bid=(?:"([^"]+)"|\{`([^`]+)`\})(?:\s+coin=\{([^}]+)\})?/g)].map((m) => ({ f, id: m[1] ?? m[2], coin: m[3] })));
const MARKETS = ["BTC", "HYPE", "ETH", "xyz:NVDA", "io:NVDA", "@107"];

test("the fields are the ones known here, and each says its market", () => {
  assert.deepEqual(fields.map((x) => x.id).sort(), ["alert-price", "entry-level", "iceberg-px", "ladder-end", "ladder-start", "limit-px", "maker-entry", "maker-sl", "maker-tp", "stop-${coin.coin}", "twap-guard"]);
  for (const x of fields) assert.ok(x.coin, `${x.f}: ${x.id} has no market`);
  assert.equal(files.reduce((n, { text }) => n + (text.match(/<PriceInput\b/g) ?? []).length, 0), fields.length, "no field is missed by this reading");
});

test("each source gives the market with the price: the chart's menu, its Shift+Click, the book and the DOM ladder", () => {
  const calls = files.flatMap(({ f, text }) => [...text.matchAll(/(?<!function )\bsendPrice\((.+?)\);/g)].map((m) => `${f}: ${m[1]}`));
  assert.deepEqual(calls.sort(), ["components/ChartDock.tsx: plain, coin", "components/ChartDock.tsx: pxPlain(pxText), coin", "components/MarketPanel.tsx: px, coin"]);
});

test("every field against a price of every market: it takes its own market's and no other", () => {
  let taken = 0;
  for (const { id } of fields)
    for (const mine of MARKETS)
      for (const from of MARKETS) {
        let got = null;
        setPriceTarget({ id, coin: mine, label: id, set: (px) => (got = px) });
        priceTargetFor(from)?.set("60136");
        assert.equal(got, mine === from ? "60136" : null, `${id} of ${mine}, a price of ${from}`);
        if (got) taken += 1;
        clearPriceTarget(id);
        assert.equal(priceTargetFor(mine), null);
      }
  assert.equal(taken, fields.length * MARKETS.length);
});

test("a field that waits goes along with its market: the price of the one before is no longer its own", () => {
  let told = 0;
  const stop = subscribePriceTarget(() => (told += 1));
  setPriceTarget({ id: "maker-sl", coin: "HYPE", label: "Stop-loss price", set: () => {} });
  retargetPrice("maker-sl", "BTC", "Stop-loss price");
  assert.equal(priceTargetFor("HYPE"), null);
  assert.equal(priceTargetFor("BTC").id, "maker-sl");
  assert.equal(told, 2);
  retargetPrice("maker-sl", "BTC", "Stop-loss price");
  retargetPrice("ladder-start", "ETH", "Ladder start price");
  assert.equal(told, 2, "nothing moved: nothing is told");
  // a field with no market (an alert whose market is not named yet) takes nothing, also not from a chart that has none
  setPriceTarget({ id: "alert-price", coin: "", label: "alert price", set: () => {} });
  for (const from of [...MARKETS, ""]) assert.equal(priceTargetFor(from), null);
  clearPriceTarget("maker-sl");
  clearPriceTarget("alert-price");
  stop();
});
