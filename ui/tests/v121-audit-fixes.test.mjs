// The defects the eye review of the v1.2.1 audit package found (the screenshots of tests/v121-ux-audit*.test.mjs, looked at one by one), each
// held by a check of its own, on the sandbox in a real browser:
//
//   1. the READY line names the side of the Iceberg form, not the Smart Maker form's
//   2. Open orders in a narrow workspace panel: no sideways scroll; the columns it drops are in the row's tooltip
//   3. the Layouts menu: no line of it is cut
//   4. a banner under the header at 1280x720 takes its room from the bottom panel: the SIZE field of the ticket stays in sight
//   5. HIP-3 Guard with nothing watched: the empty card fills the column to its end, the pulse's head is one row
//   6. Setup, Feeds & MCP in the sandbox: the Perp Pulse is `Simulated`, News-to-Trade does not say the feeds are on while their switch is off
//   7. Desk Health: the hint of `API budget` says what its figure is
//   8. the Connect Wallet card: 40 px from the top at 720 px of height, lower on a taller screen
//   9. an Anti-Snipe preset: the answer to the row's own save does not wipe a number typed while it was on its way (found by the final gate under load)
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-audit-fixes");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const tag = ([w, h]) => `${w}x${h}`;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const appears = (selector, what = selector) => desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what });
const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);

async function openClassic(size, options = {}) {
  await desk.open({ width: size[0], height: size[1], labs: false, ...options });
  await gotIt();
}
async function openWorkspace(size, id) {
  await desk.open({ width: size[0], height: size[1], labs: false, workspace: true, prefs: workspacePrefs(id) });
  await gotIt();
  await desk.run(8);
}
/** a long with a stop and a take-profit and a resting ladder: Open orders has five rows of three kinds */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.run(60);
}
const bottomTab = async (id) => {
  const strip = '[data-bottom-panel] [role="tablist"]';
  if (await desk.exists(`${strip} [data-tab="${id}"]`)) await click(`${strip} [data-tab="${id}"]`);
  else {
    await desk.press("^More", strip);
    await appears("[data-bottom-more-menu]", "the More menu");
    await click(`[data-bottom-more-menu] [data-tab="${id}"]`);
  }
  await desk.run(2);
};

// ---- 1. the READY line and the Iceberg form

const pickMode = async (index) => {
  await desk.page.click((i) => document.querySelectorAll("[data-ticket-modes] button")[i], index);
  await desk.page.waitFor((i) => document.querySelectorAll("[data-ticket-modes] button")[i]?.getAttribute("aria-pressed") === "true", { args: [index], what: `ticket mode ${index}` });
  await desk.settled();
};
const sideButton = (side) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (side === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim()));
const pickSide = async (side) => {
  await desk.page.click(sideButton, side);
  await desk.page.waitFor((s) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (s === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim()))?.getAttribute("aria-pressed") === "true", {
    args: [side],
    what: `the ${side} side`,
  });
  await desk.settled();
};
const pressedSide = () =>
  desk.page.evaluate(() => {
    const on = [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => b.getAttribute("aria-pressed") === "true");
    return on ? (/^sell/i.test(on.textContent.trim()) ? "SELL" : "BUY") : null;
  });
const readyLine = () => desk.page.evaluate(() => document.querySelector("[data-ready-line]")?.innerText.replace(/\s+/g, " ").trim() ?? "");
const MAKER = 0;
const ICEBERG = 4;

test("the READY line names the side of the Iceberg form, whatever side the Smart Maker form is on", { skip }, async () => {
  await openClassic([1920, 1080]);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  // the Smart Maker form on SELL, the Iceberg form on BUY: READY read `Iceberg SELL` here
  await pickMode(MAKER);
  await pickSide("sell");
  await pickMode(ICEBERG);
  await pickSide("buy");
  assert.equal(await pressedSide(), "BUY");
  assert.match(await readyLine(), /Iceberg BUY/i, "the Iceberg form is on BUY");
  // and the other way round (the Smart Maker form has no READY line: its summary is in the ticket, its side is the pressed segment)
  await pickMode(MAKER);
  assert.equal(await pressedSide(), "SELL", "the Smart Maker form kept its own side");
  await pickSide("buy");
  await pickMode(ICEBERG);
  assert.equal(await pressedSide(), "BUY", "the Iceberg form kept its own side");
  await pickSide("sell");
  assert.match(await readyLine(), /Iceberg SELL/i, "the Iceberg form is on SELL");
  await pickMode(MAKER);
  assert.equal(await pressedSide(), "BUY");
  assert.deepEqual(errors(), []);
});

// ---- 2. Open orders in a narrow panel

