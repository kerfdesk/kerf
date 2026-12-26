// The head of the price ladder holds its own buttons (LEDGER 32): Center and Auto are 24 px and the head was 22, so they stood on its edge and on the first row.
// Looked at with each density, in the layout where the ladder is the widest panel.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-dom-head");
});
after(async () => {
  await desk?.stop();
});

const press = async (find, arg) => { await desk.page.click(find, arg); await desk.settled(); };
const menu = async () => {
  await press(() => document.querySelector("[data-desk-layout-menu]"));
  await desk.page.waitFor(() => document.querySelector('[data-desk-layout-item="scalper"]') !== null, { what: "the layouts" });
};

test("Center and Auto stand inside the head of the ladder at every density, and the rows begin under them", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, coin: "BTC" });
  await desk.run(3);
  await menu();
  await press(() => document.querySelector('[data-desk-layout-item="scalper"]'));
  for (const density of ["Compact", "Large", "Comfortable"]) {
    await menu();
    await press((d) => [...document.querySelectorAll("[data-desk-density-row] button")].find((b) => b.textContent.trim().toLowerCase() === d.toLowerCase()), density);
    await desk.key("Escape");
    await desk.run(2);
    await desk.settled();
    const seen = await desk.page.evaluate(() => {
      const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; };
      const ladder = document.querySelector("[data-dom-ladder]"), head = ladder.firstElementChild;
      return { density: document.documentElement.dataset.density, head: box(head), next: box(head.nextElementSibling), buttons: [...head.querySelectorAll("button")].map((b) => ({ name: b.textContent.trim(), ...box(b) })) };
    });
    assert.equal(seen.density, density.toLowerCase());
    assert.deepEqual(seen.buttons.map((b) => b.name), ["Center", "Auto"]);
    for (const b of seen.buttons) assert.ok(b.top >= seen.head.top && b.bottom <= seen.head.bottom && b.bottom <= seen.next.top, `${density}: ${JSON.stringify(seen)}`);
  }
});
