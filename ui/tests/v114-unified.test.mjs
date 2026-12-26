// KERF v1.1.4, the unified account: every place of the page that reads an account's money must hold on the live profile of a Unified account
// (perps account value 0.0, spot USDC 13.13, a position's liquidation price null) and on the edge inputs (null, undefined, "0.0" strings, a zero
// leverage or price): a result is a finite number, or an explicit null (a dash with its reason), never NaN, Infinity, or a 0 passed off as a balance.
// Pure helpers (src/unifiedAccount.ts) and the figures built on them; the sandbox's unified profile is checked at the end. Run: node --test tests/v114-unified.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { accountTotals, cellText, figureValue, sortAccounts, standInNote } from "../src/accounts.ts";
import { DemoDesk } from "../src/demo/sim.ts";
import { deskEquity, deskEquityText, deskEquityTitle, groupReadout, leaderEquityLine, parsePreview } from "../src/multiDesk.ts";
import { liquidationCell } from "../src/positionRisk.ts";
import { panelLines, riskLive } from "../src/rrLive.ts";
import { viewsOf } from "../src/subAccounts.ts";
import { ticketMargin, ticketRisk } from "../src/ticket.ts";
import { PERPS_EMPTY_NOTE, UNIFIED_LIQ_TEXT, UNIFIED_LIQ_TITLE, accountLine, ambientPooled, collateralOf, effectiveMode, glanceFigures, isPooled, marginAt, modeWord, percentOf, perpsEmptyNote, positiveNumber, riskBudget, riskPctHint, roundedEquity, safeDiv, setAmbientPooled, subEquity, toNumber, unifiedLiquidation, usableEquity, walletEquity, equityTitle } from "../src/unifiedAccount.ts";

// the live profile: perps account value 0.0, spot USDC 13.13 (hold 0 without a position; with a 0.18 HYPE long at 66.731, cross 3x, the margin used is 4.00386)
const MARGIN_USED = (0.18 * 66.731) / 3;
const SESSION = { account_value: 13.13, withdrawable: 13.13 };
const ACCOUNT = (hold = 0) => ({
  mode: "unified",
  mode_label: "Unified",
  balance: {
    mode: "unified",
    effective: "unified",
    collateral_usd: 13.13,
    available_usd: 13.13 - hold,
    perps_value_usd: 0,
    per_dex: [],
    spot: [{ coin: "USDC", token: 0, total: 13.13, hold, entry_ntl: 13.13 }],
    spot_usdc_available: 13.13 - hold,
    perps_available: 13.13 - hold,
    portfolio_margin_ratio: null,
    note: null,
  },
});
// a standard account whose perps wallet is empty while the USDC sits in spot
const STANDARD_EMPTY = {
  mode: "manual",
  mode_label: "Manual",
  balance: { mode: "manual", effective: "manual", collateral_usd: 0, available_usd: 0, perps_value_usd: 0, per_dex: [["", 0]], spot: [{ coin: "USDC", token: 0, total: 13.13, hold: 0 }], spot_usdc_available: 13.13, perps_available: 0, portfolio_margin_ratio: null, note: null },
};
const STANDARD_FUNDED = { ...STANDARD_EMPTY, balance: { ...STANDARD_EMPTY.balance, collateral_usd: 500, available_usd: 480, perps_value_usd: 500, perps_available: 480 } };

const BAD = [null, undefined, "", " ", "abc", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}, [], true];
const finiteOrNull = (value) => value === null || (typeof value === "number" && Number.isFinite(value));

test("numbers as the core writes them: a number or a numeric string is one, everything else is null", () => {
  assert.equal(toNumber(13.13), 13.13);
  assert.equal(toNumber("0.0"), 0, "the exchange's own string for the perps account value");
  assert.equal(toNumber("13.13"), 13.13);
  assert.equal(toNumber(0), 0);
  for (const bad of BAD) assert.equal(toNumber(bad), null, `${String(bad)} is no number`);
  assert.equal(positiveNumber("0.0"), null, "a zero is no amount to divide by or to take a share of");
  assert.equal(positiveNumber(0), null);
  assert.equal(positiveNumber(-1), null);
  assert.equal(positiveNumber("13.13"), 13.13);
});

