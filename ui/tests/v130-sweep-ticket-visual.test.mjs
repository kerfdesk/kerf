// The new desk's ticket, BUY as a taker and as a maker: one order for each way to press the button twice (press-sweep.mjs), also when the
// market of the desk changes between the two clicks.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-ticket");
  await desk.open({ width: 1600, height: 900, desk: "modes" });
  await desk.asRealDesk();
  await desk.run(4);
});
after(async () => {
  await desk?.stop();
});

const start = () => document.querySelector("#maker-start");
const ready = (method) => async () => {
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.post("/api/cancel-all", {});
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-ticket]") !== null, { what: "the ticket" });
  if ((await desk.page.evaluate(() => document.querySelector("[data-ticket-stop]")?.dataset.ticketStop)) === "on") await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await desk.typeInto("[data-ticket-size] input", "200");
  await desk.page.click((m) => document.querySelector(`[data-ticket-method-option="${m}"]`), method);
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim().toUpperCase() === "BUY"));
  await desk.run(2);
  await sleep(300);
};
const otherMarket = async () => {
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(1);
};

for (const method of ["taker", "maker"]) {
  test(`the new desk's ticket, BUY ${method}: each gesture is one order`, { skip }, async () => {
    const result = await sweep(desk, { name: `the ticket, BUY (${method})`, prepare: ready(method), find: start, gestures: ["dbl", "two", "enter", "space", "tap", "moved"], between: otherMarket });
    assert.deepEqual(wrong(result), [], line(result));
  });
}
