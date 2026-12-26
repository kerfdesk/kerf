// KERF v1.2.1, brief F2: the secondary screens, in headless Chrome on the desk's simulated core, at 1920x1080 and 1280x720.
//   1. Refresh markets: one compact control in the MARKETS head, one POST /api/markets/refresh per click, disabled while it reads, one note
//      under the search field for no change / one new / five new (the first three and "+2 more") / a removed one / a refusal in the core's
//      words (amber), and the note goes away
//   2. MARKETS: one row style (name level 1, volume level 3, price in the figures of the desk (Inter, tabular, v1.3.1), change in the side colours), the open market lit
//      with the accent, the class tabs an even control, no jump when prices tick, "No market matches ..." with Clear search
//   3. the order book, the DOM and the tape: the one palette for bids and asks, the spread row centred, 1-click in the button style, the
//      whale filter's empty state; ONE leverage control on the page (the ticket's), the book's head says it as text while a ticket is on screen
//   4. X-Ray: tape and wallets, empty states with their one next action, the dossier opens and Esc closes it
//   5. Cash & Carry / Pairs: one name for the shield, "No pair open", stat tiles, one scroller
//   6. Edge Radar: nothing passing the filter says so, one vertical scroller, an even class control
//   7. L2 Replay Lab: "No recording loaded"; Desks / Copy: its empty states and ONE dialog (.modal) that Esc closes
//   8. the command palette: no sideways scroll, no label out of its row, the surface of a dialog; Esc closes it
//   9. no banned word, no long dash as glue and no "Anti-Toxic" in the strings of these files
// Every screen is checked for scrollWidth <= clientWidth + 1, one vertical scroller and no clipped or overlapping control; every browser
// test fails on a console error. KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another
// one); the browser tests are skipped without one.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { skip, startDesk } from "./desk-page.mjs";
import { ASK_RGB, BID_RGB, auditLayout, isColour } from "./v121-audit-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-secondary");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const text = (selector) => desk.text(selector);
const waitFor = (fn, what, args = [], timeout = 8000) => desk.page.waitFor(fn, { what, args, timeout });

// the palette's colours as the browser computes them (tailwind.config.js)
const FG_FAINT = [140, 146, 154];
const FG = [243, 245, 246];
const FG_STRONG = [243, 245, 246];
const FG_DIM = [182, 187, 193];
const ACCENT = [182, 187, 193];
const AMBER = [239, 195, 88];
const PANEL = [18, 20, 23];
const LINE_STRONG = [72, 77, 85];

/** The desk of a clean profile (two main tabs: Smart Maker & Ladder, which holds the ticket, and HIP-3 Guard) or with the Labs modules. */
async function openDesk([width, height], { labs = false } = {}) {
  await desk.open({ width, height, labs });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
}

/** The left column's view: the narrow window has tabs, the wide one a list above the card, whose segments switch the view. */
async function leftView([width], view) {
  if (width <= 1366) await click(`[data-left-tab="${view}"]`);
  else if (view !== "markets") await desk.press(`^${{ book: "Book", dom: "DOM", tape: "Tape", xray: "X-Ray" }[view]}$`, "aside[data-left-column]");
  await desk.run(4);
  await desk.settled();
}

/** The rules of the audit for `scope` (sideways scroll, a scroller in a scroller, uneven segments, a clipped button), the layout probe and the console. */
async function audit(where, scope, { probe = true, nested = true, allowScrollX = [], allowNested = [] } = {}) {
  await desk.settled();
  const defects = await desk.page.evaluate(auditLayout, scope, { nested, allowScrollX, allowNested });
  assert.deepEqual(defects, [], `${where}: ${defects.join("; ")}`);
  if (probe) await desk.probe(where, scope);
  assert.deepEqual(errors(), [], `${where}: no console error`);
}

/** How many boxes of `scope` really scroll down (a box with room left to scroll, not a box that could). */
const verticalScrollers = (scope) =>
  desk.page.evaluate((s) => {
    const root = document.querySelector(s);
    return [root, ...root.querySelectorAll("*")].filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).map((el) => el.getAttribute("data-market-list") !== null ? "market-list" : el.className.toString().slice(0, 40));
  }, scope);

const rgb = (selector, property = "color") =>
  desk.page.evaluate(
    (s, p) => {
      const el = document.querySelector(s);
      const match = el ? getComputedStyle(el)[p].match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/) : null;
      return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
    },
    selector,
    property,
  );
const same = (a, b, slack = 2) => Array.isArray(a) && a.every((channel, i) => Math.abs(channel - b[i]) <= slack);

// ---- 1. Refresh markets

/** Counts, holds and refuses the page's calls of /api/markets/refresh; the answer's content is `mangleAnswer`'s. */
async function watchRefresh() {
  await desk.page.evaluate(() => {
    window.__refresh = { calls: 0, hold: false, release: null, refuse: null };
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (route, init) => {
      if (route !== "/api/markets/refresh") return real(route, init);
      window.__refresh.calls += 1;
      if (window.__refresh.refuse) return Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: window.__refresh.refuse }) });
      if (window.__refresh.hold) return new Promise((resolve) => (window.__refresh.release = () => resolve(real(route, init))));
      return real(route, init);
    };
  });
}
const answerWith = (answer) => desk.page.evaluate((a) => (window.__KERF_SANDBOX__.mangleAnswer = a ? (route) => (route === "/api/markets/refresh" ? a : undefined) : null), answer);
const refreshNote = () => desk.page.evaluate(() => document.querySelector("[data-markets-refresh-note]")?.textContent.trim() ?? null);
const calls = () => desk.page.evaluate(() => window.__refresh.calls);

