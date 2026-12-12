// KERF v1.2.0, brief D items 1 to 3, in headless Chrome on the sandbox, at 1280x720, 1440x900 and 1920x1080:
//   1. the chart gets its height back. The classic page's candle chart is the room its column leaves (it was a fixed 214 px under a column that scrolled); the
//      PERP PULSE card is one line (premium, funding, open interest) that opens with one click, and a finished task folds to its one line (Fee Saved and Price
//      vs Arrival) that opens with one click; both remember the choice in this browser. The chart's own box (`[data-chart-market]`), as a share of the window:
//        1920x1080  >= 50 % with nothing open, >= 45 % with a position and a finished task, and with its post-order card
//        1440x900   >= 42 % in all three
//        1280x720   not smaller than it was (214 px)
//   2. the task status row (`DONE 0.16 / 0.16` + DISMISS) is never cut: with one, two and three finished tasks every row is whole inside its box, or the box
//      scrolls (and then a row scrolled to is whole and its DISMISS is the thing at its own centre and takes the click)
//   3. the Shield chip is always in view: in the order entry's header, with every optional section of the ticket open and the form scrolled to its very bottom,
//      whole inside the panel and the window; in the classic page, in the stacked panel of a workspace and in a pop-out window
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk, sleep } from "./desk-page.mjs";
import { drawingsKey, formatDrawings, newDrawing } from "../src/drawings.ts";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-layout");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const CANDLES = { "kerf.pulseChart": "candles" };
/** The candles an R:R box asks for (`RR_BOX_MIN_PX` of src/components/ChartDock.tsx, which node cannot import). */
const RR_BOX_MIN_PX = 340;

async function openClassic([width, height], prefs = CANDLES) {
  await desk.open({ width, height, prefs, labs: false });
  // v1.2.1: under a centre column of 420 px (a 1280x720 window) the Perp Pulse's line leaves the classic page: the candles keep 300 px (tests/v121-order-entry.test.mjs)
  await desk.page.waitFor((needPerp) => document.querySelector("[data-chart-market]") !== null && (!needPerp || document.querySelector("[data-perp-pulse]") !== null), { args: [height >= 800], what: "the chart and the Perp Pulse card" });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
}

/** The chart's box, as the page draws it, and what else the centre column holds. */
const read = () =>
  desk.page.evaluate(() => {
    const chart = document.querySelector("[data-chart-market]");
    const r = chart.getBoundingClientRect();
    const column = document.querySelector("[data-center-column]");
    const tasks = document.querySelector("[data-task-list]");
    return {
      height: Math.round(r.height),
      share: r.height / innerHeight,
      width: Math.round(r.width),
      column: column ? column.scrollHeight - column.clientHeight : null,
      tasks: tasks ? { scroll: tasks.scrollHeight - tasks.clientHeight, height: tasks.clientHeight } : null,
      hscroll: document.documentElement.scrollWidth - innerWidth,
      vscroll: document.documentElement.scrollHeight - innerHeight,
    };
  });

/** Runs a Smart Maker of `usd` to its end: a finished task of the list. */
async function finishedTask(usd = 10.5) {
  const id = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd, offset_ticks: 0 })).id;
  for (let i = 0; i < 60; i += 1) {
    await desk.run(5);
    if ((await desk.state()).chases.find((c) => c.id === id)?.outcome) break;
  }
  assert.ok((await desk.state()).chases.find((c) => c.id === id)?.outcome, "the task finished");
  await desk.settled();
  return id;
}

// ---- 1. the chart

const NEEDS = {
  "1920x1080": { a: 0.5, b: 0.45, c: 0.45, d: 0.45 },
  "1440x900": { a: 0.42, b: 0.42, c: 0.42, d: 0.38 },
};
/** What the chart was at each size before this release (a fixed 214 px, at every size, in a column that scrolled). */
const BEFORE_PX = 214;

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;
  test(`${at}: the candle chart keeps its room: nothing open, a position and a finished task, its post-order line, and a task working beside a finished one`, { skip }, async () => {
    await openClassic(size);
    // (a) nothing open
    const a = await read();
    // (b) one position open and one finished task (`DONE` + DISMISS): the task's one line is under it
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await finishedTask();
    await desk.run(2);
    assert.equal(await desk.count("[data-chase-card]"), 1);
    const b = await read();
    // (c) the same with its post-order line on show: Fee Saved and Price vs Arrival
    const line = await desk.text("[data-chase-card] [data-savings-line]");
    assert.match(line, /Fee Saved\s*[+-]?\$[\d.]+/i);
    assert.match(line, /Price vs Arrival\s*[+-]?\$[\d.]+/i);
    const c = await read();
    // (d) a Smart Maker working (twenty ticks behind the touch: it rests) beside the position and the finished task: its card is compact, and the
    // finished one is behind the fold's line
    const working = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 13, offset_ticks: 20 })).id;
    await desk.run(4);
    await desk.settled();
    assert.equal((await desk.state()).chases.find((chase) => chase.id === working).outcome, null, "the task is working");
    assert.equal(await desk.text("[data-task-fold-count]"), "1 finished task");
    const d = await read();
    await shot(`layout-chart-working-${at}`);
    await desk.post("/api/chase/cancel", { id: working });
    await desk.run(4);
    await desk.post("/api/dismiss", { id: working });
    await desk.run(2);
    await desk.settled();
    console.log(`# ${at}: chart ${a.height} px (${(a.share * 100).toFixed(1)} %) nothing open, ${b.height} (${(b.share * 100).toFixed(1)} %) with a position and a finished task, ${c.height} (${(c.share * 100).toFixed(1)} %) with its post-order line, ${d.height} (${(d.share * 100).toFixed(1)} %) with a task working beside it`);
    const need = NEEDS[at];
    for (const [name, got] of [["a", a], ["b", b], ["c", c], ["d", d]]) {
      if (need) assert.ok(got.share >= need[name] - 1e-9, `${at} (${name}): the chart is ${(got.share * 100).toFixed(1)} % of the window, ${need[name] * 100} % is the least (${got.height} px)`);
      // 1280x720: a fixed 214 px before this release, in a column that scrolled; beside a working task and the fold's line the candles keep 170 px
      else assert.ok(got.height >= (name === "d" ? 170 : BEFORE_PX), `${at} (${name}): the chart is ${got.height} px, it was ${BEFORE_PX}`);
      assert.ok(got.hscroll <= 0 && got.vscroll <= 0, `${at} (${name}): the page does not scroll`);
      assert.equal(got.column, 0, `${at} (${name}): the centre column does not scroll`);
    }
    await shot(`layout-chart-${at}`);
    assert.deepEqual(errors(), []);
  });
}

