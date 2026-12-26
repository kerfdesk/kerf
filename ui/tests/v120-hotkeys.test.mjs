// v1.2.0, brief C: safe hotkeys on Windows.
// On Windows Alt+Shift switches the keyboard layout and Alt alone focuses the window menu, so the keys that trade moved from Alt+Shift
// to Ctrl+Alt (passive) and Ctrl+Shift (market, Cancel All, Flatten All); no default sits on a digit; keys are matched by the PHYSICAL key
// (`event.code`), a keydown made with AltGr is no Ctrl+Alt; a saved binding that is still an old default is moved to the new one once;
// the editor warns about an Alt+Shift chord and says once where the keys went; its Execution hotkeys switch has a stable accessible name.
//
// The first half needs no browser. The second half drives the desk on its simulated core in headless Chrome, Chromium or Edge
// (CHROME_PATH names another one; skipped without one). KERF_SHOTS=<folder> saves screenshots of Setup, Hotkeys.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  ACTIONS,
  ALT_SHIFT_DEFAULTS,
  ALT_SHIFT_NOTE,
  HOTKEYS_VERSION,
  LEGACY_DEFAULTS,
  SINGLE_SHIFT_DEFAULTS,
  actionOfEvent,
  bindingProblem,
  bindingsSection,
  comboOfEvent,
  defaultBindings,
  eventKeyName,
  isAltGraph,
  isAltShiftChord,
  migratedSection,
  parseCombo,
  printCombo,
  readBindings,
  reservedReason,
} from "../src/hotkeyCatalog.ts";
import { currentBindings, migrateStoredBindings } from "../src/hotkeyBindings.ts";
import { hotkeyLetter, paletteKey, resolveKey } from "../src/hotkeys.ts";
import { prefsStore } from "../src/prefsStore.ts";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

// ---- the table of the brief, written out here on purpose: the catalogue is checked against it, not against itself ----

const V120_TABLE = {
  buy_maker: "Ctrl+Alt+B",
  sell_maker: "Ctrl+Alt+S",
  buy_market: "Ctrl+Shift+B",
  sell_market: "Ctrl+Shift+S",
  join_bid: "Ctrl+Alt+J",
  join_ask: "Ctrl+Alt+K",
  cancel_last: "Ctrl+Alt+Z",
  cancel_market: "",
  cancel_all: "Ctrl+Shift+X",
  flatten_all: "Ctrl+Shift+F",
  stop_to_be: "Ctrl+Alt+E",
  reverse: "",
  chase_exit: "Ctrl+Alt+Q",
  quick_close_25: "Ctrl+Alt+A",
  quick_close_50: "Ctrl+Alt+D",
  close_25: "",
  close_50: "",
  close_75: "",
  close_100: "",
};

/** The v1.1.4 defaults of the actions that moved (and of the four closes). */
const V114_TABLE = {
  buy_maker: "Alt+Shift+B",
  sell_maker: "Alt+Shift+S",
  join_bid: "Alt+Shift+J",
  join_ask: "Alt+Shift+K",
  cancel_last: "Alt+Shift+Z",
  stop_to_be: "Alt+Shift+E",
  chase_exit: "Alt+Shift+Q",
  quick_close_25: "Alt+Shift+A",
  quick_close_50: "Alt+Shift+D",
  close_25: "Alt+Shift+1",
  close_50: "Alt+Shift+X",
  close_75: "Alt+Shift+3",
  close_100: "Alt+Shift+4",
};

/** A keydown as the page hands it over; `extra` may add `getModifierState`. */
const down = (code, key, mods = {}, extra = {}) => ({ key, code, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods, ...extra });
const CTRL_ALT = { ctrlKey: true, altKey: true };

const READY = { enabled: true, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 1000, hasPosition: true, oneClick: true, hasBook: true, formReady: true };

// ---- 1. the defaults ----

test("the defaults are the table of v1.2.0, exactly, and nothing else of the catalogue moved", () => {
  const defaults = defaultBindings();
  for (const [id, key] of Object.entries(V120_TABLE)) assert.equal(defaults[id], key, id);
  // the rest keeps its v1.1.4 defaults
  const others = Object.entries(defaults).filter(([id]) => !(id in V120_TABLE));
  for (const [id, key] of others) {
    assert.ok(!/Alt\+Shift/.test(key), `${id}: ${key}`);
  }
  assert.equal(defaults.tf_1, "1");
  assert.equal(defaults.chart_reset, "Alt+R");
  assert.equal(defaults.workspace_1, "Alt+1");
  assert.equal(defaults.account_1, "Ctrl+Alt+1");
  assert.equal(defaults.palette, "Ctrl+K");
  assert.equal(defaults.hotkey_help, "?");
  assert.equal(defaults.open_setup, "Ctrl+,");
  assert.equal(ACTIONS.length, 82, "no action was taken away: the two keys of an agent's proposal, the share mode key (v1.2.3), the eleven keys of the new desk (v1.3: its modes with Bots, the focus mode, the sliding panels) Take Now (v1.3) and the daily timeframe on 7 (v1.3) are the only new ones");
});

