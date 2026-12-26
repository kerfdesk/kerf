// Setup in a narrow window (855 and 960 px): the words of a button stand inside it. The offsets of the Smart Maker defaults ran over each other, and
// "Escalating IOC" over its button (v1.3.1).
//
// Run: node --test tests/v131-setup-narrow-visual.test.mjs   (KERF_SHOTS=<folder> keeps the screens). Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { skip, startDesk } from "./desk-page.mjs";

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
let desk;
before(async () => {
  if (!skip) desk = await startDesk("setup-narrow");
});
after(async () => {
  await desk?.stop();
});

/** The buttons of Setup whose words are wider or higher than the button, and what is written past their edge. */
const tight = () =>
  desk.page.evaluate(() => {
    const out = [];
    for (const button of document.querySelectorAll('[data-setup] button, [data-setup] [role="radio"], [data-setup] [role="tab"]')) {
      if (button.getClientRects().length === 0 || button.clientWidth < 4) continue;
      const box = button.getBoundingClientRect();
      const range = document.createRange();
      const walk = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      let over = 0;
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (node.textContent.trim() === "" || node.parentElement.closest(".sr-only, .truncate")) continue;
        range.selectNodeContents(node);
        for (const line of range.getClientRects()) over = Math.max(over, line.right - box.right, box.left - line.left, line.bottom - box.bottom, box.top - line.top);
      }
      // a word cut with "…" is as unread as one past the edge
      const cut = [button, ...button.querySelectorAll(".truncate")].some((el) => el.scrollWidth > el.clientWidth + 1);
      if (over > 0.5 || cut) out.push(`${button.closest("[data-setup-control]")?.dataset.setupControl ?? "-"}: ${button.innerText.replace(/\s+/g, " ").trim()} (${Math.round(over)}${cut ? ", cut" : ""})`);
    }
    return out;
  });

test("every button of Setup holds its words at 855 and 960 px, in Basic and in Advanced", { skip }, async () => {
  const found = [];
  for (const width of [855, 960, 1024]) {
    await desk.open({ width, height: 800 });
    await desk.palette("setup: account");
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-command="setup:tab:account"]')), { what: "the Account row" });
    await desk.page.click(() => document.querySelector('[data-command="setup:tab:account"]'));
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-body]")), { what: "Setup" });
    for (const level of ["basic", "advanced"]) {
      await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), level);
      for (const tab of SETUP_TABS) {
        await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab.id);
        await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [tab.id], what: tab.label });
        await desk.run(2);
        await desk.frame();
        for (const line of await tight()) found.push(`${width} ${level} ${tab.id} ${line}`);
        if (level === "advanced" && tab.id === "risk") {
          const hint = await desk.page.evaluate(() => {
            const field = document.querySelector('[data-setup-control="smart-maker"] [data-field="Price offset"] [data-field-hint]');
            return { words: field.innerText, cut: field.scrollWidth > field.clientWidth };
          });
          assert.deepEqual(hint, { words: "Ticks from the touch", cut: false }, `${width}: the words beside Price offset`);
          for (const id of ["smart-maker", "flatten-cap"]) {
            await desk.page.evaluate((name) => document.querySelector(`[data-setup-control="${name}"]`).scrollIntoView({ block: "center" }), id);
            await desk.frame();
            if (SHOTS) {
              mkdirSync(SHOTS, { recursive: true });
              await desk.page.screenshot(path.join(SHOTS, `setup-${id}-${width}.png`));
            }
          }
        }
      }
    }
  }
  assert.deepEqual(found, []);
  assert.deepEqual(desk.page.errors, []);
});
