import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";
import { hotkeyDigit, hotkeyLetter, resolveHotkey, resolveNavKey } from "../src/hotkeys.ts";

const ev = (extra = {}) => ({ key: "1", code: "Digit1", shiftKey: false, ctrlKey: false, altKey: true, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra });
const ctx = (extra = {}) => ({ overlayOpen: false, popout: false, ...extra });
const nav = (extra, context) => resolveNavKey(ev(extra), ctx(context));

// the physical keys of a letter and a digit
const letter = (l, extra = {}) => ev({ key: l, code: `Key${l.toUpperCase()}`, ...extra });
const digit = (n, extra = {}) => ev({ key: String(n), code: `Digit${n}`, ...extra });

test("Alt+1..4 are the four main tabs, in the order of the tab bar", () => {
  assert.deepEqual(resolveNavKey(digit(1), ctx()), { nav: "tab", tab: "radar" });
  assert.deepEqual(resolveNavKey(digit(2), ctx()), { nav: "tab", tab: "pairs" });
  assert.deepEqual(resolveNavKey(digit(3), ctx()), { nav: "tab", tab: "smart" });
  assert.deepEqual(resolveNavKey(digit(4), ctx()), { nav: "tab", tab: "guard" });
  for (const n of [5, 6, 7, 8, 9]) assert.equal(resolveNavKey(digit(n), ctx()), null, `Alt+${n} is nothing`);
});

test("Alt+A, Alt+L and Alt+P: Analytics, the layouts menu, the pop-out of the main chart", () => {
  assert.deepEqual(resolveNavKey(letter("a"), ctx()), { nav: "analytics" });
  assert.deepEqual(resolveNavKey(letter("l"), ctx()), { nav: "layouts" });
  assert.deepEqual(resolveNavKey(letter("p"), ctx()), { nav: "popout" });
  assert.deepEqual(resolveNavKey(letter("A"), ctx()), { nav: "analytics" }, "a capital letter is the same key");
  for (const other of ["b", "c", "k", "s", "x", "r", "q"]) assert.equal(resolveNavKey(letter(other), ctx()), null, `Alt+${other}`);
});

test("Ctrl+Alt+1..9 pick the saved account of that number (index from 0)", () => {
  for (let n = 1; n <= 9; n += 1) assert.deepEqual(resolveNavKey(digit(n, { ctrlKey: true }), ctx()), { nav: "account", index: n - 1 });
  assert.equal(resolveNavKey(letter("a", { ctrlKey: true }), ctx()), null, "Ctrl+Alt+A is nothing");
  assert.equal(resolveNavKey(ev({ key: "0", code: "Digit0", ctrlKey: true }), ctx()), null);
});

test("the physical key counts, so another layout keeps the hotkeys: Cyrillic, Greek, a Mac's Option, AZERTY", () => {
  // Cyrillic A key types "\u0444", L types "\u0434", P types "\u0437"
  assert.deepEqual(resolveNavKey(ev({ key: "\u0444", code: "KeyA" }), ctx()), { nav: "analytics" });
  assert.deepEqual(resolveNavKey(ev({ key: "\u0434", code: "KeyL" }), ctx()), { nav: "layouts" });
  assert.deepEqual(resolveNavKey(ev({ key: "\u0437", code: "KeyP" }), ctx()), { nav: "popout" });
  // Greek
  assert.deepEqual(resolveNavKey(ev({ key: "α", code: "KeyA" }), ctx()), { nav: "analytics" });
  // Option+A on a Mac types "å", Option+P "π", Option+L "¬"
  assert.deepEqual(resolveNavKey(ev({ key: "å", code: "KeyA" }), ctx()), { nav: "analytics" });
  assert.deepEqual(resolveNavKey(ev({ key: "π", code: "KeyP" }), ctx()), { nav: "popout" });
  assert.deepEqual(resolveNavKey(ev({ key: "¬", code: "KeyL" }), ctx()), { nav: "layouts" });
  // AZERTY: the 1 key types "&" (Option+1 on a Mac "¡"); the physical digit decides
  assert.deepEqual(resolveNavKey(ev({ key: "&", code: "Digit1" }), ctx()), { nav: "tab", tab: "radar" });
  assert.deepEqual(resolveNavKey(ev({ key: "¡", code: "Digit1" }), ctx()), { nav: "tab", tab: "radar" });
  assert.deepEqual(resolveNavKey(ev({ key: "é", code: "Digit2", ctrlKey: true }), ctx()), { nav: "account", index: 1 });
  // v1.2.0: the physical key decides, whatever the layout types on it (a Dvorak "a" typed on the Q place is the Q key)
  assert.deepEqual(resolveNavKey(ev({ key: "a", code: "KeyA" }), ctx()), { nav: "analytics" });
  assert.equal(resolveNavKey(ev({ key: "a", code: "KeyQ" }), ctx()), null);
  assert.deepEqual(resolveNavKey(ev({ key: "q", code: "KeyA" }), ctx()), { nav: "analytics" });
  // the numpad is left alone: with Alt it types by character code
  assert.equal(resolveNavKey(ev({ key: "1", code: "Numpad1" }), ctx()), null);
});

