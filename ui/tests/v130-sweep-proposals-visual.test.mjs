// Confirm of an agent's proposal on its card, in the Proposals tab and on the Agent page: a small one is confirmed once, and one gesture
// never passes the double confirm of a large one (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-proposals");
});
after(async () => {
  await desk?.stop();
});

const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
const CONFIRM = /^\/api\/proposals\/[^/]+\/confirm$/;

const WHERE = {
  "its card": {
    open: async () => {
      await desk.open({ width: 1600, height: 900 });
      await desk.asRealDesk();
    },
    find: () => document.querySelector("[data-proposal-card] [data-proposal-confirm]"),
  },
  "the Proposals tab": {
    open: async () => {
      await desk.open({ width: 1600, height: 900 });
      await desk.asRealDesk();
      await desk.bottomTab("^PROPOSALS");
    },
    find: () => document.querySelector("[data-bottom-panel] [data-proposal-row] [data-proposal-confirm]"),
  },
  "the Agent page": {
    open: async () => {
      await desk.open({ width: 1600, height: 900, desk: "modes" });
      await desk.asRealDesk();
      await desk.chord("F4", "F4", 0, 115);
      await desk.page.waitFor(() => document.querySelector("[data-desk-automation]") !== null, { what: "the Automation mode" });
      await desk.page.click(() => document.querySelector('[data-desk-pages] [data-desk-page="agent"]'));
      await desk.page.waitFor(() => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === "agent", { what: "the Agent page" });
    },
    find: () => document.querySelector("[data-desk-automation] [data-proposal-confirm]"),
  },
};

for (const [where, place] of Object.entries(WHERE)) {
  for (const big of [false, true]) {
    const name = `Confirm on ${where}, a ${big ? "large" : "small"} proposal`;
    test(`${name}: ${big ? "one gesture sends nothing" : "each gesture confirms once"}`, { skip }, async () => {
      const prepare = async () => {
        await place.open();
        await desk.run(2);
        const p = await propose({ coin: "BTC", side: "buy", size_usd: big ? 80 : 20, reason: big ? "big" : "small", client: "a" });
        assert.equal(Boolean(p.needs_double_confirm), big, `needs the double confirm: ${JSON.stringify(p).slice(0, 200)}`);
        await desk.page.waitFor((src) => (0, eval)(`(${src})`)() != null, { args: [String(place.find)], what: `Confirm: ${where}` });
        await sleep(1000); // the card has been on the screen long enough to be pressed
      };
      const result = await sweep(desk, { name, prepare, find: place.find, routes: CONFIRM, gestures: ["dbl", "two", "enter", "space", "tap"] });
      assert.ok(Object.values(result).every((r) => r.ok !== null), `every gesture ran: ${Object.values(result).map((r) => r.note).join(" | ")}`);
      if (big) assert.deepEqual(Object.entries(result).filter(([, r]) => r.ok > 0).map(([g, r]) => `${g}: ${r.ok}`), [], "one gesture does not pass the double confirm");
      else assert.deepEqual(wrong(result), [], line(result));
    });
  }
}