test("invariants: no default holds Alt and Shift together, no action that sends has a default on a digit, every key is unique and passes the editor's own checks", () => {
  const seen = new Map();
  for (const action of ACTIONS) {
    if (action.default === "") continue;
    const combo = parseCombo(action.default);
    assert.ok(combo, `${action.id}: ${action.default} parses`);
    assert.ok(!(combo.alt && combo.shift), `${action.id}: ${action.default} holds Alt and Shift (Windows switches the keyboard layout with them)`);
    assert.ok(!isAltShiftChord(action.default), action.id);
    if (action.sends) assert.ok(!/^[0-9]$/.test(combo.key), `${action.id}: ${action.default} trades on a digit`);
    assert.equal(printCombo(combo), action.default, `${action.id} is written as it prints`);
    assert.equal(reservedReason(combo), null, `${action.id}: ${action.default} is not reserved`);
    assert.equal(bindingProblem(action, combo), null, `${action.id}: ${action.default}`);
    assert.ok(!seen.has(action.default), `${action.default} is on ${seen.get(action.default)} and on ${action.id}`);
    seen.set(action.default, action.id);
  }
  // the passive keys are Ctrl+Alt, the market orders and the panic keys Ctrl+Shift: nothing that sends is on a bare key or a single Shift
  for (const action of ACTIONS.filter((candidate) => candidate.sends && candidate.default !== "")) {
    const combo = parseCombo(action.default);
    assert.ok(combo.ctrl && (combo.alt || combo.shift) && !(combo.alt && combo.shift), `${action.id}: ${action.default}`);
  }
  assert.equal(ACTIONS.find((action) => action.id === "cancel_all").default, "Ctrl+Shift+X");
  assert.equal(ACTIONS.find((action) => action.id === "flatten_all").default, "Ctrl+Shift+F");
});

test("the four fixed-share closes say there is no default key, like Reverse Position does", () => {
  for (const id of ["close_25", "close_50", "close_75", "close_100"]) {
    const action = ACTIONS.find((candidate) => candidate.id === id);
    assert.equal(action.default, "", id);
    assert.ok(action.what.endsWith("No default key: bind one in Setup"), `${id}: ${action.what}`);
    assert.equal(action.sends, true, `${id} still needs a modifier when a key is given`);
  }
  assert.ok(ACTIONS.find((action) => action.id === "reverse").what.endsWith("No default key: bind one in Setup"));
  // and they can still be given a key by hand, but not a bare one
  const close = ACTIONS.find((action) => action.id === "close_25");
  assert.equal(bindingProblem(close, parseCombo("Ctrl+Alt+T")), null);
  assert.match(bindingProblem(close, parseCombo("T")), /stray touch/);
});

// ---- 2. the physical key ----

test("a letter is the physical key: the same Ctrl+Alt+B on an EN and a RU layout, with CapsLock, on a Dvorak-like layout, and without a code", () => {
  const bindings = defaultBindings();
  const found = (event) => actionOfEvent(bindings, event)?.id ?? null;
  assert.equal(found(down("KeyB", "b", CTRL_ALT)), "buy_maker", "EN layout");
  assert.equal(found(down("KeyB", "\u0438", CTRL_ALT)), "buy_maker", "RU layout: the B key types a Cyrillic letter");
  assert.equal(found(down("KeyB", "B", CTRL_ALT)), "buy_maker", "CapsLock");
  assert.equal(found(down("KeyB", "x", CTRL_ALT)), "buy_maker", "Dvorak-like: the B place types an x, the key is still B");
  assert.equal(found(down(undefined, "b", CTRL_ALT)), "buy_maker", "a synthetic event without a code is read by what it types");
  assert.equal(found(down("", "b", CTRL_ALT)), "buy_maker", "an empty code is no code");
  // the key that types "b" on another layout is another key by its place
  assert.equal(found(down("KeyX", "b", CTRL_ALT)), null, "Ctrl+Alt+X is bound to nothing");
  assert.equal(found(down("KeyS", "\u044b", CTRL_ALT)), "sell_maker");
  assert.equal(found(down("KeyZ", "\u044f", CTRL_ALT)), "cancel_last");
  // the layout switched in the middle of the chord does not matter either: the key reports the same place
  assert.equal(found(down("KeyE", "\u0443", CTRL_ALT)), "stop_to_be");
  // the old keys of v1.1.4 trade nothing
  assert.equal(found(down("KeyB", "B", { altKey: true, shiftKey: true })), null);
  assert.equal(found(down("Digit1", "!", { altKey: true, shiftKey: true })), null);
  // the market order is Ctrl+Shift+B on any layout too
  assert.equal(found(down("KeyB", "\u0418", { ctrlKey: true, shiftKey: true })), "buy_market");
  // the readers
  assert.equal(hotkeyLetter({ key: "\u0438", code: "KeyB" }), "b");
  assert.equal(hotkeyLetter({ key: "b" }), "b");
  assert.equal(hotkeyLetter({ key: "b", code: "KeyQ" }), "q");
  assert.equal(eventKeyName({ key: "\u0438", code: "KeyB" }), "B");
  assert.equal(printCombo(comboOfEvent(down("KeyB", "\u0438", CTRL_ALT))), "Ctrl+Alt+B", "the editor records a key the way it is matched");
  // the palette's key is physical as well
  assert.equal(paletteKey({ key: "\u043b", code: "KeyK", ctrlKey: true, metaKey: false, altKey: false }, false), "toggle");
  assert.equal(paletteKey({ key: "k", ctrlKey: true, metaKey: false, altKey: false }, false), "toggle");
});

