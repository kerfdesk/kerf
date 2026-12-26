// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Passive TWAP: a size released in post-only slices over a set time, measured against taking
// every slice at market, which is what the exchange's own TWAP does.

import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useState } from "react";
import { ticketCoin } from "../linkStore";
import { ADAPTIVE_HELP, ADAPTIVE_HINT, DEFAULT_ADAPTIVE, PACE_CAP_MAX, PACE_CAP_MIN, adaptiveConfig, adaptiveProblems, adaptiveSummary, evenPace, lastSliceLines, previewAdaptive, previewLine, type AdaptiveForm } from "../adaptive";
import { explain } from "../errors";
import { cx, fmtDuration, fmtFixed, fmtPx, fmtSizeUsd, fmtSpan, fmtUsd } from "../format";
import { SHIELD_NOTE } from "../notices";
import { sizeForUsd } from "../order";
import { post, setTwapForm, useStore } from "../store";
import { useSubmitLock } from "../tiltStore";
import { startToast } from "../toast";
import { fmtMoneySigned } from "../ticket";
import { DURATION_PRESETS, holdText, twapBlocked, twapProblems, twapRequest } from "../twap";
import type { Market, SliceMode, TwapPreview, TwapSavings, TwapSnapshot } from "../types";
import { ShieldChip } from "./ShieldChip";
import { useDesk } from "../deskShell";
import { SizePct } from "./sizing";
import { stopProblem } from "../stopDraft";
import { draftServed } from "../stopServed";
import { ExchangeStopFields, StopBadge, exchangeStopText, stopConfig, stopSummary } from "./stops";
import { SavingsSplit, TicketGroup } from "./TicketSummary";
import { ActionButton, ErrorLine, EventFeed, Field, FoldedNotes, NumberInput, OFFSET_LABEL, OffsetField, PriceInput, Segmented, Toggle, usePolled } from "./ui";
import { TicketAction } from "./ticket/TicketAction";
import { AdvancedRow, SideSwitch } from "./ticket/TicketControls";
import { sizeServed, useTicketUsd } from "./ticket/ticketSize";
import { foldedNotes, useCardOpen } from "../taskCards";
import { ROUTE_TONE, SplitToggle, useVenues, VenueChip, VenueRows } from "./venues";

const MODES: { value: SliceMode; label: string; short: string; hint: string; title: string }[] = [
  {
    value: "carry",
    label: "Carry, take the rest at the end",
    short: "Carry",
    hint: "2 min slices that follow the best price; unfilled size rolls on, only what is left at the end is taken",
    title: "Carry: slices of two minutes, each a post-only order one tick inside the spread when there is room, moved with the best price. What a slice leaves unfilled goes into the next one. When the time is up, what is left is taken with IOC orders (taker fee, spread), never beyond the Price Guard.",
  },
  {
    value: "strict_passive",
    label: "Never take",
    short: "Never take",
    hint: "Post-only to the end; what is unfilled when the time is up stays unfilled",
    title: "Never take: every slice is post-only and never takes. What a slice leaves unfilled is worked together with the next ones, so a market that runs away leaves the task behind its schedule.",
  },
  {
    value: "catch_up",
    label: "Strict schedule",
    short: "Strict schedule",
    hint: "Passive for 80% of each window, then IOC for what is behind, never beyond the Price Guard",
    title: "Strict schedule: a slice rests post-only for 80% of its window, then what the schedule is behind by is taken with IOC orders (taker fee, spread), never beyond the Price Guard.",
  },
];

const ESTIMATE_HINT = "the exchange's TWAP takes each slice at market; estimate = one slice's book impact + fee difference, less what resting orders pay on average while they wait";

/** What Adaptive Slice would do on the book now, in one line that follows the book without changing with every frame. */
function AdaptiveNote(props: { coin: string; isBuy: boolean; adaptive: AdaptiveForm; preview: TwapPreview | null; usd: number; durationMin: number }) {
  const config = adaptiveConfig(props.adaptive);
  const evenSlice = props.preview?.slice_usd ?? 0;
  const evenGap = props.preview?.slice_interval_ms ?? 0;
  // the even schedule's pace: the whole size over the whole duration
  const pace = evenPace(props.usd, props.durationMin);
  const line = useStore((s) => (config && s.book && s.book.coin === props.coin ? previewLine(config, previewAdaptive(s.book, props.isBuy, config, evenGap, pace), evenSlice) : config ? previewLine(config, null, evenSlice) : ""));
  if (!config) return null;
  return (
    <div data-adaptive-preview className="rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-read leading-snug text-fg-dim" title={ADAPTIVE_HELP}>
      {line}
    </div>
  );
}

