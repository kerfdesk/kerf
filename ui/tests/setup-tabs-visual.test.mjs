// Setup in five tabs, in a real browser on the desk's simulated core: each tab at three window sizes in Basic and in Advanced
// (nothing overflows, nothing is clipped, no console error, no Error Boundary), Basic hides what Advanced shows, the search finds a
// control Basic hides and takes you to it, the last tab and level survive a reload, and the controls of the Risk & Execution and
// Workspace tabs do what they say. What a browser cannot do is said in plain words.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SETUP_CONTROLS, SETUP_TABS } from "../src/setupSearch.ts";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("setup-tabs");
});

after(async () => {
  await desk?.stop();
});

const SETUP = "[data-setup]";
const URL = () => `${desk.server.url}/?seed=42&frozen=1`;

const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.frame();
};
const goLevel = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};
const tabState = () => desk.page.evaluate(() => ({ tab: document.querySelector('[data-setup-tab-button][aria-selected="true"]')?.dataset.setupTabButton, level: document.querySelector("[data-setup-level]")?.dataset.setupLevel }));
const controlsOnPage = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] [data-setup-control]")].map((el) => el.dataset.setupControl));
/** The body of Setup does not scroll sideways, and nothing in it reaches past its right edge. */
const noSideScroll = () =>
  desk.page.evaluate(() => {
    const body = document.querySelector("[data-setup-body]");
    const box = body.getBoundingClientRect();
    const past = [...body.querySelectorAll("button, input, select, [data-setup-control]")].filter((el) => el.offsetParent !== null && el.getBoundingClientRect().right > box.right + 1.5).map((el) => el.dataset.setupControl ?? el.textContent.slice(0, 20));
    return { scroll: body.scrollWidth - body.clientWidth, past };
  });
const prefsOf = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections ?? {});
const reload = async () => {
  await desk.page.goto(URL());
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await desk.run(8);
};

const TAB_MARK = { account: "[data-setup-tab=account]", risk: "[data-setup-tab=risk]", hotkeys: "[data-hotkey-editor]", workspace: "[data-setup-tab=workspace]", feeds: "[data-setup-tab=feeds]" };

test("the five tabs at three sizes, in Basic and in Advanced: they fit, they scroll inside, nothing is clipped, no console error", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    await desk.open({ width, height });
    await openSetup();
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup] [role="tab"]')].map((el) => el.getAttribute("aria-label"))), SETUP_TABS.map((tab) => tab.label), `${width}x${height}: the five tabs, in order`);
    for (const level of ["basic", "advanced"]) {
      await goLevel(level);
      for (const tab of SETUP_TABS) {
        const at = `${width}x${height} · ${tab.label} · ${level}`;
        await goTab(tab.id);
        await desk.page.waitFor((mark) => Boolean(document.querySelector(mark)), { args: [TAB_MARK[tab.id]], what: `${tab.label} on screen` });
        // the sandbox's panels answer in a moment: wait for the tab's own content, then look
        await desk.run(2);
        await desk.probe(at, SETUP);
        const side = await noSideScroll();
        assert.deepEqual(side, { scroll: 0, past: [] }, `${at}: no horizontal scroll`);
        // the body scrolls by itself, so the tabs and the search stay where they are
        assert.ok(await desk.page.evaluate(() => document.querySelector("[data-setup-search]").getBoundingClientRect().top < 140), `${at}: the search stays at the top`);
      }
    }
  }
});

test("Basic hides what Advanced shows: every control of the index is on its tab in Advanced, and Basic keeps only the Basic ones", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openSetup();
  for (const level of ["basic", "advanced"]) {
    await goLevel(level);
    for (const tab of SETUP_TABS) {
      await goTab(tab.id);
      await desk.run(2);
      const found = new Set(await controlsOnPage());
      for (const item of SETUP_CONTROLS.filter((candidate) => candidate.tab === tab.id && !candidate.id.startsWith("hotkey:"))) {
        const shown = level === "advanced" || item.level === "basic";
        assert.equal(found.has(item.id), shown, `${level} · ${tab.label}: ${item.id} should be ${shown ? "shown" : "hidden"}`);
      }
    }
  }
  // the toxicity guard is the one the brief names: hidden in Basic, there in Advanced
  await goTab("risk");
  await goLevel("basic");
  assert.equal(await desk.exists('[data-setup-control="toxicity"]'), false);
  await goLevel("advanced");
  assert.equal(await desk.exists('[data-setup-control="toxicity"]'), true);
});

