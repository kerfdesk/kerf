// The words of the tooltips and labels that name a hotkey (src/keyTitles.ts): a key the user moved is the one they read, and an action
// with no key says so. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";
import { intervalOptions, layoutsButtonTitle, paletteButtonLabel, paletteButtonTitle, popFormTitle } from "../src/keyTitles.ts";

const defaults = defaultBindings();

test("on the default keys the words are the ones the page always had", () => {
  assert.equal(layoutsButtonTitle(defaults), "Layouts: save the page as it is, apply a saved or built-in layout, manage them (Alt+L)");
  assert.equal(paletteButtonTitle(defaults), "Search markets and run commands (Ctrl+K)");
  assert.equal(paletteButtonLabel(defaults), "Ctrl K");
  assert.equal(popFormTitle(defaults), "Ctrl+Alt+B / Ctrl+Alt+S in this window start Smart Maker with the desk page's order entry, while it is on this window's market");
});

test("a key moved in Setup is the key the tooltip names", () => {
  const moved = withBinding(withBinding(withBinding(withBinding(defaults, "layouts_menu", "Ctrl+Alt+Y"), "palette", "Ctrl+J"), "buy_maker", "Ctrl+Alt+Shift+B"), "sell_maker", "Ctrl+Alt+Shift+S");
  assert.equal(layoutsButtonTitle(moved), "Layouts: save the page as it is, apply a saved or built-in layout, manage them (Ctrl+Alt+Y)");
  assert.equal(paletteButtonTitle(moved), "Search markets and run commands (Ctrl+J)");
  assert.equal(paletteButtonLabel(moved), "Ctrl J");
  assert.match(popFormTitle(moved), /^Ctrl\+Alt\+Shift\+B \/ Ctrl\+Alt\+Shift\+S in this window start Smart Maker/);
  for (const text of [layoutsButtonTitle(moved), paletteButtonTitle(moved), popFormTitle(moved)]) assert.doesNotMatch(text, /Alt\+L\)|Ctrl\+K|^Ctrl\+Alt\+B \/|\/ Ctrl\+Alt\+S in/);
  // the label never prints a plus: it is a button's face
  assert.equal(paletteButtonLabel(withBinding(defaults, "palette", "Ctrl+Alt+Shift+K")), "Ctrl Alt Shift K");
  assert.equal(paletteButtonLabel(withBinding(defaults, "palette", "F2")), "F2");
  assert.equal(paletteButtonLabel(withBinding(defaults, "palette", "Ctrl+,")), "Ctrl ,");
});

test("an action with no key says so instead of naming the old one", () => {
  const none = withBinding(withBinding(withBinding(withBinding(defaults, "layouts_menu", ""), "palette", ""), "buy_maker", ""), "sell_maker", "");
  assert.equal(layoutsButtonTitle(none), "Layouts: save the page as it is, apply a saved or built-in layout, manage them");
  assert.equal(paletteButtonTitle(none), "Search markets and run commands");
  assert.equal(paletteButtonLabel(none), "Search");
  assert.match(popFormTitle(none), /^The Smart Maker buy and sell actions have no key now \(Setup, Hotkeys\); a key bound to them would start Smart Maker/);
  // one of the two: the verb agrees with it
  const one = withBinding(defaults, "sell_maker", "");
  assert.match(popFormTitle(one), /^Ctrl\+Alt\+B in this window starts Smart Maker/);
});

test("the timeframe switch: seven buttons, each with its name, and the key that shows it on the main chart when the bindings are given", () => {
  const plain = intervalOptions();
  assert.deepEqual(plain.map((option) => option.value), ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
  assert.deepEqual(plain.map((option) => option.label), ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
  assert.deepEqual(plain.map((option) => option.title), ["1-minute candles", "5-minute candles", "15-minute candles", "30-minute candles", "1-hour candles", "4-hour candles", "1-day candles"]);
  assert.deepEqual(intervalOptions(defaults).map((option) => option.title), ["1-minute candles (1)", "5-minute candles (2)", "15-minute candles (3)", "30-minute candles (4)", "1-hour candles (5)", "4-hour candles (6)", "1-day candles (7)"]);
  const moved = withBinding(withBinding(defaults, "tf_6", "F6"), "tf_2", "");
  const titles = intervalOptions(moved).map((option) => option.title);
  assert.equal(titles[5], "4-hour candles (F6)");
  assert.equal(titles[1], "5-minute candles", "a timeframe with no key names none");
});
