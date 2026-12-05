// The desk walked as a whole in a real browser, on its simulated core: CLASSIC and each of the three preset workspaces (CLEAN,
// SCALPER, ORDERFLOW) at 1920x1080, 1536x864 and 1280x720, with everything the last rebuilds added on screen at once - a position
// open, a Chase Exit working, a Tilt Guard lock running with its chip counting down, the Whale Dossier card open on the X-Ray tape -
// and then Setup open on each of its five tabs. Nothing overlaps, clips or overflows, no console error, no Error Boundary; every
// control the new features added has a tooltip; every new chip and badge reads at WCAG AA (4.5 to 1 for small text, 3 to 1 for
// large).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { shortOfAA, measureContrast } from "./contrast-probe.mjs";
import { VIEWPORTS, skip, sleep, startDesk } from "./desk-page.mjs";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("desk-walk");
});

after(async () => {
  await desk?.stop();
});

const SCREENS = ["classic", "clean", "scalper", "orderflow"];
// a hard guard that locks new entries after one losing trade, with a size limit after a loss
const TILT = { mode: "hard", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: 1, revenge_multiplier: 2, revenge_window_min: 30, cooldown_min: 20, day_start_utc_hour: 0 };

const workspacePrefs = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** Runs the simulated clock until `check` (a function of the page) says yes. */
async function until(check, what, { args = [], steps = 80 } = {}) {
  for (let i = 0; i < steps; i += 1) {
    if (await desk.page.evaluate(check, ...args)) return true;
    await desk.run(8);
    await sleep(20);
  }
  assert.fail(`${what}: never happened`);
}

/**
 * The desk at a size with everything on screen at once: a long HYPE and a short ETH, a Chase Exit on half of the HYPE and a hard
 * Tilt Guard locked by a losing trade. Returns whether the screen has an X-Ray tape (to open the dossier card from).
 */
async function openEverything(screen, width, height) {
  const workspace = screen !== "classic";
  await desk.open({ width, height, workspace, prefs: { ...(workspace ? workspacePrefs(screen) : {}), "kerf.domView": "xray" } });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(16);
  await desk.post("/api/tilt/config", TILT);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().simulateLosingTrade());
  await desk.run(4);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-tilt-chip]")), { what: "the Tilt Guard chip" });
  // the tape fills as the clock runs; the dossier is read by the clock too
  // CLASSIC: the page with the order forms and the positions table, where the buttons of the position and the task of the Chase Exit are
  if (!workspace) {
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.bottomTab("^Positions");
  }
  await desk.run(2400);
  // SCALPER's X-Ray panel starts on its tape of orders: the panel's own switch shows X-Ray
  if (screen === "scalper") await desk.page.click(() => document.querySelector('[data-xray-panel] button[aria-pressed="false"]') ?? document.querySelector("[data-xray-panel] button"));
  // the exit last, and the clock is not run after it: the simulated clock is held, so the exit goes on working for the whole look at the
  // first screen (a Chase Exit is reduce-only: the lock does not stop it)
  await desk.post("/api/positions/chase-exit", { coin: "HYPE", fraction: 0.5 });
  await desk.page.waitFor(() => document.querySelector("[data-chase-exit-badge]") !== null || document.querySelector("[data-chase-exit-cancel]") !== null, { what: "the Chase Exit on screen" });
  return desk.page.evaluate(() => document.querySelectorAll("[data-xray-row]").length >= 2);
}

/** The dossier card of the first wallet on the X-Ray tape, with its positions and trades read. */
async function openCard() {
  // the toasts of the orders just made sit over the bottom right of the page, where a workspace's X-Ray panel can be: a click on one lets it go
  await desk.dismissToasts();
  await desk.page.click(() => document.querySelector("[data-xray-who]"));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: "the dossier card" });
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0, "the dossier and its trades");
}

const SETUP = "[data-setup]";
const openSetup = async () => {
  await desk.page.evaluate(() => document.querySelector("[data-dossier-close]")?.click());
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.frame();
};

