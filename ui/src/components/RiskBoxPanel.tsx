// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The panel of an R:R box on the chart: the risk it is sized by, its entry, stop and targets as
// numbers (they are also dragged on the chart), what `/api/order/plan` says of it (size, notional,
// margin, the loss at the stop with fees and slippage, the reward of each target, the plan's
// warnings) and Execute: a Smart Maker at the touch or a level entry away from it, with the stop and
// the take-profit ladder resting on the exchange. The order asks first, unless 1-click is unlocked.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { snapPx, tickAt } from "../chart";
import type { RiskCaptions } from "../chartDrawings";
import { entryArmedText } from "../entry";
import { cx, fmtSizeUsd, fmtTickPx, fmtUsd } from "../format";
import { rrRiskPref } from "../deskPrefs";
import type { DrawingHost } from "../drawingActions";
import type { Drawing, RiskSetup } from "../drawings";
import { MAX_TARGETS, addTarget, adaptedRiskText, boxLevels, boxOrder, boxProblem, entryRoute, executeProblem, isRiskKind, planAsk, removeTarget, riskNumbers, routeGone, routeText, rText, withEffectiveRisk, type EffectiveRisk, type EntryRoute, type RiskKind, type RiskNumbers, type PlanAsk, type Touch } from "../riskBox";
import { sizingWords } from "../rrLive";
import type { Press } from "../pressGuard";
import { getSnapshot, post, useStore } from "../store";
import { lockNow } from "../tiltStore";
import { toast, toastError, startToast } from "../toast";
import type { EntryPreview, OrderPlan } from "../types";
import { isPooled, positiveNumber, roundedEquity, setAmbientPooled, toNumber, unifiedLiquidation, usableEquity } from "../unifiedAccount";
import { WholeInput } from "../wholeNumber";
import { ConfirmDialog, useAmountField } from "./ui";

/** The plans of an R:R box: what the stop costs and what each target wins, asked again while the box stands and the price moves. */
export interface BoxPlans {
  base: OrderPlan | null;
  rungs: (OrderPlan | null)[];
  error: string;
  numbers: RiskNumbers | null;
}

/** The room of one more character on every figure of the box's line of numbers: a risk of $60 made $240. */
const FIGURE_SPARE_PX = 9;

/**
 * The line of numbers keeps its height while this box stands. Each change of the risk works the plan out again: the line was one row of words for a
 * moment, then the figures' two or three, and Execute under it moved a row away from the finger that was on its way there and back. The first count
 * has the room of slightly longer figures, so a larger risk seldom needs one row more.
 */
function useNumbersRoom(id: string, figures: boolean) {
  const line = useRef<HTMLDivElement>(null);
  const kept = useRef({ of: "", px: 0 });
  useLayoutEffect(() => {
    const el = line.current;
    if (!el || !figures) return;
    const style = getComputedStyle(el);
    const [row, gapX, gapY] = [parseFloat(style.lineHeight), parseFloat(style.columnGap) || 0, parseFloat(style.rowGap) || 0];
    if (!(row > 0) || !(el.clientWidth > 0)) return;
    const of = `${id} ${el.clientWidth} ${row} ${el.children.length}`;
    const spare = kept.current.of === of ? 0 : FIGURE_SPARE_PX;
    let [rows, x] = [1, 0];
    for (const figure of el.children) {
      const width = Math.min(el.clientWidth, (figure as HTMLElement).offsetWidth + spare);
      if (x > 0 && x + gapX + width > el.clientWidth) [rows, x] = [rows + 1, width];
      else x += (x > 0 ? gapX : 0) + width;
    }
    const px = Math.max(rows * row + (rows - 1) * gapY, kept.current.of === of ? kept.current.px : 0);
    kept.current = { of, px };
    el.style.minHeight = `${px}px`;
  });
  return line;
}

const NO_PLANS: BoxPlans = { base: null, rungs: [], error: "", numbers: null };

/** What the account has free to margin, to the cent (KERF's figure for the account's mode): the words of an order the margin refuses. */
export function useFreeMargin(): number | null {
  return useStore((s) => {
    const value = toNumber(s.state?.session.withdrawable);
    return value === null ? null : Math.round(value * 100) / 100;
  });
}

