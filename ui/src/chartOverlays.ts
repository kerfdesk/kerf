// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart's overlay buttons keep: which of the order flow overlays (Walls, Whale Liq, Ghost, Whale Bubbles,
// My Fills) and the key levels are on, and the threshold each one asks. Everything is off until the user turns it on,
// so a fresh profile draws nothing new. The choice is one small JSON text kept in this browser (`kerf.chart.overlays`),
// read leniently: a value of the wrong kind is the default, never an error. No DOM and no React in here, so it is
// tested on its own (tests/chart-overlays.test.mjs); the store around it is src/chartOverlayStore.ts.

export type OverlayId = "walls" | "liq" | "ghost" | "bubbles" | "fills" | "levels" | "top";

export const OVERLAY_IDS: readonly OverlayId[] = ["walls", "liq", "ghost", "bubbles", "fills", "levels", "top"];

/** How a wall is told from an ordinary level: a dollar size, or a multiple of the median level of the book. */
export type WallMode = "usd" | "median";

export type GhostVenue = "auto" | "binance" | "coinbase";

export interface OverlaySettings {
  v: 1;
  walls: { on: boolean; mode: WallMode; usd: number; median: number };
  liq: { on: boolean; minUsd: number; count: number };
  ghost: { on: boolean; venue: GhostVenue };
  bubbles: { on: boolean; minUsd: number };
  fills: { on: boolean };
  levels: { on: boolean };
  /** the entries and liquidation prices of Top traders (opt-in, X-Ray) on this market */
  top: { on: boolean };
}

/** The bounds each threshold is held to, so a typo cannot make the chart draw nothing or everything. */
export const LIMITS = {
  wallUsd: { min: 1_000, max: 1_000_000_000 },
  wallMedian: { min: 2, max: 200 },
  liqUsd: { min: 1_000, max: 1_000_000_000 },
  liqCount: { min: 1, max: 12 },
  bubbleUsd: { min: 1_000, max: 1_000_000_000 },
} as const;

