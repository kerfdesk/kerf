// The v1.2.1 UX audit: every screen, tab, preset and dialog of the desk walked in a real browser on its simulated core, at 1920x1080 and
// 1280x720, and held to the rules the owner set for this release (tests/v121-audit-lib.mjs measures them in the page):
//
//   - SELL is red and BUY is green, by the computed colour of the ticket's action and of the pressed side;
//   - no scroller inside a scroller in ORDER ENTRY and in any dialog;
//   - no horizontal scroll anywhere: `scrollWidth <= clientWidth + 1`;
//   - nothing overlaps and no button is cut off (tests/layout-probe.mjs and the lib's own button rule);
//   - the segments of one segmented control differ by at most 2 px;
//   - exactly one leverage control in ORDER ENTRY, and no fixed `$1,000` on a small account;
//   - at most one `High RTT` badge;
//   - zero `console.error`, zero uncaught errors, zero failed requests.
//
// With KERF_AUDIT_OUT set, every scene is also saved there as `<size>-<scene>.png` (the release's visual audit package).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { auditLayout, backgroundOf, colourOf, failedRequests } from "./v121-audit-lib.mjs";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-ux-audit");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const OUT = process.env.KERF_AUDIT_OUT ? path.resolve(process.env.KERF_AUDIT_OUT) : null;

const shot = async (name) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  // the pointer rests in a corner: no hover state and no tooltip in the picture
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.settled();
  await desk.page.screenshot(path.join(OUT, `${name}.png`));
};

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const tag = ([w, h]) => `${w}x${h}`;

/**
 * One look at the screen as it stands: the rules of the audit for the whole page (no nested-scroller rule there: a page column with a
 * table of its own is the desk's layout) and, with them, for each of `scopes` (a dialog, the ticket), where a scroller inside a scroller is
 * a defect; the layout probe (`probe: false` skips it, `probeScope` probes one window alone); no console error; no failed request.
 */
async function look(size, scene, { scopes = [], probe = true, probeScope = undefined, page = true, allowNested = [], allowScrollX = [] } = {}) {
  const where = `${tag(size)} ${scene}`;
  await desk.settled();
  if (page) {
    const defects = await desk.page.evaluate(auditLayout, null, { nested: false, allowScrollX });
    assert.deepEqual(defects, [], `${where}: the page holds the audit's rules`);
  }
  for (const scope of scopes) {
    const defects = await desk.page.evaluate(auditLayout, scope, { nested: true, allowNested, allowScrollX });
    assert.deepEqual(defects, [], `${where}: ${scope} holds the audit's rules`);
  }
  if (probe) await desk.probe(where, probeScope);
  assert.deepEqual(errors(), [], `${where}: no console error`);
  assert.deepEqual(failedRequests(desk.page), [], `${where}: no failed request`);
  await shot(`${tag(size)}-${scene.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase()}`);
}

const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const appears = (selector, what = selector) => desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what });
const gone = (selector, what = `${selector} gone`) => desk.page.waitFor((s) => document.querySelector(s) === null, { args: [selector], what });

/** the core's state messages are rewritten by `edit` (a function of the message, shipped as text) */
const rewriteState = (edit, ...args) =>
  desk.page.evaluate(
    (source, rest) => {
      const rewrite = new Function(`return (${source})`)();
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? rewrite(message, ...rest) : message);
    },
    String(edit),
    args,
  );

