// Three columns beside the ticket at a larger text (LEDGER 32, M-15): what has no room goes into a menu or is left out whole. Nothing is cut in the middle
// of a word or a number, and nothing lies on its neighbour: the head and the tape of X-Ray, the headers of two charts in one panel, the head of the DOM.
//
// Run: node --test tests/v131-narrow-columns-visual.test.mjs   (KERF_SHOTS=<folder> keeps the screens)

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { captureWorkspace, normalise } from "../src/workspaceTree.ts";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("narrow-columns");
});
after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
/** What is cut or drawn over in these parts of the page: a text that a box clips in its middle (a "…" is such a cut too), a hint longer than its field, two texts on one place. */
const faults = (selectors) =>
  desk.page.evaluate((list) => {
    const out = [];
    const pen = document.createElement("canvas").getContext("2d");
    for (const selector of list)
      for (const root of document.querySelectorAll(selector)) {
        if (root.getBoundingClientRect().width === 0) continue;
        const seen = [];
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const node = walk.currentNode;
          const words = node.nodeValue.trim();
          if (words === "" || node.parentElement.closest(".sr-only, canvas") || getComputedStyle(node.parentElement).visibility === "hidden") continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) {
            if (r.width === 0) continue;
            const box = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            for (let up = node.parentElement; up; up = up.parentElement) {
              const style = getComputedStyle(up);
              if (style.overflowX === "visible" && style.overflowY === "visible") continue;
              const u = up.getBoundingClientRect();
              box.left = Math.max(box.left, u.left);
              box.right = Math.min(box.right, u.right);
              box.top = Math.max(box.top, u.top);
              box.bottom = Math.min(box.bottom, u.bottom);
            }
            const height = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
            // out of sight whole: left out, not cut (the last row of a list may stand under its edge)
            if (box.right - box.left <= 0.5 || height < r.height * 0.5) continue;
            if (r.width - (box.right - box.left) > 1.5) out.push(`cut: "${words}" ${Math.round(box.right - box.left)} of ${Math.round(r.width)} px`);
            seen.push({ words, box });
          }
        }
        for (let i = 0; i < seen.length; i += 1)
          for (let j = i + 1; j < seen.length; j += 1) {
            const [a, b] = [seen[i], seen[j]];
            const across = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
            const down = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
            // lines of a dense list touch by their line boxes: the letters meet from about a half of the line
            if (across > 2 && down > 0.45 * Math.min(a.box.bottom - a.box.top, b.box.bottom - b.box.top)) out.push(`over: "${a.words}" and "${b.words}"`);
          }
        for (const field of root.querySelectorAll("input[placeholder]")) {
          if (field.value !== "" || field.getBoundingClientRect().width === 0) continue;
          const style = getComputedStyle(field);
          pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const room = field.getBoundingClientRect().width - 2 - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const wide = pen.measureText(field.placeholder).width;
          if (wide > room + 1) out.push(`cut hint: "${field.placeholder}" ${Math.round(room)} of ${Math.round(wide)} px`);
        }
      }
    return [...new Set(out)];
  }, selectors);

const XRAY = '[data-ws-frame][data-panel-kind="xray"]';
const XRAY_PARTS = [`${XRAY} > [data-panel-head]`, `${XRAY} [data-tape-area]`];
const DOM_HEAD = ["[data-dom-ladder] > :nth-child(1)"];
const view = async (word) => {
  await desk.page.click((name, frame) => [...document.querySelectorAll(`${frame} [data-panel-head-slot] button`)].find((b) => b.textContent.trim() === name), word, XRAY);
  await desk.run(4);
  await sleep(150);
};
const layout = async (id) => {
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the layout menu");
  await desk.page.click((name) => document.querySelector(`[data-desk-layout-item="${name}"]`), id);
  await wait((name) => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === name, `the ${id} layout`, [id]);
  await desk.run(4);
  await desk.settled();
};
/** The desk of the finding: the chart's panel with two charts, X-Ray and the DOM side by side over the strip, the ticket beside them. */
const COLUMNS = {
  root: {
    type: "split",
    id: "n-root",
    dir: "row",
    sizes: [0.75, 0.25],
    children: [
      {
        type: "split",
        id: "n-left",
        dir: "column",
        sizes: [0.72, 0.28],
        children: [
          { type: "split", id: "n-panels", dir: "row", sizes: [0.43, 0.29, 0.28], children: ["chart", "xray", "dom"].map((id) => ({ type: "stack", id: `s-${id}`, panels: [id], active: id })) },
          { type: "stack", id: "s-positions", panels: ["positions"], active: "positions" },
        ],
      },
      { type: "stack", id: "s-order", panels: ["order"], active: "order" },
    ],
  },
  panels: { chart: { kind: "chart", layout: "2", flow: "" }, xray: { kind: "xray", view: "tape" }, dom: { kind: "dom", view: "dom" }, positions: { kind: "positions", tab: "positions" }, order: { kind: "order" } },
};
const columns = (size) => prefs(size, { workspace: { v: 1, current: captureWorkspace(normalise(COLUMNS)), name: null } });
/** the text size as Setup stores it: the page puts its own back over one that is only set on the page */
const prefs = (size, more = {}) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, text_size: { v: 1, size }, ...more } }) });

