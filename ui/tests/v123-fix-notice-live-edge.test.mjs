// v1.2.3, where the notice of a proposal stands against the chart's live edge (design review C-8: "the notice sits over the middle of the candles"). It may
// cover candles - it must be noticed - but a person who decides on a proposal needs to see where the price is right now. So the stack keeps clear of the
// live edge of every chart in view (src/proposals.ts `liveEdgeOf`: the last ~12 % of the plot and the whole price axis, over the chart's height) wherever the
// page has a place clean of every control (ProposalsToasts.tsx `measure`, a tier before the stack's old place), and never covers the ticket.
//
// Measured in a real browser on the simulated core, at 1366x768 and 1280x720, in the classic page (Smart Maker & Ladder, Candles) and the three built-in
// workspaces (Clean, Scalper, Orderflow), with one and with three proposals waiting: the stack's cards do not touch the chart's LAST candle (its column
// from the chart's own bar spacing and offset), the PRICE TAG on the axis (the row the chart publishes), or the ticket (the order entry). Where the page has
// no room for the whole edge band, the line printed says so (LIVE-EDGE ...: band clear or not); the last candle, the tag and the ticket are held either way.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); every browser test fails on any pageerror / console.error.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { KEEP_GAP, LIVE_EDGE_SHARE, PRICE_AXIS_WIDTH, liveEdgeOf } from "../src/proposals.ts";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-notice-live-edge");
});

after(async () => {
  await desk?.stop();
});

