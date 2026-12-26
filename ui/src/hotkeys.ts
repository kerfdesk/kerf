// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Execution hotkeys: which key does what, and when a key must do nothing. A keydown becomes an
// action of the catalogue (src/hotkeyCatalog.ts) through the bindings in force, and `resolveKey`
// decides whether that action may fire now: silent while typing, behind a dialog, on auto-repeat,
// with the execution switch off; blocked with a reason when the desk lacks what the action needs.
// Cancel All (Ctrl+Shift+X) is the one key a dialog does not silence (its `overlay` is `always`): typing in a field (input, textarea, select, contenteditable) and auto-repeat still do.
// No DOM and no React in here, so the rules are tested on their own (tests/hotkeys.test.mjs,
// tests/hotkey-rules.test.mjs).

import { actionOfEvent, defaultBindings, hotkeyDigit, hotkeyLetter, ofTheForm, type ActionSpec, type Bindings, type Need } from "./hotkeyCatalog.ts";
import type { MainTab } from "./layouts.ts";

// the letter and digit readers lived here: the catalogue owns them now, the other modules still import them from this file
export { hotkeyDigit, hotkeyLetter };

const TYPING_TAGS = ["INPUT", "TEXTAREA", "SELECT"];

/** The parts of a keydown the rules look at. */
export interface KeyEvent {
  key: string;
  /** the physical key: letters and digits are read by it, so the keys work on any layout */
  code?: string;
  /** a real keydown has it: a keydown made with AltGr (reported as Ctrl and Alt together) matches no binding */
  getModifierState?: (modifier: string) => boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  /** an input method is composing (a Chinese, Japanese or Korean keyboard): the keys belong to it */
  composing?: boolean;
  /** tag name of the element the key went to ("INPUT", "BODY", ...) */
  targetTag: string;
  /** that element is contenteditable */
  targetEditable: boolean;
}

/** What the desk knows when a key goes down. */
export interface KeyContext {
  /** the execution hotkeys switch of Setup (off by default) */
  enabled: boolean;
  /** a dialog, a popover, the command palette or a chart tool is on screen */
  overlayOpen: boolean;
  /** the same, not counting the layouts menu (the navigation keys still reach it: they close it); absent: `overlayOpen` */
  navOverlayOpen?: boolean;
  /** the same, not counting the hotkey list (its own key closes it); absent: `overlayOpen` */
  helpOverlayOpen?: boolean;
  /** a confirmation is open: the palette must not open under it and take its Enter */
  confirmOpen?: boolean;
  /** this is a pop-out window: it has no tabs, workspaces, layouts or accounts of its own */
  popout?: boolean;
  /** the selected market, "" for none */
  coin: string;
  /** the selected market as shown (HYPE/USDC for the spot coin @107); the coin when absent */
  name?: string;
  /** the selected market's data cannot be trusted right now */
  stale: boolean;
  /** the size in the Smart Maker form, USD (0 or NaN: not filled in) */
  sizeUsd: number;
  /** there is a position on the selected market */
  hasPosition: boolean;
  /** 1-click trading is unlocked on the desk: a reverse is then sent without asking first, and a join may go out */
  oneClick?: boolean;
  /** the book of the selected market has a best bid and a best ask */
  hasBook?: boolean;
  /** how many orders an AI agent proposed are waiting for a decision (absent: none) */
  proposals?: number;
  /**
   * The Smart Maker form this window holds is the desk page's own. A pop-out waits until the desk
   * page has sent its form: until then a buy or sell would go out with a size nobody typed.
   * Absent: the form is this page's own.
   */
  formReady?: boolean;
  /** a pop-out that shows another market than the desk page's order entry is on: both by name. The order would open what the person is not looking at */
  elsewhere?: { window: string; ticket: string };
}

/**
 * `null`: not a hotkey, or one that stays silent (the switch is off, typing in a field, a dialog open,
 * auto-repeat, a pop-out without it). `blocked`: the key was meant but must not fire, and the user is told
 * why. `ignored`: the key is the palette's and a confirmation is open - nothing happens, the browser does not
 * get the key either. Otherwise the action to run; `confirm` is for a reverse that asks first.
 */
export type KeyResult = { id: string; confirm?: boolean } | { id: string; blocked: string } | { id: string; ignored: true } | null;

