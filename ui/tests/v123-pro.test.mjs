// v1.2.3, the Pro switch: the advanced microstructure readouts (OBI and VPIN on the order book card and in the chart's legend, the reference quotes under the
// card's title) are drawn only while the switch is on; what the engines compute, and what the guards, the rules and the alerts say in words, does not depend on it.
//   - the rules, on their own (no browser): what a settings section says, what a fresh folder and a used one start with, that the default is written down at the
//     first read (and never again), that a choice already there is left alone, and that a core that did not answer leaves the numbers on screen;
//   - in headless Chrome on the desk's simulated core: a fresh folder starts with them off and they are not in the page (not greyed: not there, and the card has
//     their rows); the switch of Setup > Workspace and the palette's "Toggle Pro metrics" show them without a reload and hide them again; a settings file that
//     already holds anything starts with them on; a saved choice wins either way; the words of a guard that names them are still there.
// Every browser test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { createPrefsStore } from "../src/prefsStore.ts";
import { folderWasUsed, isDemoPage, usedBefore } from "../src/freshFolder.ts";
import { PRO_SECTION, defaultPro, parsePro, proOn, startPro } from "../src/pro.ts";

// ---------------------------------------------------------------------------------------------
// the rules

/** A store on a fake core that holds `sections` (null: the core does not answer). */
async function storeOn(sections) {
  const store = createPrefsStore();
  const sent = [];
  store.start({
    get: () => (sections === null ? Promise.reject(new Error("no route")) : Promise.resolve({ schema_version: 1, sections })),
    post: (path, body) => {
      sent.push(body);
      return Promise.resolve({ schema_version: 1, sections: { ...(sections ?? {}), [body.section]: body.value } });
    },
    onPush: () => {},
    setTimer: (run) => setTimeout(run, 0),
    clearTimer: (handle) => clearTimeout(handle),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { store, sent };
}

describe("the Pro switch's rules", () => {
  test("a section is read leniently: a version 1 section with a boolean is a choice, anything else is none", () => {
    assert.equal(parsePro({ v: 1, on: true }), true);
    assert.equal(parsePro({ v: 1, on: false }), false);
    for (const odd of [undefined, null, {}, { v: 1 }, { v: 2, on: true }, { v: 1, on: "yes" }, "on", 1, []]) assert.equal(parsePro(odd), null, JSON.stringify(odd));
  });

  test("a folder is used when its settings hold a section of anything but this switch", () => {
    assert.equal(usedBefore([]), false);
    assert.equal(usedBefore([PRO_SECTION]), false);
    assert.equal(usedBefore(["logview", PRO_SECTION]), false, "the defaults decided at the first read say nothing about the folder");
    assert.equal(usedBefore(["density"]), true);
    assert.equal(usedBefore(["workspace", PRO_SECTION]), true);
    assert.equal(defaultPro({ names: [], answered: true }), false, "a fresh folder starts off");
    assert.equal(defaultPro({ names: ["workspace"], answered: true }), true, "a used one starts on");
    assert.equal(defaultPro({ names: [], answered: false }), true, "a core that did not answer tells nothing: the numbers stay");
    assert.equal(folderWasUsed({ names: [], answered: true }, true), true, "the website's demo has no folder to be fresh: it shows the whole product");
    assert.equal(isDemoPage(), false, "a node process is no demo page");
  });

  test("a fresh folder: the switch is off, written down at the first read, and the sections the first start writes after that do not turn it on", async () => {
    const { store, sent } = await storeOn({});
    assert.equal(proOn(store), false, "off before anything is decided");
    startPro(store);
    assert.equal(proOn(store), false);
    await store.flush();
    assert.deepEqual(sent, [{ section: PRO_SECTION, value: { v: 1, on: false } }], "the default is written once");
    // the first start now writes its own sections (the welcome, the workspace): the folder looks used from here on, the switch does not change
    store.save("setup", { v: 1, welcomed: true });
    store.save("workspace", { v: 1, current: {}, name: "Clean" });
    await store.flush();
    assert.equal(proOn(store), false, "the folder was fresh when it was first read");
    assert.equal(sent.filter((body) => body.section === PRO_SECTION).length, 1, "and nothing is written again");
  });

  test("a folder that was used before starts with the switch on, and nothing is written: it stays a used folder", async () => {
    const { store, sent } = await storeOn({ workspace: { v: 1, current: {}, name: null }, density: { v: 1, density: "compact" } });
    startPro(store);
    assert.equal(proOn(store), true);
    await store.flush();
    assert.deepEqual(sent.filter((body) => body.section === PRO_SECTION), [], "the default of a used folder is what it has always seen: nothing to remember");
  });

  test("a choice that is already there is never overwritten, in a fresh-looking or a used file", async () => {
    for (const [sections, on] of [
      [{ [PRO_SECTION]: { v: 1, on: true } }, true],
      [{ [PRO_SECTION]: { v: 1, on: false }, workspace: { v: 1, current: {}, name: null } }, false],
    ]) {
      const { store, sent } = await storeOn(sections);
      startPro(store);
      assert.equal(proOn(store), on);
      await store.flush();
      assert.deepEqual(sent, [], "nothing is written over a choice");
    }
  });

  test("a core that could not answer leaves the numbers on screen", async () => {
    const { store } = await storeOn(null);
    startPro(store);
    assert.equal(proOn(store), true);
  });
});

// ---------------------------------------------------------------------------------------------
// the page

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-pro");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const sections = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections ?? {});
/** the settings are kept 300 ms after a change: waits until the section says `on` and gives it back */
async function savedPro(on) {
  await desk.page.waitFor((want) => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.pro?.on === want, { args: [on], what: `the choice (${on ? "on" : "off"}) kept in the settings` });
  return (await sections()).pro;
}
/** the chart of the page is the candles (the desk of the tests opens on the Perp Pulse card, which has no legend); this is a browser key, not a section of the settings */
const CANDLES = { "kerf.pulseChart": "candles" };
const seed = (list) => ({ ...CANDLES, "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: list }) });

/** what the page draws of the metrics now */
const drawn = () =>
  desk.page.evaluate(() => ({
    strip: document.querySelector("[data-book-signals]") !== null,
    obi: document.querySelector("[data-obi-bar]") !== null,
    vpin: document.querySelector("[data-vpin-text]") !== null,
    legend: document.querySelector("[data-chart-flow]") !== null,
    quotes: document.querySelector("[data-ref-quotes]") !== null,
    // the words of the chart's own readout and of the order book card, not of the whole page (Setup and the guards name the metrics in words)
    chartWords: [...document.querySelectorAll("[data-chart-head]")].map((el) => el.innerText).join(" "),
    cardWords: [...document.querySelectorAll("[data-position-slot]")].map((el) => el.closest(".panel")?.innerText ?? "").join(" "),
  }));
/** where the order book card's own rows begin: the strip, when it is drawn, pushes them down */
const slotTop = () => desk.page.evaluate(() => document.querySelector("[data-position-slot]")?.getBoundingClientRect().top ?? null);
const nothing = { strip: false, obi: false, vpin: false, legend: false, quotes: false };
const pick = (facts) => ({ strip: facts.strip, obi: facts.obi, vpin: facts.vpin, legend: facts.legend, quotes: facts.quotes });

/** a new start of the same folder: the settings file as it stands is what the next page finds */
async function restart(options) {
  const file = await desk.page.evaluate(() => localStorage.getItem("kerf.sandbox.prefs"));
  await desk.open({ width: 1600, height: 900, labs: false, ...options, prefs: { ...CANDLES, "kerf.sandbox.prefs": file } });
}

/** the chart has its candles (and so its legend) */
const chartReady = () => desk.page.waitFor(() => document.querySelector("[data-chart-readout]") !== null, { what: "the chart's readout" });

/** the classic page of a first start (which is CLEAN): the CLEAN switch off */
async function classicAfterFirstStart() {
  await desk.page.waitFor(() => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === "clean", { what: "the CLEAN workspace" });
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-position-slot]") !== null, { what: "the order book card of the classic page" });
  await desk.run(8);
  await desk.settled();
}

async function flip(how) {
  if (how === "palette") {
    await desk.palette("toggle pro");
    await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => el.dataset.command === "pro:toggle"), { what: "the palette's row" });
    await desk.key("Enter");
    await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, { what: "the palette closed" });
  } else {
    await desk.page.click(() => document.querySelector("header [data-setup-button]"));
    await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
    await desk.page.click(() => document.querySelector('[data-setup-tab-button="workspace"]'));
    // a new folder's Setup starts with the few settings of Basic: Pro is one press away, under All settings
    if (!(await desk.exists('[data-setup-control="pro"]'))) await desk.press("^All settings$", "[data-setup]");
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="pro"] [role="switch"]') !== null, { what: "the Pro switch" });
    await desk.page.click(() => document.querySelector('[data-setup-control="pro"] [role="switch"]'));
    await desk.frame();
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
  }
  await desk.run(4);
  await desk.settled();
}

