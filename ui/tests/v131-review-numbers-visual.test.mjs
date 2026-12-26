// v1.3.1 (the list of findings, 11, 12, 36, 37, 102, 103): two numbers of one thing on Review say why they are two, and Replay reads its recordings
// each time it opens (`kerf record` in a terminal adds one while the desk runs).
//
// The browser part needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BY_TOOL_NOTE } from "../src/analytics.ts";
import { marketsText } from "../src/basket.ts";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-review-numbers");
});
after(async () => {
  await desk?.stop();
});

const open = async (id) => {
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await desk.page.waitFor((page) => document.querySelector(`[data-desk-page="${page}"]`) !== null, { args: [id], what: "the pages of Review" });
  await desk.page.click((page) => document.querySelector(`[data-desk-page="${page}"]`), id);
  await desk.page.waitFor((page) => document.querySelector(`[data-desk-review="${page}"]`) !== null, { args: [id], what: `Review, ${id}` });
  await desk.run(4);
};
const text = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.textContent.trim() ?? null, selector);

test("a basket counts its markets in words: 1 market, 2 markets", () => {
  assert.equal(marketsText(0), "0 markets");
  assert.equal(marketsText(1), "1 market");
  assert.equal(marketsText(6), "6 markets");
});

test("Results: under By tool it says whose a result is and what is counted in it", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  await desk.post("/api/order/market", { coin: "BTC", is_buy: true, usd: 2000 });
  await desk.run(8);
  await open("analytics");
  await desk.page.waitFor(() => document.querySelector("[data-engines-note]") !== null, { what: "the note under By tool" });
  assert.equal(await text("[data-engines-note]"), BY_TOOL_NOTE);
  assert.match(BY_TOOL_NOTE, /closed by hand or by a rule is not under Bots/);
  assert.match(BY_TOOL_NOTE, /Entry fees of what is still open are counted, funding is not/);
});

test("Costs: the orders of this session and the orders the forecast learned from say which they are", { skip }, async () => {
  await open("cost");
  await desk.page.click(() => document.querySelector("[data-scorecard-page] summary, [data-scorecard-page] button"));
  await desk.page.waitFor(() => document.querySelector('[data-scorecard-tile="smart-maker"]') !== null, { what: "how KERF filled your orders" });
  assert.match(await text('[data-scorecard-tile="smart-maker"]'), /filled \/ sent, this session/);
  assert.match(await text("[data-fit-headline]"), /(\d+ orders?, last 30 days|No orders yet)$/);
});

test("Replay is called so on its page, and reads the recordings again each time it opens", { skip }, async () => {
  const reads = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.method === "GET" && r.path === "/api/l2/recordings").length);
  await open("replay");
  await desk.page.waitFor(() => document.querySelector("[data-replay-lab-desk]") !== null, { what: "Replay" });
  const once = await reads();
  assert.ok(once >= 1, "read as it opens");
  assert.doesNotMatch(await desk.page.evaluate(() => document.querySelector('[data-desk-review="replay"]').innerText), /L2 Replay Lab/);
  await open("cost");
  await open("replay");
  assert.ok((await reads()) > once, "and again when it is opened the next time");
});
