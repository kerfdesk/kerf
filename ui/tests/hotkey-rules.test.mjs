// When a key may fire: the rules of src/hotkeys.ts for EVERY action of the catalogue, not a sample. Each rule is
// tried on each action: typing in a field, a dialog, auto-repeat, the execution switch, a pop-out window, and each
// thing an action needs from the desk (a market, fresh data, a position, 1-click, the form, a size, a book).
// The expectations are written out here from the brief and the safety rules, not read back from the catalogue.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIONS, defaultBindings, parseCombo, printCombo, withBinding } from "../src/hotkeyCatalog.ts";
import { gateKey, resolveKey } from "../src/hotkeys.ts";
import { eventOf } from "./key-events.mjs";

// a desk in which everything is fine
const READY = { enabled: true, overlayOpen: false, navOverlayOpen: false, helpOverlayOpen: false, confirmOpen: false, popout: false, coin: "xyz:NVDA", name: "NVDA", stale: false, sizeUsd: 1000, hasPosition: true, oneClick: true, hasBook: true, formReady: true, proposals: 1 };

// every action has a key to press: those the brief gives none get one of their own for the test
// (Cancel orders on this market has no default key either: Esc closes things and never cancels orders; v1.1.4: nor has Reverse Position; v1.2.0: nor have the four fixed-share closes)
// the letters are the ones no default of v1.2.0 uses on Ctrl+Alt (B S J K Z E Q A D are taken)
const PROBES = { reverse: "Ctrl+Alt+R", cancel_market: "Ctrl+Alt+C", toggle_one_click: "Ctrl+Alt+U", size_half: "Ctrl+Alt+H", size_double: "Ctrl+Alt+G", chart_lock: "Ctrl+Alt+L", tab_radar: "Ctrl+Alt+V", tab_pairs: "Ctrl+Alt+W", tab_smart: "Ctrl+Alt+N", tab_guard: "Ctrl+Alt+Y", close_25: "Ctrl+Alt+T", close_50: "Ctrl+Alt+F", close_75: "Ctrl+Alt+M", close_100: "Ctrl+Alt+P" };
const bindings = Object.entries(PROBES).reduce((all, [id, text]) => withBinding(all, id, text), defaultBindings());
const keyOf = (action) => bindings[action.id];

const press = (action, extra = {}) => eventOf(keyOf(action), extra);
const fire = (action, ctx = {}, extra = {}) => resolveKey(press(action, extra), { ...READY, ...ctx }, bindings);

// what the brief and the safety rules say, per action
const EXEC_GATED = ["buy_maker", "sell_maker", "buy_market", "sell_market", "join_bid", "join_ask", "take_now", "cancel_last", "cancel_market", "flatten_all", "stop_to_be", "reverse", "close_25", "close_50", "close_75", "close_100", "chase_exit", "quick_close_25", "quick_close_50", "toggle_one_click", "size_half", "size_double", "proposal_confirm"];
// v1.2.3: the key that rejects an agent's proposal sends nothing, so the switch does not hold it
const ALWAYS_ON = ["cancel_all", "hotkey_help", "proposal_reject"];
// v1.2.3: share mode's key sends nothing and is not held by the switch, and is heard behind a dialog (Setup shows addresses) and in a pop-out
const SHARE_KEY = "toggle_share";
// what an action needs, in the order the keys are checked
const NEEDS = {
  buy_maker: ["market", "fresh", "form", "size"],
  sell_maker: ["market", "fresh", "form", "size"],
  buy_market: ["market", "fresh", "form", "size"],
  sell_market: ["market", "fresh", "form", "size"],
  join_bid: ["market", "fresh", "form", "size", "one_click", "book"],
  join_ask: ["market", "fresh", "form", "size", "one_click", "book"],
  take_now: ["market", "fresh"],
  cancel_last: ["market"],
  cancel_market: ["market"],
  flatten_all: ["fresh"],
  stop_to_be: ["market", "fresh", "position"],
  reverse: ["market", "fresh", "position"],
  close_25: ["market", "fresh", "position"],
  close_50: ["market", "fresh", "position"],
  close_75: ["market", "fresh", "position"],
  close_100: ["market", "fresh", "position"],
  chase_exit: ["market", "fresh", "position"],
  quick_close_25: ["market", "fresh", "position"],
  quick_close_50: ["market", "fresh", "position"],
  proposal_confirm: ["proposal", "fresh"],
  proposal_reject: ["proposal"],
};
// the cancels are never held back by stale data: taking orders off is always safe
const CANCELS = ["cancel_last", "cancel_market", "cancel_all"];
const DESK_ONLY = ["mode_trading", "mode_review", "mode_automation", "mode_bots", "focus_mode", "drawer_markets", "drawer_xray", "drawer_dossier", "drawer_top", "drawer_pulse", "drawer_news", ...Array.from({ length: 9 }, (_, i) => `workspace_${i + 1}`), "tab_radar", "tab_pairs", "tab_smart", "tab_guard", "open_analytics", "layouts_menu", "pop_out_chart", ...Array.from({ length: 9 }, (_, i) => `account_${i + 1}`), "open_setup", "proposal_confirm", "proposal_reject"];

