// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Pop-out windows: one panel of the desk alone in a window of its own, the same page with a query
// (`/?pop=chart&coin=BTC&interval=1m`). This is the address, the window's name and size, and the
// opening of the window. No DOM and no React in here (the window is handed in), so it is tested on
// its own (tests/popout.test.mjs).

import { INTERVALS } from "./chart.ts";
import type { CandleInterval } from "./types";
import { isPanelKind, panelName, type PanelKind } from "./workspaceTree.ts";

/** `panel` is any panel of the workspace that has no window of its own above (`kind` says which). */
export type PopPanel = "chart" | "dom" | "positions" | "orders" | "log" | "analytics" | "alerts" | "panel";

export const POP_PANELS: readonly PopPanel[] = ["chart", "dom", "positions", "orders", "log", "analytics", "alerts", "panel"];

export interface PopRequest {
  panel: PopPanel;
  /** chart and DOM: the market */
  coin?: string;
  /** chart: the timeframe */
  interval?: CandleInterval;
  /** a panel of the workspace, or a panel of BOTS: its kind */
  kind?: PopKind;
}

/**
 * The panels of BOTS (v1.3.1): the list of bots, the card of one bot, Activity. They are not panels of the workspace (BOTS is a page of its
 * own), and they open through the same `panel` request, so every rule of a window holds for them: one window a panel, the desk's guard, the
 * place and the size remembered under the window's name. What is drawn in the window is the Bots part's (components/bots/BotsPop.tsx).
 */
export const BOTS_POP_KINDS = ["bots-list", "bots-card", "bots-log"] as const;
export type BotsPopKind = (typeof BOTS_POP_KINDS)[number];
export const isBotsPopKind = (kind: unknown): kind is BotsPopKind => BOTS_POP_KINDS.includes(kind as BotsPopKind);
/** The names are the ones the BOTS page gives its panels (src/botsPanels.ts): one name in the menu, the head and the window. */
export const BOTS_POP_TITLES: Record<BotsPopKind, string> = { "bots-list": "Bots", "bots-card": "Bot card", "bots-log": "Activity" };

export type PopKind = PanelKind | BotsPopKind;

/** The kinds of panel that open in a window through the generic `panel` request: the ones the windows above do not already stand for. */
export const POP_KINDS: readonly PopKind[] = ["order", "xray", "footprint", "derivs", "pulse", "rules", "script", "radar", "pairs", "guard", "markets", ...BOTS_POP_KINDS];

/** The windows where a person sends or cancels orders: each carries CANCEL ALL and FLATTEN ALL in its header (v1.2.3). A window that only reads carries none. */
const TRADING_PANELS: readonly PopPanel[] = ["chart", "dom", "positions", "orders"];
// `bots-list` and `bots-card` stop a bot, stop them all and move one to LIVE: that cancels orders and closes positions, so the pair is at hand there too.
// `bots-log` (Activity) only reads.
const TRADING_KINDS: readonly PopKind[] = ["order", "pairs", "script", "bots-list", "bots-card"];

/** Whether this window is one where orders are sent or cancelled (Order Entry, Positions, Open orders, the DOM ladder, the chart, Pairs / Spread, the Script strategies, the list of bots and the card of a bot). */
export function popTrades(request: PopRequest): boolean {
  return request.panel === "panel" ? request.kind !== undefined && TRADING_KINDS.includes(request.kind) : TRADING_PANELS.includes(request.panel);
}

/** What the panel is called in the window's header and title. */
export const POP_TITLES: Record<PopPanel, string> = {
  chart: "Chart",
  dom: "Order book",
  positions: "Positions",
  orders: "Open orders",
  log: "Execution log",
  analytics: "Analytics",
  alerts: "Price alerts",
  panel: "Panel",
};

export const SANDBOX_POP_TITLE = "Pop-out windows need the desk (kerf.exe)";

const SIZES: Record<PopPanel, [number, number]> = {
  chart: [960, 620],
  dom: [380, 720],
  positions: [1100, 420],
  orders: [960, 360],
  log: [1180, 420],
  analytics: [1120, 640],
  alerts: [960, 420],
  panel: [900, 640],
};

const MAX_COIN_CHARS = 40;

/** The request an address holds, or null when it is not a pop-out (or names a panel that does not exist). */
export function parsePop(search: string): PopRequest | null {
  const params = new URLSearchParams(search);
  const panel = params.get("pop");
  if (!panel || !POP_PANELS.includes(panel as PopPanel)) return null;
  const request: PopRequest = { panel: panel as PopPanel };
  const coin = params.get("coin");
  if ((panel === "chart" || panel === "dom") && coin && coin.length <= MAX_COIN_CHARS) request.coin = coin;
  const interval = params.get("interval");
  if (panel === "chart" && interval && INTERVALS.includes(interval as CandleInterval)) request.interval = interval as CandleInterval;
  if (panel === "panel") {
    const kind = params.get("kind");
    // a panel window that names no panel of the workspace it can show is not a pop-out
    if (!(isPanelKind(kind) || isBotsPopKind(kind)) || !POP_KINDS.includes(kind)) return null;
    request.kind = kind;
  }
  return request;
}