function Estimate(props: { preview: TwapPreview | null }) {
  const p = props.preview;
  const usd = p?.est_saved_usd ?? null;
  return (
    <div className="num rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-read" title={ESTIMATE_HINT}>
      {/* a saving with a minus is no saving: the word says which way it goes, the figure has no sign (a newcomer, 24.12: "Saves about ... -$0.08") */}
      <div className="label whitespace-nowrap" data-twap-estimate={usd == null ? undefined : usd < 0 ? "costs" : "saves"}>{usd != null && usd < 0 ? "Costs more than Hyperliquid's TWAP, about" : "Saves about, vs Hyperliquid's TWAP"}</div>
      <div className={cx("mt-0.5 whitespace-nowrap text-value font-bold", usd == null ? "text-fg-faint" : usd >= 0 ? "text-bid" : "text-amber")}>
        {/* until the desk's first answer: a word, not a dash (1.3.0: no dash where a figure will be) */}
        {usd == null ? <span className="text-read font-normal">estimating</span> : fmtUsd(Math.abs(usd))}{" "}
        {usd != null && <span className="text-read font-normal">({fmtFixed(Math.abs(p?.est_saved_bps ?? 0), 1)} bps)</span>}
      </div>
      {p && (
        <div className="mt-0.5 text-fg-dim">
          {p.slices} slice{p.slices === 1 ? "" : "s"} · every {fmtSpan(p.slice_interval_ms)} · ~{fmtSizeUsd(p.slice_usd)} each
        </div>
      )}
      {p?.book_complete === false && <div className="text-amber">Visible book is thinner than a slice: the real taker cost is higher.</div>}
    </div>
  );
}

/** Adaptive Slice of the form: its switch and the settings of how a slice follows the book. */
function AdaptiveFields(props: { adaptive: AdaptiveForm; onChange: (patch: Partial<AdaptiveForm>) => void }) {
  const { adaptive } = props;
  const problems = adaptiveProblems(adaptive);
  return (
    <div data-adaptive-slice className="space-y-2">
      <Toggle checked={adaptive.enabled} onChange={(enabled) => props.onChange({ enabled })} label="Adaptive Slice" hint={ADAPTIVE_HINT} title={ADAPTIVE_HELP} />
      {adaptive.enabled && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Depth share" error={problems.depthShare} title="A slice is at most this share of the size on your side of the book within the depth below">
            <NumberInput value={adaptive.depthShare} onChange={(value) => props.onChange({ depthShare: value })} suffix="%" invalid={!!problems.depthShare} />
          </Field>
          <Field label="Depth" error={problems.depthBps} title="How far from the mid the size is read">
            <NumberInput value={adaptive.depthBps} onChange={(value) => props.onChange({ depthBps: value })} suffix="bps" invalid={!!problems.depthBps} />
          </Field>
          <Field label="Min gap" error={problems.minGap} title="The shortest wait between two slices (5 s or more)">
            <NumberInput value={adaptive.minGapS} onChange={(value) => props.onChange({ minGapS: value })} suffix="s" invalid={!!problems.minGap} />
          </Field>
          <Field label="Max gap" error={problems.maxGap} title="The longest wait between two slices">
            <NumberInput value={adaptive.maxGapS} onChange={(value) => props.onChange({ maxGapS: value })} suffix="s" invalid={!!problems.maxGap} />
          </Field>
          <Field label="Max slice" error={problems.maxSlice} title="The most one slice may be worth; empty = no cap">
            <NumberInput value={adaptive.maxSliceUsd} onChange={(value) => props.onChange({ maxSliceUsd: value })} suffix="USD" placeholder="no cap" invalid={!!problems.maxSlice} />
          </Field>
          <Field label="Pace cap" error={problems.paceCap} title={`However deep the book is, a slice trades at most this many times the even pace (the whole size over the whole duration) over its gap. ${PACE_CAP_MIN} to ${PACE_CAP_MAX}; a larger number lets a slice run further ahead of the even schedule.`}>
            <NumberInput value={adaptive.paceCap} onChange={(value) => props.onChange({ paceCap: value })} suffix="×" invalid={!!problems.paceCap} />
          </Field>
        </div>
      )}
    </div>
  );
}