const REASONS = {
  market: "no market selected",
  fresh: "stale market data",
  position: "no position on NVDA",
  one_click: "1-click trading is locked: unlock it in the order book header first",
  form: "the Smart Maker form of the desk page has not reached this window: keep the desk page open",
  size: "no size in the Smart Maker form",
  book: "no order book for this market yet",
  proposal: "no agent proposal is waiting",
};
const BREAKS = {
  market: { coin: "" },
  fresh: { stale: true },
  position: { hasPosition: false },
  one_click: { oneClick: false },
  form: { formReady: false },
  size: { sizeUsd: 0 },
  book: { hasBook: false },
  proposal: { proposals: 0 },
};

test("the rules below cover every action of the catalogue: nothing is left to a sample", () => {
  const covered = new Set([...EXEC_GATED, ...ALWAYS_ON, ...DESK_ONLY, "palette", "cancel_all", SHARE_KEY]);
  for (const action of ACTIONS) {
    if (action.group === "Chart") continue;
    assert.ok(covered.has(action.id), `${action.id} is not in the rules' tables`);
  }
  for (const action of ACTIONS) assert.ok(keyOf(action), `${action.id} has a key for the test`);
  // the brief's chart actions are all free, and heard in a pop-out window
  assert.ok(ACTIONS.filter((a) => a.group === "Chart").every((a) => a.gate === "free" && !a.deskOnly));
});

test("every action fires from its own key on a desk where everything is fine, and a reverse asks first unless 1-click is unlocked", () => {
  for (const action of ACTIONS) {
    const result = fire(action);
    if (action.id === "reverse") assert.deepEqual(result, { id: "reverse", confirm: false }, "1-click is unlocked in READY");
    else assert.deepEqual(result, { id: action.id }, action.id);
  }
  assert.deepEqual(fire(ACTIONS.find((a) => a.id === "reverse"), { oneClick: false }), { id: "reverse", confirm: true });
  assert.deepEqual(fire(ACTIONS.find((a) => a.id === "reverse"), { oneClick: undefined }), { id: "reverse", confirm: true });
});

test("silent while typing in a field: input, textarea, select, contenteditable - for every action but the palette", () => {
  for (const action of ACTIONS) {
    for (const targetTag of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea", "select"]) {
      const result = fire(action, {}, { targetTag });
      if (action.id === "palette") assert.deepEqual(result, { id: "palette" }, "Ctrl+K works everywhere");
      else assert.equal(result, null, `${action.id} in ${targetTag}`);
    }
    const editable = fire(action, {}, { targetTag: "DIV", targetEditable: true });
    if (action.id === "palette") assert.deepEqual(editable, { id: "palette" });
    else assert.equal(editable, null, `${action.id} in a contenteditable`);
    // a button or the page itself is not a field
    assert.ok(fire(action, {}, { targetTag: "BUTTON" }), `${action.id} on a button`);
  }
});

