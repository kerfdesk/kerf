// Tilt & Revenge-Trade Guard in a real browser, on the desk's simulated core: its block in Setup (Risk & Execution) with the
// three-way mode and the limits, what Save sends and what asks first (Hard), the chip of the top bar that counts down by itself
// (red and TILT LOCK while a hard lock runs, amber and soft in soft mode, a size cap while only that holds), the order forms'
// submit buttons that say LOCKED and are off (and leave alone what only reduces), closing that is never held back, a refusal
// of the core toasted in its words, the settings that can be tightened and not loosened while a lock runs, and the palette's row;
// at 1920x1080, 1536x864 and 1280x720.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("tilt");
});

after(async () => {
  await desk?.stop();
});

const OFF = { mode: "off", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 };
const STREAK = { ...OFF, mode: "hard", max_consecutive_losses: 1, cooldown_min: 20 };
const CHIP = "[data-tilt-chip]";

/** the words of an element as the page wrote them (innerText follows the stylesheet's uppercase) */
const textOf = (selector) => desk.page.evaluate((s) => (document.querySelector(s)?.textContent ?? "").split(/\s+/).filter(Boolean).join(" "), selector);
// the words of the chip as the bar shows them: its full form, or the short one the last level of the bar's fit takes
const chip = () => desk.page.evaluate(() => { const el = document.querySelector("[data-tilt-chip]"); if (!el) return null; const visible = [...el.querySelectorAll("span")].find((x) => getComputedStyle(x).display !== "none"); return { kind: el.dataset.tiltChip, text: (visible?.textContent ?? "").trim(), cls: el.className, title: el.title }; });
const losingTrade = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().simulateLosingTrade());
const setup = (config) => desk.post("/api/tilt/config", config);
const refusal = (route, body) => desk.page.evaluate((r, b) => { try { window.__KERF_SANDBOX__.post(r, b); return null; } catch (e) { return e.message; } }, route, body);
const seconds = (text) => { const m = /(\d+):(\d\d)/.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };

async function openSetupRisk() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  // v1.2.1: the hour the day starts is under the card's Advanced fold, which Advanced opens at once
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-tilt-guard]")), { what: "the Tilt Guard block" });
  await desk.frame();
}
const closeSetup = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const choose = (id) => desk.page.click((i) => document.querySelector(`[data-tilt-choice="${i}"]`), id);
/** Save, once it can be pressed: it is off while the last save is on its way, though nothing else on the page says so */
const pressSave = async () => {
  await desk.page.waitFor(() => document.querySelector("[data-tilt-save]")?.disabled === false, { what: "Save to be on" });
  await desk.page.click(() => document.querySelector("[data-tilt-save]"));
};
const saveState = () => desk.page.evaluate(() => { const b = document.querySelector("[data-tilt-save]"); return { disabled: b.disabled, title: b.title }; });
const shown = () => desk.page.evaluate(() => document.querySelector("[data-tilt-guard] [data-error-line]")?.innerText.replace(/\s+/g, " ").trim() ?? "");
/** the field of a limit by its id, or of the three plain ones by the label's words */
const limitField = (id) => `[data-tilt-limit="${id}"] input[type="number"]`;
const switchOf = (id) => `[data-tilt-limit="${id}"] [role="switch"]`;

