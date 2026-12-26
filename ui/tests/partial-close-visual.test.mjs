// One-click partial close and Chase Exit in a real browser, on the desk's simulated core: the close controls (25, 50, 75 and 100 %
// at market, and Chase Exit) of every open position - Close and 50 % on the row of the positions table, the other shares, Chase Exit and
// its +IOC fallback in the row's More popover (v1.2.3), and the one Close 100 % of the order book card - ask first with
// the size and the estimated proceeds when 1-click is locked and go at once when it is unlocked; 50 % halves a position and 100 %
// flattens it; a share under $10 (or one that leaves under $10) is off with the core's words; Chase Exit starts a reduce-only Smart
// Maker with a CHASE EXIT badge, LOCAL, a cancel button, a position row that says it is working, and it fills as a maker; at
// 1920x1080, 1536x864 and 1280x720, in CLASSIC and in preset workspaces.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";
import { closeMore as closeMoreRow, openMore as openMoreRow } from "./position-row-lib.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("partial-close");
});

after(async () => {
  await desk?.stop();
});

const seedWorkspace = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const words = (selector) => desk.page.evaluate((s) => (document.querySelector(s)?.textContent ?? "").split(/\s+/).filter(Boolean).join(" "), selector);
const held = async (coin) => Math.abs(Number((await desk.state()).positions.find((p) => p.coin === coin)?.szi ?? 0));
const dialog = () => desk.page.evaluate(() => document.querySelector('[role="dialog"]')?.innerText.replace(/\s+/g, " ").trim() ?? null);

/** The desk with positions: a long HYPE worth about $2,000 and a short ETH worth about $30 (small enough for the $10 rule to bite). */
async function openWithPositions({ width = 1920, height = 1080, prefs = {}, workspace = false, oneClick = false } = {}) {
  await desk.open({ width, height, prefs, workspace });
  await desk.post("/api/oneclick/arm", { on: oneClick });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 30 });
  await desk.run(16);
}
const showPositions = async () => {
  await desk.bottomTab("^Positions");
  await desk.run(8);
};
/** the share buttons of a coin inside the positions table */
const inTable = (coin) => `section.panel tbody tr:has([data-close-shares="${coin}"]) [data-close-shares="${coin}"]`;
const shareButton = (scope, fraction) => `${scope} [data-close-share="${fraction}"]`;
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
/** the row's More popover (the other shares, Chase Exit and +IOC, Reverse): opened, and its selector */
const openMore = (coin) => openMoreRow(desk, coin);
const closeMore = (coin) => closeMoreRow(desk, coin);
const more = (coin) => `[data-more-menu="${coin}"]`;
/** the four shares of a row, the two on its bar and the two in its popover, by fraction */
const shareRow = async (coin) => {
  await openMore(coin);
  const out = await desk.page.evaluate((c) => [...document.querySelectorAll(`[data-position-row="${c}"] [data-close-share], [data-position-card="${c}"] [data-close-share], [data-more-menu="${c}"] [data-close-share]`)].map((b) => ({ fraction: Number(b.dataset.closeShare), text: b.textContent.trim(), disabled: b.disabled, title: b.title })).sort((a, b) => a.fraction - b.fraction), coin);
  await closeMore(coin);
  return out;
};

