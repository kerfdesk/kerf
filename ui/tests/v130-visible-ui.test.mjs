// The functions in sight (owner 21.12: "the layouts tab is in a corner, nobody thinks to press it; the functions are useful, but a person does
// not know they are there or how they work"), in a real browser on the desk's simulated core:
// - the Layout button and the "+" of the strip at 1280 to 2560 px, the four modes never moved by them, the day one chip with its fees in its hint;
// - the Layout menu (Standard, pictures, Panels, Screen, the foot), the gallery Add a panel with its search by meaning, + ADD, OPEN and a drag;
// - a "?" on every panel and page, its card with three parts;
// - the offer of the tour after the first start's questions, the tour to its end, Skip, Esc, never offered twice;
// - the hints of the bar's chips, up within 150 ms.
// KERF_SHOTS=<folder> saves live-layout, live-panels, live-help and live-tour at 1440x900, the states of v130/design/live-*.png.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("visible");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

const open = (options = {}) => desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: SEEN, ...options });
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const errors = () => desk.page.errors.slice();
const shot = async (name) => {
  if (!SHOTS) return;
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const rects = (selector) => desk.page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left * 10) / 10, Math.round(r.width * 10) / 10]; }), selector);
const toMode = async (mode) => {
  await click(`[data-desk-mode="${mode}"]`);
  await wait((m) => document.querySelector(`[data-desk-mode="${m}"][aria-selected="true"]`) !== null, `the ${mode} mode`, [mode]);
  await desk.settled();
};

test("the Layout button and the strip's + are in sight at 1280 to 2560 px, the modes never move, the day is one chip", { skip }, async () => {
  for (const [width, height] of [
    [1280, 720],
    [1440, 900],
    [1920, 1080],
    [2560, 1440],
  ]) {
    await open({ width, height });
    await desk.settled();
    const at = `${width}x${height}`;
    const seen = await desk.page.evaluate(() => {
      const box = (s) => document.querySelector(s)?.getBoundingClientRect() ?? null;
      const layout = box("[data-desk-layout-menu]");
      const market = box("[data-desk-market]");
      const bar = document.querySelector("[data-desk-bar]");
      const plus = box(":is([data-panel-kind=positions], [data-bottom-panel]) [data-add-to-group]");
      return {
        layout: layout && { left: layout.left, right: layout.right, top: layout.top, bottom: layout.bottom, h: layout.height },
        market: market && { left: market.left, right: market.right, h: market.height },
        name: document.querySelector("[data-desk-layout-name]")?.textContent ?? null,
        fits: bar ? bar.scrollWidth <= bar.clientWidth + 1 : false,
        plus: plus && plus.width > 0 && plus.bottom <= window.innerHeight,
        strip: ((r) => r && { top: r.top, right: r.right, bottom: r.bottom })(box("[data-market-strip]")),
        lastTab: box('[data-desk-mode="bots"]')?.right ?? 0,
      };
    });
    assert.ok(seen.layout, `${at}: the Layout button`);
    assert.equal(seen.name, "Standard", `${at}: it names the layout`);
    assert.ok(seen.layout.left >= seen.market.right, `${at}: right of the market and its facts, on the strip over the panels`);
    assert.ok(seen.layout.right <= seen.strip.right && seen.layout.top >= seen.strip.top && seen.layout.bottom <= seen.strip.bottom + 0.5, `${at}: inside the strip`);
    assert.equal(Math.round(seen.layout.h), Math.round(seen.market.h), `${at}: as tall as the market's button`);
    assert.ok(seen.fits, `${at}: the bar holds its chips`);
    assert.ok(seen.plus, `${at}: the strip's +`);
    // the four modes are where they were on every mode: the Layout button is right of them
    const tabs = await rects("[data-desk-modes] [role=tab]");
    for (const mode of ["review", "automation", "bots", "trading"]) {
      await toMode(mode);
      assert.deepEqual(await rects("[data-desk-modes] [role=tab]"), tabs, `${at}: the modes on ${mode}`);
      assert.equal(await desk.exists("[data-desk-layout-menu]"), mode === "trading", `${at}: Layout on Trading only (${mode})`);
    }
  }
  assert.deepEqual(errors(), []);
});

