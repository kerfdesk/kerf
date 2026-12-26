// The order book card in a real browser on the desk's simulated core: the DOM ladder and the book view with
// 1-click locked (a lock and `1-CLICK OFF`, a copy cursor, a click copies the price and sends nothing, a small
// tick says "copied") and armed (`1-CLICK ARMED · $100`, an amber state, the side and size a click would send on
// the row under the pointer, one click one order, one more click on the switch to lock it again), the row under the
// pointer lit with the depth up to it, the order imbalance as one bar with the bid share on the left and the ask
// share on the right, an order of yours marked on its row and the one a Smart Maker or a Chase Exit is moving
// tagged CHASING BID / CHASING ASK, following it as it is re-quoted, the position's place in the card kept with
// and without a position, and Center, Auto and the volume column still working. At 1920x1080, 1440x900 and 1280x720
// in CLASSIC, CLEAN, SCALPER and ORDERFLOW.
//
// KERF_SHOTS=<folder> saves a screenshot of each layout and size. Needs Chrome, Chromium or Edge (CHROME_PATH
// names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { obiShare } from "../src/book.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("dom-entry");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const LAYOUTS = ["classic", "clean", "scalper", "orderflow"];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const seedWorkspace = (id, extra = {}) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }), ...extra });

/** The order book card of CLASSIC (the column beside the page) or of a workspace, on the DOM ladder or the book. */
async function openCard(layout, { view = "dom", width = 1920, height = 1080 } = {}) {
  const prefs = { "kerf.domView": view };
  if (layout === "classic") await desk.open({ width, height, prefs });
  else await desk.open({ width, height, prefs: seedWorkspace(layout, prefs), workspace: true });
  await desk.page.waitFor(() => document.querySelector("[data-dom-ladder], [data-book-row]") !== null, { what: "the card" });
  // a panel of a workspace has the view its preset chose: the card's own switch picks the other
  if (!(await desk.exists(view === "dom" ? "[data-ladder-row]" : "[data-book-row]"))) await desk.press(view === "dom" ? "^DOM$" : "^Book$", "[data-dom-card]");
  await desk.page.waitFor((v) => document.querySelector(v === "dom" ? "[data-ladder-row]" : "[data-book-row]") !== null, { args: [view], what: `the ${view}` });
  await desk.run(6);
}

const ROWS = (view) => (view === "dom" ? "[data-ladder-row]" : "[data-book-row]");
const CARD = "[data-dom-card], aside section.panel:last-child";
const chip = () => desk.page.evaluate(() => document.querySelector("[data-one-click-chip]")?.innerText.replace(/\s+/g, " ").trim());
const oneClickOn = async () => (await desk.state()).one_click;
const orderPosts = async () => (await desk.requests("/api/oneclick/order")).filter((r) => r.ok);
const equalPx = (a, b) => Math.abs(Number(String(a).replace(/,/g, "")) - Number(String(b).replace(/,/g, ""))) < 1e-9;
const rectOf = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10);
  }, selector);
const centerOf = (selector, nth = 0) =>
  desk.page.evaluate(
    (s, n) => {
      const el = document.querySelectorAll(s)[n];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    },
    selector,
    nth,
  );
const hover = async (selector, nth = 0) => {
  const at = await centerOf(selector, nth);
  assert.ok(at, `nothing to hover: ${selector} #${nth}`);
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await desk.frame();
  return at;
};
/** a real click on the row where it is (the harness's own click scrolls the page around first) */
const clickAt = async (at) => {
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await desk.page.mouse("mousePressed", at.x, at.y);
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await desk.frame();
};
/** runs the simulated clock in small steps until the page says yes */
async function runUntil(find, what, ...args) {
  for (let i = 0; i < 80; i += 1) {
    if (await desk.page.evaluate(find, ...args)) return;
    await desk.run(2);
  }
  throw new Error(`the page never showed: ${what}`);
}
const armByChip = async () => {
  await desk.page.click(() => document.querySelector("[data-one-click-chip]"));
  // the first time it asks (v1.3.1, tests/v131-one-click-ask-visual.test.mjs)
  await desk.frame();
  if (await desk.page.evaluate(() => document.querySelector("[data-one-click-question]") !== null)) await desk.page.click(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.trim() === "Turn on"));
  await desk.page.waitFor(() => document.querySelector("[data-dom-card], aside section.panel:last-child")?.dataset.oneClick === "armed" || document.querySelector('[data-one-click="armed"]') !== null, { what: "the card to arm" });
};

// 1-click locked

