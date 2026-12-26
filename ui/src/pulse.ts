// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Aggregated Perp Pulse card: Hyperliquid's market against Binance, Bybit, OKX and Coinbase, from
// the reference feeds (public data, no key, no order). How each venue's row and the aggregate read, and
// what the card says while the read-only market feeds are off. No DOM and no React in
// here, so it is tested on its own (tests/pulse.test.mjs).

import { FEEDS_POINTER } from "./referenceFeedsText.ts";
import type { PulseAggregate, PulseVenue, PulseVenueState, PulseView } from "./types";

export const PULSE_OFF_TEXT = `${FEEDS_POINTER} to compare Binance, Bybit, OKX and Coinbase`;

export const READ_ONLY_NOTE = "Read-only, no key: public market data of other venues, never an order.";

export type PulseMode = "unknown" | "off" | "on";

export function pulseMode(view: PulseView | undefined): PulseMode {
  if (!view) return "unknown";
  return view.allowed ? "on" : "off";
}

/** A number with its sign, rounded first so that a value that rounds to zero reads "0.0", never "-0.0". */
function signed(value: number, digits: number): string {
  const rounded = Number(value.toFixed(digits));
  if (rounded === 0) return (0).toFixed(digits);
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(digits)}`;
}

/** A funding rate per hour in bps, with its sign: "+0.125". */
export function fundingText(bps: number | null): string {
  if (bps === null) return "-";
  const abs = Math.abs(bps);
  return signed(bps, abs >= 10 ? 1 : abs >= 1 ? 2 : 3);
}

/** The yearly rate of a funding per hour in bps, for the hover: 0.125 bps an hour is 10.95% a year. */
export function aprText(bps1h: number | null): string {
  if (bps1h === null) return "";
  return `${signed((bps1h * 24 * 365) / 100, 2)}% a year`;
}

/** A basis in bps, with its sign. */
export function basisText(bps: number | null): string {
  if (bps === null) return "-";
  return signed(bps, 1);
}

/** A dollar amount short: $1.2B, $340M, $12k. */
export function usdText(value: number | null): string {
  if (value === null) return "-";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(abs >= 1e8 ? 0 : 1)}M`;
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(0)}k`;
  return `$${value.toFixed(0)}`;
}

/** A share as a percentage. */
export function shareText(share: number | null): string {
  return share === null ? "-" : `${(share * 100).toFixed(0)}%`;
}

/** The price with the decimals its size needs. */
export function priceText(px: number | null): string {
  if (px === null) return "-";
  const digits = px >= 1000 ? 1 : px >= 10 ? 2 : px >= 1 ? 3 : 5;
  return px.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export const STATE_LABEL: Record<PulseVenueState, string> = { live: "live", connecting: "connecting", absent: "absent", blocked: "blocked", down: "down", stale: "stale" };

/** `ok` is a live quote; `warn` is waiting or old; `off` is a venue that has none (absent, blocked, down). */
export function stateTone(state: PulseVenueState): "ok" | "warn" | "off" {
  return state === "live" ? "ok" : state === "connecting" || state === "stale" ? "warn" : "off";
}

/** The hover of a venue's state: why a venue has no quote, with the host it was asked at. */
export function stateTitle(venue: PulseVenue): string {
  const base = venue.state === "live" ? `${venue.venue} ${venue.symbol}: a live quote${venue.age_ms !== null ? `, ${venue.age_ms} ms old` : ""}` : `${venue.venue}: ${venue.state}${venue.reason ? ` - ${venue.reason}` : ""}`;
  return venue.host ? `${base}\nhost: ${venue.host}` : base;
}

/** The hover of a funding cell: the yearly rate and the interval the venue settles at. */
export function fundingTitle(venue: PulseVenue, now: number): string {
  if (venue.funding_1h_bps === null) return venue.kind === "spot" ? "a spot market has no funding" : "no funding read yet";
  const interval = venue.funding_interval_h !== null ? `settled every ${venue.funding_interval_h} h; shown as bps per hour` : "bps per hour";
  const next = venue.next_funding_ms !== null && venue.next_funding_ms > now ? `; next in ${nextText(venue.next_funding_ms - now)}` : "";
  return `${aprText(venue.funding_1h_bps)} · ${interval}${next}`;
}

/** "42 min", "3 h 5 min". */
export function nextText(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

export interface AggregateLine {
  id: "premium" | "funding" | "oi" | "share" | "live";
  label: string;
  value: string;
  title: string;
}

/** The aggregate as the lines under the table. */
export function aggregateLines(agg: PulseAggregate): AggregateLine[] {
  return [
    {
      id: "premium",
      label: "HL vs median",
      value: agg.hl_premium_bps === null ? "-" : `${basisText(agg.hl_premium_bps)} bps`,
      title: `Hyperliquid's price against the median of the live venues${agg.mid_median !== null ? ` (${priceText(agg.mid_median)})` : ""}. Positive: Hyperliquid is richer.`,
    },
    {
      id: "funding",
      label: "Funding HL - others",
      value: agg.hl_funding_minus_others_bps === null ? "-" : `${fundingText(agg.hl_funding_minus_others_bps)} bps/h`,
      title: `Hyperliquid's funding minus the other perps' funding weighted by their open interest${agg.funding_1h_bps_weighted !== null ? ` (${fundingText(agg.funding_1h_bps_weighted)} bps/h)` : ""}. ${aprText(agg.hl_funding_minus_others_bps)}`,
    },
    { id: "oi", label: "Open interest", value: usdText(agg.oi_total_usd), title: "the open interest of every venue that gave one, added up" },
    { id: "share", label: "HL share", value: shareText(agg.hl_oi_share), title: "Hyperliquid's share of that open interest" },
    { id: "live", label: "Venues live", value: String(agg.venues_live), title: "venues that sent a fresh quote" },
  ];
}
