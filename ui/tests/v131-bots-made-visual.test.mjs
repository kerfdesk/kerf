// What the bots' closed trades made, on Orders in flight (owner 23.12), in a real browser on the desk's simulated core (`?bots=1`,
// `&flow=N`: N events a second on the bot of SOL, three fills of four closing something):
//  - a fill that closed something lands as "+$3.96" beside the book (a loss with a minus), the head's "made while you watch" counts
//    with each label and equals their sum, a label lives ten seconds, and the figure starts from zero on another market;
//  - on a market with a bot in LIVE the head is real money, on one without it says "simulated";
//  - at 90 fills a minute no side shows more than four labels, and all that moves on the stage is transform and opacity;
//  - the book has the levels its panel has room for: the mid and the tape are on screen and nothing scrolls;
//  - with the sums hidden (Share mode) no dollar and no digit of them; with Motion off no label flies and the figure changes at once.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots-made");
});

after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openFlight(query, size = [1440, 900], more = {}) {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query, ...more });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.page.click(() => document.querySelector("[data-bots-view='flight']").closest("[role=tab]"));
  await desk.page.waitFor(() => document.querySelectorAll("[data-flight-row]").length > 0, { what: "the book of Orders in flight" });
}

const market = () => desk.page.evaluate(() => document.querySelector("[data-orders-in-flight] [role=radio][aria-checked=true]")?.innerText ?? "");

async function choose(coin) {
  if ((await market()) !== coin) {
    await desk.page.click((c) => [...document.querySelectorAll("[data-orders-in-flight] [role=radio]")].find((el) => el.innerText === c), coin);
    await desk.page.waitFor((c) => document.querySelector("[data-orders-in-flight] [role=radio][aria-checked=true]")?.innerText === c && document.querySelectorAll("[data-flight-row]").length > 0, { what: `the book of ${coin}`, args: [coin] });
  }
  // every label from here on is written down as it lands
  await desk.page.evaluate(() => {
    window.__made = [];
    window.__madeWatch?.disconnect();
    window.__madeWatch = new MutationObserver((list) => {
      for (const m of list)
        for (const n of m.addedNodes)
          if (n instanceof HTMLElement && n.dataset.flightMade) window.__made.push({ side: n.dataset.flightMade, v: Number(n.dataset.madeValue), text: n.innerText, at: performance.now() });
    });
    window.__madeStage = document.querySelector("[data-flight-stage]");
    window.__madeWatch.observe(window.__madeStage, { childList: true });
  });
}

/** waits for `n` labels to land; when they do not, says what the view shows instead */
async function landedAtLeast(n, what) {
  try {
    await desk.page.waitFor((count) => window.__made.length >= count, { what, timeout: 120_000, args: [n] });
  } catch (error) {
    const shows = await desk.page.evaluate(() => ({
      market: document.querySelector("[data-orders-in-flight] [role=radio][aria-checked=true]")?.innerText ?? null,
      markets: [...document.querySelectorAll("[data-orders-in-flight] [role=radio]")].map((el) => el.innerText),
      sameStage: window.__madeStage === document.querySelector("[data-flight-stage]"),
      landed: window.__made.length,
      labels: document.querySelectorAll("[data-flight-made]").length,
      head: document.querySelector("[data-flight-made-head]")?.innerText.replace(/\s+/g, " ") ?? null,
      rows: document.querySelectorAll("[data-flight-row]").length,
      tape: document.querySelector("[data-flight-tape]")?.innerText.replace(/\s+/g, " ").slice(0, 200) ?? null,
      hidden: document.hidden,
      fills: window.__KERF_SANDBOX__?.requests?.filter((r) => r.path === "/api/bots/state").length ?? null,
    }));
    throw new Error(`${error.message}: ${JSON.stringify(shows)}`);
  }
}

const head = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-flight-made-head]");
    const figure = document.querySelector("[data-flight-made-total]");
    return { kind: box.dataset.flightMadeHead, words: box.innerText.replace(/\s+/g, " ").trim(), text: figure.innerText, shown: Number(figure.dataset.madeShown) };
  });

const landed = () => desk.page.evaluate(() => window.__made);

/** the labels on the stage now: each side's, with what the stack holds them at */
const stack = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-flight-made]")].map((el) => ({ side: el.dataset.flightMade, opacity: el.style.opacity, text: el.innerText })),
  );