const ordersTable = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-orders-fit]");
    if (!box) return null;
    const scroller = box.closest("[data-bottom-body]") ?? box.parentElement;
    const row = box.querySelector("tbody tr");
    return {
      fit: box.dataset.ordersFit,
      width: Math.round(box.getBoundingClientRect().width),
      scroll: scroller.scrollWidth,
      client: scroller.clientWidth,
      heads: [...box.querySelectorAll("thead th")].map((th) => th.textContent.replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean),
      rows: box.querySelectorAll("tbody tr").length,
      title: row?.getAttribute("title") ?? "",
    };
  });

for (const size of SIZES) {
  test(`${tag(size)}: Open orders in the Scalper workspace's panel does not scroll sideways; what it drops is in the row's tooltip`, { skip }, async () => {
    await openWorkspace(size, "scalper");
    await trade();
    await bottomTab("orders");
    await appears("[data-orders-fit] tbody tr", "the open orders");
    const table = await ordersTable();
    assert.ok(table.rows >= 4, `the ladder, the stop and the take-profit rest: ${table.rows} rows`);
    assert.ok(table.scroll <= table.client + 1, `no sideways scroll: ${table.scroll} px of table in ${table.client} px`);
    assert.equal(table.fit, table.width >= 860 ? "wide" : table.width >= 640 ? "mid" : "few", `the columns follow the panel's ${table.width} px`);
    assert.notEqual(table.fit, "wide", "a workspace panel of the preset is narrower than the whole table");
    assert.ok(!table.heads.some((h) => /^original/.test(h) || /^order id/.test(h)), `Original and Order id are dropped: ${table.heads.join(", ")}`);
    if (table.fit === "few") assert.ok(!table.heads.some((h) => /^time/.test(h) || /^owner/.test(h)), `Time and Owner are dropped too: ${table.heads.join(", ")}`);
    assert.match(table.title, /^Order #\d+ · placed .+ · .+ · original size /, "the row's tooltip keeps the four");
    await desk.probe(`${tag(size)} scalper, open orders`);
    assert.deepEqual(errors(), []);
  });
}

test("Open orders on the classic page at 1920x1080 keeps all of its columns", { skip }, async () => {
  await openClassic([1920, 1080]);
  await trade();
  await bottomTab("orders");
  await appears("[data-orders-fit] tbody tr", "the open orders");
  const table = await ordersTable();
  assert.equal(table.fit, "wide");
  for (const column of [/^time/, /^original/, /^owner/, /^order id/]) assert.ok(table.heads.some((h) => column.test(h)), `${column} is a column: ${table.heads.join(", ")}`);
  assert.equal(table.title, "", "nothing is dropped, so the row has no tooltip of its own");
  assert.ok(table.scroll <= table.client + 1);
});

// ---- 3. the Layouts menu

for (const size of SIZES) {
  test(`${tag(size)}: no line of the Layouts menu is cut`, { skip }, async () => {
    await openWorkspace(size, "clean");
    await click("[data-layouts-button]");
    await appears("[data-layouts-menu]", "the Layouts menu");
    await desk.settled();
    const lines = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-layouts-menu] button span.truncate")].map((span) => ({ text: span.textContent.trim(), cut: span.scrollWidth > span.clientWidth + 1 })),
    );
    assert.ok(lines.length >= 5, `the workspaces and the built-in layouts each say what they are: ${lines.length} lines`);
    assert.deepEqual(lines.filter((line) => line.cut).map((line) => line.text), [], "no description ends in an ellipsis");
    assert.ok(lines.some((line) => line.text === "Chart, order entry, your positions"), "Clean says what it holds");
  });
}

// ---- 4. a banner at 1280x720 and the ticket

const ticketAndBottom = () =>
  desk.page.evaluate(() => {
    const form = document.querySelector("[data-ticket-form]");
    const input = document.querySelector('[data-ticket-group="size"] input');
    const f = form.getBoundingClientRect();
    const i = input.getBoundingClientRect();
    return {
      scrolled: form.scrollTop,
      inSight: i.top >= f.top - 0.5 && i.bottom <= f.bottom + 0.5 && i.height > 10,
      bottom: Math.round(document.querySelector("[data-bottom-panel]").getBoundingClientRect().height),
      form: Math.round(f.height),
      page: document.documentElement.scrollHeight <= window.innerHeight + 1,
    };
  });