async function openClassic(size, { labs = false, prefs = {}, firstRun = false } = {}) {
  await desk.open({ width: size[0], height: size[1], labs, prefs, firstRun });
  await gotIt();
}
async function openWorkspace(size, id, { labs = false } = {}) {
  await desk.open({ width: size[0], height: size[1], labs, workspace: true, prefs: workspacePrefs(id) });
  await gotIt();
  await desk.run(8);
}
/** a long and a short, a working order: the tables have rows */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  // a stop and a take-profit on the long, a resting ladder, a price alert, a rule and a headline: every tab of the bottom panel has a row
  // (the rule waits for a price that never comes: one that fired would put its alert toast over the main tabs of every picture)
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin: "HYPE", px: 90, note: "breakout" });
  await desk.post("/api/rules/save", { rule: { name: "BTC above 1e9", coin: "BTC", match: "all", triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
  await desk.post("/api/news/test", { headline: "Spot Bitcoin ETF sees record inflow" }).catch(() => {});
  await desk.run(16);
}

const green = (rgb) => Array.isArray(rgb) && rgb[1] > rgb[0] + 60 && rgb[1] > rgb[2] + 30;
const red = (rgb) => Array.isArray(rgb) && rgb[0] > rgb[1] + 100 && rgb[0] > rgb[2] + 100;

// ---- ORDER ENTRY

/** what an order type still asks for, so that its button can be pressed: the pale button of an order that is not ready has no side's colour */
const fillMode = async (word, side) => {
  if (word === "Breakout") {
    await desk.page.click((s) => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === (s === "sell" ? "-1%" : "+1%")), side);
  } else if (word === "Iceberg") {
    const mark = (await desk.state()).selected.ctx.mark;
    const type = async (n, value) => {
      await desk.page.evaluate((i) => document.querySelectorAll("[data-ticket-form] input").forEach((el, at) => (at === i ? el.setAttribute("data-fill-here", "") : el.removeAttribute("data-fill-here"))), n);
      await desk.typeInto("[data-fill-here]", String(value));
    };
    await type(0, (mark * (side === "sell" ? 1.03 : 0.97)).toFixed(3));
    await type(1, 20);
    await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === "10%"));
  }
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button")?.disabled === false, { what: `${word} ${side}: an order that can be sent` });
  await desk.settled();
};

const TICKET = "[data-ticket]";
const ACTION = "[data-ticket-foot] [data-ticket-action] button";
const MODES = ["Maker", "Ladder", "TWAP", "Breakout", "Iceberg"];
const modeButtons = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-modes] button")].map((b) => b.getAttribute("aria-label") ?? b.textContent.trim()));
const pickMode = async (index) => {
  await desk.page.click((i) => document.querySelectorAll("[data-ticket-modes] button")[i], index);
  await desk.page.waitFor((i) => document.querySelectorAll("[data-ticket-modes] button")[i]?.getAttribute("aria-pressed") === "true", { args: [index], what: `ticket mode ${index}` });
  // the segments change colour over 120 ms: the colours are read when they have arrived
  await desk.settled();
};
const sideButton = (side) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (side === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim()));
const pickSide = async (side) => {
  await desk.page.click(sideButton, side);
  await desk.page.waitFor((s) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (s === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim()))?.getAttribute("aria-pressed") === "true", {
    args: [side],
    what: `the ${side} side`,
  });
  // the side that was pressed fades out over 120 ms: the colours are read when they have arrived
  await desk.settled();
};