test("a fill that closed something lands as what it made, the head counts with each label and equals their sum, and another market starts from zero", { skip, timeout: 240_000 }, async () => {
  await openFlight("&bots=1&flow=1", [1440, 900], { frozen: false });
  await choose("SOL");
  const before = await head();
  assert.equal(before.kind, "simulated", "no bot trades real money on SOL");
  assert.match(before.words, /^before entry fees \$0\.00 made while you watch · simulated$/);
  await landedAtLeast(3, "three closing fills landed");
  // the figure counts up for half a second after a label lands
  await sleep(900);
  const labels = await landed();
  for (const l of labels) {
    assert.match(l.text, /^[+−]\$\d[\d,]*\.\d\d$/, JSON.stringify(l));
    assert.equal(l.text.startsWith("−"), l.v < -0.005, `a loss has the minus, a gain the plus: ${JSON.stringify(l)}`);
  }
  const after = await head();
  const sum = labels.reduce((s, l) => s + l.v, 0);
  // a label may have landed between the two looks: the figure is never less than the labels read first, nor more than those read after
  const later = (await landed()).reduce((s, l) => s + l.v, 0);
  assert.ok(Math.abs(after.shown - sum) < 0.011 || Math.abs(after.shown - later) < 0.011, `the head shows ${after.shown}, the labels made ${sum} (${later})`);
  assert.match(after.text, /^(?:[+−]\$\d[\d,]*\.\d\d|\$0\.00)$/);
  // a label lives ten seconds: none on the stage is older than that, with a second for its way out
  await sleep(11_500);
  const old = await desk.page.evaluate(() => {
    const now = performance.now();
    const shown = [...document.querySelectorAll("[data-flight-made]")].filter((el) => el.style.opacity !== "0").length;
    const young = window.__made.filter((l) => now - l.at <= 11_000).length;
    return { shown, young };
  });
  assert.ok(old.shown <= old.young, `labels older than ten seconds are gone: ${JSON.stringify(old)}`);

  // another market: from zero, and nothing of SOL stays on the stage; ETH has a bot in LIVE, so its figure is real money
  await choose("ETH");
  const eth = await head();
  assert.equal(eth.kind, "real");
  assert.match(eth.words, /^before entry fees \$0\.00 made while you watch$/);
  assert.deepEqual(await stack(), [], "no label of the market before");
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("at 90 fills a minute: no side shows more than four labels, and only transform and opacity move on the stage", { skip, timeout: 240_000 }, async (t) => {
  await openFlight("&bots=1&flow=5", [1440, 900], { frozen: false });
  await choose("SOL");
  await landedAtLeast(4, "closing fills landed");
  const seen = await desk.page.evaluate(async () => {
    const stage = document.querySelector("[data-flight-stage]");
    const worst = { L: 0, R: 0 };
    const moved = new Set();
    let frames = 0;
    const gaps = [];
    let last = performance.now();
    let on = true;
    const tick = (now) => {
      frames += 1;
      gaps.push(now - last);
      last = now;
      if (on) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    for (let i = 0; i < 75; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      for (const side of ["L", "R"]) worst[side] = Math.max(worst[side], [...stage.querySelectorAll(`[data-flight-made="${side}"]`)].filter((el) => el.style.opacity !== "0").length);
      for (const a of stage.getAnimations({ subtree: true })) {
        if (a.transitionProperty) moved.add(a.transitionProperty);
        else for (const frame of a.effect?.getKeyframes?.() ?? []) for (const key of Object.keys(frame)) if (!["offset", "easing", "composite", "computedOffset"].includes(key)) moved.add(key);
      }
    }
    on = false;
    gaps.sort((a, b) => a - b);
    return { worst, moved: [...moved].sort(), frames, median: gaps[Math.floor(gaps.length / 2)], p95: gaps[Math.floor(gaps.length * 0.95)], labels: window.__made.length };
  });
  t.diagnostic(`15 s at flow=5: ${seen.labels} labels, ${seen.frames} frames, a frame every ${seen.median.toFixed(1)} ms (95 %: ${seen.p95.toFixed(1)} ms)`);
  assert.ok(seen.worst.L <= 4 && seen.worst.R <= 4, `four labels a side at most: ${JSON.stringify(seen.worst)}`);
  assert.ok(seen.worst.L + seen.worst.R >= 2, `the labels were there to be counted: ${JSON.stringify(seen)}`);
  assert.deepEqual(seen.moved.filter((p) => p !== "transform" && p !== "opacity"), [], `only transform and opacity animate: ${seen.moved}`);
  // the page kept drawing: a screen that could not keep up would show far fewer frames than a quarter of 60 a second
  assert.ok(seen.frames >= 15 * 15, `${seen.frames} frames in 15 s`);
  const now = await head();
  assert.notEqual(now.shown, 0, "the head counted");
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("the book has the levels its panel has room for: the mid and the tape are on screen, the ladder is whole, and nothing scrolls", { skip, timeout: 240_000 }, async () => {
  for (const size of [[1280, 720], [1366, 768], [1440, 900], [1920, 1080], [855, 893]]) {
    await openFlight("&bots=1", size);
    await desk.frame();
    const g = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const room = document.querySelector("[data-bots-flight]");
      const stage = box(document.querySelector("[data-flight-stage]"));
      const ladder = box(document.querySelector("[data-flight-book]"));
      const mid = box(document.querySelector("[data-flight-mid]"));
      const tape = box(document.querySelector("[data-flight-tape]"));
      const rows = [...document.querySelectorAll("[data-flight-row]")].map((el) => box(el));
      return {
        scroll: room.scrollHeight - room.clientHeight,
        across: room.scrollWidth - room.clientWidth,
        room: [Math.round(box(room).top), Math.round(box(room).bottom)],
        stage: [Math.round(stage.top), Math.round(stage.bottom)],
        ladder: [Math.round(ladder.top), Math.round(ladder.bottom)],
        mid: Math.round(mid.top),
        tape: [Math.round(tape.top), Math.round(tape.bottom)],
        rows: rows.length,
        rowsInside: rows.every((r) => r.top >= stage.top - 0.5 && r.bottom <= stage.bottom + 0.5),
        boxes: [...document.querySelectorAll("[data-flight-stage] > .absolute.h-9")].every((el) => box(el).bottom <= stage.bottom + 0.5 && box(el).top >= stage.top),
      };
    });
    const at = size.join("x");
    assert.ok(g.scroll <= 0, `${at}: the view does not scroll in its panel: ${JSON.stringify(g)}`);
    assert.ok(g.rows >= 3 && g.rows % 2 === 1, `${at}: asks, and one bid fewer: ${JSON.stringify(g)}`);
    assert.ok(g.rowsInside, `${at}: every level of the book is inside the stage: ${JSON.stringify(g)}`);
    assert.ok(g.mid > g.stage[0] && g.mid < g.stage[1] && g.mid < g.room[1], `${at}: the mid is on screen: ${JSON.stringify(g)}`);
    assert.ok(g.tape[1] <= g.room[1] + 1, `${at}: the tape is on screen: ${JSON.stringify(g)}`);
    assert.ok(g.boxes, `${at}: the bots' boxes are inside the stage: ${JSON.stringify(g)}`);
    assert.ok(g.across <= 0, `${at}: the view is no wider than its panel: ${JSON.stringify(g)}`);
    // at 855 px the desk's own head is wider than the window on this branch (the gear and the menu stand past its edge, on every tab of
    // Bots): that is not this view's, and the whole page is probed from 1280 px up
    if (size[0] >= 1280) await desk.probe(`orders in flight at ${at}`, "[data-bots-page]");
  }
});

test("a narrow stage has no bots' cards, a wide one has them, and at every width no tag of an order lies on a card, on a price or past the stage", { skip, timeout: 240_000 }, async () => {
  // LEDGER 35: at 358 to 420 px the cards reached under the prices of the book and the tags lay over them. These windows make a stage
  // of 344, 404, 499, 744 and 900 px and more (in a window under 560 px the panel is narrower than its own tabs)
  let tagged = 0;
  for (const size of [[700, 800], [760, 800], [855, 800], [1100, 800], [1440, 900]]) {
    await openFlight("&bots=1", size);
    await desk.frame();
    const g = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const over = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      const stage = box(document.querySelector("[data-flight-stage]"));
      const cards = [...document.querySelectorAll("[data-flight-card]")].map(box);
      const tags = [...document.querySelectorAll("[data-flight-tag]")].map(box);
      const prices = [...document.querySelectorAll("[data-flight-row] > span")].map(box);
      const book = box(document.querySelector("[data-flight-book]"));
      return {
        stage: Math.round(stage.width),
        cards: cards.length,
        tags: tags.length,
        cardOnBook: cards.filter((c) => over(c, book)).length,
        tagOnCard: tags.filter((t) => cards.some((c) => over(t, c))).length,
        tagOnPrice: tags.filter((t) => prices.some((p) => over(t, p))).length,
        tagOut: tags.filter((t) => t.left < stage.left - 0.5 || t.right > stage.right + 0.5).length,
      };
    });
    const at = `${size.join("x")}: ${JSON.stringify(g)}`;
    assert.equal(g.cards > 0, g.stage >= 747, `the cards are there from 747 px of the stage on: ${at}`);
    assert.equal(g.cardOnBook, 0, `no card under the book: ${at}`);
    assert.equal(g.tagOnCard, 0, `no tag on a card: ${at}`);
    assert.equal(g.tagOnPrice, 0, `no tag on a price: ${at}`);
    assert.equal(g.tagOut, 0, `no tag past the stage: ${at}`);
    tagged += g.tags;
  }
  assert.ok(tagged > 0, "the orders of the bots were on the book at some width");
});

test("the head of Orders in flight is one line: nothing about limits while none stopped an order, the mid and spread leave first, and a low window keeps two rows of the list", { skip, timeout: 240_000 }, async () => {
  // owner 23.12: at 1440 and 1280 "0 stopped by limits, last min" fell into a second line of the head and the book had three prices in
  // place of five; at 1280x720 half a row of the list was left over the view
  for (const [size, want] of [
    [[1440, 900], { mid: "shown", tiles: true }],
    [[1280, 720], { mid: "shown", tiles: false }],
    [[1200, 720], { mid: "left out", tiles: false }],
  ]) {
    await openFlight("&bots=1&flow=5", size, { frozen: false });
    await choose("SOL");
    await sleep(1_500);
    const g = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const head = document.querySelector("[data-flight-head]");
      const list = box(document.querySelector("[data-bots-list]"));
      const columns = box(document.querySelector("[data-bots-columns]"));
      const rows = [...document.querySelectorAll("[data-bot-row]")].map((el) => box(el));
      return {
        head: Math.round(box(head).height),
        words: head.innerText.replace(/\s+/g, " "),
        mid: document.querySelector("[data-flight-head-mid]").dataset.flightHeadMid,
        levels: document.querySelectorAll("[data-flight-row]").length,
        whole: rows.filter((r) => r.top >= columns.bottom - 0.5 && r.bottom <= list.bottom + 0.5).length,
        tiles: box(document.querySelector("[data-gate-tiles]")).height > 0,
      };
    });
    const at = size.join("x");
    assert.ok(g.head <= 60, `${at}: the head is one line: ${JSON.stringify(g)}`);
    assert.doesNotMatch(g.words, /stopped by limits/, `${at}: no limit stopped an order, and nothing is said of it`);
    assert.equal(g.mid, want.mid, `${at}: the mid and spread: ${JSON.stringify(g)}`);
    assert.ok(g.levels >= 5, `${at}: five prices of the book and more: ${JSON.stringify(g)}`);
    // under 1280 px the list's own head takes a second line: the two rows are asked for where the owner looked
    if (size[0] >= 1280) assert.ok(g.whole >= 2, `${at}: two whole rows of the list: ${JSON.stringify(g)}`);
    assert.equal(g.tiles, want.tiles, `${at}: the day's figures give way on a low window only: ${JSON.stringify(g)}`);
    if (size[0] >= 1280) await desk.probe(`the head of orders in flight at ${at}`, "[data-bots-page]");
  }
});

