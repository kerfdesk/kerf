// v1.2.1, brief F1: the bottom panel from A to Z, in headless Chrome on the simulated core, at 1920x1080 and 1280x720.
//   1. every tab, empty and filled (a long and a short position, working orders, fills, an alert, a rule, a headline): the panel and the page
//      do not scroll sideways, a tab holds at most one vertical scroller and never one inside another, no action button is clipped or lies on
//      another, an empty tab says what is not there (an EmptyState with a title and a hint)
//   2. one table style: the header cells of every table share their computed size, colour and case, the cells their padding, the figures are
//      tabular; the side cells carry the colours of `text-bid` / `text-ask` and nothing else
//   3. the tab strip does not move when a tab is chosen or a count changes (the badges have a width of their own)
//   4. the dialogs opened from the panel (a close, a bulk close and its result, the rule editor, the larger analytics window) are one `.modal`
//      each, close on Esc and on a click on the veil, keep Cancel left of the main button and hold no scroller inside a scroller
//   5. the Execution Log's empty state is plain words (no internal name), the Positions one says the exposure is flat, the audit has its tiles
//   6. zero console error and page error
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-bottom-panel");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** the tabs of the bottom panel with Labs on, by the words a person reads; `table`: the tab is one table in one scroller */
const TABS = [
  { id: "log", pattern: "^Execution log", table: true },
  { id: "orders", pattern: "^Open orders", table: true },
  { id: "positions", pattern: "^Positions", table: true },
  { id: "basket", pattern: "^Basket", table: false },
  { id: "stress", pattern: "^Stress test", table: false },
  { id: "analytics", pattern: "^Analytics", table: true },
  { id: "alerts", pattern: "^Alerts", table: true },
  { id: "scripts", pattern: "^(Scripts|Replay)", table: false },
  { id: "rules", pattern: "^Rules", table: true },
  { id: "news", pattern: "^News", table: true },
];

/** what a tab of the empty desk says when it has nothing: an EmptyState with a title and a hint (the forms have none) */
const EMPTY_STATE = new Set(["log", "orders", "positions", "analytics", "alerts", "rules", "news", "scripts"]);

/** a position long and one short, working orders, fills with their markouts, a round trip, an alert, a rule and a headline */
async function fill() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 600 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 300 });
  await desk.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 200 });
  await desk.run(4);
  await desk.post("/api/order/market", { coin: "SOL", is_buy: false, usd: 200 });
  await desk.run(4);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin: "HYPE", px: 90, note: "breakout" });
  await desk.post("/api/rules/save", { rule: { name: "Flat alert", coin: "BTC", match: "all", triggers: [{ kind: "position", state: "flat" }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
  await desk.post("/api/news/test", { headline: "Spot Bitcoin ETF sees record inflow" });
  await desk.run(12);
}

/** everything the layout rules ask of the tab that is on show: one function, run in the page */
const auditTab = () => {
  const panel = document.querySelector("[data-bottom-panel]");
  const body = panel.querySelector("[data-bottom-body]");
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const text = (el) => el.textContent.replace(/\s+/g, " ").trim();
  // vertical scrollers that really scroll (a text area is the editor of the Scripts tab, not a scroller of the layout)
  const scrollers = [body, ...body.querySelectorAll("*")].filter((el) => {
    const overflow = getComputedStyle(el).overflowY;
    return el.tagName !== "TEXTAREA" && (overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1 && visible(el);
  });
  const nested = scrollers.filter((a) => scrollers.some((b) => b !== a && b.contains(a))).map(text);
  const buttons = [...body.querySelectorAll("button, a.btn")].filter(visible);
  const clipped = buttons.filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => `${text(b)} (${b.scrollWidth} > ${b.clientWidth})`);
  const boxes = buttons.map((b) => ({ label: text(b), r: b.getBoundingClientRect() })).filter((b) => b.r.width > 0 && b.r.height > 0);
  const overlaps = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i].r;
      const b = boxes[j].r;
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w > 1 && h > 1) overlaps.push(`${boxes[i].label} / ${boxes[j].label}`);
    }
  }
  const empty = body.querySelector("[data-empty-state]");
  const panelBox = panel.getBoundingClientRect();
  return {
    pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    panelScroll: panel.scrollWidth - panel.clientWidth,
    bodyScroll: body.scrollWidth - body.clientWidth,
    scrollers: scrollers.length,
    nested,
    clipped,
    overlaps,
    panelBottom: Math.round(panelBox.bottom),
    viewport: window.innerHeight,
    empty: empty ? { title: text(empty.querySelector(".empty-title") ?? empty), hint: empty.querySelector(".empty-hint") ? text(empty.querySelector(".empty-hint")) : "" } : null,
    heads: [...panel.querySelectorAll("thead th.th")].filter(visible).map((th) => {
      const s = getComputedStyle(th);
      return `${s.fontSize}|${s.color}|${s.textTransform}`;
    }),
    cells: [...body.querySelectorAll("tbody td.td")].filter(visible).map((td) => {
      const s = getComputedStyle(td);
      return `${s.paddingTop}|${s.paddingBottom}`;
    }),
    loose: [...body.querySelectorAll("tbody td.td, [data-metric] span")].filter((el) => visible(el) && /\d/.test(el.textContent) && !getComputedStyle(el).fontVariantNumeric.includes("tabular-nums")).map(text),
  };
};