test("1-click locked: a lock and 1-CLICK OFF, a copy cursor on the rows, a click copies the price and sends no order, a small tick says so", { skip }, async () => {
  for (const view of ["dom", "book"]) {
    await openCard("classic", { view });
    assert.equal(await oneClickOn(), false, "locked at every start");
    assert.equal(await chip(), "1-CLICK OFF");
    const lock = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-one-click-chip]");
      return { aria: el.getAttribute("aria-pressed"), icon: el.querySelector("svg") !== null, title: el.title, card: document.querySelector("[data-one-click]").dataset.oneClick };
    });
    assert.equal(lock.aria, "false");
    assert.equal(lock.icon, true, `${view}: the visible lock`);
    assert.equal(lock.card, "off");
    assert.match(lock.title, /^1-click trading is locked\./);
    assert.match(await desk.text("[data-card-note]"), /^locked · click a price/i, `${view}: the hint is said in words that are not grey on grey`);
    // the pointer says copy, on every kind of row
    const rows = ROWS(view);
    const cursors = await desk.page.evaluate((s) => [...document.querySelectorAll(s)].map((r) => getComputedStyle(r).cursor), rows);
    assert.ok(cursors.length >= 8 && cursors.every((c) => c === "copy"), `${view}: ${[...new Set(cursors)].join(", ")}`);
    assert.match(await desk.page.evaluate((s) => document.querySelector(s).title, rows), /^1-click is off: a click copies this price .*No order is sent\./);
    // a click: nothing leaves
    const orders = (await desk.state()).orders.length;
    await desk.clearRequests();
    const at = await centerOf(rows, 2);
    await clickAt(at);
    await desk.page.waitFor(() => document.querySelector("[data-copied-tick]") !== null, { what: "the tick" });
    const tick = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-copied-tick]");
      const r = el.getBoundingClientRect();
      return { text: el.innerText, x: r.left, y: r.top, w: r.width };
    });
    assert.equal(tick.text, "✓ copied");
    assert.ok(Math.abs(tick.x - at.x) < 110 && Math.abs(tick.y - at.y) < 50, `${view}: the tick is by the pointer: ${tick.x},${tick.y} for ${at.x},${at.y}`);
    assert.match(await desk.text("[data-card-note]"), /copied$/i);
    await desk.run(4);
    assert.deepEqual(await orderPosts(), [], `${view}: no order was sent`);
    assert.equal((await desk.requests("/api/oneclick/order")).length, 0);
    assert.equal((await desk.state()).orders.length, orders, `${view}: the sandbox's order count is the same`);
    // and the tick goes by itself
    await desk.page.waitFor(() => document.querySelector("[data-copied-tick]") === null, { what: "the tick to go", timeout: 4000 });
    assert.deepEqual(desk.page.errors, []);
  }
});

// 1-click armed