test("the PERP PULSE card is one line with its three readings; a click on Show opens the venues, Hide folds it again, and the choice is remembered", { skip }, async () => {
  await openClassic([1440, 900]);
  const folded = await desk.page.evaluate(() => {
    const card = document.querySelector("[data-perp-pulse]");
    const readings = [...card.querySelectorAll("[data-compact]")].map((el) => ({ id: el.dataset.compact, text: el.textContent.trim().replace(/\s+/g, " "), whole: el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= card.getBoundingClientRect().right }));
    return { open: card.dataset.pulseOpen, height: Math.round(card.getBoundingClientRect().height), readings, venues: [...document.querySelectorAll("[data-pulse-venue]")].filter((r) => r.offsetParent !== null).length, stored: localStorage.getItem("kerf.perpPulse") };
  });
  assert.equal(folded.open, "no", "folded by default");
  assert.ok(folded.height <= 34, `one line: ${folded.height} px`);
  assert.deepEqual(folded.readings.map((r) => r.id), ["premium", "funding", "oi"], "the three readings: premium, funding, open interest");
  assert.match(folded.readings[0].text, /^vs median [+-]?\d/, "the premium reads a number");
  assert.match(folded.readings[1].text, /^funding [+-]?\d.* bps\/h$/);
  assert.match(folded.readings[2].text, /^OI \$[\d.]+[MBK]$/);
  assert.ok(folded.readings.every((r) => r.whole), "each is read whole");
  assert.equal(folded.venues, 0);
  assert.equal(folded.stored, null, "nothing stored until a choice is made");
  // Show: every row of the card that was always there is back
  await desk.press("^Show$", "[data-perp-pulse]");
  await desk.page.waitFor(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen === "yes" && document.querySelectorAll("[data-pulse-venue]").length === 5, { what: "the five venues" });
  assert.equal(await desk.stored("kerf.perpPulse"), "open");
  assert.ok(await desk.exists("[data-pulse-aggregate]"), "the aggregate line is back");
  // v1.2.3 (audit, v123-fix-visual): the sandbox says it is one once, in the bar's chip, so the card carries no SIMULATED label of its own here (a desk that is
  // not the sandbox still labels simulated venues: v123-fix-visual)
  assert.match(await desk.text("[data-perp-pulse] .panel-hd"), /^PERP PULSE · HYPE Read-only, no key/, "the title and the note, as they were; no label of its own in the sandbox");
  const open = await read();
  assert.ok(open.height >= 150, `the chart still has ${open.height} px with the card open`);
  // the choice is remembered across a reload of the page
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`, { labs: false });
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 2, { what: "the desk again" });
  await desk.run(8);
  await desk.page.waitFor(() => document.querySelector("[data-perp-pulse]") !== null, { what: "the card again" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen), "yes", "open again after a reload");
  await desk.press("^Hide$", "[data-perp-pulse]");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen), "no");
  assert.equal(await desk.stored("kerf.perpPulse"), "folded");
  assert.deepEqual(errors(), []);
});

test("a task's card is compact until it is opened: a working task is its header and what it chases, a finished one its header and one line (Fee Saved, Price vs Arrival); + opens a working card (its figures and its order feed), Details a finished one, − folds them, and each choice is remembered", { skip }, async () => {
  await openClassic([1920, 1080]);
  const card = () =>
    desk.page.evaluate(() => {
      const c = document.querySelector("[data-chase-card]");
      return {
        strip: c.querySelector("[data-chase-strip]") !== null,
        line: c.querySelector("[data-savings-line]") !== null,
        savings: c.querySelector("[data-savings-card]") !== null,
        feed: /Order feed/i.test(c.innerText),
        button: [...c.querySelectorAll("button")].map((b) => b.textContent.trim()).filter((t) => /^(cancel|dismiss)$/i.test(t)).join(),
        height: Math.round(c.getBoundingClientRect().height),
      };
    });
  const headerSwitch = (expanded) => desk.page.click((want) => document.querySelector('[data-chase-card] .panel-hd button[aria-expanded="' + want + '"]'), String(expanded));
  const empty = await read();
  // a working task: its header (with Cancel) and the line of what it chases; the figures and the order feed are behind its +
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 200, offset_ticks: 8 });
  await desk.run(4);
  await desk.settled();
  const working = await card();
  assert.deepEqual({ ...working, height: 0 }, { strip: true, line: false, savings: false, feed: false, button: "Cancel", height: 0 }, "a working task is compact");
  assert.ok(working.height <= 72, `the working card is ${working.height} px`);
  const beside = await read();
  assert.ok(beside.share >= 0.45, `with a task working the chart keeps ${(beside.share * 100).toFixed(1)} % of the window (${beside.height} px; ${empty.height} px with nothing)`);
  assert.ok(empty.height - beside.height <= 76, `a working task costs the chart ${empty.height - beside.height} px`);
  await shot("layout-working-compact-1920x1080");
  // +: the whole card, in its box; the choice is remembered, and it is not the finished cards' choice
  await headerSwitch(false);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-savings-card]") !== null && /Order feed/i.test(document.querySelector("[data-chase-card]").innerText), { what: "the working card's body" });
  assert.equal(await desk.stored("kerf.liveOrder"), "open");
  assert.equal(await desk.stored("kerf.afterOrder"), null);
  const opened = await card();
  assert.deepEqual({ strip: opened.strip, savings: opened.savings, feed: opened.feed, button: opened.button }, { strip: true, savings: true, feed: true, button: "Cancel" }, "the open card shows everything");
  await desk.settled();
  await desk.frame();
  const whole = await taskList();
  assert.ok(whole.cards[0].whole && !whole.scrolls, `the open card is whole in its box (${JSON.stringify(whole)})`);
  await shot("layout-working-open-1920x1080");
  // −: compact again
  await headerSwitch(true);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-savings-card]") === null, { what: "the working card folded" });
  assert.equal(await desk.stored("kerf.liveOrder"), "compact");
  // the chart takes the room back (its canvas follows its card a frame or two later)
  await desk.page.waitFor((px) => Math.round(document.querySelector("[data-chart-market]").getBoundingClientRect().height) === px, { args: [beside.height], what: `the chart back at ${beside.height} px` });
  await desk.page.evaluate(() => [...document.querySelectorAll("[data-chase-card] button")].find((b) => /^cancel$/i.test(b.textContent.trim()))?.click());
  await desk.run(6);
  // a finished one: the line
  await desk.dismissToasts();
  const finished = await card();
  assert.deepEqual({ ...finished, height: 0 }, { strip: false, line: true, savings: false, feed: false, button: "Dismiss", height: 0 }, "a finished task is folded to its line");
  const folded = await read();
  // Details: the whole card is back
  await desk.press("^Details$", "[data-chase-card]");
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-savings-card]") !== null && /Order feed/i.test(document.querySelector("[data-chase-card]").innerText), { what: "the card's body" });
  assert.equal(await desk.stored("kerf.afterOrder"), "open");
  assert.equal(await desk.stored("kerf.liveOrder"), "compact", "the working cards' choice is another one");
  const open = await read();
  assert.ok(open.height >= 150, `the chart keeps ${open.height} px with the card open (${folded.height} px folded)`);
  assert.ok(open.tasks.height <= 0.45 * (await desk.page.evaluate(() => document.querySelector("[data-center-column]").clientHeight)) + 1, "the tasks stay in their box (45 % of the column at most)");
  await shot("layout-post-order-open-1920x1080");
  // the header's own switch (−) folds it again
  await headerSwitch(true);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-savings-line]") !== null, { what: "the line again" });
  assert.equal(await desk.stored("kerf.afterOrder"), "compact");
  assert.deepEqual(errors(), []);
});

// ---- 2. the task row is never cut

/** What the list of tasks beside the chart shows: its cards, the fold's line under them, and whether anything is cut. */
const taskList = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-task-list]");
    const b = box.getBoundingClientRect();
    const fold = document.querySelector("[data-task-fold]");
    const f = fold?.getBoundingClientRect();
    const column = document.querySelector("[data-center-column]").getBoundingClientRect();
    const tabs = document.querySelector("[data-bottom-tabs]").getBoundingClientRect();
    const whole = (r) => r.height > 0 && r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5;
    const outside = (r) => r.bottom <= b.top + 0.5 || r.top >= b.bottom - 0.5;
    return {
      scrolls: box.scrollHeight > box.clientHeight + 1,
      fitted: box.dataset.taskListFitted ?? null,
      box: [Math.round(b.top), Math.round(b.bottom)],
      cards: [...box.querySelectorAll("[data-chase-card]")].map((card) => {
        const r = card.getBoundingClientRect();
        const dismiss = [...card.querySelectorAll("button")].find((x) => /^dismiss$/i.test(x.textContent.trim()));
        // a working card has no DISMISS (it has Cancel)
        const d = dismiss?.getBoundingClientRect();
        const at = d ? document.elementFromPoint(d.left + d.width / 2, d.top + d.height / 2) : null;
        return { id: Number(card.dataset.chaseCard), whole: whole(r), cut: !whole(r) && !outside(r), dismissOnTop: dismiss ? at === dismiss || dismiss.contains(at) : null, height: Math.round(r.height) };
      }),
      fold: fold
        ? {
            state: fold.dataset.taskFold,
            text: fold.querySelector("[data-task-fold-count]").textContent.trim(),
            buttons: [...fold.querySelectorAll("button")].map((x) => x.textContent.trim()),
            // whole inside the centre column and clear of the bottom panel's tabs
            whole: f.height > 0 && f.top >= column.top - 0.5 && f.bottom <= column.bottom + 0.5 && f.bottom <= tabs.top + 0.5,
            height: Math.round(f.height),
          }
        : null,
    };
  });
const foldButton = (label) => desk.page.click((want) => [...document.querySelectorAll("[data-task-fold] button")].find((x) => x.textContent.trim() === want), label);

/** The least the chart keeps of the window with any number of finished tasks, by size (at 1280x720 the chart is counted in px: see BEFORE_PX). */
const NEEDS_FOLDED = { "1920x1080": 0.45, "1440x900": 0.4 };

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;
  test(`${at}: finished tasks never pile up beside the chart: the newest is a card, every earlier one is behind ONE line; with eight of them the chart keeps its room and no row is cut; Show lists them in whole rows, Dismiss all clears them`, { skip }, async () => {
    await openClassic(size);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    const ids = [];
    let one = null;
    let two = null;
    for (let tasks = 1; tasks <= 8; tasks += 1) {
      ids.push(await finishedTask(10.5 + tasks));
      await desk.run(2);
      await desk.settled();
      const list = await taskList();
      const chart = await read();
      // one card, the newest task's, whole, with its DISMISS on top
      assert.deepEqual(list.cards.map((card) => card.id), [ids.at(-1)], `${at}, ${tasks} finished: the newest task is the one card`);
      assert.ok(list.cards[0].whole && list.cards[0].dismissOnTop, `${at}, ${tasks} finished: the card is whole and its DISMISS is the thing at its centre (${JSON.stringify(list)})`);
      assert.equal(list.scrolls, false, `${at}, ${tasks} finished: the box does not scroll`);
      assert.equal(chart.column, 0, `${at}, ${tasks} finished: the centre column does not scroll`);
      if (tasks === 1) {
        assert.equal(list.fold, null, "one finished task: nothing to fold");
        one = chart;
        continue;
      }
      // ONE line for all the earlier ones, whole, over the bottom panel's tabs
      assert.deepEqual({ state: list.fold.state, text: list.fold.text, buttons: list.fold.buttons, whole: list.fold.whole }, { state: "closed", text: `+${tasks - 1} earlier finished task${tasks === 2 ? "" : "s"}`, buttons: ["Show", "Dismiss all"], whole: true }, `${at}, ${tasks} finished`);
      // ... and that line is all they cost the chart, however many they are
      if (tasks === 2) {
        two = chart;
        assert.ok(one.height - two.height <= 34, `${at}: the fold's line costs the chart ${one.height - two.height} px (34 at most)`);
      } else assert.equal(chart.height, two.height, `${at}, ${tasks} finished: the chart is as tall as with two`);
    }
    const eight = await read();
    console.log(`# ${at}: chart ${one.height} px (${(one.share * 100).toFixed(1)} %) with one finished task, ${eight.height} px (${(eight.share * 100).toFixed(1)} %) with eight`);
    if (NEEDS_FOLDED[at]) assert.ok(eight.share >= NEEDS_FOLDED[at] - 1e-9, `${at}: with eight finished tasks the chart is ${(eight.share * 100).toFixed(1)} % of the window, ${NEEDS_FOLDED[at] * 100} % is the least`);
    else assert.ok(eight.height >= 180, `${at}: with eight finished tasks the chart is ${eight.height} px`);
    await shot(`layout-tasks-${at}`);

    // Show: every finished task, newest first, in a box that scrolls in WHOLE rows (no card is cut at any rest of the scroll)
    await foldButton("Show");
    await desk.page.waitFor(() => document.querySelectorAll("[data-task-list] [data-chase-card]").length === 8, { what: "the eight cards" });
    await desk.settled();
    await desk.frame();
    let open = await taskList();
    assert.deepEqual(open.cards.map((card) => card.id), [...ids].reverse(), "newest first");
    assert.deepEqual({ state: open.fold.state, text: open.fold.text, buttons: open.fold.buttons, whole: open.fold.whole }, { state: "open", text: "8 finished tasks listed", buttons: ["Hide", "Dismiss all"], whole: true });
    assert.equal(open.scrolls, true, `${at}: eight cards do not fit 45 % of the column: the box scrolls`);
    assert.equal(open.fitted, "rows", "its height is fitted to whole rows");
    assert.deepEqual(open.cards.filter((card) => card.cut), [], `${at}: no card is cut by the box at the top of the scroll (${JSON.stringify(open.box)})`);
    assert.ok(open.cards.filter((card) => card.whole).length >= 1, "at least one whole card");
    assert.equal((await read()).column, 0, "the centre column does not scroll");
    // scrolled to the end, and to a place in between: the scroll rests on a row, nothing is cut, the last card's DISMISS is on top
    for (const where of ["end", "middle"]) {
      await desk.page.evaluate((to) => {
        const box = document.querySelector("[data-task-list]");
        box.scrollTop = to === "end" ? box.scrollHeight : Math.round((box.scrollHeight - box.clientHeight) / 2) + 13;
      }, where);
      await sleep(450);
      await desk.settled();
      open = await taskList();
      assert.deepEqual(open.cards.filter((card) => card.cut), [], `${at}, scrolled to the ${where}: no card is cut (${JSON.stringify(open.cards.map((card) => [card.id, card.whole]))})`);
      if (where === "end") assert.ok(open.cards.at(-1).whole && open.cards.at(-1).dismissOnTop, "the oldest card is whole at the end of the scroll and its DISMISS is on top");
    }
    await shot(`layout-tasks-${at}-shown`);
    // a card's own DISMISS takes a real click
    await desk.dismissToasts();
    await desk.page.click(() => [...document.querySelectorAll("[data-task-list] [data-chase-card]")].at(-1).querySelector("button:last-of-type"));
    await desk.page.waitFor(() => document.querySelectorAll("[data-chase-card]").length === 7, { what: "the oldest task dismissed" });
    // Hide folds the list again. Every frame from the click on is looked at: the "+N more tasks" / "Back to the first task" row of a box that held eight cards goes in the very commit that
    // leaves it one (it stood for two or three frames more, with the chart 24 px short, until the box counted the cards out of its view: a slow machine saw it in the picture of the test)
    await desk.page.evaluate(() => {
      window.__tasksAfterHide = [];
      const look = () => {
        window.__tasksAfterHide.push({ cards: document.querySelectorAll("[data-task-list] [data-chase-card]").length, row: document.querySelector("[data-task-more]") !== null, chart: Math.round(document.querySelector("[data-chart-market]").getBoundingClientRect().height) });
        if (window.__tasksAfterHide.length < 30) requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await foldButton("Hide");
    await desk.page.waitFor(() => document.querySelectorAll("[data-task-list] [data-chase-card]").length === 1, { what: "the list folded" });
    await desk.page.waitFor(() => window.__tasksAfterHide.length >= 30, { what: "thirty frames after the click" });
    const frames = await desk.page.evaluate(() => window.__tasksAfterHide);
    const lingering = frames.filter((frame) => frame.cards === 1 && frame.row);
    assert.deepEqual(lingering, [], `${at}: no frame shows the one card with a row under it that has nothing to bring up (${JSON.stringify(frames.slice(0, 8))})`);
    await desk.settled();
    const folded = await taskList();
    assert.deepEqual({ ids: folded.cards.map((card) => card.id), fold: folded.fold.text, scrolls: folded.scrolls }, { ids: [ids.at(-1)], fold: "+6 earlier finished tasks", scrolls: false });
    assert.equal(await desk.exists("[data-task-more]"), false, "no row under a box of one card");
    assert.equal((await read()).height, two.height, "the chart is back where it was");
    // Dismiss all: the list is empty, the fold is gone, the chart has the room back
    await foldButton("Dismiss all");
    await desk.page.waitFor(() => document.querySelectorAll("[data-chase-card]").length === 0 && document.querySelector("[data-task-fold]") === null, { what: "every finished task dismissed" });
    await desk.settled();
    assert.equal((await desk.state()).chases.filter((chase) => chase.outcome).length, 0, "the desk lists no finished task");
    assert.ok((await read()).height > one.height, "the chart takes the room of the list");
    assert.deepEqual(errors(), []);
  });
}

