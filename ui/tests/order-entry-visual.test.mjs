// The Order Entry ticket in a real browser on the desk's simulated core: three groups in their reading
// order (the order type and side, the amount with the market's leverage, the protection), the summary
// right above the one action, and that action fully on screen in CLASSIC, CLEAN, SCALPER and ORDERFLOW at
// 1920x1080, 1440x900 and 1280x720. Nothing under the cursor moves when a position opens or closes, when a
// task starts or finishes, or when a press is refused (the button stays; the refusal stands above the summary). The summary says
// the numbers of src/ticket.ts for the form as it stands (margin at the market's leverage, risk at the stop,
// the fee edge, the words of the button), the leverage control is the book header's one, a spot pair has its
// own words, the Toxicity Guard carries its tag, and a working Smart Maker or Chase Exit card says what it
// chases and what it saves, from the task's own fields.
//
// KERF_SHOTS=<folder> saves a screenshot of each layout and size. Needs Chrome, Chromium or Edge
// (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { feeEdge, feeLine, feeLineText, ticketMargin, ticketRates, ticketRisk } from "../src/ticket.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("order-entry");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const LAYOUTS = ["classic", "clean", "scalper", "orderflow"];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const seedWorkspace = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** CLASSIC on the Smart Maker tab, or one of the three workspaces; the Smart Maker form is the one shown. */
async function openLayout(layout, { width = 1920, height = 1080 } = {}) {
  if (layout === "classic") {
    await desk.open({ width, height });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  } else {
    await desk.open({ width, height, prefs: seedWorkspace(layout), workspace: true });
  }
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-summary]") !== null, { what: "the ticket" });
  await desk.run(6);
}

const SIZE_FIELD = '[data-ticket-group="size"] input';
const BUTTON = "#maker-start";
const rectOf = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10);
  }, selector);
/** where the size field, the summary and the action button are */
const geometry = async () => ({ size: await rectOf(SIZE_FIELD), summary: await rectOf("[data-ticket-summary]"), button: await rectOf(BUTTON) });
const same = (a, b, what) => assert.deepEqual(a, b, `${what}: the size field, the summary and the button stayed where they were`);
const words = (selector) => desk.text(selector);
const facts = (coin) =>
  desk.page.evaluate((c) => {
    const sandbox = window.__KERF_SANDBOX__.desk();
    return { market: sandbox.marketsMessage().markets.find((m) => m.coin === c), hello: sandbox.hello(), state: sandbox.state() };
  }, coin);
const type = (selector, value) => desk.typeInto(selector, value);
/**
 * a real press on the middle of the action button where it is: the harness's own click scrolls the element into the middle of
 * every box that scrolls, and a test of "nothing moves" must not move the page itself
 */
