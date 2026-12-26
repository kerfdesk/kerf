// Live, before the first read of the account: the orders, the tabs' numbers and the book's position line say that they wait for it, not that there
// is nothing ("No open orders", 0, FLAT). The list of positions and the figures: v131-account-unread-visual.test.mjs.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-holdings-unread");
});
after(async () => {
  await desk?.stop();
});

const as = async (mode, value) => {
  await desk.page.evaluate(
    (m, v) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => {
        if (message.t === "hello") return { ...message, exec_mode: m, mode: m, network: "mainnet", sandbox: false, account: `0x${"ab".repeat(20)}` };
        if (message.t === "state") return { ...message, positions: [], orders: [], session: { ...message.session, account_value: v } };
        return message;
      };
      box.desk().send(box.desk().hello());
    },
    mode,
    value,
  );
  await desk.run(3);
};
const see = () =>
  desk.page.evaluate(() => {
    const words = (e) => e?.innerText.replace(/\s+/g, " ").trim() ?? null;
    const tab = (name) => words([...document.querySelectorAll("[data-bottom-panel] [role=tab], [data-bottom-panel] button")].find((b) => b.offsetParent !== null && words(b).startsWith(name)));
    return { orders: words(document.querySelector('[data-empty-state="orders"]')), slot: words(document.querySelector("[data-position-slot]")), kind: document.querySelector("[data-position-slot]")?.dataset.positionSlot ?? null, tabs: [tab("Open orders"), tab("Positions")] };
  });

test("Live, the account not read yet: no word that there is nothing; read, or on Paper, there is", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE" });
  await desk.bottomTab("^Open orders");
  await as("live", null);
  const waiting = await see();
  assert.match(waiting.orders, /^Reading your orders…/);
  assert.match(waiting.slot, /^reading…/);
  assert.doesNotMatch(waiting.slot, /FLAT|no position/);
  assert.deepEqual(waiting.tabs, ["Open orders", "Positions"], "no 0 on the tabs");
  for (const [mode, value] of [["live", 0], ["paper", null]]) {
    await as(mode, value);
    const known = await see();
    assert.match(known.orders, /^No open orders/, mode);
    assert.match(known.slot, /^FLAT/, mode);
    assert.deepEqual(known.tabs, ["Open orders 0", "Positions 0"], mode);
  }
});