test("the close controls of an open position: Close and 50 % on its row, the other shares and Chase Exit in its More popover, one Close 100 % on the order book card (the order ticket has none, so nothing in it moves when a position opens), with their words and tooltips", { skip }, async () => {
  await openWithPositions();
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await showPositions();
  const groups = await desk.page.evaluate(() =>
    [...document.querySelectorAll('[data-close-shares="HYPE"]')].map((group) => ({
      where: group.closest("[data-position-slot]") ? "card" : "table",
      shares: [...group.querySelectorAll("[data-close-share]")].map((b) => [b.textContent.trim(), b.disabled, b.getAttribute("aria-label")]),
      shareTitle: group.querySelector('[data-close-share="1"]').title,
    })),
  );
  assert.deepEqual(groups.map((group) => group.where).sort(), ["card", "table"], "the table and the card of the order book have them, one each");
  const table = groups.find((group) => group.where === "table");
  const card = groups.find((group) => group.where === "card");
  assert.deepEqual(table.shares, [["Close", false, "Close 100% at market"], ["50%", false, "Close 50% at market"]], "the row: Close (the whole position) and 50 %");
  assert.deepEqual(card.shares, [["Close 100%", false, "Close 100% at market"]], "the card: one button, the other shares are on the row");
  for (const group of groups) assert.match(group.shareTitle, /^Close 100% at market: a reduce-only IOC for [\d.]+ HYPE, about \$[\d,]+\. It asks first\.$/);
  // the rest of the old row is in the popover: the other shares, Chase Exit with its +IOC fallback
  const menu = await openMore("HYPE");
  const inside = await desk.page.evaluate((m) => ({
    shares: [...document.querySelectorAll(`${m} [data-close-share]`)].map((b) => [b.textContent.trim(), b.disabled, b.getAttribute("aria-label")]),
    chase: document.querySelector(`${m} [data-chase-exit]`)?.textContent.replace(/\s+/g, " ").trim(),
    chaseTitle: document.querySelector(`${m} [data-chase-exit]`)?.title,
    fallback: document.querySelector(`${m} [data-chase-fallback]`)?.textContent.trim(),
  }), menu);
  assert.deepEqual(inside.shares, [["25%", false, "Close 25% at market"], ["75%", false, "Close 75% at market"]]);
  assert.equal(inside.chase, "Chase Exit 100%", "the whole position until a share is chosen");
  assert.equal(inside.chaseTitle, "Chase Exit 100% (the share chosen last): passive: follows the best bid/ask, reduce-only, no taker fee - it may not fill if the market runs away. It asks first.");
  assert.equal(inside.fallback, "+IOC");
  await closeMore("HYPE");
  // the Smart Maker form has no close row of its own: its size field and its button stay where they are when a position opens
  assert.equal(await desk.exists("[data-order-close]"), false);
  assert.equal(await desk.exists("section[data-ticket] [data-close-shares]"), false);
  // the table has no second set: the Maker | Mkt | Chase switch of its header and the three buttons it drove are gone, the row's popover does it all
  for (const old of ["^Maker$", "^Mkt$", "^Chase$"]) assert.equal(await desk.has(old, "[data-bottom-panel]"), false, `${old} is not in the table`);
  await openMore("HYPE");
  assert.ok(await desk.has("^\\+IOC$", "[data-more-menu]"), "the fallback of Chase Exit is in the popover");
  await closeMore("HYPE");
  assert.deepEqual(desk.page.errors, []);
});

test("a click asks first with the size and the estimated proceeds when 1-click is locked: Cancel sends nothing, Confirm sends the share at market and the position halves", { skip }, async () => {
  await openWithPositions();
  await showPositions();
  const before = await held("HYPE");
  await desk.clearRequests();
  await click(shareButton(inTable("HYPE"), 0.5));
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation" });
  const ask = await dialog();
  assert.match(ask, /^CLOSE 50% OF HYPE /i);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-close-ask]").textContent), /^Sell [\d.]+ HYPE at market, reduce-only: 50% of the long\.$/);
  assert.match(ask, /Estimated proceeds about \$[\d,]+ at the mark, [+-]\$[\d.,]+ of unrealized P&L realized, before fees and slippage\. It leaves about \$[\d,]+ open\./);
  await desk.press("^Cancel$", '[role="dialog"]');
  assert.deepEqual(await desk.requests("/api/positions/close"), [], "Cancel sends nothing");
  assert.equal(await held("HYPE"), before);
  await click(shareButton(inTable("HYPE"), 0.5));
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation again" });
  await desk.press("^Close 50%$", '[role="dialog"]');
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close" });
  const [sent] = await desk.requests("/api/positions/close");
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual(sent.body, { coin: "HYPE", fraction: 0.5, maker: false });
  await desk.run(8);
  const after = await held("HYPE");
  assert.ok(Math.abs(after - before / 2) < before * 0.01, `${after} is half of ${before}`);
  assert.match((await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")).join(" | "))), /HYPE: closing 50% at market \(reduce-only IOC\), [\d.]+/);
  assert.deepEqual(desk.page.errors, []);
});

test("with 1-click unlocked a share goes at once, and 100 % flattens the position", { skip }, async () => {
  await openWithPositions({ oneClick: true });
  await showPositions();
  await desk.clearRequests();
  await click(shareButton(inTable("HYPE"), 1));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close" });
  assert.equal(await desk.exists('[role="dialog"]'), false, "no question");
  const [sent] = await desk.requests("/api/positions/close");
  assert.deepEqual(sent.body, { coin: "HYPE", fraction: 1, maker: false });
  await desk.run(8);
  assert.equal(await held("HYPE"), 0, "flat");
  assert.match(await desk.page.evaluate(() => document.querySelector("section.panel tbody")?.innerText ?? ""), /^ETH/, "only the other position is left");
  // the same from the order book card's row, on the position there
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 600 });
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.clearRequests();
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await click('[data-position-slot] [data-close-share="1"]');
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close from the card" });
  assert.deepEqual((await desk.requests("/api/positions/close"))[0].body, { coin: "HYPE", fraction: 1, maker: false });
  assert.deepEqual(desk.page.errors, []);
});