async function pressAction() {
  const at = await desk.page.evaluate(() => {
    const r = document.getElementById("maker-start").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await desk.page.mouse("mousePressed", at.x, at.y);
  await desk.page.mouse("mouseReleased", at.x, at.y);
  await desk.frame();
}
/** runs the simulated clock in small steps until the page says yes */
async function runUntil(find, what, ...args) {
  for (let i = 0; i < 60; i += 1) {
    if (await desk.page.evaluate(find, ...args)) return;
    await desk.run(4);
  }
  throw new Error(`the page never showed: ${what}`);
}
const readyCardText = () => desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
/** the equity the summary reads: whole dollars of the session's account value */
const equityOf = (state) => (state.session.account_value > 0 ? Math.round(state.session.account_value) : null);

// the layouts

test("the ticket reads as three groups and a summary, and its one action is fully on screen in CLASSIC, CLEAN, SCALPER and ORDERFLOW at three sizes", { skip }, async () => {
  for (const [width, height] of SIZES) {
    for (const layout of LAYOUTS) {
      const at = `${layout} ${width}x${height}`;
      await openLayout(layout, { width, height });
      // the reading order: what, how much, protection, then how it is worked
      const order = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-group]")].map((g) => ({ name: g.dataset.ticketGroup, top: g.getBoundingClientRect().top, label: g.firstElementChild.innerText.replace(/\s+/g, " ").trim() })));
      assert.deepEqual(order.map((g) => g.name), ["type", "size", "protection", "execution"], at);
      // a short panel (CLASSIC at 1280x720) drops the label over the order type tabs, which name themselves, so that the size field is on screen
      const short = await desk.page.evaluate(() => document.querySelector("section[data-ticket]").hasAttribute("data-ticket-compact"));
      const labels = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-group]")].map((g) => g.querySelector(":scope > [data-ticket-label]")?.innerText.replace(/\s+/g, " ").trim().split(" ")[0].toUpperCase() ?? null));
      assert.deepEqual(labels.slice(0, 3), [short ? null : "ORDER", "AMOUNT", "PROTECTION"], `${at}: the quiet group labels`);
      const sizeSeen = await desk.page.evaluate(() => {
        const field = document.querySelector('[data-ticket-group="size"] input').getBoundingClientRect();
        const form = document.querySelector("[data-ticket-form]").getBoundingClientRect();
        return field.top >= form.top - 1 && field.bottom <= form.bottom + 1;
      });
      assert.ok(sizeSeen, `${at}: the size field is on screen without scrolling the form`);
      for (let i = 1; i < order.length; i += 1) assert.ok(order[i].top > order[i - 1].top, `${at}: ${order[i].name} is under ${order[i - 1].name}`);
      // the summary is directly above the button, in the same foot of the panel, and the button is the emerald of a buy
      const foot = await desk.page.evaluate(() => {
        const button = document.getElementById("maker-start");
        const summary = document.querySelector("[data-ticket-summary]");
        const box = button.closest("[data-order-entry]") ?? button.closest("section[data-ticket]");
        const panel = box.getBoundingClientRect();
        const b = button.getBoundingClientRect();
        const s = summary.getBoundingClientRect();
        const at = (x, y) => document.elementFromPoint(x, y);
        const hit = (x, y) => button.contains(at(x, y));
        return {
          button: [b.left, b.top, b.right, b.bottom],
          summaryBottom: s.bottom,
          panel: [panel.left, panel.top, panel.right, panel.bottom],
          vh: innerHeight,
          vw: innerWidth,
          // every corner and the middle really belong to the button: nothing lies over it
          hits: [hit(b.left + 3, b.top + 3), hit(b.right - 3, b.top + 3), hit(b.left + 3, b.bottom - 3), hit(b.right - 3, b.bottom - 3), hit((b.left + b.right) / 2, (b.top + b.bottom) / 2)],
          lime: button.closest("section[data-ticket]").querySelectorAll(".btn-lime").length,
          buy: button.closest("section[data-ticket]").querySelectorAll(".btn-buy").length,
          text: button.textContent.replace(/\s+/g, " ").trim(),
          engine: button.querySelector("[data-action-engine]")?.textContent.trim(),
        };
      });
      assert.ok(foot.summaryBottom <= foot.button[1] + 1, `${at}: the summary is above the button`);
      assert.ok(foot.button[1] >= foot.panel[1] && foot.button[3] <= foot.panel[3] + 0.5, `${at}: the button is inside its panel (${foot.button} in ${foot.panel})`);
      assert.ok(foot.button[1] >= 0 && foot.button[3] <= foot.vh && foot.button[0] >= 0 && foot.button[2] <= foot.vw, `${at}: the button is inside the window`);
      assert.deepEqual(foot.hits, [true, true, true, true, true], `${at}: nothing lies over the button`);
      assert.equal(foot.lime, 0, `${at}: no lime button: the action is the colour of its side`);
      assert.equal(foot.buy, 1, `${at}: one emerald button`);
      assert.match(foot.text, /^(Buy|Sell) [\d.,]+ [A-Z]+ · \$[\d,]+ · Smart Maker$/, at);
      assert.equal(foot.engine, "Smart Maker");
      assert.equal(await desk.exists("[data-error-line]"), false, `${at}: no refusal at rest`);
      await desk.probe(at);
      await shot(`ticket-${layout}-${width}x${height}`);
    }
  }
});

// no jump

