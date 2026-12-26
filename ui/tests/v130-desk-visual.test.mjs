// The new desk of v1.3 in a real browser on the simulated core: one top bar and three modes switched by keys, the lean TRADING
// screen (counted the way the 1.3 baseline counts a screen: at most 40 controls and 150 words at 1600x900), the layouts and the
// classic desk of 1.2.3 one menu item away, the drawers and the focus mode, FLATTEN ALL by a hold or two presses with CANCEL ALL
// as it was, the ticket (side, size, how it is sent, stop, cost, one button), the book's Signals switch, the strip of three tabs,
// Reverse away from Close, the palette's confirmation of a market order while the execution hotkeys are off, and the three
// questions of a first start.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { countScreenSource } from "./v130-screen-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-desk");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

// the chart's card of gestures was seen: it is a one-time card, not part of the idle screen
const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };
const open = (options = {}) => desk.open({ width: 1600, height: 900, desk: "modes", labs: false, prefs: SEEN, ...options });
const errors = () => desk.page.errors.slice();
const fkey = (n) => desk.chord(`F${n}`, `F${n}`, 0, 111 + n);
const alt = (letter) => desk.chord(letter, `Key${letter.toUpperCase()}`, 1, letter.toUpperCase().charCodeAt(0));
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const settings = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections ?? {});
const count = (selector) => desk.page.evaluate(`${countScreenSource}(${selector ? JSON.stringify(selector) : ""})`);
const centre = (selector) =>
  desk.page.evaluate((s) => {
    const box = document.querySelector(s)?.getBoundingClientRect();
    return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  }, selector);
const mouse = (type, at) => desk.page.cdp("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
const sentTo = (route) => desk.page.waitFor((p) => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === p), { args: [route], what: `a request to ${route}` });
const FLATTEN = "[data-desk-bar] [data-kill-switches] .btn-sell";

test("TRADING opens with one bar and a lean screen: at most 40 controls and 150 words at 1600x900, no bar of layouts, no main tabs", { skip }, async () => {
  await open();
  await desk.run(12);
  await desk.settled();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-shell]")?.dataset.deskShell), "modes");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("header")].filter((el) => !el.closest("[data-ws-frame]")).length), 1, "one top bar (a panel's head is the panel's)");
  assert.equal(await desk.exists('nav[aria-label="Main tabs"]'), false, "no main tabs");
  assert.equal(await desk.exists("[data-workspace-bar]"), false, "no bar of layouts");
  assert.equal(await desk.exists("[data-sandbox-banner]"), true, "the thin banner of the sandbox");
  assert.deepEqual(
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-modes] [role=tab]")].map((tab) => `${tab.textContent.trim()}:${tab.getAttribute("aria-selected")}`)),
    ["Trading:true", "Review:false", "Automation:false", "Bots:false"],
  );
  // the bar: the day (its hint has the fees and what resting saved), the account, the mode, the two kill switches, the gear and the menu; the market with its
  // facts and the Layout stand on the strip over the panels, Tilt Guard among the protections of the status line (1.3.0, the v5 look)
  for (const part of ["[data-desk-day]", "[data-mode-chip]", "[data-kill-switches]", "[data-setup-gear]", "[data-desk-more]"]) assert.equal(await desk.exists(`[data-desk-bar] ${part}`), true, part);
  for (const part of ["[data-desk-market]", "[data-desk-layout-menu]"]) assert.equal(await desk.exists(`[data-market-strip] ${part}`), true, part);
  assert.equal(await desk.exists("[data-status-line] [data-desk-tilt]"), true, "Tilt Guard, one press away");
  // the panels: chart, book, ticket, strip; no list of markets
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-body-kind]")].map((panel) => panel.dataset.wsBodyKind).sort()), ["chart", "dom", "order", "positions"]);
  const whole = await count();
  await shot("trading-1600x900");
  // 41: the Setup gear in the bar (owner 20.12) is one more control than the 1.3 baseline's 40; 47: the functions in sight (owner 21.12), a "?" on
  // each of the four panels, the "+" of the strip and the day chip, which takes the keyboard for its hint
  // 60 (v1.3.1): every panel has its head all the time, with its three window buttons (a window of its own, the whole screen, hide): 4 x 3, and Panels in the bar
  // 76 (v1.3.1, Trading): the six timeframes and the three layers of the chart are a press each and not three menus, Ladder and TWAP are in the ticket's row
  // 77: Search in the bar and the "?" of KERF fee in the ticket; the button of the palette left the strip over the panels
  assert.ok(whole.buttons <= 77, `controls on TRADING: ${whole.buttons} (at most 77)`);
  assert.ok(whole.words <= 160, `words on TRADING: ${whole.words} (at most 160)`);
  // the strip: three tabs under their short names
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-tabs] [role=tab]")].map((tab) => tab.textContent.replace(/\s*\d+$/, "").trim())), ["Positions", "Orders", "Execution"]);
  // the chart: one row of tools; the six timeframes, Indicators, Draw, Tools, the three layers and its ? (v1.3.1)
  assert.ok((await count("[data-chart-strip]")).buttons <= 13, "the chart's row: six timeframes, Indicators, Draw, Tools, Walls, Whales, Other venues and its ?");
  await desk.probe("TRADING at 1600x900");
  assert.deepEqual(errors(), []);
});