test("the search: a hit in a control Basic hides turns Advanced on, switches to its tab, scrolls to it and lights it; Enter and a click both go; Esc clears it first", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openSetup();
  await goLevel("basic");
  await goTab("account");
  // Ctrl+F is the search while Setup is open
  await desk.chord("f", "KeyF", 2, 70);
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-setup-search")), true, "Ctrl+F focuses the search");
  await desk.typeInto("[data-setup-search]", "toxicity");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="toxicity"]')), { what: "the hit" });
  const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-results] [data-setup-hit]")].map((el) => ({ id: el.dataset.setupHit, text: el.textContent.replace(/\s+/g, " ").trim() })));
  assert.equal(rows[0].id, "toxicity", "the best hit first");
  assert.match(rows[0].text, /^Toxicity Guard.*All settings$/, "the row says it is a control of All settings");
  assert.match(await desk.text("[data-setup-results]"), /risk & execution/i, "results are grouped by tab");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="toxicity"]')?.classList.contains("setup-hit"), { what: "the control lit" });
  assert.deepEqual(await tabState(), { tab: "risk", level: "advanced" });
  assert.equal(await desk.exists("[data-setup-results]"), false, "the results close");
  // it is on screen, inside the scrolling body
  const visible = await desk.page.evaluate(() => {
    const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
    const box = document.querySelector('[data-setup-control="toxicity"]').getBoundingClientRect();
    return box.top >= body.top - 1 && box.bottom <= body.bottom + 1;
  });
  assert.equal(visible, true, "scrolled into view");
  // the light goes out by itself
  await desk.page.waitFor(() => !document.querySelector('[data-setup-control="toxicity"]')?.classList.contains("setup-hit"), { what: "the light going out", timeout: 6000 });
  await desk.probe("search hit", SETUP);

  // a click goes too, and a control of the Hotkeys tab (a hotkey of the catalogue) is found by the name of its action
  await desk.typeInto("[data-setup-search]", "buy market");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="hotkey:buy_market"]')), { what: "the hotkey's hit" });
  await desk.page.click(() => document.querySelector('[data-setup-results] [data-setup-hit="hotkey:buy_market"]'));
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="buy_market"]')?.closest("[data-setup-control]")?.classList.contains("setup-hit") || document.querySelector('[data-hotkey-row="buy_market"]')?.classList.contains("setup-hit"), { what: "the row lit" });
  assert.equal((await tabState()).tab, "hotkeys");

  // the first Esc clears the search; Setup stays open; the second closes it
  await desk.typeInto("[data-setup-search]", "agent");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-results]")), { what: "results" });
  await desk.key("Escape");
  assert.equal(await desk.exists("[data-setup-results]"), false);
  assert.equal(await desk.exists(SETUP), true, "Setup is still open");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup-search]").value), "");
  // nothing found says so
  await desk.typeInto("[data-setup-search]", "qqqqqqq");
  await desk.page.waitFor(() => /Nothing in Setup matches/.test(document.querySelector("[data-setup-results]")?.textContent ?? ""), { what: "the empty answer" });
  await desk.key("Escape");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
});

