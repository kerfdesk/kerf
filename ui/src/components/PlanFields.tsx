// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order form's plan: how the size is given, the prices it is measured against and what the
// core says an order like that would be (`/api/order/plan`). The numbers come from the core; the
// form only shows them. The leverage is not a field of the plan: it is set in one place, the ticket's
// leverage button, and the plan counts the margin at the market's own setting.

import { cx } from "../format";
import { planRows, SIZE_MODES, type PlanForm, type SizeMode } from "../plan";
import type { OrderPlan } from "../types";
import { Capsule } from "./ticket/TicketControls";
import { Field, PriceInput } from "./ui";

/** "NOTIONAL $ | SIZE | RISK $ | RISK %": how the order's size is given, one capsule of four equal segments. */
export function SizeModeSwitch(props: { value: SizeMode; onChange: (value: SizeMode) => void; spot?: boolean }) {
  return (
    <Capsule
      value={props.value}
      onChange={props.onChange}
      label="How the size is given"
      accent
      extra={{ "data-size-modes": "" }}
      options={SIZE_MODES.map((mode) => {
        const off = props.spot && (mode.value === "risk" || mode.value === "risk_pct");
        return {
          value: mode.value,
          label: mode.short,
          name: mode.label,
          title: off ? "Sizing by a stop-loss is for perps: a spot pair is bought with its tokens." : mode.title,
          disabled: off,
        };
      })}
    />
  );
}

/** The plan's prices: entry, stop-loss, take-profit. A price left empty is not part of the plan. */
export function PlanFields(props: {
  /** the market the plan is for */
  coin: string;
  form: PlanForm;
  set: (patch: Partial<PlanForm>) => void;
  /** the stop-loss is what the size is measured to */
  stopNeeded: boolean;
  /** a price on the wrong side, in words */
  problem: string | null;
}) {
  const { form } = props;
  const noStop = props.stopNeeded && form.stop.trim() === "";
  return (
    <div className="space-y-1">
      {/* three prices on one row: the fields leave their units to the labels, so a price of eight digits fits */}
      <div className="grid grid-cols-3 gap-x-2 [&_input]:pr-2">
        <Field label="Entry" title="Entry price: the price the plan counts the entry at. Empty: the best price. The Smart Maker itself follows the book: this only moves the numbers below.">
          <PriceInput id="maker-entry" coin={props.coin} label="Entry price" value={form.entryPx} onChange={(entryPx) => props.set({ entryPx })} placeholder="best" />
        </Field>
        <Field label="Stop-loss" title={`Stop-loss price: the price the loss is measured to${props.stopNeeded ? " (needed to size by risk)" : " (optional)"}. Attached on Hyperliquid, it becomes the exchange stop.`}>
          <div className={cx("rounded-ctl", noStop && "outline outline-1 outline-ask/70")}>
            <PriceInput id="maker-sl" coin={props.coin} label="Stop-loss price" value={form.stop} onChange={(stop) => props.set({ stop })} placeholder={props.stopNeeded ? "required" : "off"} />
          </div>
        </Field>
        <Field label="Take-profit" title="Take-profit price (optional): the price the reward and the reward-to-risk are measured to.">
          <PriceInput id="maker-tp" coin={props.coin} label="Take-profit price" value={form.tpPx} onChange={(tpPx) => props.set({ tpPx })} placeholder="off" />
        </Field>
      </div>
      {/* its line is always there: a price that crosses a typed stop must not push the form down */}
      <div className="min-h-[14px] text-read text-ask" data-plan-problem>
        {props.problem}
      </div>
    </div>
  );
}

/**
 * The plan's answer: the size the order gets, the loss at the stop, the margin it needs, the
 * reward-to-risk, the fees and which rates they use, and what the core warns of. Until the core has
 * answered it is a line of words at most, never an empty box.
 */
export function PlanBox(props: { plan: OrderPlan | null; error: string; token: string; hasStop: boolean; /** what to say while there is no answer yet (nothing: nothing) */ waiting?: string | null }) {
  const { plan } = props;
  if (!plan) {
    const line = props.error || props.waiting;
    if (!line) return null;
    return (
      <div data-order-plan="none" className={cx("text-read leading-4", props.error ? "text-ask" : "text-fg-faint")}>
        {line}
      </div>
    );
  }
  const rows = planRows(plan, props.token);
  return (
    <div data-order-plan="fresh" className="num rounded-ctl border border-line-strong bg-elevated px-2 py-1.5 text-read">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-fg-dim">Size</span>
        <span className="whitespace-nowrap text-value font-bold text-fg-strong">
          {rows.size} <span className="text-read font-normal text-fg-dim">= {rows.notional}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2 text-fg-dim">
        <span className="whitespace-nowrap" title="The loss if the stop-loss fills: the price move, the entry and exit fees and the slippage buffer of the stop's market exit">
          Max loss <span className={props.hasStop ? "font-semibold text-ask" : "text-fg-faint"}>{plan.est_max_loss_usd == null ? "None set" : rows.loss}</span>
        </span>
        <span className="whitespace-nowrap" title="The reward at the take-profit divided by the loss at the stop, fees included">
          R:R <span className="font-semibold text-fg-strong">{rows.rr}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2 text-fg-dim">
        <span className="whitespace-nowrap">
          Margin <span className={cx("font-semibold", plan.margin_ok === false ? "text-ask" : "text-fg-strong")}>{rows.margin}</span>
          {plan.margin_ok === false && <span className="text-ask"> not free</span>}
        </span>
        <span className="whitespace-nowrap" title={rows.source}>
          Fees <span className="font-semibold text-fg-strong">{rows.fees}</span>
        </span>
      </div>
      <div className="truncate text-fg-faint" title={rows.source}>
        {plan.fees_source === "account" ? "Account rates" : "Base rates"} · entry {plan.entry_fee_bps.toFixed(2)} bps · exit {plan.exit_fee_bps.toFixed(2)} bps
      </div>
      {plan.warnings.map((warning) => (
        <div key={warning} className="mt-0.5 whitespace-normal break-words font-sans text-amber">
          {warning}
        </div>
      ))}
    </div>
  );
}
