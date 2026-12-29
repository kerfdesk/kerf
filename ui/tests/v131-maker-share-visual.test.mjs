// The maker share at the foot of the ticket is asked for once a minute at most (v1.3.1): the core reads the whole journal for it, and a desk
// with a bot asked after every fill.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-maker-share");
});
after(async () => {
  await desk?.stop();
});

const share = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-account-tiles] *")].map((e) => e.textContent).find((t) => /^Maker share today.+/.test(t)) ?? null);
/** the core's state says that this many fills have come, one more with every step */
const fills = async (from, count) => {
  for (let i = 0; i < count; i++) {
    await desk.page.evaluate((n) => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, session: { ...message.session, fills: n } } : message);
    }, from + i);
    await desk.run(1);
  }
};

test("twenty fills in a row are one question, not twenty; the first fill of the day is shown at once", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  assert.match(await share(), /no fills yet/);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 }));
  await desk.run(4);
  await desk.page.waitFor(() => /Maker share today\s*\d+%/.test(document.querySelector("[data-account-tiles]")?.textContent ?? ""), { what: "the share after the first fill" });
  await desk.clearRequests();
  await fills(100, 20);
  assert.ok((await desk.requests("/api/analytics")).length <= 1, `asked ${(await desk.requests("/api/analytics")).length} times`);
  assert.match(await share(), /\d+%/, "the figure stays while the next one is waited for");
});
