// v1.3.1 (look-131, K.6), the half of the market and its order: two HIP-3 exchanges can list a market of one name (the sandbox has `xyz:NVDA` and
// `io:NVDA`). The market strip, the order button of every kind of order, the question of a limit order and the leverage window say which one it is, and
// so does the title of the browser's tab. Until v1.3.1 the tab, the leverage window and the head of Perp pulse said "NVDA" for both.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-dex-order");
});
after(async () => {
  await desk?.stop();
});

const words = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? null, selector);
const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });

for (const coin of ["xyz:NVDA", "io:NVDA"]) {
  const dex = coin.split(":")[0];
  test(`${coin}: the strip, the button, the leverage window and the tab of the browser name the exchange`, { skip, timeout: 150_000 }, async () => {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
    await desk.post("/api/select", { coin });
    await desk.run(8);
    await wait((c) => document.querySelector("[data-market-strip]").innerText.includes(c), "the market in the strip", [coin]);
    for (const way of ["maker", "taker", "limit", "twap"]) {
      await desk.page.click((w) => document.querySelector(`[data-ticket-method-option="${w}"]`), way);
      await wait((c) => document.querySelector("[data-ticket-action] button")?.innerText.includes(c), `the button of ${way} says ${coin}`, [coin]);
    }
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="maker"]'));
    await desk.page.click(() => document.querySelector("[data-ticket-margin] button"));
    await wait(() => document.querySelector("[data-leverage-popover]") !== null, "the leverage window");
    assert.match(await words("[data-leverage-popover] .panel-title"), new RegExp(`^Leverage · NVDA ${dex}$`));
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-leverage-popover]").getAttribute("aria-label")), `Leverage for ${coin}`);
    await desk.key("Escape");
    await wait((d) => new RegExp(`^NVDA ${d} \\$[\\d.,]+`).test(document.title), "the tab of the browser", [dex]);
    assert.deepEqual(desk.page.errors, []);
  });
}

test("a market of Hyperliquid's own has no tag, and Perp pulse of the classic desk names the exchange", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false, coin: "BTC" });
  await desk.run(4);
  await wait(() => /^BTC \$/.test(document.title), "BTC in the tab");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-pulse-head] [data-dex-tag]")), null);
  await desk.post("/api/select", { coin: "io:NVDA" });
  await desk.run(8);
  await wait(() => /NVDA io/.test(document.querySelector("[data-pulse-head]")?.innerText.replace(/\s+/g, " ") ?? ""), "the exchange in the head of Perp pulse");
});
