// 1.3.0: no screen draws a dash in place of a value or ends a text in an ellipsis. The sandbox in KERF Night, warmed with a few fills
// of each kind (market orders, Smart Maker tasks, closes) and run past the +30 s markout, then every screen of the new desk read for a
// text that is only a dash ("—", "–", "-"), a pair of dashes ("— / —"), a word and a dash ("liq —"), or a text that ends in "…".
// An empty state ("No fills in this range") is a sentence, not a dash: it passes.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-no-dash");
});

after(async () => {
  await desk?.stop();
});

const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };

/** The texts of the page that are a dash in place of a value, or cut with an ellipsis, with the data-* attributes around them. */
const scan = () =>
  desk.page.evaluate(() => {
    const out = [];
    const where = (el) => {
      const parts = [];
      for (let e = el; e && parts.length < 2; e = e.parentElement) {
        const d = [...e.attributes].find((a) => a.name.startsWith("data-") && a.name !== "data-overlay");
        if (d) parts.push(`${d.name}${d.value ? `=${d.value.slice(0, 24)}` : ""}`);
      }
      return parts.join(" < ");
    };
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const text = node.textContent.trim();
      const el = node.parentElement;
      if (!text || !el || el.closest("script,style,[aria-hidden=true]") || !el.getClientRects().length) continue;
      if (/^[-—–]$|[—–]\s*\/\s*[—–]|^[—–]\s|\s[—–]$|…$/.test(text)) out.push(`${JSON.stringify(text.slice(0, 40))} @ ${where(el)}`);
    }
    return [...new Set(out)];
  });

const go = async (mode, page) => {
  await desk.page.evaluate((m) => document.querySelector(`[data-desk-mode="${m}"]`)?.click(), mode);
  await desk.frame();
  if (page) {
    await desk.page.evaluate((p) => document.querySelector(`[data-desk-page="${p}"]`)?.click(), page);
  }
  await desk.run(8);
  await desk.frame();
};

test("no screen of the warmed desk shows a dash in place of a value, or a text cut with an ellipsis", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: SEEN, query: "&palette=kerf-night&bots=1" });
  await desk.page.evaluate(() => {
    const sb = window.__KERF_SANDBOX__;
    for (const [path, body] of [
      ["/api/order/market", { coin: "BTC", is_buy: true, usd: 1200 }],
      ["/api/chase/start", { coin: "ETH", is_buy: true, usd: 800, urgency: "urgent" }],
      ["/api/order/market", { coin: "SOL", is_buy: false, usd: 600 }],
      ["/api/chase/start", { coin: "HYPE", is_buy: true, usd: 500, urgency: "normal" }],
    ]) {
      try {
        sb.post(path, body);
      } catch {
        // refused: the next one
      }
    }
  });
  await desk.run(120);
  await desk.page.evaluate(() => {
    const sb = window.__KERF_SANDBOX__;
    for (const [path, body] of [
      ["/api/order/market", { coin: "BTC", is_buy: false, usd: 700 }],
      ["/api/order/market", { coin: "SOL", is_buy: true, usd: 300 }],
    ]) {
      try {
        sb.post(path, body);
      } catch {
        // refused: the next one
      }
    }
  });
  await desk.run(400);
  const found = {};
  for (const [mode, page] of [
    ["trading", null],
    ["review", "cost"],
    ["review", "journal"],
    ["review", "analytics"],
    ["review", "replay"],
    ["automation", "rules"],
    ["automation", "agent"],
    ["bots", null],
  ]) {
    await go(mode, page);
    const seen = await scan();
    if (seen.length) found[`${mode}${page ? `/${page}` : ""}`] = seen;
  }
  assert.deepEqual(found, {}, "a dash or an ellipsis in place of a value");
  assert.deepEqual(desk.page.errors, []);
});
