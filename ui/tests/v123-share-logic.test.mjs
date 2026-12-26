// Share mode, the rules (src/shareMode.ts, the terms of src/shareScrub.ts, the formatters of src/format.ts): what is hidden, in what width, what is
// left, what the levels do. No browser: the page's walk is tests/v123-share-net.test.mjs.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { maskAmounts } from "../src/diagnostics.ts";
import { fmtPnlUsd, fmtSavings, fmtSignedUsd, fmtSizeUsd, fmtUsd, fmtUsdPublic, shortAddr } from "../src/format.ts";
import { MASK, MASK_ADDRESS, ownLabel, cornerFromSearch, identityTerms, isAmountUnit, hideCoinSizes, hideDollars, hideIdentity, maskNumbers, setCoinSymbols, setIdentityTerms, setShare, share, shareCell, shareFromSearch, shareQuery, toggleShare, withShareParam } from "../src/shareMode.ts";
import { rememberNames, symbolsOf, termsOf } from "../src/shareTerms.ts";
import { chartLevels } from "../src/chart.ts";
import { chasingLevels } from "../src/chartChasing.ts";
import { markoutLabel } from "../src/chartMarkers.ts";
import { ladderLevels } from "../src/ladder.ts";
import { paperLevels } from "../src/replayPaper.ts";

const ADDRESS = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
const HASH = `0x${"ab12".repeat(16)}`;

afterEach(() => {
  setShare({ on: false, amounts: true, corner: false });
  setIdentityTerms([]);
});

test("share mode starts off, and turns on at the strict level (amounts hidden), whatever the level was before", () => {
  assert.equal(shareCell.get().on, false);
  assert.equal(share.on(), false);
  setShare({ on: true, amounts: false });
  setShare({ on: false });
  toggleShare();
  assert.equal(shareCell.get().on, true);
  assert.equal(shareCell.get().amounts, true, "a relaxed level of before is not kept");
  assert.equal(share.amounts(), true);
  toggleShare();
  assert.equal(share.on(), false);
});

test("the address says how a page starts: share=1 strict, share=identity relaxed, anything else off; a pop-out is opened with the same", () => {
  assert.deepEqual(shareFromSearch("?seed=42&share=1"), { on: true, amounts: true });
  assert.deepEqual(shareFromSearch("?share=identity"), { on: true, amounts: false });
  assert.deepEqual(shareFromSearch("?share=0"), { on: false, amounts: true });
  assert.deepEqual(shareFromSearch(""), { on: false, amounts: true });
  assert.equal(cornerFromSearch("?share=1&corner=1"), true);
  assert.equal(cornerFromSearch("?share=1"), false);
  assert.equal(cornerFromSearch("?corner=yes"), false);
  assert.equal(shareQuery({ on: false, amounts: true }), "");
  assert.equal(shareQuery({ on: true, amounts: true }), "1");
  assert.equal(shareQuery({ on: true, amounts: false }), "identity");
  assert.equal(withShareParam("/?pop=chart"), "/?pop=chart", "off: the address is as it was");
  setShare({ on: true });
  assert.equal(withShareParam("/?pop=chart&coin=BTC"), "/?pop=chart&coin=BTC&share=1");
  assert.equal(withShareParam("/pop"), "/pop?share=1");
  setShare({ amounts: false });
  assert.equal(withShareParam("/?pop=dom"), "/?pop=dom&share=identity");
});

test("while off nothing is changed: every formatter and every helper gives back what it was given", () => {
  assert.equal(fmtUsd(1234.5), "$1,234.50");
  assert.equal(fmtSignedUsd(-12.34), "-$12.34");
  assert.equal(fmtPnlUsd(5), "+$5.00");
  assert.equal(fmtSizeUsd(250), "$250");
  assert.equal(fmtSavings(0.0036), "+$0.0036");
  assert.equal(shortAddr(ADDRESS), "0x7a3f...9e37");
  assert.equal(share.amount("12.5"), "12.5");
  assert.equal(share.address(ADDRESS), ADDRESS);
  assert.equal(share.text(`BUY 3.5 @ 64.1 (${ADDRESS})`), `BUY 3.5 @ 64.1 (${ADDRESS})`);
});