test("1-click armed: an amber 1-CLICK ARMED with its size, the side and size on the row under the pointer, one click sends exactly one order, one more click on the switch locks it again", { skip }, async () => {
  for (const view of ["dom", "book"]) {
    await openCard("classic", { view });
    const rows = ROWS(view);
    await desk.clearRequests();
    await armByChip();
    await desk.page.waitFor(() => document.querySelector("[data-one-click-chip]")?.innerText.startsWith("1-CLICK ARMED"), { what: "the armed chip" });
    assert.equal(await chip(), "1-CLICK ARMED · $100");
    assert.equal(await oneClickOn(), true);
    assert.deepEqual((await desk.requests("/api/oneclick/arm")).map((r) => r.body), [{ on: true }]);
    // the chip eases into its colours: read them when it has arrived
    await desk.page.waitFor(() => { const el = document.querySelector("[data-one-click-chip]"); const probe = document.createElement("span"); probe.className = "text-amber"; document.body.append(probe); const amber = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(el).color === amber; }, { what: "the chip in amber" });
    const armed = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-one-click-chip]");
      const style = getComputedStyle(el);
      const probe = document.createElement("span");
      probe.className = "text-amber border-amber";
      document.body.append(probe);
      const amber = getComputedStyle(probe).color;
      probe.remove();
      const card = document.querySelector("[data-one-click]");
      return { aria: el.getAttribute("aria-pressed"), color: style.color, border: style.borderTopColor, amber, mode: document.querySelector("[data-one-click-mode]")?.textContent, strip: document.querySelector("[data-one-click-strip]").dataset.oneClickStrip, outline: getComputedStyle(card).outlineStyle, cardBorder: getComputedStyle(card).borderTopColor };
    });
    assert.equal(armed.aria, "true");
    assert.equal(armed.color, armed.amber, "amber text");
    assert.equal(armed.border, armed.amber, "amber edge");
    assert.equal(armed.cardBorder, armed.amber, "the whole card is edged in amber");
    assert.equal(armed.mode, "paper", "it says where a click's order goes");
    assert.equal(armed.strip, "armed");
    assert.match(await desk.text("[data-card-note]"), /^L: post-only · R: cancel$/i);
    // the cursor is a plain pointer now: a click does something
    assert.ok((await desk.page.evaluate((s) => [...document.querySelectorAll(s)].map((r) => getComputedStyle(r).cursor), rows)).every((c) => c === "pointer"));

    // the row under the pointer says what a click on it sends: a bid row buys, an ask row sells
    const sides = await desk.page.evaluate((s) => [...document.querySelectorAll(s)].map((r) => r.dataset.rowSide ?? (r.matches("[data-book-row]") ? "?" : "")), rows);
    const buyRow = view === "dom" ? sides.indexOf("buy") : (await desk.page.evaluate(() => [...document.querySelectorAll("[data-book-row]")].findIndex((r) => r.querySelector("span.text-bid"))));
    const sellRow = view === "dom" ? sides.indexOf("sell") : (await desk.page.evaluate(() => [...document.querySelectorAll("[data-book-row]")].findIndex((r) => r.querySelector("span.text-side-sell"))));
    assert.ok(buyRow >= 0 && sellRow >= 0, `${view}: a bid row and an ask row`);
    const affordance = (n) => desk.page.evaluate((s, i) => { const el = document.querySelectorAll(s)[i].querySelector("[data-click-affordance]"); return el ? { text: el.innerText.replace(/\s+/g, " ").trim(), side: el.dataset.clickAffordance, display: getComputedStyle(el).display } : null; }, rows, n);
    assert.equal((await affordance(buyRow)).display, "none", "nothing is said until the pointer is on the row");
    await hover(rows, buyRow);
    const buyNow = await affordance(buyRow);
    assert.deepEqual({ ...buyNow, display: buyNow.display !== "none" }, { text: "BUY $100", side: "buy", display: true });
    await hover(rows, sellRow);
    const sellNow = await affordance(sellRow);
    assert.deepEqual({ ...sellNow, display: sellNow.display !== "none" }, { text: "SELL $100", side: "sell", display: true });
    assert.equal((await affordance(buyRow)).display, "none", "and only on that row");
    // the size is the strip's size
    await desk.typeInto('[data-one-click-strip] input[aria-label="1-click size in USD"]', "250");
    await desk.page.waitFor(() => document.querySelector("[data-one-click-chip]")?.innerText === "1-CLICK ARMED · $250", { what: "the chip to follow the size" });
    await hover(rows, sellRow);
    assert.equal((await affordance(sellRow)).text, "SELL $250");

    // one click, one order
    const before = (await desk.state()).orders.length;
    await desk.clearRequests();
    // two levels under the touch: an order that rests where the book is, and stays in view for a tick or two
    const orderRow = buyRow + 2;
    const px = await desk.page.evaluate((s, i) => { const r = document.querySelectorAll(s)[i]; return r.dataset.ladderRow ?? r.dataset.bookRow; }, rows, orderRow);
    await clickAt(await centerOf(rows, orderRow));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/order"), { what: "the order" });
    // one tick shows the order in the state: the simulated book drifts, a row of the book does not stay on screen for long
    await desk.run(1);
    const sent = await desk.requests("/api/oneclick/order");
    assert.equal(sent.length, 1, `${view}: exactly one order`);
    assert.equal(sent[0].ok, true, sent[0].error);
    assert.deepEqual({ ...sent[0].body, px: undefined }, { coin: "HYPE", is_buy: true, px: undefined, usd: 250 });
    assert.ok(equalPx(sent[0].body.px, px), `${view}: at the price of the row`);
    assert.equal((await desk.state()).orders.length, before + 1);
    // the order is on its row, marked as ours (a side-coloured edge and a tag with its size)
    await desk.page.waitFor((s) => document.querySelector(`${s} [data-own-chip]`) !== null, { args: [rows], what: "the order on its row" });
    const own = await desk.page.evaluate((s) => {
      const el = document.querySelector(`${s} [data-own-chip]`);
      const row = el.closest(s);
      const probe = document.createElement("span");
      probe.className = "text-bid";
      document.body.append(probe);
      const bid = getComputedStyle(probe).color;
      probe.remove();
      return { text: el.innerText.replace(/\s+/g, " ").trim(), color: getComputedStyle(el).color, bid, edge: getComputedStyle(row).boxShadow };
    }, rows);
    // the size is rounded down to the lot, so what rests is a dollar under what was sent
    assert.match(own.text, view === "dom" ? /^BUY \$(249|250)$/ : /^BUY \$(249|250) ×$/);
    assert.equal(own.color, own.bid);
    assert.match(own.edge, /rgb\(33, 195, 146\) 3px 0px 0px 0px inset/, `${view}: the bid-coloured edge`);

    // the switch locks it again, and a click sends nothing
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-one-click-chip]"));
    await desk.page.waitFor(() => document.querySelector("[data-one-click-chip]")?.innerText === "1-CLICK OFF", { what: "the lock" });
    assert.equal(await oneClickOn(), false);
    assert.deepEqual((await desk.requests("/api/oneclick/arm")).map((r) => r.body), [{ on: false }]);
    await clickAt(await centerOf(rows, sellRow));
    await desk.run(4);
    assert.equal((await desk.requests("/api/oneclick/order")).length, 0, `${view}: locked again: nothing is sent`);
    assert.deepEqual(desk.page.errors, []);
  }
});

// the row under the pointer

