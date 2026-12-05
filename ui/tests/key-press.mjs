// Presses a combination ("Ctrl+Shift+B", "Alt+1", "?", "Esc", "F2") in the page the way a keyboard does: the physical key in
// `code`, what it types in `key`, the modifiers as a bit field (Alt 1, Ctrl 2, Meta 4, Shift 8). Shared by the hotkey browser tests.
// Not a test file itself.

import { parseCombo } from "../src/hotkeyCatalog.ts";

const SHIFTED = "!@#$%^&*()";
const PUNCT = { ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], ";": ["Semicolon", 186], "'": ["Quote", 222], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], "-": ["Minus", 189], "=": ["Equal", 187], "`": ["Backquote", 192], "\\": ["Backslash", 220] };
const NAMED = { Esc: ["Escape", "Escape", 27], Enter: ["Enter", "Enter", 13], Tab: ["Tab", "Tab", 9], Space: [" ", "Space", 32], Backspace: ["Backspace", "Backspace", 8], Delete: ["Delete", "Delete", 46], Up: ["ArrowUp", "ArrowUp", 38], Down: ["ArrowDown", "ArrowDown", 40], Left: ["ArrowLeft", "ArrowLeft", 37], Right: ["ArrowRight", "ArrowRight", 39] };

/** `{ key, code, modifiers, vk }` for a combination. */
export function keyParts(text) {
  const combo = parseCombo(text);
  if (!combo) throw new Error(`not a combination: ${text}`);
  const modifiers = (combo.alt ? 1 : 0) | (combo.ctrl ? 2 : 0) | (combo.meta ? 4 : 0) | (combo.shift ? 8 : 0);
  let key;
  let code;
  let vk;
  if (/^[A-Z]$/.test(combo.key)) {
    key = combo.shift ? combo.key : combo.key.toLowerCase();
    code = `Key${combo.key}`;
    vk = combo.key.charCodeAt(0);
  } else if (/^[0-9]$/.test(combo.key)) {
    key = combo.shift ? SHIFTED[(Number(combo.key) + 9) % 10] : combo.key;
    code = `Digit${combo.key}`;
    vk = 48 + Number(combo.key);
  } else if (/^F\d+$/.test(combo.key)) {
    key = combo.key;
    code = combo.key;
    vk = 111 + Number(combo.key.slice(1));
  } else if (combo.key === "/" && combo.shift && !combo.ctrl && !combo.alt && !combo.meta) {
    key = "?";
    code = "Slash";
    vk = 191;
  } else if (PUNCT[combo.key]) {
    [code, vk] = PUNCT[combo.key];
    key = combo.key;
  } else {
    [key, code, vk] = NAMED[combo.key];
  }
  return { key, code, modifiers, vk };
}

/** Presses and releases a combination, and lets the page draw. */
export async function press(desk, text) {
  const { key, code, modifiers, vk } = keyParts(text);
  await desk.chord(key, code, modifiers, vk);
}

/** Presses a key held down: `repeat` keydowns after the first, as auto-repeat sends them. */
export async function pressRepeated(desk, text, times) {
  const { key, code, modifiers, vk } = keyParts(text);
  for (let i = 0; i < times; i += 1) await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, modifiers, windowsVirtualKeyCode: vk, autoRepeat: i > 0 });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk });
  await desk.frame();
}