// ---- the summary of an order that is not started: one line, in the row of the fold's

const pickType = async (word) => {
  await desk.page.click((want) => [...document.querySelectorAll("[data-ticket-modes] button")].find((b) => new RegExp(want, "i").test(b.getAttribute("aria-label") ?? b.textContent)), word);
  await desk.run(2);
  await desk.settled();
  await desk.frame();
};
const readyLine = () =>
  desk.page.evaluate(() => {
    const line = document.querySelector("[data-ready-line]");
    if (!line) return null;
    const row = line.closest("[data-task-line]");
    const r = row.getBoundingClientRect();
    const column = document.querySelector("[data-center-column]").getBoundingClientRect();
    const tabs = document.querySelector("[data-bottom-tabs]").getBoundingClientRect();
    const words = line.querySelector(".truncate");
    const button = line.querySelector("[data-ready-toggle]");
    const b = button.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return {
      text: line.innerText.replace(/\s+/g, " ").trim(),
      title: words.title,
      height: Math.round(r.height),
      whole: r.height > 0 && r.top >= column.top - 0.5 && r.bottom <= column.bottom + 0.5 && r.bottom <= tabs.top + 0.5 && r.left >= column.left - 0.5 && r.right <= column.right + 0.5,
      // the opener is whole inside the row and takes the click
      button: b.left >= r.left - 0.5 && b.right <= r.right + 0.5 && b.top >= r.top - 0.5 && b.bottom <= r.bottom + 0.5 && (at === button || button.contains(at)),
      fold: row.querySelector("[data-task-fold-count]")?.textContent.trim() ?? null,
      buttons: [...row.querySelectorAll("button")].map((x) => x.textContent.trim()),
    };
  });