test("on: a figure of the person's is the same three dots whatever its size, a missing figure stays a dash, a market's figure stays", () => {
  setShare({ on: true });
  for (const text of [fmtUsd(1), fmtUsd(123456.78), fmtUsd(-0.0042, 4), fmtSignedUsd(5), fmtSignedUsd(-5000000), fmtPnlUsd(0), fmtPnlUsd(31.4), fmtSizeUsd(9), fmtSizeUsd(120000), fmtSavings(0.01)]) assert.equal(text, MASK);
  assert.equal(MASK.length, 3, "one width");
  assert.equal(fmtUsd(null), "—");
  assert.equal(fmtSignedUsd(undefined), "—");
  assert.equal(fmtUsdPublic(1234.5), "$1,234.50", "a print of the tape is not the person's");
  assert.equal(shortAddr(ADDRESS), MASK_ADDRESS);
  assert.equal(shortAddr(null), "—");
});

test("on, amounts shown: the identity is hidden and the figures stay", () => {
  setShare({ on: true, amounts: false });
  assert.equal(fmtUsd(1234.5), "$1,234.50");
  assert.equal(fmtSignedUsd(-12.34), "-$12.34");
  assert.equal(share.amount("0.5"), "0.5");
  assert.equal(shortAddr(ADDRESS), MASK_ADDRESS);
  assert.equal(share.address(ADDRESS), MASK_ADDRESS);
  assert.equal(share.text(`filled 3.5 for ${ADDRESS}`), `filled 3.5 for ${MASK_ADDRESS}`);
});

test("an address in any of the forms the page writes, a hash, a bare key, in a sentence: all of it is hidden, the words around it stay", () => {
  const cases = [
    [`Account ${ADDRESS} is not approved`, `Account ${MASK_ADDRESS} is not approved`],
    ["0x7a3f...9e37", MASK_ADDRESS],
    ["0x7a3f..9e37", MASK_ADDRESS],
    ["0x7a3f…9e37", MASK_ADDRESS],
    ["0x7a3f 9e37", `${MASK_ADDRESS} 9e37`],
    [`tx ${HASH} sent`, `tx ${MASK_ADDRESS} sent`],
    [HASH.slice(2), MASK_ADDRESS],
    ["0X7A3F91C2D84E5B60", MASK_ADDRESS],
    ["0x10 and 0xff are numbers", "0x10 and 0xff are numbers"],
    ["http://127.0.0.1:8787/?pop=chart", "http://127.0.0.1:8787/?pop=chart"],
    ["BTC 60,235 · $3.05B", "BTC 60,235 · $3.05B"],
  ];
  for (const [input, want] of cases) assert.equal(hideIdentity(input), want, input);
});

test("a path of this computer is hidden whole; a URL, a date and a market name are not paths", () => {
  const cases = [
    ["config: C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml", `config: ${MASK}`],
    ["saved to D:/kerf-recordings/2026-12-10", `saved to ${MASK}`],
    ["folder \\\\nas\\share\\kerf", `folder ${MASK}`],
    ["opened /Users/jdoe/Library/kerf/kerf.toml now", `opened ${MASK} now`],
    ["~/kerf/kerf.toml", MASK],
    ["see https://kerfdesk.app/docs/setup", "see https://kerfdesk.app/docs/setup"],
    ["ETH/USDC 1/2 and xyz:NVDA", "ETH/USDC 1/2 and xyz:NVDA"],
    ["2026-12-10 08:31:43", "2026-12-10 08:31:43"],
  ];
  for (const [input, want] of cases) assert.equal(hideIdentity(input), want, input);
});

