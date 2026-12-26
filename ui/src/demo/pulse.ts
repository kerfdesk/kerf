// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Aggregated Perp Pulse on the sandbox's simulated core: the `pulse` of the main state push. The
// sandbox contacts no venue, so every number of Binance, Bybit, OKX and Coinbase here is made up
// from the simulated market (a steady offset and a slow wobble around Hyperliquid's own price);
// the card says "simulated" because the view says it does.

import { hash01 } from "./rng.ts";
import type { PulseAggregate, PulseVenue, PulseView } from "../types";

export interface PulseMarket {
  coin: string;
  /** the symbol as the desk shows it ("BTC", "NVDA") */
  symbol: string;
  mid: number;
  mark: number;
  /** hourly funding rate as a fraction */
  funding: number;
  oiUsd: number;
  volume: number;
  spot: boolean;
  hip3: boolean;
}

export interface PulseHost {
  now(): number;
  tick(): number;
  seed(): number;
  selected(): PulseMarket | null;
}

const HOUR_MS = 3_600_000;
/** the crypto markets Coinbase lists a USD pair for, in the sandbox */
const COINBASE = new Set(["BTC", "ETH", "SOL"]);

const nextBoundary = (now: number, hours: number): number => (Math.floor(now / (hours * HOUR_MS)) + 1) * hours * HOUR_MS;
const round = (value: number, digits: number): number => Number(value.toFixed(digits));

/** The venue rows and the aggregate for the selected market, the way the core's `pulse` has them. */
export function pulseView(host: PulseHost): PulseView {
  const m = host.selected();
  if (!m) return { allowed: true, coin: "", venues: [], aggregate: emptyAggregate(), none_reason: "no market is selected", note: NOTE, simulated: true };
  const now = host.now();
  const wobble = (venue: number, salt: number) => hash01(host.tick() >> 4, venue * 11 + salt, host.seed()) - 0.5;
  const hl: PulseVenue = {
    venue: "Hyperliquid",
    symbol: m.coin,
    kind: m.spot ? "spot" : "perp",
    mid: m.mid,
    mark: m.mark,
    basis_bps: null,
    funding_1h_bps: m.spot ? null : round(m.funding * 10_000, 4),
    funding_interval_h: m.spot ? null : 1,
    next_funding_ms: m.spot ? null : nextBoundary(now, 1),
    oi_usd: m.spot ? null : round(m.oiUsd, 0),
    volume_24h_usd: round(m.volume, 0),
    state: "live",
    reason: null,
    host: "api.hyperliquid.xyz",
    age_ms: 40,
  };
  const none = m.hip3 ? "HIP-3 market: Binance, Bybit and OKX list no perpetual for it" : m.spot ? "spot pair: the reference venues are compared on perpetuals" : null;
  const absent = (venue: PulseVenue["venue"], symbol: string, kind: PulseVenue["kind"], reason: string): PulseVenue => ({ venue, symbol, kind, mid: null, mark: null, basis_bps: null, funding_1h_bps: null, funding_interval_h: null, next_funding_ms: null, oi_usd: null, volume_24h_usd: null, state: "absent", reason, host: null, age_ms: null });
  const venues: PulseVenue[] = [hl];
  const perp = (venue: PulseVenue["venue"], index: number, symbol: string, endpoint: string, oiShare: number, volumeShare: number, offsetBps: number): PulseVenue => {
    if (none) return absent(venue, symbol, "perp", none);
    const basis = offsetBps + wobble(index, 1) * 2.4;
    const mid = m.mid / (1 + basis / 10_000);
    const fundingBps = m.funding * 10_000 * (0.75 + 0.5 * hash01(index, 3, host.seed())) + wobble(index, 2) * 0.05;
    return {
      venue,
      symbol,
      kind: "perp",
      mid: round(mid, 8),
      mark: round(mid * (1 + wobble(index, 4) / 10_000), 8),
      basis_bps: round(basis, 2),
      funding_1h_bps: round(fundingBps, 4),
      funding_interval_h: 8,
      next_funding_ms: nextBoundary(now, 8),
      oi_usd: round(m.oiUsd * oiShare, 0),
      volume_24h_usd: round(m.volume * volumeShare, 0),
      state: "live",
      reason: null,
      host: endpoint,
      age_ms: 40 + Math.floor(hash01(index, host.tick(), host.seed()) * 120),
    };
  };
  const sym = `${m.symbol}USDT`;
  venues.push(perp("Binance", 1, sym, "fstream.binance.com", 3.1, 4.2, 0.8));
  venues.push(perp("Bybit", 2, sym, "stream.bybit.com", 1.2, 1.6, -0.4));
  venues.push(perp("OKX", 3, `${m.symbol}-USDT-SWAP`, "ws.okx.com", 0.9, 1.1, 0.3));
  if (none) venues.push(absent("Coinbase", `${m.symbol}-USD`, "spot", none));
  else if (COINBASE.has(m.symbol)) {
    const basis = 1.1 + wobble(4, 1) * 2;
    const mid = m.mid / (1 + basis / 10_000);
    venues.push({ venue: "Coinbase", symbol: `${m.symbol}-USD`, kind: "spot", mid: round(mid, 8), mark: null, basis_bps: round(basis, 2), funding_1h_bps: null, funding_interval_h: null, next_funding_ms: null, oi_usd: null, volume_24h_usd: round(m.volume * 0.35, 0), state: "live", reason: null, host: "ws-feed.exchange.coinbase.com", age_ms: 90 });
  } else venues.push(absent("Coinbase", `${m.symbol}-USD`, "spot", `Coinbase lists no ${m.symbol}-USD market`));
  return { allowed: true, coin: m.coin, venues, aggregate: aggregate(venues), none_reason: none, note: NOTE, simulated: true };
}