test("the size field, the summary and the action button keep their place when a position opens and closes, a task starts and finishes, and an order cannot be sent", { skip }, async () => {
  for (const [layout, width, height] of [["classic", 1920, 1080], ["clean", 1280, 720], ["scalper", 1440, 900]]) {
    const at = `${layout} ${width}x${height}`;
    await openLayout(layout, { width, height });
    const flat = await geometry();
    assert.ok(flat.size && flat.summary && flat.button, `${at}: the three are there`);

    // a position opens: the close buttons are in the book card and the positions table, not in the ticket
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await desk.run(16);
    await desk.page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().positions ?? []).some((p) => p.coin === "HYPE"), { what: "the position" });
    same(await geometry(), flat, `${at} · a position opens`);
    assert.equal(await desk.exists("[data-order-close]"), false, `${at}: the ticket holds no close row`);

    // a task starts
    const started = await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
    await desk.run(8);
    await desk.page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().chases ?? []).some((c) => !c.outcome), { what: "the task" });
    same(await geometry(), flat, `${at} · a task starts`);

    // it finishes
    await desk.post("/api/chase/cancel", { id: started.id });
    await desk.run(8);
    await desk.page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().chases ?? []).every((c) => c.outcome), { what: "the task to finish" });
    same(await geometry(), flat, `${at} · a task finishes`);

    // an order that cannot be sent: the button is off and says why under itself, nothing moves
    await type(SIZE_FIELD, "");
    await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") !== null, { what: "the reason" });
    same(await geometry(), flat, `${at} · a reason`);
    const refusal = await desk.page.evaluate(() => {
      const line = document.querySelector("[data-ticket-refusal]");
      const button = document.getElementById("maker-start");
      return { text: line.innerText.replace(/\s+/g, " ").trim(), off: button.disabled, under: line.getBoundingClientRect().top >= button.getBoundingClientRect().bottom - 1, role: line.getAttribute("role") };
    });
    assert.equal(refusal.text, "Enter a size.", `${at}: the reason says what is wrong`);
    assert.equal(refusal.off, true, `${at}: the button is off`);
    assert.equal(refusal.under, true, `${at}: the reason is under the button`);
    assert.equal(refusal.role, "status");
    // the form changes: the reason is about the form as it stood, and goes
    await type(SIZE_FIELD, "1000");
    await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") === null, { what: "the reason to go with the form's change" });
    same(await geometry(), flat, `${at} · the reason goes`);

    // a position closes
    await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
    await desk.run(16);
    await desk.page.waitFor(() => !(window.__KERF_SANDBOX__.desk().state().positions ?? []).some((p) => p.coin === "HYPE"), { what: "the position to close" });
    same(await geometry(), flat, `${at} · a position closes`);
    await desk.probe(at);
  }
});

test("the core's refusal of a press stands above the summary in a box of its own, covers nothing, moves neither the summary nor the button (the form above gives the room), and can be closed with its cross", { skip }, async () => {
  await openLayout("classic");
  // the core refuses the order the form was right to send: the answer is the summary's, not a second line under the button
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (path, init) => (path === "/api/chase/start" ? Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "refused for the test: the engine is busy" }) }) : real(path, init));
  });
  const before = await geometry();
  const formBefore = await desk.page.evaluate(() => document.querySelector("[data-ticket-form]").getBoundingClientRect().height);
  await pressAction();
  await desk.page.waitFor(() => document.querySelector("[data-error-line]") !== null, { what: "the refusal" });
  // the box has a room of its own, taken from the form above the foot: the summary and the button stay where they were
  const formHeight = () => desk.page.evaluate(() => document.querySelector("[data-ticket-form]").getBoundingClientRect().height);
  const after = await geometry();
  assert.deepEqual(after.button, before.button, "the button did not move");
  assert.deepEqual(after.summary, before.summary, "the summary did not move");
  const apart = await desk.page.evaluate(() => {
    const line = document.querySelector("[data-error-line]");
    const summary = document.querySelector("[data-ticket-summary]");
    const l = line.getBoundingClientRect();
    const s = summary.getBoundingClientRect();
    const margin = summary.querySelector('[data-summary="margin"]').getBoundingClientRect();
    return { above: l.bottom <= s.top + 0.5, apart: !(l.left < s.right && l.right > s.left && l.top < s.bottom && l.bottom > s.top), marginSeen: margin.width > 0 && margin.top >= l.bottom - 0.5, hidden: summary.getAttribute("aria-hidden"), role: line.getAttribute("role") };
  });
  assert.deepEqual(apart, { above: true, apart: true, marginSeen: true, hidden: null, role: "alert" }, "the message is above the summary and covers none of it");
  assert.ok((await formHeight()) < formBefore, "the form above the foot gave the box its room");
  await desk.page.click(() => document.querySelector('[data-error-line] button[aria-label="Close the message"]'));
  await desk.page.waitFor(() => document.querySelector("[data-error-line]") === null, { what: "the message to close" });
  same(await geometry(), before, "the message is closed");
  assert.match(await words('[data-summary="fees"]'), /bps/);
  assert.deepEqual(desk.page.errors, []);
});

