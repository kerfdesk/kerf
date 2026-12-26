// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The risk columns of the positions table: margin mode, margin, liquidation price and the ADL
// rank, as the core sends them. No DOM and no React in here, so it is tested on its own
// (tests/positions.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtFixed, fmtPct, fmtTickPx, fmtUsd, pxAlone } from "./format.ts";
import { unifiedLiquidation } from "./unifiedAccount.ts";
import type { Position } from "./types";

/**
 * What the ADL rank is and is not. Hyperliquid deleverages the users in profit with the highest
 * index first and does not publish that queue: the rank is among the account's own positions.
 */
export const ADL_NOTE =
  "ADL (est.): an estimate, not Hyperliquid's queue. Formula: index = (mark / entry) x (notional / account value) for a long, (entry / mark) x (notional / account value) for a short. Hyperliquid ranks the users in profit by this index and deleverages the highest first; it does not publish the queue, so this is the rank among your own positions in profit, 1 = deleveraged first.";

/** The column's header: always marked as an estimate. */
export const ADL_LABEL = "ADL (est.)";

export interface RiskCell {
  text: string;
  title: string;
}

/** The ADL column: the rank, with the index and the honest note in the tooltip. Not in the queue (or no index yet) is a word, never a dash. */
export function adlCell(position: Pick<Position, "adl_rank" | "adl_index">): RiskCell {
  const index = position.adl_index;
  if (position.adl_rank != null) {
    return { text: String(position.adl_rank), title: `ADL (est.) rank ${position.adl_rank} among your positions in profit · index ${fmtFixed(index ?? null, 4)}\n${ADL_NOTE}` };
  }
  if (index != null) {
    return { text: "none", title: `ADL (est.): not in profit, so not in the ADL queue · index ${fmtFixed(index, 4)}\n${ADL_NOTE}` };
  }
  return { text: "none yet", title: `ADL (est.): no index yet, it needs the account's value, which KERF has not read yet.\n${ADL_NOTE}` };
}

/** "10x cross" / "5x isolated"; null when the core did not say. */
export function marginModeCell(position: Pick<Position, "leverage" | "cross">): RiskCell | null {
  if (position.leverage == null && position.cross == null) return null;
  const mode = position.cross == null ? "" : position.cross ? "cross" : "isolated";
  const leverage = position.leverage != null ? `${position.leverage}x` : "";
  return {
    text: [leverage, mode].filter(Boolean).join(" "),
    title:
      position.cross == null
        ? "leverage of the position"
        : position.cross
          ? "Cross margin: the whole account's equity backs this position and the other cross ones"
          : "Isolated margin: only the margin put on this position can be lost with it",
  };
}

/** "margin $149.77": what the position holds. */
export function marginUsedCell(position: Pick<Position, "margin_used">): RiskCell | null {
  if (position.margin_used == null || !Number.isFinite(position.margin_used)) return null;
  return { text: `margin ${fmtUsd(position.margin_used)}`, title: `Margin held by this position: ${fmtUsd(position.margin_used)} (the exchange's figure live, notional over leverage on paper)` };
}

/**
 * "liq 58.210" and how far it is from the mark. While the core has no liquidation price the cell is empty (a paper session has none), except on
 * a unified / portfolio margin account (`pooled`): there Hyperliquid reports none because the whole balance margins the position, and the cell
 * says "unified (no isolated liq)" and why.
 */
export function liquidationCell(position: Pick<Position, "liquidation_px" | "mark_px">, szDecimals: number, pxMax?: number, pooled = false): RiskCell | null {
  const liq = position.liquidation_px;
  if (liq == null || !Number.isFinite(liq) || !(liq > 0)) return unifiedLiquidation(liq, pooled);
  const mark = position.mark_px;
  const away = mark != null && mark > 0 ? ` · ${fmtPct(((liq - mark) / mark) * 100, 2)} from the mark` : "";
  return { text: `liq ${pxAlone(fmtTickPx(liq, szDecimals, pxMax))}`, title: `Liquidation price ${pxAlone(fmtTickPx(liq, szDecimals, pxMax))}${away}` };
}