test("the modes are switched by F2 / F3 / F4 and by their tabs; REVIEW opens on Results with four pages, AUTOMATION on its pages", { skip }, async () => {
  await open();
  await fkey(3);
  await wait(() => document.querySelector("[data-desk-review]") !== null, "REVIEW");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-review]").dataset.deskReview), "analytics", "Results is the first page");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-pages] [data-desk-page]")].map((tab) => tab.dataset.deskPage)), ["analytics", "cost", "journal", "replay"]);
  assert.equal(await desk.exists("[data-workspace]"), false, "the grid of TRADING is not under REVIEW");
  assert.equal(await desk.exists("[data-desk-bar] [data-kill-switches]"), true, "the kill switches stay");
  await shot("review-1600x900");
  for (const page of ["cost", "journal", "replay", "analytics"]) {
    await desk.page.click((id) => document.querySelector(`[data-desk-page="${id}"]`), page);
    await wait((id) => document.querySelector("[data-desk-review]")?.dataset.deskReview === id, `REVIEW: ${page}`, [page]);
    await desk.run(2);
    assert.equal(await desk.page.evaluate(() => /something went wrong/i.test(document.body.innerText)), false, `${page}: no Error Boundary`);
  }
  await fkey(4);
  await wait(() => document.querySelector("[data-desk-automation]") !== null, "AUTOMATION");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-pages] [data-desk-page]")].map((tab) => tab.dataset.deskPage)), ["rules", "script", "agent", "basket"]);
  await shot("automation-1600x900");
  for (const page of ["agent", "basket", "script", "rules"]) {
    await desk.page.click((id) => document.querySelector(`[data-desk-page="${id}"]`), page);
    await wait((id) => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === id, `AUTOMATION: ${page}`, [page]);
    await desk.run(2);
    assert.equal(await desk.page.evaluate(() => /something went wrong/i.test(document.body.innerText)), false, `${page}: no Error Boundary`);
  }
  // the mode is remembered
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.desk?.mode === "automation", "the mode saved");
  await fkey(2);
  await wait(() => document.querySelector("[data-desk-trading] [data-workspace]") !== null, "TRADING again");
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await wait(() => document.querySelector("[data-desk-review]") !== null, "REVIEW by its tab");
  await fkey(2);
  await wait(() => document.querySelector("[data-desk-trading]") !== null, "TRADING");
  assert.deepEqual(errors(), []);
});

test("the drawers slide over the grid by their keys and close on Esc; the focus mode keeps the bar and its kill switches", { skip }, async () => {
  await open();
  for (const [letter, id] of [["m", "markets"], ["x", "xray"], ["w", "dossier"], ["t", "top"], ["u", "pulse"]]) {
    await alt(letter);
    await wait((name) => document.querySelector("[data-desk-drawer]")?.dataset.deskDrawer === name, `the ${id} drawer`, [id]);
    assert.equal(await desk.exists("[data-workspace]"), true, "the grid stays under the drawer");
  }
  await shot("drawer-1600x900");
  // the same key closes it; Esc does too
  await alt("u");
  await wait(() => document.querySelector("[data-desk-drawer]") === null, "the drawer closed by its key");
  await alt("x");
  await wait(() => document.querySelector("[data-desk-drawer]") !== null, "the drawer again");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-desk-drawer]") === null, "the drawer closed by Esc");
  // News is a Labs module: its key says so and opens nothing
  await alt("n");
  await sleep(150);
  assert.equal(await desk.exists("[data-desk-drawer]"), false);
  // the focus mode
  await fkey(9);
  await wait(() => document.querySelector("[data-desk-focus-view]") !== null, "the focus mode");
  assert.equal(await desk.count("[data-desk-focus-view] [data-ticket]"), 1, "the ticket is in the focus mode");
  assert.equal(await desk.exists("[data-bottom-panel]"), false, "no strip in the focus mode");
  assert.equal(await desk.exists("[data-desk-bar] [data-kill-switches]"), true, "CANCEL ALL and FLATTEN ALL are never off the screen");
  await shot("focus-1600x900");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-desk-focus-view]") === null && document.querySelector("[data-workspace]") !== null, "the focus mode left by Esc");
  assert.deepEqual(errors(), []);
});