// the numbers

test("the summary says the numbers of the form: size, margin at the market's leverage, risk at the stop, the fee edge, and the button's words", { skip }, async () => {
  await openLayout("classic");
  const { market, hello, state } = await facts("HYPE");
  const lev = state.selected.leverage;
  const margin = (usd) => ticketMargin({ usd, spot: false, reduceOnly: false, leverage: lev.value, cross: lev.cross }).text;
  const fees = (usd, isBuy = true) => `fees ${feeLineText(feeEdge(ticketRates(market, hello, isBuy), usd, "maker"))}`.toLowerCase();
  const feesOnPage = async () => (await words('[data-summary="fees"]')).toLowerCase().replace(/\s+/g, " ");

  // $1,000 on a perp: the default size, named by the button (the summary has no size row)
  assert.match(await words(BUTTON), /^BUY [\d.,]+ HYPE · \$1,000 SMART MAKER$/i);
  assert.equal(await desk.exists('[data-summary="size"]'), false, "the summary does not say the size a second time");
  assert.equal(await words('[data-summary="margin"]'), margin(1000));
  assert.equal(await words('[data-summary="margin"]'), "$100.00 at 10x cross");
  assert.equal(await feesOnPage(), fees(1000));
  assert.equal(await feesOnPage(), "fees maker 1.50 bps, no kerf fee vs taker 4.50 bps → save $0.30 (3.0 bps)");
  // v1.1.4: the READY TO EXECUTE card that repeated this summary is gone: the fee edge is said once, in the summary
  assert.doesNotMatch(await readyCardText(), /ready to execute|on fees alone/i);

  // the edge follows the size
  await type(SIZE_FIELD, "4000");
  await desk.page.waitFor(() => /\$4,000/.test(document.getElementById("maker-start")?.innerText ?? ""), { what: "the new size" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-summary="margin"]').innerText), margin(4000));
  assert.equal(await feesOnPage(), fees(4000));
  assert.match(await feesOnPage(), /save \$1\.20 \(3\.0 bps\)$/);
  assert.match(await words(BUTTON), /^BUY [\d.,]+ HYPE · \$4,000 SMART MAKER$/i);

  // no stop: the risk is the whole position, in amber
  assert.equal(await words('[data-summary="risk"]'), "No stop-loss: the whole position is at risk.");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-summary="risk"]').dataset.riskTone), "warn");
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-summary="risk"]')).color), await desk.page.evaluate(() => { const probe = document.createElement("span"); probe.className = "text-amber"; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; }), "amber");

  // a stop of 2 % on the exchange: the loss in dollars and in percent of the account
  await desk.press("^Attach Exchange Stop", "main");
  await desk.page.waitFor(() => document.querySelector('[data-summary="risk"]')?.dataset.riskTone === "plain", { what: "the risk at the stop" });
  // (5a8b3a4) the sandbox counts its paper account's equity: the dollars, their share of it, and the stop in the form's own words
  const equity = equityOf((await facts("HYPE")).state);
  assert.ok(equity > 0, "the sandbox's session has its paper account's value");
  const expected = ticketRisk({ usd: 4000, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "pct", pct: 2 }, attached: true, equity }).text;
  assert.match(expected, /^~\$80\.00/);
  assert.equal(await words('[data-summary="risk"]'), `${expected} SL 2%`);
  // with an account the same stop is also a share of its equity
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, session: { ...message.session, account_value: 10_000.4 } } : message);
  });
  await runUntil(() => /0\.80% of equity/.test(document.querySelector('[data-summary="risk"]')?.innerText ?? ""), "the share of the equity");
  assert.equal(await words('[data-summary="risk"]'), `${ticketRisk({ usd: 4000, spot: false, reduceOnly: false, isBuy: true, stop: { kind: "pct", pct: 2 }, attached: true, equity: 10_000 }).text} SL 2%`);
  assert.equal(await words('[data-summary="risk"]'), "~$80.00 · 0.80% of equity SL 2%");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));

  // the other side: the same market rates, the button says Sell
  await desk.press("^Sell / Short", "main");
  await desk.page.waitFor(() => /^Sell /i.test(document.getElementById("maker-start").innerText), { what: "the sell button" });
  assert.equal(await feesOnPage(), fees(4000, false));
  assert.deepEqual(desk.page.errors, []);
});