test("the terms of the account are hidden wherever they are written, in any letter case, longest first; a short term is left out", () => {
  setIdentityTerms(["Alice Private Desk", "Alice", "ab", "C:\\Users\\jdoe\\AppData\\Roaming\\kerf"]);
  assert.equal(hideIdentity("Trading as alice private desk now"), `Trading as ${MASK} now`);
  assert.equal(hideIdentity("Hello Alice"), `Hello ${MASK}`);
  assert.equal(hideIdentity("about abacus"), "about abacus", "two letters are no term");
  // whole words: an account called "main" is no part of "mainnet"
  setIdentityTerms(["main"]);
  assert.equal(hideIdentity("LIVE · mainnet"), "LIVE · mainnet");
  assert.equal(hideIdentity("account main, LIVE"), `account ${MASK}, LIVE`);
  // a term that ends in a separator is found before the file that follows it
  setIdentityTerms(["D:\\desk\\"]);
  assert.ok(!hideIdentity("D:\\desk\\kerf.toml").includes("desk"), "the folder is hidden");
  setIdentityTerms(["Alice Private Desk", "Alice", "ab", "C:\\Users\\jdoe\\AppData\\Roaming\\kerf"]);
  assert.equal(hideIdentity("in C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml"), `in ${MASK}`);
  setIdentityTerms([]);
  assert.equal(hideIdentity("Hello Alice"), "Hello Alice");
});

test("the terms come from the account's names and the paths the core says, and from nothing else", () => {
  const terms = termsOf({
    hello: { config_path: "C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml", agent_key_store: "Windows Credential Manager", accounts: [{ name: "Alice Private Desk", address: ADDRESS }, { name: "Bob" }], dexs: [{ name: "xyz" }] },
    state: { recording: { dir: "D:\\rec" } },
    xray: { config: { watch: [{ address: ADDRESS, label: "Nick Hidden Whale", kind: "whale" }, { address: HASH.slice(0, 42), label: "" }] } },
    desks: { desks: [{ name: "Scalps", address: ADDRESS }], copy: { leader: ADDRESS, followers: [{ address: ADDRESS, name: "Example follower", enabled: true }] } },
  });
  assert.deepEqual([...terms].sort(), ["Alice Private Desk", "Bob", "C:\\Users\\jdoe\\AppData\\Roaming\\kerf", "C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml", "D:\\rec", "Example follower", "Nick Hidden Whale", "Scalps", "Windows Credential Manager"].sort());
  assert.deepEqual(termsOf(null), []);
  assert.deepEqual(termsOf({ hello: null, state: null, desks: null }), []);
});

test("every dollar amount is hidden: sign, grouping, fraction and unit included; the words and the other numbers stay", () => {
  const cases = [
    ["$1,234.56", MASK],
    ["-$12", MASK],
    ["+$0.0036", MASK],
    ["−$7.5K", MASK],
    ["Slice $250 · Anti-Snipe ON", `Slice ${MASK} · Anti-Snipe ON`],
    ["gross $111.1K · long $98.8K / short $12.3K", `gross ${MASK} · long ${MASK} / short ${MASK}`],
    ["0.5 ETH at 3,412.5", "0.5 ETH at 3,412.5"],
    ["a $ sign alone", "a $ sign alone"],
  ];
  for (const [input, want] of cases) assert.equal(hideDollars(input), want, input);
});

test("the dollars of a price list and of the exchange's rule are nobody's own and stay, told by their words and not by the figure", () => {
  const stay = [
    "The code takes 4% off Hyperliquid's fee on your first $25M.",
    "under $25M of 14-day volume: 0.5 bps",
    "$25M and over: 0.2 bps",
    "0.5 bps, less from $25M of volume in 14 days",
    "per $10,000 filled",
    "Minimum order is $10: raise the risk or tighten the stop.",
    "under the $10 minimum",
    "min $10 (Hyperliquid)",
    "$0 from KERF on your bot's own orders",
  ];
  for (const text of stay) {
    assert.equal(hideDollars(text), text);
    assert.equal(maskNumbers(text).includes("$"), true, `a tooltip: ${maskNumbers(text)}`);
  }
  // a rate, an age, a licence are no amounts either; the dollars beside them are
  assert.equal(maskNumbers("Taker 4.50 bps, about $12.40"), `Taker 4.50 bps, about ${MASK}`);
  assert.equal(maskNumbers("Last data 0.3 s ago"), "Last data 0.3 s ago");
  assert.equal(maskNumbers("Copyright (c) 2025 TradingView, Inc., Apache License 2.0"), "Copyright (c) 2025 TradingView, Inc., Apache License 2.0");
  assert.equal(maskNumbers("$0.42"), MASK);
  // the same figures as somebody's money
  for (const [text, want] of [
    ["Equity $25M", `Equity ${MASK}`],
    ["$10,000 free", `${MASK} free`],
    ["min $10,500", `min ${MASK}`],
    ["min $10K", `min ${MASK}`],
    ["min $10.50", `min ${MASK}`],
    ["Minimum order is $10, you have $512.20", `Minimum order is $10, you have ${MASK}`],
  ])
    assert.equal(hideDollars(text), want, text);
});

