// The Bots screen's three panels and its memory of the last minute (look-131, part G): the pure rules of src/botsPanels.ts and
// src/botsMinute.ts. A panel is hidden and comes back, the last one stays, one panel takes the whole screen; a fill of the last
// minute is counted once however often the desk repeats it, and a side that is being re-placed does not read as empty.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deskClock } from "../src/deskTime.ts";
import { BotsMinute, HOLD_MS, MINUTE_MS, PULSES_KEPT } from "../src/botsMinute.ts";
import {
  BOTS_PANELS,
  clock,
  hiddenNote,
  hidePanel,
  hideRefusal,
  keepPanels,
  PANELS_START,
  readPanels,
  resetPanels,
  restingOrders,
  showPanel,
  shownPanels,
  toggleFull,
} from "../src/botsPanels.ts";

test("a panel is hidden and comes back; the last one stays", () => {
  assert.deepEqual(shownPanels(PANELS_START), ["list", "card", "log"]);
  const one = hidePanel(PANELS_START, "card");
  assert.deepEqual(shownPanels(one), ["list", "log"]);
  assert.equal(hidePanel(one, "card"), one, "hidden already: nothing changes");
  const two = hidePanel(one, "log");
  assert.deepEqual(shownPanels(two), ["list"]);
  assert.equal(hideRefusal(two, "list"), "The last panel on the screen stays");
  assert.equal(hidePanel(two, "list"), two);
  assert.deepEqual(shownPanels(showPanel(two, "card")), ["list", "card"]);
  assert.equal(showPanel(two, "list"), two);
  assert.deepEqual(resetPanels({ ...two, full: "list" }), { hidden: [], full: null, tab: "activity" });
  assert.equal(hiddenNote("card"), "Bot card panel hidden");
});

test("one panel on the whole screen, and back; hiding it ends that", () => {
  const full = toggleFull(PANELS_START, "log");
  assert.equal(full.full, "log");
  assert.equal(toggleFull(full, "log").full, null);
  assert.equal(toggleFull(full, "card").full, "card");
  assert.equal(hidePanel(full, "log").full, null);
  assert.equal(hidePanel(full, "card").full, "log");
});

test("what is kept is read with care", () => {
  assert.equal(readPanels(null), PANELS_START);
  assert.equal(readPanels("{"), PANELS_START);
  assert.deepEqual(readPanels(keepPanels({ hidden: ["card"], full: "list", tab: "refused" })), { hidden: ["card"], full: null, tab: "refused" });
  assert.deepEqual(readPanels(JSON.stringify({ hidden: ["card", "nope", "card"], tab: "x" })), { hidden: ["card"], full: null, tab: "activity" });
  assert.deepEqual(readPanels(JSON.stringify({ hidden: [...BOTS_PANELS] })).hidden, [], "a record that hides every panel shows them all");
});

test("the clock is the desk's and the resting orders are counted from what the desk sent", () => {
  assert.equal(clock(Date.UTC(2026, 11, 23, 4, 5, 6)), deskClock(Date.UTC(2026, 11, 23, 4, 5, 6)));
  assert.equal(deskClock(Date.UTC(2026, 11, 23, 4, 5, 6), "utc"), "04:05:06");
  assert.equal(restingOrders([{ state: { orders: [{}, {}] } }, { state: { open_orders: 3 } }, {}]), 5);
});

const fill = (seq, at, coin = "ETH") => ({ seq, at_ms: at, kind: "fill", coin, maker: true });
const order = (seq, at) => ({ seq, at_ms: at, kind: "order", coin: "ETH", buy: true });
const rest = (oid, buy) => ({ oid, coin: "ETH", buy, px: "2000", sz: "0.1", t_ms: 0 });