test("a division never gives NaN or Infinity: a zero or missing divisor is null", () => {
  assert.equal(safeDiv(1, 0), null);
  assert.equal(safeDiv(0, 0), null);
  assert.equal(safeDiv("0.0", "0.0"), null);
  assert.equal(safeDiv(1, null), null);
  assert.equal(safeDiv(undefined, 1), null);
  assert.equal(safeDiv(10, 4), 2.5);
  assert.equal(percentOf(0.13, 13.13) !== null && Number.isFinite(percentOf(0.13, 13.13)), true);
  assert.equal(percentOf(5, 0), null, "a share of a zero equity");
  assert.equal(percentOf(5, "0.0"), null);
  assert.equal(percentOf(5, null), null);
  assert.equal(percentOf(null, 10), null);
  // the margin of a position: a leverage of 0, or none, has no margin
  assert.equal(marginAt(1000, 0), null);
  assert.equal(marginAt(1000, "0"), null);
  assert.equal(marginAt(1000, null), null);
  assert.equal(marginAt(1000, undefined), null);
  assert.equal(marginAt(0, 10), 0, "a position of nothing holds nothing, and that is a real zero");
  assert.equal(marginAt(12.01158, 3) !== null && Math.abs(marginAt(12.01158, 3) - MARGIN_USED) < 1e-9, true, "0.18 HYPE at 66.731 on 3x holds 4.00386");
  assert.equal(marginAt(-1000, 10), 100, "a short holds margin too");
  // the dollars of a share of the equity: 0 price or 0 leverage cannot reach it, a zero equity gives none
  assert.equal(riskBudget(13.13, 1), 0.1313);
  assert.equal(riskBudget(0, 1), null);
  assert.equal(riskBudget("0.0", 1), null);
  assert.equal(riskBudget(13.13, 0), null);
  assert.equal(riskBudget(13.13, 101), null);
  assert.equal(riskBudget(null, 1), null);
  for (const a of BAD) {
    for (const b of BAD) {
      for (const result of [safeDiv(a, b), percentOf(a, b), marginAt(a, b), riskBudget(a, b)]) assert.ok(finiteOrNull(result), `${String(a)} / ${String(b)} gave ${String(result)}`);
    }
  }
});

test("the collateral of the session: the unified balance is a real figure, an unread one a dash with its reason, a zero a zero with its reason", () => {
  const live = collateralOf(SESSION);
  assert.deepEqual([live.equity, live.free, live.text, live.freeText, live.why], [13.13, 13.13, "$13.13", "$13.13", null]);
  const holding = collateralOf({ account_value: 13.13, withdrawable: 13.13 - MARGIN_USED });
  assert.equal(holding.freeText, "$9.13", "with the position the free amount is the pool less its margin");
  // strings, as the exchange writes them
  assert.equal(collateralOf({ account_value: "13.13", withdrawable: "13.13" }).text, "$13.13");
  for (const none of [null, undefined, {}, { account_value: null, withdrawable: null }, { account_value: "x" }, { account_value: Number.NaN }]) {
    const read = collateralOf(none);
    assert.equal(read.text, "—", "an equity nobody read is a dash, never $0.00");
    assert.equal(read.equity, null);
    assert.match(read.why, /not been read yet/);
  }
  const zero = collateralOf({ account_value: "0.0", withdrawable: "0.0" });
  assert.deepEqual([zero.equity, zero.text], [0, "$0.00"]);
  assert.match(zero.why, /nothing to size/);
  assert.equal(usableEquity(0), null);
  assert.equal(usableEquity("13.13"), 13.13);
  assert.equal(usableEquity(null), null);
});

test("the equity a form that must not follow every tick reads: cents while small, dollars from $1,000, a dash while not read", () => {
  assert.equal(roundedEquity(13.13), 13.13);
  assert.equal(roundedEquity(13.1349), 13.13);
  assert.equal(roundedEquity(1234.56), 1235);
  assert.equal(roundedEquity("0.0"), 0);
  assert.equal(roundedEquity(null), null);
  assert.equal(roundedEquity(undefined), null);
  assert.equal(roundedEquity(Number.NaN), null);
  assert.equal(riskPctHint(1, 13.13), "$0.13 of $13.13");
  assert.equal(riskPctHint("2", "13.13"), "$0.26 of $13.13");
  assert.equal(riskPctHint(1, null), "equity — (not read yet)");
  assert.equal(riskPctHint(1, undefined), "equity — (not read yet)");
  assert.equal(riskPctHint(1, 0), "equity $0.00");
  assert.equal(riskPctHint(0, 13.13), "of the equity $13.13", "no share typed yet");
  assert.equal(riskPctHint(150, 13.13), "of the equity $13.13", "a share above 100 is no budget");
  for (const text of [riskPctHint(Number.NaN, Number.NaN), riskPctHint(Infinity, Infinity), riskPctHint("", "")]) assert.ok(!/NaN|Infinity|undefined/.test(text), text);
});