test("1280x720: the view-only banner takes its room from the bottom panel and the SIZE field of the ticket stays in sight", { skip }, async () => {
  await openClassic([1280, 720]);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(6);
  await desk.settled();
  const plain = await ticketAndBottom();
  assert.equal(plain.inSight, true, "the SIZE field is in sight with no banner");
  await send({ t: "ui_sessions", count: 2, controller: 999 });
  await appears("[data-session-banner]", "the view-only banner");
  await desk.settled();
  const banner = await desk.page.evaluate(() => Math.round(document.querySelector("[data-session-banner]").getBoundingClientRect().height));
  const under = await ticketAndBottom();
  assert.equal(under.scrolled, 0, "the form is at its top");
  assert.equal(under.inSight, true, "the SIZE field is in sight under the banner");
  assert.ok(under.bottom >= 150, `the bottom panel keeps 150 px: ${under.bottom}`);
  // The banner's room comes out of the bottom panel and of what the column above it had left over. Before v1.2.3 the sandbox's own strip under the bar
  // left that column no slack at 1280x720, so the bottom panel gave all of it; with the strip gone (the bar's chip is the one mark) some of it is slack.
  assert.ok(plain.bottom - under.bottom + (plain.form - under.form) >= banner - 8, `the banner's ${banner} px came out of the bottom panel (${plain.bottom} -> ${under.bottom}) and the form's slack (${plain.form} -> ${under.form})`);
  assert.equal(under.page, true, "the page does not scroll under the banner");
  assert.deepEqual(errors(), []);
});

// ---- 5. HIP-3 Guard with nothing watched

test("HIP-3 Guard with no market watched: the empty card fills the column to its end and the pulse's head is one row", { skip }, async () => {
  await openClassic([1920, 1080]);
  await desk.mainTab("HIP-3 Guard", "GUARD LOG");
  await appears("[data-guard-empty]", "the empty card");
  await desk.settled();
  const guard = await desk.page.evaluate(() => {
    const card = document.querySelector("[data-guard-empty]");
    const column = card.parentElement.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const head = card.previousElementSibling?.querySelector(".panel-hd")?.getBoundingClientRect();
    return { height: Math.round(box.height), toEnd: Math.round(column.bottom - box.bottom), head: head ? Math.round(head.height) : null, text: card.innerText.replace(/\s+/g, " ").trim() };
  });
  assert.match(guard.text, /^No market is being watched Select a HIP-3 market and press Watch\.$/);
  assert.ok(guard.height >= 120, `the card takes the room under the pulse: ${guard.height} px`);
  assert.ok(Math.abs(guard.toEnd) <= 1, `no void under the card: ${guard.toEnd} px`);
  // one row is 28 px and its borders; a head that wraps its readings is 44 px and more
  assert.ok(guard.head !== null && guard.head <= 34, `the pulse's head is one row: ${guard.head} px`);
  assert.deepEqual(errors(), []);
});

// ---- 6. Setup, Feeds & MCP in the sandbox

test("Setup, Feeds & MCP in the sandbox: the Perp Pulse is Simulated and News-to-Trade does not say the feeds are on while their switch is off", { skip }, async () => {
  // News-to-Trade is a Labs module: its card is in Setup while they are shown
  await openClassic([1920, 1080], { labs: true });
  await click("header [data-setup-button]");
  await appears("[data-setup]", "Setup");
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-tab-button="feeds"]')?.getAttribute("aria-selected") === "true", { what: "the Feeds & MCP tab" });
  await appears("[data-setup] [data-pulse-state]", "the Perp Pulse card");
  await appears('[data-setup] [data-setup-control="news-to-trade"]', "the News-to-Trade card");
  const feeds = await desk.page.evaluate(() => {
    const hint = (id) => document.querySelector(`[data-setup] [data-setup-control="${id}"] [data-setting-hint]`)?.textContent.replace(/\s+/g, " ").trim() ?? "";
    return {
      on: window.__KERF_SANDBOX__.desk().hello().zero_trust.reference_feeds === true,
      pulse: document.querySelector("[data-setup] [data-pulse-state]").textContent.trim(),
      pulseHint: hint("perp-pulse"),
      newsHint: hint("news-to-trade"),
    };
  });
  assert.equal(feeds.on, false, "the read-only feeds are off in a fresh sandbox");
  assert.equal(feeds.pulse, "Simulated", "the pulse is drawn by the sandbox, and says so");
  assert.match(feeds.pulseHint, /On here without the switch above; a real desk needs the read-only market feeds\.$/);
  assert.equal(feeds.newsHint, "The signed webhook is off: only the test headline puts one in.");
  assert.deepEqual(errors(), []);
});

// ---- 7. Desk Health: the API budget's hint

test("Desk Health: the hint of API budget says what its figure is", { skip }, async () => {
  await openClassic([1920, 1080]);
  await click("[data-desk-health]");
  await appears('[data-health-row="api"]', "the API budget row");
  const row = await desk.page.evaluate(() => document.querySelector('[data-health-row="api"]').textContent.replace(/\s+/g, " ").trim());
  // the sandbox has no address with a budget on the exchange: the figure is the count of this session's actions
  assert.match(row, /Actions sent this session/, row);
  assert.match(row, /ACT \d/, row);
  assert.doesNotMatch(row, /Used \/ cap/, "the local count is not called the address's budget");
});

// ---- 8. where the Connect Wallet card stands