test("a fill of the last minute is counted once, and leaves after a minute", () => {
  const minute = new BotsMinute();
  const t = 1_800_000_000_000;
  const rows = (flow) => [{ id: 1, state: { flow } }];
  minute.look(rows([order(1, t - 5_000), fill(2, t - 4_000), fill(3, t - 3_000, "BTC")]), t);
  minute.look(rows([order(1, t - 5_000), fill(2, t - 4_000), fill(3, t - 3_000, "BTC"), fill(4, t + 500)]), t + 1_000);
  assert.equal(minute.filled("ETH").length, 2, "the same fill told twice is one");
  assert.equal(minute.filled("BTC").length, 1);
  assert.equal(minute.short([1], t + 1_000), false, "every event of the minute was seen");
  // the desk keeps the newest pulses only: the fill has left its list, and is still of the last minute
  minute.look(rows([order(9, t + 20_000)]), t + 21_000);
  assert.equal(minute.filled("ETH").length, 2);
  minute.look(rows([order(9, t + 20_000)]), t - 4_000 + MINUTE_MS + 1);
  assert.equal(minute.filled("ETH").length, 1, "a minute after it, the fill is gone");
  minute.look([], t + 30_000);
  assert.equal(minute.filled("ETH").length, 0, "a bot that is gone takes its fills with it");
});

test("a full list that does not join what was seen says the count may be short", () => {
  const minute = new BotsMinute();
  const t = 1_800_000_000_000;
  const many = (from, at) => Array.from({ length: PULSES_KEPT }, (_, i) => order(from + i, at + i));
  minute.look([{ id: 1, state: { flow: many(1, t - 10_000) } }], t);
  assert.equal(minute.short([1], t), true, "first look at a full list: older events of the minute may be missing");
  assert.equal(minute.short([2], t), false);
  minute.look([{ id: 1, state: { flow: many(40, t - 9_000) } }], t + 1_000);
  assert.equal(minute.short([1], t + 1_000), true, "the list joined, the gap before it stays for a minute");
  assert.equal(minute.short([1], t + MINUTE_MS), false);
  minute.look([{ id: 1, state: { flow: many(900, t + MINUTE_MS + 5_000) } }], t + MINUTE_MS + 6_000);
  assert.equal(minute.short([1], t + MINUTE_MS + 6_000), true, "a full list with nothing seen before: events were dropped between");
});

test("a side that is being re-placed is held for a moment, not shown as 0", () => {
  const minute = new BotsMinute();
  const t = 1_800_000_000_000;
  const rows = (orders) => [{ id: 1, state: { orders } }];
  minute.look(rows([rest(1, true), rest(2, false)]), t);
  assert.equal(minute.resting(1).length, 2);
  // the buy is cancelled and not yet placed again
  minute.look(rows([rest(2, false)]), t + 500);
  assert.equal(minute.resting(1).length, 2, "the buy of a moment ago is still drawn");
  assert.equal(minute.held(rows([rest(2, false)]))[0].state.orders.length, 2);
  minute.look(rows([rest(2, false)]), t + HOLD_MS + 1);
  assert.deepEqual(minute.resting(1).map((o) => o.oid), [2], "after the hold the empty side is empty");
  const bare = [{ id: 7, state: {} }];
  assert.equal(minute.held(bare)[0], bare[0], "a row the desk sent no orders of stays as it is");
});

// ---------------------------------------------------------------- the panels in windows of their own

test("each panel of Bots has a window the windows part knows, and its name is the one the window says on the channel", async () => {
  const { botsPopRequest, panelOfWindow, windowOfPanel, BOTS_POP_KIND } = await import("../src/botsWindows.ts");
  const { POP_KINDS, popWindowName, popName, popTrades } = await import("../src/popout.ts");
  for (const panel of ["list", "card", "log"]) {
    const request = botsPopRequest(panel);
    assert.ok(request, `${panel} can go to a window`);
    assert.ok(POP_KINDS.includes(BOTS_POP_KIND[panel]));
    assert.equal(windowOfPanel(panel), popWindowName(request));
    assert.equal(panelOfWindow(popWindowName(request)), panel);
  }
  assert.equal(windowOfPanel("card"), "kerf-pop-panel-bots-card");
  assert.equal(popName(botsPopRequest("log")), "Activity");
  assert.equal(panelOfWindow("kerf-pop-panel-order"), null, "a window of the desk is not a panel of Bots");
  assert.equal(panelOfWindow("kerf-pop-chart-BTC"), null);
  // what the windows part decides about the header of these windows is written down here, so a change of it is seen: the list and
  // the card stop and move bots, so their windows carry Cancel all and Flatten all (windows 5878b87); the activity sends nothing
  assert.deepEqual(["list", "card", "log"].map((p) => popTrades(botsPopRequest(p))), [true, true, false]);
});