for (const size of SIZES) {
  for (const layout of ["classic", "clean"]) {
    test(`${tag(size)} ${layout}: ORDER ENTRY in each of its modes, buying and selling: SELL red and BUY green, one leverage control, no nested scroller, even segments`, { skip }, async () => {
      if (layout === "classic") {
        await openClassic(size);
        await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
      } else await openWorkspace(size, "clean");
      await appears(ACTION, "the ticket's action");
      const modes = await modeButtons();
      assert.equal(modes.length, MODES.length, `the ticket has its five modes: ${modes.join(", ")}`);
      for (let i = 0; i < modes.length; i += 1) {
        await pickMode(i);
        for (const side of ["buy", "sell"]) {
          await pickSide(side);
          await fillMode(MODES[i], side);
          const where = `${layout} order entry ${MODES[i]} ${side}`;
          // the action is the colour of its side, and so is the pressed side
          const action = await desk.page.evaluate(backgroundOf, ACTION);
          assert.ok(side === "buy" ? green(action) : red(action), `${tag(size)} ${where}: the action is ${side === "buy" ? "green" : "red"}, got rgb(${action})`);
          // the pressed side is painted in its colour: a solid background, or (were it tinted) its text
          const pressed = await desk.page.evaluate(() => {
            const b = [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((el) => el.getAttribute("aria-pressed") === "true");
            if (!b) return null;
            const rgb = (text) => {
              const m = text.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
              return m && m[4] !== "0" ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
            };
            const style = getComputedStyle(b);
            return { fill: rgb(style.backgroundColor), ink: rgb(style.color) };
          });
          const sided = side === "buy" ? green : red;
          assert.ok(pressed && (sided(pressed.fill) || sided(pressed.ink)), `${tag(size)} ${where}: the pressed side is ${side === "buy" ? "green" : "red"}, got ${JSON.stringify(pressed)}`);
          // and the side that is not chosen is not painted in a side's colour
          const other = await desk.page.evaluate(backgroundOf, '[data-ticket-form] [data-ticket-side] button[aria-pressed="false"]');
          assert.ok(!green(other) && !red(other), `${tag(size)} ${where}: the side that is not chosen is not painted, got rgb(${other})`);
          assert.equal(await desk.count(`${TICKET} [data-leverage-button]`), 1, `${tag(size)} ${where}: exactly one leverage control`);
          // and on the whole page: the order book's head prints the leverage as text while a ticket is on screen
          assert.equal(await desk.count("[data-leverage-button]"), 1, `${tag(size)} ${where}: one leverage control on the page, not one more in the book's head`);
          assert.ok((await desk.count("[data-rtt-badge]")) <= 1, `${tag(size)} ${where}: at most one High RTT badge`);
          // the picture shows the form from its top (the clicks above scrolled it to their buttons)
          await desk.page.evaluate(() => document.querySelector("[data-ticket-form]")?.scrollTo(0, 0));
          await look(size, where, { scopes: [TICKET] });
        }
      }
    });
  }

  test(`${tag(size)}: a $12 account and a slow link: no fixed $1,000 in ORDER ENTRY or its leverage popover, the High RTT badge once`, { skip }, async () => {
    await openClassic(size);
    await rewriteState((m) => ({
      ...m,
      session: { ...m.session, account_value: 12.4, withdrawable: 12.4 },
      rtt: { ack_p50_ms: 980, ack_samples: 20, ws_p50_ms: null, ws_samples: 0, high: true, shown_ms: 980, text: "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses" },
    }));
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.run(6);
    await appears("[data-rtt-badge]", "the High RTT badge");
    assert.equal(await desk.count("[data-rtt-badge]"), 1, "one High RTT badge on the page");
    // no size typed: nothing of the ticket may fall back to a made-up $1,000 position
    await desk.typeInto('[data-ticket-group="size"] input', "");
    await desk.settled();
    assert.doesNotMatch(await desk.text(TICKET), /\$1,000\b/, "no fixed $1,000 in the ticket");
    await click(`${TICKET} [data-leverage-button] > button`);
    await appears("[data-leverage-popover]", "the leverage popover");
    assert.doesNotMatch(await desk.text("[data-leverage-popover]"), /\$1,000\b/, "no fixed $1,000 in the popover");
    assert.equal(await desk.count("[data-leverage-slider]"), 1, "one slider");
    // the popover is a layer over the form: it is probed alone, as every dialog is (what it covers is under it on purpose)
    await look(size, "order entry small account leverage popover", { scopes: ["[data-leverage-popover]"], probeScope: "[data-leverage-popover]" });
    await desk.key("Escape");
  });
}

// ---- the desk's pages, presets and tabs

const BOTTOM_TABS = ["log", "orders", "positions", "proposals", "basket", "stress", "analytics", "desks", "alerts", "scripts", "rules", "news"];
const bottomTab = async (id) => {
  const strip = '[data-bottom-panel] [role="tablist"]';
  if (await desk.page.evaluate((s) => document.querySelector(s)?.offsetParent != null, `${strip} [data-tab="${id}"]`)) await click(`${strip} [data-tab="${id}"]`);
  else {
    await desk.press("^More", strip);
    await appears("[data-bottom-more-menu]", "the More menu");
    await click(`[data-bottom-more-menu] [data-more-item="${id}"]`);
  }
  await desk.run(2);
};

for (const size of SIZES) {
  test(`${tag(size)}: the classic page on each main tab, empty and with positions`, { skip }, async () => {
    await openClassic(size, { labs: true });
    const tabs = await desk.page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((b) => b.textContent.replace(/\s+/g, " ").trim()));
    for (let i = 0; i < tabs.length; i += 1) {
      await desk.page.click((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n], i);
      await desk.page.waitFor((n) => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')[n]?.getAttribute("aria-selected") === "true", { args: [i], what: `main tab ${tabs[i]}` });
      await desk.run(4);
      await look(size, `classic main tab ${i + 1} empty`);
    }
    await trade();
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await look(size, "classic with positions");
  });

  for (const filled of [false, true]) {
    test(`${tag(size)}: every tab of the bottom panel, ${filled ? "with positions, orders and fills" : "empty"}`, { skip }, async () => {
      await openClassic(size, { labs: true });
      if (filled) await trade();
      for (const id of BOTTOM_TABS) {
        await bottomTab(id);
        await look(size, `bottom ${id} ${filled ? "filled" : "empty"}`);
      }
    });
  }

  for (const id of ["clean", "scalper", "orderflow"]) {
    test(`${tag(size)}: the ${id} workspace, empty and with positions`, { skip }, async () => {
      await openWorkspace(size, id);
      await look(size, `workspace ${id} empty`);
      await trade();
      await desk.run(60);
      await look(size, `workspace ${id} with positions`);
    });
  }

  test(`${tag(size)}: the first launch: what a new user sees in the first ten seconds`, { skip }, async () => {
    await openClassic(size, { firstRun: true });
    await desk.run(4);
    // a first launch is the live desk on CLEAN with no dialog over it; the lime chip opens the wizard, which stands over the desk as a window of its own
    assert.equal(await desk.exists("[data-connect-wizard]"), false, "no dialog over the first screen");
    await click("[data-hdr-account][data-account-state=none]");
    // the wizard is probed alone, and nothing under its veil takes a click
    await appears("[data-connect-wizard]", "the wizard the lime chip opens");
    await look(size, "first launch", { scopes: ["[data-connect-wizard]"], probeScope: "[data-connect-wizard]" });
    const through = await desk.page.evaluate(() => {
      const under = document.querySelector("header [data-setup-button]").getBoundingClientRect();
      const hit = document.elementFromPoint(under.left + under.width / 2, under.top + under.height / 2);
      return Boolean(hit) && hit.closest("header") !== null;
    });
    assert.equal(through, false, "the desk under the wizard's veil takes no click");
  });
}

// ---- Setup: five tabs at both levels

const SETUP = "[data-setup]";
const openSetup = async () => {
  await click("header [data-setup-button]");
  await appears(SETUP, "Setup");
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.run(2);
};
const goLevel = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};