test("Tilt Guard: the search finds its block by the words of its controls and takes you to Setup -> Risk & Execution, where the block shows all its controls", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openSetup();
  await goLevel("basic");
  await goTab("account");
  for (const words of ["cooldown", "losing streak", "daily max loss", "size multiplier", "tilt"]) {
    await desk.typeInto("[data-setup-search]", words);
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="tilt-guard"]')), { args: [], what: `the Tilt Guard hit for "${words}"` });
    const first = await desk.page.evaluate(() => document.querySelector("[data-setup-results] [data-setup-hit]")?.dataset.setupHit);
    assert.equal(first, "tilt-guard", `"${words}": Tilt Guard is the best hit`);
  }
  await desk.typeInto("[data-setup-search]", "cooldown");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="tilt-guard"]')), { what: "the hit" });
  const row = await desk.text('[data-setup-results] [data-setup-hit="tilt-guard"]');
  assert.match(row, /^Tilt Guard/, "the row is named by the block");
  assert.doesNotMatch(row, /All settings$/, "a Basic control: nothing turns Advanced on");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="tilt-guard"]')?.classList.contains("setup-hit"), { what: "the block lit" });
  assert.deepEqual(await tabState(), { tab: "risk", level: "basic" });
  // the controls of the block: the mode, the two daily limits, the streak, the size multiplier, the trades a day, the closing time and the cooldown
  const block = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-setup-control="tilt-guard"]');
    const text = el.textContent.replace(/\s+/g, " ");
    return {
      modes: [...el.querySelectorAll("[data-tilt-choice]")].map((b) => b.dataset.tiltChoice),
      limits: [...el.querySelectorAll("[data-tilt-limit]")].map((b) => b.dataset.tiltLimit),
      text,
      inputs: el.querySelectorAll("input").length,
    };
  });
  assert.deepEqual(block.modes, ["off", "soft", "hard"]);
  assert.deepEqual(block.limits, ["usd", "pct", "streak", "mult", "trades", "close"]);
  for (const label of ["Daily Max Loss $", "Daily Max Loss %", "Max Consecutive Losses", "Cooldown", "Revenge Size Multiplier Guard"]) assert.ok(block.text.includes(label), `the block says "${label}"`);
  assert.ok(block.inputs >= 7, `a field for each limit, the cooldown, the window and the day's hour (${block.inputs})`);
  await desk.probe("Tilt Guard found by search", SETUP);
});

test("the palette's Setup rows open Setup on the tab, or on the control and in Advanced when Basic hides it; the old MCP row still lands on the MCP panel", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, level: "basic" });
  await desk.palette("setup: risk");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-command="setup:tab:risk"]')), { what: "the Risk row" });
  await desk.key("Enter");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  assert.deepEqual(await tabState(), { tab: "risk", level: "basic" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  await desk.palette("setup: toxicity");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-command="setup:control:toxicity"]')), { what: "the Toxicity Guard row" });
  await desk.page.click(() => document.querySelector('[data-command="setup:control:toxicity"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="toxicity"]')?.classList.contains("setup-hit"), { what: "the control lit" });
  assert.deepEqual(await tabState(), { tab: "risk", level: "advanced" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // the old row
  await desk.palette("mcp panel");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-command="setup:mcp"]')), { what: "the MCP row" });
  await desk.page.click(() => document.querySelector('[data-command="setup:mcp"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="mcp"][data-setup-control] [data-mcp-panel]')), { what: "the MCP panel" });
  assert.equal((await tabState()).tab, "feeds");
});

test("the last tab and the level are remembered, and come back after a reload of the sandbox", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, level: "basic" });
  await openSetup();
  assert.deepEqual(await tabState(), { tab: "account", level: "basic" }, "a first start opens on Account & Mode, in Basic");
  await goLevel("advanced");
  await goTab("feeds");
  await desk.page.waitFor(() => {
    const setup = JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup;
    return setup?.tab === "feeds" && setup?.level === "advanced";
  }, { what: "the choice saved" });
  // `welcomed`: the tests' desk is one that has been started before (tests/desk-page.mjs), so the first-run wizard stays shut
  assert.deepEqual((await prefsOf()).setup, { v: 1, tab: "feeds", level: "advanced", welcomed: true }, "the section is saved with its version");
  await reload();
  await openSetup();
  assert.deepEqual(await tabState(), { tab: "feeds", level: "advanced" });
  assert.equal(await desk.exists("[data-setup-tab=feeds]"), true);
  // closing and opening Setup again does not forget it either
  await desk.key("Escape");
  await openSetup();
  assert.deepEqual(await tabState(), { tab: "feeds", level: "advanced" });
  // a damaged section is the default, never an error
  await desk.key("Escape");
  await desk.page.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}");
    prefs.sections.setup = { v: 9, tab: 5, level: [] };
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify(prefs));
  });
  await reload();
  await openSetup();
  assert.deepEqual(await tabState(), { tab: "account", level: "basic" });
  assert.deepEqual(desk.page.errors, []);
});

