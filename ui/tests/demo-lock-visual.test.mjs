// The lockdown of the browser sandbox (the website's /demo), in headless Chrome: the page is an isolated simulation with no way out to the
// network, so it never touches a wallet extension (window.ethereum is not even read) and never goes LIVE. Every control that would connect
// a wallet or go LIVE (the header's LIVE, Setup's Unlock & Go Live, the wallet button, the agent step, the command palette, the wallet page)
// opens one modal that says so and offers the download, and the mode stays PAPER on the sandbox. The preset `Simulated account` of the public
// demo lets a visitor walk all of Setup with no wallet. The first screen of the wow start gives the chart its room.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";

// what the page says, written out here on purpose: the test is the one place that holds the sentence the owner asked for
const DEMO_LOCK_TEXT = "This is an isolated browser simulation with no way out to the network. To connect a wallet and trade on Hyperliquid Mainnet, download the local KERF.";
const SANDBOX_LIVE_TITLE = "Live is not available in this simulation: it has no way out to the network. Download KERF to trade on Hyperliquid";

let desk;

/**
 * A wallet extension that counts what the page does to it: every READ of window.ethereum and every call of its request(). The counts live in
 * sessionStorage, so they survive a navigation and a page that reads it once is caught whichever page it was.
 */
const SPY = `(() => {
  const bump = (key) => { try { sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || 0) + 1)); } catch (e) {} };
  Object.defineProperty(window, "ethereum", {
    configurable: true,
    get() {
      bump("eth.reads");
      return { isMetaMask: true, request: async () => { bump("eth.calls"); throw new Error("the sandbox must never ask a wallet"); }, on() { bump("eth.calls"); } };
    },
  });
})();`;

before(async () => {
  if (skip) return;
  desk = await startDesk("demo-lock");
  await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SPY });
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const eth = () => desk.page.evaluate(() => ({ reads: Number(sessionStorage.getItem("eth.reads") || 0), calls: Number(sessionStorage.getItem("eth.calls") || 0) }));
const mode = () =>
  desk.page.evaluate(() => {
    const hello = window.__KERF_SANDBOX__.desk().hello();
    return [hello.exec_mode, hello.sandbox, hello.allow_mainnet_live];
  });