test("the mode: pooled for Unified and Portfolio Margin, named in the words of the header", () => {
  assert.equal(isPooled(ACCOUNT()), true);
  assert.equal(modeWord(ACCOUNT()), "Unified");
  assert.equal(isPooled({ mode: "portfolio_margin", balance: { effective: "portfolio_margin" } }), true);
  assert.equal(modeWord({ mode: "portfolio_margin", balance: { effective: "portfolio_margin" } }), "Portfolio Margin");
  assert.equal(isPooled(STANDARD_EMPTY), false);
  assert.equal(modeWord(STANDARD_EMPTY), "Standard");
  // `default` resolves to what the balances say: the core's `effective` wins
  assert.equal(effectiveMode({ mode: "default", balance: { effective: "unified" } }), "unified");
  assert.equal(isPooled({ mode: "default", balance: { effective: "unified" } }), true);
  // a mode not read is no guess
  for (const none of [null, undefined, {}, { mode: "unknown", mode_label: "unknown", balance: null }, { mode: "unknown", balance: { effective: "unknown" } }]) {
    assert.equal(isPooled(none), false);
    assert.equal(effectiveMode(none), "unknown");
  }
  assert.equal(modeWord(null), "unknown");
});

test("the account line of the header: Unified, the collateral and the free amount; a standard account with an empty perps wallet says where the money is", () => {
  const unified = accountLine(ACCOUNT(), 13.13);
  assert.match(unified.text, /^Unified account · available \$13\.13 of \$13\.13 collateral/);
  assert.equal(unified.note, null);
  const holding = accountLine(ACCOUNT(MARGIN_USED), 13.13 - MARGIN_USED);
  assert.match(holding.text, /^Unified account · available \$9\.13 of \$13\.13 collateral/);
  // standard, perps $0, USDC in spot: the words, not a bare $0
  const empty = accountLine(STANDARD_EMPTY, 13.13);
  assert.match(empty.text, /^Standard account · available \$0\.00 of \$0\.00 · spot USDC \$13\.13 free$/);
  assert.equal(empty.note, PERPS_EMPTY_NOTE);
  assert.equal(PERPS_EMPTY_NOTE, "Perps balance $0. USDC is in Spot: transfer to Perps to trade perps");
  assert.equal(accountLine(STANDARD_FUNDED, 13.13).note, null, "a funded perps wallet needs no such words");
  // a balance not read: a dash and a reason, never $0.00
  const unread = accountLine({ mode: "unified", mode_label: "Unified", balance: null }, null);
  assert.match(unread.text, /available — \(not read yet\) of — \(not read yet\)/);
  assert.equal(accountLine(null), null);
  assert.equal(accountLine({ mode: "unknown", mode_label: "unknown", balance: null }), null);
  for (const line of [unified, holding, empty, unread]) assert.ok(!/NaN|Infinity|undefined/.test(line.text));
});

test("a standard account's perps wallet is empty only when its USDC really sits in spot", () => {
  assert.equal(perpsEmptyNote(STANDARD_EMPTY), PERPS_EMPTY_NOTE);
  assert.equal(perpsEmptyNote(STANDARD_FUNDED), null);
  assert.equal(perpsEmptyNote(ACCOUNT()), null, "a unified account has no such problem");
  assert.equal(perpsEmptyNote(null), null);
  assert.equal(perpsEmptyNote({ mode: "manual", balance: { effective: "manual", collateral_usd: 0, spot: [] } }, null), null, "nothing in spot either: nothing to move");
  assert.equal(perpsEmptyNote({ mode: "manual", balance: { effective: "manual", collateral_usd: null } }, 13.13), null, "a perps wallet nobody read is not an empty one");
  assert.equal(perpsEmptyNote({ mode: "manual", balance: { effective: "manual", collateral_usd: 0, perps_value_usd: null, spot: [] } }, 13.13), PERPS_EMPTY_NOTE, "the spot wallet of the state stands in when the balance lists none");
  assert.equal(perpsEmptyNote({ mode: "manual", balance: { effective: "manual", collateral_usd: "0.0" } }, "13.13"), PERPS_EMPTY_NOTE);
});

