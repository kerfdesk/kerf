// v1.3.1, the strip under the desk: the rules behind its words, on their own (no browser).
//   - the fee of a fill and whom it went to (src/fillFee.ts);
//   - the zone in the head of a column of times (src/clockZone.ts);
//   - the cross of a panel: for 400 ms after a hide by a cross no cross is taken (src/workspace.ts);
//   - CLEAN is the chart and the order form alone (src/workspaceTree.ts).
//   - Execution says a line in words, with the Journal's phrases; the line as the log wrote it is the tooltip's (src/logSaid.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fillFeeText, fillFeeTitle } from "../src/fillFee.ts";
import { clockZone, timeHead } from "../src/clockZone.ts";
import { CROSS_HOLD_MS, hiddenNotice, hideByCross, hidePanel, setWorkspace, workspaceCell } from "../src/workspace.ts";
import { deskWorkspace, panelsOfKind, viewportClass } from "../src/workspaceTree.ts";
import { carriesKerfFee } from "../src/cost.ts";
import { logHint, logLeanDetailWidth } from "../src/logSaid.ts";
import { happened, resultWords, sourceName, taskOwners } from "../src/logWords.ts";

test("the fee of a fill: to the cent, and a fee under a cent in full", () => {
  assert.equal(fillFeeText(0.45), "$0.45");
  assert.equal(fillFeeText(1.5), "$1.50");
  assert.equal(fillFeeText(0.0226), "$0.02");
  assert.equal(fillFeeText(0.02), "$0.02");
  assert.equal(fillFeeText(0.0004), "$0.0004", "a fee under a cent is not shown as nothing");
  assert.equal(fillFeeText(0), "$0.00");
});

