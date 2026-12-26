// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Words a newcomer did not believe (the fourth pass, 24.12). A market order with a stop was called a Smart Maker in its card, in Execution and in the Journal;
// FLATTEN ALL said "0 orders canceled" while two stops went. No DOM: the functions behind the words. The screens are in v131-said-as-pressed-visual.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { flattenTookOff, restingStops } from "../src/carry.ts";
import { chaseName } from "../src/chasing.ts";
import { engineCounts, engineName } from "../src/journalView.ts";
import { engineGroup, happened, resultWords, sourceName, taskOwners } from "../src/logWords.ts";

const line = (t_ms, owner, kind, detail = "") => ({ t_ms, owner, kind, detail, ok: true });

test("a task is called by the button that was pressed", () => {
  assert.equal(chaseName({ urgency: "now" }), "Market");
  for (const urgency of ["passive", "normal", "urgent", undefined]) assert.equal(chaseName({ urgency }), "Smart Maker");
});

test("Execution and the Journal: the lines of a market order with a stop, as the core wrote them on the real desk", () => {
  const log = [
    line(1000, "chase#1", "ioc", "BUY 0.0648 @ 1541.8 Ioc"),
    line(1000, "chase#1", "shield", "taking what is left: urgency Now"),
    line(1000, "engine#1", "fill", "BUY 0.0648 @ 1541.1 ($99.86)"),
    line(1002, "stop#1", "trigger", "STOP SELL 0.0648 trigger 1510.3"),
    // a Smart Maker of the same session, and one that ran out of time or was told to take: both are the Smart Maker the person pressed
    line(2000, "chase#2", "place", "BUY 0.01 @ 1541.0 Alo"),
    line(9000, "chase#2", "shield", "taking what is left: not filled in 60 s"),
    line(9001, "engine#2", "fill", "BUY 0.01 @ 1541.2 ($15.41)"),
  ];
  const ownerOf = taskOwners(log);
  assert.deepEqual(log.map((row) => sourceName(ownerOf(row))), ["Market #1", "Market #1", "Market #1", "Stop #1", "Smart Maker #2", "Smart Maker #2", "Smart Maker #2"]);
  // the filter of the Journal: it is with the orders sent by hand
  assert.equal(engineGroup("market#1"), "manual");
  assert.equal(engineName("market#1"), "manual");
  const counts = engineCounts(log.map((row) => ({ owner: ownerOf(row), ok: row.ok })));
  assert.deepEqual([counts.manual, counts["smart maker"]], [3, 3]);
});

test("the numbers start again with a session: a later Smart Maker #1 is not the market order #1 of the day before", () => {
  const log = [
    line(1000, "chase#1", "shield", "taking what is left: urgency Now"),
    line(1000, "engine#1", "fill"),
    line(500_000, "chase#1", "place", "BUY 0.01 @ 1541.0 Alo"),
    line(500_900, "engine#1", "fill"),
    line(900_000, "chase#1", "ioc", "SELL 1 @ 3 Ioc"),
    line(900_000, "chase#1", "shield", "taking what is left: urgency Now"),
  ];
  const ownerOf = taskOwners(log);
  assert.deepEqual(log.map(ownerOf), ["market#1", "market#1", "chase#1", "chase#1", "market#1", "market#1"]);
  assert.deepEqual([...log].reverse().map(taskOwners([...log].reverse())), ["market#1", "market#1", "chase#1", "chase#1", "market#1", "market#1"], "the log comes newest first");
});

