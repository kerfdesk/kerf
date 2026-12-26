// v1.2.3, CANCEL ALL and FLATTEN ALL in the pop-out windows where orders are sent or cancelled (UI audit row 5). The windows that read have none.
// Which windows is a decision of src/popout.ts (`popTrades`): the chart, the DOM ladder, Positions, Open orders, Order Entry, Pairs / Spread and the
// Script strategies, and of the three windows of BOTS (v1.3.1) the list and the card of a bot, where a bot is stopped (Activity only reads). For every one of the 21 windows this checks, at the size the desk opens it at (src/popout.ts SIZES; the DOM ladder's 380 x 720
// is the narrowest), that the pair is there or is not, that it lies wholly inside the window and answers at all five points, that a click on CANCEL ALL
// reaches the simulated core, and that FLATTEN ALL asks for its second click. On the simulated core as a real desk. Needs Chrome, Chromium or Edge.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { POP_KINDS, POP_PANELS, popTrades } from "../src/popout.ts";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-popout-kill");
});

after(async () => {
  await desk?.stop();
});

const OWN = { chart: [960, 620], dom: [380, 720], positions: [1100, 420], orders: [960, 360], log: [1180, 420], analytics: [1120, 640], alerts: [960, 420] };
const popReady = () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0;
const windows = [
  ...POP_PANELS.filter((p) => p !== "panel").map((panel) => ({ id: panel, request: { panel }, query: `&pop=${panel}${panel === "chart" || panel === "dom" ? "&coin=HYPE" : ""}${panel === "chart" ? "&interval=1m" : ""}`, size: OWN[panel] })),
  ...POP_KINDS.map((kind) => ({ id: `panel-${kind}`, request: { panel: "panel", kind }, query: `&pop=panel&kind=${kind}`, size: [900, 640] })),
];

test("the list of windows that carry the pair is the code's: 9 of the 21", () => {
  assert.equal(windows.length, 21);
  assert.deepEqual(windows.slice(-3).map((w) => w.id), ["panel-bots-list", "panel-bots-card", "panel-bots-log"], "the three panels of BOTS");
  assert.deepEqual(
    windows.filter((w) => popTrades(w.request)).map((w) => w.id),
    ["chart", "dom", "positions", "orders", "panel-order", "panel-script", "panel-pairs", "panel-bots-list", "panel-bots-card"],
  );
  assert.equal(popTrades({ panel: "panel" }), false, "a panel window that names no panel carries none");
});

for (const w of windows) {
  const wants = popTrades(w.request);
  test(`${w.id} at ${w.size.join("x")}: ${wants ? "CANCEL ALL and FLATTEN ALL are in the header, inside the window, and work" : "no CANCEL ALL or FLATTEN ALL (it only reads)"}`, { skip }, async () => {
    await desk.open({ width: w.size[0], height: w.size[1], labs: true, query: w.query, ready: popReady });
    await desk.asRealDesk();
    await desk.dismissToasts();
    const found = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-kill-switches]");
      const header = document.querySelector("[data-pop-header]");
      if (!box) return { present: false };
      const buttons = [...box.querySelectorAll("button")];
      const inside = buttons.every((b) => {
        const r = b.getBoundingClientRect();
        return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
      });
      const hits = buttons.map((b) => {
        const r = b.getBoundingClientRect();
        // 3 px in from each corner: a button's corner is rounded by 7 px (v1.3.1), and a point 2 px in lies outside the curve, on the row behind it
        const points = [[r.left + 3, r.top + 3], [r.right - 3, r.top + 3], [r.left + 3, r.bottom - 3], [r.right - 3, r.bottom - 3], [r.left + r.width / 2, r.top + r.height / 2]];
        return points.filter(([x, y]) => {
          const top = document.elementFromPoint(x, y);
          return top === b || b.contains(top);
        }).length;
      });
      return { present: true, words: buttons.map((b) => b.textContent.trim()), inside, hits, inHeader: Boolean(header?.contains(box)), page: [document.documentElement.scrollWidth <= window.innerWidth + 1, document.documentElement.scrollHeight <= window.innerHeight + 1] };
    });
    assert.equal(found.present, wants, wants ? "the pair is in the window" : "a window that only reads has no pair");
    if (!wants) {
      assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
      return;
    }
    assert.deepEqual(found.words, ["Cancel all", "Flatten all"], "the same words as the header of the desk");
    assert.equal(found.inHeader, true, "in the header of the window");
    assert.equal(found.inside, true, "wholly inside the window");
    assert.deepEqual(found.hits, [5, 5], "nothing lies over either button");
    assert.deepEqual(found.page, [true, true], "the page does not scroll");
    // CANCEL ALL: one click, one request
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-kill-switches] button"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/cancel-all"), { what: "CANCEL ALL reaching the core" });
    assert.equal((await desk.requests("/api/cancel-all")).length, 1);
    // FLATTEN ALL: the first click asks ("Confirm flatten?", nothing sent), the second sends
    await desk.clearRequests();
    await desk.page.click(() => document.querySelectorAll("[data-kill-switches] button")[1]);
    assert.match(await desk.page.evaluate(() => document.querySelectorAll("[data-kill-switches] button")[1].textContent.trim()), /^confirm flatten\?$/i);
    assert.equal((await desk.requests("/api/flatten-all")).length, 0, "the first click sends nothing");
    // the armed label is the longest word the pair says: it still fits inside the window
    const armed = await desk.page.evaluate(() => {
      const r = document.querySelectorAll("[data-kill-switches] button")[1].getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth;
    });
    assert.equal(armed, true, "the armed button is inside the window too");
    await desk.page.click(() => document.querySelectorAll("[data-kill-switches] button")[1]);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/flatten-all"), { what: "FLATTEN ALL reaching the core" });
    assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
  });
}