test("a share under $10, or one that leaves under $10, is off with the core's words; the whole position goes at any size; the buttons' reasons are their tooltips", { skip }, async () => {
  await openWithPositions();
  await showPositions();
  const row = shareRow;
  // a short of about $30: a quarter is $7, three quarters leave $7
  const eth = await row("ETH");
  assert.deepEqual(eth.map((b) => [b.fraction, b.disabled]), [[0.25, true], [0.5, false], [0.75, true], [1, false]]);
  assert.match(eth[0].title, /^25% of this position is \$7\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share$/);
  assert.match(eth[2].title, /^75% would leave \$7\.\d\d, under Hyperliquid's \$10 minimum: close 100% at market \(allowed below \$10\) or a smaller share$/);
  await openMore("ETH");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-more-menu="ETH"] [data-chase-exit]').disabled), false, "Chase Exit of the whole position is worth $30");
  // a click on a disabled share sends nothing
  await desk.clearRequests();
  await desk.page.evaluate(() => document.querySelector('[data-more-menu="ETH"] [data-close-share="0.25"]').click());
  await closeMore("ETH");
  assert.deepEqual(await desk.requests("/api/positions/close"), []);
  assert.equal(await desk.exists('[role="dialog"]'), false);
  // a position of about $12: no share but the whole
  await desk.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 12 });
  await desk.run(16);
  const sol = await row("SOL");
  assert.deepEqual(sol.map((b) => [b.fraction, b.disabled]), [[0.25, true], [0.5, true], [0.75, true], [1, false]]);
  assert.match(sol[1].title, /^50% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10/);
  // the core says the same when it is asked (the page asks before it sends, so this is the core's own word)
  const asked = await desk.page.evaluate(() => { try { window.__KERF_SANDBOX__.post("/api/positions/close", { coin: "SOL", fraction: 0.5 }); return null; } catch (e) { return e.message; } });
  assert.match(asked, /^50% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share$/);
  assert.deepEqual(desk.page.errors, []);
});