test("typing silences a key before anything else: the reason it would be blocked is not shown", () => {
  for (const action of ACTIONS) {
    const broken = { coin: "", stale: true, sizeUsd: 0, hasPosition: false, oneClick: false, hasBook: false, formReady: false, enabled: false };
    if (action.id === "palette") assert.deepEqual(fire(action, broken, { targetTag: "INPUT" }), { id: "palette" });
    else assert.equal(fire(action, broken, { targetTag: "INPUT" }), null, action.id);
  }
});

test("silent behind a dialog, a popover or a chart tool, for every action; the palette and the hotkey list toggle, Cancel All is always heard", () => {
  for (const action of ACTIONS) {
    const result = fire(action, { overlayOpen: true, navOverlayOpen: true, helpOverlayOpen: true });
    if (action.id === "palette") assert.deepEqual(result, { id: "palette" }, "the palette toggles over a dialog");
    else if (action.id === "cancel_all") assert.deepEqual(result, { id: "cancel_all" }, "Cancel All is the safety key: a dialog does not silence it");
    else if (action.id === SHARE_KEY) assert.deepEqual(result, { id: SHARE_KEY }, "share mode is heard behind a dialog: Setup shows addresses");
    else assert.equal(result, null, `${action.id} behind a dialog`);
  }
  // the hotkey list closes with its own key; any other dialog keeps the key silent
  const help = ACTIONS.find((a) => a.id === "hotkey_help");
  assert.deepEqual(fire(help, { overlayOpen: true, helpOverlayOpen: false }), { id: "hotkey_help" }, "only the list itself is open");
  assert.equal(fire(help, { overlayOpen: true, helpOverlayOpen: true }), null, "another dialog is open with it");
  // the layouts menu is an overlay that the navigation keys still reach: they close it
  for (const action of ACTIONS.filter((a) => a.overlay === "besides-layouts")) {
    assert.deepEqual(fire(action, { overlayOpen: true, navOverlayOpen: false }), { id: action.id }, `${action.id} with only the layouts menu open`);
  }
  // but a trading key or a chart key is silent behind the layouts menu too
  for (const action of ACTIONS.filter((a) => a.overlay === "block")) assert.equal(fire(action, { overlayOpen: true, navOverlayOpen: false }), null, `${action.id} behind the layouts menu`);
  // a confirmation open: the palette is ignored, not opened (nothing else changes)
  const palette = ACTIONS.find((a) => a.id === "palette");
  assert.deepEqual(fire(palette, { confirmOpen: true }), { id: "palette", ignored: true });
  assert.deepEqual(fire(palette, { confirmOpen: false }), { id: "palette" });
});

test("Cancel All fires behind a dialog, a menu and a chart tool, on whatever key it is bound to; only a text field, auto-repeat and an input method silence it", () => {
  const cancel = ACTIONS.find((a) => a.id === "cancel_all");
  assert.equal(cancel.overlay, "always");
  assert.equal(cancel.gate, "always");
  const behind = { overlayOpen: true, navOverlayOpen: true, helpOverlayOpen: true, confirmOpen: true };
  for (const key of ["Ctrl+Shift+X", "F9", "Ctrl+Alt+Shift+K", "Alt+X", "Ctrl+Shift+Z"]) {
    const rebound = withBinding(bindings, "cancel_all", key);
    const hear = (ctx = {}, extra = {}) => resolveKey(eventOf(key, extra), { ...READY, ...ctx }, rebound);
    assert.deepEqual(hear(), { id: "cancel_all" }, key);
    assert.deepEqual(hear(behind), { id: "cancel_all" }, `${key} behind a dialog`);
    assert.deepEqual(hear({ ...behind, enabled: false }), { id: "cancel_all" }, `${key} behind a dialog with the execution switch off`);
    assert.deepEqual(hear({ ...behind, popout: true }), { id: "cancel_all" }, `${key} behind a dialog in a pop-out`);
    assert.deepEqual(hear({ ...behind, coin: "", stale: true, hasPosition: false }), { id: "cancel_all" }, `${key}: it needs no market, no fresh data and no position`);
    for (const targetTag of ["INPUT", "TEXTAREA", "SELECT"]) assert.equal(hear(behind, { targetTag }), null, `${key} typing in a ${targetTag}`);
    assert.equal(hear(behind, { targetTag: "DIV", targetEditable: true }), null, `${key} in a contenteditable`);
    assert.deepEqual(hear(behind, { targetTag: "BUTTON" }), { id: "cancel_all" }, `${key} with a button of the dialog focused`);
    assert.equal(hear(behind, { repeat: true }), null, `${key} on auto-repeat`);
    assert.equal(hear(behind, { composing: true }), null, `${key} while an input method composes`);
  }
  // its default key is Ctrl+Shift+X, and the old bare ones (Shift+C, Esc) fire nothing
  assert.equal(defaultBindings().cancel_all, "Ctrl+Shift+X");
  for (const text of ["Shift+C", "Esc"]) assert.equal(resolveKey(eventOf(text), { ...READY, overlayOpen: true }, defaultBindings()), null, text);
  // the others stay where they were: the help list toggles with its own key only, a trading key is silent behind a dialog
  assert.equal(fire(ACTIONS.find((a) => a.id === "hotkey_help"), { overlayOpen: true, helpOverlayOpen: true }), null);
  assert.equal(fire(ACTIONS.find((a) => a.id === "cancel_market"), { overlayOpen: true }), null);
  assert.equal(fire(ACTIONS.find((a) => a.id === "cancel_last"), { overlayOpen: true }), null);
});

