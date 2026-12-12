// v1.2.3, the layout and truncation fixes of the UI audit (rows 2, 3, 13, 15, 16, 17, 18, 26 of ui-audit.md), in a real browser on the
// simulated core, at 1366x768 and 1280x720:
//   2, 18  a long HIP-3 market name (xyz:SOMELONGHIP3MARKETNAME2026) never runs under the controls next to it: the DOM / book head, the chips
//          of the left column, the chart's strip and the ticket's header cut it in the middle with the whole name as the tooltip; the Open
//          orders table and the Edge Radar do not grow past their panel or hide the name
//   3      a refused order's message stands above the MARGIN / RISK / FEES summary, in the flow, and covers none of it
//   13     the Market Pulse legend never lies under the PULSE / CANDLES switch (the HIP-3 Guard window at 900x640, the classic card at 1024)
//   15, 17 truncated cells say their whole text: the execution log's STOP / TAKE-PROFIT rows keep their limit price and "reduce-only", the
//          Derivatives card's fee figures are whole
//   16     the tables of the Clean workspace's Positions panel fit, or a table that does not says so (a fade and `data-scroll-x`)
//   26     a book or a DOM with no bids, no asks or nothing says so in one line
// Every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge; skipped without.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";
import { bookGap } from "../src/book.ts";
import { splitMarketName } from "../src/format.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-fix-layout");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
];
const LONG = "xyz:SOMELONGHIP3MARKETNAME2026";
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

// the built-in workspace of the window height, as the desk picks it (a short window has the market list as a tab behind the DOM)
const seedWorkspace = (id, height) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id, viewportClass(height))), name: null } } }) });
const aloneWorkspace = (kind) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace({ root: { type: "stack", id: "main", panels: [kind], active: kind }, panels: { [kind]: { kind } } }), name: null } } }) });

/** the Clean workspace at a size, the ticket on screen */
async function openClean(width, height) {
  await desk.open({ width, height, prefs: seedWorkspace("clean", height), workspace: true });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-summary]") !== null, { what: "the ticket" });
  await desk.run(6);
}

/** the classic page on its Smart Maker tab */
async function openClassic(width, height) {
  await desk.open({ width, height });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(4);
}

/** the HIP-3 market of the core renamed to the long name, and selected (the audit's state-long-names) */
async function renameMarket() {
  const from = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().markets.find((m) => m.hip3 && !m.spot)?.coin);
  assert.ok(from, "the simulated core has a HIP-3 market to rename");
  await desk.page.evaluate(
    (a, b) => {
      const d = window.__KERF_SANDBOX__.desk();
      const m = d.markets.find((x) => x.coin === a);
      d.byCoin.delete(a);
      m.coin = b;
      m.name = b;
      m.dex = b.split(":")[0];
      m.hip3 = true;
      d.byCoin.set(b, m);
      if (d.selected === a) d.selected = b;
      d.send(d.marketsMessage());
    },
    from,
    LONG,
  );
  await desk.post("/api/select", { coin: LONG });
  await desk.run(6);
}

/** a position with its stop and take-profit, a ladder and an alert on the market: what fills the tables */
async function trade(coin) {
  await desk.post("/api/order/market", { coin, is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin, stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin, is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin, px: 90, note: "breakout" });
  await desk.run(16);
  await desk.dismissToasts();
}

/** the page's own rects: do two boxes share any area (half a pixel of tolerance) */
const PAGE_HELPERS = `
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const hit = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
`;
const inPage = (body, ...args) => desk.page.evaluate(`((...args) => { ${PAGE_HELPERS} ${body} })(...${JSON.stringify(args)})`);

// ------------------------------------------------------------------------------------------------ pure parts

test("a long market name is split into a head the box cuts and a tail that stays; a short one is left whole", () => {
  assert.deepEqual(splitMarketName("HYPE"), { head: "HYPE", tail: "" });
  assert.deepEqual(splitMarketName("HYPE/USDC"), { head: "HYPE/USDC", tail: "" });
  assert.deepEqual(splitMarketName("xyz:NVDA"), { head: "xyz:NVDA", tail: "" });
  const split = splitMarketName(LONG);
  assert.equal(split.head + split.tail, LONG, "nothing is lost");
  assert.equal(split.tail, "2026", "the last four characters stay");
  assert.ok(split.head.startsWith("xyz:"), "the dex prefix is the first thing read");
  // two names that differ only at the end stay different
  assert.notEqual(splitMarketName("xyz:SOMELONGHIP3MARKETNAME2026").tail, splitMarketName("xyz:SOMELONGHIP3MARKETNAME2027").tail);
});