test("the liquidation cell of a position: the exchange's price, or on a unified account the words that there is none", () => {
  const unifiedCell = liquidationCell({ liquidation_px: null, mark_px: 66.7 }, 2, 6, true);
  assert.deepEqual(unifiedCell, { text: UNIFIED_LIQ_TEXT, title: UNIFIED_LIQ_TITLE });
  assert.equal(UNIFIED_LIQ_TEXT, "unified (no isolated liq)");
  assert.match(UNIFIED_LIQ_TITLE, /margined by the whole unified balance/);
  assert.match(UNIFIED_LIQ_TITLE, /reports no liquidation price/);
  // not pooled (paper, standard): the cell is empty, as before
  assert.equal(liquidationCell({ liquidation_px: null, mark_px: 66.7 }, 2, 6), null);
  assert.equal(liquidationCell({ liquidation_px: null, mark_px: 66.7 }, 2, 6, false), null);
  // the exchange's own price wins, pooled or not
  assert.match(liquidationCell({ liquidation_px: 58.21, mark_px: 66.7 }, 2, 6, true).text, /^liq \$58\.2/);
  assert.match(liquidationCell({ liquidation_px: 58.21, mark_px: 66.7 }, 2, 6).text, /^liq \$58\.2/);
  // an absent, zero, negative or broken price is none
  for (const none of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(liquidationCell({ liquidation_px: none, mark_px: 66.7 }, 2, 6, true), unifiedCell, `${String(none)}`);
    assert.equal(liquidationCell({ liquidation_px: none, mark_px: 66.7 }, 2, 6, false), null);
  }
  assert.equal(unifiedLiquidation(null, false), null);
  assert.equal(unifiedLiquidation(58.2, true), null);
  assert.equal(unifiedLiquidation("0", true).text, UNIFIED_LIQ_TEXT);
  assert.equal(liquidationCell({ liquidation_px: null, mark_px: null }, 2, 6, true).text, UNIFIED_LIQ_TEXT, "no mark: still the words");
});

// the live numbers of an R:R box
const rates = { makerBps: 1.5, takerBps: 4.5, builderBps: 0.5 };
const unifiedBox = (over = {}) => ({
  kind: "long",
  entry: 66.7,
  stop: 64.7,
  targets: [{ px: 70.7, share: 100 }],
  risk: { mode: "pct", value: 1 },
  equity: 13.13,
  rates,
  szDecimals: 2,
  position: { szi: 0.18, entryPx: 66.731, markPx: 66.7, liquidationPx: null },
  // cross 3x, the account value is the unified collateral
  margin: { leverage: 3, maxLeverage: 10, cross: true, accountValue: 13.13, otherMaintenanceUsd: 0, crossShared: 1, pooled: true },
  ...over,
});
const text = (live, extra = {}) => panelLines({ kind: "long", name: "HYPE", live, equity: 13.13, rates, fmtPx: (px) => px.toFixed(2), fmtSize: (n) => n.toFixed(2), ...extra }).map((line) => line.map((part) => part.text).join(""));

test("the R:R box of a unified account writes unified (no isolated liq) where the liquidation price would be, and keeps the desk's own estimate beside it", () => {
  const live = riskLive(unifiedBox({ szDecimals: 4 }));
  assert.equal(live.pooled, true);
  assert.equal(live.exchangeLiq, null, "the exchange gave none");
  const lines = text(live);
  assert.ok(lines.includes(`liq ${UNIFIED_LIQ_TEXT}`), lines.join(" | "));
  assert.ok(!lines.includes("liq —"), "never a bare dash");
  // the desk's own estimate stays, marked as one
  assert.ok(live.liquidation, "a cross box with an equity has an estimate");
  assert.ok(lines.some((line) => /^est\. liq ≈ \d+\.\d\d \([+-]\d+\.\d%\) from the unified balance$/.test(line)), lines.join(" | "));
  for (const line of lines) assert.ok(!/NaN|Infinity|undefined/.test(line), line);
  // no estimate at all (no maximum leverage known): still the words, never an empty field
  const none = riskLive(unifiedBox({ position: null, margin: { ...unifiedBox().margin, maxLeverage: null } }));
  assert.equal(none.liquidation, null);
  const noneLines = text(none);
  assert.ok(noneLines.includes(`liq ${UNIFIED_LIQ_TEXT}`), noneLines.join(" | "));
  assert.ok(!noneLines.includes("liq —"));
});

