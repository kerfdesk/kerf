// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's market list: a small, fixed universe with realistic parameters. Prices, books and
// trades are generated from these by ./sim.ts; nothing here is read from an exchange.

import { addNames, refusalText } from "../marketPick.ts";

export interface MarketDef {
  coin: string;
  /** what the desk shows: the pair for a spot market, the coin for a perp */
  name: string;
  dex: string;
  kind: "perp" | "spot";
  /** reference price the simulated walk starts from and reverts to */
  px: number;
  szDecimals: number;
  maxLeverage: number;
  assetId: number;
  /** 24 h notional, USD */
  volume: number;
  /** hourly funding rate (0 for spot) */
  funding: number;
  /** open interest, USD */
  oiUsd: number;
  /** usual spread, in ticks */
  spreadTicks: number;
  /** usual size of one book level, USD */
  depthUsd: number;
  /** markets with the same key share one underlying price (deployers of a contract, a spot and its perp) */
  group: string;
  hip3?: boolean;
  growth?: boolean;
  isolatedOnly?: boolean;
  oiCapUsd?: number;
  base?: string;
  quote?: string;
  /** spot only: the perp it is hedged with in a Cash & Carry */
  carryPerp?: string;
}

const perp = (coin: string, px: number, szDecimals: number, maxLeverage: number, assetId: number, volume: number, funding: number, spreadTicks: number, depthUsd: number): MarketDef => ({
  coin,
  name: coin,
  dex: "",
  kind: "perp",
  px,
  szDecimals,
  maxLeverage,
  assetId,
  volume,
  funding,
  oiUsd: volume * 0.42,
  spreadTicks,
  depthUsd,
  group: coin,
});

const hip3 = (coin: string, px: number, szDecimals: number, maxLeverage: number, assetId: number, volume: number, funding: number, depthUsd: number, extra: Partial<MarketDef> = {}): MarketDef => ({
  coin,
  name: coin,
  dex: coin.split(":")[0],
  kind: "perp",
  px,
  szDecimals,
  maxLeverage,
  assetId,
  volume,
  funding,
  oiUsd: volume * 0.12,
  spreadTicks: 1,
  depthUsd,
  group: coin.split(":")[1],
  hip3: true,
  growth: true,
  oiCapUsd: 1_000_000_000,
  ...extra,
});

const spot = (coin: string, base: string, px: number, szDecimals: number, assetId: number, volume: number, spreadTicks: number, depthUsd: number): MarketDef => ({
  coin,
  name: `${base}/USDC`,
  dex: "spot",
  kind: "spot",
  px,
  szDecimals,
  maxLeverage: 1,
  assetId,
  volume,
  funding: 0,
  oiUsd: 0,
  spreadTicks,
  depthUsd,
  group: base,
  base,
  quote: "USDC",
  carryPerp: base,
});

export const MARKET_DEFS: MarketDef[] = [
  perp("BTC", 59956, 5, 40, 0, 3_048_510_796, 0.0000125, 1, 900_000),
  perp("ETH", 1668.7, 4, 25, 1, 983_297_877, 0.0000039, 1, 520_000),
  perp("SOL", 71.855, 2, 20, 5, 204_462_440, 0.0000028, 4, 160_000),
  perp("HYPE", 64.104, 2, 10, 159, 565_280_830, 0.0000125, 7, 110_000),
  perp("XRP", 0.5123, 0, 20, 25, 121_530_114, 0.0000101, 1, 140_000),
  perp("DOGE", 0.071912, 0, 10, 12, 92_184_302, -0.0000066, 2, 90_000),
  perp("SUI", 1.4321, 1, 10, 14, 80_911_530, 0.0000188, 2, 70_000),
  perp("LINK", 9.123, 1, 10, 18, 41_207_955, 0.0000125, 2, 60_000),
  perp("AVAX", 15.234, 2, 10, 6, 35_660_218, -0.0000031, 2, 55_000),
  perp("PURR", 0.07839, 0, 3, 152, 1_161_662, 0.0000125, 22, 9_000),
  spot("@107", "HYPE", 64.117, 2, 10107, 58_741_487, 10, 55_000),
  spot("PURR/USDC", "PURR", 0.0781, 0, 10000, 1_133_263, 30, 6_000),
  hip3("xyz:NVDA", 147.47, 3, 10, 110002, 269_440_299, 0.000029, 620_000),
  hip3("io:NVDA", 147.58, 3, 25, 200014, 16_630_589, 0.000058, 70_000, { oiCapUsd: 30_000_000 }),
  hip3("xyz:TSLA", 312.4, 3, 10, 110001, 121_884_020, 0.0000212, 380_000),
  hip3("flx:TSLA", 312.61, 3, 20, 120007, 9_245_117, 0.0000405, 45_000, { growth: false, oiCapUsd: 25_000_000 }),
  hip3("xyz:GOLD", 4012.5, 4, 20, 110003, 148_302_771, 0.0000125, 450_000),
  hip3("km:GOLD", 4013.9, 4, 20, 150004, 12_077_340, 0.0000301, 50_000, { oiCapUsd: 40_000_000 }),
  hip3("xyz:SP500", 6712.3, 4, 20, 110008, 60_412_908, 0.0000094, 300_000),
  hip3("vntl:OPENAI", 742.1, 3, 3, 130002, 3_018_446, 0.0000912, 14_000, { isolatedOnly: true, growth: false, oiCapUsd: 8_000_000 }),
];

/** How many times a second a market of `volume` a day prints: a busier market prints more often. PAIR_SHARE of those times it prints two at once. */
export const printsPerSecond = (volume: number): number => Math.min(3, 0.5 + 0.45 * Math.log10(Math.max(1, volume / 1_000_000)));
export const PAIR_SHARE = 0.3;
/** The dollars of one print, from two draws of 0..1. */
export const printUsd = (depthUsd: number, a: number, b: number): number => depthUsd * (0.01 + 0.35 * a * b);
/**
 * What those prints add up to in a millisecond, on average, USD. The candles from before the page opened take their volume from this and
 * not from the 24 h figure of the header: a bar of the past and a bar made live are then of one height.
 */
export const tradedPerMs = (m: { volume: number; depthUsd: number }): number => (printsPerSecond(m.volume) * (1 + PAIR_SHARE) * printUsd(m.depthUsd, 0.5, 0.5)) / 1000;
/** The volume of a candle of the past, USD: around the average, from one draw of 0..1. */
export const barUsd = (perMs: number, span: number, draw: number): number => perMs * span * (0.2 + 1.6 * draw);

export const DEXS: { name: string; full_name: string }[] = [
  { name: "", full_name: "Hyperliquid" },
  { name: "xyz", full_name: "XYZ" },
  { name: "flx", full_name: "Felix Exchange" },
  { name: "vntl", full_name: "Ventuals" },
  { name: "km", full_name: "Markets by Kinetiq" },
  { name: "io", full_name: "EntropyIO" },
];

/** A bot's markets as the desk keeps them (`bots::exact_coins`): each in the exchange's spelling, a name that is no market refused in words. */
export function exactCoins(names: unknown[], refuse: (message: string) => never): string[] {
  const list = MARKET_DEFS.map((d) => ({
    coin: d.coin,
    label: d.kind === "spot" ? d.name : d.coin,
    venue: d.kind === "spot" ? "spot" : d.hip3 ? d.dex : "",
    volume: d.volume,
  }));
  const added = addNames(
    list,
    [],
    names.map((n) => String(n).trim()).filter(Boolean),
  );
  if (added.unknown.length) refuse(refusalText(added.unknown, []));
  return added.coins;
}
