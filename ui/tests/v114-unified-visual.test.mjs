// KERF v1.1.4, the unified account in headless Chrome on the sandbox in its unified profile (perps account value 0.0, spot USDC 13.13, a position
// without a liquidation price, the mode Unified: `DemoDesk.useUnifiedProfile`), at 1280x720, 1440x900 and 1920x1080:
//   1. ORDER ENTRY: RISK % EQ. and each QUICK SIZE button give a size that is a finite number above zero, the field says what the share is in dollars,
//      and the form holds exactly ONE summary of the order (the READY TO EXECUTE card that repeated it is gone)
//   2. the header's account menu and Setup show Unified and $13.13; the accounts overview and the Multi-Account Desk show the spot balance as the equity
//   3. the POSITIONS row and the R:R box say "unified (no isolated liq)" where the liquidation price would be
//   4. no page of it says NaN, Infinity or undefined
// Sandbox visual tests can depend on the UTC hour: nothing here reads a clock. KERF_SHOTS=<folder> saves a screenshot of each size.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { pressTool } from "./chart-tools.mjs";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v114-unified");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const BROKEN = /\bNaN\b|\bInfinity\b|\bundefined\b/;
const SIZE_FIELD = '[data-ticket-group="size"] input';
const CHART = "main [data-axis-rows]";

const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

/** The desk on the Smart Maker tab, in the unified profile. */
async function openUnified(width, height) {
  await desk.open({ width, height });
  await GOT_IT();
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().useUnifiedProfile());
  await desk.run(4);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(4);
}

const pageText = () => desk.page.evaluate(() => document.body.innerText);
const sizeValue = () => desk.page.evaluate((s) => document.querySelector(s)?.value ?? "", SIZE_FIELD);
/** a quick size button of the ticket by its words */
const quick = (pct) => desk.press(`^${pct}%$`, '[data-ticket-group="size"]');