/** The words of the line, by order type (a TWAP names its size and its time, the others the side). */
const READY_WORDS = {
  Ladder: /^READY HYPE · Scaled Ladder BUY · 10x cross · maker \+ builder [\d.]+ bps vs taker [\d.]+ bps$/i,
  TWAP: /^READY HYPE · Passive TWAP BUY \$[\d,.]+K? over \d+m · 10x cross · maker \+ builder [\d.]+ bps vs taker [\d.]+ bps → \+\$[\d.]+ on fees alone$/i,
  Breakout: /^READY HYPE · Breakout entry · 10x cross · an entry takes at the cross: taker [\d.]+ bps \+ builder [\d.]+ bps$/i,
  Iceberg: /^READY HYPE · Iceberg BUY · 10x cross · maker \+ builder [\d.]+ bps vs taker [\d.]+ bps$/i,
};
/** The least the chart keeps beside the line alone, and beside it and a finished task (1280x720 in px). */
const NEEDS_READY = { "1920x1080": [0.5, 0.45], "1440x900": [0.45, 0.4] };

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;
  test(`${at}: READY TO EXECUTE of a ladder, a TWAP, a breakout entry and an iceberg is ONE line under the task cards, in the row of the fold's line: the chart keeps its room and the column does not scroll; Details opens the card, its − folds it again, and the choice is remembered`, { skip }, async () => {
    await openClassic(size);
    const empty = await read();
    assert.equal(await readyLine(), null, "the Smart Maker has its summary in its form: no line");
    let alone = null;
    for (const [type, words] of Object.entries(READY_WORDS)) {
      await pickType(type);
      const line = await readyLine();
      assert.ok(line, `${at}, ${type}: the line is there`);
      // what does not fit the row ends in an ellipsis, and the whole of it is the tooltip
      assert.match(line.title.replace(/\s+/g, " ").trim(), new RegExp(words.source.replace("^READY ", "^"), "i"), `${at}, ${type}: ${line.title}`);
      assert.match(line.text, /^READY HYPE · /i);
      assert.deepEqual({ whole: line.whole, button: line.button, fold: line.fold, buttons: line.buttons }, { whole: true, button: true, fold: null, buttons: ["Details"] }, `${at}, ${type}`);
      assert.ok(line.height <= 30, `${at}, ${type}: one row, ${line.height} px`);
      assert.equal(await desk.count("[data-ready-card]"), 0, `${at}, ${type}: no card until it is opened`);
      assert.equal(await desk.count("[data-task-fold]"), 0, "nothing finished: no fold");
      const chart = await read();
      assert.equal(chart.column, 0, `${at}, ${type}: the centre column does not scroll`);
      assert.ok(empty.height - chart.height <= 36, `${at}, ${type}: the line costs the chart ${empty.height - chart.height} px (36 at most)`);
      alone ??= chart;
      assert.equal(chart.height, alone.height, `${at}, ${type}: the same room as beside the ladder's line`);
    }
    if (NEEDS_READY[at]) assert.ok(alone.share >= NEEDS_READY[at][0] - 1e-9, `${at}: beside the line the chart is ${(alone.share * 100).toFixed(1)} % of the window, ${NEEDS_READY[at][0] * 100} % is the least`);
    else assert.ok(alone.height >= 235, `${at}: beside the line the chart is ${alone.height} px`);

    // two finished tasks: the newest is a card, and the earlier one is counted in the SAME row as the summary
    const first = await finishedTask(11);
    const second = await finishedTask(12);
    await desk.run(2);
    await desk.settled();
    await desk.frame();
    const both = await readyLine();
    assert.deepEqual({ whole: both.whole, button: both.button, fold: both.fold, buttons: both.buttons }, { whole: true, button: true, fold: "+1 earlier finished task", buttons: ["Details", "Show", "Dismiss all"] }, `${at}: ${JSON.stringify(both)}`);
    assert.ok(both.height <= 30, `${at}: the summary and the fold are one row, ${both.height} px`);
    assert.match(both.text, /^READY HYPE · Iceberg BUY/i);
    const list = await taskList();
    assert.deepEqual(list.cards.map((card) => [card.id, card.whole]), [[second, true]], "the newest finished task is the one card");
    const beside = await read();
    assert.equal(beside.column, 0, `${at}: the centre column does not scroll`);
    if (NEEDS_READY[at]) assert.ok(beside.share >= NEEDS_READY[at][1] - 1e-9, `${at}: beside a finished task and the row the chart is ${(beside.share * 100).toFixed(1)} % of the window, ${NEEDS_READY[at][1] * 100} % is the least`);
    else assert.ok(beside.height >= 180, `${at}: beside a finished task and the row the chart is ${beside.height} px`);
    console.log(`# ${at}: chart ${alone.height} px (${(alone.share * 100).toFixed(1)} %) beside the READY line of another order type, ${beside.height} px (${(beside.share * 100).toFixed(1)} %) with two finished tasks beside it`);
    await shot(`layout-ready-line-${at}`);

    // Details: the card, whole, at the top of the box; the row keeps the fold only; the choice is stored
    await desk.page.click(() => document.querySelector("[data-ready-line] [data-ready-toggle]"));
    await desk.page.waitFor(() => document.querySelector("[data-task-list] [data-ready-card]") !== null && document.querySelector("[data-ready-line]") === null, { what: "the card" });
    await desk.settled();
    assert.equal(await desk.stored("kerf.readyCard"), "open");
    const card = await desk.page.evaluate(() => document.querySelector("[data-ready-card]").closest("section").innerText.replace(/\s+/g, " ").trim());
    assert.match(card, /^READY TO EXECUTE no task running yet − PAPER ORDER HYPE · Iceberg BUY - set the price and the sizes on the left · 10x cross FEES maker \+ builder [\d.]+ bps vs taker [\d.]+ bps PROTECT no exchange stop · CANCEL ALL \/ FLATTEN ALL stop it$/i);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-task-list]").firstElementChild.querySelector("[data-ready-card]") !== null), true, "the card is the first of the box");
    assert.equal(await desk.text("[data-task-fold-count]"), "+1 earlier finished task", "the row keeps the fold");
    if (width === 1920) await shot("layout-ready-card-1920x1080");
    // the next visit starts with the card
    await openClassic(size, { ...CANDLES, "kerf.readyCard": "open" });
    await pickType("TWAP");
    assert.equal(await desk.count("[data-ready-card]"), 1, "remembered: the card");
    assert.equal(await readyLine(), null);
    // its − folds it into the line again
    await desk.page.click(() => document.querySelector("[data-ready-card]").closest("section").querySelector("[data-ready-toggle]"));
    await desk.page.waitFor(() => document.querySelector("[data-ready-line]") !== null && document.querySelector("[data-ready-card]") === null, { what: "the line" });
    assert.equal(await desk.stored("kerf.readyCard"), "compact");
    await desk.settled();
    await desk.page.waitFor((want) => Math.round(document.querySelector("[data-chart-market]").getBoundingClientRect().height) === want, { args: [alone.height], what: "the chart back where it was beside the line" });
    // a task working: the summary is gone (the task's own card says what runs), and it is back when the task is canceled
    const working = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 13, offset_ticks: 20 })).id;
    await desk.run(4);
    await desk.page.waitFor(() => document.querySelector("[data-ready-line]") === null && document.querySelector("[data-chase-card]") !== null, { what: "the working card instead of the line" });
    await desk.post("/api/chase/cancel", { id: working });
    await desk.run(4);
    await desk.page.waitFor(() => document.querySelector("[data-ready-line]") !== null, { what: "the line again" });
    // back on the Smart Maker: no line
    await pickType("Maker");
    assert.equal(await readyLine(), null);
    assert.deepEqual(errors(), []);
  });
}