for (const [width, height] of [[1280, 720], [1440, 900], [1920, 1080]]) {
  test(`${width}x${height}: two charts in one panel beside X-Ray and the DOM, text 12 and 15`, { skip }, async () => {
    for (const px of [12, 15]) {
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", prefs: columns(px) });
      await wait((frame) => document.querySelector(frame) !== null && document.querySelectorAll("[data-chart-cell-header]").length === 2, "X-Ray and two charts", [XRAY]);
      await desk.run(12);
      await desk.settled();
      for (const word of ["X-Ray", "Tape"]) {
        await view(word);
        await shot(`columns-${width}-${px}-${word}`);
        assert.deepEqual(await faults([...XRAY_PARTS, ...DOM_HEAD, "[data-chart-cell-header]"]), [], `text ${px}, ${word}`);
      }
      // each chart has its timeframes: all of them as buttons, or one menu that has all of them
      const cells = await desk.page.evaluate(() =>
        [...document.querySelectorAll("[data-chart-cell-header]")].map((cell) => ({
          buttons: [...cell.querySelectorAll(".seg-group button")].filter((b) => /^\d+[mhd]$/.test(b.textContent.trim()) && b.getBoundingClientRect().width > 0).length,
          menu: (cell.querySelector("[data-cell-timeframe]")?.getBoundingClientRect().width ?? 0) > 0,
        })),
      );
      assert.equal(cells.length, 2);
      assert.equal(await desk.page.evaluate((frame) => getComputedStyle(document.querySelector(`${frame} [data-tape-cols]`)).fontSize, XRAY), `${px}px`);
      for (const cell of cells) assert.ok(cell.menu ? cell.buttons === 0 : cell.buttons === 7, `text ${px}: ${JSON.stringify(cells)}`);
    }
    assert.deepEqual(desk.page.errors, []);
  });

  for (const density of ["comfortable", "compact"])
    test(`${width}x${height}: Scalper, ${density}, text 12 and 15`, { skip }, async () => {
      for (const px of [12, 15]) {
        await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", prefs: prefs(px, { density: { v: 1, density } }) });
        await layout("scalper");
        for (const word of ["X-Ray", "Tape"]) {
          await view(word);
          await shot(`scalper-${density}-${width}-${px}-${word}`);
          assert.deepEqual(await faults([...XRAY_PARTS, ...DOM_HEAD]), [], `text ${px}, ${word}`);
        }
        // since when the volume is counted is there wherever it has room beside Center and Auto
        const note = await desk.page.evaluate(() => {
          const row = document.querySelector("[data-volume-note]");
          const part = [...row.querySelectorAll(".whitespace-nowrap")][0].getBoundingClientRect();
          return { room: Math.round(row.getBoundingClientRect().width), wide: Math.round(part.width), seen: part.top < row.getBoundingClientRect().bottom - 4 };
        });
        assert.equal(note.seen, note.wide + 2 <= note.room, `text ${px}: ${JSON.stringify(note)}`);
      }
      assert.deepEqual(desk.page.errors, []);
    });
}

test("the timeframe of a chart is chosen in its menu when the buttons have no room", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, coin: "BTC", prefs: columns(15) });
  const menu = '[data-chart-cell-header="1"] [data-cell-timeframe] [data-select]';
  await desk.page.click((s) => document.querySelector(s), menu);
  await wait(() => document.querySelector("[data-select-list]") !== null, "the list");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-select-list] [role=option]")].map((o) => o.innerText.replace(/\W/g, ""))), ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
  await desk.page.click(() => [...document.querySelectorAll("[data-select-list] [role=option]")].find((o) => /4h/.test(o.innerText)));
  await wait((s) => document.querySelector(s).dataset.value === "4h", "4h", [menu]);
});

