// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the BOTS screen remembers between two looks at the desk (v1.3.1), for two figures of Orders in flight that read low without it.
//
// "filled, last min". The desk sends the newest 64 events of a bot (crates/kerf/src/bot_flow.rs, PULSES_KEPT): its orders, fills, cancels
// and refusals together. A bot that re-places its quotes 90 times a minute fills that in twenty seconds, so a count of the fills in the
// list was a count of twenty seconds under the words "last min". The page keeps the fills it has seen for a minute and counts those. A
// minute it has not watched whole it cannot know: while a bot's list was full and began inside the minute, the count is said to be a
// floor ("12+"), never a whole count that is not one.
//
// "in flight". The desk's look holds the orders that rest at that instant. A bot that cancels its quotes and places new ones is caught
// between the two now and then, and the screen said "0 in flight" over an empty book while the bot was quoting all along. A side of a
// market a bot had orders on stays drawn for 2 s after a look finds it empty; a side that stays empty longer is empty.
//
// Nothing here asks the desk for anything or sends anything: it reads the rows the screen already has.

import type { BotOrder, BotRow, Pulse } from "./botsDesk";

export const MINUTE_MS = 60_000;
/** the newest events the desk keeps of a bot */
export const PULSES_KEPT = 64;
/** how long a bot's side of a market stays drawn after a look finds no order of it there */
export const HOLD_MS = 2_000;

export interface SeenFill {
  bot: number;
  coin: string;
  at_ms: number;
  maker?: boolean;
}

type Row = Pick<BotRow, "id"> & { state?: { flow?: Pulse[]; orders?: BotOrder[] } | null };

export class BotsMinute {
  /** the fills of the last minute, by the event's number and time (the numbers start again when the desk does) */
  private fills = new Map<string, SeenFill>();
  /** a bot: from this time on, every event of it has been seen (0: all of them) */
  private whole = new Map<number, number>();
  /** a bot: the number of its newest event seen */
  private newest = new Map<number, number>();
  /** a bot's side of a market: what rested there when a look last found something, and when */
  private sides = new Map<string, { bot: number; at: number; orders: BotOrder[] }>();

  /** One look at the desk: `now` is the desk's clock, as the events' times are. */
  look(rows: readonly Row[], now: number): void {
    const here = new Set<number>();
    for (const row of rows) {
      here.add(row.id);
      const flow = row.state?.flow ?? [];
      if (flow.length) {
        const top = this.newest.get(row.id);
        // the list joins what was seen when it still holds an event seen before; a full list that does not may have dropped some between
        const joined = top !== undefined && flow[0].seq <= top;
        if (!joined && flow.length >= PULSES_KEPT) this.whole.set(row.id, flow[0].at_ms);
        else if (!this.whole.has(row.id)) this.whole.set(row.id, 0);
        this.newest.set(row.id, flow[flow.length - 1].seq);
        for (const p of flow) if (p.kind === "fill" && p.coin && p.at_ms > now - MINUTE_MS) this.fills.set(`${p.seq} ${p.at_ms}`, { bot: row.id, coin: p.coin, at_ms: p.at_ms, maker: p.maker });
      }
      const orders = row.state?.orders;
      if (!orders) continue;
      const found = new Map<string, BotOrder[]>();
      for (const o of orders) {
        const key = `${row.id} ${o.coin} ${o.buy ? "buy" : "sell"}`;
        found.set(key, [...(found.get(key) ?? []), o]);
      }
      for (const [key, list] of found) this.sides.set(key, { bot: row.id, at: now, orders: list });
    }
    for (const [key, f] of this.fills) if (f.at_ms <= now - MINUTE_MS || f.at_ms > now + MINUTE_MS || !here.has(f.bot)) this.fills.delete(key);
    for (const [key, s] of this.sides) if (now - s.at > HOLD_MS || now < s.at || !here.has(s.bot)) this.sides.delete(key);
    for (const id of [...this.whole.keys()])
      if (!here.has(id)) {
        this.whole.delete(id);
        this.newest.delete(id);
      }
  }

  /** The fills of `coin` in the last minute, of every bot. */
  filled(coin: string): SeenFill[] {
    return [...this.fills.values()].filter((f) => f.coin === coin);
  }

  /** Whether the count of the last minute may be short: a bot of these has events of the minute that were never seen. */
  short(bots: readonly number[], now: number): boolean {
    return bots.some((id) => (this.whole.get(id) ?? 0) > now - MINUTE_MS);
  }

  /** What a bot has resting, with the sides held for a moment: the orders of this look, and those of a side this look found empty. */
  resting(bot: number): BotOrder[] {
    return [...this.sides.values()].filter((s) => s.bot === bot).flatMap((s) => s.orders);
  }

  /** The rows with their orders as `resting` gives them; a row the desk sent no orders of stays as it is. */
  held<T extends Row>(rows: readonly T[]): T[] {
    return rows.map((row) => (row.state?.orders ? ({ ...row, state: { ...row.state, orders: this.resting(row.id) } } as T) : row));
  }
}

/** The screen's one memory: it lives while the page does, so leaving BOTS for Trading and coming back does not start the minute again. */
export const botsMinute = new BotsMinute();
