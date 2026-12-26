// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The market of TRADING in one line over the panels (v1.3.1): the market (a press opens the list of markets under it, MarketsMenu.tsx), its price, the day's move, the
// funding with the minutes to the next hour, the day's volume and the spread; at the right the Layout button. It was in the desk's bar until 1.3.0;
// the bar is the same on every screen now. What does not fit whole wraps out of sight: a figure is there or it is not, never cut in half. While
// the prices are old (no link, or a silent feed) they are grey.

import type { ReactNode } from "react";
import { marketName } from "../../carry";
import { cx, fmtBps, fmtCompact, fmtPct, fmtTickPx, pxAlone } from "../../format";
import { feedIsOld } from "../../linkLost";
import { post, useStore } from "../../store";
import { toastError } from "../../toast";
import { addPanel } from "../../workspace";
import { LayoutMenu } from "./LayoutMenu";
import { MarketButton } from "./MarketsMenu";

/** The prices on the desk are old: the page has lost the engine, or the engine hears nothing from the exchange. */
export function usePricesOld(): boolean {
  return useStore((s) => (s.hello !== null && s.link !== "open") || feedIsOld(s.state?.feed));
}

function Figure(props: { label: string; children: ReactNode; tone?: string; width: string; data: string; title?: string }) {
  return (
    <span className="flex h-9 shrink-0 flex-col justify-center" title={props.title} data-market-figure={props.data}>
      <span className="text-caption text-fg-faint">{props.label}</span>
      {/* the figure keeps its width: a digit more never moves its neighbours */}
      <span className={cx("num text-read", props.width, props.tone ?? "text-fg")}>{props.children}</span>
    </span>
  );
}

export function MarketStrip() {
  const coin = useStore((s) => s.state?.selected.coin) ?? "";
  const market = useStore((s) => (coin ? s.marketByCoin.get(coin) : undefined));
  const mid = useStore((s) => (coin ? s.mids[coin] : undefined));
  const ctx = useStore((s) => s.state?.selected.ctx ?? null);
  const spread = useStore((s) => {
    const book = s.book?.coin === coin ? s.book : null;
    const bid = Number(book?.bids[0]?.[0]);
    const ask = Number(book?.asks[0]?.[0]);
    return bid > 0 && ask > 0 ? fmtBps(((ask - bid) / ((ask + bid) / 2)) * 10_000, 1) : "—";
  });
  const old = usePricesOld();
  const px = mid && mid > 0 ? mid : market?.mark;
  const move = px && market && market.prev_day > 0 ? (px / market.prev_day - 1) * 100 : null;
  const funding = ctx?.funding ?? market?.funding;
  const perp = market?.kind !== "spot";
  // funding is paid on the hour of UTC: in a zone off the whole hour (India, Nepal) the minutes of the wall clock are not the ones left
  const minutes = 60 - new Date().getUTCMinutes();
  return (
    <section className="market-strip" aria-label="Market" data-market-strip data-public="" data-old={old || undefined}>
      <MarketButton
        coin={coin}
        name={coin ? marketName(coin, market) : ""}
        label={coin ? `Market ${marketName(coin, market)}: choose another` : "Choose a market"}
        title="Choose the market of the desk"
        className="inline-flex h-8 min-w-0 shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap rounded-ctl border border-ink-600 bg-ctl px-2.5 hover:border-ink-550 hover:bg-ink-650"
        data={{ "data-desk-market": coin }}
        onChoose={(next) => void post("/api/select", { coin: next }).catch((error) => toastError(`Market ${next} not selected`, error))}
        onKeep={() => void addPanel("markets")}
      >
        <span className="max-w-[160px] truncate text-hero-sm font-semibold text-fg-strong">{coin ? marketName(coin, market) : "Market"}</span>
      </MarketButton>
      <div className="flex h-9 min-w-0 flex-1 flex-wrap items-center gap-x-6 overflow-hidden whitespace-nowrap">
        <span className={cx("num flex h-9 min-w-[72px] shrink-0 items-center text-hero font-semibold", old || move === null ? "text-fg-faint" : move >= 0 ? "text-bid" : "text-ask")} data-desk-market-price>
          {px && px > 0 ? pxAlone(fmtTickPx(px, market?.sz_decimals ?? 2, market?.px_max_decimals), market?.quote) : "—"}
        </span>
        <Figure label="24h" width="min-w-[52px]" data="day" tone={old || move === null ? "text-fg-faint" : move >= 0 ? "text-bid" : "text-ask"}>
          {move === null ? "—" : fmtPct(move)}
        </Figure>
        {perp && (
          <Figure label={`Funding, next in ${minutes} min`} width="min-w-[60px]" data="funding" tone={old ? "text-fg-faint" : undefined} title="The funding rate of this hour. A positive rate: longs pay shorts.">
            {funding == null ? "—" : `${(funding * 100).toFixed(4)}%`}
          </Figure>
        )}
        <Figure label="Volume" width="min-w-[52px]" data="volume" tone={old ? "text-fg-faint" : undefined} title="Traded in the last 24 hours, in dollars">
          {market ? `$${fmtCompact(market.volume)}` : "—"}
        </Figure>
        <Figure label="Spread" width="min-w-[52px]" data="spread" tone={old ? "text-fg-faint" : undefined} title="Best ask less best bid, in hundredths of a percent of the price">
          {spread === "—" ? spread : `${spread.replace(/\s*bps$/, "")} bps`}
        </Figure>
      </div>
      <LayoutMenu />
    </section>
  );
}
