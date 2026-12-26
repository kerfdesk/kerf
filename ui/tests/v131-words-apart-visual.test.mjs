// Words do not lie on each other at text 12 to 15 (v1.3.1, the second round of random presses): the panes under a chart leave the price its room and their
// names apart, the two shares of the book's OBI, the card of a guard that watches nothing, a bot's journal. And the footprint table of candles that have
// no price row says so: its panel stopped with "Cannot read properties of undefined (reading 't')".
//
// Run: node --test tests/v131-words-apart-visual.test.mjs. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("words-apart");
});
after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
];
const settings = (size) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, clock: { v: 1, zone: "utc" }, text_size: { v: 1, size } } }) });
const PANES = { "kerf.chart.analysis": "footTable,oi,funding,basis,markOracle" };
async function openPanel(words) {
  await desk.palette(words);
  assert.notEqual((await desk.paletteRows()).length, 0, `the search knows "${words}"`);
  await desk.key("Enter", { windowsVirtualKeyCode: 13 });
  await sleep(300);
}
/** The words under `scope` that lie on each other: the letters' own boxes, as far as they are on show. */
const onEachOther = (scope) =>
  desk.page.evaluate((s) => {
    const out = [];
    for (const root of document.querySelectorAll(s)) {
      const parts = [];
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const node = walk.currentNode;
        const el = node.parentElement;
        if (!node.nodeValue.trim() || getComputedStyle(el).visibility === "hidden") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        let clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
        for (let up = el; up && up !== document.body; up = up.parentElement)
          if (getComputedStyle(up).overflow !== "visible") {
            const r = up.getBoundingClientRect();
            clip = { left: Math.max(clip.left, r.left), top: Math.max(clip.top, r.top), right: Math.min(clip.right, r.right), bottom: Math.min(clip.bottom, r.bottom) };
          }
        for (const r of range.getClientRects()) {
          const box = { left: Math.max(r.left, clip.left), top: Math.max(r.top, clip.top), right: Math.min(r.right, clip.right), bottom: Math.min(r.bottom, clip.bottom) };
          if (box.right - box.left > 2 && box.bottom - box.top > 4) parts.push({ node, words: node.nodeValue.trim().slice(0, 30), box });
        }
      }
      for (let i = 0; i < parts.length; i += 1)
        for (let k = i + 1; k < parts.length; k += 1) {
          const [a, b] = [parts[i], parts[k]];
          if (a.node === b.node) continue;
          if (Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 2 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 4) out.push(`"${a.words}" on "${b.words}"`);
        }
    }
    return [...new Set(out)];
  }, scope);

test("the footprint table never stops its panel, whatever the timeframe and however little was recorded", { skip }, async () => {
  for (const interval of ["1m", "5m", "15m", "1h", "4h", "1d"]) {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC", prefs: { ...settings(12), "kerf.chart.analysis": "footTable", "kerf.candleInterval": interval } });
    await openPanel("add panel: Footprint");
    for (let i = 0; i < 4; i += 1) {
      await desk.run(10);
      await sleep(200);
      assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-panel-failed], [data-panel-restarting]")].map((el) => el.innerText.replace(/\s+/g, " "))), [], interval);
    }
    assert.ok(await desk.exists("[data-footprint-table]"), `${interval}: the table, or the line that says why there is none`);
  }
  assert.deepEqual(desk.page.errors, []);
});

for (const [width, height] of SIZES)
  test(`${width}x${height}: a chart with four panes in a low panel: the price keeps its room, the names of the panes stand apart, and the footprint table never stops its panel`, { skip }, async () => {
    for (const interval of ["1m", "1d"])
      for (const size of [12, 15]) {
        await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", prefs: { ...settings(size), ...PANES, "kerf.candleInterval": interval } });
        await openPanel("add panel: Footprint");
        await desk.run(20);
        await sleep(500);
        const at = `${interval}, text ${size}`;
        assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-panel-failed], [data-panel-restarting]")].map((el) => el.innerText.replace(/\s+/g, " "))), [], at);
        const charts = await desk.page.evaluate(() =>
          [...document.querySelectorAll("[data-chart-market]")]
            .filter((el) => el.getBoundingClientRect().height > 0)
            .map((el) => {
              const box = el.getBoundingClientRect();
              const price = Number((el.querySelector("[data-chart-pane-size]") ?? el).getAttribute("data-chart-pane-size")?.split("x")[1]);
              const panes = [...el.querySelectorAll("[data-chart-pane]")].map((p) => p.getBoundingClientRect());
              const waiting = el.querySelector("[data-chart-panes-waiting]");
              return { height: box.height, price, panes: panes.length, apart: panes.every((p, i) => i === 0 || panes[i - 1].bottom <= p.top + 0.5), waiting: Number(waiting?.dataset.chartPanesWaiting ?? 0), words: waiting?.innerText ?? "" };
            }),
        );
        assert.ok(charts.length >= 1, at);
        for (const c of charts) {
          assert.equal(c.panes + c.waiting, 4, `${at}: every pane is there or waits: ${JSON.stringify(c)}`);
          if (c.panes > 0) assert.ok(c.price >= c.height * 0.44, `${at}: the price has its room: ${JSON.stringify(c)}`);
          assert.ok(c.apart, `${at}: the names stand apart: ${JSON.stringify(c)}`);
          if (c.waiting) assert.match(c.words, /^\d more panes?: make the panel taller$/);
        }
      }
    assert.deepEqual(desk.page.errors, []);
  });