export function TwapForm(props: { coin: string; market: Market | undefined; price: number | undefined; paper: boolean }) {
  const { coin, market } = props;
  const own = useStore((s) => s.twapForm);
  const [usd, setUsd] = useTicketUsd(own.usd, (value) => setTwapForm({ usd: value }));
  const form = { ...own, usd };
  const { isBuy, duration, interval, randomize, priceGuard, mode, maxSpread, offset, shield, split, stopDraft } = form;
  const adaptive = form.adaptive ?? DEFAULT_ADAPTIVE;
  const problems = twapProblems(form);
  const stop = stopConfig(stopDraft, undefined, isBuy);
  const venues = useVenues(coin, isBuy, Number(usd));
  // a hard Tilt Guard lock holds new entries: the button says so
  const submitLock = useSubmitLock({ coin, isBuy });
  // the estimate does not depend on the stop or on the split
  const preview = usePolled<TwapPreview>("/api/twap/preview", twapRequest(coin, form, false, null), `${coin}|${isBuy}`);
  // the whole size as the engine will count it: the dollars at the mid, rounded down to the lot
  const szd = market?.sz_decimals ?? 2;
  const size = props.price ? sizeForUsd(Number(usd), props.price, szd) : 0;
  const tuningProblem = problems.interval ? `Slice interval: ${problems.interval}` : problems.spread ? `Max spread guard: ${problems.spread}` : null;

  const lean = useDesk().shell === "modes";
  const rest = `What a slice leaves unfilled is worked with the next ones; what is left at the end is ${mode === "strict_passive" ? "not taken" : "taken"}.`;

  // a cap typed for a buy is not a floor for a sell
  const setSide = (buy: boolean) => {
    if (buy !== isBuy) setTwapForm({ isBuy: buy, priceGuard: "" });
  };

  async function start() {
    const started = await post<{ id: number; venues: string[]; slices: number; slice_interval_ms: number }>("/api/twap/start", twapRequest(coin, form, split, stop));
    setTwapForm({ stopDraft: draftServed(stopDraft) });
    sizeServed();
    startToast(
      `Passive TWAP #${started.id} started: ${isBuy ? "buy" : "sell"} ${fmtSizeUsd(Number(usd))} of ${started.venues.join(" + ")} · ${started.slices} slice${started.slices === 1 ? "" : "s"}, every ${fmtSpan(started.slice_interval_ms)}${stop ? ` · ${exchangeStopText(stopSummary(stopDraft))}` : ""}`,
    );
  }

  // the new desk has no "Execution" rule over one row: its Shield state is in the row, by its switch
  const advanced = (
    <AdvancedRow
      id="twap-advanced"
      summary={`${MODES.find((m) => m.value === mode)?.short} · ${interval.trim() ? `${interval} s` : "Auto"}${randomize ? " · Random" : ""} · Anti-Snipe ${shield ? "on" : "off"}${priceGuard.trim() ? ` · Guard ${priceGuard}` : ""}${split ? " · Split" : ""}${offset !== 0 ? ` · ${OFFSET_LABEL[offset] ?? offset}` : ""}${adaptiveSummary(adaptive)}`}
    >
      <div className="grid grid-cols-2 gap-2">
        <Field label="Slice interval">
          <NumberInput value={interval} onChange={(value) => setTwapForm({ interval: value })} suffix="s" placeholder="auto" invalid={!!problems.interval} />
        </Field>
        <Field label="Max spread guard">
          <NumberInput value={maxSpread} onChange={(value) => setTwapForm({ maxSpread: value })} suffix="bps" placeholder="off" invalid={!!problems.spread} />
        </Field>
      </div>
      {tuningProblem && <div className="text-read text-ask">{tuningProblem}</div>}
      <Toggle checked={randomize} onChange={(value) => setTwapForm({ randomize: value })} label="Randomize" hint="+-20% timing, +-15% size" />
      <Field label={isBuy ? "Max buy price (cap)" : "Min sell price (floor)"} hint="Price Guard" error={problems.guard}>
        <PriceInput id="twap-guard" coin={coin} label="Price Guard" value={priceGuard} onChange={(value) => ticketCoin() === coin && setTwapForm({ priceGuard: value })} placeholder="off" />
      </Field>
      <div>
        <div className="label mb-1">Slice completion mode</div>
        <div className="seg-group w-full grid-cols-1">
          {MODES.map((option) => (
            <button key={option.value} type="button" aria-pressed={mode === option.value} title={option.title} onClick={() => setTwapForm({ mode: option.value })} className={cx("seg", mode === option.value && "seg-on")}>
              {option.label}
            </button>
          ))}
        </div>
        <div className="mt-1 text-read text-fg-faint">{MODES.find((m) => m.value === mode)?.hint}</div>
      </div>
      <AdaptiveFields adaptive={adaptive} onChange={(patch) => setTwapForm({ adaptive: { ...adaptive, ...patch } })} />
      <OffsetField value={offset} onChange={(value) => setTwapForm({ offset: value })} />
      <SplitToggle view={venues} checked={split} onChange={(value) => setTwapForm({ split: value })} />
      <Toggle checked={shield} onChange={(value) => setTwapForm({ shield: value })} label="Anti-Snipe Shield" hint="Steps back from toxic flow" title={SHIELD_NOTE} />
      {lean && (
        <div className="flex justify-end">
          <ShieldChip />
        </div>
      )}
    </AdvancedRow>
  );

  return (
    <div className="space-y-2">
      {lean ? (
        <div className="truncate text-read text-fg-dim" data-form-what title={rest}>
          Post-only slices over a set time.
        </div>
      ) : (
        <div className="text-read text-fg-dim" data-form-what>Post-only slices spread over a set time. {rest}</div>
      )}
      <SideSwitch isBuy={isBuy} onChange={setSide} />
      <Field label="Size" hint={size > 0 ? `~ ${fmtFixed(size, szd)} ${coin}` : undefined} error={problems.size}>
        <NumberInput value={usd} onChange={setUsd} suffix="USD" invalid={!!problems.size} />
      </Field>
      <SizePct coin={coin} onUsd={(value) => setUsd(String(value))} />
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-2">
          <span className="label">Duration</span>
          {problems.duration && <span className="text-read text-ask">{problems.duration}</span>}
        </div>
        <div className="grid grid-cols-[1fr_88px] gap-2">
          <Segmented small value={Number(duration)} onChange={(minutes) => setTwapForm({ duration: String(minutes) })} options={DURATION_PRESETS.map(([label, value]) => ({ value, label }))} />
          <NumberInput value={duration} onChange={(value) => setTwapForm({ duration: value })} suffix="min" invalid={!!problems.duration} />
        </div>
      </div>
      <ExchangeStopFields draft={stopDraft} onChange={(value) => setTwapForm({ stopDraft: value })} isBuy={isBuy} size={size} price={props.price} szd={szd} />
      <Estimate preview={preview} />
      {adaptive.enabled && <AdaptiveNote coin={coin} isBuy={isBuy} adaptive={adaptive} preview={preview} usd={Number(usd)} durationMin={Number(duration)} />}
      <VenueChip coin={coin} view={venues} />
      <TicketAction
        side={isBuy ? "buy" : "sell"}
        paper={props.paper}
        fees={{ coin, usd: Number(usd) > 0 ? Number(usd) : null, method: "algo" }}
        form={[form, split, stop]}
        inlineError
        keepNote
        locked={submitLock !== null}
        lockReason={submitLock?.reason}
        reason={twapBlocked(coin, form) ?? stopProblem(stopDraft, isBuy, props.price)}
        before={stop ? `Exchange stop: ${stopSummary(stopDraft)} · ` : ""}
        onClick={start}
      >
        {submitLock ? submitLock.label : lean ? `Start TWAP · ${isBuy ? "Buy" : "Sell"}${Number(usd) > 0 ? ` ${fmtSizeUsd(Number(usd))}` : ""} ${coin}` : `Start Passive TWAP · ${isBuy ? "Buy" : "Sell"} ${coin}`}
      </TicketAction>
      {lean ? advanced : <TicketGroup name="twap-execution" label="Execution" aside={<ShieldChip />}>{advanced}</TicketGroup>}
    </div>
  );
}