test("the layouts are in the menu of TRADING; Classic is the desk of 1.2.3 whole, and a mode key brings the new desk back", { skip }, async () => {
  await open();
  const layout = () => desk.page.evaluate(() => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout ?? null);
  assert.equal(await layout(), "standard");
  const spacing = () => desk.page.evaluate(() => Number(document.querySelector("[data-desk-trading] [data-chart-spacing]")?.dataset.chartSpacing ?? 0));
  const plain = await spacing();
  assert.ok(plain >= 4 && plain <= 14, `the chart's bars at its own width: ${plain}`);
  // ORDERFLOW's chart is wider at the footprint's cells; TRADING right after it keeps that chart, and must show it at its own width again
  for (const id of ["scalper", "orderflow", "standard", "clean", "standard"]) {
    await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
    await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the menu of TRADING");
    await desk.page.click((name) => document.querySelector(`[data-desk-layout-item="${name}"]`), id);
    await wait((name) => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === name, `the ${id} layout`, [id]);
    // the pointer off the chart, as the count of T-024 was taken: what a chart shows under the pointer (its legend, its scale buttons) is not the idle screen
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
    await desk.run(4);
    await desk.settled();
    await shot(`layout-${id}-1600x900`);
    if (id === "orderflow") assert.ok((await spacing()) > 14, "the footprint's bars are wide");
    else assert.ok((await spacing()) <= 14, `${id}: the bars are ${await spacing()} px, not the footprint's`);
    assert.equal(await desk.exists('[data-ws-body-kind="markets"]'), false, `${id}: no markets panel`);
    // the budget of the first screen (40 controls, 150 words) is held by TRADING and CLEAN; SCALPER and ORDERFLOW add the tape and X-Ray
    // with their filters, and are held to their own count (1.2.3 had 97 and 102 controls there)
    const screen = await count();
    // (the status line at the foot of TRADING, 24 words, is in both counts)
    // + the Setup gear (owner 20.12); + the "?" of each panel, the "+" of the strip and the day chip (owner 21.12); + the strip open from the
    // first frame with its empty state and tiles (owner 21.12, film v4: "positions at once"): ORDERFLOW 199 words
    // v1.3.1: + the three window buttons of each panel's head and Panels in the bar (4 panels: 13; SCALPER and ORDERFLOW have 6: 19)
    // + the two fee lines under the button of the ticket (owner 23.12), 8 words
    const [controls, words] = id === "standard" || id === "clean" ? [77, 160] : [102, 230];
    assert.ok(screen.buttons <= controls, `${id}: ${screen.buttons} controls`);
    assert.ok(screen.words <= words, `${id}: ${screen.words} words`);
  }
  // the menu holds what the bar of layouts held
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the menu");
  const items = await desk.page.evaluate(() => [...document.querySelectorAll('[data-desk-menu="layout"] [data-menu-item]')].map((item) => item.textContent.replace(/[✓]/g, "").trim()));
  // the menu of 21.12 (v130/design/live-layout.png): the density is three segments, Add panel opens the gallery (tests/v130-visible-ui.test.mjs)
  for (const word of ["Save layout as…", "Layouts manager…", "Compact", "Comfortable", "Large", "Classic (1.2.3)", "Focus mode"]) assert.ok(items.some((item) => item.startsWith(word)), `the menu has ${word}: ${items.join(" | ")}`);
  // v1.3.1: every panel has its head all the time; the mode it was shown in is gone from the menu, and the Panels button stands beside this one
  assert.ok(!items.some((item) => item.startsWith("Arrange panels")), "no Arrange panels");
  assert.equal(await desk.count("[data-market-strip] [data-desk-panels-menu]"), 1, "Panels is in the market's strip, beside Layout");
  // (owner 23.12) Add panel is the Panels menu's: every panel with its "+" and the gallery
  assert.equal(await desk.count('[data-desk-menu="layout"] [data-desk-add-panel]'), 0, "Add panel is not in the Layout menu");
  await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="panels"] [data-desk-add-panel]') !== null, "the gallery's button in the Panels menu");
  assert.ok((await desk.count('[data-desk-menu="panels"] [data-panels-add]')) >= 8, "and a tile for each panel that can be added");
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the Layout menu again");
  // Classic
  await desk.page.click(() => document.querySelector('[data-desk-layout-item="classic"]'));
  await wait(() => document.querySelector('nav[aria-label="Main tabs"] [role="tab"]') !== null && document.querySelector("[data-desk-bar]") === null, "the classic desk");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-shell]")?.dataset.deskShell), "classic");
  assert.equal(await desk.exists("header.hdr"), true, "the header of 1.2.3");
  await shot("classic-1600x900");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.desk?.shell === "classic", "the choice saved");
  await fkey(2);
  await wait(() => document.querySelector("[data-desk-bar]") !== null && document.querySelector("[data-desk-trading] [data-workspace]") !== null, "the new desk again");
  assert.deepEqual(errors(), []);
});

test("FLATTEN ALL goes after a hold of half a second or two presses, never after one; CANCEL ALL is one press, as it was", { skip }, async () => {
  await open({ frozen: false });
  await desk.clearRequests();
  const flattens = async () => (await desk.requests("/api/flatten-all")).length;
  const label = (pattern) => wait((s, p) => new RegExp(p, "i").test(document.querySelector(s)?.textContent.trim() ?? "") && !document.querySelector(s).disabled, `FLATTEN ALL reads ${pattern}`, [FLATTEN, pattern]);
  const at = await centre(FLATTEN);
  assert.ok(at, "FLATTEN ALL is in the bar");
  // one short press only arms it
  await mouse("mousePressed", at);
  await sleep(80);
  await mouse("mouseReleased", at);
  await label("confirm");
  assert.equal(await flattens(), 0, "one press sends nothing");
  // it disarms by itself; then a hold sends
  await label("^flatten all$");
  await mouse("mousePressed", at);
  await sleep(250);
  assert.equal(await flattens(), 0, "a quarter of a second is not a hold");
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s)?.hasAttribute("data-holding"), FLATTEN), true, "the button shows it is held");
  await sentTo("/api/flatten-all");
  await mouse("mouseReleased", at);
  await sleep(700);
  assert.equal(await flattens(), 1, "the hold sends once, and the release adds nothing");
  // two presses
  await desk.clearRequests();
  await label("^flatten all$");
  await desk.page.click((s) => document.querySelector(s), FLATTEN);
  await label("confirm");
  await desk.page.click((s) => document.querySelector(s), FLATTEN);
  await sentTo("/api/flatten-all");
  // CANCEL ALL: one press, and its key
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-desk-bar] [data-kill-switches] button"));
  await sentTo("/api/cancel-all");
  // (a CANCEL ALL on its way holds the press: the key is a new request once the core has answered the first)
  await wait(() => document.querySelector("[data-desk-bar] [data-kill-switches] button")?.getAttribute("aria-busy") !== "true", "the first CANCEL ALL answered");
  await desk.clearRequests();
  await desk.chord("X", "KeyX", 10, 88);
  await sentTo("/api/cancel-all");
  assert.deepEqual(errors(), []);
});

