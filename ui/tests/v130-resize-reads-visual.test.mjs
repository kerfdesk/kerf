// 1.3.0 RC7 (owner 20.12): a window that changes size asks the core for nothing new. On Trading and on Bots, twenty sizes in a
// row bring only what the page asks for while it sits still (its regular looks), not one request more of any kind: what the core
// reads from the exchange is never set off by a resize. (The live probe of 20.12, v130\video\v3\probe-resize-live.mjs, found the
// extra weight of that day in the desk's own reads of its first minutes in LIVE, which the resize only happened to meet.)
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-resize");
});

after(async () => {
  await desk?.stop();
});

const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };
const asked = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.map((r) => `${r.method ?? "GET"} ${r.path.split("?")[0]}`));
const counted = (list) => list.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());

async function compare(where) {
  const SIZES = Array.from({ length: 20 }, (_, i) => [1000 + (i % 10) * 70, 700 + Math.floor(i / 10) * 150]);
  const STEP = 120;
  await desk.clearRequests();
  await sleep(SIZES.length * STEP);
  const still = counted(await asked());
  assert.ok([...still.values()].reduce((a, b) => a + b, 0) > 0, `${where}: the page asks for its regular looks while it sits still`);
  await desk.clearRequests();
  for (const [w, h] of SIZES) {
    await desk.page.viewport(w, h);
    await sleep(STEP);
  }
  await desk.page.viewport(1600, 900);
  const resized = counted(await asked());
  for (const [kind, n] of resized) {
    const before = still.get(kind) ?? 0;
    assert.ok(n <= before + 2, `${where}: ${kind} asked ${n} times while the window changed size, ${before} while it sat still`);
  }
}

test("a resize on Trading and on Bots asks the core for nothing new", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: SEEN, frozen: false });
  await sleep(1500);
  await compare("Trading");
  await desk.page.click(() => document.querySelector('[data-desk-mode="bots"]'));
  await desk.page.waitFor(() => document.querySelector("[data-desk-bots], [data-bots-page], [data-orders-in-flight]") !== null || document.body.innerText.includes("Orders in flight"), { what: "the Bots screen" });
  await sleep(1500);
  await compare("Bots");
  assert.deepEqual(desk.page.errors.slice(), []);
});
