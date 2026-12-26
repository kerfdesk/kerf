// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The info line of the active chart (src/chartInfo.ts): funding per hour and its countdown, the 24h volume and the live spread, one
// line under the candle readout that keeps as many of them as the chart's width holds. It is its own component with its own
// one-second clock and its own small selectors, so a book frame re-renders only the spread, only when it changes at one
// decimal, and the chart around it is not re-rendered at all.

import { useEffect, useState } from "react";
import { fitInfo, infoItems, msToNextFunding, spreadBpsOf } from "../chartInfo";
import { cx } from "../format";
import { useStore } from "../store";

const TONE = { up: "text-bid", down: "text-ask", text: "text-fg", warn: "text-amber" } as const;

/** `room`: the width the line may take, px. */
export function ChartInfo(props: { coin: string; room: number }) {
  const { coin } = props;
  const market = useStore((s) => s.marketByCoin.get(coin));
  const spot = market?.kind === "spot";
  const funding = spot || !market ? null : market.funding;
  const volume = market?.volume ?? null;
  // the spread of the book the page has (the selected market's): rounded to a tenth, so a frame that does not change it renders nothing
  const spread = useStore((s) => {
    const book = s.book && s.book.coin === coin ? s.book : null;
    if (!book || book.bids.length === 0 || book.asks.length === 0) return null;
    const bps = spreadBpsOf(Number(book.bids[0][0]), Number(book.asks[0][0]));
    return bps === null ? null : Math.round(bps * 10) / 10;
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (funding === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [funding === null]);
  const items = fitInfo(infoItems({ funding, volume, spreadBps: spread, msToFunding: funding === null ? null : msToNextFunding(now) }), props.room);
  if (items.length === 0) return null;
  return (
    <div className="num pointer-events-none flex max-w-full items-center gap-x-2.5 overflow-hidden whitespace-nowrap rounded-[2px] bg-ink-850/85 px-1 text-read leading-[14px] text-fg-dim" data-chart-info={items.map((item) => item.id).join(",")} data-public>
      {items.map((item) => (
        <span key={item.id} className="shrink-0" title={item.title} data-chart-info-item={item.id}>
          <span className="text-fg-faint">{item.label}</span> <span className={cx(TONE[item.tone])}>{item.value}</span>
        </span>
      ))}
    </div>
  );
}
