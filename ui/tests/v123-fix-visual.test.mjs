// v1.2.3, the UI audit's rows 8, 9, 11, 12 and 14 in a real browser, on the simulated core.
//
//   8   the sandbox says it is a sandbox ONCE per screen: the bar's chip. The strip under the bar, the line under the order button (and in the
//       Basket tab), the SIMULATED label of Perp Pulse and of Analytics are gone in the sandbox; a pop-out of the sandbox has no bar, so it carries
//       the same small chip in its own header. A desk that is not the sandbox keeps its PAPER strip, its PAPER line and the two labels.
//   9   the STALE DATA words (the pill, the reason, "New entries are paused ...") stand on a solid surface, so no digit of the ladder shows through
//       them, and the Scalper says it once: the DOM carries the words, the tape beside it only dims its numbers (a tape on its own still says it).
//   11  Setup > Risk & Execution (the unit labels inside the fields, the hints, the labels of the Toxicity Guard) and the rule editor's hourly cap:
//       the dimming of a field that does not apply sits on the input, not on its label, its hint and its unit; 4.5:1 everywhere.
//   12  the numbers that matter: realized P&L (both signs, also +-$9,999,999.99), the imbalance figures over the bar, the volume figures of the DOM
//       ladder over their bars, the red price of a large print on the tape, the Analytics calendar's day figures; 4.5:1.
//   14  the count next to each market class and the descriptions in the hotkeys window; 4.5:1.
//
// The contrast is measured the way the UI audit measures it (tests/v123-audit-lib.mjs probeAll: what is painted under the middle of the text, siblings
// included). At 1366x768 and 1920x1080; every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium
// or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { probeAll } from "./v123-audit-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-fix-visual");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** A workspace of the cockpit switch, and the desk running in it. */
async function workspace(name) {
  await desk.press(`^${name}$`, "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: `the ${name} workspace` });
  await desk.run(12);
  for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i += 1) await desk.press("^Got it$", "body");
}

/**
 * The places of the page that say "sandbox" or "simulated", the way the audit counts them (tests/v123-audit-lib.mjs): one place per box that holds the
 * words, a box inside another is the same place, a row of a list is no notice. Only what is on screen counts.
 */
const sandboxPlaces = (scope = null) =>
  desk.page.evaluate((scope) => {
    const places = [];
    const walker = document.createTreeWalker((scope && document.querySelector(scope)) || document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!/\b(sandbox|simulated)\b/i.test(node.nodeValue)) continue;
      const el = node.parentElement;
      if (!el || el.closest("script, style, template") || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (el.closest("tr, li, [role=row], [data-book-row], [data-ladder-row], [role=menuitem]")) continue;
      const owner = el.closest("[data-mode-banner], [data-mode-notice], [data-sandbox-chip], button, [role=status], p, div") || el;
      if (!places.some((p) => p.contains(owner) || owner.contains(p))) places.push(owner);
    }
    return places.map((p) => ({ text: p.innerText.replace(/\s+/g, " ").trim().slice(0, 60), status: p.closest("[data-sandbox-status]") !== null || p.querySelector("[data-sandbox-status]") !== null, chip: p.matches("[data-sandbox-chip]") }));
  }, scope);

// ---------------------------------------------------------------- row 8: the sandbox says it once