/**
 * The box as it is sized: the risk it holds, or, while that is the factory $50 and the account is too small to carry it and the person has set no
 * risk of their own, 1 % of the equity (src/riskBox.ts). The panel, the plan, the chart and the EXECUTE of the box all read this one.
 */
export function useSizedBox(box: Drawing | null): { drawing: Drawing | null; effective: EffectiveRisk | null; equity: number | null } {
  const equity = useStore((s) => usableEquity(roundedEquity(s.state?.session.account_value)));
  const byHand = rrRiskPref.use() !== "";
  return useMemo(() => {
    if (!box) return { drawing: null, effective: null, equity };
    const sized = withEffectiveRisk(box, { equity, byHand });
    return { drawing: sized.drawing, effective: sized.effective, equity };
  }, [box, equity, byHand]);
}

/** Asks the desk for the plans of `box` (debounced, then every 2.5 s). Nothing for a market without a stop on the exchange. */
export function useBoxPlans(stored: Drawing | null, coin: string, enabled: boolean): BoxPlans {
  const { drawing: box, equity } = useSizedBox(stored);
  const free = useFreeMargin();
  // the live numbers drawn on the chart are worked out without the state: tell them whether the account is a unified one (no liquidation price)
  const pooled = useStore((s) => isPooled(s.state?.account));
  useEffect(() => setAmbientPooled(pooled), [pooled]);
  const ask = useMemo<PlanAsk | string | null>(() => (enabled && box && isRiskKind(box.kind) ? planAsk(coin, box) : null), [enabled, box, coin]);
  const key = ask && typeof ask !== "string" ? JSON.stringify(ask) : "";
  const problem = typeof ask === "string" ? ask : "";
  const [got, setGot] = useState<{ key: string; base: OrderPlan | null; rungs: (OrderPlan | null)[]; error: string }>({ key: "", base: null, rungs: [], error: "" });
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const body = JSON.parse(key) as PlanAsk;
    const run = async () => {
      try {
        const [base, ...rungs] = await Promise.all([post<OrderPlan>("/api/order/plan", body.base), ...body.rungs.map((rung) => post<OrderPlan>("/api/order/plan", rung).catch(() => null))]);
        if (alive) setGot({ key, base, rungs, error: "" });
      } catch (error) {
        if (alive) setGot((before) => ({ key, base: before.key === key ? before.base : null, rungs: before.key === key ? before.rungs : [], error: (error as Error).message }));
      }
    };
    const first = setTimeout(() => void run(), 250);
    const timer = setInterval(() => void run(), 2500);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [key]);
  return useMemo(() => {
    if (!box || !enabled) return NO_PLANS;
    if (problem) return { ...NO_PLANS, error: problem };
    if (got.key !== key) return NO_PLANS;
    const numbers = got.base && !got.error ? riskNumbers(box, got.base, got.rungs, equity, free) : null;
    return { base: got.base, rungs: got.rungs, error: got.error, numbers };
  }, [got, key, problem, box, enabled, equity, free]);
}

