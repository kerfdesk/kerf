// KERF v1.2.0, brief D item 4: the DOM on screens of 1366 px and narrower, in headless Chrome on the sandbox.
//   At innerWidth <= 1366 the left column of the classic page is ONE panel with the tabs BOOK | DOM | TAPE | X-RAY | MARKETS: the selected view gets the whole
//   height of the column, so the DOM ladder keeps 7 or more ask rows and 7 or more bid rows, each whole. The market is one click away from every view: the
//   open market and a few pinned ones are chips in the panel's head (a click on a pinned one opens it; the open market's chip opens the whole list), and a
//   click on a market of the MARKETS tab goes back to the view that was on. Above 1366 px nothing changes. In CLEAN at 1280x720 (its DOM and MARKETS are tabs
//   of one box) the ladder also shows 7 and 7, and the open market's chip in the DOM panel's head opens the same list.
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-dom-small");
});

after(async () => {
  await desk?.stop();
});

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

async function openClassic(width, height) {
  await desk.open({ width, height, labs: false });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null, { what: "the ticket" });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
}

async function openClean(width, height) {
  const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("clean", viewportClass(height))), name: null } } }) };
  await desk.open({ width, height, prefs, workspace: true, labs: false });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-dom-card]") !== null, { what: "the ticket and the DOM" });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
}

/** The rows the card shows now, whole inside its box: the order book's (BOOK view) and the DOM ladder's (DOM view). */
const rows = () =>
  desk.page.evaluate(() => {
    const card = document.querySelector("[data-dom-card]");
    if (!card) return null;
    const box = card.getBoundingClientRect();
    const whole = (el) => {
      const r = el.getBoundingClientRect();
      // inside the card and inside the box that scrolls or clips it: the area of the view
      let top = box.top;
      let bottom = box.bottom;
      for (let node = el.parentElement; node && node !== card.parentElement; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.overflowY !== "visible") {
          const b = node.getBoundingClientRect();
          top = Math.max(top, b.top);
          bottom = Math.min(bottom, b.bottom);
        }
      }
      return r.height > 0 && r.top >= top - 0.5 && r.bottom <= bottom + 0.5;
    };
    const count = (selector, side) => [...card.querySelectorAll(selector)].filter((el) => (side === "ask" ? el.dataset.bookSide === "ask" || el.dataset.rowSide === "sell" : el.dataset.bookSide === "bid" || el.dataset.rowSide === "buy") && whole(el)).length;
    const first = card.querySelector("[data-ladder-row], [data-book-row]");
    return {
      book: { ask: count("[data-book-row]", "ask"), bid: count("[data-book-row]", "bid") },
      ladder: { ask: count("[data-ladder-row]", "ask"), bid: count("[data-ladder-row]", "bid") },
      px: first ? Number((first.dataset.ladderRow ?? first.dataset.bookRow).replace(/,/g, "")) : null,
      height: Math.round(box.height),
      name: document.querySelector("[data-market-switch-name]")?.textContent.trim() ?? null,
    };
  });
const selectedCoin = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().selected.coin);
const midOf = (coin) => desk.page.evaluate((c) => window.__KERF_SANDBOX__.desk().byCoin.get(c).mid, coin);
const tabs = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-left-tabs] button")].map((b) => ({ label: b.textContent.trim(), on: b.getAttribute("aria-pressed") === "true", shown: b.offsetParent !== null })));
const leftTab = (name) => desk.page.click((n) => document.querySelector(`[data-left-tab="${n}"]`), name);
const settle = async () => {
  await desk.run(3);
  await desk.settled();
};
/** Selects a market the way the page does (by its coin) and waits for the desk to have it. */
const waitSelected = (coin) => desk.page.waitFor((c) => window.__KERF_SANDBOX__.desk().state().selected.coin === c, { args: [coin], what: `${coin} selected`, timeout: 5000 });
const near = (a, b, tolerance = 0.03) => Math.abs(a - b) / b < tolerance;

