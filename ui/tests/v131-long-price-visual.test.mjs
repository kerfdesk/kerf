// Long prices on the new desk (v1.3.1, look-131 M.2): BTC at 100,234 and at 1,234,567 and a token at 0.00001234. On Trading with the book and with the DOM
// ladder, the Limit form, the Journal and Bots, at four sizes of the window: no text lies over another one, and no number is cut.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-long-price");
});
after(async () => {
  await desk?.stop();
});

const SIZES = [[855, 900], [1280, 720], [1440, 900], [1920, 1080]];
const PRICES = [["BTC", "100234"], ["BTC", "1234567"], ["PURR/USDC", "0.00001234"]];

/** Every text in sight that lies over another one, and every number whose end cannot be seen. */
const faults = () =>
  desk.page.evaluate(() => {
    const [W, H] = [innerWidth, innerHeight];
    const seen = [];
    const cut = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      const text = node.nodeValue.trim();
      const el = node.parentElement;
      if (!text || !el || el.closest(".sr-only, [role=status], [aria-hidden=true]")) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (box.width < 2 || box.height < 2 || box.right <= 0 || box.bottom <= 0 || box.left >= W || box.top >= H) continue;
      const top = document.elementFromPoint(Math.min(W - 1, Math.max(0, box.left + box.width / 2)), Math.min(H - 1, Math.max(0, box.top + box.height / 2)));
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      // what is seen of it: a box that hides what is over its edge (or ends it with three dots) shows no more than its own width
      let [left, right] = [box.left, box.right];
      const number = /\d/.test(text) && !/[A-Za-z]{3,}/.test(text);
      for (let up = el; up && up !== document.body; up = up.parentElement) {
        if (getComputedStyle(up).overflowX === "visible") continue;
        const clip = up.getBoundingClientRect();
        if (number && (box.right > clip.right + 1.5 || box.left < clip.left - 1.5)) cut.push(text);
        [left, right] = [Math.max(left, clip.left), Math.min(right, clip.right)];
      }
// by its lines: a phrase that goes on in a second line stands in two places, not in the box around both
      for (const line of range.getClientRects()) {
        const [from, to] = [Math.max(left, line.left), Math.min(right, line.right)];
        if (to > from) seen.push({ text, node, box: { left: from, right: to, top: line.top, bottom: line.bottom } });
      }
    }
    // a tag beside a price (Entry, Stop) is whole as well
    for (const tag of document.querySelectorAll("[data-book-tag]")) {
      const [box, clip] = [tag.getBoundingClientRect(), tag.parentElement.getBoundingClientRect()];
      if (box.width > 0 && box.right > clip.right + 0.5) cut.push(`the tag ${tag.innerText}`);
    }
    const over = [];
    for (let i = 0; i < seen.length; i += 1)
      for (let j = i + 1; j < seen.length; j += 1) {
        if (seen[i].node === seen[j].node) continue;
        const [a, b] = [seen[i].box, seen[j].box];
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 1.5 && y > 4) over.push(`${seen[i].text.slice(0, 24)} x ${seen[j].text.slice(0, 24)}`);
      }
    return { texts: seen.length, over: over.slice(0, 6), cut: [...new Set(cut)].slice(0, 8) };
  });

/** The screens a long price is read on: how each is opened, and what is there once it is. */
const SCREENS = [
  ["the book", async () => {}, () => document.querySelectorAll("[data-book-row]").length > 6],
  [
    "the DOM ladder",
    () => desk.page.click(() => [...document.querySelectorAll("[data-ws-leaf] button, [data-ws-body-kind=dom] button, [data-book-head] button")].find((b) => b.textContent.trim() === "DOM")),
    () => document.querySelectorAll("[data-ladder-row]").length > 6,
  ],
  ["Limit", () => desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]')), () => (document.querySelector("[data-limit-price] input")?.value ?? "") !== ""],
  [
    "the Journal",
    async () => {
      await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
      await desk.page.waitFor(() => document.querySelector('[data-desk-page="journal"]') !== null, { what: "the pages of Review" });
      await desk.page.click(() => document.querySelector('[data-desk-page="journal"]'));
    },
    () => document.querySelector('[data-desk-review="journal"]') !== null,
  ],
  ["Bots", () => desk.page.click(() => document.querySelector('[data-desk-mode="bots"]')), () => document.querySelector("[data-bots-view], [data-bots-toolbar], [data-bots-pane]") !== null],
];

for (const [coin, px] of PRICES)
  test(`${coin} at ${px}: nothing lies over anything and no number is cut, on Trading, the ladder, Limit, the Journal and Bots at four sizes`, { skip }, async () => {
    const bad = [];
    for (const [width, height] of SIZES) {
      await desk.open({ width, height, desk: "modes", labs: false, coin, query: `&bots=1&px=${encodeURIComponent(`${coin}:${px}`)}` });
      await desk.run(4);
      // a position and a resting order: their tags stand beside the prices
      const mid = await desk.page.evaluate((c) => window.__KERF_SANDBOX__.desk().state().mids?.[c] ?? null, coin).catch(() => null);
      await desk.post("/api/order/market", { coin, is_buy: true, usd: 2000 });
      await desk.run(2);
      for (const [name, open, there] of SCREENS) {
        await open();
        await desk.page.waitFor(there, { what: `${width}x${height} ${name}` });
        await desk.run(2);
        await sleep(250);
        const found = await faults();
        assert.ok(found.texts > 20, `${width}x${height} ${name}: ${found.texts} texts, mid ${mid}`);
        if (found.over.length || found.cut.length) bad.push(`${width}x${height} ${name}: ${[...found.over, ...found.cut.map((t) => `cut ${t}`)].join("; ")}`);
      }
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(desk.page.errors, []);
  });