test("with the sums hidden (Share mode) a label and the head say the direction alone: no dollar and no digit of what was made", { skip, timeout: 240_000 }, async () => {
  await openFlight("&bots=1&flow=5&share=1", [1440, 900], { frozen: false });
  await choose("SOL");
  await landedAtLeast(3, "closing fills landed");
  await sleep(300);
  const labels = await landed();
  for (const l of labels) assert.match(l.text, /^(?:\+gain|−loss)$/, JSON.stringify(l));
  const now = await head();
  assert.match(now.text, /^(?:even|gain|loss)$/);
  assert.doesNotMatch(now.words, /[$\d]/, now.words);
  assert.deepEqual(desk.page.errors, [], "no console error");
});

const REDUCED = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { setup: { v: 1, tab: "account", level: "basic", welcomed: true }, motion: { v: 1, reduce: true } } }) };

test("with Motion off no label flies, and the head's figure changes at once with each closing fill", { skip, timeout: 240_000 }, async () => {
  await openFlight("&bots=1&flow=5", [1440, 900], { frozen: false, prefs: REDUCED });
  await choose("SOL");
  await desk.page.waitFor(() => Number(document.querySelector("[data-flight-made-total]").dataset.madeShown) !== 0, { what: "the head counted a closing fill", timeout: 120_000 });
  const first = await head();
  await sleep(6_000);
  const later = await head();
  assert.notEqual(later.shown, first.shown, "it goes on counting");
  assert.deepEqual(await landed(), [], "no label was put on the stage");
  const moving = await desk.page.evaluate(() => document.querySelector("[data-flight-stage]").getAnimations({ subtree: true }).filter((a) => a.playState === "running").length);
  assert.equal(moving, 0, "nothing on the stage moves");
  assert.deepEqual(desk.page.errors, [], "no console error");
});