for (const [width, height] of [
  [1366, 768],
  [1920, 1080],
]) {
  const at = `${width}x${height}`;

  test(`${at}: the sandbox says it is one in the bar's chip only: not in a strip, not under the order button, not in the Basket, Perp Pulse or Analytics`, { skip }, async () => {
    await desk.open({ width, height, prefs: { "kerf.perpPulse": "open" } });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.run(6);
    const classic = await sandboxPlaces();
    assert.equal(classic.length, 1, `${at} classic page: one place says sandbox or simulated, got ${JSON.stringify(classic.map((p) => p.text))}`);
    assert.equal(classic[0].status, true, "and it is the bar's chip");
    assert.match(classic[0].text, /^Sandbox/);
    assert.equal(await desk.exists("[data-mode-banner]"), false, "no strip under the bar");
    assert.equal(await desk.exists("[data-exec-note]"), false, "no line under the order button");
    assert.equal(await desk.exists("[data-pulse-simulated]"), false, "no label on Perp Pulse");
    // the order button still has its place and its words
    assert.match(await desk.text("[data-ticket-foot], .ticket-action, main"), /Buy/);

    await desk.bottomTab("^Basket");
    await desk.run(2);
    assert.equal((await sandboxPlaces()).length, 1, `${at} Basket tab: still the bar's chip only`);
    assert.equal(await desk.exists("[data-bottom-panel] [data-exec-note]"), false, "no sentence in the Basket");
    await desk.bottomTab("^Analytics");
    await desk.page.waitFor(() => document.querySelector("[data-analytics-toolbar]") !== null, { what: "the Analytics toolbar" });
    // where a real desk names its network, the line of Analytics names the made-up market: once, and the bar's chip is the other place
    const analytics = await sandboxPlaces();
    assert.equal(analytics.length, 2, `${at} Analytics tab: the bar's chip and its own line, got ${JSON.stringify(analytics.map((p) => p.text))}`);
    assert.equal(analytics.filter((p) => p.status).length, 1, "one of them is the chip");
    assert.equal(await desk.exists("[data-analytics-toolbar] [data-simulated]"), false, "no Paper · simulated label on Analytics in the sandbox");
    await shot(`${at}-sandbox-classic`);
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("1366x768: the same on every workspace: the bar's chip, and nothing else that repeats it (X-Ray marks its made-up accounts, which the chip does not say)", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  for (const name of ["Clean", "Scalper", "Orderflow"]) {
    await workspace(name);
    const places = await sandboxPlaces();
    assert.ok(places.length >= 1 && places.length <= 2, `${name}: at most two places, got ${JSON.stringify(places.map((p) => p.text))}`);
    assert.equal(places.filter((p) => p.status).length, 1, `${name}: the bar's chip is one of them`);
    for (const place of places.filter((p) => !p.status)) assert.match(place.text, /^Simulated$/i, `${name}: the other one is X-Ray's mark on its made-up accounts`);
    assert.equal(await desk.exists("[data-mode-banner]"), false, `${name}: no strip`);
    assert.equal(await desk.exists("[data-exec-note]"), false, `${name}: no line under the order button`);
    await shot(`1366x768-sandbox-${name.toLowerCase()}`);
  }
  assert.deepEqual(errors(), [], "no console error");
});

// v1.2.3 audit: Setup of the sandbox said it in five to ten places on one tab (its title, the network, the wallet's lines, the MCP panel's notes, the config
// path ...). Counted inside Setup the way the audit counts it, at most two on any tab, at Basic and Advanced, every Details open: the title and one more.
test("1366x768: Setup of the sandbox says sandbox or simulated in at most two places on every tab, Basic and Advanced, details open", { skip }, async () => {
  await desk.open({ width: 1366, height: 768, labs: true });
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  const crowd = [];
  for (const level of ["basic", "advanced"]) {
    await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), level);
    await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [level], what: `${level} level`, timeout: 8000 });
    for (const tab of SETUP_TABS) {
      await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab.id);
      await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [tab.id], what: `the ${tab.id} tab`, timeout: 8000 });
      await desk.run(2);
      if (level === "advanced") await desk.openDetails();
      const places = await sandboxPlaces("[data-setup]");
      if (places.length > 2) crowd.push(`${tab.id} at ${level}: ${places.length}: ${JSON.stringify(places.map((p) => p.text))}`);
    }
  }
  assert.deepEqual(crowd, [], "no tab of Setup says it more than twice");
  assert.deepEqual(errors(), [], "no console error");
});

