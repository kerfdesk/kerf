// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Smart Maker & Ladder: post-only execution with the Anti-Snipe Shield, a live book-impact
// estimate of what the same order would cost as a market order, and the scaled ladder.

import { stopWord } from "../stopWord.ts";
import { chaseName, chasePhaseWords, chaseStrip, savedWords } from "../chasing";
import { isChaseExit } from "../closing";
import { placementOfTask } from "../placement";
import { useSubmitLock } from "../tiltStore";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isSpot, marketName, NOT_ON_SPOT, sellableSize, spotAvailable, spotFree, spotPctSize, spotSellProblem, spotTokens, type SpotFree } from "../carry";
import { explain } from "../errors";
import { share } from "../shareMode";
import { readPref, writePref } from "../prefs";
import { useKept } from "../kept";
import { useAnnounceTicket } from "../ticketPresence";
import { cx, fmtBps, fmtDuration, fmtFixed, fmtPx, fmtSignedBps, fmtSignedUsd, fmtSizeUsd, fmtSpan, fmtTickPx, fmtUsd, pxText } from "../format";
import { DEFAULT_TRADING, fitDefaultSize, noteSizeField, recordSizeFit, sizeFieldUntouched, sizeFitNote, sizeFitNoteFor, useTrading } from "../tradingDefaults";
import { prefsStore } from "../prefsStore";
import { RttBadge } from "./RttBadge";
import { REDUCE_ONLY_NOTE, REPRICE_OVERFILL_NOTE, SHIELD_NOTE, STRICT_OVERFILL_NOTE, repriceLabel, sliceHint } from "../notices";
import { MIN_ORDER_USD, sizeForUsd } from "../order";
import { isRiskMode, orderSize, planRequest, planStopConfig, planValue, sizeProblemOf, typedPrice, type PlanForm, type SizeMode } from "../plan";
import { ticketTouched } from "../ticketOpen";
import type { Press } from "../pressGuard";
import { coreHasBook, coreListedAt, coreLists, deskNow as deskOnScreen, deskShown, getSnapshot, post, pressOnDesk, priceOf, setMakerForm, useStore, type MakerForm } from "../store";
import { deskMoved } from "../askedOn";
import { startToast, toast } from "../toast";
import type { Chase, Impact, LeverageView, OrderPlan, RouterSnapshot } from "../types";
import { isOpenEntry } from "../entry";
import { isOpenIceberg } from "../iceberg";
import { EntryCard, EntryForm, useEntries, useEntryTrigger } from "./EntryPanel";
import { IcebergCard, IcebergForm, useIcebergSide, useIcebergs } from "./IcebergPanel";
import { ladderRows } from "../ladder";
import { LadderCard, LadderForm, useLadders } from "./LadderPanel";
import { MarketPulse } from "./MarketPulse";
import { cockpitPref } from "../deskPrefs";
import { showsPerpPulse } from "../cockpit";
import { LeverageButton } from "./LeverageButton";
import { LinkChip } from "./LinkChip";
import { MarketText } from "./MarketText";
import { moveTicket, ticketCoin, useLinkChoice, useLinkedCoin } from "../linkStore";
import { PerpPulse } from "./PerpPulse";
import { PlanBox, PlanFields, SizeModeSwitch } from "./PlanFields";
import { carrySize, dollarsText, sizeServed, useOwnWay } from "./ticket/ticketSize";
import { DEFAULT_TOXICITY, HOLD_MAX_S, HOLD_MIN_S, TOXICITY_HELP, TOXICITY_HINT, TOXICITY_TAG, toxicityBadge, toxicityBlocked, toxicityConfig, toxicityProblems, toxicityReadings, toxicityStatsText, toxicitySummary, type ToxicityForm } from "../toxicity";
import { SizePct, usePlan } from "./sizing";
import { sendMarket } from "../hotkeyActions";
import { ticketCost, type TicketMethod } from "../leanTicket";
import { CostChoice, FigureRow, LeanSize, LeanStop, MethodSwitch, SwitchRow, type LeanAlgo } from "./ticket/LeanParts";
import { LimitForm } from "./ticket/LimitForm";
import { AccountRows } from "./trading/AccountTiles";
import { Caret } from "./workspace/menuKit";
import { PanelHeadContent } from "./workspace/PanelHead";
import { Hip3Line } from "./ticket/Hip3Line";
import { stopBpsOf } from "../liqEstimate";
import { LiqLine, StopNote } from "./ticket/LiqLine";
import { MarketCard, UrgencyRow } from "./ticket/MarketCard";
import { useWholeCard } from "./ticket/wholeCard";
import { NightLadderCard } from "./trading/LadderCard";
import { currentDesk, useDesk, type Urgency } from "../deskShell";
import { URGENCY_LABEL, URGENCY_WHAT, canTake, forecastText, forecastTitle, makerUrgency, takeText } from "../urgency";
import { riskPctHint, roundedEquity, toNumber, usableEquity } from "../unifiedAccount";
import { EXCHANGE_STOP_TOOLTIP, ExchangeStopFields, StopBadge, exchangeStopText, stopConfig, stopSummary } from "./stops";
import { stopMissing, stopProblem } from "../stopDraft";
import { ticketStopServed } from "../stopServed";
import { actionLabel, feeEdge, fmtFeeUsd, fmtMoneySigned, stopAhead, ticketMargin, ticketRates, ticketSizeText, type TicketStop } from "../ticket";
import { ShieldChip } from "./ShieldChip";
import { foldText, planTasks, taskBoxCap, wholeRowsHeight, type TaskItem } from "../taskFold";
import { foldedNotes, readyCardPref, useCardOpen } from "../taskCards";
import { SavingsLine, SavingsSplit, TicketGroup, TicketSummary, type SummaryInput } from "./TicketSummary";
import { TwapCard, TwapForm } from "./TwapPanel";
import { ActionButton, ErrorLine, EventFeed, Field, FoldedNotes, NumberInput, OFFSET_LABEL, OffsetField, Toggle, Truncated, useHeight } from "./ui";
import { advancedSummary, capFirst, makerRefusal, sentence } from "./ticket/rules";
import { TicketAction, TicketFootSlot, TicketLeverage } from "./ticket/TicketAction";
import { AdvancedRow, Capsule, SideSwitch } from "./ticket/TicketControls";
import { ROUTE_TONE, SplitToggle, useVenues, VenueChip, VenueRows } from "./venues";

const IMPACT_SIZES: [string, number][] = [
  ["$1k", 1_000],
  ["$10k", 10_000],
  ["$25k", 25_000],
  ["$50k", 50_000],
];

// Phases are status, not direction: graphite / white, amber while stepping back, red on failure.
const PHASE_TONE: Record<string, string> = {
  resting: "border-ink-600 text-fg-strong",
  retreat: "border-amber/60 text-amber",
  placing: "border-line text-fg",
  requoting: "border-line text-fg",
  canceling: "border-amber/50 text-amber",
  settling: "border-amber/50 text-amber",
  parked: "border-amber/50 text-amber",
  paused: "border-ask/50 text-ask",
  waiting: "border-line text-fg-dim",
  done: "border-ink-600 text-fg-strong",
  canceled: "border-line text-fg-dim",
  failed: "border-ask/60 text-ask",
};


/** The control a finished task's folded line ends with: unfolds the details (the same switch as the + of its header, which is the − that folds them again). */
function DetailsButton(props: { onClick: () => void }) {
  return (
    <button type="button" className="btn btn-ghost px-1.5 py-0 text-read normal-case tracking-normal" aria-expanded={false} data-after-order-toggle title="Show the order feed and the details of this task" onClick={props.onClick}>
      Details
    </button>
  );
}

/**
 * What a Smart Maker task saved against a market taker, as two figures that mean different things: Fee Saved (the maker fee against the taker
 * fee on what filled, net of the builder fee: guaranteed) and Price vs Arrival (the fill price against the taker benchmark at arrival: the market's
 * drift while the order waited, either sign), and their sum as a small net line. No headline calls a price drift "saved".
 */
function SavingsWidget(props: { chase: Chase; compact?: boolean }) {
  const s = props.chase.savings;
  const filled = s.filled_sz > 0;
  return (
    <SavingsSplit
      title="vs Market Taker"
      benchmark="arrival"
      figures={{ feeUsd: s.fee_saved_usd, priceUsd: s.price_saved_usd, netUsd: s.saved_usd, netBps: s.saved_bps, filledUsd: filled ? s.filled_usd : 0 }}
      right={
        <span className="num text-read text-fg-faint">
          benchmark {fmtPx(s.benchmark_px)}
          {!s.benchmark_complete && " (thin book)"}
        </span>
      }
      footer={
        <>
          <div className="num mt-1.5 grid grid-cols-2 gap-2 text-read text-fg-dim">
            <span>
              vwap <span className="text-fg">{fmtPx(s.fill_vwap)}</span>
            </span>
            <span title="builder fee included in the result">
              builder <span className="text-fg">{fmtUsd(s.builder_fee_usd, 3)}</span>
            </span>
          </div>
          <div className="num mt-1 text-read text-fg-faint">
            taker {fmtBps(s.taker_fee_bps, 2)} vs maker {fmtBps(s.maker_fee_bps, 2)} + builder {fmtBps(s.builder_fee_bps, 2)} - net of the builder fee
          </div>
        </>
      }
    />
  );
}

export function ShieldLine(props: { chase: Chase; now: number }) {
  const { shield } = props.chase;
  if (!shield.enabled) return <div className="text-read text-fg-faint">Anti-Snipe Shield off</div>;
  const s = shield.stats;
  const active = shield.active_until_ms != null && shield.active_until_ms > props.now;
  const avg = s.verdicts > 0 ? s.adverse_bps_sum / s.verdicts : null;
  return (
    <div className={cx("num flex flex-wrap items-baseline gap-x-3 rounded-ctl border px-2 py-1 text-read", active ? "border-amber/60 bg-amber/10" : "border-line bg-ink-900")}>
      <span className={cx("font-bold uppercase tracking-wider", active ? "text-amber" : "text-fg-dim")}>
        {active ? "▲ Anti-Snipe: retreated" : "Anti-Snipe armed"}
      </span>
      <span className="text-fg-dim">
        toxic retreats <span className="text-fg">{s.retreats}</span>
      </span>
      <span className="text-fg-dim">
        confirmed <span className="text-fg-strong">{s.confirmed}</span> · false alarms <span className="text-fg">{s.false_alarms}</span>
      </span>
      {avg != null && (
        <span className="text-fg-dim" title="average move against our side 3 s after each retreat">
          avg move after <span className="text-fg">{fmtSignedBps(avg, 1)}</span>
        </span>
      )}
      <span className="text-fg-faint">
        depth {s.depth_shocks} · imbalance {s.imbalances} · oracle {s.oracle_shifts}
      </span>
    </div>
  );
}

/** The state of the Toxicity Guard in a task's header: nothing while the guard is off. */
function ToxicityChip(props: { chase: Chase; now: number }) {
  const badge = toxicityBadge(props.chase.toxicity, props.now);
  if (!badge) return null;
  return (
    <span data-toxicity-badge={badge.label} className={cx("chip whitespace-nowrap", badge.tone === "active" ? "border-amber/60 text-amber" : "border-line text-fg-dim")} title={badge.title}>
      {badge.label}
    </span>
  );
}

/** The guard's readings and counts in a task's card, under the shield's line. */
export function ToxicityLine(props: { chase: Chase; now: number }) {
  const { toxicity } = props.chase;
  const badge = toxicityBadge(toxicity, props.now);
  if (!toxicity || !badge) return null;
  return (
    <div data-toxicity-line className={cx("num flex flex-wrap items-baseline gap-x-3 rounded-ctl border px-2 py-1 text-read", badge.tone === "active" ? "border-amber/60 bg-amber/10" : "border-line bg-ink-900")} title={TOXICITY_HELP}>
      <span className={cx("font-bold uppercase tracking-wider", badge.tone === "active" ? "text-amber" : "text-fg-dim")}>toxicity guard {badge.label.toLowerCase()}</span>
      <span className="text-fg-dim">{toxicityReadings(toxicity)}</span>
      <span className="text-fg-faint">{toxicityStatsText(toxicity)}</span>
    </div>
  );
}

/** Dollars saved against a taker, as the strip of a working task writes them: "$0.12", "$0.025", "-$0.05". */
function savedText(usd: number): string {
  return `${usd < 0 ? "-" : ""}${fmtFeeUsd(usd)}`;
}

/**
 * The live strip of a working Smart Maker or Chase Exit: the side of the book it chases and where its
 * order rests now, how many times it has re-quoted, what it has saved against a market taker on what
 * filled and what it saves if the rest fills too (src/chasing.ts). Every number is the task's own.
 */
function ChasingStrip(props: { chase: Chase; szd: number | undefined; pxMax?: number }) {
  const { chase } = props;
  const strip = chaseStrip(chase);
  const px = strip.px != null && Number(strip.px) > 0 ? fmtTickPx(Number(strip.px), props.szd ?? 2, props.pxMax) : null;
  const tone = (usd: number) => (usd < 0 ? "text-ask" : "text-bid");
  return (
    <div
      data-chase-strip={chase.id}
      data-chasing-px={strip.px ?? ""}
      data-wrap-large
      className="num block truncate border-b border-line bg-ink-900 px-3 py-0 text-read leading-[16px] text-fg-dim"
      title={`${strip.label}: a post-only order that follows the best ${chase.is_buy ? "bid" : "ask"} and pays the maker fee.\nSaving vs taker so far: KERF's figure for what has filled, price and fees against crossing the spread at arrival.\nIf fully filled: that, plus the fee edge of ${fmtFixed(strip.edgeBps, 2)} bps (taker minus maker and builder, this task's rates) on the size still to fill at the resting price.`}
    >
      <span data-chasing-tag={chase.is_buy ? "bid" : "ask"} className={cx("chasing-tag mr-1 border px-1 font-sans text-caption font-bold uppercase leading-[14px] tracking-[0.1em]", chase.is_buy ? "border-bid/60 bg-bid/15 text-bid" : "border-ask/60 bg-ask/15 text-ask")}>
        {strip.label}
      </span>{" "}
      {px ? <span className="text-read font-semibold text-fg-strong">{px}</span> : <span className="text-fg-faint">no order on the book right now</span>}
      {/* one line: what does not fit is cut with an ellipsis, and the whole of it is in the tooltip */}
      <span>
        {" "}
        · re-quoted <span className="text-fg">{strip.requotes}x</span>
      </span>
      {strip.savedUsd != null ? (
        <span>
          {" "}
          · saving vs taker so far <span className={cx("font-semibold", tone(strip.savedUsd))}>{savedText(strip.savedUsd)}</span> (filled {strip.filledPct}%)
        </span>
      ) : (
        <span> · nothing filled yet</span>
      )}
      {strip.fullUsd != null && (
        <span>
          {" "}
          · if fully filled <span className={cx("font-semibold", tone(strip.fullUsd))}>{savedText(strip.fullUsd)}</span>
        </span>
      )}
    </div>
  );
}

/** The urgency of a task in its card: "Normal · takes in 42 s · 72% in 30 s". Nothing for a passive order with no forecast. */
function UrgencyNote(props: { chase: Chase; now: number }) {
  const { chase } = props;
  const urgency = chase.urgency ?? "passive";
  const parts = [urgency !== "passive" ? URGENCY_LABEL[urgency] : null, takeText(chase, props.now), chase.taking ? null : forecastText(chase.forecast)].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <span className="num whitespace-nowrap text-read text-fg-dim" data-chase-urgency={urgency} title={`${URGENCY_WHAT[urgency]} ${chase.taking ? `Taking what is left: ${chase.taking}.` : forecastTitle(chase.forecast)}`}>
      {parts.join(" · ")}
    </span>
  );
}

