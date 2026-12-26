// v1.1.4, Setup and hotkeys, the parts that need no browser: no key that trades sits on a bare key or a single Shift by default,
// Reverse Position has no default key, the old single-Shift defaults are migrated once (a key the person chose is kept), the v1.1.3
// rules of Cancel All hold, and the words the title and the Multi-Account Desk use. The page itself is v114-setup-desk-visual.test.mjs.
// v1.2.0 moved the keys again (Ctrl+Alt, no default on the four closes: tests/v120-hotkeys.test.mjs): the table below is the one of v1.2.0.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIONS,
  ALT_SHIFT_DEFAULTS,
  HOTKEYS_VERSION,
  LEGACY_DEFAULTS,
  RESERVED,
  SINGLE_SHIFT_DEFAULTS,
  bindingProblem,
  bindingsSection,
  defaultBindings,
  parseCombo,
  readBindings,
  reservedReason,
  withBinding,
} from "../src/hotkeyCatalog.ts";
import { FLATTEN_OFF_HINT } from "../src/desks.ts";
import { helpSections } from "../src/hotkeyHelp.ts";
import { resolveKey } from "../src/hotkeys.ts";
import { popFormTitle } from "../src/keyTitles.ts";
import { setupTitleWord } from "../src/setupTab.ts";
import { eventOf } from "./key-events.mjs";

/** True for a key that needs no Ctrl, Alt or Cmd: a bare key or a single Shift. */
const lightKey = (text) => {
  const combo = parseCombo(text);
  return combo !== null && !combo.ctrl && !combo.alt && !combo.meta;
};

// the defaults of v1.2.0 for the keys that changed in v1.1.4, written out here on purpose
const NEW_DEFAULTS = {
  buy_maker: "Ctrl+Alt+B",
  sell_maker: "Ctrl+Alt+S",
  join_bid: "Ctrl+Alt+J",
  join_ask: "Ctrl+Alt+K",
  cancel_last: "Ctrl+Alt+Z",
  stop_to_be: "Ctrl+Alt+E",
  reverse: "",
  close_25: "",
  close_50: "",
  close_75: "",
  close_100: "",
  chase_exit: "Ctrl+Alt+Q",
  quick_close_25: "Ctrl+Alt+A",
  quick_close_50: "Ctrl+Alt+D",
};

test("no action that places, changes, cancels or closes anything sits on a bare key or a single Shift by default", () => {
  const defaults = defaultBindings();
  const trading = ACTIONS.filter((action) => action.sends);
  assert.ok(trading.length >= 19, "the catalogue lists the actions that trade");
  for (const action of trading) assert.ok(!lightKey(defaults[action.id]), `${action.id} is on ${defaults[action.id] || "no key"}`);
  // the actions that move nothing on the exchange may keep a light key (the timeframes are plain digits, M and L are view keys)
  assert.equal(defaults.tf_1, "1");
  assert.equal(defaults.toggle_magnet, "M");
  assert.equal(defaults.key_levels, "L");
  // and the table of the brief is the catalogue's
  for (const [id, key] of Object.entries(NEW_DEFAULTS)) assert.equal(defaults[id], key, id);
  // the market orders, Flatten All and Cancel All stay on Ctrl+Shift (v1.1.3), Cancel orders on this market on nothing
  assert.deepEqual([defaults.buy_market, defaults.sell_market, defaults.flatten_all, defaults.cancel_all], ["Ctrl+Shift+B", "Ctrl+Shift+S", "Ctrl+Shift+F", "Ctrl+Shift+X"]);
  assert.equal(defaults.cancel_market, "");
});

test("Move Stop to Breakeven and Reverse Position are not neighbours: Reverse has no default key, and nothing is on R", () => {
  const defaults = defaultBindings();
  assert.equal(defaults.reverse, "");
  assert.equal(defaults.stop_to_be, "Ctrl+Alt+E");
  // nothing of the catalogue is on R next to E, with any modifiers a trading key has
  for (const text of ["R", "Shift+R", "Alt+Shift+R", "Ctrl+Shift+R"]) assert.ok(!Object.values(defaults).includes(text), `${text} is nobody's default`);
  // the key can still be given by hand: it is an action that sends, so it needs a modifier
  const reverse = ACTIONS.find((action) => action.id === "reverse");
  assert.equal(reverse.sends, true);
  assert.equal(bindingProblem(reverse, parseCombo("Alt+Shift+Y")), null);
  assert.match(bindingProblem(reverse, parseCombo("R")), /stray touch/);
});