test("a book with a side missing has a note for it; a whole book has none", () => {
  assert.equal(bookGap(5, 5), null);
  assert.deepEqual(bookGap(0, 5), { kind: "bids", text: "No bids" });
  assert.deepEqual(bookGap(5, 0), { kind: "asks", text: "No asks" });
  assert.deepEqual(bookGap(0, 0), { kind: "empty", text: "No book yet" });
});

// ------------------------------------------------------------------------------------------------ rows 2 and 18

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: row 2, Clean: the DOM panel's head, the chart's strip and the ticket's header cut a long HIP-3 name in the middle and run under nothing`, { skip }, async () => {
    await openClean(width, height);
    await renameMarket();
    await trade(LONG);
    const head = await inPage(`
      const card = document.querySelector("[data-dom-card]");
      const header = card.querySelector(".panel-hd");
      const button = card.querySelector("[data-market-switch]");
      const views = card.querySelector("[data-dom-views]");
      const lever = card.querySelector("[data-leverage-readout], [data-leverage-button]");
      const text = button.querySelector("[data-market-text]");
      const cut = text.firstElementChild;
      const tail = text.lastElementChild;
      return {
        name: button.querySelector("[data-market-switch-name]").textContent.trim(),
        title: text.title,
        button: rectOf(button), header: rectOf(header), views: rectOf(views), lever: lever ? rectOf(lever) : null,
        tailText: tail === cut ? "" : tail.textContent, tailRect: rectOf(tail), cutText: cut.textContent, cutIsCut: cut.scrollWidth > cut.clientWidth + 1,
      };
    `);
    assert.equal(head.name, LONG, "the whole name is in the page's text");
    assert.ok(head.title.includes(LONG), `the tooltip has the whole name: ${head.title}`);
    assert.equal(head.tailText, "2026", "the end of the name stays");
    assert.ok(head.cutText.startsWith("xyz:"), "and the dex prefix");
    assert.equal(head.cutIsCut, true, "the middle is what the box cuts");
    assert.ok(head.button.right <= head.views.left + 0.5, `the market button ends before BOOK / DOM (${head.button.right} > ${head.views.left})`);
    if (head.lever) assert.ok(head.views.right <= head.lever.left + 0.5, "BOOK / DOM ends before the leverage readout");
    assert.ok(head.button.left >= head.header.left - 0.5 && head.button.right <= head.header.right + 0.5, "the button is inside the head");
    assert.ok(head.tailRect.right <= head.button.right + 0.5, "the tail is inside the button");
    // the chart's strip and the ticket's header say the same name whole in their tooltip
    const strip = await inPage(`const t = document.querySelector("[data-chart-strip] [data-market-text]"); const box = document.querySelector("[data-chart-strip]"); const next = t.nextElementSibling; return { title: t.title, text: t.textContent, right: t.getBoundingClientRect().right, nextLeft: next ? next.getBoundingClientRect().left : null, boxRight: box.getBoundingClientRect().right };`);
    assert.equal(strip.text, LONG);
    assert.ok(strip.title.includes(LONG), "the chart strip's tooltip");
    if (strip.nextLeft !== null) assert.ok(strip.right <= strip.nextLeft + 0.5, "the chart strip's name ends before the next control");
    const ticket = await inPage(`const t = document.querySelector("[data-ticket-header] [data-market-text]"); const s = document.querySelector("[data-ticket-header] [data-ticket-status]"); return { title: t.title, text: t.textContent, right: t.getBoundingClientRect().right, status: s.getBoundingClientRect().left };`);
    assert.equal(ticket.text, LONG);
    assert.ok(ticket.title.includes(LONG), "the ticket header's tooltip");
    await shot(`long-name-clean-${at}`);
    // the Open orders table of the panel: the long name does not push a column out of sight without the cue (the table keeps its six columns in a narrow panel)
    await desk.bottomTab("^Open orders");
    await desk.page.waitFor(() => document.querySelector("[data-orders-table] [data-order-row]") !== null, { what: "the orders" });
    for (const box of await inPage(SCROLLERS)) assert.ok(box.marked && box.fade !== "none" && box.fade !== null, `the orders table that scrolls sideways says so: ${JSON.stringify(box)}`);
    assert.ok((await inPage(`return [...document.querySelectorAll("[data-order-row] [data-market-text]")].some((el) => el.textContent === "${LONG}" && el.title.includes("${LONG}"));`)), "the market column says the whole name in its tooltip");
    await shot(`long-name-clean-orders-${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: row 18, classic: the chips of the left column keep the pinned markets whole beside a long name, the Open orders table does not outgrow its panel and the Edge Radar says the name`, { skip }, async () => {
    await openClassic(width, height);
    await renameMarket();
    await trade(LONG);
    const chips = await inPage(`
      const box = document.querySelector("[data-left-column] [data-market-chips]");
      const button = box.querySelector("[data-market-switch]");
      const pinned = box.querySelector("[data-market-pinned]");
      const lever = document.querySelector("[data-left-column] [data-leverage-readout], [data-left-column] [data-leverage-button]");
      const out = [];
      for (const chip of pinned.querySelectorAll("[data-pinned-market]")) { const r = chip.getBoundingClientRect(); const p = pinned.getBoundingClientRect(); out.push({ coin: chip.dataset.pinnedMarket, whole: r.left >= p.left - 0.5 && r.right <= p.right + 0.5, width: r.width, cutText: chip.scrollWidth > chip.clientWidth + 1 }); }
      return { button: rectOf(button), pinned: rectOf(pinned), lever: lever ? rectOf(lever) : null, box: rectOf(box), chips: out, title: button.querySelector("[data-market-text]").title, name: button.querySelector("[data-market-switch-name]").textContent.trim() };
    `);
    assert.equal(chips.name, LONG);
    assert.ok(chips.title.includes(LONG));
    assert.ok(chips.chips.length >= 1, "a pinned market is offered beside the long name");
    for (const chip of chips.chips) assert.deepEqual({ coin: chip.coin, whole: chip.whole, cutText: chip.cutText }, { coin: chip.coin, whole: true, cutText: false }, `the pinned chip ${chip.coin} is whole`);
    assert.ok(chips.button.right <= chips.pinned.left + 0.5 || chips.chips.length === 0, "the open market's button ends before the pinned chips");
    if (chips.lever) assert.ok(chips.pinned.right <= chips.lever.left + 0.5 && chips.button.right <= chips.lever.left + 0.5, "nothing of the chips runs under the leverage readout");
    await shot(`long-name-chips-${at}`);

    // the Open orders table: the long name is cut in the middle with its tooltip, and the panel holds the table
    await desk.bottomTab("^Open orders");
    await desk.page.waitFor(() => document.querySelector("[data-orders-table] [data-order-row]") !== null, { what: "the orders" });
    const orders = await inPage(`
      const body = document.querySelector("[data-bottom-body]");
      const names = [...document.querySelectorAll("[data-order-row] [data-market-text]")].map((el) => ({ text: el.textContent, title: el.title }));
      return { scroll: body.scrollWidth, client: body.clientWidth, names };
    `);
    assert.ok(orders.names.some((n) => n.text === LONG && n.title.includes(LONG)), `the market column says the name whole in its tooltip: ${JSON.stringify(orders.names.slice(0, 2))}`);
    assert.ok(orders.scroll <= orders.client + 1, `the Open orders table fits its panel (${orders.scroll} in ${orders.client})`);
    await shot(`long-name-orders-${at}`);

    // the Edge Radar's arbitrage table: the cell that holds the long name tells it whole
    await desk.mainTab("Edge Radar", "EDGE RADAR");
    await desk.run(4);
    const radar = await inPage(`
      const cells = [...document.querySelectorAll("[data-radar-table] td")].filter((td) => td.textContent.includes("SOMELONG"));
      return cells.map((td) => ({ text: td.textContent.trim().slice(0, 60), title: td.title }));
    `);
    assert.ok(radar.length >= 1, "the radar lists the long market");
    for (const cell of radar) assert.ok(cell.title.includes(LONG), `the cell says the whole name in its tooltip: ${JSON.stringify(cell)}`);
    assert.deepEqual(errors(), []);
  });
}