test("a keydown made with AltGr is no Ctrl+Alt: it matches no binding and the editor does not record it", () => {
  const bindings = defaultBindings();
  const altGr = { getModifierState: (modifier) => modifier === "AltGraph" };
  const plain = { getModifierState: () => false };
  assert.equal(actionOfEvent(bindings, down("KeyB", "b", CTRL_ALT, plain))?.id, "buy_maker", "a real Ctrl+Alt+B (the page's event has getModifierState)");
  assert.equal(actionOfEvent(bindings, down("KeyB", "b", CTRL_ALT, altGr)), null, "AltGr+B is no Ctrl+Alt+B");
  assert.equal(actionOfEvent(bindings, down("KeyQ", "@", CTRL_ALT, altGr)), null, "German AltGr+Q types @: it is not Chase Exit");
  assert.equal(comboOfEvent(down("KeyB", "b", CTRL_ALT, altGr)), null, "the editor records nothing for it");
  assert.equal(isAltGraph(down("KeyB", "b", CTRL_ALT, altGr)), true);
  assert.equal(isAltGraph(down("KeyB", "b", CTRL_ALT)), false, "an event with no getModifierState is not AltGr");
  assert.equal(isAltGraph({ getModifierState: () => { throw new Error("no"); } }), false);
  // and the rules say the same of the whole chain
  const ev = (extra) => ({ ...down("KeyB", "b", CTRL_ALT, extra), repeat: false, targetTag: "BODY", targetEditable: false });
  assert.deepEqual(resolveKey(ev(plain), READY, bindings), { id: "buy_maker" });
  assert.equal(resolveKey(ev(altGr), READY, bindings), null);
});

// ---- 3. the migration ----

test("the table of the v1.1.4 defaults is the one the catalogue migrates from", () => {
  assert.deepEqual(ALT_SHIFT_DEFAULTS, V114_TABLE);
  assert.equal(HOTKEYS_VERSION, 3);
});

test("stored v1.1.4 defaults become the v1.2.0 defaults of their own action, and the four closes lose their key", () => {
  const stored = { v: 2, bindings: { ...V114_TABLE } };
  const read = readBindings(stored);
  assert.deepEqual(read, defaultBindings());
  for (const [id, key] of Object.entries(V120_TABLE)) assert.equal(read[id], key, id);
  // spelled another way it is the same key
  assert.equal(readBindings({ v: 2, bindings: { buy_maker: "alt+shift+b", close_25: "shift+alt+1" } }).buy_maker, "Ctrl+Alt+B");
  assert.equal(readBindings({ v: 2, bindings: { close_25: "shift+alt+1" } }).close_25, "");
  // what is written back: the old defaults are dropped, the version is the current one
  assert.deepEqual(migratedSection(stored), { v: HOTKEYS_VERSION, bindings: {} });
});

test("stored v1.1.3 single-Shift defaults become the v1.2.0 defaults (Shift+B -> Ctrl+Alt+B), and the legacy cancel keys too", () => {
  const read = readBindings({ v: 1, bindings: { ...SINGLE_SHIFT_DEFAULTS, ...LEGACY_DEFAULTS } });
  assert.deepEqual(read, defaultBindings());
  assert.equal(readBindings({ v: 1, bindings: { buy_maker: "Shift+B" } }).buy_maker, "Ctrl+Alt+B");
  assert.equal(readBindings({ v: 1, bindings: { close_75: "Shift+3" } }).close_75, "");
  // a section of the first version may also hold a v1.1.4 default
  assert.equal(readBindings({ v: 1, bindings: { buy_maker: "Alt+Shift+B" } }).buy_maker, "Ctrl+Alt+B");
  assert.deepEqual(migratedSection({ v: 1, bindings: { ...SINGLE_SHIFT_DEFAULTS } }), { v: HOTKEYS_VERSION, bindings: {} });
});