test("a quantity of a market's coin is a size: the number in front of a symbol is dots and the symbol stays", () => {
  setCoinSymbols(["HYPE", "ETH", "USDC", "NVDA", "x", "waytoolongasymbol"]);
  const cases = [
    ["BUY 15.59 HYPE · $1,000", `BUY ${MASK} HYPE · $1,000`],
    ["Sell 34.1339 ETH at market", `Sell ${MASK} ETH at market`],
    ["2,000 USDC free", `${MASK} USDC free`],
    ["50 HYPE", `${MASK} HYPE`],
    ["-0.5ETH", `${MASK}ETH`],
    ["1.5K HYPE", `${MASK} HYPE`],
    ["HYPE 64.119", "HYPE 64.119"],
    ["10x ETH", "10x ETH"],
    ["Net funding +11% HYPE", "Net funding +11% HYPE"],
    ["15 HYPERLIQUID", "15 HYPERLIQUID"],
    ["market xHYPE 5", "market xHYPE 5"],
  ];
  for (const [input, want] of cases) assert.equal(hideCoinSizes(input), want, input);
  setCoinSymbols([]);
  assert.equal(hideCoinSizes("BUY 15.59 HYPE"), "BUY 15.59 HYPE", "no symbols, no rule");
});

test("free text from the engine: identity and amounts hidden, the price after an @ stays, a short count stays, an id stays", () => {
  setShare({ on: true });
  assert.equal(share.text("BUY 31.19 @ 64.119 ($1999.87)"), `BUY ${MASK} @ 64.119 (${MASK})`);
  assert.equal(share.text("SELL 0.2398 @ 1667.7 ($399.91)"), `SELL ${MASK} @ 1667.7 (${MASK})`);
  // an id is no amount and no identity: an order's number stays, whatever its length; the size in the same line does not
  assert.equal(share.text("Order #1005 placed, 3 slices, 12 fills"), "Order #1005 placed, 3 slices, 12 fills");
  assert.equal(share.text("resting oid 1002"), "resting oid 1002");
  assert.equal(share.text("TAKE-PROFIT SELL 31.19 trigger 66.681 (reduce-only) oid=10023 cloid: 4455"), `TAKE-PROFIT SELL ${MASK} trigger ${MASK} (reduce-only) oid=10023 cloid: 4455`);
  assert.equal(share.text("a balance of 12345 and id 1002 and 9"), `a balance of ${MASK} and id 1002 and 9`, "a number of four digits that is not an id reads as an amount");
  assert.equal(share.text(`agent ${ADDRESS} needs $512.40, has $498.17`), `agent ${MASK_ADDRESS} needs ${MASK}, has ${MASK}`);
  assert.equal(share.text("funding +$0.0016 on -0.2398 at 0.0004%/h"), `funding ${MASK} on -${MASK} at ${MASK}%/h`);
  setShare({ amounts: false });
  assert.equal(share.text("BUY 31.19 @ 64.119 ($1999.87)"), "BUY 31.19 @ 64.119 ($1999.87)");
});

test("a secret is never shown while share mode is on, and a name is the dots", () => {
  assert.equal(share.secret("abcd1234"), "abcd1234");
  setShare({ on: true, amounts: false });
  assert.equal(share.secret("abcd1234"), "••••••••");
  assert.equal(share.secret(""), "");
  assert.equal(share.name("Desktop Agent"), MASK);
});