function typingIn(ev: Pick<KeyEvent, "targetTag" | "targetEditable">): boolean {
  return ev.targetEditable || TYPING_TAGS.includes(ev.targetTag.toUpperCase());
}

/** Why a pop-out does not send the desk page's order: the order would open what the person is not looking at. */
export const otherMarket = (window: string, ticket: string): string => `this window shows ${window}, Order is on ${ticket}`;

/** Why the desk cannot give the action what it needs, or null. */
function needProblem(need: Need, ctx: KeyContext): string | null {
  switch (need) {
    case "market":
      return ctx.coin ? null : "no market selected";
    case "fresh":
      return ctx.stale ? "stale market data" : null;
    case "position":
      return ctx.hasPosition ? null : `no position on ${ctx.name || ctx.coin}`;
    case "one_click":
      return ctx.oneClick ? null : "1-click trading is locked: unlock it in the order book header first";
    case "form":
      return ctx.formReady === false ? "the Smart Maker form of the desk page has not reached this window: keep the desk page open" : null;
    case "size":
      return ctx.sizeUsd > 0 ? null : "no size in the Smart Maker form";
    case "book":
      return ctx.hasBook ? null : "no order book for this market yet";
    case "proposal":
      return (ctx.proposals ?? 0) > 0 ? null : "no agent proposal is waiting";
  }
}

/**
 * Whether `action` may fire for this keydown, in this state of the desk. The silent reasons come first (and
 * win over a blocked one), then the needs in their fixed order: a market, fresh data, a position, 1-click
 * unlocked, the form, a size, a book.
 */
export function gateKey(action: ActionSpec, ev: KeyEvent, ctx: KeyContext): KeyResult {
  if (ev.composing) return null;
  if (typingIn(ev) && !action.inFields) return null;
  if (ev.repeat && !action.repeats) return null;
  if (action.gate === "exec" && !ctx.enabled) return null;
  if (action.deskOnly && ctx.popout) return null;
  if (action.overlay === "toggle") {
    if (action.id === "palette") return ctx.confirmOpen ? { id: action.id, ignored: true } : { id: action.id };
    if (ctx.helpOverlayOpen ?? ctx.overlayOpen) return null;
  } else if (action.overlay === "besides-layouts") {
    if (ctx.navOverlayOpen ?? ctx.overlayOpen) return null;
  } else if (action.overlay !== "always" && ctx.overlayOpen) return null;
  if (ctx.elsewhere && ofTheForm(action)) return { id: action.id, blocked: `${otherMarket(ctx.elsewhere.window, ctx.elsewhere.ticket)}. Nothing was sent` };
  for (const need of action.needs) {
    const problem = needProblem(need, ctx);
    if (problem) return { id: action.id, blocked: problem };
  }
  // a reverse asks first, unless 1-click trading is unlocked
  if (action.id === "reverse") return { id: action.id, confirm: !ctx.oneClick };
  return { id: action.id };
}

/** A keydown against the bindings in force: the action it fires or is blocked from firing, or null. */
export function resolveKey(ev: KeyEvent, ctx: KeyContext, bindings: Bindings = DEFAULTS): KeyResult {
  if (ev.composing) return null;
  const action = actionOfEvent(bindings, ev);
  return action ? gateKey(action, ev, ctx) : null;
}

const DEFAULTS = defaultBindings();

// ---- the keys as they were before the catalogue: the default bindings, read the old way ----

export type HotkeyAction = "buy" | "sell" | "close_half" | "cancel_market" | "reverse";

/** The parts of a keydown the execution keys look at (as the page's first hotkeys read it: no physical key). */
export type HotkeyEvent = Omit<KeyEvent, "code" | "composing"> & { code?: string };

export type HotkeyContext = Pick<KeyContext, "enabled" | "overlayOpen" | "coin" | "name" | "stale" | "sizeUsd" | "hasPosition" | "oneClick" | "formReady">;

/** What the execution keys answer; the same as `KeyResult` for the five that Buy and Sell (Smart Maker), Close 50% and the keys of Reverse and Cancel-orders-on-this-market are. */
export type HotkeyResult = { action: HotkeyAction; confirm?: boolean } | { blocked: string } | null;

const LEGACY: Record<string, HotkeyAction> = { buy_maker: "buy", sell_maker: "sell", close_50: "close_half", cancel_market: "cancel_market", reverse: "reverse" };

