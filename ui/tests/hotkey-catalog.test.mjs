// The hotkey catalogue: every action with its default key, the combinations (parse, print, read off a keydown),
// the combinations the browser and the OS keep for themselves, conflicts, and the lenient reading of the saved
// section. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIONS,
  ACTION_GROUPS,
  HOTKEYS_VERSION,
  RESERVED,
  actionById,
  actionOfEvent,
  bindingProblem,
  bindingsSection,
  canonicalCombo,
  comboOfEvent,
  conflictsOf,
  defaultBindings,
  eventMatches,
  holdersOf,
  keyHint,
  parseCombo,
  printCombo,
  readBindings,
  reservedReason,
  withBinding,
} from "../src/hotkeyCatalog.ts";
import { INTERVALS } from "../src/chart.ts";
import { eventOf } from "./key-events.mjs";

// the table of the v1.2.0 brief, written out here on purpose: the catalogue is checked against it, not against itself
const BRIEF_DEFAULTS = {
  buy_maker: "Ctrl+Alt+B",
  sell_maker: "Ctrl+Alt+S",
  buy_market: "Ctrl+Shift+B",
  sell_market: "Ctrl+Shift+S",
  join_bid: "Ctrl+Alt+J",
  join_ask: "Ctrl+Alt+K",
  cancel_last: "Ctrl+Alt+Z",
  take_now: "Ctrl+Shift+M",
  cancel_market: "",
  cancel_all: "Ctrl+Shift+X",
  flatten_all: "Ctrl+Shift+F",
  stop_to_be: "Ctrl+Alt+E",
  reverse: "",
  close_25: "",
  close_50: "",
  close_75: "",
  close_100: "",
  chase_exit: "Ctrl+Alt+Q",
  quick_close_25: "Ctrl+Alt+A",
  quick_close_50: "Ctrl+Alt+D",
  toggle_one_click: "",
  size_half: "",
  size_double: "",
  // v1.2.3: the two keys of an AI agent's proposal, on the Ctrl+Alt letters no other default and no other test uses
  proposal_confirm: "Ctrl+Alt+O",
  proposal_reject: "Ctrl+Alt+I",
  tf_1: "1",
  tf_2: "2",
  tf_3: "3",
  tf_4: "4",
  tf_5: "5",
  tf_6: "6",
  tf_7: "7",
  chart_reset: "Alt+R",
  chart_auto: "Alt+S",
  chart_fit: "Alt+F",
  chart_lock: "",
  toggle_crosshair: "Alt+C",
  toggle_magnet: "M",
  key_levels: "L",
  tool_rr: "Alt+B",
  tool_hline: "Alt+H",
  toggle_sync: "Alt+Y",
  workspace_1: "Alt+1",
  workspace_2: "Alt+2",
  workspace_3: "Alt+3",
  workspace_4: "Alt+4",
  workspace_5: "Alt+5",
  workspace_6: "Alt+6",
  workspace_7: "Alt+7",
  workspace_8: "Alt+8",
  workspace_9: "Alt+9",
  tab_radar: "",
  tab_pairs: "",
  tab_smart: "",
  tab_guard: "",
  open_analytics: "Alt+A",
  layouts_menu: "Alt+L",
  pop_out_chart: "Alt+P",
  account_1: "Ctrl+Alt+1",
  account_2: "Ctrl+Alt+2",
  account_3: "Ctrl+Alt+3",
  account_4: "Ctrl+Alt+4",
  account_5: "Ctrl+Alt+5",
  account_6: "Ctrl+Alt+6",
  account_7: "Ctrl+Alt+7",
  account_8: "Ctrl+Alt+8",
  account_9: "Ctrl+Alt+9",
  palette: "Ctrl+K",
  hotkey_help: "?",
  open_setup: "Ctrl+,",
  // v1.2.3: share mode, the one key that hides the addresses, balances and sizes
  toggle_share: "Alt+V",
  // v1.3: the three modes of the desk, the focus mode, and the panels that slide over the grid
  mode_trading: "F2",
  mode_review: "F3",
  mode_automation: "F4",
  mode_bots: "F8",
  focus_mode: "F9",
  drawer_markets: "Alt+M",
  drawer_xray: "Alt+X",
  drawer_dossier: "Alt+W",
  drawer_top: "Alt+T",
  drawer_pulse: "Alt+U",
  drawer_news: "Alt+N",
};

