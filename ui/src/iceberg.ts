// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Iceberg: what the form's fields may hold, the request it sends and how a standing iceberg
// reads. No DOM and no React in here, so it is tested on its own (tests/iceberg.test.mjs).

import { fmtUsd, pxText } from "./format.ts";
import { MIN_ORDER_USD } from "./order.ts";
import type { IcebergSnapshot, IcebergState } from "./types";

export type IcebergTif = "alo" | "gtc";

/** The core's limit on the size variation of a slice, in percent. */
export const MAX_VARIANCE_PCT = 50;

/** Icebergs working at once, as the core allows. */
export const MAX_WORKING = 16;

/** The Iceberg form, as typed. */
export interface IcebergForm {
  isBuy: boolean;
  /** the price every slice rests at, and the market it was typed for: another market starts without it */
  px: string;
  pxFor: string;
  /** coins */
  total: string;
  /** the market of the total and, on the new desk, the dollars of the ticket it was counted from (`HYPE|1000`) */
  totalFor: string;
  /** coins shown at a time */
  display: string;
  /** the market they were given for */
  displayFor: string;
  /** each slice varies by up to this many percent; empty = none */
  variance: string;
  tif: IcebergTif;
  reduceOnly: boolean;
}

export const DEFAULT_ICEBERG_FORM: IcebergForm = {
  isBuy: true,
  px: "",
  pxFor: "",
  total: "",
  totalFor: "",
  display: "",
  displayFor: "",
  variance: "",
  tif: "alo",
  reduceOnly: false,
};

/** The share of the total a quick button puts on show, in percent. */
export const DISPLAY_SHARES = [5, 10, 20, 25];

/** The form's price for `coin`: empty when it was typed for another market. */
export function pxOf(form: Pick<IcebergForm, "px" | "pxFor">, coin: string): string {
  return form.pxFor === coin ? form.px : "";
}

/**
 * The form as `coin` has it: a price and the sizes in coins given for another market are not in it. 10 HYPE are not 10 BTC.
 * (A size with no market named, `""`, is any market's.)
 */
export function icebergOf(form: IcebergForm, coin: string): IcebergForm {
  const apart = (market: string) => market !== "" && market !== coin;
  return { ...form, px: pxOf(form, coin), total: apart(form.totalFor.split("|")[0]) ? "" : form.total, display: apart(form.displayFor) ? "" : form.display };
}