test("everything on screen at once - a position, a Chase Exit working, a Tilt Guard lock counting down, the dossier card - holds the layout on CLASSIC and on each preset workspace at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    for (const screen of SCREENS) {
      const at = `${screen} ${width}x${height}`;
      const tape = await openEverything(screen, width, height);
      // what is meant to be there is there
      assert.ok(await desk.exists("[data-tilt-chip]"), `${at}: the Tilt Guard chip`);
      assert.ok((await desk.count("[data-close-shares]")) >= 1, `${at}: the partial close buttons`);
      // the Chase Exit shows as a task with its badge, and in the position's row as a way to cancel it: on a workspace where a panel has either
      assert.ok((await desk.count("[data-chase-exit-cancel]")) + (await desk.count("[data-chase-exit-badge]")) >= 1, `${at}: a Chase Exit working is on screen`);
      if (screen === "classic") assert.ok((await desk.count("[data-chase-exit-cancel]")) >= 1 && (await desk.count("[data-chase-exit-badge]")) >= 1, `${at}: its task and the position's row both say it works`);
      if (screen !== "clean") assert.equal(tape, true, `${at}: the X-Ray tape has rows`);
      await desk.probe(`${at} · position, Chase Exit, lock`);
      if (tape) {
        // the dossier opens in place over the tape's list, so what is under it is not asked about: the card alone is probed, and the page around it
        // does not scroll, and the card stays inside the panel it was opened over
        await openCard();
        await desk.probe(`${at} · the dossier card`, "[data-dossier]");
        const inside = await desk.page.evaluate(() => {
          const card = document.querySelector("[data-dossier]").getBoundingClientRect();
          const panel = document.querySelector("[data-xray]").getBoundingClientRect();
          return card.left >= panel.left - 1 && card.right <= panel.right + 1 && card.top >= panel.top - 1 && card.bottom <= panel.bottom + 1;
        });
        assert.equal(inside, true, `${at}: the card is inside the X-Ray panel`);
        assert.ok(await desk.exists("[data-tilt-chip]"), `${at}: the lock chip is still on the bar`);
      }
      // Setup on each of its five tabs, over all of it
      await openSetup();
      for (const tab of SETUP_TABS) {
        await goTab(tab.id);
        await desk.run(2);
        await desk.probe(`${at} · Setup · ${tab.label}`, SETUP);
      }
      await desk.key("Escape");
      await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: `${at}: Setup closed` });
    }
  }
});

/** the controls inside the areas that have no tooltip of their own or from the box around them */
const bareControls = (areas) =>
  desk.page.evaluate((list) => {
    const out = [];
    for (const area of list) {
      for (const root of document.querySelectorAll(area)) {
        for (const el of root.querySelectorAll('button, [role="tab"], [role="switch"], [role="menuitem"], select, input, textarea, [data-link-chip]')) {
          if (el.offsetParent === null) continue;
          let tip = false;
          for (let n = el; n && n !== root.parentElement; n = n.parentElement) if (n.getAttribute?.("title")) tip = true;
          // a label around a field says what the field is
          if (!tip && el.closest("label")?.textContent.trim()) tip = true;
          if (!tip) out.push(`${area} <${el.tagName.toLowerCase()}> "${(el.innerText || el.getAttribute("aria-label") || el.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 30)}"`);
        }
      }
    }
    return [...new Set(out)];
  }, areas);

