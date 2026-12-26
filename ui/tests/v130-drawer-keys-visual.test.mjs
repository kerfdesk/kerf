// Markets (Alt+M) and X-Ray (Alt+X) open from every mode of the 1.3 desk, with the focus on a mode tab after a click, and on a
// keyboard whose letters are not Latin (the key is read by its place, KeyM / KeyX): the window audit of RC5 asked for it.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-drawer-keys");
});

after(async () => {
  await desk?.stop();
});

const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const drawerIs = (id) => wait((name) => (document.querySelector("[data-desk-drawer]")?.dataset.deskDrawer ?? null) === name, `drawer ${id}`, [id]);
// a key with Alt: `key` is what the layout types (a Russian layout types "\u044c" on M and "\u0447" on X), `code` its place
const altKey = (key, letter) => desk.chord(key, `Key${letter.toUpperCase()}`, 1, letter.toUpperCase().charCodeAt(0));

test("Alt+M and Alt+X open Markets and X-Ray from Trading, Review and Automation, and close again", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: SEEN });
  for (const [n, mode] of [[2, "trading"], [3, "review"], [4, "automation"]]) {
    await desk.chord(`F${n}`, `F${n}`, 0, 111 + n);
    await wait((m) => document.querySelector(`[data-desk-mode="${m}"]`)?.getAttribute("aria-selected") === "true", `mode ${mode}`, [mode]);
    for (const [letter, id] of [["m", "markets"], ["x", "xray"]]) {
      await altKey(letter, letter);
      await drawerIs(id);
      await altKey(letter, letter);
      await drawerIs(null);
    }
  }
});

test("with the focus on a mode tab after a click, and on a Cyrillic layout, the same keys still open the drawers", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: SEEN });
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await desk.page.click(() => document.querySelector('[data-desk-mode="trading"]'));
  assert.equal(await desk.page.evaluate(() => document.activeElement?.getAttribute("data-desk-mode")), "trading", "the tab keeps the focus");
  await altKey("m", "m");
  await drawerIs("markets");
  await desk.key("Escape");
  await drawerIs(null);
  await altKey("\u044c", "m");
  await drawerIs("markets");
  await altKey("\u0447", "x");
  await drawerIs("xray");
  await desk.key("Escape");
  await drawerIs(null);
});