test("a fresh folder starts with the metrics off: not in the page, and the card has their rows; Setup's switch and the palette's row bring them in and out without a reload", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false, prefs: CANDLES });
  // the first start is the CLEAN workspace: its chart has no legend readout of the flow either
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  assert.deepEqual(await savedPro(false), { v: 1, on: false }, "the default is written down with the first start");
  await chartReady();
  assert.equal((await drawn()).legend, false, "CLEAN: no OBI / VPIN in the chart's legend");
  await classicAfterFirstStart();
  await chartReady();
  await desk.page.evaluate(() => {
    window.__noReload = 1;
  });
  const off = await drawn();
  assert.deepEqual(pick(off), nothing, "the strip, its bar, VPIN, the legend and the quotes are not rendered");
  assert.doesNotMatch(off.chartWords, /\bOBI\b|\bVPIN\b/, "the chart's readout does not say them");
  assert.doesNotMatch(off.cardWords, /\bOBI\b|\bVPIN\b/, "nor does the order book card");
  const topOff = await slotTop();
  assert.ok(topOff !== null);

  // Setup > Workspace, the switch
  await flip("setup");
  const on = await drawn();
  assert.equal(on.strip && on.obi && on.vpin, true, "the strip with OBI and VPIN is on the card");
  assert.equal(on.legend, true, "the chart's legend has them");
  assert.match(on.chartWords, /OBI/);
  assert.equal(await desk.page.evaluate(() => window.__noReload), 1, "the page was not reloaded");
  const topOn = await slotTop();
  assert.ok(topOn - topOff >= 20, `the strip takes its row (${topOff} -> ${topOn}); gone, the rows close up`);
  assert.deepEqual(await savedPro(true), { v: 1, on: true }, "the choice is kept");

  // the palette
  await flip("palette");
  assert.deepEqual(pick(await drawn()), nothing, "off again");
  assert.ok(Math.abs((await slotTop()) - topOff) <= 1, "and the rows are closed up again");
  assert.deepEqual(await savedPro(false), { v: 1, on: false });
  await flip("palette");
  assert.equal((await drawn()).strip, true);
  await flip("palette");

  // the next start of the same folder keeps the choice, and the sections the first start wrote do not turn a fresh folder's default on
  await restart({});
  await chartReady();
  assert.equal((await drawn()).legend, false, "still off after a reload");
  assert.deepEqual(errors(), []);
});

