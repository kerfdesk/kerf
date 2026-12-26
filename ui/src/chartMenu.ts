// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The right-click menu of the candle chart: what can be done at a price and why a choice is
// unavailable. The order rules are the book's own (a click at a bid or lower buys, at an ask or
// higher sells; 1-click is post-only, blocked on stale data and under the $10 minimum). No DOM and
// no React in here, so it is tested on its own (tests/chart-menu.test.mjs).

import { clickSide } from "./dom.ts";
import { alertOffers } from "./drawingAlerts.ts";
import { drawingName, type Drawing, type DrawingKind } from "./drawings.ts";
import { fmtSizeUsd } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";

export type MenuAction = "buy" | "sell" | "breakout" | "alert" | "alert-remove" | "line-alert" | "drawing-remove" | "drawing-alert-cross" | "drawing-alert-enter" | "drawing-alert-exit" | "drawing-alert-levels" | "drawing-alerts-clear" | "crosshair" | "magnet" | "tips";

export interface MenuItem {
  action: MenuAction;
  label: string;
  /** a line under the label: where the order goes */
  detail: string | null;
  enabled: boolean;
  /** why a disabled item is, in the words of the book */
  why: string | null;
}

export interface MenuInput {
  /** the price under the pointer, on the market's tick grid */
  px: number;
  /** that price as the chart writes it */
  pxText: string;
  /** the price of the moment */
  last: number;
  bestBid: number | null;
  bestAsk: number | null;
  /** 1-click is unlocked: a limit goes out post-only at once, sized `quickUsd` */
  oneClick: boolean;
  quickUsd: number;
  /** why the market's data cannot be trusted now; 1-click is blocked meanwhile */
  stale?: string;
  /**
   * a drawing under the pointer; a horizontal line carries its price and text. `extend` is how far
   * a line goes on, `linked` how many alerts of the desk it set, `alertsOff` why no alert can be set from this chart
   */
  drawing?: { id: string; kind: DrawingKind; px: number; pxText: string; extend?: Drawing["extend"]; linked?: number; alertsOff?: string | null } | null;
  /** a waiting or fired alert line under the pointer */
  alert?: { id: number } | null;
  /** the chart's own choices (absent: the menu has no rows for them, as in a replay): the crosshair and the magnet are on */
  nav?: { crosshair: boolean; magnet: boolean };
}

const SMART_MAKER = "opens the Smart Maker form with this price";

function limitItem(input: MenuInput, side: "buy" | "sell"): MenuItem {
  const buy = side === "buy";
  const label = `${buy ? "Buy" : "Sell"} limit at ${input.pxText}`;
  if (!input.oneClick) return { action: side, label, detail: SMART_MAKER, enabled: input.px > 0, why: input.px > 0 ? null : "the price must be above zero" };
  const detail = `1-click: post-only, ${fmtSizeUsd(input.quickUsd)}`;
  const item = (why: string | null): MenuItem => ({ action: side, label, detail, enabled: why === null, why });
  if (input.stale) return item(`stale data - 1-click blocked (${input.stale})`);
  if (!(input.quickUsd > 0)) return item("1-click size: enter a size");
  if (input.quickUsd < MIN_ORDER_USD) return item(`1-click size: min $${MIN_ORDER_USD} (Hyperliquid minimum is $${MIN_ORDER_USD})`);
  const at = clickSide(input.px, input.bestBid, input.bestAsk);
  if (at === null) return item("this price is the middle of the spread (or the book is empty): choose a price above it to sell or below it to buy");
  if (at !== side) return item(buy ? "1-click sells at this price: a buy goes at or below the best bid, or in the lower half of the spread" : "1-click buys at this price: a sell goes at or above the best ask, or in the upper half of the spread");
  return item(null);
}

/** The side of a breakout entry at a level: up through it buys, down through it sells. Null at the price itself. */
export function breakoutSide(px: number, last: number): "buy" | "sell" | null {
  if (!(px > 0) || !(last > 0) || Math.abs(px - last) <= last * 1e-9) return null;
  return px > last ? "buy" : "sell";
}

/** The items of the menu at a price, in the order they are shown. */
export function menuItems(input: MenuInput): MenuItem[] {
  const items: MenuItem[] = [];
  if (input.drawing) {
    items.push({ action: "drawing-remove", label: `Delete ${drawingName(input.drawing.kind)}`, detail: null, enabled: true, why: null });
    const off = input.drawing.alertsOff ?? null;
    if (input.drawing.kind === "hline") {
      const there = Math.abs(input.drawing.px - input.last) <= input.last * 1e-9;
      items.push({ action: "line-alert", label: `Alert on this line at ${input.drawing.pxText}`, detail: "a price alert at the line's price", enabled: !there && off === null, why: off ?? (there ? "the price is at this level now" : null) });
    } else {
      for (const offer of alertOffers(input.drawing.kind, input.drawing.extend)) {
        items.push({ action: `drawing-alert-${offer.action}`, label: offer.label, detail: offer.detail, enabled: off === null, why: off });
      }
    }
    if ((input.drawing.linked ?? 0) > 0) items.push({ action: "drawing-alerts-clear", label: "Remove this drawing's alerts", detail: null, enabled: true, why: null });
  }
  if (input.alert) items.push({ action: "alert-remove", label: "Remove this alert", detail: null, enabled: true, why: null });
  items.push(limitItem(input, "buy"), limitItem(input, "sell"));
  const side = breakoutSide(input.px, input.last);
  items.push({
    action: "breakout",
    label: side === "sell" ? `Breakout entry: sell below ${input.pxText}` : `Breakout entry: buy above ${input.pxText}`,
    detail: "opens the breakout entry form with this level",
    enabled: side !== null,
    why: side === null ? "this level is the price now: choose one above it (a buy) or below it (a sell)" : null,
  });
  const there = !(input.last > 0) ? false : Math.abs(input.px - input.last) <= input.last * 1e-9;
  items.push({ action: "alert", label: `Alert at ${input.pxText}`, detail: "raises an alert when the price gets there", enabled: input.px > 0 && !there, why: there ? "the price is at this level now" : input.px > 0 ? null : "the price must be above zero" });
  if (input.nav) {
    items.push({ action: "crosshair", label: `Crosshair: ${input.nav.crosshair ? "on" : "off"}`, detail: input.nav.crosshair ? "click to hide it" : "click to show it", enabled: true, why: null });
    items.push({ action: "magnet", label: `Magnet: ${input.nav.magnet ? "on" : "off"}`, detail: "snaps the crosshair and new drawings to the candle's open, high, low and close", enabled: true, why: null });
    items.push({ action: "tips", label: "Show chart tips", detail: "the four gestures that move the chart and place an order", enabled: true, why: null });
  }
  return items;
}

/**
 * The menu in a pop-out window. The order forms (the Smart Maker's entry price, the breakout entry)
 * are on the desk page, so a limit that would open one and the breakout entry are unavailable here;
 * a 1-click limit goes out from any window.
 */
export function popoutItems(items: MenuItem[], oneClick: boolean): MenuItem[] {
  return items.map((item): MenuItem => {
    if (item.action === "breakout") return { ...item, enabled: false, why: "the breakout entry form is on the desk page" };
    if ((item.action === "buy" || item.action === "sell") && !oneClick) return { ...item, enabled: false, why: "the order forms are on the desk page: unlock 1-click to place an order from this window" };
    return item;
  });
}