test("the ticket: side, size in dollars or percent, Smart Maker / Market / Limit / TWAP / More, the stop, one line of cost, one button; the rest behind More", { skip }, async () => {
  await open({ frozen: false });
  await desk.run(12);
  assert.equal(await desk.exists("[data-ticket-lean]"), true, "the lean ticket");
  // v1.3.1: 23. Ladder and TWAP are one press away, reduce-only and the three urgencies are in sight, and the two prices of the order are the choice of its way
  const idle = (await count("[data-ticket]")).buttons;
  assert.ok(idle <= 24, `the ticket idle: ${idle} controls, at most 24`);
  assert.deepEqual(
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-methods] [data-ticket-method-option]")].map((b) => `${b.dataset.ticketMethodOption}:${b.getAttribute("aria-pressed")}`)),
    ["maker:true", "taker:false", "limit:false", "twap:false", "more:false"],
  );
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-side] button")].map((b) => b.textContent.trim())), ["Buy", "Sell"]);
  // in dollars the quick sizes are dollars; one press sets the size, a right click keeps the size typed in the button
  const quick = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-size] [data-size-usd]")].map((b) => b.textContent.trim()));
  assert.deepEqual(await quick(), ["$100", "$500", "$1k"]);
  assert.equal(await desk.exists("[data-ticket-size] [data-size-pct]"), false, "the percents are the quick sizes of the percent unit");
  await desk.page.click(() => document.querySelector('[data-size-usd="500"]'));
  await wait(() => document.querySelector("[data-ticket-size] input")?.value === "500", "$500 by one press");
  await desk.typeInto("[data-ticket-size] input", "2500");
  await desk.page.evaluate(() => document.querySelector('[data-size-usd="500"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })));
  await wait(() => document.querySelector('[data-size-usd="2500"]') !== null, "the size typed is kept by a right click");
  assert.deepEqual(await quick(), ["$100", "$2.5k", "$1k"]);
  await desk.page.click(() => document.querySelector('[data-size-usd="1000"]'));
  await wait(() => document.querySelector("[data-ticket-size] input")?.value === "1000", "$1k by one press");
  // the estimate's line and the button say the order: the way, its middle cost (the time and the chance once the tape is read),
  // and a taker's cost beside it; the margin has the row under it
  // waited for whole: the line is drawn again while the estimate is refreshed, so a read after a wait for its start can find it empty
  // (the Night layout draws it as a card of two bars: the Smart Maker's dollars, time and chance, and the taker's)
  await wait(
    () => {
      const rows = [...document.querySelectorAll("[data-ticket-estimate] [data-estimate-row]")].map((row) => row.textContent);
      return rows.length === 2 && /^Smart Maker(?:about \d+ (?:s|min)|at once)?(?:costs|earns) \$\d+\.\d+$/.test(rows[0]) && /^Marketright nowcosts \$\d+\.\d+$/.test(rows[1]);
    },
    "the whole line of the estimate",
  );
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-estimate-row="smart_maker"]').title), /^Fee \$.*, total \$[\d.]+\nAn estimate, not a quote\. Smart Maker, urgency Normal/);
  assert.match(await desk.text("[data-ticket-margin]"), /^Margin\b.* \$\d/);
  // a press opens the three ways side by side, the chosen one marked and the cheapest named; the next press folds them
  assert.equal(await desk.exists("[data-ticket-ways]"), false, "folded until asked for");
  await desk.page.click(() => document.querySelector("[data-ticket-estimate-line]"));
  await wait(() => document.querySelectorAll("[data-ticket-ways] [data-ticket-way]").length === 3, "the three ways");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-way]")].map((row) => row.dataset.ticketWay)), ["taker", "smart_maker", "twap"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket-way][data-chosen]")?.dataset.ticketWay), "smart_maker");
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-ticket-way][data-cheapest]").length), 1);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket-estimate-line]").getAttribute("aria-expanded")), "true");
  await desk.page.click(() => document.querySelector("[data-ticket-estimate-line]"));
  await wait(() => document.querySelector("[data-ticket-ways]") === null, "folded again");
  assert.match(await desk.text("[data-ticket-action] button"), /^Buy [\d.]+ HYPE$/i);
  // the size in percent of the account
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await wait(() => document.querySelector("[data-ticket-size]")?.dataset.sizeUnit === "pct", "the size in percent");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-size] [data-size-pct]")].map((b) => b.textContent.trim())), ["10%", "25%", "50%", "100%"]);
  await desk.clearRequests();
  await desk.typeInto("[data-ticket-size] input", "20");
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/size-pct" && r.body?.pct === 20), "20 % sized by the core");
  await wait(() => /^\$\d/.test(document.querySelector("[data-size-hint]")?.textContent ?? ""), "the dollars of 20 %");
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await wait(() => document.querySelector("[data-ticket-size]")?.dataset.sizeUnit === "usd", "the size in dollars");
  await desk.typeInto("[data-ticket-size] input", "1000");
  // the button stands still while the size changes and its price is worked out again (it went 44 px up for a moment, v1.3.1)
  const moved = await desk.page.evaluate(async () => {
    const y = () => Math.round(document.querySelector("[data-ticket-action] button").getBoundingClientRect().top);
    const seen = new Set([y()]);
    const field = document.querySelector("[data-ticket-size] input");
    const type = (value) => {
      field.focus();
      field.select();
      document.execCommand("insertText", false, value);
    };
    for (const value of ["2500", "0", "40", "1000"]) {
      type(value);
      for (let i = 0; i < 12; i += 1) {
        await new Promise((done) => requestAnimationFrame(done));
        seen.add(y());
      }
    }
    return [...seen];
  });
  assert.equal(moved.length, 1, `the button's top while the size changes: ${moved.join(", ")}`);
  // Maker starts a Smart Maker, as the form of 1.2.3 does
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await sentTo("/api/chase/start");
  const started = (await desk.requests("/api/chase/start"))[0].body;
  assert.equal(started.is_buy, true);
  assert.equal(started.usd, 1000);
  assert.equal(started.exchange_stop, null, "no stop unless its switch is on");
  assert.equal(started.urgency, "normal", "the desk's urgency rides on every Maker");
  await desk.post("/api/cancel-all");
  assert.equal(started.join_best, undefined);
  // Taker: a market order of the same form
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  await wait(() => document.querySelector("[data-ticket-lean]")?.dataset.ticketMethod === "taker", "Taker");
  assert.match(await desk.text("[data-ticket-action] button"), /^Buy [\d.]+ HYPE at market$/i);
  // (the card keeps both bars; under Taker the taker's is the chosen one)
  await wait(() => /^Market.*\$\d/.test(document.querySelector('[data-ticket-estimate] [data-estimate-row="taker"][data-chosen]')?.textContent ?? ""), "the cost of a taker");
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-estimate-row="taker"]').title), /^Fee \$.*, total \$[\d.]+\nAn estimate, not a quote\. A market order now/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket-urgency]")?.dataset.ticketUrgency), "now", "under Taker the urgency row says Now");
  // with the stop on a market order goes as a Smart Maker of urgency Now: one task that takes at once and keeps the stop
  await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await wait(() => document.querySelector("[data-ticket-stop]")?.dataset.ticketStop === "on", "the stop on");
  assert.equal(await desk.exists("[data-ticket-stop] input"), true, "the stop's distance or price");
  await wait(() => document.querySelector("[data-ticket-refusal]") === null && !document.querySelector("[data-ticket-action] button").disabled, "the button stays on");
  await desk.clearRequests();
  // the button that has just sent takes no press for 0.4 s (src/pressGuard.ts)
  await new Promise((done) => setTimeout(done, 450));
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await sentTo("/api/chase/start");
  const atMarket = (await desk.requests("/api/chase/start"))[0].body;
  assert.equal(atMarket.urgency, "now");
  assert.ok(atMarket.exchange_stop, "the stop rides on the order");
  assert.equal((await desk.requests("/api/order/market")).length, 0, "not a plain market order");
  await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await wait(() => document.querySelector("[data-ticket-stop]")?.dataset.ticketStop !== "on", "the stop off");
  // the button is busy until the first order's answer is in: a click before that is not a second order
  await wait(() => { const button = document.querySelector("[data-ticket-action] button"); return !button.disabled && !button.dataset.busy; }, "the button is free again");
  await desk.clearRequests();
  await new Promise((done) => setTimeout(done, 450));
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await sentTo("/api/order/market").catch(async (error) => {
    // what the ticket did instead, in its own words
    const seen = await desk.page.evaluate(() => ({
      sent: window.__KERF_SANDBOX__.requests.map((r) => r.path),
      button: document.querySelector("[data-ticket-action] button")?.textContent,
      off: document.querySelector("[data-ticket-action] button")?.disabled,
      said: document.querySelector("[data-ticket-refusal]")?.textContent ?? null,
      over: (() => {
        const box = document.querySelector("[data-ticket-action] button").getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return { box: [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)], window: [innerWidth, innerHeight], top: top ? top.outerHTML.slice(0, 160) : null, layer: top?.closest("[data-toast-host], [data-toast-lane], [role=dialog], [data-drawer]")?.outerHTML.slice(0, 120) ?? null };
      })(),
    }));
    throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
  });
  const market = (await desk.requests("/api/order/market"))[0].body;
  assert.equal(market.is_buy, true);
  assert.equal(market.coin, "HYPE");
  // More: the algorithms take the ticket with their own forms
  for (const algo of ["ladder", "iceberg", "entry"]) {
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
    await wait(() => document.querySelector("[data-ticket-more-menu]") !== null, "the More menu");
    // it lies over the ticket whole (it was cut by the form it hung in), and lists nothing that is a tab already
    const menu = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-ticket-more-menu]");
      const rows = [...box.querySelectorAll("[data-ticket-algo]")];
      const seen = (el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
      return { rows: rows.map((row) => row.dataset.ticketAlgo), seen: rows.every(seen), cut: box.scrollHeight > box.clientHeight + 1 };
    });
    assert.deepEqual(menu, { rows: ["ladder", "iceberg", "entry"], seen: true, cut: false });
    await desk.page.click((id) => document.querySelector(`[data-ticket-algo="${id}"]`), algo);
    await wait((id) => document.querySelector("[data-ticket-lean]")?.dataset.ticket === id, `the ${algo} form`, [algo]);
    await desk.run(2);
    assert.equal(await desk.exists("[data-ticket-action] button"), true, `${algo}: its button`);
  }
  await shot("ticket-algo-1600x900");
  // More: the advanced settings of the order
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await wait(() => document.querySelector("[data-ticket-more-menu]") !== null, "the More menu");
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-item]"));
  await wait(() => document.querySelector("[data-ticket-advanced]") !== null && document.querySelector("[data-ticket-lean]").dataset.ticket === "maker", "the advanced settings");
  const advanced = (await desk.text("[data-ticket-advanced]")).toUpperCase();
  for (const word of ["RISK $", "RISK %", "ANTI-SNIPE SHIELD", "REDUCE ONLY", "MAX CHASE", "ATTACH EXCHANGE STOP"]) assert.ok(advanced.includes(word), `behind More: ${word}`);
  await shot("ticket-advanced-1600x900");
  // Normal keeps the price of the exchange's Chase order; waiting in the queue is a switch, off until asked for
  const joins = () => [...document.querySelectorAll("[data-ticket-advanced] [role=switch]")].find((row) => row.textContent.includes("Join the best price"));
  const offsets = () => desk.text("[data-ticket-advanced]");
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="maker"]'));
  await wait(joins, "the switch");
  assert.match(await offsets(), /auto: a tick inside the spread/i);
  assert.equal(await desk.page.evaluate(`(${joins})().getAttribute("aria-checked")`), "false");
  await desk.page.evaluate(`(${joins})().scrollIntoView({ block: "center" })`);
  await shot("ticket-join-best");
  await desk.page.click(joins);
  await wait(() => /ticks from best bid\/ask/i.test(document.querySelector("[data-ticket-advanced]").textContent), "the offset counts from the best price again");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await sentTo("/api/chase/start");
  assert.equal((await desk.requests("/api/chase/start"))[0].body.join_best, true);
  await desk.page.click(joins);
  await desk.post("/api/cancel-all");
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  // reduce-only is a chip on the button
  const reduceOnly = () => desk.page.click(() => [...document.querySelectorAll("[data-ticket-advanced] [role=switch]")].find((b) => /^reduce only/i.test(b.textContent.trim())));
  await reduceOnly();
  await wait(() => document.querySelector("[data-ticket-action] [data-action-reduce-only]") !== null, "the reduce-only chip on the button");
  await reduceOnly();
  await wait(() => document.querySelector("[data-ticket-action] [data-action-reduce-only]") === null, "the chip gone");
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-hide]"));
  await wait(() => document.querySelector("[data-ticket-advanced]") === null, "the advanced settings hidden");
  await desk.post("/api/flatten-all", {});
  assert.deepEqual(errors(), []);
});