// v1.2.3 audit: with an account's dossier open over the X-Ray list the screen said it three times (the bar's chip, the dossier's "simulated account" band and
// the status line's mark): the status line leaves its mark to the band while the dossier is up.
test("1920x1080: X-Ray's status line marks the made-up accounts, and leaves it to the dossier's own band while a dossier is open: two places at most", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.press("^X-Ray$", "aside[data-left-column]");
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 3, { what: "the X-Ray tape" });
  assert.equal(await desk.exists("[data-xray-simulated]"), true, "the status line carries its mark");
  assert.equal(await desk.exists("[data-dossier]"), false);
  await desk.page.click(() => document.querySelector("[data-xray-row]"));
  await desk.page.waitFor(() => document.querySelector("[data-dossier]") !== null, { what: "the dossier" });
  await desk.run(8);
  assert.equal(await desk.exists("[data-xray-simulated]"), false, "the mark of the status line yields to the dossier's band");
  assert.match(await desk.text("[data-dossier-simulated]"), /^simulated account$/i, "the dossier says it itself");
  const places = await sandboxPlaces();
  assert.ok(places.length <= 2, `the bar's chip and the band: ${JSON.stringify(places.map((p) => p.text))}`);
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-dossier]") === null, { what: "the dossier to close" });
  assert.equal(await desk.exists("[data-xray-simulated]"), true, "the mark is back when the dossier closes");
  assert.deepEqual(errors(), [], "no console error");
});

test("a pop-out of the sandbox has no bar: it carries the one chip in its own header, and no strip", { skip }, async () => {
  const ready = () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null;
  for (const panel of ["positions", "dom", "chart"]) {
    await desk.open({ width: 1280, height: 720, labs: true, query: `&pop=${panel}${panel === "chart" || panel === "dom" ? "&coin=ETH" : ""}`, ready });
    const places = await sandboxPlaces();
    assert.equal(places.length, 1, `${panel}: one place, got ${JSON.stringify(places.map((p) => p.text))}`);
    assert.equal(places[0].chip, true, `${panel}: it is the chip of the pop-out`);
    assert.equal(places[0].text.toUpperCase(), "SANDBOX");
    assert.equal(await desk.exists("[data-pop-header] [data-sandbox-chip]"), true, `${panel}: in the header`);
    assert.equal(await desk.exists("[data-mode-banner]"), false, `${panel}: no strip`);
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-sandbox-chip]").title), /^Sandbox: the market, the order book, the fills and the feed are simulated/);
    await shot(`sandbox-pop-${panel}`);
  }
  assert.deepEqual(errors(), [], "no console error");
});

test("a desk that is not the sandbox keeps its marks: the PAPER strip, the PAPER line, the Analytics and Perp Pulse labels, and in a pop-out the strip", { skip }, async () => {
  await desk.open({ width: 1366, height: 768, prefs: { "kerf.perpPulse": "open" } });
  await desk.asRealDesk();
  // before the session's first order the Smart Maker's line says what pressing the button does (v123-first-run.test.mjs); with one in the log it is the PAPER note
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
  await desk.run(4);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(6);
  assert.equal(await desk.exists("[data-sandbox-status]"), false, "the sandbox's chip is gone");
  assert.match(await desk.text("[data-mode-banner=paper]"), /^Paper on mainnet market data - simulated fills, nothing is sent to the exchange$/);
  assert.equal(await desk.text("main [data-exec-note]"), "Paper: fills on real market data");
  // the pulse the sandbox core streams says its venues are simulated: on a desk that is not the sandbox the card keeps saying it
  await desk.page.waitFor(() => document.querySelector("[data-pulse-simulated]") !== null, { what: "the Perp Pulse label" });
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-pulse-simulated]").title), /every number of Binance, Bybit, OKX and Coinbase here is simulated/);
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-toolbar] [data-simulated]") !== null, { what: "the Analytics label" });
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-analytics-toolbar] [data-simulated]").title), /simulated on real market data/);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-analytics-toolbar]").innerText.replace(/\s+/g, " ")), /Paper · simulated/i);

  const ready = () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null;
  await desk.open({ width: 1280, height: 720, labs: true, query: "&pop=positions", ready });
  await desk.asRealDesk();
  assert.equal(await desk.exists("[data-sandbox-chip]"), false, "no sandbox chip in the pop-out of a real desk");
  assert.match(await desk.text("[data-mode-banner=paper]"), /^Paper on mainnet market data/);
  assert.deepEqual(errors(), [], "no console error");
});

// ---------------------------------------------------------------- row 9: the stale notes have a backing

/** The mangle the audit's stale scene uses: the engine says the selected market's data is 42 s old. */
const goStale = async () => {
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (m) => (m.t === "state" ? { ...m, feed: { ...m.feed, connected: true, silent_ms: 42000 }, stale: { [m.selected.coin]: "no data for 42 s" } } : m);
  });
  await desk.run(6);
};
const goLive = () =>
  desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });

/**
 * Every line of the stale words on screen (the pill, the reason, the sentence) with whether a solid surface stands behind it: the nearest box between the
 * words and the veil whose background is fully opaque. A translucent one lets the digits of the ladder show through the letters.
 */
const staleWords = () =>
  desk.page.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue.trim();
      if (!/^(stale data|no data for 42 s|new entries are paused)/i.test(text)) continue;
      const el = node.parentElement;
      const veil = el.closest(".stale-veil");
      if (!veil || !el.checkVisibility()) continue;
      let solid = false;
      for (let box = el; box && box !== veil; box = box.parentElement) {
        const m = getComputedStyle(box).backgroundColor.match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const parts = m[1].split(/[ ,/]+/).filter(Boolean);
        if (parts.length < 4 || Number(parts[3]) >= 0.999) {
          solid = true;
          break;
        }
      }
      const r = el.getBoundingClientRect();
      out.push({ text: text.slice(0, 40), solid, w: Math.round(r.width), inVeil: veil.getBoundingClientRect().width >= r.width });
    }
    return out;
  });

for (const [width, height] of [
  [1366, 768],
  [1280, 720],
]) {
  const at = `${width}x${height}`;

  test(`${at}: the stale words of the book and of the DOM ladder stand on a solid surface; the tape beside the DOM says nothing again, a tape on its own still does`, { skip }, async () => {
    // the classic page: the book in the left column
    await desk.open({ width, height });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await goStale();
    await desk.page.waitFor(() => document.querySelector(".stale-veil") !== null, { what: "the veil over the stale book" });
    let words = await staleWords();
    assert.deepEqual(words.map((w) => w.text.toLowerCase().slice(0, 9)), ["stale dat", "no data f", "new entri"], `${at} book: the three lines, once`);
    for (const word of words) assert.equal(word.solid, true, `${at} book: "${word.text}" has a solid backing`);

    // the narrow window's left column on its TAPE tab: no DOM beside it, so the tape says it
    await desk.press("^TAPE$", "[data-left-column], main");
    await desk.page.waitFor(() => document.querySelector('[data-dom-extra="tape"], [data-tape-cols]') !== null, { what: "the tape" });
    words = await staleWords();
    assert.deepEqual(words.map((w) => w.text.toLowerCase().slice(0, 9)), ["stale dat", "no data f", "new entri"], `${at} tape alone: says it`);
    for (const word of words) assert.equal(word.solid, true, `${at} tape alone: "${word.text}" has a solid backing`);
    await goLive();

    // the Scalper: the DOM ladder carries the words, the tape under it only dims
    await desk.open({ width, height });
    await workspace("Scalper");
    await goStale();
    await desk.page.waitFor(() => document.querySelectorAll(".stale-veil").length >= 2, { what: "the veils of the ladder and of the tape" });
    words = await staleWords();
    assert.deepEqual(words.map((w) => w.text.toLowerCase().slice(0, 9)), ["stale dat", "no data f", "new entri"], `${at} Scalper: the words are on screen once, got ${JSON.stringify(words.map((w) => w.text))}`);
    for (const word of words) assert.equal(word.solid, true, `${at} Scalper: "${word.text}" has a solid backing`);
    const veils = await desk.page.evaluate(() => [...document.querySelectorAll(".stale-veil")].map((v) => ({ where: v.closest("[data-dom-ladder], [data-dom-extra], [data-book-signals]") ? (v.closest("[data-dom-extra]") ? "tape" : "dom") : "?", words: v.querySelector("[data-stale-note]") !== null })));
    assert.ok(veils.some((v) => v.where === "dom" && v.words), `${at} Scalper: the DOM's veil has the words`);
    assert.ok(veils.some((v) => v.where === "tape" && !v.words), `${at} Scalper: the tape's veil is there (it dims) and has no words`);
    await shot(`${at}-stale-scalper`);

    // a stale feed that comes back takes the words away
    await goLive();
    await desk.run(8);
    await desk.page.waitFor(() => document.querySelector(".stale-veil") === null, { what: "the veils to go" });
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---------------------------------------------------------------- rows 11, 12, 14: contrast

/** The text of the page that falls short of 4.5:1 (what the audit calls a sure finding, not a disabled control), inside `scope`. */
async function weak(scope, only = null) {
  // a dialog that is still fading in is measured at half its ink
  await desk.settled();
  const found = await desk.page.evaluate(probeAll, { scope, kill: false, duplicates: false });
  return found
    .filter((f) => f.kind === "contrast" && f.sure && !f.disabled && (!only || only.test(`${f.hook} ${f.text}`)))
    .map((f) => `${f.ratio}:1 "${f.text}" (${f.hook}) ${f.detail}`);
}

/** `weak` for a box that scrolls: looked at from top to bottom, one screenful at a time. */
async function weakAlong(scope, scroller, only = null) {
  const all = new Set();
  const height = await desk.page.evaluate((s) => document.querySelector(s).clientHeight, scroller);
  for (let top = 0; ; top += Math.max(120, Math.round(height * 0.7))) {
    const more = await desk.page.evaluate((s, t) => {
      const box = document.querySelector(s);
      box.scrollTop = t;
      return box.scrollTop + box.clientHeight < box.scrollHeight - 1;
    }, scroller, top);
    await desk.frame();
    for (const line of await weak(scope, only)) all.add(line);
    if (!more) break;
  }
  return [...all];
}

const SETUP_OPEN = () => desk.page.click(() => document.querySelector("header [data-setup-button]"));
async function openSetup(tab, level) {
  await SETUP_OPEN();
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [tab], what: `the ${tab} tab` });
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), level);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [level], what: `${level} level` });
  await desk.run(2);
}

