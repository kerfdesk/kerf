// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the live numbers of an R:R box need to know of the account, read from the page's state: the fee rates of the box's
// market (the exchange's maker and taker rates the page already holds, with KERF's builder fee at the account's tier), the
// equity a risk in percent is taken of, the position open on the market and the margin it runs on. The page hands the tier's
// builder fee in (`feeBpsFor(tier, growth)` of src/feeTier.ts), so this file reads nothing and is tested on its own
// (tests/rr-live.test.mjs).

import { exitFeesOf } from "./chartTrade.ts";
import type { FeeRates, MarginInput, PositionNow } from "./rrLive.ts";
import type { Hello, Market, State } from "./types.ts";
import { toNumber } from "./unifiedAccount.ts";

export interface RiskContext {
  rates: FeeRates;
  /** the account's value, USD: a risk in percent is taken of it */
  equity: number | null;
  position: PositionNow | null;
  margin: MarginInput;
  szDecimals: number;
}

export interface RiskContextInput {
  coin: string;
  market: Pick<Market, "growth_mode" | "max_leverage" | "sz_decimals" | "taker_bps" | "maker_bps" | "builder_bps"> | undefined;
  marketByCoin: ReadonlyMap<string, Pick<Market, "max_leverage">>;
  hello: Pick<Hello, "fees" | "builder"> | null | undefined;
  state: Pick<State, "positions" | "selected" | "session"> | null | undefined;
  /** KERF's builder fee on this market at the account's tier, bps (the page's `feeBpsFor(useFeeTier(), growth)`) */
  builderBps: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The context of a box on `coin`, or null while the page does not know the exchange's rates yet. */
export function riskContext(input: RiskContextInput): RiskContext | null {
  const exit = exitFeesOf(input.market as Parameters<typeof exitFeesOf>[0], input.hello);
  if (!exit || !input.market) return null;
  const state = input.state ?? null;
  const open = state?.positions.find((position) => position.coin === input.coin && Number(position.szi) !== 0) ?? null;
  const selected = state && state.selected.coin === input.coin ? state.selected.leverage : null;
  const equity = state?.session.account_value ?? null;
  // what the account has free to margin (the core's figure of the account's mode), to the cent: the box judges its order's margin against it
  const withdrawable = toNumber(state?.session.withdrawable);
  const freeUsd = withdrawable === null ? null : Math.round(withdrawable * 100) / 100;
  // the header's leverage before the exchange has named it ("unread") is a guess: no margin is counted at it
  const leverage = open?.leverage ?? (selected && selected.source !== "unread" ? selected.value : null);
  const cross = open?.cross ?? selected?.cross ?? true;
  // the maintenance margin the other positions hold back from a cross account: their value over twice their market's top leverage
  let others = 0;
  // and how many of them stand on cross margin, as this one would: they all draw on the same account value
  let otherCross = 0;
  for (const position of state?.positions ?? []) {
    if (position.coin === input.coin || Number(position.szi) === 0) continue;
    const top = input.marketByCoin.get(position.coin)?.max_leverage;
    const value = Math.abs(position.notional ?? 0);
    if (finite(top) && top >= 1 && finite(value)) others += value / (2 * top);
    if (position.cross === true) otherCross += 1;
  }
  return {
    rates: { makerBps: exit.makerBps, takerBps: exit.takerBps, builderBps: input.builderBps },
    equity: finite(equity) && equity > 0 ? equity : null,
    position: open ? { szi: Number(open.szi), entryPx: open.entry_px, markPx: finite(open.mark_px) && open.mark_px > 0 ? open.mark_px : null, liquidationPx: finite(open.liquidation_px) && open.liquidation_px > 0 ? open.liquidation_px : null } : null,
    margin: { leverage: finite(leverage) && leverage >= 1 ? leverage : null, maxLeverage: finite(input.market.max_leverage) && input.market.max_leverage >= 1 ? input.market.max_leverage : null, cross: Boolean(cross), accountValue: finite(equity) && equity > 0 ? equity : null, otherMaintenanceUsd: others, crossShared: cross ? otherCross + 1 : 0, freeUsd },
    szDecimals: input.market.sz_decimals,
  };
}