test("Account & Mode: the network, the account, the agent, the approvals and LIVE or PAPER are in Basic; the key, the saved accounts, rotating and the leverage in Advanced, and each says what the sandbox cannot do", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openSetup();
  await goTab("account");
  for (const id of ["network", "connect-wallet", "account", "account-mode", "agent", "builder-fee", "mode"]) assert.equal(await desk.exists(`[data-setup-control="${id}"]`), true, id);
  // no account yet: step 1 is the one that is open, the two after it are Locked and say what unlocks them
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] [data-rail-step]")].map((el) => [el.dataset.railStep, el.dataset.status])), [["wallet", "action"], ["agent", "locked"], ["live", "locked"]]);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-rail-step="live"]').title), /Available once the wallet and the agent are ready \(steps 1 and 2\)/);
  assert.match(await desk.text('[data-setup-control="network"]'), /testnet.*mainnet/is);
  // v1.2.0: the sandbox is on no network: TESTNET and MAINNET cannot be asked for (disabled, with the reason), a third SANDBOX segment stands there
  assert.match(await desk.text('[data-setup-control="network"]'), /testnet.*mainnet.*sandbox/is);
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="network"] button')].slice(0, 2).every((b) => b.disabled && b.getAttribute("aria-pressed") === "false")), true, "testnet and mainnet are not pressed and cannot be pressed");
  await goLevel("advanced");
  for (const id of ["fee-tier", "key-storage", "rotate-agent", "saved-accounts", "leverage"]) assert.equal(await desk.exists(`[data-setup-control="${id}"]`), true, id);
  // Advanced sections are folded, each with its one line; with no account the rotation button is off and says why
  // (owner 20.12) the leverage of a market is a setting of the ticket and the book header: Setup has one line for it, no section
  assert.equal(await desk.count("[data-account-advanced] [data-fold-toggle]"), 7, "seven folded sections, and the mainnet lock as a switch of its own");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-account-advanced] [data-fold-open]")].every((el) => el.dataset.foldOpen === "0")), true, "all of them start folded");
  const fold = (id) => desk.page.click((i) => document.querySelector(`[data-setup-control="${i}"] [data-fold-toggle]`), id);
  await fold("rotate-agent");
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="rotate-agent"] button')].find((b) => /^Rotate agent key$/.test(b.textContent.trim())).disabled), true, "no agent key to rotate yet");
  assert.match(await desk.text('[data-setup-control="rotate-agent"]'), /A private key is never imported through this page\. To trade with another agent wallet, approve its address at app\.hyperliquid\.xyz\/API\./);
  // an account is bound (the sandbox simulates it and its agent key): rotating asks first, and the sandbox says plainly that it has none to rotate
  await desk.post("/api/onboarding/account", { address: "0x00000000000000000000000000000000000000a1", name: "Main" });
  await desk.run(4);
  await desk.page.waitFor(() => [...document.querySelectorAll('[data-setup-control="rotate-agent"] button')].some((b) => /^Rotate agent key$/.test(b.textContent.trim()) && !b.disabled), { what: "the rotation button" });
  await desk.press("^Rotate agent key$", '[data-setup-control="rotate-agent"]');
  await desk.page.waitFor(() => Boolean(document.querySelector("[aria-modal=true]:not([data-setup-panel])")), { what: "the question" });
  await desk.press("Rotate$", "[aria-modal=true]:not([data-setup-panel])");
  await desk.page.waitFor(() => /rotating the agent key: not available in the sandbox/i.test(document.body.innerText), { what: "the refusal of a rotation" });
  await desk.key("Escape");
  await desk.probe("Account & Mode", SETUP);
});

