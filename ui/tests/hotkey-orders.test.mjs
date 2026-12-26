// What the trading hotkeys send and say: the market order's body, the shares the close keys close and how, the cap on a
// hotkey order, the size keys, the toasts, and the hotkey list. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_FORM_SIZE, scaledSize } from "../src/formSize.ts";
import { ACTIONS, defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";
import { helpSections } from "../src/hotkeyHelp.ts";
import { CLOSE_KEYS, breakevenNotice, cancelLastNotice, capProblem, chaseExitNotice, closeNotice, closeWords, marketBody, marketNotice } from "../src/hotkeyOrders.ts";

test("the close keys close 25, 50, 75 and 100 per cent: the 50% key as a maker as it always was, the others at market", () => {
  assert.deepEqual(CLOSE_KEYS, {
    close_25: { fraction: 0.25, maker: false },
    close_50: { fraction: 0.5, maker: true },
    close_75: { fraction: 0.75, maker: false },
    close_100: { fraction: 1, maker: false },
  });
  // every close action of the catalogue has its share, and nothing else is a close key
  assert.deepEqual(ACTIONS.filter((a) => a.id.startsWith("close_")).map((a) => a.id), Object.keys(CLOSE_KEYS));
  assert.equal(closeWords(true), "as a maker (Smart Maker, reduce-only)");
  assert.equal(closeWords(false), "at market (reduce-only IOC)");
  assert.equal(closeNotice("NVDA", 0.25, false, "12:00:01"), "NVDA: closing 25% at market (reduce-only IOC) · 12:00:01");
  assert.equal(closeNotice("HYPE/USDC", 1, false, "12:00:01"), "HYPE/USDC: closing 100% at market (reduce-only IOC) · 12:00:01");
});

test("a market order is sent with the size the form gave, dollars or coins, and reduce-only when the form says so", () => {
  assert.deepEqual(marketBody("BTC", true, { usd: 1000, size: null }, false), { coin: "BTC", is_buy: true, usd: 1000 });
  assert.deepEqual(marketBody("BTC", false, { usd: null, size: 0.25 }, false), { coin: "BTC", is_buy: false, size: 0.25 });
  assert.deepEqual(marketBody("BTC", false, { usd: null, size: 0.25 }, true), { coin: "BTC", is_buy: false, size: 0.25, reduce_only: true });
  // coins win when both are there (a risk mode has the plan's size); nothing is sent for no size at all
  assert.deepEqual(marketBody("BTC", true, { usd: 500, size: 0.1 }, false), { coin: "BTC", is_buy: true, size: 0.1 });
  assert.deepEqual(marketBody("BTC", true, { usd: 0, size: null }, false), { coin: "BTC", is_buy: true });
  assert.deepEqual(marketBody("@107", true, { usd: Number.NaN, size: null }, false), { coin: "@107", is_buy: true });
  // the body never carries a slippage cap the user did not ask for: the core's 50 bps stands
  assert.ok(!("slippage_bps" in marketBody("BTC", true, { usd: 1000, size: null }, false)));
});

test("the cap on a hotkey order: none, within it, and above it with the words that say what to do", () => {
  for (const none of [null, undefined, 0, -5, Number.NaN]) assert.equal(capProblem(1_000_000, none), null, `no cap: ${none}`);
  assert.equal(capProblem(500, 1000), null);
  assert.equal(capProblem(1000, 1000), null, "at the cap is within it");
  assert.equal(capProblem(1000.0000000001, 1000), null);
  assert.match(capProblem(1000.5, 1000), /^\$1,001 is above your hotkey cap of \$1,000: lower the size, or raise the cap in Setup, Risk & Execution$/);
  assert.match(capProblem(25, 20), /^\$25\.00 is above your hotkey cap of \$20\.00/);
  assert.equal(capProblem(Number.NaN, 1000), null, "an order of no known size is the form's problem, not the cap's");
});

test("the toasts of the keys say the market, the side, the size and what the core answered", () => {
  assert.equal(marketNotice("HYPE", { side: "buy", size: "12.5", limit_px: "64.35", slippage_bps: 50, reduce_only: false }), "HYPE: buy 12.5 at market, no worse than 64.35 (50 bps from the best price)");
  assert.equal(marketNotice("BTC", { side: "buy", size: "0.0166", limit_px: "60250", slippage_bps: 50, reduce_only: false }), "BTC: buy 0.0166 at market, no worse than 60,250 (50 bps from the best price)");
  assert.match(marketNotice("HYPE", { side: "sell", size: "3", limit_px: "63", slippage_bps: 20, reduce_only: true }), /^HYPE: sell 3 at market, reduce-only, no worse than 63 /);
  assert.equal(cancelLastNotice({ name: "BTC", side: "buy", px: "64000.0" }), "Canceled the last order: buy BTC @ 64,000.0");
  assert.equal(cancelLastNotice({ name: "BTC", side: "sell", px: "65000.0", routed: "Smart Maker #4 stopped" }), "Canceled the last order: sell BTC @ 65,000.0 - Smart Maker #4 stopped");
  assert.equal(breakevenNotice("ETH", { stop_px: 3010.5, buffer_bps: 9.04 }), "ETH: the stop is at breakeven, 3,010.5 (9.0 bps past the entry for the fees)");
  assert.equal(chaseExitNotice("ETH", { id: 7, size: "1.5", side: "sell" }), "ETH: CHASE EXIT #7 SELL 1.5, passive and reduce-only - it follows the touch and never goes to market");
});

const FORM = { sizing: "usd", usd: "1000", coins: "0.5", risk: "100", riskPct: "0.5" };

test("the size keys halve and double the field the form's mode uses, to the cent for dollars and to two decimals for a percent", () => {
  assert.deepEqual(scaledSize(FORM, 0.5), { field: "usd", value: "500", text: "$500" });
  assert.deepEqual(scaledSize(FORM, 2), { field: "usd", value: "2000", text: "$2,000" });
  assert.deepEqual(scaledSize({ ...FORM, sizing: "size" }, 2), { field: "coins", value: "1", text: "1 coins" });
  assert.deepEqual(scaledSize({ ...FORM, sizing: "risk" }, 0.5), { field: "risk", value: "50", text: "risk $50" });
  assert.deepEqual(scaledSize({ ...FORM, sizing: "risk_pct" }, 2), { field: "riskPct", value: "1", text: "1% of equity risked" });
  assert.equal(scaledSize({ ...FORM, usd: "333.33" }, 0.5).value, "166.67", "to the cent");
  assert.equal(scaledSize({ ...FORM, sizing: "risk_pct", riskPct: "0.35" }, 0.5).value, "0.18", "to two decimals");
  assert.equal(scaledSize({ ...FORM, sizing: "size", coins: "0.123456789" }, 2).value, "0.24691358", "to eight decimals, no float noise");
  assert.equal(scaledSize({ ...FORM, usd: "0.1" }, 0.5).value, "0.05");
  // the other fields are left alone: a key scales the one the mode reads
  assert.equal(scaledSize({ ...FORM, sizing: "risk" }, 2).field, "risk");
});

test("a size that cannot be scaled stays as it is: empty, not above zero, not a number, too small, too large", () => {
  for (const usd of ["", "  ", "0", "-5", "abc", "NaN", "Infinity"]) assert.equal(scaledSize({ ...FORM, usd }, 2), null, JSON.stringify(usd));
  assert.equal(scaledSize({ ...FORM, usd: "0.01" }, 0.5), null, "half a cent is nothing");
  assert.equal(scaledSize({ ...FORM, usd: String(MAX_FORM_SIZE) }, 2), null, "a size past the limit is not offered by a held key");
  assert.equal(scaledSize({ ...FORM, usd: String(MAX_FORM_SIZE / 2) }, 2).value, String(MAX_FORM_SIZE), "the limit itself is allowed");
  // doubling again and again ends at the limit instead of running away
  let form = { ...FORM, usd: "1" };
  for (let i = 0; i < 80; i += 1) {
    const next = scaledSize(form, 2);
    if (!next) break;
    form = { ...form, usd: next.value };
  }
  assert.ok(Number(form.usd) <= MAX_FORM_SIZE);
});

test("the hotkey list names what has a key now, by group, and folds a numbered family while it is on its defaults", () => {
  const { sections, unbound } = helpSections(defaultBindings());
  assert.deepEqual(sections.map((s) => s.group), ["Trading", "Positions", "Chart", "Navigation"]);
  const rows = Object.fromEntries(sections.flatMap((s) => s.rows.map((r) => [r.ids[0], r])));
  assert.equal(rows.buy_maker.keys, "Ctrl+Alt+B");
  assert.ok(!rows.close_25 && !rows.close_100, "the fixed-share closes have no default key: they are not listed, and are counted");
  assert.ok(!rows.reverse, "Reverse Position has no default key: it is not listed, and is counted");
  assert.equal(rows.workspace_1.keys, "Alt+1 .. 9");
  assert.equal(rows.workspace_1.ids.length, 9);
  assert.equal(rows.account_1.keys, "Ctrl+Alt+1 .. 9");
  assert.equal(rows.tf_1.keys, `1 .. ${rows.tf_1.ids.length}`);
  assert.ok(!rows.workspace_2, "the family is one row");
  assert.ok(!rows.toggle_one_click, "an action with no key is not listed");
  assert.equal(unbound, ACTIONS.filter((a) => a.default === "" ).length, "and is counted");
  assert.equal(rows.hotkey_help.keys, "?");
  assert.equal(rows.palette.keys, "Ctrl+K");
  // a key the user moved is the one the list names; a family with one moved key lists its members one by one
  const moved = withBinding(withBinding(defaultBindings(), "buy_market", "Ctrl+Alt+Shift+Y"), "workspace_3", "Alt+Z");
  const now = helpSections(moved);
  const flat = now.sections.flatMap((s) => s.rows);
  assert.equal(flat.find((r) => r.ids[0] === "buy_market").keys, "Ctrl+Alt+Shift+Y");
  assert.equal(flat.find((r) => r.ids[0] === "workspace_3").keys, "Alt+Z");
  assert.equal(flat.find((r) => r.ids[0] === "workspace_1").keys, "Alt+1");
  assert.ok(!flat.some((r) => r.keys === "Alt+1 .. 9"));
  // an action put on no key leaves the list and is counted
  const none = helpSections(withBinding(defaultBindings(), "cancel_all", ""));
  assert.ok(!none.sections.flatMap((s) => s.rows).some((r) => r.ids[0] === "cancel_all"));
  assert.equal(none.unbound, unbound + 1);
});

test("a pop-out window's list has no key that is the desk page's alone", () => {
  const { sections } = helpSections(defaultBindings(), true);
  const ids = sections.flatMap((s) => s.rows.flatMap((r) => r.ids));
  for (const action of ACTIONS) assert.equal(ids.includes(action.id), !action.deskOnly && action.default !== "", action.id);
});