/** What a request is called in the window's header and the tab: the panel's own name for a panel of the workspace. */
export function popName(request: PopRequest, desk: { labs?: boolean; modes?: boolean } = {}): string {
  if (request.panel !== "panel" || !request.kind) return POP_TITLES[request.panel];
  return isBotsPopKind(request.kind) ? BOTS_POP_TITLES[request.kind] : panelName(request.kind, desk.labs ?? true, desk.modes ?? false);
}

/** The address of a pop-out, on the page's own path. */
export function popUrl(request: PopRequest, path = "/"): string {
  const params = new URLSearchParams({ pop: request.panel });
  if (request.coin) params.set("coin", request.coin);
  if (request.interval) params.set("interval", request.interval);
  if (request.panel === "panel" && request.kind) params.set("kind", request.kind);
  return `${path}?${params.toString()}`;
}

/** One name for one panel of one market: opening it again brings the window forward instead of making another. */
export function popWindowName(request: PopRequest): string {
  return `kerf-pop-${request.panel}${request.kind ? `-${request.kind}` : ""}${request.coin ? `-${request.coin}` : ""}`;
}

export function popFeatures(request: PopRequest): string {
  const [width, height] = SIZES[request.panel];
  return `popup=yes,width=${width},height=${height}`;
}

export interface PopHost {
  /** `window.open` */
  open(url: string, name: string, features: string): unknown;
  /** the path of this page */
  path: string;
  /** the desk shows itself in its own window: it opens a pop-out as a window of its own and gives the page nothing back */
  native: boolean;
}

/**
 * Opens a pop-out. A browser that gives no window back has blocked it; the desk's own window gives
 * none back either, and opens the window all the same.
 */
export function openPopout(request: PopRequest, host: PopHost): { ok: true } | { ok: false; error: string } {
  const opened = host.open(popUrl(request, host.path), popWindowName(request), popFeatures(request));
  if (opened || host.native) return { ok: true };
  return { ok: false, error: `The browser blocked the ${popName(request).toLowerCase()} window. Allow pop-ups for this address and try again.` };
}

/** The title of a pop-out's tab: the market and its price when it has a market, else the panel. */
export function popTitle(request: PopRequest, name: string, price: string, interval?: CandleInterval, desk: { labs?: boolean; modes?: boolean } = {}): string {
  if (request.panel === "chart") return `${name}${price ? ` ${price}` : ""} · ${interval ?? request.interval ?? "1m"} | KERF`;
  if (request.panel === "dom") return `${name}${price ? ` ${price}` : ""} · Order book | KERF`;
  return `${popName(request, desk)} | KERF`;
}

/**
 * The market a chart pop-out shows. `shown` is the one it has, `selected` the market selected on
 * the desk, `seen` the selection the window last acted on while it followed the desk: `undefined`
 * until its first look, `null` while it was pinned. A window opened on a market of its own address
 * keeps it until the desk's selection moves; one opened without a market takes the desk's. A
 * pinned window never moves, and one that is set to follow again takes the desk's market at once.
 */
export function popChartCoin(shown: string, selected: string, seen: string | null | undefined, follow: boolean): string {
  if (!selected) return shown;
  if (!shown) return selected;
  if (!follow || seen === undefined) return shown;
  return seen === selected ? shown : selected;
}

/** What a panel of the workspace is when it is popped out. `null` with a reason when it cannot be now (a chart with no market selected). */
export interface PanelPopContext {
  coin: string;
  interval: CandleInterval;
  /** the bottom panel's tab: the positions panel opens the window of the tab it shows, when that tab has one */
  bottomTab: string;
  /** a further chart (2 to 4): the market and timeframe of that chart */
  cell?: { coin: string; interval: CandleInterval };
}

const BOTTOM_WINDOWS: readonly string[] = ["positions", "orders", "log", "alerts"];

export function panelRequest(kind: PanelKind, context: PanelPopContext): { request: PopRequest } | { why: string } {
  if (kind === "chart") {
    const own = context.cell ?? { coin: context.coin, interval: context.interval };
    return own.coin ? { request: { panel: "chart", coin: own.coin, interval: own.interval } } : { why: "no market selected" };
  }
  if (kind === "dom") return context.coin ? { request: { panel: "dom", coin: context.coin } } : { why: "no market selected" };
  if (kind === "analytics") return { request: { panel: "analytics" } };
  if (kind === "positions") return { request: { panel: (BOTTOM_WINDOWS.includes(context.bottomTab) ? context.bottomTab : "positions") as PopPanel } };
  return POP_KINDS.includes(kind) ? { request: { panel: "panel", kind } } : { why: "this panel has no window of its own" };
}
