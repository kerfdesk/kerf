// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The X-Ray tape as it is read at a glance: the one word that says what an order did with the
// account's position, the heat bar that says how large it is next to the others in view, the
// one-click size filters against the limit the desk itself scans from, the WHALES switch, and the
// choice kept in this browser with its version. No DOM and no React in here, so it is tested on its
// own (tests/xray-tape.test.mjs).

import { clientFloor, intentMatches, isWatchedRow, type IntentFilter } from "./xray.ts";
import type { WhaleName } from "./whaleBook.ts";
import type { Xray, XrayRow } from "./types";

// what an order did

export type TapeActionId = "open_long" | "add_long" | "open_short" | "add_short" | "close" | "reduce" | "flip" | "liq" | "vault";

/** `bid` and `ask` are the direction of the position; `quiet` is a position that got smaller; `vault` is no bet at all. */
export type TapeTone = "bid" | "ask" | "quiet" | "flip" | "liq" | "vault";

export interface TapeAction {
  id: TapeActionId;
  text: string;
  tone: TapeTone;
}

const ACTIONS: Record<TapeActionId, TapeAction> = {
  open_long: { id: "open_long", text: "Open long", tone: "bid" },
  add_long: { id: "add_long", text: "Add long", tone: "bid" },
  open_short: { id: "open_short", text: "Open short", tone: "ask" },
  add_short: { id: "add_short", text: "Add short", tone: "ask" },
  close: { id: "close", text: "Close", tone: "quiet" },
  reduce: { id: "reduce", text: "Reduce", tone: "quiet" },
  flip: { id: "flip", text: "Flip", tone: "flip" },
  liq: { id: "liq", text: "Liq", tone: "liq" },
  vault: { id: "vault", text: "Vault", tone: "vault" },
};

/** Every word the badge can say, the longest first: the slot of a row is as wide as the longest. */
export const ACTION_WORDS: readonly string[] = Object.values(ACTIONS)
  .map((action) => action.text)
  .sort((a, b) => b.length - a.length);

/** The desk's own measure of "flat" (hl-engines xray::classify is called with it). */
const FLAT = 1e-9;

/**
 * The badge of a row, `null` while the account behind it was not read (the slot then shows a quiet
 * placeholder). The word is the desk's own classification: a close that leaves a position open (the
 * desk sends the size after the order) is REDUCE, a liquidation is LIQ whoever it hit, and an order
 * of a vault account says VAULT, because a vault's flow is not a bet on direction.
 */
export function tapeAction(row: Pick<XrayRow, "intent" | "after_szi">, vault: boolean): TapeAction | null {
  if (row.intent === null) return vault ? ACTIONS.vault : null;
  if (row.intent === "liquidation") return ACTIONS.liq;
  if (vault) return ACTIONS.vault;
  if (row.intent === "flip") return ACTIONS.flip;
  if (row.intent === "close_long" || row.intent === "close_short") return row.after_szi !== null && Math.abs(row.after_szi) > FLAT ? ACTIONS.reduce : ACTIONS.close;
  return ACTIONS[row.intent];
}

/** The addresses that are a vault's: a watched vault and the member accounts the desk read through it. */
export function vaultAddresses(xray: Pick<Xray, "config" | "whales">): Set<string> {
  const set = new Set<string>();
  for (const entry of xray.config.watch) if (entry.kind === "vault") set.add(entry.address.toLowerCase());
  for (const whale of xray.whales) if (whale.kind === "vault" || whale.vault !== null) set.add(whale.address.toLowerCase());
  return set;
}

// the heat bar

/** The narrowest bar of an order that has a size at all: a sliver that still shows whose side it was. */
export const HEAT_MIN_SHARE = 0.04;

/**
 * How much of its row the bar of an order fills, 0 to 1: the square root of its notional against
 * the largest in view, so an order of a quarter of the largest still fills half the row and a small
 * one is not lost next to a giant. 0 for an order without a size or a view without one.
 */
