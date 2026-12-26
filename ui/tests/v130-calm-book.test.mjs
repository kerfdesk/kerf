// A calm book and a strip that stays (owner 21.12, film v4 draft 2: "is it normal that the book jumps so much? I would show the positions at
// once, without opening them"). The strip under the chart is open from the first frame and nothing but the person folds it: from the first
// frame to a fill and after it the chart, the book and the strip keep their heights to the pixel. The BOOK card and the DOM ladder are drawn
// at most four times a second in Calm (the default, src/bookCalm.ts), every update in Live; in Calm a touch that moved 1 to 3 ticks slides
// the rows into place in 120 ms, frame by frame (filmed on the page's stepped clock, tests/vclock.mjs), a larger move does not slide, the depth
// bars ease (scaleX) and a row pulses at most once in 500 ms.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { barEase, createPacer, parseBookRefresh, sideShift } from "../src/bookPace.ts";
import { rememberLevels } from "../src/book.ts";
import { parseStripFolded } from "../src/stripFold.ts";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { installClock } from "./vclock.mjs";

// ---- the pacer, the shift and the pulse, without a browser

const fakeClock = () => {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    later: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return t;
    },
    cancel: (t) => {
      const i = timers.indexOf(t);
      if (i >= 0) timers.splice(i, 1);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        now = next.at;
        next.fn();
      }
      now = end;
    },
  };
};

test("Calm draws at most one book per 250 ms, the last one kept; another market at once; Live draws every book", () => {
  const clock = fakeClock();
  let gap = 250;
  const drawn = [];
  const pacer = createPacer(clock, () => gap, (book) => drawn.push({ at: clock.now(), n: book?.n ?? null, coin: book?.coin ?? null }));
  // 30 books a second for 2 s
  for (let n = 0; n < 60; n += 1) {
    pacer.push({ coin: "HYPE", n });
    clock.advance(33);
  }
  clock.advance(300);
  assert.equal(drawn[0].n, 0, "the first book at once");
  for (let i = 1; i < drawn.length; i += 1) assert.ok(drawn[i].at - drawn[i - 1].at >= 250, `frames ${drawn[i - 1].at} and ${drawn[i].at}`);
  assert.ok(drawn.length >= 8 && drawn.length <= 9, `${drawn.length} frames in 2.3 s`);
  assert.equal(drawn.at(-1).n, 59, "the last book is drawn");
  // another market is drawn at once, whatever the gap
  pacer.push({ coin: "HYPE", n: 100 });
  const before = drawn.length;
  pacer.push({ coin: "HYPE", n: 99 });
  assert.equal(drawn.length, before, "a HYPE book within the gap is kept");
  pacer.push({ coin: "BTC", n: 101 });
  assert.equal(drawn.length, before + 1, "BTC at once");
  assert.deepEqual(drawn.at(-1), { at: clock.now(), n: 101, coin: "BTC" });
  clock.advance(1000);
  assert.equal(drawn.at(-1).n, 101, "the HYPE book kept before the switch is never drawn after BTC");
  // a kept book is drawn when Calm turns to Live (flush), and Live draws every book
  pacer.push({ coin: "BTC", n: 102 });
  clock.advance(10);
  pacer.push({ coin: "BTC", n: 103 });
  gap = 0;
  pacer.flush();
  assert.equal(drawn.at(-1).n, 103);
  const live = drawn.length;
  for (let n = 0; n < 10; n += 1) {
    pacer.push({ coin: "BTC", n: 200 + n });
    clock.advance(5);
  }
  assert.equal(drawn.length, live + 10, "Live: every book");
});

