// v1.3.1 (look-131, K.6), the strip's half: two HIP-3 exchanges can list a market of one name. The sandbox has such a pair, `xyz:NVDA` and
// `io:NVDA`. Wherever the strip of the new desk (Positions, Orders, Execution) or what opens from it names one of them, a person can tell which:
// the name stands with its dex ("xyz:NVDA"), or, where the page writes the symbol alone, the dex is beside it, pale ("Protect · NVDA xyz").
// Until v1.3.1 the head of a position's Protect said "Protect · NVDA" for both.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-dex-names");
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

const PAIR = ["xyz:NVDA", "io:NVDA"];

/** Every piece of text on the page that names NVDA, outside the chart, the book and the order panel: where it is, and whether its dex can be read there. */
const names = () =>
  desk.page.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!/NVDA/.test(node.nodeValue)) continue;
      const el = node.parentElement;
      if (!el || !el.getClientRects().length) continue;
      const box = el.closest("[role=dialog], [data-overlay], [data-panel-kind]");
      const where = !box ? "page" : box.dataset.panelKind ? `panel ${box.dataset.panelKind}` : box.getAttribute("role") === "dialog" ? "dialog" : "popover";
      if (/^panel (chart|order|dom|book|tape)$/.test(where) || where === "page") continue;
      // the dex is in the text itself, or it is the pale tag right beside the symbol
      const tag = el.parentElement?.querySelector(":scope > [data-dex-tag]") ?? el.querySelector(":scope > [data-dex-tag]");
      const every = [...node.nodeValue.matchAll(/(\w+:)?NVDA/g)];
      out.push({ where, text: node.nodeValue.trim().slice(0, 70), told: every.every((m) => m[1] === "xyz:" || m[1] === "io:") || tag !== null, tag: tag?.dataset.dexTag ?? null });
    }
    return out;
  });

/** The tab of the strip, pressed only when it is not the open one (a press on the open tab folds the strip). */
const bottomTab = async (id) => {
  await desk.page.evaluate((name) => {
    const tab = document.querySelector(`[data-bottom-tabs] [data-tab="${name}"]`);
    if (!tab.classList.contains("tab-on")) tab.click();
  }, id);
  await desk.frame();
};

for (const [width, height] of [
  [1440, 900],
  [1280, 720],
  [855, 893],
]) {
  const at = `${width}x${height}`;

  test(`${at}: xyz:NVDA and io:NVDA are told apart in Positions, Orders and Execution, in their questions, and in the head of Protect`, { skip, timeout: 180_000 }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false });
    await desk.post("/api/order/market", { coin: "xyz:NVDA", is_buy: true, usd: 1000 });
    await desk.post("/api/order/market", { coin: "io:NVDA", is_buy: false, usd: 1000 });
    await desk.post("/api/order/limit", { coin: "xyz:NVDA", is_buy: true, px: 140, usd: 500, far_ok: true });
    await desk.post("/api/order/limit", { coin: "io:NVDA", is_buy: true, px: 141, usd: 500, far_ok: true });
    await desk.run(6);
    await desk.page.waitFor(() => document.querySelector('[data-bottom-tabs] [data-tab="positions"] [data-tab-count]')?.textContent.trim() === "2", { what: "the two positions" });
    await desk.frame();

    for (const tab of ["positions", "orders", "log"]) {
      await bottomTab(tab);
      const found = await names();
      const strip = found.filter((row) => row.where === "panel positions");
      assert.ok(strip.length >= 2, `${at}, ${tab}: both markets are named (${JSON.stringify(found)})`);
      assert.deepEqual(found.filter((row) => !row.told), [], `${at}, ${tab}: every NVDA says its dex`);
      await shot(`dex-${tab}-${at}`);
    }

    await bottomTab("positions");
    for (const coin of PAIR) {
      const dex = coin.split(":")[0];
      const row = `[data-position-card="${coin}"], [data-position-row="${coin}"]`;
      // in a narrow panel the buttons of a row are the line under it. The head of Protect writes the symbol alone: the dex is beside it
      await desk.page.click((sel) => (document.querySelector(sel).querySelector('[data-act="protect"]') ?? document.querySelector(sel).nextElementSibling.querySelector('[data-act="protect"]')), row);
      await desk.page.waitFor(() => document.querySelector("[data-overlay][data-pos-controls] .panel-title") !== null, { what: `Protect of ${coin}` });
      const head = await desk.page.evaluate(() => {
        const title = document.querySelector("[data-overlay][data-pos-controls] .panel-title");
        const tag = title.querySelector("[data-dex-tag]");
        const box = title.getBoundingClientRect();
        return { text: title.innerText.replace(/\s+/g, " ").trim(), tag: tag?.dataset.dexTag ?? null, tagTitle: tag?.title ?? "", whole: title.scrollWidth <= title.clientWidth + 1 && box.width > 0, pale: tag ? getComputedStyle(tag).color !== getComputedStyle(title).color : false };
      });
      assert.equal(head.text, `Protect · NVDA ${dex}`, `${at}: the head of Protect of ${coin}`);
      assert.equal(head.tag, dex, `${at}: the dex of ${coin}`);
      assert.ok(head.tagTitle.includes(`"${dex}"`) && /same name/.test(head.tagTitle), `${at}: the tag says what it is (${head.tagTitle})`);
      assert.ok(head.whole && head.pale, `${at}: the head is whole and its dex is pale (${JSON.stringify(head)})`);
      assert.deepEqual((await names()).filter((found) => !found.told), [], `${at}: Protect of ${coin} open, every NVDA says its dex`);
      if (coin === PAIR[0]) await shot(`dex-protect-${at}`);
      await desk.key("Escape");
      await desk.page.waitFor(() => document.querySelector("[data-overlay][data-pos-controls]") === null, { what: "Protect closed" });

      // the question of a close names the market with its dex
      await desk.page.click((sel) => (document.querySelector(sel).querySelector('[data-act="close"]') ?? document.querySelector(sel).nextElementSibling.querySelector('[data-act="close"]')), row);
      await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { what: `the question of closing ${coin}` });
      const asked = await names();
      assert.ok(asked.some((found) => found.where === "dialog" && found.text.includes(coin)), `${at}: the question names ${coin} (${JSON.stringify(asked.filter((found) => found.where === "dialog"))})`);
      assert.deepEqual(asked.filter((found) => !found.told), [], `${at}: the question of closing ${coin}, every NVDA says its dex`);
      await desk.press("^Cancel$", '[role="dialog"]');
      await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the question closed" });
    }
    assert.deepEqual(await desk.requests("/api/positions/close"), [], `${at}: nothing was closed`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  });
}
