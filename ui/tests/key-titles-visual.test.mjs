// The tooltips and labels that name a hotkey, on the desk's simulated core: the Layouts button, the search button of the top bar, the palette's
// footer and a pop-out's header read the key they are bound to now (and say so when there is none), not the one they came with.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("key-titles");
});

after(async () => {
  await desk?.stop();
});

const withKeys = (bindings) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings } } }) });
const layoutsTitle = () => desk.page.evaluate(() => document.querySelector("[data-layouts-button]")?.title ?? null);

test("the Layouts button, the search button and the palette's footer name the keys they are bound to: the defaults, a moved key, and none", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  assert.equal(await layoutsTitle(), "Layouts: save the page as it is, apply a saved or built-in layout, manage them (Alt+L)");
  assert.equal(await desk.text("[data-palette-key]"), "Ctrl K");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("header button")].find((b) => b.querySelector("[data-palette-key]")).title), "Search markets and commands (Ctrl+K)");
  await desk.palette("");
  assert.equal(await desk.text("[data-overlay] [data-palette-key]"), "Ctrl+K", "the footer of the palette");
  await desk.key("Escape");

  // the keys moved in Setup (the settings section the editor saves)
  await desk.open({ width: 1920, height: 1080, prefs: withKeys({ layouts_menu: "Alt+Shift+Y", palette: "Ctrl+J" }) });
  assert.equal(await layoutsTitle(), "Layouts: save the page as it is, apply a saved or built-in layout, manage them (Alt+Shift+Y)");
  assert.equal(await desk.text("[data-palette-key]"), "Ctrl J");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("header button")].find((b) => b.querySelector("[data-palette-key]")).title), "Search markets and commands (Ctrl+J)");
  await desk.chord("j", "KeyJ", 2, 74);
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-overlay] input[placeholder^="Search"]')), { what: "the palette on its new key" });
  assert.equal(await desk.text("[data-overlay] [data-palette-key]"), "Ctrl+J");
  await desk.key("Escape");

  // no key at all: no key in the words, and the label says what the button does
  await desk.open({ width: 1920, height: 1080, prefs: withKeys({ layouts_menu: "", palette: "" }) });
  assert.equal(await layoutsTitle(), "Layouts: save the page as it is, apply a saved or built-in layout, manage them");
  assert.equal(await desk.text("[data-palette-key]"), "Search");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("header button")].find((b) => b.querySelector("[data-palette-key]")).title), "Search markets and commands");
  assert.deepEqual(desk.page.errors, []);
});

test("a pop-out window names the keys of its search button and of the Smart Maker keys from the bindings", { skip }, async () => {
  const open = async (bindings) => {
    await desk.open({ width: 1536, height: 864, prefs: withKeys(bindings) });
    await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=chart&coin=ETH&interval=5m`);
    await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null, { what: "the pop-out" });
    await desk.run(8);
  };
  const facts = () =>
    desk.page.evaluate(() => {
      const header = document.querySelector("[data-pop-header]");
      const button = [...header.querySelectorAll("button")].find((b) => /^(Ctrl|Search|F\d|Alt|Shift)/i.test(b.textContent.trim()) && b.title.startsWith("Search"));
      return { label: button?.textContent.trim() ?? null, title: button?.title ?? null, form: header.querySelector("[data-pop-form]")?.title ?? null };
    });
  await open({});
  assert.deepEqual(await facts(), { label: "Ctrl K", title: "Search markets and run commands (Ctrl+K)", form: "Ctrl+Alt+B / Ctrl+Alt+S in this window start Smart Maker with the desk page's order entry, while it is on this window's market" });
  await open({ palette: "Ctrl+J", buy_maker: "Ctrl+Alt+B", sell_maker: "Ctrl+Alt+S" });
  assert.deepEqual(await facts(), { label: "Ctrl J", title: "Search markets and run commands (Ctrl+J)", form: "Ctrl+Alt+B / Ctrl+Alt+S in this window start Smart Maker with the desk page's order entry, while it is on this window's market" });
  await open({ palette: "", buy_maker: "", sell_maker: "" });
  const none = await facts();
  assert.equal(none.label, "Search");
  assert.equal(none.title, "Search markets and run commands");
  assert.match(none.form, /^The Smart Maker buy and sell actions have no key now \(Setup, Hotkeys\)/);
  assert.deepEqual(desk.page.errors, []);
});
