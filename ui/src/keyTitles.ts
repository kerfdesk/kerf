// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The words of a few tooltips and labels that name a hotkey, written from the bindings in force: a key the user
// moved in Setup is the one they read, and an action with no key says so instead of naming the old one. No DOM
// and no React in here (tests/key-titles.test.mjs).

import { INTERVALS } from "./chart.ts";
import { keyHint, keyOf, type Bindings } from "./hotkeyCatalog.ts";
import type { CandleInterval } from "./types";

const INTERVAL_NAMES: Record<CandleInterval, string> = { "1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "30m": "30-minute", "1h": "1-hour", "4h": "4-hour", "1d": "1-day" };

/** The buttons of a timeframe switch: the width, its name as the tooltip, and the key that shows it on the main chart when `bindings` are given. */
export function intervalOptions(bindings?: Bindings): { value: CandleInterval; label: string; title: string }[] {
  return INTERVALS.map((value, i) => ({ value, label: value, title: `${INTERVAL_NAMES[value]} candles${bindings ? keyHint(bindings, `tf_${i + 1}`) : ""}` }));
}

/** "Layouts" button: what it opens, and the key that does the same ("" for none). */
export function layoutsButtonTitle(bindings: Bindings): string {
  return `Layouts: save the page as it is, apply a saved or built-in layout, manage them${keyHint(bindings, "layouts_menu")}`;
}

/** The palette's button in a pop-out window and the header. */
export function paletteButtonTitle(bindings: Bindings, text = "Search markets and run commands"): string {
  return `${text}${keyHint(bindings, "palette")}`;
}

/** The palette's key as a button's label ("Ctrl K"); "Search" when the palette has no key. */
export function paletteButtonLabel(bindings: Bindings): string {
  const key = keyOf(bindings, "palette");
  return key ? key.replace(/\+(?=.)/g, " ") : "Search";
}

/** The note of a pop-out's header: what the Smart Maker keys of the window send, named by the keys they are on now. */
export function popFormTitle(bindings: Bindings): string {
  const keys = [keyOf(bindings, "buy_maker"), keyOf(bindings, "sell_maker")].filter((key) => key !== "");
  const form = "Smart Maker with the desk page's order entry, while it is on this window's market";
  if (keys.length === 0) return `The Smart Maker buy and sell actions have no key now (Setup, Hotkeys); a key bound to them would start ${form}`;
  return `${keys.join(" / ")} in this window ${keys.length === 1 ? "starts" : "start"} ${form}`;
}
