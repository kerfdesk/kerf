// The Markets field of a bot in a real browser, on the desk's simulated core (owner 21.12: "do I search myself, and in what format do I
// type?"). Connect a bot: "All markets" while nothing is chosen, quick chips of the most traded perps with those another PAPER bot has
// shown grey with its name, search ("nv" finds the HIP-3 xyz:NVDA, kept in its own case), a spot pair by its pair, a pasted list read
// name by name, a name that is no market said in red and Create held until it goes, Backspace and Esc. A bot's settings and Move to
// LIVE use the same field, checked against their own world. Every state is probed for layout at 1920x1080 and 1280x720.
// KERF_SHOTS=<folder> saves the field at 1920x1080 (Night, Large) as markets-<state>.png.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { PALETTES } from "../src/theme/palettes.ts";
import { skip, startDesk } from "./desk-page.mjs";

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const NIGHT = PALETTES.find((p) => p.id === "kerf-night").theme;

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("market-picker");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
// Connect a bot asks for no markets (one press makes the bot on every market, look-131): the field is on the bot's card
const FIELD = "[data-bot-card] [data-markets-edit] input[role=combobox]";
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const chips = (scope) =>
  desk.page.evaluate(
    (s) => [...document.querySelectorAll(`${s} [data-market-chip]`)].map((el) => `${el.dataset.marketChip}=${el.innerText.replace(/×/g, "").replace(/\s+/g, " ").trim()}`),
    scope,
  );
const options = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-market-option]")].map((el) => ({
      coin: el.dataset.marketOption,
      taken: el.dataset.taken ?? null,
      off: el.getAttribute("aria-disabled") === "true",
      text: el.innerText.replace(/\s+/g, " ").trim(),
    })),
  );
const quick = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-market-quick]")].map((el) => ({ coin: el.dataset.marketQuick, off: el.disabled, on: el.getAttribute("aria-pressed") === "true", text: el.innerText.trim() })),
  );
const error = () => desk.page.evaluate(() => document.querySelector("[data-market-error]")?.innerText ?? "");
const saveButton = () => [...document.querySelectorAll("[data-bot-card] [data-markets-edit] button")].find((b) => b.innerText.trim() === "Save");
const createOff = () => desk.page.evaluate(`(${saveButton})().disabled`);
const fieldOf = (selector) => desk.page.evaluate((s) => ({ value: document.querySelector(s).value, placeholder: document.querySelector(s).placeholder }), selector);
const paste = (selector, text) =>
  desk.page.evaluate(
    ([s, t]) => {
      const field = document.querySelector(s);
      field.focus();
      const data = new DataTransfer();
      data.setData("text/plain", t);
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    [selector, text],
  );

// `bots=1`: the sandbox's five bots (src/demo/botsDesk.ts), so the markets of the PAPER ones are taken. The new bot is the sixth.
async function openConnect(size) {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await click("[data-bots-toolbar] [data-connect-bot]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-press='code']") !== null, { what: "the question of Connect a bot" });
  // one press makes bot-1 on every market: no name, no markets and no limits are asked
  await click("[data-connect-press='code']");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen='code']") !== null, { what: "the made bot" });
  await click("[data-connect-done]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-row='6']") !== null && document.querySelector("[aria-modal='true']") === null, { what: "bot-1 in the list" });
  await click("[data-bot-row='6']");
  await desk.frame();
  assert.match(await desk.text("[data-bot-card] [data-bot-name]"), /^bot-1/);
  const open = await desk.page.evaluate(() => document.querySelector("[data-fold='limits'] button[aria-expanded]")?.getAttribute("aria-expanded"));
  if (open === "false") await click("[data-fold='limits'] button[aria-expanded]");
  // (owner 23.12) made with no list beside the other PAPER bots: it has every market that is not theirs, the card says "all others", and
  // nothing is said of a clash (the card said "arb-btc already has markets here: name this bot's markets")
  await desk.page.waitFor(() => /^all others/.test(document.querySelector("[data-bot-card] [data-markets-view]")?.innerText ?? ""), { what: "the markets of a bot with no list, beside the others" });
  assert.equal(await desk.exists("[data-bot-card] [data-markets-clash]"), false);
  await click("[data-bot-card] [data-edit-markets]");
  await desk.page.waitFor(() => document.querySelector("[data-bot-card] [data-markets-edit] [data-market-picker][data-loaded='1']") !== null, { what: "the card's field with the market list" });
  // the other bots are read once: BTC is arb-btc's in PAPER
  await desk.page.waitFor(() => document.querySelector("[data-market-quick='BTC']")?.disabled === true, { what: "the PAPER bots' markets" });
}