test("the leverage and margin mode of the market are in the ticket's amount group: the book header says the same words as text, one state", { skip }, async () => {
  await openLayout("classic");
  const ticketButton = '[data-ticket-group="size"] [data-leverage-button] > button';
  // v1.2.1: the desk has one leverage control, the ticket's; the book's head prints it as plain text while a ticket is on screen
  const headerButton = "aside [data-leverage-readout]";
  assert.equal(await words(ticketButton), "10x · Cross ▾");
  assert.equal(await desk.count("aside [data-leverage-button]"), 0, "no second button in the book's head");
  assert.equal(await words(headerButton), "10x · Cross", "the same words in the book's head, without the caret");
  assert.equal(await words('[data-summary="margin"]'), "$100.00 at 10x cross");
  // change it in the ticket: a popover over the page (the form scrolls), Apply sends one request
  await desk.clearRequests();
  await desk.page.click((s) => document.querySelector(s), ticketButton);
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") !== null, { what: "the popover" });
  const inside = await desk.page.evaluate(() => {
    const r = document.querySelector("[data-leverage-popover]").getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  });
  assert.equal(inside, true, "the popover is inside the window");
  await desk.page.click(() => [...document.querySelectorAll("[data-leverage-popover] .seg")].find((b) => b.textContent.trim() === "5x"));
  await desk.page.click(() => [...document.querySelectorAll("[data-leverage-popover] button")].find((b) => /^Apply 5x Cross$/.test(b.textContent.trim())));
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") === null, { what: "the popover to close" });
  assert.equal((await desk.requests("/api/leverage")).length, 1);
  await desk.run(4);
  await desk.page.waitFor(() => /^5x/.test(document.querySelector("aside [data-leverage-readout]")?.innerText ?? ""), { what: "the book header to follow" });
  assert.equal(await words(ticketButton), "5x · Cross ▾");
  assert.equal(await words(headerButton), "5x · Cross");
  assert.equal(await words('[data-summary="margin"]'), "$200.00 at 5x cross", "the margin is counted at the new leverage");
  // and back, from the header
  await desk.post("/api/leverage", { coin: "HYPE", leverage: 10, cross: true });
  await desk.run(4);
  await desk.page.waitFor(() => /^10x/.test(document.querySelector('[data-ticket-group="size"] [data-leverage-button] > button')?.innerText ?? ""), { what: "the ticket to follow" });
  assert.equal(await words('[data-summary="margin"]'), "$100.00 at 10x cross");
  assert.deepEqual(desk.page.errors, []);
});