test("a desk that was used before starts with the metrics on, and a saved choice wins either way", { skip, timeout: 180_000 }, async () => {
  // an ordinary desk of the tests has been welcomed: its file holds a section
  await desk.open({ width: 1600, height: 900, labs: false, prefs: CANDLES });
  await desk.run(8);
  await chartReady();
  assert.equal((await sections()).pro, undefined, "nothing is written for a folder that was used before: it starts on and stays used");
  const facts = await drawn();
  assert.equal(facts.strip && facts.obi && facts.vpin && facts.legend, true, "OBI, VPIN and the legend are there as they always were");
  assert.match(facts.chartWords, /OBI/);
  assert.match(facts.chartWords, /VPIN/);
  await flip("palette");
  assert.deepEqual(pick(await drawn()), nothing, "one choice and they are gone");
  // the next start of the folder: the choice stands
  await restart({});
  await chartReady();
  assert.deepEqual(pick(await drawn()), nothing, "off after a reload");
  assert.deepEqual(errors(), []);

  // a file that holds a section of the person's own but no Pro choice (an upgrade): on, and still on once the first start has written its own
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false, prefs: seed({ density: { v: 1, density: "compact" } }) });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  assert.equal((await sections()).pro, undefined, "an existing settings file starts with them on, and nothing is written");
  await classicAfterFirstStart();
  await chartReady();
  assert.equal((await drawn()).strip, true, "the card has the strip");

  // a saved choice of off in a used file, and of on in an otherwise empty one
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false, prefs: seed({ density: { v: 1, density: "compact" }, pro: { v: 1, on: false } }) });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  await chartReady();
  assert.equal((await drawn()).legend, false, "a saved off wins over a used folder");
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false, prefs: seed({ pro: { v: 1, on: true } }) });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  await desk.run(8);
  await chartReady();
  assert.equal((await drawn()).legend, true, "a saved on wins over a fresh folder");
  assert.deepEqual(errors(), []);
});