// ------------------------------------------------------------------------------------------------ row 3

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: row 3, Clean: a refused order's message stands above the summary and covers none of MARGIN, RISK or FEES`, { skip }, async () => {
    await openClean(width, height);
    await desk.page.evaluate(() => {
      const transport = window.__KERF_SANDBOX__.transport;
      const real = transport.fetch.bind(transport);
      transport.fetch = (path, init) => (path === "/api/chase/start" ? Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "simulated: the engine did not answer this request" }) }) : real(path, init));
    });
    const before = await inPage(`return { button: rectOf(document.getElementById("maker-start")), summary: rectOf(document.querySelector("[data-ticket-summary]")) };`);
    // a real press on the middle of the action button
    const at0 = { x: before.button.left + before.button.width / 2, y: before.button.top + before.button.height / 2 };
    await desk.page.mouse("mouseMoved", at0.x, at0.y);
    await desk.page.mouse("mousePressed", at0.x, at0.y);
    await desk.page.mouse("mouseReleased", at0.x, at0.y);
    await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-error-line]") !== null, { what: "the refusal" });
    await desk.frame();
    const after = await inPage(`
      const line = document.querySelector("[data-ticket-foot] [data-error-line]");
      const summary = document.querySelector("[data-ticket-summary]");
      const parts = ["margin", "risk", "fees"].map((k) => [k, rectOf(summary.querySelector('[data-summary="' + k + '"]'))]);
      const l = rectOf(line);
      const button = document.getElementById("maker-start");
      const b = rectOf(button);
      const hitAt = (x, y) => button.contains(document.elementFromPoint(x, y));
      return {
        line: l, summary: rectOf(summary), button: b,
        covered: parts.filter(([, r]) => hit(r, l)).map(([k]) => k),
        order: summary.getBoundingClientRect().top >= l.bottom - 0.5,
        buttonHits: [hitAt(b.left + 3, b.top + 3), hitAt(b.right - 3, b.bottom - 3), hitAt((b.left + b.right) / 2, (b.top + b.bottom) / 2)],
        ticket: rectOf(document.querySelector("section[data-ticket]")), vh: innerHeight,
        text: line.innerText.replace(/\\s+/g, " ").trim(),
      };
    `);
    assert.deepEqual(after.covered, [], "the message covers none of MARGIN, RISK and FEES");
    assert.equal(after.order, true, "the summary is under the message");
    assert.ok(!hit2(after.line, after.summary), "the message and the summary share no area");
    assert.ok(Math.abs(after.button.top - before.button.top) <= 0.5, `the action button did not move (${before.button.top} -> ${after.button.top})`);
    assert.deepEqual(after.buttonHits, [true, true, true], "nothing lies over the action button");
    assert.ok(after.button.bottom <= after.ticket.bottom + 0.5 && after.button.bottom <= after.vh, "the button is inside its panel and the window");
    assert.match(after.text, /simulated: the engine did not answer this request/);
    await shot(`error-clean-${at}`);
    // the cross closes it and the summary is where it was
    await desk.page.click(() => document.querySelector('[data-ticket-foot] [data-error-line] button[aria-label="Close the message"]'));
    await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-error-line]") === null, { what: "the message to close" });
    const closed = await inPage(`return rectOf(document.querySelector("[data-ticket-summary]"));`);
    assert.ok(Math.abs(closed.top - before.summary.top) <= 0.5, "the summary is back where it was");
    assert.deepEqual(errors(), []);
  });
}

