// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { cx } from "../format";
import { ledgerCells, pairLedger } from "../pairLedger";
import type { Pair } from "../types";

function tone(value: number | null): string {
  return value == null || value === 0 ? "text-fg-strong" : value > 0 ? "text-bid" : "text-ask";
}

/**
 * A compact tile of a stat row: its name in the faint level, its value brighter and in the data font. The tile is as tall as one name
 * and one value, so a value that changes never moves the tiles around it.
 */
export function StatTile(props: { label: string; children: ReactNode; title?: string; valueClass?: string; className?: string }) {
  return (
    <div className={cx("min-w-0 rounded-ctl border border-line bg-ink-900 px-2 py-1", props.className)} title={props.title}>
      <div className="truncate text-read text-fg-faint" title={props.label}>
        {props.label}
      </div>
      <div className={cx("num truncate text-read", props.valueClass ?? "text-fg-strong")}>{props.children}</div>
    </div>
  );
}

/** Spread PnL, funding accrued, fees and the net of a pair, and the funding APR it realized. */
export function PairLedgerLine(props: { pair: Pair; carry: boolean; now: number; aprNowPct: number | null }) {
  const ledger = pairLedger(props.pair, props.now);
  const cells = ledgerCells(ledger, props.carry, props.aprNowPct);
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(108px,1fr))] gap-1.5" data-pair-ledger>
      <StatTile label="Spread PnL" title="Price PnL of both legs, before fees and funding" valueClass={tone(ledger.spreadUsd)}>
        {cells.spread}
      </StatTile>
      <StatTile label="Funding accrued" title={cells.fundingTitle} valueClass={tone(ledger.fundingUsd)}>
        {cells.funding}
      </StatTile>
      <StatTile label="Fees" title={`Fees paid: ${cells.split}`}>
        {cells.fees}
      </StatTile>
      <StatTile label={props.carry ? "Net carry PnL" : "Net PnL"} title="Spread PnL minus fees plus funding" valueClass={cx("font-semibold", tone(ledger.netUsd))}>
        {cells.net}
      </StatTile>
      <StatTile label="Fees by leg" title="Fees by leg; the builder's part of both legs on its own" className="col-span-2">
        {cells.split}
      </StatTile>
      <StatTile label="Realized funding" title={cells.realizedTitle} className="col-span-2">
        {cells.realized}
      </StatTile>
    </div>
  );
}