test("every default reaches the page: none is a combination the browser or the system keeps, and none of the usual thefts is a default", () => {
  for (const action of ACTIONS) {
    if (action.default === "") continue;
    assert.equal(reservedReason(parseCombo(action.default)), null, `${action.id}: ${action.default}`);
  }
  const taken = new Set(Object.values(defaultBindings()));
  for (const text of ["Ctrl+W", "Ctrl+T", "Ctrl+N", "Ctrl+R", "Ctrl+Shift+R", "Ctrl+L", "Alt+D", "Alt+F4", "F5", "F11", "F12"]) assert.ok(!taken.has(text), `${text} is a default`);
  // the reserved list names Ctrl+Shift+R and Alt+F4 (the editor refuses them for anyone)
  assert.ok(RESERVED.some((row) => row.combo === "Ctrl+Shift+R"));
  assert.ok(RESERVED.some((row) => row.combo === "Alt+F4"));
});

test("the old single-Shift defaults are migrated to the new defaults, once: a section of the first version is read through the table, the second is not", () => {
  assert.equal(HOTKEYS_VERSION, 3, "v1.2.0 writes the third version of the section");
  assert.deepEqual(Object.keys(SINGLE_SHIFT_DEFAULTS).sort(), Object.keys(NEW_DEFAULTS).sort(), "the table has a line for each key that moved");
  for (const [id, old] of Object.entries(SINGLE_SHIFT_DEFAULTS)) assert.ok(lightKey(old) && parseCombo(old).shift, `${id}: ${old} was a single Shift`);
  // every old default stored by an older Setup: all are read as the new defaults
  const migrated = readBindings({ v: 1, bindings: { ...SINGLE_SHIFT_DEFAULTS, ...LEGACY_DEFAULTS } });
  assert.deepEqual(migrated, defaultBindings());
  // the same values spelled another way are the same keys
  assert.equal(readBindings({ v: 1, bindings: { buy_maker: "shift+b", reverse: "shift+r" } }).buy_maker, "Ctrl+Alt+B");
  assert.equal(readBindings({ v: 1, bindings: { reverse: "shift+r" } }).reverse, "", "the key Reverse Position had is gone, not kept");
  // after the migration no action that trades is on a light key
  for (const action of ACTIONS.filter((candidate) => candidate.sends)) assert.ok(!lightKey(migrated[action.id]), `${action.id} after the migration: ${migrated[action.id]}`);
  // saved again, the section is the current version and holds nothing (everything is on its default)
  assert.deepEqual(bindingsSection(migrated), { v: 3, bindings: {} });
  // from the second version on a value is a choice (Shift+B is no default of v1.1.4): Shift+B for Buy, chosen by hand now, stays
  const chosen = readBindings({ v: 3, bindings: { buy_maker: "Shift+B", reverse: "Shift+R" } });
  assert.equal(readBindings({ v: 2, bindings: { buy_maker: "Shift+B" } }).buy_maker, "Shift+B");
  assert.equal(chosen.buy_maker, "Shift+B");
  assert.equal(chosen.reverse, "Shift+R");
  assert.deepEqual(readBindings(bindingsSection(chosen)), chosen, "and it survives a save and a read");
});

test("a key the person chose is kept by the migration: another key, no key, the old key of another action, a swap", () => {
  const read = readBindings({
    v: 1,
    bindings: {
      buy_maker: "Ctrl+Alt+B", // another key for the action
      sell_maker: "", // deliberately no key
      close_25: "Shift+X", // the old key of Close 50%, chosen for Close 25%
      close_50: "Shift+1", // and the other way round: a swap is a choice
      stop_to_be: "Alt+Shift+Y",
      join_bid: "Shift+J", // an old default of its own action: migrated
    },
  });
  assert.equal(read.buy_maker, "Ctrl+Alt+B");
  assert.equal(read.sell_maker, "", "an unbound action stays unbound");
  assert.equal(read.close_25, "Shift+X");
  assert.equal(read.close_50, "Shift+1");
  assert.equal(read.stop_to_be, "Alt+Shift+Y");
  assert.equal(read.join_bid, "Ctrl+Alt+J");
  // what was not stored follows the new defaults
  assert.equal(read.join_ask, "Ctrl+Alt+K");
  assert.equal(read.reverse, "");
  // a chosen key on one of the new defaults takes it from that action, as a choice always won over a default
  const takes = readBindings({ v: 1, bindings: { chart_fit: "Ctrl+Alt+B" } });
  assert.equal(takes.chart_fit, "Ctrl+Alt+B");
  assert.equal(takes.buy_maker, "");
});

