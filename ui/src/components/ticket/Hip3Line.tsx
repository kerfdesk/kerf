// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The line of a HIP-3 market in the ticket: whether its base market looks closed, the spread against what is usual for it and the
// other deployers of the same contract. One press opens the facts (who lists it, what the price follows, the room under the
// open-interest cap, the fees) and the comparison of the venues by the whole cost of this order. It holds nothing back: the HIP-3 Guard does.

import { useState } from "react";
import { cx, fmtBps, fmtCompact, fmtSignedBps, shortAddr } from "../../format";
import { capOf, hip3Facts, hip3Summary } from "../../hip3Line";
import { post, useStore } from "../../store";
import { toastError } from "../../toast";
import type { VenuesView } from "../../types";

function VenueTable(props: { view: VenuesView }) {
  const { view } = props;
  const rows = [...view.rows].sort((a, b) => a.cost.total_bps - b.cost.total_bps);
  return (
    <table className="w-full" data-hip3-venues>
      <thead>
        <tr>
          <th className="th">Venue</th>
          <th className="th text-right" title={view.taker ? "A market order of this size: the average price it pays now against this market's mid, the taker fee and the next funding hour" : "A resting order: its price against this market's, the maker fee and the next funding hour"}>
            Cost
          </th>
          <th className="th text-right">Fee</th>
          <th className="th text-right">Spread</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.coin} data-hip3-venue={row.coin}>
            <td className={cx("td", row.current ? "text-fg-strong" : "text-fg")}>{row.coin}</td>
            <td className="td text-right" title={`Price ${fmtSignedBps(row.cost.price_bps, 1)}, fee ${fmtSignedBps(row.cost.fee_bps, 1)}, next funding ${fmtSignedBps(row.cost.funding_bps, 1)}`}>
              {fmtSignedBps(row.cost.total_bps, 1)}
            </td>
            <td className="td text-right">{fmtBps(row.cost.fee_bps, 1)}</td>
            <td className="td text-right">{fmtBps(row.spread_bps, 1)}</td>
            <td className="td text-right">
              {row.current ? (
                <span className="text-fg-faint">here</span>
              ) : (
                <button type="button" className="font-semibold text-fg underline hover:text-fg-strong" onClick={() => post("/api/select", { coin: row.coin }).catch((e) => toastError(`Not switched to ${row.coin}`, e))}>
                  Switch
                </button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Hip3Line(props: { coin: string; venues: VenuesView | null }) {
  const [open, setOpen] = useState(false);
  const hip3 = useStore((s) => (s.state?.selected.coin === props.coin ? s.state.selected.hip3 : null));
  if (!hip3) return null;
  const summary = hip3Summary(hip3);
  const advice = props.venues?.advice;
  const others = (props.venues?.rows.length ?? 1) - 1;
  const cap = capOf(hip3);
  return (
    <div className="rounded-card border border-line bg-ink-900/40 text-read" data-hip3-line={hip3.oracle.base}>
      <button type="button" className="flex w-full items-center gap-2 px-2 py-1 text-left" aria-expanded={open} onClick={() => setOpen(!open)} title="What this HIP-3 market is and what it costs on each deployer">
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold text-fg">{hip3.dex}</span>
          <span className={cx("ml-1.5", summary.baseTone === "amber" ? "text-amber" : "text-fg-dim")}>{summary.base}</span>
          <span className={cx("num ml-1.5", summary.spreadTone === "amber" ? "text-amber" : "text-fg-dim")}>{summary.spread}</span>
        </span>
        {others > 0 && <span className={cx("num shrink-0", advice ? "font-semibold text-fg" : "text-fg-faint")}>{advice ? `${advice.coin.split(":")[0]} −${advice.saves_bps.toFixed(1)} bps` : `${others} more`}</span>}
        <span className="shrink-0 text-fg-faint" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {hip3.warnings.map((warning) => (
        <p key={warning.slice(0, 12)} className="px-2 pb-1 leading-snug text-amber" role="status" data-hip3-warning>
          {warning}
        </p>
      ))}
      {open && (
        <div className="space-y-1.5 border-t border-line px-2 py-1.5" data-hip3-facts>
          {hip3.about && <p className="leading-snug text-fg-dim">{hip3.about}</p>}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
            <dt className="text-fg-faint">Listed by</dt>
            <dd className="text-fg" title={hip3.deployer ?? undefined}>
              {hip3.dex_name || hip3.dex}
              {hip3.deployer && <span className="num ml-1.5 text-fg-faint">{shortAddr(hip3.deployer)}</span>}
            </dd>
            {hip3Facts(hip3).map(([name, text]) => (
              <div key={name} className="contents">
                <dt className="text-fg-faint">{name}</dt>
                <dd className="num text-fg">{text}</dd>
              </div>
            ))}
            {cap && (
              <>
                <dt className="text-fg-faint">Open interest</dt>
                <dd className={cx("num", cap.used >= 0.9 ? "text-amber" : "text-fg")} title="At the cap the exchange refuses orders that raise the open interest">
                  ${fmtCompact(cap.oi)} of ${fmtCompact(cap.cap)} ({Math.round(cap.used * 100)}%)
                </dd>
              </>
            )}
          </dl>
          {props.venues && props.venues.rows.length > 1 ? <VenueTable view={props.venues} /> : <p className="text-fg-faint">{props.venues ? "No other deployer lists this contract with a live book." : "Enter a size to compare the deployers of this contract."}</p>}
        </div>
      )}
    </div>
  );
}