test("the row under the pointer is lit, its price is bold, and the book up to it is read out in coins and dollars", { skip }, async () => {
  await openCard("classic", { view: "dom" });
  const rows = ROWS("dom");
  const askRow = await desk.page.evaluate((s) => [...document.querySelectorAll(s)].findIndex((r) => r.dataset.rowSide === "sell" && !r.className.includes("bg-side-sell")), rows);
  assert.ok(askRow >= 0);
  const style = () => desk.page.evaluate((s, i) => { const r = document.querySelectorAll(s)[i]; return { bg: getComputedStyle(r).backgroundColor, weight: getComputedStyle(r.querySelector("span.text-center")).fontWeight }; }, rows, askRow);
  const quiet = await style();
  assert.equal(quiet.bg, "rgba(0, 0, 0, 0)");
  assert.ok(Number(quiet.weight) < 600, `the price is plain: ${quiet.weight}`);
  await hover(rows, askRow);
  const lit = await style();
  assert.notEqual(lit.bg, "rgba(0, 0, 0, 0)", "a full-row background");
  assert.ok(Number(lit.weight) >= 700, `the price is in the strong face: ${lit.weight}`);
  // the readout: the price, then the sizes from the touch to this row
  await desk.page.waitFor(() => document.querySelector("[data-hover-readout]") !== null, { what: "the readout" });
  const readout = await desk.page.evaluate(() => ({ text: document.querySelector("[data-hover-readout]").innerText.replace(/\s+/g, " ").trim(), px: document.querySelector("[data-hover-readout]").dataset.hoverReadout }));
  const rowPx = await desk.page.evaluate((s, i) => document.querySelectorAll(s)[i].dataset.ladderRow, rows, askRow);
  assert.equal(readout.px, rowPx);
  assert.match(readout.text, new RegExp(`^${rowPx.replace(".", "\\.")} · Σ [\\d,.]+ · \\$[\\d.,]+[KMB]?\\+?$`));
  // the same Σ is the sum of the ask sizes the ladder shows from the best ask up to this row
  const summed = await desk.page.evaluate((s, i) => {
    const list = [...document.querySelectorAll(s)];
    // the asks are listed from the highest price down to the best ask: the rows from this one down to the middle
    const asks = list.slice(i).filter((r) => r.dataset.rowSide === "sell");
    const sizes = asks.map((r) => Number((r.children[3]?.innerText ?? "").replace(/,/g, "")) || 0);
    return { sum: sizes.reduce((a, b) => a + b, 0), rows: sizes.length };
  }, rows, askRow);
  const sigma = Number(/Σ ([\d,.]+)/.exec(readout.text)[1].replace(/,/g, ""));
  assert.ok(summed.sum > 0 && Math.abs(sigma - summed.sum) <= 0.06 * summed.rows, `the ladder's own sizes add up to ${summed.sum}, the readout says ${sigma}`);
  // the volume's note is still in the page for what reads it
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-volume-note]").innerText), /^volume since/);
  // off the rows: the volume note is back in its line
  await desk.page.mouse("mouseMoved", 5, 5);
  await desk.frame();
  await desk.page.waitFor(() => document.querySelector("[data-hover-readout]") === null, { what: "the readout to go" });
  assert.match(await desk.text("[data-volume-note]"), /^volume since/);
  assert.deepEqual(desk.page.errors, []);
});

test("in the book view the row under the pointer says its depth in the header's line, and its Σ is the row's own Total", { skip }, async () => {
  await openCard("classic", { view: "book" });
  const rows = ROWS("book");
  const count = await desk.count(rows);
  const at = Math.floor(count / 2) + 3;
  await hover(rows, at);
  await desk.page.waitFor(() => document.querySelector("[data-hover-readout]") !== null, { what: "the readout" });
  // the readout and the rows are read in one go: the same render of the same book frame
  const read = await desk.page.evaluate((s) => {
    const readout = document.querySelector("[data-hover-readout]");
    const row = [...document.querySelectorAll(s)].find((r) => r.dataset.bookRow === readout.dataset.hoverReadout);
    return { text: readout.innerText.replace(/\s+/g, " ").trim(), px: readout.dataset.hoverReadout, total: row?.children[row.children.length - 1].innerText ?? null, index: [...document.querySelectorAll(s)].indexOf(row) };
  }, rows);
  assert.equal(read.index, at, "the readout is for the row under the pointer");
  assert.ok(read.text.startsWith(`Σ ${read.total} · $`), `${read.text} for a Total of ${read.total}`);
  const lit = await desk.page.evaluate((s, i) => {
    const row = document.querySelectorAll(s)[i];
    const price = [...row.children].find((c) => c.innerText.trim() === row.dataset.bookRow);
    return { weight: getComputedStyle(price).fontWeight, bg: getComputedStyle(row).backgroundColor };
  }, rows, at);
  assert.ok(Number(lit.weight) >= 700, `the price is bold: ${lit.weight}`);
  assert.notEqual(lit.bg, "rgba(0, 0, 0, 0)");
  assert.deepEqual(desk.page.errors, []);
});

// the imbalance bar