test("the book's signals, the guard that watches nothing and a bot's journal: no word on another at text 12 to 15", { skip }, async () => {
  const out = [];
  for (const [width, height] of SIZES)
    for (const size of [12, 13, 14, 15]) {
      const at = `${width}x${height}, text ${size}`;
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: settings(size) });
      await desk.page.evaluate(() => {
        const signals = document.querySelector("[data-book-signals-switch]");
        if (signals?.getAttribute("aria-pressed") === "false") signals.click();
      });
      await desk.run(20);
      await sleep(250);
      assert.equal(await desk.count("[data-book-signals]"), 1, `${at}: the strip of the signals`);
      out.push(...(await onEachOther("[data-book-signals]")).map((line) => `${at}, signals: ${line}`));
      await openPanel("add panel: HIP-3 Guard");
      await desk.run(40);
      out.push(...(await onEachOther('[data-panel-kind="guard"]')).map((line) => `${at}, guard: ${line}`));
      assert.equal(await desk.count("[data-guard-empty]"), 1, `${at}: the guard watches nothing`);
      if (await desk.page.evaluate(() => { const card = document.querySelector("[data-guard-empty]"); return card.scrollHeight > card.clientHeight + 1 || card.firstElementChild.getBoundingClientRect().top < card.getBoundingClientRect().top - 0.5; })) out.push(`${at}: the words of the guard's empty card are taller than the card`);
      await desk.page.click(() => document.querySelector('[data-desk-mode="bots"]'));
      await desk.page.waitFor(() => document.querySelector("[data-bots-row], [data-bot-row], [data-row-stop]") !== null, { what: "the list of bots" });
      if (!(await desk.exists("[data-bot-journal]"))) await desk.page.evaluate(() => document.querySelector("[data-row-stop]")?.closest("tr, li, [role=row], [data-bots-row]")?.click());
      await sleep(250);
      assert.equal(await desk.exists("[data-bot-journal]"), true, `${at}: the bot's card`);
      if (await desk.page.evaluate(() => [...document.querySelectorAll("[data-journal] li > span:first-child")].some((el) => el.scrollWidth > el.clientWidth))) out.push(`${at}: the time of a line of the journal is wider than its column`);
      out.push(...(await onEachOther("[data-bot-journal]")).map((line) => `${at}, journal: ${line}`));
    }
  assert.deepEqual(out, []);
  assert.deepEqual(desk.page.errors, []);
});

test("X-Ray, Top in a low panel: its head and the line at the foot do not lie on each other", { skip }, async () => {
  const out = [];
  for (const [width, height] of [[1280, 720], [1366, 768], [1440, 900]])
    for (const size of [12, 15]) {
      const at = `${width}x${height}, text ${size}`;
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", prefs: { ...settings(size), "kerf.xray.view": "top" } });
      await desk.post("/api/top-traders/switch", { enabled: true, consent: true });
      await openPanel("add panel: X-Ray");
      await desk.run(80);
      await desk.page.waitFor(() => document.querySelector("[data-top-strip]") !== null, { what: `${at}: Top` });
      await sleep(300);
      out.push(...(await onEachOther("[data-xray]")).map((line) => `${at}: ${line}`));
      const rows = await desk.page.evaluate(() => document.querySelector("[data-top-rows]")?.clientHeight ?? 0);
      if (rows < 70) out.push(`${at}: the list of the traders is ${rows} px high`);
    }
  assert.deepEqual(out, []);
  assert.deepEqual(desk.page.errors, []);
});