export function heatShare(usd: number, largestUsd: number): number {
  if (!(usd > 0) || !(largestUsd > 0) || !Number.isFinite(usd) || !Number.isFinite(largestUsd)) return 0;
  return Math.min(1, Math.max(HEAT_MIN_SHARE, Math.sqrt(usd / largestUsd)));
}

/** The largest notional among the rows in view (0 for none). */
export function largestUsd(rows: readonly Pick<XrayRow, "usd">[]): number {
  let largest = 0;
  for (const row of rows) if (Number.isFinite(row.usd) && row.usd > largest) largest = row.usd;
  return largest;
}

// the size filters

/** The one-click sizes, USD: an order has to be at least this large to be shown. */
export const SIZE_CHIPS: readonly number[] = [10_000, 50_000, 250_000, 1_000_000];

export type SizeChoice = "all" | "custom" | number;

/** What the tape's header holds: the size (a chip, the typed one, or all), the typed value, and whales only. */
export interface TapeChoice {
  v: 1;
  size: SizeChoice;
  /** the typed size, kept while a chip is on so the field comes back as it was left */
  custom: string;
  whales: boolean;
}

export const TAPE_CHOICE_VERSION = 1;
export const TAPE_CHOICE_KEY = "kerf.xray.tape";
export const DEFAULT_CHOICE: TapeChoice = { v: 1, size: "all", custom: "", whales: false };

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The choice as it was kept, read leniently: a text that is not JSON, another version or a field of
 * the wrong kind is the default of that field (or of all of them), never an error. `legacy` is what
 * the tape kept before it had chips (a typed minimum and a watched-only switch): it is read once,
 * when nothing newer was kept.
 */