test("the imbalance is one bar: the bid share on the left in the bid colour, the ask share on the right in the ask colour, the numbers on it, and it does not move when they change", { skip }, async () => {
  for (const view of ["book", "dom"]) {
    await openCard("classic", { view });
    await desk.page.waitFor(() => document.querySelector("[data-obi-bar]")?.dataset.obiBid !== "", { what: "the imbalance" });
    const read = () =>
      desk.page.evaluate(() => {
        const bar = document.querySelector("[data-obi-bar]");
        const strip = document.querySelector("[data-book-signals]");
        const box = bar.getBoundingClientRect();
        const left = bar.querySelector("[data-obi-bid-fill]");
        const right = bar.querySelector("[data-obi-ask-fill]");
        const probe = (cls) => {
          const el = document.createElement("span");
          el.className = cls;
          document.body.append(el);
          const color = getComputedStyle(el).backgroundColor;
          el.remove();
          return color;
        };
        return {
          obi: Number(strip.dataset.obi),
          bid: bar.dataset.obiBid,
          ask: bar.dataset.obiAsk,
          side: bar.dataset.obiSide,
          bidText: bar.querySelector("[data-obi-bid-text]")?.textContent ?? null,
          askText: bar.querySelector("[data-obi-ask-text]")?.textContent ?? null,
          dash: bar.querySelector("[data-obi-text]")?.textContent ?? null,
          leftPct: parseFloat(left.style.width),
          rightPct: parseFloat(right.style.width),
          leftSide: left.getBoundingClientRect().left - box.left,
          rightSide: box.right - right.getBoundingClientRect().right,
          leftBg: getComputedStyle(left).backgroundColor,
          rightBg: getComputedStyle(right).backgroundColor,
          // v1.2.3: the fills are the obi-bid / obi-ask tokens (a theme re-colours them; in the default look they are the bid and ask colours); the bid
          // share is a step dimmer (60 % leading, 50 % otherwise) so the figures on it keep 4.5:1; the ask share is as it was (80 % leading, 60 % otherwise)
          bidBg: probe("bg-obi-bid/60"),
          bidBg50: probe("bg-obi-bid/50"),
          askBg: probe("bg-obi-ask/60"),
          askBg80: probe("bg-obi-ask/80"),
          transition: getComputedStyle(left).transitionProperty,
          box: [box.left, box.top, box.width, box.height].map((v) => Math.round(v * 10) / 10),
          stripHeight: strip.getBoundingClientRect().height,
          mid: bar.querySelector(".left-1\\/2") !== null,
        };
      });
    const natural = await read();
    const share = obiShare((await desk.state()).micro.obi);
    assert.equal(Number(natural.bid), share.bidPct, `${view}: the bid share is the core's imbalance as the helper counts it`);
    assert.equal(Number(natural.ask), share.askPct);
    assert.equal(Number(natural.bid) + Number(natural.ask), 100);
    assert.equal(natural.bidText, share.bidText);
    assert.equal(natural.askText, share.askText);
    assert.ok(Math.abs(natural.leftPct - share.bidPct) < 0.01 && Math.abs(natural.rightPct - share.askPct) < 0.01);
    assert.equal(natural.leftSide, 0, "the bids start at the left edge");
    assert.equal(natural.rightSide, 0, "the asks end at the right edge");
    assert.match(natural.transition, /width/, "it eases instead of jumping");
    assert.ok(natural.box[2] >= 72 && natural.box[3] >= 12, `${view}: a bar you can read at a glance: ${natural.box}`);
    assert.equal(natural.stripHeight, 22);

    // the bids heavy, the asks heavy, even, and nothing known: numbers and colours follow; the box never moves
    const setObi = (value) =>
      desk.page.evaluate((v) => {
        window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.micro ? { ...message, micro: { ...message.micro, obi: v } } : message);
      }, value);
    const boxes = [natural.box];
    for (const [value, bid, ask, side] of [[0.9, 95, 5, "bid"], [-0.8, 10, 90, "ask"], [1, 100, 0, "bid"], [-1, 0, 100, "ask"], [0, 50, 50, "flat"]]) {
      await setObi(value);
      await runUntil((v) => Number(document.querySelector("[data-book-signals]").dataset.obi) === v, `obi ${value}`, value);
      const now = await read();
      assert.equal(`${now.bid}/${now.ask}`, `${bid}/${ask}`, `${view}: obi ${value}`);
      assert.equal(now.side, side);
      assert.equal(now.bidText, `${bid}%`);
      assert.equal(now.askText, `${ask}%`);
      assert.equal(now.leftBg, side === "bid" ? now.bidBg : now.bidBg50, `${view}: the bid share is in the bid colour`);
      assert.equal(now.rightBg, side === "ask" ? now.askBg80 : now.askBg, `${view}: the ask share is in the ask colour`);
      boxes.push(now.box);
      assert.equal(now.stripHeight, 22);
    }
    for (const box of boxes) assert.deepEqual(box, boxes[0], `${view}: the bar keeps its place and size whatever the numbers`);
    // no reading yet: an empty bar with a dash
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, micro: null } : message);
    });
    await runUntil(() => document.querySelector("[data-obi-bar]")?.dataset.obiBid === "", "no reading");
    const none = await read();
    assert.equal(none.dash, "—");
    assert.equal(none.bidText, null);
    assert.deepEqual(none.box, boxes[0]);
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
    assert.deepEqual(desk.page.errors, []);
  }
});

// our orders and the ones a task moves