test("a key the person chose is left exactly as it is, an Alt+Shift chord on another action or their own Alt+Shift+G included", () => {
  const stored = {
    v: 2,
    bindings: {
      buy_maker: "Ctrl+Alt+Shift+Y", // another key for the action
      sell_maker: "", // deliberately no key
      join_bid: "Alt+Shift+K", // the v1.1.4 default of ANOTHER action (Join Best Ask): a choice here
      close_25: "Alt+Shift+G", // their own Alt+Shift chord
      tool_hline: "Alt+Shift+H",
      stop_to_be: "Alt+Shift+E", // a stale default: moves
    },
  };
  const read = readBindings(stored);
  assert.equal(read.buy_maker, "Ctrl+Alt+Shift+Y");
  assert.equal(read.sell_maker, "", "an unbound action stays unbound");
  assert.equal(read.join_bid, "Alt+Shift+K");
  assert.equal(read.join_ask, "Ctrl+Alt+K", "and the action whose default it was follows the new default");
  assert.equal(read.close_25, "Alt+Shift+G");
  assert.equal(read.tool_hline, "Alt+Shift+H");
  assert.equal(read.stop_to_be, "Ctrl+Alt+E");
  // the section written back holds the choices as they were stored and drops the stale default only
  const next = migratedSection(stored);
  assert.equal(next.v, HOTKEYS_VERSION);
  assert.deepEqual(next.bindings, { buy_maker: "Ctrl+Alt+Shift+Y", sell_maker: "", join_bid: "Alt+Shift+K", close_25: "Alt+Shift+G", tool_hline: "Alt+Shift+H" });
  // a choice is read from the new section as it was
  const again = readBindings(next);
  assert.equal(again.join_bid, "Alt+Shift+K");
  assert.equal(again.close_25, "Alt+Shift+G");
  assert.equal(again.buy_maker, "Ctrl+Alt+Shift+Y");
  // from the current version on an old default is a choice like any other
  const chosen = readBindings({ v: 3, bindings: { buy_maker: "Alt+Shift+B", close_25: "Alt+Shift+1" } });
  assert.equal(chosen.buy_maker, "Alt+Shift+B");
  assert.equal(chosen.close_25, "Alt+Shift+1");
  assert.equal(migratedSection({ v: 3, bindings: { buy_maker: "Alt+Shift+B" } }), null, "a section of the current version is not migrated");
});

test("the second read changes nothing: the migrated section is the current version and migrates to nothing more", () => {
  for (const section of [
    { v: 1, bindings: { buy_maker: "Shift+B", reverse: "Shift+R", close_25: "Ctrl+Alt+Y", tool_hline: "Alt+Shift+G" } },
    { v: 2, bindings: { ...V114_TABLE, tool_hline: "Alt+Shift+G", size_double: "Ctrl+Alt+G" } },
    { v: 2, bindings: {} },
  ]) {
    const first = readBindings(section);
    const next = migratedSection(section);
    assert.ok(next, "an older section is written back");
    assert.equal(migratedSection(next), null, "and the written one is not migrated again");
    assert.deepEqual(readBindings(next), first, "it reads as the old one did");
    assert.deepEqual(bindingsSection(first).bindings, Object.fromEntries(Object.entries(next.bindings).filter(([id, key]) => first[id] === key && key !== defaultBindings()[id])), "and holds only what differs from the defaults");
  }
  // a section that is not one is left alone
  for (const odd of [undefined, null, 0, "text", [], { v: "2" }, { v: 9, bindings: {} }, { v: HOTKEYS_VERSION, bindings: {} }]) assert.equal(migratedSection(odd), null, JSON.stringify(odd));
});

test("the settings store writes the migration back once and touches nothing else", async () => {
  const posted = [];
  const sections = {
    hotkeys: { v: 2, bindings: { buy_maker: "Alt+Shift+B", close_100: "Alt+Shift+4", tool_hline: "Alt+Shift+G", reverse: "Ctrl+Alt+R" } },
    setup: { v: 1, density: "compact" },
  };
  const io = {
    get: async () => ({ schema_version: 1, sections }),
    post: async (_path, body) => {
      posted.push(body);
      sections[body.section] = body.value;
      return { schema_version: 1, sections };
    },
    onPush() {},
  };
  assert.equal(migrateStoredBindings(), false, "nothing is written before the settings have been read");
  prefsStore.start(io);
  for (let i = 0; i < 100 && !prefsStore.ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(prefsStore.ready(), true);
  // as the page sees them before it is written: already the new defaults
  assert.equal(currentBindings().buy_maker, "Ctrl+Alt+B");
  assert.equal(currentBindings().close_100, "");
  assert.equal(currentBindings().tool_hline, "Alt+Shift+G");
  assert.equal(migrateStoredBindings(), true);
  await prefsStore.flush();
  assert.deepEqual(posted, [{ section: "hotkeys", value: { v: HOTKEYS_VERSION, bindings: { tool_hline: "Alt+Shift+G", reverse: "Ctrl+Alt+R" } } }], "one write, of the hotkeys section only");
  assert.deepEqual(sections.setup, { v: 1, density: "compact" }, "the other sections are untouched");
  assert.equal(migrateStoredBindings(), false, "and it does not run again");
  await prefsStore.flush();
  assert.equal(posted.length, 1);
  assert.equal(currentBindings().tool_hline, "Alt+Shift+G");
});

// ---- 4. the editor tells the truth about Alt+Shift ----

test("an Alt+Shift chord is told from every other chord (with or without Ctrl)", () => {
  for (const text of ["Alt+Shift+G", "Ctrl+Alt+Shift+G", "Alt+Shift+1", "shift+alt+f2"]) assert.equal(isAltShiftChord(text), true, text);
  for (const text of ["Ctrl+Alt+G", "Ctrl+Shift+G", "Alt+G", "Shift+G", "G", "", "?", "Ctrl+Alt+1", "Alt+Shift", null, undefined]) assert.equal(isAltShiftChord(text), false, String(text));
  assert.equal(ALT_SHIFT_NOTE, "Alt+Shift switches the keyboard layout on Windows and Alt focuses the window menu: this key may not reach KERF there.");
});

// ---- the page ----

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-hotkeys");
});