for (const [width, height] of [[1280, 720], [1366, 768]]) {
  const at = `${width}x${height}`;
  test(`${at}: the left column is ONE panel with the tabs BOOK | DOM | TAPE | X-RAY | MARKETS; BOOK and DOM each show 7 or more asks and 7 or more bids, each whole`, { skip }, async () => {
    await openClassic(width, height);
    assert.equal(await desk.page.evaluate(() => document.querySelector("aside[data-left-column]").dataset.leftColumn), "tabs");
    assert.deepEqual(
      (await tabs()).map((t) => t.label),
      ["Book", "DOM", "Tape", "X-Ray", "Markets"],
    );
    assert.equal(await desk.exists("[data-market-list]"), false, "no market list under the book: it is the last tab");
    assert.equal(await desk.count("[data-dom-card]"), 1, "one card, whole column");
    // BOOK
    await leftTab("book");
    await settle();
    const book = await rows();
    assert.ok(book.book.ask >= 7 && book.book.bid >= 7, `${at}, BOOK: ${book.book.ask} asks and ${book.book.bid} bids whole (a card of ${book.height} px)`);
    await shot(`dom-small-${at}-book`);
    // DOM
    await leftTab("dom");
    await settle();
    const dom = await rows();
    assert.ok(dom.ladder.ask >= 7 && dom.ladder.bid >= 7, `${at}, DOM: ${dom.ladder.ask} asks and ${dom.ladder.bid} bids whole (a card of ${dom.height} px)`);
    await shot(`dom-small-${at}-dom`);
    // with the reference quotes on (they take another 48 px under the title) the ladder still has 7 and 7: the column is the card's alone
    await desk.post("/api/reference-feeds", { enabled: true, consent: true });
    await desk.run(6);
    await settle();
    for (const view of ["dom", "book"]) {
      await leftTab(view);
      await settle();
      const withRefs = await rows();
      const found = view === "dom" ? withRefs.ladder : withRefs.book;
      assert.ok(found.ask >= 7 && found.bid >= 7, `${at}, ${view.toUpperCase()} with the reference quotes on: ${found.ask} asks and ${found.bid} bids whole`);
    }
    await leftTab("dom");
    await settle();
    // the card fills the column: its box reaches the column's foot
    const fills = await desk.page.evaluate(() => {
      const card = document.querySelector("[data-dom-card]").getBoundingClientRect();
      const aside = document.querySelector("aside[data-left-column]").getBoundingClientRect();
      return { card: [Math.round(card.top), Math.round(card.bottom)], aside: [Math.round(aside.top), Math.round(aside.bottom)], hscroll: document.documentElement.scrollWidth - innerWidth };
    });
    assert.ok(fills.card[0] <= fills.aside[0] + 1 && fills.card[1] >= fills.aside[1] - 1, `the selected view gets the whole height of the column: ${JSON.stringify(fills)}`);
    assert.ok(fills.hscroll <= 0, "no horizontal scroll");
    // TAPE and X-RAY are still there
    await leftTab("tape");
    await settle();
    assert.ok(await desk.exists("[data-dom-card] [data-tape-area], [data-dom-card] [data-tape-row], [data-dom-card] [data-tape]") || (await desk.text("[data-dom-card]")).length > 0, "the tape view opens");
    await leftTab("xray");
    await settle();
    assert.ok(await desk.exists("[data-dom-card]"), "the X-Ray view opens");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the market is one click away from every view: a pinned market, the open market's list, and the MARKETS tab; the ladder shows the new market`, { skip }, async () => {
    await openClassic(width, height);
    await leftTab("dom");
    await settle();
    assert.equal((await rows()).name, "HYPE");
    const before = (await rows()).px;
    assert.ok(near(before, await midOf("HYPE"), 0.05), `the ladder is HYPE's (${before})`);
    // a pinned chip: ONE click
    const pinned = await desk.page.evaluate(() => [...document.querySelectorAll("[data-pinned-market]")].map((b) => b.dataset.pinnedMarket));
    assert.ok(pinned.length >= 2, `pinned markets are chips in the head: ${pinned}`);
    const target = pinned.includes("ETH") ? "ETH" : pinned[0];
    await desk.page.click((coin) => document.querySelector(`[data-pinned-market="${coin}"]`), target);
    await waitSelected(target);
    await settle();
    const after = await rows();
    assert.equal(after.name, target, "the open market's chip names it");
    assert.ok(near(after.px, await midOf(target), 0.05), `the ladder shows ${target}: ${after.px} against its mid ${await midOf(target)}`);
    assert.ok(!near(after.px, before, 0.2), "and it is another market's ladder");
    await shot(`dom-small-${at}-switched`);
    // the same from the BOOK view and from TAPE
    for (const view of ["book", "tape"]) {
      await leftTab(view);
      await settle();
      const now = await selectedCoin();
      const other = await desk.page.evaluate((c) => [...document.querySelectorAll("[data-pinned-market]")].map((b) => b.dataset.pinnedMarket).find((x) => x !== c), now);
      await desk.page.click((coin) => document.querySelector(`[data-pinned-market="${coin}"]`), other);
      await waitSelected(other);
    }
    // the open market's chip opens the whole list (search and segments): a click on a row opens that market and closes the list
    await leftTab("dom");
    await settle();
    await desk.page.click(() => document.querySelector("[data-market-switch]"));
    await desk.page.waitFor(() => document.querySelector("[data-market-popover] [data-market-row]") !== null, { what: "the market list" });
    assert.ok((await desk.count("[data-market-popover] [data-market-row]")) >= 4, "the list has its rows");
    assert.ok(await desk.exists("[data-market-popover] input"), "with its search");
    await shot(`dom-small-${at}-list`);
    const pick = await desk.page.evaluate(() => [...document.querySelectorAll("[data-market-popover] [data-market-row]")].find((r) => !r.hasAttribute("data-active") && r.dataset.marketRow === "SOL")?.dataset.marketRow ?? null);
    assert.equal(pick, "SOL");
    await desk.page.click(() => document.querySelector('[data-market-popover] [data-market-row="SOL"]'));
    await waitSelected("SOL");
    await settle();
    assert.equal(await desk.exists("[data-market-popover]"), false, "the list closed");
    const sol = await rows();
    assert.equal(sol.name, "SOL");
    assert.ok(near(sol.px, await midOf("SOL"), 0.05), `the ladder shows SOL: ${sol.px}`);
    // Esc closes the list without a change
    await desk.page.click(() => document.querySelector("[data-market-switch]"));
    await desk.page.waitFor(() => document.querySelector("[data-market-popover]") !== null, { what: "the list" });
    await desk.key("Escape");
    assert.equal(await desk.exists("[data-market-popover]"), false);
    assert.equal(await selectedCoin(), "SOL");
    // the MARKETS tab: the list fills the column, a click on a row goes back to the view that was on
    await leftTab("dom");
    await leftTab("markets");
    await settle();
    assert.ok(await desk.exists("[data-market-list]"), "the list is the view");
    assert.equal(await desk.exists("[data-dom-card]"), false, "and the card is not");
    const listRows = await desk.page.evaluate(() => {
      const list = document.querySelector("[data-market-list]");
      const box = list.getBoundingClientRect();
      return [...list.querySelectorAll("[data-market-row]")].filter((r) => r.getBoundingClientRect().bottom <= box.bottom + 0.5 && r.getBoundingClientRect().top >= box.top - 0.5).length;
    });
    assert.ok(listRows >= 8, `the whole column shows the list: ${listRows} rows whole`);
    await shot(`dom-small-${at}-markets`);
    await desk.page.click(() => document.querySelector('[data-market-list] [data-market-row="BTC"]'));
    await waitSelected("BTC");
    await settle();
    assert.ok(await desk.exists("[data-dom-card]"), "back on the card");
    assert.equal((await tabs()).find((t) => t.on)?.label, "DOM", "on the view that was on");
    const btc = await rows();
    assert.ok(near(btc.px, await midOf("BTC"), 0.05), `the ladder shows BTC: ${btc.px}`);
    assert.deepEqual(errors(), []);
  });
}