test("an order of yours is marked on its row in the DOM and in the book: a side-coloured edge, its size, a tag", { skip }, async () => {
  for (const view of ["dom", "book"]) {
    await openCard("classic", { view });
    const rows = ROWS(view);
    await desk.post("/api/oneclick/arm", { on: true });
    // a bid three levels under the touch, and an ask three levels over it
    const prices = await desk.page.evaluate((s) => {
      const list = [...document.querySelectorAll(s)].map((r) => ({ px: r.dataset.ladderRow ?? r.dataset.bookRow, side: r.dataset.rowSide ?? (r.querySelector("span.text-bid") ? "buy" : "sell") }));
      return { bid: list.filter((r) => r.side === "buy")[2]?.px, ask: list.filter((r) => r.side === "sell").slice(-3)[0]?.px };
    }, rows);
    assert.ok(prices.bid && prices.ask, JSON.stringify(prices));
    await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number(prices.bid.replace(/,/g, "")), usd: 120 });
    await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: false, px: Number(prices.ask.replace(/,/g, "")), usd: 340 });
    await desk.run(1);
    const mark = (px) =>
      desk.page.evaluate((s, p) => {
        const row = [...document.querySelectorAll(s)].find((r) => (r.dataset.ladderRow ?? r.dataset.bookRow) === p);
        const el = row?.querySelector("[data-own-chip]");
        return el ? { text: el.innerText.replace(/\s+/g, " ").trim(), edge: getComputedStyle(row).boxShadow, chasing: el.dataset.chasing ?? null, title: el.title } : null;
      }, rows, px);
    await desk.page.waitFor((s, p) => [...document.querySelectorAll(s)].some((r) => (r.dataset.ladderRow ?? r.dataset.bookRow) === p && r.querySelector("[data-own-chip]")), { args: [rows, prices.bid], what: "the bid on its row" });
    const bid = await mark(prices.bid);
    const ask = await mark(prices.ask);
    assert.equal(bid.text.replace(/ ×$/, ""), "BUY $120");
    assert.equal(ask.text.replace(/ ×$/, ""), "SELL $340");
    assert.match(bid.edge, /rgb\(33, 195, 146\) 3px 0px 0px 0px inset/, `${view}: the bid's edge is in the bid colour`);
    assert.match(ask.edge, /rgb\(236, 97, 107\) 3px 0px 0px 0px inset/, `${view}: the ask's edge is in the ask colour`);
    assert.equal(bid.chasing, null, "a plain order is not a chasing one");
    assert.match(bid.title, /^1 order of yours at [\d.,]+: buy \$1(19|20)\./, "the tooltip has the size of the order to the cent");
    await desk.post("/api/cancel-all", {});
    await desk.post("/api/oneclick/arm", { on: false });
  }
});

/** the CHASING tags the page shows now: the side, the price of the row they sit on, their words */
const chased = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-own-chip][data-chasing]")].map((el) => {
      const row = el.closest("[data-ladder-row], [data-book-row]");
      return { side: el.dataset.chasing, px: row.dataset.ladderRow ?? row.dataset.bookRow, text: el.innerText.replace(/\s+/g, " ").trim(), edge: getComputedStyle(row).boxShadow };
    }),
  );

test("the order a Smart Maker is moving carries CHASING BID, and the tag follows it from row to row as it is re-quoted, in the DOM and in the book", { skip }, async () => {
  for (const view of ["dom", "book"]) {
    await openCard("classic", { view });
    // a large order a few ticks behind the touch: it rests, and re-quotes as the book moves
    const started = await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 25000, offset_ticks: 3, max_chase_bps: 50 });
    const resting = () => desk.state().then((s) => s.chases.find((c) => c.id === started.id));
    const seen = new Set();
    let before = null;
    for (let step = 0; step < 160 && seen.size < 3; step += 1) {
      await desk.run(1);
      const task = await resting();
      if (!task || task.outcome || !task.resting_px) continue;
      const tags = await chased();
      // every observation: one tag, on the row of the task's resting price, once the page has caught up
      if (tags.length === 1 && equalPx(tags[0].px, task.resting_px)) {
        assert.equal(tags[0].side, "bid");
        assert.match(tags[0].text, /^CHASING BID \$[\d.,]+[KMB]?( ×)?$/, "the words of the task card, and the order's size");
        assert.match(tags[0].edge, /rgb\(33, 195, 146\) 3px 0px 0px 0px inset/);
        seen.add(tags[0].px);
        before = task.resting_px;
      }
    }
    assert.ok(seen.size >= 2, `${view}: the tag was on ${seen.size} different rows while the order was re-quoted (${[...seen].join(", ")})`);
    // the cancel button of a plain order is not offered on a task's order: a task is stopped from its card
    if (view === "book") assert.equal(await desk.page.evaluate(() => document.querySelector("[data-own-chip][data-chasing] button")), null);
    await desk.post("/api/chase/cancel", { id: started.id });
    await desk.run(8);
    await desk.page.waitFor(() => document.querySelector("[data-own-chip][data-chasing]") === null, { what: "the tag to go with the task" });
    assert.ok(before);
    assert.deepEqual(desk.page.errors, []);
  }
});

test("a Chase Exit's order carries CHASING ASK, edged in the ask colour", { skip }, async () => {
  await openCard("classic", { view: "dom" });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 20000 });
  await desk.run(8);
  // the whole position: it rests on the ask
  const started = await desk.post("/api/positions/chase-exit", { coin: "HYPE", fraction: 1 });
  await runUntil(() => document.querySelector('[data-own-chip][data-chasing="ask"]') !== null, "the CHASING ASK tag");
  const [tag] = await chased();
  assert.equal(tag.side, "ask");
  assert.match(tag.text, /^CHASING ASK \$[\d.,]+[KMB]?$/);
  assert.match(tag.edge, /rgb\(236, 97, 107\) 3px 0px 0px 0px inset/);
  assert.ok(started.id > 0);
  assert.deepEqual(desk.page.errors, []);
});

