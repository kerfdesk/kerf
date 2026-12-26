// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The four ready rules of the empty Rules page (v1.3.1): each is a draft of the triggers and the actions the core already has (./rules.ts), so "Use this"
// opens the editor filled in and there is nothing left to type. Pure: no DOM and no React (tests/rule-examples.test.mjs builds all four with the core's limits).

import type { BotRow } from "./botsDesk.ts";
import { newAction, newDraft, newTrigger, type RuleDraft } from "./rules.ts";
import type { Position } from "./types.ts";

export type RuleExampleId = "price" | "loss" | "jump" | "whale";

export interface RuleExample {
  id: RuleExampleId;
  icon: "bell" | "shield" | "pause" | "eye";
  /** what the card says for the market on the screen */
  when: (coin: string) => string;
  then: string;
}

export const RULE_EXAMPLES: readonly RuleExample[] = [
  { id: "price", icon: "bell", when: (coin) => `${coin} goes above a price`, then: "Tell me, with a sound" },
  { id: "loss", icon: "shield", when: () => "My position loses $50", then: "Close it" },
  { id: "jump", icon: "pause", when: () => "BTC jumps 0.3% on Binance in a second", then: "Pull my limit orders on other coins" },
  { id: "whale", icon: "eye", when: (coin) => `A whale buys $1M or more of ${coin}`, then: "Tell me, with a sound" },
];

/** The next round price above `price`, within about 1% of it: 60,243 gives 60,500 and 1,621 gives 1,630. Empty for a price nobody knows. */
export function roundAbove(price: number | null | undefined): string {
  if (!price || !Number.isFinite(price) || price <= 0) return "";
  const ten = 10 ** Math.floor(Math.log10(price / 100));
  const step = ten * (price / 100 >= 5 * ten ? 5 : price / 100 >= 2 * ten ? 2 : 1);
  let up = Math.ceil(price / step) * step;
  if (up < price * 1.001) up += step;
  return String(Number(up.toPrecision(6)));
}

/** The markets where a bot of this desk's world holds a position, with the bot's name. */
export function botsHolding(bots: readonly Pick<BotRow, "name" | "mode" | "state">[], live: boolean): Map<string, string> {
  const held = new Map<string, string>();
  for (const bot of bots) {
    if (bot.mode !== (live ? "live" : "paper")) continue;
    for (const market of bot.state?.markets ?? []) if (Number(market.position) !== 0) held.set(market.coin, bot.name);
  }
  return held;
}

/** The market of the person's largest position: a market where a bot holds one is the bot's (a market is one bot's). None: the one on the screen. */
export function ownMarket(positions: readonly Pick<Position, "coin" | "szi" | "notional">[], bots: ReadonlyMap<string, string>, here: string): string {
  const own = positions.filter((position) => Number(position.szi) !== 0 && !bots.has(position.coin));
  return own.sort((a, b) => (b.notional ?? 0) - (a.notional ?? 0))[0]?.coin ?? here;
}

/** What an example is filled in from: the market on the screen and its price now, the market of the person's own position (or the one on the screen). */
export interface ExampleContext {
  coin: string;
  price: number | null | undefined;
  position: string;
}

const priceName = (coin: string) => `${coin} above a price`;
const priceText = (coin: string) => `${coin} is above the price`;
const whaleText = (coin: string) => `A whale bought ${coin}`;
const whaleName = (coin: string) => `Whale buys ${coin}`;

export function exampleDraft(id: RuleExampleId, context: ExampleContext): RuleDraft {
  const { coin } = context;
  const base = newDraft(coin);
  switch (id) {
    case "price":
      return { ...base, name: priceName(coin), triggers: [{ ...newTrigger("price_above"), values: { px: roundAbove(context.price) } }], actions: [{ ...newAction("alert"), values: { text: priceText(coin) } }] };
    case "loss":
      return {
        ...base,
        name: "Close at a loss of $50",
        coin: context.position,
        triggers: [{ ...newTrigger("pnl_below"), values: { usd: "-50" } }],
        // at market: what must be out is not left to wait in the book
        actions: [{ ...newAction("close_position"), values: { fraction: "1", maker: "no" } }],
      };
    case "jump":
      return {
        ...base,
        // the market that leads on Binance: the orders pulled are on the others
        coin: "BTC",
        name: "BTC jump: pull my limit orders",
        triggers: [{ ...newTrigger("reference_move"), values: { venue: "binance", coin: "BTC", bps: "30", window_ms: "1000", direction: "either" } }],
        actions: [{ ...newAction("cancel_makers"), values: { scope: "alts" } }],
      };
    case "whale":
      return { ...base, name: whaleName(coin), triggers: [{ ...newTrigger("whale_print"), values: { min_usd: "1000000", side: "buy", intents: "" } }], actions: [{ ...newAction("alert"), values: { text: whaleText(coin) } }] };
  }
}

/** The market an example's words and price were written for, and that price as it stands in the field. */
export interface WrittenFor {
  coin: string;
  px: string;
}

/**
 * A draft moved to another market: the name, the text and the price that an example wrote are written again for `coin`;
 * what the person typed over them stays as it is.
 */
export function followMarket(draft: RuleDraft, was: WrittenFor, coin: string, price: number | null | undefined): { draft: RuleDraft; written: WrittenFor } {
  const px = roundAbove(price);
  const again = (value: string, ...words: ((coin: string) => string)[]) => words.find((word) => word(was.coin) === value)?.(coin) ?? value;
  const next: RuleDraft = {
    ...draft,
    coin,
    name: again(draft.name, priceName, whaleName),
    triggers: draft.triggers.map((trigger) => (trigger.kind === "price_above" && was.px !== "" && trigger.values.px === was.px ? { ...trigger, values: { ...trigger.values, px } } : trigger)),
    actions: draft.actions.map((action) => (action.kind === "alert" ? { ...action, values: { ...action.values, text: again(action.values.text ?? "", priceText, whaleText) } } : action)),
  };
  return { draft: next, written: { coin, px } };
}