/** A positive number as typed, 0 when empty or not one. */
function positive(text: string): number {
  const value = Number(text);
  return text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** `null` when empty, `NaN` when outside 0 to the core's maximum. */
export function varianceOf(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= MAX_VARIANCE_PCT ? value : NaN;
}

export interface IcebergContext {
  coin: string;
  spot: boolean;
  /** the market's mid right now */
  price: number | undefined;
  szDecimals: number;
}

export interface IcebergProblems {
  px: string | null;
  total: string | null;
  display: string | null;
  variance: string | null;
}

/** What is wrong with each field, in the words shown next to it (`null`: fine). The core checks again. */
export function icebergProblems(typed: IcebergForm, context: IcebergContext): IcebergProblems {
  const form = icebergOf(typed, context.coin);
  const px = positive(pxOf(form, context.coin));
  const total = positive(form.total);
  const display = positive(form.display);
  const variance = varianceOf(form.variance);
  const smallest = display * (1 - (Number.isNaN(variance) ? 0 : (variance ?? 0)) / 100);
  return {
    px: pxOf(form, context.coin).trim() === "" ? "enter the price the slices rest at" : px > 0 ? null : "a price above zero",
    total: form.total.trim() === "" ? "enter the total size" : total > 0 ? (px > 0 && total * px < MIN_ORDER_USD ? `min $${MIN_ORDER_USD} (Hyperliquid)` : null) : "a size above zero",
    display:
      form.display.trim() === ""
        ? "enter the visible size"
        : display <= 0
          ? "a size above zero"
          : total > 0 && display > total
            ? "not larger than the total"
            : px > 0 && smallest * px < MIN_ORDER_USD
              ? `a slice could be worth ${fmtUsd(smallest * px)}: every order needs $${MIN_ORDER_USD}`
              : null,
    variance: Number.isNaN(variance) ? `0 to ${MAX_VARIANCE_PCT}%` : null,
  };
}

const FIELD_NAME: Record<keyof IcebergProblems, string> = { px: "Price", total: "Total", display: "Visible", variance: "Variation" };

/** Why the form cannot be sent, as a sentence for the start button (`null`: ready). */
export function icebergBlocked(form: IcebergForm, context: IcebergContext): string | null {
  if (!context.coin) return "Pick a market on the left first.";
  const problems = icebergProblems(form, context);
  const field = (Object.keys(FIELD_NAME) as (keyof IcebergProblems)[]).find((name) => problems[name]);
  if (field) return `${FIELD_NAME[field]}: ${problems[field]}.`;
  if (form.reduceOnly && context.spot) return "Reduce only: a spot pair has no reduce-only orders.";
  return null;
}

/** The body of `/api/iceberg/start`, or `null` while the form cannot be sent. */
export function icebergRequest(typed: IcebergForm, context: IcebergContext): Record<string, unknown> | null {
  if (icebergBlocked(typed, context)) return null;
  const form = icebergOf(typed, context.coin);
  return {
    coin: context.coin,
    is_buy: form.isBuy,
    px: Number(pxOf(form, context.coin)),
    total_sz: Number(form.total),
    display_sz: Number(form.display),
    variance_pct: varianceOf(form.variance) ?? 0,
    tif: form.tif,
    reduce_only: form.reduceOnly && !context.spot,
  };
}

/** A share of the total as a visible size, down to the lot (never below one lot). */
export function displayShare(total: number, pct: number, szDecimals: number): number {
  if (!(total > 0)) return 0;
  const factor = 10 ** szDecimals;
  const lots = Math.max(1, Math.floor((total * pct) / 100 * factor + 1e-9));
  return lots / factor;
}

/** How many slices a run of this size takes at the visible size (the last one may be smaller). */
export function sliceCount(total: number, display: number): number {
  return total > 0 && display > 0 ? Math.ceil(total / display - 1e-9) : 0;
}

/**
 * What the price means against the market: a slice at or through it either waits (post-only) or
 * takes (a plain limit). `null` when it rests behind the touch or the market has no price.
 */
export function crossNote(isBuy: boolean, tif: IcebergTif, px: number, price: number | undefined): string | null {
  if (!(px > 0) || !(price && price > 0)) return null;
  if (!(isBuy ? px >= price : px <= price)) return null;
  return tif === "alo"
    ? `at or through the mid: a post-only slice is refused while the market is there and tried again until it rests`
    : `at or through the mid: a plain limit slice fills as a taker, at the taker fee`;
}

const OPEN: readonly IcebergState[] = ["working", "crossed", "stopping"];

/** Working, waiting to be tried again, or being stopped. */
export function isOpenIceberg(iceberg: Pick<IcebergSnapshot, "state">): boolean {
  return OPEN.includes(iceberg.state);
}

/** The state chip. */
export function icebergChip(iceberg: Pick<IcebergSnapshot, "state">): string {
  return iceberg.state === "crossed" ? "crossed: retrying" : iceberg.state;
}

/** "BUY 12 of 120 ETH · 10 shown at 1,668.7 · post-only" in one line, for a title. */
export function icebergSummary(iceberg: Pick<IcebergSnapshot, "is_buy" | "filled_sz" | "total_sz" | "display_sz" | "variance_pct" | "px" | "tif" | "reduce_only">, token: string): string {
  const vary = iceberg.variance_pct > 0 ? ` +-${iceberg.variance_pct}%` : "";
  return `${iceberg.is_buy ? "BUY" : "SELL"} ${iceberg.filled_sz} of ${iceberg.total_sz} ${token} · ${iceberg.display_sz}${vary} shown at ${pxText(iceberg.px)} · ${iceberg.tif}${iceberg.reduce_only ? " · reduce-only" : ""}`;
}

/** The toast of an iceberg that was started. */
export function icebergStartedText(answer: { id: number; px: string; total_sz: string; display_sz: string }, name: string, isBuy: boolean, tif: IcebergTif): string {
  return `Iceberg #${answer.id} started: ${isBuy ? "buy" : "sell"} ${answer.total_sz} ${name} at ${pxText(answer.px)} · ${answer.display_sz} shown at a time · ${tif === "alo" ? "post-only" : "plain limit"}`;
}