// the position's place

test("the card keeps its geometry when a position opens and closes: its line and its close buttons have their place with and without one", { skip }, async () => {
  for (const view of ["dom", "book"]) {
    await openCard("classic", { view });
    const first = ROWS(view);
    const geometry = async () => ({ card: await rectOf(CARD), slot: await rectOf("[data-position-slot]"), strip: await rectOf("[data-one-click-strip]"), first: await rectOf(first), signals: await rectOf("[data-book-signals]") });
    const flat = await geometry();
    assert.ok(flat.slot, "the slot is there without a position");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-position-slot]").dataset.positionSlot), "flat");
    const idle = await desk.page.evaluate(() => ({ text: document.querySelector("[data-position-slot]").innerText.replace(/\s+/g, " ").trim(), off: [...document.querySelectorAll("[data-position-slot] [data-close-shares-idle] button")].filter((b) => b.disabled).length, title: document.querySelector("[data-close-shares-idle] button").title }));
    // v1.2.3: one close button (the other shares, Chase Exit and Reverse are on the position's row in the Positions tab)
    assert.match(idle.text, /^FLAT no position on HYPE Close 100%$/);
    assert.equal(idle.off, 1, "the close button is off");
    assert.match(idle.title, /^No position on HYPE: there is nothing to close$/);

    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await desk.run(16);
    await desk.page.waitFor(() => document.querySelector("[data-position-slot]")?.dataset.positionSlot === "open", { what: "the position in the card" });
    const open = await geometry();
    assert.deepEqual(open, flat, `${view}: a position opened and nothing under it moved`);
    const text = await desk.text("[data-position-slot]");
    assert.match(text, /^LONG [\d.,]+ @ [\d.,]+ [+\-−]\$[\d.,]+ · SL — Close 100%$/);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-slot] [data-close-share]")].filter((b) => !b.disabled).length), 1, "the close is on");

    await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
    await desk.run(16);
    await desk.page.waitFor(() => document.querySelector("[data-position-slot]")?.dataset.positionSlot === "flat", { what: "the position to go" });
    assert.deepEqual(await geometry(), flat, `${view}: and closed again`);
    assert.deepEqual(desk.page.errors, []);
  }
});

test("a Chase Exit that works puts a Cancel chase button beside Close in the card's slot, and the slot is as tall as it was", { skip }, async () => {
  await openCard("classic", { view: "dom" });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(8);
  await desk.page.waitFor(() => document.querySelector("[data-position-slot]")?.dataset.positionSlot === "open", { what: "the position" });
  const before = await rectOf("[data-position-slot]");
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.chases ? { ...message, chases: message.chases.map((c) => ({ ...c, outcome: null, finished_ms: null })) } : message);
  });
  await desk.post("/api/positions/chase-exit", { coin: "HYPE", fraction: 0.5 });
  await runUntil(() => document.querySelector("[data-position-slot] [data-chase-exit-cancel]") !== null, "the cancel button");
  assert.equal((await desk.text("[data-position-slot] [data-chase-exit-cancel]")).toLowerCase(), "cancel chase");
  assert.deepEqual(await rectOf("[data-position-slot]"), before, "the slot is as tall as it was");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
});

// the other controls

test("Center, Auto and the volume column keep working", { skip }, async () => {
  await openCard("classic", { view: "dom" });
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-dom-ladder] button")].find((b) => b.textContent.trim() === "Center").disabled), false);
  const auto = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-dom-ladder] button")].find((b) => b.textContent.trim() === "Auto").getAttribute("aria-pressed"));
  assert.equal(await auto(), "true");
  await desk.press("^Auto$", "[data-dom-ladder]");
  assert.equal(await auto(), "false");
  await desk.press("^Auto$", "[data-dom-ladder]");
  assert.equal(await auto(), "true");
  // Center answers a press (the wheel and the follow of the mid are walked in positions-visual)
  await desk.press("^Center$", "[data-dom-ladder]");
  assert.ok((await desk.count("[data-ladder-row]")) >= 8, "the ladder is still there");
  // the volume column has the trades the page recorded
  assert.match(await desk.text("[data-volume-note]"), /^volume since \d\d:\d\d:\d\d · \d+ trades$/);
  assert.ok((await desk.page.evaluate(() => [...document.querySelectorAll("[data-ladder-row]")].filter((r) => (r.children[4]?.innerText ?? "").trim() !== "").length)) >= 1, "some row carries volume");
  assert.deepEqual(desk.page.errors, []);
});