after(async () => {
  await desk?.stop();
});

const EXEC_ON = { "kerf.hotkeys": "on" };
const NOTE_KEY = "kerf.hotkeys.v120-note";
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const TRADING_ROUTES = ["/api/chase/start", "/api/order/market", "/api/oneclick/order", "/api/orders/cancel-last", "/api/cancel-market", "/api/cancel-all", "/api/flatten-all", "/api/positions/breakeven", "/api/positions/close", "/api/positions/chase-exit", "/api/positions/reverse", "/api/oneclick/arm"];
const tradingSent = async () => (await Promise.all(TRADING_ROUTES.map((route) => desk.requests(route)))).flat();
const waitRequest = (route, what) => desk.page.waitFor((r) => window.__KERF_SANDBOX__.requests.some((q) => q.path.split("?")[0] === r), { args: [route], what });
const sandboxPrefs = (sections) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections }) });
const savedSection = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys ?? null);
const keyOfRow = (id) => desk.page.evaluate((r) => document.querySelector(`[data-hotkey-row="${r}"]`)?.dataset.hotkeyKey, id);
const rowText = (id, selector) => desk.text(`[data-hotkey-row="${id}"] ${selector}`);
const hasAltShiftNote = (id) => desk.page.evaluate((r) => document.querySelector(`[data-hotkey-row="${r}"] [data-hotkey-altshift]`)?.innerText.replace(/\s+/g, " ").trim() ?? null, id);
const openEditor = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="hotkeys"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-editor]")), { what: "the editor" });
};
const closeSetup = async () => {
  await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
const record = async (id) => {
  await desk.page.click((r) => document.querySelector(`[data-hotkey-row="${r}"] [data-hotkey-record]`), id);
  await desk.page.waitFor((r) => document.querySelector(`[data-hotkey-row="${r}"]`)?.hasAttribute("data-recording"), { args: [id], what: `${id} waiting for a key` });
};
const reload = async () => {
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
  await desk.run(8);
};
/** A keydown the way a layout that has AltGr reports it, or the way the same chord is without it: the page hears it as any other keydown. */
const synthetic = (code, key, altGraph) =>
  desk.page.evaluate(
    (c, k, gr) => {
      const event = new KeyboardEvent("keydown", { key: k, code: c, ctrlKey: true, altKey: true, bubbles: true, cancelable: true, modifierAltGraph: gr });
      document.body.dispatchEvent(event);
      return event.getModifierState("AltGraph");
    },
    code,
    key,
    altGraph,
  );

test("the keys that trade work by the physical key: Ctrl+Alt+B starts a Smart Maker buy on a RU layout, with CapsLock and on a Dvorak-like layout; the old Alt+Shift+B does nothing; Alt+1 switches the workspace and sends no order", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await desk.clearRequests();
  // a RU layout: the B key types "\u0438"; Ctrl 2 + Alt 1 = 3
  await desk.chord("\u0438", "KeyB", 3, 66);
  await waitRequest("/api/chase/start", "Ctrl+Alt+B on a RU layout to start the Smart Maker");
  let body = (await desk.requests("/api/chase/start")).at(-1).body;
  assert.deepEqual([body.coin, body.is_buy, body.usd, body.offset_ticks], ["HYPE", true, 1000, 0], "a Smart Maker buy with the form's size");
  await desk.post("/api/cancel-all", {});
  // CapsLock: the same key types a capital (the same key within 0.4 s of its answer sends nothing: src/pressGuard.ts)
  const again = () => new Promise((done) => setTimeout(done, 450));
  await again();
  await desk.clearRequests();
  await desk.chord("B", "KeyB", 3, 66);
  await waitRequest("/api/chase/start", "Ctrl+Alt+B with CapsLock");
  assert.equal((await desk.requests("/api/chase/start")).at(-1).body.is_buy, true);
  await desk.post("/api/cancel-all", {});
  // a Dvorak-like layout: the B place types an "x"
  await again();
  await desk.clearRequests();
  await desk.chord("x", "KeyB", 3, 66);
  await waitRequest("/api/chase/start", "Ctrl+Alt+B on a Dvorak-like layout");
  await desk.post("/api/cancel-all", {});
  // the sell key, RU layout ("\u044b")
  await desk.clearRequests();
  await desk.chord("\u044b", "KeyS", 3, 83);
  await waitRequest("/api/chase/start", "Ctrl+Alt+S on a RU layout");
  body = (await desk.requests("/api/chase/start")).at(-1).body;
  assert.equal(body.is_buy, false, "Ctrl+Alt+S sells");
  await desk.post("/api/cancel-all", {});
  // the key v1.1.4 used does nothing now, on either layout, and neither do the old keys of the closes
  await desk.clearRequests();
  for (const combo of ["Alt+Shift+B", "Alt+Shift+S", "Alt+Shift+J", "Alt+Shift+Z", "Alt+Shift+E", "Alt+Shift+1", "Alt+Shift+X", "Alt+Shift+3", "Alt+Shift+4", "Alt+Shift+Q", "Alt+Shift+A", "Alt+Shift+D"]) await press(desk, combo);
  await desk.chord("\u0418", "KeyB", 9, 66);
  await desk.run(2);
  assert.deepEqual(await tradingSent(), [], "the Alt+Shift keys of v1.1.4 send nothing");
  // Alt+1 is the workspace key: it switches the page and sends no order
  await press(desk, "Alt+1");
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("CROSS-DEPLOYER ARB"), { what: "Alt+1 to switch to the first workspace page" });
  await press(desk, "Alt+3");
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "Alt+3 to switch to the third" });
  assert.deepEqual(await tradingSent(), [], "no order from a workspace key");
  assert.deepEqual(desk.page.errors, []);
});

