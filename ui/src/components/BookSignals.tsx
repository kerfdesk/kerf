// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The strip under the order book card's title: the order book imbalance as one bar with the bid
// share on the left in the bid colour and the ask share on the right in the ask colour, both as
// numbers on the bar, and (where the card has the room) VPIN with its bucket count and a badge
// while a side is absorbing the flow. The numbers are the core's (`state.micro`); the shares are
// src/book.ts. The strip has one height whatever it shows, so the card never changes size, and
// the bar moves with a short ease instead of jumping.

import { obiShare } from "../book";
import { cx } from "../format";
import { signalsTitle, vpinGauge } from "../microflow";
import { useMicro, VpinMeter } from "./FlowSignals";

/** The height of the strip (MarketPanel counts the book's levels with it). */
export const BOOK_SIGNALS_PX = 22;

/**
 * `flow`: the strip also carries VPIN and the absorption badge (the cockpit modes and the pop-out).
 * Without it the strip is the imbalance bar alone, as wide as the card.
 */
export function BookSignals(props: { coin: string; flow: boolean }) {
  const micro = useMicro(props.coin);
  const share = obiShare(micro?.obi);
  const gauge = vpinGauge(micro);
  const absorbing = micro?.absorbing ?? null;
  const obi = micro?.obi != null ? String(Math.round(micro.obi * 1000) / 1000) : "";
  return (
    <div
      data-book-signals
      data-flow-signals={props.flow ? "" : undefined}
      data-obi={obi}
      data-vpin={micro?.vpin != null ? String(Math.round(micro.vpin * 1000) / 1000) : ""}
      data-vpin-buckets={gauge.buckets}
      className="flex shrink-0 items-center gap-2 whitespace-nowrap border-b border-line/60 px-2"
      style={{ height: BOOK_SIGNALS_PX }}
      title={signalsTitle(micro)}
    >
      <span className="label">OBI</span>
      <span
        data-obi-bar
        data-obi-side={share.side}
        data-obi-bid={share.known ? share.bidPct : ""}
        data-obi-ask={share.known ? share.askPct : ""}
        className="relative h-[14px] min-w-[calc(72px+8*var(--k-fs-step))] flex-1 overflow-hidden rounded-[3px] bg-ink-700"
        role="img"
        aria-label={share.known ? `Order book imbalance: bids ${share.bidText}, asks ${share.askText}` : "Order book imbalance: not known yet"}
      >
        {/* the two shares: the bids from the left edge, the asks from the right one */}
        {/* the fills are the obi-bid / obi-ask tokens (a theme darkens them for its figures); the white figures read at 4.5:1 on the emerald only up to 60 %, so the bid side is 60 % leading and 50 % otherwise */}
        <span data-obi-bid-fill className={cx("absolute inset-y-0 left-0 transition-[width] duration-200 ease-out", share.side === "bid" ? "bg-obi-bid/60" : "bg-obi-bid/50")} style={{ width: share.known ? `${share.bidPct}%` : "0%" }} />
        <span data-obi-ask-fill className={cx("absolute inset-y-0 right-0 bg-obi-ask/60 transition-[width] duration-200 ease-out", share.side === "ask" && "bg-obi-ask/80")} style={{ width: share.known ? `${share.askPct}%` : "0%" }} />
        {/* the middle: an even book puts both fills here */}
        <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-ink-950/70" aria-hidden="true" />
        {share.known ? (
          <>
            <span data-obi-bid-text className={cx("num absolute inset-y-0 left-1 flex items-center text-read leading-none text-fg-strong", share.side === "bid" && "font-bold")}>
              {share.bidText}
            </span>
            <span data-obi-ask-text className={cx("num absolute inset-y-0 right-1 flex items-center text-read leading-none text-fg-strong", share.side === "ask" && "font-bold")}>
              {share.askText}
            </span>
          </>
        ) : (
          <span data-obi-text className="num absolute inset-0 flex items-center justify-center text-read leading-none text-fg-faint">
            —
          </span>
        )}
      </span>
      {props.flow && (
        <>
          <span className="label">VPIN</span>
          <VpinMeter micro={micro} width={40} />
          <span data-vpin-text className={cx("num inline-block w-[4ch] shrink-0 text-right text-read", gauge.tone === "high" || gauge.tone === "extreme" ? "text-amber" : "text-fg-dim")}>
            {gauge.text}
          </span>
          <span data-vpin-buckets-text className="num inline-block w-[5ch] min-w-0 shrink truncate text-read text-fg-faint" title="full buckets of volume VPIN stands on">
            {gauge.buckets}
          </span>
          {/* its place is kept while nothing is absorbing: the bar does not change its width when the badge comes and goes */}
          <span className="flex w-[24px] shrink-0 justify-end">
            {absorbing && (
              <span data-absorbing={absorbing} className={cx("border px-0.5 text-caption font-bold leading-3", absorbing === "bid" ? "border-bid/60 bg-bid/15 text-bid" : "border-ask/60 bg-ask/15 text-ask")} title={`The ${absorbing} absorbed the flow in the last 5 s: ${absorbing === "bid" ? "sells were taken at the best bid (support)" : "buys were taken at the best ask (resistance)"}`}>
                ABS
              </span>
            )}
          </span>
        </>
      )}
    </div>
  );
}