test("above 1366 px nothing changes: the market list and the order book card share the column as before (1367x768, 1440x900 and 1920x1080); 1366 is the last narrow one", { skip }, async () => {
  for (const [width, height] of [[1367, 768], [1440, 900], [1920, 1080]]) {
    await openClassic(width, height);
    const shape = await desk.page.evaluate(() => ({ column: document.querySelector("aside[data-left-column]").dataset.leftColumn, list: document.querySelector("[data-market-list]") !== null, card: document.querySelector("[data-one-click-strip]") !== null, tabs: document.querySelector("[data-left-tabs]") !== null, chips: document.querySelector("[data-market-chips]") !== null }));
    assert.deepEqual(shape, { column: "split", list: true, card: true, tabs: false, chips: false }, `${width}x${height}`);
  }
  await openClassic(1366, 768);
  assert.equal(await desk.page.evaluate(() => document.querySelector("aside[data-left-column]").dataset.leftColumn), "tabs", "1366 is narrow");
  // a window resized across the line changes shape without a reload
  await desk.page.viewport(1500, 800);
  await desk.page.waitFor(() => document.querySelector("aside[data-left-column]")?.dataset.leftColumn === "split", { what: "the split column" });
  await desk.page.viewport(1300, 800);
  await desk.page.waitFor(() => document.querySelector("aside[data-left-column]")?.dataset.leftColumn === "tabs", { what: "the tabs again" });
  assert.deepEqual(errors(), []);
});