test("the v1.1.3 rules stay: Cancel All is Ctrl+Shift+X and silent in a field of any kind, Cancel orders on this market has no key, Esc cancels nothing", () => {
  const defaults = defaultBindings();
  assert.equal(defaults.cancel_all, "Ctrl+Shift+X");
  assert.equal(defaults.cancel_market, "");
  const ready = { enabled: true, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 1000, hasPosition: true, oneClick: true, hasBook: true };
  assert.deepEqual(resolveKey(eventOf("Ctrl+Shift+X"), ready, defaults), { id: "cancel_all" });
  for (const targetTag of ["INPUT", "TEXTAREA", "SELECT"]) assert.equal(resolveKey(eventOf("Ctrl+Shift+X", { targetTag }), ready, defaults), null, targetTag);
  assert.equal(resolveKey(eventOf("Ctrl+Shift+X", { targetTag: "DIV", targetEditable: true }), ready, defaults), null, "contenteditable");
  assert.equal(resolveKey(eventOf("Esc"), ready, defaults), null);
  // the old v1.1.3 single-Shift keys of the trading actions fire nothing on the defaults now
  for (const text of Object.values(SINGLE_SHIFT_DEFAULTS)) assert.equal(resolveKey(eventOf(text), ready, defaults), null, text);
  // and so do the Alt+Shift keys of v1.1.4
  for (const text of Object.values(ALT_SHIFT_DEFAULTS)) assert.equal(resolveKey(eventOf(text), ready, defaults), null, text);
  // and the new ones fire their action
  for (const [id, key] of Object.entries(NEW_DEFAULTS)) {
    if (key === "") continue;
    assert.equal(resolveKey(eventOf(key), ready, defaults)?.id, id, key);
    assert.equal(resolveKey(eventOf(key, { targetTag: "INPUT" }), ready, defaults), null, `${key} in a field`);
  }
});

test("the hotkey list and the tooltips name the new keys, and Reverse Position is counted as a key that is not bound", () => {
  const { sections, unbound } = helpSections(defaultBindings());
  const rows = Object.fromEntries(sections.flatMap((section) => section.rows.map((row) => [row.ids[0], row])));
  assert.equal(rows.buy_maker.keys, "Ctrl+Alt+B");
  assert.equal(rows.stop_to_be.keys, "Ctrl+Alt+E");
  assert.ok(!rows.close_100, "the fixed-share closes have no default key: they are counted, not listed");
  assert.ok(!rows.reverse);
  assert.equal(unbound, ACTIONS.filter((action) => action.default === "").length);
  assert.ok(ACTIONS.find((action) => action.id === "reverse").default === "" && unbound >= 8);
  assert.equal(popFormTitle(defaultBindings()), "Ctrl+Alt+B / Ctrl+Alt+S in this window start Smart Maker with the desk page's order entry, while it is on this window's market");
  // a person who gives Reverse a key sees it in the list
  const given = helpSections(withBinding(defaultBindings(), "reverse", "Ctrl+Alt+R"));
  assert.equal(given.sections.flatMap((section) => section.rows).find((row) => row.ids[0] === "reverse").keys, "Ctrl+Alt+R");
});

test("the title of Setup says SANDBOX on the simulated core and the network on a real one", () => {
  assert.equal(setupTitleWord({ sandbox: true, network: "mainnet" }), "Sandbox");
  assert.equal(setupTitleWord({ sandbox: true, network: "testnet" }), "Sandbox");
  assert.equal(setupTitleWord({ sandbox: false, network: "mainnet" }), "mainnet");
  assert.equal(setupTitleWord({ network: "mainnet" }), "mainnet");
  assert.equal(setupTitleWord({ network: "testnet" }), "testnet");
  assert.equal(setupTitleWord(null), "");
});

test("the Multi-Account Desk hint says what the group limit does with Flatten switched off", () => {
  assert.equal(FLATTEN_OFF_HINT, "Limit pauses new copies only: existing open positions stay open until flattened");
});
