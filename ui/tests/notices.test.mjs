import assert from "node:assert/strict";
import { test } from "node:test";
import { REPRICE_OVERFILL_NOTE, STRICT_OVERFILL_NOTE, alertToast, cancelMarketDone, canceledAt, demoNote, demoStarted, dmsLabel, execNote, firstOrderHint, hotkeyNotice, hotkeyTitle, modeBanner, oneClickPlaced, repriceLabel, sessionSwitches, sliceHint } from "../src/notices.ts";

test("the dead man's switch chip says OFF once the user turned it off, whatever the exchange said before", () => {
  const dms = (extra = {}) => ({ enabled: true, armed: false, error: null, unavailable: null, held_for_stop: false, ...extra });
  const refused = "Cannot set scheduled cancel time until enough volume traded";
  // seen live on testnet: refused for volume, then turned off by the user
  assert.equal(dmsLabel(dms({ unavailable: refused })), "DMS: >=$1M vol");
  assert.equal(dmsLabel(dms({ enabled: false, unavailable: refused })), "DMS off");
  assert.equal(dmsLabel(dms({ enabled: false, error: "x", armed: true })), "DMS off");
  assert.equal(dmsLabel(dms()), "DMS on");
  assert.equal(dmsLabel(dms({ armed: true })), "DMS armed");
  assert.equal(dmsLabel(dms({ error: "x" })), "DMS error");
  assert.equal(dmsLabel(dms({ held_for_stop: true })), "DMS: held for SL");
  // an older core sends no `enabled`: it was always on
  assert.equal(dmsLabel({ armed: false, error: null, unavailable: null, held_for_stop: false }), "DMS on");
});

test("the Iceberg slice field says what a slice caps on a live desk, with the bound in its tooltip", () => {
  assert.equal(sliceHint("", true, 10), "caps a re-price over-fill");
  assert.equal(sliceHint("0", true, 10), "caps a re-price over-fill");
  assert.equal(sliceHint("", false, 10), undefined, "paper applies every command and print at once: no such race");
  assert.equal(sliceHint("5", true, 10), "shown as $10 (min)");
  assert.equal(sliceHint("50", true, 10), undefined);
  assert.match(REPRICE_OVERFILL_NOTE, /less than one order: at most one iceberg slice, or the whole remaining size without one/);
});