test("the box of an account that is not unified keeps its old words, and the page's own reading stands in while the context says nothing", () => {
  const plain = unifiedBox({ margin: { ...unifiedBox().margin, pooled: false } });
  const live = riskLive(plain);
  assert.equal(live.pooled, false);
  assert.ok(text(live).some((line) => /^liq ≈ \d+\.\d\d \([+-]\d+\.\d%\)$/.test(line)));
  assert.ok(!text(live).some((line) => line.includes("unified")));
  assert.equal(text(riskLive(unifiedBox({ position: null, margin: { leverage: null, maxLeverage: null, cross: false, accountValue: null, otherMaintenanceUsd: 0 } }))).includes("liq —"), true, "an estimate not worked out: the dash, as before");
  // no word from the context: the page's reading of the account (set by the box's hook) decides
  const bare = unifiedBox({ margin: { leverage: 3, maxLeverage: 10, cross: true, accountValue: 13.13, otherMaintenanceUsd: 0 } });
  assert.equal(ambientPooled(), false);
  assert.equal(riskLive(bare).pooled, false);
  try {
    setAmbientPooled(true);
    assert.equal(riskLive(bare).pooled, true);
    assert.ok(text(riskLive(bare)).includes(`liq ${UNIFIED_LIQ_TEXT}`));
    assert.equal(riskLive(plain).pooled, false, "the context's own word wins");
  } finally {
    setAmbientPooled(false);
  }
});

test("a risk in percent of a unified account's equity, and of an unread one: sizes are finite, or the reason is said", () => {
  const live = riskLive(unifiedBox({ szDecimals: 6 }));
  assert.ok(Number.isFinite(live.size) && live.size > 0, `size ${live.size}`);
  assert.ok(Math.abs(live.askedUsd - 0.1313) < 1e-9, "1% of the $13.13 collateral");
  assert.ok(Number.isFinite(live.notionalUsd) && Number.isFinite(live.riskUsd));
  // no equity read: the box says why, no size is made up
  const unread = riskLive(unifiedBox({ equity: null }));
  assert.equal(unread.size, 0);
  assert.match(unread.problem, /needs the account's value/);
  assert.ok(text(unread).every((line) => !/NaN|Infinity|undefined/.test(line)));
  const zero = riskLive(unifiedBox({ equity: 0 }));
  assert.equal(zero.size, 0);
  assert.match(zero.problem, /needs the account's value/);
  // a 0 leverage or 0 price: nothing breaks
  for (const over of [{ margin: { ...unifiedBox().margin, leverage: 0, cross: false, accountValue: null } }, { entry: 0 }, { stop: 0 }, { szDecimals: 0 }]) {
    const result = riskLive(unifiedBox(over));
    for (const key of ["size", "notionalUsd", "riskUsd", "askedUsd"]) assert.ok(Number.isFinite(result[key]), `${JSON.stringify(Object.keys(over))}: ${key} ${result[key]}`);
    for (const line of text(result)) assert.ok(!/NaN|Infinity|undefined/.test(line), line);
  }
});

test("the order ticket on a unified account: the risk is a share of the collateral, the margin never divides by a missing leverage", () => {
  const risk = ticketRisk({ usd: 12.01, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "plan", lossUsd: 0.13 }, attached: true, equity: 13.13 });
  assert.match(risk.text, /^\$0\.13 · 0\.99% of equity$/);
  assert.equal(risk.pctEquity !== null && Number.isFinite(risk.pctEquity), true);
  // an equity nobody read gives no share, and says nothing made up
  for (const equity of [null, undefined, 0, Number.NaN, -5]) {
    const read = ticketRisk({ usd: 12, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "plan", lossUsd: 0.13 }, attached: true, equity });
    assert.equal(read.pctEquity, null);
    assert.ok(!/% of equity|NaN|Infinity/.test(read.text), read.text);
  }
  for (const leverage of [0, null, undefined, Number.NaN, -3]) {
    const margin = ticketMargin({ usd: 12.01, spot: false, reduceOnly: false, leverage });
    assert.equal(margin.usd, null);
    assert.ok(!/NaN|Infinity|\$0\.00/.test(margin.text), margin.text);
  }
  assert.equal(ticketMargin({ usd: 12.01, spot: false, reduceOnly: false, leverage: 3, cross: true }).text, "$4.00 at 3x cross");
});