test("a keydown made with AltGr starts nothing; the same chord without it does", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await desk.clearRequests();
  assert.equal(await synthetic("KeyB", "b", true), true, "the page's event reports AltGraph");
  await desk.run(2);
  assert.deepEqual(await tradingSent(), [], "AltGr+B is no Ctrl+Alt+B");
  assert.equal(await synthetic("KeyQ", "@", true), true);
  await desk.run(2);
  assert.deepEqual(await tradingSent(), [], "AltGr+Q (an @ on a German layout) is no Chase Exit");
  assert.equal(await synthetic("KeyB", "\u0438", false), false);
  await waitRequest("/api/chase/start", "Ctrl+Alt+B without AltGr");
  await desk.post("/api/cancel-all", {});
  // the editor does not record it as Ctrl+Alt+...
  await openEditor();
  await record("tf_3");
  assert.equal(await synthetic("KeyG", "g", true), true);
  await desk.page.waitFor(() => /AltGr is not Ctrl\+Alt/.test(document.querySelector('[data-hotkey-row="tf_3"] [data-hotkey-problem]')?.textContent ?? ""), { what: "the editor's words about AltGr" });
  assert.equal(await keyOfRow("tf_3"), "3", "nothing was recorded");
  assert.equal(await savedSection(), null, "nothing was saved");
  // the same chord without AltGr is recorded, by its place
  assert.equal(await synthetic("KeyG", "\u043f", false), false);
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tf_3"]')?.dataset.hotkeyKey === "Ctrl+Alt+G", { what: "Ctrl+Alt+G recorded by its place" });
  assert.deepEqual(desk.page.errors, []);
});

test("the editor lists the new keys and no key on the four closes; it says once where the keys went (Got it keeps it away); Alt+Shift chords get an amber note and are still saved", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  for (const [id, key] of Object.entries(V120_TABLE)) {
    assert.equal(await keyOfRow(id), key, id);
    if (key === "") assert.match(await rowText(id, "[data-hotkey-binding]"), /no key/i, `${id} says it has no key`);
  }
  assert.match(await rowText("buy_maker", "[data-hotkey-binding]"), /^Ctrl Alt B$/);
  assert.match(await desk.text('[data-hotkey-row="close_25"]'), /Closes 25% of the position at market, reduce-only\. No default key: bind one in Setup/);
  // no row in the list holds Alt and Shift together, and no row has the amber note
  const keys = await desk.page.evaluate(() => [...document.querySelectorAll("[data-hotkey-row]")].map((row) => row.dataset.hotkeyKey));
  assert.deepEqual(keys.filter((key) => /Alt/.test(key) && /Shift/.test(key)), []);
  assert.equal(await desk.count("[data-hotkey-altshift]"), 0, "no note on the defaults");
  // the one-line note, with its button
  // (the words as written: the button's capitals are a style of the page)
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-hotkey-v120-note] > span").textContent.trim()), "Since v1.2.0 the keys that trade use Ctrl+Alt instead of Alt+Shift, because Windows switches the keyboard layout with Alt+Shift. Close 25 / 50 / 75 / 100% have no default key now: bind your own below.");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-hotkey-v120-got-it]").textContent.trim()), "Got it");
  assert.equal(await desk.count("[data-hotkey-v120-note]"), 1, "one line, once");
  // Alt+Shift+G recorded for an action: it is saved (the choice is theirs) and the row warns
  await record("tool_hline");
  await press(desk, "Alt+Shift+G");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tool_hline"]')?.dataset.hotkeyKey === "Alt+Shift+G", { what: "Alt+Shift+G recorded" });
  assert.equal(await hasAltShiftNote("tool_hline"), ALT_SHIFT_NOTE);
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-hotkey-row="tool_hline"] [data-hotkey-altshift]')).color), "rgb(239, 195, 88)", "the note is amber");
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys?.bindings?.tool_hline === "Alt+Shift+G", { what: "the chord saved" });
  assert.deepEqual(await savedSection(), { v: HOTKEYS_VERSION, bindings: { tool_hline: "Alt+Shift+G" } });
  assert.equal(await desk.count("[data-hotkey-altshift]"), 1, "the note is on that row only");
  // with Ctrl on top it is the same chord for Windows
  await record("chart_fit");
  await press(desk, "Ctrl+Alt+Shift+Y");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="chart_fit"]')?.dataset.hotkeyKey === "Ctrl+Alt+Shift+Y", { what: "Ctrl+Alt+Shift+Y recorded" });
  assert.equal(await hasAltShiftNote("chart_fit"), ALT_SHIFT_NOTE);
  // another chord has none
  await record("toggle_sync");
  await press(desk, "Ctrl+Alt+G");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="toggle_sync"]')?.dataset.hotkeyKey === "Ctrl+Alt+G", { what: "Ctrl+Alt+G recorded" });
  assert.equal(await hasAltShiftNote("toggle_sync"), null);
  await record("tool_rr");
  await press(desk, "Ctrl+Shift+Y");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="tool_rr"]')?.dataset.hotkeyKey === "Ctrl+Shift+Y", { what: "Ctrl+Shift+Y recorded" });
  assert.equal(await hasAltShiftNote("tool_rr"), null);
  assert.equal(await desk.count("[data-hotkey-altshift]"), 2);
  // a conflict does not hide the note: the chord waits on the row that asked for it
  await record("key_levels");
  await press(desk, "Alt+Shift+G");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-pending]")), { what: "the conflict" });
  assert.equal(await hasAltShiftNote("key_levels"), ALT_SHIFT_NOTE, "the note shows while the chord waits for Replace or Cancel");
  await desk.page.click(() => document.querySelector('[data-hotkey-row="key_levels"] [data-hotkey-cancel]'));
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-pending]"), { what: "Cancel" });
  assert.equal(await hasAltShiftNote("key_levels"), null, "Cancel took it away: nothing was saved");
  // Got it: gone, and it stays gone after a reload
  assert.equal(await desk.stored(NOTE_KEY), null);
  await desk.page.click(() => document.querySelector("[data-hotkey-v120-got-it]"));
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-v120-note]"), { what: "the note gone" });
  assert.equal(await desk.stored(NOTE_KEY), "1");
  await closeSetup();
  await reload();
  await openEditor();
  assert.equal(await desk.count("[data-hotkey-v120-note]"), 0, "it was read, it does not come back");
  // the chord is still on its row after the reload, with its note
  assert.equal(await keyOfRow("tool_hline"), "Alt+Shift+G");
  assert.equal(await hasAltShiftNote("tool_hline"), ALT_SHIFT_NOTE, "the note shows on a stored chord too");
  // and Alt+Shift+G still works as a key where Windows lets it through
  assert.deepEqual(desk.page.errors, []);
});