test("Risk & Execution: the defaults are the Smart Maker form's, kept with their version, read back after a reload; the cap, 1-click and the switches are wired", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openSetup();
  await goTab("risk");
  await goLevel("advanced");
  for (const id of ["size-mode", "max-notional", "auto-be", "trailing", "one-click", "exec-hotkeys", "smart-maker", "toxicity", "dms", "sounds-fills"]) assert.equal(await desk.exists(`[data-setup-control="${id}"]`), true, id);
  // the size mode and the risk: the live form has them at once, the section keeps them
  await desk.press("^Risk \\$$", '[data-setup-control="size-mode"]');
  await desk.typeInto('[data-setup-control="size-mode"] input[aria-label="The dollars lost if the stop-loss fills, fees included: Risk $ mode sizes the order to it"]', "42");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.risk === "42", { what: "the default saved" });
  const trading = (await prefsOf()).trading;
  assert.equal(trading.v, 1);
  assert.equal(trading.sizing, "risk");
  assert.equal(trading.risk, "42");
  // Smart Maker defaults: the offset, the chase and the re-quote interval reach the next Smart Maker's request
  await desk.press("^join$", '[data-setup-control="smart-maker"]');
  await desk.press("^\\+1 tick$", '[data-setup-control="smart-maker"]');
  await desk.typeInto('[data-setup-control="smart-maker"] input[aria-label="How far the order may follow the touch before it stops"]', "77");
  await desk.typeInto('[data-setup-control="smart-maker"] input[aria-label="The shortest time between two re-quotes; empty keeps the engine\'s own pace"]', "900");
  await desk.press("Strict Zero-Overfill", '[data-setup-control="smart-maker"]');
  await desk.page.waitFor(() => {
    const maker = JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.maker;
    return maker?.offset === 1 && maker?.max_chase === "77" && maker?.requote_ms === "900" && maker?.strict === true;
  }, { what: "the maker defaults saved" });
  // a value the core would refuse is said and not kept
  await desk.typeInto('[data-setup-control="smart-maker"] input[aria-label="The shortest time between two re-quotes; empty keeps the engine\'s own pace"]', "5");
  assert.match(await desk.text('[data-setup-control="smart-maker"]'), /50 to 10000/);
  assert.equal((await prefsOf()).trading.maker.requote_ms, "900", "5 ms was not kept");
  await desk.typeInto('[data-setup-control="smart-maker"] input[aria-label="The shortest time between two re-quotes; empty keeps the engine\'s own pace"]', "900");
  // the cap
  await desk.typeInto('[data-setup-control="max-notional"] input', "5");
  assert.match(await desk.text('[data-setup-control="max-notional"]'), /\$10 to \$10,000,000, or empty for no cap/);
  await desk.typeInto('[data-setup-control="max-notional"] input', "1500");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.max_notional_usd === 1500, { what: "the cap saved" });
  // Auto-BE and trailing
  await desk.typeInto('[data-setup-control="auto-be"] input[aria-label="The profit, counted from the entry, at which the stop goes to breakeven"]', "1.2");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.protect?.trigger === "1.2", { what: "the trigger saved" });
  await desk.typeInto('[data-setup-control="auto-be"] input[aria-label="The profit, counted from the entry, at which the stop goes to breakeven"]', "0");
  assert.match(await desk.text('[data-setup-control="auto-be"]'), /Trigger: 0\.01 to 100%/);
  assert.equal((await prefsOf()).trading.protect.trigger, "1.2", "a trigger the popover would refuse is not kept");
  await desk.typeInto('[data-setup-control="auto-be"] input[aria-label="The profit, counted from the entry, at which the stop goes to breakeven"]', "1.2");
  // the Toxicity Guard: off, its switch and thresholds
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="toxicity"] [role="switch"]').getAttribute("aria-checked")), "false", "off by default");
  await desk.press("^Toxicity Guard", '[data-setup-control="toxicity"]');
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.toxicity?.enabled === true, { what: "the guard saved" });
  // 1-click: the switch is the order book's
  // the switch's name is the stable "1-click trading"; its state is aria-checked (v1.2.0)
  await desk.press("^1-click trading$", '[data-setup-control="one-click"]');
  // the first time it asks, with the size a click sends (src/oneClickArm.ts)
  await desk.page.waitFor(() => document.querySelector("[data-one-click-question]") !== null, { what: "the question before 1-click" });
  await desk.page.click(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.trim() === "Turn on"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === true, { what: "1-click unlocked" });
  // the switch of the page hears of it a moment after the desk: pressed before that, it would ask to turn on again
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="one-click"] [role="switch"]')?.getAttribute("aria-checked") === "true", { what: "the switch on" });
  await desk.press("^1-click trading$", '[data-setup-control="one-click"]');
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === false, { what: "1-click locked" });
  // the execution switch
  await desk.press("^Execution hotkeys$", '[data-setup-control="exec-hotkeys"]');
  await desk.page.waitFor(() => localStorage.getItem("kerf.hotkeys") === "on", { what: "the switch on" });
  await desk.press("^Execution hotkeys$", '[data-setup-control="exec-hotkeys"]');
  await desk.page.waitFor(() => localStorage.getItem("kerf.hotkeys") !== "on", { what: "the switch off" });
  // the dead man's switch asks, with what firing it does
  await desk.press("^Dead man's switch", '[data-setup-control="dms"]');
  await desk.page.waitFor(() => /turn on the dead man's switch/i.test(document.body.innerText), { what: "its confirmation" });
  await desk.press("^Cancel$", "[aria-modal=true]:not([data-setup-panel])");
  await desk.probe("Risk & Execution", SETUP);

  // after a reload the Smart Maker form starts with the defaults: in Risk $ mode with no stop-loss a key finds no size to send, where a form in dollars would have started a Smart Maker
  await desk.page.evaluate(() => localStorage.setItem("kerf.hotkeys", "on"));
  await reload();
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.sizing === "risk", { what: "the saved defaults" });
  await desk.clearRequests();
  // Ctrl+Alt+B, the Smart Maker buy (a single Shift trades nothing since v1.1.4, Alt+Shift nothing since v1.2.0)
  await desk.chord("b", "KeyB", 3, 66);
  await desk.page.waitFor(() => /hotkey not sent: no size in the smart maker form/i.test(document.body.innerText), { what: "the form in Risk $ mode" });
  assert.equal((await desk.requests("/api/chase/start")).length, 0, "nothing was started");
  assert.deepEqual(desk.page.errors, []);
});