/** The TWAP's savings against taking each slice at its start, as two figures (Fee Saved, Price vs Arrival) and a small net line: see `SavingsSplit`. */
function Saved(props: { savings: TwapSavings }) {
  const s = props.savings;
  return (
    <SavingsSplit
      title="vs Native HL TWAP"
      benchmark="the start of each slice"
      figures={{ feeUsd: s.fee_saved_usd, priceUsd: s.price_saved_usd, netUsd: s.saved_usd, netBps: s.saved_bps, filledUsd: s.filled_usd }}
      tooltip={`Against taking each slice at its start, for the size filled.
Price vs arrival ${fmtMoneySigned(s.price_saved_usd)} · fee saved ${fmtMoneySigned(s.fee_saved_usd)} · builder fee paid ${fmtUsd(s.builder_fee_usd, 3)} · benchmark ${fmtUsd(s.benchmark_usd)}`}
    />
  );
}

/** What the last adaptive slice was sized and timed on: its depth, urgency, size and the gap to the next. */
function AdaptiveLast(props: { twap: TwapSnapshot }) {
  const { twap } = props;
  if (!twap.adaptive) return null;
  const lines = lastSliceLines(twap.adaptive, twap.adaptive_last);
  return (
    <div data-adaptive-last className="num rounded-ctl border border-line bg-ink-900 px-2 py-1 text-read text-fg-dim" title={ADAPTIVE_HELP}>
      <div className="label">Adaptive Slice · last slice</div>
      {lines.length === 0 ? <div className="text-fg-faint">no slice released yet</div> : lines.map((line, i) => <div key={i} className={line.startsWith("raised") ? "text-amber" : undefined}>{line}</div>)}
    </div>
  );
}