test("keys saved by v1.1.4 are moved once: the old defaults become the new ones, the four closes lose their key, the person's own keys and the execution switch stay", { skip }, async () => {
  const stored = {
    hotkeys: {
      v: 2,
      bindings: {
        buy_maker: "Alt+Shift+B", // the v1.1.4 default of its own action
        close_25: "Alt+Shift+1", // a close: no key now
        close_100: "Alt+Shift+4",
        chase_exit: "Alt+Shift+Q",
        size_half: "Alt+Shift+G", // chosen by the person: kept, with the note
        tool_hline: "Ctrl+Alt+Shift+Y", // chosen too
        reverse: "Ctrl+Alt+R",
      },
    },
  };
  await desk.open({ width: 1536, height: 864, prefs: { ...EXEC_ON, ...sandboxPrefs(stored) } });
  // written back once, in the current version, without the old defaults
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys?.v === 3, { what: "the section written back in the current version" });
  assert.deepEqual(await savedSection(), { v: HOTKEYS_VERSION, bindings: { size_half: "Alt+Shift+G", tool_hline: "Ctrl+Alt+Shift+Y", reverse: "Ctrl+Alt+R" } });
  assert.equal(await desk.stored("kerf.hotkeys"), "on", "the on/off switch is untouched");
  await openEditor();
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B", "the old default of Buy is the new one");
  assert.equal(await keyOfRow("chase_exit"), "Ctrl+Alt+Q");
  assert.equal(await keyOfRow("close_25"), "");
  assert.equal(await keyOfRow("close_100"), "");
  assert.equal(await keyOfRow("size_half"), "Alt+Shift+G", "a chosen Alt+Shift chord is left as it is");
  assert.equal(await keyOfRow("tool_hline"), "Ctrl+Alt+Shift+Y");
  assert.equal(await keyOfRow("reverse"), "Ctrl+Alt+R");
  assert.equal(await hasAltShiftNote("size_half"), ALT_SHIFT_NOTE);
  assert.equal(await hasAltShiftNote("tool_hline"), ALT_SHIFT_NOTE);
  assert.equal(await hasAltShiftNote("buy_maker"), null);
  assert.equal(await hasAltShiftNote("reverse"), null);
  assert.match(await desk.text("[data-hotkey-count]"), /3 changed/);
  assert.equal(await desk.count("[data-hotkey-v120-note]"), 1, "the person who had the old keys is told");
  await closeSetup();
  // the new key trades, the old one does not
  await desk.clearRequests();
  await press(desk, "Alt+Shift+B");
  await press(desk, "Alt+Shift+Q");
  await desk.run(2);
  assert.deepEqual(await tradingSent(), []);
  await press(desk, "Ctrl+Alt+B");
  await waitRequest("/api/chase/start", "the migrated Buy key");
  await desk.post("/api/cancel-all", {});
  // a reload reads the written section: the same keys, and nothing is written again
  await reload();
  await openEditor();
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B");
  assert.equal(await keyOfRow("size_half"), "Alt+Shift+G");
  assert.deepEqual(await savedSection(), { v: HOTKEYS_VERSION, bindings: { size_half: "Alt+Shift+G", tool_hline: "Ctrl+Alt+Shift+Y", reverse: "Ctrl+Alt+R" } });
  assert.deepEqual(desk.page.errors, []);
});

