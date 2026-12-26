// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order ticket's fixed parts: the label of a group of its form, and the summary block in the foot
// right above the action button. The summary is always there and always the same height, whatever
// the form holds: the margin, the risk and the fee edge each keep their line (the button names the
// size), and the answer of the exchange to a press stands above the block in a box of its own that takes its own
// room (the form above scrolls to give it, the block and the button are never covered). The numbers are src/ticket.ts.

import type { ReactNode } from "react";
import { cx } from "../format";
import { MARGIN_TIP } from "../glossary";
import { useStore } from "../store";
import { feeLine, feeLineText, fmtBpsSigned, fmtMoneySigned, priceTone, ticketRisk, type FeeEdge, type SavingsFigures, type TicketMargin, type TicketStop } from "../ticket";
import { roundedEquity, usableEquity } from "../unifiedAccount";

/** One group of the ticket's form: its label (level 2, the caption of the group) with a hairline, what belongs to the group's header on the right, then its controls. */
export function TicketGroup(props: { label: string; aside?: ReactNode; children: ReactNode; name: string; bare?: boolean }) {
  return (
    <div className="space-y-2" data-ticket-group={props.name} role="group" aria-label={props.label}>
      {/* a short panel drops the label of a group whose controls name themselves (the order type tabs): the size field needs the row */}
      {!props.bare && (
        <div className="flex min-h-[20px] items-center gap-2" data-ticket-label>
          <span className="label whitespace-nowrap">{props.label}</span>
          <span className="h-px min-w-0 flex-1 bg-line" aria-hidden="true" />
          {props.aside}
        </div>
      )}
      {props.children}
    </div>
  );
}

const TONE = { plain: "text-fg-strong", dim: "text-fg-dim", warn: "text-amber" } as const;

/** What the summary reads from the form; the equity it reads itself, so the form does not follow the state stream. */
export interface SummaryInput {
  isBuy: boolean;
  /** "0.01648 BTC · $1,000" */
  sizeText: string;
  sized: boolean;
  usd: number;
  spot: boolean;
  reduceOnly: boolean;
  margin: TicketMargin;
  stop: TicketStop;
  /** the stop will rest on Hyperliquid */
  attached: boolean;
  /** the stop in the form's own words ("SL 2%", "SL @ 59000 · TP @ 62000"), shown after the risk while there is room */
  stopWords: string;
  entryPx: number | null;
  /** null while the rates are not known */
  edge: FeeEdge | null;
  /** whose rates: the account's tier, or the base tier until it is read */
  ratesSource: "account" | "base" | null;
  /** the builder fee is simulated (paper) */
  simulated: boolean;
}

/**
 * The summary: MARGIN, RISK and the fee line (the action button names the size). `refusal`: what the exchange or the core answered to the last
 * press of the action button, in a box above the block until the form changes or it is closed (an order that cannot be sent is said under the button
 * instead, and the button is off). `compact`: for a panel too short for the whole block: the fee line is one line.
 */