test("a panel leaves the page when its window says it is there, and is back when the window says it left", async () => {
  const { createBotsWindows, WINDOW_GONE_AFTER_MS, windowsNote } = await import("../src/botsWindows.ts");
  const w = createBotsWindows();
  assert.deepEqual(w.popped(), []);
  // a window the browser blocked says nothing: no panel leaves the page
  assert.equal(w.tick(10_000), false);
  assert.deepEqual(w.popped(), []);
  assert.equal(w.hear({ kind: "alive", name: "kerf-pop-panel-bots-card" }, 1_000), true);
  assert.deepEqual(w.popped(), ["card"]);
  assert.equal(w.hear({ kind: "alive", name: "kerf-pop-panel-bots-card" }, 3_000), false, "the same window again changes nothing");
  // another window of the desk is not ours
  assert.equal(w.hear({ kind: "alive", name: "kerf-pop-panel-order" }, 3_000), false);
  assert.equal(w.hear({ kind: "alive", name: "kerf-pop-panel-bots-list" }, 3_500), true);
  assert.deepEqual(w.popped(), ["list", "card"], "in the order of the screen");
  assert.equal(windowsNote(w.popped()), "Bots and Bot card are in their own windows");
  assert.equal(w.hear({ kind: "closed", name: "kerf-pop-panel-bots-list" }, 4_000), true);
  assert.deepEqual(w.popped(), ["card"]);
  assert.equal(windowsNote(w.popped()), "Bot card is in its own window");
  assert.equal(w.hear({ kind: "closed", name: "kerf-pop-panel-bots-list" }, 4_100), false);
  // a hidden window ticks once a minute: a minute of silence is not a closed window
  assert.equal(w.tick(3_000 + 61_000), false);
  assert.deepEqual(w.popped(), ["card"]);
  // a window that left without a word is gone after the wait
  assert.equal(w.tick(3_000 + WINDOW_GONE_AFTER_MS + 1), true);
  assert.deepEqual(w.popped(), []);
  // put back by hand
  w.hear({ kind: "alive", name: "kerf-pop-panel-bots-log" }, 200_000);
  w.release("log");
  assert.deepEqual(w.popped(), []);
  assert.equal(windowsNote([]), "");
  assert.equal(windowsNote(["list", "card", "log"]), "Bots, Bot card and Activity are in their own windows");
});

test("the chosen bot is kept as a plain id, and nothing else is read as one", async () => {
  const { readChosen, CHOSEN_KEY } = await import("../src/botsWindows.ts");
  assert.equal(CHOSEN_KEY, "kerf.bots.chosen");
  assert.equal(readChosen("7"), 7);
  assert.equal(readChosen("0"), 0);
  for (const bad of [null, undefined, "", "-1", "1.5", "7 ", "abc", "1e3", "12345678901", "{}"]) assert.equal(readChosen(bad), null, String(bad));
});

test("the window of a panel is the Bots part's file the windows part looks for, and it draws the page's own panels", () => {
  const pop = readFileSync(new URL("../src/components/bots/BotsPop.tsx", import.meta.url), "utf8");
  assert.match(pop, /export function BotsPop\(\{ panel \}: \{ panel: BotsPanel \}\)/);
  for (const part of ["<BotsList", "<BotCard", "<BotsLog", "<ListBar", "useBotsScreen()"]) assert.ok(pop.includes(part), part);
  const win = readFileSync(new URL("../src/components/workspace/BotsWindow.tsx", import.meta.url), "utf8");
  assert.ok(win.includes('import.meta.glob<BotsPopModule>("../bots/BotsPop.tsx")'), "the windows part looks for this very file");
  // the page takes a panel off only by what the windows say, and puts it back by asking the window to close
  const hook = readFileSync(new URL("../src/components/bots/useBotsWindows.ts", import.meta.url), "utf8");
  assert.ok(hook.includes('{ kind: "close", name }') && hook.includes('{ kind: "ping", name: PING_ALL }'));
  assert.ok(!/window\.open\(/.test(hook + pop), "a window is opened by the desk's one place only");
});
