// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The footprint as a table: the newest candles on show as columns, their price rows as rows (sell x
// buy at each), and the totals under them: volume, delta and the highest and lowest point the
// running delta reached. It reads what the chart read from the desk's own recording; a candle the
// recording did not cover has no column, and the first time it covers is said.

import { useMemo } from "react";
import type { FootSnapshot } from "../chartView";
import { deskMinute, useDeskZone } from "../deskTime";
import { sizeText } from "../flow";
import { footprintTable, tableTotals } from "../footprintStats";
import { cx, fmtFixed, pxDecimals } from "../format";

/** The newest candles the table holds as columns. */
export const TABLE_COLUMNS = 30;

const signed = (value: number) => (value === 0 ? "0" : `${value > 0 ? "+" : "-"}${sizeText(value)}`);

export function FootprintTable(props: { snapshot: FootSnapshot | null; footprint: boolean; recording: boolean | null }) {
  const { snapshot } = props;
  useDeskZone();
  const table = useMemo(() => (snapshot ? footprintTable(snapshot.bars.slice(-TABLE_COLUMNS), snapshot.swings, snapshot.bucket) : null), [snapshot]);
  if (!props.footprint) {
    return (
      <div className="mx-2 mb-1 rounded-[2px] border border-line px-2 py-1 text-read text-fg-faint" data-footprint-table="off">
        Footprint table: switch Footprint on in Flow, it is that view's candles as a table.
      </div>
    );
  }
  if (!table || !snapshot) {
    return (
      <div className="mx-2 mb-1 rounded-[2px] border border-line px-2 py-1 text-read text-fg-faint" data-footprint-table="empty">
        {props.recording === false ? "Footprint table: the recording is off, there is nothing to tabulate. Start the recording in SETUP." : "Footprint table: the desk recorded no trades in the range on show."}
      </div>
    );
  }
  const price = (level: number) => fmtFixed(level, pxDecimals(level, snapshot.szDecimals, snapshot.pxMax));
  const first = table.columns[0].t;
  const partial = snapshot.start !== null && snapshot.start > first;
  const totals = tableTotals(table.columns);
  return (
    <div className="mx-2 mb-1 rounded-[2px] border border-line" data-footprint-table="on" data-table-columns={table.columns.length} data-table-rows={table.levels.length}>
      <div className="flex flex-wrap items-center gap-x-3 px-2 py-0.5 text-read text-fg-faint">
        <span className="font-semibold text-fg">Footprint table</span>
        <span>
          {table.columns.length} candles · rows of {price(table.bucket)} · bid x ask: the selling at the bid x the buying at the ask
        </span>
        <span className="num">
          volume {sizeText(totals.volume)} · delta <span className={totals.delta >= 0 ? "text-bid" : "text-ask"}>{signed(totals.delta)}</span>
        </span>
        {partial && snapshot.start !== null && <span className="text-amber">recorded from {deskMinute(snapshot.start)}: earlier candles are not in the table</span>}
        {table.cut && <span className="text-amber">only the rows nearest the newest candle's point of control are shown</span>}
      </div>
      <div className="max-h-[210px] overflow-auto" data-scroll-x>
        <table className="num w-max border-collapse text-read leading-[14px]">
          <thead>
            <tr className="sticky top-0 z-[1] bg-ink-850">
              <th className="sticky left-0 z-[2] bg-ink-850 px-2 py-0.5 text-right font-normal text-fg-faint">Price</th>
              {table.columns.map((column) => (
                <th key={column.t} className="whitespace-nowrap px-2 py-0.5 text-center font-normal text-fg-dim">
                  {deskMinute(column.t)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.levels.map((level, row) => (
              <tr key={level}>
                <td className="sticky left-0 z-[1] bg-ink-850 px-2 text-right text-fg-dim">{price(level)}</td>
                {table.columns.map((column, col) => {
                  const cell = table.cells[row][col];
                  if (!cell) return <td key={column.t} className="px-2" />;
                  return (
                    <td
                      key={column.t}
                      className={cx("whitespace-nowrap px-2 text-center", cell.stackSell && "border-l-2 border-ask", cell.stackBuy && "border-r-2 border-bid", cell.poc && "shadow-[inset_0_0_0_1px_rgb(var(--k-bright))]")}
                      data-cell-imbalance={cell.buyImbalance ? "buy" : cell.sellImbalance ? "sell" : undefined}
                      data-cell-stack={cell.stackBuy ? "buy" : cell.stackSell ? "sell" : undefined}
                    >
                      <span className={cx(cell.sellImbalance ? "bg-ask/40 font-bold text-fg" : "text-fg-dim")}>{sizeText(cell.sell)}</span>
                      <span className="text-fg-faint"> x </span>
                      <span className={cx(cell.buyImbalance ? "bg-bid/40 font-bold text-fg" : "text-fg-dim")}>{sizeText(cell.buy)}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          <tfoot className="sticky bottom-0 z-[1]">
            {[
              { label: "Volume", value: (column: (typeof table.columns)[number]) => sizeText(column.volume), tone: () => "text-fg" },
              { label: "Delta", value: (column: (typeof table.columns)[number]) => signed(column.delta), tone: (column: (typeof table.columns)[number]) => (column.delta >= 0 ? "text-bid" : "text-ask") },
              { label: "Max delta", value: (column: (typeof table.columns)[number]) => (column.maxDelta === null ? "-" : signed(column.maxDelta)), tone: () => "text-fg-dim" },
              { label: "Min delta", value: (column: (typeof table.columns)[number]) => (column.minDelta === null ? "-" : signed(column.minDelta)), tone: () => "text-fg-dim" },
            ].map((line) => (
              <tr key={line.label} className="bg-ink-850" data-table-total={line.label}>
                <td className="sticky left-0 z-[1] bg-ink-850 px-2 text-right text-fg-faint">{line.label}</td>
                {table.columns.map((column) => (
                  <td key={column.t} className={cx("whitespace-nowrap bg-ink-850 px-2 text-center", line.tone(column))} title={column.maxDelta === null && line.label.endsWith("delta") && line.label !== "Delta" ? "the trades of this candle were not read (zoom in)" : undefined}>
                    {line.value(column)}
                  </td>
                ))}
              </tr>
            ))}
          </tfoot>
        </table>
      </div>
    </div>
  );
}