test("the sandbox in the unified profile says so: the mode Unified, the collateral the spot USDC, the perps wallet 0.0", { skip }, async () => {
  await openUnified(1280, 720);
  const state = await desk.state();
  assert.equal(state.account.mode, "unified");
  assert.equal(state.account.balance.effective, "unified");
  assert.equal(state.session.account_value, 13.13);
  assert.equal(state.account.balance.perps_value_usd, 0);
  assert.equal(state.positions.length, 0);
  assert.deepEqual(errors(), []);
});

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: RISK % EQ. and every QUICK SIZE button give a finite size above zero on the unified balance, and ORDER ENTRY holds one summary of the order`, { skip }, async () => {
    await openUnified(width, height);
    // exactly one summary of the order, no READY TO EXECUTE block under it
    assert.equal(await desk.count("[data-ticket-summary]"), 1, "one summary");
    assert.equal(await desk.count("[data-ready-card]"), 0, "no second summary");
    assert.doesNotMatch(await desk.text("main"), /ready to execute/i);
    // (a short panel, 1280x720, has the short summary: its button names the size)
    // v1.2.0: a $13.13 account cannot open the factory $1,000, so the ticket starts with the safe $12 (src/tradingDefaults.ts `fitDefaultSize`)
    if (await desk.exists('[data-summary="size"]')) assert.match(await desk.text('[data-summary="size"]'), /^BUY [\d.,]+ HYPE · \$12\.00$/);
    else assert.match(await desk.text("#maker-start"), /^Buy [\d.]+ HYPE · \$12\.00/i);

    // QUICK SIZE: 10, 25, 50 and 100 % of the free collateral at the market's leverage (10x): each a finite number above zero, each larger than the one before
    let before = 0;
    for (const pct of [10, 25, 50, 100]) {
      await quick(pct);
      await desk.page.waitFor((last) => Number(document.querySelector('[data-ticket-group="size"] input')?.value) !== last, { args: [before], what: `the size of ${pct}%` });
      const value = Number(await sizeValue());
      assert.ok(Number.isFinite(value) && value > 0, `${pct}%: ${value}`);
      assert.ok(value > before, `${pct}%: ${value} is larger than ${before}`);
      assert.ok(value <= 13.13 * 10, `${pct}%: ${value} fits the $13.13 at 10x`);
      before = value;
    }
    assert.ok(Math.abs(before - Math.floor(13.13 * 0.95 * 10)) <= 1, `100% is about 95% of $13.13 at 10x: ${before}`);
    // the margin the summary says fits the free collateral
    const margin = Number(/\$([\d.,]+) at 10x/.exec(await desk.text('[data-summary="margin"]'))?.[1].replace(/,/g, ""));
    assert.ok(margin > 0 && margin <= 13.13, `margin ${margin}`);
    await shot(`${at}-1-quick-size`);

    // RISK % EQ.: 5 % of the equity at a stop 1 % below the touch
    await desk.press("^Risk %$", '[data-ticket-group="size"]');
    const mid = (await desk.state()).selected.ctx.mid;
    const STOP_FIELD = '[data-ticket-group="protection"] input[placeholder="required"]';
    await desk.page.waitFor((selector) => document.querySelector(selector) !== null, { args: [STOP_FIELD], what: "the stop-loss field" });
    await desk.typeInto(STOP_FIELD, String((mid * 0.99).toFixed(2)));
    await desk.typeInto(SIZE_FIELD, "5");
    await desk.page.waitFor(() => document.querySelector('[data-order-plan="fresh"]') !== null, { what: "the plan" });
    await desk.run(2);
    const plan = await desk.text('[data-order-plan="fresh"]');
    assert.match(plan, /Size [\d.]+ HYPE = \$[\d,.]+/, plan);
    assert.match(await desk.text('[data-ticket-group="size"]'), /\$0\.66 of \$13\.13/, "the field says what the share is in dollars of the unified balance");
    const asked = (await desk.requests("/api/order/plan")).filter((r) => r.body.mode === "risk_pct_equity");
    assert.ok(asked.length > 0 && asked.every((r) => r.ok), "the core's plan answered every ask");
    const size = Number(/Size ([\d.]+) HYPE/.exec(plan)?.[1]);
    assert.ok(Number.isFinite(size) && size > 0, `the plan's size ${size}`);
    assert.doesNotMatch(plan, /not free/, "its margin fits the collateral");
    assert.match(await desk.text("#maker-start"), /^Buy [\d.]+ HYPE · \$[\d,.]+/i, "the button names the order");
    await shot(`${at}-2-risk-pct`);

    // an equity that is not read yet: the field says so in a dash, never $0
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, session: { ...message.session, account_value: null, withdrawable: null } } : message);
    });
    await desk.run(4);
    assert.match(await desk.text('[data-ticket-group="size"]'), /equity — \(not read yet\)/);
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
    assert.doesNotMatch(await pageText(), BROKEN);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the header and Setup say Unified and $13.13; the overview and the Multi-Account Desk show the spot balance as the equity`, { skip }, async () => {
    await openUnified(width, height);
    // the header's account menu: the mode, the collateral and the free amount
    await desk.page.click(() => document.querySelector("[data-hdr-account]"));
    await desk.page.waitFor(() => document.querySelector('[role="menu"]') !== null, { what: "the account menu" });
    const menu = await desk.text('[role="menu"]');
    assert.match(menu, /Unified account · available \$13\.13 of \$13\.13 collateral/, menu);
    assert.doesNotMatch(menu, /perps balance/i);
    assert.equal(await desk.count("[data-perps-empty]"), 0, "a unified account needs no empty-perps words");
    await shot(`${at}-3-account-menu`);
    // the overview: its Value cell is the spot balance, with the reason in the tooltip
    await desk.press("^Accounts overview", '[role="menu"]');
    await desk.page.waitFor(() => document.querySelector("[data-account-totals]") !== null && !/reading/i.test(document.querySelector("[data-account]")?.innerText ?? "reading"), { what: "the overview" });
    const row = await desk.page.evaluate(() => {
      const tr = document.querySelector("[data-account]");
      return { cells: [...tr.querySelectorAll("td")].map((td) => td.innerText.replace(/\s+/g, " ").trim()), titles: [...tr.querySelectorAll("td")].map((td) => td.title) };
    });
    assert.equal(row.cells[1], "$13.13", `the Value cell: ${JSON.stringify(row.cells)}`);
    assert.equal(row.cells[3], "$13.13", "the Free cell");
    assert.equal(row.cells[6], "$13.13", "the Spot USDC cell");
    assert.match(row.titles[1], /perps wallet is empty: this is the spot USDC, which backs a unified account/);
    assert.equal(await desk.text("[data-account-totals] td:nth-child(2)"), "$13.13");
    assert.doesNotMatch(await desk.text("[data-account-totals]"), BROKEN);
    await shot(`${at}-4-overview`);
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-account-totals]") === null, { what: "the overview closed" });

    // Setup, Account & Mode
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
    // the wizard opens on the first step that is not ready: the account's card is the Wallet step
    await desk.page.click(() => document.querySelector('[data-rail-step="wallet"]'));
    await desk.page.waitFor(() => document.querySelector("[data-account-available]") !== null, { what: "the account's balance" });
    const setup = await desk.text("[data-setup]");
    assert.match(await desk.text("[data-account-available]"), /^\$13\.13$/);
    assert.match(setup, /available of \$13\.13 · Unified/);
    assert.equal(await desk.count("[data-perps-empty]"), 0);
    assert.doesNotMatch(setup, BROKEN);
    await shot(`${at}-5-setup`);
    await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
    await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });

    // the Multi-Account Desk: the desk on screen is a unified account, its equity cell is the spot balance, never $0.00
    await desk.post("/api/desks/start", { address: "0x00000000000000000000000000000000000000b1" });
    await desk.run(8);
    await desk.bottomTab("^Desks");
    await desk.page.waitFor(() => document.querySelector("[data-desks-panel] [data-desk-equity]") !== null, { what: "the desks list" });
    const equities = await desk.page.evaluate(() => [...document.querySelectorAll("[data-desks-panel] [data-desk]")].map((tr) => ({ shown: tr.dataset.shown === "1", equity: tr.querySelector("[data-desk-equity]").innerText.trim(), title: tr.querySelector("[data-desk-equity]").title })));
    const shown = equities.find((entry) => entry.shown);
    assert.equal(shown.equity, "$13.13", JSON.stringify(equities));
    assert.match(shown.title, /unified account's is its spot USDC/);
    assert.ok(equities.every((entry) => /^\$[\d,]+\.\d\d$|^—$/.test(entry.equity)), JSON.stringify(equities));
    assert.doesNotMatch(await desk.text("[data-desks-panel]"), BROKEN);
    await shot(`${at}-6-desks`);
    assert.doesNotMatch(await pageText(), BROKEN);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the POSITIONS row and the R:R box say unified (no isolated liq) where the liquidation price would be`, { skip }, async () => {
    await openUnified(width, height);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 12 });
    await desk.run(6);
    const position = (await desk.state()).positions.find((p) => p.coin === "HYPE");
    assert.ok(position, "a position is open");
    assert.equal(position.liquidation_px, null, "the exchange gave none");
    assert.ok(position.margin_used > 0 && position.margin_used < 13.13);
    // the account's hold: the margin sits on the spot USDC
    const held = await desk.state();
    assert.ok(Math.abs(held.account.balance.spot[0].hold - position.margin_used) < 1e-9);
    assert.ok(held.session.withdrawable < 13.13 + 1, "the free amount is the pool less the margin");

    await desk.bottomTab("^Positions");
    await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions" });
    const rows = await desk.text("[data-positions-table], [data-positions-cards]");
    assert.match(rows, /unified \(no isolated liq\)/, rows);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-positions-table] [title], [data-positions-cards] [title]")].some((el) => /margined by the whole unified balance/.test(el.title))), true, "the reason is in the tooltip");
    assert.doesNotMatch(rows, BROKEN);
    await shot(`${at}-7-positions`);

    // the R:R box of the chart: its panel under the chart and its own numbers on the chart
    await desk.press("^Candles$");
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
    await desk.run(4);
    // the tool first: pressing its button scrolls the page, so the chart is measured after it
    await pressTool(desk.page, findButton, "^Long$", "main");
    await desk.frame();
    const chart = await desk.page.evaluate((selector) => {
      const wrap = document.querySelector(selector);
      wrap.scrollIntoView({ block: "center" });
      const r = wrap.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }, CHART);
    const x = chart.left + Math.min(300, chart.width * 0.4);
    const y = chart.top + Math.min(100, chart.height * 0.3);
    await desk.page.mouse("mouseMoved", x, y);
    await sleep(100);
    await desk.page.mouse("mousePressed", x, y);
    await desk.page.mouse("mouseReleased", x, y);
    await desk.frame();
    await desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the box's numbers" });
    await desk.run(4);
    await sleep(250);
    const numbers = await desk.text("[data-rr-numbers]");
    assert.match(numbers, /liq unified \(no isolated liq\)/, numbers);
    assert.match(numbers, /free \$\d+\.\d\d/, "the free collateral is there");
    assert.match(numbers, /margin \$[\d.,]+ at \d+x/);
    assert.doesNotMatch(numbers, BROKEN);
    assert.equal(await desk.page.evaluate(() => /margined by the whole unified balance/.test(document.querySelector("[data-rr-liq]")?.title ?? "")), true);
    // what the box writes on the chart: the words and the desk's own estimate
    const lines = await desk.page.evaluate((selector) => Object.values(JSON.parse(document.querySelector(selector)?.dataset.chartBoxes ?? '{"panels":{}}').panels ?? {})[0] ?? [], CHART);
    assert.ok(lines.length > 0, "the chart says where the box's panel is");
    assert.ok(lines.includes("liq unified (no isolated liq)"), lines.join(" | "));
    assert.ok(!lines.includes("liq —"), "never a bare dash");
    for (const line of lines) assert.doesNotMatch(line, BROKEN);
    await shot(`${at}-8-rr-box`);
    assert.doesNotMatch(await pageText(), BROKEN);
    assert.deepEqual(errors(), []);
  });
}