test("auto-repeat is ignored, for every action but the two size keys", () => {
  for (const action of ACTIONS) {
    const result = fire(action, {}, { repeat: true });
    if (action.id === "size_half" || action.id === "size_double") assert.deepEqual(result, { id: action.id }, `${action.id} repeats while held`);
    else assert.equal(result, null, `${action.id} on auto-repeat`);
  }
});

test("while an input method is composing no key is a hotkey", () => {
  for (const action of ACTIONS) assert.equal(fire(action, {}, { composing: true }), null, action.id);
});

test("the execution switch: off, every trading and position key is silent; Cancel All, the list, the chart and the navigation are not held by it", () => {
  for (const action of ACTIONS) {
    const result = fire(action, { enabled: false });
    if (EXEC_GATED.includes(action.id)) assert.equal(result, null, `${action.id} with the switch off`);
    else assert.ok(result, `${action.id} is not held by the switch`);
  }
  for (const id of ALWAYS_ON) assert.ok(fire(ACTIONS.find((a) => a.id === id), { enabled: false, coin: "", stale: true }), `${id} is always on`);
  for (const action of ACTIONS) {
    assert.equal(action.gate === "exec", EXEC_GATED.includes(action.id), `${action.id}: the catalogue's gate`);
    assert.equal(action.gate === "always", ALWAYS_ON.includes(action.id), `${action.id}: always on`);
  }
});

test("a key that needs something the desk lacks is blocked with the reason, for every action and every need", () => {
  for (const action of ACTIONS) {
    const needs = NEEDS[action.id] ?? [];
    assert.deepEqual([...action.needs], needs, `${action.id}: what it needs`);
    for (const need of ["market", "fresh", "position", "one_click", "form", "size", "book", "proposal"]) {
      const result = fire(action, BREAKS[need]);
      if (needs.includes(need)) assert.deepEqual(result, { id: action.id, blocked: REASONS[need] }, `${action.id} without ${need}`);
      // a reverse asks first unless 1-click is unlocked: that is its one care about it, and it is no block
      else assert.deepEqual(result, action.id === "reverse" ? { id: "reverse", confirm: need === "one_click" } : { id: action.id }, `${action.id} does not care about ${need}`);
    }
  }
});

