// The "wow" start of the public demo (kerfdesk.app/demo): the chart opens already showing what the desk can do - the simulated
// Binance and Coinbase quotes are on, so the Lead-Lag Ghost Line moves against Hyperliquid's price with a basis that changes;
// Walls and Whale Bubbles are on (the sandbox's X-Ray prints a large print now and then, and its book grows walls); and a Live
// R:R box sits on the chart with its numbers (the chart is on its candles, and the Perp Pulse card under it is folded: more room for the chart). It is the DEMO's default only: the real desk's overlays stay off, and the sandbox
// the tests open has its plain defaults. The page knows it is the public demo by its address: the website serves it at /demo, the
// tests serve it at the root; `?wow=1` asks for the wow start anywhere (the tests do) and `?wow=0` refuses it on /demo. Nothing is
// overwritten: a visitor's own choices, kept in the browser from an earlier visit, win over the preset. No DOM and no React in
// here, so it is tested on its own (tests/demo-wow.test.mjs).

import { DEFAULT_OVERLAYS, formatOverlays } from "../chartOverlays.ts";
import { drawingsKey, formatDrawings, type Drawing, type KeyValueStorage } from "../drawings.ts";
import { DEFAULT_RISK, newBox } from "../riskBox.ts";

/** The public demo's address: the website serves the sandbox at /demo (and /demo/), nothing else does. */
export function isPublicDemo(pathname: string): boolean {
  return pathname === "/demo" || pathname === "/demo/" || pathname === "/demo.html";
}

/** Whether this visit starts in the wow mode: `?wow=1` asks for it, `?wow=0` refuses it, otherwise it is the public demo's default. */
export function wowWanted(search: string, pathname: string): boolean {
  const asked = new URLSearchParams(search).get("wow");
  if (asked === "1") return true;
  if (asked === "0") return false;
  return isPublicDemo(pathname);
}

/**
 * Whether this visit starts with the preset `Simulated account` bound (a made-up address, nothing is signed): `?account=1` asks for it,
 * `?account=0` refuses it, otherwise it is the public demo's default, so a visitor can walk all of Setup (the VIP Fee Tier card, the
 * agent step, the Go Live step) with no wallet. The sandbox the tests open starts with no account, as before.
 */
export function presetAccountWanted(search: string, pathname: string): boolean {
  const asked = new URLSearchParams(search).get("account");
  if (asked === "1") return true;
  if (asked === "0") return false;
  return isPublicDemo(pathname);
}

/** The overlay buttons the wow start has on: Walls, Ghost and Whales (My Fills has no fills yet, Whale Liq and Levels ask for more of the page). */
export function wowOverlayText(): string {
  return formatOverlays({
    ...DEFAULT_OVERLAYS,
    walls: { ...DEFAULT_OVERLAYS.walls, on: true, median: 5 },
    ghost: { on: true, venue: "auto" },
    bubbles: { on: true, minUsd: 50_000 },
  });
}

/** The settings the wow start writes, each only where the browser has nothing of its own: the key and the value. */
export function wowSettings(): readonly (readonly [string, string])[] {
  return [
    // the sandbox's read-only reference feeds (src/demo/chartLive.ts): Binance's and Coinbase's price, a few bps off Hyperliquid's
    ["kerf.demo.feeds", "on"],
    ["kerf.chart.overlays", wowOverlayText()],
    // the main chart opens on the candles, where the overlays are (the real desk opens on the pulse chart)
    ["kerf.pulseChart", "candles"],
    // and the Perp Pulse card under it is folded to its title row (one click opens it)
    ["kerf.perpPulse", "folded"],
  ];
}

const present = (storage: KeyValueStorage, key: string): boolean => {
  try {
    const value = storage.getItem(key);
    return value !== null && value !== "";
  } catch {
    return false;
  }
};

/** Writes the wow start's settings where the browser has none; returns the keys it wrote. Never throws. */
export function applyWowSettings(storage: KeyValueStorage): string[] {
  const wrote: string[] = [];
  for (const [key, value] of wowSettings()) {
    if (present(storage, key)) continue;
    try {
      storage.setItem(key, value);
      wrote.push(key);
    } catch {
      // kept for this page only: the preset is a nicety
    }
  }
  return wrote;
}

/** The id of the preset box: a visitor's own drawings never share it. */
export const WOW_BOX_ID = "wow-rr";

/**
 * The Live R:R box of the wow start: a long from the mark, a stop one percent below and a target two R above, ten minutes back
 * to a few minutes ahead of the clock, sized by the default risk. `snap` puts a price on the market's grid.
 */
export function wowBox(mark: number, now: number, barMs: number, snap: (px: number) => number): Drawing | null {
  if (!(mark > 0) || !(barMs > 0) || !Number.isFinite(now)) return null;
  const start = Math.floor((now - 10 * barMs) / barMs) * barMs;
  const box = newBox("long", { t: start, px: snap(mark) }, barMs, snap, DEFAULT_RISK);
  // ten bars of the past and three ahead of the newest candle: it ends where the chart's right margin does
  return { id: WOW_BOX_ID, kind: "long", a: box.a, b: { ...box.b, t: start + 13 * barMs }, rr: box.rr };
}

/** The browser holds drawings of the visitor's own for this market (the preset box of an earlier visit does not count: it is renewed, its time would be off the chart). */
function hasOwnDrawings(storage: KeyValueStorage, coin: string): boolean {
  try {
    const text = storage.getItem(drawingsKey(coin));
    if (text === null || text === "") return false;
    const list: unknown = JSON.parse(text);
    return !(Array.isArray(list) && list.every((item) => (item as { id?: unknown } | null)?.id === WOW_BOX_ID));
  } catch {
    // something that does not read is the visitor's, or nobody's: it is left alone
    return true;
  }
}

/** What the wow start needs to know of the desk that just started. */
export interface WowDesk {
  state(): unknown;
}

/**
 * Puts the preset box on the chart of the market the desk starts on, unless the browser already holds drawings for it. The
 * market and its mark are read from the desk's own state.
 */
export function applyWowBox(desk: WowDesk, now: number, storage: KeyValueStorage): boolean {
  const selected = (desk.state() as { selected?: { coin?: unknown; ctx?: { mark?: unknown } } } | null)?.selected;
  const coin = typeof selected?.coin === "string" ? selected.coin : "";
  const mark = Number(selected?.ctx?.mark);
  if (!coin || !(mark > 0) || hasOwnDrawings(storage, coin)) return false;
  const box = wowBox(mark, now, 60_000, (px) => Number(px.toPrecision(5)));
  if (!box) return false;
  try {
    storage.setItem(drawingsKey(coin), formatDrawings([box]));
    return true;
  } catch {
    return false;
  }
}