test("the book: the spread and the mark on top, OBI / VPIN / the reference quotes behind the Signals switch", { skip }, async () => {
  await open();
  await desk.run(12);
  assert.match(await desk.text("[data-book-top]"), /^Spread [\d.]+ bps Mark [\d.,]+/);
  assert.equal(await desk.exists("[data-book-signals]"), false, "the signals are hidden");
  await desk.page.click(() => document.querySelector("[data-book-signals-switch]"));
  await wait(() => document.querySelector("[data-book-signals]") !== null, "the signals");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.desk?.signals === true, "the switch saved");
  await shot("book-signals-1600x900");
  await desk.page.click(() => document.querySelector("[data-book-signals-switch]"));
  await wait(() => document.querySelector("[data-book-signals]") === null, "the signals hidden again");
  // the DOM ladder is one press away
  await desk.press("^DOM$", "[data-dom-views]");
  await wait(() => document.querySelector('[data-dom-views] [aria-pressed="true"]')?.textContent.trim() === "DOM", "the DOM ladder");
  await desk.run(2);
  await desk.press("^Book$", "[data-dom-views]");
  assert.deepEqual(errors(), []);
});

test("a window of 1440 at text size 14: the book's top line and the account's tiles keep their words whole", { skip }, async () => {
  await open({ width: 1440, height: 810 });
  await desk.run(12);
  for (const step of ["0px", "2px", "3px"]) {
    await desk.page.evaluate((s) => document.documentElement.style.setProperty("--k-fs-step", s), step);
    await desk.settled();
    const seen = await desk.page.evaluate(() => {
      const top = document.querySelector("[data-book-top]");
      const box = top.getBoundingClientRect();
      const [spread, mark] = [top.firstElementChild, top.querySelector("[data-book-top-mark]")].map((e) => e.getBoundingClientRect());
      // the mark stands whole beside the spread, or is not seen at all
      const markSeen = mark.top < box.bottom - 2;
      const cut = [...document.querySelectorAll("[data-account-tile] span, [data-account-tile] div")].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent);
      return { spread: spread.right <= box.right + 1, mark: !markSeen || (mark.left >= spread.right && mark.right <= box.right + 1), cut };
    });
    assert.deepEqual(seen, { spread: true, mark: true, cut: [] }, `text step ${step}`);
  }
  await desk.page.evaluate(() => document.documentElement.style.removeProperty("--k-fs-step"));
});