test("the first thing missing is the one named, in the order market, fresh data, position, 1-click, form, size, book", () => {
  const nothing = { coin: "", stale: true, hasPosition: false, oneClick: false, formReady: false, sizeUsd: 0, hasBook: false };
  const join = ACTIONS.find((a) => a.id === "join_bid");
  const order = ["market", "fresh", "form", "size", "one_click", "book"];
  const ctx = { ...nothing };
  for (const need of order) {
    // the join keys check fresh data, the form and the size before 1-click
    assert.equal(fire(join, ctx).blocked, REASONS[need], need);
    Object.assign(ctx, { coin: need === "market" ? "xyz:NVDA" : ctx.coin, stale: need === "fresh" ? false : ctx.stale, formReady: need === "form" ? true : ctx.formReady, sizeUsd: need === "size" ? 100 : ctx.sizeUsd, oneClick: need === "one_click" ? true : ctx.oneClick, hasBook: need === "book" ? true : ctx.hasBook });
  }
  assert.deepEqual(fire(join, ctx), { id: "join_bid" });
  // stale data comes before a missing position, as it always did
  assert.equal(fire(ACTIONS.find((a) => a.id === "close_50"), { stale: true, hasPosition: false }).blocked, "stale market data");
  // a spot pair is named by its name in the reason
  assert.equal(fire(ACTIONS.find((a) => a.id === "close_50"), { hasPosition: false, coin: "@107", name: "HYPE/USDC" }).blocked, "no position on HYPE/USDC");
  assert.equal(fire(ACTIONS.find((a) => a.id === "close_50"), { hasPosition: false, coin: "BTC", name: undefined }).blocked, "no position on BTC");
});

test("stale data blocks every key that sends an order and never a cancel, a chart key or a navigation key", () => {
  for (const action of ACTIONS) {
    const result = fire(action, { stale: true });
    if (CANCELS.includes(action.id)) assert.ok(result && !("blocked" in result), `${action.id} cancels, stale or not`);
    else if (action.sends && action.needs.includes("fresh")) assert.deepEqual(result, { id: action.id, blocked: "stale market data" }, action.id);
    else assert.ok(result && !("blocked" in result), `${action.id} places nothing`);
  }
  // every key that opens, closes or changes a position or an order is blocked on stale data, the cancels and the 1-click switch apart
  const sendingButCancel = ACTIONS.filter((a) => a.sends && !CANCELS.includes(a.id) && a.id !== "toggle_one_click");
  assert.ok(sendingButCancel.length >= 12);
  for (const action of sendingButCancel) assert.ok(action.needs.includes("fresh"), `${action.id} must not fire on stale data`);
});

test("the silent locks win over a blocked reason", () => {
  const broken = { coin: "", stale: true, sizeUsd: 0, hasPosition: false, oneClick: false, hasBook: false, formReady: false };
  for (const action of ACTIONS.filter((a) => a.gate === "exec")) {
    assert.equal(fire(action, { ...broken, enabled: false }), null, `${action.id}: the switch is off`);
    assert.equal(fire(action, { ...broken, overlayOpen: true }), null, `${action.id}: a dialog is open`);
    if (!action.repeats) assert.equal(fire(action, broken, { repeat: true }), null, `${action.id}: auto-repeat`);
  }
});

test("a pop-out window has no workspaces, tabs, layouts, accounts or Setup of its own, and hears the rest", () => {
  for (const action of ACTIONS) {
    const result = fire(action, { popout: true });
    if (DESK_ONLY.includes(action.id)) assert.equal(result, null, `${action.id} in a pop-out`);
    else assert.ok(result && !("blocked" in result), `${action.id} in a pop-out`);
    assert.equal(action.deskOnly, DESK_ONLY.includes(action.id), `${action.id}: deskOnly`);
  }
  // a pop-out waits for the desk page's form before it sends a size nobody typed in it
  for (const id of ["buy_maker", "sell_maker", "buy_market", "sell_market", "join_bid", "join_ask"]) {
    assert.match(fire(ACTIONS.find((a) => a.id === id), { popout: true, formReady: false }).blocked, /Smart Maker form of the desk page has not reached this window/);
  }
});