test("Setup, Risk & Execution: the block has Off, Soft and Hard with a line under each, the limits with their switches, and a live summary; Off is the start", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openSetupRisk();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup-control='tilt-guard']") !== null), true);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-tilt-mode]").dataset.tiltMode), "off");
    const choices = await desk.page.evaluate(() => [...document.querySelectorAll("[data-tilt-choice]")].map((b) => ({ id: b.dataset.tiltChoice, text: b.textContent.trim(), on: b.getAttribute("aria-pressed") === "true", line: b.parentElement.querySelector("p")?.textContent ?? "" })));
    assert.deepEqual(choices.map((c) => [c.id, c.text, c.on]), [["off", "Off", true], ["soft", "Soft", false], ["hard", "Hard", false]], at);
    assert.deepEqual(choices.map((c) => c.line), ["No limit is checked.", "Warns, and shows what a hard guard would do. Nothing is refused.", "Refuses new entries while a limit is reached. A lock cannot be lifted from the desk."]);
    // the six limits, each with its switch (off), the cooldown, the window and the hour
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-tilt-limit]")].map((el) => [el.dataset.tiltLimit, el.querySelector('[role="switch"]').getAttribute("aria-checked")])), [["usd", "false"], ["pct", "false"], ["streak", "false"], ["mult", "false"], ["trades", "false"], ["close", "false"]], at);
    assert.match(await textOf("[data-tilt-summary]"), /^Today [+-]?\$0\.00 \(no daily limit\) · 0 losses in a row · day ends in (\d+ h \d+ m|\d+ m|\d+ s)$/, at);
    assert.deepEqual(await saveState(), { disabled: true, title: "Nothing changed" }, `${at}: nothing to save yet`);
    // how it works, said plainly
    await desk.page.click(() => [...document.querySelectorAll("[data-tilt-guard] button")].find((b) => /How it works/i.test(b.textContent)));
    assert.match(await textOf("[data-tilt-help]"), /Daily Max Loss.*Max Consecutive Losses.*Revenge Size Multiplier Guard.*never refused.*off by default/);
    // the page holds: no side scroll, nothing cut, no console error
    await desk.probe(`${at} · Setup, Tilt Guard`, "[data-setup]");
    assert.equal(await desk.page.evaluate(() => { const b = document.querySelector("[data-setup-body]"); return b.scrollWidth - b.clientWidth; }), 0, `${at}: no sideways scroll`);
    await closeSetup();
  }
});