/** the two rects (as numbers) share area */
function hit2(a, b) {
  return a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
}

// ------------------------------------------------------------------------------------------------ row 13

/** the three readings of the Market Pulse head, the switch, and whether any reading shares area with it */
const PULSE_HEAD = `
  const toggle = [...document.querySelectorAll("button")].find((b) => b.offsetParent !== null && b.textContent.trim() === "Pulse" && b.closest(".panel-hd"));
  const head = toggle.closest(".panel-hd");
  const t = rectOf(toggle);
  const legends = [...head.querySelectorAll("[data-pulse-legend]")].map((el) => ({ id: el.dataset.pulseLegend, rect: rectOf(el), ink: [...el.querySelectorAll("span")].filter((s) => s.children.length === 0).map((s) => rectOf(s)) }));
  return { toggle: t, head: rectOf(head), legends: legends.map((l) => ({ id: l.id, overlaps: l.rect.width > 0 && l.ink.some((r) => r.width > 0 && hit(r, t)), right: l.rect.right })), bad: legends.filter((l) => l.ink.some((r) => r.width > 0 && hit(r, t))).map((l) => l.id) };
`;

test("900x640: row 13: the HIP-3 Guard window's Market Pulse legend does not lie under the PULSE / CANDLES switch", { skip }, async () => {
  await desk.open({ width: 900, height: 640, query: "&pop=panel&kind=guard", ready: () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0 });
  await desk.page.waitFor(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Pulse"), { what: "the pulse card" });
  await desk.run(6);
  const head = await inPage(PULSE_HEAD);
  assert.equal(head.legends.length, 3, "the three readings");
  assert.deepEqual(head.bad, [], `no reading lies under the switch: ${JSON.stringify(head)}`);
  await shot("pulse-guard-900x640");
  assert.deepEqual(errors(), []);
});

test("1024x768: row 13: the classic page's Market Pulse card keeps its legend off the switch", { skip }, async () => {
  await openClassic(1024, 768);
  await desk.page.waitFor(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Pulse"), { what: "the pulse card" });
  await desk.run(6);
  const head = await inPage(PULSE_HEAD);
  assert.equal(head.legends.length, 3);
  assert.deepEqual(head.bad, [], `no reading lies under the switch: ${JSON.stringify(head)}`);
  await shot("pulse-classic-1024x768");
  assert.deepEqual(errors(), []);
});

// ------------------------------------------------------------------------------------------------ rows 15 and 17

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: row 15, classic: the execution log's stop and take-profit rows keep their limit price and reduce-only, every text says itself in its tooltip`, { skip }, async () => {
    await openClassic(width, height);
    await trade("HYPE");
    await desk.bottomTab("^Execution log");
    await desk.page.waitFor(() => document.querySelector("[data-exec-log] [data-log-row]") !== null, { what: "the log" });
    const log = await inPage(`
      const rows = [...document.querySelectorAll("[data-log-row]")];
      const cells = rows.map((tr) => {
        const detail = tr.querySelector("[data-log-detail] [data-log-text]");
        const result = tr.querySelector("[data-log-result] [data-log-text]");
        return { kind: tr.children[2].textContent.trim().toLowerCase(), text: detail.textContent, title: detail.title, cut: detail.scrollWidth > detail.clientWidth + 1 || detail.scrollHeight > detail.clientHeight + 1, resultTitle: result.title, resultText: result.textContent, lines: Math.round(detail.getBoundingClientRect().height / parseFloat(getComputedStyle(detail).lineHeight)) };
      });
      const body = document.querySelector("[data-bottom-body]");
      return { cells, scroll: body.scrollWidth, client: body.clientWidth };
    `);
    const triggers = log.cells.filter((c) => c.kind === "trigger");
    assert.ok(triggers.length >= 2, `the stop and the take-profit are in the log (${log.cells.length} rows)`);
    for (const c of triggers) {
      assert.equal(c.cut, false, `the trigger row reads whole in its lines: ${c.text}`);
      assert.match(c.text, /reduce-only/, "reduce-only is on the page");
      assert.ok(c.lines >= 2, `a narrow table gives it the lines it needs (${c.lines})`);
    }
    for (const c of log.cells) {
      assert.equal(c.title, c.text, `the detail's own box says its whole text: ${c.text}`);
      assert.ok(c.resultTitle.includes(c.resultText), `and so does the result's: ${c.resultText}`);
    }
    assert.ok(log.scroll <= log.client + 1, `the log table fits its panel (${log.scroll} in ${log.client})`);
    await shot(`log-classic-${at}`);
    assert.deepEqual(errors(), []);
  });
}

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: row 17: the Derivatives card says its fee figures whole`, { skip }, async () => {
    await desk.open({ width, height, prefs: aloneWorkspace("derivs"), workspace: true });
    await desk.page.waitFor(() => document.querySelector("[data-stats-card]") !== null, { what: "the card" });
    await desk.run(6);
    const fees = await inPage(`
      const stat = [...document.querySelectorAll("[data-stats-card] > div")].find((el) => /fees t/i.test(el.textContent));
      const value = stat.lastElementChild;
      return { text: value.textContent, title: value.title, cut: value.scrollWidth > value.clientWidth + 1 || value.scrollHeight > value.clientHeight + 1, outer: stat.title };
    `);
    assert.match(fees.text, /^\d+\.\d\d \/ \d+\.\d\d \/ \d+\.\d\d$/);
    assert.equal(fees.cut, false, "the three figures are whole");
    assert.ok(fees.title.includes(fees.text), `the value's tooltip says the figures: ${fees.title}`);
    await shot(`derivs-${at}`);
    assert.deepEqual(errors(), []);
  });
}

