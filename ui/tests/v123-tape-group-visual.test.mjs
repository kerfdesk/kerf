// v1.2.3, the tape grouped by aggressor, in headless Chrome on the sandbox: the switch "Trade | Aggressor" in the tape's header (grouped is the
// default, the choice is kept in this browser), one row for the prints of one aggressor at one moment with its fills and size, the
// whale filter and the large mark on the row's total, the same delta in both views, no address on the plain tape, no clipped column.
// At 1366x768 and 1920x1080. KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another
// one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-tape-group");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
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

const KEY = "kerf.tape.grouping";

async function openTape(width, height, prefs = {}) {
  await desk.open({ width, height, labs: false, prefs: { "kerf.domView": "tape", ...prefs } });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-tape-area] [data-tape-grouping]") !== null, { what: "the ticket and the tape" });
  await GOT_IT();
  await desk.settled();
}

/** A tape the test controls: a stream of prints with the opaque keys a core sends (seven digits, so none can be mistaken for a size). Times are the exchange's, in ms. */
const KEYS = { single: [4010001, 4010002, 4010003, 4010004], order: [4020001, 4020002], sweep: 4090001, other: 4090002 };
const stream = async () => {
  const mid = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
  const px = (ticks) => (mid + ticks * 0.001).toFixed(3);
  const t0 = Date.now() - 60_000;
  const prints = [];
  // six singles of four takers, two orders of two fills, one sweep of five fills (large) and, in its moment, another taker; the oldest first
  for (let i = 0; i < 6; i += 1) prints.push([t0 + i * 1000, px(i % 3), "20", i % 2 ? "B" : "A", KEYS.single[i % 4]]);
  prints.push([t0 + 13_000, px(1), "30", "B", KEYS.order[0]], [t0 + 13_000, px(2), "40", "B", KEYS.order[0]]);
  prints.push([t0 + 14_000, px(0), "25", "A", KEYS.order[1]], [t0 + 14_000, px(-1), "25", "A", KEYS.order[1]]);
  for (let i = 0; i < 5; i += 1) prints.push([t0 + 15_000, px(i), "300", "B", KEYS.sweep]);
  prints.push([t0 + 15_000, px(0), "10", "B", KEYS.other]);
  prints.push([t0 + 16_000, px(0), "15", "A"]); // a print the stream did not name
  return { prints, mid };
};
/** six singles, two orders of two fills, the sweep, the other taker of its moment and the unnamed print */
const ROWS = 11;
const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
const cvdOf = { m1: { buy: 41_250, sell: 22_500 }, m5: { buy: 190_000, sell: 70_000 } };
const waitRows = (count, what) => desk.page.waitFor((n) => document.querySelectorAll("[data-tape-area] [data-tape-row]").length === n, { args: [count], what, timeout: 10_000 });