/** A number the user types: kept as typed until it reads as a number, then handed on. */
function NumField(props: { label: string; /** what a screen reader calls a field that shows no label */ aria?: string; value: number; onCommit: (value: number) => void; suffix?: string; title?: string; invalid?: boolean; width?: string }) {
  const [text, setText] = useState(String(props.value));
  // an entry, a stop, a target or the risk in dollars: the order's own numbers are dots in share mode while the field is not being typed in (a share in % is not)
  const hide = useAmountField(text, props.suffix !== "%");
  const last = useRef(props.value);
  useEffect(() => {
    if (props.value !== last.current && Number(text) !== props.value) setText(String(props.value));
    last.current = props.value;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value]);
  return (
    <label className="flex items-center gap-1" title={props.title}>
      <span className="label whitespace-nowrap">{props.label}</span>
      <span className="relative inline-block">
        <WholeInput
          className={cx("field field-sm num pl-1.5 text-read", props.suffix ? "pr-5" : "pr-1.5", props.width ?? "w-[78px]", props.invalid && "field-bad")}
          type="number"
          inputMode="decimal"
          step="any"
          value={text}
          aria-label={props.aria ?? props.label}
          aria-invalid={props.invalid || undefined}
          onChange={(event) => {
            setText(event.target.value);
            const value = Number(event.target.value);
            if (event.target.value.trim() !== "" && Number.isFinite(value)) props.onCommit(value);
          }}
          {...hide}
        />
        {props.suffix && <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-caption uppercase tracking-wider text-fg-faint">{props.suffix}</span>}
      </span>
    </label>
  );
}

export function touchOf(coin: string, last: number, tick: number) {
  const book = getSnapshot().book;
  if (!book || book.coin !== coin) return { bid: null, ask: null, last, tick };
  return { bid: book.bids.length > 0 ? Number(book.bids[0][0]) : null, ask: book.asks.length > 0 ? Number(book.asks[0][0]) : null, last, tick };
}

const DEFAULT_CHASE_BPS = 50;

/** The Smart Maker settings of the order form, which a box's Smart Maker takes as they are. */
export function makerSettings() {
  const form = getSnapshot().makerForm;
  const chase = form.maxChase.trim() === "" ? DEFAULT_CHASE_BPS : Number(form.maxChase);
  return { offset: form.offset, maxChaseBps: Number.isFinite(chase) && chase >= 0 ? chase : DEFAULT_CHASE_BPS, shield: form.shield, strict: form.strict };
}

export interface Frozen {
  drawing: Drawing;
  plan: OrderPlan;
  numbers: RiskNumbers;
  route: EntryRoute;
}

/**
 * Places a box: the plan's size, the exchange stop with its targets, the route's own fields (a Smart Maker at the touch or a
 * level entry). The one place both the panel under the chart and the EXECUTE on the box send through.
 */
/**
 * The answer to a box's question: the box is placed while the market is where the question shows it, and refused (the words are shown in the
 * question) once the entry has left its route. `touch`: the best prices at the answer.
 */
export async function answerBox(frozen: Frozen, touch: Touch, coin: string, name: string, fmt: (px: number) => string): Promise<void> {
  const levels = boxLevels(frozen.drawing);
  const gone = levels ? routeGone(frozen.route, frozen.drawing.kind as RiskKind, levels.entry, levels.stop, touch) : null;
  if (gone) throw new Error(gone);
  await placeBox(frozen, coin, name, fmt);
}

export async function placeBox(frozen: Frozen, coin: string, name: string, fmt: (px: number) => string, by?: Press): Promise<void> {
  const drawing = frozen.drawing;
  const levels = boxLevels(drawing);
  if (!levels || !drawing.rr) throw new Error("this is not an R:R box");
  const kind = drawing.kind as RiskKind;
  const order = boxOrder(coin, drawing, frozen.plan, frozen.route, makerSettings());
  if (typeof order === "string") throw new Error(order);
  const answer = await post<{ id: number }>(order.path, order.body, undefined, by);
  const side = kind === "long" ? "buy" : "sell";
  const stopText = `exchange stop ${fmt(levels.stop)}${drawing.rr.targets.length > 0 ? ` · ${drawing.rr.targets.length} take-profit${drawing.rr.targets.length === 1 ? "" : "s"}` : ""}`;
  if (order.path === "/api/entry/start") toast(`${entryArmedText(answer as unknown as EntryPreview & { id: number; level: string; limit_px: string; size: string; notional_usd: number; trigger: string; cross: "up" | "down"; is_buy: boolean }, name, "limit")} · ${stopText}`, "ok");
  else startToast(`R:R ${kind}, Smart Maker #${answer.id} started: ${side} ${frozen.plan.size} ${name} (${fmtSizeUsd(frozen.plan.notional_usd)}) · ${stopText}`);
}

/** Whether a hard Tilt Guard lock holds new entries now: the words of the lock, or null. */
export function boxLock(kind: RiskKind, coin: string, plan: Pick<OrderPlan, "size">, spot: boolean): string | null {
  const lock = lockNow({ coin, isBuy: kind === "long", spot, size: Number(plan.size) > 0 ? Number(plan.size) : null });
  return lock ? lock.reason : null;
}

export function RiskBoxPanel(props: { drawing: Drawing; host: DrawingHost; coin: string; name: string; szDecimals: number; pxMax: number; last: number; plans: BoxPlans; spot: boolean; replay: boolean }) {
  const { drawing, host, coin, name, szDecimals, pxMax, last, plans } = props;
  const kind = drawing.kind as RiskKind;
  const levels = boxLevels(drawing);
  const link = useStore((s) => s.link);
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const stale = useStore((s) => s.state?.stale?.[coin]);
  const network = useStore((s) => s.hello?.network);
  // what the account has free (KERF's figure for the account's mode: a unified account's is its spot USDC less the margin held) and what the exchange says of this position's liquidation
  const free = useFreeMargin();
  // the risk the box is sized by: its own, or the one that fits a small account while the person has set none (the plan under the chart asks for the same)
  const sized = useSizedBox(drawing);
  const exchangeLiq = useStore((s) => positiveNumber(s.state?.positions.find((position) => position.coin === coin && Number(position.szi) !== 0)?.liquidation_px));
  const pooled = useStore((s) => isPooled(s.state?.account));
  const [problem, setProblem] = useState("");
  const [asking, setAsking] = useState<Frozen | null>(null);
  const [busy, setBusy] = useState(false);
  // taken in the press itself: a second press that arrives before `busy` is drawn places nothing
  const flying = useRef(false);
  const numbersLine = useNumbersRoom(drawing.id, plans.numbers !== null && plans.base !== null);
  if (!levels || !drawing.rr) return null;
  const rr = drawing.rr;
  const tick = tickAt(levels.entry, szDecimals, pxMax);
  const fmt = (px: number) => fmtTickPx(px, szDecimals, pxMax);
  const snap = (px: number) => snapPx(px, szDecimals, pxMax);

  const change = (next: Drawing) => {
    const nextProblem = next.rr && next.b ? boxProblem(kind, next.a.px, next.b.px, next.rr.targets) : "this is not a box";
    setProblem(nextProblem ?? "");
    if (!nextProblem) host.updateDrawing(drawing.id, () => next);
  };
  const setRisk = (risk: RiskSetup["risk"]) => {
    if (!(risk.value > 0) || (risk.mode === "pct" && risk.value > 100)) {
      setProblem(risk.mode === "pct" && risk.value > 100 ? "the risk is at most 100 % of the equity" : "enter the risk");
      return;
    }
    setProblem("");
    rrRiskPref.set(JSON.stringify(risk));
    host.updateDrawing(drawing.id, (current) => ({ ...current, rr: { ...(current.rr as RiskSetup), risk } }));
  };
  const setTargets = (targets: RiskSetup["targets"]) => change({ ...drawing, rr: { ...rr, targets } });
  const risk = sized.drawing?.rr?.risk ?? rr.risk;
  const adapted = sized.effective?.adapted ? sized.effective : null;

  const plan = plans.base;
  // why EXECUTE is off: the same words as the chart's button and the plan's own warning (below the exchange's minimum, more margin than is free)
  const reason = executeProblem({ spot: props.spot, replay: props.replay, link: link === "open", stale: stale ?? null, plan, planError: plans.error, free });
  const numbers = plans.numbers;
  // the size and the notional in the words the label on the chart writes them in (src/rrLive.ts `sizingWords`)
  const words = numbers ? sizingWords({ size: numbers.size, notionalUsd: numbers.notionalUsd }) : null;
  // what the plan warns of, less what EXECUTE already says under itself (the exchange's minimum, the margin)
  const warnings = numbers ? (numbers.problem ? numbers.warnings.filter((warning) => !/minimum order|of margin/i.test(warning)) : numbers.warnings) : [];
  const route: EntryRoute = entryRoute(kind, levels.entry, touchOf(coin, last, tick));

  const place = (frozen: Frozen) => placeBox(frozen, coin, name, fmt);

  const execute = () => {
    if (!plan || !numbers) return;
    // a hard Tilt Guard lock refuses new entries: nothing is sent while it runs
    const held = boxLock(kind, coin, plan, props.spot);
    if (held) {
      toast(`R:R ${kind} not placed: ${held}`, "warn");
      return;
    }
    const frozen: Frozen = { drawing, plan, numbers, route };
    if (oneClick) {
      if (flying.current) return;
      flying.current = true;
      setBusy(true);
      place(frozen)
        .catch((error: unknown) => toastError(`R:R ${kind} not placed`, error))
        .finally(() => {
          flying.current = false;
          setBusy(false);
        });
    } else setAsking(frozen);
  };

  return (
    <div className="space-y-1" data-rr-panel={kind}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex items-center gap-1">
          <span className="label" title="The loss at the stop the size is worked out for: in dollars, or in % of the account's equity">
            Risk
          </span>
          <span className="seg-group seg-group-sm grid-flow-col">
            {(
              [
                ["usd", "$", "risk in dollars"],
                ["pct", "% eq", "risk in % of the account's equity"],
              ] as const
            ).map(([mode, label, title]) => (
              <button key={mode} type="button" title={title} aria-pressed={risk.mode === mode} className={cx("seg px-1.5", risk.mode === mode && "seg-on")} onClick={() => setRisk({ mode, value: mode === risk.mode ? risk.value : mode === "pct" ? 1 : adapted && sized.equity != null ? Math.max(0.01, Math.round(((sized.equity * risk.value) / 100) * 100) / 100) : 50 })}>
                {label}
              </button>
            ))}
          </span>
          <NumField label="" aria="Risk" value={risk.value} onCommit={(value) => setRisk({ mode: risk.mode, value })} suffix={risk.mode === "usd" ? "$" : "%"} title="how much the box may lose at its stop, fees and the slippage of the stop's exit included" width="w-[72px]" />
        </span>
        <NumField label="Entry" value={levels.entry} onCommit={(px) => change({ ...drawing, a: { t: drawing.a.t, px } })} title="the entry price (drag the box's entry on the chart too)" />
        <NumField label="Stop" value={levels.stop} onCommit={(px) => change({ ...drawing, b: { t: (drawing.b as { t: number }).t, px } })} title="the stop price: a reduce-only stop-market on Hyperliquid" />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {rr.targets.map((target, i) => (
          <span key={i} className="flex items-center gap-1">
            <NumField label={`TP${i + 1}`} value={target.px} onCommit={(px) => setTargets(rr.targets.map((item, j) => (j === i ? { ...item, px } : item)))} title={`target ${i + 1}: ${rText(numbers?.rows[i]?.r ?? NaN)}`} />
            <NumField label="" aria={`Share ${i + 1}`} value={target.share} onCommit={(share) => setTargets(rr.targets.map((item, j) => (j === i ? { ...item, share } : item)))} suffix="%" title="the share of the position this target closes; what no target closes stays under the stop" width="w-[58px]" />
            {rr.targets.length > 1 && (
              <button type="button" className="text-fg-dim hover:text-ask" title={`Remove target ${i + 1}`} aria-label={`Remove target ${i + 1}`} onClick={() => setTargets(removeTarget(rr.targets, i))}>
                ×
              </button>
            )}
          </span>
        ))}
        <button
          type="button"
          className="btn btn-sm px-1.5 text-read"
          disabled={rr.targets.length >= MAX_TARGETS}
          title={rr.targets.length >= MAX_TARGETS ? `at most ${MAX_TARGETS} targets` : "Add a target further out, sharing the position"}
          onClick={() => {
            const next = addTarget(kind, levels.entry, levels.stop, rr.targets, snap);
            if (next) setTargets(next);
          }}
        >
          + target
        </button>
      </div>
      {adapted && (
        <div className="text-read text-fg-faint" data-rr-risk-adapted title="Until you set a risk of your own, a box is sized by a share of this account's equity: type a risk above to keep it">
          {adaptedRiskText(adapted, sized.equity)}
        </div>
      )}
      <div ref={numbersLine} className="num flex flex-wrap content-start items-baseline gap-x-3 gap-y-0.5 text-read text-fg-dim" data-rr-numbers>
        {numbers && plan && words ? (
          <>
            <span data-rr-size>
              size <span className="text-fg">{words.size}</span> {name}
            </span>
            <span data-rr-notional>
              notional <span className="text-fg">{words.notional}</span>
            </span>
            <span title={numbers.marginOk === false ? "the free margin does not cover this size" : undefined}>
              margin{" "}
              {numbers.marginUsd == null || numbers.leverage == null ? (
                <span className="text-fg" title={plan?.leverage_unread}>leverage unread</span>
              ) : (
                <>
                  <span className={numbers.marginOk === false ? "text-amber" : "text-fg"}>{fmtSizeUsd(numbers.marginUsd)}</span> at {numbers.leverage % 1 === 0 ? numbers.leverage.toFixed(0) : numbers.leverage.toFixed(1)}x
                </>
              )}
            </span>
            {free !== null && (
              <span data-rr-free title="What the account has free to margin a new position now: KERF's figure for the account's mode (a unified account's is its spot USDC less the margin held)">
                free <span className={numbers.marginOk === false ? "text-amber" : "text-fg"}>{fmtUsd(free)}</span>
              </span>
            )}
            {(exchangeLiq !== null || pooled) && (
              <span data-rr-liq title={exchangeLiq !== null ? "The exchange's own liquidation price of the position that is open on this market" : unifiedLiquidation(null, pooled)?.title}>
                liq <span className="text-fg">{exchangeLiq !== null ? fmt(exchangeLiq) : unifiedLiquidation(null, pooled)?.text}</span>
              </span>
            )}
            <span title="Est. Max Loss: the loss if the stop fills, the entry and exit fees and the slippage of the stop's market exit included (the plan's own figure)">
              Est. Max Loss <span className="font-semibold text-ask">{numbers.maxLossUsd == null ? "—" : fmtUsd(numbers.maxLossUsd)}</span>
            </span>
            <span title="the risk you chose, in dollars and in % of the account's equity">
              Risk <span className="text-fg">{numbers.riskUsd == null ? "—" : fmtUsd(numbers.riskUsd)}</span> ({numbers.riskPct == null ? "—" : `${numbers.riskPct.toFixed(2)}% eq`})
              {sized.effective?.exceeds && (
                <span className="text-amber" data-rr-exceeds>
                  {" "}
                  exceeds account equity
                </span>
              )}
            </span>
            <span title="the targets' multiples of the risk, weighted by their shares">
              reward <span className="text-fg">{rText(numbers.rewardR)}</span>
              {numbers.rewardUsd != null && <span className="text-bid"> {fmtUsd(numbers.rewardUsd)}</span>}
            </span>
            {numbers.rows.map((row) => (
              <span key={row.n} title={`target ${row.n}: ${row.share}% of the position closes at ${fmt(row.px)}`}>
                TP{row.n} <span className="text-fg">{rText(row.r)}</span> <span className="text-bid">{row.rewardUsd == null ? "—" : fmtUsd(row.rewardUsd)}</span>
              </span>
            ))}
            <span>fees {fmtUsd(numbers.feesUsd)}</span>
          </>
        ) : (
          <span className="text-fg-faint">{props.replay || props.spot ? reason : plans.error || "computing the plan…"}</span>
        )}
      </div>
      {warnings.length > 0 && (
        <div className="text-read text-amber" data-rr-warnings>
          {warnings.join(" · ")}
        </div>
      )}
      {problem && <div className="text-read text-amber">{problem}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-strong px-3"
          disabled={reason !== null || busy}
          aria-disabled={reason !== null || busy ? true : undefined}
          data-rr-execute
          title={reason ?? (oneClick ? "1-click is unlocked: this goes out at once" : "Place this box: the numbers are shown first")}
          onClick={execute}
        >
          Execute {kind} · {name}
        </button>
      </div>
      {/*
        One short line right under the button, whatever its state: why it is off, or how the box goes out. The line is there in both states so
        that the panel keeps its height as the button turns on or off (the plan is worked out again after every change of a field): with the
        route beside the button and the reason under it the panel lost a line the moment EXECUTE turned on, the chart took the room a frame
        later, and the whole panel - EXECUTE and the fields - moved 18 px down under the pointer.
      */}
      {reason !== null ? (
        <div className={cx("text-read", numbers && reason === numbers.problem ? "text-amber" : "text-fg-faint")} data-rr-execute-reason role="status">
          {reason}
        </div>
      ) : (
        <div className="min-w-0 text-read text-fg-faint" data-rr-execute-route title={routeText(route, kind, fmt(levels.entry))}>
          {route.kind === "maker" ? "at the touch: Smart Maker, stop and targets on Hyperliquid" : `${route.cross === "up" ? "rises through" : "falls through"} ${fmt(levels.entry)}: a level entry, stop and targets on Hyperliquid`}
        </div>
      )}
      {asking && (
        <ConfirmDialog order title={`${kind === "long" ? "Buy" : "Sell"} ${name} · R:R box`} confirmLabel={`Place ${kind} · ${fmtSizeUsd(asking.plan.notional_usd)}`} network={network} onConfirm={() => answerBox(asking, touchOf(coin, last, tick), coin, name, fmt)} onClose={() => setAsking(null)}>
          <FrozenNumbers frozen={asking} name={name} fmt={fmt} />
        </ConfirmDialog>
      )}
    </div>
  );
}

export function FrozenNumbers(props: { frozen: Frozen; name: string; fmt: (px: number) => string }) {
  const { frozen, name, fmt } = props;
  const { drawing, plan, numbers, route } = frozen;
  const kind = drawing.kind as RiskKind;
  const levels = boxLevels(drawing);
  const words = sizingWords({ size: plan.size, notionalUsd: plan.notional_usd });
  const row = (label: string, value: string, tone?: string) => (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-fg-dim">{label}</span>
      <span className={cx("num text-right", tone ?? "text-fg")}>{value}</span>
    </div>
  );
  if (!levels) return null;
  return (
    <div className="space-y-2" data-rr-confirm>
      <div className="text-fg">{routeText(route, kind, fmt(levels.entry))}</div>
      <div className="space-y-0.5 rounded-ctl border border-line bg-ink-900 px-3 py-2">
        {row("Entry", fmt(levels.entry))}
        {row("Size", `${words.size} ${name} · ${words.notional}`)}
        {row("Margin", plan.required_margin_usd == null || plan.leverage == null ? "leverage unread" : `${fmtSizeUsd(plan.required_margin_usd)} at ${plan.leverage}x`, plan.margin_ok === false ? "text-amber" : undefined)}
        {row("Stop (on the exchange)", `${fmt(levels.stop)} · ${rText(-1)}`, "text-ask")}
        {row("Est. Max Loss", numbers.maxLossUsd == null ? "—" : fmtUsd(numbers.maxLossUsd), "text-ask")}
        {numbers.rows.map((r) => row(`Target ${r.n} · ${r.share}% of the position`, `${fmt(r.px)} · ${rText(r.r)}${r.rewardUsd == null ? "" : ` · ${fmtUsd(r.rewardUsd)}`}`, "text-bid"))}
        {row("Fees", `${fmtUsd(plan.fees_usd)} (${plan.fees_source === "account" ? "your account's rates" : "base rates"})`)}
      </div>
      {numbers.warnings.length > 0 && <div className="text-amber">{numbers.warnings.join(" · ")}</div>}
      <div className="text-fg-faint">The stop and the targets are placed on Hyperliquid from the first fill: they keep protecting the position when KERF is closed.</div>
    </div>
  );
}

const NO_CAPTIONS: Record<string, RiskCaptions> = {};

/** What the plan says of the selected box, as the words written on its lines: the loss at the stop and what each target wins. */
export function captionsFor(drawing: Drawing | null, numbers: RiskNumbers | null): Record<string, RiskCaptions> {
  if (!drawing || !numbers) return NO_CAPTIONS;
  return {
    [drawing.id]: {
      stop: numbers.maxLossUsd == null ? "" : `-${fmtUsd(numbers.maxLossUsd)}`,
      targets: numbers.rows.map((row) => (row.rewardUsd == null ? "" : `+${fmtUsd(row.rewardUsd)}`)),
      // the plan's own size and verdict: the label on the chart writes the same size as the panel under it, and its EXECUTE is off when the panel's is
      sizing: { size: numbers.size, notionalUsd: numbers.notionalUsd, lossUsd: numbers.maxLossUsd, winUsd: numbers.rewardUsd },
      blocked: numbers.problem,
    },
  };
}