/** The audit's own `trade`: a long on HYPE with stop and take-profit, a short on ETH, a ladder, an alert and a rule, so the tables have rows. */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.run(16);
  await desk.dismissToasts();
}

for (const [width, height] of [
  [1366, 768],
  [1920, 1080],
]) {
  const at = `${width}x${height}`;

  test(`${at}: Setup > Risk & Execution: the unit labels in the fields, the hints and the labels of the Toxicity Guard and the Tilt Guard read at 4.5:1, Basic and Advanced`, { skip }, async () => {
    await desk.open({ width, height });
    for (const level of ["basic", "advanced"]) {
      await openSetup("risk", level);
      // the Tilt Guard's limits and the Toxicity Guard are off by default: the case that was dimmed
      assert.equal(await desk.exists("[data-setup] [data-tilt-limit]"), true, `${level}: the Tilt Guard's limits are on the tab`);
      assert.deepEqual(await weakAlong("[data-setup]", "[data-setup-body]"), [], `${at} Risk, ${level}: nothing under 4.5:1`);
      // the dimmed field is the input, never its unit: the input of a limit that is off is dimmed, the label next to it is not
      const dim = await desk.page.evaluate(() => {
        const limit = document.querySelector("[data-tilt-limit]");
        const input = limit.querySelector("input");
        const unit = limit.querySelector("span.pointer-events-none");
        return { input: Number(getComputedStyle(input).opacity), unit: unit ? Number(getComputedStyle(unit).opacity) : null, wrapper: Number(getComputedStyle(input.parentElement).opacity) };
      });
      assert.ok(dim.input < 1, `${level}: a limit that is off dims its field (${dim.input})`);
      assert.deepEqual([dim.unit, dim.wrapper], [1, 1], `${level}: and not its unit label (${JSON.stringify(dim)})`);
      await shot(`${at}-setup-risk-${level}`);
      await desk.page.evaluate(() => document.querySelector("[data-setup] [data-setup-close], [data-setup] [data-modal-close]")?.click());
      await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup to close" });
    }
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("1366x768: the rule editor's fields read at 4.5:1, and a rule that sends no order shows no hourly cap", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await desk.bottomTab("^Rules");
  await desk.press("^New rule$", "[data-rules-tab]");
  await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") !== null, { what: "the rule editor" });
  await desk.page.click(() => document.querySelector('[data-fold-toggle="rule-more"]')); // the caps are under More settings (v1.3.1)
  await desk.page.waitFor(() => document.querySelector("[data-editor-limits]") !== null, { what: "the caps" });
  await desk.page.evaluate(() => document.querySelector("[data-editor-limits]").scrollIntoView({ block: "center" }));
  await desk.frame();
  assert.deepEqual(await weak("[data-rule-editor]"), [], "the rule editor: nothing under 4.5:1");
  // the cap limits nothing in a rule without a Smart Maker: it is not there (v1.3.1)
  assert.doesNotMatch(await desk.text("[data-rule-editor]"), /Most it may send/);
  assert.deepEqual(errors(), [], "no console error");
});

test("1366x768: realized P&L in the positions table and in the position cards, red and green, also at +-$9,999,999.99, reads at 4.5:1", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await trade();
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, positions: m.positions.map((p, i) => ({ ...p, upnl: i % 2 === 0 ? 9999999.99 : -9999999.99, realized: i % 2 === 0 ? -9999999.99 : 9999999.99, notional: 123456789.12 })) } : m);
  });
  await desk.run(4);
  await desk.bottomTab("^Positions");
  await desk.page.waitFor(() => document.querySelectorAll("[data-bottom-panel] [data-realized]").length >= 2, { what: "two positions with a realized figure" });
  const tones = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel] [data-realized]")].map((el) => [el.textContent.trim(), el.className]));
  assert.ok(tones.some(([text, cls]) => /-\$9,999,999\.99/.test(text) && /text-ask/.test(cls)), `a loss is red: ${JSON.stringify(tones)}`);
  assert.ok(tones.some(([text, cls]) => /\+\$9,999,999\.99/.test(text) && /text-bid/.test(cls)), `a profit is green: ${JSON.stringify(tones)}`);
  assert.deepEqual(await weak("[data-bottom-panel]", /realized/), [], "the table: realized figures at 4.5:1");
  // the same figures in the Clean workspace's cards
  await workspace("Clean");
  await desk.page.waitFor(() => document.querySelectorAll("[data-workspace] [data-realized]").length >= 1, { what: "the realized figure in the workspace" });
  assert.deepEqual(await weak("[data-workspace]", /realized/), [], "the workspace's positions panel: realized figures at 4.5:1");
  await shot("1366x768-realized-clean");
  assert.deepEqual(errors(), [], "no console error");
});