/** what the tape shows: its rows (text of the cells, fills, side, tip) and the header */
const tape = () =>
  desk.page.evaluate(() => {
    const card = document.querySelector("[data-tape-area]");
    const cells = (row) => [...row.children].map((c) => c.textContent.trim());
    return {
      rows: [...card.querySelectorAll("[data-tape-row]")].map((row) => ({ cells: cells(row), fills: row.dataset.fills ?? null, side: row.dataset.side, range: row.dataset.range ?? null, title: row.title, shaded: row.className.includes("bg-ink-700") })),
      pressed: [...card.querySelectorAll("[data-tape-grouping-option]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.tapeGroupingOption),
      options: [...card.querySelectorAll("[data-tape-grouping-option]")].map((b) => b.textContent.trim()),
      delta: [...card.querySelectorAll('[title^="last "]')].map((el) => el.textContent.replace(/\s+/g, " ").trim()),
      text: card.innerText,
      html: card.innerHTML,
    };
  });
const choose = (option) => desk.page.click((o) => document.querySelector(`[data-tape-grouping-option="${o}"]`), option);
/** no cell of the tape is cut off (a truncated cell shows an ellipsis), and nothing of the header spills out of the card */
const clipped = () =>
  desk.page.evaluate(() => {
    const card = document.querySelector("[data-tape-area]");
    const out = [];
    for (const el of card.querySelectorAll("[data-tape-row] > *, [data-tape-grouping] button, [data-whale-filter] > *, [data-tape-head] > *, [data-tape-cols] > *")) {
      if (el.offsetParent !== null && el.scrollWidth > el.clientWidth + 1) out.push(`${el.textContent.trim()} (${el.scrollWidth} > ${el.clientWidth})`);
    }
    const box = card.getBoundingClientRect();
    for (const el of card.querySelectorAll("[data-tape-grouping], [data-whale-filter]")) {
      const r = el.getBoundingClientRect();
      if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`${el.getAttribute("data-tape-grouping") !== null ? "switch" : "whale filter"} outside the card`);
    }
    // the label of the threshold stays on one line
    const label = card.querySelector("[data-tape-head] .label");
    const lines = label ? Math.round(label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight)) : 0;
    if (lines > 1) out.push(`the label "${label.textContent}" is on ${lines} lines`);
    return { out, hscroll: card.scrollWidth - card.clientWidth };
  });

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: the tape is grouped by aggressor to start with, one row for a sweep with its fills, and no address anywhere on it`, { skip }, async () => {
    await openTape(width, height);
    const { prints } = await stream();
    await send({ t: "tape_init", coin: "HYPE", prints, cvd: cvdOf });
    await waitRows(ROWS, "the grouped rows");
    const grouped = await tape();
    assert.deepEqual(grouped.pressed, ["aggressor"], "grouped is the default");
    assert.deepEqual(grouped.options, ["Trade", "Aggressor"]);
    const sweep = grouped.rows.find((row) => row.fills === "5");
    assert.ok(sweep, "a row of five fills");
    assert.equal(sweep.side, "B");
    assert.ok(sweep.cells.includes("x5"), `the fills are said on the row: ${sweep.cells}`);
    assert.ok(sweep.cells.includes("1500"), `the size is the sum of the five (5 x 300): ${sweep.cells}`);
    assert.ok(sweep.range !== null, "it swept more than one level, so the range is on the row");
    assert.match(sweep.cells[1], /Δ0\.004$/, `the width of the sweep is next to the average price: ${sweep.cells[1]}`);
    assert.match(sweep.title, /took 1500 in 5 fills/);
    assert.match(sweep.title, /swept \d+\.\d+ to \d+\.\d+/);
    // the singles say no fill count and have no range
    const single = grouped.rows.find((row) => row.fills === "1");
    // (v1.2.3, design review DR-11: a row of one fill says x1 in the Fills column instead of leaving the cell blank)
    assert.deepEqual([single.cells[2], single.range], ["x1", null]);
    // the plain tape names no one: no address, no shortened address, nothing of the keys the core sent
    assert.equal(/0x[0-9a-f]{2,}/i.test(grouped.text), false, "no address on the screen");
    assert.equal(/0x[0-9a-f]{2,}/i.test(grouped.html), false, "none in the markup either");
    for (const key of [...KEYS.single, ...KEYS.order, KEYS.sweep, KEYS.other]) assert.equal(grouped.html.includes(String(key)), false, `the key ${key} is not put in the markup`);
    assert.deepEqual(errors(), []);
    await shot(`tape-grouped-${at}`);
  });

  test(`${at}: Trade gives every print its row again, the choice is kept, and the delta does not change`, { skip }, async () => {
    await openTape(width, height);
    const { prints } = await stream();
    await send({ t: "tape_init", coin: "HYPE", prints, cvd: cvdOf });
    await waitRows(ROWS, "the grouped rows");
    const grouped = await tape();
    await choose("trade");
    await waitRows(prints.length, "a row for every print");
    const byTrade = await tape();
    assert.deepEqual(byTrade.pressed, ["trade"]);
    assert.equal(byTrade.rows.every((row) => row.fills === null && row.range === null), true, "no fills column by trade");
    assert.equal(byTrade.rows[0].cells.length, 4, "the four columns it always had");
    assert.equal(await desk.stored(KEY), "trade", "kept in this browser");
    // the same CVD windows in both views
    assert.ok(grouped.delta.length === 2 && /\+\$18\.[78]K/.test(grouped.delta[0]), `the one-minute delta is the core's: ${grouped.delta}`);
    assert.deepEqual(byTrade.delta, grouped.delta, "the delta is the same in both views");
    await shot(`tape-by-trade-${at}`);
    // a reload keeps it; and back to grouped is kept too
    await openTape(width, height, { [KEY]: "trade" });
    await send({ t: "tape_init", coin: "HYPE", prints, cvd: cvdOf });
    await waitRows(prints.length, "by trade after a reload");
    assert.deepEqual((await tape()).pressed, ["trade"]);
    await choose("aggressor");
    await waitRows(ROWS, "grouped again");
    assert.equal(await desk.stored(KEY), "aggressor");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a fill that arrives later joins its row, and the whale filter and the large mark read the row's total`, { skip }, async () => {
    await openTape(width, height);
    const { prints, mid } = await stream();
    await send({ t: "tape_init", coin: "HYPE", prints, cvd: cvdOf });
    await waitRows(ROWS, "the grouped rows");
    // a sixth fill of the sweep, in the next message
    const sweepAt = prints.find((p) => p[4] === KEYS.sweep)[0];
    await send({ t: "tape", coin: "HYPE", prints: [[sweepAt, (mid + 0.005).toFixed(3), "300", "B", KEYS.sweep]], cvd: cvdOf });
    await desk.page.waitFor(() => [...document.querySelectorAll("[data-tape-area] [data-tape-row]")].some((r) => r.dataset.fills === "6"), { what: "the sixth fill in its row", timeout: 10_000 });
    assert.equal((await tape()).rows.length, ROWS, "still the same rows");
    // a minimum above the biggest print and under the sweep: only the sweep stays
    const sweepUsd = 1800 * mid;
    const biggestPrint = 300 * mid;
    assert.ok(sweepUsd > 4 * biggestPrint);
    await desk.typeInto("[data-whale-custom]", String(Math.round(2 * biggestPrint)));
    await desk.page.waitFor(() => document.querySelectorAll("[data-tape-area] [data-tape-row]").length === 1, { what: "only the sweep passes the filter", timeout: 10_000 });
    const [only] = (await tape()).rows;
    assert.equal(only.fills, "6");
    assert.equal(only.shaded, true, "the row is large from its total");
    assert.equal(await desk.text("[data-whale-count]"), `1/${ROWS}`, "1 of the 11 rows the tape holds (18 prints)");
    await shot(`tape-whale-${at}`);
    // by trade no print reaches it
    await choose("trade");
    await desk.page.waitFor(() => document.querySelector("[data-whale-empty]") !== null, { what: "no print reaches the minimum", timeout: 10_000 });
    await desk.typeInto("[data-whale-custom]", "");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: no column or control of the tape is cut off, grouped or not`, { skip }, async () => {
    await openTape(width, height);
    const { prints } = await stream();
    await send({ t: "tape_init", coin: "HYPE", prints, cvd: cvdOf });
    await waitRows(ROWS, "the grouped rows");
    // the threshold and the switch share one line of the header in the desk's own column
    const line = await desk.page.evaluate(() => {
      const head = document.querySelector("[data-tape-head]");
      const middle = [...head.children].map((el) => {
        const r = el.getBoundingClientRect();
        return Math.round(r.top + r.height / 2);
      });
      return { middle, height: Math.round(head.getBoundingClientRect().height) };
    });
    assert.ok(Math.max(...line.middle) - Math.min(...line.middle) <= 2 && line.height <= 30, `the label, the field and the switch are on one line: ${JSON.stringify(line)}`);
    for (const option of ["aggressor", "trade"]) {
      await choose(option);
      await desk.settled();
      const found = await clipped();
      assert.deepEqual(found.out, [], `${option}: nothing is cut off`);
      assert.ok(found.hscroll <= 0, `${option}: no horizontal scroll in the card`);
    }
    await desk.probe(`${at} tape`);
  });
}