test("the Layout menu: the layouts with their pictures, Panels, Screen and the foot; Add panel is the gallery, found by meaning, + ADD, OPEN, a drag", { skip }, async () => {
  await open();
  await click("[data-desk-layout-menu]");
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the menu");
  const menu = await desk.page.evaluate(() => {
    const root = document.querySelector('[data-desk-menu="layout"]');
    return {
      layouts: [...root.querySelectorAll("[data-desk-layout-item]")].map((el) => `${el.dataset.deskLayoutItem}:${el.getAttribute("aria-checked") ?? "-"}:${el.querySelectorAll("[data-layout-schema] rect").length}`),
      captions: [...root.querySelectorAll("[data-kit-title]")].map((el) => el.textContent.trim()),
      density: [...root.querySelectorAll("[data-desk-density]")].map((el) => `${el.dataset.deskDensity}:${el.getAttribute("aria-checked")}`),
      foot: root.querySelector("[data-desk-layout-foot]")?.innerText.replace(/\s+/g, " ").trim(),
      focus: root.querySelector("[data-desk-focus]")?.textContent.replace(/\s+/g, " ").trim(),
    };
  });
  assert.equal(menu.layouts[0], "standard:true:4");
  assert.deepEqual(menu.layouts.map((l) => l.split(":")[0]), ["standard", "clean", "scalper", "orderflow", "classic"]);
  // (v1.3.1: Clean is the chart and the order form alone, and its picture has their two boxes)
  for (const l of menu.layouts) assert.ok(l.startsWith("clean:") ? Number(l.split(":")[2]) === 2 : Number(l.split(":")[2]) >= 4, `${l}: a picture of its boxes`);
  // (v1.3.1, owner 23.12) the groups have a bold name with a line; Panels are the Panels button's, beside this one
  assert.deepEqual(menu.captions, ["Choose a layout", "Screen"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-desk-layout-item="standard"] [data-layout-on]')?.textContent.trim()), "On now");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-layout-item]")].slice(1).map((el) => el.textContent.trim().slice(-3))), ["Use", "Use", "Use", "Use"]);
  assert.deepEqual(menu.density, ["compact:false", "comfortable:true", "large:false"]);
  assert.equal(menu.foot, "Ctrl K finds any panel, layout or action");
  assert.match(menu.focus, /^Focus mode.*F9$/);
  await shot("live-layout");
  // the gallery: the Panels menu's button under its tiles
  await click("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-desk-menu="panels"] [data-desk-add-panel]') !== null, "the Panels menu");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-add-panel]").textContent.trim()), "Panel gallery…");
  await click("[data-desk-add-panel]");
  await wait(() => document.querySelector("[data-panel-gallery]") !== null, "the gallery");
  const gallery = await desk.page.evaluate(() => ({
    groups: [...document.querySelectorAll("[data-gallery-group]")].map((g) => `${g.dataset.galleryGroup}:${[...g.querySelectorAll("[data-gallery-card]")].map((c) => c.dataset.galleryCard + (c.hasAttribute("data-open") ? "*" : "")).join(",")}`),
    focus: document.activeElement?.hasAttribute("data-gallery-search") ?? false,
    foot: document.querySelector("[data-gallery-foot]")?.innerText.replace(/\s+/g, " ").trim(),
  }));
  assert.deepEqual(gallery.groups, ["trade:chart*,dom*,order*,positions*", "flow:xray,footprint,derivs,pulse", "watch:markets,guard,rules,script,analytics"]);
  assert.ok(gallery.focus, "the search has the keyboard");
  assert.equal(gallery.foot, "Click: opens next to the group you came from. Drag a card onto the screen to place it. Radar and Pairs: turn on Labs in Setup → Workspace");
  await shot("live-panels");
  await desk.typeInto("[data-gallery-search]", "funding");
  await wait(() => document.querySelector("[data-gallery-card]")?.dataset.galleryCard === "derivs", "funding finds Derivatives");
  await desk.typeInto("[data-gallery-search]", "big orders");
  await wait(() => document.querySelector("[data-gallery-card]")?.dataset.galleryCard === "xray", "big orders finds X-Ray");
  await click('[data-gallery-card="xray"]');
  await wait(() => document.querySelector("[data-panel-gallery]") === null && document.querySelector('[data-panel-kind="xray"]') !== null, "X-Ray added");
  // the strip's +: the gallery for its group; a card of a panel on screen is OPEN and shows it
  await click(":is([data-panel-kind=positions], [data-bottom-panel]) [data-add-to-group]");
  await wait(() => document.querySelector('[data-gallery-card="xray"][data-open]') !== null, "X-Ray is OPEN now");
  await click('[data-gallery-card="chart"]');
  await wait(() => document.querySelector("[data-panel-gallery]") === null, "the gallery closed on OPEN");
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll('[data-panel-kind="chart"]').length), 1, "OPEN shows the chart, adds none");
  // Esc closes it; a card dragged onto the screen opens where it is dropped
  await click(":is([data-panel-kind=positions], [data-bottom-panel]) [data-add-to-group]");
  await wait(() => document.querySelector("[data-panel-gallery]") !== null, "the gallery again");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-panel-gallery]") === null, "Esc closed it");
  await click("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-desk-menu="panels"] [data-desk-add-panel]') !== null, "the Panels menu");
  await click("[data-desk-add-panel]");
  await wait(() => document.querySelector('[data-gallery-card="markets"]') !== null, "the gallery");
  const from = await desk.page.evaluate(() => { const r = document.querySelector('[data-gallery-card="markets"]').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 20 }; });
  const to = await desk.page.evaluate(() => { const r = document.querySelector('[data-panel-kind="chart"]').getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; });
  await desk.page.drag(from.x, from.y, to.x, to.y, 10);
  await wait(() => document.querySelector('[data-panel-kind="markets"]') !== null && document.querySelector("[data-panel-gallery]") === null, "Markets dropped");
  const placed = await desk.page.evaluate(() => [document.querySelector('[data-panel-kind="markets"]').getBoundingClientRect().left, document.querySelector('[data-panel-kind="chart"]').getBoundingClientRect().left]);
  assert.ok(placed[0] < placed[1], `dropped on the chart's left edge: at the chart's left (${placed})`);
  assert.deepEqual(errors(), []);
});