test("the DOM ladder does not move under a pressed button: the mid may run away, the press and its click are on one price; it follows again after the click", { skip }, async () => {
  await openCard("classic", { view: "dom" });
  await armByChip();
  const at = await centerOf("[data-ladder-row]", 14);
  const under = () => desk.page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-ladder-row]")?.dataset.ladderRow ?? null, at);
  const middle = () =>
    desk.page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-ladder-row]")];
      return Number(rows[Math.floor(rows.length / 2)].dataset.ladderRow);
    });
  // how far the mid has gone from the middle row, in rows, and the third of the ladder it may wander in
  const away = () =>
    desk.page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-ladder-row]")];
      const mid = rows.findIndex((r) => r.dataset.rowSide === "buy");
      return { rows: mid < 0 ? rows.length : Math.abs(mid - Math.floor(rows.length / 2)), third: Math.ceil(rows.length / 6) };
    });
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await desk.page.mouse("mousePressed", at.x, at.y);
  const pressed = await under();
  const from = await middle();
  await desk.clearRequests();
  // the market walks until its mid has left the middle third of the rows: a ladder that is not held has followed it by then
  let gone = false;
  for (let i = 0; i < 150 && !gone; i += 1) {
    await desk.run(3);
    const now = await away();
    gone = now.rows > now.third + 2;
  }
  assert.ok(gone, "the mid has left the middle of the ladder while the button was down");
  assert.equal(await under(), pressed, "the row under the button");
  assert.equal(await middle(), from, "the ladder stands");
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/oneclick/order"), { what: "the order of the click" });
  assert.ok(equalPx((await desk.requests("/api/oneclick/order"))[0].body.px, pressed), "the price that was pressed");
  await runUntil(
    (was) => {
      const rows = [...document.querySelectorAll("[data-ladder-row]")];
      return Number(rows[Math.floor(rows.length / 2)].dataset.ladderRow) !== was;
    },
    "the ladder following the mid again",
    from,
  );
  assert.deepEqual(desk.page.errors, []);
});

// every layout, every size

test("the DOM and the book, armed, with a position and a task, hold their layout in CLASSIC, CLEAN, SCALPER and ORDERFLOW at three sizes", { skip }, async () => {
  for (const [width, height] of SIZES) {
    for (const layout of LAYOUTS) {
      for (const view of ["dom", "book"]) {
        const at = `${layout} ${width}x${height} ${view}`;
        await openCard(layout, { view, width, height });
        await desk.post("/api/oneclick/arm", { on: true });
        await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
        await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 25000, offset_ticks: 3, max_chase_bps: 50 });
        await desk.run(10);
        await desk.page.waitFor(() => document.querySelector("[data-one-click-strip]")?.dataset.oneClickStrip === "armed", { what: "armed" });
        const card = await desk.page.evaluate(() => {
          const strip = document.querySelector("[data-one-click-strip]");
          const slot = document.querySelector("[data-position-slot]");
          const signals = document.querySelector("[data-book-signals]");
          const bar = document.querySelector("[data-obi-bar]").getBoundingClientRect();
          const card = strip.closest("section");
          const box = card.getBoundingClientRect();
          // the chip, the size and the note are all inside the card, and none is cut
          const inside = [...strip.querySelectorAll("button, input, [data-card-note]")].every((el) => { const r = el.getBoundingClientRect(); return r.left >= box.left - 0.5 && r.right <= box.right + 0.5; });
          return { inside, slot: slot !== null, signals: signals !== null, bar: bar.width, barH: bar.height, chip: document.querySelector("[data-one-click-chip]").innerText.replace(/\s+/g, " ") };
        });
        assert.equal(card.inside, true, `${at}: the 1-click strip is inside the card`);
        assert.ok(card.slot && card.signals, at);
        assert.ok(card.bar >= 72 && card.barH >= 12, `${at}: the imbalance bar is there: ${card.bar} x ${card.barH}`);
        assert.equal(card.chip, "1-CLICK ARMED · $100", at);
        await desk.probe(at);
        await shot(`dom-${view}-${layout}-${width}x${height}`);
      }
    }
  }
});

// legibility

test("the card's small texts read at WCAG AA on the dark theme: the 1-click strip locked and armed, the imbalance bar, the position line and its buttons, an order of yours and the one a task is moving, the row under the pointer", { skip }, async () => {
  const measure = (selector) => desk.page.evaluate(measureContrast, selector);
  const short = [];
  for (const armed of [false, true]) {
    await openCard("classic", { view: "dom" });
    if (armed) await desk.post("/api/oneclick/arm", { on: true });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 20000 });
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 25000, offset_ticks: 3, max_chase_bps: 50 });
    await desk.run(4);
    await runUntil(() => document.querySelector("[data-own-chip][data-chasing]") !== null, "the CHASING tag");
    await hover("[data-ladder-row]", 12);
    const rows = await measure(["[data-one-click-chip]", "[data-one-click-mode]", "[data-card-note]", "[data-obi-bar] span", "[data-book-signals] span", "[data-position-slot] span", "[data-position-slot] button:not(:disabled)", "[data-own-chip]", "[data-click-affordance]", "[data-hover-readout] span", "[data-ladder-row] span"].join(", "));
    assert.ok(rows.length >= 40, `${rows.length} texts measured`);
    for (const word of ["1-CLICK", "LONG", "CHASING BID"]) assert.ok(rows.some((row) => row.text.toUpperCase().includes(word)), `${word} was measured`);
    short.push(...shortOfAA(rows).map((row) => `${armed ? "armed" : "locked"}: ${JSON.stringify(row)}`));
  }
  assert.deepEqual(short, [], "texts under AA");
});