test("FLATTEN ALL counts the stops that go with the positions", () => {
  assert.equal(flattenTookOff({ engines: 0, orders: 0 }, 2), "0 engines stopped, 2 stops go with their positions");
  assert.equal(flattenTookOff({ engines: 1, orders: 3 }, 1), "1 engine stopped, 3 orders canceled, 1 stop goes with its position");
  assert.equal(flattenTookOff({ engines: 0, orders: 0 }, 0), "0 engines stopped, 0 orders canceled");
  const state = {
    positions: [{ coin: "ETH" }],
    orders: [
      { coin: "ETH", tpsl: "sl", trigger_px: "1510", reduce_only: true },
      { coin: "ETH", tpsl: "tp", trigger_px: "1600", reduce_only: true },
      { coin: "ETH", tpsl: null, trigger_px: null, reduce_only: false },
      { coin: "BTC", tpsl: "sl", trigger_px: "40000", reduce_only: true },
    ],
  };
  assert.equal(restingStops(state), 2, "those on an open position: a limit order is counted by the core, and BTC has no position to close");
  assert.equal(restingStops(null), 0);
});

test("a line of the log as a sentence: the worst price is not the price, a stop is a stop, PAPER rests on no exchange", () => {
  const said = (kind, detail, paper) => {
    const s = happened({ kind, detail, paper });
    return [s.did, s.sideWord, s.rest].filter(Boolean).join(" ");
  };
  // the lines of the real desk, RC11d, 24.12
  assert.equal(said("ioc", "BUY 0.0021 @ 47857 Ioc", true), "Sent at market: buy 0.0021, no worse than 47,857");
  assert.equal(said("ioc", "SELL 0.0021 @ 47408 Ioc reduce-only", true), "Sent at market: sell 0.0021, no worse than 47,408 reduce-only");
  assert.equal(said("ioc", "BUY 0.02 @ 60000 cap 60300 Ioc", true), "Sent at market: buy 0.02 at 60,000, no worse than 60,300", "a line with both keeps both");
  assert.equal(said("fill", "BUY 0.0021 @ 47618 ($100.00)", true), "Bought 0.0021 at 47,618 · $100.00");
  const stop = "STOP SELL 0.0021 trigger 46666 (market, limit 41999) reduce-only, rests on Hyperliquid";
  assert.equal(said("trigger", stop, true), "Stop set: sell 0.0021 at 46,666, no worse than 41,999, reduce-only");
  assert.equal(said("trigger", stop, false), "Stop set: sell 0.0021 at 46,666, no worse than 41,999, reduce-only, rests on Hyperliquid");
  assert.equal(said("trigger", "TAKE-PROFIT BUY 0.0648 trigger 1510.3 (market) reduce-only, rung 1 of 3", true), "Take-profit set: buy 0.0648 at 1,510.3, reduce-only, rung 1 of 3");
  assert.equal(said("cancel", "cloid 0xed6e0752000000010000000000000001", true), "Canceled: its order");
  assert.equal(resultWords("filled 0.0021 @ 47618"), "filled 0.0021 at 47,618");
  assert.equal(resultWords("filled 5 @ 0.003896"), "filled 5 at 0.003896");
  // the average of a fill at several levels has every digit of the division in the log, and a price's own in the sentence
  assert.equal(resultWords("filled 2.5 @ 1562.39177083"), "filled 2.5 at 1,562.39");
  assert.equal(happened({ kind: "fill", detail: "BUY 2.5 @ 1562.39177083 ($3905.98)" }).rest, "2.5 at 1,562.39 · $3,905.98");
  assert.equal(happened({ kind: "fill", detail: "SELL 0.5 @ 47618.5 ($23809.25)" }).rest, "0.5 at 47,618.5 · $23,809.25");
  assert.equal(resultWords("Order must have minimum value of $10. @ 5"), "Order must have minimum value of $10. @ 5", "a refusal stays word for word");
});

test("the first start sends to a button that is on the screen", () => {
  const read = (file) => readFileSync(new URL(`../src/components/${file}`, import.meta.url), "utf8");
  const said = /All of this can be changed later\. The layouts are under the (\w+) button\./.exec(read("desk/FirstQuestions.tsx"));
  assert.equal(said?.[1], "Layout");
  assert.doesNotMatch(read("desk/FirstQuestions.tsx"), /later, in the menu of TRADING/);
});