test("A new bot's markets on its card: All markets, quick chips by volume with the taken ones grey, search, HIP-3 in its case, a spot pair, a paste and a name that is no market", { skip }, async () => {
  for (const size of SIZES) {
    await openConnect(size);
    // beside the other PAPER bots no list is every market that is not theirs (owner 23.12), and the field says so
    assert.deepEqual(await fieldOf(FIELD), { value: "", placeholder: "All other markets" });
    assert.deepEqual(await chips("[data-bot-card]"), []);
    assert.equal(await createOff(), false, "empty is every market, and Save is on");
    // the four most traded perps of the list; three are other PAPER bots' (grey, with the bot), SOL is free
    assert.deepEqual(await quick(), [
      { coin: "BTC", off: true, on: false, text: "BTC · arb-btc" },
      { coin: "ETH", off: true, on: false, text: "ETH · grid-eth" },
      { coin: "HYPE", off: true, on: false, text: "HYPE · bot-5" },
      { coin: "SOL", off: false, on: false, text: "SOL" },
    ]);
    await click("[data-market-quick='SOL']");
    // the pointer leaves the card: on the card the list opens where the chip was, and an option under a resting pointer becomes the chosen one
    await desk.page.mouse("mouseMoved", 4, 4);
    assert.deepEqual(await chips("[data-bot-card]"), ["SOL=SOL"]);
    assert.equal((await fieldOf(FIELD)).placeholder, "+ add market");
    // "nv": the HIP-3 market with its dex, kept as the exchange spells it
    await desk.typeInto(FIELD, "nv");
    const nv = await options();
    assert.equal(nv[0].coin, "xyz:NVDA", JSON.stringify(nv));
    assert.match(nv[0].text, /^xyz:NVDA xyz/);
    await desk.probe(`the list open at ${size.join("x")}`, "[data-bots-page]");
    await desk.key("Enter");
    // a spot pair by its pair, in any case: kept as its coin, shown as its pair
    await desk.typeInto(FIELD, "hype/usdc ");
    assert.deepEqual(await chips("[data-bot-card]"), ["SOL=SOL", "xyz:NVDA=xyz:NVDA xyz", "@107=HYPE/USDC spot"]);
    // a market another bot of the world has: in the list grey with its bot, Enter says so and adds nothing
    await desk.typeInto(FIELD, "et");
    const et = (await options()).find((o) => o.coin === "ETH");
    assert.deepEqual(et && { taken: et.taken, off: et.off }, { taken: "grid-eth", off: true }, JSON.stringify(et));
    assert.match(et.text, /grid-eth$/);
    await desk.key("Enter");
    assert.equal(await error(), "“ETH” already belongs to grid-eth");
    assert.equal(await createOff(), true);
    await desk.typeInto(FIELD, "");
    assert.equal(await error(), "");
    assert.equal(await createOff(), false);
    // a pasted list: each name to its market; a name that is no market stays in the field, in red, and holds Create
    await paste(FIELD, "doge, XRP btcc");
    assert.deepEqual((await chips("[data-bot-card]")).slice(3), ["DOGE=DOGE", "XRP=XRP"]);
    assert.equal(await error(), "“btcc” is not a Hyperliquid market");
    assert.equal((await fieldOf(FIELD)).value, "btcc");
    assert.equal(await createOff(), true, "Save does not let a name that is no market through");
    await desk.probe(`a name that is no market at ${size.join("x")}`, "[data-bots-page]");
    await desk.typeInto(FIELD, "");
    assert.equal(await createOff(), false);
    // Backspace in the empty field takes the last chip away
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await desk.frame();
    assert.deepEqual((await chips("[data-bot-card]")).map((c) => c.split("=")[0]), ["SOL", "xyz:NVDA", "@107", "DOGE"]);
    // Esc closes the open list first, the dialog on the next one
    await desk.typeInto(FIELD, "s");
    assert.ok((await options()).length > 0);
    await desk.key("Escape");
    assert.deepEqual(await options(), []);
    assert.equal(await desk.exists("[data-bot-card] [data-markets-edit]"), true, "the field stays open");
    // a letter left in the field is checked on the way out: "s" is no market, so Save holds until it goes
    await desk.page.click(saveButton);
    assert.equal(await error(), "“s” is not a Hyperliquid market");
    assert.equal(await createOff(), true);
    await desk.typeInto(FIELD, "");
    // Save: the desk takes the names (the sandbox checks them as the desk does)
    await desk.press("^Save$", "[data-bot-card] [data-markets-edit]");
    await desk.page.waitFor(() => document.querySelector("[data-bots-told]") !== null, { what: "what the desk told of the markets" });
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-bots-told]").innerText), /bot-1 trades SOL, /);
  }
});

