// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "Liq" of the ticket: where the position of this market would be liquidated once the order is filled, in price, percent and dollars.
// Always on screen for a perp. And the note of a stop that stands within two spreads (src/liqEstimate.ts).

import { cx } from "../../format";
import { liqText, liquidationAfter, paperMargins, stopTooNear } from "../../liqEstimate";
import { useStore } from "../../store";
import { usableEquity } from "../../unifiedAccount";
import { FigureRow } from "./LeanParts";

const TONE = { plain: "text-fg", dim: "text-fg-dim", warn: "text-amber" } as const;

export function LiqLine(props: { coin: string; isBuy: boolean; size: number; price: number | null; reduceOnly: boolean; leverage: number | null; cross: boolean; className?: string; /** the new desk: a line of the figures under the button */ row?: boolean }) {
  const positions = useStore((s) => s.state?.positions);
  const equity = useStore((s) => usableEquity(s.state?.session.account_value));
  const markets = useStore((s) => s.marketByCoin);
  const mode = useStore((s) => s.hello?.exec_mode);
  const account = useStore((s) => s.hello?.account);
  const market = markets.get(props.coin);
  if (!market || market.kind === "spot") return null;
  // in PAPER the row of Positions says the same number (src/liqEstimate.ts, paperLiquidation)
  const book = mode === "live" ? { positions: positions ?? [], equity } : paperMargins(positions ?? [], equity, mode === "paper" && !!account);
  const liq = liquidationAfter({ ...props, price: props.price ?? 0, ...book, maxLeverage: (coin) => markets.get(coin)?.max_leverage ?? null });
  const said = liqText(liq, market.sz_decimals, market.px_max_decimals);
  if (props.row)
    return (
      <FigureRow label="Liquidation" title={said.title} tone={TONE[said.tone]} data={{ "data-ticket-liq": liq?.kind ?? "" }}>
        {said.text}
      </FigureRow>
    );
  return (
    <div className={cx("num flex min-h-4 items-center gap-2 whitespace-nowrap text-read", props.className)} data-ticket-liq={liq?.kind ?? ""} title={said.title}>
      <span className="label shrink-0">Liq</span>
      <span className={cx("min-w-0 truncate", TONE[said.tone])}>{said.text}</span>
    </div>
  );
}

export function StopNote(props: { stopBps: number | null; halfSpreadBps: number | null | undefined }) {
  const note = stopTooNear(props.stopBps, props.halfSpreadBps);
  return note ? (
    <p className="text-read leading-snug text-amber" role="status" data-stop-near>
      {note}
    </p>
  ) : null;
}