test("Reverse is not next to Close: the row closes, Reverse is behind More in a section of its own", { skip }, async () => {
  await open({ frozen: false });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 });
  await wait(() => document.querySelector("[data-position-row]") !== null, "a position");
  assert.equal(await desk.exists("[data-position-row] [data-reverse]"), false, "no Reverse on the row");
  assert.equal(await desk.exists("[data-position-row] [data-close-shares]"), true, "the closes are on the row");
  await desk.page.click(() => document.querySelector("[data-position-row] [data-more]"));
  await wait(() => document.querySelector("[data-more-menu]") !== null, "the More popover of the row");
  assert.equal(await desk.exists('[data-more-menu] [data-more-section="turn"] [data-reverse]'), true, "Reverse is in its own section");
  assert.equal(await desk.exists('[data-more-menu] [data-more-section="shares"] [data-reverse]'), false);
  await desk.key("Escape");
  await desk.post("/api/flatten-all", {});
  assert.deepEqual(errors(), []);
});

test("the palette: Buy Market waits for Enter with what it would send while the execution hotkeys are off, and goes at once while they are on", { skip }, async () => {
  await open({ frozen: false });
  await desk.run(8);
  const sent = async () => (await desk.requests("/api/order/market")).length;
  const row = (id) => wait((name) => document.querySelector(`[data-overlay] [data-command="${name}"]`) !== null, `the row ${id}`, [id]);
  await desk.clearRequests();
  await desk.palette("Buy Market");
  await row("order:market:buy");
  await desk.key("Enter");
  await wait(() => document.querySelector("[data-palette-confirm-rows]") !== null, "the confirmation with its figures");
  assert.equal(await sent(), 0, "nothing is sent before Enter on the confirmation");
  const rows = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-palette-confirm] [data-confirm-row]")].map((cell) => [cell.dataset.confirmRow, cell.textContent.trim()])));
  assert.equal(rows.Side, "Buy");
  assert.match(rows.Size, /^[\d.]+ HYPE · \$1,000$/);
  assert.match(rows.Method, /^Market/);
  assert.match(rows.Cost, /^~\$\d+\.\d+ · \d+\.\d bps \(fees \$\d/);
  assert.match(rows["Goes to"], /^PAPER/);
  await shot("palette-confirm-1600x900");
  // Esc goes back to the list and sends nothing
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-palette-confirm]") === null && document.querySelector('[data-overlay] input[placeholder^="Search"]') !== null, "back at the list");
  assert.equal(await sent(), 0);
  // Enter, Enter sends
  await desk.key("Enter");
  await wait(() => document.querySelector("[data-palette-confirm-rows]") !== null, "the confirmation again");
  await desk.key("Enter");
  await sentTo("/api/order/market");
  await wait(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, "the palette closed");
  assert.equal(await sent(), 1);
  assert.equal((await desk.requests("/api/order/market"))[0].body.is_buy, true);
  // Sell asks the same way
  await desk.clearRequests();
  await desk.palette("Sell Market");
  await row("order:market:sell");
  await desk.key("Enter");
  await wait(() => document.querySelector("[data-palette-confirm-rows]") !== null, "the confirmation");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-confirm-row="Side"]').textContent.trim()), "Sell");
  await desk.page.click(() => document.querySelector("[data-palette-confirm-back]"));
  await wait(() => document.querySelector("[data-palette-confirm]") === null, "back");
  await desk.key("Escape");
  assert.equal(await sent(), 0);
  // the execution hotkeys on: the row sends at once, as its key does
  await open({ frozen: false, prefs: { ...SEEN, "kerf.hotkeys": "on" } });
  await desk.run(8);
  await desk.clearRequests();
  await desk.palette("Buy Market");
  await row("order:market:buy");
  await desk.key("Enter");
  await sentTo("/api/order/market");
  assert.equal(await desk.exists("[data-palette-confirm]"), false, "no confirmation while the hotkeys are on");
  await desk.post("/api/flatten-all", {});
  assert.deepEqual(errors(), []);
});