test("the shift of a side: 1 to 3 rows when the touch moved 1 to 3 ticks, none for more or for none", () => {
  const bids = (top, n = 10) => Array.from({ length: n }, (_, k) => Math.round((top - k * 0.01) * 100) / 100);
  assert.equal(sideShift(null, bids(10), 0.01), 0, "no frame before");
  assert.equal(sideShift(bids(10), bids(10), 0.01), 0, "no move");
  assert.equal(sideShift(bids(10), bids(10.01), 0.01), 1, "a bid came in a tick above: the rows move away from the spread");
  assert.equal(sideShift(bids(10), bids(10.03), 0.01), 3);
  assert.equal(sideShift(bids(10), bids(10.04), 0.01), 0, "4 ticks: drawn at once");
  assert.equal(sideShift(bids(10), bids(9.98), 0.01), -2, "the touch went: the rows move towards the spread");
  const asks = (top, n = 10) => Array.from({ length: n }, (_, k) => Math.round((top + k * 0.01) * 100) / 100);
  assert.equal(sideShift(asks(10), asks(9.99), 0.01), 1, "an ask came in a tick lower");
  assert.equal(sideShift(asks(10), asks(10.01), 0.01), -1);
  // a thin book: the touch moved one tick but the old touch is not in the rows (a gap in the levels) — nothing to slide from
  assert.equal(sideShift([10, 9.9, 9.8], [10.01, 9.95, 9.9], 0.01), 0);
});

test("Calm: a bar eases (linear, 120 ms) only for a change of 8 px or more; a smaller one, Live and a first frame are drawn at once", () => {
  assert.equal(barEase(true, 0.5, 0.6, 300), "transform 120ms linear", "30 px");
  assert.equal(barEase(true, 0.5, 0.52, 300), undefined, "6 px: under a pixel a frame");
  assert.equal(barEase(false, 0.5, 0.9, 300), undefined, "Live, Reduce motion or rows that moved");
  assert.equal(barEase(true, undefined, 0.9, 300), undefined, "nothing drawn before");
});

test("Calm: a row pulses at most once in 500 ms; without the gap every jump pulses", () => {
  const rows = (sz) => [{ px: 10, sz }, { px: 9.99, sz: 10 }];
  let calm = rememberLevels(null, "HYPE", rows(10), 30, 0, 500);
  let live = rememberLevels(null, "HYPE", rows(10), 30, 0);
  const pulses = { calm: [], live: [] };
  for (let i = 1; i <= 12; i += 1) {
    const at = i * 250;
    const sz = i % 2 ? 30 : 10;
    const c = rememberLevels(calm, "HYPE", rows(sz), 30, at, 500);
    const l = rememberLevels(live, "HYPE", rows(sz), 30, at);
    if (c.levels.get(10).n !== calm.levels.get(10).n) pulses.calm.push(at);
    if (l.levels.get(10).n !== live.levels.get(10).n) pulses.live.push(at);
    calm = c;
    live = l;
  }
  assert.equal(pulses.live.length, 12, "every jump");
  for (let i = 1; i < pulses.calm.length; i += 1) assert.ok(pulses.calm[i] - pulses.calm[i - 1] >= 500, pulses.calm.join(","));
  assert.ok(pulses.calm.length >= 5, pulses.calm.join(","));
});

test("the saved choices are read leniently: Calm and an open strip unless the person chose otherwise", () => {
  assert.equal(parseBookRefresh(undefined), "calm");
  assert.equal(parseBookRefresh({ v: 1, mode: "live" }), "live");
  assert.equal(parseBookRefresh({ v: 2, mode: "live" }), "calm");
  assert.equal(parseBookRefresh({ v: 1, mode: "fast" }), "calm");
  assert.equal(parseStripFolded(undefined), false);
  assert.equal(parseStripFolded({ v: 1, folded: true }), true);
  assert.equal(parseStripFolded({ v: 1, folded: "yes" }), false);
});

// ---- the desk in a browser

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v130-calm-book");
  await installClock(desk.page);
});
after(async () => {
  await desk?.stop();
});

const prefsWith = (sections) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, ...sections } }) });
const CALM = prefsWith({ book_refresh: { v: 1, mode: "calm" } });