export const DEFAULT_OVERLAYS: OverlaySettings = {
  v: 1,
  walls: { on: false, mode: "median", usd: 250_000, median: 8 },
  liq: { on: false, minUsd: 250_000, count: 6 },
  ghost: { on: false, venue: "auto" },
  bubbles: { on: false, minUsd: 100_000 },
  fills: { on: false },
  levels: { on: false },
  top: { on: false },
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function amount(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

/** The settings as stored; whatever is missing or of the wrong kind is the default. */
export function parseOverlays(text: string | null | undefined): OverlaySettings {
  const d = DEFAULT_OVERLAYS;
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    raw = null;
  }
  if (!isObject(raw) || raw.v !== 1) return structuredCloneOverlays(d);
  const part = (name: OverlayId): Record<string, unknown> => (isObject(raw[name]) ? (raw[name] as Record<string, unknown>) : {});
  const walls = part("walls");
  const liq = part("liq");
  const ghost = part("ghost");
  const bubbles = part("bubbles");
  return {
    v: 1,
    walls: {
      on: flag(walls.on, d.walls.on),
      mode: walls.mode === "usd" || walls.mode === "median" ? walls.mode : d.walls.mode,
      usd: amount(walls.usd, d.walls.usd, LIMITS.wallUsd.min, LIMITS.wallUsd.max),
      median: amount(walls.median, d.walls.median, LIMITS.wallMedian.min, LIMITS.wallMedian.max),
    },
    liq: {
      on: flag(liq.on, d.liq.on),
      minUsd: amount(liq.minUsd, d.liq.minUsd, LIMITS.liqUsd.min, LIMITS.liqUsd.max),
      count: Math.round(amount(liq.count, d.liq.count, LIMITS.liqCount.min, LIMITS.liqCount.max)),
    },
    ghost: { on: flag(ghost.on, d.ghost.on), venue: ghost.venue === "binance" || ghost.venue === "coinbase" || ghost.venue === "auto" ? ghost.venue : d.ghost.venue },
    bubbles: { on: flag(bubbles.on, d.bubbles.on), minUsd: amount(bubbles.minUsd, d.bubbles.minUsd, LIMITS.bubbleUsd.min, LIMITS.bubbleUsd.max) },
    fills: { on: flag(part("fills").on, d.fills.on) },
    levels: { on: flag(part("levels").on, d.levels.on) },
    top: { on: flag(part("top").on, d.top.on) },
  };
}

function structuredCloneOverlays(settings: OverlaySettings): OverlaySettings {
  return JSON.parse(JSON.stringify(settings)) as OverlaySettings;
}

export function formatOverlays(settings: OverlaySettings): string {
  return JSON.stringify(settings);
}

/** The settings with one overlay's part changed (the other parts as they were). */
export function withOverlay<K extends OverlayId>(settings: OverlaySettings, id: K, patch: Partial<OverlaySettings[K]>): OverlaySettings {
  return parseOverlays(JSON.stringify({ ...settings, [id]: { ...settings[id], ...patch } }));
}

/** An overlay switched on or off. */
export function toggled(settings: OverlaySettings, id: OverlayId, on?: boolean): OverlaySettings {
  return withOverlay(settings, id, { on: on ?? !settings[id].on } as Partial<OverlaySettings[typeof id]>);
}

/** The overlays that are on, in the order of the toolbar. */
export function onOverlays(settings: OverlaySettings): OverlayId[] {
  return OVERLAY_IDS.filter((id) => settings[id].on);
}

/** The words of the toolbar: the name each overlay goes by, and what it draws. */
export const OVERLAY_INFO: Record<OverlayId, { label: string; title: string }> = {
  walls: { label: "Walls", title: "Liquidity Heatmap / Walls: the large resting limit orders of the live order book as heat bands over the candles; a wall that stays leaves its band behind while this chart is open. Needs the book of this market" },
  liq: { label: "Whale Liq", title: "Whale Liquidations: the estimated liquidation prices of the large accounts X-Ray reads on this market, as tags on the price scale, nearest first" },
  ghost: { label: "Ghost", title: "Lead-Lag Ghost Line: a thin dashed line of Binance's or Coinbase's price over the candles, with the gap to Hyperliquid in bps. Read-only market feeds, opt-in" },
  bubbles: { label: "Whales", title: "Whale Bubbles: a circle for each large market hit X-Ray saw on this market; click a circle with a known wallet to open its dossier" },
  fills: { label: "Fills", title: "My Fills: your own fills as arrows at the time and price they were made, with their +5s / +30s markout" },
  levels: { label: "Levels", title: "Auto Key Levels (L): the previous UTC day's high and low, the Asia / London / New York ranges and the point of control and value area of the visible range" },
  top: { label: "Top", title: "Top traders: the entry price (a line) and the liquidation price (a dashed line) of the best traders of Hyperliquid's leaderboard on this market, with their rank and name. Off until you switch Top traders on: it reads one more public file, and asks first" },
};

/**
 * A dollar figure as a person types it: `250000`, `250k`, `1.5m`, `$2,000,000`, `3b`. Null when it is not a positive number.
 * With `plain` a figure is a count or a multiple and takes no suffix.
 */
export function parseAmount(text: string, plain = false): number | null {
  const clean = text.trim().toLowerCase().replace(/[$,\s]/g, "");
  const match = plain ? /^(\d+(?:\.\d+)?|\.\d+)$/.exec(clean) : /^(\d+(?:\.\d+)?|\.\d+)([kmb])?$/.exec(clean);
  if (!match) return null;
  const scale = match[2] === "k" ? 1e3 : match[2] === "m" ? 1e6 : match[2] === "b" ? 1e9 : 1;
  const value = Number(match[1]) * scale;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** A dollar figure written the short way: 250000 is 250k, 1500000 is 1.5m. */
export function amountText(value: number): string {
  const short = (n: number, suffix: string) => `${Number(n.toFixed(2))}${suffix}`;
  if (value >= 1e9) return short(value / 1e9, "b");
  if (value >= 1e6) return short(value / 1e6, "m");
  if (value >= 1e3) return short(value / 1e3, "k");
  return String(Math.round(value));
}