test("an event with no code (a synthetic one) is read by what it types", () => {
  assert.deepEqual(resolveNavKey({ ...digit(2), code: undefined }, ctx()), { nav: "tab", tab: "pairs" });
  assert.deepEqual(resolveNavKey({ ...letter("l"), code: undefined }, ctx()), { nav: "layouts" });
  assert.deepEqual(resolveNavKey({ ...digit(2), code: "" }, ctx()), { nav: "tab", tab: "pairs" });
});

test("letters and digits as the helpers read them", () => {
  assert.equal(hotkeyLetter({ key: "A", code: "KeyA" }), "a");
  assert.equal(hotkeyLetter({ key: "\u0444", code: "KeyA" }), "a");
  assert.equal(hotkeyLetter({ key: "Enter", code: "Enter" }), "");
  assert.equal(hotkeyLetter({ key: "1", code: "Digit1" }), "");
  assert.equal(hotkeyLetter({ key: "\u0444" }), "");
  // the physical key first; what the key types only when the event has no code at all
  assert.equal(hotkeyLetter({ key: "a", code: "KeyQ" }), "q");
  assert.equal(hotkeyLetter({ key: "a" }), "a");
  assert.equal(hotkeyLetter({ key: "a", code: "" }), "a");
  assert.equal(hotkeyLetter({ key: "a", code: "Numpad1" }), "");
  assert.equal(hotkeyDigit({ key: "&", code: "Digit1" }), "1");
  assert.equal(hotkeyDigit({ key: "9", code: "Digit9" }), "9");
  assert.equal(hotkeyDigit({ key: "0", code: "Digit0" }), "");
  assert.equal(hotkeyDigit({ key: "a", code: "KeyA" }), "");
});

test("silent while typing: input, textarea, select, contenteditable", () => {
  for (const targetTag of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea", "select"]) {
    assert.equal(resolveNavKey(digit(1, { targetTag }), ctx()), null, targetTag);
    assert.equal(resolveNavKey(letter("a", { targetTag }), ctx()), null, targetTag);
    assert.equal(resolveNavKey(digit(1, { targetTag, ctrlKey: true }), ctx()), null, targetTag);
  }
  assert.equal(resolveNavKey(digit(1, { targetTag: "DIV", targetEditable: true }), ctx()), null);
  // a button or the page itself is not a field
  assert.deepEqual(resolveNavKey(digit(1, { targetTag: "BUTTON" }), ctx()), { nav: "tab", tab: "radar" });
});

test("silent while a dialog or popover is open, in a pop-out window, on auto-repeat, with Shift or Meta", () => {
  assert.equal(resolveNavKey(digit(1), ctx({ overlayOpen: true })), null);
  assert.equal(resolveNavKey(digit(1), ctx({ popout: true })), null);
  assert.equal(resolveNavKey(letter("p"), ctx({ popout: true })), null);
  assert.equal(resolveNavKey(digit(1, { repeat: true }), ctx()), null);
  assert.equal(resolveNavKey(digit(1, { shiftKey: true }), ctx()), null);
  assert.equal(resolveNavKey(letter("a", { shiftKey: true }), ctx()), null);
  assert.equal(resolveNavKey(digit(1, { metaKey: true }), ctx()), null);
});