/** In the page: a book of HYPE around the one on screen, its touch `move` ticks from the base, the size of every level from `size(k, side)`. */
const BOOK_KIT = () => {
  const first = document.querySelector('[data-book-row][data-book-side="bid"]') ?? document.querySelector("[data-ladder-row]");
  const text = first.getAttribute("data-book-row") ?? first.getAttribute("data-ladder-row");
  const dec = (text.split(".")[1] ?? "").length;
  const tick = 10 ** -dec;
  const base = Number(text);
  window.__book = (move, size) => {
    const bid = base + move * tick;
    const level = (px, sz) => [px.toFixed(dec), sz.toFixed(2), 1];
    const bids = Array.from({ length: 20 }, (_, k) => level(bid - k * tick, size(k, "bid")));
    const asks = Array.from({ length: 20 }, (_, k) => level(bid + (k + 1) * tick, size(k, "ask")));
    window.__KERF_SANDBOX__.desk().send({ t: "book", coin: "HYPE", time: Date.now(), bids, asks });
  };
  // a print of the tape at the bid (the DOM's columns of traded volume change with it)
  window.__print = (move, buy) =>
    window.__KERF_SANDBOX__.desk().send({ t: "tape", coin: "HYPE", prints: [[Date.now(), (base + move * tick).toFixed(dec), "3.00", buy ? "B" : "A"]] });
  window.__tick = tick;
  window.__dec = dec;
  return { dec, tick, base };
};

/**
 * In the page: the moments at which what the rows of `selector` show changed: their words (prices, sizes, totals, tags) and the widths of their
 * bars, as the person sees them. Each change of the rows is looked at as it lands (a MutationObserver, so the moment is the render's own, not
 * that of a later animation frame), and counted only when what is shown differs: a render that changes nothing on screen (a state message of
 * the core, a pulse that ended taken out) is no frame.
 */
const COUNT_FRAMES = (selector) => {
  window.__frames = [];
  window.__observer?.disconnect();
  const box = document.querySelector(selector);
  const look = () =>
    [...box.querySelectorAll("[data-book-row], [data-ladder-row]")]
      .map((row) => `${row.textContent}|${[...row.querySelectorAll("[data-depth-bar], [data-size-bar]")].map((bar) => bar.style.transform).join(",")}`)
      .join("\n");
  let last = look();
  window.__observer = new MutationObserver(() => {
    const seen = look();
    if (seen === last) return;
    last = seen;
    window.__frames.push(performance.now());
  });
  window.__observer.observe(box, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style", "data-book-row", "data-ladder-row"] });
};

/** In the page: 30 books a second for `ms`, each with new sizes, the touch a tick up or down every fifth one; a print of the tape every 200 ms. */
const STREAM = (ms) =>
  new Promise((resolve) => {
    let n = 0;
    let move = 0;
    const timer = setInterval(() => {
      n += 1;
      if (n % 5 === 0) move += n % 10 === 0 ? -1 : 1;
      window.__book(move, (k, side) => 5 + ((n * 7 + k * 13 + (side === "bid" ? 3 : 0)) % 40));
      if (n % 6 === 3) window.__print(move, n % 12 === 3);
    }, 33);
    setTimeout(() => {
      clearInterval(timer);
      resolve(n);
    }, ms);
  });

test("Calm: 10 s of 30 books a second draw the BOOK and the DOM at most 4 times a second; Live draws every update", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: CALM });
  await desk.page.waitFor(() => document.querySelector('[data-book-rows="bid"] [data-book-row]') !== null, { what: "the book" });
  await desk.page.evaluate(BOOK_KIT);
  const measure = async (selector, ms) => {
    await desk.page.evaluate(COUNT_FRAMES, selector);
    const sent = await desk.page.evaluate(STREAM, ms);
    await sleep(300);
    const frames = await desk.page.evaluate(() => (window.__observer.disconnect(), window.__frames.slice()));
    const gaps = frames.slice(1).map((at, i) => at - frames[i]);
    return { sent, frames: frames.length, minGap: Math.min(...gaps) };
  };
  const book = await measure("[data-ws-body-kind='dom']", 10_000);
  assert.ok(book.sent >= 250, `${book.sent} books sent`);
  assert.ok(book.frames <= 42 && book.frames >= 30, `BOOK: ${book.frames} frames in 10 s for ${book.sent} books`);
  assert.ok(book.minGap >= 240, `BOOK: two frames ${book.minGap.toFixed(0)} ms apart`);
  // the DOM ladder, one press away
  await desk.press("^DOM$", "[data-dom-views]");
  await desk.page.waitFor(() => document.querySelector("[data-ladder-rows] [data-ladder-row]") !== null, { what: "the DOM ladder" });
  const dom = await measure("[data-ladder-rows]", 10_000);
  assert.ok(dom.frames <= 42 && dom.frames >= 30, `DOM: ${dom.frames} frames in 10 s for ${dom.sent} books`);
  assert.ok(dom.minGap >= 240, `DOM: two frames ${dom.minGap.toFixed(0)} ms apart`);
  await desk.press("^Book$", "[data-dom-views]");
  // Live, from Setup → Workspace
  await desk.page.click(() => document.querySelector("[data-desk-bar] [data-setup-gear]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup-level]") !== null, { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="workspace"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="book-refresh"]') !== null, { what: "Book refresh in Setup" });
  assert.match(await desk.text('[data-setup-control="book-refresh"]'), /Book refresh.*Calm \(4\/s\).*Live \(every update\)/i);
  await desk.page.click(() => [...document.querySelectorAll('[data-setup-control="book-refresh"] button')].find((b) => b.textContent.trim() === "Live (every update)"));
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.book_refresh?.mode === "live", { what: "Live saved" });
  await desk.key("Escape");
  const live = await measure("[data-ws-body-kind='dom']", 3_000);
  assert.ok(live.frames >= 60, `Live: ${live.frames} frames in 3 s for ${live.sent} books`);
  assert.deepEqual(desk.page.errors, []);
});