test("Strict Zero-Overfill leaves no re-price over-fill for a slice to cap, and the card says the mode", () => {
  assert.equal(sliceHint("", true, 10, true), undefined, "strict: nothing to cap");
  assert.equal(sliceHint("5", true, 10, true), "shown as $10 (min)", "the $10 minimum still shows");
  assert.equal(sliceHint("", true, 10, false), "caps a re-price over-fill");
  assert.match(REPRICE_OVERFILL_NOTE, /Strict Zero-Overfill/);
  assert.match(STRICT_OVERFILL_NOTE, /cancels, waits for the exchange's final status of the order and places the rest/);
  assert.equal(repriceLabel({ reprice_mode: "modify", zero_overfill: true }), "strict");
  assert.equal(repriceLabel({ reprice_mode: "modify", zero_overfill: false }), "modify");
  assert.equal(repriceLabel({ reprice_mode: "cancel_replace" }), "cxl+new", "an older core sends no zero_overfill");
});

const markets = new Map([
  ["@107", { name: "HYPE/USDC" }],
  ["BTC", { name: "BTC" }],
  ["xyz:NVDA", { name: "xyz:NVDA" }],
]);

const at = new Date(2026, 10, 26, 14, 3, 9).getTime();
const alert = (extra = {}) => ({ level: "critical", coin: "@107", message: "pair#3: net funding below 0% for 15m - unwinding", t_ms: at, ...extra });

test("an alert on a spot coin is captioned with the pair's name, never the coin", () => {
  const toast = alertToast(alert(), markets);
  assert.equal(toast.title, "Alert · HYPE/USDC · 14:03:09");
  assert.equal(toast.text, "pair#3: net funding below 0% for 15m - unwinding");
  assert.equal(toast.tone, "error");
  assert.ok(!toast.title.includes("@107"), toast.title);
});

test("an alert that quotes an exchange refusal carries the hint, the exchange's words under it", () => {
  const toast = alertToast(alert({ message: "chase#4 BTC: Insufficient margin to place order. asset=0" }), markets);
  const [hint, original] = toast.text.split("\n");
  assert.match(hint, /^Not enough free margin for this order\. Lower the size/);
  assert.equal(original, "Hyperliquid: chase#4 BTC: Insufficient margin to place order. asset=0");
});

test("an alert keeps its tone; a perp, an unknown coin and no coin are captioned too", () => {
  assert.deepEqual(alertToast(alert({ level: "info", coin: "BTC", sound: "signal" }), markets), { text: alert().message, tone: "signal", title: "Extension rule · BTC · 14:03:09" });
  assert.equal(alertToast(alert({ level: "info", coin: "@999" }), markets).title, "Notice · @999 · 14:03:09");
  assert.equal(alertToast(alert({ coin: "" }), markets).title, "Alert · 14:03:09");
});

test("the hotkeys name a spot pair by its name in what they say", () => {
  assert.equal(hotkeyNotice("close_half", "@107", markets, "14:03:09.120"), "HYPE/USDC: closing 50% as a maker, reduce-only · 14:03:09.120");
  assert.equal(hotkeyNotice("cancel_market", "@107", markets, "14:03:09.120"), "HYPE/USDC: canceling KERF's working orders · 14:03:09.120");
  assert.equal(cancelMarketDone("@107", markets, { engines: 1, orders: 2 }), "HYPE/USDC: 1 engine stopped, 2 orders canceled · exchange stops stay");
  assert.equal(cancelMarketDone("xyz:NVDA", markets, { engines: 0, orders: 1 }), "xyz:NVDA: 0 engines stopped, 1 order canceled · exchange stops stay");
});

test("the alert an X-Ray account fires is captioned X-Ray, an extension rule's alert is not", () => {
  const fired = { level: "info", coin: "BTC", sound: "signal", message: "0xab..cd (whale) just traded: BUY 2 BTC @ 61000 ($122,000) as taker", t_ms: at };
  assert.equal(alertToast(fired, markets).title, "X-Ray · BTC · 14:03:09");
  assert.equal(alertToast(fired, markets).tone, "signal");
  assert.equal(alertToast({ ...fired, message: "BTC crossed 61000" }, markets).title, "Extension rule · BTC · 14:03:09");
  assert.equal(alertToast({ ...fired, sound: undefined }, markets).title, "Notice · BTC · 14:03:09");
});

test("a hotkey's caption says whether the order is real", () => {
  assert.equal(hotkeyTitle("Shift+B", "live"), "Hotkey · Shift+B · Live");
  assert.equal(hotkeyTitle("Esc", "paper"), "Hotkey · Esc · paper");
  assert.equal(hotkeyTitle("Shift+X", undefined), "Hotkey · Shift+X");
});

test("the Paper Demo and a 1-click order on a spot pair are named by the pair", () => {
  const demo = demoStarted({ id: 7, coin: "@107", usd: 1000 }, markets);
  assert.ok(demo.startsWith("Paper Demo started: Smart Maker #7 Buy $1,000 HYPE/USDC, one tick inside the spread"), demo);
  assert.equal(oneClickPlaced(true, 100, "@107", markets, "25.312"), "1-click: Buy $100 HYPE/USDC post-only @ 25.312 placed");
  assert.equal(oneClickPlaced(false, 2500, "BTC", markets, "97000"), "1-click: Sell $2,500 BTC post-only @ 97000 placed");
  assert.equal(oneClickPlaced(true, 11.5, "BTC", markets, "97000"), "1-click: Buy $11.50 BTC post-only @ 97000 placed", "a size under $100 keeps its cents");
  for (const text of [demo, oneClickPlaced(true, 100, "@107", markets, "1")]) assert.ok(!text.includes("@107"), text);
});

test("the note under every order button says PAPER, and nothing in the sandbox or in LIVE (the header's chips say those, once)", () => {
  assert.equal(execNote(true), "Paper: fills on real market data");
  assert.equal(execNote(true, false, "mainnet"), "Paper: fills on real market data");
  // v1.1.2: no red caption under the submit button of a LIVE desk, on any network
  assert.equal(execNote(false), "");
  assert.equal(execNote(false, false, "mainnet"), "");
  assert.equal(execNote(false, false, "testnet"), "");
});

test("PAPER never reads like LIVE: no 'live' or 'orders' in a paper text, and a LIVE desk has no strip or caption at all", () => {
  for (const network of ["mainnet", "testnet"]) {
    const paper = modeBanner({ exec_mode: "paper", network });
    assert.ok(paper.text.startsWith(`Paper on ${network} `), paper.text);
    // the strip is drawn in capitals: "live data" in the paper text would read LIVE
    assert.ok(!/live|orders/i.test(paper.text), paper.text);
    assert.ok(!/live/i.test(execNote(true, false, network)));
    // v1.1.2: no full-width red strip under the header and no caption under the buttons in LIVE
    assert.equal(modeBanner({ exec_mode: "live", network }), null, `no strip in LIVE on ${network}`);
    assert.equal(execNote(false, false, network), "", `no caption in LIVE on ${network}`);
  }
  assert.ok(modeBanner({ exec_mode: "paper", network: "mainnet" }).text.includes("mainnet"));
});

test("the PAPER strip stays; nothing is claimed before the engine says, and LIVE and the sandbox have none (the sandbox's chip says it once)", () => {
  assert.equal(modeBanner(null), null);
  assert.equal(modeBanner(undefined), null);
  assert.equal(modeBanner({ exec_mode: "live", network: "mainnet" }), null);
  assert.deepEqual(modeBanner({ exec_mode: "paper", network: "testnet" }), { kind: "paper", text: "Paper on testnet market data - simulated fills, nothing is sent to the exchange" });
  // v1.2.3: the sandbox has no strip, whatever mode its simulated desk is in: its chip in the bar says it once
  assert.equal(modeBanner({ exec_mode: "live", network: "mainnet", sandbox: true }), null);
  assert.equal(modeBanner({ exec_mode: "paper", network: "testnet", sandbox: true }), null);
});

test("the header lights no network or mode and offers no switch before the engine's hello", () => {
  assert.deepEqual(sessionSwitches(null), { network: null, mode: null, ready: false });
  assert.deepEqual(sessionSwitches({ network: "mainnet", exec_mode: "live" }), { network: "mainnet", mode: "live", ready: true });
  assert.deepEqual(sessionSwitches({ network: "testnet", exec_mode: "paper" }), { network: "testnet", mode: "paper", ready: true });
});

test("the sandbox never claims live data under its buttons", () => {
  // the website's sandbox runs the paper desk on a simulated market, and says so once, in the bar's chip: no caption under a button
  assert.equal(execNote(true, true), "");
  assert.equal(execNote(false, true), "");
  assert.ok(!/live/i.test(execNote(true, true)) && !/live/i.test(demoNote(true)));
  assert.equal(demoNote(), "simulated on real market data · nothing is sent");
});

test("the line under the ticket's button says what pressing it does until the session has an order, on a PAPER desk only", () => {
  const WORDS = "Press the button: a Paper order, nothing is sent.";
  assert.equal(firstOrderHint(true, false, 0), WORDS);
  // an order, a fill, a cancel or a proposal in the log: the desk has been used
  assert.equal(firstOrderHint(true, false, 1), "");
  assert.equal(firstOrderHint(true, false, 40), "");
  // the desk has not said yet: no guess
  assert.equal(firstOrderHint(true, false, null), "");
  // a LIVE desk's first order is real: "a PAPER order" would be false there, so there is no such line at all
  assert.equal(firstOrderHint(false, false, 0), "");
  // the sandbox's chip says what it is
  assert.equal(firstOrderHint(true, true, 0), "");
  assert.doesNotMatch(WORDS, /—|robust|seamless/);
  assert.ok(WORDS.length <= 56, "it fits the ticket's foot on one line");
});

// v1.3.1 (LEDGER 29): an order at the price may be a task's, and then the task ends with it
test("Cancel yours at a price says how many orders went and which task ended", () => {
  assert.equal(canceledAt({ canceled: 2 }, "60100"), "canceled 2 at 60,100");
  assert.equal(canceledAt({ canceled: 1, stopped: ["Smart Maker #3 stopped"] }, "60100"), "canceled 1 at 60,100 · Smart Maker #3 stopped");
  assert.equal(canceledAt({ canceled: 3, stopped: ["ladder #4: level canceled", "ladder #4: level canceled"] }, "60100"), "canceled 3 at 60,100 · ladder #4: level canceled");
});