test("a spot pair has its own words: no leverage, paid in full, the spot rates, no KERF fee on a Smart Maker of either side, no exchange stop", { skip }, async () => {
  await openLayout("classic");
  await desk.post("/api/select", { coin: "@107" });
  await desk.run(6);
  await desk.page.waitFor(() => /spot/i.test(document.querySelector('[data-ticket-group="size"]')?.firstElementChild.innerText ?? ""), { what: "the spot ticket" });
  const { market, hello } = await facts("@107");
  assert.equal(market.kind, "spot");
  assert.match(await words('[data-ticket-group="size"] > div:first-child'), /spot · no leverage/i);
  assert.equal(await desk.exists('[data-ticket-group="size"] [data-leverage-button]'), false, "no leverage control on spot");
  assert.match(await words('[data-summary="margin"]'), /in full, no leverage$/);
  const buy = feeLine(feeEdge(ticketRates(market, hello, true), 1000, "maker"));
  assert.match(buy.cost, /no KERF fee$/);
  assert.equal((await words('[data-summary="fees"]')).toLowerCase().replace(/\s+/g, " "), `fees ${buy.cost} ${buy.versus} → ${buy.short}`.toLowerCase());
  assert.match(await words('[data-summary="risk"]'), /^Spot: no stop/);
  // a sell of the person's own pays KERF nothing either
  await desk.press("^Sell$", "main");
  await desk.page.waitFor(() => /^Sell /i.test(document.getElementById("maker-start").innerText), { what: "the sell button" });
  const sell = feeLine(feeEdge(ticketRates(market, hello, false), 1000, "maker"));
  assert.match(sell.cost, /no KERF fee$/);
  assert.equal((await words('[data-summary="fees"]')).toLowerCase().replace(/\s+/g, " "), `fees ${sell.cost} ${sell.versus} → ${sell.short}`.toLowerCase());
  await desk.probe("spot ticket");
});

// the Toxicity Guard

test("the Toxicity Guard is off by default and carries its tag and its plain hint", { skip }, async () => {
  await openLayout("classic");
  await desk.press("Advanced execution", "main");
  await desk.page.waitFor(() => document.querySelector("[data-toxicity-guard]") !== null, { what: "the guard" });
  const guard = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-toxicity-guard]");
    const sw = el.querySelector('[role="switch"]');
    const tag = el.querySelector("[data-toxicity-tag]");
    return { checked: sw.getAttribute("aria-checked"), text: el.innerText.replace(/\s+/g, " "), tag: tag.textContent, switchTitle: sw.title, tagTitle: tag.title, thresholds: el.querySelector("[data-toxicity-thresholds]") !== null };
  });
  assert.equal(guard.checked, "false", "off by default");
  assert.equal(guard.tag, "Experimental - off by default");
  assert.match(guard.text, /steps back on one-sided flow/);
  assert.match(guard.text, /the A\/B run did not show a clear edge/);
  assert.equal(guard.thresholds, false, "its settings stay folded while it is off");
  // what it says in full keeps the facts of the engine's own run
  assert.match(guard.switchTitle, /^Experimental - off by default\./);
  assert.match(guard.switchTitle, /did not show a clear edge/);
  assert.match(guard.switchTitle, /-1\.46 bps with the guard against -1\.28 bps without/);
  assert.equal(guard.tagTitle, guard.switchTitle);
  assert.deepEqual(desk.page.errors, []);
});

// the working task

/**
 * gives the tasks of the state the numbers of a task that is working, has filled 40 % and re-quoted three times (the simulated
 * task fills and finishes within a few ticks, too fast to read its strip: the state the page gets says it is still working)
 */
const mangleTask = (over = {}) =>
  desk.page.evaluate((patch) => {
    window.__KERF_SANDBOX__.mangle = (message) =>
      message.t === "state" && message.chases
        ? {
            ...message,
            chases: message.chases.map((c) => ({ ...c, outcome: null, finished_ms: null, total_sz: "10", filled_sz: "4", resting_px: "60", resting_sz: "6", stats: { ...c.stats, requotes: 3 }, savings: { ...c.savings, saved_usd: 0.12, filled_sz: 4, filled_usd: 240, taker_fee_bps: 4.5, maker_fee_bps: 1.5, builder_fee_bps: 0.5 }, ...patch })),
          }
        : message;
  }, over);