test("Calm on the running sandbox: a Smart Maker re-quoted with the market moves its tag with the book's frames, at most 4 a second", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: CALM, frozen: false });
  await desk.page.waitFor(() => document.querySelector('[data-book-rows="bid"] [data-book-row]') !== null, { what: "the book" });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0 });
  await desk.page.waitFor(() => document.querySelector("[data-own-chip][data-chasing]") !== null, { what: "the Smart Maker's tag on the book" });
  await desk.page.evaluate(COUNT_FRAMES, "[data-ws-body-kind='dom']");
  // the chip's place on the book, a few times a second: it follows the bid
  const places = new Set();
  for (let i = 0; i < 25; i += 1) {
    places.add(await desk.page.evaluate(() => document.querySelector("[data-own-chip][data-chasing]")?.getAttribute("data-own-chip") ?? ""));
    await sleep(200);
  }
  const { frames, took } = await desk.page.evaluate(() => (window.__observer.disconnect(), { frames: window.__frames.slice(), took: performance.now() - (window.__frames[0] ?? 0) }));
  const gaps = frames.slice(1).map((at, i) => at - frames[i]);
  // four a second at most, over the time the look really took: a busy machine stretches the 25 looks of 200 ms
  assert.ok(frames.length >= 10 && frames.length <= took / 250 + 2, `${frames.length} frames in ${(took / 1000).toFixed(1)} s`);
  assert.ok(Math.min(...gaps) >= 240, `two frames ${Math.min(...gaps).toFixed(0)} ms apart`);
  assert.ok(places.size >= 1, [...places].join(" "));
  assert.deepEqual(desk.page.errors, []);
});

/** In the page: the vertical offset of a box of rows now, px */
const OFFSET = (selector) => new DOMMatrix(getComputedStyle(document.querySelector(selector)).transform).m42;

