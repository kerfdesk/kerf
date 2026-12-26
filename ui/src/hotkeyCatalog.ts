// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's hotkeys as a catalogue: every action with its label, its group, its default key, and
// what the key needs from the desk before it may fire. A key is a combination (`Ctrl+Shift+B`)
// that is parsed, printed, read off a keydown, checked against what the browser and the OS keep
// for themselves, and compared with the others for conflicts. The bindings the user changed are
// read leniently from the settings section `hotkeys` and written back with their version. No DOM
// and no React in here, so all of it is tested on its own (tests/hotkey-catalog.test.mjs).

import { INTERVALS } from "./chart.ts";

// ---- combinations ----

/** One key with its modifiers. `key` is the printed name: `B`, `7`, `F2`, `Esc`, `,`. */
export interface Combo {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

/** The parts of a keydown a combination is read from. */
export interface KeyLike {
  key: string;
  code?: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  /** a real keydown has it: AltGr reads as Ctrl+Alt on Windows, and only `getModifierState("AltGraph")` tells the two apart */
  getModifierState?: (modifier: string) => boolean;
}

const PUNCTUATION = [",", ".", "/", ";", "'", "[", "]", "-", "=", "`", "\\"] as const;

/** How the platform spells a key in `KeyboardEvent.key`, for the named keys. */
const EVENT_KEY_NAMES: Record<string, string> = {
  Escape: "Esc",
  Enter: "Enter",
  Tab: "Tab",
  " ": "Space",
  Spacebar: "Space",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

/** `KeyboardEvent.code` of the punctuation keys the desk can bind: the key by its place, not by what the layout types on it. */
const PUNCTUATION_CODES: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Backslash: "\\",
};

/** What a typed name means: "escape", "del", "arrowup" and "return" are the keys with their printed names. */
const NAME_ALIASES: Record<string, string> = {
  escape: "Esc",
  esc: "Esc",
  return: "Enter",
  enter: "Enter",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  backspace: "Backspace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
};

const MODIFIER_NAMES: Record<string, keyof Pick<Combo, "ctrl" | "alt" | "shift" | "meta">> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
  cmd: "meta",
  command: "meta",
  meta: "meta",
  win: "meta",
  super: "meta",
};

/** A key as the user types it in a file (`b`, `f5`, `escape`), as its printed name; null when it is not a key the desk can bind. */
function keyNameOf(text: string): string | null {
  if (text.length === 1) {
    if (/[a-z]/i.test(text)) return text.toUpperCase();
    if (/[0-9]/.test(text)) return text;
    if ((PUNCTUATION as readonly string[]).includes(text)) return text;
    return null;
  }
  if (/^f([1-9]|1[0-2])$/i.test(text)) return text.toUpperCase();
  return NAME_ALIASES[text.toLowerCase()] ?? null;
}

/**
 * `Ctrl+Shift+B`, `Alt+1`, `?`, `Esc`, `F2` as a combination. Case and the order of the modifiers do not
 * matter, `Cmd`, `Command`, `Meta` and `Win` are one modifier; null for anything else (no key, two keys,
 * a modifier twice, a key the desk does not bind). `?` is Shift with the slash key, the way a keyboard types it.
 */
export function parseCombo(text: unknown): Combo | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 40) return null;
  if (text === "?") return { key: "/", ctrl: false, alt: false, shift: true, meta: false };
  // a literal plus has no name of its own: "Ctrl++" is not a binding
  const parts = text.split("+").map((part) => part.trim());
  if (parts.some((part) => part === "")) return null;
  const combo: Combo = { key: "", ctrl: false, alt: false, shift: false, meta: false };
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const modifier = MODIFIER_NAMES[part.toLowerCase()];
    if (i < parts.length - 1) {
      if (!modifier || seen.has(modifier)) return null;
      seen.add(modifier);
      combo[modifier] = true;
      continue;
    }
    // the last part is the key; a modifier alone is no binding
    if (part === "?") {
      combo.key = "/";
      combo.shift = true;
      continue;
    }
    const key = keyNameOf(part);
    if (!key) return null;
    combo.key = key;
  }
  if (combo.key === "") return null;
  return combo;
}

/** The canonical text of a combination: `Ctrl+Alt+Shift+Cmd+Key`; Shift with the slash key alone is `?`. */
export function printCombo(combo: Combo): string {
  if (combo.key === "/" && combo.shift && !combo.ctrl && !combo.alt && !combo.meta) return "?";
  return [combo.ctrl && "Ctrl", combo.alt && "Alt", combo.shift && "Shift", combo.meta && "Cmd", combo.key].filter(Boolean).join("+");
}

/** The canonical text of whatever is typed, or null: how a stored binding is compared. */
export function canonicalCombo(text: unknown): string | null {
  const combo = parseCombo(text);
  return combo ? printCombo(combo) : null;
}

/**
 * The letter of a key: the PHYSICAL key (`KeyA`..`KeyZ` of `event.code`), so Ctrl+Alt+B is the same key on an EN and a RU layout, before and
 * after the layout was switched in the middle of the chord, with CapsLock on, and on QWERTY, AZERTY or Dvorak alike (on a Cyrillic layout the
 * B key types "\u0438", on a Mac Option+A types "å"). What the key types (`event.key`) is read only when the event has no `code` at all (a
 * synthetic event). Empty for a key that is no letter.
 */
export function hotkeyLetter(event: { key: string; code?: string }): string {
  const code = /^Key([A-Z])$/.exec(event.code ?? "");
  if (code) return code[1].toLowerCase();
  return !event.code && /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : "";
}

