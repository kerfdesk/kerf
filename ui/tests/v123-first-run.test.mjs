// v1.2.3, the newcomer's first minutes, in headless Chrome on the desk's simulated core:
//  - a first start shows the live desk at once and opens no dialog over it; the desk is on the CLEAN workspace (nothing of the person's was saved),
//    it is remembered that the desk was welcomed, and the CONNECT WALLET chip is the way in to the wizard;
//  - a workspace that was saved is never touched by a first start; the sandbox of /demo keeps its own first screen;
//  - the market search looks in every class and the class tabs keep their counts; pressing a class after typing narrows the search to it;
//  - the line under the ticket's button says what pressing it does until the session has an order, on a PAPER desk only;
//  - a fresh desk opens on BTC (the sandbox of a visitor too); a page with a seed keeps HYPE, and ?coin= asks for another;
// (Connect your AI on a PAPER desk, with its one Turn on button, is in v123-connect-ai-visual.test.mjs.)
// Every test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-first-run");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const settings = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections ?? {});
const cockpit = () => desk.page.evaluate(() => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit ?? null);
const waitCockpit = (mode) => desk.page.waitFor((m) => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === m, { args: [mode], what: `the ${mode} workspace` });
const FIRST = "?seed=42&frozen=1&firstrun=1";

// ---------------------------------------------------------------------------------------------
// the first start

test("a first start shows the live desk on the CLEAN workspace with no dialog over it, once; the CONNECT WALLET chip opens the wizard", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await waitCockpit("clean");
  await desk.run(8);
  // no dialog of any kind over the desk, and the desk is there to be used
  assert.equal(await desk.exists("[data-connect-wizard]"), false, "no wizard");
  assert.equal(await desk.exists("[data-setup]"), false, "no Setup");
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[role=dialog], [aria-modal=true]").length), 0, "no dialog at all");
  assert.ok((await desk.count("[data-market-row]")) > 0, "the markets are listed");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-workspace-name]")?.dataset.workspaceName), "Clean");
  // the desk was welcomed (so it happens once) and the workspace is the person's from now on
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  const saved = await settings();
  assert.equal(saved.setup.welcomed, true);
  assert.equal(saved.workspace?.name, "Clean", "the CLEAN workspace is saved as the desk's own");
  // the chip is the way in; on a PAPER desk, which needs no wallet, it is an outline and not the brightest thing of the screen (v1.3)
  const chip = await desk.page.evaluate(() => { const b = document.querySelector("[data-hdr-account]"); return { state: b?.dataset.accountState, tone: b?.dataset.accountTone, lime: b?.classList.contains("btn-lime") }; });
  assert.deepEqual(chip, { state: "none", tone: "quiet", lime: false });
  await desk.press("^Connect wallet$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "mode", { what: "the wizard on its first step" });
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") === null, { what: "the wizard closed" });
  // the same page again: the same workspace, no dialog, nothing re-decided
  await desk.page.goto(`${desk.server.url}/${FIRST}`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-workspace]") !== null, { what: "the desk again" });
  await desk.run(8);
  assert.equal(await cockpit(), "clean");
  assert.equal(await desk.exists("[data-connect-wizard]"), false);
  assert.deepEqual(errors(), []);
});

test("CLEAN is left with its own switch: the desk goes back to the page the person had (the factory page) in one click", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await waitCockpit("clean");
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await waitCockpit("none");
  await desk.page.waitFor(() => document.querySelector('nav[aria-label="Main tabs"] [role="tab"]') !== null, { what: "the classic page" });
  assert.deepEqual(errors(), []);
});

test("a workspace the person saved is never touched by a first start (and the desk is welcomed all the same)", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await waitCockpit("clean");
  // the person picks another one ...
  await desk.press("^Scalper$", "[data-cockpit-switch]");
  await waitCockpit("scalper");
  await desk.page.waitFor(() => /scalper/i.test(JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.workspace?.name ?? ""), { what: "the choice saved" });
  // ... and the settings forget that the desk was welcomed (an older profile, a copied folder): a first start again, with a workspace on file
  await desk.page.evaluate(() => {
    const doc = JSON.parse(localStorage.getItem("kerf.sandbox.prefs"));
    doc.sections.setup = { ...doc.sections.setup, welcomed: false };
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify(doc));
  });
  await desk.page.goto(`${desk.server.url}/${FIRST}`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-workspace]") !== null, { what: "the desk again" });
  await desk.run(8);
  assert.equal(await cockpit(), "scalper", "the saved workspace stays");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "welcomed" });
  assert.equal(await desk.exists("[data-connect-wizard]"), false);
  assert.deepEqual(errors(), []);
});