test("they need Alt: the same keys alone, with Ctrl alone or with Shift are not navigation", () => {
  assert.equal(resolveNavKey(digit(1, { altKey: false }), ctx()), null);
  assert.equal(resolveNavKey(letter("a", { altKey: false }), ctx()), null);
  assert.equal(resolveNavKey(digit(1, { altKey: false, ctrlKey: true }), ctx()), null, "Ctrl+1 belongs to the browser's tabs");
  assert.equal(resolveNavKey(digit(1, { ctrlKey: true, shiftKey: true }), ctx()), null);
});

test("no navigation hotkey is an execution hotkey, and no execution hotkey is a navigation one", () => {
  const exec = { enabled: true, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 1000, hasPosition: true };
  // the keys that trade (Ctrl+Alt+letter, Ctrl+Shift+letter) and the old ones (a single Shift, Alt+Shift)
  const run = (extra) => ({ key: "b", shiftKey: false, ctrlKey: true, altKey: true, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra });
  const execEvents = [run({ key: "b" }), run({ key: "s" }), run({ key: "x" }), run({ key: "r" }), run({ key: "Escape", ctrlKey: false, altKey: false }), run({ key: "c" }), run({ key: "b", ctrlKey: false, altKey: true, shiftKey: true }), run({ key: "b", ctrlKey: true, altKey: false, shiftKey: true })];
  for (const event of execEvents) {
    assert.equal(resolveNavKey({ ...event, code: `Key${event.key.toUpperCase()}` }, ctx()), null, `${event.key} is not navigation`);
  }
  // every navigation key, with Shift or not: the execution resolver never takes one
  const navEvents = [digit(1), digit(2), digit(3), digit(4), letter("a"), letter("l"), letter("p"), digit(1, { ctrlKey: true }), digit(9, { ctrlKey: true })];
  for (const event of navEvents) {
    assert.ok(resolveNavKey(event, ctx()), `${event.code} is navigation`);
    assert.equal(resolveHotkey(event, exec), null, `${event.code} is not an execution hotkey`);
  }
  // Alt+B/S/X/R: not navigation either
  for (const l of ["b", "s", "x", "r"]) assert.equal(resolveNavKey(letter(l), ctx()), null);
});

test("a pop-out waits for the desk page's Smart Maker form before a buy or sell goes out", () => {
  const exec = { enabled: true, overlayOpen: false, coin: "BTC", name: "BTC", stale: false, sizeUsd: 1000, hasPosition: true };
  // Smart Maker buy / sell are Ctrl+Alt+B / Ctrl+Alt+S since v1.2.0; Close 50% has no default key, so it is given one here
  const bindings = withBinding(defaultBindings(), "close_50", "Ctrl+Alt+X");
  const key = (k, extra = {}) => ({ key: k, shiftKey: false, ctrlKey: k !== "Escape", altKey: k !== "Escape", metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra });
  for (const k of ["b", "s"]) {
    assert.match(resolveHotkey(key(k), { ...exec, formReady: false }, bindings).blocked, /Smart Maker form of the desk page has not reached this window/);
    assert.deepEqual(resolveHotkey(key(k), { ...exec, formReady: true }, bindings).action, k === "b" ? "buy" : "sell");
    assert.deepEqual(resolveHotkey(key(k), exec, bindings).action, k === "b" ? "buy" : "sell", "the desk page has its own form");
  }
  // the keys that need no form are not held back
  for (const [k, action] of [["x", "close_half"]]) assert.equal(resolveHotkey(key(k), { ...exec, formReady: false }, bindings).action, action);
  // Reverse Position has no default key since v1.1.4: Ctrl+Alt+R fires nothing
  assert.equal(resolveHotkey(key("r"), { ...exec, formReady: true }, bindings), null);
  // Esc has no action of its own any more: it closes things, it never cancels orders
  assert.equal(resolveHotkey(key("Escape"), { ...exec, formReady: false }), null);
});