async function press1(pattern) {
  await click("[data-markets-refresh]");
  await waitFor(() => document.querySelector("[data-markets-refresh-note]") !== null, `the note of ${pattern}`);
}

for (const size of SIZES) {
  const at = `${size[0]}x${size[1]}`;

  test(`${at}: Refresh markets reads once per click, holds the control while it reads and says what it found in one line`, { skip }, async () => {
    await openDesk(size);
    await leftView(size, "markets");
    await watchRefresh();
    const button = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-markets-refresh]");
      const head = el.closest(".panel-hd");
      const r = el.getBoundingClientRect();
      return { label: el.getAttribute("aria-label"), title: el.title, disabled: el.disabled, inHead: head !== null && /^Markets/i.test(head.innerText.trim()), width: r.width, height: r.height, count: document.querySelectorAll("[data-markets-refresh]").length };
    });
    assert.equal(button.count, 1, "one control");
    assert.equal(button.label, "Refresh markets");
    assert.match(button.title, /^Refresh markets/);
    assert.equal(button.disabled, false);
    assert.ok(button.inHead, "in the MARKETS panel's head");
    assert.ok(button.width <= 40 && button.height <= 32, `compact: ${button.width}x${button.height}`);
    // the number alone: a workspace panel adds the word "markets" after it (its title is in the panel's own bar)
    const total = (await text("[data-markets-count]")).replace(/[^0-9]+/g, "");
    assert.ok(Number(total) > 0, `the count of markets: "${total}"`);
    await shot(`secondary-markets-refresh-${at}`);

    // one click, one request; disabled while it runs, and a second click on it sends nothing
    await desk.page.evaluate(() => (window.__refresh.hold = true));
    await desk.clearRequests();
    await click("[data-markets-refresh]");
    await waitFor(() => document.querySelector("[data-markets-refresh]").disabled && window.__refresh.release !== null, "the read in flight");
    assert.equal(await text("[data-markets-reading]"), "Reading…");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-markets-refresh]").getAttribute("aria-busy")), "true");
    await desk.page.evaluate(() => document.querySelector("[data-markets-refresh]").click());
    await desk.frame();
    assert.equal(await calls(), 1, "a disabled control sends nothing");
    await shot(`secondary-markets-reading-${at}`);
    await desk.page.evaluate(() => {
      window.__refresh.hold = false;
      window.__refresh.release();
    });
    await waitFor(() => document.querySelector("[data-markets-refresh-note]") !== null && !document.querySelector("[data-markets-refresh]").disabled, "the answer");
    assert.equal((await desk.requests("/api/markets/refresh")).length, 1, "exactly one POST /api/markets/refresh");
    assert.equal(await refreshNote(), `Markets are up to date (${total}).`);
    const note = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-markets-refresh-note]");
      const field = document.querySelector('input[placeholder="Search market"]');
      return { role: el.getAttribute("role"), tone: el.dataset.marketsRefreshNote, below: el.getBoundingClientRect().top >= field.getBoundingClientRect().bottom - 1, color: getComputedStyle(el).color };
    });
    assert.equal(note.role, "status");
    assert.equal(note.tone, "ok");
    assert.ok(note.below, "under the search field");
    await audit(`${at}: the note`, "[data-market-list-box]");
    // it goes away by itself
    await waitFor(() => document.querySelector("[data-markets-refresh-note]") === null, "the note to go", [], 15_000);

    // one new market, five new ones (the first three and "+2 more"), one that is no longer listed
    await answerWith({ markets: 21, added: ["NEWCOIN"], added_coins: ["NEWCOIN"], removed: [] });
    await press1("one new");
    assert.equal(await refreshNote(), "1 new market: NEWCOIN.");
    await answerWith({ markets: 25, added: ["AAA", "BBB", "CCC", "DDD", "EEE"], removed: [] });
    await press1("five new");
    assert.equal(await refreshNote(), "5 new markets: AAA, BBB, CCC +2 more.");
    await answerWith({ markets: 3, added: ["XXX", "YYY", "ZZZ"], removed: [] });
    await press1("three new");
    assert.equal(await refreshNote(), "3 new markets: XXX, YYY, ZZZ.");
    await answerWith({ markets: 20, added: [], removed: ["OLDX"] });
    await press1("a removed one");
    assert.equal(await refreshNote(), "Markets are up to date (20). No longer listed: OLDX (stays until restart).");
    await shot(`secondary-markets-removed-${at}`);
    await answerWith(null);

    // a refusal: the core's own words, in the warning colour
    await desk.page.evaluate(() => (window.__refresh.refuse = "a read of the listings is already running"));
    await press1("a refusal");
    assert.equal(await refreshNote(), "a read of the listings is already running");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-markets-refresh-note]").dataset.marketsRefreshNote), "warn");
    assert.ok(same(await rgb("[data-markets-refresh-note]"), AMBER), "the warning colour");
    await shot(`secondary-markets-refused-${at}`);
    assert.equal(await calls(), 6, "one call per click, six clicks");
    assert.deepEqual(errors(), [], "no console error");
  });

  // ---- 2. MARKETS

  test(`${at}: MARKETS has one row style, an even class control, a lit open market, no jump when prices tick and an empty state with Clear search`, { skip }, async () => {
    await openDesk(size);
    await leftView(size, "markets");
    const facts = await desk.page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-market-list] [data-market-row]")];
      const colour = (el) => getComputedStyle(el).color.match(/\d+/g).slice(0, 3).map(Number);
      return rows.map((row) => {
        const price = row.children[2];
        const change = row.children[3];
        return {
          coin: row.dataset.marketRow,
          active: row.hasAttribute("data-active"),
          name: colour(row.querySelector("[data-market-name]")),
          volume: colour(row.children[1].lastElementChild),
          price: { numeric: getComputedStyle(price).fontVariantNumeric, figures: /^"?Inter\b/.test(getComputedStyle(price).fontFamily) },
          change: { text: change.textContent.trim(), colour: colour(change), numeric: getComputedStyle(change).fontVariantNumeric },
          border: getComputedStyle(row).borderLeftColor.match(/\d+/g).slice(0, 3).map(Number),
        };
      });
    });
    assert.ok(facts.length >= 6, `${facts.length} rows`);
    for (const row of facts) {
      assert.ok(same(row.name, FG) || same(row.name, FG_STRONG), `${row.coin}: the name is level 1 (${row.name})`);
      assert.ok(same(row.volume, FG_FAINT), `${row.coin}: the volume and leverage line is level 3 (${row.volume})`);
      assert.match(row.price.numeric, /tabular-nums/, `${row.coin}: the price in tabular figures`);
      assert.ok(row.price.figures, `${row.coin}: the price in the font of the numbers`);
      assert.match(row.change.numeric, /tabular-nums/);
      const up = !row.change.text.startsWith("-") && !row.change.text.startsWith("−");
      assert.ok(isColour(row.change.colour, up ? BID_RGB : ASK_RGB, 2), `${row.coin}: ${row.change.text} in the side's colour (${row.change.colour})`);
    }
    const open = facts.filter((row) => row.active);
    assert.equal(open.length, 1, "one open market");
    assert.ok(same(open[0].border, ACCENT), "the open market wears the accent bar");
    assert.ok(facts.filter((row) => !row.active).every((row) => row.border.every((c) => c === 0) || row.border.join() !== ACCENT.join()), "no other row is lit");
    // the class control: three equal segments in the order HIP-3, Crypto, Spot, the open class lit
    const classes = await desk.page.evaluate(() => {
      const group = document.querySelector("[data-market-classes]");
      const kids = [...group.children];
      const widths = kids.map((k) => k.getBoundingClientRect().width);
      return { even: group.classList.contains("seg-even"), words: kids.map((k) => k.textContent.trim().split(/\s+/)[0]), spread: Math.max(...widths) - Math.min(...widths), on: kids.map((k) => k.getAttribute("aria-pressed")) };
    });
    assert.ok(classes.even);
    assert.deepEqual(classes.words, ["HIP-3", "Crypto", "Spot"]);
    assert.ok(classes.spread <= 2, `the segments differ by ${classes.spread} px`);
    assert.deepEqual(classes.on, ["false", "true", "false"], "Crypto is the open market's class");
    // prices tick, nothing moves: the cells keep their edges
    const edges = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-market-list] [data-market-row]")].slice(0, 4).flatMap((row) => [...row.children].map((c) => `${Math.round(c.getBoundingClientRect().left * 10)}-${Math.round(c.getBoundingClientRect().right * 10)}`)));
    const before = await edges();
    const prices = await desk.page.evaluate(() => [...document.querySelectorAll("[data-market-list] [data-market-row]")].slice(0, 4).map((row) => row.children[2].textContent));
    await desk.run(40);
    await desk.settled();
    assert.deepEqual(await edges(), before, "no cell moved while the prices ticked");
    assert.notDeepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-market-list] [data-market-row]")].slice(0, 4).map((row) => row.children[2].textContent)), prices, "the prices did tick");
    // the list is the one box that scrolls (it needs no scrolling when every market fits: then none does)
    assert.ok((await verticalScrollers("[data-market-list-box]")).every((name) => name === "market-list"), "no scroller but the list");
    assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-market-list]")).overflowY), "auto");
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-market-list-box] *")].filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY)).length), 1, "exactly one box that can scroll");
    await audit(`${at}: MARKETS`, "[data-market-list-box]");
    await shot(`secondary-markets-${at}`);

    // no match: what is not here, what to do, one button
    await desk.typeInto('input[placeholder="Search market"]', "zzzxx");
    const empty = await desk.page.evaluate(() => {
      const state = document.querySelector("[data-market-list] [data-empty-state]");
      return state ? { title: state.querySelector(".empty-title")?.textContent, hint: state.querySelector(".empty-hint")?.textContent, button: state.querySelector("button")?.textContent.trim(), count: document.querySelectorAll("[data-market-list] [data-empty-state]").length, rows: document.querySelectorAll("[data-market-list] [data-market-row]").length } : null;
    });
    assert.ok(empty, "the empty state");
    assert.equal(empty.count, 1);
    assert.equal(empty.rows, 0);
    assert.equal(empty.title, 'No market matches "zzzxx"');
    assert.ok(empty.hint && empty.hint.length > 0);
    assert.equal(empty.button, "Clear search");
    await audit(`${at}: MARKETS, no match`, "[data-market-list-box]");
    await shot(`secondary-markets-nomatch-${at}`);
    await desk.press("^Clear search$", "[data-market-list-box]");
    assert.equal(await desk.page.evaluate(() => document.querySelector('input[placeholder="Search market"]').value), "");
    assert.ok((await desk.count("[data-market-list] [data-market-row]")) >= 6, "the list is back");
    // favorites only, with no favorite: its own words
    await desk.page.click(() => [...document.querySelectorAll("[data-market-list-box] button")].find((b) => /^★/.test(b.textContent.trim())));
    await desk.frame();
    assert.equal(await text("[data-market-list] .empty-title"), "No favorites yet");
    await desk.page.click(() => [...document.querySelectorAll("[data-market-list-box] button")].find((b) => /^★/.test(b.textContent.trim())));
    await desk.frame();
    // a class with no market names it
    await desk.press("^Spot", "[data-market-classes]");
    assert.ok((await desk.count("[data-market-list] [data-market-row]")) >= 1, "spot has markets in the sandbox");
    assert.deepEqual(errors(), []);
  });

  // ---- 3. the book, the DOM, the tape and the one leverage control

  test(`${at}: the order book, the DOM and the tape use the palette's bids and asks, a centred spread row and one leverage control`, { skip }, async () => {
    await openDesk(size);
    // BOOK
    await leftView(size, "book");
    await desk.page.waitFor(() => document.querySelectorAll("[data-book-row]").length > 4, { what: "the book" });
    const book = await desk.page.evaluate(() => {
      const colour = (el) => getComputedStyle(el).color.match(/\d+/g).slice(0, 3).map(Number);
      const ask = document.querySelector('[data-book-row][data-book-side="ask"] .num');
      const bid = document.querySelector('[data-book-row][data-book-side="bid"] .num');
      const spread = document.querySelector("[data-book-spread]");
      const cells = [...spread.children];
      const widths = cells.map((c) => c.getBoundingClientRect().width);
      return {
        ask: colour(ask),
        bid: colour(bid),
        askNumeric: getComputedStyle(ask).fontVariantNumeric,
        align: cells.map((c) => getComputedStyle(c).textAlign),
        spread: Math.max(...widths) - Math.min(...widths),
        words: cells.map((c) => c.firstElementChild.textContent.trim()),
        centred: Math.abs(cells[1].getBoundingClientRect().left + cells[1].getBoundingClientRect().width / 2 - (spread.getBoundingClientRect().left + spread.getBoundingClientRect().width / 2)) <= 1.5,
        value: colour(cells[0].lastElementChild),
        label: colour(cells[0].firstElementChild),
      };
    });
    assert.ok(isColour(book.ask, ASK_RGB, 2) && isColour(book.bid, BID_RGB, 2), `asks in the palette's red, bids in its green: ${book.ask} ${book.bid}`);
    assert.match(book.askNumeric, /tabular-nums/);
    assert.deepEqual(book.align, ["center", "center", "center"], "the spread row is centred");
    assert.ok(book.spread <= 2 && book.centred, "three equal columns, the middle one in the middle");
    assert.deepEqual(book.words, ["Spread", "Mark", "Mark - Oracle"]);
    assert.ok(book.value.reduce((a, b) => a + b) > book.label.reduce((a, b) => a + b), "the value is brighter than its name");
    // one leverage control: the ticket's; the book's head says it as plain text while a ticket is on screen
    const leverage = () =>
      desk.page.evaluate(() => {
        const readout = document.querySelector("aside [data-leverage-readout]");
        return {
          buttons: document.querySelectorAll("[data-leverage-button]").length,
          buttonsInBook: document.querySelectorAll("aside [data-leverage-button]").length,
          readout: readout ? { text: readout.textContent.trim(), title: readout.title, tag: readout.tagName, color: getComputedStyle(readout).color, caret: /▾/.test(readout.textContent) } : null,
          ticket: document.getElementById("maker-start") !== null,
        };
      });
    let lev = await leverage();
    assert.equal(lev.ticket, true, "the ticket is on screen");
    assert.equal(lev.buttons, 1, "one leverage button on the page");
    assert.equal(lev.buttonsInBook, 0, "none in the book's head");
    assert.deepEqual([lev.readout?.text, lev.readout?.title, lev.readout?.tag, lev.readout?.caret], ["10x · Cross", "Leverage and margin mode of this market. Cross: the whole account backs the position. Isolated: only the margin put on it can be lost. Change it in ORDER ENTRY.", "SPAN", false]);
    assert.ok(same(lev.readout.color.match(/\d+/g).slice(0, 3).map(Number), FG_DIM), `level 2 text: ${lev.readout.color}`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("aside [data-leverage-readout]").closest("button")), null, "not a button");
    await audit(`${at}: BOOK`, "aside[data-left-column]");
    await shot(`secondary-book-${at}`);
    // a main tab without the ticket: the book keeps its own control, and the page still has one
    await desk.press("^HIP-3 Guard", 'nav[aria-label="Main tabs"]');
    await waitFor(() => document.getElementById("maker-start") === null, "the ticket gone");
    await desk.run(2);
    lev = await leverage();
    assert.equal(lev.ticket, false);
    assert.equal(lev.buttons, 1, "still one leverage button on the page");
    assert.equal(lev.buttonsInBook, 1, "it is the book's own");
    assert.equal(lev.readout, null);
    await desk.press("^Smart Maker", 'nav[aria-label="Main tabs"]');
    await waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("aside [data-leverage-readout]") !== null, "the ticket back");

    // DOM
    await leftView(size, "dom");
    await desk.page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 8, { what: "the ladder" });
    const ladder = await desk.page.evaluate(() => {
      const colour = (el) => getComputedStyle(el).color.match(/\d+/g).slice(0, 3).map(Number);
      const bid = document.querySelector("[data-ladder-row] .text-bid");
      const ask = document.querySelector("[data-ladder-row] .text-side-sell");
      const chip = document.querySelector("[data-one-click-chip]");
      return { bid: bid && colour(bid), ask: ask && colour(ask), chip: chip.className, chipHeight: chip.getBoundingClientRect().height };
    });
    assert.ok(ladder.bid && isColour(ladder.bid, BID_RGB, 2), `the best bid in the palette's green: ${ladder.bid}`);
    assert.ok(ladder.ask && isColour(ladder.ask, ASK_RGB, 2), `the best ask in the palette's red: ${ladder.ask}`);
    assert.match(ladder.chip, /\bbtn\b/, "the 1-click row is the design system's button");
    assert.ok(ladder.chipHeight >= 20 && ladder.chipHeight <= 24);
    await audit(`${at}: DOM`, "aside[data-left-column]");
    await shot(`secondary-dom-${at}`);

    // TAPE, and a whale filter that hides everything: the empty state with its one button
    await leftView(size, "tape");
    await desk.page.waitFor(() => document.querySelector("[data-whale-filter]") !== null, { what: "the whale filter" });
    await audit(`${at}: TAPE`, "aside[data-left-column]");
    await shot(`secondary-tape-${at}`);
    await desk.typeInto("[data-whale-custom]", "1000000000");
    await waitFor(() => document.querySelector("[data-whale-empty]") !== null, "the empty tape");
    assert.match(await text("[data-whale-empty]"), /^No print of \$1000M or more among the last \d+ the tape holds$/);
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-empty-state]").length > 0 && document.querySelector("[data-whale-show-all]")?.textContent.trim()), "Show every print");
    await audit(`${at}: TAPE, nothing passes`, "aside[data-left-column]");
    await shot(`secondary-tape-empty-${at}`);
    await click("[data-whale-show-all]");
    await waitFor(() => document.querySelector("[data-whale-empty]") === null, "the tape back");
    assert.deepEqual(errors(), []);
  });

  // ---- 4. X-Ray

  test(`${at}: X-Ray has empty states with their one next action, a dossier that Esc closes and no layout defect`, { skip }, async () => {
    await openDesk(size);
    await leftView(size, "xray");
    await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, { what: "the X-Ray tape" });
    await audit(`${at}: X-Ray tape`, "aside[data-left-column]", { allowNested: ["[data-xray-rows]"] });
    await shot(`secondary-xray-${at}`);
    // a filter that hides every order
    await desk.typeInto("[data-xray-size-custom]", "999999999999");
    await waitFor(() => document.querySelector("[data-xray-empty]") !== null, "the empty tape");
    assert.match(await text("[data-xray-empty]"), /^No order matches the filter \(\d+ hidden: under \$999,999,999,999\)$/);
    assert.equal(await text("[data-empty-state=xray] .empty-hint"), "Widen the filters to see them.");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-clear-filters]")?.textContent.trim()), "Show every order");
    await audit(`${at}: X-Ray, nothing passes`, "aside[data-left-column]");
    await shot(`secondary-xray-empty-${at}`);
    await click("[data-xray-clear-filters]");
    await waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, "the tape back");
    // the dossier of an account opens in the card and Esc closes it
    await click("[data-xray-row]");
    await waitFor(() => document.querySelector("[data-dossier]") !== null, "the dossier");
    await desk.run(4);
    await desk.settled();
    await audit(`${at}: the dossier`, "[data-dossier]", { allowNested: ["[data-dossier-body]"] });
    await shot(`secondary-dossier-${at}`);
    await desk.key("Escape");
    await waitFor(() => document.querySelector("[data-dossier]") === null, "the dossier closed");
    // WALLETS: nothing watched, nothing found
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "xray" ? { ...out, whales: [] } : out;
      };
    });
    await desk.page.click(() => [...document.querySelectorAll("[data-xray-header] button")].find((b) => /^wallets$/i.test(b.textContent.trim())));
    await waitFor(() => document.querySelector("[data-xray-wallets]") !== null, "the wallets view");
    await desk.run(40);
    await waitFor(() => document.querySelector("[data-empty-state=watching]") !== null && document.querySelector("[data-empty-state=found]") !== null, "both empty states");
    assert.equal(await text("[data-empty-state=watching] .empty-title"), "Nothing watched yet");
    assert.equal(await text("[data-empty-state=found] .empty-title"), "No large account found yet");
    await audit(`${at}: X-Ray wallets, empty`, "aside[data-left-column]", { allowNested: ["[data-xray-wallets]"] });
    await shot(`secondary-xray-wallets-${at}`);
    // the settings and the add form are settings cards
    assert.ok((await desk.count("[data-xray-settings].set-card, [data-xray-add].set-card")) === 2, "two settings cards");
    assert.deepEqual(errors(), []);
  });

  // ---- 5. Cash & Carry and Pairs

  test(`${at}: Pairs and Cash & Carry say Anti-Snipe Shield, show No pair open, tile their numbers and keep one scroller per column`, { skip }, async () => {
    await openDesk(size, { labs: true });
    await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
    await desk.run(6);
    const words = await desk.page.evaluate(() => document.body.innerText);
    assert.doesNotMatch(words, /anti-toxic|toxic shield/i, "no Anti-Toxic anywhere on the screen");
    assert.match(words, /Anti-Snipe (ON|OFF)/, "the readout never says Shield ON while the feeds are off");
    assert.doesNotMatch(words, /Shield\s*ON\b/i);
    // the switch itself lives in the folded Execution tuning: its own name says Shield in full
    await desk.page.evaluate(() => {
      const fold = document.querySelector('[data-ticket-group="pairs-execution"] [aria-expanded="false"]');
      if (fold) fold.click();
    });
    await waitFor(() => /Anti-Snipe Shield on leg A/.test(document.querySelector("main").innerText), "the switch's own name");
    await audit(`${at}: Pairs`, "main", { nested: false });
    await shot(`secondary-pairs-${at}`);
    // no legs, no pair: the empty state of the card that stands for the pair
    await desk.typeInto('input[list="markets"]', "");
    await waitFor(() => document.querySelector("[data-empty-state=pair-ready]") !== null, "the empty state");
    assert.equal(await text("[data-empty-state=pair-ready] .empty-title"), "No pair open");
    assert.ok((await text("[data-empty-state=pair-ready] .empty-hint")).length > 20);
    await audit(`${at}: Pairs, no pair`, "main", { nested: false });
    await shot(`secondary-pairs-empty-${at}`);
    await desk.typeInto('input[list="markets"]', "xyz:NVDA");
    // the same card in Cash & Carry
    await desk.press("^Spot-Perp Carry$", "main");
    await desk.run(6);
    assert.doesNotMatch(await desk.page.evaluate(() => document.body.innerText), /anti-toxic/i);
    await audit(`${at}: Cash & Carry`, "main", { nested: false });
    await shot(`secondary-carry-${at}`);
    // a pair opens: its numbers are tiles (the name at the faint level, the value brighter) and nothing is clipped
    await desk.press("^Spread$", "main");
    await desk.run(2);
    await desk.press("^Open pair", "main");
    await waitFor(() => document.querySelector("[data-pair-ledger]") !== null && document.querySelector("[data-pair-hedge-tiles]") !== null, "the pair card");
    await desk.run(8);
    const tiles = await desk.page.evaluate(() => {
      const colour = (el) => getComputedStyle(el).color.match(/\d+/g).slice(0, 3).map(Number);
      const tile = [...document.querySelectorAll("[data-pair-ledger] > div")].find((el) => el.firstElementChild.textContent === "Fees");
      return { count: document.querySelectorAll("[data-pair-ledger] > div").length, hedges: document.querySelectorAll("[data-pair-hedge-tiles] > div").length, label: colour(tile.firstElementChild), value: colour(tile.lastElementChild), numeric: getComputedStyle(tile.lastElementChild).fontVariantNumeric, figures: /^"?Inter\b/.test(getComputedStyle(tile.lastElementChild).fontFamily) };
    });
    assert.deepEqual([tiles.count, tiles.hedges], [6, 4]);
    assert.ok(same(tiles.label, FG_FAINT), `the name of a tile is level 3: ${tiles.label}`);
    assert.ok(same(tiles.value, FG_STRONG), `its value is level 1: ${tiles.value}`);
    assert.match(tiles.numeric, /tabular-nums/);
    assert.ok(tiles.figures, "the value in the font of the numbers");
    await audit(`${at}: a pair card`, "main", { nested: false });
    await shot(`secondary-pair-card-${at}`);
    assert.deepEqual(errors(), []);
  });

  // ---- 6. Edge Radar

  test(`${at}: the Edge Radar keeps one vertical scroller, an even class control and says when nothing passes the filter`, { skip }, async () => {
    await openDesk(size, { labs: true });
    await desk.mainTab("Edge Radar", "EDGE RADAR");
    await desk.page.waitFor(() => document.querySelector("[data-radar-table] table tbody tr") !== null, { what: "the radar's rows" });
    await desk.run(4);
    const klass = await desk.page.evaluate(() => {
      const group = document.querySelector("[data-radar-class]");
      const widths = [...group.children].map((k) => k.getBoundingClientRect().width);
      return { even: group.classList.contains("seg-even"), spread: Math.max(...widths) - Math.min(...widths) };
    });
    assert.ok(klass.even && klass.spread <= 2, `the class control: ${klass.spread} px apart`);
    assert.ok((await verticalScrollers("main")).filter((name) => !/^(task-box)/.test(name)).length <= 1, `one vertical scroller in the radar: ${await verticalScrollers("main")}`);
    await audit(`${at}: Edge Radar`, "main", { nested: true });
    await shot(`secondary-radar-${at}`);
    // nothing passes the filter
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "radar" ? { ...out, carry: [], radar: { ...out.radar, arbs: [], dislocations: [], funding: [], thin: [] } } : out;
      };
    });
    await desk.run(24);
    await waitFor(() => document.querySelector("[data-radar-table] [data-empty-state=radar]") !== null, "the empty table");
    assert.equal(await text("[data-radar-table] [data-empty-state=radar] .empty-title"), "No cross-deployer gap in this view");
    assert.ok(await desk.page.evaluate(() => document.querySelector("[data-empty-state=carry] .empty-title")?.textContent === "No carry to show"));
    await audit(`${at}: Edge Radar, empty`, "main", { nested: true });
    await shot(`secondary-radar-empty-${at}`);
    await desk.press("^Oracle dislocation", "main");
    assert.equal(await text("[data-radar-table] [data-empty-state=radar] .empty-title"), "No market passes this filter");
    assert.ok((await text("[data-radar-table] [data-empty-state=radar] .empty-hint")).length > 10);
    assert.deepEqual(errors(), []);
  });

  // ---- 7. L2 Replay Lab, Desks / Copy

  test(`${at}: the L2 Replay Lab with no recording says so; Desks / Copy have their empty states and one dialog that Esc closes`, { skip }, async () => {
    // no recording: the folder is empty
    await desk.open({ width: size[0], height: size[1], labs: true });
    await GOT_IT();
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = (route, data) => (route === "/api/l2/recordings" && data ? { ...data, recordings: [] } : undefined)));
    await desk.run(4);
    await desk.bottomTab("^Scripts$");
    await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library", timeout: 30_000 });
    await desk.press("^Backtest$", "[data-script-side]");
    await desk.page.waitFor(() => document.querySelector("[data-replay-lab]") !== null, { what: "the lab" });
    await click("[data-replay-lab-toggle]");
    await waitFor(() => document.querySelector("[data-l2-no-recordings]") !== null, "the empty folder");
    assert.equal(await text("[data-empty-state=l2-recordings] .empty-title"), "No recording loaded");
    assert.match(await text("[data-empty-state=l2-recordings] .empty-hint"), /Press Record L2 above/);
    assert.ok(await desk.page.evaluate(() => /elevated|bg-elevated/.test(document.querySelector("[data-replay-lab]").className)), "the lab is an elevated block");
    await audit(`${at}: the L2 Replay Lab, empty`, "[data-script-side]", { probe: false, allowNested: ["[data-script-side]"] });
    // the empty folder is under the fold of the Backtest column at 1280x720: scrolled into view for the picture
    await desk.page.evaluate(() => document.querySelector("[data-l2-no-recordings]").scrollIntoView({ block: "center" }));
    await shot(`secondary-replay-empty-${at}`);
    // with the recording of the sandbox
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
    await desk.open({ width: size[0], height: size[1], labs: true });
    await GOT_IT();
    await desk.run(4);
    await desk.bottomTab("^Scripts$");
    await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library", timeout: 30_000 });
    await desk.press("^Backtest$", "[data-script-side]");
    await click("[data-replay-lab-toggle]");
    await desk.page.waitFor(() => document.querySelector("[data-l2-recording]") !== null, { what: "the recording" });
    await audit(`${at}: the L2 Replay Lab`, "[data-script-side]", { probe: false, allowNested: ["[data-script-side]"] });
    await desk.page.evaluate(() => document.querySelector("[data-l2-recording]").scrollIntoView({ block: "center" }));
    await shot(`secondary-replay-${at}`);

    // Desks / Copy: two saved accounts, a second desk in the background, the dialog that stops it
    const A = "0x00000000000000000000000000000000000000c9";
    const B = "0x00000000000000000000000000000000000000b1";
    await desk.open({ width: size[0], height: size[1], labs: false });
    await GOT_IT();
    await desk.page.evaluate(
      (accounts) => {
        const box = window.__KERF_SANDBOX__;
        const was = box.mangle;
        box.mangle = (message) => {
          const out = was ? was(message) : message;
          return out.t === "hello" ? { ...out, accounts, account: accounts[0].address } : out;
        };
        const core = box.desk();
        core.send(core.hello());
      },
      [
        { name: "Main desk", address: A },
        { name: "Scalps", address: B },
      ],
    );
    await desk.run(4);
    await desk.bottomTab("^Desks");
    await waitFor(() => document.querySelector("[data-desks-panel]") !== null, "the DESKS tab");
    await waitFor(() => document.querySelector("[data-copy]") !== null && document.querySelector("[data-empty-state=copy-followers]") !== null, "the copy block");
    assert.equal(await text("[data-empty-state=copy-followers] .empty-title"), "No follower yet");
    await audit(`${at}: Desks`, "[data-desks-panel]", { probe: false, nested: false });
    await shot(`secondary-desks-${at}`);
    await desk.post("/api/desks/start", { address: B });
    await desk.run(6);
    await waitFor(() => [...document.querySelectorAll("[data-desk] button")].some((b) => /^Stop$/.test(b.textContent.trim())), "a Stop button");
    await desk.page.click(() => [...document.querySelectorAll("[data-desk] button")].find((b) => /^Stop$/.test(b.textContent.trim())));
    await waitFor(() => document.querySelector(".modal") !== null, "the dialog");
    const dialog = await desk.page.evaluate(() => {
      const modal = document.querySelector(".modal");
      const buttons = [...modal.querySelectorAll(".modal-ft button")].map((b) => b.textContent.trim());
      return { count: document.querySelectorAll(".modal").length, title: modal.querySelector(".modal-title")?.textContent, buttons, role: modal.getAttribute("role"), foot: modal.querySelector(".modal-ft") !== null };
    });
    assert.equal(dialog.count, 1, "one .modal");
    assert.equal(dialog.title, "Stop this desk");
    assert.deepEqual(dialog.buttons, ["Cancel", "Stop desk"], "Cancel on the left of the one main button");
    assert.equal(dialog.role, "dialog");
    await audit(`${at}: the stop dialog`, ".modal", { probe: false });
    await shot(`secondary-desks-dialog-${at}`);
    await desk.key("Escape");
    await waitFor(() => document.querySelector(".modal") === null, "the dialog closed");
    assert.deepEqual(errors(), []);
  });

  // ---- 8. the command palette

  test(`${at}: the command palette has the surface of a dialog, never scrolls sideways and keeps every label inside its row`, { skip }, async () => {
    await openDesk(size, { labs: true });
    await desk.palette("");
    await desk.page.waitFor(() => document.querySelectorAll("[data-overlay] [data-command]").length > 20, { what: "the whole list" });
    const palette = await desk.page.evaluate(() => {
      const card = document.querySelector('[data-overlay] [role="dialog"]');
      const list = document.getElementById("palette-list");
      const rgb = (value) => value.match(/\d+/g).slice(0, 3).map(Number);
      const style = getComputedStyle(card);
      const rows = [...list.querySelectorAll("[data-command]")];
      const outside = rows.filter((row) => {
        const box = row.getBoundingClientRect();
        return [...row.querySelectorAll("span")].some((span) => span.getBoundingClientRect().width > 0 && (span.getBoundingClientRect().left < box.left - 1 || span.getBoundingClientRect().right > box.right + 1));
      });
      const wide = rows.filter((row) => row.scrollWidth > row.clientWidth + 1);
      return { surface: rgb(style.backgroundColor), border: rgb(style.borderTopColor), radius: style.borderTopLeftRadius, scrollX: [list.scrollWidth, list.clientWidth], rows: rows.length, outside: outside.map((r) => r.textContent.slice(0, 60)), wide: wide.map((r) => r.textContent.slice(0, 60)), cardLeft: card.getBoundingClientRect().left, cardRight: card.getBoundingClientRect().right };
    });
    assert.ok(same(palette.surface, PANEL), `the panel surface: ${palette.surface}`);
    assert.ok(same(palette.border, LINE_STRONG), `the dialog's border: ${palette.border}`);
    assert.equal(palette.radius, "10px", "the card's radius");
    assert.ok(palette.scrollX[0] <= palette.scrollX[1] + 1, `the list does not scroll sideways: ${palette.scrollX}`);
    assert.deepEqual(palette.outside, [], "no label reaches out of its row");
    assert.deepEqual(palette.wide, [], "no row is wider than its box");
    assert.ok(palette.rows > 20);
    assert.ok(palette.cardLeft >= 0 && palette.cardRight <= size[0]);
    await shot(`secondary-palette-${at}`);
    // a long hint: the row truncates it and says it whole in a tooltip
    await desk.palette("key levels");
    const long = await desk.page.evaluate(() => {
      const row = document.querySelector('[data-overlay] [data-command="chart:levels"]');
      if (!row) return null;
      const box = row.getBoundingClientRect();
      const spans = [...row.querySelectorAll("span")];
      return { title: row.title, inside: spans.every((s) => s.getBoundingClientRect().right <= box.right + 1), scroll: row.scrollWidth <= row.clientWidth + 1 };
    });
    assert.ok(long, "the Key Levels row is listed");
    assert.ok(long.inside && long.scroll, "inside its row");
    assert.match(long.title, /PDH \/ PDL/, "the whole hint is the tooltip");
    // nothing matches: its own words
    await desk.palette("zzqqxx");
    assert.equal(await text('[data-overlay] [role="listbox"] .text-value'), 'Nothing matches "zzqqxx"');
    // Esc closes it
    await desk.key("Escape");
    await waitFor(() => document.querySelector("[data-overlay] #palette-list") === null, "the palette closed");
    assert.deepEqual(errors(), []);
  });
}