test("beside a working task every finished one is behind the line: the working card is whole, the line says how many, Show lists them under it newest first, and when the task ends it is the newest of them", { skip }, async () => {
  await openClassic([1920, 1080]);
  const first = await finishedTask(11);
  const second = await finishedTask(12);
  // a Smart Maker twenty ticks behind the touch (the furthest the desk takes): it rests, working
  const working = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 13, offset_ticks: 20 })).id;
  await desk.run(4);
  await desk.settled();
  let list = await taskList();
  assert.deepEqual(list.cards.map((card) => card.id), [working], "the working task is the one card");
  assert.ok(list.cards[0].whole && !list.scrolls, `it is whole and its box does not scroll (${JSON.stringify(list)})`);
  assert.deepEqual({ state: list.fold.state, text: list.fold.text, buttons: list.fold.buttons, whole: list.fold.whole }, { state: "closed", text: "2 finished tasks", buttons: ["Show", "Dismiss all"], whole: true });
  const chart = await read();
  assert.ok(chart.share >= 0.45, `the chart keeps ${(chart.share * 100).toFixed(1)} % of the window (${chart.height} px)`);
  assert.equal(chart.column, 0, "the centre column does not scroll");
  await shot("layout-tasks-working-1920x1080");
  // Show: the finished ones under the working one, newest first
  await foldButton("Show");
  await desk.page.waitFor(() => document.querySelectorAll("[data-task-list] [data-chase-card]").length === 3, { what: "the three cards" });
  await desk.settled();
  await desk.frame();
  list = await taskList();
  assert.deepEqual(list.cards.map((card) => card.id), [working, second, first]);
  assert.deepEqual({ state: list.fold.state, text: list.fold.text, buttons: list.fold.buttons }, { state: "open", text: "2 finished tasks listed", buttons: ["Hide", "Dismiss all"] });
  assert.ok(list.cards.every((card) => card.whole), `all three are whole (${JSON.stringify(list)})`);
  // the task ends (canceled): it is the newest finished one, and the list stays open
  await desk.post("/api/chase/cancel", { id: working });
  await desk.run(6);
  await desk.settled();
  await desk.frame();
  list = await taskList();
  assert.deepEqual(list.cards.map((card) => card.id), [working, second, first]);
  assert.equal(list.fold.text, "3 finished tasks listed");
  // Hide: the newest is the card, the two earlier ones are behind the line
  await desk.dismissToasts();
  await foldButton("Hide");
  await desk.page.waitFor(() => document.querySelectorAll("[data-task-list] [data-chase-card]").length === 1, { what: "the list folded" });
  await desk.settled();
  list = await taskList();
  assert.deepEqual({ ids: list.cards.map((card) => card.id), fold: list.fold.text, state: list.fold.state }, { ids: [working], fold: "+2 earlier finished tasks", state: "closed" });
  assert.ok(first < second && second < working);
  assert.deepEqual(errors(), []);
});