test("1366x768: the imbalance figures over the OBI bar read at 4.5:1 whichever side leads; the lead is still the stronger fill", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  const setObi = (value) =>
    desk.page.evaluate((v) => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.micro ? { ...message, micro: { ...message.micro, obi: v } } : message);
    }, value);
  const bidFill = {};
  for (const [value, side] of [[0.9, "bid"], [0.04, "bid"], [-0.8, "ask"], [0, "flat"]]) {
    await setObi(value);
    await desk.run(6);
    await desk.page.waitFor((v) => Number(document.querySelector("[data-book-signals]")?.dataset.obi) === v, { args: [value], what: `obi ${value}` });
    await desk.frame();
    assert.deepEqual(await weak("[data-book-signals]"), [], `obi ${value} (${side}): the figures on the bar read at 4.5:1`);
    // the lead is brighter than the other side: the bar still says which way the book leans
    const alpha = await desk.page.evaluate(() => {
      const parts = getComputedStyle(document.querySelector("[data-obi-bid-fill]")).backgroundColor.match(/[\d.]+/g);
      return parts.length > 3 ? Number(parts[3]) : 1;
    });
    bidFill[side] = alpha;
    await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  }
  assert.ok(bidFill.bid > bidFill.ask, `the bid share is the stronger fill when it leads (${JSON.stringify(bidFill)})`);
  assert.ok(bidFill.bid <= 0.62, `and not past what the figure on it allows (${bidFill.bid})`);
  assert.deepEqual(errors(), [], "no console error");
});