test("the bug report's scan is the same as before, with a token of its own for share mode", () => {
  assert.equal(maskAmounts("need $512.40, have 3"), "need $#, have 3");
  assert.equal(maskAmounts("need $512.40, have 3", MASK), `need $${MASK}, have 3`);
});

test("the names an answer of the core carries join the terms (the accounts routes only), and each part of the page keeps its own terms", () => {
  rememberNames("/api/accounts/discover", { master: ADDRESS, sub_accounts: [{ name: "Example scalps", address: HASH.slice(0, 42), account_value: 5 }, { name: "ab", address: ADDRESS }] });
  rememberNames("/api/xray", { whales: [{ address: ADDRESS, label: "Somebody Elses Whale" }] });
  rememberNames("/api/candles/watch", [{ name: "Not An Account", address: ADDRESS }]);
  assert.deepEqual([...identityTerms()], ["Example scalps"], "a name beside an address, from the person's own accounts routes: and not from a wallet of the market, not from another route, not two letters");
  setIdentityTerms(["Alice Private Desk"]);
  setIdentityTerms(["Agent One"], "agents");
  assert.deepEqual([...identityTerms()].sort(), ["Agent One", "Alice Private Desk", "Example scalps"]);
  setIdentityTerms([], "agents");
  assert.deepEqual([...identityTerms()].sort(), ["Alice Private Desk", "Example scalps"], "one part's update leaves the others' terms");
  setIdentityTerms([], "answers");
});

test("the symbols of the markets: the base of a perp, both coins of a spot pair, the dollars", () => {
  const symbols = symbolsOf([{ coin: "HYPE", name: "HYPE" }, { coin: "xyz:NVDA", name: "NVDA" }, { coin: "@107", name: "HYPE/USDC" }, { coin: "BTC" }]);
  assert.deepEqual(symbols.sort(), ["BTC", "HYPE", "NVDA", "USD", "USDC", "USDH", "USDT", "xyz"]);
  assert.ok(symbolsOf(null).includes("USDC"));
  setCoinSymbols(symbols);
  const part = maskNumbers(hideCoinSizes("xyz:NVDA: BUY filled in part, 2 xyz:NVDA of 5 xyz:NVDA. The rest was cancelled"));
  assert.equal(part, `xyz:NVDA: BUY filled in part, ${MASK} xyz:NVDA of ${MASK} xyz:NVDA. The rest was cancelled`, "a whole size of a market of another dex");
});

test("a field of a record or an answer is hidden by its name: money and sizes are dots, ids, markets and words are not", () => {
  setShare({ on: true });
  assert.equal(share.field("notional_usd", "7351.62"), MASK);
  assert.equal(share.field("unrealized_pnl", "-137.41"), MASK);
  assert.equal(share.field("size", "31"), MASK, "a whole size too");
  assert.equal(share.field("margin_used", "1470.32"), MASK);
  assert.equal(share.field("coin", "HYPE"), "HYPE");
  assert.equal(share.field("oid", "1002"), "1002");
  assert.equal(share.field("account", ADDRESS), MASK_ADDRESS, "an address is hidden whatever its field is called");
  assert.equal(share.field("note", "filled 3.5 at 64.1"), `filled ${MASK} at ${MASK}`);
  setShare({ amounts: false });
  assert.equal(share.field("notional_usd", "7351.62"), "7351.62");
});

test("the units of a number field: money, a coin and the price of an order are amounts; a distance, a time and a percent are settings", () => {
  for (const unit of ["USD", "$", "usd", "ETH", "HYPE", "px", "USDC"]) assert.equal(isAmountUnit(unit), true, unit);
  for (const unit of ["bps", "%", "+%", "% eq", "s", "min", "x", "bars", "/h", "", undefined]) assert.equal(isAmountUnit(unit), false, String(unit));
});

// ---- the labels of the account's own levels on the chart: one shape --------------------------------------------------------------------------------------