test("the sandbox of /demo keeps its own first screen: no first-start rule without ?firstrun=1", { skip }, async () => {
  const { page } = desk;
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${desk.server.url}/?seed=42&frozen=1`, { labs: false });
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 2, { what: "the classic page of /demo" });
  await desk.run(8);
  assert.equal(await cockpit(), "none");
  assert.equal(await desk.exists("[data-connect-wizard]"), false);
  assert.equal(await desk.exists("[data-workspace]"), false, "no workspace of panels: the page is the factory page");
  assert.equal((await settings()).setup?.welcomed ?? false, false, "nothing was decided for a visitor");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// the market a fresh desk opens on

/** The page of a visitor: no clock held by a seed, nothing stored, `query` on its address. Resolves with the market the desk opened on. */
async function visitor(query) {
  const { page } = desk;
  await page.viewport(1600, 900);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => localStorage.clear());
  // (the desk of v1.2.3, as every test of its screens asks for: the market list this reads is a part of it)
  await page.goto(`${desk.server.url}/?frozen=1&desk=classic${query}`, { labs: false });
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-market-row][data-active]") !== null && document.querySelector("[data-ticket-action] button") !== null, { what: "the desk with a market open", timeout: 30_000 });
  await desk.run(8);
  return desk.page.evaluate(() => ({
    row: document.querySelector("[data-market-row][data-active]")?.getAttribute("data-market-row") ?? null,
    button: document.querySelector("[data-ticket-action] button")?.innerText.replace(/\s+/g, " ") ?? "",
    tab: document.querySelector('[data-market-class][aria-pressed="true"]')?.getAttribute("data-market-class") ?? null,
    tabs: [...document.querySelectorAll("[data-market-class]")].map((b) => b.getAttribute("data-market-class")),
    growth: /\bgrowth\b/i.test(document.querySelector("main")?.innerText ?? ""),
  }));
}

test("a fresh desk opens on BTC: no HIP-3 chips on its first screen, the list on the Crypto tab with the HIP-3 tab beside it, the ticket on BTC", { skip }, async () => {
  const first = await visitor("");
  assert.equal(first.row, "BTC", "the market that is open");
  assert.match(first.button, /BTC/, "the ticket's button names it");
  assert.equal(first.growth, false, "no GROWTH chip: nothing of HIP-3 on the first screen");
  assert.equal(first.tab, "crypto", "the list follows the open market");
  assert.deepEqual(first.tabs, ["hip3", "crypto", "spot"], "the HIP-3 tab and the others keep their order");
  assert.deepEqual(errors(), []);
});

test("an address can still ask for another market, and a fixture with a seed keeps HYPE, the market the tests are written on", { skip }, async () => {
  assert.equal((await visitor("&coin=ETH")).row, "ETH");
  assert.equal((await visitor("&seed=42")).row, "HYPE", "a seeded fixture: HYPE");
  assert.equal((await visitor("&seed=42&coin=BTC")).row, "BTC", "and an address can still ask");
  assert.equal((await visitor("&coin=NOT-A-MARKET")).row, "HYPE", "a market the simulation does not list is not opened (the page's own default stands)");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// the market search

test("the market search looks in every class while it has text; the class tabs keep their counts; a class pressed after typing narrows it; clearing returns to the tab", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  const SEARCH = 'input[aria-label="Search market"]';
  const classes = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-market-class]")].map((b) => [b.dataset.marketClass, b.getAttribute("aria-pressed"), b.textContent.replace(/\s+/g, " ").trim()]));
  const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-market-row]")].map((r) => r.getAttribute("data-market-row")));
  await desk.press("^HIP-3", "[data-market-classes]");
  await desk.page.waitFor(() => document.querySelector('[data-market-class="hip3"]')?.getAttribute("aria-pressed") === "true", { what: "the HIP-3 tab" });
  const before = await classes();
  const hip3Rows = await rows();
  assert.ok(hip3Rows.length > 0 && !hip3Rows.includes("BTC"), "BTC is a Crypto market: it is not in the HIP-3 list");
  // typing finds BTC, in the Crypto class, with the HIP-3 tab on
  await desk.typeInto(SEARCH, "BTC");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-market-row]")].some((r) => r.getAttribute("data-market-row") === "BTC"), { what: "BTC found from the HIP-3 tab" });
  const found = await classes();
  assert.deepEqual(found.map((c) => [c[0], c[2]]), before.map((c) => [c[0], c[2]]), "the counts of the three classes are the same as before");
  assert.deepEqual(found.map((c) => c[1]), ["false", "false", "false"], "no class is lit: the list is not one class's");
  // pressing a class after typing narrows the search to it
  await desk.press("^HIP-3", "[data-market-classes]");
  await desk.page.waitFor(() => ![...document.querySelectorAll("[data-market-row]")].some((r) => r.getAttribute("data-market-row") === "BTC"), { what: "BTC gone: the search is in HIP-3 only" });
  assert.equal((await classes())[0][1], "true");
  // typing again widens it
  await desk.typeInto(SEARCH, "BTC ");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-market-row]")].some((r) => r.getAttribute("data-market-row") === "BTC"), { what: "BTC found again" });
  // clearing the text returns to the tab
  await desk.typeInto(SEARCH, "");
  await desk.page.waitFor(() => document.querySelector('[data-market-class="hip3"]')?.getAttribute("aria-pressed") === "true", { what: "the tab is lit again" });
  assert.deepEqual(await rows(), hip3Rows, "the HIP-3 list as it was");
  // a word that is nowhere says so, without sending the person to another class
  await desk.typeInto(SEARCH, "zzzzqq");
  await desk.page.waitFor(() => document.querySelector('[data-empty-state="markets"]') !== null, { what: "the empty state" });
  assert.match(await desk.text('[data-empty-state="markets"]'), /^No market matches "zzzzqq"\s*Check the spelling\.\s*Clear search$/i);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------------------
// the first order's hint

test("until the session has an order the line under the ticket's button says what pressing it does; on a PAPER desk only", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.asRealDesk();
  await desk.run(8);
  const WORDS = "Press the button: a Paper order, nothing is sent.";
  const line = () => desk.page.evaluate(() => ({ hint: document.querySelector("[data-ticket-action] [data-ticket-first-hint]")?.textContent ?? null, note: document.querySelector("[data-ticket-action] [data-exec-note]")?.textContent ?? null }));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-action] [data-ticket-first-hint]") !== null, { what: "the first-order hint" });
  assert.deepEqual(await line(), { hint: WORDS, note: null });
  // the order: the hint goes, the usual note of a PAPER desk comes back
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await desk.run(10);
  await desk.page.waitFor(() => document.querySelector("[data-ticket-action] [data-ticket-first-hint]") === null && document.querySelector("[data-ticket-action] [data-exec-note]") !== null, { what: "the usual note after the first order" });
  assert.deepEqual(await line(), { hint: null, note: "Paper: fills on real market data" });
  assert.deepEqual(errors(), []);
});

test("a LIVE desk has no first-order line (nothing in it would be true), and the sandbox has its chip instead", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  // the sandbox: its own chip says what it is
  await desk.run(8);
  assert.equal(await desk.exists("[data-ticket-first-hint]"), false, "the sandbox says nothing of this");
  // a desk that says it is LIVE
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, sandbox: false, exec_mode: "live", mode: "live" } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  });
  await desk.page.waitFor(() => !document.querySelector("[data-sandbox-status], [data-sandbox-chip]"), { what: "the page to take the desk for a real one" });
  await desk.run(8);
  assert.equal(await desk.exists("[data-ticket-first-hint]"), false, "a LIVE desk never says 'simulated'");
  assert.equal(await desk.page.evaluate(() => /simulated order/i.test(document.querySelector("[data-ticket-action]")?.innerText ?? "")), false);
  assert.deepEqual(errors(), []);
});