test("the form checks the ranges in the core's words; Save sends the settings; Hard asks once and says a hard lock cannot be lifted from the desk", { skip }, async () => {
  await desk.open();
  await openSetupRisk();
  await desk.clearRequests();
  // Soft, with the dollar limit on
  await choose("soft");
  assert.equal((await saveState()).disabled, false, "a change can be saved");
  // on without a limit: said as a warning, and one press fills in the usual ones
  assert.match(await textOf("[data-tilt-bare]"), /^No limit is on: the guard is on and checks nothing\./);
  await desk.page.click(() => document.querySelector("[data-tilt-preset]"));
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-tilt-limit]")].filter((el) => el.querySelector('[role="switch"]').getAttribute("aria-checked") === "true").map((el) => el.dataset.tiltLimit)), ["pct", "streak", "mult"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-tilt-bare]")), null);
  for (const id of ["pct", "streak", "mult"]) await desk.page.click((s) => document.querySelector(s), switchOf(id));
  await desk.page.click((s) => document.querySelector(s), switchOf("usd"));
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, limitField("usd")), "50", "it starts with a limit");
  await desk.typeInto(limitField("usd"), "0.5");
  assert.equal(await shown(), "the daily loss limit is between $1 and $10000000");
  assert.equal((await saveState()).disabled, true, "a value the core would refuse is not offered for saving");
  await desk.typeInto(limitField("usd"), "25");
  assert.equal(await shown(), "");
  await desk.page.click((s) => document.querySelector(s), switchOf("pct"));
  await desk.typeInto(limitField("pct"), "150");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-tilt-limit='pct']").innerText), /the daily loss limit in percent is between 0\.1 and 100/);
  await desk.typeInto(limitField("pct"), "2");
  await desk.page.click((s) => document.querySelector(s), switchOf("streak"));
  await desk.typeInto(limitField("streak"), "2.5");
  assert.equal(await shown(), "the losing streak limit is between 1 and 50 trades", "a count of trades is whole");
  await desk.typeInto(limitField("streak"), "3");
  await desk.typeInto('input[aria-label="Hour the trading day starts, UTC, 0 to 23"]', "24");
  assert.equal(await shown(), "the day starts at an hour between 0 and 23 (UTC)");
  await desk.typeInto('input[aria-label="Hour the trading day starts, UTC, 0 to 23"]', "2");
  await desk.page.click((s) => document.querySelector(s), switchOf("trades"));
  await desk.typeInto(limitField("trades"), "12");
  await desk.page.click((s) => document.querySelector(s), switchOf("close"));
  await desk.typeInto('[data-tilt-limit="close"] input[type="text"]', "25:00");
  assert.equal(await shown(), "the closing time is between 00:00 and 23:59 (UTC)");
  await desk.typeInto('[data-tilt-limit="close"] input[type="text"]', "21:30");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-tilt-guard]").innerText), /\d\d:\d\d local/, "the hour is also said in local time");
  assert.equal(await shown(), "");
  await pressSave();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/tilt/config"), { what: "the save" });
  const [saved] = await desk.requests("/api/tilt/config");
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual(saved.body, { mode: "soft", daily_max_loss_usd: 25, daily_max_loss_pct: 2, max_consecutive_losses: 3, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 2, max_trades_day: 12, close_at_utc_min: 1290, close_positions: true });
  await desk.page.waitFor(() => document.querySelector("[data-tilt-mode]").dataset.tiltMode === "soft", { what: "the mode in the block's header" });
  assert.match(await textOf("[data-tilt-summary]"), /^Today [+-]?\$0\.00 of -\$\d+\.\d\d limit · 0 losses in a row of 3 · day ends in /);
  assert.deepEqual(await saveState(), { disabled: true, title: "Nothing changed" });
  // Hard asks first: Cancel sends nothing
  await choose("hard");
  await desk.clearRequests();
  await pressSave();
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]:not([data-setup-panel])').length === 1, { what: "the confirmation" });
  const ask = await desk.page.evaluate(() => document.querySelector('[role="dialog"]:not([data-setup-panel])').innerText.replace(/\s+/g, " "));
  assert.match(ask, /^TURN ON A HARD TILT GUARD A hard lock cannot be lifted from the desk until it ends\./i);
  await desk.press("^Cancel$", '[role="dialog"]:not([data-setup-panel])');
  assert.deepEqual(await desk.requests("/api/tilt/config"), [], "nothing was sent");
  assert.equal((await desk.state()).tilt.mode, "soft");
  // Confirm sends it
  await pressSave();
  await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]:not([data-setup-panel])').length === 1, { what: "the confirmation again" });
  await desk.press("^Turn on Hard$", '[role="dialog"]:not([data-setup-panel])');
  await desk.page.waitFor(() => document.querySelector("[data-tilt-mode]")?.dataset.tiltMode === "hard", { what: "Hard" });
  assert.equal((await desk.requests("/api/tilt/config"))[0].body.mode, "hard");
  assert.equal((await desk.state()).tilt.mode, "hard");
  // from Hard to Hard again asks nothing; the guard's help is on the page
  await desk.typeInto(limitField("usd"), "30");
  await desk.clearRequests();
  await pressSave();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/tilt/config"), { what: "a save that asks nothing" });
  assert.equal(await desk.exists('[role="dialog"]:not([data-setup-panel])'), false);
  assert.deepEqual(desk.page.errors, []);
});