const NOTE = "Public market data only: no key, no account, no order. Simulated in this sandbox.";

function emptyAggregate(): PulseAggregate {
  return { mid_median: null, hl_premium_bps: null, funding_1h_bps_weighted: null, hl_funding_minus_others_bps: null, oi_total_usd: null, hl_oi_share: null, venues_live: 0 };
}

/** The aggregate of the live venues: the median price, Hyperliquid against it, the others' funding weighted by their open interest. */
export function aggregate(venues: readonly PulseVenue[]): PulseAggregate {
  const live = venues.filter((venue) => venue.state === "live");
  const hl = venues.find((venue) => venue.venue === "Hyperliquid");
  const mids = live.map((venue) => venue.mid).filter((mid): mid is number => mid !== null).sort((a, b) => a - b);
  const median = mids.length === 0 ? null : mids.length % 2 === 1 ? mids[(mids.length - 1) / 2] : (mids[mids.length / 2 - 1] + mids[mids.length / 2]) / 2;
  const others = live.filter((venue) => venue.venue !== "Hyperliquid" && venue.kind === "perp" && venue.funding_1h_bps !== null);
  const weight = others.reduce((sum, venue) => sum + (venue.oi_usd ?? 0), 0);
  const weighted = others.length === 0 ? null : weight > 0 ? others.reduce((sum, venue) => sum + (venue.funding_1h_bps as number) * (venue.oi_usd ?? 0), 0) / weight : others.reduce((sum, venue) => sum + (venue.funding_1h_bps as number), 0) / others.length;
  const oiKnown = live.filter((venue) => venue.oi_usd !== null);
  const total = oiKnown.length === 0 ? null : oiKnown.reduce((sum, venue) => sum + (venue.oi_usd as number), 0);
  const hlMid = hl?.state === "live" ? hl.mid : null;
  return {
    mid_median: median === null ? null : round(median, 8),
    hl_premium_bps: hlMid !== null && median !== null && median > 0 ? round(((hlMid - median) / median) * 10_000, 2) : null,
    funding_1h_bps_weighted: weighted === null ? null : round(weighted, 4),
    hl_funding_minus_others_bps: weighted !== null && hl?.funding_1h_bps != null ? round(hl.funding_1h_bps - weighted, 4) : null,
    oi_total_usd: total,
    hl_oi_share: total !== null && total > 0 && hl?.oi_usd != null ? round(hl.oi_usd / total, 4) : null,
    venues_live: live.length,
  };
}