test("Workspace: the layouts manager, what the colours mean and the reset, density, Keep Awake, the sounds, the notifications", { skip }, async () => {
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    await desk.open({ width, height });
    await openSetup();
    await goTab("workspace");
    await goLevel("advanced");
    for (const id of ["layouts", "panel-linking", "keep-awake", "density", "sounds", "notifications"]) assert.equal(await desk.exists(`[data-setup-control="${id}"]`), true, `${id} at ${width}x${height}`);
    assert.equal(await desk.count("[data-link-meaning]"), 5, "the four colours and no link");
    await desk.probe(`Workspace ${width}x${height}`, SETUP);
  }
  await desk.open({ width: 1280, height: 720 });
  await openSetup();
  await goTab("workspace");
  // the density: a real setting, the attribute of <html>, kept with its version
  assert.equal(await desk.page.evaluate(() => document.documentElement.dataset.density), "comfortable");
  const rowBefore = await desk.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--row-ladder").trim());
  assert.equal(rowBefore, "19px");
  await desk.press("^Compact$", '[data-setup-control="density"]');
  await desk.page.waitFor(() => document.documentElement.dataset.density === "compact", { what: "the compact density" });
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--row-ladder").trim()), "15px");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.density?.density === "compact", { what: "the density saved" });
  assert.deepEqual((await prefsOf()).density, { v: 1, density: "compact" });
  await desk.probe("Workspace, compact", SETUP);
  await desk.press("^Close$", SETUP);
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // the DOM ladder's rows are as tall as the density says, and the page counts with the same height
  await desk.page.evaluate(() => document.querySelector('button[title^="Show the DOM"], [data-dom-tab]')?.click());
  const dom = await desk.page.evaluate(() => {
    const row = document.querySelector("[data-ladder-row]");
    return row ? row.getBoundingClientRect().height : null;
  });
  if (dom !== null) assert.equal(dom, 15, "a compact ladder row is 15 px");
  await desk.probe("the desk, compact", undefined);
  // back to comfortable after a reload that keeps the setting
  await reload();
  assert.equal(await desk.page.evaluate(() => document.documentElement.dataset.density), "compact", "remembered across a reload");
  await openSetup();
  await goTab("workspace");
  await desk.press("^Comfortable$", '[data-setup-control="density"]');
  await desk.page.waitFor(() => document.documentElement.dataset.density === "comfortable", { what: "the comfortable density" });
  // panel links: Reset all chips to Blue
  await desk.press("^Reset all chips to Blue$", '[data-setup-control="panel-linking"]');
  await desk.page.waitFor(() => /every panel link is blue again/i.test(document.body.innerText), { what: "the reset's toast" });
  // Keep Awake is not available in a browser, and says so
  assert.match(await desk.text('[data-setup-control="keep-awake"]'), /not available|browser/i);
  // the layouts manager: Setup steps aside and the workspace's manager opens
  await desk.press("^Open the layouts manager$", '[data-setup-control="layouts"]');
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup stepped aside" });
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-ws-dialog]")), { what: "the layouts manager" });
  assert.deepEqual(desk.page.errors, []);
});