test("the live edge of a chart is the last 12 % of its plot and the whole price axis, over the chart's height", () => {
  assert.equal(LIVE_EDGE_SHARE, 0.12);
  // a chart box of 653 x 342 with a plot of 586: the band starts 12 % of the plot before the axis (the zone's own gap, which the stack keeps, is part of the band)
  const edge = liveEdgeOf({ left: 316, top: 180, right: 969, bottom: 522 }, 586);
  assert.deepEqual(edge, { left: Math.floor(316 + 586 - 586 * 0.12) + KEEP_GAP, top: 180, right: 969, bottom: 522 });
  // a chart that does not publish its plot: the axis is PRICE_AXIS_WIDTH wide
  const unknown = liveEdgeOf({ left: 0, top: 0, right: 666, bottom: 300 }, null);
  assert.equal(unknown.left, Math.floor(666 - PRICE_AXIS_WIDTH - (666 - PRICE_AXIS_WIDTH) * 0.12) + KEEP_GAP);
  assert.equal(unknown.right, 666);
  // a plot as wide as the box (nothing published that makes sense): the same rule
  assert.equal(liveEdgeOf({ left: 0, top: 0, right: 666, bottom: 300 }, 700).left, unknown.left);
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const COINS = ["BTC", "ETH", "SOL"];
const SIZES = [
  [1366, 768],
  [1280, 720],
];
const WORKSPACES = ["classic", "clean", "scalper", "orderflow"];

const prefsOf = (id, height) => ({ "kerf.hotkeys": "on", "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id, viewportClass(height))), name: null } } }) });

/** the page with its candle chart in view: the classic page on its Smart Maker tab with Candles, or a built-in workspace */
async function openPage(kind, size) {
  const workspace = kind !== "classic";
  await desk.open({ width: size[0], height: size[1], prefs: workspace ? prefsOf(kind, size[1]) : { "kerf.hotkeys": "on" }, labs: true, workspace });
  await desk.asRealDesk();
  await desk.run(6);
  await desk.dismissToasts();
  if (!workspace) {
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    if (await desk.has("^Candles$")) await desk.press("^Candles$");
    await desk.run(4);
  }
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-axis-rows]")].some((e) => e.dataset.chartPaneSize && e.getBoundingClientRect().width > 0), { what: "the candle chart" });
}

async function waiting(n) {
  for (let i = 0; i < n; i += 1) {
    await desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), { coin: COINS[i], side: "buy", size_usd: 30 + i, reason: "The bid side of the book is stacking up and funding is flat: a small passive buy joins the bid.", client: `agent-${i}`, ttl_seconds: 300 });
    await desk.run(1);
  }
  await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") !== null && document.querySelector("[data-proposal-stack]").getBoundingClientRect().left >= 0, { what: "the notice, placed" });
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  // the stack measures the page again on a resize: wait for the frame, not for a timer
  await desk.page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await desk.frame();
  await desk.frame();
  await desk.settled();
}

/** what the stack covers: against each chart in view, its last candle, its price tag, its live-edge band; and the ticket */
const measure = () => {
  const cut = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  };
  const stack = document.querySelector("[data-proposal-stack]");
  const cards = [...stack.children].map(rect).filter((r) => r.right > r.left && r.bottom > r.top);
  const onCards = (box) => cards.some((c) => cut(c, box));
  const charts = [...document.querySelectorAll("[data-axis-rows]")]
    .filter((e) => e.dataset.chartPaneSize && e.getBoundingClientRect().width > 0)
    .map((el) => {
      const r = rect(el);
      const [paneW, paneH] = el.dataset.chartPaneSize.split("x").map(Number);
      const spacing = Number(el.dataset.chartSpacing);
      const offset = Number(el.dataset.chartOffset);
      // the newest bar's centre: the pane's right end less the bars of right margin (the chart's own `barAt`)
      const x0 = r.left + paneW - 1 - offset * spacing;
      const half = Math.max(3, spacing / 2 + 1);
      const candle = { left: x0 - half, right: x0 + half, top: r.top, bottom: r.top + paneH };
      const tags = (el.dataset.chartAxisTags ?? "").split("|").filter(Boolean).map((t) => ({ y: Number(t.split(" ")[0]), text: t.split(" ").slice(1).join(" ") }));
      const tagBoxes = tags.map((t) => ({ left: r.left + paneW, right: r.right, top: r.top + t.y - 9, bottom: r.top + t.y + 9 }));
      const band = { left: r.left + paneW - paneW * 0.12, right: r.right, top: r.top, bottom: r.bottom };
      return { box: [r.left, r.top, r.right, r.bottom].map(Math.round), candle: onCards(candle), candleAt: Math.round(x0), tag: tagBoxes.some(onCards), tags: tags.map((t) => t.text), band: onCards(band) };
    });
  const tickets = [...document.querySelectorAll("[data-ticket]")].map((el) => onCards(rect(el)));
  const s = stack.getBoundingClientRect();
  return { charts, ticket: tickets.some(Boolean), at: [s.left, s.top, s.right, s.bottom].map(Math.round), inWindow: s.left >= 0 && s.top >= 0 && s.right <= innerWidth && s.bottom <= innerHeight, covers: stack.getAttribute("data-proposal-covers") };
};

for (const size of SIZES) {
  for (const kind of WORKSPACES) {
    for (const count of [1, 3]) {
      const scene = `${kind === "classic" ? "classic page" : `${kind} workspace`} ${size[0]}x${size[1]}, ${count} waiting`;
      test(`${scene}: the notice does not cover the chart's last candle, its price tag or the ticket`, { skip }, async () => {
        await openPage(kind, size);
        await waiting(count);
        const seen = await desk.page.evaluate(measure);
        assert.ok(seen.charts.length >= 1, `${scene}: a chart is in view`);
        console.log(`LIVE-EDGE ${scene}: ${seen.charts.map((c) => (c.band ? "band covered" : "band clear")).join(", ")}; stack ${seen.at.join(",")} covers=${seen.covers}`);
        assert.equal(seen.inWindow, true, `${scene}: the stack is inside the window: ${JSON.stringify(seen)}`);
        for (const chart of seen.charts) {
          assert.equal(chart.candle, false, `${scene}: the last candle (x ${chart.candleAt}) is covered: ${JSON.stringify(seen)}`);
          assert.equal(chart.tag, false, `${scene}: the price tag (${chart.tags.join(", ")}) is covered: ${JSON.stringify(seen)}`);
        }
        assert.equal(seen.ticket, false, `${scene}: the ticket is covered: ${JSON.stringify(seen)}`);
        assert.deepEqual(errors(), []);
      });
    }
  }
}