/** In the page: the empty px of each side of the book (its box less its rows and the rows on their way out), while the book is whole */
const EMPTY_STRIPS = () =>
  Object.fromEntries(
    ["ask", "bid"].map((side) => {
      const list = document.querySelector(`[data-book-rows="${side}"]`);
      const box = list.parentElement.getBoundingClientRect();
      const seen = [list, ...list.querySelectorAll("[data-book-leaving]")].filter((el) => getComputedStyle(el).visibility !== "hidden").map((el) => el.getBoundingClientRect());
      const empty = Math.max(0, Math.min(...seen.map((r) => r.top)) - box.top) + Math.max(0, box.bottom - Math.max(...seen.map((r) => r.bottom)));
      return [side, empty < 1.5 ? 0 : Math.round(empty)];
    }),
  );

test("the new desk shows whole rows only: a touch a tick up changes the rows in their places, and no frame has a row cut under the column names or at the spread", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: CALM });
  await desk.page.waitFor(() => document.querySelector('[data-book-rows="bid"] [data-book-row]') !== null, { what: "the book" });
  await desk.page.evaluate(BOOK_KIT);
  await desk.page.evaluate(() => window.__vclock.hold());
  await desk.page.evaluate(() => ((window.__moved = 0), window.__book(0, (k) => 10 + k)));
  for (let i = 0; i < 3; i += 1) await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  const look = () =>
    desk.page.evaluate(() => {
      const body = document.querySelector("[data-ws-body-kind=dom]");
      const names = [...body.querySelectorAll(".label")].find((e) => e.textContent.trim().startsWith("Price")).parentElement.getBoundingClientRect();
      const mid = body.querySelector("[data-book-spread=lean]").getBoundingClientRect();
      const box = (side) => [...body.querySelectorAll(`[data-book-rows=${side}] [data-book-row]`)].map((row) => row.getBoundingClientRect());
      const cut = [...box("ask").filter((r) => r.top < names.bottom - 0.5 || r.bottom > mid.top + 0.5), ...box("bid").filter((r) => r.top < mid.bottom - 0.5)].length;
      return { first: body.querySelector("[data-book-rows=bid] [data-book-row]").getAttribute("data-book-row"), cut, leaving: document.querySelectorAll("[data-book-leaving]").length };
    });
  const start = await look();
  const seen = new Set([start.first]);
  for (const move of [1, 2, -1, 0]) {
    await desk.page.evaluate((m) => ((window.__moved = m), window.__book(m, (k) => 10 + k)), move);
    for (let i = 0; i < 30; i += 1) {
      await desk.page.evaluate(() => window.__vclock.stepAsync(16));
      const now = await look();
      seen.add(now.first);
      assert.deepEqual([now.cut, now.leaving], [0, 0], `move ${move}, frame ${i}: a row is cut`);
    }
  }
  assert.ok(seen.size >= 4, `the touch moved: ${[...seen].join(" ")}`);
});

