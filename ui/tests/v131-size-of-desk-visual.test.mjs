// A total typed for a basket on Paper, and a strategy's dialog filled in there, are not of the Live desk (v1.3.1). The ticket and the other forms are in
// v131-asked-on-visual; these two kept what was typed, and one press sent it on Live.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-size-of-desk");
});
after(async () => {
  await desk?.stop();
});

const LIVE = { exec_mode: "live", mode: "live", network: "mainnet", sandbox: false };
/** the desk's `hello` says this from now on */
const become = async (patch) => {
  await desk.page.evaluate((p) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "hello" ? { ...message, ...p } : message);
    box.desk().send(box.desk().hello());
  }, patch);
  await desk.run(3);
};
const words = () => desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
const total = () =>
  desk.page.evaluate(() => [...document.querySelectorAll("[data-basket] label")].find((label) => /^total/i.test(label.innerText.trim())).querySelector("input").value);
const market = (n) => desk.page.evaluate((i) => document.querySelector(`[aria-label="Market ${i}"]`).value, n);

test("a basket's total typed on Paper is not there on Live, nor what the Paper basket answered; the markets stay", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await desk.bottomTab("^Basket");
  await desk.typeInto('[aria-label="Market 2"]', "ETH");
  await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-basket] label")].find((label) => /^total/i.test(label.innerText.trim())).querySelector("input").setAttribute("data-test-total", ""),
  );
  await desk.typeInto("[data-test-total]", "2400");
  await desk.press("^Send basket$", "[data-basket]");
  await desk.page.waitFor(() => document.querySelector("[data-basket-result]") !== null, { what: "the answer on Paper" });
  // the same desk connected again keeps it
  await become({ session: "another-session" });
  assert.equal(await total(), "2400");
  await desk.clearRequests();
  await become(LIVE);
  assert.equal(await total(), "", "the total of the Paper desk is gone");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-basket-result]") !== null), false, "and so is its answer");
  assert.equal(await market(2), "ETH", "the markets stay");
  // a button that has just answered takes no press for 0.4 s (pressGuard.ts)
  await new Promise((done) => setTimeout(done, 500));
  await desk.press("^Send basket$", "[data-basket]");
  await desk.run(2);
  assert.deepEqual(await desk.requests("/api/basket"), [], "nothing is sent on Live");
});

test("the dialog that starts a strategy closes when the desk goes Live, and says that nothing was sent", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await desk.bottomTab("^Scripts");
  await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library" });
  await desk.typeInto("[data-script-editor] textarea", "enter_long(close > 0)\n");
  await desk.press("^Run$");
  await desk.page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the run" });
  await desk.press("^Run as strategy");
  await desk.page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the dialog" });
  await desk.clearRequests();
  await become({ session: "another-session" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-dialog]") !== null), true, "the same desk connected again keeps it");
  await become(LIVE);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-dialog]") !== null), false);
  assert.match(await words(), /Run as strategy: the desk is Live now, nothing was sent/);
  assert.deepEqual(await desk.requests("/api/script/strategy/start"), []);
});
