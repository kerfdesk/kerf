// v1.2.3: the task box of the workspace ticket does not flip. TaskBox decides between "open" and "folded to a N task row" from the room the form leaves it. The decision
// counted the box's own 8 px margin once folded (a folded box has none) and not when open, so with the room within those 8 px it folded, saw 8 px more room, opened, saw
// less, folded again: the ticket flipped between the two every half second, and the visual gate's picture of the refused order (the error line in the foot makes the room
// that tight) differed from one capture to the next. Measured here the way the gate's scene is made: the Clean workspace of a real desk with a position, a ladder working and a
// refused order's error line in the foot, the window's height moved in steps of 2 px: at every height the box's state is the same in every sample of a second.
// Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { chooseMode } from "./position-row-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-task-box-steady");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const TICKET = "[data-order-entry] [data-ticket]";

test("the ticket's task box keeps its state at every height of the window: open or folded, never one then the other", { skip, timeout: 240_000 }, async () => {
  await desk.open({ width: 1366, height: 768, labs: false });
  await desk.asRealDesk();
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  await chooseMode(desk, "clean");
  await desk.page.waitFor((s) => document.querySelector(`${s} [data-ticket-foot]`) !== null, { args: [TICKET], what: "the ticket's foot" });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.run(30);
  // the engine refuses the order: its words stand in the foot, which is what takes the room
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (path, init) => (path.split("?")[0] === "/api/chase/start" ? Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: "the engine did not answer this request" }) }) : real(path, init));
  });
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.page.waitFor((s) => /did not answer/.test(document.querySelector(`${s} [data-ticket-foot]`)?.innerText ?? ""), { args: [TICKET], what: "the refusal in the foot" });
  await desk.dismissToasts();
  await desk.page.waitFor((s) => document.querySelector(`${s} [data-task-list]`)?.children.length >= 1, { args: [TICKET], what: "the ladder's card" });
  const states = [];
  const unsteady = [];
  for (let height = 700; height <= 860; height += 2) {
    await desk.page.viewport(1366, height);
    await desk.frame();
    await sleep(120);
    const seen = new Set();
    for (let i = 0; i < 6; i += 1) {
      seen.add(await desk.page.evaluate((s) => document.querySelector(`${s} [data-task-list]`)?.dataset.taskListFitted ?? "none", TICKET));
      await sleep(90);
    }
    states.push(`${height}:${[...seen].join("/")}`);
    if (seen.size > 1) unsteady.push(`${height} px: ${[...seen].join(" then ")}`);
  }
  assert.ok(states.some((s) => /:folded$/.test(s)) && states.some((s) => /:(all|rows)$/.test(s)), `the sweep crosses from folded to open (${states.join(" ")})`);
  assert.deepEqual(unsteady, [], "the box's state is the same in every sample, at every height");
  assert.deepEqual(errors(), []);
});
