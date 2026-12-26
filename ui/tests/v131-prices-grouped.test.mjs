// A price that came as text goes to the screen with its thousands separated: 86,120.5, not 86120.5, in the breakout entry, the iceberg, the
// ladder, a bot's order and the hints of the book, as in the columns beside them (owner's rule 23.12). The second test reads the source: a
// price field written into a text as it came is found, so a new one does not come back.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { entryArmedText, entrySummary, orderText } from "../src/entry.ts";
import { pxText } from "../src/format.ts";
import { icebergStartedText, icebergSummary } from "../src/iceberg.ts";
import { ladderSummary } from "../src/tpLadder.ts";

const SRC = path.resolve(import.meta.dirname, "../src");
const entry = { is_buy: true, total_sz: "0.0116", trigger: "mark", cross: "up", level: "86120.5", style: "ioc", limit_px: "86421.9", cap_bps: 35, rest_ms: 30_000 };
const answer = { id: 4, level: "86120.5", limit_px: "86421.9", size: "0.0116", notional_usd: 1000, trigger: "mark price", cross: "up", is_buy: true };

test("the breakout entry, the iceberg and the ladder write a price in five digits with its separator", () => {
  const texts = [
    entrySummary(entry), orderText({ ...entry, style: "limit" }), orderText({ ...entry, trigger_mode: "exchange" }),
    entryArmedText(answer, "BTC", "ioc"), entryArmedText(answer, "BTC", "limit"), entryArmedText({ ...answer, trigger_mode: "exchange" }, "BTC", "ioc"),
    icebergSummary({ is_buy: true, filled_sz: "0", total_sz: "1", display_sz: "0.2", variance_pct: 0, px: "86120.5", tif: "post-only", reduce_only: false }, "BTC"),
    icebergStartedText({ id: 1, px: "86120.5", total_sz: "1", display_sz: "0.2" }, "BTC", true, "alo"),
    ladderSummary([{ px: 86120.5, share_pct: 50 }, { px: 90000, share_pct: 50 }]),
  ];
  for (const text of texts) {
    assert.match(text, /8[66],\d{3}\.\d|90,000/, text);
    assert.doesNotMatch(text, /\d{5}/, text);
  }
  assert.equal(pxText("0.0000264"), "0.0000264", "a price under one keeps its digits");
  assert.equal(pxText("1525.20"), "1,525.20", "and its last zero");
  assert.equal(pxText(null), "", "no price, no word");
});

test("the average of an order filled at several levels has one figure more than a price, not every digit of the division", () => {
  assert.equal(pxText("446.07413425512314207"), "446.074");
  assert.equal(pxText("86421.93333333333"), "86,421.9");
  assert.equal(pxText("0.00002641893"), "0.0000264189", "a price under one: six figures after its zeros");
  assert.equal(pxText("2000.0000000001"), "2,000");
  assert.equal(pxText("1234567.891"), "1,234,568", "the whole part stays whole");
  for (const px of ["60250.5", "446.07", "1525.20", "0.0000264", "100000", "3.45678"]) assert.equal(pxText(px).replaceAll(",", ""), px, "a price of the exchange stays as it came");
});

test("no price field goes into a text as it came", () => {
  const found = [];
  for (const file of fs.readdirSync(SRC, { recursive: true }).map(String)) {
    if (!/\.tsx?$/.test(file) || /^demo[\\/]/.test(file) || /^theme[\\/]/.test(file)) continue;
    fs.readFileSync(path.join(SRC, file), "utf8").split(/\r?\n/).forEach((line, i) => {
      const code = line.replace(/\/\/ .*$/, "");
      for (const m of code.matchAll(/(\$\{|(?<![=\w])\{)[\w.?!]*(?:\.px|_px|[a-z]Px|\.level)\}/g)) {
        // a key of a list or a cache is no text: nobody reads it
        if (/key\b|keyOf|shape = |\.join\(|`\$\{position\.coin\}\||lastGhost|JSON\.stringify/.test(code)) continue;
        // the wallet's page has its prices written by exactPx (src/dossier.ts)
        if (/WalletDossier\.tsx$/.test(file)) continue;
        // formatted before it gets here (fmtPx, fmtTickPx), or no price: the shift of a drawing
        if (/\{(?:fromPx|props\.planPx)\}/.test(m[0]) || /data-range=/.test(code)) continue;
        found.push(`${file.replace(/\\/g, "/")}:${i + 1} ${m[0]}`);
      }
    });
  }
  assert.deepEqual(found, []);
});
