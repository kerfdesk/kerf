// A keydown of a combination as a keyboard reports it: the physical key in `code`, what it types in `key`.
// Shared by the hotkey tests. Not a test file itself.

import assert from "node:assert/strict";
import { parseCombo } from "../src/hotkeyCatalog.ts";

const SHIFTED = "!@#$%^&*()";
const PUNCT = { ",": "Comma", ".": "Period", "/": "Slash", ";": "Semicolon", "'": "Quote", "[": "BracketLeft", "]": "BracketRight", "-": "Minus", "=": "Equal", "`": "Backquote", "\\": "Backslash" };
const NAMED = { Esc: "Escape", Enter: "Enter", Tab: "Tab", Space: " ", Backspace: "Backspace", Delete: "Delete", Insert: "Insert", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" };

/** the event of `text` ("Ctrl+Shift+B") with the page's own fields added: `eventOf("Shift+B", { targetTag: "INPUT" })` */
export function eventOf(text, extra = {}) {
  const combo = parseCombo(text);
  assert.ok(combo, `${text} parses`);
  let key;
  let code;
  if (/^[A-Z]$/.test(combo.key)) {
    key = combo.shift ? combo.key : combo.key.toLowerCase();
    code = `Key${combo.key}`;
  } else if (/^[0-9]$/.test(combo.key)) {
    key = combo.shift ? SHIFTED[(Number(combo.key) + 9) % 10] : combo.key;
    code = `Digit${combo.key}`;
  } else if (/^F\d+$/.test(combo.key)) {
    key = combo.key;
    code = combo.key;
  } else if (combo.key === "/" && combo.shift && !combo.ctrl && !combo.alt && !combo.meta) {
    key = "?";
    code = "Slash";
  } else if (PUNCT[combo.key]) {
    key = combo.key;
    code = PUNCT[combo.key];
  } else {
    key = NAMED[combo.key];
    code = combo.key === "Space" ? "Space" : combo.key === "Esc" ? "Escape" : NAMED[combo.key];
  }
  return { key, code, shiftKey: combo.shift, ctrlKey: combo.ctrl, altKey: combo.alt, metaKey: combo.meta, repeat: false, targetTag: "BODY", targetEditable: false, ...extra };
}