test("a ? on every panel and page: its card says what it shows, how to read it and one thing to try", { skip }, async () => {
  await open();
  const card = async (selector) => {
    await click(selector);
    await wait(() => document.querySelector("[data-help-card]") !== null, `the card of ${selector}`);
    const parts = await desk.page.evaluate(() => {
      const root = document.querySelector("[data-help-card]");
      return { id: root.dataset.helpCard, parts: [...root.querySelectorAll("[data-help-part]")].map((p) => `${p.dataset.helpPart}:${p.textContent.trim().length > 0}`), docs: root.querySelector("[data-help-docs]")?.dataset.helpDocs ?? "" };
    });
    return parts;
  };
  const panels = await desk.page.evaluate(() => [...document.querySelectorAll("[data-panel-kind]")].map((frame) => `${frame.dataset.panelKind}:${frame.querySelectorAll("[data-help-dot]").length > 0}`));
  assert.deepEqual(panels.sort(), ["chart:true", "dom:true", "order:true", "positions:true"]);
  for (const [selector, id] of [
    ['[data-panel-kind="chart"] [data-help-dot]', "chart"],
    ['[data-panel-kind="dom"] [data-help-dot]', "dom"],
    // the ticket's own ? stands in the panel's head (v1.3.1); the one of the cost is beside "Every way, side by side"
    ['[data-panel-kind="order"] [data-help-dot]', "order"],
    ['[data-panel-kind="positions"] [data-help-dot]', "positions"],
  ]) {
    const seen = await card(selector);
    assert.equal(seen.id, id);
    assert.deepEqual(seen.parts, ["shows:true", "read:true", "try:true"], id);
    assert.match(seen.docs, /^https:\/\/github\.com\/kerfdesk\/kerf\/blob\/main\/docs\//);
    if (id === "dom") await shot("live-help");
    await desk.key("Escape");
    await wait(() => document.querySelector("[data-help-card]") === null, "Esc closed the card");
  }
  // Got it closes it too
  await card('[data-panel-kind="chart"] [data-help-dot]');
  await click("[data-help-got-it]");
  await wait(() => document.querySelector("[data-help-card]") === null, "Got it closed the card");
  // every panel of Orderflow and Scalper has its ?
  for (const layout of ["orderflow", "scalper"]) {
    await click("[data-desk-layout-menu]");
    await click(`[data-desk-layout-item="${layout}"]`);
    await wait((l) => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === l, layout, [layout]);
    await desk.settled();
    const each = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-frame]")].filter((f) => f.style.display !== "none").map((frame) => `${frame.dataset.panelKind}:${frame.querySelectorAll("[data-help-dot]").length > 0}`));
    for (const entry of each) assert.ok(entry.endsWith(":true"), `${layout}: ${entry}`);
  }
  // the pages of Review and Automation, and Bots
  for (const [mode, page] of [
    ["review", "cost"],
    ["review", "journal"],
    ["automation", "rules"],
    ["automation", "script"],
    ["automation", "agent"],
    ["bots", null],
  ]) {
    await toMode(mode);
    if (page) await click(`[data-desk-page="${page}"]`);
    const seen = await card(mode === "bots" ? "[data-bots-page] [data-help-dot]" : "[data-desk-pages], [data-desk-pages-bar]".split(", ").map((s) => `${s} [data-help-dot]`).join(", "));
    assert.deepEqual(seen.parts, ["shows:true", "read:true", "try:true"], `${mode} ${page}`);
    await desk.key("Escape");
  }
  assert.deepEqual(errors(), []);
});

