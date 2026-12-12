// Where the proposal notice stands (src/components/ProposalsToasts.tsx, src/proposals.ts `placeStack`), measured by the real layout engine at the
// two small sizes where a window has no room clear of every control (the chart, a table and the Edge Radar are all open, with Labs on). The rule:
//
//   The notice NEVER covers what a person needs while a proposal waits: the header and its banners (CANCEL ALL, FLATTEN ALL, PAUSE BOTS / RESUME
//   BOTS, CONNECT, the mode switch), the order entry (the ticket and its action button), the markets list, the positions panel with its tabs, and any
//   tab strip (the main tabs, a panel's own). It stands where it covers no control at all when the page has such a place (`data-proposal-covers
//   = "nothing"`); when it has none it may cover PASSIVE content, the rows and chips of a table or a chart's own controls in the page's main area, and takes
//   the place that covers the least of it (`"passive"`). It never needs to say "needed": that value would be a tab strip or a zone covered.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("proposal-notice-layout");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
];

/** What the stack covers, measured in the page: every control under it, and every zone it must not touch. */
function measure() {
  const stack = document.querySelector("[data-proposal-stack]");
  const s = stack.getBoundingClientRect();
  const hit = (r) => r.width > 0 && r.height > 0 && r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top;
  const covered = [];
  document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"]').forEach((el) => {
    if (stack.contains(el) || getComputedStyle(el).visibility === "hidden") return;
    const r = el.getBoundingClientRect();
    if (!hit(r)) return;
    covered.push({
      text: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40),
      header: el.closest("header") !== null,
      zone: el.closest("[data-toast-keepout]") !== null && !stack.contains(el),
      strip: el.closest('nav[aria-label="Main tabs"], [role="tablist"]') !== null,
      main: el.closest("main") !== null,
    });
  });
  // the zones themselves (a gap between two buttons of the ticket is still the ticket)
  const zones = [...document.querySelectorAll("[data-toast-keepout]")].filter((z) => z !== stack && !stack.contains(z) && hit(z.getBoundingClientRect())).map((z) => z.getAttribute("data-ticket") ?? z.getAttribute("data-bottom-panel") ?? z.tagName.toLowerCase());
  const header = document.querySelector("header").getBoundingClientRect();
  return { covers: stack.getAttribute("data-proposal-covers"), left: s.left, top: s.top, headerBottom: header.bottom, covered, zones, inside: s.left >= 0 && s.right <= window.innerWidth && s.bottom <= window.innerHeight };
}

for (const [width, height] of SIZES) {
  test(`the proposal notice at ${width}x${height} covers no tab strip, zone, header button or kill switch, and only passive content where it must`, { skip }, async () => {
    await desk.open({ width, height });
    // a minute of the simulated market: the Edge Radar has rows, the toasts and tables are as full as they get
    await desk.run(600);
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "BTC", side: "buy", size_usd: 30, reason: "the book leans bid", client: "claude" }));
    await desk.run(4);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") !== null && document.querySelector("[data-proposal-stack]").getBoundingClientRect().left >= 0, { what: "the notice, placed" });
    const seen = [];
    // the placement is read again on a resize and every 400 ms: the rule holds at the first place and after it has been measured again
    for (let round = 0; round < 3; round += 1) {
      const m = await desk.page.evaluate(measure);
      seen.push(m);
      const words = JSON.stringify({ round, covers: m.covers, at: [m.left, m.top], covered: m.covered, zones: m.zones });
      assert.deepEqual(m.zones, [], `it lies on a zone: ${words}`);
      assert.equal(m.inside, true, `it is inside the window: ${words}`);
      assert.ok(m.top >= m.headerBottom, `it starts under the header: ${words}`);
      for (const c of m.covered) {
        assert.equal(c.header, false, `it covers a header button: ${words}`);
        assert.equal(c.zone, false, `it covers a control of the order entry, the markets list or the positions panel: ${words}`);
        assert.equal(c.strip, false, `it covers a tab strip: ${words}`);
        assert.equal(c.main, true, `it covers a control outside the page's main area: ${words}`);
      }
      // what it says about itself is what is true: nothing covered, or passive content, never "needed"
      assert.equal(m.covers, m.covered.length === 0 ? "nothing" : "passive", words);
      await desk.page.evaluate(() => window.dispatchEvent(new Event("resize")));
      await desk.frame();
    }
    // it did not wander between measurements (a card that jumped would be pressed by mistake)
    assert.deepEqual(new Set(seen.map((m) => `${m.left},${m.top}`)).size, 1, JSON.stringify(seen.map((m) => [m.left, m.top])));
    assert.deepEqual(desk.page.errors, []);
  });
}