const unique = (list) => [...new Set(list)];

const tabBoxes = () =>
  desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-bottom-panel] [data-tab]")].filter((el) => el.getClientRects().length > 0).map((el) => [el.dataset.tab, { left: Math.round(el.getBoundingClientRect().left * 10) / 10, width: Math.round(el.getBoundingClientRect().width * 10) / 10 }])));

/** the colours the palette gives the two sides, read off an element that wears the classes */
const sideColors = () =>
  desk.page.evaluate(() => {
    const colorOf = (cls) => {
      const el = document.createElement("span");
      el.className = cls;
      document.body.append(el);
      const color = getComputedStyle(el).color;
      el.remove();
      return color;
    };
    return { bid: colorOf("text-bid"), ask: colorOf("text-ask"), dim: colorOf("text-fg-dim"), strong: colorOf("text-fg-strong"), normal: colorOf("text-fg") };
  });

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: every tab, empty then filled: nothing scrolls sideways, one scroller at most, no clipped or overlapping button, an empty tab says so, one table style`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.asRealDesk();
    const heads = [];
    const cells = [];
    for (const state of ["empty", "filled"]) {
      if (state === "filled") {
        await fill();
        // a table or a card per position, whichever the room asks for: the page decides, the test reads what is there
        await desk.run(6);
      }
      for (const tab of TABS) {
        await desk.bottomTab(tab.pattern);
        await desk.run(2);
        // the stress test and the scripts ask the core: wait for what they show
        if (tab.id === "stress") await desk.page.waitFor(() => document.querySelector("[data-stress] table, [data-stress] [data-empty-state]") !== null, { what: "the stress test's answer" });
        if (tab.id === "analytics") await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
        await desk.settled();
        const where = `${at} ${state} ${tab.id}`;
        const a = await desk.page.evaluate(auditTab);
        assert.ok(a.pageScroll <= 1, `${where}: the page scrolls sideways by ${a.pageScroll}px`);
        assert.ok(a.panelScroll <= 1, `${where}: the panel scrolls sideways by ${a.panelScroll}px`);
        if (tab.table && tab.id !== "analytics") assert.ok(a.bodyScroll <= 1, `${where}: the table's own body scrolls sideways by ${a.bodyScroll}px`);
        assert.deepEqual(a.nested, [], `${where}: a scroller inside a scroller`);
        if (tab.table) assert.ok(a.scrollers <= 1, `${where}: ${a.scrollers} vertical scrollers in one tab`);
        assert.deepEqual(a.clipped, [], `${where}: a clipped button`);
        assert.deepEqual(a.overlaps, [], `${where}: buttons lie on each other`);
        assert.ok(a.panelBottom <= a.viewport + 1, `${where}: the panel ends below the window (${a.panelBottom} > ${a.viewport})`);
        if (state === "empty" && EMPTY_STATE.has(tab.id)) {
          assert.ok(a.empty, `${where}: an empty tab shows an EmptyState`);
          assert.ok(a.empty.title.length > 3, `${where}: the EmptyState has a title`);
          assert.ok(a.empty.hint.length > 3 || tab.id === "scripts", `${where}: the EmptyState has a hint`);
        }
        assert.deepEqual(a.loose, [], `${where}: figures that are not tabular`);
        heads.push(...a.heads);
        cells.push(...a.cells);
        await shot(`${at}-${state}-${tab.id}`);
      }
    }
    // one table style: the same head in every table of the panel, the same cell padding in every row
    assert.equal(unique(heads).length, 1, `${at}: the header cells share one size, colour and case: ${unique(heads).join(" ; ")}`);
    assert.equal(unique(cells).length, 1, `${at}: the cells share one padding: ${unique(cells).join(" ; ")}`);
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });

  test(`${at}: the side cells wear the colours of the palette, long and buy in bid, short and sell in ask, and a loss is never green`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.asRealDesk();
    await fill();
    const colors = await sideColors();
    assert.notEqual(colors.bid, colors.ask);
    await desk.bottomTab("^Positions");
    await desk.run(2);
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-side]")].map((el) => ({ side: el.dataset.positionSide, color: getComputedStyle(el).color, coin: el.closest("[data-position-row], [data-position-card]")?.textContent.slice(0, 4) })));
    assert.ok(rows.some((r) => r.side === "long") && rows.some((r) => r.side === "short"), `${at}: a long and a short position are open: ${JSON.stringify(rows)}`);
    for (const row of rows) assert.equal(row.color, row.side === "long" ? colors.bid : colors.ask, `${at}: the ${row.side} ${row.coin} wears its side's colour`);
    const pnl = await desk.page.evaluate(() => [...document.querySelectorAll("[data-upnl]")].map((el) => ({ text: el.textContent.trim(), color: getComputedStyle(el).color })));
    assert.ok(pnl.length >= 2, `${at}: the unrealized P&L of each position`);
    for (const cell of pnl) {
      const allowed = cell.text.startsWith("-") || cell.text.startsWith("−") ? [colors.ask] : [colors.bid, colors.dim, colors.normal, colors.strong];
      assert.ok(allowed.includes(cell.color), `${at}: P&L ${cell.text} is ${cell.color}`);
    }
    await desk.bottomTab("^Open orders");
    await desk.run(2);
    const orders = await desk.page.evaluate(() => [...document.querySelectorAll("[data-order-side]")].map((el) => ({ side: el.dataset.orderSide, color: getComputedStyle(el).color })));
    assert.ok(orders.length >= 3, `${at}: the ladder's orders rest`);
    for (const order of orders) assert.equal(order.color, order.side === "buy" ? colors.bid : colors.ask, `${at}: a ${order.side} order wears its side's colour`);
    // the stop and the take-profit of the position: ask for a loss, bid for a profit
    const kinds = await desk.page.evaluate(() => [...document.querySelectorAll("[data-orders-table] tbody tr td:nth-child(4) span")].map((el) => ({ text: el.textContent.trim(), color: getComputedStyle(el).color })));
    for (const kind of kinds.filter((k) => /^Stop/.test(k.text))) assert.equal(kind.color, colors.ask, `${at}: a stop is a loss`);
    for (const kind of kinds.filter((k) => /^Take profit/.test(k.text))) assert.equal(kind.color, colors.bid, `${at}: a take-profit is a gain`);
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });

  test(`${at}: the tab strip does not move when a tab is chosen or a count changes`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.asRealDesk();
    const first = ["log", "orders", "positions"];
    const base = await tabBoxes();
    const same = (now, where) => {
      for (const id of first) assert.deepEqual(now[id], base[id], `${at}: the ${id} tab moved ${where}: ${JSON.stringify(base[id])} -> ${JSON.stringify(now[id])}`);
    };
    for (const tab of TABS) {
      await desk.bottomTab(tab.pattern);
      same(await tabBoxes(), `when ${tab.id} was chosen`);
    }
    // a count that changes: orders 0 -> 3 -> 12, positions 0 -> 1, the log's rows to three figures
    await desk.bottomTab("^Execution log");
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 200 });
    await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
    await desk.run(3);
    same(await tabBoxes(), "when the first orders and a position came");
    await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 9, start_bps: 100, end_bps: 300, total_usd: 450 });
    await desk.run(3);
    same(await tabBoxes(), "when the orders went from one figure to two");
    await desk.page.evaluate(() => {
      for (let i = 0; i < 60; i += 1) {
        try {
          window.__KERF_SANDBOX__.post("/api/order/market", { coin: "HYPE", is_buy: i % 2 === 0, usd: 20 });
        } catch {
          // a refused order is no row
        }
      }
    });
    await desk.run(6);
    const rows = Number(await desk.page.evaluate(() => document.querySelector('[data-tab="log"] [data-tab-count]').textContent));
    assert.ok(rows >= 100, `${at}: the log counts three figures (${rows})`);
    same(await tabBoxes(), "when the log's count reached three figures");
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });

  test(`${at}: the dialogs of the panel are the shared shell: one modal, Esc and the veil close it, Cancel stands left of the main button`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.asRealDesk();
    await fill();
    const modal = () =>
      desk.page.evaluate(() => {
        const modals = [...document.querySelectorAll(".modal")];
        const card = modals.at(-1);
        const footer = card ? [...card.querySelectorAll(".modal-ft button")].map((b) => ({ text: b.textContent.trim(), left: b.getBoundingClientRect().left })) : [];
        const veil = card?.closest(".modal-veil");
        const scrollers = veil ? [veil, ...veil.querySelectorAll("*")].filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1 && el.getClientRects().length > 0) : [];
        const nested = scrollers.filter((a) => scrollers.some((b) => b !== a && b.contains(a)));
        const box = card?.getBoundingClientRect();
        return { count: modals.length, title: card?.querySelector(".modal-title")?.textContent.trim() ?? "", footer, nested: nested.length, scrollWidth: card ? card.scrollWidth - card.clientWidth : 0, inside: box ? box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight : false };
      });
    const closed = () => desk.page.waitFor(() => document.querySelectorAll(".modal").length === 0, { what: "the dialog to close" });
    const check = async (where, expectFooter) => {
      const m = await modal();
      assert.equal(m.count, 1, `${at} ${where}: one modal`);
      assert.equal(m.nested, 0, `${at} ${where}: a scroller inside a scroller`);
      assert.ok(m.scrollWidth <= 1, `${at} ${where}: the dialog scrolls sideways`);
      assert.ok(m.inside, `${at} ${where}: the dialog is inside the window`);
      if (expectFooter) {
        assert.ok(m.footer.length >= 2, `${at} ${where}: a footer with two buttons (${JSON.stringify(m.footer)})`);
        const cancel = m.footer.findIndex((b) => /^cancel$/i.test(b.text));
        assert.ok(cancel === 0 && m.footer[0].left < m.footer.at(-1).left, `${at} ${where}: Cancel stands left of the main button (${JSON.stringify(m.footer)})`);
      }
      return m;
    };

    // a close asks first: a market close of a share
    await desk.bottomTab("^Positions");
    await desk.run(2);
    await desk.page.click(() => document.querySelector('[data-position-row="HYPE"] [data-close-share="0.5"], [data-position-card="HYPE"] [data-close-share="0.5"]'));
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the close dialog" });
    await check("close", true);
    await shot(`${at}-dialog-close`);
    await desk.key("Escape");
    await closed();
    // ... and a click on the veil does the same
    await desk.page.click(() => document.querySelector('[data-position-row="HYPE"] [data-close-share="0.5"], [data-position-card="HYPE"] [data-close-share="0.5"]'));
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the close dialog again" });
    await desk.page.mouse("mouseMoved", 4, 4);
    await desk.page.mouse("mousePressed", 4, 4);
    await desk.page.mouse("mouseReleased", 4, 4);
    await closed();

    // the bulk close, its confirmation and its result
    await desk.press("^Close losers$", "[data-bulk-bar]");
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the bulk dialog" });
    await check("bulk", true);
    await desk.key("Escape");
    await closed();
    await desk.clearRequests();
    await desk.press("^Close (losers|winners)$", "[data-bulk-bar]");
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the bulk dialog again" });
    await desk.press("^Close (losers|winners)$", ".modal-ft");
    await desk.page.waitFor(() => document.querySelector("[data-bulk-result]") !== null, { what: "the result" });
    await check("bulk result", false);
    assert.equal((await desk.requests("/api/positions/bulk")).length, 1, `${at}: the bulk close was sent once`);
    await desk.key("Escape");
    await closed();

    // the rule editor
    await desk.bottomTab("^Rules");
    await desk.press("^New rule$", "[data-rules-tab]");
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the rule editor" });
    const editor = await check("rule editor", true);
    assert.match(editor.title, /New rule/i);
    await shot(`${at}-dialog-rule`);
    await desk.key("Escape");
    await closed();
    await desk.press("^New rule$", "[data-rules-tab]");
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the rule editor again" });
    await desk.page.mouse("mouseMoved", 4, 4);
    await desk.page.mouse("mousePressed", 4, 4);
    await desk.page.mouse("mouseReleased", 4, 4);
    await closed();
    assert.equal((await desk.requests("/api/rules/save")).length, 0, `${at}: closing the editor saved nothing`);

    // the larger analytics window
    await desk.bottomTab("^Analytics");
    await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
    await desk.press("^Expand$", "[data-analytics-view]");
    await desk.page.waitFor(() => document.querySelectorAll(".modal").length === 1, { what: "the larger analytics window" });
    await check("analytics", false);
    await shot(`${at}-dialog-analytics`);
    await desk.key("Escape");
    await closed();
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });
}

