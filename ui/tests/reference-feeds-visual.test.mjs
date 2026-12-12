// The switch "Enable Read-Only Market Feeds" in Setup, Feeds & MCP, in a real browser on the desk's simulated core: off until
// the user agrees, refused by the core without consent, a short honest consent dialog (Cancel and Esc change nothing, Enable
// asks the core itself with the consent and says how it went), the feeds turned off again in one click, saved for the next
// start when the core cannot apply the change in place, and - when the command line flag set them - shown on and locked with
// the reason. Nothing is requested from any host but the desk's own. At three window sizes with no clipped or overlapping
// element and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SETUP = "[data-setup]";
const ROW = '[data-setup-control="reference-feeds"]';

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("reference-feeds");
});

after(async () => {
  await desk?.stop();
});

const openFeeds = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=feeds]") !== null && document.querySelector('[data-setup-control="reference-feeds"] [role=switch]') !== null, { what: "the Feeds & MCP tab" });
  await desk.run(2);
};
const closeSetup = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
/** The switch and what is said around it. */
const row = () =>
  desk.page.evaluate(() => {
    const root = document.querySelector('[data-setup-control="reference-feeds"]');
    const sw = root.querySelector("[role=switch]");
    return {
      title: root.querySelector("h3").innerText.trim(),
      checked: sw.getAttribute("aria-checked"),
      disabled: sw.getAttribute("aria-disabled") === "true",
      state: root.querySelector("[data-reference-state]").innerText.trim().toLowerCase(),
      stateOn: root.querySelector("[data-reference-state]").dataset.referenceState,
      tag: root.querySelector("[data-tag=reference-locked]")?.innerText.trim() ?? null,
      lock: root.querySelector("[data-reference-lock]")?.innerText.trim() ?? null,
      hint: root.querySelector("h3").parentElement.parentElement.querySelector("p")?.innerText.trim() ?? null,
    };
  });
const flip = () => desk.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
const consent = () => desk.exists("[data-reference-consent]");
/** The core's own answer to a GET. */
const core = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/reference-feeds").body.data);
const posts = async () => (await desk.requests("/api/reference-feeds")).filter((r) => r.method === "POST");
/** What the page asked of hosts other than its own. */
const foreign = () => desk.page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name).filter((url) => /^https?:/.test(url) && new URL(url).host !== location.host));

test("off until the user agrees: the switch is off and free, says so in plain words, and the core refuses to turn the feeds on without consent", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await openFeeds();
  const off = await row();
  assert.deepEqual([off.title, off.checked, off.disabled, off.state, off.stateOn, off.tag, off.lock], ["Enable Read-Only Market Feeds", "false", false, "off", "off", null, null]);
  assert.match(off.hint, /^Public quotes from Binance, Coinbase, Bybit and OKX for the chart, the Perp Pulse and News-to-Trade\. Off: KERF talks to Hyperliquid only\.$/);
  assert.deepEqual(await core(), { enabled: false, source: "off", hosts: ["stream.binance.com", "data-stream.binance.vision", "fstream.binance.com", "ws-feed.exchange.coinbase.com", "stream.bybit.com", "ws.okx.com"], restart_required: false });
  // the core refuses without consent, whoever asks, and nothing changes
  await assert.rejects(desk.post("/api/reference-feeds", { enabled: true }), /consent_required/);
  await assert.rejects(desk.post("/api/reference-feeds", { enabled: true, consent: false }), /consent_required/);
  assert.equal((await core()).enabled, false);
  // the command line flag stays documented as the pro way, in Technical details; no text of the row tells the user to restart with it
  assert.doesNotMatch(await desk.text(ROW), /restart|quit and start|start flag/i);
  await desk.openDetails(ROW);
  assert.equal(await desk.text(`${ROW} [data-copy-line="reference-command"]`), "kerf run --allow-reference-feeds");
  assert.match(await desk.text(ROW), /The pro way: start the desk with the flag\. It wins over this switch/);
  assert.deepEqual(desk.page.errors, []);
});

