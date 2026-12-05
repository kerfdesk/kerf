// Cancel All is the safety key, in a real browser on the desk's simulated core: Ctrl+Shift+X (or the key it is bound to) fires behind a dialog, a menu and the
// hotkey list, with the execution hotkeys switched off, and in a pop-out window; it is silent only in a text field and on auto-repeat. Every other
// key stays silent behind a dialog.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press, pressRepeated } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("cancel-all");
});

after(async () => {
  await desk?.stop();
});

const withKeys = (bindings) => JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings } } });
const sent = (route = "/api/cancel-all") => desk.requests(route);
const waitSent = (n, what) => desk.page.waitFor((count) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === "/api/cancel-all").length >= count, { args: [n], what });

async function openWithOrder(prefs = {}) {
  await desk.open({ width: 1536, height: 864, prefs: { "kerf.hotkeys": "off", ...prefs } });
  // something to cancel: a resting Smart Maker
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 400, offset_ticks: 3, max_chase_bps: 5 });
  await desk.run(4);
  await desk.clearRequests();
}

test("Ctrl+Shift+X fires behind a confirmation, a menu, Setup and the hotkey list, with the execution hotkeys off, and the dialog stays where it was", { skip }, async () => {
  await openWithOrder();
  // a confirmation: a close at market asks first while 1-click is locked
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(4);
  await desk.bottomTab("^Positions");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('section.panel tbody [data-close-share="0.5"]'));
  await desk.page.waitFor(() => document.querySelector('[aria-modal="true"]') !== null, { what: "the question of the close" });
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All behind the question");
  assert.equal((await sent()).length, 1, "one Cancel All");
  assert.ok(await desk.exists('[aria-modal="true"]'), "the question is still open: the key did not answer it");
  assert.deepEqual(await sent("/api/positions/close"), [], "and nothing was closed");
  await desk.press("^Cancel$", '[role="dialog"]');

  // the layouts menu
  await desk.clearRequests();
  await desk.chord("l", "KeyL", 1, 76);
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null, { what: "the layouts menu" });
  // the menu's name field may hold the focus: there the key is a letter
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All behind the layouts menu");
  assert.ok(await desk.exists("[data-layouts-menu]"), "the menu stays open");
  await desk.key("Escape");

  // Setup
  await desk.clearRequests();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All behind Setup");
  assert.ok(await desk.exists("[data-setup]"), "Setup stays open");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });

  // the hotkey list
  await desk.clearRequests();
  await press(desk, "?");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-help]")), { what: "the hotkey list" });
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All behind the hotkey list");
  assert.ok(await desk.exists("[data-hotkey-help]"), "the list stays open");
  await press(desk, "?");
  assert.deepEqual(desk.page.errors, []);
});

test("every other key of the trading groups stays silent behind a dialog, while Cancel All goes", { skip }, async () => {
  await openWithOrder({ "kerf.hotkeys": "on" });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.evaluate(() => document.activeElement?.blur());
  for (const combo of ["Shift+B", "Shift+S", "Ctrl+Shift+B", "Shift+Z", "Shift+E", "Shift+1", "Shift+X", "Shift+4", "Shift+Q", "Ctrl+Shift+F"]) await press(desk, combo);
  await desk.run(2);
  const trading = ["/api/chase/start", "/api/order/market", "/api/orders/cancel-last", "/api/positions/breakeven", "/api/positions/close", "/api/positions/chase-exit", "/api/flatten-all"];
  for (const route of trading) assert.deepEqual(await sent(route), [], `${route} behind Setup`);
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All behind Setup");
  assert.equal((await sent()).length, 1);
  await desk.key("Escape");
  assert.deepEqual(desk.page.errors, []);
});

test("it is silent in a text field and on auto-repeat, and a key it is rebound to does the same", { skip }, async () => {
  await openWithOrder({ "kerf.sandbox.prefs": withKeys({ cancel_all: "F9" }) });
  // Ctrl+Shift+X is not Cancel All now; F9 is
  await press(desk, "Ctrl+Shift+X");
  await desk.run(2);
  assert.equal((await sent()).length, 0, "the old key does nothing once it is moved");
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "F9");
  await waitSent(1, "Cancel All on F9 behind Setup");
  // held down: the first press goes, the repeats do not
  await desk.clearRequests();
  await pressRepeated(desk, "F9", 5);
  await waitSent(1, "the first of a held key");
  await desk.run(2);
  assert.equal((await sent()).length, 1, "auto-repeat sends nothing more");
  // in a field it is a letter, not a command
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  await desk.clearRequests();
  await desk.page.evaluate(() => {
    const field = document.createElement("input");
    field.id = "probe-field";
    document.body.appendChild(field);
    field.focus();
  });
  await press(desk, "F9");
  await desk.run(2);
  assert.equal((await sent()).length, 0, "typing in a field: silent");
  // the same in every place text goes into: a text area, a select, an editable box (the default key too, once it is back on)
  for (const make of [
    () => Object.assign(document.createElement("textarea"), { id: "probe-text" }),
    () => {
      const select = document.createElement("select");
      select.id = "probe-select";
      select.appendChild(new Option("a", "a"));
      return select;
    },
    () => {
      const box = document.createElement("div");
      box.id = "probe-editable";
      box.contentEditable = "true";
      box.tabIndex = 0;
      return box;
    },
  ]) {
    await desk.page.evaluate((src) => {
      document.querySelectorAll("#probe-field, #probe-text, #probe-select, #probe-editable").forEach((el) => el.remove());
      const el = new Function(`return (${src})()`)();
      document.body.appendChild(el);
      el.focus();
    }, String(make));
    await press(desk, "F9");
    await desk.run(2);
    assert.equal((await sent()).length, 0, `typing in ${await desk.page.evaluate(() => document.activeElement?.id)}: silent`);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("in a pop-out window too: behind its palette's dialog the key goes, in the palette's field it types", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=positions`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-pop-header]") !== null, { what: "the pop-out" });
  await desk.run(8);
  await desk.clearRequests();
  await desk.chord("k", "KeyK", 2, 75);
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-overlay] input[placeholder^="Search"]')), { what: "the palette" });
  // the focus is in the palette's field: Ctrl+Shift+X types a letter
  await desk.page.waitFor(() => document.activeElement === document.querySelector('[data-overlay] input[placeholder^="Search"]'), { what: "the focus in the palette's field" });
  await press(desk, "Ctrl+Shift+X");
  assert.equal((await sent()).length, 0, "a field has the key");
  // the focus on a button of the dialog: it goes
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, "Ctrl+Shift+X");
  await waitSent(1, "Cancel All in the pop-out behind the palette");
  assert.deepEqual(desk.page.errors, []);
});