test("the catalogue holds 35 actions or more, each with an id, a label, what it does and a group, and no id twice", () => {
  assert.ok(ACTIONS.length >= 35, `${ACTIONS.length} actions`);
  const ids = new Set();
  for (const action of ACTIONS) {
    assert.match(action.id, /^[a-z][a-z0-9_]*$/, action.id);
    assert.ok(!ids.has(action.id), `${action.id} twice`);
    ids.add(action.id);
    assert.ok(action.label.trim().length >= 3 && action.label.length <= 40, `${action.id}: label ${JSON.stringify(action.label)}`);
    assert.ok(action.what.trim().length >= 8, `${action.id}: what it does`);
    assert.ok(ACTION_GROUPS.includes(action.group), `${action.id}: group ${action.group}`);
    assert.ok(["exec", "always", "free"].includes(action.gate), action.id);
    assert.ok(["block", "besides-layouts", "toggle", "always"].includes(action.overlay), action.id);
  }
  for (const group of ACTION_GROUPS) assert.ok(ACTIONS.some((a) => a.group === group), `the group ${group} has actions`);
  // the labels are unique too: the palette and the editor tell two rows apart by them
  assert.equal(new Set(ACTIONS.map((a) => a.label)).size, ACTIONS.length, "a label twice");
  assert.equal(actionById("buy_market")?.label, "Buy Market");
  assert.equal(actionById("nope"), undefined);
});

test("every default of the brief is the catalogue's default, and the catalogue has nothing else", () => {
  const mine = Object.fromEntries(ACTIONS.map((a) => [a.id, a.default]));
  assert.deepEqual(mine, BRIEF_DEFAULTS);
  assert.deepEqual(defaultBindings(), BRIEF_DEFAULTS);
  // the product page and Setup say how many keys there are: this is the number they are written from (the page's own test reads it)
  assert.equal(ACTIONS.length, 82);
});

test("every kept default is kept: Ctrl+Alt+B/S, Ctrl+Shift+B/S/X/F, ?, Ctrl+K, Alt+1..4, Alt+A, Alt+L, Alt+P, Ctrl+Alt+1..9, Alt+R", () => {
  const defaults = defaultBindings();
  const at = (text) => Object.entries(defaults).filter(([, bound]) => bound === text).map(([id]) => id);
  assert.deepEqual(at("Ctrl+Alt+B"), ["buy_maker"]);
  assert.deepEqual(at("Ctrl+Alt+S"), ["sell_maker"]);
  assert.deepEqual(at("Ctrl+Shift+B"), ["buy_market"]);
  assert.deepEqual(at("Ctrl+Shift+S"), ["sell_market"]);
  assert.deepEqual(at("Ctrl+Shift+F"), ["flatten_all"]);
  // v1.2.0: no default sits on Alt+Shift, and the four fixed-share closes have no default key
  for (const text of ["Alt+Shift+B", "Alt+Shift+S", "Alt+Shift+X", "Alt+Shift+1", "Alt+Shift+3", "Alt+Shift+4"]) assert.deepEqual(at(text), [], text);
  for (const id of ["close_25", "close_50", "close_75", "close_100"]) assert.equal(defaults[id], "", id);
  // v1.1.4: no key that trades is on a single Shift, and Reverse Position has no default key
  for (const text of ["Shift+B", "Shift+S", "Shift+X", "Shift+R", "Shift+E"]) assert.deepEqual(at(text), [], text);
  assert.equal(defaults.reverse, "");
  // v1.1.3: Esc and a bare Shift+C are no default of any action (Esc closes, it never cancels orders)
  assert.deepEqual(at("Esc"), []);
  assert.deepEqual(at("Shift+C"), []);
  assert.deepEqual(at("Ctrl+Shift+X"), ["cancel_all"]);
  assert.deepEqual(at("?"), ["hotkey_help"]);
  assert.deepEqual(at("Ctrl+K"), ["palette"]);
  for (let n = 1; n <= 4; n += 1) assert.deepEqual(at(`Alt+${n}`), [`workspace_${n}`]);
  assert.deepEqual(at("Alt+A"), ["open_analytics"]);
  assert.deepEqual(at("Alt+L"), ["layouts_menu"]);
  assert.deepEqual(at("Alt+P"), ["pop_out_chart"]);
  for (let n = 1; n <= 9; n += 1) assert.deepEqual(at(`Ctrl+Alt+${n}`), [`account_${n}`]);
  assert.deepEqual(at("Alt+R"), ["chart_reset"]);
});