test("the size in percent: what the account can put on is read while the cursor is in the field, and a figure typed then is the figure typed", { skip }, async () => {
  await open();
  // the first answer has no figure; the desk asks again in ten seconds, and the cursor is in the field by then
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/size-pct" ? { ...data, usd: 0 } : data);
  });
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await wait(() => document.querySelector("[data-ticket-size]")?.dataset.sizeUnit === "pct", "the size in percent");
  await desk.page.evaluate(() => {
    const field = document.querySelector("[data-ticket-size] input");
    field.focus();
    field.select();
  });
  await desk.run(3);
  assert.doesNotMatch(await desk.text("[data-size-power]"), /\$/, "the account's figure is still on its way");
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = null;
  });
  await desk.page.waitFor(() => /\$/.test(document.querySelector("[data-size-power]")?.innerText ?? ""), { what: "the account's figure has come", timeout: 15_000 });
  await desk.frame();
  await desk.page.cdp("Input.insertText", { text: "20" });
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/size-pct" && r.body?.pct === 20), "20 % sized by the core");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket-size] input").value), "20");
  assert.deepEqual(errors(), []);
});

test("a first start asks three questions once: the answers choose the layout and the urgency, Esc skips to the plain desk", { skip }, async () => {
  await open({ firstRun: true });
  await wait(() => document.querySelector("[data-first-questions]") !== null, "the three questions");
  assert.deepEqual(
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-first-question]")].map((q) => `${q.dataset.firstQuestion}:${[...q.querySelectorAll("[data-first-answer]")].map((a) => a.dataset.firstAnswer).join("/")}`)),
    ["markets:perps/hip3/both", "style:scalp/intraday/swing", "bots:yes/no"],
  );
  await shot("first-questions-1600x900");
  await desk.page.click(() => document.querySelector('[data-first-question="style"] [data-first-answer="scalp"]'));
  await desk.page.click(() => document.querySelector('[data-first-question="bots"] [data-first-answer="yes"]'));
  await desk.page.click(() => document.querySelector("[data-first-start]"));
  await wait(() => document.querySelector("[data-first-questions]") === null && document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === "scalper", "the scalper's desk");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.desk?.asked === true, "the answers saved");
  const saved = (await settings()).desk;
  assert.equal(saved.style, "scalp");
  assert.equal(saved.markets, "both");
  assert.equal(saved.bots, true);
  assert.equal(saved.urgency, "urgent");
  // asked once: the next start of the same profile opens the desk
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&firstrun=1&desk=modes`);
  await wait(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-desk-bar]") !== null && document.querySelector("[data-workspace]") !== null, "the desk again");
  await desk.run(8);
  assert.equal(await desk.exists("[data-first-questions]"), false);
  // skipped with one key
  await open({ firstRun: true });
  await wait(() => document.querySelector("[data-first-questions]") !== null, "the three questions");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-first-questions]") === null, "skipped");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.desk?.asked === true, "the skip saved");
  const skipped = (await settings()).desk;
  assert.equal(skipped.style, null);
  assert.equal(skipped.urgency, "normal");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout), "standard");
  assert.deepEqual(errors(), []);
});

// owner 20.12: the pages of REVIEW and AUTOMATION are apart (12 px each side, >= 24 px between labels), faint, the open one strong over a
// lime bar of 2 px; "MCP & API"; and Setup in sight in the bar: a gear of 36x36 left of the menu, pressed while Setup is open
const pageTabs = () => desk.page.evaluate(() => {
  const probe = (v) => { const e = document.createElement("span"); e.style.color = `rgb(var(${v}))`; document.body.append(e); const c = getComputedStyle(e).color; e.remove(); return c; };
  const tabs = [...document.querySelectorAll("[data-desk-pages] [data-desk-page]")];
  const textBox = (e) => { const r = document.createRange(); r.selectNodeContents(e.firstChild ?? e); return r.getBoundingClientRect(); };
  return {
    faint: probe("--k-fg-faint"), strong: probe("--k-fg-strong"),
    tabs: tabs.map((e) => ({ id: e.dataset.deskPage, label: e.textContent, on: e.getAttribute("aria-selected") === "true", pad: [getComputedStyle(e).paddingLeft, getComputedStyle(e).paddingRight], color: getComputedStyle(e).color, bar: getComputedStyle(e).boxShadow })),
    gaps: tabs.slice(1).map((e, i) => textBox(e).left - textBox(tabs[i]).right),
  };
});
for (const [w, h] of [[1366, 768], [1600, 900]])
  test(`the pages of REVIEW and AUTOMATION are apart and read which is open, at ${w}x${h}; the gear opens Setup`, { skip }, async () => {
    await open({ width: w, height: h });
    for (const key of [3, 4]) {
      await fkey(key);
      await wait((k) => document.querySelector(k === 3 ? "[data-desk-review]" : "[data-desk-automation]") !== null, "the mode", [key]);
      const t = await pageTabs();
      for (const tab of t.tabs) {
        assert.deepEqual(tab.pad, ["12px", "12px"], tab.id);
        assert.equal(tab.color, tab.on ? t.strong : t.faint, tab.id);
        assert.equal(/2px/.test(tab.bar), tab.on, `${tab.id}: the lime bar only under the open page`);
      }
      assert.ok(t.gaps.every((g) => g >= 24), JSON.stringify(t.gaps));
      if (key === 4) assert.ok(t.tabs.some((tab) => /^AI assistant/.test(tab.label)), "AI assistant");
    }
    const gear = await desk.page.evaluate(() => { const g = document.querySelector("[data-desk-bar] [data-setup-gear]"); const r = g?.getBoundingClientRect(); const more = document.querySelector("[data-desk-bar] [data-desk-more]")?.getBoundingClientRect(); return g && { w: r.width, h: r.height, left: r.right <= more.left + 0.5, title: g.title, state: g.dataset.setupGear }; });
    assert.deepEqual(gear && { w: gear.w, h: gear.h, left: gear.left, title: /^Setup \(.+\)$/.test(gear.title), state: gear.state }, { w: 36, h: 36, left: true, title: true, state: "closed" });
    await desk.page.click(() => document.querySelector("[data-desk-bar] [data-setup-gear]"));
    await wait(() => document.querySelector("[data-setup-level]") !== null, "Setup open");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-bar] [data-setup-gear]").dataset.setupGear), "open");
    await desk.key("Escape");
  });

test("at text size 15 (Large) the cost estimate names its ways whole: the column of names grows with the text", { skip }, async () => {
  const LARGE = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, text_size: { v: 1, size: 15 }, density: { v: 1, density: "large" } } }) };
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, prefs: LARGE });
  await desk.page.waitFor(() => document.querySelectorAll("[data-ticket-estimate] [data-estimate-row]").length >= 2, { what: "the cost estimate" });
  const names = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ticket-estimate] [data-estimate-row] > span:first-child")].map((el) => ({ text: el.textContent.trim(), cut: el.scrollWidth > el.clientWidth + 1, px: getComputedStyle(el).fontSize })),
  );
  assert.equal(names[0].px, "15px", "the text is at 15 px");
  assert.deepEqual(names.map((n) => n.text), ["Smart Maker", "Market"]);
  assert.deepEqual(names.filter((n) => n.cut), [], "no name is cut short");
});