test("only the exact combination fires: an extra Ctrl, Alt, Shift or Cmd is another key", () => {
  const defaults = defaultBindings();
  for (const action of ACTIONS) {
    const combo = parseCombo(keyOf(action));
    for (const modifier of ["ctrl", "alt", "shift", "meta"]) {
      if (combo[modifier]) continue;
      // `?` is Shift with the slash, so the slash alone is no `?`; the palette answers to Ctrl and Cmd alike
      const added = { ...combo, [modifier]: true };
      const text = printCombo(added);
      const hit = resolveKey(eventOf(text), READY, bindings);
      assert.ok(!hit || hit.id !== action.id, `${text} is not ${action.id}`);
    }
    for (const modifier of ["ctrl", "alt", "shift", "meta"]) {
      if (!combo[modifier]) continue;
      const taken = { ...combo, [modifier]: false };
      const text = printCombo(taken);
      if (!parseCombo(text)) continue;
      const hit = resolveKey(eventOf(text), READY, bindings);
      assert.ok(!hit || hit.id !== action.id, `${text} is not ${action.id}`);
    }
  }
  assert.ok(defaults);
});

test("a key the user moved fires from the new key only; an unbound action fires from nothing", () => {
  const moved = withBinding(withBinding(bindings, "buy_market", "Ctrl+Alt+Shift+Y"), "sell_market", "");
  const buy = ACTIONS.find((a) => a.id === "buy_market");
  assert.deepEqual(resolveKey(eventOf("Ctrl+Alt+Shift+Y"), READY, moved), { id: "buy_market" });
  assert.equal(resolveKey(eventOf("Ctrl+Shift+B"), READY, moved), null, "the old key no longer does it");
  assert.equal(resolveKey(eventOf("Ctrl+Shift+S"), READY, moved), null, "an unbound action fires from nothing");
  // the new key is held to the same rules
  assert.equal(resolveKey(eventOf("Ctrl+Alt+Shift+Y", { targetTag: "INPUT" }), READY, moved), null);
  assert.equal(resolveKey(eventOf("Ctrl+Alt+Shift+Y"), { ...READY, enabled: false }, moved), null);
  assert.deepEqual(resolveKey(eventOf("Ctrl+Alt+Shift+Y"), { ...READY, stale: true }, moved), { id: "buy_market", blocked: "stale market data" });
  assert.ok(buy);
});

test("Flatten All is a key to its confirmation, whatever key it is bound to: the action only asks, and has no 'confirmed' form", () => {
  const flatten = ACTIONS.find((a) => a.id === "flatten_all");
  for (const key of ["Ctrl+Shift+F", "Ctrl+Alt+Shift+Z", "F2", "Alt+X"]) {
    const rebound = withBinding(bindings, "flatten_all", key);
    const result = resolveKey(eventOf(key), READY, rebound);
    // the result names the action and nothing else: no `confirm` that could skip the dialog
    assert.deepEqual(result, { id: "flatten_all" }, key);
    assert.equal(resolveKey(eventOf(key), { ...READY, enabled: false }, rebound), null);
    assert.equal(resolveKey(eventOf(key, { targetTag: "INPUT" }), READY, rebound), null);
    assert.equal(resolveKey(eventOf(key), { ...READY, overlayOpen: true }, rebound), null);
    assert.equal(resolveKey(eventOf(key), { ...READY, stale: true }, rebound).blocked, "stale market data");
  }
  assert.ok(flatten.sends);
});

test("gateKey is what resolveKey does after it has found the action", () => {
  const action = ACTIONS.find((a) => a.id === "close_100");
  const ev = eventOf(bindings.close_100);
  assert.deepEqual(gateKey(action, ev, READY), resolveKey(ev, READY, bindings));
  assert.deepEqual(gateKey(action, ev, { ...READY, hasPosition: false }), { id: "close_100", blocked: "no position on NVDA" });
});

test("in a pop-out whose market is not the ticket's, an entry is refused in words; closes, cancels and a reverse go as ever (U-1, U-20)", () => {
  const elsewhere = { window: "ETH", ticket: "BTC" };
  for (const [id, needs] of Object.entries(NEEDS)) {
    const action = ACTIONS.find((a) => a.id === id);
    const hit = fire(action, { popout: true, elsewhere });
    if (needs.includes("form")) assert.equal(hit.blocked, "this window shows ETH, Order is on BTC. Nothing was sent", id);
    else assert.deepEqual(hit, fire(action, { popout: true }), id);
  }
});