test("Feeds & MCP: the network lock, the reference feeds as a start flag with the exact command, the pulse and the news, the extensions, the MCP panel, diagnostics, About, Quit", { skip }, async () => {
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    await desk.open({ width, height });
    await openSetup();
    await goTab("feeds");
    await goLevel("advanced");
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="extensions"]')) && Boolean(document.querySelector("[data-mcp-panel]")), { what: "the extensions rows and the MCP panel" });
    for (const id of ["zero-trust", "reference-feeds", "perp-pulse", "news-to-trade", "extensions", "webhook", "mcp", "diagnostics", "about", "quit"]) assert.equal(await desk.exists(`[data-setup-control="${id}"]`), true, `${id} at ${width}x${height}`);
    // the reference feeds: one switch, and the command to copy in its Technical details
    // the feeds are a switch with a consent; the flag stays documented as the pro way, in its Technical details
    assert.match(await desk.text('[data-setup-control="reference-feeds"]'), /^Enable Read-Only Market Feeds Public quotes from Binance, Coinbase, Bybit and OKX/);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]').getAttribute("aria-checked")), "false", "off until the user agrees");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-copy-line="reference-command"]').offsetParent === null), true, "the command is inside the folded Technical details");
    assert.match(await desk.text('[data-setup-control="zero-trust"]'), /connections ✓ self-check ok/i);
    // every feature is a row with its Details folded: the technical text is not lost, it just is not shown until it is asked for
    assert.ok((await desk.count("[data-setup-body] [data-details-toggle]")) >= 10, "the rows have their Details");
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] [data-details]")].every((el) => el.dataset.detailsOpen === "0")), true, "all folded");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-allowed-hosts]").offsetParent === null), true, "the allowed hosts are inside the folded Details, off screen");
    await desk.probe(`Feeds & MCP ${width}x${height} (folded)`, SETUP);
    await desk.openDetails();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-allowed-hosts]").offsetParent !== null), true, "and on screen once the Details are open");
    assert.match(await desk.text(`[data-copy-line="reference-command"]`), /^kerf run --allow-reference-feeds$/, "the flag is documented there, as the pro way");
    assert.match(await desk.text("[data-allowed-hosts]"), /allowed hosts:/i);
    await desk.probe(`Feeds & MCP ${width}x${height} (every Details open)`, SETUP);
  }
  // in Basic the webhook is Advanced's
  await goLevel("basic");
  assert.equal(await desk.exists('[data-setup-control="webhook"]'), false);
  assert.equal(await desk.exists('[data-setup-control="extensions"]'), true);
  // the news block sends you to the webhook switch, which turns Advanced on
  await goLevel("advanced");
  assert.match(await desk.text('[data-setup-control="about"]'), /^about kerf kerf \S+ · config: /i);
  // Quit engine asks the page's own dialog
  await desk.press("^Quit engine$", '[data-setup-control="quit"]');
  await desk.page.waitFor(() => /quit engine\?/i.test(document.body.innerText), { what: "the quit dialog" });
  await desk.press("^Cancel$", "[data-overlay]");
  assert.deepEqual(desk.page.errors, []);
});