test("a hard lock: the chip of the top bar counts down by itself, every order form says LOCKED and is off, a reduce-only order is not held back, a close goes through, and the lock ends with its time", { skip }, async () => {
  await desk.open();
  // a position first: it is what the lock must never stand in the way of
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 400 });
  await desk.run(8);
  await setup(STREAK);
  assert.equal(await chip(), null, "no chip while nothing is locked");
  await losingTrade();
  await desk.run(4);
  const first = await chip();
  assert.equal(first.kind, "lock");
  assert.match(first.text, /^Tilt lock (19:5\d|20:00)$/);
  assert.match(first.cls, /text-ask/, "red while the guard enforces the lock");
  assert.match(first.title, /1 losing trade in a row/);
  assert.match(first.title, /Closing stays available/);
  // it counts down by itself: the simulated clock is held, the page's own clock moves it
  await desk.page.waitFor((s) => { const m = /(\d+):(\d\d)/.exec(document.querySelector("[data-tilt-chip]")?.textContent ?? ""); return m && Number(m[1]) * 60 + Number(m[2]) < s; }, { args: [seconds(first.text)], what: "the countdown to tick without a push", timeout: 8000 });
  // the Smart Maker form: Start is LOCKED with the reason, and off
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  const start = () => desk.page.evaluate(() => { const b = document.getElementById("maker-start"); return b ? { text: b.textContent.trim(), disabled: b.disabled, title: b.title } : null; });
  const locked = await start();
  assert.match(locked.text, /^Locked \d+:\d\d$/);
  assert.equal(locked.disabled, true);
  assert.match(locked.title, /^Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)\. Closing positions, reduce-only orders and FLATTEN ALL stay available$/);
  // a reduce-only Smart Maker only takes exposure off: its button is not locked
  await desk.press("Advanced execution", "main");
  await desk.page.evaluate(() => [...document.querySelectorAll("main [role=switch]")].find((b) => /^Reduce only/.test(b.textContent.trim())).click());
  await desk.frame();
  const reduce = await start();
  assert.match(reduce.text, /^(Buy|Sell) .* · Smart Maker$/);
  assert.equal(reduce.disabled, false, "a reduce-only order is never refused");
  await desk.page.evaluate(() => [...document.querySelectorAll("main [role=switch]")].find((b) => /^Reduce only/.test(b.textContent.trim())).click());
  await desk.frame();
  assert.match((await start()).text, /^Locked/, "off again: locked");
  // the other forms
  for (const form of ["^Scaled", "^Passive TWAP", "^Breakout", "^Iceberg"]) {
    await desk.press(form, "main");
    await desk.frame();
    const button = await desk.page.evaluate(() => { const b = document.querySelector("[data-ticket-foot] [data-ticket-action] button"); return b ? { text: b.textContent.trim(), disabled: b.disabled, title: b.title } : null; });
    assert.ok(button, `${form}: a submit button`);
    assert.match(button.text, /^Locked \d+:\d\d$/, form);
    assert.equal(button.disabled, true, form);
    assert.match(button.title, /^Tilt Guard: new entries are locked for/, form);
  }
  // the positions table: nothing is disabled there by the guard, and a close goes through
  await desk.bottomTab("^Positions");
  const row = await desk.page.evaluate(() => {
    const panel = [...document.querySelectorAll("section.panel")].find((s) => s.querySelector('[role="tablist"]') && /execution log/i.test(s.innerText));
    const tr = [...panel.querySelectorAll("tbody tr")].find((r) => r.querySelector("td")?.innerText.trim().startsWith("ETH"));
    return [...tr.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, share: b.dataset.closeShare ?? null }));
  });
  assert.ok(row.length >= 6, `the row's buttons: ${row.map((b) => b.text).join(" | ")}`);
  assert.deepEqual(row.filter((b) => b.disabled).map((b) => b.text), [], "nothing in the row is disabled by the guard");
  // and nothing in its More popover (v1.2.3: the other shares, Chase Exit, Reverse)
  await desk.page.click(() => document.querySelector('section.panel tbody [data-more="ETH"]'));
  await desk.page.waitFor(() => document.querySelector('[data-more-menu="ETH"]') !== null, { what: "the popover" });
  const folded = await desk.page.evaluate(() => [...document.querySelectorAll('[data-more-menu="ETH"] button')].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled })));
  assert.ok(folded.length >= 6, `the popover's buttons: ${folded.map((b) => b.text).join(" | ")}`);
  assert.deepEqual(folded.filter((b) => b.disabled && !/^(25|75)%$/.test(b.text)).map((b) => b.text), [], "nothing in the popover is disabled by the guard (a share under $10 is off with its own reason)");
  await desk.page.click(() => document.querySelector('section.panel tbody [data-more="ETH"]'));
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-close-share="0.5"]'));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "the close" });
  const [close] = await desk.requests("/api/positions/close");
  assert.equal(close.ok, true, close.error);
  assert.deepEqual(close.body, { coin: "ETH", fraction: 0.5, maker: false });
  // the lock ends with its time: the chip goes, the forms are open again
  for (let i = 0; i < 50; i += 1) await desk.run(200);
  await desk.page.waitFor(() => !document.querySelector("[data-tilt-chip]"), { what: "the chip to go with the lock" });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Smart Maker$", "main");
  assert.match((await start()).text, /^(Buy|Sell) .* · Smart Maker$/);
  assert.equal((await start()).disabled, false);
  assert.deepEqual(desk.page.errors, []);
});