/**
 * The digit 1 to 9 of a key. The physical key first: on an AZERTY layout the 1 key types "&" until
 * Shift is held, and with Option a Mac types "¡". The numpad is left alone (with Alt it types by
 * character code). Empty for any other key.
 */
export function hotkeyDigit(event: { key: string; code?: string }): string {
  const code = /^Digit([1-9])$/.exec(event.code ?? "");
  if (code) return code[1];
  return !event.code && /^[1-9]$/.test(event.key) ? event.key : "";
}

/** The printed name of the key a keydown is, "" for a modifier alone or a key the desk does not bind. Letters and digits by their place on the keyboard. */
export function eventKeyName(event: { key: string; code?: string }): string {
  const letter = hotkeyLetter(event);
  if (letter) return letter.toUpperCase();
  const digit = /^Digit([0-9])$/.exec(event.code ?? "");
  if (digit) return digit[1];
  if (!event.code && /^[0-9]$/.test(event.key)) return event.key;
  if (/^F([1-9]|1[0-2])$/.test(event.key)) return event.key;
  const named = EVENT_KEY_NAMES[event.key];
  if (named) return named;
  const punct = event.code ? PUNCTUATION_CODES[event.code] : undefined;
  if (punct) return punct;
  // a synthetic event without a code: the character it types
  if (!event.code && (PUNCTUATION as readonly string[]).includes(event.key)) return event.key;
  return "";
}

/**
 * Whether a keydown was made with AltGr (Windows reports it as Ctrl and Alt together: a German layout types "@" with AltGr+Q). That is no
 * Ctrl+Alt chord of the person's: it types a character, so it is no hotkey and the editor does not record it.
 */
export function isAltGraph(event: Pick<KeyLike, "getModifierState">): boolean {
  try {
    return event.getModifierState?.("AltGraph") === true;
  } catch {
    return false;
  }
}