// ---- 3. the Shield chip is always in view

/** Every optional section of the Smart Maker ticket open: the folds, the plan, the exchange stop, the toxicity guard. */
async function openEverything() {
  await desk.page.evaluate(() => {
    const ticket = document.querySelector("[data-ticket]");
    for (let round = 0; round < 3; round += 1) {
      ticket.querySelectorAll('button[aria-expanded="false"]').forEach((b) => b.click());
      ticket.querySelectorAll('[role="switch"][aria-checked="false"]').forEach((b) => b.click());
    }
    [...ticket.querySelectorAll("button")].find((b) => /^plan/i.test(b.textContent.trim()))?.click();
  });
  await desk.frame();
}

const chipFacts = () =>
  desk.page.evaluate(() => {
    const chip = document.querySelector("[data-ticket-header] [data-shield-chip]");
    const ticket = document.querySelector("[data-ticket]");
    const form = document.querySelector("[data-ticket-form]");
    const c = chip.getBoundingClientRect();
    const t = ticket.getBoundingClientRect();
    const at = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    return {
      text: chip.textContent.trim(),
      inWindow: c.left >= 0 && c.top >= 0 && c.right <= innerWidth && c.bottom <= innerHeight,
      inPanel: c.left >= t.left - 0.5 && c.right <= t.right + 0.5 && c.top >= t.top - 0.5 && c.bottom <= t.bottom + 0.5,
      onTop: at === chip || chip.contains(at),
      scrolled: form ? form.scrollTop : null,
      scrollRoom: form ? form.scrollHeight - form.clientHeight : null,
      box: [Math.round(c.left), Math.round(c.top), Math.round(c.width), Math.round(c.height)],
    };
  });