test("the accounts overview: a unified account's perps wallet reads $0.00, its spot USDC stands in, and says so", () => {
  const glance = { address: "0xa", name: "Unified", selected: true, account_value: 0, margin_used: 0, withdrawable: 0, positions: 0, unrealized_pnl: 0, spot_usdc: 13.13, error: null };
  const figures = glanceFigures(glance);
  assert.deepEqual([figures.value, figures.free, figures.fromSpot], [13.13, 13.13, true]);
  assert.match(figures.note, /The perps wallet is empty: this is the spot USDC, which backs a unified account \(perps \$0\.00, spot USDC \$13\.13\)/);
  // with the position open the margin held comes off the free amount
  const holding = glanceFigures({ ...glance, margin_used: MARGIN_USED });
  assert.ok(Math.abs(holding.free - (13.13 - MARGIN_USED)) < 1e-9);
  assert.equal(holding.value, 13.13);
  // the core's own figures, when it sends them, win
  const given = glanceFigures({ ...glance, equity_usd: 13.13, withdrawable_usd: 9.13 });
  assert.deepEqual([given.value, given.free], [13.13, 9.13]);
  // the table
  assert.equal(cellText(glance, "account_value"), "$13.13");
  assert.equal(cellText(glance, "withdrawable"), "$13.13");
  assert.equal(cellText(glance, "spot_usdc"), "$13.13");
  assert.equal(figureValue(glance, "account_value"), 13.13);
  assert.match(standInNote(glance, "account_value"), /perps wallet is empty/);
  assert.equal(standInNote(glance, "spot_usdc"), null);
  assert.equal(standInNote(glance, "positions"), null);
  // a funded standard account is unchanged: the perps value stays the perps value, the spot USDC is its own column
  const funded = { ...glance, address: "0xf", account_value: 500, withdrawable: 480, spot_usdc: 400 };
  assert.equal(cellText(funded, "account_value"), "$500.00");
  assert.equal(cellText(funded, "withdrawable"), "$480.00");
  assert.equal(standInNote(funded, "account_value"), null);
  // a wallet nobody read stays a dash, never the spot figure by guess
  const unread = { ...glance, account_value: null, withdrawable: null };
  assert.equal(cellText(unread, "account_value"), "—");
  assert.equal(cellText(unread, "withdrawable"), "—");
  // an account with an empty perps wallet and no spot USDC either: a real $0.00
  assert.equal(cellText({ ...glance, spot_usdc: 0 }, "account_value"), "$0.00");
  // the totals and the order follow the same figures
  const totals = accountTotals([glance, funded, { ...glance, address: "0xb", error: "no answer" }]);
  assert.equal(totals.account_value, 513.13);
  assert.equal(totals.withdrawable, 493.13);
  assert.deepEqual(sortAccounts([funded, glance], { column: "account_value", descending: false }).map((account) => account.address), ["0xa", "0xf"], "the unified account sorts by its $13.13, not by the $0.00 of its perps wallet");
  for (const account of [glance, funded, unread]) for (const column of ["account_value", "margin_used", "withdrawable", "positions", "unrealized_pnl", "spot_usdc"]) assert.ok(!/NaN|Infinity|undefined/.test(cellText(account, column)), column);
});

test("what a wallet pair holds: a unified balance counts once, both wallets of a standard account add up, a figure nobody read is never zero", () => {
  assert.deepEqual(walletEquity(0, 13.13), { value: 13.13, source: "spot" });
  assert.deepEqual(walletEquity("0.0", "13.13"), { value: 13.13, source: "spot" });
  assert.deepEqual(walletEquity(500, 400), { value: 900, source: "both" });
  assert.deepEqual(walletEquity(500, 0), { value: 500, source: "perps" });
  assert.deepEqual(walletEquity(500, null), { value: 500, source: "perps" });
  assert.deepEqual(walletEquity(null, 13.13), { value: 13.13, source: "spot" });
  assert.deepEqual(walletEquity(null, null), { value: null, source: null });
  assert.deepEqual(walletEquity(undefined, undefined), { value: null, source: null });
  assert.deepEqual(walletEquity(0, 0), { value: 0, source: "spot" }, "both read, both empty: a real zero");
  // a sub-account: the core's equity, null when it did not say; an older core sends none and the wallets are added the same way
  assert.equal(subEquity({ account_value: 0, spot_usdc: 13.13, equity_usd: 13.13 }), 13.13);
  assert.equal(subEquity({ account_value: 29.78, spot_usdc: 0.22, equity_usd: null }), null);
  assert.equal(subEquity({ account_value: 0, spot_usdc: 13.13 }), 13.13, "an older core: the spot balance is the equity of a row whose perps wallet is 0");
  assert.equal(subEquity({ account_value: 29.78, spot_usdc: 0.22 }), 30);
  assert.equal(subEquity({}), null);
  const rows = viewsOf({ master: "0xm", sub_accounts: [{ name: "Unified sub", address: "0x0000000000000000000000000000000000000a1", account_value: 0, spot_usdc: 13.13, equity_usd: 13.13, withdrawable_usd: 13.13, saved: false, in_group: false }] }, { copy: "off", followers: 0 });
  assert.equal(rows[0].equity, "$13.13");
  const older = viewsOf({ master: "0xm", sub_accounts: [{ name: "Old core", address: "0x0000000000000000000000000000000000000a2", account_value: 0, spot_usdc: 13.13, saved: false, in_group: false }] }, { copy: "off", followers: 0 });
  assert.equal(older[0].equity, "$13.13");
});