export function TwapCard(props: { twap: TwapSnapshot; paper: boolean }) {
  const { twap } = props;
  const [error, setError] = useState("");
  const active = !twap.outcome;
  // compact until the person opens it (../taskCards.ts)
  const [open, toggle] = useCardOpen(active);
  const szd = useStore((s) => s.marketByCoin.get(twap.coin)?.sz_decimals);
  const total = Number(twap.total_sz);
  const released = total > 0 ? Math.min(1, Number(twap.released_sz) / total) : 0;
  return (
    <div className={cx("panel task-card shrink-0", active && "border-ink-600")}>
      <div className="panel-hd flex-wrap gap-y-1 py-1.5">
        <span className="panel-title">Passive TWAP</span>
        <span className={cx("chip", twap.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{twap.is_buy ? "buy" : "sell"}</span>
        <span className="num whitespace-nowrap text-value font-semibold text-fg-strong">{twap.router.coins.join(" + ")}</span>
        <span className={cx("chip min-w-[76px] justify-center whitespace-nowrap", ROUTE_TONE[twap.phase] ?? "border-line text-fg-dim")}>
          {twap.phase === "working" && <span className="pulse h-1.5 w-1.5 rounded-full bg-fg-strong" />}
          {twap.phase}
        </span>
        {!twap.router.split && <StopBadge engineId={twap.id} szd={szd} />}
        <PlacementBadge info={placementOfTask("twap")} />
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num text-read text-fg-faint">#{twap.id}</span>
          <button className="btn btn-ghost w-7 shrink-0 px-0" onClick={toggle} title={open ? "Collapse" : "Expand"} aria-expanded={open}>
            {open ? "−" : "+"}
          </button>
          {active ? (
            <ActionButton className="btn-ask" onError={setError} onClick={() => post("/api/twap/cancel", { id: twap.id })}>
              Cancel
            </ActionButton>
          ) : (
            <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/dismiss", { id: twap.id })}>
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>

      <div className="relative h-1 bg-ink-900" title={`filled ${twap.filled_sz} of ${twap.total_sz} · released to the book so far ${twap.released_sz}`}>
        <div className="absolute inset-y-0 left-0 border-r border-fg-faint bg-ink-600 transition-all duration-300" style={{ width: `${released * 100}%` }} />
        <div className={cx("absolute inset-y-0 left-0 transition-all duration-300", twap.outcome === "failed" ? "bg-ask" : "bg-fg-dim")} style={{ width: `${twap.progress * 100}%` }} />
      </div>

      {/* folded: what it has filled, where its schedule is and what it waits for, on one line */}
      {!open && (
        <div className="num flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-3 py-1 text-read text-fg-dim" data-twap-strip>
          <span>
            filled{" "}
            <span className="text-fg">
              {twap.filled_sz} / {twap.total_sz}
            </span>{" "}
            · <span className="text-fg">{fmtSizeUsd(twap.filled_usd)}</span>
          </span>
          <span>
            time{" "}
            <span className="text-fg">
              {fmtDuration(twap.elapsed_ms)} / {fmtSpan(twap.duration_ms)}
            </span>
          </span>
          {!active ? (
            <span>
              avg price <span className="text-fg">{fmtPx(twap.avg_px)}</span>
            </span>
          ) : twap.pause_reason ? (
            <span className="text-amber">{holdText(twap.pause_reason)}</span>
          ) : twap.next_slice_in_ms != null ? (
            <span>
              next slice in <span className="text-fg">{fmtDuration(twap.next_slice_in_ms)}</span>
            </span>
          ) : (
            <span>all slices released</span>
          )}
        </div>
      )}
      {!open && <FoldedNotes notes={foldedNotes({ reason: twap.reason, failed: twap.outcome === "failed", error })} />}
      {open && (
        <div className="task-grid grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)] gap-3 p-3">
          <div className="space-y-2">
            <Saved savings={twap.savings} />
            <div className="num grid grid-cols-2 gap-x-3 gap-y-0.5 text-read text-fg-dim">
              <span>
                filled{" "}
                <span className="text-fg">
                  {twap.filled_sz} / {twap.total_sz}
                </span>{" "}
                · <span className="text-fg">{fmtSizeUsd(twap.filled_usd)}</span>
              </span>
              <span title="the schedule's own clock, which stands still while the task is paused, of the planned duration">
                time{" "}
                <span className="text-fg">
                  {fmtDuration(twap.elapsed_ms)} / {fmtSpan(twap.duration_ms)}
                </span>
              </span>
              {twap.adaptive ? (
                <span title="Adaptive Slice: the slices follow the book, so their number is not fixed in advance">
                  slices <span className="text-fg">{twap.slices_released}</span> · <span className="text-fg">adaptive</span>
                </span>
              ) : (
                <span>
                  slices{" "}
                  <span className="text-fg">
                    {twap.slices_released} / {twap.slices}
                  </span>{" "}
                  · every <span className="text-fg">{fmtSpan(twap.slice_interval_ms)}</span>
                </span>
              )}
              {twap.pause_reason ? (
                <span className="text-amber">{holdText(twap.pause_reason)}</span>
              ) : twap.next_slice_in_ms != null ? (
                <span>
                  next slice in <span className="text-fg">{fmtDuration(twap.next_slice_in_ms)}</span>
                </span>
              ) : (
                <span>{active ? "all slices released" : "schedule ended"}</span>
              )}
              <span>
                mode <span className="text-fg">{MODES.find((m) => m.value === twap.mode)?.short.toLowerCase()}</span>
                {twap.randomize && " · randomized"}
              </span>
              <span>
                avg price <span className="text-fg">{fmtPx(twap.avg_px)}</span> · fills <span className="text-fg">{twap.router.stats.fills}</span>
                {twap.mode === "catch_up" && (
                  <>
                    {" "}
                    · catch-ups <span className="text-fg">{twap.router.stats.catch_ups}</span>
                  </>
                )}
              </span>
              {twap.router.price_limit && (
                <span>
                  price guard <span className="text-fg">{twap.router.price_limit}</span>
                </span>
              )}
              {twap.max_spread_bps != null && (
                <span>
                  max spread <span className="text-fg">{twap.max_spread_bps} bps</span>
                </span>
              )}
            </div>
            <AdaptiveLast twap={twap} />
            {twap.router.split && <VenueRows router={twap.router} szd={szd} />}
            {twap.reason && <div className={cx("whitespace-pre-line text-read", twap.outcome === "failed" ? "text-ask" : "text-fg-dim")}>{explain(twap.reason)}</div>}
            <ErrorLine message={error} />
          </div>
          <div className="rounded-ctl border border-line bg-ink-900">
            <div className="label border-b border-line px-2 py-1">TWAP feed</div>
            <EventFeed events={twap.events} paper={props.paper} className="h-[196px]" />
          </div>
        </div>
      )}
    </div>
  );
}
