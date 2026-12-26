// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The parts of the ticket of the new desk (v1.3.1): how the order is sent (Smart Maker, Market, Limit, TWAP, and the rest behind More), the size in
// dollars or in percent of the account, the stop and Reduce only as one row each, and what the order costs as a maker and as a taker, right over
// the button. The order they build is the same form's (store.makerForm): nothing here sends anything.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import { pressRow } from "../../wholeNumber";
import { QUICK_SIZE_MAX, QUICK_SIZE_MIN, saveDesk, useDesk } from "../../deskShell";
import type { RatesBps } from "../../cost";
import {
  costLineTitle,
  costSum,
  costSumText,
  costUsdText,
  estimateLineTitle,
  quickSizeLabel,
  quickSizeOf,
  ticketWays,
  pctOfPower,
  typedPct,
  wayRows,
  wayWaitText,
  type TicketBook,
  type TicketCost,
  type TicketMethod,
} from "../../leanTicket";
import { makerUrgency } from "../../urgency";
import { toast } from "../../toast";
import { walkMenu } from "../header/usePopover";
import { SIZE_PCT_STEPS, useBuyingPower, useSizePct } from "../sizing";
import { sizeByShare, sizeCounting } from "./ticketSize";
import { fmtSizeUsd } from "../../format";
import type { StopDraft } from "../stops";
import { HelpDot } from "../HelpDot";
import { NumberInput } from "../ui";
import { GroupHead, IconTile, OnNow, Rows, type IconName } from "../Rows";
import { SwitchSign } from "../trading/menuRows";
import { Caret } from "../workspace/menuKit";
import { useFloatMenu } from "./floatMenu";
import { STOP_PCT_BELOW } from "../../stopDraft";

/** What an algorithm does, in a few words, and its sign in the menu */
const ALGO_NOTE: Partial<Record<string, string>> = { ladder: "Orders at several prices", twap: "Equal parts over time", iceberg: "Shows a small part of its size", entry: "Enters when the price breaks out" };
const ALGO_ICON: Partial<Record<string, IconName>> = { ladder: "list", twap: "bars", iceberg: "shield", entry: "line" };

/** A dollar text of the cost lines with its thousands separated, like the neighbouring values: "$8110.37" is "$8,110.37". */
const groupedUsd = (text: string): string => text.replace(/(^|[^.\d])(\d{4,})/g, (_, before: string, digits: string) => before + Number(digits).toLocaleString("en-US"));

/** An algorithm of the ticket, behind More. */
export interface LeanAlgo<T extends string> {
  value: T;
  label: string;
  what: string;
  /** why it cannot be chosen on this market */
  off?: string;
}

/** A way of sending the order, a word of the row: the one on is bright. */
const WAY = "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-1 whitespace-nowrap rounded-ctl px-1.5 font-sans text-value font-medium transition-colors [@container_(max-width:17.5em)]:px-1";
const wayTone = (on: boolean) => (on ? "text-fg-strong" : "text-fg-faint hover:text-fg");

/**
 * The small button of every way stands at the foot of Market's card, beside its cost. Where the card has no room for both (a narrow ticket, large text,
 * a long figure) it goes up beside the name: at 855 px and text 15 it lay over the cents of "$0.46". The width is the row's, in letters of its text.
 */
const waysUp = (figure: string) =>
  figure.length <= 5
    ? "[@container_(max-width:17.5em)]:mt-1.5 [@container_(max-width:17.5em)]:self-start"
    : figure.length <= 6
      ? "[@container_(max-width:20em)]:mt-1.5 [@container_(max-width:20em)]:self-start"
      : "mt-1.5 self-start";

/** What stands in the row beside Smart Maker and Market and has a form of its own, and the width of the row (in letters of the text) under which each one is in More alone. */
const IN_ROW: readonly { value: string; hide: string; only: string }[] = [
  { value: "limit", hide: "", only: "hidden" },
  { value: "twap", hide: "[@container_(max-width:21.7em)]:hidden", only: "hidden [@container_(max-width:21.7em)]:inline" },
];

const MENU_W = 290;

/**
 * How the order is sent: Smart Maker (the default), Market, Limit, TWAP, and More: the algorithms that have no tab (their own forms take the ticket) and
 * the advanced settings of the order. More carries the name of the algorithm that is on when it is not one of the row. A ticket too narrow for the
 * whole row leaves TWAP to More.
 */