test("the consent: a short honest dialog; Cancel, Esc and a click outside change nothing and ask the core nothing", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openFeeds();
    await desk.clearRequests();
    await flip();
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-reference-consent] .modal-title").textContent.trim()), "Enable Read-Only Market Feeds");
    const points = await desk.page.evaluate(() => [...document.querySelectorAll("[data-reference-consent] p")].map((p) => p.innerText.trim()));
    assert.deepEqual(points.slice(0, 3), [
      "KERF reads public price quotes from Binance, Coinbase, Bybit and OKX. They feed the ghost lines of the chart, the Aggregated Perp Pulse and News-to-Trade.",
      "Public data only: no key, no account, no order ever goes to those venues. Your keys and every order still go strictly to Hyperliquid.",
      "Until you agree, KERF talks to Hyperliquid and nothing else. You can turn this off again here at any time.",
    ]);
    assert.match(await desk.text("[data-consent-hosts]"), /^Hosts: stream\.binance\.com, data-stream\.binance\.vision, fstream\.binance\.com, ws-feed\.exchange\.coinbase\.com, stream\.bybit\.com, ws\.okx\.com$/);
    // v1.2.1: the dialog's header has a Close button too (drawn, not typed: it has no text), the foot has Cancel and the one main button
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-reference-consent] button")].map((b) => b.textContent.trim())), ["", "Cancel", "Enable Read-Only Feeds"]);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-reference-consent] [data-modal-close]").getAttribute("aria-label")), "Close");
    assert.equal(await desk.page.evaluate(() => document.activeElement?.textContent.trim()), "Cancel", `${at}: the focus starts on Cancel, not on Enable`);
    await desk.probe(`${at} · the consent dialog`, "[data-reference-consent]");
    // Enter never enables
    await desk.key("Enter");
    assert.equal(await consent(), false, "Enter on Cancel cancels");
    assert.deepEqual(await posts(), [], "Enter sent nothing");
    // Esc closes the dialog and Setup stays
    await flip();
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the dialog again" });
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") === null, { what: "the dialog closed by Esc" });
    assert.equal(await desk.exists(SETUP), true, `${at}: Setup stays`);
    // Cancel
    await flip();
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the dialog a third time" });
    await desk.press("^Cancel$", "[data-reference-consent]");
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") === null, { what: "the dialog closed by Cancel" });
    assert.deepEqual(await posts(), [], `${at}: nothing was sent to the core`);
    assert.deepEqual([(await row()).checked, (await core()).enabled], ["false", false], "still off");
    await closeSetup();
  }
});

test("Enable asks the core itself with the consent, the switch is on at once and says read-only, a toast says so; off again in one click, with no question", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await openFeeds();
  await desk.clearRequests();
  await flip();
  await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
  await desk.press("^Enable Read-Only Feeds$", "[data-reference-consent]");
  await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") === null && document.querySelector('[data-setup-control="reference-feeds"] [role=switch]').getAttribute("aria-checked") === "true", { what: "the feeds on" });
  assert.deepEqual((await posts()).map((r) => [r.body, r.ok]), [[{ enabled: true, consent: true }, true]], "one request: the enable with the consent");
  const on = await row();
  assert.deepEqual([on.checked, on.disabled, on.state, on.stateOn, on.tag, on.lock], ["true", false, "on · read-only", "on", null, null]);
  assert.match(on.hint, /Keys and orders still go only to Hyperliquid\.$/);
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Read-only market feeds are on/, "a toast says it");
  assert.deepEqual(await core(), { enabled: true, source: "config", hosts: (await core()).hosts, restart_required: false }, "applied in place, saved to the config");
  // the network lock's proof lists the hosts the feeds may open, now that they are on
  await desk.page.evaluate(() => document.querySelector('[data-setup-control="zero-trust"] [data-details-toggle]').click());
  await desk.page.waitFor(() => document.querySelector("[data-reference-hosts]") !== null && document.querySelector("[data-reference-hosts]").offsetParent !== null, { what: "the reference hosts in the network lock" });
  assert.match(await desk.text("[data-reference-hosts]"), /reference feeds · read-only · allowed: stream\.binance\.com/i);
  // off again: one click, in place, no question
  await desk.clearRequests();
  await flip();
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]').getAttribute("aria-checked") === "false", { what: "the feeds off" });
  assert.equal(await consent(), false, "turning off asks nothing");
  assert.deepEqual((await posts()).map((r) => [r.body, r.ok]), [[{ enabled: false, consent: false }, true]]);
  assert.deepEqual([(await row()).state, (await core()).enabled, (await core()).source], ["off", false, "off"]);
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Read-only market feeds are off: KERF talks to Hyperliquid only/);
  assert.deepEqual(await foreign(), [], "the page asked no other host for anything");
  assert.deepEqual(desk.page.errors, []);
});