/** A first visit (nothing kept in the browser) at `query`; `hash` is `#connect-wallet` for the wallet page. */
async function visit({ width = 1280, height = 720, query = "", hash = "" } = {}) {
  const { page } = desk;
  page.errors.length = 0;
  await page.viewport(width, height);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(`${desk.server.url}/?seed=42&frozen=1${query}${hash}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && (document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4 || document.querySelector("[data-connect-wallet]") !== null), { what: "the desk on its simulated core" });
  await desk.run(8);
}

async function openSetup() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup, Account & Mode" });
  await desk.unfoldAccount();
}

/** What the lockdown modal says and offers, or null while it is not there. */
const modal = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-demo-lock]");
    if (!el) return null;
    const link = el.querySelector("[data-external-link]");
    const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
    const isRed = (css) => {
      const [r, g, b, a = 1] = parse(css);
      return a > 0.05 && r > 170 && g < 110 && b < 110;
    };
    const red = [el, ...el.querySelectorAll("*")].filter((node) => {
      const s = getComputedStyle(node);
      return isRed(s.color) || isRed(s.backgroundColor) || isRed(s.borderTopColor);
    }).length;
    return {
      why: el.dataset.demoLock,
      title: el.getAttribute("aria-label"),
      text: el.querySelector("[data-demo-lock-text]").textContent.trim(),
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.replace(/\s+/g, " ").trim()),
      download: link ? { url: link.dataset.externalLink, label: link.textContent.replace(/\s+/g, " ").trim() } : null,
      modal: el.getAttribute("aria-modal"),
      red,
    };
  });

const closeModal = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed" });
};

test("the sandbox never reads or calls window.ethereum: not on the page, not in the wallet steps, not on the wallet page", { skip }, async () => {
  await visit();
  // the spy is a real one: a page that is a real desk's (its core says it is not the sandbox) does read it
  assert.deepEqual(await eth(), { reads: 0, calls: 0 }, "nothing at load");
  await openSetup();
  assert.deepEqual(await eth(), { reads: 0, calls: 0 }, "nothing when Setup draws its wallet step");
  // step 1: the wallet button is there and opens the modal; the public address is the other way in, and binds the simulated account
  assert.equal(await desk.has("^Connect browser wallet", "[data-setup-tab=account]"), true);
  await desk.press("^Connect browser wallet", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector('[data-demo-lock="wallet"]') !== null, { what: "the modal for the wallet button" });
  await closeModal();
  await desk.typeInto("[data-address-field]", "0x00000000000000000000000000000000000000c9");
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3" });
  // step 2, not verified: its button opens the modal instead of asking a wallet (or a browser) for anything
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "hello" ? { ...message, agent_approved: false } : message);
    const core = window.__KERF_SANDBOX__.desk();
    core.send(core.hello());
  });
  await desk.page.waitFor(() => document.querySelector("[data-no-wallet]") !== null, { what: "the agent step that needs its approval" });
  await desk.press("^Open Setup in your browser", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector('[data-demo-lock="wallet"]') !== null, { what: "the modal for the approval" });
  await closeModal();
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  // the wallet page (#connect-wallet) of the sandbox says there is no wallet to connect and offers the download
  await visit({ hash: "#connect-wallet" });
  await desk.page.waitFor(() => document.querySelector("[data-demo-lock-page]") !== null, { what: "the wallet page of the sandbox" });
  assert.equal(await desk.text("[data-demo-lock-page] p"), DEMO_LOCK_TEXT);
  assert.equal(await desk.exists("[data-connect-done]"), false, "it never says the account is set up");
  assert.equal(await desk.has("^Download KERF", "[data-demo-lock-page]"), true);
  assert.equal(await desk.has("Connect wallet & approve", "[data-connect-wallet]"), false, "no button that connects");
  // none of it touched the wallet: not a read of window.ethereum, not a call of request()
  assert.deepEqual(await eth(), { reads: 0, calls: 0 }, "the wallet extension was never read nor called");
  assert.equal((await desk.requests("/api/onboarding/connect-link")).length + (await desk.requests("/api/onboarding/typed-data")).length + (await desk.requests("/api/onboarding/submit")).length, 0);
  assert.deepEqual(errors(), []);
  // control: the same Setup on a page that is a real desk's reads window.ethereum (the spy sees it), so the zero above means something
  await visit({ query: "&account=1" });
  await desk.asRealDesk();
  await openSetup();
  assert.ok((await eth()).reads >= 1, "a real desk's wallet step does read the page's wallet");
});

for (const [width, height] of SIZES) {
  test(`${width}x${height}: LIVE in the header, Unlock & Go Live, the wallet button and the palette each open one modal with the download, and the mode stays PAPER`, { skip }, async () => {
    await visit({ width, height, query: "&account=1" });
    assert.deepEqual(await mode(), ["paper", true, false]);
    // the header's LIVE: its tooltip says why, a click opens the modal, nothing is sent
    const liveTitle = await desk.page.evaluate(() => [...document.querySelectorAll('header [aria-label="Execution mode"] button')].find((b) => /^live$/i.test(b.textContent.trim())).title);
    assert.equal(liveTitle, SANDBOX_LIVE_TITLE);
    await desk.clearRequests();
    await desk.press("^LIVE$", "header");
    await desk.page.waitFor(() => document.querySelector('[data-demo-lock="live"]') !== null, { what: "the modal for LIVE" });
    const shown = await modal();
    assert.equal(shown.text, DEMO_LOCK_TEXT, "the one sentence, whole");
    assert.equal(shown.title, "Simulation only");
    assert.equal(shown.modal, "true");
    // v1.2.1: the cross in the head is drawn (no letter): its name is its aria-label
    assert.deepEqual(shown.buttons, ["", "Close", "Download KERF"], "the dialog's close button, Close and the download, nothing else");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-demo-lock] [data-demo-lock-x]").getAttribute("aria-label")), "Close");
    assert.deepEqual(shown.download, { url: "https://github.com/kerfdesk/kerf/releases/latest", label: "Download KERF" }, "a direct button to the download");
    assert.equal(shown.red, 0, "not red: the visitor did nothing wrong");
    await desk.settled();
    await desk.probe(`the lockdown modal at ${width}x${height}`, "[data-demo-lock]");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-demo-lock]").getBoundingClientRect().bottom <= window.innerHeight), true, "the modal is on screen");
    // the download button opens the releases page in a new tab (no anchor in the page: the desk's own link logic)
    await desk.page.evaluate(() => {
      window.__OPENED__ = [];
      window.open = (...args) => (window.__OPENED__.push(args), null);
    });
    await desk.press("^Download KERF", "[data-demo-lock]");
    assert.deepEqual(await desk.page.evaluate(() => window.__OPENED__), [["https://github.com/kerfdesk/kerf/releases/latest", "_blank", "noopener,noreferrer"]]);
    // Close, Esc and a click outside all shut it
    await desk.press("^Close$", "[data-demo-lock]");
    await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "Close" });
    await desk.press("^LIVE$", "header");
    await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") !== null, { what: "the modal again" });
    await closeModal();
    assert.deepEqual(await mode(), ["paper", true, false], "still the sandbox, still PAPER");
    assert.equal((await desk.requests("/api/session")).length + (await desk.requests("/api/live/unlock")).length, 0, "nothing was sent to switch the mode");
    // Setup, step 3: the unlock button is the same modal; Esc closes the modal and leaves Setup where it is
    await openSetup();
    assert.equal(await desk.has("^Unlock & go live on mainnet$", "[data-setup-tab=account]"), true, "the button is there: the visitor sees the step");
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector('[data-demo-lock="unlock"]') !== null, { what: "the modal for the unlock" });
    assert.equal(await desk.exists("[data-unlock-dialog]"), false, "the unlock dialog is never opened");
    assert.equal((await modal()).text, DEMO_LOCK_TEXT);
    await closeModal();
    assert.equal(await desk.exists("[data-setup]"), true, "Esc closed the modal only");
    // the mainnet lock switch of Advanced is the same
    await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="mainnet-lock"]') !== null, { what: "the mainnet lock row" });
    // the card of the fee tier comes when it is read, above these rows: the click waits until they stand
    await desk.page.waitFor(
      () => {
        const at = Math.round(document.querySelector('[data-setup-control="mainnet-lock"] [role=switch]').getBoundingClientRect().y);
        const stands = document.querySelector("[data-fee-tier-card]") !== null && window.__lockRowAt === at;
        window.__lockRowAt = at;
        return stands;
      },
      { what: "the rows of Advanced to stand" },
    );
    await desk.page.click(() => document.querySelector('[data-setup-control="mainnet-lock"] [role=switch]'));
    await desk.page.waitFor(() => document.querySelector('[data-demo-lock="unlock"]') !== null, { what: "the modal for the lock switch" });
    await closeModal();
    await desk.press("^Close$", "[data-overlay]");
    // the command palette: Unlock Live Mode opens the modal, not Setup
    await desk.palette("unlock live");
    assert.equal((await desk.paletteRows())[0].id, "go-live");
    await desk.key("Enter");
    await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") !== null, { what: "the modal from the palette" });
    assert.equal(await desk.exists("[data-setup]"), false, "the palette did not open Setup");
    await closeModal();
    assert.deepEqual(await mode(), ["paper", true, false]);
    assert.equal((await desk.requests("/api/live/unlock")).length + (await desk.requests("/api/session")).length, 0);
    assert.deepEqual(await eth(), { reads: 0, calls: 0 });
    assert.deepEqual(errors(), []);
  });
}

test("the wallet button of a sandbox with no account opens the same modal", { skip }, async () => {
  await visit({ query: "&account=0" });
  await openSetup();
  await desk.press("^Connect browser wallet", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector('[data-demo-lock="wallet"]') !== null, { what: "the modal" });
  assert.equal((await modal()).text, DEMO_LOCK_TEXT);
  assert.deepEqual((await modal()).download, { url: "https://github.com/kerfdesk/kerf/releases/latest", label: "Download KERF" });
  assert.deepEqual(await mode(), ["paper", true, false]);
  assert.deepEqual(await eth(), { reads: 0, calls: 0 });
  assert.deepEqual(errors(), []);
});

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the preset Simulated account shows all of Setup with no wallet, the VIP Fee Tier card included`, { skip }, async () => {
    await visit({ width, height, query: "&account=1" });
    await openSetup();
    // the account is the simulated one, connected, with its tier (step 3 is the one on show: the wallet step is one click on its tile)
    await desk.page.click(() => document.querySelector('[data-rail-step="wallet"]'));
    await desk.page.waitFor(() => document.querySelector("[data-account-name]") !== null, { what: "the account profile" });
    assert.equal(await desk.text("[data-account-name]"), "Simulated account");
    assert.match(await desk.text('[data-account-badge="connected"]'), /Connected$/);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-rail-step]")].map((s) => [s.dataset.railStep, s.dataset.status])), [["wallet", "ready"], ["agent", "ready"], ["live", "action"]], "the wallet and the agent are done, the third step is the one that is left");
    // the VIP Fee Tier card (All settings): Standard 0.5 bps, the code KERF takes it to 0.0 bps
    await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
    await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the VIP Fee Tier card" });
    const card = await desk.text("[data-fee-tier-card]");
    assert.match(card, /^VIP Fee Tier/);
    assert.match(card, /0\.5 bps/);
    assert.match(card, /Referral code KERF/);
    // what the code does to the fee is in the card's rules (folded under "How the fee works", still in the page)
    const rules = await desk.page.evaluate(() => document.querySelector("[data-fee-rules]").textContent);
    assert.match(rules, /such an order pays KERF 0\.5 bps/);
    assert.match(rules, /bound to the code KERF pays KERF nothing/);
    assert.equal(await desk.has("^Apply Code KERF$", "[data-fee-tier-card]"), true);
    // binding the code is a signature the sandbox cannot make: the button opens the modal, nothing is sent
    await desk.clearRequests();
    await desk.press("^Apply Code KERF$", "[data-fee-tier-card]");
    await desk.page.waitFor(() => document.querySelector('[data-demo-lock="wallet"]') !== null, { what: "the modal for the code" });
    assert.equal((await desk.requests("/api/referral/apply")).length, 0);
    await closeModal();
    await desk.probe(`Account & Mode with the simulated account at ${width}x${height}`, "[data-setup]");
    // every tab of Setup opens and draws, Basic and Advanced, with no wallet
    for (const level of ["basic", "advanced"]) {
      await desk.page.click((l) => document.querySelector(`[data-setup] [data-level="${l}"]`), level);
      for (const tab of ["account", "risk", "hotkeys", "workspace", "feeds"]) {
        await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
        // the Hotkeys tab is the hotkey editor: it has no data-setup-tab root of its own
        await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true" && (t === "hotkeys" ? document.querySelector("[data-setup-body]") !== null : document.querySelector(`[data-setup-tab=${t}]`) !== null), { args: [tab], what: `the ${tab} tab` });
        await desk.run(2);
      }
    }
    assert.deepEqual(await mode(), ["paper", true, false]);
    assert.deepEqual(await eth(), { reads: 0, calls: 0 });
    assert.deepEqual(errors(), []);
  });
}