test("a refusal that comes back from the core anyway is toasted in the core's words", { skip }, async () => {
  await desk.open();
  await setup(STREAK);
  await losingTrade();
  await desk.run(4);
  // the page does not hear about the lock: its button is on, the core is the one that refuses
  await desk.page.evaluate(() => { window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, tilt: null } : m); });
  await desk.run(4);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  assert.equal(await chip(), null, "the page knows nothing of the lock");
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.page.waitFor(() => [...document.querySelectorAll('[data-error-line], [role="status"] .toast-in')].some((e) => /^Tilt Guard: new entries are locked for/.test(e.innerText.trim()) || /Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)/.test(e.innerText)), { what: "the core's refusal" });
  assert.match(await desk.page.evaluate(() => document.querySelector("main [data-error-line]").innerText.replace(/\s+/g, " ")), /Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)\. Closing positions, reduce-only orders and Flatten all stay available/);
  assert.deepEqual(await desk.requests("/api/chase/start").then((r) => r.map((x) => x.ok)), [false]);
  await desk.page.evaluate(() => { window.__KERF_SANDBOX__.mangle = null; });
});

test("while a hard lock runs the settings can be tightened and not loosened: the form says so in the core's words before Save, and the core says the same", { skip }, async () => {
  await desk.open();
  await setup(STREAK);
  await losingTrade();
  await desk.run(4);
  await openSetupRisk();
  assert.match(await textOf("[data-tilt-countdown]"), /^Locked (19:5\d|20:00)$/);
  assert.match(await textOf("[data-tilt-lock]"), /A hard lock cannot be lifted from the desk: the settings can only be tightened until it ends\./);
  // Soft is a loosening of the mode
  await choose("soft");
  assert.match(await shown(), /^Tilt Guard is locked for \d+:\d\d more: the mode can be tightened, not loosened, until the lock ends$/);
  const blocked = await saveState();
  assert.equal(blocked.disabled, true);
  assert.match(blocked.title, /^Tilt Guard is locked for \d+:\d\d more: the mode can be tightened/);
  await choose("hard");
  assert.equal(await shown(), "");
  // a shorter cooldown too; a longer one is tightening
  await desk.typeInto('input[aria-label="Cooldown after a losing streak, minutes"]', "5");
  assert.match(await shown(), /: the cooldown can be tightened, not loosened, until the lock ends$/);
  assert.equal((await saveState()).disabled, true);
  await desk.typeInto('input[aria-label="Cooldown after a losing streak, minutes"]', "60");
  assert.equal(await shown(), "");
  assert.equal((await saveState()).disabled, false);
  await desk.clearRequests();
  await pressSave();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/tilt/config"), { what: "the tighter save" });
  assert.equal((await desk.requests("/api/tilt/config"))[0].ok, true);
  assert.equal((await desk.state()).tilt.config.cooldown_min, 60);
  // the core says it too, whoever asks
  assert.match(await refusal("/api/tilt/config", { ...STREAK, cooldown_min: 5 }), /^Tilt Guard is locked for \d+:\d\d more: the cooldown can be tightened, not loosened, until the lock ends$/);
  assert.match(await refusal("/api/tilt/config", { ...STREAK, mode: "off" }), /: the mode can be tightened, not loosened, until the lock ends$/);
  await closeSetup();
});