test("a working Smart Maker says which side it chases, where it rests, how often it re-quoted and what it has saved against a taker, so far and if fully filled", { skip }, async () => {
  await openLayout("classic");
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  await desk.run(6);
  await desk.page.waitFor(() => document.querySelector("[data-chase-strip]") !== null, { what: "the strip of the working task" });
  // the task's own numbers, as the strip shows them
  await mangleTask();
  await runUntil(() => /re-quoted 3x/.test(document.querySelector("[data-chase-strip]")?.innerText ?? ""), "the strip to follow the task");
  const strip = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-chase-strip]");
    return { text: el.innerText.replace(/\s+/g, " ").trim(), tag: el.querySelector("[data-chasing-tag]").dataset.chasingTag, px: el.dataset.chasingPx };
  });
  assert.match(strip.text, /^CHASING BID 60(\.0+)? · re-quoted 3x · saving vs taker so far \$0\.12 \(filled 40%\) · if fully filled \$0\.21$/);
  assert.equal(strip.tag, "bid");
  assert.equal(strip.px, "60");

  // nothing filled yet: no saving is shown, the strip says so, and the projection is the whole order at the fee edge
  await mangleTask({ filled_sz: "0", savings: { saved_usd: 0, saved_bps: 0, price_saved_usd: 0, fee_saved_usd: 0, filled_sz: 0, filled_usd: 0, taker_fee_bps: 4.5, maker_fee_bps: 1.5, builder_fee_bps: 0.5 }, resting_sz: "10" });
  await runUntil(() => /nothing filled yet/.test(document.querySelector("[data-chase-strip]")?.innerText ?? ""), "the strip before the first fill");
  const none = await words("[data-chase-strip]");
  assert.doesNotMatch(none, /saving vs taker so far/, "a number the core did not send is not shown");
  assert.match(none, /if fully filled \$0\.15$/, "10 x 60 x 2.5 bps");

  // no order on the book at the moment: no price is made up
  await mangleTask({ resting_px: null, resting_sz: null });
  await runUntil(() => /no order on the book right now/.test(document.querySelector("[data-chase-strip]")?.innerText ?? ""), "the strip between two orders");
  assert.doesNotMatch(await words("[data-chase-strip]"), /if fully filled/);

  // a maker fill that is not cheaper: the projection says so, in amber, it does not promise a saving
  await mangleTask({ savings: { saved_usd: -0.02, saved_bps: 0, price_saved_usd: 0, fee_saved_usd: -0.02, filled_sz: 4, filled_usd: 240, taker_fee_bps: 1, maker_fee_bps: 1.5, builder_fee_bps: 0.5 } });
  await runUntil(() => /-\$0\.02/.test(document.querySelector("[data-chase-strip]")?.innerText ?? ""), "the strip with a cost");
  assert.match(await words("[data-chase-strip]"), /saving vs taker so far -\$0\.02/);
  await desk.probe("a working task");

  // it finishes: the strip goes with the working state
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  const working = (await desk.state()).chases.find((c) => !c.outcome);
  if (working) await desk.post("/api/chase/cancel", { id: working.id });
  await runUntil(() => document.querySelector("[data-chase-strip]") === null, "the strip to go");
  assert.deepEqual(desk.page.errors, []);
});

test("a Chase Exit chases the ask: its strip says CHASING ASK", { skip }, async () => {
  await openLayout("classic");
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(8);
  await desk.post("/api/positions/chase-exit", { coin: "HYPE", fraction: 0.5 });
  await mangleTask();
  await runUntil(() => document.querySelector('[data-chase-strip] [data-chasing-tag="ask"]') !== null, "the strip of the exit");
  assert.match(await words("[data-chase-strip]"), /^CHASING ASK /);
  assert.equal((await desk.state()).chase_exits.length, 1);
  assert.deepEqual(desk.page.errors, []);
});

// legibility

test("the ticket's small texts read at WCAG AA on the dark theme: its group labels, the summary, the tabs, the action button's two lines, the tag of the guard and the strip of a working task", { skip }, async () => {
  await openLayout("classic");
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 25000, offset_ticks: 3, max_chase_bps: 50 });
  await mangleTask();
  await desk.press("Advanced execution", "main");
  await runUntil(() => document.querySelector("[data-chase-strip]") !== null && document.querySelector("[data-toxicity-tag]") !== null, "the strip and the tag");
  const rows = await desk.page.evaluate(measureContrast, ["[data-ticket-summary] span", "[data-ticket-group] > div > span", "[data-ticket-modes] button", "[data-action-order]", "[data-action-engine]", "[data-toxicity-tag]", "[data-chase-strip] span", "[data-leverage-button] > button", "[data-ticket-what]"].join(", "));
  assert.ok(rows.length >= 25, `${rows.length} texts measured`);
  for (const word of ["AMOUNT", "MARGIN", "RISK", "CHASING BID", "EXPERIMENTAL"]) assert.ok(rows.some((row) => row.text.toUpperCase().includes(word)), `${word} was measured`);
  assert.deepEqual(shortOfAA(rows), [], "texts under AA");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
});