test("Chase Exit: a reduce-only Smart Maker with the CHASE EXIT badge, reduce-only and LOCAL, a cancel button, and a position row that says it works; it starts with the share chosen last, never goes to market and fills as a maker", { skip }, async () => {
  await openWithPositions();
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await showPositions();
  // choosing a share (and cancelling its question) is where Chase Exit starts
  await click(shareButton(inTable("HYPE"), 0.5));
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the question" });
  await desk.press("^Cancel$", '[role="dialog"]');
  await openMore("HYPE");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-more-menu="HYPE"] [data-chase-exit]').textContent.replace(/\s+/g, " ").trim()), "Chase Exit 50%");
  const before = await held("HYPE");
  await desk.clearRequests();
  await click(`${more("HYPE")} [data-chase-exit]`);
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the question of Chase Exit" });
  const ask = await dialog();
  assert.match(ask, /^CHASE EXIT 50% OF HYPE /i);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-close-ask]").textContent), /^Sell [\d.]+ HYPE with a reduce-only Smart Maker that follows the best ask: 50% of the long\.$/);
  assert.match(ask, /Worth about \$[\d,]+\. It never goes to market: passive: follows the best bid\/ask, reduce-only, no taker fee - it may not fill if the market runs away\./);
  assert.deepEqual(await desk.requests("/api/positions/chase-exit"), [], "nothing is sent before the answer");
  await desk.press("^Chase Exit 50%$", '[role="dialog"]');
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit"), { what: "the Chase Exit" });
  const [sent] = await desk.requests("/api/positions/chase-exit");
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual(sent.body, { coin: "HYPE", fraction: 0.5 });
  await desk.run(2);
  const state = await desk.state();
  assert.equal(state.chase_exits.length, 1);
  const chase = state.chases.find((c) => c.id === state.chase_exits[0]);
  assert.equal(chase.reduce_only, true);
  assert.equal(chase.is_buy, false);
  assert.equal(Number(chase.total_sz) > 0 && Number(chase.total_sz) < before, true);
  // the task list: the Smart Maker card with its badges and its cancel button
  const card = await desk.page.evaluate((id) => {
    const el = document.querySelector(`[data-chase-card="${id}"]`);
    return el ? { badge: el.querySelector("[data-chase-exit-badge]")?.textContent.trim(), reduce: el.querySelector("[data-reduce-only-badge]")?.textContent.trim(), placement: el.querySelector('[data-placement="local"]')?.dataset.word ?? null, cancel: [...el.querySelectorAll("button")].some((b) => /^Cancel$/i.test(b.textContent.trim())) } : null;
  }, chase.id);
  assert.deepEqual(card, { badge: "CHASE EXIT", reduce: "reduce-only", placement: "Local", cancel: true });
  // the position row: working, with a way to cancel on the row itself (the popover is closed), instead of the button
  const row = await desk.page.evaluate(() => {
    const own = document.querySelector('section.panel tbody [data-position-row="HYPE"]');
    return { exit: own.querySelector("[data-chase-exit]") !== null, cancel: own.querySelector("[data-chase-exit-cancel]")?.textContent.trim() ?? null, shares: own.querySelectorAll("[data-close-share]").length };
  });
  assert.deepEqual(row, { exit: false, cancel: "Cancel chase", shares: 2 });
  // it follows the touch and fills as a maker: no taker fill, no market order, the position shrinks by its size
  let done = false;
  for (let i = 0; i < 80 && !done; i += 1) {
    await desk.run(100);
    done = Boolean((await desk.state()).chases.find((c) => c.id === chase.id)?.outcome);
  }
  const finished = (await desk.state()).chases.find((c) => c.id === chase.id);
  assert.equal(finished.outcome, "done", `the exit ${finished.outcome}: ${finished.reason}`);
  const fills = (await desk.state()).exec_log.filter((entry) => entry.fill && entry.owner === `engine#${chase.id}` || (entry.fill && entry.owner.endsWith(`#${chase.id}`)));
  assert.ok(fills.length > 0 && fills.every((entry) => entry.result === "maker"), `maker fills only: ${JSON.stringify(fills.map((f) => f.result))}`);
  assert.ok(Math.abs((await held("HYPE")) - (before - Number(chase.total_sz))) < before * 0.01, "the position is smaller by the size of the exit");
  assert.equal((await desk.state()).exec_log.some((entry) => entry.kind === "ioc" && /HYPE/.test(entry.coin) && /CHASE/i.test(entry.owner)), false, "it never went to market");
  // a second one, cancelled from the row
  await desk.run(4);
  await openMore("HYPE");
  await click(`${more("HYPE")} [data-chase-exit]`);
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the question of the second one" });
  await desk.press("^Chase Exit 50%$", '[role="dialog"]');
  await desk.page.waitFor(() => document.querySelector("[data-chase-exit-cancel]") !== null, { what: "the row to say it works" });
  await desk.clearRequests();
  await click("[data-chase-exit-cancel]");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/cancel"), { what: "the cancel" });
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector('section.panel tbody [data-position-row="HYPE"] [data-chase-exit-cancel]') === null, { what: "the cancel gone from the row" });
  await openMore("HYPE");
  assert.ok(await desk.exists('[data-more-menu="HYPE"] [data-chase-exit]'), "the button is back in the popover");
  await closeMore("HYPE");
  assert.deepEqual(desk.page.errors, []);
});