test("the preset account is the public demo's start only: the plain sandbox has none, ?account=1 asks for it and ?account=0 refuses it", { skip }, async () => {
  await visit();
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().account), null, "the sandbox of the tests starts with no account");
  await visit({ query: "&account=1" });
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().accounts.map((a) => a.name)[0]), "Simulated account");
  assert.match(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().account), /^0x[0-9a-f]{40}$/);
  await visit({ query: "&account=0" });
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().account), null);
});

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the wow start opens on the candles with the Perp Pulse card folded, so the chart has the room; a visitor's own choice wins`, { skip }, async () => {
    await visit({ width, height, query: "&wow=1" });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.page.waitFor((s) => Boolean(document.querySelector(s)?.dataset.chartPaneSize), { args: [CHART], what: "the chart, on its candles from the first screen" });
    assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.pulseChart")), "candles");
    if (height < 760) {
      // v1.2.1: a window this short gives the card's row to the chart too (the card is back from 1366x768 up)
      await desk.run(4);
      assert.equal(await desk.exists("[data-perp-pulse]"), false, "no Perp Pulse card on the first screen of a short window");
      const pane = await desk.page.evaluate((s) => Number(document.querySelector(s).dataset.chartPaneSize.split("x")[1]), CHART);
      assert.ok(pane >= 200, `the chart's candle pane is ${pane}px tall at ${width}x${height}`);
      await desk.probe(`the first screen of the wow start at ${width}x${height}`);
      assert.deepEqual(errors(), []);
      return;
    }
    // the card is a title row: no venue row, one switch
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen), "no");
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-pulse-venue]")].filter((r) => r.offsetParent !== null).length), 0, "no venue row on the first screen");
    const folded = await desk.page.evaluate((s) => ({ card: document.querySelector("[data-perp-pulse]").getBoundingClientRect().height, pane: Number(document.querySelector(s).dataset.chartPaneSize.split("x")[1]) }), CHART);
    assert.ok(folded.card < 60, `the folded card is one row: ${folded.card}px`);
    assert.ok(folded.pane >= (height >= 1000 ? 300 : 140), `the chart's candle pane is ${folded.pane}px tall at ${width}x${height}`);
    await desk.probe(`the first screen of the wow start at ${width}x${height}`);
    // one click opens it, and the choice is the visitor's (kept in this browser)
    await desk.press("^Show$", "[data-perp-pulse]");
    await desk.page.waitFor(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen === "yes" && document.querySelectorAll("[data-pulse-venue]").length >= 4, { what: "the venues" });
    assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.perpPulse")), "open");
    assert.equal(await desk.has("^Hide$", "[data-perp-pulse]"), true);
    // a visitor who kept it open on an earlier visit finds it open on the next wow start
    await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&wow=1`);
    await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk again" });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.page.waitFor(() => document.querySelector("[data-perp-pulse]") !== null, { what: "the card" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen), "yes", "the visitor's own choice wins");
    assert.deepEqual(errors(), []);
  });
}

test("the plain sandbox keeps its defaults: the Perp Pulse card is folded to its one line (v1.2.0: the chart has the room) and the wow start's presets are not written", { skip }, async () => {
  // a window with room for the card (a 1280x720 one leaves it out: v1.2.1)
  await visit({ width: 1920, height: 1080 });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => document.querySelector("[data-perp-pulse]") !== null, { what: "the card" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-perp-pulse]").dataset.pulseOpen), "no", "folded to one line by default");
  // and nothing is written for it: the folded line is the default, not a preset of the wow start
  assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.perpPulse")), null, "no preset of the wow start");
  assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.pulseChart")), null, "no preset of the wow start");
  assert.deepEqual(errors(), []);
});