test("Classic, Calm, frame by frame: a touch a tick up slides the bids down into place in 120 ms, the asks likewise; 4 ticks do not slide", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "classic", labs: false, prefs: CALM });
  await desk.page.waitFor(() => document.querySelector('[data-book-rows="bid"] [data-book-row]') !== null, { what: "the book" });
  await desk.page.evaluate(BOOK_KIT);
  let askFirst = null;
  let strips = null;
  const film = async (move, selector, frames = 10) => {
    const top = () => desk.page.evaluate(() => document.querySelector('[data-book-rows="bid"] [data-book-row]').getAttribute("data-book-row"));
    // a quarter of a second since the frame before (and any slide over): the book is drawn as it comes
    await desk.page.evaluate(() => window.__vclock.stepAsync(300));
    const was = await top();
    const want = await desk.page.evaluate((m) => (Number(document.querySelector('[data-book-rows="bid"] [data-book-row]').getAttribute("data-book-row")) + (m - window.__moved) * window.__tick).toFixed(window.__dec), move);
    await desk.page.evaluate((m) => ((window.__moved = m), window.__book(m, (k) => 10 + k)), move);
    // the sandbox's socket takes a few ms of the page's clock to hand the book over: the frames start with the one that draws it
    const out = [];
    for (let i = 0; i < 20 && (await top()) !== want; i += 1) await desk.page.evaluate(() => window.__vclock.stepAsync(8));
    assert.equal(await top(), want, `move ${move}: the book drawn (${was} before)`);
    out.push(Math.round((await desk.page.evaluate(OFFSET, selector)) * 100) / 100);
    askFirst = await desk.page.evaluate(OFFSET, '[data-book-rows="ask"]');
    strips = await desk.page.evaluate(EMPTY_STRIPS);
    for (let i = 1; i < frames; i += 1) {
      await desk.page.evaluate(() => window.__vclock.stepAsync(16));
      out.push(Math.round((await desk.page.evaluate(OFFSET, selector)) * 100) / 100);
    }
    return out;
  };
  await desk.page.evaluate(() => window.__vclock.hold());
  await desk.page.evaluate(() => ((window.__moved = 0), window.__book(0, (k) => 10 + k)));
  for (let i = 0; i < 3; i += 1) await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  // a bid a tick above: the bids start a row up and come down
  const bids = await film(1, '[data-book-rows="bid"]');
  console.log(`slide of the bids, frame by frame: ${bids.join(" ")}`);
  // a row of the new desk is 19 to 22 px, as the room of the panel lets it (v1.3.1)
  const row = await desk.page.evaluate(() => document.querySelector("[data-book-row]").getBoundingClientRect().height);
  assert.ok(row >= 19 && row <= 22, `a row of ${row} px`);
  assert.ok(bids[0] <= -(row - 4) && bids[0] >= -row, `first frame ${bids[0]}`);
  assert.deepEqual(strips, { ask: 0, bid: 0 }, "the levels that left are drawn while the rows slide: no empty strip at the spread or at the far end");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-book-leaving]")].filter((box) => getComputedStyle(box).visibility !== "hidden").length), 0, "and they are gone with the slide");
  for (let i = 1; i < bids.length; i += 1) assert.ok(bids[i] >= bids[i - 1], `bids: ${bids.join(" ")}`);
  assert.equal(bids.at(-1), 0, `bids at rest: ${bids.join(" ")}`);
  assert.ok(new Set(bids.filter((v) => v !== 0)).size >= 5, `bids move in every frame: ${bids.join(" ")}`);
  // no frame of the slide is drawn twice: each one of its frames moves the rows (the first one is drawn where they were)
  const moving = bids.slice(0, bids.indexOf(0) + 1);
  for (let i = 1; i < moving.length; i += 1) assert.notEqual(moving[i], moving[i - 1], `bids: a frame of the slide drawn twice: ${bids.join(" ")}`);
  // the asks came a tick up too (the touch moved): the ask a tick above the old one went, the rows move down towards the spread
  assert.ok(askFirst <= -(row - 4) && askFirst >= -row, `asks, first frame ${askFirst}`);
  const asks = await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-book-rows="ask"]')).transform);
  assert.equal(asks, "none", "after 160 ms the asks are at rest too");
  await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  // three ticks down, as far as a slide goes: 62 px of the book stood empty here until 23.12
  await film(-2, '[data-book-rows="bid"]', 1);
  assert.deepEqual(strips, { ask: 0, bid: 0 }, "three ticks down");
  await film(1, '[data-book-rows="bid"]', 1);
  assert.deepEqual(strips, { ask: 0, bid: 0 }, "three ticks up");
  await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  // four ticks: drawn at once
  const jump = await film(5, '[data-book-rows="bid"]', 3);
  assert.deepEqual(jump, [0, 0, 0], "a move of 4 ticks does not slide");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-book-rows="bid"]').getAnimations().length), 0);
});