test("Chase Exit refuses with the core's words: a share under $10 is off, and a position that is a perp's only", { skip }, async () => {
  await openWithPositions({ oneClick: true });
  await showPositions();
  // the whole of a $12 position is worth $12: Chase Exit 100 % is on, a share of it is off
  await desk.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 12 });
  await desk.run(16);
  await openMore("SOL");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-more-menu="SOL"] [data-chase-exit]').disabled), false);
  await closeMore("SOL");
  const refused = await desk.page.evaluate(() => { try { window.__KERF_SANDBOX__.post("/api/positions/chase-exit", { coin: "SOL", fraction: 0.5 }); return null; } catch (e) { return e.message; } });
  assert.match(refused, /^50% of this position is \$\d\.\d\d: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share$/);
  // a click with 1-click unlocked sends at once, and says so
  await desk.clearRequests();
  await openMore("SOL");
  await click(`${more("SOL")} [data-chase-exit]`);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit"), { what: "the Chase Exit" });
  assert.equal((await desk.requests("/api/positions/chase-exit"))[0].ok, true);
  assert.equal(await desk.exists('[role="dialog"]'), false);
  await desk.page.waitFor(() => /CHASE EXIT 100% started - Smart Maker #\d+ sell [\d.]+, reduce-only, follows the best ask \(never at market\)/.test(document.body.innerText), { what: "the toast" });
  assert.deepEqual(desk.page.errors, []);
});

test("the buttons at three sizes in CLASSIC and in the CLEAN and ORDERFLOW workspaces: they fit, nothing overlaps, no console error", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openWithPositions({ width, height });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await showPositions();
    // the table of two positions does not scroll sideways: its actions are whole, the farthest button inside the panel, and the popover of a row (with the +IOC fallback of
    // Chase Exit off and on: its threshold field joins it) stands inside the window
    for (const fallback of [false, true]) {
      await openMore("HYPE");
      const now = await desk.page.evaluate(() => document.querySelector('[data-more-menu="HYPE"] [data-chase-fallback]').getAttribute("aria-pressed") === "true");
      if (now !== fallback) {
        await click('[data-more-menu="HYPE"] [data-chase-fallback]');
        await desk.run(1);
      }
      const sideways = await desk.page.evaluate(() => {
        const panel = document.querySelector("[data-bottom-panel]");
        const scroller = panel.querySelector(".overflow-auto");
        const right = panel.getBoundingClientRect().right;
        const far = Math.max(...[...panel.querySelectorAll("tbody button, thead button")].filter((b) => !b.closest("[data-more-menu]")).map((b) => b.getBoundingClientRect().right));
        const pop = document.querySelector('[data-more-menu="HYPE"]').getBoundingClientRect();
        return { over: scroller.scrollWidth - scroller.clientWidth, far: Math.round(far), right: Math.round(right), popInside: pop.left >= 0 && pop.right <= innerWidth && pop.top >= 0 && pop.bottom <= innerHeight };
      });
      assert.ok(sideways.over <= 1, `${at}: the positions table scrolls sideways by ${sideways.over}px (+IOC ${fallback ? "on" : "off"})`);
      assert.ok(sideways.far <= sideways.right, `${at}: a button reaches ${sideways.far}, the panel ends at ${sideways.right} (+IOC ${fallback ? "on" : "off"})`);
      assert.equal(sideways.popInside, true, `${at}: the popover is inside the window (+IOC ${fallback ? "on" : "off"})`);
      // the popover is a layer over the page: the layout probe looks at the page under it, so it is closed first
      if (fallback) await click('[data-more-menu="HYPE"] [data-chase-fallback]');
      await closeMore("HYPE");
      await desk.probe(`${at} · CLASSIC, +IOC ${fallback ? "on" : "off"}`);
    }
    for (const preset of ["clean", "orderflow"]) {
      await openWithPositions({ width, height, prefs: seedWorkspace(preset), workspace: true });
      await desk.page.waitFor(() => document.querySelector('[data-close-shares="HYPE"]') !== null, { what: `${at} ${preset}: the buttons` });
      assert.ok((await desk.count('[data-close-shares="HYPE"]')) >= 2, `${at} ${preset}: the positions panel and the book panel`);
      await desk.probe(`${at} · ${preset}`);
    }
  }
});