// ---- 9. the words of these files

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILES = [
  "MarketPanel", "DomLadder", "BookSignals", "FlowSignals", "XrayPanel", "WalletDossier", "WhaleCard", "WhaleFilter", "FootprintTable", "PairsPanel", "PairLedger", "LeggingRisk", "funding",
  "SpreadBar", "ReplayLab", "ReplayPaper", "RadarPanel", "DesksPanel", "CopyLead", "CommandPalette",
].map((name) => `src/components/${name}.tsx`).concat(["src/carry.ts"]);
const BANNED = /\b(delve|seamless(ly)?|empower|supercharge|elevate|cutting-edge|next-generation|institutional-grade|game-changer|revolutioniz\w*|robust|comprehensive|effortless(ly)?)\b|anti-toxic|toxic shield|\bopen source\b|\bGPL\b/i;

/** The lines of a source file that are not comments: what is left holds the strings a user reads. */
const codeLines = (file) =>
  readFileSync(path.join(UI, file), "utf8")
    .split(/\r?\n/)
    .map((line, i) => ({ line, no: i + 1 }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .map(({ line, no }) => ({ no, line: line.replace(/\/\/ .*$/, "").replace(/\{\/\*.*?\*\/\}/g, "") }));

test("the strings of the secondary screens use none of the banned words, no long dash as sentence glue and one name for the shield", () => {
  const found = [];
  for (const file of FILES) {
    for (const { no, line } of codeLines(file)) {
      if (BANNED.test(line)) found.push(`${file}:${no}: ${line.trim().slice(0, 100)}`);
      // the long dash as glue between two words ("a — b", "a – b"); a lone dash standing for "no value" is the desk's placeholder
      if (/\w\s[—–]\s\w/.test(line)) found.push(`${file}:${no}: long dash: ${line.trim().slice(0, 100)}`);
    }
  }
  assert.deepEqual(found, []);
});