const openBots = async (size) => {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.frame();
};
const fold = async (name) => {
  const open = await desk.page.evaluate((n) => document.querySelector(`[data-fold='${n}'] button[aria-expanded]`)?.getAttribute("aria-expanded"), name);
  if (open === "false") await click(`[data-fold='${name}'] button[aria-expanded]`);
  await desk.frame();
};

test("a bot's settings and Move to LIVE: the same field, each against its own world", { skip }, async () => {
  for (const size of SIZES) {
    await openBots(size);
    // arb-btc (PAPER, BTC): its own BTC is no clash; ETH is grid-eth's in PAPER; SOL is free
    await click("[data-bot-row='4']");
    await fold("limits");
    await click("[data-bot-card] [data-edit-markets]");
    const field = "[data-bot-card] [data-markets-edit] input[role=combobox]";
    assert.deepEqual(await chips("[data-bot-card]"), ["BTC=BTC"]);
    await desk.typeInto(field, "et");
    assert.equal((await options()).find((o) => o.coin === "ETH")?.taken, "grid-eth");
    await desk.typeInto(field, "sol");
    await desk.key("Enter");
    assert.deepEqual(await chips("[data-bot-card]"), ["BTC=BTC", "SOL=SOL"]);
    await desk.probe(`a bot's markets open at ${size.join("x")}`, "[data-bots-page]");
    await desk.press("^Save$", "[data-bot-card] [data-markets-edit]");
    await desk.page.waitFor(() => /arb-btc trades BTC, SOL/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the saved markets" });
    // bot-5 (PAPER, HYPE) to LIVE: HYPE is free there; ETH is ema-cross's in LIVE
    await click("[data-bot-row='5']");
    await fold("world");
    await click("[data-move-live]");
    await desk.page.waitFor(() => document.querySelector("[data-move-live-dialog]") !== null, { what: "Move to LIVE" });
    assert.match(await desk.text("[data-move-live-line='Markets']"), /^Markets\s+HYPE/);
    assert.equal(await desk.exists("[data-move-live-dialog] [data-markets-clash]"), false);
    await click("[data-move-live-line='Markets'] [data-edit-markets]");
    await desk.frame();
    const wide = await desk.page.evaluate(() => {
      const tile = document.querySelector("[data-move-live-line='Markets']");
      const grid = tile.parentElement.getBoundingClientRect();
      return Math.round(tile.getBoundingClientRect().width) === Math.round(grid.width);
    });
    assert.equal(wide, true, "the open field takes the dialog's width");
    const live = "[data-move-live-line='Markets'] input[role=combobox]";
    await desk.typeInto(live, "eth");
    await desk.key("Enter");
    assert.equal(await error(), "“ETH” already belongs to ema-cross");
    await desk.probe(`Move to LIVE with the field open at ${size.join("x")}`, "[role=dialog]");
    // Esc: the list, then the dialog
    await desk.key("Escape");
    await desk.key("Escape");
    assert.equal(await desk.exists("[data-move-live-dialog]"), false);
  }
});

test("1920x1080, Night, Large: the field as the owner sees it", { skip: skip || (SHOTS ? false : "KERF_SHOTS names no folder") }, async () => {
  const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, density: { v: 1, density: "large" } } }) };
  mkdirSync(SHOTS, { recursive: true });
  const shot = (name) => desk.page.screenshot(path.join(SHOTS, `markets-${name}.png`));
  await desk.open({ width: 1920, height: 1080, prefs, query: "&bots=1" });
  await desk.page.evaluate((t) => window.__KERF_SANDBOX__.post("/api/theme", { theme: t }), NIGHT);
  await desk.run(4);
  await desk.palette("connect a bot");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-market-quick='BTC']")?.disabled === true, { what: "the dialog with the bots read" });
  await desk.settled();
  await shot("empty");
  await click("[data-market-quick='SOL']");
  await desk.typeInto(FIELD, "nv");
  await desk.key("Enter");
  await desk.typeInto(FIELD, "hype/usdc ");
  await desk.typeInto(FIELD, "e");
  await desk.settled();
  await shot("search");
  await desk.typeInto(FIELD, "");
  await paste(FIELD, "doge btcc");
  await desk.settled();
  await shot("unknown");
});