// a STANDARD account whose perps wallet is empty while the USDC sits in spot: a bare $0 reads as "no money", so the header and Setup say where it is
for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: a standard account with an empty perps wallet says the USDC is in Spot and to transfer it, in the header menu and in Setup`, { skip }, async () => {
    await openUnified(width, height);
    const standard = {
      mode: "manual",
      mode_label: "Manual",
      balance: { mode: "manual", effective: "manual", collateral_usd: 0, available_usd: 0, perps_value_usd: 0, per_dex: [["", 0]], spot: [{ coin: "USDC", token: 0, total: 13.13, hold: 0 }], spot_usdc_available: 13.13, perps_available: 0, portfolio_margin_ratio: null, note: null },
    };
    await desk.page.evaluate((account) => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, account, session: { ...message.session, account_value: 0, withdrawable: 0 } } : message);
    }, standard);
    await desk.run(4);
    await desk.page.click(() => document.querySelector("[data-hdr-account]"));
    await desk.page.waitFor(() => document.querySelector('[role="menu"]') !== null, { what: "the account menu" });
    const menu = await desk.text('[role="menu"]');
    assert.match(menu, /Standard account · available \$0\.00 of \$0\.00 · spot USDC \$13\.13 free/, menu);
    assert.equal(await desk.text("[data-perps-empty]"), "Perps balance $0. USDC is in Spot: transfer to Perps to trade perps");
    await shot(`${at}-9-standard-empty-menu`);
    await desk.key("Escape");
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
    await desk.page.waitFor(() => document.querySelector("[data-setup] [data-perps-empty]") !== null, { what: "the note in Setup" });
    assert.equal(await desk.text("[data-setup] [data-perps-empty]"), "Perps balance $0. USDC is in Spot: transfer to Perps to trade perps");
    assert.doesNotMatch(await desk.text("[data-setup]"), BROKEN);
    await shot(`${at}-10-standard-empty-setup`);
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
    assert.deepEqual(errors(), []);
  });
}