export function parseChoice(text: string | null | undefined, legacy?: { minUsd?: string | null; watched?: string | null }): TapeChoice {
  if (text == null || text === "") {
    const typed = legacy?.minUsd ?? "";
    const custom = typed.trim() !== "" && Number(typed) > 0 && typed.length <= 16 ? typed.trim() : "";
    return { v: 1, size: custom ? "custom" : "all", custom, whales: legacy?.watched === "on" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return DEFAULT_CHOICE;
  }
  if (!isObject(raw) || raw.v !== TAPE_CHOICE_VERSION) return DEFAULT_CHOICE;
  const custom = typeof raw.custom === "string" && raw.custom.length <= 16 ? raw.custom : "";
  const size: SizeChoice = raw.size === "custom" ? "custom" : typeof raw.size === "number" && SIZE_CHIPS.includes(raw.size) ? raw.size : "all";
  return { v: 1, size, custom, whales: raw.whales === true };
}

export function serializeChoice(choice: TapeChoice): string {
  return JSON.stringify({ v: TAPE_CHOICE_VERSION, size: choice.size, custom: choice.custom, whales: choice.whales });
}

/** "$10K", "$250K", "$1M": a size on its chip (the chip means that size or more). */
export function chipLabel(usd: number): string {
  return usd >= 1_000_000 ? `$${usd / 1_000_000}M` : `$${usd / 1_000}K`;
}

const dollars = (usd: number) => `$${Math.round(usd).toLocaleString("en-US")}`;

/**
 * The size an order has to reach to be shown, 0 for no filter of the page's own. A chip under the
 * limit the desk scans from cannot show more than the desk sends, so it filters nothing (and its
 * button is off, see `sizeChips`); a typed value at or under that limit changes nothing either.
 */
export function sizeFloor(choice: Pick<TapeChoice, "size" | "custom">, serverMin: number): number {
  if (choice.size === "all") return 0;
  if (choice.size === "custom") return clientFloor(choice.custom, serverMin);
  return choice.size >= serverMin ? choice.size : 0;
}

export interface SizeChip {
  /** "all" or the size in dollars */
  id: string;
  usd: number | null;
  label: string;
  title: string;
  disabled: boolean;
  on: boolean;
}

/**
 * The chips of the header against the desk's own limit (`min_print_usd`, WALLETS, Settings): the
 * desk only sends orders from that size (and a watched wallet's from $1,000), so a chip under it
 * would promise orders that never come. It is off and says why, never a silent lie. ALL is every
 * order the desk sends; it is the one lit when the kept choice is a chip the limit has overtaken.
 */
export function sizeChips(choice: Pick<TapeChoice, "size" | "custom">, serverMin: number): SizeChip[] {
  const floor = sizeFloor(choice, serverMin);
  const limit = serverMin > 0 ? `${dollars(serverMin)} or more` : "any size";
  const chips: SizeChip[] = [
    {
      id: "all",
      usd: null,
      label: "All",
      title: `Every order X-Ray sends: ${limit} (the print limit of WALLETS, Settings), and the orders of a watched wallet from $1,000`,
      disabled: false,
      on: floor === 0 && choice.size !== "custom",
    },
  ];
  for (const usd of SIZE_CHIPS) {
    const under = serverMin > usd;
    chips.push({
      id: String(usd),
      usd,
      label: chipLabel(usd),
      title: under ? `X-Ray only scans orders of ${dollars(serverMin)} or more, so there is nothing between ${dollars(usd)} and that to show. Lower the print limit in WALLETS, Settings to use this filter.` : `Only orders of ${dollars(usd)} or more`,
      disabled: under,
      on: !under && choice.size === usd,
    });
  }
  return chips;
}

// whales only

/**
 * Whether an order is a whale's or a watched wallet's: a row of a read always is, and so is a print
 * the desk tagged ("whale" for a large account it found, the label of a watched wallet, a vault's
 * member) or whose taker is on the watch list.
 */
export function isWhaleRow(row: Pick<XrayRow, "source" | "taker" | "tag">, watched: ReadonlySet<string>): boolean {
  return row.tag !== null || isWatchedRow(row, watched);
}

export const WHALES_TITLE = "Whales and watched wallets only: the large accounts X-Ray found, your watch list and the members of a watched vault";

/** The rows the tape shows: at least the size chosen, of the intent chosen, and whales only when asked. The same list when nothing filters. */
export function filterTape(rows: readonly XrayRow[], choice: Pick<TapeChoice, "size" | "custom" | "whales">, intent: IntentFilter, serverMin: number, watched: ReadonlySet<string>): readonly XrayRow[] {
  const floor = sizeFloor(choice, serverMin);
  if (floor === 0 && intent === "all" && !choice.whales) return rows;
  return rows.filter((row) => row.usd >= floor && intentMatches(intent, row.intent) && (!choice.whales || isWhaleRow(row, watched)));
}

/** What the empty list says when the filters hide every order the tape holds. */
export function hiddenLine(held: number, choice: Pick<TapeChoice, "size" | "custom" | "whales">, intent: IntentFilter, serverMin: number): string {
  const floor = sizeFloor(choice, serverMin);
  const why = [floor > 0 ? `under ${dollars(floor)}` : "", choice.whales ? "not a whale or a watched wallet" : "", intent !== "all" ? "another kind of order" : ""].filter(Boolean);
  return `No order matches the filter (${held} hidden${why.length > 0 ? `: ${why.join(", ")}` : ""})`;
}

// the row's wallet

/**
 * The account of a row in the fewest characters that still tell two apart: its name, else the start of its address
 * ("0x90ba"); the whole address is the tooltip's. `named` is what src/whaleBook.ts knows of the address: the user's own tag
 * wins over everything, a label the desk gave a watched wallet comes next, then a built-in name, and the desk's plain "whale"
 * marker only when nothing better is known.
 */
export function walletWord(row: Pick<XrayRow, "tag" | "taker" | "taker_short">, wide: boolean, named: WhaleName | null = null): string {
  if (named?.kind === "mine") return named.label;
  if (row.tag && row.tag !== "whale") return row.tag;
  if (named) return named.label;
  if (row.tag) return row.tag;
  if (wide) return row.taker_short ?? `${row.taker.slice(0, 6)}..${row.taker.slice(-4)}`;
  return row.taker.slice(0, 6);
}