const OPEN_FOLDS = { "kerf.open.maker-advanced": "1", "kerf.open.toxicity": "1" };

async function scrollTicketToTheEnd() {
  await desk.page.evaluate(() => {
    const form = document.querySelector("[data-ticket-form]");
    form.scrollTop = form.scrollHeight;
    // a panel that scrolls as a whole (the stacked one) is scrolled to the foot of its ticket too
    let node = form.parentElement;
    while (node && node !== document.body) {
      if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) node.scrollTop = 0;
      node = node.parentElement;
    }
  });
  await desk.frame();
}

test("classic page, 1280x720: the Shield chip is whole in the order entry's header with every optional section open and the form scrolled to its very bottom", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, prefs: OPEN_FOLDS, labs: false });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null, { what: "the ticket" });
  await GOT_IT();
  await openEverything();
  const before = await chipFacts();
  await scrollTicketToTheEnd();
  const end = await chipFacts();
  assert.ok(end.scrollRoom > 100, `the form is long enough to scroll (${end.scrollRoom} px of room)`);
  assert.ok(end.scrolled > 0, "and it is scrolled");
  assert.match(end.text, /^Shield /);
  assert.ok(end.inWindow && end.inPanel && end.onTop, `the chip stays whole in the panel and the window: ${JSON.stringify(end)}`);
  assert.deepEqual(end.box, before.box, "and it did not move with the form");
  await shot("layout-shield-classic-1280x720");
  assert.deepEqual(errors(), []);
});