/** every kind of own level the chart draws, from the modules that make them: the resting orders of the desk, a ladder, a chased order, the paper account, a past fill */
function ownLevels() {
  const order = (patch) => ({ coin: "HYPE", owner: "manual", is_buy: true, px: "63.5", sz: "3.1", oid: 7, movable: false, tpsl: null, trigger_px: null, reduce_only: false, ...patch });
  const orders = [
    order({ movable: true }),
    order({ oid: 8, px: "63.0", sz: "2.2" }),
    order({ oid: 9, is_buy: false, px: "66.0", sz: "1.5", movable: true }),
    order({ oid: 10, tpsl: "sl", trigger_px: "62.8", reduce_only: true, movable: true }),
    order({ oid: 11, tpsl: "tp", trigger_px: "66.7", reduce_only: true, movable: true }),
  ];
  const position = { coin: "HYPE", szi: "31.2", entry_px: 64.1 };
  const ladder = {
    id: 2,
    coin: "HYPE",
    is_buy: true,
    finished_ms: null,
    levels: [64, 63.9, 63.8, 63.7].map((px, i) => ({ px: String(px), sz: "1.5", usd: 96 + i, state: "resting", oid: 100 + i })),
  };
  const marks = [{ id: 5, coin: "HYPE", px: 64.05, sz: 2.5, side: "bid", label: "CHASE" }];
  const paper = {
    position: { entry: 64.1, long: true, size: 3.5 },
    exits: { stop: 62.9, rungs: [{ px: 66, share: 50, done: false }] },
    orders: [{ id: 1, kind: "limit", side: "buy", px: 63.2, size: 0.5 }],
  };
  return [
    ...chartLevels("HYPE", orders, [position], []),
    ...ladderLevels("HYPE", [ladder]),
    ...chasingLevels("HYPE", marks),
    ...paperLevels(paper, 2),
  ].map((level) => level.label).concat([markoutLabel({ past: { pnl: 12.34, fee: 0.2, dir: "Close Long" }, m5: null, m30: null }), markoutLabel({ past: { pnl: -3.1, fee: 0.2, dir: "Close Long" }, m5: null, m30: null })]);
}

test("the labels of the account's own levels on the chart, share mode off: as the chart always drew them", () => {
  setShare({ on: false });
  const labels = ownLevels();
  for (const expected of ["BUY $197", "SELL $99", "BUY $139", "ENTRY LONG", "SL", "TP", "LADDER #2 START", "LADDER #2 END", "CHASE $160", "BUY 0.5", "+$12", "-$3.10"]) {
    assert.ok(labels.includes(expected), `${expected} in ${JSON.stringify(labels)}`);
  }
  assert.ok(labels.some((label) => /^\$\d+$/.test(label)), "a ladder step carries its size alone");
});

test("the labels of the account's own levels on the chart, share mode on: one shape, the name and the kind stay and the size is one part of dots", () => {
  setShare({ on: true, amounts: true });
  const labels = ownLevels();
  const SHAPE = /^[A-Z][A-Za-z0-9#.% ]*[A-Za-z0-9%](?: · •••)?$/;
  for (const label of labels) {
    assert.match(label, SHAPE, `one shape: ${label}`);
    assert.ok(!label.includes("$") && !/\d{3,}/.test(label.replace(/#\d+/g, "")), `no figure of the account: ${label}`);
    assert.notEqual(label, MASK, "never dots alone");
  }
  // the kinds that carried a size
  for (const expected of ["BUY · •••", "SELL · •••", "LADDER #2 · •••", "CHASE · •••", "CLOSED · •••"]) assert.ok(labels.includes(expected), `${expected} in ${JSON.stringify(labels)}`);
  // the kinds that carry none are their name
  for (const expected of ["ENTRY LONG", "SL", "TP", "LADDER #2 START", "LADDER #2 END"]) assert.ok(labels.includes(expected), expected);
  // the same size part everywhere: nothing between the name and the dots but " · "
  assert.equal(ownLabel("BUY", "$200"), "BUY · •••");
  assert.equal(ownLabel("LADDER #2", "$200", true), "LADDER #2 · •••");
  assert.equal(ownLabel("ENTRY LONG"), "ENTRY LONG");
  // the amounts shown (identity only): the label is as it is off
  setShare({ amounts: false });
  assert.equal(ownLabel("BUY", "$200"), "BUY $200");
  assert.equal(ownLabel("LADDER #2", "$200", true), "$200");
});