test("every control the new features added has a tooltip: the partial closes and Chase Exit, the Tilt Guard chip and its block, the dossier card, the X-Ray rows' Mirror and Fade", { skip }, async () => {
  const missing = [];
  const look = async (where, areas) => missing.push(...(await bareControls(areas)).map((m) => `${where}: ${m}`));
  assert.equal(await openEverything("classic", 1920, 1080), true, "the X-Ray tape has rows");
  await openCard();
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.bottomTab("^Positions");
  await look("classic", ["[data-close-shares]", "[data-one-click-chip]", "[data-leverage-button] button", "[data-chase-card]", "[data-tilt-chip]", "[data-dossier]", "[data-xray-row]", "[data-xray-status]"]);
  // the Smart Maker form's submit buttons say LOCKED with the reason
  const locked = await desk.page.evaluate(() => [...document.querySelectorAll("main button.btn-lime, #maker-start")].filter((b) => /^LOCKED/.test(b.textContent.trim())).map((b) => b.title));
  assert.ok(locked.length >= 1 && locked.every((title) => /^Tilt Guard: new entries are locked/.test(title)), `the locked submit has the reason as its tooltip: ${JSON.stringify(locked)}`);
  await openSetup();
  await goTab("risk");
  await desk.run(2);
  await look("setup · tilt guard", ["[data-tilt-guard]"]);
  assert.deepEqual(missing, [], `controls without a tooltip:\n${missing.join("\n")}`);
});

// the badges, chips and small texts the last rebuilds added (a disabled control is left out: WCAG does not ask it to read)
const NEW_TEXTS = [
  "[data-tilt-chip]",
  "[data-tilt-chip] span",
  "[data-chase-exit-badge]",
  "[data-reduce-only-badge]",
  "[data-chase-card] [data-placement]",
  "[data-chase-exit]",
  "[data-chase-exit-cancel]",
  "[data-close-share]:not(:disabled)",
  "[data-position-slot] span",
  "[data-one-click-chip]",
  "[data-one-click-mode]",
  "[data-card-note]",
  "[data-ticket-summary] span",
  "[data-ticket-group] > div > span",
  "[data-toxicity-tag]",
  "[data-chase-strip] span",
  "[data-obi-bar] span",
  "[data-dossier-kind]",
  "[data-dossier-simulated]",
  "[data-dossier-age]",
  "[data-dossier-value]",
  "[data-dossier-totals] span",
  "[data-dossier-position] span",
  "[data-dossier-distance]",
  "[data-dossier-liq]",
  "[data-dossier-fill] span",
  "[data-dossier-footer]",
  "[data-dossier] button:not(:disabled)",
  "[data-xray-follow]",
  "[data-xray-who]",
  "[data-tilt-mode]",
  "[data-tilt-lock] span",
  "[data-tilt-summary]",
  "[data-tilt-cap] p",
  "[data-tilt-guard] button:not(:disabled)",
  "[data-tilt-guard] p",
].join(", ");

test("the new chips and badges read at WCAG AA on the dark theme: the Tilt Guard chip and its block, the CHASE EXIT and reduce-only badges, the partial close buttons, the dossier card", { skip }, async () => {
  const short = [];
  let measured = 0;
  const measure = async (where) => {
    const rows = await desk.page.evaluate(measureContrast, NEW_TEXTS);
    measured += rows.length;
    short.push(...shortOfAA(rows).map((row) => `${where}: ${JSON.stringify(row)}`));
    return rows;
  };
  for (const [width, height] of VIEWPORTS.slice(0, 2)) {
    assert.equal(await openEverything("classic", width, height), true);
    await openCard();
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.bottomTab("^Positions");
    await desk.run(4);
    const rows = await measure(`${width}x${height} desk`);
    for (const word of ["TILT LOCK", "CHASE EXIT", "WALLET", "25%"]) assert.ok(rows.some((row) => row.text.toUpperCase().includes(word)) || rows.some((row) => row.text.toUpperCase().startsWith(word.split(" ")[0])), `${word} was measured`);
    await openSetup();
    await goTab("risk");
    await desk.run(2);
    const setup = await measure(`${width}x${height} Setup · Risk`);
    assert.ok(setup.some((row) => /^(HARD|SOFT|OFF)/i.test(row.text)), "the Tilt Guard mode badge was measured");
    await desk.key("Escape");
  }
  assert.ok(measured > 60, `${measured} texts measured`);
  assert.deepEqual(short, [], `texts under AA on the dark theme:\n${short.join("\n")}`);
});
