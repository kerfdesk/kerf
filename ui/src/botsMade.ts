// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the bots' closed trades made while a person watches Orders in flight (owner 23.12), the parts that are not drawing.
//
// A fill that closed something of a bot's position comes from the desk with `pnl`: what that made against the bot's own entry price,
// less the fill's fee (crates/kerf/src/bot_flow.rs). The view shows it as "+$3.27" beside the book and adds it to the figure in its
// head, "made while you watch": from zero when the view opens or its market changes.
//
// Real money and practice money are never added together. With a bot in LIVE on the market, the figure and the labels are the LIVE
// bots' alone; with none, they are every bot's there and the head says "simulated".
//
// The book takes as many levels as the stage has room for, so the mid is always on screen and nothing scrolls.

import type { BotRow, Pulse } from "./botsDesk";

/** the stack beside the book: how many labels are seen, how long one lives, the step between two and how each rank looks */
export const MADE = {
  seen: 4,
  liveMs: 10_000,
  stepPx: 32,
  inMs: 520,
  settleMs: 420,
  rollMs: 500,
  scale: [1, 0.86, 0.76, 0.68],
  opacity: [1, 0.72, 0.46, 0.24],
} as const;

export interface MadeScope {
  /** a bot in LIVE is on the market: the figure is real money, of the LIVE bots alone */
  real: boolean;
  /** the bots whose results count */
  bots: ReadonlySet<number>;
}

/** Whose results count on a market, from the bots that are on it. */
export function madeScope(onMarket: readonly Pick<BotRow, "id" | "mode">[]): MadeScope {
  const live = onMarket.filter((r) => r.mode === "live");
  return { real: live.length > 0, bots: new Set((live.length ? live : onMarket).map((r) => r.id)) };
}

/** What a fill made, if the desk says it closed something and its bot counts; null: nothing to show beside the old "+0.12 filled". */
export function madeBy(p: Pick<Pulse, "kind" | "pnl">, bot: number, scope: MadeScope): number | null {
  if (p.kind !== "fill" || typeof p.pnl !== "number" || !Number.isFinite(p.pnl) || !scope.bots.has(bot)) return null;
  return p.pnl;
}

const cents = (v: number) => Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** less than half a cent either way reads as nothing made: "+$0.00", never "−$0.00" */
const up = (v: number) => v > -0.005;

/** A label: "+$3.27", "−$0.42"; with the sums hidden (Share mode) the direction alone. */
export function madeText(v: number, hideUsd: boolean): string {
  if (hideUsd) return up(v) ? "+gain" : "−loss";
  return `${up(v) ? "+" : "−"}$${cents(v)}`;
}

/** The head's figure: "$0.00" before anything closed, then signed; with the sums hidden the direction alone. */
export function madeTotalText(v: number, hideUsd: boolean): string {
  const none = Math.abs(v) < 0.005;
  if (hideUsd) return none ? "even" : v > 0 ? "gain" : "loss";
  return none ? "$0.00" : madeText(v, false);
}

/** The words under the head's figure. */
export function madeCaption(real: boolean): string {
  return `made while you watch${real ? "" : " · simulated"}`;
}

/**
 * The words beside the figure. A label is what a closing fill made after that fill's own fee; the fee of a fill that only opened is
 * in no label, so the labels of a day add up to more than the bot's day by its entry fees (LEDGER 150). The figure says so. Beside
 * it and not in the caption: there the head was too long for 1280 px, and the mid and spread left it.
 */
export const MADE_BEFORE = "before entry fees";

/** The same in a sentence, for the figure's hint. */
export const MADE_FEES =
  "Each closing fill counts after its own fee. The fees of the fills that only opened are not in it: they are in the bot's total of the day, so this figure can be larger than that total.";

/** Is the figure a gain (or nothing yet), for its colour? */
export function madeUp(v: number): boolean {
  return up(v);
}

/** the book's top and bottom margins in the stage */
export const FLIGHT_TOP = 26;
/** the most levels a side */
export const FLIGHT_LEVELS = 7;
/** the least height of the stage: two asks and a bid in rows of 30 px, with the margins */
export const FLIGHT_STAGE_MIN = 2 * FLIGHT_TOP + 3 * 30;

/**
 * The book for a stage of this height: the height of a row, and the levels of asks shown (the bids are one fewer: the ladder is
 * 2 * levels - 1 rows, with a margin above and under). A stage not measured yet gets four.
 */