export function MethodSwitch<T extends string>(props: {
  method: TicketMethod;
  /** the algorithm that is on, or null: the ticket is the Smart Maker / Market form */
  algo: T | null;
  algos: LeanAlgo<T>[];
  advanced: boolean;
  onMethod: (method: TicketMethod) => void;
  onAlgo: (algo: T) => void;
  onAdvanced: (open: boolean) => void;
  /** a market order is not there for this market (the reason) */
  takerOff?: string;
}) {
  const pop = useFloatMenu(MENU_W);
  // what the row has no room for just now: the menu lists it, and nothing that is a tab already
  const [out, setOut] = useState<string[]>([]);
  const shown = pop.open && pop.style.visibility === undefined;
  useEffect(() => {
    if (shown) pop.menu.current?.querySelector<HTMLElement>("[data-menu-item]")?.focus();
  }, [shown, pop.menu]);
  const press = () => {
    const row = pop.trigger.current?.parentElement;
    setOut(IN_ROW.filter((place) => !row?.querySelector<HTMLElement>(`[data-ticket-method-option="${place.value}"]`)?.offsetWidth).map((place) => place.value));
    pop.setOpen(!pop.open);
  };
  const on = props.algo ? props.algos.find((entry) => entry.value === props.algo) : undefined;
  const rowed = IN_ROW.flatMap((place) => {
    const entry = props.algos.find((algo) => algo.value === place.value);
    return entry ? [{ ...place, entry }] : [];
  });
  const onInRow = rowed.find((place) => place.value === props.algo);
  const pick = (run: () => void) => () => {
    pop.setOpen(false);
    run();
  };
  const maker = !props.algo && props.method === "maker";
  const taker = !props.algo && props.method === "taker";
  return (
    <div className="relative" data-ticket-methods data-plain-press="a row of tabs: the chosen way has a surface">
      <div className="text-value" style={{ containerType: "inline-size" }}>
        <div className="-mx-1.5 flex items-center justify-between" role="group" aria-label="How the order is sent">
          <button type="button" aria-pressed={maker} data-ticket-method-option="maker" className={cx(WAY, wayTone(maker))} title="Smart Maker: post-only at the best price, re-quoted as the book moves. It does not cross the spread; Normal and Urgent take the rest at market." onClick={() => props.onMethod("maker")}>
            Smart Maker
          </button>
          <button
            type="button"
            aria-pressed={taker}
            aria-disabled={props.takerOff ? true : undefined}
            data-ticket-method-option="taker"
            className={cx(WAY, wayTone(taker), props.takerOff && "cursor-not-allowed opacity-40")}
            title={props.takerOff ?? "Market: right now, at the best prices of the book, within the slippage cap. A manual order: no KERF fee."}
            onClick={() => !props.takerOff && props.onMethod("taker")}
          >
            Market
          </button>
          {rowed.map(({ value, hide, entry }) => (
            <button
              key={value}
              type="button"
              aria-pressed={props.algo === entry.value}
              aria-disabled={entry.off ? true : undefined}
              data-ticket-method-option={value}
              className={cx(WAY, wayTone(props.algo === entry.value), entry.off && "cursor-not-allowed opacity-40", hide)}
              title={entry.off ?? entry.what}
              onClick={() => !entry.off && props.onAlgo(entry.value)}
            >
              {entry.label}
            </button>
          ))}
          <button ref={pop.trigger} type="button" aria-haspopup="menu" aria-expanded={pop.open} aria-pressed={!!on && !onInRow} data-ticket-method-option="more" className={cx(WAY, wayTone((!!on && !onInRow) || pop.open || props.advanced))} title="Every algorithm (Ladder, TWAP, Iceberg, Breakout) and the advanced settings of the order" onClick={press}>
            {on && !onInRow ? (
              on.label
            ) : onInRow ? (
              // the algorithm that is on stands in the row; where the row has no room for it, More says its name
              <>
                <span className={onInRow.hide}>More</span>
                <span className={cx("text-fg-strong", onInRow.only)}>{onInRow.entry.label}</span>
              </>
            ) : (
              "More"
            )}
            <Caret />
          </button>
        </div>
      </div>
      {pop.open && createPortal(
        <div ref={pop.menu} role="menu" aria-label="More ways to send the order" data-overlay data-ticket-more-menu className="menu-card fixed z-[60] overflow-y-auto" style={pop.style} onKeyDown={(event) => walkMenu(event, pop.menu.current)}>
          <GroupHead>Algorithms</GroupHead>
          <Rows>
            {props.algos.filter((entry) => out.includes(entry.value) || !IN_ROW.some((place) => place.value === entry.value)).map((entry) => {
              const on = props.algo === entry.value;
              return (
                <button
                  key={entry.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={on}
                  aria-disabled={entry.off ? true : undefined}
                  aria-label={entry.label}
                  data-menu-item
                  data-ticket-algo={entry.value}
                  className={cx("grp-row !min-h-0 !py-1.5 focus-visible:-outline-offset-2", on && "grp-on")}
                  title={entry.off ?? entry.what}
                  onClick={pick(() => !entry.off && props.onAlgo(entry.value))}
                >
                  <IconTile icon={ALGO_ICON[entry.value] ?? "flow"} off={!!entry.off} />
                  <span className="min-w-0 flex-1">
                    <span className="grp-name truncate">{entry.label}</span>
                    <span className="grp-hint truncate">{ALGO_NOTE[entry.value]}</span>
                  </span>
                  {on && <OnNow />}
                </button>
              );
            })}
          </Rows>
          <GroupHead className="!mt-4">Order</GroupHead>
          <Rows>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={props.advanced}
              aria-label="Advanced settings"
              data-menu-item
              data-ticket-advanced-item
              className="grp-row !min-h-0 !py-1.5 focus-visible:-outline-offset-2"
              title="Risk $ and Risk %, the plan's prices, the take-profit ladder, the Anti-Snipe Shield, leverage and margin, the engine's settings"
              onClick={pick(() => props.onAdvanced(!props.advanced))}
            >
              <IconTile icon="gear" off={!props.advanced} />
              <span className="min-w-0 flex-1">
                <span className="grp-name truncate">Advanced settings</span>
                <span className="grp-hint truncate">Size by risk, targets, leverage</span>
              </span>
              <SwitchSign on={props.advanced} />
            </button>
          </Rows>
        </div>,
        document.body,
      )}
    </div>
  );
}

/**
 * The size in dollars, or in percent of what the account can put on this market (the core does the margin math, as the quick sizes
 * do). The percent field always says what the order is: a size chosen in dollars stands there as its percent, and an emptied field is no size: the field, the switch of its unit, and the quick sizes of that unit - three sizes in dollars ($100, $500, $1k until a right
 * click on one keeps the size typed), 10 / 25 / 50 / 100 % in percent. `hint` is what the dollars are in coins.
 */
export function LeanSize(props: {
  coin: string;
  usd: string;
  onUsd: (usd: string) => void;
  invalid: boolean;
  hint?: string;
  hintTitle?: string;
  /** a spot market sizes from its wallet, on this page */
  local?: (pct: number) => { usd: number; note: string };
  /** the market's leverage, when it is known: a percent is of the buying power at it */
  leverage?: number;
  note?: ReactNode;
}) {
  const [unit, setUnit] = useState<"usd" | "pct">("usd");
  // the percent as typed, until the dollars are changed another way: then, and before anything is typed, the field says what the dollars are
  const [typed, setTyped] = useState<{ text: string; usd: string | null } | null>(null);
  const power = useBuyingPower({ coin: props.coin, on: unit === "pct", leverage: props.leverage, local: props.local });
  const sizer = useSizePct({ coin: props.coin, onUsd: (value) => {
    setTyped((now) => now && { ...now, usd: String(value) });
    props.onUsd(String(value));
  }, local: props.local });
  const pick = sizer.pick;
  const run = useRef(pick);
  run.current = pick;
  // a percent that is typed is sized once the typing rests
  useEffect(() => {
    if (unit !== "pct" || typed === null || typed.usd !== null) return;
    const value = typedPct(typed.text);
    if (value === null) return;
    // the button says the size of before until the core has counted this one: it waits from the first figure
    const counted = sizeCounting();
    const timer = window.setTimeout(() => {
      // an answer that never came leaves no percent beside the dollars of before: the field says what they are
      void run.current(value).finally(() => {
        setTyped((now) => (now === typed ? null : now));
        counted();
      });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      counted();
    };
  }, [unit, typed, props.coin]);
  // dollars from elsewhere (another tab, another window, the market's change) are not the percent typed here
  useEffect(() => {
    setTyped((now) => (now !== null && now.usd !== null && now.usd !== props.usd ? null : now));
  }, [props.usd]);
  // a percent is of this market at this leverage: elsewhere the same dollars are another one
  useEffect(() => setTyped(null), [props.coin, props.leverage]);
  const setPct = (text: string) => {
    // no percent is no size: the order of before must not stay under the button of an empty field
    if (typedPct(text) === null) {
      setTyped({ text, usd: "" });
      sizeByShare(() => props.onUsd(""));
    } else setTyped({ text, usd: null });
  };
  // While the cursor stands in the field, the percent of the same dollars stays as it was: the account's figure is read again every ten seconds, and a new
  // percent under the cursor drops the selection, so that a typed 20 became 0.120.
  const [held, setHeld] = useState<{ text: string; usd: string; coin: string } | null>(null);
  const ofPower = pctOfPower(Number(props.usd), power);
  const pct = typed?.text ?? (held !== null && held.usd === props.usd && held.coin === props.coin ? held.text : ofPower);
  const byPct = unit === "pct";
  const sizes = useDesk().sizes;
  // a right click on a quick size keeps the size typed in it (for this desk, on every window)
  const keep = (slot: number) => {
    const usd = quickSizeOf(props.usd, QUICK_SIZE_MIN, QUICK_SIZE_MAX);
    if (usd === null) {
      toast("Type a size of $10 or more first: a right click keeps it in this button", "info");
      return;
    }
    saveDesk({ sizes: sizes.map((size, i) => (i === slot ? usd : size)) });
    toast(`Quick size ${slot + 1} is now ${quickSizeLabel(usd)}`, "info");
  };
  const quick = "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-ctl px-1 text-read font-medium transition-colors";
  const tone = (on: boolean) => (on ? "bg-seg-on text-fg-strong" : "bg-ink-800 text-fg-dim hover:text-fg");
  const full = SIZE_PCT_STEPS[SIZE_PCT_STEPS.length - 1];
  return (
    <div className="space-y-1.5" data-ticket-size data-size-unit={unit}>
      <div className="field-box field-row h-10 gap-2 pl-3" onMouseDown={pressRow}>
        <span className="shrink-0 text-read text-fg-dim">Size</span>
        {/* what the size is in coins (in dollars while a percent is typed): it gives way to the figure typed, it never moves it */}
        {/* what the dollars are in coins; where it does not fit whole it wraps out of sight and is not cut (the button says it too) */}
        <span className="num flex h-[calc(17px+var(--k-fs-step))] min-w-0 flex-1 flex-wrap overflow-hidden text-read before:h-full before:w-0 before:content-['']" data-size-hint title={props.hintTitle ?? (sizer.note || undefined)}>
          {/* the dollars of a percent are the order itself: written to be read, and the coins go first where both do not fit */}
          {byPct && Number(props.usd) > 0 && <span className="mr-1.5 whitespace-nowrap font-medium text-fg" data-size-worth>{fmtSizeUsd(Number(props.usd))}</span>}
          <span className="whitespace-nowrap text-fg-faint">{byPct ? (props.hint ?? "").replace(/^~ /, "") : (props.hint ?? "")}</span>
        </span>
        <div className="w-[5.5em] shrink-0 text-title" onFocus={() => setHeld({ text: ofPower, usd: props.usd, coin: props.coin })} onBlur={() => setHeld(null)}>
          {byPct ? (
            <NumberInput bare value={pct} onChange={setPct} suffix="%" placeholder="0" invalid={typed !== null && typedPct(typed.text) === null} title="Size as a percent of your buying power on this market" />
          ) : (
            <NumberInput bare value={props.usd} onChange={props.onUsd} suffix="USD" invalid={props.invalid} title="Size in dollars" />
          )}
        </div>
        <button
          type="button"
          data-size-unit-switch
          aria-label={byPct ? "Size in percent of buying power: switch to dollars" : "Size in dollars: switch to percent of buying power"}
          title={byPct ? "Size in percent of buying power. Click for dollars." : "Size in dollars. Click for percent of buying power."}
          className="mr-1.5 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 self-center rounded-[6px] border border-ink-600 bg-ctl px-1.5 text-read text-fg-dim hover:bg-ink-650 hover:text-fg"
          onClick={() => setUnit(byPct ? "usd" : "pct")}
        >
          {byPct ? "%" : "USD"}
          <Caret />
        </button>
      </div>
      {byPct && (
        <div className="num truncate text-read text-fg-dim" data-size-power title="What a percent is a percent of: what the account can put on this market now; on a perp 5 % of the free margin is kept for fees and slippage. A size of 100 % uses all of that.">
          {props.local ? "of what the wallet has free" : `of buying power${props.leverage ? `, ${props.leverage}x` : ""}`}
          {power !== null && `: ${fmtSizeUsd(power)}`}
        </div>
      )}
      <div className="grid grid-cols-4 gap-1.5" role="group" aria-label={byPct ? "Quick size, percent of buying power" : "Quick size, dollars"}>
        {byPct
          ? SIZE_PCT_STEPS.map((step) => (
              <button key={step} type="button" disabled={sizer.off || sizer.busy} aria-pressed={pct === String(step)} title={power !== null ? `${step}% of buying power: about ${fmtSizeUsd((power * step) / 100)}` : undefined} data-size-pct={step} className={cx(quick, "num", tone(pct === String(step)), sizer.off && "cursor-not-allowed opacity-40")} onClick={() => setPct(String(step))}>
                {step}%
              </button>
            ))
          : sizes.map((usd, slot) => (
              <button
                key={slot}
                type="button"
                data-size-usd={usd}
                aria-pressed={Number(props.usd) === usd}
                title={`Size ${quickSizeLabel(usd)}. Right click: keep the size typed in this button.`}
                className={cx(quick, "num", tone(Number(props.usd) === usd))}
                onClick={() => props.onUsd(String(usd))}
                onContextMenu={(event) => {
                  event.preventDefault();
                  keep(slot);
                }}
              >
                {quickSizeLabel(usd)}
              </button>
            ))}
        {!byPct && (
          <button type="button" data-size-max disabled={sizer.off || sizer.busy} title="Max: what the account can put on this market now, in dollars; on a perp 5 % of the free margin is kept for fees and slippage. It fills the field, it sends nothing." className={cx(quick, tone(false), sizer.off && "cursor-not-allowed opacity-40")} onClick={() => void run.current(full)}>
            Max
          </button>
        )}
      </div>
      {props.note}
    </div>
  );
}

/** A setting of the order as one row: its name, what it says (or the field it opens), and its switch at the right. */
export function SwitchRow(props: { label: string; checked: boolean; onChange: (on: boolean) => void; title: string; disabled?: boolean; children?: ReactNode; data?: Record<string, string> }) {
  const flip = () => !props.disabled && props.onChange(!props.checked);
  return (
    <div className="flex min-h-7 items-center gap-2" title={props.title} {...props.data}>
      <span className={cx("shrink-0 select-none text-read", props.disabled ? "cursor-not-allowed text-fg-faint" : "cursor-pointer text-fg-dim hover:text-fg")} onClick={flip}>
        {props.label}
      </span>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-2">{props.children}</div>
      <button type="button" role="switch" aria-checked={props.checked} aria-disabled={props.disabled || undefined} aria-label={props.label} title={props.title} className={cx("target-sm group flex shrink-0 items-center", props.disabled && "cursor-not-allowed")} onClick={flip}>
        <span className={cx("flex h-[17px] w-[30px] items-center rounded-full border px-0.5 transition-colors", props.checked ? "sw-on justify-end" : "sw-off justify-start", props.disabled ? "opacity-40" : !props.checked && "group-hover:border-fg-faint")}>
          <span className={cx("h-[11px] w-[11px] rounded-full", props.checked ? "sw-knob-on" : "sw-knob-off")} />
        </span>
      </button>
    </div>
  );
}

/**
 * The exchange stop as one row: where it would rest, its distance (or its price) with the unit of what is typed, and its switch. The
 * take-profit and its ladder are behind More. The row keeps its height with the stop on and off.
 */
export function LeanStop(props: { draft: StopDraft; onChange: (draft: StopDraft) => void; isBuy: boolean; /** why a stop cannot be attached right now */ blocked?: string; /** a stop-loss price of the plan is the stop: the row says it */ planPx?: string; /** the price it would rest at, for a stop typed as a distance */ at?: string }) {
  const { draft } = props;
  const on = draft.on && !props.blocked;
  const set = (patch: Partial<StopDraft>) => props.onChange({ ...draft, ...patch });
  const what = props.blocked ?? `Stop: a reduce-only stop-market resting on Hyperliquid, ${props.isBuy ? "below" : "above"} your average entry, from the first fill. Once fired it is a market order that may slip 10% at most, Hyperliquid's own limit.`;
  const pct = draft.mode === "pct";
  return (
    <SwitchRow label="Stop" checked={on} onChange={(next) => set({ on: next })} title={what} disabled={!!props.blocked} data={{ "data-ticket-stop": on ? "on" : "off" }}>
      {on &&
        (props.planPx ? (
          <span className="num min-w-0 truncate text-right text-read text-fg-dim">at {props.planPx}</span>
        ) : (
          <>
            {pct && props.at && (
              <span className="num min-w-0 truncate text-read text-fg-faint" data-ticket-stop-ahead title="Where the stop would rest, estimated at the price of now: the stop itself is counted from your average entry.">
                at {props.at}
              </span>
            )}
            <div className="field-box field-row h-7 min-h-0 !w-auto shrink-0 pl-2" onMouseDown={pressRow}>
              <div className={cx("text-read", pct ? "w-[2.6em]" : "w-[6em]")}>
                <NumberInput bare value={draft.stop} onChange={(stop) => set({ stop })} suffix={pct ? "%" : "px"} invalid={!(Number(draft.stop) > 0) || (pct && Number(draft.stop) >= STOP_PCT_BELOW)} title={pct ? "Stop distance from the average entry, percent" : "Stop price"} />
              </div>
              <button
                type="button"
                data-stop-unit-switch
                aria-label={pct ? "Stop as a distance in percent: switch to a price" : "Stop as a price: switch to a distance in percent"}
                title={pct ? "The stop is a distance in percent. Click to type a price." : "The stop is a price. Click to type a distance in percent."}
                className="mr-1 inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 self-center rounded-[6px] border border-ink-600 bg-ctl px-1.5 text-read text-fg-dim hover:bg-ink-650 hover:text-fg"
                onClick={() => set({ mode: pct ? "px" : "pct", stop: pct ? "" : "2" })}
              >
                {pct ? "%" : "price"}
                <Caret />
              </button>
            </div>
          </>
        ))}
    </SwitchRow>
  );
}

/** The width of the table of every way when it is laid over the page, px: the ticket's own. */
const WAYS_W = 320;

/**
 * Whether the panel has room for the table of every way under the cards, with the whole form over it: the size and the switches of the order are never
 * scrolled out of sight by a table. Counted as if the table were there, so the answer does not turn on itself once it is folded.
 */
function useWaysRoom(box: { current: HTMLElement | null }, open: boolean): boolean {
  const [roomy, setRoomy] = useState(true);
  // its height, until it has been drawn once: a head and three ways of two lines
  const height = useRef(152);
  useLayoutEffect(() => {
    const ticket = box.current?.closest<HTMLElement>("[data-ticket]");
    const [form, foot, below] = ["form", "foot", "below"].map((part) => ticket?.querySelector<HTMLElement>(`[data-ticket-${part}]`));
    if (!ticket || !form || !foot || !below) return;
    const settle = () => {
      const table = box.current?.querySelector<HTMLElement>("[data-ticket-ways]");
      if (table) height.current = table.offsetHeight + 8;
      const others = [...ticket.children].reduce((sum, part) => (part === form || part === foot || part === below ? sum : sum + (part as HTMLElement).offsetHeight), 0);
      const least = parseFloat(getComputedStyle(below).minHeight) || 0;
      setRoomy(others + form.scrollHeight + foot.offsetHeight + (table ? 0 : height.current) + least <= ticket.clientHeight);
    };
    settle();
    const sizes = new ResizeObserver(settle);
    for (const part of [ticket, form, foot, ...form.children]) sizes.observe(part);
    return () => sizes.disconnect();
  }, [box, open, roomy]);
  return roomy;
}

/**
 * What the order costs, right over the button, as the two ways of sending it: as a maker (the wait and the chance under it) and right now, as a
 * taker. The one the ticket would send is lit, and a press on the other one changes to it: it sends nothing. The arrow opens the three ways side
 * by side (a market order, the Smart Maker at the desk's urgency, a Passive TWAP), the cheapest marked. Every figure is an estimate
 * (src/estimate.ts). While there is no size or no book the two cards stand with a dash for what is not known: the button under them never moves
 * (it went 44 px up for a moment at every change of the size, from under the pointer).
 */
export function CostChoice(props: {
  cost: TicketCost | null;
  method: TicketMethod;
  onMethod: (method: TicketMethod) => void;
  /** a market order is not there for this market (the reason) */
  takerOff?: string;
  isBuy: boolean;
  size: number;
  rates: RatesBps | null;
  book: TicketBook | null;
}) {
  const desk = useDesk();
  const urgency = makerUrgency(desk.urgency);
  const all = ticketWays({ isBuy: props.isBuy, size: props.size, rates: props.rates, book: props.book, urgency });
  const wait = all && wayWaitText(all.smartMaker);
  // what the ticket itself has priced (fees without the book) is said on the card it would send
  const known = (method: TicketMethod): number | null => (method === props.method ? (props.cost?.usd ?? null) : null);
  const cards: { method: TicketMethod; way: "smart_maker" | "taker"; name: string; note: string; usd: number | null; off?: string }[] = [
    { method: "maker", way: "smart_maker", name: "Smart Maker", note: wait ?? "", usd: all ? all.smartMaker.usd : known("maker") },
    { method: "taker", way: "taker", name: "Market", note: "right now", usd: all ? all.taker.usd : known("taker"), off: props.takerOff },
  ];
  const mine = cards[props.method === "taker" ? 1 : 0].usd;
  const box = useRef<HTMLDivElement>(null);
  const roomy = useWaysRoom(box, desk.ways);
  // no room for the table under the cards: it is laid over the page while it is asked for, and the size stays where it is
  const over = useFloatMenu(WAYS_W);
  const inline = desk.ways && roomy;
  const shown = inline || (!roomy && over.open);
  // how the card's figure adds up: the fee, half the spread saved or paid, a price move if the estimate has one (leanTicket.ts `costSum`)
  const made = (method: TicketMethod): string | undefined => {
    const way = all && (method === "taker" ? all.taker : all.smartMaker);
    if (!way || !all || !props.book) return undefined;
    return costSumText(costSum(way, props.book, props.size, all.taker.feesUsd), way.way);
  };
  const table = (
    <>
      <div className="flex items-center justify-between text-fg-faint">
        Every way, side by side
        <HelpDot id="cost" />
      </div>
      {!all &&
        ["Market", "Smart Maker", "Passive TWAP"].map((name) => (
          <div key={name} className="text-fg-faint" data-ticket-way-waits title="It is worked out once the order has a size and the book is read.">
            <div className="num flex items-baseline justify-between">
              <span>{name}</span>—
            </div>
            <div className="text-caption">estimate</div>
          </div>
        ))}
      {all && wayRows(all, props.method, urgency).map((row) => (
        <div key={row.kind} title={row.title} data-ticket-way={row.kind} data-cheapest={row.cheapest || undefined} data-chosen={row.chosen || undefined}>
          <div className="num flex items-baseline gap-2 whitespace-nowrap">
            <span className={cx("min-w-0 flex-1 truncate", row.chosen ? "font-semibold text-fg-strong" : "text-fg")}>{row.name}</span>
            <span className={row.cheapest ? "font-semibold text-bid" : "text-fg"}>{groupedUsd(row.usd)}</span>
            <span className="min-w-[4em] text-right text-fg-dim">{row.bps}</span>
            <span className="min-w-[3.6em] text-right text-fg-dim">{row.time}</span>
            <span className="min-w-[2.6em] text-right text-fg-dim">{row.chance}</span>
          </div>
          <div className="num flex items-baseline justify-between gap-2 text-caption text-fg-faint">
            <span>{row.range ? `half land in ${groupedUsd(row.range)}` : "estimate"}</span>
            {row.cheapest && <span className="text-bid">cheapest</span>}
          </div>
        </div>
      ))}
    </>
  );
  return (
    <div ref={box} data-ticket-estimate={props.method} data-estimate-card>
      <div data-ticket-cost={mine === null ? "" : mine.toFixed(4)} className="text-value" style={{ containerType: "inline-size" }}>
        <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="What the order costs, sent by the Smart Maker and at market">
          {cards.map((card) => {
            const on = card.method === props.method;
            const figure = card.usd === null ? "—" : groupedUsd(costUsdText(Math.abs(card.usd)));
            return (
              // the card is the surface: its button, and in the corner of the second one the small button of every way, side by side and not one over the other
              <div key={card.way} data-choices className={cx("flex min-w-0 items-end rounded-ctl border transition-colors", on ? "border-transparent bg-seg-on" : "border-frame bg-elevated hover:border-ink-600 hover:bg-ink-750")}>
              <button
                type="button"
                aria-pressed={on}
                aria-disabled={card.off ? true : undefined}
                data-estimate-row={card.way}
                data-chosen={on || undefined}
                title={card.off ?? (all ? `${made(card.method) ?? ""}\n${estimateLineTitle(all, card.method, urgency)}`.trim() : costLineTitle(card.method === props.method ? props.cost : null, card.method))}
                className={cx("flex min-w-0 flex-1 cursor-pointer flex-col self-stretch rounded-ctl px-2.5 py-1 text-left", card.off && "cursor-not-allowed opacity-40")}
                onClick={() => !card.off && props.onMethod(card.method)}
              >
                <span className={cx("text-read", on ? "text-fg" : "text-fg-dim")}>{card.name}</span>
                {/* the line under the name is there before the tape is read: the card does not grow when its figures come */}
                <span className={cx("num block min-h-[calc(17px+var(--k-fs-step))] whitespace-nowrap text-read", on ? "text-fg-dim" : "text-fg-faint")}>{card.note}</span>
                {/* a price against the mid that is better than the fees is a gain: it is said as one, not as a cost with a minus */}
                <span className={cx("num whitespace-nowrap text-read", on ? "text-fg-dim" : "text-fg-faint")} title={made(card.method)} data-ticket-made>
                  {card.usd !== null && card.usd < 0 ? "earns" : "costs"} <span className={cx("text-title font-semibold", on ? "text-fg-strong" : "text-fg-dim")}>{figure}</span>
                </span>
              </button>
              {card.way === "taker" && (
                <button
                  type="button"
                  className={cx("mb-1.5 mr-1.5 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border border-ink-600 bg-ctl text-fg-dim hover:bg-ink-650 hover:text-fg", waysUp(figure))}
                  ref={over.trigger}
                  aria-expanded={shown}
                  aria-label="Every way of sending this order, side by side"
                  title={`${shown ? "Fold" : "Show"} every way of sending this order side by side: a market order, a Smart Maker and a Passive TWAP`}
                  data-ticket-estimate-line
                  onClick={() => (roomy ? saveDesk({ ways: !desk.ways }) : over.setOpen(!over.open))}
                >
                  <Caret className={cx("shrink-0", shown && "rotate-180")} />
                </button>
              )}
              </div>
            );
          })}
        </div>
      </div>
      {inline && (
        <div className="mt-2 space-y-1 border-b border-line pb-2 text-read" data-ticket-ways>
          {table}
        </div>
      )}
      {!roomy &&
        over.open &&
        createPortal(
          <div ref={over.menu} role="dialog" aria-label="Every way of sending this order, side by side" data-overlay className="menu-card fixed z-[60] space-y-1 overflow-y-auto p-3 text-read" style={over.style} data-ticket-ways="over">
            {table}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** A line of the figures under the button: what it is, and its value at the right. */
export function FigureRow(props: { label: ReactNode; children: ReactNode; title?: string; tone?: string; data?: Record<string, string> }) {
  return (
    <div className="flex min-h-6 items-center justify-between gap-3 text-read" title={props.title} {...props.data}>
      <span className="flex min-w-0 shrink-0 items-center whitespace-nowrap text-fg-dim">{props.label}</span>
      <span className={cx("num min-w-0 text-right", props.tone ?? "text-fg")}>{props.children}</span>
    </div>
  );
}