// the other order types draw their action in the same foot of the panel: it stays on screen as the Smart Maker's does

test("the action of a ladder, a Passive TWAP, a breakout entry and an iceberg is fully on screen in the four layouts at three sizes, wherever the form is scrolled", { skip }, async () => {
  const probe = () =>
    desk.page.evaluate(() => {
      const form = document.querySelector("[data-ticket-form]");
      const button = document.querySelector("[data-ticket-foot] [data-ticket-action] button");
      if (!button) return null;
      const box = button.closest("[data-order-entry]") ?? button.closest("section[data-ticket]");
      const b = button.getBoundingClientRect();
      const p = box.getBoundingClientRect();
      const hit = (x, y) => button.contains(document.elementFromPoint(x, y));
      return {
        words: button.textContent,
        button: [b.left, b.top, b.right, b.bottom].map(Math.round),
        panel: [p.left, p.top, p.right, p.bottom].map(Math.round),
        view: [window.innerWidth, window.innerHeight],
        hits: [hit(b.left + 3, b.top + 3), hit(b.right - 3, b.top + 3), hit(b.left + 3, b.bottom - 3), hit(b.right - 3, b.bottom - 3), hit((b.left + b.right) / 2, (b.top + b.bottom) / 2)],
        scrolls: form.scrollHeight > form.clientHeight + 1,
      };
    });
  const scrollForm = (where) =>
    desk.page.evaluate((to) => {
      const form = document.querySelector("[data-ticket-form]");
      form.scrollTop = to === "end" ? form.scrollHeight : 0;
    }, where);
  let scrolled = 0;
  for (const [width, height] of SIZES) {
    for (const layout of LAYOUTS) {
      await openLayout(layout, { width, height });
      for (const [tab, words] of [
        ["Ladder", /^Place ladder/],
        ["TWAP", /^Start Passive TWAP/],
        ["Breakout", /^Arm breakout/],
        ["Iceberg", /^Start iceberg/],
      ]) {
        const at = `${tab} in ${layout} ${width}x${height}`;
        await desk.page.evaluate((name) => {
          const tabs = [...document.querySelectorAll("[data-ticket-modes] button")];
          tabs.find((b) => b.getAttribute("aria-label").includes(name)).click();
        }, tab);
        await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button") !== null, { what: `${at}: the form's action` });
        await desk.frame();
        for (const where of ["start", "end"]) {
          await scrollForm(where);
          await desk.frame();
          const seen = await probe();
          assert.match(seen.words, words, at);
          const [left, top, right, bottom] = seen.button;
          assert.ok(bottom - top >= 28 && right - left >= 120, `${at}, scrolled to the ${where}: the button has its size (${seen.button})`);
          assert.ok(left >= seen.panel[0] && right <= seen.panel[2] && top >= seen.panel[1] && bottom <= seen.panel[3], `${at}, scrolled to the ${where}: the button ${seen.button} is inside its panel ${seen.panel}`);
          assert.ok(top >= 0 && bottom <= seen.view[1] && right <= seen.view[0], `${at}, scrolled to the ${where}: the button ${seen.button} is inside the window ${seen.view}`);
          assert.deepEqual(seen.hits, [true, true, true, true, true], `${at}, scrolled to the ${where}: nothing lies over the button`);
          if (seen.scrolls) scrolled += 1;
        }
      }
      await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-modes] button")][0].click());
    }
  }
  // the check is worth something only where a form is taller than its panel: the small windows have such forms
  assert.ok(scrolled > 0, "at least one form was taller than its panel and scrolled under its action");
});