// ------------------------------------------------------------------------------------------------ row 16

/** every box of the bottom panel that scrolls sideways: whether it wears the marker and the fade, and what it hides */
const SCROLLERS = `
  const out = [];
  for (const el of document.querySelectorAll("[data-bottom-panel] *")) {
    const s = getComputedStyle(el);
    if (!(s.overflowX === "auto" || s.overflowX === "scroll")) continue;
    if (el.offsetParent === null) continue;
    if (el.scrollWidth > el.clientWidth + 1) out.push({ hook: [...el.attributes].map((a) => a.name).find((n) => n.startsWith("data-") && n !== "data-fade" && n !== "data-scroll-x") ?? el.className.toString().slice(0, 40), content: el.scrollWidth, room: el.clientWidth, marked: el.hasAttribute("data-scroll-x"), fade: el.dataset.fade ?? null });
  }
  return out;
`;

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: row 16, Clean: the execution log and the Stress test fit the Positions panel, and every table that does not says so with a fade`, { skip }, async () => {
    await openClean(width, height);
    await trade("HYPE");
    // the log: the table fits (the timing columns are left out of a narrow one), the two texts have room
    await desk.bottomTab("^Execution log");
    await desk.page.waitFor(() => document.querySelector("[data-exec-log] [data-log-row]") !== null, { what: "the log" });
    const log = await inPage(`
      const table = document.querySelector("[data-exec-log]");
      const th = [...table.querySelectorAll("thead th")].map((t) => t.textContent.trim());
      const row = document.querySelector("[data-log-row]");
      return { th, detail: row.querySelector("[data-log-detail]").getBoundingClientRect().width, result: row.querySelector("[data-log-result]").getBoundingClientRect().width, ack: th.includes("Ack") };
    `);
    assert.deepEqual(await inPage(SCROLLERS), [], "the log table does not scroll sideways");
    assert.ok(log.ack, "the Ack column is in view");
    assert.ok(log.th.includes("Order / event") && log.th.includes("Result"));
    assert.ok(log.detail >= 110 && log.result >= 90, `the two texts have room (ORDER / EVENT ${log.detail}, RESULT ${log.result})`);
    // what the engine column and the ack column read is whole, or cut with its whole text in a tooltip: an engine's own name is "iceberg#123" at the longest, 89 px, and an ack is "12345 ms", 69 px.
    // The rows added here carry the longest names the desk's engines make, so a column given less than they need fails
    await desk.page.evaluate(() => {
      const bx = window.__KERF_SANDBOX__;
      const owners = ["iceberg#123", "earlier#123", "engine#1234", "ladder#12", "reverse#2"];
      const extra = owners.map((owner, i) => ({ seq: 9301 + i, t_ms: Date.now() + 60_000 - i * 700, owner, kind: i % 2 ? "emergency" : "proposal", coin: "HYPE", detail: "BUY 31.2 @ 64.103 resting", result: "ok", ok: true, paper: true, ack_ms: 12345 - i }));
      const was = bx.mangle;
      bx.mangle = (m) => { const o = was ? was(m) : m; return o.t === "state" ? { ...o, exec_log: [...extra, ...(o.exec_log ?? [])], exec_log_total: (o.exec_log_total ?? 0) + extra.length } : o; };
    });
    await desk.run(6);
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-log-view-bar] button")].find((b) => /everything/i.test(b.textContent))?.click());
    await desk.run(3);
    const cut = await inPage(`
      const out = [];
      for (const td of document.querySelectorAll("[data-exec-log] tbody td")) {
        if (td.scrollWidth <= td.clientWidth + 1) continue;
        if (td.getAttribute("title") || td.querySelector("[title]")) continue;
        out.push(td.textContent.trim().slice(0, 30));
      }
      return out;
    `);
    assert.deepEqual(cut, [], "no cell of the log is cut without its whole text in a tooltip");
    const names = await inPage(`
      const owners = ["iceberg#123", "earlier#123", "engine#1234"];
      return [...document.querySelectorAll("[data-exec-log] tbody tr")].filter((tr) => owners.includes(tr.children[1]?.textContent.trim())).map((tr) => [tr.children[1].textContent.trim(), tr.children[1].scrollWidth <= tr.children[1].clientWidth + 1, tr.children[6].scrollWidth <= tr.children[6].clientWidth + 1]);
    `);
    assert.equal(names.length, 3, "the three long engine names are in the log");
    assert.deepEqual(names.filter(([, engineWhole, ackWhole]) => !engineWhole || !ackWhole), [], "an engine's own name and a long ack read whole in the compact table");
    await shot(`log-clean-${at}`);

    // the Stress test: no column out of sight
    await desk.bottomTab("^Stress test");
    await desk.page.waitFor(() => document.querySelector("[data-stress] table tbody tr") !== null, { what: "the stress answer" });
    await desk.run(2);
    const stress = await inPage(`
      const th = [...document.querySelectorAll("[data-stress] thead th")].map((t) => t.textContent.trim());
      return { th };
    `);
    assert.ok(stress.th.includes("Ratio") && stress.th.includes("Liquidated"), `what the answer is read from is in the table: ${stress.th.join(", ")}`);
    for (const box of await inPage(SCROLLERS)) assert.ok(box.marked && box.fade !== "none" && box.fade !== null, `a stress table that scrolls says so: ${JSON.stringify(box)}`);
    await shot(`stress-clean-${at}`);

    // the Alerts and Desks tabs: what scrolls has the cue
    for (const tab of ["^Alerts", "^Desks"]) {
      await desk.bottomTab(tab);
      await desk.run(2);
      for (const box of await inPage(SCROLLERS)) assert.ok(box.marked && box.fade !== "none" && box.fade !== null, `${tab}: a table that scrolls sideways has the marker and the fade: ${JSON.stringify(box)}`);
      await shot(`${tab.replace("^", "").toLowerCase()}-clean-${at}`);
    }
    assert.deepEqual(errors(), []);
  });
}

// ------------------------------------------------------------------------------------------------ row 26

const DEAD_BOOKS = {
  bids: [(m) => (m.t === "book" ? { ...m, bids: [] } : m), "bids", "No bids"],
  asks: [(m) => (m.t === "book" ? { ...m, asks: [] } : m), "asks", "No asks"],
  empty: [(m) => (m.t === "book" ? { ...m, bids: [], asks: [] } : m), "empty", "No book yet"],
};

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;
  for (const [name, [mangle, kind, words]] of Object.entries(DEAD_BOOKS)) {
    test(`${at}: row 26, a market with ${name === "empty" ? "no book" : `no ${name}`}: the book and the DOM say "${words}" in the blank half`, { skip }, async () => {
      await openClean(width, height);
      // the whole book first: no note
      assert.equal(await desk.exists("[data-book-note]"), false, "a whole book has no note");
      await desk.page.evaluate((src) => { window.__KERF_SANDBOX__.mangle = new Function(`return (${src})`)(); }, String(mangle));
      await desk.run(6);
      for (const view of ["Book", "DOM"]) {
        await desk.page.click((v) => [...document.querySelectorAll("[data-dom-card] [data-dom-views] button")].find((b) => b.textContent.trim() === v), view);
        await desk.run(2);
        await desk.page.waitFor((k) => document.querySelector(`[data-dom-card] [data-book-note="${k}"]`) !== null, { args: [kind], what: `the note in the ${view} view` });
        const note = await inPage(`
          const el = document.querySelector("[data-dom-card] [data-book-note]");
          const card = document.querySelector("[data-dom-card]");
          const spread = card.querySelector("[data-book-spread]");
          const r = rectOf(el);
          return { text: el.textContent.trim(), role: el.getAttribute("role"), kind: el.dataset.bookNote, spreadHit: spread ? hit(r, rectOf(spread)) : false, inside: r.left >= card.getBoundingClientRect().left - 0.5 && r.right <= card.getBoundingClientRect().right + 0.5, count: document.querySelectorAll("[data-dom-card] [data-book-note]").length };
        `);
        assert.deepEqual({ text: note.text, kind: note.kind, role: note.role, spreadHit: note.spreadHit, inside: note.inside, count: note.count }, { text: words, kind, role: "status", spreadHit: false, inside: true, count: 1 }, `${view} view`);
        if (view === "Book") await shot(`dead-book-${name}-${at}`);
      }
      assert.deepEqual(errors(), []);
    });
  }
}