// Random presses on the real desk (23.12), window 1600: Results as a panel of Trading, 630 px wide. Its toolbar was one line that did not
// wrap: Fills CSV stood half past the panel's edge and Expand wholly, and nothing could press them.
test("Results as a narrow panel: every button of its toolbar is inside the panel", { skip }, async () => {
  const root = { type: "split", id: "n-root", dir: "row", sizes: [0.5, 0.5], children: ["chart", "analytics"].map((id) => ({ type: "stack", id: `s-${id}`, panels: [id], active: id })) };
  const desk2 = { root, panels: { chart: { kind: "chart", layout: "1", flow: "" }, analytics: { kind: "analytics" } } };
  for (const [width, size] of [[1280, 12], [1280, 15], [1024, 15], [1600, 13]]) {
    await desk.open({ width, height: 800, desk: "modes", labs: false, coin: "BTC", prefs: prefs(size, { workspace: { v: 1, current: captureWorkspace(normalise(desk2)), name: null } }) });
    await wait(() => document.querySelector("[data-analytics-toolbar]") !== null, "the toolbar of Results");
    await desk.settled();
    const seen = await desk.page.evaluate(() => {
      const bar = document.querySelector("[data-analytics-toolbar]");
      const panel = bar.closest("[data-ws-frame]") ?? bar.parentElement;
      const edge = panel.getBoundingClientRect();
      const items = [...bar.querySelectorAll("button, a")].map((e) => ({ name: e.innerText.trim() || e.title, r: e.getBoundingClientRect() }));
      return { panel: Math.round(edge.width), names: items.map((i) => i.name), out: items.filter((i) => i.r.right > edge.right + 0.5 || i.r.left < edge.left - 0.5).map((i) => `${i.name} ${Math.round(i.r.right - edge.right)}px past`) };
    });
    assert.ok(seen.names.includes("Fills CSV") && seen.names.includes("Days CSV") && seen.names.includes("Copy card"), `${width}, text ${size}: the buttons are there: ${seen.names}`);
    assert.deepEqual(seen.out, [], `${width}, text ${size}, a panel of ${seen.panel} px`);
  }
});

// LEDGER 372: Pairs in a panel of 340 px. The words of the form ("Anti-Snipe ON") ended 66 px past the edge, and so did the buttons that close a pair:
// the panel does not scroll sideways, so no mouse could reach "Taker close".
test("Pairs as a narrow panel: the words, the switches and the buttons that close a pair are inside it", { skip }, async () => {
  const wrong = [];
  const past = async (what) => {
    await desk.settled();
    const seen = await desk.page.evaluate(() => {
      const panel = [...document.querySelectorAll("[data-ws-frame]")].at(-1);
      const edge = panel.getBoundingClientRect();
      // what stands in a box that scrolls sideways can be reached
      const scrolls = (el) => {
        for (let up = el.parentElement; up && up !== panel; up = up.parentElement) if (/auto|scroll/.test(getComputedStyle(up).overflowX) && up.scrollWidth > up.clientWidth && up.matches("[data-pair-legs]")) return true;
        return false;
      };
      const all = [...panel.querySelectorAll("button, a, input, span, th, td, table, p, div")].filter((el) => el.getBoundingClientRect().width > 0 && !el.closest(".truncate") && !scrolls(el));
      // a line that ends in "…" keeps its words from everybody: the switches of the form are read there
      const cut = [...panel.querySelectorAll(".truncate")].filter((el) => /Anti-Snipe/.test(el.innerText) && el.scrollWidth > el.clientWidth + 1).map((el) => `cut: ${el.innerText.slice(-30)}`);
      return {
        width: Math.round(edge.width),
        words: panel.innerText.replace(/\s+/g, " "),
        out: all.filter((el) => el.getBoundingClientRect().right > edge.right + 0.5).map((el) => `${el.tagName} "${(el.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 30)}" to ${Math.round(el.getBoundingClientRect().right - edge.left)}`).slice(0, 4).concat(cut),
      };
    });
    wrong.push(...seen.out.map((line) => `${seen.width} px, ${what}: ${line}`));
    return seen.words;
  };
  const press = (words) =>
    desk.page.click((w) => [...[...document.querySelectorAll("[data-ws-frame]")].at(-1).querySelectorAll("button")].find((b) => b.innerText.trim().toLowerCase().startsWith(w.toLowerCase())), words);
  for (const [share, size] of [[0.2, 12], [0.215, 15], [0.34, 12]])
    for (const kind of ["Spread", "Spot-Perp Carry"]) {
      const root = { type: "split", id: "n-root", dir: "row", sizes: [1 - share, share], children: ["chart", "pairs"].map((id) => ({ type: "stack", id: `s-${id}`, panels: [id], active: id })) };
      const desk2 = { root, panels: { chart: { kind: "chart", layout: "1", flow: "" }, pairs: { kind: "pairs" } } };
      await desk.open({ width: 1600, height: 1000, desk: "modes", labs: true, coin: "BTC", prefs: prefs(size, { workspace: { v: 1, current: captureWorkspace(normalise(desk2)), name: null } }) });
      await desk.settled();
      await press(kind);
      if (kind === "Spread") await press("ETH / BTC");
      await sleep(500);
      assert.match(await past(`${kind}, text ${size}, the form`), /Anti-Snipe (ON|OFF)/);
      await press(kind === "Spread" ? "Open pair" : "Open carry");
      await desk.run(20);
      await wait(() => /Unwind/i.test([...document.querySelectorAll("[data-ws-frame]")].at(-1).innerText) && /Events/i.test([...document.querySelectorAll("[data-ws-frame]")].at(-1).innerText), "the pair's card");
      await past(`${kind}, text ${size}, a pair at work`);
      await desk.page.evaluate(() => document.querySelector("[data-pair-legs]")?.scrollIntoView({ block: "center" }));
      await shot(`pairs-${share}-${size}-${kind.slice(0, 6)}`);
    }
  assert.deepEqual(wrong, []);
});