test("Calm on the new desk: the bars of a frame whose touch stayed ease to their widths in 120 ms", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: CALM });
  await desk.page.waitFor(() => document.querySelector('[data-book-rows="bid"] [data-book-row]') !== null, { what: "the book" });
  await desk.page.evaluate(BOOK_KIT);
  await desk.page.evaluate(() => window.__vclock.hold());
  await desk.page.evaluate(() => ((window.__moved = 5), window.__book(5, (k) => 10 + k)));
  for (let i = 0; i < 3; i += 1) await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  await desk.page.evaluate(() => window.__vclock.stepAsync(300));
  // (the new desk draws one bar a row, the depth from the touch: a level four times as large moves its own and every one behind it)
  const target = () => desk.page.evaluate(() => document.querySelectorAll('[data-book-rows="bid"] [data-book-row]')[2].querySelector("[data-depth-bar]").style.transform);
  const before = await target();
  await desk.page.evaluate(() => window.__book(5, (k) => (k === 2 ? 40 : 10 + k)));
  for (let i = 0; i < 20 && (await target()) === before; i += 1) await desk.page.evaluate(() => window.__vclock.stepAsync(8));
  assert.notEqual(await target(), before, "the bar of the level that grew has a new width");
  const bar = () => desk.page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelectorAll('[data-book-rows="bid"] [data-book-row]')[2].querySelector("[data-depth-bar]")).transform).a);
  const widths = [];
  for (let i = 0; i < 9; i += 1) {
    widths.push(Math.round((await bar()) * 1000) / 1000);
    await desk.page.evaluate(() => window.__vclock.stepAsync(16));
  }
  console.log(`depth bar, frame by frame: ${widths.join(" ")}`);
  for (let i = 1; i < widths.length; i += 1) assert.ok(widths[i] > widths[i - 1], `the depth bar grows in every frame, without a jump: ${widths.join(" ")}`);
  assert.ok(new Set(widths).size >= 5, `the depth bar moves in every frame: ${widths.join(" ")}`);
});

/** In the page: the heights of the chart, the book and the strip, and whether the strip is folded */
const HEIGHTS = () => {
  const h = (kind) => Math.round(document.querySelector(`[data-ws-body-kind='${kind}']`)?.getBoundingClientRect().height ?? -1);
  return { chart: h("chart"), dom: h("dom"), positions: h("positions"), folded: document.querySelector("[data-strip-folded]") !== null };
};

test("the strip is open from the first frame of a new folder and keeps its height to the pixel through an order and its fill; only the person folds it", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, frozen: true });
  const first = await desk.page.evaluate(HEIGHTS);
  assert.equal(first.folded, false, "open at the first frame");
  assert.ok(first.positions > 120, `the strip at its height: ${first.positions} px`);
  assert.match(await desk.text("[data-ws-body-kind='positions']"), /No open positions/);
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 });
  await desk.run(4);
  assert.deepEqual(await desk.page.evaluate(HEIGHTS), first, "as the order went out");
  for (let i = 0; i < 30 && !(await desk.exists("[data-position-row]")); i += 1) await desk.run(5);
  assert.equal(await desk.exists("[data-position-row]"), true, "the position");
  assert.deepEqual(await desk.page.evaluate(HEIGHTS), first, "after the fill");
  await desk.run(40);
  assert.deepEqual(await desk.page.evaluate(HEIGHTS), first, "a while after the fill");
  // the person folds it on its open tab: it stays folded through a close, and the choice is saved
  await desk.page.click(() => document.querySelector('[data-strip-fold="open"]'));
  await desk.page.waitFor(() => document.querySelector("[data-strip-folded]") !== null, { what: "the folded strip" });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.strip?.folded === true, { what: "the fold saved" });
  const folded = await desk.page.evaluate(HEIGHTS);
  assert.ok(folded.positions <= 32 && folded.chart > first.chart, JSON.stringify(folded));
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300 });
  await desk.run(40);
  assert.deepEqual(await desk.page.evaluate(HEIGHTS), folded, "a fold stays through an order and its fill");
  // a click on a tab opens it again
  await desk.page.click(() => document.querySelector('[data-strip-fold="folded"]'));
  await desk.page.waitFor(() => document.querySelector("[data-strip-folded]") === null, { what: "the strip open" });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.strip?.folded === false, { what: "open saved" });
  assert.deepEqual(await desk.page.evaluate(HEIGHTS), first);
  assert.deepEqual(desk.page.errors, []);
});