test("soft mode: an amber chip with (soft) and the countdown, and nothing is blocked; a size cap while only the size limit holds", { skip }, async () => {
  await desk.open();
  await setup({ ...STREAK, mode: "soft" });
  await losingTrade();
  await desk.run(4);
  const soft = await chip();
  assert.equal(soft.kind, "soft");
  assert.match(soft.text, /^TILT \(soft\) (19:5\d|20:00)$/);
  assert.match(soft.cls, /text-amber/);
  assert.match(soft.title, /Nothing is refused in soft mode/);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  assert.match(await textOf("#maker-start"), /^(Buy|Sell) .* · Smart Maker$/);
  assert.equal(await desk.page.evaluate(() => document.getElementById("maker-start").disabled), false);
  await desk.clearRequests();
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the order" });
  assert.equal((await desk.requests("/api/chase/start"))[0].ok, true, "soft mode refuses nothing");
  // the size limit: no lock, so no chip; the most an entry may be is a part of the head-room in the bar, amber, with how long it holds in its tooltip
  await desk.open();
  await setup({ ...OFF, mode: "hard", revenge_multiplier: 2, revenge_window_min: 30 });
  await losingTrade();
  await desk.run(4);
  assert.equal(await chip(), null, "a size limit is no lock: no chip");
  const cap = await desk.page.evaluate(() => { const el = document.querySelector("[data-tilt-room]"); return el ? { tone: el.dataset.tiltRoom, text: el.textContent.replace(/\s+/g, " ").trim(), title: el.title, cls: el.className } : null; });
  assert.ok(cap, "the head-room of the bar carries it");
  assert.equal(cap.tone, "amber");
  assert.match(cap.text, /Cap \$\d[\d,]*/);
  assert.match(cap.title, /Size limit: after the losing \$\d+(\.\d\d)? trade on \w+ an entry may be at most \$\d[\d,.]* for (29:5\d|30:00) more\. Smaller entries pass\./);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  assert.match(await textOf("#maker-start"), /^(Buy|Sell) .* · Smart Maker$/, "a size limit is no lock: the button is on");
  assert.deepEqual(desk.page.errors, []);
});

test("the chip at three sizes: it sits next to the mode chip, is read whole, and the top bar still fits", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await setup(STREAK);
    await losingTrade();
    await desk.run(4);
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-tilt-chip]")), { what: `${at}: the chip` });
    const facts = await desk.page.evaluate(() => {
      const bar = document.querySelector("header.hdr");
      const el = document.querySelector("[data-tilt-chip]");
      const mode = document.querySelector("[data-mode-chip]");
      const shownText = [...el.querySelectorAll("span")].find((s) => getComputedStyle(s).display !== "none")?.textContent ?? "";
      const box = el.getBoundingClientRect();
      const barBox = bar.getBoundingClientRect();
      return { text: shownText, mode: mode?.textContent.trim(), fit: Number(bar.dataset.fit), cut: el.scrollWidth > el.clientWidth + 1, inside: box.left >= barBox.left && box.right <= barBox.right, afterMode: box.left >= mode.getBoundingClientRect().right - 1, width: box.width };
    });
    assert.match(facts.text, /^(Tilt lock|Lock) (19:5\d|20:00)$/, at);
    assert.ok(/^(Paper|Live)/.test(facts.mode), `${at}: the mode chip is whole: ${facts.mode}`);
    assert.equal(facts.cut, false, `${at}: the chip is not cut`);
    assert.equal(facts.inside, true, `${at}: inside the bar`);
    assert.equal(facts.afterMode, true, `${at}: after the mode chip`);
    await desk.probe(`${at} · the bar with the lock chip`);
  }
});

test("the palette has a row: Tilt Guard settings opens Setup on the block", { skip }, async () => {
  await desk.open();
  await desk.palette("tilt guard");
  const rows = await desk.paletteRows();
  const row = rows.find((r) => r.id === "tilt-guard");
  assert.ok(row, `the row: ${rows.map((r) => r.text).join(" | ")}`);
  assert.match(row.text, /Tilt Guard settings/);
  await desk.page.click(() => document.querySelector('[data-overlay] [data-command="tilt-guard"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-tilt-guard]")), { what: "Setup on the block" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-tab-button][aria-selected="true"]').dataset.setupTabButton), "risk");
  assert.deepEqual(desk.page.errors, []);
});

test("the DOM's 1-click says LOCKED while a hard lock runs and sends nothing; closing needs no unlock", { skip }, async () => {
  await desk.open();
  await setup(STREAK);
  await desk.post("/api/oneclick/arm", { on: true });
  await losingTrade();
  await desk.run(4);
  await desk.page.waitFor(() => /LOCKED \d+:\d\d · exits open/i.test(document.querySelector("[data-card-note]")?.textContent ?? ""), { what: "the card's note" });
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-card-note]").title), /^Tilt Guard: new entries are locked for/);
  await sleep(10);
  assert.deepEqual(await desk.requests("/api/oneclick/order"), []);
  assert.deepEqual(desk.page.errors, []);
});