test("a default parses to itself, passes the editor's own checks, and no two defaults are one key", () => {
  const seen = new Map();
  for (const action of ACTIONS) {
    if (action.default === "") continue;
    assert.equal(canonicalCombo(action.default), action.default, `${action.id}: ${action.default} is written as it prints`);
    assert.equal(bindingProblem(action, parseCombo(action.default)), null, `${action.id}: ${action.default}`);
    assert.ok(!seen.has(action.default), `${action.default} is on ${seen.get(action.default)} and on ${action.id}`);
    seen.set(action.default, action.id);
  }
  assert.equal(conflictsOf(defaultBindings()).size, 0);
});

test("the timeframe keys 1 to 7 are the chart's seven timeframes in order: 1m, 5m, 15m, 30m, 1h, 4h, 1d", () => {
  assert.deepEqual(INTERVALS, ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
  const tf = ACTIONS.filter((a) => a.id.startsWith("tf_"));
  assert.equal(tf.length, 7);
  tf.forEach((action, i) => {
    assert.equal(action.id, `tf_${i + 1}`);
    assert.equal(action.label, `Timeframe ${INTERVALS[i]}`);
    assert.equal(action.default, String(i + 1));
  });
});

test("combinations are read case-blind and in any order, printed in one order; `?` is Shift with the slash", () => {
  for (const [typed, printed] of [
    ["ctrl+shift+b", "Ctrl+Shift+B"],
    ["Shift+Ctrl+B", "Ctrl+Shift+B"],
    ["B+Shift".split("+").reverse().join("+"), "Shift+B"],
    ["alt+1", "Alt+1"],
    ["Command+K", "Cmd+K"],
    ["Meta+K", "Cmd+K"],
    ["win+K", "Cmd+K"],
    ["Option+R", "Alt+R"],
    ["Control+Alt+9", "Ctrl+Alt+9"],
    ["escape", "Esc"],
    ["Esc", "Esc"],
    ["f2", "F2"],
    ["Shift+F12", "Shift+F12"],
    ["Ctrl+,", "Ctrl+,"],
    ["Alt+[", "Alt+["],
    ["Ctrl+PgUp", "Ctrl+PageUp"],
    ["Alt+ArrowLeft", "Alt+Left"],
    ["Alt+Del", "Alt+Delete"],
    ["?", "?"],
    ["Shift+/", "?"],
    ["Shift+?", "?"],
    ["Ctrl+/", "Ctrl+/"],
    ["Alt+Shift+Ctrl+Cmd+Z", "Ctrl+Alt+Shift+Cmd+Z"],
  ]) {
    assert.equal(canonicalCombo(typed), printed, typed);
    assert.equal(canonicalCombo(printed), printed, `${printed} is stable`);
  }
});

test("what is not a combination is nothing: no key, two keys, a modifier twice, a modifier alone, an unknown key", () => {
  for (const bad of ["", " ", "Ctrl", "Ctrl+", "+B", "Ctrl+Shift", "Shift+Alt+Ctrl", "B+C", "Ctrl+Ctrl+B", "Ctrl++", "Ctrl+Foo", "Foo+B", "F13", "F0", "Ctrl+Shift+?x", "Ctrl+Alt+Alt+B", "ab", "Shift+Shift", "É", "Ctrl+É"]) {
    assert.equal(parseCombo(bad), null, JSON.stringify(bad));
  }
  for (const notText of [undefined, null, 0, 7, true, {}, [], ["Ctrl+B"]]) assert.equal(parseCombo(notText), null);
  assert.equal(parseCombo("x".repeat(500)), null);
});

test("a keydown is read by the physical key: letters and digits keep working on another layout", () => {
  const read = (event) => {
    const combo = comboOfEvent({ shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...event });
    return combo ? printCombo(combo) : null;
  };
  assert.equal(read({ key: "b", code: "KeyB" }), "B");
  assert.equal(read({ key: "B", code: "KeyB", shiftKey: true }), "Shift+B");
  // Cyrillic: the B key types "\u0438"; Greek: "β"; a Mac's Option+B types "∫"
  assert.equal(read({ key: "\u0438", code: "KeyB", shiftKey: true }), "Shift+B");
  assert.equal(read({ key: "β", code: "KeyB", altKey: true }), "Alt+B");
  assert.equal(read({ key: "∫", code: "KeyB", altKey: true }), "Alt+B");
  // AZERTY: the 1 key types "&", with Shift "1"; the digit is the key's place
  assert.equal(read({ key: "&", code: "Digit1" }), "1");
  assert.equal(read({ key: "1", code: "Digit1", shiftKey: true }), "Shift+1");
  assert.equal(read({ key: "!", code: "Digit1", shiftKey: true }), "Shift+1");
  assert.equal(read({ key: "¡", code: "Digit1", altKey: true }), "Alt+1");
  assert.equal(read({ key: "0", code: "Digit0" }), "0");
  // the physical key wins: a Dvorak layout that types "a" on the Q place still sends the Q key (v1.2.0: the key is matched by its place)
  assert.equal(read({ key: "a", code: "KeyQ" }), "Q");
  // the numpad is left alone
  assert.equal(read({ key: "1", code: "Numpad1" }), null);
  assert.equal(read({ key: "1", code: "Numpad1", altKey: true }), null);
  // punctuation by its place, named keys, function keys
  assert.equal(read({ key: ",", code: "Comma", ctrlKey: true }), "Ctrl+,");
  assert.equal(read({ key: "<", code: "Comma", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+,");
  assert.equal(read({ key: "Escape", code: "Escape" }), "Esc");
  assert.equal(read({ key: "ArrowUp", code: "ArrowUp" }), "Up");
  assert.equal(read({ key: " ", code: "Space" }), "Space");
  assert.equal(read({ key: "F5", code: "F5" }), "F5");
  // `?` wherever the layout puts it
  assert.equal(read({ key: "?", code: "Slash", shiftKey: true }), "?");
  assert.equal(read({ key: "?", code: "Minus", shiftKey: true }), "?");
  assert.equal(read({ key: "?", shiftKey: true }), "?");
  // a modifier alone, a dead key, the input method: no key
  for (const key of ["Shift", "Control", "Alt", "Meta", "Dead", "Process", "CapsLock", "Unidentified"]) assert.equal(read({ key, code: key }), null, key);
  // an event with no code (a synthetic one) is read by what it types
  assert.equal(read({ key: "b", shiftKey: true }), "Shift+B");
  assert.equal(read({ key: "3" }), "3");
  assert.equal(read({ key: ",", ctrlKey: true }), "Ctrl+,");
});

test("what the browser and the system keep for themselves is refused with the reason", () => {
  for (const text of ["Ctrl+W", "Ctrl+T", "Ctrl+N", "Ctrl+Tab", "Alt+F4", "F5", "Ctrl+R", "Ctrl+L", "Cmd+Q", "Cmd+W"]) {
    const reason = reservedReason(parseCombo(text));
    assert.ok(reason && reason.length > 10, `${text} is reserved`);
    assert.ok(RESERVED.some((row) => row.combo === text), `${text} is in the list`);
  }
  for (const text of ["Ctrl+Shift+W", "Ctrl+Shift+T", "Ctrl+Shift+N", "Ctrl+Shift+Tab", "Ctrl+PageUp", "Ctrl+PageDown", "Ctrl+F5", "Ctrl+Shift+R", "F11", "F12", "F6", "Alt+Tab", "Cmd+Tab", "Cmd+H", "Ctrl+Esc", "Ctrl+Shift+Esc", "Ctrl+Alt+Delete"]) {
    assert.ok(reservedReason(parseCombo(text)), `${text} is reserved`);
  }
  // Ctrl+1..9 and Cmd+1..9 are the browser's tabs; Ctrl+Alt+digit is not
  for (let n = 1; n <= 9; n += 1) {
    assert.ok(reservedReason(parseCombo(`Ctrl+${n}`)), `Ctrl+${n}`);
    assert.ok(reservedReason(parseCombo(`Cmd+${n}`)), `Cmd+${n}`);
    assert.equal(reservedReason(parseCombo(`Ctrl+Alt+${n}`)), null, `Ctrl+Alt+${n}`);
  }
  // keys that move around the page and press buttons are not for a bare binding
  for (const key of ["Tab", "Enter", "Space", "Backspace", "Delete", "Up", "Down", "Left", "Right", "Home", "End", "PageUp", "PageDown", "Insert"]) {
    assert.ok(reservedReason(parseCombo(key)), `${key} alone`);
    assert.ok(reservedReason(parseCombo(`Shift+${key}`)), `Shift+${key}`);
    // with Alt the key is no longer a bare one (Alt+Tab and Alt+Space are the system's, and say so)
    if (key !== "Tab" && key !== "Space") assert.equal(reservedReason(parseCombo(`Alt+${key}`)), null, `Alt+${key} is free`);
  }
  // and what is fine is fine
  for (const text of ["Shift+B", "Alt+Shift+B", "Alt+Shift+1", "Ctrl+Shift+B", "Alt+1", "Ctrl+Alt+1", "Ctrl+,", "Esc", "F2", "F7", "1", "?", "Ctrl+K", "Cmd+K"]) assert.equal(reservedReason(parseCombo(text)), null, text);
  // every reason tells whose key it is
  for (const row of RESERVED) assert.match(row.why, /browser|system/, row.combo);
});

test("a binding for an action that sends an order needs a modifier; the function keys do not, and Esc is refused (it only closes)", () => {
  const buy = actionById("buy_maker");
  const palette = actionById("palette");
  assert.match(bindingProblem(buy, parseCombo("B")), /stray touch/);
  assert.match(bindingProblem(buy, parseCombo("5")), /stray touch/);
  assert.match(bindingProblem(buy, parseCombo("Ctrl+W")), /is not available: the browser closes the tab/);
  assert.match(bindingProblem(buy, parseCombo("Esc")), /Esc is kept for closing/);
  assert.match(bindingProblem(actionById("cancel_market"), parseCombo("Esc")), /cannot send or cancel orders/);
  assert.equal(bindingProblem(actionById("cancel_market"), parseCombo("Ctrl+Shift+Z")), null);
  assert.equal(bindingProblem(actionById("cancel_all"), parseCombo("Ctrl+Shift+X")), null);
  assert.equal(bindingProblem(buy, parseCombo("F2")), null);
  assert.equal(bindingProblem(buy, parseCombo("Shift+B")), null);
  assert.equal(bindingProblem(buy, parseCombo("Alt+B")), null);
  // a key that sends nothing may be bare: the timeframes are plain digits
  assert.equal(bindingProblem(palette, parseCombo("B")), null);
  assert.equal(bindingProblem(actionById("tf_1"), parseCombo("8")), null);
  // sends is true for every action that places, cancels, closes or changes an order
  for (const id of ["buy_maker", "sell_maker", "buy_market", "sell_market", "join_bid", "join_ask", "cancel_last", "take_now", "cancel_market", "cancel_all", "flatten_all", "stop_to_be", "reverse", "close_25", "close_50", "close_75", "close_100", "chase_exit", "toggle_one_click"]) {
    assert.equal(actionById(id).sends, true, id);
  }
  for (const action of ACTIONS) if (action.group === "Chart" || action.group === "Navigation") assert.equal(action.sends, false, action.id);
});

test("a key bound twice is a conflict on both rows; holdersOf names the others", () => {
  const bindings = withBinding(withBinding(defaultBindings(), "sell_market", "Ctrl+Alt+B"), "close_25", "Ctrl+Shift+B");
  const conflicts = conflictsOf(bindings);
  assert.deepEqual([...conflicts.keys()].sort(), ["buy_maker", "buy_market", "close_25", "sell_market"].sort());
  assert.deepEqual(conflicts.get("buy_maker"), ["sell_market"]);
  assert.deepEqual(conflicts.get("sell_market"), ["buy_maker"]);
  assert.deepEqual(conflicts.get("buy_market"), ["close_25"]);
  assert.deepEqual(holdersOf(defaultBindings(), "sell_maker", parseCombo("Ctrl+Alt+B")).map((a) => a.id), ["buy_maker"]);
  assert.deepEqual(holdersOf(defaultBindings(), "buy_maker", parseCombo("Ctrl+Alt+B")), [], "an action does not conflict with itself");
  assert.deepEqual(holdersOf(defaultBindings(), "buy_maker", parseCombo("Shift+Y")), []);
  // an unbound action holds nothing: two unbound actions are no conflict
  assert.equal(conflictsOf(withBinding(withBinding(defaultBindings(), "buy_maker", ""), "sell_maker", "")).size, 0);
});

test("an action is found by its binding with the modifiers exactly; the palette's Ctrl is Cmd's too", () => {
  const bindings = defaultBindings();
  const find = (text, extra) => actionOfEvent(bindings, eventOf(text, extra))?.id ?? null;
  assert.equal(find("Ctrl+Alt+B"), "buy_maker");
  assert.equal(find("Alt+Shift+B"), null, "Alt+Shift+B was the key of v1.1.4: it trades nothing now");
  assert.equal(find("Ctrl+Shift+B"), "buy_market");
  assert.equal(find("Shift+B"), null, "a single Shift trades nothing any more");
  assert.equal(find("Alt+B"), "tool_rr", "Alt+B is the chart's R:R tool, not Buy");
  assert.equal(find("Ctrl+Alt+Shift+B"), null);
  assert.equal(find("B"), null);
  assert.equal(find("Esc"), null, "Esc is bound to nothing by default");
  assert.equal(find("Shift+Esc"), null);
  assert.equal(find("?"), "hotkey_help");
  assert.equal(find("1"), "tf_1");
  assert.equal(find("Alt+Shift+1"), null, "Close 25% has no default key");
  assert.equal(find("Shift+1"), null);
  assert.equal(find("Alt+1"), "workspace_1");
  assert.equal(find("Ctrl+Alt+1"), "account_1");
  // Cmd+K opens the palette as Ctrl+K does; Cmd+B is not Ctrl+B for anything else
  assert.equal(find("Ctrl+K"), "palette");
  assert.equal(find("Cmd+K"), "palette");
  assert.equal(eventMatches("palette", "Ctrl+K", eventOf("Cmd+K")), true);
  assert.equal(eventMatches("buy_maker", "Ctrl+B", eventOf("Cmd+B")), false);
  assert.equal(eventMatches("palette", "Ctrl+K", eventOf("Ctrl+Cmd+K")), false);
  assert.equal(eventMatches("palette", "Ctrl+K", eventOf("Alt+K")), false);
  // a rebound key moves with the binding
  const moved = withBinding(bindings, "buy_market", "Ctrl+Shift+Y");
  assert.equal(actionOfEvent(moved, eventOf("Ctrl+Shift+Y"))?.id, "buy_market");
  assert.equal(actionOfEvent(moved, eventOf("Ctrl+Shift+B")), null, "the old key no longer does it");
  assert.equal(actionOfEvent(withBinding(bindings, "buy_market", ""), eventOf("Ctrl+Shift+B")), null);
});

test("the saved section holds only what differs from the defaults, with its version", () => {
  assert.deepEqual(bindingsSection(defaultBindings()), { v: HOTKEYS_VERSION, bindings: {} });
  assert.equal(HOTKEYS_VERSION, 3, "1.2.0 writes the third version of the section");
  const changed = withBinding(withBinding(defaultBindings(), "buy_market", "Ctrl+Shift+Y"), "sell_maker", "");
  assert.deepEqual(bindingsSection(changed), { v: 3, bindings: { buy_market: "Ctrl+Shift+Y", sell_maker: "" } });
  assert.deepEqual(readBindings(bindingsSection(changed)), changed, "what is written is what is read");
  // a binding put back on its default is not written
  assert.deepEqual(bindingsSection(withBinding(changed, "buy_market", "Ctrl+Shift+B")).bindings, { sell_maker: "" });
});

test("a stored section is read leniently: nothing it holds can throw or break a key that is not named", () => {
  const defaults = defaultBindings();
  for (const damaged of [undefined, null, 0, "text", [], true, {}, { v: 4, bindings: { buy_maker: "Shift+Y" } }, { v: 0, bindings: { buy_maker: "Shift+Y" } }, { v: "1", bindings: {} }, { v: 1 }, { v: 1, bindings: null }, { v: 1, bindings: [] }, { v: 1, bindings: "Shift+B" }]) {
    assert.deepEqual(readBindings(damaged), defaults, JSON.stringify(damaged));
  }
  const read = readBindings({
    v: 1,
    bindings: {
      buy_maker: "shift+y", // written by hand, read as it prints
      no_such_action: "Shift+Y", // an unknown action is ignored
      sell_maker: "Ctrl+", // an unparsable combination is ignored: the default stays
      buy_market: "Ctrl+W", // a reserved one is ignored
      join_bid: "J", // a bare key for an order is ignored
      join_ask: 7, // not text
      cancel_last: null,
      close_25: "",
      toString: "Shift+Q",
      __proto__: { close_75: "Shift+Y" },
    },
  });
  assert.equal(read.buy_maker, "Shift+Y");
  assert.equal(read.sell_maker, "Ctrl+Alt+S");
  assert.equal(read.buy_market, "Ctrl+Shift+B");
  assert.equal(read.join_bid, "Ctrl+Alt+J");
  assert.equal(read.join_ask, "Ctrl+Alt+K");
  assert.equal(read.cancel_last, "Ctrl+Alt+Z");
  assert.equal(read.close_25, "", "an empty string unbinds");
  assert.equal(read.close_75, "", "Close 75% has no default key");
  assert.equal(Object.keys(read).length, ACTIONS.length);
  assert.ok(!("no_such_action" in read));
  assert.equal(read.close_50, "", "Close 50% has no default key");
});

test("the old defaults of the two lethal cancel keys (Esc, Shift+C) are migrated to the new defaults on load; any other choice is kept", () => {
  // the lethal bare keys were never a deliberate choice: Esc is no default any more, Cancel All is Ctrl+Shift+X
  const migrated = readBindings({ v: 1, bindings: { cancel_market: "Esc", cancel_all: "Shift+C", buy_maker: "Shift+Y" } });
  assert.equal(migrated.cancel_market, "", "Cancel orders on this market has no default key, Esc included");
  assert.equal(migrated.cancel_all, "Ctrl+Shift+X");
  assert.equal(migrated.buy_maker, "Shift+Y", "the other choices stay");
  assert.equal(actionOfEvent(migrated, eventOf("Esc")), null, "Esc fires nothing");
  assert.equal(actionOfEvent(migrated, eventOf("Shift+C")), null, "a bare Shift+C fires nothing");
  assert.equal(actionOfEvent(migrated, eventOf("Ctrl+Shift+X"))?.id, "cancel_all");
  // spelled another way it is the same combination
  assert.equal(readBindings({ v: 1, bindings: { cancel_all: "shift+c", cancel_market: "escape" } }).cancel_all, "Ctrl+Shift+X");
  assert.equal(readBindings({ v: 1, bindings: { cancel_market: "escape" } }).cancel_market, "");
  // a deliberate other key for them stays, and an unbound one stays unbound
  const chosen = readBindings({ v: 1, bindings: { cancel_market: "Ctrl+Shift+Z", cancel_all: "F9" } });
  assert.equal(chosen.cancel_market, "Ctrl+Shift+Z");
  assert.equal(chosen.cancel_all, "F9");
  assert.equal(readBindings({ v: 1, bindings: { cancel_all: "" } }).cancel_all, "", "a deliberately unbound Cancel All stays unbound");
  // an old default of one action held by another by the user's choice is theirs: Esc as Cancel Last is refused as a bare Esc... Shift+C is free to take
  assert.equal(readBindings({ v: 1, bindings: { cancel_last: "Shift+C" } }).cancel_last, "Shift+C");
  assert.equal(conflictsOf(readBindings({ v: 1, bindings: { cancel_all: "Shift+C" } })).size, 0);
});

test("a combination two actions hold in a damaged file stays with the user's own choice, then the first action; the other goes unbound", () => {
  // the user bound Sell Market to Ctrl+Alt+B and never freed Buy (Smart Maker): the choice wins over a default
  const read = readBindings({ v: 3, bindings: { sell_market: "Ctrl+Alt+B" } });
  assert.equal(read.sell_market, "Ctrl+Alt+B");
  assert.equal(read.buy_maker, "");
  assert.equal(conflictsOf(read).size, 0);
  // two choices on one key: the first action of the catalogue keeps it
  const twice = readBindings({ v: 1, bindings: { close_100: "Alt+Y", buy_maker: "Alt+Y" } });
  assert.equal(twice.buy_maker, "Alt+Y");
  assert.equal(twice.close_100, "");
  assert.equal(conflictsOf(twice).size, 0);
});

test("a tooltip names the key an action has now, and nothing when it has none", () => {
  const bindings = withBinding(defaultBindings(), "chart_reset", "Alt+Z");
  assert.equal(keyHint(bindings, "chart_reset"), " (Alt+Z)");
  assert.equal(keyHint(bindings, "chart_lock"), "");
  assert.equal(keyHint(withBinding(bindings, "chart_reset", ""), "chart_reset"), "");
  assert.equal(keyHint(bindings, "no_such_action"), "");
});