test("the stacked panel of a workspace, 1280x720, and in a short one: the Shield chip is whole with every optional section open and the form scrolled to its very bottom", { skip }, async () => {
  for (const [width, height] of [[1280, 720], [1280, 600]]) {
    await desk.open({ width, height, prefs: { ...OPEN_FOLDS, "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("clean", viewportClass(height))), name: null } } }) }, workspace: true, labs: false });
    await desk.page.waitFor(() => document.getElementById("maker-start") !== null, { what: "the ticket" });
    await GOT_IT();
    await openEverything();
    // a task under the ticket: the panel holds the ticket and the list
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 200, offset_ticks: 8 });
    await desk.run(4);
    await scrollTicketToTheEnd();
    const end = await chipFacts();
    assert.ok(end.scrollRoom > 0 && end.scrolled > 0, `${width}x${height}: the form scrolls and is scrolled (${JSON.stringify(end)})`);
    assert.ok(end.inWindow && end.inPanel && end.onTop, `${width}x${height}: the chip stays whole in the panel and the window: ${JSON.stringify(end)}`);
    await shot(`layout-shield-stack-${width}x${height}`);
  }
  assert.deepEqual(errors(), []);
});

test("a pop-out window of the order entry: the Shield chip is whole with every optional section open and the form scrolled to its very bottom", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, prefs: OPEN_FOLDS, labs: false });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=order`);
  await desk.page.waitFor(() => document.querySelector("[data-ticket-header] [data-shield-chip]") !== null && document.getElementById("maker-start") !== null, { what: "the order entry in a pop-out window" });
  await GOT_IT();
  await openEverything();
  await scrollTicketToTheEnd();
  const end = await chipFacts();
  assert.ok(end.scrollRoom > 0 && end.scrolled > 0, `the form scrolls and is scrolled (${JSON.stringify(end)})`);
  assert.ok(end.inWindow && end.inPanel && end.onTop, `the chip stays whole in the panel and the window: ${JSON.stringify(end)}`);
  await shot("layout-shield-popout-1280x720");
  assert.deepEqual(errors(), []);
});

// ---- an R:R box on the chart still gets the room it asks for

test("1280x720, an R:R box on the chart: the card keeps RR_BOX_MIN_PX of candles for its ENTRY, STOP and EXECUTE (the centre column scrolls for it, as it always did); without one the chart is the room", { skip }, async () => {
  await openClassic([1280, 720]);
  const plain = await read();
  assert.equal(plain.column, 0, "no scroll without a box");
  // the box is a drawing of the chart (a long, at the market), kept in this browser's storage as every drawing is: the next visit draws it (not selected)
  const box = newDrawing("long", { t: Date.now() - 600_000, px: 64.1 }, { t: Date.now(), px: 63.5 }, "rr1", { rr: { targets: [{ px: 65.2, share: 100 }], risk: { mode: "usd", value: 50 } } });
  await openClassic([1280, 720], { ...CANDLES, [drawingsKey("HYPE")]: formatDrawings([box]) });
  await desk.page.waitFor(() => document.querySelector("[data-classic-chart]")?.style.minHeight !== "228px", { what: "the card asking for the box's room", timeout: 5000 });
  await desk.settled();
  const boxed = await desk.page.evaluate(() => {
    const pane = document.querySelector("[data-chart-pane-size]");
    const [w, h] = (pane?.dataset.chartPaneSize ?? "0x0").split("x").map(Number);
    const column = document.querySelector("[data-center-column]");
    return { pane: h, wide: w, column: column.scrollHeight - column.clientHeight, minHeight: document.querySelector("[data-classic-chart]").style.minHeight };
  });
  assert.ok(boxed.pane >= 300, `the candles have ${boxed.pane} px with a box on the chart (${plain.height} px without)`);
  assert.ok(boxed.column > 0, `the column scrolls for it (${boxed.column} px)`);
  assert.equal(boxed.minHeight, `${RR_BOX_MIN_PX + 100}px`);
  assert.deepEqual(errors(), []);
});