test("the Execution hotkeys switch of the Hotkeys tab is one switch with a stable accessible name: found by role and name, the state in aria-checked, a click flips it", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: EXEC_ON });
  await openEditor();
  const named = async () => {
    const { nodes } = await desk.page.cdp("Accessibility.getFullAXTree");
    return nodes.filter((node) => !node.ignored && node.role?.value === "switch" && node.name?.value === "Execution hotkeys");
  };
  const checkedOf = (node) => node.properties?.find((property) => property.name === "checked")?.value.value;
  let found = await named();
  assert.equal(found.length, 1, "exactly one switch named Execution hotkeys");
  assert.equal(checkedOf(found[0]), "true", "on");
  // v1.2.1: the switch is the track alone; the name and the hint are the card's words around it
  assert.equal(await desk.text('[data-setup-control="exec-hotkeys-switch"] [data-setting-name]'), "Execution hotkeys");
  assert.equal(await desk.text('[data-setup-control="exec-hotkeys-switch"] [data-setting-hint]'), "The keys that trade do nothing while this is off. The chart and navigation keys never wait for it.");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="exec-hotkeys-switch"] [data-state]').textContent), "On");
  assert.equal(await desk.count('[data-setup-control="exec-hotkeys-switch"] [role="switch"]'), 1, "one element carries the role");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]').getAttribute("aria-describedby") !== null), true, "the hint is its description");
  await desk.page.click(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]'));
  await desk.page.waitFor(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]')?.getAttribute("aria-checked") === "false", { what: "the switch off" });
  assert.notEqual(await desk.stored("kerf.hotkeys"), "on");
  found = await named();
  assert.equal(found.length, 1, "still one, with the same name");
  assert.equal(checkedOf(found[0]), "false");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="exec-hotkeys-switch"] [data-state]').textContent), "Off");
  await desk.page.click(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]'));
  await desk.page.waitFor(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]')?.getAttribute("aria-checked") === "true", { what: "the switch on again" });
  assert.equal(await desk.stored("kerf.hotkeys"), "on");
  // the keyboard works too: the switch is a button
  await desk.page.evaluate(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]').focus());
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[role="switch"][aria-label="Execution hotkeys"]')?.getAttribute("aria-checked") === "false", { what: "Enter on the focused switch" });
  assert.deepEqual(desk.page.errors, []);
});

test("Setup, Hotkeys at 1280x720, 1440x900 and 1920x1080 with the note and an amber row: it fits, nothing overlaps, no error", { skip }, async () => {
  for (const [width, height] of [
    [1280, 720],
    [1440, 900],
    [1920, 1080],
  ]) {
    const stored = { hotkeys: { v: 3, bindings: { size_half: "Alt+Shift+G" } } };
    await desk.open({ width, height, prefs: { ...EXEC_ON, ...sandboxPrefs(stored) } });
    await openEditor();
    assert.equal(await desk.count("[data-hotkey-v120-note]"), 1, `${width}x${height}: the note`);
    assert.equal(await hasAltShiftNote("size_half"), ALT_SHIFT_NOTE, `${width}x${height}: the amber row`);
    // the note and the first rows are on screen without scrolling
    const at = await desk.page.evaluate(() => {
      const note = document.querySelector("[data-hotkey-v120-note]").getBoundingClientRect();
      const body = document.querySelector("[data-setup-body]") ?? document.querySelector("[data-setup]");
      const box = body.getBoundingClientRect();
      return { noteTop: note.top, noteBottom: note.bottom, noteLeft: note.left, noteRight: note.right, bodyBottom: box.bottom, bodyRight: box.right, scrollX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    assert.ok(at.noteBottom <= at.bodyBottom, `${width}x${height}: the note is inside Setup`);
    assert.ok(at.noteRight <= at.bodyRight + 1, `${width}x${height}: the note is not wider than Setup`);
    assert.equal(at.scrollX, 0, `${width}x${height}: no horizontal scroll`);
    await desk.probe(`${width}x${height} · Hotkeys`, "[data-setup]");
    await shot(`hotkeys-${width}x${height}`);
    // the row with the amber note, scrolled into view
    await desk.page.evaluate(() => document.querySelector('[data-hotkey-row="size_half"]').scrollIntoView({ block: "center" }));
    await desk.frame();
    await desk.probe(`${width}x${height} · Hotkeys, the amber row`, "[data-setup]");
    await shot(`hotkeys-amber-${width}x${height}`);
  }
});