/** What a Smart Maker did, whole: its savings, its guards, its settings and the feed of its orders. `stack`: one column (the ticket of the new desk). */
function ChaseDetails(props: { chase: Chase; paper: boolean; now: number; error: string; stack?: boolean }) {
  const { chase, stack } = props;
  return (
    <div className={stack ? "space-y-3 pt-2" : "grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)] gap-3 p-3"}>
      <div className="space-y-2">
        <SavingsWidget chase={chase} />
        <ShieldLine chase={chase} now={props.now} />
        <ToxicityLine chase={chase} now={props.now} />
        <div className={cx("num grid gap-2 text-read text-fg-dim", stack ? "grid-cols-2" : "grid-cols-4")}>
          <span>
            requotes <span className="text-fg">{chase.stats.requotes}</span>
          </span>
          <span>
            alo rejects <span className="text-fg">{chase.stats.alo_rejects}</span>
          </span>
          <span>
            fills <span className="text-fg">{chase.stats.fills}</span>
          </span>
          <span title="current minimum time between requotes (widens when the book flickers)">
            throttle <span className="text-fg">{chase.requote_interval_ms} ms</span>
          </span>
          <span>
            offset <span className="text-fg">{chase.offset_ticks} tick</span>
          </span>
          <span>
            limit <span className="text-fg">{chase.limit_px ?? "—"}</span>
          </span>
          <span>
            slice <span className="text-fg">{chase.slice_sz == null ? "full" : share.amount(String(chase.slice_sz))}</span>
            {chase.stealth && (
              <span className="text-fg-strong" title="Stealth Randomization: slices vary +-15 %, 100-400 ms between them">
                {" "}
                +-15%
              </span>
            )}
          </span>
          <span title={chase.zero_overfill ? STRICT_OVERFILL_NOTE : "how a resting order is moved"}>
            mode <span className="text-fg">{repriceLabel(chase)}</span>
          </span>
        </div>
        {chase.reason && <div className={cx("whitespace-pre-line text-read", chase.outcome === "failed" ? "text-ask" : "text-fg-dim")}>{explain(chase.reason)}</div>}
        {chase.builder_lost_on_modify && (
          <div className="border border-amber/40 bg-amber/10 px-2 py-1 text-read text-amber">A fill after batchModify carried no builder fee - switched to cancel + replace.</div>
        )}
        <ErrorLine message={props.error} />
      </div>
      <div className="rounded-ctl border border-line bg-ink-900">
        <div className="label border-b border-line px-2 py-1">Order feed · latency per action</div>
        <EventFeed events={chase.events} paper={props.paper} className="h-[196px]" />
      </div>
    </div>
  );
}

/**
 * What a finished task's fills cost against a market order, in words (src/chasing.ts `savedWords`). The long words when the line has room
 * for them beside its buttons, the short ones when it has not: measured, since the card is as wide as its ticket and the text as large
 * as the person set it.
 */
function SavedWords(props: { usd: number }) {
  const words = savedWords(props.usd, fmtMoneySigned(Math.abs(props.usd)).replace(/^[+-]/, ""));
  const box = useRef<HTMLSpanElement>(null);
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    // the line: this text and, at its right, the buttons of the card
    const line = el?.closest<HTMLElement>("[data-savings-row]");
    if (!el || !line) return;
    const measure = () => {
      const probe = el.querySelector<HTMLElement>("[data-saved-probe]");
      const buttons = line.querySelector<HTMLElement>("[data-savings-buttons]");
      if (!probe) return;
      const gap = Number.parseFloat(getComputedStyle(line).columnGap) || 0;
      setShort(probe.offsetWidth + (buttons ? buttons.offsetWidth + gap : 0) > line.clientWidth + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(line);
    return () => observer.disconnect();
  }, [words.lead, words.money]);
  const tail = short ? words.short : words.long;
  return (
    <span ref={box} className="relative" data-saved-words={short ? "short" : "long"} data-saved-worse={words.worse ? "" : undefined}>
      {words.lead} <span className={words.worse ? "text-ask" : "text-bid"}>{words.money}</span> {tail}
      {/* the long words, where nobody sees them: their width is what the line is asked for */}
      <span className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap" aria-hidden="true" data-saved-probe>
        {words.lead} {words.money} {words.long}
      </span>
    </span>
  );
}

/**
 * A Smart Maker under the button of the ticket (v1.3.1): what it buys and how much of it is done, where it rests, Take now and Cancel. The arrow
 * opens the whole of it. Finished: what the fills cost less than at market, and Dismiss.
 */
function LeanChaseCard(props: { chase: Chase; paper: boolean; now: number }) {
  const { chase } = props;
  const [error, setError] = useState("");
  const active = !chase.outcome;
  const [open, toggle] = useCardOpen(active);
  const market = useStore((s) => s.marketByCoin.get(chase.coin));
  const exit = useStore((s) => isChaseExit(s.state?.chase_exits, chase.id));
  const szd = market?.sz_decimals;
  const name = market?.name || chase.coin;
  const elapsed = (chase.finished_ms ?? props.now) - chase.started_ms;
  const saved = chase.savings;
  const act = "inline-flex min-h-6 cursor-pointer items-center whitespace-nowrap rounded-[6px] border border-ink-600 bg-ctl px-1.5 text-read font-medium text-fg-dim hover:bg-ink-650 hover:text-fg";
  return (
    <div className="shrink-0 rounded-ctl bg-ink-800 px-3 py-2" data-chase-card={chase.id}>
      <div className="flex items-baseline gap-2 text-read" title={`#${chase.id} · ${fmtDuration(elapsed)} · ${share.amount(String(chase.filled_sz))} of ${share.amount(String(chase.total_sz))} ${name}`}>
        <span className="min-w-0 flex-1 truncate font-medium text-fg-strong">
          {chaseName(chase)}, <span className={chase.is_buy ? "text-bid" : "text-ask"}>{chase.is_buy ? "buy" : "sell"}</span> <span className="num">{share.amount(String(chase.total_sz))}</span> {name}
        </span>
        <span className={cx("num shrink-0", chase.outcome === "failed" ? "text-ask" : "text-fg-dim")} data-chase-done>
          {active ? `${Math.floor(chase.progress * 100)}%` : chasePhaseWords(chase.phase).word}
        </span>
      </div>
      <div className="my-1.5 h-[3px] overflow-hidden rounded-full bg-ink-700">
        <div className={cx("h-full rounded-full transition-all duration-150", chase.outcome === "failed" ? "bg-ask" : chase.is_buy ? "bg-bid" : "bg-ask")} style={{ width: `${chase.progress * 100}%` }} />
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-read text-fg-faint" data-savings-row>
        {active ? (
          <span className="num whitespace-nowrap" title={chasePhaseWords(chase.phase).what || undefined} data-chase-phase={chase.phase}>
            {chasePhaseWords(chase.phase).word}
            {chase.resting_px && ` at ${fmtTickPx(Number(chase.resting_px), szd ?? 2, market?.px_max_decimals)}`}
          </span>
        ) : chaseName(chase) === "Market" ? (
          // a market order is not measured against a market order: the price it got and the fee it paid
          <span className="num whitespace-nowrap" data-market-line>
            {saved.filled_sz > 0 && saved.fill_vwap != null ? `filled at ${fmtTickPx(saved.fill_vwap, szd ?? 2, market?.px_max_decimals)} · fee ${fmtUsd(saved.fees_paid_usd)}` : "nothing filled"}
          </span>
        ) : (
          <span className="num whitespace-nowrap" data-savings-line title={`Fee saved ${fmtMoneySigned(saved.fee_saved_usd)} (the maker fee against the taker fee on what filled) and price against arrival ${fmtMoneySigned(saved.price_saved_usd)} (the market's drift while the order waited: either sign).`}>
            {saved.filled_sz > 0 ? <SavedWords usd={saved.saved_usd} /> : "nothing filled"}
          </span>
        )}
        <span className="ml-auto flex items-center" data-savings-buttons>
          {active && canTake(chase) && (
            <span data-chase-take={chase.id}>
              <ActionButton bare className={act} title="Take what is left now, at market. The task stays the same task: its exchange stop and take-profit go on." onError={setError} onClick={() => post("/api/chase/take", { id: chase.id })}>
                Take now
              </ActionButton>
            </span>
          )}
          {active ? (
            <ActionButton bare className={act} title="Stop this task and cancel the order it has resting" onError={setError} onClick={() => post("/api/chase/cancel", { id: chase.id })}>
              Cancel
            </ActionButton>
          ) : (
            <ActionButton bare className={act} title="Take this finished task off the list" onError={setError} onClick={() => post("/api/dismiss", { id: chase.id })}>
              Dismiss
            </ActionButton>
          )}
          <button type="button" className={cx(act, "w-6 justify-center px-0")} data-after-order-toggle onClick={toggle} aria-expanded={open} aria-label={open ? "Fold the details" : "Show the details"} title={open ? "Fold the details" : "The whole task: what it saved, its settings and the feed of its orders"}>
            <Caret className={cx("shrink-0", open && "rotate-180")} />
          </button>
        </span>
      </div>
      {/* what is out of the ordinary, a line of its own: a stop on the exchange, a guard that holds it, an exit */}
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden [&:not(:empty)]:pt-1">
        {active && <ToxicityChip chase={chase} now={props.now} />}
        {active && <UrgencyNote chase={chase} now={props.now} />}
        <StopBadge engineId={chase.id} szd={szd} />
        {exit && (
          <span className="chip whitespace-nowrap border-ink-600 bg-ink-700 text-fg-strong" data-chase-exit-badge title="Chase exit: a reduce-only Smart Maker that follows the best bid or ask and closes the position. It never goes to market: no taker fee, and it may not fill if the market runs away.">
            Chase exit
          </span>
        )}
        {chase.reduce_only && (
          <span className="chip whitespace-nowrap border-line text-fg-dim" data-reduce-only-badge title="reduce-only: it can only shrink the position">
            reduce-only
          </span>
        )}
      </div>
      {!open && (
        <FoldedNotes
          notes={foldedNotes({
            reason: chase.reason,
            failed: chase.outcome === "failed",
            warn: chase.builder_lost_on_modify ? "A fill after batchModify carried no builder fee - switched to cancel + replace." : null,
            error,
          })}
        />
      )}
      {open && (
        <>
          {active && <ChasingStrip chase={chase} szd={szd} pxMax={market?.px_max_decimals} />}
          <ChaseDetails stack chase={chase} paper={props.paper} now={props.now} error={error} />
        </>
      )}
    </div>
  );
}

