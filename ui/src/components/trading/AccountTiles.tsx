// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The account at the foot of the order ticket (v1.3.1): equity, unrealized, margin used and the maker share of today, a line each. Each is a figure
// the desk holds: the account's value (`session.account_value`), the margin the open positions hold (`margin_used` of each) as a share of it, the
// unrealized P&L of the open positions, and the share of the day's volume that filled as a maker (the journal's analytics for Today, asked once
// a minute at most, because the core reads the whole journal for it). A figure the core has not sent is a dash.

import { useEffect, useRef, useState } from "react";
import { useDesk } from "../../deskShell";
import { fmtPnlUsd, fmtUsd, pnlTone } from "../../format";
import { analyticsUrl } from "../../analytics";
import { shareHidesAmounts } from "../../shareMode";
import { get, useStore } from "../../store";
import type { Analytics } from "../../types";
import { accountUnread, equityTitle, usableEquity } from "../../unifiedAccount";
import { FigureRow } from "../ticket/LeanParts";

const EVERY_MS = 60_000;

/** The share of today's volume that filled as a maker (percent), null until the journal has answered or while there is no volume. */
function useMakerShareToday(startH: number): number | null {
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const [share, setShare] = useState<number | null>(null);
  /** the day last asked about, when, and whether it had a figure: an answer that comes after the next fill still counts, one of another day does not */
  const last = useRef({ startH: Number.NaN, at: 0, figure: false });
  useEffect(() => {
    let timer = 0;
    const ask = () => {
      last.current = { startH, at: Date.now(), figure: last.current.startH === startH && last.current.figure };
      get<Analytics>(analyticsUrl("today", startH))
        .then((data) => {
          if (last.current.startH !== startH) return;
          last.current.figure = data.metrics.maker_pct != null;
          setShare(data.metrics.maker_pct ?? null);
        })
        .catch(() => undefined);
      timer = window.setTimeout(ask, EVERY_MS);
    };
    // the first fill of the day and one after a quiet minute ask at once; the ones that follow wait for the minute to end (a bot's fills would have
    // the file read for each)
    const wait = last.current.startH === startH && last.current.figure ? last.current.at + EVERY_MS - Date.now() : 0;
    if (wait <= 0) ask();
    else timer = window.setTimeout(ask, Math.min(wait, EVERY_MS));
    return () => window.clearTimeout(timer);
  }, [startH, fills]);
  return share;
}

export function AccountRows() {
  const desk = useDesk();
  const equity = useStore((s) => usableEquity(s.state?.session.account_value));
  const unread = useStore((s) => accountUnread(s.hello, s.state));
  const positions = useStore((s) => s.state?.positions);
  const mode = useStore((s) => s.hello?.exec_mode);
  const account = useStore((s) => s.hello?.account);
  const maker = useMakerShareToday(desk.dayStartH);
  if (shareHidesAmounts()) return null;
  const open = (positions ?? []).filter((p) => Number(p.szi) !== 0);
  const margins = open.map((p) => p.margin_used).filter((m): m is number => m != null && Number.isFinite(m));
  // a margin figure of every open position, or none: a sum over some of them would say less than the account holds
  const blind = unread && mode === "live" && open.length === 0; // no word on the account yet: zeros would be one
  const margin = blind ? null : open.length === 0 ? 0 : margins.length === open.length ? margins.reduce((sum, m) => sum + m, 0) : null;
  const upnl = open.reduce((sum, p) => sum + (typeof p.upnl === "number" && Number.isFinite(p.upnl) ? p.upnl : 0), 0);
  const marginPct = margin != null && equity != null && equity > 0 ? (margin / equity) * 100 : null;
  return (
    <div className="shrink-0 border-t border-line pt-2" data-account-tiles>
      <div className="pb-0.5 text-read text-fg-faint">Account</div>
      <FigureRow label="Equity" title={equityTitle(mode, account)} data={{ "data-account-tile": "equity" }}>
        {equity != null ? fmtUsd(equity) : unread ? "reading…" : "—"}
      </FigureRow>
      <FigureRow label="Unrealized" tone={pnlTone(upnl)} title="The unrealized P&L of the open positions" data={{ "data-account-tile": "unrealized" }}>
        {blind ? "—" : fmtPnlUsd(upnl)}
      </FigureRow>
      <FigureRow label="Margin used" title="The margin the open positions hold, and its share of the account's value" data={{ "data-account-tile": "margin" }}>
        {margin != null ? fmtUsd(margin) : "—"}
        {marginPct != null && <span className="text-fg-faint"> {marginPct.toFixed(0)}%</span>}
      </FigureRow>
      <FigureRow label="Maker share today" tone={maker != null ? undefined : "text-fg-faint"} title="The share of today's volume that was filled as a maker (the journal, the day as the desk counts it)" data={{ "data-account-tile": "maker" }}>
        {maker != null ? `${maker.toFixed(0)}%` : "no fills yet"}
      </FigureRow>
    </div>
  );
}