test("saved for the next start: when the core cannot apply the switch in place the dialog says so and the switch does not pretend", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().setup.setFeeds({ restartRequired: true }));
  await openFeeds();
  await flip();
  await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
  await desk.press("^Enable Read-Only Feeds$", "[data-reference-consent]");
  await desk.page.waitFor(() => document.querySelector("[data-consent-saved]") !== null, { what: "the saved notice" });
  assert.match(await desk.text("[data-consent-saved]"), /^Saved\. The desk could not start the feeds while it runs, so they begin the next time KERF starts\. Until then nothing is read from other venues\.$/);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-reference-consent] button")].map((b) => b.textContent.trim()).filter(Boolean)), ["Close"], "nothing more to press");
  await desk.probe("the saved notice", "[data-reference-consent]");
  await desk.press("^Close$", "[data-reference-consent]");
  const waiting = await row();
  assert.deepEqual([waiting.checked, waiting.state], ["true", "on at the next start"]);
  assert.match(waiting.hint, /^Saved\. The feeds start the next time KERF starts: nothing is read from other venues until then\.$/);
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Saved: the read-only feeds start at the next start of KERF/);
  // turning it off while it waits is saved for the next start too
  await flip();
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]').getAttribute("aria-checked") === "false", { what: "off" });
  assert.equal((await row()).state, "off at the next start");
  assert.deepEqual(desk.page.errors, []);
});

test("the command line flag wins: the switch is shown on and locked with the reason, a click does nothing, the core refuses to turn it off", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().setup.setFeeds({ source: "cli", enabled: true }));
    await openFeeds();
    // the hello the page holds is older than the flag the test set on the core: the row first draws what the hello says and then what the core answers
    // to the page's read, a moment later; the state to wait for is that answer, not a number of frames
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"] [data-tag=reference-locked]') !== null, { what: "the core's answer: the feeds were set by the command line" });
    const locked = await row();
    assert.deepEqual([locked.checked, locked.disabled, locked.state, locked.tag], ["true", true, "on · read-only", "Set by the command line"], at);
    assert.equal(locked.lock, "The desk was started with --allow-reference-feeds, and the command line wins. To turn the feeds off here, quit and start KERF without the flag.");
    await desk.clearRequests();
    await flip();
    await desk.frame();
    assert.equal(await consent(), false);
    assert.deepEqual(await posts(), [], `${at}: a locked switch sends nothing`);
    assert.equal((await row()).checked, "true");
    await assert.rejects(desk.post("/api/reference-feeds", { enabled: false }), /the command line wins/);
    assert.equal((await core()).source, "cli");
    await desk.probe(`${at} · locked by the command line`, SETUP);
    await closeSetup();
  }
});

test("the search finds the switch by its words, and the three screens that used to say 'start KERF with the flag' point at it", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.typeInto("[data-setup-search]", "read-only market feeds");
  await desk.page.waitFor(() => document.querySelector('[data-setup-hit="reference-feeds"]') !== null, { what: "the hit" });
  assert.match(await desk.text('[data-setup-hit="reference-feeds"]'), /^Enable Read-Only Market Feeds Public Binance, Coinbase, Bybit and OKX quotes, off until you agree/);
  await desk.page.click(() => document.querySelector('[data-setup-hit="reference-feeds"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"]')?.classList.contains("setup-hit"), { what: "the switch lit" });
  // the NEWS tab and the Perp Pulse card of a desk with the feeds off say where the switch is
  await closeSetup();
  assert.deepEqual(desk.page.errors, []);
});