function ChaseCard(props: { chase: Chase; paper: boolean; now: number }) {
  const { chase } = props;
  const [error, setError] = useState("");
  const active = !chase.outcome;
  // compact until the person opens it (../taskCards.ts): a working task is its header and what it chases, a finished one its header and what it saved
  const [open, toggle] = useCardOpen(active);
  const elapsed = (chase.finished_ms ?? props.now) - chase.started_ms;
  const szd = useStore((s) => s.marketByCoin.get(chase.coin)?.sz_decimals);
  const pxMax = useStore((s) => s.marketByCoin.get(chase.coin)?.px_max_decimals);
  const name = useStore((s) => s.marketByCoin.get(chase.coin)?.name) || chase.coin;
  const exit = useStore((s) => isChaseExit(s.state?.chase_exits, chase.id));
  return (
    <div className={cx("panel shrink-0", active && "border-ink-600")} data-chase-card={chase.id}>
      {/* wraps in a narrow column (1080p at 150 %): Cancel never ends up past the card's edge */}
      <div className="panel-hd min-h-[24px] flex-wrap gap-y-1 py-0">
        <span className={cx("chip", chase.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{chase.is_buy ? "buy" : "sell"}</span>
        <span className="num text-value font-semibold text-fg-strong" title={name !== chase.coin ? chase.coin : undefined}>
          {name}
        </span>
        <span className="num whitespace-nowrap text-read text-fg-dim">
          {share.amount(String(chase.filled_sz))} / {share.amount(String(chase.total_sz))}
        </span>
        <span className={cx("chip min-w-[76px] justify-center", PHASE_TONE[chase.phase] ?? "border-line text-fg-dim")} title={chasePhaseWords(chase.phase).what || undefined} data-chase-phase={chase.phase}>
          {active && chase.phase === "resting" && <span className="pulse h-1.5 w-1.5 rounded-full bg-fg-strong" />}
          {chasePhaseWords(chase.phase).word}
        </span>
        {active && <ToxicityChip chase={chase} now={props.now} />}
        {active && <UrgencyNote chase={chase} now={props.now} />}
        {chase.resting_px && (
          <span className="num whitespace-nowrap text-read text-fg">
            {share.amount(String(chase.resting_sz))} @ <span className="text-fg">{pxText(chase.resting_px)}</span>
          </span>
        )}
        <StopBadge engineId={chase.id} szd={szd} />
        {exit && (
          <span className="chip whitespace-nowrap border-ink-600 bg-ink-700 text-fg-strong" data-chase-exit-badge title="CHASE EXIT: a reduce-only Smart Maker that follows the best bid or ask and closes the position. It never goes to market: no taker fee, and it may not fill if the market runs away.">
            CHASE EXIT
          </span>
        )}
        {chase.reduce_only && (
          <span className="chip whitespace-nowrap border-line text-fg-dim" data-reduce-only-badge title="reduce-only: it can only shrink the position">
            reduce-only
          </span>
        )}
        <PlacementBadge info={placementOfTask("maker")} />
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{chase.id} · {fmtDuration(elapsed)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0 py-0.5" onClick={toggle} title={open ? "Collapse" : "Expand"} aria-expanded={open}>
            {open ? "−" : "+"}
          </button>
          {active && canTake(chase) && (
            <span data-chase-take={chase.id}>
              <ActionButton className="py-0.5" title="Take what is left now, at market. The task stays the same task: its exchange stop and take-profit go on." onError={setError} onClick={() => post("/api/chase/take", { id: chase.id })}>
                Take
              </ActionButton>
            </span>
          )}
          {active ? (
            <ActionButton className="btn-ask py-0.5" title="Stop this task and cancel the order it has resting" onError={setError} onClick={() => post("/api/chase/cancel", { id: chase.id })}>
              Cancel
            </ActionButton>
          ) : (
            <ActionButton className="btn-ghost py-0.5" title="Take this finished task off the list" onError={setError} onClick={() => post("/api/dismiss", { id: chase.id })}>
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>

      <div className={cx("bg-ink-900", active ? "h-[2px]" : open ? "h-1" : "h-[3px]")}>
        <div className={cx("h-full transition-all duration-300", chase.outcome === "failed" ? "bg-ask" : "bg-fg-dim")} style={{ width: `${chase.progress * 100}%` }} />
      </div>

      {/* a working task says what it chases and what it saves, folded or not */}
      {active && <ChasingStrip chase={chase} szd={szd} pxMax={pxMax} />}
      {/* a finished task, folded: the two figures it saved, on one line */}
      {!active && !open && (
        <SavingsLine
          figures={{ feeUsd: chase.savings.fee_saved_usd, priceUsd: chase.savings.price_saved_usd, netUsd: chase.savings.saved_usd, netBps: chase.savings.saved_bps, filledUsd: chase.savings.filled_sz > 0 ? chase.savings.filled_usd : 0 }}
          benchmark="arrival"
          right={<DetailsButton onClick={toggle} />}
        />
      )}
      {!open && (
        <FoldedNotes
          notes={foldedNotes({
            reason: chase.reason,
            failed: chase.outcome === "failed",
            warn: chase.builder_lost_on_modify ? "A fill after batchModify carried no builder fee - switched to cancel + replace." : null,
            error,
          })}
        />
      )}

      {open && <ChaseDetails chase={chase} paper={props.paper} now={props.now} error={error} />}
    </div>
  );
}

// A Smart Maker split across deployers: one size and one budget, a resting order per venue.
function RouterCard(props: { router: RouterSnapshot; paper: boolean; now: number }) {
  const { router } = props;
  const [error, setError] = useState("");
  const active = !router.outcome;
  // compact until the person opens it (../taskCards.ts)
  const [open, toggle] = useCardOpen(active);
  const szd = useStore((s) => s.marketByCoin.get(router.coins[0])?.sz_decimals);
  return (
    <div className={cx("panel task-card shrink-0", active && "border-ink-600")}>
      <div className="panel-hd min-h-[28px] flex-wrap gap-y-1 py-0.5">
        <span className="panel-title">Smart Maker · Split</span>
        <span className={cx("chip", router.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{router.is_buy ? "buy" : "sell"}</span>
        <span className="num whitespace-nowrap text-value font-semibold text-fg-strong">{router.coins.join(" + ")}</span>
        <span className={cx("chip min-w-[76px] justify-center whitespace-nowrap", ROUTE_TONE[router.phase] ?? "border-line text-fg-dim")}>
          {router.phase === "working" && <span className="pulse h-1.5 w-1.5 rounded-full bg-fg-strong" />}
          {router.phase}
        </span>
        <PlacementBadge info={placementOfTask("split")} />
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{router.id} · {fmtDuration((router.finished_ms ?? props.now) - router.started_ms)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0 py-0.5" onClick={toggle} title={open ? "Collapse" : "Expand"} aria-expanded={open}>
            {open ? "−" : "+"}
          </button>
          {active ? (
            <ActionButton className="btn-ask py-0.5" title="Stop this task and cancel the orders it has resting" onError={setError} onClick={() => post("/api/chase/cancel", { id: router.id })}>
              Cancel
            </ActionButton>
          ) : (
            <ActionButton className="btn-ghost py-0.5" title="Take this finished task off the list" onError={setError} onClick={() => post("/api/dismiss", { id: router.id })}>
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>

      <div className="h-1 bg-ink-900">
        <div className={cx("h-full transition-all duration-300", router.outcome === "failed" ? "bg-ask" : "bg-fg-dim")} style={{ width: `${router.progress * 100}%` }} />
      </div>
      {/* folded, working or finished: what it has filled, on one line */}
      {!open && (
        <div className="num flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-3 py-1 text-read text-fg-dim" data-after-order-line>
          <span>
            filled{" "}
            <span className="text-fg">
              {share.amount(String(router.filled_sz))} / {share.amount(String(router.total_sz))}
            </span>{" "}
            · <span className="text-fg">{fmtSizeUsd(router.filled_usd)}</span>
          </span>
          <span>
            avg price <span className="text-fg">{fmtPx(router.avg_px)}</span>
          </span>
          <span className="ml-auto">
            <DetailsButton onClick={toggle} />
          </span>
        </div>
      )}
      {!open && <FoldedNotes notes={foldedNotes({ reason: router.reason, failed: router.outcome === "failed", error })} />}

      {open && (
        <div className="task-grid grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)] gap-3 p-3">
          <div className="space-y-2">
            <div className="num grid grid-cols-2 gap-x-3 gap-y-0.5 text-read text-fg-dim">
              <span>
                filled{" "}
                <span className="text-fg">
                  {share.amount(String(router.filled_sz))} / {share.amount(String(router.total_sz))}
                </span>{" "}
                · <span className="text-fg">{fmtSizeUsd(router.filled_usd)}</span>
              </span>
              <span>
                avg price <span className="text-fg">{fmtPx(router.avg_px)}</span> · fills <span className="text-fg">{router.stats.fills}</span>
              </span>
              <span title="times a share moved from one deployer to another">
                reallocations <span className="text-fg">{router.stats.reallocations}</span>
              </span>
              <span>
                limit <span className="text-fg">{router.price_limit ?? "—"}</span>
              </span>
            </div>
            <VenueRows router={router} szd={szd} />
            {router.reason && <div className={cx("whitespace-pre-line text-read", router.outcome === "failed" ? "text-ask" : "text-fg-dim")}>{explain(router.reason)}</div>}
            <ErrorLine message={error} />
          </div>
          <div className="rounded-ctl border border-line bg-ink-900">
            <div className="label border-b border-line px-2 py-1">Order feed · latency per action</div>
            <EventFeed events={router.events} paper={props.paper} className="h-[196px]" />
          </div>
        </div>
      )}
    </div>
  );
}

/** A market whose book has not come this long after the connected core listed its markets is asked about anyway: the core's own answer is then shown. */
const IMPACT_FUSE_MS = 3000;
/** While the core has no book of the market yet, the ticket looks again this often, so the figure appears as the book does. */
const IMPACT_LOOK_MS = 250;

function useImpact(coin: string, isBuy: boolean, usd: number) {
  // of this market, side and size alone: until the effect has run, the figure of the ones before is still here
  const at = `${coin}|${isBuy}|${usd}`;
  const [answer, setAnswer] = useState<{ at: string; impact: Impact } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setAnswer(null);
    if (!coin || !(usd > 0)) return;
    let alive = true;
    let waiting = false;
    // A core that has just started (the LIVE lock was opened or closed) or was just shown another market has no book of it for a moment, and the
    // question was refused with HTTP 400 once a second until it had: it is asked once the core of this session has sent the market's book.
    const ready = () => {
      if (coreHasBook(coin)) return true;
      const listed = coreLists(coin) ? coreListedAt() : null;
      return listed !== null && performance.now() - listed > IMPACT_FUSE_MS;
    };
    const ask = () =>
      post<Impact | { pending: string }>("/api/impact", { coin, is_buy: isBuy, usd })
        .then((data) => {
          if (!alive) return;
          // "not yet" (the core's book of this market is on its way): no figure, and the next look asks again
          setAnswer("pending" in data ? null : { at, impact: data });
          setError("");
        })
        .catch((e: Error) => alive && setError(e.message));
    const run = () => {
      waiting = !ready();
      if (!waiting) return void ask();
      // the figure on screen was measured against the book of the core before this one
      setAnswer(null);
      setError("");
    };
    const first = setTimeout(run, 120);
    const timer = setInterval(run, 1000);
    const look = setInterval(() => {
      if (!waiting || !ready()) return;
      waiting = false;
      ask();
    }, IMPACT_LOOK_MS);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(look);
    };
  }, [coin, isBuy, usd]);
  return { impact: answer?.at === at ? answer.impact : null, error };
}

function ImpactBox(props: { impact: Impact | null; error: string; szd: number; pxMax?: number; usd: number; onSize: (usd: number) => void }) {
  const { impact } = props;
  const chips = (
    <span className="seg-group seg-group-sm grid-flow-col">
      {IMPACT_SIZES.map(([label, usd]) => (
        <button key={label} type="button" aria-pressed={props.usd === usd} onClick={() => props.onSize(usd)} className={cx("seg num px-1", props.usd === usd && "seg-on")} title={`See the impact of a ${label} market order`}>
          {label}
        </button>
      ))}
    </span>
  );
  if (!impact) {
    return (
      // as tall as the answer it waits for: nothing under it moves when the answer comes
      <div data-book-impact="waiting" className="min-h-[72px] space-y-1 overflow-hidden rounded-ctl border border-line bg-ink-900 px-2 py-1 text-read text-fg-faint">
        <div className="flex items-center justify-between gap-1.5">
          <span className="label min-w-0 truncate" title="Book impact">Book impact</span>
          {chips}
        </div>
        <div className="truncate" title={props.error || undefined}>
          {props.error || "Waiting for the order book…"}
        </div>
      </div>
    );
  }
  const detail = `Market ${impact.is_buy ? "buy" : "sell"} ${fmtSizeUsd(impact.notional_usd)}: sweep VWAP ${fmtTickPx(impact.sweep_vwap, props.szd, props.pxMax)} over ${impact.sweep_levels} level${impact.sweep_levels === 1 ? "" : "s"}, touch ${fmtUsd(impact.touch_usd, 0)}.\nMarket taker cost ${fmtUsd(impact.taker_cost_usd)} (+${impact.taker_fee_bps.toFixed(2)} bps fee) · Smart Maker cost ${fmtUsd(impact.maker_cost_usd)} (+${(impact.maker_fee_bps + impact.builder_fee_bps).toFixed(2)} bps maker + builder).`;
  return (
    // as tall as its three lines (72 px at the desk's text size; 64 px cut the feet of the third line since the reading text is 12/17 px)
    <div data-book-impact="fresh" className="num min-h-[72px] overflow-hidden rounded-ctl border border-line bg-ink-900 px-2 py-1 text-read" title={detail}>
      <div className="flex items-center justify-between gap-1.5">
        <span className="label min-w-0 truncate" title="Book impact">Book impact</span>
        {chips}
      </div>
      <div className="mt-1 flex items-baseline justify-between gap-2 text-fg-dim">
        <span className="min-w-0 truncate">
          Market {impact.is_buy ? "buy" : "sell"} <span className={impact.impact_bps > 2 ? "text-amber" : "text-fg"}>{fmtSignedBps(impact.impact_bps)}</span> · {impact.sweep_levels} lvl
        </span>
        <span className="whitespace-nowrap">
          VWAP <span className="text-fg">{fmtTickPx(impact.sweep_vwap, props.szd, props.pxMax)}</span>
        </span>
      </div>
      {/* fees and the spread together: the summary above the button has the fee edge alone */}
      <div className="flex items-baseline justify-between gap-2">
        {impact.book_complete ? (
          <span className="min-w-0 truncate text-fg-dim" title="What a Smart Maker saves against a market order of this size: fees and the spread it would cross">Maker vs market</span>
        ) : (
          <span className="min-w-0 truncate text-amber" title="Visible book is thinner than the order: the real taker cost is higher.">
            Thin book: a market order costs more
          </span>
        )}
        <span data-impact-savings className={cx("whitespace-nowrap font-semibold", impact.est_savings_usd >= 0 ? "text-bid" : "text-amber")}>
          {fmtSignedUsd(impact.est_savings_usd)} <span className="font-normal">({fmtSignedBps(impact.est_savings_bps, 1)})</span>
        </span>
      </div>
    </div>
  );
}

/** The id of the Smart Maker form's START button: Mirror and Fade (X-Ray) focus it after they filled the form in. */
export const MAKER_START_ID = "maker-start";

// mirrors `default_max_chase` in the core
const DEFAULT_MAX_CHASE_BPS = 50;

/** The Max chase field as sent: empty means the default; `null` for a value the core would clamp. */
function maxChaseBps(text: string): number | null {
  if (text.trim() === "") return DEFAULT_MAX_CHASE_BPS;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The form as a spot market reads it: sizing by a stop-loss is for perps, so a form left in a risk
 * mode sizes by dollars there.
 */
export function planFormOf(form: MakerForm, spot: boolean): PlanForm {
  // the leverage button is the one place the leverage is set: the plan counts the margin at the market's own setting, whatever a stale form still holds
  const own = form.leverage === "" ? form : { ...form, leverage: "" };
  return spot && isRiskMode(own.sizing) ? { ...own, sizing: "usd" } : own;
}

/**
 * The exchange stop the form's order carries: the stop-loss and take-profit prices of the plan when
 * a stop-loss price is set and its switch is on, else the stop fields' own. None on spot, with
 * Reduce only, or while the switch is off.
 */
export function makerStop(form: MakerForm, isBuy: boolean, spot: boolean) {
  if (spot || form.reduceOnly || !form.stopDraft.on) return null;
  return typedPrice(form.stop) != null ? planStopConfig(form) : stopConfig(form.stopDraft, undefined, isBuy);
}

/** The stop as a line of the Ready card and the toasts: "off", "SL @ 95.2 · TP @ 110" or the stop fields' summary. */
function makerStopText(form: MakerForm, spot: boolean): string {
  if (spot || form.reduceOnly || !form.stopDraft.on) return "off";
  if (typedPrice(form.stop) == null) return stopSummary(form.stopDraft);
  const tp = typedPrice(form.tpPx);
  return `${stopWord().sl} @ ${pxText(form.stop)}${tp != null ? ` · ${stopWord().tp} @ ${pxText(form.tpPx)}` : ""}`;
}

/** Whether the form's order goes to several deployers: a split needs the whole size shown and opens positions. */
export function makerSplits(form: MakerForm): boolean {
  return form.split && !form.reduceOnly && !(Number(form.slice) > 0);
}

/** Whether the guard is out of play because the order is split: each deployer's task has none. */
function guardSplit(form: MakerForm, spot: boolean): boolean {
  return !spot && makerSplits(form);
}

/** The Toxicity Guard the form's order carries: only when it is on, and not on a split order. */
export function makerToxicity(form: MakerForm, spot: boolean) {
  return guardSplit(form, spot) ? null : toxicityConfig(form.toxicity ?? DEFAULT_TOXICITY);
}

/** What stops the order because of the guard's settings (null: nothing, or the guard is off or not used). */
export function makerToxicityProblem(form: MakerForm, spot: boolean): string | null {
  return guardSplit(form, spot) ? null : toxicityBlocked(form.toxicity ?? DEFAULT_TOXICITY);
}

/**
 * Starts a Smart Maker from the form as it stands; the Start button and the execution hotkeys
 * both go through here, so they send the same request. A risk mode needs the plan's size: the
 * form passes the one it shows, a hotkey has it computed for its own side first. On a spot market
 * the order is never reduce-only, carries no exchange stop and is never split, and a sell larger
 * than the free balance of the token is refused here (there are no spot shorts).
 */
export async function startMaker(coin: string, isBuy: boolean, form: MakerForm, shown?: OrderPlan | null, asked_urgency?: Urgency, onSent?: () => void, given?: Press): Promise<{ id: number; venues?: string[] }> {
  const snapshot = getSnapshot();
  let by = given;
  // v1.3: the new desk sends its makers with the desk's urgency; the classic desk has no such control and sends none (passive, as in 1.2).
  // `now` is a market order that keeps the form's stop: one order, whole, on this market.
  const desk = currentDesk();
  const urgency = asked_urgency ?? (desk.shell === "modes" ? makerUrgency(desk.urgency) : undefined);
  const atMarket = urgency === "now";
  const market = snapshot.marketByCoin.get(coin);
  const spot = isSpot(market);
  const asked = planFormOf(form, spot);
  const guardProblem = makerToxicityProblem(form, spot);
  if (guardProblem) throw new Error(guardProblem);
  let plan: OrderPlan | null = null;
  if (isRiskMode(asked.sizing)) {
    const request = planRequest(coin, isBuy, asked, !atMarket);
    if (!request) throw new Error("Risk sizing needs the risk and a stop-loss price");
    if (!shown) by ??= pressOnDesk();
    plan = shown ?? (await post<OrderPlan>("/api/order/plan", request));
  }
  const size = orderSize(asked, plan);
  if (!((size.usd ?? size.size ?? 0) > 0)) throw new Error("Enter a size first");
  if (spot && !isBuy) {
    // a hotkey toast reads "Smart Maker SELL $1,000 HYPE/USDC: only 12.34 HYPE free to sell ($740.40)"
    const price = priceOf(coin);
    const problem = spotSellProblem(plan ? plan.notional_usd : (size.usd ?? (size.size ?? 0) * (price ?? 0)), price, spotFree(snapshot.state?.spot, market));
    if (problem) throw new Error(problem);
  }
  const guard = makerToxicity(form, spot);
  const started = await post<{ id: number; venues?: string[] }>("/api/chase/start", {
    coin,
    is_buy: isBuy,
    usd: size.usd,
    size: size.size,
    offset_ticks: form.offset,
    max_chase_bps: maxChaseBps(form.maxChase) ?? DEFAULT_MAX_CHASE_BPS,
    slice_usd: !atMarket && Number(form.slice) > 0 ? Number(form.slice) : null,
    reduce_only: spot ? false : form.reduceOnly,
    shield_enabled: form.shield,
    exchange_stop: makerStop(form, isBuy, spot),
    stealth: !atMarket && form.stealth && Number(form.slice) > 0,
    split: !atMarket && !spot && makerSplits(form),
    zero_overfill: form.strict,
    // absent unless Setup names one: the engine's own pace is the default
    ...(Number(form.requoteMs) > 0 ? { min_requote_ms: Number(form.requoteMs) } : {}),
    // absent unless the guard is on: the core's default is off
    ...(guard && !atMarket ? { toxicity: guard } : {}),
    // absent on the classic desk: the core's default is passive
    ...(urgency ? { urgency } : {}),
    // Normal alone has a price of its own to leave
    ...(urgency === "normal" && form.joinBest ? { join_best: true } : {}),
  }, onSent, by);
  ticketStopServed(form);
  sizeServed();
  return started;
}

export interface ReadyPreview {
  mode: "maker" | "ladder" | "twap" | "entry" | "iceberg";
  isBuy: boolean;
  usd: number;
  /** Passive TWAP: the duration */
  minutes?: number;
  offset: number;
  shield: boolean;
  /** the exchange stop as a line ("off", "SL 2%") */
  stop: string;
  reduceOnly: boolean;
}

// READY TO EXECUTE: what the form would do, what it costs against a market order, and the protections, while no task is working. Since v1.2.0 it is
// one line under the task cards (the order, its leverage and its fees) and its Details opens the card: the card is 116 px, and with it the candles had
// less than 45 % of a 1920x1080 window (39 % beside two finished tasks). It has no button of its own: the ticket's one
// action button (the foot of the form) is the only place an order is started from. The Smart Maker has no card: its summary above the button
// says the same (see WorkingList); the ladder, the TWAP, the breakout entry and the iceberg have none, so theirs stays.
/** The kinds of order in the words of the ticket's tabs. */
const LEAN_READY: Record<string, string> = { maker: "Smart Maker", twap: "TWAP", entry: "Breakout", iceberg: "Iceberg", ladder: "Ladder" };

function ReadyCard(props: { preview: ReadyPreview; paper: boolean; /** the one line under the task cards, not the card */ line?: boolean; /** the line of the new desk: the order in the words of its tabs, whole; what it costs is in the figures over it */ lean?: boolean }) {
  const selectedCoin = useStore((s) => s.state?.selected.coin) ?? "";
  // the form's market: the selected one while the order entry's chip is Blue
  const coin = useLinkedCoin("entry") || selectedCoin;
  const market = useStore((s) => s.marketByCoin.get(coin));
  const leverage = useStore((s) => (coin === s.state?.selected.coin ? s.state.selected.leverage : undefined));
  const hello = useStore((s) => s.hello);
  const p = props.preview;
  const spot = isSpot(market);
  // the ticket's own fee model (src/ticket.ts): builder codes do not apply to the buying side of spot trades
  const rates = ticketRates(market, hello, p.isBuy);
  const edge = rates ? feeEdge(rates, p.usd || 0, p.mode === "maker" ? "maker" : "algo") : null;
  const maker = edge?.allInBps ?? 0;
  const taker = edge?.takerBps ?? 0;
  const saving = edge?.saveUsd ?? 0;
  const side = p.isBuy ? "BUY" : "SELL";
  const exchangeTrigger = useEntryTrigger() === "exchange" && !spot;
  const stop = spot ? `off (${NOT_ON_SPOT})` : p.reduceOnly ? "off (reduce only)" : p.stop;
  const name = <span className="num font-semibold text-fg-strong">{coin ? marketName(coin, market) : "—"}</span>;
  const leverageWords = spot ? (
    <span className="text-fg-faint"> · spot, no leverage</span>
  ) : (
    leverage && (
      <span className="text-fg-faint">
        {" "}
        · <span className="num">{leverage.value}x</span> {leverage.cross ? "cross" : "isolated"}
      </span>
    )
  );
  const feesTitle = p.mode === "entry" ? "a breakout entry takes liquidity at the cross: the taker fee, and no KERF fee (KERF's fee is on the post-only orders of its algorithms alone)" : "all-in maker fee plus KERF's builder fee, against the taker fee a market order would pay";
  const fees = (
    <>
      {p.mode === "entry" ? (
        <>
          an entry takes at the cross: taker <span className="num text-fg">{fmtFixed(taker, 2)} bps</span>, no KERF fee
        </>
      ) : (
        <>
          {p.mode === "maker" ? "maker, no KERF fee" : spot && p.isBuy ? "maker (no builder fee on a spot buy)" : "maker + builder"} <span className="num text-fg">{fmtFixed(maker, 2)} bps</span> vs taker <span className="num text-fg">{fmtFixed(taker, 2)} bps</span>
        </>
      )}
      {p.mode !== "ladder" && p.mode !== "entry" && p.mode !== "iceberg" && p.usd > 0 && (
        <>
          {" "}
          → <span className={cx("num font-semibold", saving >= 0 ? "text-bid" : "text-amber")}>{fmtSignedUsd(saving, 3)}</span> on fees alone
        </>
      )}
    </>
  );
  if (props.line) {
    const sideWord = <span className={p.isBuy ? "text-bid" : "text-ask"}>{side}</span>;
    // the order as the card names it, less the hint of what to set on the left (the form says it), then its leverage and its fees
    return (
      <span className="flex min-w-[9rem] flex-[1_1_0%] items-center gap-2" data-ready-line>
        <span className="label shrink-0" title="No task is running: this is what the form on the left would start">
          Ready
        </span>
        {props.lean ? (
          <span className="min-w-0 flex-1 break-words" data-ready-words>
            {name}: {LEAN_READY[p.mode]}, <span className={p.isBuy ? "text-bid" : "text-side-sell"}>{p.isBuy ? "buy" : "sell"}</span>
            {(p.mode === "maker" || p.mode === "twap") && p.usd > 0 && <span className="num"> {fmtSizeUsd(p.usd)}</span>}
            {p.mode === "twap" && p.minutes != null && p.minutes > 0 && ` over ${fmtSpan(p.minutes * 60_000)}`}
          </span>
        ) : (
        <Truncated className="min-w-0 flex-1" data-wrap-large>
          {name} ·{" "}
          {p.mode === "maker" ? (
            <>
              Smart Maker {sideWord} <span className="num">{fmtSizeUsd(p.usd)}</span>
            </>
          ) : p.mode === "twap" ? (
            <>
              Passive TWAP {sideWord} <span className="num">{fmtSizeUsd(p.usd)}</span>
              {p.minutes != null && p.minutes > 0 && ` over ${fmtSpan(p.minutes * 60_000)}`}
            </>
          ) : p.mode === "entry" ? (
            <>Breakout entry</>
          ) : p.mode === "iceberg" ? (
            <>Iceberg {sideWord}</>
          ) : (
            <>Scaled Ladder {sideWord}</>
          )}
          {leverageWords} · {fees}
        </Truncated>
        )}
        {/* the word a finished task's folded line ends with: a second "+" would stand next to "+1 earlier finished task" */}
        <button type="button" className="btn btn-sm btn-ghost shrink-0 px-1.5 text-read normal-case tracking-normal" aria-expanded={false} title="Show the whole summary: what the form would start, its fees and its protection" data-ready-toggle onClick={() => readyCardPref.set("open")}>
          Details
        </button>
      </span>
    );
  }
  return (
    <section className="panel shrink-0">
      <div className="panel-hd">
        <span className="panel-title">Ready to execute</span>
        <span className="text-read text-fg-faint">no task running yet</span>
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost w-7 shrink-0 px-0" aria-expanded aria-label="Fold the summary of the order" title="Fold the summary into one line under the task cards" data-ready-toggle onClick={() => readyCardPref.set("compact")}>
          −
        </button>
        {props.paper && <span className="chip border-line text-fg-dim">paper</span>}
      </div>
      <div className="px-3 py-2.5" data-ready-card>
        <div className="min-w-0 space-y-1.5 text-read">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="label w-16 shrink-0">Order</span>
            <Truncated className="min-w-0 flex-1 text-fg" title={p.mode === "entry" ? (exchangeTrigger ? "Breakout entry: set the level on the left. Its trigger rests on Hyperliquid." : "Breakout entry: set the level on the left. Nothing rests on the exchange before the cross.") : undefined}>
              {name} ·{" "}
              {p.mode === "maker" ? (
                <>
                  Smart Maker <span className={p.isBuy ? "text-bid" : "text-ask"}>{side}</span> <span className="num">{fmtSizeUsd(p.usd)}</span> · {OFFSET_LABEL[p.offset] ?? `${p.offset} ticks`}
                </>
              ) : p.mode === "twap" ? (
                <>
                  Passive TWAP <span className={p.isBuy ? "text-bid" : "text-ask"}>{side}</span> <span className="num">{fmtSizeUsd(p.usd)}</span>
                  {p.minutes != null && p.minutes > 0 && ` over ${fmtSpan(p.minutes * 60_000)}`}
                </>
              ) : p.mode === "entry" ? (
                <>Breakout entry - set the level on the left</>
              ) : p.mode === "iceberg" ? (
                <>
                  Iceberg <span className={p.isBuy ? "text-bid" : "text-ask"}>{side}</span> - set the price and the sizes on the left
                </>
              ) : (
                <>
                  Scaled Ladder <span className={p.isBuy ? "text-bid" : "text-ask"}>{side}</span> - set the range on the left, or click two prices in the book
                </>
              )}
              {leverageWords}
            </Truncated>
          </div>
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="label w-16 shrink-0">Fees</span>
            <span className="min-w-0 truncate text-fg-dim" title={feesTitle}>
              {fees}
            </span>
          </div>
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="label w-16 shrink-0">Protect</span>
            {p.mode === "entry" ? (
              exchangeTrigger ? (
                <span className="min-w-0 truncate text-fg-dim" title="The trigger rests on Hyperliquid and fires there even while KERF is closed. The exchange stop is attached by KERF when the trigger fills, so only while KERF runs.">
                  exchange trigger: fires with the desk closed · its stop is attached only while this desk runs
                </span>
              ) : (
                <span className="min-w-0 truncate text-fg-dim" title="A local trigger: nothing rests on Hyperliquid before the cross, so a closed desk never fires it. The exchange stop and Auto-BE / trailing are set in the form.">
                  local trigger: fires only while this desk runs · stop and trailing from the form
                </span>
              )
            ) : p.mode === "iceberg" ? (
              <span className="min-w-0 truncate text-fg-dim" title="An iceberg only builds the size, one slice at a time. CANCEL ALL, FLATTEN ALL and Stop All stop it.">
                no exchange stop · CANCEL ALL / FLATTEN ALL stop it
              </span>
            ) : (
              <>
                <span className="min-w-0 truncate text-fg-dim">
                  <span title={SHIELD_NOTE}>Anti-Snipe</span> <span className={p.shield ? "font-semibold text-fg-strong" : "text-fg-faint"}>{p.shield ? "on" : "off"}</span> · {stopWord().exchange}{" "}
                  <span className={stop === "off" || stop.startsWith("off") ? "text-fg-faint" : "font-semibold text-fg-strong"}>{stop}</span>
                </span>
                {/* the bare word Shield is the Anti-Snipe Shield only: its honest state, next to the per-order readout */}
                <ShieldChip className="self-center" />
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

// The working tasks (right column). The only part of this tab that follows the 4 Hz state
// stream; the form on the left re-renders on its own inputs only.
/** What the "+N more tasks" row under the box costs: its 24 px, the 8 px under it and the column's gap. */
const TASK_ROW_PX = 36;

/** What the task box leaves the form of a workspace ticket before it takes any room (the form shrinks below it only when the frame cannot hold the head, the tasks' row and the foot as well). */
const TICKET_FORM_FLOOR_PX = 132;

/** The ticket's form needs this much of its own height before the tasks get any: down to the bottom of the Size field (the last field of the Amount group), as the form is scrolled to now. */
function sizeFieldNeed(column: HTMLElement): number {
  const form = column.querySelector<HTMLElement>("[data-ticket-form]");
  // The Amount group is the Size field and the rows that belong to it (its quick sizes, the way the size is given, a note on how it fits): a row of it is whole or not shown, so the form
  // needs the whole group, not the Size field alone (it needed the field only, and the Notional row under it stood half behind the cards at 1280x720). Below the group the form's lower
  // edge fades over `--k-form-fade` (src/index.css): the group ends above it.
  const group = form?.querySelector<HTMLElement>('[data-ticket-group="size"]');
  if (!form || !group) return 0;
  const fade = parseFloat(getComputedStyle(form).getPropertyValue("--k-form-fade")) || 0;
  return Math.ceil(group.getBoundingClientRect().bottom - form.getBoundingClientRect().top + form.scrollTop + fade);
}

/**
 * The least the form of a workspace ticket may be given for the tasks: what shows its Size field whole when the form is scrolled to it (the field, the padding above it and the
 * fade under it). Under it the tasks are not drawn in the ticket at all (TaskBox "gone"): they are listed in the strip beside the chart and in the bottom panel, and the form keeps
 * every pixel the frame has for the Size field and the BUY / SELL button. A form with no Size field (the other four order types) keeps its floor.
 */
function formLeast(column: HTMLElement): number {
  const form = column.querySelector<HTMLElement>("[data-ticket-form]");
  const fields = form?.querySelectorAll<HTMLElement>('[data-ticket-group="size"] [data-field]');
  const field = fields && fields.length > 0 ? fields[fields.length - 1] : null;
  if (!form || !field) return TICKET_FORM_FLOOR_PX;
  const style = getComputedStyle(form);
  const fade = parseFloat(style.getPropertyValue("--k-form-fade")) || 0;
  return Math.ceil(field.getBoundingClientRect().height + (parseFloat(style.paddingTop) || 0) + fade);
}

/**
 * What works on the ticket, then the market's card (the position and the resting orders), in the room the form and the Account lines leave.
 * The card is drawn whole or not at all (ticket/wholeCard.ts): half of it under the Account line says nothing a person can trust.
 */
function TicketWorking(props: { paper: boolean; preview: ReadyPreview; coin: string | null | undefined }) {
  const box = useRef<HTMLDivElement>(null);
  const whole = useWholeCard(box);
  return (
    <div ref={box} className="flex-1 space-y-2 overflow-y-auto" data-ticket-working>
      <WorkingList paper={props.paper} preview={props.preview} night />
      {props.coin && <MarketCard coin={props.coin} hidden={!whole} />}
    </div>
  );
}

function WorkingList(props: { paper: boolean; preview: ReadyPreview; share?: number; /** the Night ticket: a ladder is drawn as the Night card (trading/LadderCard.tsx) */ night?: boolean; /** the ticket of a workspace panel: the box gives way to the Size field (see TaskBox) */ keep?: boolean; /** margin classes of what the list draws (the box, its "+N more" row and the fold's line), for a list that stands inside a card (the ticket of a workspace panel) */ edge?: string }) {
  const chases = useStore((s) => s.state?.chases) ?? [];
  const routers = useStore((s) => s.state?.routers) ?? [];
  const twaps = useStore((s) => s.state?.twaps) ?? [];
  const entries = useEntries();
  const icebergs = useIcebergs();
  const ladders = useLadders();
  const now = useStore((s) => s.state?.now) ?? 0;
  const active = chases.some((c) => !c.outcome) || routers.some((r) => !r.outcome) || twaps.some((t) => !t.outcome) || ladders.some((l) => !l.finished_ms) || entries.some(isOpenEntry) || icebergs.some(isOpenIceberg);
  // the whole list of finished tasks instead of the newest and the fold's line: the person's own choice, for this visit
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  // the Smart Maker form has its own summary above its button (SIZE, MARGIN, RISK, FEES): repeating it here said everything twice. The other order types have no such
  // summary: theirs stands here while nothing works, as one line under the cards until the person opens the card (../taskCards.ts)
  const ready = !active && props.preview.mode !== "maker";
  const readyOpen = readyCardPref.use() === "open";
  const readyLine = ready && !readyOpen;
  const items: TaskItem<ReactNode>[] = [
    // a moved grid has a new id: the chain is one row, and the row stays when the grid under it changes
    ...ladderRows(ladders).map((row) => ({ key: `l${row.chain[0]}`, done: row.pending ? null : (row.ladder.finished_ms ?? null), ids: row.chain, dismissable: true, well: true, node: props.night ? <NightLadderCard key={`l${row.chain[0]}`} row={row} /> : <LadderCard key={`l${row.chain[0]}`} ladder={row.ladder} row={row} paper={props.paper} now={now} /> })),
    ...twaps.map((twap) => ({ key: `t${twap.id}`, done: twap.outcome ? (twap.finished_ms ?? 0) : null, ids: [twap.id], dismissable: true, well: twap.outcome === "done", node: <TwapCard key={`t${twap.id}`} twap={twap} paper={props.paper} /> })),
    ...entries.map((entry) => ({ key: `e${entry.id}`, done: isOpenEntry(entry) ? null : (entry.finished_ms ?? 0), ids: [entry.id], dismissable: true, well: entry.state === "filled", node: <EntryCard key={`e${entry.id}`} entry={entry} paper={props.paper} now={now} /> })),
    // a finished iceberg has no Dismiss: the desk keeps the newest twelve and drops the oldest by itself
    ...icebergs.map((iceberg) => ({ key: `i${iceberg.id}`, done: isOpenIceberg(iceberg) ? null : (iceberg.finished_ms ?? 0), ids: [iceberg.id], dismissable: false, well: iceberg.state === "filled", node: <IcebergCard key={`i${iceberg.id}`} iceberg={iceberg} paper={props.paper} now={now} /> })),
    ...routers.map((router) => ({ key: `r${router.id}`, done: router.outcome ? (router.finished_ms ?? 0) : null, ids: [router.id], dismissable: true, well: router.outcome === "done", node: <RouterCard key={`r${router.id}`} router={router} paper={props.paper} now={now} /> })),
    ...chases.map((chase) => ({ key: `c${chase.id}`, done: chase.outcome ? (chase.finished_ms ?? 0) : null, ids: [chase.id], dismissable: true, well: chase.outcome === "done", node: props.night ? <LeanChaseCard key={chase.id} chase={chase} paper={props.paper} now={now} /> : <ChaseCard key={chase.id} chase={chase} paper={props.paper} now={now} /> })),
  ];
  const plan = planTasks(items, showAll, props.night ? now : undefined);
  const dismissable = plan.finished.filter((item) => item.dismissable);
  // the list was opened and has nothing left to fold: the next finished tasks are folded again
  useEffect(() => {
    if (showAll && !plan.fold) setShowAll(false);
  }, [showAll, plan.fold]);
  // every finished task leaves the list; one that cannot go yet stays and says why
  const dismissAll = async () => {
    let first = "";
    for (const item of dismissable) {
      for (const id of item.ids) {
        await post("/api/dismiss", { id }).catch((refusal: unknown) => {
          first ||= refusal instanceof Error ? refusal.message : String(refusal);
        });
      }
    }
    setShowAll(false);
    if (first) throw new Error(first);
  };
  const cards = (
    <>
      {/* READY TO EXECUTE, opened whole by its line's Details (its − folds it again); it is gone as soon as a task is working */}
      {ready && readyOpen && <ReadyCard preview={props.preview} paper={props.paper} />}
      {/* the working tasks, then the newest finished one while nothing works (see ../taskFold.ts); one array, so a card keeps its state when its task finishes */}
      {[...plan.working, ...plan.shown].map((item) => item.node)}
    </>
  );
  // the line of the finished tasks that are not on screen stands under the cards (and under their box, where they have one: the box then holds cards only);
  // the summary of an order that is not started yet shares its row, so the two cost the chart one line
  const fold = (
    <>
      {(plan.fold || readyLine) && (
        <div className={cx("panel flex min-h-[26px] shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-3 text-read text-fg-dim", props.edge)} data-task-line data-task-fold={plan.fold ? (showAll ? "open" : "closed") : undefined}>
          {readyLine && <ReadyCard preview={props.preview} paper={props.paper} line lean={props.night} />}
          {plan.fold && (
            <>
              <span className={cx("num whitespace-nowrap", readyLine && "border-l border-line pl-3")} data-task-fold-count>
                {foldText(plan.finished.length, plan.shown.length, showAll)}
              </span>
              {error && (
                <span className="min-w-0 truncate text-ask" title={error} role="status">
                  {error.split("\n")[0]}
                </span>
              )}
              <span className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-expanded={showAll}
                  data-task-fold-toggle
                  title={showAll ? "Fold the finished tasks behind this line again" : "List every finished task here, newest first (each with its Details and its Dismiss)"}
                  onClick={() => setShowAll(!showAll)}
                >
                  {showAll ? "Hide" : "Show"}
                </button>
                {dismissable.length > 0 && (
                  <ActionButton className="btn-sm btn-ghost" title={dismissable.length === 1 ? "Take the finished task off the list" : `Take all ${dismissable.length} finished tasks off the list`} onError={setError} onClick={dismissAll}>
                    Dismiss all
                  </ActionButton>
                )}
              </span>
            </>
          )}
        </div>
      )}
    </>
  );
  return props.share ? (
    <>
      <TaskBox share={props.share} edge={props.edge} keep={props.keep ? sizeFieldNeed : undefined} count={plan.working.length + plan.shown.length + (ready && readyOpen ? 1 : 0)}>
        {cards}
      </TaskBox>
      {fold}
    </>
  ) : (
    <>
      {cards}
      {fold}
    </>
  );
}

/**
 * The box of the tasks beside the chart: never taller than `share` of the centre column, and never taller than the room the column has left after the
 * chart's least height, the Perp Pulse and the fold's line (so the column does not scroll for the tasks). When its cards do not fit (a long working task,
 * or the list of finished tasks opened by Show) it scrolls inside itself, and its height is then fitted to whole cards, so that no card is cut by the
 * box's lower edge; every scroll rests with a card at the top (scroll snap). The cards the box does not show are said in a row under it, "+1 more task" (v1.2.3:
 * a box one card tall said nothing of the second, and showed the top edge of it as a sliver): a click brings the next one up.
 */
function TaskBox(props: { share: number; edge?: string; /** the px the form beside the box needs before anything else (see `sizeFieldNeed`): the ticket of a workspace panel keeps its Size field on screen */ keep?: (column: HTMLElement) => number; /** how many cards the box holds now: a box of one card has no other card to bring up or back to, whatever the last count of the cards out of view says */ count?: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // the cards the box does not show now: below its lower edge, and above its upper one (after a scroll)
  const [hidden, setHidden] = useState({ below: 0, above: 0 });
  // the room was short for the form's own need and a whole card with its row: the box stands folded to its row (the cards are one press away) until its person opens it
  const [folded, setFolded] = useState(false);
  const [asked, setAsked] = useState(false);
  // the frame is too short for even the row while the form keeps what shows its Size field: the box and its row are not drawn (the tasks are in the strip and in the bottom panel)
  const [gone, setGone] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    const column = box?.parentElement;
    if (!box || !column) return;
    let frame = 0;
    // a card came into the box since the last fit
    let fresh = false;
    const countHidden = () => {
      const edge = box.getBoundingClientRect();
      let below = 0;
      let above = 0;
      for (const card of box.children) {
        const at = card.getBoundingClientRect();
        if (at.top >= edge.bottom - 1) below += 1;
        else if (at.bottom <= edge.top + 1) above += 1;
      }
      setHidden((before) => (before.below === below && before.above === above ? before : { below, above }));
    };
    // the room a margin takes (a list that stands inside a card has them; the classic column has none, and a negative one gives nothing back)
    const margins = (el: HTMLElement) => {
      const style = getComputedStyle(el);
      return Math.max(0, parseFloat(style.marginTop) || 0) + Math.max(0, parseFloat(style.marginBottom) || 0);
    };
    const fit = () => {
      // the box's margin is measured as it is when the box is open, in both states: a folded box has none of its own (set at the end of this fit), and a decision that counted
      // 8 px more room once it was folded unfolded it again, which with the "+N task" row's room back folded it again: the ticket flipped between the two every half second
      box.style.marginBottom = "";
      // measured as it stands, whole: a box that was left out below is measured open and left out again at the end of this fit, all before a frame is drawn
      box.style.display = "";
      // the heights as they are (offsetHeight rounds: a card of 75.4 px in a box of 75 had its lower border cut)
      const cards = ([...box.children] as HTMLElement[]).map((card) => card.getBoundingClientRect().height);
      const gap = parseFloat(getComputedStyle(box).rowGap) || 0;
      // what the column's other things need: the chart (it grows into the room that is left) its least height, the others what they are
      let others = 0;
      // what the "+N more" row under the box costs while it is on screen (it is in `others`; the decision to fold counts it for the cards there are)
      let rowCost = 0;
      // the same without the row, the form at the least that shows its Size field: what is left for the row is what decides whether the tasks are drawn at all
      let othersLeast = 0;
      let rowShown = 0;
      const columnGap = parseFloat(getComputedStyle(column).rowGap) || 0;
      const need = props.keep ? props.keep(column) : 0;
      const least = props.keep ? formLeast(column) : 0;
      let shown = cards.length > 0 ? 1 : 0;
      for (const child of column.children as HTMLCollectionOf<HTMLElement>) {
        if (child === box) continue;
        const style = getComputedStyle(child);
        if (style.display === "none") continue;
        shown += 1;
        const grows = parseFloat(style.flexGrow) > 0;
        const isRow = child.matches("[data-task-more]");
        if (isRow) {
          rowCost = child.offsetHeight + margins(child) + columnGap;
          rowShown = 1;
        }
        // the form beside the box (it grows) is never less than what it needs to show the Size field
        others += (grows ? Math.max(parseFloat(style.minHeight) || 0, need, props.keep ? TICKET_FORM_FLOOR_PX : 0) : child.offsetHeight) + margins(child);
        if (!isRow) othersLeast += (grows ? Math.max(parseFloat(style.minHeight) || 0, least) : child.offsetHeight) + margins(child);
      }
      const room = column.clientHeight - others - margins(box) - columnGap * Math.max(0, shown - 1);
      // The order of what gives way when the frame is short: the cards first (the box folds to its row), then the row (nothing of the tasks is drawn in the ticket), then the form,
      // which scrolls; the foot and the Size field's room are never given up. The room for the row is measured with the form at its least, so it does not depend on whether the row is
      // there now, and the box is left out or put back by the room alone.
      const roomLeast = column.clientHeight - othersLeast - margins(box) - columnGap * Math.max(0, shown - rowShown - 1);
      const away = props.keep !== undefined && cards.length > 0 && roomLeast < TASK_ROW_PX;
      setGone((before) => (before === away ? before : away));
      if (away) {
        if (asked) setAsked(false);
        setFolded(false);
        box.style.marginBottom = "0";
        box.style.display = "none";
        box.dataset.taskListFitted = "gone";
        fresh = false;
        return;
      }
      // a box that can hold neither its first whole card nor, with more than one card, the row that says so, would take the Size field's room: it folds to the row
      const tight = props.keep !== undefined && cards.length > 0 && room + rowCost < cards[0] + (cards.length > 1 ? TASK_ROW_PX : 0);
      const fold = tight && !asked;
      setFolded((before) => (before === fold ? before : fold));
      if (!tight && asked) setAsked(false);
      box.style.marginBottom = fold ? "0" : "";
      const whole = fold ? 0 : wholeRowsHeight(cards, gap, taskBoxCap(column.clientHeight, props.share, room, cards[0] ?? 0));
      // up to a whole pixel: the box shows at most a pixel of the gap under its last card, never a card cut
      const want = whole === null ? "" : `${Math.ceil(whole - 0.01)}px`;
      if (box.style.maxHeight !== want) box.style.maxHeight = want;
      countHidden();
      box.dataset.taskListFitted = fold ? "folded" : whole === null ? "all" : "rows";
      // the newest thing is at the top: a box that scrolls shows it (scroll snap alone would keep the card it rested on in view, and the new one half out)
      if (fresh && box.scrollTop !== 0) box.scrollTop = 0;
      fresh = false;
    };
    // after the layout of this frame: a change of the box's own height never re-enters the observer in the same frame
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    const sizes = new ResizeObserver(later);
    // the column, what stands in it beside the box (the chart, the Perp Pulse, the fold's line) and every card of the box
    const watch = () => {
      sizes.disconnect();
      sizes.observe(column);
      for (const child of column.children) if (child !== box) sizes.observe(child);
      for (const card of box.children) sizes.observe(card);
    };
    fit();
    watch();
    const cards = new MutationObserver((changes) => {
      if (changes.some((change) => change.target === box && change.addedNodes.length > 0)) fresh = true;
      watch();
      later();
    });
    cards.observe(box, { childList: true });
    cards.observe(column, { childList: true });
    box.addEventListener("scroll", countHidden, { passive: true });
    return () => {
      box.removeEventListener("scroll", countHidden);
      cancelAnimationFrame(frame);
      sizes.disconnect();
      cards.disconnect();
    };
  }, [props.share, asked]);
  // a click brings the next card up (the box rests on a card's top: scroll snap); where none is below, back to the first. A folded box opens first
  const bring = () => {
    const box = ref.current;
    if (!box) return;
    if (folded) {
      setAsked(true);
      return;
    }
    const edge = box.getBoundingClientRect();
    const next = ([...box.children] as HTMLElement[]).find((card) => card.getBoundingClientRect().top >= edge.bottom - 1);
    box.scrollTo({ top: next && hidden.below > 0 ? next.offsetTop - box.offsetTop : 0 });
  };
  // the count of the cards out of view is taken after a frame (the fit): for the frames between a list that shrank to one card and that count the row would say "Back to the first
  // task" over a box that has nothing to scroll to, and the chart would take its 24 px back a few frames late. A box of one card (folded or not, the row names the folded one) has no row.
  const lonely = props.count !== undefined && props.count < 2 && !folded;
  const more = gone || lonely ? "" : folded ? `${hidden.below} task${hidden.below === 1 ? "" : "s"}` : hidden.below > 0 ? `+${hidden.below} more task${hidden.below === 1 ? "" : "s"}` : hidden.above > 0 ? "Back to the first task" : "";
  return (
    <>
      <div ref={ref} className={cx("task-box flex min-h-0 shrink-0 flex-col gap-[6px] overflow-y-auto empty:hidden", props.edge)} data-task-list>
        {props.children}
      </div>
      {more && (
        <button
          type="button"
          data-task-more={folded ? "folded" : hidden.below > 0 ? "below" : "above"}
          className={cx("btn btn-sm btn-ghost shrink-0 justify-between px-3 text-read normal-case tracking-normal", props.edge ?? "-mt-1")}
          title={folded ? "The tasks are folded while the form needs the room: click to show them" : hidden.below > 0 ? "The tasks under the one shown: click to bring the next one up" : "Scroll the list back to its first task"}
          onClick={bring}
        >
          <span className="num">{more}</span>
          <span aria-hidden="true">{hidden.below > 0 ? "▾" : "▴"}</span>
        </button>
      )}
    </>
  );
}

/** `limit`: the new desk's alone (ticket/LimitForm.tsx). */
/** The last request for the form that a ticket has taken: one that is drawn anew does not take it a second time, over what was chosen since. */
let intentTaken = 0;

const TICKET_MODES = ["maker", "limit", "ladder", "twap", "entry", "iceberg"] as const;
type TicketMode = (typeof TICKET_MODES)[number];
// what the tab had kept of the ticket before a reload is taken only when it is one of these
const isTicketMode = (value: unknown): value is TicketMode => TICKET_MODES.includes(value as TicketMode);
const isTicketMethod = (value: unknown): value is TicketMethod => value === "maker" || value === "taker";
const isSide = (value: unknown): value is boolean => typeof value === "boolean";

/** Under this height of the classic page's centre column (1280x720: 379 px) the Perp Pulse leaves it and the task box takes a smaller share: the candles keep 300 px, and 260 beside a working task. */
const SHORT_COLUMN_PX = 420;
/** Under this height of the panel (a 1280x720 page) the form is the short one: no description line, the fee line on one line. */
const COMPACT_BELOW_PX = 480;
/**
 * The same for the workspace panel (CLEAN, SCALPER, ORDERFLOW): it is taller than the classic page's ticket at the same window
 * (567 px at 1280x720), and with the foot as it is the form still has room for its three groups from 600 px up.
 */
const COMPACT_BELOW_STACKED_PX = 600;

/**
 * The five order types of the ticket. A tab shows one word (`word`) and says its whole name to a
 * screen reader and in its tooltip; `line` is the one muted line under the tabs.
 */
const MODES: { value: TicketMode; lead?: string; word: string; tail?: string; what: string; line: string }[] = [
  { value: "maker", lead: "Smart ", word: "Maker", what: "Smart Maker: post-only at the best price, re-quoted as the book moves. It does not cross the spread; Normal and Urgent take the rest at market.", line: "Post-only · follows the touch · Normal and Urgent take the rest at market" },
  { value: "ladder", lead: "Scaled ", word: "Ladder", what: "Scaled Ladder: a grid of orders away from the market, sent as one batch, pulled with one click.", line: "A grid of orders away from the market" },
  { value: "twap", lead: "Passive ", word: "TWAP", what: "Passive TWAP: post-only slices spread over a set time. What a slice leaves unfilled is worked with the next ones.", line: "Post-only slices over a set time" },
  { value: "entry", word: "Breakout", tail: " Entry", what: "Breakout Entry: one capped order when the price crosses a level: watched by this desk, or by a trigger resting on Hyperliquid", line: "One capped order when the price crosses a level" },
  { value: "iceberg", word: "Iceberg", what: "Iceberg: one large order shown in slices: a single visible slice rests at the price, the next goes out when it is done", line: "One large order shown in slices" },
];

const LIMIT_WHAT = "Limit: an order at your own price. It waits in the book until it is taken, or fills at once where the price is through the market.";

/** v1.3: the forms beside Smart Maker and Market on the ticket of the new desk (Limit and TWAP in the row, the others behind More), in its order. */
function leanAlgos(spot: boolean): LeanAlgo<TicketMode>[] {
  return [
    { value: "limit", label: "Limit", what: LIMIT_WHAT },
    ...(["twap", "ladder", "iceberg", "entry"] as const).map((value) => {
      const mode = MODES.find((entry) => entry.value === value) ?? MODES[0];
      return { value, label: mode.word, what: mode.what, off: spot && (value === "ladder" || value === "twap") ? NOT_ON_SPOT : undefined };
    }),
  ];
}

/** The order type capsule: five equal segments, a spot pair has no ladder and no Passive TWAP. */
function ModeTabs(props: { value: TicketMode; onChange: (mode: TicketMode) => void; spot: boolean }) {
  return (
    <Capsule
      value={props.value}
      onChange={props.onChange}
      label="Order type"
      accent
      extra={{ "data-ticket-modes": "" }}
      options={MODES.map((mode) => {
        const off = props.spot && (mode.value === "ladder" || mode.value === "twap");
        return {
          value: mode.value,
          // the words that are not on the tab stay in its text for what searches the page, and in its label for a screen reader
          label: (
            <>
              {mode.lead && <span className="hidden">{mode.lead}</span>}
              {mode.word}
              {mode.tail && <span className="hidden">{mode.tail}</span>}
            </>
          ),
          name: `${mode.lead ?? ""}${mode.word}${mode.tail ?? ""}`,
          title: off ? NOT_ON_SPOT : mode.what,
          disabled: off,
        };
      })}
    />
  );
}

const TOXICITY_OPEN_KEY = "kerf.open.toxicity";

/** The Toxicity Guard of the form: its switch (off by default, with what the engine's own simulation found) and its four main thresholds in a row that opens. */
function ToxicityFields(props: { guard: ToxicityForm; splitting: boolean; onChange: (patch: Partial<ToxicityForm>) => void }) {
  const { guard, splitting } = props;
  const problems = toxicityProblems(guard);
  const [open, setOpen] = useState(() => readPref(TOXICITY_OPEN_KEY, "0") === "1");
  const toggleOpen = () => {
    setOpen(!open);
    writePref(TOXICITY_OPEN_KEY, open ? "0" : "1");
  };
  const on = guard.enabled && !splitting;
  return (
    <div data-toxicity-guard className="space-y-2">
      <div>
        <Toggle checked={on} onChange={(enabled) => props.onChange({ enabled })} label="Toxicity Guard" hint={splitting ? "Not used when the order is split across deployers." : TOXICITY_HINT} title={TOXICITY_HELP} disabled={splitting} />
        {/* under the switch's own words, in line with them */}
        <span data-toxicity-tag className="ml-9 mt-1 inline-block whitespace-nowrap rounded-[3px] border border-amber/50 px-1 font-sans text-caption font-semibold leading-[14px] text-amber" title={TOXICITY_HELP}>
          {TOXICITY_TAG}
        </span>
      </div>
      {on && (
        <>
          <button type="button" data-toxicity-thresholds aria-expanded={open} onClick={toggleOpen} className="flex w-full items-baseline gap-2 text-left text-read text-fg-dim hover:text-fg" title="VPIN high, VPIN pause, how far the book leans against the order, and how long a step back holds">
            <span className={cx("inline-block w-2 transition-transform", open && "rotate-90")}>▸</span>
            <span className="label">Thresholds</span>
            {!open && (
              <span className="num truncate text-fg-faint">
                VPIN {guard.vpinHigh} / {guard.vpinPause} · book {guard.obiAgainst} · hold {guard.holdS} s
              </span>
            )}
          </button>
          {open && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Field label="VPIN high" hint="Tick back" error={problems.vpinHigh} title="VPIN at or above this, with the book leaning against the order: the order rests one tick behind the touch">
                  <NumberInput value={guard.vpinHigh} onChange={(value) => props.onChange({ vpinHigh: value })} step="0.05" invalid={!!problems.vpinHigh} />
                </Field>
                <Field label="VPIN pause" hint="Off book" error={problems.vpinPause} title="VPIN at or above this, with the book leaning against the order: the order comes off the book until the flow calms down">
                  <NumberInput value={guard.vpinPause} onChange={(value) => props.onChange({ vpinPause: value })} step="0.05" invalid={!!problems.vpinPause} />
                </Field>
                <Field label="Book against" hint="OBI" error={problems.obiAgainst} title="How far the weighted book imbalance must lean against the order (a buy: the asks outweigh the bids), 0 to 1">
                  <NumberInput value={guard.obiAgainst} onChange={(value) => props.onChange({ obiAgainst: value })} step="0.05" invalid={!!problems.obiAgainst} />
                </Field>
                <Field label="Hold" error={problems.hold} title={`A step back or a pause holds at least this long (${HOLD_MIN_S} to ${HOLD_MAX_S} s), and longer while the flow stays one-sided`}>
                  <NumberInput value={guard.holdS} onChange={(value) => props.onChange({ holdS: value })} suffix="s" step="0.25" invalid={!!problems.hold} />
                </Field>
              </div>
              <div data-toxicity-help className="text-read leading-snug text-fg-faint">
                {TOXICITY_HELP}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The order entry and the tasks it started. On the fixed page it sits beside the chart; `layout="stack"`
 * is the panel of the workspace: the form, then the tasks that are working, in ONE column that scrolls (the
 * form's own scroller: the header and the foot, the summary and the action, stay where they are).
 */
export function ChasePanel(props: { layout?: "page" | "stack" | "lean" }) {
  // v1.3, the ticket of the new desk: side, size, how it is sent, the stop, one line of cost, the button; the rest is behind More
  const lean = props.layout === "lean";
  const stacked = props.layout === "stack" || lean;
  // the kind of the order and its side are where they were left: a ticket drawn anew (after Review, in another layout) sends the order that was chosen
  const [method, setMethod] = useKept<TicketMethod>("ticket.method", "maker", isTicketMethod);
  const [more, setMore] = useState(false);
  // the desk's one leverage control is here: a panel that also shows the leverage prints it as text while this is on screen
  useAnnounceTicket();
  // a panel too short for the whole form: the form is the short one, so the size field is on screen without a scroll
  const [panelRef, panelH] = useHeight<HTMLDivElement>();
  // the classic page's centre column: at 1280x720 it is 379 px, and the chart needs every one of them (the Perp Pulse's one line is the same card in the workspace's Pulse panel)
  const [columnRef, columnH] = useHeight<HTMLDivElement>();
  const shortColumn = columnH > 0 && columnH < SHORT_COLUMN_PX;
  const compact = panelH > 0 && panelH < (stacked ? COMPACT_BELOW_STACKED_PX : COMPACT_BELOW_PX);
  // the foot of the ticket: the box every order type's action stands in (see ./ticket/TicketAction.tsx)
  const [foot, setFoot] = useState<HTMLDivElement | null>(null);
  const cockpit = cockpitPref.use();
  const selectedCoin = useStore((s) => s.state?.selected.coin) ?? "";
  // the form's market: the selected one while the order entry's chip is Blue (as it always was), else its colour's or its own
  const coin = useLinkedCoin("entry") || selectedCoin;
  // (what was typed for one market - a split, a guard, every price - is gone with it: src/store.ts `forNextMarket`)
  const market = useStore((s) => s.marketByCoin.get(coin));
  const hello = useStore((s) => s.hello);
  const intent = useStore((s) => s.makerIntent);
  // just the selected market's price (for the size hint), not every mid
  const price = useStore((s) => {
    const mid = s.mids[coin];
    if (mid && mid > 0) return mid;
    const known = s.marketByCoin.get(coin);
    return known && known.mark > 0 ? known.mark : undefined;
  });
  const paper = hello?.exec_mode !== "live";
  const spot = isSpot(market);
  const name = marketName(coin, market);
  // the ticket is on another market than the desk (its chip is not Blue)
  const linkChoice = useLinkChoice("entry");
  const elsewhere = coin !== "" && selectedCoin !== "" && coin !== selectedCoin;
  const deskName = useStore((s) => marketName(selectedCoin, s.marketByCoin.get(selectedCoin)));

  const [mode, setMode] = useKept<TicketMode>("ticket.mode", "maker", isTicketMode);
  // a spot market has no ladder and no Passive TWAP: the form shows the Smart Maker there and
  // comes back to the chosen mode on the next perp (a breakout entry and an iceberg work on spot too)
  // (so does a limit order, which the desk of 1.2.3 has no form for)
  const view = mode === "limit" ? (lean ? "limit" : "maker") : spot && mode !== "entry" && mode !== "iceberg" ? "maker" : mode;
  // A frame so short that the form, beside the header and the foot as they are, is less than shows its Size field: the line under the button that only says where the order goes gives
  // its room back (`data-lean` on the foot, src/index.css; a refusal under the button stays, it says why the button is off). Measured with the line in place, whole, before a frame is
  // drawn, so the answer does not depend on the state it made; the tasks have given way long before (TaskBox), so they are not in the sum.
  useLayoutEffect(() => {
    if (!stacked || !foot) return;
    const section = foot.closest<HTMLElement>("[data-ticket]");
    const header = section?.querySelector<HTMLElement>("[data-ticket-header]");
    const tail = section?.querySelector<HTMLElement>("[data-ticket-foot]");
    if (!section || !header || !tail) return;
    let frame = 0;
    const settle = () => {
      tail.removeAttribute("data-lean");
      if (section.clientHeight - header.offsetHeight - tail.offsetHeight < formLeast(section)) tail.setAttribute("data-lean", "");
    };
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(settle);
    };
    settle();
    const sizes = new ResizeObserver(later);
    sizes.observe(section);
    sizes.observe(header);
    sizes.observe(tail);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
    };
  }, [stacked, foot, view]);
  const [isBuy, setIsBuy] = useKept<boolean>("ticket.buy", true, isSide);
  const form = useStore((s) => s.makerForm);
  const twap = useStore((s) => s.twapForm);
  // the Iceberg form has a side of its own (it is kept with the form): the READY line reads that one, not the Maker's
  const icebergIsBuy = useIcebergSide();
  const { usd, coins, risk, riskPct, stop, tpPx, offset, maxChase, slice, reduceOnly, shield, stealth, split, strict, stopDraft } = form;
  const deskNow = useDesk();
  const normalUrgency = deskNow.shell === "modes" && makerUrgency(deskNow.urgency) === "normal";
  const guard = form.toxicity ?? DEFAULT_TOXICITY;
  const guardProblem = makerToxicityProblem(form, spot);
  // sizing by a stop-loss is for perps: a spot market sizes by dollars or coins
  const planForm = planFormOf(form, spot);
  const sizing = planForm.sizing;
  const riskMode = isRiskMode(sizing);
  // RISK % shows the share in dollars of the collateral of the account's mode (a unified account's is its spot USDC); read only in that mode, so the other modes do not follow it
  const equityNow = useStore((s) => (sizing === "risk_pct" ? roundedEquity(s.state?.session.account_value) : undefined));
  // the leverage of the form's market, read field by field: the form does not follow the 4 Hz state stream
  const levKey = useStore((s) => {
    const lev = coin && coin === s.state?.selected.coin ? s.state.selected.leverage : undefined;
    return lev ? `${lev.value}|${lev.cross ? 1 : 0}|${lev.source}|${lev.max ?? ""}|${lev.cross_allowed ? 1 : 0}` : "";
  });
  const levView = useMemo<LeverageView | undefined>(() => {
    if (!levKey) return undefined;
    const [value, cross, source, max, allowed] = levKey.split("|");
    return { value: Number(value), cross: cross === "1", source: source as LeverageView["source"], max: max === "" ? null : Number(max), cross_allowed: allowed === "1" };
  }, [levKey]);
  /** the Margin line of the other forms; null under the Smart Maker, whose own line has the plan's figures */
  const leverageNow = useMemo(() => (view === "maker" ? null : { view: levView, spot }), [view, levView, spot]);
  const [error, setError] = useState("");
  // The factory size ($1,000) on an account that cannot open it is replaced by a safe one (src/tradingDefaults.ts); a size anyone typed, or Setup saved, never is.
  // Read as one number, so this form still does not follow the state stream.
  const trading = useTrading();
  const safeSize = useStore((s) => {
    if (spot || s.makerForm.usd !== DEFAULT_TRADING.usd) return null;
    const st = s.state;
    const lev = st && st.selected.coin === coin ? st.selected.leverage?.value : s.marketByCoin.get(coin)?.max_leverage;
    return fitDefaultSize({ usd: s.makerForm.usd, equity: usableEquity(roundedEquity(st?.session.account_value)), free: toNumber(st?.session.withdrawable), leverage: typeof lev === "number" ? lev : null });
  });
  // a change of the field that the ticket did not make is somebody's choice (a person typing, a quick size, the saved size of Setup): the field is theirs from then on
  useEffect(() => {
    noteSizeField(usd);
  }, [usd]);
  useEffect(() => {
    if (safeSize === null || !sizeFieldUntouched() || !prefsStore.ready() || trading.usd !== DEFAULT_TRADING.usd) return;
    const equity = usableEquity(roundedEquity(getSnapshot().state?.session.account_value));
    if (equity === null) return;
    recordSizeFit(safeSize, sizeFitNote(safeSize, equity));
    setMakerForm({ usd: String(safeSize) });
  }, [safeSize, trading]);
  const fitNote = sizeFitNoteFor(usd);
  // the spot wallet as two numbers, so this form does not follow the 4 Hz state stream
  const tokensFree = useStore((s) => (spot ? spotAvailable(s.state?.spot, market) : null));
  const usdcFree = useStore((s) => (spot ? (s.state?.spot?.usdc?.available ?? null) : null));
  const free = useMemo<SpotFree | null>(() => (market && tokensFree != null ? { token: spotTokens(market).base, available: tokensFree, szDecimals: market.sz_decimals } : null), [market, tokensFree]);

  // the radar (or another tab) asked for this form on a market and side
  const seen = useRef(intentTaken);
  useEffect(() => {
    if (!intent || intent.nonce === seen.current) return;
    seen.current = intentTaken = intent.nonce;
    // the form is asked for on a market: a ticket whose chip keeps it on another one goes there
    moveTicket(intent.coin);
    setIsBuy(intent.isBuy);
    if (lean) carrySize(view, intent.mode);
    setMode(intent.mode);
    // what asks for the form asks for the Smart Maker's
    setMethod("maker");
  }, [intent]);

  // The plan's prices and numbers are shown when a risk mode needs them, when any of them is
  // typed, or when asked for: a plain size does not need them.
  const planTyped = typedPrice(stop) != null || typedPrice(tpPx) != null || typedPrice(form.entryPx) != null;
  const [planOpen, setPlanOpen] = useState(false);
  const planShown = !spot && (riskMode || planOpen || planTyped);
  const plan = usePlan(planShown ? planRequest(coin, isBuy, planForm, !(lean && method === "taker")) : null);
  // in the label of the protection group: the plan's prices open under it
  const planForced = riskMode || planTyped;
  const planToggle = !spot ? (
    <button
      type="button"
      data-plan-toggle
      className={cx("target-sm -my-[5px] num whitespace-nowrap text-caption font-semibold uppercase tracking-[0.06em] underline decoration-dotted", planForced ? "cursor-default text-fg-faint" : "text-fg-dim hover:text-fg")}
      aria-expanded={planShown}
      aria-disabled={planForced || undefined}
      onClick={() => !planForced && setPlanOpen(!planOpen)}
      title={
        planForced
          ? riskMode
            ? "The plan is open: a risk size is measured to its stop-loss price."
            : "The plan is open: one of its prices is set. Clear them to fold it."
          : "Entry price, stop-loss and take-profit: the loss at the stop, the margin and the reward-to-risk of this order."
      }
    >
      Plan {planShown ? "▾" : "▸"}
    </button>
  ) : undefined;
  const coinsNumber = Number(coins) > 0 ? Number(coins) : 0;
  const orderUsd = sizing === "usd" ? Number(usd) : (plan.data?.notional_usd ?? (sizing === "size" && price ? coinsNumber * price : 0));

  // the size of the ticket is one: coins typed here are its dollars at once, and another way of giving it starts from what stands on the button
  const typeCoins = (value: string) => {
    const worth = price ? dollarsText(Number(value) * price) : null;
    setMakerForm(worth === null ? { coins: value } : { coins: value, usd: worth });
  };
  const sizeBy = (next: SizeMode) => {
    const worth = dollarsText(orderUsd);
    if (next === "usd" && sizing !== "usd" && worth !== null) setMakerForm({ sizing: next, usd: worth });
    else if (next === "size" && sizing !== "size" && worth !== null && price) setMakerForm({ sizing: next, usd: worth, coins: String(sizeForUsd(orderUsd, price, market?.sz_decimals ?? 2) || "") });
    // KERF's own $100 is not a risk anybody chose: beside a size of $100 it was read as that size, and the order was $4,838
    else if (lean && next === "risk" && !riskMode && risk === DEFAULT_TRADING.risk && trading.risk === DEFAULT_TRADING.risk) setMakerForm({ sizing: next, risk: "" });
    else setMakerForm({ sizing: next });
  };
  useOwnWay("maker", view !== "maker" || sizing === "usd" ? null : { usd: orderUsd, risk: riskMode, toDollars: () => setMakerForm({ sizing: "usd", coins: "" }) });

  const { impact, error: impactError } = useImpact(coin, isBuy, Math.round(orderUsd * 100) / 100);

  const sizeProblem = sizeProblemOf(planForm, isBuy, price);
  // a stop-loss or take-profit price on the wrong side belongs to the price fields, not to the size
  const levelProblem = sizeProblem && (sizeProblem.startsWith("set the stop") || sizeProblem.includes("must be")) ? sizeProblem : null;
  const stopPx = typedPrice(stop);
  // no spot shorts: a sell takes at most the free balance of the token
  const sellProblem = spot && !isBuy ? spotSellProblem(orderUsd, price, free) : null;
  const szd = market?.sz_decimals ?? 2;
  const token = spot && market ? spotTokens(market).base : coin;
  // The size the engine will send: the dollars at the mid, rounded down to the lot like the core
  // does it. $11.50 of ETH at 1,668.7 is 0.0068 (the lot is 0.0001), never the 0.0069 the plain
  // division rounds to.
  const size = sizing === "usd" ? (price ? sizeForUsd(orderUsd, price, szd) : 0) : sizing === "size" ? coinsNumber : plan.data ? Number(plan.data.size) : 0;
  const sizeText = sizing === "usd" ? (size > 0 ? `~ ${fmtFixed(size, szd)} ${token}` : "") : orderUsd > 0 ? `~ ${fmtSizeUsd(orderUsd)}` : "";
  const sizeTitle = size > 0 && price ? `${fmtSizeUsd(orderUsd)} at the mid ${fmtTickPx(price, szd, market?.px_max_decimals)} is ${fmtFixed(size, szd)} ${token} after rounding down to the lot (${fmtFixed(10 ** -szd, szd)}): ${fmtUsd(size * price)}. The engine sizes the order the same way at the mid of the moment it starts.` : undefined;
  // spot: also what the side can spend (the USDC free for a buy, the token for a sell)
  const spendable = !spot ? "" : isBuy ? (usdcFree != null ? `USDC free ${fmtUsd(usdcFree)}` : "") : free ? `${fmtFixed(sellableSize(free.available, szd), szd)} ${token} free` : "";
  const sizeHint = [sizeText, spendable].filter(Boolean).join(" · ") || undefined;
  const exchangeStop = makerStop(form, isBuy, spot);
  // a hard Tilt Guard lock holds new entries: the button says so, and an order that only reduces (reduce-only, a spot sell) is left alone
  const submitLock = useSubmitLock({ coin, isBuy, reduceOnly: reduceOnly && !spot, spot, size: size > 0 ? size : null });
  // a stop-loss price typed into the plan is the stop the order carries, when its switch is on
  const planStop = !spot && !reduceOnly && stopPx != null;
  const chaseBps = maxChaseBps(maxChase);
  const chaseProblem = chaseBps == null ? "0 bps or more" : null;
  // asked only while this form is the one on screen
  const venues = useVenues(coin, isBuy, view === "maker" ? orderUsd : 0, lean && method === "taker");

  async function start() {
    const desk = deskShown();
    const started = await startMaker(coin, isBuy, form, plan.data).catch((e: Error) => {
      // a desk that has gone to Live, or to another account, meanwhile begins its form anew, and the reason under the button went with the old one
      if (deskMoved(desk, deskOnScreen()) !== null) toast(`Smart Maker: ${e.message}`, "warn");
      throw e;
    });
    startToast(`Smart Maker #${started.id} started: ${isBuy ? "buy" : "sell"} ${fmtSizeUsd(orderUsd)} of ${spot ? name : (started.venues?.join(" + ") ?? coin)}${exchangeStop ? ` · ${exchangeStopText(makerStopText(form, spot))}` : ""}`);
  }

  // an answer of the exchange or the core to a press is about the form as it stood: gone as soon as the form, the side or the market changes
  useEffect(() => setError(""), [form, isBuy, coin, view]);

  // the summary above the action button (src/ticket.ts)
  const rates = ticketRates(market, hello, isBuy);
  const ticketStop: TicketStop =
    spot || reduceOnly
      ? { kind: "none" }
      : stopPx != null
        ? plan.data?.est_max_loss_usd != null
          ? { kind: "plan", lossUsd: plan.data.est_max_loss_usd }
          : { kind: "px", px: stopPx }
        : stopDraft.on
          ? stopDraft.mode === "pct"
            ? { kind: "pct", pct: Number(stopDraft.stop) }
            : { kind: "px", px: Number(stopDraft.stop) }
          : { kind: "none" };
  const summary: SummaryInput = {
    isBuy,
    sizeText: ticketSizeText(size, szd, token, orderUsd),
    sized: size > 0,
    usd: orderUsd,
    spot,
    reduceOnly: reduceOnly && !spot,
    margin: ticketMargin({ usd: orderUsd, spot, reduceOnly: reduceOnly && !spot, leverage: levView?.value, cross: levView?.cross, unread: levView?.source === "unread", plan: planShown ? plan.data : null }),
    stop: ticketStop,
    attached: stopPx != null ? stopDraft.on : true,
    stopWords: makerStopText(form, spot) === "off" ? "" : makerStopText(form, spot),
    entryPx: typedPrice(form.entryPx) ?? price ?? null,
    edge: rates ? feeEdge(rates, orderUsd, "maker") : null,
    ratesSource: rates?.source ?? null,
    simulated: hello?.builder.simulated === true,
  };
  const liqLine = <LiqLine coin={coin} isBuy={isBuy} size={size} price={price ?? null} reduceOnly={reduceOnly} leverage={levView?.source === "unread" ? null : (levView?.value ?? null)} cross={levView?.cross !== false} />;
  // the stop of the order: the form's own, or the price of the plan when its switch is on
  const nearStop = spot || reduceOnly ? null : <StopNote stopBps={planStop && stopPx != null && price ? (Math.abs(stopPx - price) / price) * 10_000 : stopBpsOf(stopDraft, price ?? 0)} halfSpreadBps={impact?.half_spread_bps} />;
  const action = actionLabel({ isBuy, size, szDecimals: szd, token: spot ? name : token, usd: orderUsd, engine: "Smart Maker" });
  // An order the exchange would refuse (no size, under its $10 minimum, more margin than is free, no stop-loss in a risk mode): the button is OFF and says why right
  // under itself, in one short sentence (./ticket/rules.ts). The numbers of the margin are the summary's.
  const freeMargin = toNumber(getSnapshot().state?.session.withdrawable);
  const needsMargin = summary.margin.usd;
  const marginShort = !spot && !reduceOnly && needsMargin != null && (planShown && plan.data ? plan.data.margin_ok === false : freeMargin !== null && needsMargin > freeMargin + 1e-9) ? { neededUsd: needsMargin, freeUsd: freeMargin } : null;
  const refusal = makerRefusal({
    hasMarket: !!coin,
    marketsError: hello?.universe_error,
    sizeProblem,
    riskMode,
    planReady: plan.data !== null,
    planError: plan.error,
    planShown,
    orderUsd,
    sellProblem,
    margin: marginShort,
    chaseProblem,
    guardProblem,
    stopMissing: !spot && !reduceOnly && stopDraft.on && !planStop ? stopMissing(stopDraft) : null,
    stopProblem: !spot && !reduceOnly && !planStop ? stopProblem(stopDraft, isBuy, price) : null,
  });
  const modeNow = MODES.find((entry) => entry.value === view) ?? MODES[0];

  const preview: ReadyPreview =
    view === "twap"
      ? { mode: view, isBuy: twap.isBuy, usd: Number(deskNow.shell === "modes" ? form.usd : twap.usd) || 0, minutes: Number(twap.duration), offset: twap.offset, shield: twap.shield, stop: stopSummary(twap.stopDraft), reduceOnly: false }
      : { mode: view === "limit" ? "maker" : view, isBuy: view === "iceberg" ? icebergIsBuy : isBuy, usd: orderUsd, offset, shield, stop: makerStopText(form, spot), reduceOnly: reduceOnly && !spot };

  // in a short panel the size field comes first and the way the size is given follows it: the field is on screen without a scroll
  const sizeModes = <SizeModeSwitch value={sizing} onChange={sizeBy} spot={spot} />;
  const sideLabels = spot
    ? { buy: { label: "Buy", title: "Buy the token with spot USDC." }, sell: { label: "Sell", title: "Sell the token for USDC: at most its free balance (no shorts on spot)." } }
    : undefined;
  /** The leverage and margin mode of the market, with the popover that changes them; `usd`: the size typed, for the margin it shows. */
  const leverageControl = (usd: number | null) =>
    spot ? (
      <span className="whitespace-nowrap text-read text-fg-faint">Spot · no leverage</span>
    ) : levView ? (
      <LeverageButton coin={coin} view={levView} live={!paper} floating prominent orderUsd={usd} />
    ) : (
      <span className="whitespace-nowrap text-read text-fg-faint" title="The desk reads the leverage of the selected market only: select this market to see and change it here.">
        Leverage: not read
      </span>
    );
  const sizeFields = sizing === "usd" ? (
                    <>
                      <Field label="Size" hint={sizeHint} title={sizeTitle}>
                        <NumberInput value={usd} onChange={(value) => setMakerForm({ usd: value })} suffix="USD" invalid={!!(sizeProblem ?? sellProblem)} />
                      </Field>
                      <SizePct
                        coin={coin}
                        onUsd={(value) => setMakerForm({ usd: String(value) })}
                        local={spot ? (pct) => spotPctSize(pct, isBuy, usdcFree, free, price) : undefined}
                        title={spot ? "Size from the spot wallet: the USDC free for a buy, the token's free balance for a sell." : undefined}
                      />
                      {fitNote && (
                        <div className="text-read text-amber" data-size-fit-note>
                          {fitNote}
                        </div>
                      )}
                    </>
                  ) : sizing === "size" ? (
                    <>
                      <Field label="Size" hint={sizeHint} title={`The order's size in ${token}, rounded down to the lot`}>
                        <NumberInput value={coins} onChange={typeCoins} suffix={token} invalid={!!(sizeProblem ?? sellProblem)} />
                      </Field>
                      <SizePct
                        coin={coin}
                        onUsd={(value) => typeCoins(price ? String(sizeForUsd(value, price, szd) || "") : "")}
                        local={spot ? (pct) => spotPctSize(pct, isBuy, usdcFree, free, price) : undefined}
                        title={spot ? "Size from the spot wallet: the USDC free for a buy, the token's free balance for a sell." : "The share of the available margin, as a size in coins at the mid."}
                      />
                    </>
                  ) : (
                    <Field
                      label="Max risk"
                      hint={sizing === "risk" ? "Loss at the stop-loss" : riskPctHint(riskPct, equityNow)}
                      title="KERF sizes the order so that a fill at the entry price, stopped out at the stop-loss, loses at most this much: the price move, the entry and exit fees and the slippage buffer of the stop's market exit"
                    >
                      <NumberInput
                        value={sizing === "risk" ? risk : riskPct}
                        onChange={(value) => setMakerForm(sizing === "risk" ? { risk: value } : { riskPct: value })}
                        suffix={sizing === "risk" ? "$" : "% eq"}
                        invalid={!(planValue(planForm) > 0)}
                      />
                    </Field>
                  );
  const planPart = (
    <>
                  {planShown && (
                    <>
                      <PlanFields coin={coin} form={planForm} set={(patch) => ticketCoin() === coin && setMakerForm(patch)} stopNeeded={riskMode} problem={levelProblem && !levelProblem.startsWith("set the stop") ? sentence(levelProblem) : null} />
                      {/* the sentence that says what is missing is under the button (the foot): the box says nothing while there is nothing to show */}
                      <PlanBox plan={plan.data} error={plan.error} token={token} hasStop={stopPx != null} waiting={sizeProblem ? null : "Working out the plan…"} />
                    </>
                  )}
    </>
  );
  /** the switch that puts the plan's own stop on the exchange */
  const attachPlan = (
                    <div className={cx("rounded-ctl border px-2 py-1.5", stopDraft.on ? "border-ink-600 bg-ink-800" : "border-line bg-ink-900")} title={EXCHANGE_STOP_TOOLTIP}>
                      <Toggle
                        checked={stopDraft.on}
                        onChange={(on) => setMakerForm({ stopDraft: { ...stopDraft, on } })}
                        label={`Attach ${stopWord().sl} / ${stopWord().tp} on Hyperliquid`}
                        hint={`Reduce-only stop-market at ${pxText(stop)}${typedPrice(tpPx) != null ? ` and take-profit at ${pxText(tpPx)}` : ""}, from the first fill`}
                      />
                      {!stopDraft.on && <div className="mt-1 text-read text-amber">The stop-loss only sizes the order: nothing rests on Hyperliquid until this is on.</div>}
                    </div>
  );
  const protectionFields = (
    <>
                  {planPart}
                  {/* a size by risk has one stop, the plan's: the plain one beside it stood on at 2 % while the form asked for a stop-loss */}
                  {planStop ? (
                    attachPlan
                  ) : lean && riskMode ? null : (
                    <ExchangeStopFields
                      draft={stopDraft}
                      onChange={(value) => setMakerForm({ stopDraft: value })}
                      isBuy={isBuy}
                      size={size}
                      price={price}
                      szd={szd}
                      blocked={spot ? NOT_ON_SPOT : reduceOnly ? "Off while Reduce only is on: a stop protects a position being built." : undefined}
                    />
                  )}
    </>
  );
  const advancedFields = (
    <>
                    <ImpactBox impact={impact} error={impactError} szd={szd} pxMax={market?.px_max_decimals} usd={orderUsd} onSize={(value) => setMakerForm({ sizing: "usd", usd: String(value) })} />
                    <VenueChip coin={coin} view={venues} />
                    <OffsetField value={offset} onChange={(value) => setMakerForm({ offset: value })} auto={normalUrgency && form.joinBest !== true} />
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Max chase" error={chaseProblem}>
                        <NumberInput value={maxChase} onChange={(value) => setMakerForm({ maxChase: value })} suffix="bps" placeholder={String(DEFAULT_MAX_CHASE_BPS)} invalid={!!chaseProblem} />
                      </Field>
                      <Field label="Iceberg slice" hint={sliceHint(slice, !paper, MIN_ORDER_USD, strict)} title={REPRICE_OVERFILL_NOTE}>
                        <NumberInput value={slice} onChange={(value) => setMakerForm({ slice: value })} suffix="USD" placeholder="off" />
                      </Field>
                    </div>
                    {Number(slice) > 0 && (
                      <Toggle
                        checked={stealth}
                        onChange={(value) => setMakerForm({ stealth: value })}
                        label="Randomize +-15%"
                        hint="Stealth: each slice varies +-15 % (lot grid, never below $10) and the next one waits 100-400 ms, so the iceberg shows no pattern"
                      />
                    )}
                    <div className="grid grid-cols-[1fr_auto] items-start gap-2">
                      <Toggle checked={shield} onChange={(value) => setMakerForm({ shield: value })} label="Anti-Snipe Shield" hint="Steps back from toxic flow" title={SHIELD_NOTE} />
                      <Toggle
                        checked={reduceOnly && !spot}
                        onChange={(value) => setMakerForm({ reduceOnly: value })}
                        label="Reduce only"
                        hint={spot ? capFirst(NOT_ON_SPOT) : "Only shrinks a position"}
                        title={spot ? NOT_ON_SPOT : REDUCE_ONLY_NOTE}
                        disabled={spot}
                      />
                    </div>
                    <SplitToggle
                      view={venues}
                      checked={split && !spot}
                      onChange={(value) => setMakerForm({ split: value })}
                      blocked={spot ? NOT_ON_SPOT : reduceOnly ? "Not with Reduce only: a split opens a position on several deployers." : Number(slice) > 0 ? "Not with an Iceberg slice: a split shows its whole share on each deployer." : undefined}
                    />
                    {normalUrgency && (
                      <Toggle
                        checked={form.joinBest === true && offset === 0}
                        onChange={(value) => setMakerForm({ joinBest: value })}
                        label="Join the best price"
                        hint={offset === 0 ? "Normal waits in the queue instead of a tick inside" : "Only without an offset of your own"}
                        title="Urgency Normal rests one tick inside the spread where there is room and moves as the best price moves. With this on it joins the best price and steps in front only when a fill within 30 s looks unlikely."
                        disabled={offset !== 0}
                      />
                    )}
                    <Toggle checked={strict} onChange={(value) => setMakerForm({ strict: value })} label="Strict Zero-Overfill" hint="Cancel + replace, never more than the size" title={STRICT_OVERFILL_NOTE} />
                    <ToxicityFields guard={guard} splitting={guardSplit(form, spot)} onChange={(patch) => setMakerForm({ toxicity: { ...guard, ...patch } })} />
    </>
  );

  if (lean) {
    const taker = view === "maker" && method === "taker";
    const cost = view === "maker" ? ticketCost({ method, isBuy, size, usd: orderUsd, rates, book: impact }) : null;
    // a Taker with the form's stop goes as a Smart Maker of urgency Now (src/hotkeyActions.ts `sendMarket`): the stop is kept
    const leanRefusal = refusal;
    // the size in dollars is in the field and the way of sending is lit right over the button: the button says the side and the coins, and "at market" when it takes
    const leanAction = actionLabel({ isBuy, size, szDecimals: szd, token: spot ? name : token, usd: 0, engine: taker ? "Taker" : "Maker" });
    const goTo = (next: TicketMode) => {
      carrySize(view, next);
      setMode(next);
    };
    const chooseMethod = (next: TicketMethod) => {
      goTo("maker");
      setMethod(next);
    };
    const ahead = stopAhead({ isBuy, stop: ticketStop, entryPx: typedPrice(form.entryPx) ?? price ?? null, usd: orderUsd, formatPx: (px) => fmtTickPx(px, szd, market?.px_max_decimals) });
    const stopPrice = ahead ? fmtTickPx(ahead.px, szd, market?.px_max_decimals) : undefined;
    const marginText = summary.margin.usd != null ? fmtUsd(summary.margin.usd) : summary.margin.text.replace(/ at \d.*$/, "");
    const stopBlocked = spot ? NOT_ON_SPOT : reduceOnly ? "Off while Reduce only is on: a stop protects a position being built." : undefined;
    return (
      <div ref={panelRef} className="flex h-full min-h-0 flex-col" data-order-entry="panel">
        <TicketFootSlot.Provider value={foot}>
        <TicketLeverage.Provider value={leverageNow}>
          <section className="flex min-h-0 w-full flex-1 flex-col" data-ticket={view} data-ticket-lean="" data-ticket-method={view === "maker" ? method : undefined} data-toast-keepout>
            {/* the ticket follows the desk's market, which its size and its button name; a chip that has taken it off the desk's selection stands in the
                panel's head with the market, there to bring it back */}
            <PanelHeadContent row="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-1.5">
              <span className="flex min-w-0 items-center gap-1.5" data-ticket-market={coin}>
                {(linkChoice !== "blue" || elsewhere) && coin && <MarketText name={name} className={cx("num min-w-0 truncate text-read", elsewhere ? "font-semibold text-amber" : "text-fg-dim")} />}
                {linkChoice !== "blue" && <LinkChip panel="entry" coin={coin} labeled />}
              </span>
            </PanelHeadContent>
            {/* another market than the desk's is said in words, over the form */}
            {elsewhere && (
              <div className="shrink-0 bg-amber/10 px-3.5 py-1.5 text-read text-amber" data-ticket-elsewhere title={`The desk shows ${deskName}. Order stays on ${name}: set its link to Blue to follow the desk`}>
                This order is for {name}: the desk is on {deskName}
              </div>
            )}
            <div className="min-h-0 shrink space-y-2 overflow-y-auto px-3.5 pb-2 pt-1.5" data-ticket-form data-ticket-stacked="" onFocusCapture={() => ticketTouched(coin, post)} onPointerDownCapture={() => ticketTouched(coin, post)}>
              <MethodSwitch
                method={method}
                algo={view === "maker" ? null : view}
                algos={leanAlgos(spot)}
                advanced={more}
                onMethod={chooseMethod}
                onAlgo={goTo}
                onAdvanced={(open) => {
                  goTo("maker");
                  setMore(open);
                }}
              />
              {view === "limit" ? (
                <LimitForm coin={coin} market={market} isBuy={isBuy} setIsBuy={setIsBuy} paper={paper} leverage={levView} />
              ) : view === "ladder" ? (
                <div className="space-y-2">
                  <LadderForm coin={coin} isBuy={isBuy} setIsBuy={setIsBuy} paper={paper} />
                </div>
              ) : view === "twap" ? (
                <div className="space-y-2">
                  <TwapForm coin={coin} market={market} price={price} paper={paper} />
                </div>
              ) : view === "entry" ? (
                <div className="space-y-2">
                  <EntryForm coin={coin} market={market} paper={paper} />
                </div>
              ) : view === "iceberg" ? (
                <div className="space-y-2">
                  <IcebergForm coin={coin} market={market} paper={paper} />
                </div>
              ) : (
                <>
                  <SideSwitch isBuy={isBuy} onChange={setIsBuy} buy={sideLabels?.buy ?? { label: "Buy", title: "Buy / long" }} sell={sideLabels?.sell ?? { label: "Sell", title: "Sell / short" }} />
                  {sizing === "usd" ? (
                    <LeanSize
                      coin={coin}
                      usd={usd}
                      onUsd={(value) => setMakerForm({ usd: value })}
                      invalid={!!(sizeProblem ?? sellProblem)}
                      hint={sizeHint}
                      hintTitle={sizeTitle}
                      local={spot ? (pct) => spotPctSize(pct, isBuy, usdcFree, free, price) : undefined}
                      leverage={levView && levView.source !== "unread" ? levView.value : undefined}
                      note={
                        fitNote ? (
                          <div className="text-read text-amber" data-size-fit-note>
                            {fitNote}
                          </div>
                        ) : undefined
                      }
                    />
                  ) : (
                    sizeFields
                  )}
                  {more ? (
                    <div className="space-y-2" data-ticket-advanced>
                      <TicketGroup name="size" label="Size by" aside={leverageControl(orderUsd > 0 ? orderUsd : null)}>
                        {sizeModes}
                      </TicketGroup>
                      <TicketGroup name="protection" label="Protection" aside={planToggle}>
                        {protectionFields}
                      </TicketGroup>
                      <TicketGroup name="execution" label="Execution" aside={<ShieldChip />}>
                        {advancedFields}
                      </TicketGroup>
                      <button type="button" className="btn btn-sm w-full text-read text-fg-dim hover:text-fg" data-ticket-advanced-hide onClick={() => setMore(false)}>
                        Hide advanced settings
                      </button>
                    </div>
                  ) : (
                    <>
                    {/* a size by risk is counted from the plan's stop-loss, a price: the plain Stop switch has none to give, and with it alone the button stayed off
                        under "Add a stop-loss to size by risk." with no field to add it in, and no way back to dollars (LEDGER, 24.12) */}
                    {sizing !== "usd" && (
                      <TicketGroup name="size" label="Size by">
                        {sizeModes}
                      </TicketGroup>
                    )}
                    {riskMode && !spot && (
                      <div className="space-y-2" data-ticket-risk-stop>
                        {planPart}
                        {planStop && attachPlan}
                      </div>
                    )}
                    <div>
                      {(!riskMode || spot) && <LeanStop draft={stopDraft} onChange={(value) => setMakerForm({ stopDraft: value })} isBuy={isBuy} blocked={stopBlocked} planPx={planStop ? stop : undefined} at={stopPrice} />}
                      {nearStop}
                      {!spot && <SwitchRow label="Reduce only" checked={reduceOnly} onChange={(value) => setMakerForm({ reduceOnly: value })} title={REDUCE_ONLY_NOTE} data={{ "data-ticket-reduce-only": reduceOnly ? "on" : "off" }} />}
                    </div>
                    </>
                  )}
                </>
              )}
              {coin && <Hip3Line coin={coin} venues={venues} />}
              {view === "maker" && <UrgencyRow method={method} />}
            </div>
            {/* the price of the order both ways, the button, and what it takes: always on screen, right after the form */}
            <div data-ticket-foot className="shrink-0 space-y-1.5 px-3.5 pb-1 pt-1">
              {view === "maker" && <CostChoice cost={cost} method={method} onMethod={chooseMethod} isBuy={isBuy} size={size} rates={rates} book={impact} />}
              <div ref={setFoot} data-ticket-action-slot />
              {view === "maker" && (
                <div data-ticket-figures>
                  <FigureRow
                    title={summary.margin.title}
                    tone={summary.margin.tone === "warn" ? "text-amber" : undefined}
                    data={{ "data-ticket-margin": "" }}
                    label={
                      <>
                        <span className="mr-2">Margin </span>
                        {!spot && levView && !reduceOnly && <LeverageButton plain floating answers coin={coin} view={levView} live={!paper} orderUsd={orderUsd > 0 ? orderUsd : null} />}
                      </>
                    }
                  >
                    {marginText}
                  </FigureRow>
                  {ahead?.lossUsd != null && (
                    <FigureRow label="If the stop fires" title="The loss from the entry to the stop at this size. Estimated at the price of now, before fees and slippage: the stop itself is counted from your average entry." data={{ "data-ticket-stop-loss": "" }}>
                      −{fmtUsd(ahead.lossUsd)}
                    </FigureRow>
                  )}
                  <LiqLine row coin={coin} isBuy={isBuy} size={size} price={price ?? null} reduceOnly={reduceOnly} leverage={levView?.source === "unread" ? null : (levView?.value ?? null)} cross={levView?.cross !== false} />
                </div>
              )}
            </div>
            {/* what is working, then the account at the foot of the panel: they take the room that is left and scroll in it */}
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3.5 pb-3 pt-1" data-ticket-below>
              <TicketWorking paper={paper} preview={preview} coin={coin} />
              <AccountRows />
            </div>
            {view === "maker" && (
              <TicketAction
                id={MAKER_START_ID}
                side={isBuy ? "buy" : "sell"}
                paper={paper}
                fees={{ coin, usd: orderUsd > 0 ? orderUsd : null, method: taker ? "taker" : "maker" }}
                form={[form, method]}
                reason={leanRefusal}
                locked={submitLock !== null}
                lockReason={submitLock?.reason}
                onError={setError}
                // A size by risk is counted from the price, and a stop near it makes a small move of the price a large one of the size: the plan the button
                // shows is the one that goes, as the Smart Maker sends it. Asked again at the press it was another size: 50,047 kPEPE for 49,428.
                onClick={taker ? () => sendMarket(coin, isBuy, riskMode && plan.data ? { coin, form, size: orderSize(planForm, plan.data), plan: plan.data } : undefined) : start}
                inlineError
                quiet
                className="h-11 px-2 py-0"
              >
                {submitLock ? (
                  submitLock.label
                ) : (
                  <span className="flex max-w-full items-center justify-center gap-1.5 text-title font-semibold" title={`${leanAction.order}, ${taker ? "at market: right now, at the best prices of the book, within the slippage cap" : MODES[0].what}`}>
                    <span className="min-w-0 truncate" data-action-order>
                      {leanAction.order}
                    </span>
                    {taker && (
                      <span className="shrink-0" data-action-engine>
                        at market
                      </span>
                    )}
                    {reduceOnly && !spot && (
                      <span className="chip shrink-0 border-current/50 !text-current" data-action-reduce-only title={REDUCE_ONLY_NOTE}>
                        reduce-only
                      </span>
                    )}
                  </span>
                )}
              </TicketAction>
            )}
          </section>
        </TicketLeverage.Provider>
        </TicketFootSlot.Provider>
      </div>
    );
  }

  return (
    <div ref={panelRef} className={cx("flex h-full min-h-0", stacked ? "flex-col" : "gap-[6px]")} data-order-entry={stacked ? "panel" : undefined}>
      <TicketFootSlot.Provider value={foot}>
        <section className={cx("panel flex min-h-0 flex-col", stacked ? "w-full flex-1" : "w-[310px] shrink-0")} data-ticket={view} data-ticket-compact={compact ? "" : undefined} data-toast-keepout>
          {/* the header never scrolls with the form: the Anti-Snipe Shield's honest state and, while the link is slow, the High RTT badge (the one of ORDER ENTRY) are always in view (a narrow panel wraps them under the market) */}
          <div className="panel-hd flex-wrap gap-y-1 py-1" data-ticket-header>
            <span className="panel-title">Order entry</span>
            <LinkChip panel="entry" coin={coin} />
            {coin ? <MarketText name={name} className={cx("num text-read", elsewhere ? "font-semibold text-amber" : "text-fg-dim")} /> : <span className="num text-read text-fg-dim">—</span>}
            {elsewhere && (
              <span className="text-read text-amber" data-ticket-elsewhere title={`The desk shows ${deskName}. The ticket stays on ${name}: set its link to Blue to follow the desk`}>
                desk: {deskName}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5" data-ticket-status>
              <ShieldChip />
              <RttBadge />
            </span>
          </div>
          {/* THE scroller of ORDER ENTRY: the form (and, in a workspace panel, the tasks under it) scrolls above the foot, which stays where it is */}
          {/* no floor of its own in a workspace panel (TICKET_FORM_FLOOR_PX is the room the task box leaves it, TaskBox): a frame too short for the head, the form's floor, the tasks and the foot
              takes the room from the form, which scrolls, never from the foot: the BUY / SELL button is whole in every frame the panel draws in */}
          <div className={cx(compact ? "space-y-2 p-2" : "space-y-3 p-3", "min-h-0 flex-1 overflow-y-auto")} data-ticket-form data-ticket-stacked={stacked ? "" : undefined} onFocusCapture={() => ticketTouched(coin, post)} onPointerDownCapture={() => ticketTouched(coin, post)}>
            {/* 1. what: the order type and the side */}
            <TicketGroup name="type" label="Order type" bare={compact}>
              <ModeTabs value={view} onChange={setMode} spot={spot} />
              {view === "maker" && (
                <>
                  {!compact && (
                    <div className="truncate text-read text-fg-faint" title={modeNow.what} data-ticket-what>
                      {modeNow.line}
                    </div>
                  )}
                  <SideSwitch isBuy={isBuy} onChange={setIsBuy} {...sideLabels} />
                </>
              )}
            </TicketGroup>
            {/* the desk's one leverage control is in ORDER ENTRY in every mode: the forms below size their own orders, so it has a line of its own above them */}
            {view !== "maker" && (
              <TicketGroup name="leverage" label="Leverage" aside={leverageControl(null)}>
                {null}
              </TicketGroup>
            )}
            {view === "ladder" ? (
              <div className="space-y-2">
                <LadderForm coin={coin} isBuy={isBuy} setIsBuy={setIsBuy} paper={paper} />
              </div>
            ) : view === "twap" ? (
              <div className="space-y-2">
                <TwapForm coin={coin} market={market} price={price} paper={paper} />
              </div>
            ) : view === "entry" ? (
              <div className="space-y-2">
                <EntryForm coin={coin} market={market} paper={paper} />
              </div>
            ) : view === "iceberg" ? (
              <div className="space-y-2">
                <IcebergForm coin={coin} market={market} paper={paper} />
              </div>
            ) : (
              <>
                {/* 2. how much: the size, with the leverage and margin mode the margin is counted at */}
                <TicketGroup
                  name="size"
                  label="Amount"
                  aside={leverageControl(orderUsd > 0 ? orderUsd : null)}
                >
                  {!compact && sizeModes}
                  {sizeFields}
                  {compact && sizeModes}
                </TicketGroup>

                {/* 3. protection: the plan's prices and the stop that rests on the exchange */}
                <TicketGroup name="protection" label="Protection" aside={planToggle}>
                  {protectionFields}
                </TicketGroup>

                {/* how it is worked: what the same size costs at market and the engine's tuning, folded into one row */}
                <TicketGroup name="execution" label="Execution" bare>
                  <AdvancedRow
                    id="maker-advanced"
                    summary={advancedSummary({
                      offsetLabel: OFFSET_LABEL[offset] ?? String(offset),
                      maxChaseBps: chaseBps,
                      sliceUsd: Number(slice) > 0 ? Number(slice) : 0,
                      stealth,
                      shield,
                      reduceOnly: reduceOnly && !spot,
                      split: !spot && makerSplits(form),
                      strict,
                      guard: guardSplit(form, spot) ? "" : toxicitySummary(guard),
                    })}
                  >
                    {advancedFields}
                  </AdvancedRow>
                </TicketGroup>
              </>
            )}
          </div>
          {/* the tasks of a workspace panel dock between the form and the foot, in a box of whole cards (the same box as the classic page's, beside the chart): a card is
              wholly on screen or behind the "+N more tasks" row, and the foot never covers one. The form keeps its own scroller above them (the classic page has the tasks beside the chart) */}
          {stacked && <WorkingList paper={paper} preview={preview} share={compact ? 0.24 : 0.3} edge="mx-3 mb-2" keep />}
          {/* the foot: the summary and the one action, always on screen; the form (and the tasks) scroll above them */}
          <div data-ticket-foot className="shrink-0 space-y-1.5 rounded-b-[5px] border-t border-line bg-ink-850 px-3 pb-2 pt-2 shadow-[0_-10px_12px_-10px_rgba(var(--k-shadow),0.7)]">
            {coin && <Hip3Line coin={coin} venues={venues} />}
            {view === "maker" && nearStop}
            {view === "maker" && !compact && liqLine}
            {view === "maker" && <TicketSummary input={summary} refusal={error} onDismiss={() => setError("")} compact={compact} />}
            <div ref={setFoot} data-ticket-action-slot />
          </div>
          {view === "maker" && (
            <TicketAction
              id={MAKER_START_ID}
              side={isBuy ? "buy" : "sell"}
              coin={coin}
              form={form}
              paper={paper}
              reason={refusal}
              locked={submitLock !== null}
              lockReason={submitLock?.reason}
              onError={setError}
              onClick={start}
              firstOrder
              className="h-[42px] flex-col gap-0 px-2 py-0"
            >
              {submitLock ? (
                submitLock.label
              ) : (
                <>
                  <span className="block max-w-full truncate text-value font-bold leading-[18px]" data-action-order title={action.order}>
                    {action.order}
                  </span>
                  <span className="hidden"> · </span>
                  <span className="block text-caption font-semibold leading-3 tracking-[0.2em] opacity-75" data-action-engine title={MODES[0].what}>
                    {action.engine}
                  </span>
                </>
              )}
            </TicketAction>
          )}
        </section>
      </TicketFootSlot.Provider>

      {!stacked && (
        // the fixed page's centre column: the chart takes the room that is left (it no longer scrolls under the cards), the Perp Pulse is one line,
        // and the tasks stand under them in a box of their own: the working ones, the newest finished one and one line for the earlier ones (WorkingList). The
        // box is never taller than its share of the column and, when its cards do not fit, scrolls inside itself in whole cards (TaskBox). The column itself scrolls
        // when an R:R box asks the chart for more room than it has (the card then keeps RR_BOX_MIN_PX of candles) and with two or four charts (each as tall as it wants)
        <div ref={columnRef} className={cx("flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto", shortColumn ? "gap-1" : "gap-[6px]")} data-center-column>
          <MarketPulse fill />
          {showsPerpPulse(cockpit) && !shortColumn && <PerpPulse />}
          <WorkingList paper={paper} preview={preview} share={shortColumn ? 0.34 : 0.45} />
        </div>
      )}
    </div>
  );
}