/** The combination a keydown is; null when it is a modifier alone, a key the desk does not bind, or a keydown made with AltGr. `?` is read as Shift with the slash, wherever the layout puts it. */
export function comboOfEvent(event: KeyLike): Combo | null {
  if (isAltGraph(event)) return null;
  if (event.key === "?" && !event.ctrlKey && !event.altKey && !event.metaKey) return { key: "/", ctrl: false, alt: false, shift: true, meta: false };
  const key = eventKeyName(event);
  if (!key) return null;
  return { key, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
}

export function sameCombo(a: Combo, b: Combo): boolean {
  return a.key === b.key && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta;
}

/** The editor's warning on an `Alt+Shift+<key>` chord (with or without Ctrl): allowed, it is the person's choice, but it may never arrive. */
export const ALT_SHIFT_NOTE = "Alt+Shift switches the keyboard layout on Windows and Alt focuses the window menu: this key may not reach KERF there.";

/** Whether a printed combination holds Alt and Shift together (Ctrl or Cmd on top or not): on Windows the layout switch takes it. */
export function isAltShiftChord(text: unknown): boolean {
  const combo = parseCombo(text);
  return combo !== null && combo.alt && combo.shift;
}

// ---- what the browser and the OS keep for themselves ----

interface Reserved {
  combo: string;
  why: string;
}

const TAB_WHY = "the browser keeps it for its tabs";
const WINDOW_WHY = "the browser or the system keeps it for its windows";

/** Combinations a page never hears, or must not take: refused with the reason. */
export const RESERVED: readonly Reserved[] = [
  { combo: "Ctrl+W", why: "the browser closes the tab with it" },
  { combo: "Cmd+W", why: "the browser closes the tab with it" },
  { combo: "Ctrl+Shift+W", why: "the browser closes the window with it" },
  { combo: "Ctrl+T", why: "the browser opens a new tab with it" },
  { combo: "Cmd+T", why: "the browser opens a new tab with it" },
  { combo: "Ctrl+Shift+T", why: "the browser reopens the closed tab with it" },
  { combo: "Ctrl+N", why: "the browser opens a new window with it" },
  { combo: "Cmd+N", why: "the browser opens a new window with it" },
  { combo: "Ctrl+Shift+N", why: "the browser opens a private window with it" },
  { combo: "Ctrl+Tab", why: TAB_WHY },
  { combo: "Ctrl+Shift+Tab", why: TAB_WHY },
  { combo: "Ctrl+PageUp", why: TAB_WHY },
  { combo: "Ctrl+PageDown", why: TAB_WHY },
  { combo: "Alt+F4", why: "the system closes the window with it" },
  { combo: "Cmd+Q", why: "the system quits the browser with it" },
  { combo: "Cmd+H", why: WINDOW_WHY },
  { combo: "Cmd+M", why: WINDOW_WHY },
  { combo: "Cmd+Tab", why: "the system switches applications with it" },
  { combo: "Cmd+Space", why: "the system opens its search with it" },
  { combo: "Alt+Tab", why: "the system switches windows with it" },
  { combo: "Alt+Esc", why: "the system switches windows with it" },
  { combo: "Alt+Space", why: "the system opens the window menu with it" },
  { combo: "Ctrl+Esc", why: "the system opens the start menu with it" },
  { combo: "Ctrl+Shift+Esc", why: "the system opens the task manager with it" },
  { combo: "Ctrl+Alt+Delete", why: "the system keeps it for its own screen" },
  { combo: "F5", why: "the browser reloads the page with it" },
  { combo: "Ctrl+F5", why: "the browser reloads the page with it" },
  { combo: "Shift+F5", why: "the browser reloads the page with it" },
  { combo: "Ctrl+R", why: "the browser reloads the page with it" },
  { combo: "Cmd+R", why: "the browser reloads the page with it" },
  { combo: "Ctrl+Shift+R", why: "the browser reloads the page with it" },
  { combo: "Ctrl+L", why: "the browser jumps to its address bar with it" },
  { combo: "Cmd+L", why: "the browser jumps to its address bar with it" },
  { combo: "F6", why: "the browser jumps to its address bar with it" },
  { combo: "F11", why: "the browser toggles full screen with it" },
  { combo: "F12", why: "the browser opens its developer tools with it" },
];

const RESERVED_BY_TEXT = new Map(RESERVED.map((row) => [row.combo, row.why]));

/** The keys that move the focus or press the focused button: not as a bare key (or with Shift alone), they would break the keyboard. */
const MOVING_KEYS: readonly string[] = ["Tab", "Enter", "Space", "Backspace", "Delete", "Up", "Down", "Left", "Right", "Home", "End", "PageUp", "PageDown", "Insert"];

/** The digits: with Ctrl or Cmd alone the browser switches to the tab of that number. */
const isDigitKey = (key: string) => /^[0-9]$/.test(key);

/** Why a combination cannot be a hotkey for anyone (the browser or the system has it), or null. */
export function reservedReason(combo: Combo): string | null {
  const printed = printCombo(combo);
  const known = RESERVED_BY_TEXT.get(printed);
  if (known) return known;
  // Ctrl+1..9 and Cmd+1..9 switch to the tab of that number; Ctrl+Alt+digit is a different chord
  if (isDigitKey(combo.key) && (combo.ctrl || combo.meta) && !combo.alt && !combo.shift && !(combo.ctrl && combo.meta)) return TAB_WHY;
  if (!combo.ctrl && !combo.alt && !combo.meta && MOVING_KEYS.includes(combo.key)) return "this key moves around the page and presses buttons: it needs Ctrl, Alt or Cmd with it";
  return null;
}

// ---- the actions ----

export type ActionGroup = "Trading" | "Positions" | "Chart" | "Navigation";

/**
 * What an action needs from the desk before its key may fire, checked in this order; a blocked key says why.
 * - `market` a market is selected
 * - `fresh` the data of the market can be trusted (a lost link, a stale feed or a stale market blocks)
 * - `position` there is a position on the market
 * - `one_click` 1-click trading is unlocked
 * - `form` the Smart Maker form of this window is the desk page's own, or has arrived from it
 * - `size` the form holds a size above zero
 * - `book` the book of the market has a best bid and a best ask
 * - `proposal` an order an AI agent proposed is waiting for a decision
 */
export type Need = "market" | "fresh" | "position" | "one_click" | "form" | "size" | "book" | "proposal";

/**
 * Where a key is heard.
 * - `exec` the execution hotkeys switch of Setup decides (off by default)
 * - `always` Cancel All and the help: on whatever the switch says
 * - `free` the chart and the navigation: the switch never matters
 */
export type Gate = "exec" | "always" | "free";

/**
 * What an open dialog does to a key.
 * - `block` the key is silent behind any dialog, popover or chart tool
 * - `besides-layouts` silent behind a dialog, but the layouts menu (an overlay too) does not count: the key closes it
 * - `toggle` the key opens and closes its own window (the palette, the hotkey list)
 * - `always` the key is heard behind any dialog, menu or chart tool (Cancel All, the safety key); a text field and auto-repeat still silence it
 */
export type OverlayRule = "block" | "besides-layouts" | "toggle" | "always";

export interface ActionSpec {
  id: string;
  label: string;
  /** what it does, in a few words, for the editor and the palette */
  what: string;
  group: ActionGroup;
  /** the default binding as printed ("" for none) */
  default: string;
  gate: Gate;
  needs: readonly Need[];
  overlay: OverlayRule;
  /** the desk page only: a pop-out window has no tabs, layouts, workspaces or accounts of its own */
  deskOnly: boolean;
  /** sends or changes an order (or the risk): such a key needs a modifier, an accidental press of a bare key must not trade */
  sends: boolean;
  /** held down, the key repeats (only the size keys) */
  repeats: boolean;
  /** heard while the focus is in a text field (only the palette: Ctrl+K works everywhere) */
  inFields: boolean;
}

type Seed = Omit<ActionSpec, "gate" | "needs" | "overlay" | "deskOnly" | "sends" | "repeats" | "inFields"> & Partial<Pick<ActionSpec, "gate" | "needs" | "overlay" | "deskOnly" | "sends" | "repeats" | "inFields">>;

const spec = (seed: Seed): ActionSpec => ({ gate: "exec", needs: [], overlay: "block", deskOnly: false, sends: false, repeats: false, inFields: false, ...seed });

const ORDER_NEEDS: readonly Need[] = ["market", "fresh", "form", "size"];
/** An action that sends the order entry's order: its size, and with it its market. */
export const ofTheForm = (action: Pick<ActionSpec, "needs">): boolean => action.needs.includes("form");

/** Cancel orders on this market has no default key (it used to be a bare Esc, which also closes menus and dialogs). */
export const CANCEL_MARKET_DEFAULT = "";
/** Cancel All's default key (it used to be a bare Shift+C: too easy to hit by accident). */
export const CANCEL_ALL_DEFAULT = "Ctrl+Shift+X";
/**
 * The defaults these two actions had before v1.1.3. A stored binding equal to one of them was never a deliberate choice (it
 * was the default of the day), so it is read as the new default: nobody keeps a lethal bare key by a stale file.
 */
export const LEGACY_DEFAULTS: Readonly<Record<string, string>> = { cancel_market: "Esc", cancel_all: "Shift+C" };
/**
 * The defaults the keys that trade had up to v1.1.3: a single Shift, one slip of the finger from an order (Move Stop to Breakeven
 * sat right next to Reverse Position). v1.1.4 moved them to Alt+Shift (see `ALT_SHIFT_DEFAULTS`), v1.2.0 to Ctrl+Alt. A stored
 * binding equal to an old default of its own action is the default of the day: it moves to the new one (see `readBindings`).
 */
export const SINGLE_SHIFT_DEFAULTS: Readonly<Record<string, string>> = {
  buy_maker: "Shift+B",
  sell_maker: "Shift+S",
  join_bid: "Shift+J",
  join_ask: "Shift+K",
  cancel_last: "Shift+Z",
  stop_to_be: "Shift+E",
  reverse: "Shift+R",
  close_25: "Shift+1",
  close_50: "Shift+X",
  close_75: "Shift+3",
  close_100: "Shift+4",
  chase_exit: "Shift+Q",
  quick_close_25: "Shift+A",
  quick_close_50: "Shift+D",
};

/**
 * The defaults of v1.1.4 that v1.2.0 moved: the passive keys sat on Alt+Shift, and on Windows Alt+Shift switches the keyboard layout
 * and Alt alone focuses the window menu, so a trading key flipped the layout of the person pressing it (and Alt+Shift+1/3/4, a close
 * AT MARKET, sat one stray Shift from Alt+1..9, the workspaces). The four fixed-share closes lost their key (a digit chord always has
 * a navigation neighbour one modifier away, and Ctrl+Alt+X would sit next to Cancel All). A stored binding equal to the v1.1.4 default
 * of its own action is the default of the day: it becomes the v1.2.0 default (for the closes: no key). Anything else the person chose,
 * an Alt+Shift chord on another action included, stays as it is.
 */
export const ALT_SHIFT_DEFAULTS: Readonly<Record<string, string>> = {
  buy_maker: "Alt+Shift+B",
  sell_maker: "Alt+Shift+S",
  join_bid: "Alt+Shift+J",
  join_ask: "Alt+Shift+K",
  cancel_last: "Alt+Shift+Z",
  stop_to_be: "Alt+Shift+E",
  close_25: "Alt+Shift+1",
  close_50: "Alt+Shift+X",
  close_75: "Alt+Shift+3",
  close_100: "Alt+Shift+4",
  chase_exit: "Alt+Shift+Q",
  quick_close_25: "Alt+Shift+A",
  quick_close_50: "Alt+Shift+D",
};

// The scheme of the keys that trade (v1.2.0): the PASSIVE ones (Smart Maker, joins, Cancel Last, Move Stop to Breakeven, Chase Exit, the quick
// closes) are Ctrl+Alt+<letter>; the MARKET orders and the panic keys (Cancel All, Flatten All) are Ctrl+Shift+<letter>. None sits on Alt+Shift
// (Windows switches the keyboard layout with it) and none on a digit (every digit chord has a navigation neighbour: Alt+1..9 workspaces,
// Ctrl+Alt+1..9 accounts, 1..7 timeframes). Close 25 / 50 / 75 / 100% have no default key: bind one in Setup.
const TRADING: ActionSpec[] = [
  spec({ id: "buy_maker", label: "Buy (Smart Maker)", what: "Smart Maker BUY at the best bid, with the Smart Maker form's size and tuning", group: "Trading", default: "Ctrl+Alt+B", needs: ORDER_NEEDS, sends: true }),
  spec({ id: "sell_maker", label: "Sell (Smart Maker)", what: "Smart Maker SELL at the best ask, the same way", group: "Trading", default: "Ctrl+Alt+S", needs: ORDER_NEEDS, sends: true }),
  spec({ id: "buy_market", label: "Buy Market", what: "An IOC buy through the touch, capped at 50 bps of slippage, with the form's size", group: "Trading", default: "Ctrl+Shift+B", needs: ORDER_NEEDS, sends: true }),
  spec({ id: "sell_market", label: "Sell Market", what: "An IOC sell through the touch, capped at 50 bps of slippage, with the form's size", group: "Trading", default: "Ctrl+Shift+S", needs: ORDER_NEEDS, sends: true }),
  spec({ id: "join_bid", label: "Join Best Bid", what: "A post-only buy at the best bid with the form's size; needs 1-click trading unlocked", group: "Trading", default: "Ctrl+Alt+J", needs: [...ORDER_NEEDS, "one_click", "book"], sends: true }),
  spec({ id: "join_ask", label: "Join Best Ask", what: "A post-only sell at the best ask with the form's size; needs 1-click trading unlocked", group: "Trading", default: "Ctrl+Alt+K", needs: [...ORDER_NEEDS, "one_click", "book"], sends: true }),
  spec({ id: "cancel_last", label: "Cancel Last Order", what: "Cancels the newest resting order on this market (exchange stops and take-profits are never the last order)", group: "Trading", default: "Ctrl+Alt+Z", needs: ["market"], sends: true }),
  spec({ id: "take_now", label: "Take Now", what: "The working Smart Maker order on this market takes what is left at market; its exchange stop and take-profit stay", group: "Trading", default: "Ctrl+Shift+M", needs: ["market", "fresh"], sends: true }),
  // no default key: Esc closes menus and dialogs, cancels a drawing in progress and clears the selection, it never cancels orders. Bind a key of your own in Setup.
  spec({ id: "cancel_market", label: "Cancel orders on this market", what: "Cancels KERF's working orders on the current market (exchange stops stay). No default key: bind one in Setup", group: "Trading", default: CANCEL_MARKET_DEFAULT, needs: ["market"], sends: true }),
  spec({ id: "cancel_all", label: "Cancel All Orders", what: "Cancels the resting orders and pauses your bots, if any are connected: engines stop quoting, positions and their exchange stops stay. Always on: also behind a dialog, but it does not fire while you type in a field", group: "Trading", default: CANCEL_ALL_DEFAULT, gate: "always", overlay: "always", sends: true }),
  spec({ id: "toggle_one_click", label: "Arm / disarm 1-click", what: "Unlocks or locks 1-click trading in the order book", group: "Trading", default: "", sends: true }),
  spec({ id: "size_half", label: "Halve the size", what: "Halves the size of the Smart Maker form (the key repeats while held)", group: "Trading", default: "", repeats: true }),
  spec({ id: "size_double", label: "Double the size", what: "Doubles the size of the Smart Maker form (the key repeats while held)", group: "Trading", default: "", repeats: true }),
  // v1.2.3: the two keys of an AI agent's proposal; they act on the oldest one that waits. Ctrl+Alt like the passive orders (a confirm starts a passive order); Y and N are far
  // apart on the keyboard, and neither is a key a hand hits by reflex with Ctrl and Alt held. The confirm follows the Execution hotkeys switch like every key that sends an order;
  // the reject sends nothing and works whatever the switch says. Neither is heard in a pop-out window (the toast is the desk page's).
  spec({ id: "proposal_confirm", label: "Confirm agent proposal", what: "Confirms the oldest order an AI agent proposed that is waiting for you; a size above the double-confirm limit needs the key twice within 3 seconds", group: "Trading", default: "Ctrl+Alt+O", needs: ["proposal", "fresh"], sends: true, deskOnly: true }),
  spec({ id: "proposal_reject", label: "Reject agent proposal", what: "Rejects the oldest order an AI agent proposed that is waiting for you. Always on: it sends nothing", group: "Trading", default: "Ctrl+Alt+I", gate: "always", needs: ["proposal"], deskOnly: true }),
];

const POSITIONS: ActionSpec[] = [
  spec({ id: "flatten_all", label: "Flatten All", what: "Opens FLATTEN ALL's confirmation: it closes nothing until you confirm it (unless Instant Flatten is on in Setup: then this key flattens at once)", group: "Positions", default: "Ctrl+Shift+F", needs: ["fresh"], sends: true }),
  spec({ id: "stop_to_be", label: "Move Stop to Breakeven", what: "Moves the exchange stop of the position to breakeven after fees", group: "Positions", default: "Ctrl+Alt+E", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "reverse", label: "Reverse Position", what: "Reverse the position on the current market: asks first, unless 1-click is unlocked. No default key: bind one in Setup", group: "Positions", default: "", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "close_25", label: "Close 25%", what: "Closes 25% of the position at market, reduce-only. No default key: bind one in Setup", group: "Positions", default: "", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "close_50", label: "Close 50%", what: "Closes 50% of the position as a maker, reduce-only. No default key: bind one in Setup", group: "Positions", default: "", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "close_75", label: "Close 75%", what: "Closes 75% of the position at market, reduce-only. No default key: bind one in Setup", group: "Positions", default: "", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "close_100", label: "Close 100%", what: "Closes the whole position at market, reduce-only. No default key: bind one in Setup", group: "Positions", default: "", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "chase_exit", label: "Chase Exit", what: "Closes the whole position with a reduce-only Smart Maker that follows the touch: never at market", group: "Positions", default: "Ctrl+Alt+Q", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "quick_close_25", label: "Quick Close 25%", what: "Closes 25% of the position the way the quick buttons do: a passive Chase Exit, or at market when the switch next to +IOC in the positions table says so", group: "Positions", default: "Ctrl+Alt+A", needs: ["market", "fresh", "position"], sends: true }),
  spec({ id: "quick_close_50", label: "Quick Close 50%", what: "Closes 50% of the position the way the quick buttons do: a passive Chase Exit, or at market when the switch next to +IOC in the positions table says so", group: "Positions", default: "Ctrl+Alt+D", needs: ["market", "fresh", "position"], sends: true }),
];

/** The timeframes of the chart on the keys 1 to 7: 1m, 5m, 15m, 30m, 1h, 4h, 1d, as `INTERVALS` lists them. */
const TIMEFRAMES: ActionSpec[] = INTERVALS.map((interval, i) =>
  spec({ id: `tf_${i + 1}`, label: `Timeframe ${interval}`, what: `Shows the main chart at ${interval}`, group: "Chart", default: String(i + 1), gate: "free" }),
);

const CHART: ActionSpec[] = [
  ...TIMEFRAMES,
  spec({ id: "chart_reset", label: "Reset Chart Scale", what: "Auto scale, the default bar width, the newest bar at the right", group: "Chart", default: "Alt+R", gate: "free" }),
  spec({ id: "chart_auto", label: "Auto-scale", what: "The price scale follows the candles again", group: "Chart", default: "Alt+S", gate: "free" }),
  spec({ id: "chart_fit", label: "Fit the chart", what: "The candles in view; again: every loaded candle", group: "Chart", default: "Alt+F", gate: "free" }),
  spec({ id: "chart_lock", label: "Lock price-to-bar ratio", what: "A time zoom then scales the prices by the same factor", group: "Chart", default: "", gate: "free" }),
  spec({ id: "toggle_crosshair", label: "Toggle Crosshair", what: "Shows or hides the crosshair of the chart", group: "Chart", default: "Alt+C", gate: "free" }),
  spec({ id: "toggle_magnet", label: "Toggle Magnet", what: "Snaps the crosshair and new drawings to the candle's open, high, low and close (hold Ctrl while drawing to turn it over for a click)", group: "Chart", default: "M", gate: "free" }),
  spec({ id: "key_levels", label: "Auto Key Levels", what: "Shows or hides the previous day's high and low, the Asia, London and New York ranges and POC / VAH / VAL of the visible range", group: "Chart", default: "L", gate: "free" }),
  spec({ id: "tool_rr", label: "R:R Box Tool", what: "Arms the Long R:R box: click the entry, drag its stop and targets", group: "Chart", default: "Alt+B", gate: "free" }),
  spec({ id: "tool_hline", label: "Horizontal Line", what: "Arms the horizontal line: click a price", group: "Chart", default: "Alt+H", gate: "free" }),
  spec({ id: "toggle_sync", label: "Toggle Crosshair Sync", what: "With more than one chart on screen, the vertical line of the crosshair follows the pointer on the other charts too", group: "Chart", default: "Alt+Y", gate: "free" }),
];

const NAVIGATION: ActionSpec[] = [
  ...Array.from({ length: 9 }, (_, i) =>
    spec({ id: `workspace_${i + 1}`, label: `Switch Workspace ${i + 1}`, what: `Applies your ${ordinal(i + 1)} saved workspace; with none saved, ${i < 4 ? `the classic page ${i + 1}` : "nothing"}`, group: "Navigation" as const, default: `Alt+${i + 1}`, gate: "free", overlay: "besides-layouts", deskOnly: true }),
  ),
  spec({ id: "tab_radar", label: "Edge Radar page", what: "The classic page: Edge Radar", group: "Navigation", default: "", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "tab_pairs", label: "Pairs / Spread page", what: "The classic page: Pairs / Spread", group: "Navigation", default: "", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "tab_smart", label: "Smart Maker & Ladder page", what: "The classic page: Smart Maker & Ladder", group: "Navigation", default: "", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "tab_guard", label: "HIP-3 Guard page", what: "The classic page: HIP-3 Guard", group: "Navigation", default: "", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "open_analytics", label: "Results", what: "Results: what your trading came to (Analytics on the classic desk), in the bottom panel", group: "Navigation", default: "Alt+A", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "layouts_menu", label: "Layouts", what: "Layouts menu: save, apply and remove layouts", group: "Navigation", default: "Alt+L", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "pop_out_chart", label: "Pop out the chart", what: "Pop out the main chart in a window of its own", group: "Navigation", default: "Alt+P", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  ...Array.from({ length: 9 }, (_, i) =>
    spec({ id: `account_${i + 1}`, label: `Switch account ${i + 1}`, what: `Switches to the saved account number ${i + 1} (refused while engines run)`, group: "Navigation" as const, default: `Ctrl+Alt+${i + 1}`, gate: "free", overlay: "besides-layouts", deskOnly: true }),
  ),
  spec({ id: "palette", label: "Command palette", what: "Search any market or run any command of the desk (Cmd+K too)", group: "Navigation", default: "Ctrl+K", gate: "free", overlay: "toggle", inFields: true }),
  spec({ id: "hotkey_help", label: "Hotkey list", what: "Shows or hides the list of the hotkeys. Always on", group: "Navigation", default: "?", gate: "always", overlay: "toggle" }),
  spec({ id: "open_setup", label: "Setup", what: "Opens Setup", group: "Navigation", default: "Ctrl+,", gate: "free", deskOnly: true }),
  // v1.2.3: share mode hides the addresses, balances and sizes so the screen can be shown. Alt+V ("veil"): an Alt letter like the chart's keys, far from every key that trades (every Ctrl+Alt
  // letter is a passive order, a proposal or a probe of the tests, and Ctrl+Shift is the market orders and the panic keys). It sends nothing, so the Execution hotkeys switch does not matter,
  // and it is heard behind a dialog (Setup shows addresses) and in a pop-out window.
  spec({ id: "toggle_share", label: "Share mode", what: "Hides addresses, account names, balances and sizes on the screen so it can be shown; again: shows them. Orders and the safety keys work as always", group: "Navigation", default: "Alt+V", gate: "free", overlay: "always" }),
  // v1.3: the three modes of the desk, the focus mode and the panels that slide over the grid. The F keys and the Alt letters no other action has: none of them
  // sends anything, so the Execution hotkeys switch does not matter. On the classic desk a mode key brings the new desk back.
  spec({ id: "mode_trading", label: "Trading mode", what: "The chart, the book, the order, and the strip of positions, orders and executions", group: "Navigation", default: "F2", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "mode_review", label: "Review mode", what: "Results, Costs, Journal and Replay", group: "Navigation", default: "F3", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "mode_automation", label: "Automation mode", what: "Rules, Strategies, AI assistant and Basket", group: "Navigation", default: "F4", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  // F5 and F6 belong to the browser and F7 turns its caret browsing on: the bots take F8
  spec({ id: "mode_bots", label: "Bots mode", what: "The bots connected to the desk: their worlds, limits, checklist to Live, costs and journal", group: "Navigation", default: "F8", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "focus_mode", label: "Focus mode", what: "The chart, the book and the order take the whole window; again, or Esc: back", group: "Navigation", default: "F9", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_markets", label: "Markets panel", what: "Slides the list of markets over the grid: the price and the change over 24 h of each, your favourites under the star; again: away", group: "Navigation", default: "Alt+M", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_xray", label: "X-Ray panel", what: "Slides X-Ray over the grid: the large taker orders with the account behind each; again: away", group: "Navigation", default: "Alt+X", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_dossier", label: "Whale Dossier panel", what: "Slides the watched wallets over the grid: every position, the liquidation price and its distance; again: away", group: "Navigation", default: "Alt+W", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_top", label: "Top traders panel", what: "Slides the largest positions on this market over the grid; again: away", group: "Navigation", default: "Alt+T", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_pulse", label: "Perp Pulse panel", what: "Slides the same perp on the other venues over the grid: price, basis, funding, open interest; again: away", group: "Navigation", default: "Alt+U", gate: "free", overlay: "besides-layouts", deskOnly: true }),
  spec({ id: "drawer_news", label: "News panel", what: "Slides the headlines over the grid; again: away", group: "Navigation", default: "Alt+N", gate: "free", overlay: "besides-layouts", deskOnly: true }),
];

function ordinal(n: number): string {
  return ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"][n] ?? `${n}th`;
}

/** Every action, in the order the editor lists them. */
export const ACTIONS: readonly ActionSpec[] = [...TRADING, ...POSITIONS, ...CHART, ...NAVIGATION];

export const ACTION_GROUPS: readonly ActionGroup[] = ["Trading", "Positions", "Chart", "Navigation"];

const BY_ID = new Map(ACTIONS.map((action) => [action.id, action]));

export function actionById(id: string): ActionSpec | undefined {
  return BY_ID.get(id);
}

/** The palette also answers to Cmd+K: this action's Ctrl binding matches the Cmd key too. */
export const CMD_ALIAS_ACTIONS: readonly string[] = ["palette"];

// ---- bindings: the default of every action, and what the user changed ----

/** The binding of every action, printed ("" for none). */
export type Bindings = Record<string, string>;

export const HOTKEYS_SECTION = "hotkeys";
/**
 * The version of the section. 1: written up to v1.1.3; its values that equal an old default are read as the new default (once). 2: written by
 * v1.1.4; the same for the Alt+Shift defaults of v1.1.4. 3: written from v1.2.0 on: every value in it is a choice of the person and is kept
 * as it is.
 */
export const HOTKEYS_VERSION = 3;
/** The old versions of the section that are still read. */
const READABLE_VERSIONS: readonly number[] = [1, 2, HOTKEYS_VERSION];

/** The defaults that sections of an older version held and no longer hold, by the version they were written in. A step of the migration is a line here. */
const OLD_DEFAULTS: Readonly<Record<number, Readonly<Record<string, string>>>> = { 1: { ...LEGACY_DEFAULTS, ...SINGLE_SHIFT_DEFAULTS }, 2: ALT_SHIFT_DEFAULTS };

/**
 * The old defaults of an action that a section of `version` may still hold (what a stored value must equal to be moved to the new default):
 * the ones of its own version and of every later one before the current. A version 1 section may hold a v1.1.3 and a v1.1.4 default.
 */
function staleDefaults(version: number, id: string): string[] {
  const out: string[] = [];
  for (let from = version; from < HOTKEYS_VERSION; from += 1) {
    const old = OLD_DEFAULTS[from]?.[id];
    if (old !== undefined) out.push(old);
  }
  return out;
}

/** Whether a stored value is an old default of its own action (the default of the day it was saved, not a choice of the person). */
function isStaleDefault(version: number, id: string, value: unknown): boolean {
  const printed = canonicalCombo(value);
  return printed !== null && staleDefaults(version, id).some((old) => canonicalCombo(old) === printed);
}

/**
 * The section to write back when a stored one is of an older version, else null. The migration of `readBindings` is done once and saved: a
 * value that equals an old default of its own action (or the default of today) is dropped, which makes it the default; every other value stays
 * exactly as it was stored (an Alt+Shift chord the person chose included); the version becomes the current one, so from then on every value is
 * a choice. Other sections (the Execution hotkeys switch is not in this one) are not touched.
 */
export function migratedSection(section: unknown): { v: number; bindings: Record<string, string> } | null {
  if (typeof section !== "object" || section === null) return null;
  const version = (section as { v?: unknown }).v;
  if (typeof version !== "number" || !READABLE_VERSIONS.includes(version) || version >= HOTKEYS_VERSION) return null;
  const stored = (section as { bindings?: unknown }).bindings;
  const kept: Record<string, string> = {};
  if (typeof stored === "object" && stored !== null && !Array.isArray(stored)) {
    for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
      if (typeof value !== "string") continue;
      if (isStaleDefault(version, id, value)) continue;
      // the default of today stands without being saved (the same rule as `bindingsSection`)
      const own = BY_ID.get(id);
      if (own && canonicalCombo(value) === canonicalCombo(own.default)) continue;
      kept[id] = value;
    }
  }
  return { v: HOTKEYS_VERSION, bindings: kept };
}

/** The defaults: every action with its own key. */
export function defaultBindings(): Bindings {
  const out: Bindings = {};
  for (const action of ACTIONS) out[action.id] = action.default;
  return out;
}

/** Why a combination cannot go on this action, or null. The reasons are the editor's words. */
export function bindingProblem(action: ActionSpec, combo: Combo): string | null {
  const reserved = reservedReason(combo);
  if (reserved) return `${printCombo(combo)} is not available: ${reserved}`;
  // a bare printable key would trade from a stray touch; the function keys are not typed into anything
  const bare = !combo.ctrl && !combo.alt && !combo.meta && !combo.shift;
  // Esc closes menus and dialogs, cancels a drawing in progress and clears the selection: it never sends or cancels an order
  if (action.sends && bare && combo.key === "Esc") return "Esc is kept for closing menus and dialogs: it cannot send or cancel orders";
  if (action.sends && bare && !/^F\d+$/.test(combo.key)) return `${printCombo(combo)} alone would trade from a stray touch: add Shift, Ctrl, Alt or Cmd`;
  return null;
}

/**
 * The bindings a stored section holds, over the defaults. Read leniently: a section of another version, an
 * unknown action, a value that is not a combination, a reserved one, a bare key for a trading action, is
 * ignored (that action keeps its default); "" unbinds. A combination bound twice stays with the first
 * action that holds it by a choice of the user, then by default; the other action goes unbound. A section of
 * an older version (up to v1.1.4) is migrated once: a value equal to an old default of its own action
 * (Shift+B or Alt+Shift+B for Buy, Esc for Cancel orders on this market...) was the default of the day, not a choice, and is
 * read as the new default (`migratedSection` saves that); from the current version on every value stays.
 */
export function readBindings(section: unknown): Bindings {
  const bindings = defaultBindings();
  if (typeof section !== "object" || section === null) return bindings;
  const version = (section as { v?: unknown }).v;
  if (typeof version !== "number" || !READABLE_VERSIONS.includes(version)) return bindings;
  const stored = (section as { bindings?: unknown }).bindings;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return bindings;
  const chosen = new Set<string>();
  for (const action of ACTIONS) {
    if (!Object.prototype.hasOwnProperty.call(stored, action.id)) continue;
    const value = (stored as Record<string, unknown>)[action.id];
    // the old default of a key that trades is migrated to the new default (kept as the default, not as a choice of the user)
    if (isStaleDefault(version, action.id, value)) continue;
    if (value === "") {
      bindings[action.id] = "";
      chosen.add(action.id);
      continue;
    }
    const combo = parseCombo(value);
    if (!combo || bindingProblem(action, combo)) continue;
    bindings[action.id] = printCombo(combo);
    chosen.add(action.id);
  }
  // a combination two actions hold: the user's own choice wins over a default, the first action over the later
  const owner = new Map<string, string>();
  const ordered = [...ACTIONS].sort((a, b) => Number(chosen.has(b.id)) - Number(chosen.has(a.id)));
  for (const action of ordered) {
    const text = bindings[action.id];
    if (!text) continue;
    if (owner.has(text)) bindings[action.id] = "";
    else owner.set(text, action.id);
  }
  return bindings;
}

/** The section to save: only the bindings that differ from the defaults. */
export function bindingsSection(bindings: Bindings): { v: number; bindings: Record<string, string> } {
  const changed: Record<string, string> = {};
  for (const action of ACTIONS) {
    const text = bindings[action.id] ?? action.default;
    if (text !== action.default) changed[action.id] = text;
  }
  return { v: HOTKEYS_VERSION, bindings: changed };
}

/** The same bindings with one action changed (the combination printed; "" for none). */
export function withBinding(bindings: Bindings, id: string, text: string): Bindings {
  return { ...bindings, [id]: text };
}

/** The actions, other than `id`, that hold this combination. */
export function holdersOf(bindings: Bindings, id: string, combo: Combo): ActionSpec[] {
  const text = printCombo(combo);
  return ACTIONS.filter((action) => action.id !== id && bindings[action.id] === text);
}

/** Every action that shares its combination with another: a map from the action to the others. Empty when no key is bound twice. */
export function conflictsOf(bindings: Bindings): Map<string, string[]> {
  const byText = new Map<string, string[]>();
  for (const action of ACTIONS) {
    const text = bindings[action.id];
    if (!text) continue;
    byText.set(text, [...(byText.get(text) ?? []), action.id]);
  }
  const out = new Map<string, string[]>();
  for (const ids of byText.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) out.set(id, ids.filter((other) => other !== id));
  }
  return out;
}

/** Whether a keydown is the binding. Exact modifiers; the palette's Ctrl binding is Cmd's too. */
export function eventMatches(id: string, text: string, event: KeyLike): boolean {
  const combo = parseCombo(text);
  const have = comboOfEvent(event);
  if (!combo || !have) return false;
  if (sameCombo(combo, have)) return true;
  return CMD_ALIAS_ACTIONS.includes(id) && combo.ctrl && !combo.meta && sameCombo({ ...combo, ctrl: false, meta: true }, have);
}

/** The action a keydown is bound to, or null. A combination held twice (a damaged file) goes to the first action. */
export function actionOfEvent(bindings: Bindings, event: KeyLike): ActionSpec | null {
  const have = comboOfEvent(event);
  if (!have) return null;
  for (const action of ACTIONS) {
    const text = bindings[action.id];
    if (text && eventMatches(action.id, text, event)) return action;
  }
  return null;
}

/** The binding of an action as the tooltips and the palette print it: "" when it has none. */
export function keyOf(bindings: Bindings, id: string): string {
  return bindings[id] ?? "";
}

/** "(Alt+R)" for a tooltip, or "" when the action has no key. */
export function keyHint(bindings: Bindings, id: string): string {
  const text = keyOf(bindings, id);
  return text ? ` (${text})` : "";
}
