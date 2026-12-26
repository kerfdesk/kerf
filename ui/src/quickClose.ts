// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the position's "muscle memory" buttons (BE, 25%, 50%, Flip: the cluster on the chart's position line and the
// same words on the positions table) need that is not a component: the way the quick 25% and 50% close goes (a
// reduce-only Chase Exit by default, a market reduce-only IOC when the trader chose so), the requests they send, the
// words of their tooltips, and the preview of the breakeven stop the BE tooltip shows. No DOM and no React in here, so
// it is tested on its own (tests/quick-close.test.mjs).

import { chaseExitBody, closeBody } from "./closing.ts";
import { createPref } from "./prefs.ts";

/** How a quick close goes: `chase` is a reduce-only Smart Maker that follows the touch (never at market), `market` a reduce-only IOC. */
export type QuickWay = "chase" | "market";

/** The shares of the quick buttons; the whole position and 75% have their buttons in the table's share row already. */
export const QUICK_FRACTIONS: readonly number[] = [0.25, 0.5];

/**
 * The way the quick 25% and 50% close, kept with the browser's settings. Chase is the default: it saves the taker fee
 * and never crosses the spread; a trader who wants the position smaller NOW switches it to Market.
 */
export const quickClosePref = createPref<QuickWay>("kerf.quickClose", "chase", (value): value is QuickWay => value === "chase" || value === "market");

/** The route and body a quick close of `fraction` of `coin` goes out with. */
export function quickCloseRequest(way: QuickWay, coin: string, fraction: number): { path: string; body: Record<string, unknown> } {
  return way === "chase" ? { path: "/api/positions/chase-exit", body: chaseExitBody(coin, fraction) } : { path: "/api/positions/close", body: closeBody(coin, fraction) };
}

/** Why a quick close cannot go the chosen way on this market, or null: a Chase Exit closes a perp position. */
export function quickCloseProblem(way: QuickWay, spot: boolean): string | null {
  return way === "chase" && spot ? "Chase Exit closes a perp position: switch the quick close to Market to close this spot position" : null;
}

/** The whole percent of a fraction (0.25 is 25). */
export const percentOf = (fraction: number): number => Math.round(fraction * 100);

/** The tooltip of a quick close button. */
export function quickCloseTitle(way: QuickWay, fraction: number, oneClick: boolean): string {
  const percent = percentOf(fraction);
  const how = oneClick ? "1-click is unlocked: it goes at once." : "It asks first.";
  return way === "chase"
    ? `Close ${percent}% passively: a reduce-only Smart Maker that follows the best price and never goes to market. ${how} The setting in the More popover of a position's row (Positions tab) makes it a market close.`
    : `Close ${percent}% at market: a reduce-only IOC. ${how} The setting in the More popover of a position's row (Positions tab) makes it a passive Chase Exit.`;
}

/** The toast of a quick close sent by its key or its palette row: "NVDA: quick close 25% as a Chase Exit (passive, reduce-only) · 12:00:01". */
export function quickCloseNotice(name: string, fraction: number, way: QuickWay, at: string): string {
  return `${name}: quick close ${percentOf(fraction)}% ${way === "chase" ? "as a Chase Exit (passive, reduce-only, never at market)" : "at market (reduce-only IOC)"} · ${at}`;
}

/** The tooltip of the switch that chooses the way. */
export function quickWayTitle(way: QuickWay): string {
  return way === "chase"
    ? "The quick 25% and 50% buttons (on the chart's position line and their hotkeys) close with a passive Chase Exit: no taker fee, no promise of a fill. Click to make them market closes."
    : "The quick 25% and 50% buttons close at market, as a reduce-only IOC. Click to make them passive Chase Exits.";
}

/** The label of the switch: "25/50 Chase" or "25/50 Mkt". */
export function quickWayLabel(way: QuickWay): string {
  return way === "chase" ? "25/50 Chase" : "25/50 Mkt";
}

// ---- the preview of the breakeven stop (GET /api/positions/breakeven?coin=) ----

/** What the core says the BE button would do, from the route that sends nothing. */
export interface BreakevenPreview {
  coin: string;
  entry_px: number;
  stop_px: number;
  buffer_bps: number;
  round_trip_bps: number | null;
  fee_tier: string | null;
  ok: boolean;
  problem: string | null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The preview as the core answers it, or null when the answer is not one (an older core has no such route). */
export function parsePreview(raw: unknown): BreakevenPreview | null {
  if (typeof raw !== "object" || raw === null) return null;
  const answer = raw as Record<string, unknown>;
  if (typeof answer.coin !== "string" || !finite(answer.stop_px) || !finite(answer.entry_px)) return null;
  return {
    coin: answer.coin,
    entry_px: answer.entry_px,
    stop_px: answer.stop_px,
    buffer_bps: finite(answer.buffer_bps) ? answer.buffer_bps : 0,
    round_trip_bps: finite(answer.round_trip_bps) ? answer.round_trip_bps : null,
    fee_tier: typeof answer.fee_tier === "string" && answer.fee_tier !== "" ? answer.fee_tier : null,
    ok: answer.ok !== false,
    problem: typeof answer.problem === "string" && answer.problem !== "" ? answer.problem : null,
  };
}

/** One decimal for a bps figure, written as the page writes it. */
const bps = (value: number): string => `${(Math.round(value * 10) / 10).toFixed(1)} bps`;

/**
 * The line the BE tooltip adds from the preview: where the stop goes and what the round trip costs. `px` writes a price as the
 * market does. A preview that says it cannot go (`ok: false`) gives its problem instead.
 */
export function previewLine(preview: BreakevenPreview, px: (value: number) => string): string {
  if (!preview.ok) return `BE is not possible now: ${preview.problem ?? "KERF refused the preview"}`;
  const cost = preview.round_trip_bps != null ? `round trip ${bps(preview.round_trip_bps)}${preview.fee_tier ? ` at ${preview.fee_tier}` : ""}` : `${bps(preview.buffer_bps)} beyond the entry`;
  return `stop to ${px(preview.stop_px)} (entry ${px(preview.entry_px)}, ${cost})`;
}

/** How long a preview is trusted before the next hover asks again, ms: the entry and the fee tier move slowly. */
export const PREVIEW_TTL_MS = 5_000;

/** Whether the preview taken at `at` is still fresh at `now`. */
export function previewFresh(at: number, now: number): boolean {
  return now - at >= 0 && now - at < PREVIEW_TTL_MS;
}