test("the Multi-Account Desk: a desk's equity is the core's figure of its mode, the group's limit never divides by zero, the preview says why an equity share has no figure", () => {
  assert.equal(deskEquity({ account_value: 13.13 }), 13.13);
  assert.equal(deskEquity({ account_value: 13.13, equity_usd: 20 }), 20, "the core's both-wallets figure, when it sends one");
  assert.equal(deskEquity({ account_value: null }), null);
  assert.equal(deskEquity({ account_value: "0.0" }), 0);
  assert.equal(deskEquityText({ account_value: 13.13 }), "$13.13");
  assert.equal(deskEquityText({ account_value: null }), "—", "a dash, never $0.00");
  assert.equal(deskEquityText({ account_value: 0 }), "$0.00");
  assert.match(deskEquityTitle({ account_value: null }), /not read/);
  assert.match(deskEquityTitle({ account_value: 13.13 }), /unified account's is its spot USDC/);
  assert.match(deskEquityTitle({ account_value: 0 }), /\$0\.00/);
  // the group's day against its limit: a zero, negative or broken limit is no limit
  for (const limit of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    const readout = groupReadout(limit, 0);
    assert.ok(!/NaN|Infinity/.test(readout.text), `${String(limit)}: ${readout.text}`);
    assert.equal(readout.used, null);
    assert.ok(readout.used === null || Number.isFinite(readout.used));
  }
  assert.equal(groupReadout(100, -50).used, 0.5);
  assert.equal(groupReadout(100, Number.NaN).used, null);
  assert.ok(!/NaN/.test(groupReadout(100, Number.NaN).text));
  assert.match(groupReadout(0, -10).text, /^today -\$10\.00 · no shared limit$/);
  // the preview's leader equity
  const answer = (leader_equity) => parsePreview({ source: "last fill", leader: "0xa", leader_equity, fill: { coin: "HYPE", is_buy: true, sz: 1, reduce: 0, open: 1, px: 66, spot: false, start_position: 0 }, rows: [] });
  assert.equal(answer(13.13).leader_equity, 13.13);
  assert.equal(answer("0.0").leader_equity, 0);
  assert.equal(answer(undefined).leader_equity, null);
  assert.equal(answer("x").leader_equity, null);
  assert.match(leaderEquityLine(13.13), /^Leader's equity \$13\.13: /);
  assert.match(leaderEquityLine(null), /not read yet/);
  assert.match(leaderEquityLine(undefined), /not read yet/);
  assert.match(leaderEquityLine(0), /\$0\.00: an Equity % follower has no share of nothing/);
  for (const value of [13.13, null, undefined, 0, Number.NaN, -1]) assert.ok(!/NaN|Infinity|undefined/.test(leaderEquityLine(value)), String(value));
});

// the sandbox's unified profile (src/demo/sim.ts `useUnifiedProfile`)
const NOW = 1_795_800_000_000;
function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  sim.attach(() => {});
  const ok = (route, body = {}) => {
    const answer = sim.request("POST", route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const refused = (route, body = {}) => sim.request("POST", route, body).body;
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  return { sim, ok, refused, run };
}

test("the default sandbox is not in the unified profile: no account read, no collateral, the paper plan works", () => {
  const d = desk();
  const state = d.sim.state();
  assert.deepEqual(state.account, { mode: "unknown", mode_label: "unknown", balance: null });
  // (5a8b3a4) no account read, but its equity is its paper account's value, as the core counts it
  assert.ok(state.session.account_value > 0);
  assert.equal(state.session.withdrawable, null);
  assert.equal(state.spot.usdc.total, 10_000);
  const overview = d.ok("/api/accounts/overview");
  assert.equal(overview.accounts[0].spot_usdc, 10_000);
  assert.ok(overview.accounts[0].account_value > 0);
});

test("the sandbox in the unified profile: perps account value 0.0, spot USDC 13.13, no liquidation price, the mode Unified", () => {
  const d = desk();
  d.sim.useUnifiedProfile();
  const state = d.sim.state();
  assert.equal(state.account.mode, "unified");
  assert.equal(state.account.mode_label, "Unified");
  assert.equal(state.account.balance.effective, "unified");
  assert.equal(state.account.balance.collateral_usd, 13.13);
  assert.equal(state.account.balance.available_usd, 13.13);
  assert.equal(state.account.balance.perps_value_usd, 0);
  assert.deepEqual(state.account.balance.spot, [{ coin: "USDC", token: 0, total: 13.13, hold: 0, entry_ntl: 13.13 }]);
  assert.equal(state.session.account_value, 13.13);
  assert.equal(state.session.withdrawable, 13.13);
  assert.deepEqual([state.spot.usdc.total, state.spot.usdc.hold, state.spot.usdc.available], [13.13, 0, 13.13]);
  // the exchange's perps view of the same account: 0.0 everywhere, the money in spot
  const glance = d.ok("/api/accounts/overview").accounts[0];
  assert.deepEqual([glance.account_value, glance.withdrawable, glance.spot_usdc], [0, 0, 13.13]);
  assert.equal(glanceFigures(glance).value, 13.13, "the page reads it as the unified balance");
  assert.equal(d.sim.request("POST", "/api/accounts/preview", { address: "0x00000000000000000000000000000000000000a9" }).body.data.mode_label, "Unified");
  // a position: the margin is held on the spot USDC, the exchange gives no liquidation price
  d.ok("/api/order/market", { coin: "HYPE", is_buy: true, usd: 12 });
  d.run(4);
  const position = d.sim.state().positions.find((p) => p.coin === "HYPE");
  assert.ok(position, "a position is open");
  assert.equal(position.liquidation_px, null);
  assert.ok(Number.isFinite(position.margin_used) && position.margin_used > 0);
  const held = d.sim.state();
  assert.ok(Math.abs(held.spot.usdc.hold - position.margin_used) < 1e-9, "the margin is the hold of the spot USDC");
  assert.ok(held.session.withdrawable < 13.13 + Math.abs(position.upnl ?? 0), "the free amount is the pool less the margin");
  assert.ok(held.account.balance.spot[0].hold > 0);
  // back out: the default sandbox again
  d.sim.useUnifiedProfile(false);
  assert.equal(d.sim.state().account.mode, "unknown");
  // (5a8b3a4) the default sandbox counts its paper account's equity, as the core does for a desk with no account of its own
  assert.ok(d.sim.state().session.account_value > 0);
});

test("quick size and risk % of equity on the unified profile: every size is finite and above zero", () => {
  const d = desk();
  d.sim.useUnifiedProfile();
  let last = 0;
  for (const pct of [10, 25, 50, 100]) {
    const sized = d.ok("/api/size-pct", { coin: "HYPE", pct });
    assert.ok(Number.isFinite(sized.usd) && sized.usd > 0, `${pct}%: ${sized.usd}`);
    assert.ok(sized.usd > last, "a larger share is a larger size");
    assert.equal(sized.available_usd, 13.13);
    last = sized.usd;
  }
  // risk 1% of the equity at a stop 3% away: the plan sizes it from the $13.13, never from the perps wallet's 0.0
  const plan = d.ok("/api/order/plan", { coin: "HYPE", is_buy: true, mode: "risk_pct_equity", value: 1, stop_px: d.sim.state().selected.ctx.mid * 0.97 });
  assert.ok(Number(plan.size) > 0 && Number.isFinite(plan.notional_usd) && Number.isFinite(plan.est_max_loss_usd), JSON.stringify(plan));
  assert.ok(plan.est_max_loss_usd <= 0.1313 + 1e-6, `the loss at the stop (${plan.est_max_loss_usd}) is within 1% of $13.13`);
  assert.ok(plan.required_margin_usd <= 13.13, "and the margin fits the collateral");
  assert.equal(plan.margin_ok, true);
});

// v1.3.1 (look-131, L): in Paper with a wallet connected the core says the wallet's own value (the sizes by "% acct" are the ones Live would use),
// and the paper fills never change it. The tooltip of Equity said "paper: the virtual balance" there, beside a number that is the real wallet's.
test("the tooltip of Equity says whose money it is: the exchange's in Live, the virtual balance in Paper, the real wallet's in Paper with a wallet", () => {
  assert.equal(equityTitle("live", "0xabc"), "The account's value on the exchange");
  assert.equal(equityTitle("paper", null), "Paper: the virtual balance, with what the paper trades made and lost");
  const wallet = equityTitle("paper", "0xabc");
  assert.match(wallet, /^Paper with a wallet connected: the wallet's real value on the exchange\./);
  assert.match(wallet, /Paper trades do not change it/);
  assert.doesNotMatch(wallet, /virtual balance/);
  assert.equal(equityTitle(undefined, null), "The account's value on the exchange (paper: the virtual balance)", "before the desk has said its mode: both, as it was");
});