export function flightLevels(height: number): { row: number; levels: number } {
  if (!(height > 0)) return { row: 36, levels: 4 };
  const row = height < 430 ? 30 : 36;
  const fit = Math.floor(((height - 2 * FLIGHT_TOP) / row + 1) / 2);
  return { row, levels: Math.max(2, Math.min(FLIGHT_LEVELS, fit)) };
}

/** Where the boxes of the bots of a side stand in the stage: the first under the side's word, the others a step down, never past the stage. */
export function flightBoxTop(i: number, count: number, height: number): number {
  const first = 50;
  const box = 36;
  const step = count > 1 ? Math.max(box + 4, Math.min(130, ((height || 400) - first - box - 8) / (count - 1))) : 0;
  return Math.round(first + i * step);
}

/**
 * The head's figure. A result is added when its label lands beside the book, or at once when no label flies for it (Motion off, a
 * fill the air had no room for), so the figure counts with each label and misses no fill that was seen.
 */
export class MadeTally {
  shown = 0;
  /** changes when the figure starts over: a label still flying for the market before is not counted on this one */
  epoch = 0;

  reset(): void {
    this.shown = 0;
    this.epoch += 1;
  }

  /** Adds a result decided in `epoch`. Returns the figure before and after; null when the figure has started over since. */
  add(v: number, epoch: number = this.epoch): [number, number] | null {
    if (epoch !== this.epoch || !Number.isFinite(v)) return null;
    const from = this.shown;
    this.shown += v;
    return [from, this.shown];
  }
}

/** The stage of Orders in flight, across: a bot's card stands 24 px from its edge and is 150 px wide, the book is the middle of the stage from 41 % to 59 %, and the tag of a resting order hangs 6 px outside the book. */
export const FLIGHT_ACROSS = { cardInset: 24, cardWidth: 150, bookLeft: 0.41, tagGap: 6, edge: 8 };

/** The least room the tag of a resting order has beside a bot's card ("name 0.05"). */
export const FLIGHT_TAG_ROOM = 120;

/**
 * What a stage of this width holds. On a narrow one (a phone, a narrow window: 358 to 420 px) the cards of the bots, 150 px
 * each, reached under the prices of the book and the tags of the resting orders lay over them. Where a tag has no room
 * beside a card the cards are left out: the tag names the bot. `tagMax` is the widest a tag may be, so that it covers
 * neither a card nor the edge of the stage; `from` is where a fill starts its flight, measured from its side's edge.
 * A stage not measured yet (0) is taken as a wide one.
 */
export function flightAcross(width: number): { cards: boolean; tagMax: number | null; from: number } {
  const a = FLIGHT_ACROSS;
  const card = a.cardInset + a.cardWidth;
  if (!(width > 0)) return { cards: true, tagMax: null, from: card + 1 };
  const book = width * a.bookLeft - a.tagGap;
  const beside = Math.floor(book - card - a.tagGap);
  if (beside >= FLIGHT_TAG_ROOM) return { cards: true, tagMax: beside, from: card + 1 };
  return { cards: false, tagMax: Math.max(0, Math.floor(book - a.edge)), from: a.cardInset };
}

/** A "+0.2 filled" label of Orders in flight that is on the stage now: its side of the book, its top, and when it is gone. */
export type FlightLabel = { buy: boolean; top: number; until: number };

/** Labels nearer to each other than this stand in one place. */
export const FLIGHT_LABEL_STEP = 22;

/**
 * Where the label of a fill stands. An order filled in two parts one after the other sends two comets to one price, and
 * their labels stood in one place: "+0.2 filled" under "+3.41 filled", neither readable until the first went out. The
 * second stands a line lower, the third two, and a line is free again when its label has gone. `live` is kept by the
 * caller and is changed here: what has gone is dropped, the new label is added.
 */
export function flightLabelTop(live: FlightLabel[], buy: boolean, top: number, now: number, lasts: number): number {
  for (let i = live.length - 1; i >= 0; i -= 1) if (live[i].until <= now) live.splice(i, 1);
  let at = top;
  while (live.some((l) => l.buy === buy && Math.abs(l.top - at) < FLIGHT_LABEL_STEP)) at += FLIGHT_LABEL_STEP;
  live.push({ buy, top: at, until: now + lasts });
  return at;
}