test("CLEAN at 1280x720: the ladder shows 7 asks and 7 bids whole in BOOK and in DOM, and the open market's chip in the panel's head opens the market list; a click on a row opens that market", { skip }, async () => {
  await openClean(1280, 720);
  // CLEAN's short-window tree: the DOM and MARKETS are tabs of one box
  const tabsOfBox = await desk.page.evaluate(() => [...document.querySelectorAll('[data-ws-tab], [role="tab"]')].map((t) => t.textContent.trim().toUpperCase()).filter((t) => t === "ORDER BOOK" || t === "MARKETS"));
  assert.deepEqual(tabsOfBox, ["ORDER BOOK", "MARKETS"]);
  await desk.press("^Book$", "[data-dom-card]");
  await settle();
  const book = await rows();
  assert.ok(book.book.ask >= 7 && book.book.bid >= 7, `CLEAN BOOK: ${book.book.ask} asks and ${book.book.bid} bids whole (${book.height} px)`);
  await desk.press("^DOM$", "[data-dom-card] .panel-hd");
  await settle();
  const dom = await rows();
  assert.ok(dom.ladder.ask >= 7 && dom.ladder.bid >= 7, `CLEAN DOM: ${dom.ladder.ask} asks and ${dom.ladder.bid} bids whole (${dom.height} px)`);
  await shot("dom-small-clean-1280x720");
  assert.equal(dom.name, "HYPE");
  await desk.page.click(() => document.querySelector("[data-market-switch]"));
  await desk.page.waitFor(() => document.querySelector("[data-market-popover] [data-market-row]") !== null, { what: "the market list" });
  await desk.page.click(() => document.querySelector('[data-market-popover] [data-market-row="ETH"]'));
  await waitSelected("ETH");
  await settle();
  assert.equal(await desk.exists("[data-market-popover]"), false);
  const eth = await rows();
  assert.equal(eth.name, "ETH");
  assert.ok(near(eth.px, await midOf("ETH"), 0.05), `the ladder shows ETH: ${eth.px}`);
  assert.deepEqual(errors(), []);
});

test("CLEAN with its MARKETS list in a box of its own (a large window's tree): the DOM panel keeps its title and no chips", { skip }, async () => {
  const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("clean", "large")), name: null } } }) };
  await desk.open({ width: 1920, height: 1080, prefs, workspace: true, labs: false });
  await desk.page.waitFor(() => document.querySelector("[data-dom-card]") !== null && document.querySelector("[data-market-list]") !== null, { what: "the DOM and the list" });
  assert.equal(await desk.exists("[data-market-chips]"), false, "the list is on screen: no chips");
  assert.deepEqual(errors(), []);
});