test("the tour: offered once after the first start's questions, six steps to the end, Skip and Esc end it, and it is not offered again", { skip }, async () => {
  await open({ firstRun: true });
  await wait(() => document.querySelector("[data-first-questions]") !== null, "the three questions");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-new-to-kerf]") !== null, "the offer");
  const offer = await desk.page.evaluate(() => {
    const card = document.querySelector("[data-new-to-kerf]").getBoundingClientRect();
    const chart = document.querySelector('[data-panel-kind="chart"]').getBoundingClientRect();
    const ticket = document.querySelector('[data-panel-kind="order"]').getBoundingClientRect();
    return { overChart: card.left >= chart.left && card.right <= chart.right, overTicket: card.right > ticket.left };
  });
  assert.ok(offer.overChart, "over the chart");
  assert.equal(offer.overTicket, false, "never over the ticket");
  await shot("live-offer");
  await click("[data-new-to-kerf-start]");
  const steps = [];
  for (let i = 1; i <= 6; i += 1) {
    await wait((n) => document.querySelector("[data-tour]")?.dataset.tour === String(n), `step ${i}`, [i]);
    await desk.settled();
    steps.push(await desk.page.evaluate(() => ({ title: document.querySelector("[data-tour-card] h3")?.textContent, ring: document.querySelector("[data-tour-ring]") !== null })));
    if (i === 2) await shot("live-tour");
    await click("[data-tour-next]");
  }
  await wait(() => document.querySelector("[data-tour]") === null, "the end of the tour");
  assert.deepEqual(steps.map((s) => s.title), ["Buy or sell", "Set a stop", "Close everything", "Four screens", "Your own screen", "Anything else"]);
  for (const s of steps) assert.ok(s.ring, `${s.title}: one element lit`);
  assert.equal(await desk.exists("[data-new-to-kerf]"), false, "the offer is gone");
  // the same profile again: no offer
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&firstrun=1&desk=modes`, { labs: false });
  await wait(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-workspace]") !== null, "the desk again");
  await desk.run(8);
  await sleep(300);
  assert.equal(await desk.exists("[data-new-to-kerf]"), false, "offered once");
  // ⋯ → Take the tour; Skip ends it; Esc ends it
  await click("[data-desk-more]");
  await click("[data-desk-tour]");
  await wait(() => document.querySelector('[data-tour="1"]') !== null, "the tour from the menu");
  await click("[data-tour-skip]");
  await wait(() => document.querySelector("[data-tour]") === null, "Skip");
  await click("[data-desk-more]");
  await shot("live-more");
  const help = await desk.page.evaluate(() => [...document.querySelectorAll('[data-desk-menu="more"] [data-menu-item]')].slice(0, 6).map((el) => el.innerText.replace(/\s+/g, " ").trim()));
  assert.deepEqual(help.slice(0, 3), ["Take the tour 1 min", "What's new in 1.3", "Docs"], "Help on top of the menu");
  assert.match(help[3], /^Download/, "the releases page with the other links of help");
  assert.match(help[4], /^How KERF earns/, "what KERF is paid for");
  assert.match(help[5], /^Setup/, "then the menu as it was");
  await click("[data-desk-tour]");
  await wait(() => document.querySelector('[data-tour="1"]') !== null, "the tour again");
  await desk.key("Escape");
  await wait(() => document.querySelector("[data-tour]") === null, "Esc");
  assert.deepEqual(errors(), []);
});

// The live pass of RC10: the press gave the chip the focus, the focus brought the hint back, and it stood over the menu the press had opened.
test("a chip that is pressed keeps its hint away while the pointer stays on it; the keyboard's focus still brings it", { skip }, async () => {
  await open();
  await desk.settled();
  const at = await desk.page.evaluate(() => {
    const r = document.querySelector("[data-mode-switch]").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const hint = () => desk.page.evaluate(() => document.querySelector("[data-bar-hint]")?.textContent ?? null);
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await wait(() => document.querySelector("[data-bar-hint]") !== null, "the hint under the pointer");
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await hint(), null, "nothing stands over what the press opened");
  await desk.page.mouse("mouseMoved", at.x + 4, at.y + 2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await hint(), null, "nor when the pointer moves inside the chip");
  await desk.key("Escape");
  await desk.page.mouse("mouseMoved", 700, 500);
  await desk.page.mouse("mouseMoved", at.x, at.y);
  await wait(() => document.querySelector("[data-bar-hint]") !== null, "the hint again, once the pointer has been away");
  await desk.page.mouse("mouseMoved", 700, 500);
});

test("the chips of the bar say what they are and what a click does, within 150 ms, and the browser's tooltip stands back", { skip }, async () => {
  await open();
  await desk.settled();
  const hover = async (selector, picture = null) => {
    const box = await desk.page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      window.__hintAt = null;
      window.__overAt = null;
      el.addEventListener("pointerover", () => (window.__overAt ??= performance.now()), { once: true });
      const seen = new MutationObserver(() => {
        if (document.querySelector("[data-bar-hint]") && window.__hintAt === null) window.__hintAt = performance.now();
      });
      seen.observe(document.body, { childList: true, subtree: true });
      window.__stopSeen = () => seen.disconnect();
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    assert.ok(box, selector);
    await desk.page.mouse("mouseMoved", box.x, box.y);
    await wait(() => window.__hintAt !== null, `the hint of ${selector}`);
    const seen = await desk.page.evaluate((s) => ({ ms: window.__hintAt - window.__overAt, text: document.querySelector("[data-bar-hint]").textContent, title: document.querySelector(s).getAttribute("title") }), selector);
    if (picture) await shot(picture);
    await desk.page.evaluate(() => window.__stopSeen());
    await desk.page.mouse("mouseMoved", 700, 500);
    await wait(() => document.querySelector("[data-bar-hint]") === null, "the hint gone");
    return seen;
  };
  const tilt = await hover("[data-desk-tilt]", "live-hint");
  assert.ok(tilt.ms <= 150, `TILT: ${tilt.ms} ms`);
  assert.match(tilt.text, /^Tilt Guard is off\. Turned on in Hard, it refuses new entries .*Soft only warns\.Click to set it up$/);
  assert.equal(tilt.title, null, "no browser tooltip while the hint is up");
  assert.ok((await desk.page.evaluate(() => document.querySelector("[data-desk-tilt]").getAttribute("title"))).length > 0, "the title back once the pointer left");
  const day = await hover("[data-desk-day]");
  assert.ok(day.ms <= 150, `day: ${day.ms} ms`);
  assert.match(day.text, /^Today\. What you made since 00:00 UTC, after fees\. .*Fees, taken off\$[\d.]+Saved by limit orders/);
  for (const [selector, words] of [
    ["[data-mode-switch]", /^Paper\. .*Click for Live and the network$/],
    ["[data-kill-switches] > button:first-child", /^Cancel all\. .*One click does it$/],
    ["[data-kill-switches] > .btn-sell", /^Flatten all\. .*Hold for half a second, or click twice$/],
    ['[data-account-state="none"]', /^No wallet connected\. .*Click to connect one$/],
  ]) {
    if (!(await desk.exists(selector))) continue;
    const seen = await hover(selector);
    assert.ok(seen.ms <= 150, `${selector}: ${seen.ms} ms`);
    assert.match(seen.text, words, selector);
  }
  // with spot that hedges a short beside it the button only asks, so its words promise no hold and no second click (275)
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, spot_plan: { carry_legs: [], unhedged: [{ coin: "UETH/USDC", pair_id: null, perp: "ETH", sz: "0.2", usd: 300 }] } } } : m)));
  await desk.run(2);
  await wait(() => document.querySelector("[data-kill-switches] > .btn-sell[data-asks-first]") !== null, "FLATTEN ALL that asks");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-kill-switches] > .btn-sell").title), /\(it asks first: there is spot to decide about\)$/);
  assert.match((await hover("[data-kill-switches] > .btn-sell")).text, /^Flatten all\. .*Click: it asks first, because of the spot you hold$/);
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  assert.deepEqual(errors(), []);
});