test("1366x768: the volume figures of the DOM ladder over their bars and the red price of a large print on the tape read at 4.5:1", { skip }, async () => {
  await desk.open({ width: 1366, height: 768, prefs: { "kerf.tapeLargeUsd": "1" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^DOM$", "[data-left-column]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-dom-ladder] [data-ladder-row]").length > 10, { what: "the ladder" });
  await desk.run(30);
  const withVolume = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ladder-row]")].filter((row) => row.querySelector("span.dom-vol-buy, span.dom-vol-sell")).length);
  assert.ok(withVolume >= 3, `rows of the ladder have a volume bar to read the figure on (${withVolume})`);
  assert.deepEqual(await weak("[data-dom-ladder]"), [], "the ladder: nothing under 4.5:1");
  await shot("1366x768-dom-volume");
  await desk.press("^TAPE$", "[data-left-column]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-tape-row]").length >= 5, { what: "the tape" });
  await desk.run(8);
  const large = await desk.page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-tape-row]")].filter((r) => getComputedStyle(r).backgroundColor !== "rgba(0, 0, 0, 0)" && r.dataset.side === "A");
    return rows.length;
  });
  assert.ok(large >= 1, `the tape has a large sell print with its tint (${large})`);
  assert.deepEqual(await weak('[data-left-column-view="tape"], [data-left-column]'), [], "the tape: nothing under 4.5:1, the large sells included");
  assert.deepEqual(errors(), [], "no console error");
});

test("1366x768: the day figures of the Analytics calendar read at 4.5:1 on their tint, a loss in the soft red; the tint is still stronger for a larger day", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await trade();
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-toolbar]") !== null, { what: "Analytics" });
  await desk.press("^Expand$", "[data-bottom-panel]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"] [data-day]') !== null, { what: "the expanded Analytics" });
  await desk.run(4);
  const cells = await desk.page.evaluate(() =>
    [...document.querySelectorAll('[role="dialog"][aria-label="Analytics"] [data-day][data-in-month="1"][data-net]')].map((cell) => ({ net: Number(cell.dataset.net), alpha: Number((cell.style.backgroundColor.match(/rgba\(([^)]+)\)/)?.[1].split(",")[3]) ?? NaN), figure: cell.querySelector("span.font-semibold")?.className ?? "" })),
  );
  assert.ok(cells.length >= 1, "the calendar has days with a figure");
  for (const cell of cells) assert.ok(cell.alpha >= 0.14 && cell.alpha <= 0.26, `a day's tint is 0.14 to 0.26: ${JSON.stringify(cell)}`);
  assert.ok(cells.some((c) => c.net < 0), "a losing day is among them");
  // the figures of the days (a sign and a number), and then every number of the calendar: the neighbouring months' days were a faded 1.9:1 (v1.2.3 audit)
  assert.deepEqual(await weak('[role="dialog"][aria-label="Analytics"]', /^day<analytics-calendar\S* [-+]/), [], "the day figures: 4.5:1");
  assert.ok((await desk.page.evaluate(() => document.querySelectorAll('[role="dialog"][aria-label="Analytics"] [data-day][data-in-month="0"]').length)) >= 1, "the grid has days of the neighbouring months");
  assert.deepEqual(await weak('[role="dialog"][aria-label="Analytics"]', /^day<analytics-calendar/), [], "every day number of the calendar, the neighbouring months' too: 4.5:1");
  await shot("1366x768-analytics-calendar");
  assert.deepEqual(errors(), [], "no console error");
});

test("1920x1080: the count next to each market class reads at 4.5:1, open or not; the descriptions in the hotkeys window read at 4.5:1", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => document.querySelectorAll("[data-market-class]").length === 3, { what: "the three market classes" });
  assert.deepEqual(await weak("[data-market-classes]"), [], "the market classes with their counts");
  const counts = await desk.page.evaluate(() => [...document.querySelectorAll("[data-market-class] .num")].map((el) => el.textContent.trim()));
  assert.equal(counts.length, 3);
  assert.ok(counts.every((c) => /^\d+$/.test(c)), `a count each: ${counts}`);
  await desk.page.click(() => document.querySelector('header [aria-label="Help and hotkeys"]'));
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-help]") !== null, { what: "the hotkeys window" });
  assert.deepEqual(await weakAlong("[data-hotkey-help]", "[data-hotkey-help] .modal-body, [data-hotkey-help] [class*='overflow-y-auto']"), [], "the descriptions in the hotkeys window");
  await shot("1920x1080-hotkeys");
  assert.deepEqual(errors(), [], "no console error");
});