test("the empty tabs speak plain words: no internal name, one next step; the audit shows its tiles", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.asRealDesk();
  const emptyText = async (pattern, selector = "[data-bottom-body] [data-empty-state]") => {
    await desk.bottomTab(pattern);
    await desk.run(2);
    return desk.text(selector);
  };
  const log = await emptyText("^Execution log");
  assert.doesNotMatch(log, /scheduleCancel|dead man's switch|\$1M/i, "the log's empty state keeps the exchange's switch rule out");
  assert.ok(log.split(/\s+/).length < 32, `the log's empty state is short: ${log}`);
  assert.match(await emptyText("^Positions"), /No open positions\s+Net exposure is flat\./);
  assert.match(await emptyText("^Open orders"), /^No open orders /);
  assert.match(await emptyText("^Alerts"), /^No price alerts /);
  assert.match(await emptyText("^Rules", "[data-rules-empty]"), /^No rules yet /);
  // the words of the whole panel: no banned word, no long dash in a sentence, one name for the shield
  const panelText = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel] *")].flatMap((el) => [el.title, el.getAttribute("aria-label")]).filter(Boolean).join("\n"));
  assert.doesNotMatch(panelText, /\b(delve|seamless|empower|supercharge|cutting-edge|next-generation|robust|comprehensive|effortlessly)\b|Anti-Toxic|toxic shield/i, "no banned word in the panel's tooltips");
  assert.ok(!/ — | – /.test(panelText), "no long dash as glue in the panel's tooltips");

  // the audit: tiles first, then the cards that keep the detail
  await fill();
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
  await desk.page.click(() => document.querySelector("[data-tca-toggle]"));
  await desk.page.waitFor(() => document.querySelector("[data-tca-tiles]") !== null, { what: "the audit's tiles" });
  const tiles = await desk.page.evaluate(() => [...document.querySelectorAll("[data-tca-tile]")].map((el) => ({ id: el.dataset.tcaTile, label: el.firstElementChild.textContent.trim(), value: el.querySelector("[data-tca-tile-value]").textContent.trim(), valueSize: getComputedStyle(el.querySelector("[data-tca-tile-value]")).fontSize, labelSize: getComputedStyle(el.firstElementChild).fontSize, valueFont: getComputedStyle(el.querySelector("[data-tca-tile-value]")).fontFamily })));
  assert.deepEqual(tiles.map((t) => t.id), ["fees_paid", "slippage", "adverse_30s", "maker_share", "funding_net", "stop_overrun"]);
  assert.ok(tiles.every((t) => parseFloat(t.valueSize) > parseFloat(t.labelSize)), "a value is bigger than its label");
  assert.ok(tiles.every((t) => /mono/i.test(t.valueFont) || /JetBrains|Plex|Cascadia|Consolas/.test(t.valueFont)), "the values are set in the data font");
  assert.ok(await desk.exists("[data-tca-cards] [data-tca-card]"), "the cards keep the detail");
  assert.deepEqual(errors(), []);
});
