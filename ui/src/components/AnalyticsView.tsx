// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ANALYTICS tab: the account's performance from its journal. The equity curve of the net P&L
// with its deepest fall marked, a calendar of UTC days, and the metrics with their definitions.
// Drawn here from the core's answer (`GET /api/analytics`); nothing leaves the page.

import { deskMoment, useDeskZone } from "../deskTime";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ANALYTICS_RANGES,
  analyticsCsvUrl,
  analyticsMoney,
  analyticsUrl,
  cardData,
  cellNet,
  clampMonth,
  curveGeometry,
  dayLines,
  dayScale,
  dayShade,
  dayText,
  drawdownMark,
  drawdownMoney,
  metricRows,
  monthBounds,
  monthGrid,
  monthIndex,
  monthLabel,
  monthTotal,
  nearestPoint,
  openCostsNote,
  rangeTitle,
  shadeColor,
  shiftMonth,
  toneOf,
  WEEKDAYS,
  type CalendarCell,
  type MetricRow,
  type MonthRef,
  type Tone,
} from "../analytics";
import { explainError } from "../errors";
import { cx } from "../format";
import { currentDesk } from "../deskShell";
import { JOURNAL_RANGES, journalCsvUrl, rangeHint, rangeLabel } from "../journal";
import { createCell, createPref } from "../prefs";
import { copyCard } from "../statsCard";
import { get, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { Analytics, AnalyticsMetrics, JournalRange } from "../types";
import { unsavedWords } from "../unsaved";
import { PopButton } from "./PopButton";
import { TcaSection } from "./TcaPanel";
import { EmptyState, Modal } from "./ui";
import { theme } from "../theme/theme";
import { CHART_FAMILY, CHART_PX } from "../typeScale";
import { useThemeVersion } from "../theme/useTheme";

type Layout = "dock" | "full";

const POLL_MS = 10_000;

export const rangePref = createPref<JournalRange>("kerf.analyticsRange", "session", (value): value is JournalRange => (JOURNAL_RANGES as string[]).includes(value));

const TONE_CLASS: Record<Tone, string> = { pos: "text-bid", neg: "text-ask", flat: "text-fg-dim", none: "text-fg" };
/** The same tones for a figure laid on a day's tint: the red is the soft one, which keeps 4.5:1 on a red tint. */
const CELL_TONE_CLASS: Record<Tone, string> = { ...TONE_CLASS, neg: "text-ask-soft" };

/**
 * `GET /api/analytics` for a range: at once, again when the range changes, when the session's fill
 * count moves and every 10 s while the page is visible. An error is reported and the last answer stays.
 */
export function useAnalytics(range: JournalRange): { answer: Analytics | null; error: string } {
  const [answer, setAnswer] = useState<Analytics | null>(null);
  const [error, setError] = useState("");
  const [bump, setBump] = useState(0);
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const seen = useRef(fills);
  useEffect(() => {
    if (seen.current === fills) return;
    seen.current = fills;
    const timer = setTimeout(() => setBump((n) => n + 1), 400);
    return () => clearTimeout(timer);
  }, [fills]);
  useEffect(() => {
    let alive = true;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await get<Analytics>(analyticsUrl(range, currentDesk().dayStartH));
        if (!alive) return;
        setAnswer(next);
        setError("");
      } catch (e) {
        if (alive) setError(`Analytics not loaded: ${explainError(e)}`);
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [range, bump]);
  return { answer, error };
}

/** The size of an element, kept up to date. */
function useBox<T extends HTMLElement>(): [(element: T | null) => void, { w: number; h: number }] {
  const [box, setBox] = useState({ w: 0, h: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const next = new ResizeObserver(() => setBox({ w: element.clientWidth, h: element.clientHeight }));
    next.observe(element);
    observer.current = next;
    setBox({ w: element.clientWidth, h: element.clientHeight });
  }, []);
  return [ref, box];
}

// metrics

function MetricGrid(props: { rows: MetricRow[]; className?: string }) {
  return (
    <div className={cx("grid content-start gap-x-3", props.className)} data-analytics-metrics>
      {props.rows.map((row) => (
        <div key={row.key} className="flex min-w-0 items-baseline justify-between gap-2 border-b border-line/50 py-0 hover:bg-ink-800/60" title={`${row.label}: ${row.hint}`} data-metric={row.key}>
          <span className="min-w-0 truncate text-caption uppercase tracking-wider text-fg-faint">{row.label}</span>
          <span className={cx("num min-w-0 truncate text-right text-read font-semibold", TONE_CLASS[row.tone])}>{row.value}</span>
        </div>
      ))}
    </div>
  );
}

/** The footnote of the metrics: what the net P&L holds that no closed trade does yet (open positions' entry fees and funding). Nothing is drawn when nothing is left over. */
function OpenCostsNote(props: { metrics: AnalyticsMetrics }) {
  const text = openCostsNote(props.metrics);
  if (!text) return null;
  return (
    <div className="mt-1 text-read leading-snug text-fg-faint" title={text} data-analytics-open-costs>
      {text}
    </div>
  );
}

// equity curve

const FRAME = { left: 46, right: 10, top: 10, bottom: 18 };
function EquityCurve(props: { answer: Analytics }) {
  const { answer } = props;
  useThemeVersion();
  const BID = theme.color("bid");
  const ASK = theme.color("ask");
  const [ref, box] = useBox<HTMLDivElement>();
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [hover, setHover] = useState<number | null>(null);
  const ready = box.w >= 60 && box.h >= 50;
  const zone = useDeskZone();
  const geometry = useMemo(() => (ready ? curveGeometry(answer.curve, answer.to_ms, { width: box.w, height: box.h, ...FRAME }) : null), [ready, answer.curve, answer.to_ms, box.w, box.h, zone]);
  const mark = useMemo(() => drawdownMark(answer.curve, answer.metrics), [answer.curve, answer.metrics]);
  const plotRight = box.w - FRAME.right;
  const plotBottom = box.h - FRAME.bottom;
  const last = answer.curve.length > 0 ? answer.curve[answer.curve.length - 1][1] : 0;
  const dd =
    mark && geometry
      ? (() => {
          const at = (t: number) => Math.min(Math.max(geometry.x(t), FRAME.left), plotRight);
          return { x1: at(mark.from_ms), x2: at(mark.to_ms), y1: geometry.y(mark.peak), y2: geometry.y(mark.trough) };
        })()
      : null;
  const point = geometry && hover !== null ? geometry.points[Math.min(hover, geometry.points.length - 1)] : null;
  return (
    <div ref={ref} className="relative h-full min-h-0 w-full" data-analytics-curve>
      {answer.curve.length === 0 ? (
        <EmptyState name="curve" className="min-h-0 py-2" title="No fills or funding in this range" hint="The curve starts with the first fill." />
      ) : geometry ? (
        <>
          <svg
            width={box.w}
            height={box.h}
            className="block"
            role="img"
            aria-label={`Net P&L curve, ${rangeTitle(answer.range)}: ends at ${analyticsMoney(last)}${mark ? `, deepest fall ${drawdownMoney(mark.depth)}` : ""}`}
            onMouseMove={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setHover(nearestPoint(geometry.points, event.clientX - rect.left));
            }}
            onMouseLeave={() => setHover(null)}
          >
            <defs>
              <clipPath id={`${id}a`}>
                <rect x={0} y={0} width={box.w} height={Math.max(0, geometry.zeroY)} />
              </clipPath>
              <clipPath id={`${id}b`}>
                <rect x={0} y={geometry.zeroY} width={box.w} height={Math.max(0, box.h - geometry.zeroY)} />
              </clipPath>
            </defs>
            {geometry.yTicks.map((tick) => (
              <g key={tick.value}>
                <line x1={FRAME.left} x2={plotRight} y1={tick.y} y2={tick.y} stroke={theme.color("line")} strokeWidth={1} />
                <text x={FRAME.left - 6} y={tick.y + 3} textAnchor="end" fontSize={CHART_PX.label} className="fill-fg-faint" fontFamily={CHART_FAMILY}>
                  {tick.label}
                </text>
              </g>
            ))}
            {geometry.xTicks.map((tick, i) => (
              <text key={tick.t} x={tick.x} y={box.h - 4} textAnchor={i === 0 ? "start" : i === geometry.xTicks.length - 1 ? "end" : "middle"} fontSize={CHART_PX.label} className="fill-fg-faint" fontFamily={CHART_FAMILY}>
                {tick.label}
              </text>
            ))}
            <text x={plotRight} y={FRAME.top - 1} textAnchor="end" fontSize={CHART_PX.label} className="fill-fg-faint">
              UTC
            </text>
            {mark && dd && (
              <g data-drawdown-mark>
                <rect x={Math.min(dd.x1, dd.x2)} y={FRAME.top} width={Math.max(2, Math.abs(dd.x2 - dd.x1))} height={Math.max(0, plotBottom - FRAME.top)} fill={ASK} fillOpacity={0.1} />
                <line x1={dd.x1} y1={dd.y1} x2={dd.x2} y2={dd.y2} stroke={ASK} strokeWidth={1} strokeDasharray="3 3" />
                <circle cx={dd.x1} cy={dd.y1} r={2.5} fill={ASK} />
                <circle cx={dd.x2} cy={dd.y2} r={2.5} fill={ASK} />
                <text x={dd.x2 + (dd.x2 > box.w * 0.6 ? -6 : 6)} y={Math.min(plotBottom - 3, dd.y2 + 12)} textAnchor={dd.x2 > box.w * 0.6 ? "end" : "start"} fontSize={CHART_PX.label} fill={ASK} fontFamily={CHART_FAMILY}>
                  max drawdown {drawdownMoney(mark.depth)}
                </text>
              </g>
            )}
            <line x1={FRAME.left} x2={plotRight} y1={geometry.zeroY} y2={geometry.zeroY} stroke={theme.color("ink-600")} strokeWidth={1} strokeDasharray="4 3" />
            <g clipPath={`url(#${id}a)`}>
              <path d={geometry.area} fill={BID} fillOpacity={0.14} />
              <path d={geometry.line} fill="none" stroke={BID} strokeWidth={1.5} strokeLinejoin="round" />
            </g>
            <g clipPath={`url(#${id}b)`}>
              <path d={geometry.area} fill={ASK} fillOpacity={0.14} />
              <path d={geometry.line} fill="none" stroke={ASK} strokeWidth={1.5} strokeLinejoin="round" />
            </g>
            {point && (
              <g pointerEvents="none">
                <line x1={point.x} x2={point.x} y1={FRAME.top} y2={plotBottom} stroke={theme.color("fg-faint")} strokeWidth={1} strokeOpacity={0.5} />
                <circle cx={point.x} cy={point.y} r={3} fill={point.v >= 0 ? BID : ASK} stroke={theme.color("canvas")} strokeWidth={1} />
              </g>
            )}
          </svg>
          {point && (
            <div
              className="pointer-events-none absolute z-10 whitespace-nowrap rounded-ctl border border-ink-600 bg-ink-800 px-1.5 py-0.5 text-read shadow-lg"
              style={{ left: Math.min(Math.max(point.x + 8, 0), box.w - 150), top: Math.max(0, Math.min(point.y - 30, box.h - 34)) }}
            >
              <div className="text-fg-faint">{deskMoment(point.t)}</div>
              <div className={cx("num font-semibold", TONE_CLASS[toneOf(point.v)])}>net {analyticsMoney(point.v)}</div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

// calendar

function PnlCalendar(props: { answer: Analytics; layout: Layout }) {
  useThemeVersion();
  const { answer, layout } = props;
  const full = layout === "full";
  const bounds = useMemo(() => monthBounds(answer), [answer]);
  const [picked, setPicked] = useState<MonthRef | null>(null);
  useEffect(() => setPicked(null), [answer.range]);
  const month = clampMonth(picked ?? bounds.last, bounds);
  const grid = useMemo(() => monthGrid(month, answer.days), [month, answer.days]);
  const scale = useMemo(() => dayScale(answer.days), [answer.days]);
  const total = useMemo(() => monthTotal(month, answer.days), [month, answer.days]);
  const [tip, setTip] = useState<{ cell: CalendarCell; rect: DOMRect } | null>(null);
  const canPrev = monthIndex(month) > monthIndex(bounds.first);
  const canNext = monthIndex(month) < monthIndex(bounds.last);
  const step = (delta: number) => {
    setPicked(shiftMonth(month, delta));
    setTip(null);
  };
  const arrow = "target-sm flex w-6 shrink-0 items-center justify-center rounded-ctl text-fg-dim hover:bg-ink-800 hover:text-fg disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent";
  const lines = tip?.cell.data ? dayLines(tip.cell.data) : null;
  return (
    <div className={cx("flex min-w-0 flex-col", full ? "gap-1" : "gap-px")} data-analytics-calendar>
      <div className="flex items-center gap-1">
        <button type="button" className={arrow} disabled={!canPrev} onClick={() => step(-1)} aria-label="Previous month" title="Previous month">
          ‹
        </button>
        <span className="min-w-0 flex-1 truncate text-center text-caption font-semibold uppercase tracking-wider text-fg" title={`${monthLabel(month)} (UTC days)`} data-calendar-month>
          {monthLabel(month)}
        </span>
        <span className={cx("num shrink-0 text-read font-semibold", TONE_CLASS[toneOf(total.active === 0 ? null : total.net)])} title="The net P&L of this month's active days (UTC)" data-calendar-total>
          {total.active === 0 ? "none yet" : analyticsMoney(total.net)}
        </span>
        <button type="button" className={arrow} disabled={!canNext} onClick={() => step(1)} aria-label="Next month" title="Next month">
          ›
        </button>
      </div>
      <div className={cx("grid grid-cols-7 text-center text-caption uppercase leading-[11px] text-fg-faint", full ? "gap-0.5" : "gap-px")}>
        {WEEKDAYS.map((weekday) => (
          <span key={weekday}>{full ? weekday : weekday.slice(0, 2)}</span>
        ))}
      </div>
      <div className={cx("grid grid-cols-7", full ? "gap-0.5" : "gap-px")} role="group" aria-label={`P&L calendar, ${monthLabel(month)}, UTC days`}>
        {grid.flat().map((cell) => {
          const data = cell.data;
          // Three steps of ink, each holding 4.5:1 on what it sits on, and never a faded cell (a number at 40% opacity was 1.9:1): this month's day with fills is the
          // strong white, this month's day with none the dim grey on its tile, a neighbouring month's day the faintest grey (no tile when it has no fills; with fills a weaker
          // tint, and its figures the dim grey instead of white and colour).
          const here = cell.inMonth;
          const shade = data ? dayShade(data.net_usd, scale, here) : null;
          const numberInk = data ? (here ? "text-fg-strong" : "text-fg-dim") : here ? "text-fg-dim" : "text-fg-faint";
          return (
            <div
              key={cell.date}
              tabIndex={data ? 0 : -1}
              data-day={cell.date}
              data-in-month={cell.inMonth ? "1" : "0"}
              data-net={data ? String(data.net_usd) : undefined}
              aria-label={data ? dayText(data) : `${cell.date} UTC: no fills`}
              className={cx("relative flex min-w-0 flex-col justify-between overflow-hidden rounded-[3px] focus-visible:-outline-offset-2", full ? "h-11 px-1 py-0.5" : "h-[13px] items-center justify-center", !data && here && "bg-ink-900")}
              style={shade ? { backgroundColor: shadeColor(shade.tone, shade.alpha) } : undefined}
              onMouseEnter={(event) => setTip({ cell, rect: event.currentTarget.getBoundingClientRect() })}
              onMouseLeave={() => setTip(null)}
              onFocus={(event) => setTip({ cell, rect: event.currentTarget.getBoundingClientRect() })}
              onBlur={() => setTip(null)}
            >
              <span className={cx("num text-read leading-none", numberInk)}>
                {cell.day}
              </span>
              {full && data && (
                <span className={cx("num self-end text-read leading-none", here ? cx("font-semibold", CELL_TONE_CLASS[shade!.tone]) : "text-fg-dim")}>
                  {cellNet(data.net_usd)}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {full && (
        <div className="truncate text-read text-fg-faint" title="UTC days of this month with a fill or a funding payment">
          {total.active === 0 ? "no active days this month" : `${total.active} active day${total.active === 1 ? "" : "s"} this month`}
        </div>
      )}
      {tip && (
        <div
          data-overlay
          role="tooltip"
          data-day-tip={tip.cell.date}
          className="pointer-events-none fixed z-[60] min-w-[168px] rounded-ctl border border-ink-600 bg-ink-800 px-2 py-1.5 text-read shadow-2xl"
          style={{ left: Math.max(8, Math.min(tip.rect.left + tip.rect.width / 2 - 84, window.innerWidth - 184)), top: tip.rect.top > 150 ? tip.rect.top - 6 : tip.rect.bottom + 6, transform: tip.rect.top > 150 ? "translateY(-100%)" : undefined }}
        >
          <div className="mb-0.5 font-semibold text-fg-strong">{tip.cell.date} UTC</div>
          {lines ? (
            lines.map((line) => (
              <div key={line.label} className="flex items-baseline justify-between gap-3">
                <span className="text-fg-dim">{line.label}</span>
                <span className={cx("num", TONE_CLASS[line.tone])}>{line.value}</span>
              </div>
            ))
          ) : (
            <div className="text-fg-faint">No fills or funding</div>
          )}
        </div>
      )}
    </div>
  );
}

// toolbar

export function RangeSwitch(props: { range: JournalRange; onChange: (range: JournalRange) => void }) {
  return (
    <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Analytics range">
      {ANALYTICS_RANGES.map((value) => (
        <button key={value} type="button" aria-pressed={props.range === value} className={cx("seg px-1.5", props.range === value && "seg-on")} onClick={() => props.onChange(value)} title={rangeHint(value)}>
          {rangeLabel(value)}
        </button>
      ))}
    </span>
  );
}

function Toolbar(props: { answer: Analytics | null; range: JournalRange; canPop?: boolean; onExpand?: () => void; onClose?: () => void }) {
  const { answer, range } = props;
  const empty = !answer || answer.metrics.fills + answer.days.length === 0;
  const copy = async () => {
    if (!answer) return;
    try {
      const how = await copyCard(cardData(answer, Date.now()));
      if (how === "hand") return;
      toast(how === "image" ? "Stats card copied as an image" : "Stats card copied as text: this browser takes no image from a page", how === "image" ? "ok" : "warn");
    } catch (e) {
      toastError("Stats card not copied", e);
    }
  };
  // the sandbox says it is one, once, in the bar's chip: here PAPER marks simulated fills on a desk that is not the sandbox
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const simulated = answer ? answer.mode !== "live" && !sandbox : false;
  const unsaved = unsavedWords(answer?.dropped_writes);
  return (
    // a narrow panel gives the buttons a second line: on one line Fills CSV and Expand were past its edge at 630 px, where nothing can press them
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1" data-analytics-toolbar>
      <RangeSwitch range={range} onChange={(next) => rangePref.set(next)} />
      {answer && (
        <span className="num min-w-0 max-w-[14rem] truncate text-read text-fg-faint" title={`The journal of this network, mode and account. Days are UTC.${answer.skipped_lines > 0 ? ` ${answer.skipped_lines} unreadable journal line${answer.skipped_lines === 1 ? "" : "s"} skipped.` : ""}`}>
          {answer.network} · {answer.mode}
          {answer.skipped_lines > 0 && <span className="text-amber"> · {answer.skipped_lines} unreadable</span>}
          {unsaved && <span className="text-amber" title={unsaved.title} data-unsaved> · {unsaved.text}</span>}
        </span>
      )}
      {simulated && (
        <span className="chip shrink-0 whitespace-nowrap border-amber/60 py-0 text-amber" title="Paper mode: the fills are simulated on real market data. These numbers are not exchange results." data-simulated>
          Paper · simulated
        </span>
      )}
      <span className="flex-1" />
      <button type="button" className="btn btn-sm shrink-0 px-2 text-read" disabled={!answer} onClick={() => void copy()} title="Copy a stats card (range, net P&L, win rate, profit factor, max drawdown, fills, volume, network and mode) as an image. It is made on this page and nothing is uploaded.">
        Copy card
      </button>
      <a className={cx("btn btn-sm shrink-0 px-2 text-read", empty && "pointer-events-none opacity-40")} href={analyticsCsvUrl(range, currentDesk().dayStartH)} download aria-disabled={empty} title={`Save the calendar of this range (${rangeHint(range)}) as a .csv file, one row per UTC day.`}>
        Days CSV
      </a>
      <a className={cx("btn btn-sm shrink-0 px-2 text-read", empty && "pointer-events-none opacity-40")} href={journalCsvUrl(range, currentDesk().dayStartH)} download aria-disabled={empty} title={`Save the fills of this range (${rangeHint(range)}) as a .csv file.`}>
        Fills CSV
      </a>
      {props.canPop && <PopButton request={{ panel: "analytics" }} className="btn-sm shrink-0 px-2" title="Pop out the analytics in a window of its own" />}
      {props.onExpand && (
        <button type="button" className="btn btn-sm shrink-0 px-2 text-read" onClick={props.onExpand} title="Open the analytics in a larger window.">
          Expand
        </button>
      )}
      {props.onClose && (
        <button type="button" className="btn btn-sm btn-ghost shrink-0 px-2 text-read" onClick={props.onClose} aria-label="Close" title="Close (Esc)">
          Close
        </button>
      )}
    </div>
  );
}

// the view

export function AnalyticsView(props: { layout: Layout; /** the toolbar offers a pop-out window */ canPop?: boolean; onExpand?: () => void; onClose?: () => void }) {
  const { layout } = props;
  const range = rangePref.use();
  const { answer, error } = useAnalytics(range);
  const outdated = answer != null && answer.range !== range;
  const rows = useMemo(() => (answer ? metricRows(answer.metrics) : []), [answer]);
  const full = layout === "full";
  const body = !answer ? (
    <div className="min-h-[88px] flex-1">
      <EmptyState name="analytics" title={error ? "No analytics yet" : "Loading analytics"} hint={error ? "KERF has not answered yet. It is asked again every few seconds." : "Reading the journal of this range."} />
    </div>
  ) : full ? (
    <div className={cx("flex flex-col gap-3 p-3", outdated && "opacity-50")}>
      <div className="h-[230px] rounded-ctl inset">
        <EquityCurve answer={answer} />
      </div>
      <div className="flex items-start gap-5">
        <div className="w-[330px] shrink-0">
          <PnlCalendar answer={answer} layout="full" />
        </div>
        <div className="min-w-0 flex-1">
          <MetricGrid rows={rows} className="grid-cols-2" />
          <OpenCostsNote metrics={answer.metrics} />
        </div>
      </div>
    </div>
  ) : (
    <div className={cx("flex min-h-[132px] shrink-0 divide-x divide-line", outdated && "opacity-50")}>
      <div className="w-[364px] shrink-0 px-3 py-1 min-[1500px]:w-[560px]">
        <MetricGrid rows={rows} className="grid-cols-2 min-[1500px]:grid-cols-3" />
        <OpenCostsNote metrics={answer.metrics} />
      </div>
      <div className="min-w-[200px] flex-1 px-1 py-1">
        <EquityCurve answer={answer} />
      </div>
      <div className="w-[250px] shrink-0 px-2 py-1">
        <PnlCalendar answer={answer} layout="dock" />
      </div>
    </div>
  );
  return (
    <div className={cx("flex min-h-0 flex-col", !full && "h-full")} data-analytics-view={layout}>
      <Toolbar answer={answer} range={range} canPop={props.canPop} onExpand={props.onExpand} onClose={props.onClose} />
      {error && (
        <div className="shrink-0 truncate border-b border-ask/40 bg-ask/10 px-3 py-1 text-read text-ask" title={error} role="alert">
          {error}
        </div>
      )}
      {full ? (
        <>
          <TcaSection layout="full" range={range} />
          {body}
        </>
      ) : (
        // the audit opens above the figures: they keep a height of their own and the tab scrolls, rather than shrinking to nothing
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-analytics-dock-body>
          <TcaSection layout="dock" range={range} />
          {body}
        </div>
      )}
    </div>
  );
}

/** The larger window of the analytics: open or not; the command palette opens it from outside. */
const expanded = createCell<boolean>(false);

export function expandAnalytics() {
  expanded.set(true);
}

/** The bottom panel's tab: the compact view, and the same numbers in a larger window. */
export function AnalyticsTab(props: { canPop?: boolean }) {
  const open = expanded.use();
  return (
    <>
      <AnalyticsView layout="dock" canPop={props.canPop ?? true} onExpand={() => expanded.set(true)} />
      {open && <AnalyticsDialog onClose={() => expanded.set(false)} />}
    </>
  );
}

function AnalyticsDialog(props: { onClose: () => void }) {
  return (
    <Modal title="Analytics" width={1000} onClose={props.onClose} bodyClassName="p-0">
      <AnalyticsView layout="full" canPop />
    </Modal>
  );
}