/** The five execution keys with their bindings in force (by default Ctrl+Alt+B and Ctrl+Alt+S; Close 50%, Reverse and Cancel-orders-on-this-market have no default key: Esc never cancels orders). Anything else is null. */
export function resolveHotkey(ev: HotkeyEvent, ctx: HotkeyContext, bindings: Bindings = DEFAULTS): HotkeyResult {
  const hit = resolveKey(ev, { popout: false, hasBook: true, ...ctx }, bindings);
  if (!hit || !(hit.id in LEGACY)) return null;
  if ("blocked" in hit) return { blocked: hit.blocked };
  if ("ignored" in hit) return null;
  return hit.confirm === undefined ? { action: LEGACY[hit.id] } : { action: LEGACY[hit.id], confirm: hit.confirm };
}

/**
 * What Ctrl+K (Cmd+K) does: `toggle` opens or closes the command palette; `ignore` while a
 * confirmation is open (the palette would take its focus, and Enter would run a palette entry
 * instead of answering it); `null` for any other key. The letter is the physical key, as `hotkeyLetter` reads it.
 */
export function paletteKey(ev: Pick<HotkeyEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey">, confirmationOpen: boolean): "toggle" | "ignore" | null {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || hotkeyLetter(ev) !== "k") return null;
  return confirmationOpen ? "ignore" : "toggle";
}

/** What a navigation hotkey does. */
export type NavAction = { nav: "tab"; tab: MainTab } | { nav: "analytics" } | { nav: "layouts" } | { nav: "popout" } | { nav: "account"; index: number };

/** The keys that go to the desk's pages, as the keydown carries them. */
export type NavEvent = HotkeyEvent;

export interface NavContext {
  /** a dialog, the palette or a popover other than the layouts menu is on screen */
  overlayOpen: boolean;
  /** this is a pop-out window: it has no tabs, no layouts and no pop-out of its own */
  popout: boolean;
}

/** The classic page each tab key and each of the first four workspace keys lead to. */
export const TAB_OF_ACTION: Record<string, MainTab> = { tab_radar: "radar", tab_pairs: "pairs", tab_smart: "smart", tab_guard: "guard", workspace_1: "radar", workspace_2: "pairs", workspace_3: "smart", workspace_4: "guard" };

/** The number of a `workspace_N`, `account_N` or `tf_N` action (1 to 9), or 0. */
export function numberOf(id: string): number {
  const match = /^(?:workspace|account|tf)_([1-9])$/.exec(id);
  return match ? Number(match[1]) : 0;
}

/**
 * The navigation keys with their default bindings and no saved workspace: Alt+1..4 the main tabs, Alt+A
 * Analytics, Alt+L the layouts menu, Alt+P pop out the main chart, Ctrl+Alt+1..9 the saved account of that
 * number. They never fire with Shift, in a field, behind a dialog, in a pop-out window or on auto-repeat.
 */
export function resolveNavKey(ev: NavEvent, ctx: NavContext): NavAction | null {
  const hit = resolveKey(ev, { enabled: false, overlayOpen: ctx.overlayOpen, popout: ctx.popout, coin: "", stale: false, sizeUsd: 0, hasPosition: false });
  if (!hit || "blocked" in hit || "ignored" in hit) return null;
  if (hit.id in TAB_OF_ACTION) return { nav: "tab", tab: TAB_OF_ACTION[hit.id] };
  if (hit.id === "open_analytics") return { nav: "analytics" };
  if (hit.id === "layouts_menu") return { nav: "layouts" };
  if (hit.id === "pop_out_chart") return { nav: "popout" };
  if (hit.id.startsWith("account_")) return { nav: "account", index: numberOf(hit.id) - 1 };
  return null;
}

/** The keys of a chart: Alt+R puts the chart under the pointer back (Auto scale, the default bar width, the newest bar at the right). */
export type ChartKey = "reset";

export type ChartKeyEvent = HotkeyEvent;

/** Alt+R (the default of `chart_reset`): silent in a text field, behind a dialog and on auto-repeat, and never with Shift. */
export function resolveChartKey(ev: ChartKeyEvent, ctx: { overlayOpen: boolean }): ChartKey | null {
  const hit = resolveKey(ev, { enabled: false, overlayOpen: ctx.overlayOpen, coin: "", stale: false, sizeUsd: 0, hasPosition: false });
  return hit && "id" in hit && hit.id === "chart_reset" && !("blocked" in hit) ? "reset" : null;
}