export function TicketSummary(props: { input: SummaryInput; refusal: string; onDismiss: () => void; compact?: boolean }) {
  const { input } = props;
  // the collateral of the account's mode (a unified account's is its spot USDC), to the cent while it is small and in whole dollars from $1,000:
  // the summary does not re-render on every tick of a position's P&L, and a share of a $13 balance is not worked out of "$13"
  const equity = useStore((s) => usableEquity(roundedEquity(s.state?.session.account_value)));
  const risk = ticketRisk({ usd: input.usd, spot: input.spot, reduceOnly: input.reduceOnly, isBuy: input.isBuy, stop: input.stop, attached: input.attached, entryPx: input.entryPx, equity });
  const fee = input.edge ? feeLine(input.edge) : null;
  const tier = input.ratesSource === "account" ? "your account's fee tier" : input.ratesSource === "base" ? "the base fee tier (the account's own is not read yet)" : "the market's rates";
  const [first, ...rest] = props.refusal.split("\n");
  // the stop in the form's own words after the figure, unless the figure is a warning (a stop that is not attached): then the warning takes the room and wraps
  const words = risk.usd != null && input.stopWords !== "" && risk.tone !== "warn";
  return (
    <div className="space-y-1.5" data-ticket-foot-stack>
      {props.refusal && (
        // above the summary, in the flow: the foot grows by this box's height and the form above it gives the room, so the margin, the risk and
        // the fees stay readable under the message. A long answer scrolls inside its box (it never takes the form's whole height).
        <div data-error-line role="alert" className="flex max-h-[84px] gap-2 overflow-y-auto break-words rounded-ctl border border-ask/60 bg-ask-bg px-2 py-1.5 text-read text-ask">
          <div className="min-w-0 flex-1">
            {first}
            {rest.length > 0 && <div className="mt-0.5 whitespace-pre-line text-read opacity-80">{rest.join("\n")}</div>}
          </div>
          <button type="button" className="shrink-0 self-start px-1 text-read leading-4 text-ask/80 hover:text-ask" onClick={props.onDismiss} aria-label="Close the message" title="Close the message">
            ×
          </button>
        </div>
      )}
      <div data-ticket-summary={props.compact ? "compact" : "full"} className="num rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-read leading-4">
        <div className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-1.5 font-medium">
          <span className="label leading-4" title={MARGIN_TIP}>
            Margin
          </span>
          <span data-summary="margin" className={cx("truncate", TONE[input.margin.tone])} title={input.margin.title}>
            {input.margin.text}
          </span>
          <span className="label leading-4">Risk</span>
          {/* two lines of room, so the sentence of an order with no stop-loss is whole and the foot does not change its height with the stop */}
          <span data-summary="risk" data-risk-tone={risk.tone} className={cx("flex min-w-0 gap-1.5", !props.compact && "min-h-[32px]", TONE[risk.tone])} title={risk.title}>
            <span className={cx("min-w-0", (props.compact && risk.tone !== "warn") || words ? "shrink-0 truncate" : "whitespace-normal break-words", risk.tone === "warn" && "font-semibold")} style={{ maxWidth: "100%" }}>
              {props.compact ? (risk.short ?? risk.text) : risk.text}
            </span>
            {words && <span className="min-w-0 truncate text-fg-faint">{input.stopWords}</span>}
          </span>
        </div>
        <div data-summary="fees" data-fee-tone={fee?.tone ?? "none"} className={cx("mt-1 overflow-hidden border-t border-line pt-1", props.compact ? "h-[21px]" : "h-[37px]")} title={input.edge ? `${feeLineText(input.edge)}\nPriced with ${tier}${input.simulated ? "; the fees are simulated in paper mode" : ""}. The fee edge of a maker fill over a taker fill of the same size, before the spread a taker also pays.${input.edge.spotBuy ? " Builder codes do not apply to the buying side of a spot pair." : ""}` : undefined}>
          {fee && props.compact ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="label w-[44px] shrink-0 leading-4">Fees</span>
              {/* the result whole; the rates after it only when the line has room for all of them (a second flex line is cut off), never half a number */}
              <span className="flex h-4 min-w-0 flex-1 flex-wrap gap-x-1.5 overflow-hidden leading-4" data-fee-compact>
                <span className={cx("max-w-full truncate", fee.tone === "good" ? "text-bid" : fee.tone === "warn" ? "text-amber" : "text-fg-dim")}>{fee.short}</span>
                <span className="whitespace-nowrap text-fg-dim" data-fee-rates>
                  · {fee.rates}
                </span>
              </span>
            </div>
          ) : fee ? (
            <>
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="label w-[44px] shrink-0 leading-4">Fees</span>
                <span className="min-w-0 truncate text-fg-dim" title={fee.cost}>
                  {fee.cost}
                </span>
              </div>
              <div className="flex min-w-0 items-baseline justify-between gap-2">
                <span className="shrink-0 whitespace-nowrap text-fg-dim">{fee.versus}</span>
                <span className={cx("min-w-0 truncate font-semibold", fee.tone === "good" ? "text-bid" : fee.tone === "warn" ? "text-amber" : "text-fg-dim")}>→ {fee.short}</span>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="label w-[44px] shrink-0 leading-4">Fees</span>
              <span className="text-fg-faint">Waiting for your fee rates.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const SAVINGS_TONE = { neutral: "text-fg", good: "text-bid", bad: "text-ask", faint: "text-fg-faint" } as const;

/**
 * What a Smart Maker or a Passive TWAP saved against a market taker, as two honest figures and a small total. `Fee Saved` is the maker fee against
 * the taker fee on what filled, net of the builder fee: it does not depend on the market. `Price vs Arrival` is the fill price against the taker
 * benchmark at arrival: the market's drift while the order waited, which can be either sign and is shown neutral while it is small. No headline calls
 * a price drift "saved"; the `net` line is their sum.
 */
export function SavingsSplit(props: { title: string; /** where the benchmark is taken: "arrival" or "each slice's start" */ benchmark: string; figures: SavingsFigures; right?: ReactNode; footer?: ReactNode; className?: string; tooltip?: string }) {
  const { figures } = props;
  const filled = figures.filledUsd > 0;
  const fee = !filled ? "faint" : figures.feeUsd >= 0 ? "good" : "bad";
  const price = !filled ? "faint" : priceTone(figures);
  return (
    <div className={cx("rounded-ctl border border-line bg-ink-900 px-3 py-2", props.className)} data-savings-card title={props.tooltip}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="label">{props.title}</span>
        {props.right}
      </div>
      <div className="mt-1 space-y-0.5">
        <div className="flex items-baseline justify-between gap-2" title="Fee Saved: the maker fee against the taker fee on what filled, net of the builder fee. The guaranteed part: it does not depend on where the market went.">
          <span className="label whitespace-nowrap">Fee Saved</span>
          <span data-savings-fee className={cx("num text-hero font-bold leading-none", SAVINGS_TONE[fee])}>
            {filled ? fmtMoneySigned(figures.feeUsd) : "$0.00"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2" title={`Price vs Arrival: the fill price against what a market taker would have paid at ${props.benchmark}. It is the market's drift while the order waited, and can be either sign: it is not a saving.`}>
          <span className="label whitespace-nowrap">Price vs Arrival</span>
          <span data-savings-price className={cx("num text-hero font-bold leading-none", SAVINGS_TONE[price])}>
            {filled ? fmtMoneySigned(figures.priceUsd) : "$0.00"}
          </span>
        </div>
      </div>
      <div data-savings-net className="num mt-1 text-read text-fg-faint" title="The two figures added: Fee Saved plus Price vs Arrival">
        {filled ? `net ${fmtMoneySigned(figures.netUsd)} · ${fmtBpsSigned(figures.netBps)}` : "No fills yet"}
      </div>
      {props.footer}
    </div>
  );
}

/**
 * The two figures of `SavingsSplit` on ONE line, for a finished task whose details are folded: the same words (`Fee Saved`, `Price vs Arrival`), the same
 * figures and tones, so the line says nothing the card does not. `right` is where the control that unfolds the card goes.
 */
export function SavingsLine(props: { figures: SavingsFigures; benchmark: string; right?: ReactNode; className?: string }) {
  const { figures } = props;
  const filled = figures.filledUsd > 0;
  const fee = !filled ? "faint" : figures.feeUsd >= 0 ? "good" : "bad";
  const price = !filled ? "faint" : priceTone(figures);
  return (
    <div className={cx("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-0.5", props.className)} data-savings-line>
      <span className="flex items-baseline gap-1.5 whitespace-nowrap" title="Fee Saved: the maker fee against the taker fee on what filled, net of the builder fee. The guaranteed part: it does not depend on where the market went.">
        <span className="label">Fee Saved</span>
        <span data-savings-fee className={cx("num text-read font-bold", SAVINGS_TONE[fee])}>
          {filled ? fmtMoneySigned(figures.feeUsd) : "$0.00"}
        </span>
      </span>
      <span className="flex items-baseline gap-1.5 whitespace-nowrap" title={`Price vs Arrival: the fill price against what a market taker would have paid at ${props.benchmark}. It is the market's drift while the order waited, and can be either sign: it is not a saving.`}>
        <span className="label">Price vs Arrival</span>
        <span data-savings-price className={cx("num text-read font-bold", SAVINGS_TONE[price])}>
          {filled ? fmtMoneySigned(figures.priceUsd) : "$0.00"}
        </span>
      </span>
      <span data-savings-net className="num whitespace-nowrap text-read text-fg-faint" title="The two figures added: Fee Saved plus Price vs Arrival">
        {filled ? `net ${fmtMoneySigned(figures.netUsd)} · ${fmtBpsSigned(figures.netBps)}` : "no fill"}
      </span>
      {props.right && <span className="ml-auto">{props.right}</span>}
    </div>
  );
}