test("off hides what is drawn, not what is said: the reference quotes go, the REF badge stays, and the guards keep the words VPIN and OBI", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false, prefs: CANDLES });
  const reference = {
    allowed: true,
    coin: "HYPE",
    note: "read-only public market data: no key, no order",
    error: null,
    quotes: [{ venue: "Binance", symbol: "HYPEUSDT", bid: 64.1, ask: 64.12, mid: 64.11, basis_bps: -0.44, age_ms: 120, stale: false }],
  };
  await desk.page.evaluate((ref) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (m) => (m.t === "hello" ? { ...m, reference_feeds: true } : m.t === "state" ? { ...m, reference: ref } : m);
    const core = box.desk();
    core.send(core.hello());
  }, reference);
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("[data-ref-quotes]") !== null, { what: "the reference quotes" });
  assert.equal((await drawn()).quotes, true, "on: the quotes are under the card's title");
  await flip("palette");
  const off = await drawn();
  assert.equal(off.quotes, false, "off: no quotes");
  assert.equal(await desk.exists("[data-ref-feeds]"), true, "the REF PRICES badge says the desk reads other venues: it stays");
  // the guard's own words: Setup > Risk & Execution (Advanced) says VPIN high / VPIN pause for the Toxicity Guard
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => /VPIN high/i.test(document.querySelector("[data-setup-body]")?.innerText ?? ""), { what: "the Toxicity Guard's words" });
  assert.match(await desk.text("[data-setup-body]"), /VPIN pause/i);
  assert.deepEqual(errors(), []);
});

test("Setup > Workspace has the switch next to Density, in plain words, and the palette row says which way it goes", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1366, height: 768, labs: false });
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="workspace"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="pro"]') !== null, { what: "the card" });
  const order = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-control]")].map((el) => el.dataset.setupControl));
  // 8d5ce60: Workspace in groups as its layout draws it: Density with the text size and the motion, Pro in Layout, after the panel links
  assert.ok(order.indexOf("pro") === order.indexOf("panel-linking") + 1 && order.indexOf("density") < order.indexOf("pro"), `the Pro card in Layout: ${order}`);
  const card = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-setup-control="pro"]');
    return { text: el.innerText.replace(/\s+/g, " "), checked: el.querySelector('[role="switch"]').getAttribute("aria-checked") };
  });
  assert.match(card.text, /^Pro metrics /);
  assert.match(card.text, /Show the advanced microstructure readouts: OBI and VPIN on the order book card and the chart, and the reference quotes/);
  assert.equal(card.checked, "true", "an ordinary desk of the tests has been used: on");
  await desk.key("Escape");
  await desk.palette("pro");
  const rows = (await desk.paletteRows()).filter((row) => row.id === "pro:toggle");
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /Toggle Pro metrics/);
  assert.match(rows[0].text, /now on/);
  assert.deepEqual(errors(), []);
});
