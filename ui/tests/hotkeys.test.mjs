import assert from "node:assert/strict";
import { test } from "node:test";
import { paletteKey, resolveHotkey as resolveWith, resolveKey } from "../src/hotkeys.ts";
import { defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";

// v1.2.0: the passive keys that trade are Ctrl+Alt+letter, so a key of these tests is held with Ctrl and Alt (no code: the event is read by what it types).
// Close 50% has no default key since v1.2.0: these tests give it Ctrl+Alt+X, to keep the rules of its old legacy action covered.
const bindings = withBinding(defaultBindings(), "close_50", "Ctrl+Alt+X");
const resolveHotkey = (ev, context) => resolveWith(ev, context, bindings);
const key = (key, extra = {}) => ({ key, shiftKey: false, ctrlKey: key !== "Escape", altKey: key !== "Escape", metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra });
const ctx = (extra = {}) => ({ enabled: true, overlayOpen: false, coin: "xyz:NVDA", stale: false, sizeUsd: 1000, hasPosition: true, ...extra });

// Esc is no execution key: it closes menus and dialogs and never cancels orders (v1.1.3)
const ALL = ["B", "S", "X"];

test("off by default: every key is ignored", () => {
  for (const k of ALL) assert.equal(resolveHotkey(key(k), ctx({ enabled: false })), null);
});

test("each key maps to its action", () => {
  assert.deepEqual(resolveHotkey(key("B"), ctx()), { action: "buy" });
  assert.deepEqual(resolveHotkey(key("S"), ctx()), { action: "sell" });
  assert.deepEqual(resolveHotkey(key("X"), ctx()), { action: "close_half" });
});

test("Esc fires nothing: no default key cancels the orders of a market, with any state of the desk", () => {
  for (const extra of [{}, { stale: true }, { sizeUsd: 0 }, { hasPosition: false }, { coin: "" }, { overlayOpen: true }, { enabled: false }]) {
    for (const shiftKey of [false, true]) assert.equal(resolveHotkey(key("Escape", { shiftKey }), ctx(extra)), null, JSON.stringify(extra));
  }
});

test("Cancel orders on this market fires only on a key the user gave it; stale data, a size or a position never block it", () => {
  const bindings = withBinding(defaultBindings(), "cancel_market", "Ctrl+Shift+Z");
  const press = (extra, state) => resolveKey({ key: "Z", code: "KeyZ", shiftKey: true, ctrlKey: true, altKey: false, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false, ...extra }, { enabled: true, overlayOpen: false, coin: "xyz:NVDA", stale: false, sizeUsd: 1000, hasPosition: true, ...state }, bindings);
  assert.deepEqual(press({}, {}), { id: "cancel_market" });
  assert.deepEqual(press({}, { stale: true }), { id: "cancel_market" });
  assert.deepEqual(press({}, { sizeUsd: 0, hasPosition: false }), { id: "cancel_market" });
  assert.equal(press({}, { overlayOpen: true }), null, "silent behind a dialog");
  assert.equal(press({ targetTag: "INPUT" }, {}), null, "silent in a field");
  assert.equal(press({}, { enabled: false }), null, "silent while the execution hotkeys are off");
  assert.deepEqual(press({}, { coin: "" }), { id: "cancel_market", blocked: "no market selected" });
});

test("lowercase and uppercase letters both count (CapsLock)", () => {
  for (const [lower, action] of [["b", "buy"], ["s", "sell"], ["x", "close_half"]]) {
    assert.deepEqual(resolveHotkey(key(lower), ctx()), { action });
    assert.deepEqual(resolveHotkey(key(lower.toUpperCase()), ctx()), { action });
  }
});

test("bare letters, a single Shift, Alt+Shift (the keys of v1.1.4), Shift+Esc and other keys are not hotkeys", () => {
  for (const k of ["b", "B", "s", "x"]) assert.equal(resolveHotkey(key(k, { ctrlKey: false, altKey: false }), ctx()), null);
  // a single Shift trades nothing any more (it was Shift+B, Shift+S, Shift+X, Shift+R before v1.1.4)
  for (const k of ["b", "B", "s", "S", "x", "X", "r", "R"]) assert.equal(resolveHotkey(key(k, { ctrlKey: false, altKey: false, shiftKey: true }), ctx()), null, `Shift+${k}`);
  // and Alt+Shift, which switches the keyboard layout on Windows, trades nothing since v1.2.0
  for (const k of ["b", "B", "s", "S", "x", "X"]) assert.equal(resolveHotkey(key(k, { ctrlKey: false, shiftKey: true }), ctx()), null, `Alt+Shift+${k}`);
  assert.equal(resolveHotkey(key("Escape", { shiftKey: true }), ctx()), null);
  for (const k of ["C", "?", "Enter", "ArrowUp", " "]) assert.equal(resolveHotkey(key(k), ctx()), null);
});

test("silent while typing: input, textarea, select, contenteditable", () => {
  for (const k of ALL) {
    for (const targetTag of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea", "select"]) {
      assert.equal(resolveHotkey(key(k, { targetTag }), ctx()), null, `${k} in ${targetTag}`);
    }
    assert.equal(resolveHotkey(key(k, { targetTag: "DIV", targetEditable: true }), ctx()), null, `${k} in contenteditable`);
  }
});

test("silent while a dialog or popover is open", () => {
  for (const k of ALL) assert.equal(resolveHotkey(key(k), ctx({ overlayOpen: true })), null);
});

test("silent with Meta or Shift held on top of Ctrl+Alt, and with Ctrl or Alt missing", () => {
  for (const k of ALL) {
    for (const modifier of ["shiftKey", "metaKey"]) {
      assert.equal(resolveHotkey(key(k, { [modifier]: true }), ctx()), null, `${modifier}+${k}`);
    }
    for (const modifier of ["ctrlKey", "altKey"]) {
      assert.equal(resolveHotkey(key(k, { [modifier]: false }), ctx()), null, `no ${modifier} on ${k}`);
    }
  }
});

test("auto-repeat is ignored", () => {
  for (const k of ALL) assert.equal(resolveHotkey(key(k, { repeat: true }), ctx()), null);
});

test("stale data blocks buy, sell and close", () => {
  for (const k of ["B", "S", "X"]) assert.deepEqual(resolveHotkey(key(k), ctx({ stale: true })), { blocked: "stale market data" });
});

test("stale data is reported before a missing size or position", () => {
  assert.deepEqual(resolveHotkey(key("B"), ctx({ stale: true, sizeUsd: 0 })), { blocked: "stale market data" });
  assert.deepEqual(resolveHotkey(key("X"), ctx({ stale: true, hasPosition: false })), { blocked: "stale market data" });
});

test("buy and sell need a size above zero", () => {
  for (const sizeUsd of [0, -5, NaN]) {
    for (const k of ["B", "S"]) {
      const result = resolveHotkey(key(k), ctx({ sizeUsd }));
      assert.ok(result && "blocked" in result && /size/.test(result.blocked), `${k} with size ${sizeUsd}`);
    }
  }
  // the size is the form's, not the position's: the other two keys do not care
  assert.deepEqual(resolveHotkey(key("X"), ctx({ sizeUsd: 0 })), { action: "close_half" });
});

test("closing half needs a position", () => {
  assert.deepEqual(resolveHotkey(key("X"), ctx({ hasPosition: false })), { blocked: "no position on xyz:NVDA" });
  assert.deepEqual(resolveHotkey(key("B"), ctx({ hasPosition: false })), { action: "buy" });
});

test("closing half without a position names a spot pair by its name, never its coin", () => {
  assert.deepEqual(resolveHotkey(key("X"), ctx({ coin: "@107", name: "HYPE/USDC", hasPosition: false })), { blocked: "no position on HYPE/USDC" });
  // without a name the coin is all there is
  assert.deepEqual(resolveHotkey(key("X"), ctx({ coin: "BTC", hasPosition: false })), { blocked: "no position on BTC" });
});

test("no market selected: every key is blocked with the reason", () => {
  for (const k of ALL) assert.deepEqual(resolveHotkey(key(k), ctx({ coin: "" })), { blocked: "no market selected" });
});

test("the silent locks win over a blocked reason", () => {
  const broken = ctx({ coin: "", stale: true, sizeUsd: 0, hasPosition: false });
  assert.equal(resolveHotkey(key("B", { targetTag: "INPUT" }), broken), null);
  assert.equal(resolveHotkey(key("B", { repeat: true }), broken), null);
  assert.equal(resolveHotkey(key("B"), { ...broken, overlayOpen: true }), null);
  assert.equal(resolveHotkey(key("B"), { ...broken, enabled: false }), null);
});

test("Ctrl+K toggles the palette, but not while a confirmation is open", () => {
  const k = (extra = {}) => ({ key: "k", ctrlKey: true, metaKey: false, altKey: false, ...extra });
  assert.equal(paletteKey(k(), false), "toggle");
  assert.equal(paletteKey(k({ ctrlKey: false, metaKey: true }), false), "toggle");
  // Go LIVE asks for a confirmation: the palette must not open under it and take its Enter
  assert.equal(paletteKey(k(), true), "ignore");
  assert.equal(paletteKey(k({ key: "K" }), true), "ignore");
  // other keys and Alt combinations are not the palette's
  assert.equal(paletteKey(k({ altKey: true }), false), null);
  assert.equal(paletteKey(k({ ctrlKey: false }), false), null);
  assert.equal(paletteKey(k({ key: "j" }), false), null);
});