for (const [size, top] of [
  [[1280, 720], 40],
  [[1536, 864], 112],
  [[1920, 1080], 194],
]) {
  test(`${tag(size)}: the Connect Wallet card hangs ${top} px from the top and ends above the window's edge`, { skip }, async () => {
    await openClassic(size);
    // a first start opens no dialog (1.2.3): the card is the one the lime chip opens
    await click("[data-hdr-account][data-account-state=none]");
    await appears("[data-connect-wizard]", "the wizard");
    await desk.settled();
    const cardTop = () => desk.page.evaluate(() => Math.round(document.querySelector("[data-connect-wizard]").firstElementChild.getBoundingClientRect().top));
    assert.ok(Math.abs((await cardTop()) - top) <= 1, `the first step: ${await cardTop()} px`);
    assert.ok((await desk.page.evaluate(() => document.querySelector("[data-connect-wizard]").firstElementChild.getBoundingClientRect().bottom)) <= size[1] - 24, "the card ends above the window's edge");
    assert.deepEqual(errors(), []);
  });
}

// ---- 9. an Anti-Snipe preset: the answer to the row's own save

const SNIPE_ROW = '[data-setup-control="anti-snipe"] [data-snipe-preset="btc-shock"]';
const SNIPE_RULE = "Anti-Snipe: BTC shock (Binance)";

test("Anti-Snipe preset: the answer to its own save does not wipe the number typed meanwhile", { skip }, async () => {
  await openClassic([1920, 1080]);
  await desk.press("^Setup$", "header");
  await appears("[data-setup]", "Setup");
  await click('[data-setup-tab-button="risk"]');
  await click('[data-setup] [data-level="advanced"]');
  await appears(SNIPE_ROW, "the preset row");
  await desk.page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: "center" }), SNIPE_ROW);
  await desk.frame();
  await desk.press("BTC shock \\(Binance\\): OFF", SNIPE_ROW);
  await desk.page.waitFor((s) => document.querySelector(s)?.dataset.snipeOn === "1", { args: [SNIPE_ROW], what: "the preset on" });
  await desk.settled();
  const bpsOnCore = () => desk.page.evaluate((name) => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.find((r) => r.name === name)?.triggers[0].bps, SNIPE_RULE);
  const typed = () => desk.page.evaluate((s) => document.querySelector(`${s} input[type=number]`).value, SNIPE_ROW);
  assert.equal(await bpsOnCore(), 15, "the preset's own number");

  // A real desk hears of its own save a moment later (the answer over HTTP, the push over the socket). The simulated core pushes the rules inside the
  // request and answers on a zero timer: hold both, so the page hears of the save only when the test lets it
  await desk.page.evaluate(() => {
    const real = window.setTimeout.bind(window);
    window.__held = [];
    window.__holding = true;
    window.setTimeout = (fn, ms, ...rest) => (window.__holding && !ms ? (window.__held.push(() => fn(...rest)), 0) : real(fn, ms, ...rest));
    window.__KERF_SANDBOX__.mangle = (message) => (window.__holding && message.t === "rules" ? { t: "held-by-the-test" } : message);
  });
  await desk.typeInto(`${SNIPE_ROW} input[type=number]`, "25");
  // the row saves 600 ms after the last key: the core has the number, the page has not heard yet
  await desk.page.waitFor((name) => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.find((r) => r.name === name)?.triggers[0].bps === 25, { args: [SNIPE_RULE], what: "the number saved on the core", timeout: 10_000 });
  // the person types on (a number the core would refuse), and only then the answer to the save arrives
  await desk.typeInto(`${SNIPE_ROW} input[type=number]`, "5000");
  await desk.page.evaluate(() => {
    window.__holding = false;
    for (const run of window.__held.splice(0)) run();
  });
  for (let i = 0; i < 4; i += 1) await desk.frame();
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.equal(await typed(), "5000", "the field keeps what is being typed");
  assert.match(await desk.text(SNIPE_ROW), /1 to 2,000 bps/, "and the row says why it is not sent");
  await new Promise((done) => setTimeout(done, 900));
  assert.equal(await bpsOnCore(), 25, "the refused number was not sent");

  // a rule changed elsewhere is still followed: the Rules tab's own save, not this row's
  await desk.page.evaluate((name) => {
    const core = window.__KERF_SANDBOX__.desk();
    const rule = core.request("GET", "/api/rules").body.data.rules.find((r) => r.name === name);
    window.__KERF_SANDBOX__.post("/api/rules/save", { rule: { ...rule, triggers: [{ ...rule.triggers[0], bps: 40 }] } });
  }, SNIPE_RULE);
  await desk.run(4);
  await desk.page.waitFor((s) => document.querySelector(`${s} input[type=number]`).value === "40", { args: [SNIPE_ROW], what: "the field following the rule changed elsewhere", timeout: 10_000 });
  assert.deepEqual(errors(), []);
});