test("whom the fee went to: a taker fill and an order placed by hand pay Hyperliquid alone; KERF's fee is named only where the fee rule allows one", () => {
  const taker = fillFeeTitle({ fee_usd: 0.45, result: "taker", owner: "manual" });
  assert.match(taker, /^Fee \$0\.45: all of it Hyperliquid's taker fee\. KERF takes nothing on an order that fills at market\.$/);
  // a taker fill of an engine pays KERF nothing either: the rule is the order's way, not its owner
  assert.equal(fillFeeTitle({ fee_usd: 0.45, result: "taker", owner: "twap#3" }), taker);
  assert.equal(carriesKerfFee("taker"), false);
  assert.equal(carriesKerfFee("maker"), false, "a post-only order placed by hand carries no fee of KERF's");
  assert.match(fillFeeTitle({ fee_usd: 0.15, result: "maker", owner: "manual" }), /^Fee \$0\.15: all of it Hyperliquid's maker fee\. KERF takes nothing on an order placed by hand\.$/);
  const engine = fillFeeTitle({ fee_usd: 0.2, result: "maker", owner: "twap#3" });
  assert.match(engine, /Hyperliquid's maker fee, and KERF's fee inside it only if the order was a Passive TWAP's or a bot's Smart Maker's/);
  assert.equal(carriesKerfFee("algo"), true);
  // the receipt is offered only where the line has one
  assert.match(fillFeeTitle({ fee_usd: 0.45, result: "taker", owner: "manual", est: 7 }), / A click on the line shows its Receipt\.$/);
  assert.doesNotMatch(taker, /Receipt/);
});

test("the zone of the computer's clock: UTC, hours east and west, and the half hours", () => {
  assert.equal(clockZone(0), "UTC");
  assert.equal(clockZone(180), "UTC+3");
  assert.equal(clockZone(120), "UTC+2");
  assert.equal(clockZone(-300), "UTC−5");
  assert.equal(clockZone(330), "UTC+5:30");
  assert.equal(clockZone(-210), "UTC−3:30");
  assert.equal(clockZone(345), "UTC+5:45");
  assert.equal(clockZone(Number.NaN), "UTC");
  assert.equal(timeHead(180), "Time, UTC+3");
  assert.equal(timeHead(0), "Time, UTC");
  assert.match(timeHead(), /^Time, UTC([+−]\d{1,2}(:\d\d)?)?$/);
});

test("CLEAN is the chart and the order form alone, at every window size; the other layouts keep their four", () => {
  for (const height of [720, 900, 1080]) {
    const ws = deskWorkspace("clean", viewportClass(height));
    assert.deepEqual(Object.values(ws.panels).map((p) => p.kind).sort(), ["chart", "order"], `clean at ${height}`);
    assert.equal(ws.root.dir, "row", "side by side");
    assert.ok(ws.root.sizes[0] > 0.7 && ws.root.sizes[0] < 0.78, `the chart takes the book's share too (${ws.root.sizes[0]})`);
    for (const id of ["standard", "scalper", "orderflow"]) for (const kind of ["chart", "dom", "order", "positions"]) assert.equal(panelsOfKind(deskWorkspace(id, viewportClass(height)), kind).length, 1, `${id} at ${height}: ${kind}`);
  }
});

test("the cross: for 400 ms after a panel is hidden by its cross no other cross is taken; after that it is, and the Panels menu is never held", () => {
  assert.equal(CROSS_HOLD_MS, 400);
  const start = () => {
    setWorkspace(deskWorkspace("standard", "regular"));
    hiddenNotice.set(null);
  };
  const kinds = () => Object.values(workspaceCell.get().ws.panels).map((p) => p.kind).sort();
  start();
  assert.deepEqual(kinds(), ["chart", "dom", "order", "positions"]);
  // the first press hides; the second press of a double click lands on the neighbour's cross and is not taken
  assert.equal(hideByCross("chart", "Chart", 10_000), true);
  assert.equal(hideByCross("dom", "Order book", 10_120), false, "120 ms later");
  assert.equal(hideByCross("dom", "Order book", 10_399), false, "399 ms later");
  assert.deepEqual(kinds(), ["dom", "order", "positions"], "one panel went");
  assert.equal(hiddenNotice.get()?.title, "Chart", "the notice still names the one that went");
  // from 400 ms on a cross is a cross again
  assert.equal(hideByCross("dom", "Order book", 10_400), true);
  assert.deepEqual(kinds(), ["order", "positions"]);
  // a press that was not taken does not start the wait again
  assert.equal(hideByCross("order", "Order", 10_500), false);
  assert.equal(hideByCross("order", "Order", 10_800), true, "400 ms after the last hide, not after the last press");
  // the last panel stays, and a refused hide holds nothing
  assert.equal(hideByCross("positions", "Positions", 20_000), false, "the last panel stays");
  start();
  // the Panels menu hides by its own row: it is not held by a cross
  assert.equal(hideByCross("chart", "Chart", 30_000), true);
  assert.equal(hidePanel("dom", "Order book"), true, "the menu's row, the same moment");
  assert.deepEqual(kinds(), ["order", "positions"]);
});

test("Execution in words (K.9): a fill and an order as sentences; ioc, Gtc, the oid and the ack are in the line as the log wrote it", () => {
  const fill = { kind: "fill", owner: "manual", detail: "BUY 0.01662 @ 60157 ($999.81)", result: "taker", ack_ms: null, paper: true };
  const said = happened(fill);
  assert.equal([said.did, said.sideWord, said.rest].filter(Boolean).join(" "), "Bought 0.01662 at 60,157 · $999.81");
  assert.equal(resultWords("taker"), "filled at market");
  assert.equal(sourceName("manual"), "By hand");
  assert.equal(logHint(fill), "fill · manual\nBUY 0.01662 @ 60157 ($999.81)\ntaker", "a fill is not a request: no word about an ack");

  const order = { kind: "ioc", owner: "manual", detail: "BUY 0.01662 @ 60157 Ioc cap 60458", result: "filled", ack_ms: 131, paper: false };
  const sent = happened(order);
  assert.equal([sent.did, sent.sideWord, sent.rest].filter(Boolean).join(" "), "Sent at market: buy 0.01662 at 60,157, no worse than 60,458");
  assert.doesNotMatch([sent.did, sent.sideWord, sent.rest].join(" "), /Ioc| @ /);
  assert.equal(logHint(order), "ioc · manual\nBUY 0.01662 @ 60157 Ioc cap 60458\nfilled\nack 131 ms");
  assert.match(logHint({ ...order, ack_ms: null, paper: true }), /\npaper: nothing was sent, so no ack$/);

  const rest = { kind: "place", owner: "chase#3", detail: "SELL 0.5 @ 1668.9 Alo", result: "resting oid 1002", ack_ms: 88, paper: false };
  assert.equal(happened(rest).rest, "0.5 at 1,668.9");
  const moved = { kind: "modify", owner: "manual", detail: "BUY 0.0166 @ 60250 Alo (was 60168)", result: "resting oid 1003", ack_ms: 90, paper: false };
  assert.equal(happened(moved).rest, "0.0166 at 60,250 (was 60,168)", "both prices of a move read alike");
  assert.equal(resultWords(rest.result), "waiting in the book");
  assert.equal(sourceName(rest.owner), "Smart Maker #3");
  assert.equal(logHint(rest), "place · chase#3\nSELL 0.5 @ 1668.9 Alo\nresting oid 1002\nack 88 ms", "the oid stays one hover away");
  // a fill of a worked order is its task's, as in the Journal
  const rows = [{ owner: "chase#3", t_ms: 10 }, { owner: "engine#3", t_ms: 20 }];
  assert.equal(sourceName(taskOwners(rows)(rows[1])), "Smart Maker #3");
  // M.2: a long price reads with its separator, a short one as it is
  const long = happened({ kind: "ioc", detail: "BUY 0.00996 @ 100363 Ioc cap 100865" });
  assert.equal(long.rest, "0.00996 at 100,363, no worse than 100,865");
  assert.equal(happened({ kind: "fill", detail: "SELL 0.0008 @ 1234567 ($987.65)" }).rest, "0.0008 at 1,234,567 · $987.65");
  assert.equal(happened({ kind: "fill", detail: "BUY 81037277 @ 0.00001234 ($1000.00)" }).rest, "81037277 at 0.00001234 · $1,000.00");
  // a refusal stays word for word
  assert.equal(resultWords("Order must have minimum value of $10"), "Order must have minimum value of $10");
});

test("the worded table: the answer has a third of the free room, 170 px at least and 300 at most; the sentence has the rest", () => {
  // 855 px: a panel of 545, the tight table
  assert.equal(logLeanDetailWidth(545, [74, 84]), 217);
  // 1280 px: 928 px of table, Time, Market and Slip
  assert.equal(logLeanDetailWidth(928, [97, 84, 54]), 462);
  // a wide table: the answer stops at 300
  assert.equal(logLeanDetailWidth(1900, [97, 84, 56, 56, 70, 60, 54]), 1123);
  assert.equal(logLeanDetailWidth(300, [74, 84]), 120, "a table too narrow for both keeps the sentence 120 px");
});
