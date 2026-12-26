// v1.2.0, brief B1 items 4 and 5: the EXECUTION LOG holds 1000 rows and its RESULT column reads.
//
//   4. The page merges every `state.exec_log` push (the newest 120) into a map by `seq`, keeps the newest 1000, reads
//      `GET /api/exec-log?limit=1000` when the tab first shows and after a reconnect (or when a push shows rows were missed), updates
//      a row in place (a fill's markouts arrive later), counts the tab by `exec_log_total`, and draws the rows in chunks so that a
//      thousand lines never freeze the page. A core that numbers nothing (older than v1.2.0) keeps the old behaviour: the last push.
//   5. DETAIL and RESULT share what is left of the table, RESULT the larger part: the answers the live run cut short
//      ("Post only order would have immediately matched, bbo was 63.07@63.08.", "Cannot modify canceled or filled order",
//      "clean in 689 ms from the press, 512 ms after the last cancel was answered") read whole at 1920x1080; at 1280x720 a long text may
//      be cut, with the whole text in the cell's tooltip, and a click on the line shows it whole (and folds it again).
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { fuse } from "./timed.mjs";

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-exec-log");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const sim = (code, ...args) => desk.page.evaluate(code, ...args);
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

/** `count` market orders on HYPE in one go (two log rows each: the fill and the IOC), the clock moved on a little between them */
const trade = (count) =>
  sim((n) => {
    for (let i = 0; i < n; i += 1) {
      try {
        window.__KERF_SANDBOX__.post("/api/order/market", { coin: "HYPE", is_buy: i % 2 === 0, usd: 20 });
      } catch {
        // a refused order is no row
      }
      if (i % 40 === 0) window.__KERF_SANDBOX__.run(2);
    }
  }, count);

const logTab = () => desk.text('[data-tab="log"]');
const drawn = () => sim(() => [...document.querySelectorAll("[data-log-row]")].map((tr) => Number(tr.dataset.logRow)));
/** the reads of the whole log since `countReads`: the sandbox keeps only its last 400 requests, and 520 orders are more than that */
const readsOfLog = () => sim(() => window.__reads.slice());
const countReads = () =>
  sim(() => {
    window.__reads = [];
    const box = window.__KERF_SANDBOX__;
    const was = box.transport.fetch;
    box.transport.fetch = (route, init) => {
      if (route.startsWith("/api/exec-log")) window.__reads.push(route);
      return was(route, init);
    };
  });