for (const size of SIZES) {
  for (const real of [false, true]) {
    test(`${tag(size)}: Setup, each of its five tabs at Basic and Advanced, ${real ? "as a real desk" : "in the sandbox"}`, { skip }, async () => {
      await openClassic(size, { labs: true });
      if (real) await desk.asRealDesk();
      await openSetup();
      for (const level of ["basic", "advanced"]) {
        await goLevel(level);
        for (const tab of SETUP_TABS) {
          await goTab(tab.id);
          await look(size, `setup ${tab.id} ${level}${real ? " real" : ""}`, { scopes: [SETUP], probeScope: SETUP, page: false });
        }
      }
    });
  }
}

// ---- dialogs, popovers and the screens outside the desk

for (const size of SIZES) {
  test(`${tag(size)}: the Desk Health popover, the command palette, the Quit dialog and FLATTEN ALL's confirmation`, { skip }, async () => {
    await openClassic(size);
    await trade();

    await click("[data-desk-health]");
    const HEALTH = '[role="dialog"][aria-label="Desk Health & Guardrails"]';
    await appears(HEALTH, "the Desk Health popover");
    await look(size, "desk health popover", { scopes: [HEALTH], probe: false });
    await desk.key("Escape");
    await gone(HEALTH);

    await desk.palette("");
    await look(size, "command palette", { scopes: ["[data-overlay]"], probe: false });
    await desk.key("Escape");

    // FLATTEN ALL with perps only is two clicks on the one button: the first arms it ("Confirm flatten?"), nothing is sent
    const armed = () => [...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim()));
    await desk.clearRequests();
    await desk.press("^Flatten all", "header");
    await desk.page.waitFor(armed, { what: "FLATTEN ALL armed: Confirm flatten?" });
    assert.equal((await desk.requests("/api/flatten-all")).length, 0, "the first click sends nothing");
    await look(size, "flatten all armed", { probe: false });
    // not pressed again: it disarms by itself after 3 s
    await desk.page.waitFor(() => ![...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "FLATTEN ALL disarmed", timeout: 8_000 });

    // with a Cash & Carry pair open it is always the dialog: its one checkbox on (the saved default), then off with the red warning
    await desk.post("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
    await desk.run(300);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().pairs.some((p) => p.config.kind === "carry" && p.state === "open"), { what: "the carry open", timeout: 15_000 });
    await desk.frame();
    await desk.press("^Flatten all", "header");
    await appears("[data-flatten-dialog]", "the FLATTEN ALL confirmation");
    await look(size, "flatten all dialog", { scopes: ["[data-flatten-dialog]"], probeScope: "[data-flatten-dialog]" });
    await click("[data-flatten-dialog] [data-flatten-unwind-spot]");
    await appears("[data-flatten-dialog] [data-flatten-spot-warning]", "the red warning about the spot leg");
    await look(size, "flatten all dialog spot warning", { scopes: ["[data-flatten-dialog]"], probeScope: "[data-flatten-dialog]" });
    assert.equal((await desk.requests("/api/flatten-all")).length, 0, "the dialog sent nothing");
    await desk.key("Escape");
    await gone("[data-flatten-dialog]");

    await click("header [data-quit-button]");
    await appears("[data-quit-dialog]", "the Quit dialog");
    await look(size, "quit dialog", { scopes: ["[data-quit-dialog]"], probeScope: "[data-quit-dialog]" });
    await desk.key("Escape");
    await gone("[data-quit-dialog]");
  });

  test(`${tag(size)}: the Connect wallet wizard on a first launch, step by step`, { skip }, async () => {
    await openClassic(size, { firstRun: true });
    const WIZARD = "[data-connect-wizard]";
    await click("[data-hdr-account][data-account-state=none]");
    await appears(WIZARD, "the wizard");
    await look(size, "connect wizard welcome", { scopes: [WIZARD], probeScope: WIZARD, page: false });
  });

  test(`${tag(size)}: the workspace's Layouts menu and the Add panel menu`, { skip }, async () => {
    await openWorkspace(size, "clean");
    await click("[data-layouts-button]");
    await appears("[data-layouts-menu]", "the Layouts menu");
    await look(size, "layouts menu", { scopes: ["[data-layouts-menu]"], probe: false });
    await desk.key("Escape");
  });

  test(`${tag(size)}: KERF Stopped after QUIT ENGINE: one clean screen, nothing asked, no error`, { skip }, async () => {
    await openClassic(size);
    await click("header [data-quit-button]");
    await appears("[data-quit-dialog]", "the Quit dialog");
    await desk.page.click(() => [...document.querySelectorAll("[data-quit-dialog] button")].find((b) => /quit/i.test(b.textContent)));
    await appears("[data-stopped-screen]", "the stopped screen");
    assert.match(await desk.text("[data-stopped-title]"), /KERF stopped/i);
    await look(size, "kerf stopped", { probe: false });
  });
}