/** scrolls the log's box to its end until `target` lines are drawn; the worst gap between two frames on the way */
const scrollThrough = (target) =>
  sim(async (want) => {
    const box = document.querySelector("[data-exec-log]").parentElement;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    let last = performance.now();
    let worst = 0;
    let steps = 0;
    const started = performance.now();
    while (document.querySelectorAll("[data-log-row]").length < want && steps < 200) {
      box.scrollTop = box.scrollHeight;
      await frame();
      worst = Math.max(worst, performance.now() - last);
      last = performance.now();
      steps += 1;
    }
    return { steps, worst, ms: performance.now() - started };
  }, target);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: a thousand rows: the page keeps the newest 1000 by seq, counts them, draws them in chunks, fills in a markout in place and starts over with a new core`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.run(2);
    // the log is the tab that is open at the start: read once, whole, with the limit the contract names
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.startsWith("/api/exec-log")), { what: "the first read of the log" });
    assert.deepEqual(await sim(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/exec-log")).map((r) => r.path)), ["/api/exec-log?limit=1000"]);
    await countReads();

    // 520 orders in one go: 1040 rows, more than a push (120) and more than the core keeps (1000)
    await trade(520);
    await desk.run(10);
    const state = await desk.state();
    assert.equal(state.exec_log.length, 120, "a push carries the newest 120");
    assert.equal(state.exec_log_total, 1000, "the core keeps 1000");
    // the page saw rows jump past what one push holds: it reads the log again (not more often than every 1.5 s)
    await desk.page.waitFor(() => /EXECUTION LOG 1000$/i.test(document.querySelector('[data-tab="log"]').textContent.trim()), { what: "the tab counting 1000 rows" });
    await desk.page.waitFor(() => document.querySelector("[data-exec-log]")?.dataset.execLog === "1000", { what: "1000 rows kept", timeout: 20_000 });
    assert.match(await logTab(), /^EXECUTION LOG 1000$/i, "the counter is the real number, not 120");
    assert.deepEqual(await readsOfLog(), ["/api/exec-log?limit=1000"], "one more read after the burst");

    // The newest number is the core's own. 520 orders are 1040 rows; the sandbox settles a funding hour every simulated minute and books
    // it as a row while a position is open, and its clock starts at the real time: when the minute turns inside the burst the newest
    // row is 1041 (about one run in twenty). The page shows the core's newest row, whichever it is.
    const top = state.exec_log[0].seq;
    assert.ok(top === 1040 || top === 1041, `520 orders made 1040 rows, and at most one funding row of the sandbox: the newest is ${top}`);
    await desk.page.waitFor((seq) => Number(document.querySelector("[data-log-row]")?.dataset.logRow) === seq, { args: [top], what: "the core's newest row on top" });
    // drawn in chunks: not a thousand lines at once
    const first = await drawn();
    assert.ok(first.length >= 100 && first.length <= 160, `the first chunk is drawn, not all: ${first.length}`);
    assert.equal(first[0], top, "the newest row is on top");
    assert.match(await desk.text("[data-log-more]"), /^\d+ of 1000 lines\. Scroll for older ones\.$/);
    // ... and the rest as the end of the list comes into view, smoothly
    const scrolled = await scrollThrough(1000);
    const all = await drawn();
    assert.equal(all.length, 1000, `every row is reachable (${JSON.stringify(scrolled)})`);
    assert.equal(new Set(all).size, 1000, "no row twice");
    assert.deepEqual(all, Array.from({ length: 1000 }, (_, i) => top - i), "newest first, a thousand consecutive rows down from the newest: the oldest are gone");
    assert.ok(scrolled.worst < fuse(1000), `no frame stalls the page for a second while the log is scrolled: worst gap ${scrolled.worst} ms`);
    assert.ok(scrolled.ms < fuse(10_000), `a thousand rows in ${scrolled.ms} ms`);
    assert.equal(await desk.count("[data-log-more]"), 0, "nothing more to load");
    await shot(`log-${at}-1000-rows`);
    await sim(() => { document.querySelector("[data-exec-log]").parentElement.scrollTop = 0; });

    // a new order: two rows on top by push, the oldest leave, no new read of the log
    const reads = (await readsOfLog()).length;
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 25 });
    await desk.run(2);
    const pushed = (await desk.state()).exec_log;
    const fill = pushed.find((row) => row.fill);
    assert.ok(fill && Number.isInteger(fill.seq), "a fill row with its number");
    assert.ok(fill.seq > top && pushed[0].seq >= top + 2, `the order is two rows over the burst's: fill ${fill.seq}, newest ${pushed[0].seq}, the burst ended at ${top}`);
    await desk.page.waitFor((seq) => document.querySelector(`[data-log-row="${seq}"]`) !== null, { args: [fill.seq], what: "the new fill on screen" });
    // the position is open now: a funding row of the sandbox may stand over the fill, and the page shows the core's newest either way
    await desk.page.waitFor((seq) => Number(document.querySelector("[data-log-row]")?.dataset.logRow) === seq, { args: [pushed[0].seq], what: "the core's newest row on top" });
    assert.equal((await drawn())[0], pushed[0].seq, "the newest row is on top");
    assert.equal(await desk.count(`[data-log-row="${fill.seq}"]`), 1, "the new row is there once");
    // v1.2.3: a table narrower than 1240 px leaves the four timing columns (+5 s, +30 s, Decide, Sign) out; the wide one has them
    const markoutColumn = await sim(() => [...document.querySelectorAll("[data-exec-log] thead th")].some((th) => th.textContent.trim() === "+5s"));
    assert.equal(markoutColumn, width >= 1920, `the +5 s column is in the table of ${at} only if it is wide`);
    if (markoutColumn) {
      const waiting = await sim((seq) => document.querySelector(`[data-log-row="${seq}"]`).querySelectorAll("td")[6].textContent.trim(), fill.seq);
      assert.equal(waiting, "…", "the +5 s markout is being measured");
      // the markout arrives later: the same row, in place
      await desk.page.waitFor(
        (seq) => {
          window.__KERF_SANDBOX__.run(20);
          const cell = document.querySelector(`[data-log-row="${seq}"]`)?.querySelectorAll("td")[6]?.textContent.trim();
          return cell && cell !== "…" ? cell : null;
        },
        { args: [fill.seq], what: "the +5 s markout filled in", timeout: 20_000 },
      );
    } else {
      // the narrow table has no cell for it: the core's row still gets its markout, and the row stays the one row
      await desk.page.waitFor(
        (seq) => {
          window.__KERF_SANDBOX__.run(20);
          const row = window.__KERF_SANDBOX__.desk().state().exec_log.find((r) => r.seq === seq);
          return row && row.m5_bps != null;
        },
        { args: [fill.seq], what: "the +5 s markout measured by the core", timeout: 20_000 },
      );
    }
    assert.equal(await desk.count(`[data-log-row="${fill.seq}"]`), 1, "the same row, not a second one");
    assert.equal((await readsOfLog()).length, reads, "no read of the log for a row or its markout");
    assert.match(await logTab(), /^EXECUTION LOG 1000$/i);
    assert.deepEqual(errors(), []);

    // a new core (QUIT ENGINE, then Reconnect on the stopped screen): its numbers start over, nothing of the old rows stays
    await desk.restartCore();
    await desk.page.waitFor(() => /EXECUTION LOG 0$/i.test(document.querySelector('[data-tab="log"]')?.textContent.trim() ?? ""), { what: "the new core's empty log", timeout: 20_000 });
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk() !== null, { what: "the new core" });
    await sleep(300);
    assert.equal(await desk.count("[data-log-row]"), 0, "no row of the old core");
    assert.equal((await readsOfLog()).length, reads + 1, "the page read the new core's log once");
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 25 });
    await desk.run(2);
    // two rows, the order's; a third when the sandbox's funding minute turned inside these two ticks
    const fresh = (await desk.state()).exec_log.map((row) => row.seq);
    assert.ok(fresh.length === 2 || fresh.length === 3, `the new core's rows: ${JSON.stringify(fresh)}`);
    await desk.page.waitFor((n) => document.querySelectorAll("[data-log-row]").length === n, { args: [fresh.length], what: "the new core's rows" });
    assert.deepEqual(await drawn(), fresh, "the core's rows, newest first");
    assert.deepEqual(fresh.slice(-2), [2, 1], "its own numbers, from 1");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a core older than v1.2.0 (rows without seq, no total, no /api/exec-log) keeps the last push as the log`, { skip }, async () => {
    await desk.open({ width, height });
    await sim(() => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => {
        if (message.t !== "state") return message;
        const out = { ...message, exec_log: message.exec_log.map(({ seq: _seq, ...row }) => row) };
        delete out.exec_log_total;
        return out;
      };
      // the older core has no such route
      const was = box.transport.fetch;
      box.transport.fetch = (route, init) => (route.startsWith("/api/exec-log") ? Promise.resolve({ status: 404, json: async () => ({ ok: false, error: "not found" }) }) : was(route, init));
    });
    await trade(100);
    await desk.run(10);
    await desk.page.waitFor(() => document.querySelectorAll("[data-log-row]").length === 120, { what: "the last push on screen" });
    assert.match(await logTab(), /^EXECUTION LOG 120$/i, "the rows the core pushed, as before");
    assert.equal(await desk.count("[data-log-more]"), 0);
    // new rows replace the pushed ones, as they always did
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 25 });
    await desk.run(2);
    assert.equal(await desk.count("[data-log-row]"), 120);
    // every row is a line with its own text
    const lines = await sim(() => [...document.querySelectorAll("[data-log-row]")].slice(0, 3).map((tr) => tr.innerText.replace(/\s+/g, " ").trim()));
    assert.ok(lines.every((line) => /HYPE/.test(line)), JSON.stringify(lines));
    assert.deepEqual(errors(), []);
  });
}

// ---- item 5: the RESULT column ----

const T_POST_ONLY = "Post only order would have immediately matched, bbo was 63.07@63.08.";
// a line of the log says the exchange's longest everyday answer in a few words (src/errors.ts shortAnswer); its hover and an open row keep it whole
const SHORT = new Map([[T_POST_ONLY, "post-only would cross (book 63.07 / 63.08)"]]);
const T_CANNOT = "Cannot modify canceled or filled order";
const T_CLEAN = "clean in 689 ms from the press, 512 ms after the last cancel was answered";
// longer since 1.3.0: with Time 5 px narrower the old text came to fit its two lines at 1920 px, and the check below is of a text that two lines do not hold
const T_LONG = "Order was never placed, already canceled, or filled. asset=159 oid=394859120044 - the exchange said: Insufficient margin to place order. Cross margin ratio 1.04 over the limit. Nothing of this order rests in the book: free some margin or lower the size, then send it again";
// two lines of the desk's own that the v1.2.0 paper rehearsal showed cut in ORDER / EVENT at 1920 px, beside a RESULT column with room in it
const T_VERIFIED = "FLATTEN ALL verified on the exchange: nothing of it is left (REST, look 1)";
const T_STOP = "STOP SELL 0.19 trigger 62.861 (market, limit 56.574) reduce-only, rests on Hyperliquid";

const row =(seq, extra) => ({ seq, t_ms: 1_795_800_000_000 + seq * 1000, owner: "manual", kind: "place", coin: "HYPE", detail: "BUY 1 @ 64.119", result: "ok", ok: true, paper: false, fill: false, ack_ms: 148, decide_us: 816, sign_us: 61, ...extra });
const LOG = [
  row(14, { owner: "panic", kind: "kill", coin: "", detail: T_VERIFIED, result: T_CLEAN, ack_ms: null, decide_us: null, sign_us: null }),
  row(13, { owner: "stop#5", kind: "trigger", detail: T_STOP, result: "resting oid 1037" }),
  row(12, { owner: "chase#4", kind: "place", detail: "SELL 23.39 @ 64.119 post-only (ALO) · chase#4", result: T_POST_ONLY, ok: false }),
  row(11, { owner: "chase#4", kind: "modify", detail: "chase#4 re-quote 64.119 -> 64.121 (was 64.119)", result: T_CANNOT, ok: false }),
  row(10, { owner: "shield", kind: "cancels", detail: "Anti-Snipe: cancel makers on 4 markets", result: T_CLEAN, ok: true }),
  row(9, { owner: "manual", kind: "ioc", detail: "BUY 23.39 @ 64.119 Ioc cap 64.44", result: T_LONG, ok: false }),
  row(8, { kind: "fill", detail: "BUY 23.39 @ 64.119 ($1499.74)", result: "taker", fill: true, m5_bps: 0.4, m5_usd: 0.0123, m30_bps: -0.8, m30_usd: -0.0301 }),
  row(7, { kind: "place", detail: "BUY 5 @ 64.1", result: "resting oid 394859120044" }),
  row(6, { kind: "cancel", detail: "oid 394859120044", result: "canceled" }),
];

/** the page gets this execution log (the state's newest rows, the total and the route's answer) */
const giveLog = (log) =>
  sim((rows) => {
    window.__rows = rows;
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, exec_log: window.__rows.slice(0, 120), exec_log_total: window.__rows.length } : message);
    window.__KERF_SANDBOX__.mangleAnswer = (route) => (route === "/api/exec-log" ? { rows: window.__rows, total: window.__rows.length } : undefined);
  }, log);

/**
 * a row's DETAIL and RESULT cells: their text, tooltip, widths, the lines the text takes and whether it is cut. The text stands in a box of its own
 * inside the cell (`data-log-text`): cut is what that box does not show (a line wider than it, or more lines than it has)
 */
const cellsOf = (seq) =>
  sim((n) => {
    const tr = document.querySelector(`[data-log-row="${n}"]`);
    if (!tr) return null;
    const read = (td) => {
      const box = td.querySelector("[data-log-text]");
      const style = getComputedStyle(box);
      return {
        text: td.textContent.trim(),
        title: td.title,
        scrollWidth: box.scrollWidth,
        clientWidth: box.clientWidth,
        scrollHeight: box.scrollHeight,
        clientHeight: box.clientHeight,
        width: td.getBoundingClientRect().width,
        cut: box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1,
        lines: Math.round(box.getBoundingClientRect().height / parseFloat(style.lineHeight)),
        whiteSpace: style.whiteSpace,
        clamp: style.webkitLineClamp,
      };
    };
    return { detail: read(tr.querySelector("[data-log-detail]")), result: read(tr.querySelector("[data-log-result]")), height: tr.getBoundingClientRect().height, open: tr.dataset.open === "true" };
  }, seq);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the RESULT column takes the free space: the three answers of the live run are ${width >= 1920 ? "whole" : "cut with their whole text in the tooltip, and a click shows them whole"}`, { skip }, async () => {
    await desk.open({ width, height });
    await giveLog(LOG);
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelectorAll("[data-log-row]").length === 9, { what: "the nine rows" });
    await desk.page.waitFor(() => document.querySelector("[data-exec-log]")?.dataset.execLog === "9", { what: "the whole log read" });
    // no sideways scroll in the panel
    const box = await sim(() => { const b = document.querySelector("[data-exec-log]").parentElement; return { scroll: b.scrollWidth, client: b.clientWidth }; });
    assert.ok(box.scroll <= box.client, `no horizontal scroll: ${JSON.stringify(box)}`);

    const shown = [
      [12, T_POST_ONLY],
      [11, T_CANNOT],
      [10, T_CLEAN],
    ];
    for (const [seq, text] of shown) {
      const cells = await cellsOf(seq);
      assert.equal(cells.result.text, SHORT.get(text) ?? text);
      assert.ok(cells.result.title.includes(text), `the tooltip has the whole text of row ${seq}: "${cells.result.title}"`);
      assert.ok(cells.detail.title.length > 10, "and the detail's tooltip too");
      if (width >= 1920) assert.equal(cells.result.cut, false, `row ${seq}: RESULT is not clipped at ${at} (scrollWidth ${cells.result.scrollWidth}, clientWidth ${cells.result.clientWidth}): "${text}"`);
    }
    const sample = await cellsOf(12);
    if (width >= 1920) {
      assert.ok(sample.result.width > sample.detail.width, `RESULT takes the larger part: result ${sample.result.width}, detail ${sample.detail.width}`);
      assert.ok(sample.result.width >= 500, `RESULT is wide: ${sample.result.width}`);
      // the three answers take one line each, and so does an order's own line beside them
      for (const [seq] of shown) assert.equal((await cellsOf(seq)).result.lines, 1, `row ${seq}: RESULT in one line`);
      for (const seq of [10, 9, 8, 7, 6]) {
        const cells = await cellsOf(seq);
        assert.equal(cells.detail.cut, false, `the detail of row ${seq} reads whole`);
        assert.equal(cells.detail.lines, 1, `the detail of row ${seq} takes one line`);
      }
      // a sentence of the desk in ORDER / EVENT takes a second line and reads whole (at one line it was cut, with room beside it in RESULT)
      for (const [seq, text] of [
        [14, T_VERIFIED],
        [13, T_STOP],
      ]) {
        const cells = await cellsOf(seq);
        assert.equal(cells.detail.text, text);
        assert.equal(cells.detail.cut, false, `row ${seq}: ORDER / EVENT reads whole (${cells.detail.scrollHeight} px of text in ${cells.detail.clientHeight})`);
        assert.equal(cells.detail.lines, 2, `row ${seq}: in two lines`);
        assert.ok(cells.height > (await cellsOf(6)).height, `row ${seq} is taller than a row of one line`);
      }
      // a text that two lines do not hold is cut after the second one
      const long = await cellsOf(9);
      assert.equal(long.result.cut, true, "the longest answer is cut");
      assert.equal(long.result.lines, 2, "after its second line");
    } else {
      // a narrow table keeps every row at one line (two would not make the texts whole, and the panel is short): all rows are as tall as the shortest,
      // but for a stop or a take-profit of the desk (v1.2.3): its line ends with its limit price and "reduce-only", the part a line cuts, so it takes the lines it needs
      const heights = [];
      for (const seq of [14, 12, 11, 10, 9, 8, 7, 6]) heights.push((await cellsOf(seq)).height);
      assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, `every other row is one line tall: ${JSON.stringify(heights)}`);
      for (const seq of [14, 12]) assert.equal((await cellsOf(seq)).detail.cut, true, `row ${seq}: a long ORDER / EVENT is cut at ${at}, with its whole text in the tooltip`);
      const trigger = await cellsOf(13);
      assert.equal(trigger.detail.text, T_STOP);
      assert.equal(trigger.detail.cut, false, `row 13: the stop reads whole at ${at}, limit price and reduce-only too (${trigger.detail.scrollHeight} px of text in ${trigger.detail.clientHeight})`);
      assert.ok(trigger.detail.lines >= 2, `in as many lines as it needs: ${trigger.detail.lines}`);
      assert.ok(trigger.height > Math.min(...heights), "so its row is taller than a row of one line");
    }
    await shot(`log-${at}-result`);

    // the longest text: cut where the room ends, whole in its tooltip, whole when the line is clicked
    const long = await cellsOf(9);
    assert.ok(long.result.title.includes(T_LONG), "the whole text is in the tooltip");
    // a click on a line shows its DETAIL and RESULT whole; again, folds it
    for (const seq of [9, 12]) {
      const before = await cellsOf(seq);
      await desk.page.click((n) => document.querySelector(`[data-log-row="${n}"] td`), seq);
      await desk.page.waitFor((n) => document.querySelector(`[data-log-row="${n}"]`)?.dataset.open === "true", { args: [seq], what: `row ${seq} opened` });
      const opened = await cellsOf(seq);
      assert.equal(opened.open, true);
      assert.equal(opened.result.cut, false, `row ${seq}: opened, RESULT reads whole (scrollWidth ${opened.result.scrollWidth}, clientWidth ${opened.result.clientWidth})`);
      assert.equal(opened.detail.cut, false, `row ${seq}: opened, DETAIL reads whole`);
      assert.equal(opened.result.whiteSpace, "normal", "wrapped");
      assert.equal(opened.result.clamp, "none", "with every line of it");
      if (before.result.cut) assert.ok(opened.height > before.height, `row ${seq}: a cut line grows when it is opened (${before.height} -> ${opened.height})`);
      if (seq === 9) await shot(`log-${at}-row-opened`);
      // it stays open as the log pushes on
      await desk.run(6);
      assert.equal((await cellsOf(seq)).open, true, "an open line stays open");
    }
    await desk.page.click((n) => document.querySelector(`[data-log-row="${n}"] td`), 9);
    await desk.page.waitFor((n) => document.querySelector(`[data-log-row="${n}"]`)?.dataset.open !== "true", { args: [9], what: "row 9 folded" });
    // folded again: two lines at most in a wide table, one line in a narrow one
    const folded = await cellsOf(9);
    if (width >= 1920) assert.equal(folded.result.clamp, "2", "two lines at most again");
    else assert.equal(folded.result.whiteSpace, "nowrap", "one line again");
    assert.equal(folded.result.cut, true, "and cut as before");
    // a selection made with the mouse is a copy, not a click (a drag that ends on the line sends a click with the text still selected)
    await sim(() => {
      const td = document.querySelector('[data-log-row="6"] [data-log-result]');
      const range = document.createRange();
      range.selectNodeContents(td);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      td.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await desk.frame();
    assert.equal((await cellsOf(6)).open, false, "selected text is not a click");
    await sim(() => getSelection().removeAllRanges());
    await desk.probe(`${at} · the log`, "[data-bottom-panel]");
    assert.deepEqual(errors(), []);
  });
}
