// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// REVIEW, Results (its id stays `analytics`; look-131/simple/simple-results): four figures of the range, the running total with a bar for every day, the
// month's calendar, the result by tool, and the rest of the figures folded. The figures are the core's answers (`GET /api/analytics`,
// `GET /api/journal`); nothing is worked out here that the core did not give, and a figure the desk does not have is left out.

import { unsavedWords } from "../../unsaved";
import { deskMoment, useDeskZone } from "../../deskTime";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ANALYTICS_RANGES,
  analyticsCsvUrl,
  analyticsMoney,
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
  drawdownPct,
  BY_TOOL_NOTE,
  engineRows,
  holdText,
  type EngineRow,
  monthBounds,
  monthGrid,
  monthIndex,
  monthLabel,
  monthTotal,
  nearestPoint,
  openCostsNote,
  plainMoney,
  shadeColor,
  shiftMonth,
  shortDate,
  toneOf,
  utcDate,
  WEEKDAYS,
  type CalendarCell,
  type MonthRef,
  type Tone,
} from "../../analytics";
import { currentDesk } from "../../deskShell";
import { usableEquity } from "../../unifiedAccount";
import { cx, fmtFixed } from "../../format";
import {
  journalCsvUrl,
  journalUrl,
  rangeHint,
  rangeLabel,
} from "../../journal";
import { copyCard } from "../../statsCard";
import { get, useStore } from "../../store";
import { theme } from "../../theme/theme";
import { useThemeVersion } from "../../theme/useTheme";
import { toast, toastError } from "../../toast";
import { CHART_FAMILY, CHART_PX } from "../../typeScale";
import type {
  Analytics,
  AnalyticsMetrics,
  Journal,
  JournalRange,
} from "../../types";
import { useAnalytics } from "../AnalyticsView";
import {
  DataTable,
  inkClass,
  type Column,
  type Ink,
} from "../kit";
import { volumeText } from "../../costView";
import { Fold } from "../page/fold";
import { MenuButton } from "../page/MenuButton";
import { Empty, Figures, Notice, PagePanel, State, type Figure } from "../page/parts";
import { RANGE_WORDS, reviewRangePref } from "./range";
import { ReviewControls, ReviewFrame, Seg } from "./parts";

const DAY_MS = 86_400_000;
const JOURNAL_POLL_MS = 10_000;

/** What a tone of a figure is as an ink: a gain, a loss, or neither. */
const INK_OF: Record<Tone, Ink> = {
  pos: "lime",
  neg: "red",
  flat: "fg",
  none: "fg",
};
const inkOf = (value: number | null | undefined): Ink => INK_OF[toneOf(value)];

/** "this session", "30 days": how the chart's title says the range. */
// the journal of the range, by market

function useJournal(range: JournalRange): {
  journal: Journal | null;
  outdated: boolean;
} {
  const [answer, setAnswer] = useState<{
    range: JournalRange;
    journal: Journal;
  } | null>(null);
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  useEffect(() => {
    let alive = true;
    const load = () =>
      get<Journal>(journalUrl(range, currentDesk().dayStartH))
        .then((journal) => alive && setAnswer({ range, journal }))
        .catch(() => undefined);
    void load();
    const timer = setInterval(
      () => !document.hidden && void load(),
      JOURNAL_POLL_MS,
    );
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [range, fills]);
  return {
    journal: answer?.journal ?? null,
    outdated: answer != null && answer.range !== range,
  };
}

/** The size of an element, kept up to date. */
function useBox<T extends HTMLElement>(): [
  (element: T | null) => void,
  { w: number; h: number },
] {
  const [box, setBox] = useState({ w: 0, h: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const next = new ResizeObserver(() =>
      setBox({ w: element.clientWidth, h: element.clientHeight }),
    );
    next.observe(element);
    observer.current = next;
    setBox({ w: element.clientWidth, h: element.clientHeight });
  }, []);
  return [ref, box];
}

// the controls in the bar of the pages

function Controls(props: { answer: Analytics | null; range: JournalRange }) {
  const { answer, range } = props;
  const empty = !answer || answer.metrics.fills + answer.days.length === 0;
  const copy = async () => {
    if (!answer) return;
    try {
      const how = await copyCard(cardData(answer, Date.now()));
      if (how === "hand") return;
      toast(
        how === "image"
          ? "Stats card copied as an image"
          : "Stats card copied as text: this browser takes no image from a page",
        how === "image" ? "ok" : "warn",
      );
    } catch (e) {
      toastError("Stats card not copied", e);
    }
  };
  const start = currentDesk().dayStartH;
  return (
    <ReviewControls>
      <span className="flex items-center gap-2" data-analytics-toolbar>
        <Seg
          label="Results range"
          value={range}
          onChange={(next) => reviewRangePref.set(next)}
          options={ANALYTICS_RANGES.map((value) => ({
            value,
            label: rangeLabel(value),
            title: rangeHint(value),
          }))}
        />
        <button
          type="button"
          className="btn"
          disabled={!answer}
          data-analytics-share
          onClick={() => void copy()}
          title="Copy a stats card (range, net P&L, win rate, profit factor, max drawdown, fills, volume, network and mode) as an image. It is made on this page and nothing is uploaded."
        >
          Share
        </button>
        <MenuButton
          label="Export"
          title="Save this range as a file on this computer"
          data={{ "data-analytics-export": "" }}
          items={[
            {
              id: "days",
              name: "Days CSV",
              hint: empty ? "No fills in this range yet" : "One row for each UTC day",
              title: `Save the calendar of this range (${rangeHint(range)}) as a .csv file, one row per UTC day.`,
              href: analyticsCsvUrl(range, start),
              disabled: empty,
            },
            {
              id: "fills",
              name: "Fills CSV",
              hint: empty ? "No fills in this range yet" : "One row for each fill",
              title: `Save the fills of this range (${rangeHint(range)}) as a .csv file.`,
              href: journalCsvUrl(range, start),
              disabled: empty,
            },
          ]}
        />
      </span>
    </ReviewControls>
  );
}

// the four figures

function Tiles(props: { answer: Analytics }) {
  const m: AnalyticsMetrics = props.answer.metrics;
  const equity = useStore((s) => usableEquity(s.state?.session.account_value));
  const ddPct = drawdownPct(m, props.answer.curve, equity);
  const closed = m.wins + m.losses;
  const lost = m.net_usd < -0.004;
  const fallen = m.max_drawdown_usd > 0 && m.max_drawdown_from_ms != null && m.max_drawdown_to_ms != null;
  const items: Figure[] = [
    {
      id: "net",
      label: lost ? "You lost, after all fees" : "You made, after all fees",
      value: lost ? plainMoney(Math.abs(m.net_usd)) : analyticsMoney(m.net_usd),
      ink: inkOf(m.net_usd),
      note: `${RANGE_WORDS[props.answer.range]} · ${volumeText(m.volume_usd, false)} traded`,
      title: `Realized P&L less fees plus funding: ${analyticsMoney(m.net_usd)}. Realized ${analyticsMoney(m.realized_usd)}, fees ${plainMoney(m.fees_usd)}, funding ${analyticsMoney(m.funding_usd)}. The unrealized P&L of what is still open is not included.`,
    },
    {
      id: "win_rate",
      label: "Won",
      value: m.win_rate_pct == null ? "none yet" : `${fmtFixed(m.win_rate_pct, 0)}%`,
      ink: m.win_rate_pct == null ? "dim" : undefined,
      note: closed > 0
        ? `${m.wins} of ${closed} trade${closed === 1 ? "" : "s"}`
        : "no closed trade yet",
      title: "The win rate: closed trades won over closed trades. A closed trade wins when its net beats zero: its realized P&L, less its own fee, less the entry fees of the lots it closed and the funding they accrued.",
    },
    {
      id: "expectancy",
      label: "Average trade",
      value: m.expectancy_usd == null ? "none yet" : analyticsMoney(m.expectancy_usd),
      ink: m.expectancy_usd == null ? "dim" : inkOf(m.expectancy_usd),
      note: [
        m.avg_win_usd == null ? null : `wins ${plainMoney(m.avg_win_usd)}`,
        m.avg_loss_usd == null ? null : `losses ${analyticsMoney(m.avg_loss_usd)}`,
      ].filter(Boolean).join(" · ") || "no closed trade yet",
      title: "The expectancy: the nets of all closed trades added up over their count, and the average of the winning and of the losing ones.",
    },
    {
      id: "drawdown",
      label: "Deepest drop",
      value: drawdownMoney(m.max_drawdown_usd),
      ink: m.max_drawdown_usd > 0 ? "red" : "fg",
      note: fallen
        ? `${ddPct != null && ddPct >= 0.05 ? `${fmtFixed(ddPct, 1)}% ` : ""}from the top, ${shortDate(utcDate(m.max_drawdown_to_ms as number))}`
        : "the total never fell",
      title: `The max drawdown: the deepest fall of the running total from a peak.${fallen ? `\nfrom ${deskMoment(m.max_drawdown_from_ms as number)} to ${deskMoment(m.max_drawdown_to_ms as number)}` : ""}`,
    },
  ];
  return (
    <Figures
      label="The figures of the range"
      items={items}
      data={{ "data-analytics-metrics": "" }}
    />
  );
}

// the curve and a bar for every day

const LINE_H = 204;
const BARS_TOP = 214;
const BARS_H = 66;
const CHART_H = BARS_TOP + BARS_H;
const AXIS_W = 52;

function PnlChart(props: { answer: Analytics }) {
  const { answer } = props;
  useThemeVersion();
  const BID = theme.color("bid");
  const ASK = theme.color("ask");
  const [ref, box] = useBox<HTMLDivElement>();
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [hover, setHover] = useState<number | null>(null);
  const ready = box.w >= 120;
  const zone = useDeskZone();
  const geometry = useMemo(
    () =>
      ready
        ? curveGeometry(answer.curve, answer.to_ms, {
          width: box.w,
          height: LINE_H,
          left: 0,
          right: AXIS_W,
          top: 8,
          bottom: 4,
        })
        : null,
    // the labels of the axis are times of the desk's clock
    [ready, answer.curve, answer.to_ms, box.w, zone],
  );
  const mark = useMemo(
    () => drawdownMark(answer.curve, answer.metrics),
    [answer.curve, answer.metrics],
  );
  const plotRight = box.w - AXIS_W;
  const last =
    answer.curve.length > 0 ? answer.curve[answer.curve.length - 1][1] : 0;
  const point =
    geometry && hover !== null
      ? geometry.points[Math.min(hover, geometry.points.length - 1)]
      : null;
  const largest = answer.days.reduce(
    (top, day) => Math.max(top, Math.abs(day.net_usd)),
    0,
  );
  const half = BARS_H / 2 - 4;
  const baseline = BARS_TOP + BARS_H / 2;
  const spanDays = geometry
    ? Math.max(1, (geometry.t1 - geometry.t0) / DAY_MS)
    : 1;
  const barW = geometry
    ? Math.min(26, Math.max(2, (plotRight - 0) / spanDays - 3))
    : 0;
  const dd =
    mark && geometry
      ? (() => {
        const at = (t: number) =>
          Math.min(Math.max(geometry.x(t), 0), plotRight);
        return {
          x1: at(mark.from_ms),
          x2: at(mark.to_ms),
          y1: geometry.y(mark.peak),
          y2: geometry.y(mark.trough),
        };
      })()
      : null;
  return (
    <div className="min-w-0">
      <div
        ref={ref}
        className="relative w-full"
        style={{ height: CHART_H }}
        data-analytics-curve
      >
        {answer.curve.length === 0 ? (
          <Empty title="No fills or funding in this range" data="curve">
            The curve starts with the first fill.
          </Empty>
        ) : geometry ? (
          <>
            <svg
              width={box.w}
              height={CHART_H}
              className="block"
              role="img"
              aria-label={`Net P&L curve: ends at ${analyticsMoney(last)}${mark ? `, deepest fall ${drawdownMoney(mark.depth)}` : ""}`}
              onMouseMove={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setHover(
                  nearestPoint(geometry.points, event.clientX - rect.left),
                );
              }}
              onMouseLeave={() => setHover(null)}
            >
              <defs>
                <linearGradient id={`${id}g`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor={BID} stopOpacity={0.22} />
                  <stop offset="1" stopColor={BID} stopOpacity={0.02} />
                </linearGradient>
                <clipPath id={`${id}a`}>
                  <rect
                    x={0}
                    y={0}
                    width={box.w}
                    height={Math.max(0, geometry.zeroY)}
                  />
                </clipPath>
                <clipPath id={`${id}b`}>
                  <rect
                    x={0}
                    y={geometry.zeroY}
                    width={box.w}
                    height={Math.max(0, LINE_H - geometry.zeroY)}
                  />
                </clipPath>
              </defs>
              {geometry.yTicks.map((tick) => (
                <g key={tick.value}>
                  <line
                    x1={0}
                    x2={plotRight}
                    y1={tick.y}
                    y2={tick.y}
                    stroke={theme.color(
                      tick.value === 0 ? "line-strong" : "line",
                    )}
                    strokeWidth={1}
                  />
                  <text
                    x={box.w}
                    y={tick.y - 5}
                    textAnchor="end"
                    fontSize={CHART_PX.label}
                    className="fill-fg-faint"
                    fontFamily={CHART_FAMILY}
                  >
                    {tick.label}
                  </text>
                </g>
              ))}
              {mark && dd && (
                <g data-drawdown-mark>
                  <rect
                    x={Math.min(dd.x1, dd.x2)}
                    y={8}
                    width={Math.max(2, Math.abs(dd.x2 - dd.x1))}
                    height={Math.max(0, LINE_H - 12)}
                    fill={ASK}
                    fillOpacity={0.08}
                  />
                  <line
                    x1={dd.x1}
                    y1={dd.y1}
                    x2={dd.x2}
                    y2={dd.y2}
                    stroke={ASK}
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  <circle cx={dd.x1} cy={dd.y1} r={2.5} fill={ASK} />
                  <circle cx={dd.x2} cy={dd.y2} r={2.5} fill={ASK} />
                </g>
              )}
              <g clipPath={`url(#${id}a)`}>
                <path d={geometry.area} fill={`url(#${id}g)`} />
                <path
                  d={geometry.line}
                  fill="none"
                  stroke={BID}
                  strokeWidth={1.6}
                  strokeLinejoin="round"
                />
              </g>
              <g clipPath={`url(#${id}b)`}>
                <path d={geometry.area} fill={ASK} fillOpacity={0.14} />
                <path
                  d={geometry.line}
                  fill="none"
                  stroke={ASK}
                  strokeWidth={1.6}
                  strokeLinejoin="round"
                />
              </g>
              {!point && geometry.points.length > 0 && (
                <circle
                  cx={geometry.points[geometry.points.length - 1].x}
                  cy={geometry.points[geometry.points.length - 1].y}
                  r={4.5}
                  fill={last >= 0 ? BID : ASK}
                  style={{
                    filter: `drop-shadow(0 0 5px ${last >= 0 ? BID : ASK})`,
                  }}
                />
              )}
              {point && (
                <g pointerEvents="none">
                  <line
                    x1={point.x}
                    x2={point.x}
                    y1={8}
                    y2={LINE_H - 4}
                    stroke={theme.color("fg-faint")}
                    strokeWidth={1}
                    strokeOpacity={0.5}
                  />
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={3.5}
                    fill={point.v >= 0 ? BID : ASK}
                    stroke={theme.color("canvas")}
                    strokeWidth={1}
                  />
                </g>
              )}
              <line
                x1={0}
                x2={plotRight}
                y1={baseline}
                y2={baseline}
                stroke={theme.color("line")}
                strokeWidth={1}
              />
              {answer.days.map((day) => {
                const x = geometry.x(
                  Math.min(
                    Math.max(day.start_ms + DAY_MS / 2, geometry.t0),
                    geometry.t1,
                  ),
                );
                const h =
                  largest > 0
                    ? Math.max(2, (Math.abs(day.net_usd) / largest) * half)
                    : 2;
                const gain = day.net_usd >= 0;
                return (
                  <rect
                    key={day.date}
                    x={x - barW / 2}
                    y={gain ? baseline - h : baseline}
                    width={barW}
                    height={h}
                    rx={2}
                    className={cx(
                      day.net_usd === 0
                        ? "fill-ink-600"
                        : gain
                          ? "fill-bid/60"
                          : "fill-ask/60",
                    )}
                    data-chart-day={day.date}
                  >
                    <title>{dayText(day)}</title>
                  </rect>
                );
              })}
            </svg>
            {point && (
              <div
                className="pointer-events-none absolute z-10 whitespace-nowrap rounded-ctl border border-line-strong bg-elevated px-1.5 py-0.5 text-read shadow-lg"
                style={{
                  left: Math.min(Math.max(point.x + 8, 0), box.w - 150),
                  top: Math.max(0, Math.min(point.y - 30, LINE_H - 34)),
                }}
              >
                <div className="text-fg-faint">{deskMoment(point.t)}</div>
                <div
                  className={cx(
                    "mono font-semibold",
                    point.v > 0
                      ? "text-bid"
                      : point.v < 0
                        ? "text-ask"
                        : "text-fg-dim",
                  )}
                >
                  net {analyticsMoney(point.v)}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
      {geometry && answer.curve.length > 0 && (
        <div
          className="mono mt-1.5 flex justify-between text-read text-fg-faint"
          style={{ paddingRight: AXIS_W }}
        >
          {geometry.xTicks.map((tick) => (
            <span key={tick.t}>{tick.label}</span>
          ))}
        </div>
      )}
    </div>
  );
}

// the calendar

function Calendar(props: { answer: Analytics }) {
  useThemeVersion();
  const { answer } = props;
  const bounds = useMemo(() => monthBounds(answer), [answer]);
  const [picked, setPicked] = useState<MonthRef | null>(null);
  useEffect(() => setPicked(null), [answer.range]);
  const month = clampMonth(picked ?? bounds.last, bounds);
  // the weeks of the month only: a last week that is all the next month's days is not drawn
  const grid = useMemo(
    () =>
      monthGrid(month, answer.days).filter((week) =>
        week.some((cell) => cell.inMonth),
      ),
    [month, answer.days],
  );
  const scale = useMemo(() => dayScale(answer.days), [answer.days]);
  const total = useMemo(
    () => monthTotal(month, answer.days),
    [month, answer.days],
  );
  const [tip, setTip] = useState<{ cell: CalendarCell; rect: DOMRect } | null>(
    null,
  );
  const canPrev = monthIndex(month) > monthIndex(bounds.first);
  const canNext = monthIndex(month) < monthIndex(bounds.last);
  const step = (delta: number) => {
    setPicked(shiftMonth(month, delta));
    setTip(null);
  };
  const m = answer.metrics;
  const arrow = "btn btn-sm btn-icon shrink-0";
  const lines = tip?.cell.data ? dayLines(tip.cell.data) : null;
  const today = utcDate(answer.to_ms);
  const steps = canPrev || canNext;
  return (
    <PagePanel
      title={monthLabel(month)}
      data={{ "data-analytics-calendar": monthLabel(month) }}
      tools={steps &&
        <span className="flex items-center gap-1">
          <button
            type="button"
            className={arrow}
            disabled={!canPrev}
            onClick={() => step(-1)}
            aria-label="Previous month"
            title="Previous month"
          >
            ‹
          </button>
          <button
            type="button"
            className={arrow}
            disabled={!canNext}
            onClick={() => step(1)}
            aria-label="Next month"
            title="Next month"
          >
            ›
          </button>
        </span>
      }
      right={
        <span
          className={cx(
            "mono shrink-0 text-value font-semibold",
            inkClass(total.active === 0 ? "fg" : INK_OF[toneOf(total.net)]),
          )}
          title="The net P&L of this month's active days (UTC)"
          data-calendar-total
        >
          {total.active === 0 ? "none yet" : analyticsMoney(total.net)}
        </span>
      }
    >
      <div className="bv-cap mb-1.5 grid grid-cols-7 gap-[5px] text-center">
        {WEEKDAYS.map((weekday) => (
          <span key={weekday}>
            {weekday}
          </span>
        ))}
      </div>
      <div
        className="grid grid-cols-7 gap-[5px]"
        role="group"
        aria-label={`P&L calendar, ${monthLabel(month)}, UTC days`}
      >
        {grid.flat().map((cell) => {
          const data = cell.data;
          const here = cell.inMonth;
          const shade = data ? dayShade(data.net_usd, scale, here) : null;
          const edge = here && cell.date === today;
          return (
            <div
              key={cell.date}
              tabIndex={data ? 0 : -1}
              data-day={cell.date}
              data-in-month={here ? "1" : "0"}
              data-net={data ? String(data.net_usd) : undefined}
              aria-label={data ? dayText(data) : `${cell.date} UTC: no fills`}
              className={cx(
                "flex h-[46px] min-w-0 flex-col justify-between overflow-hidden rounded-lg border px-[7px] py-[5px]",
                edge ? "border-lime" : "border-transparent",
                !data && here && "bg-elevated",
              )}
              style={
                shade
                  ? { backgroundColor: shadeColor(shade.tone, shade.alpha) }
                  : undefined
              }
              onMouseEnter={(event) =>
                setTip({
                  cell,
                  rect: event.currentTarget.getBoundingClientRect(),
                })
              }
              onMouseLeave={() => setTip(null)}
              onFocus={(event) =>
                setTip({
                  cell,
                  rect: event.currentTarget.getBoundingClientRect(),
                })
              }
              onBlur={() => setTip(null)}
            >
              <span
                className={cx(
                  "mono text-read leading-none",
                  data
                    ? here
                      ? "text-fg-strong"
                      : "text-fg-dim"
                    : here
                      ? "text-fg-dim"
                      : "text-fg-faint",
                )}
              >
                {cell.day}
              </span>
              {data && (
                <span
                  className={cx(
                    // (the figure has more of the cell than the date: at text 15 "-0.18" lost its minus at the border)
                    "mono -mx-1 self-end whitespace-nowrap text-read leading-none",
                    here
                      ? shade!.tone === "pos"
                        ? "text-bid"
                        : shade!.tone === "neg"
                          ? "text-ask-soft"
                          : "text-fg-dim"
                      : "text-fg-dim",
                  )}
                >
                  {cellNet(data.net_usd)}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <div className="mono mt-3 flex justify-between gap-2 text-read text-fg-faint">
        <span title="UTC days of the range with a fill or a funding payment">
          {m.active_days > 0
            ? `winning days ${m.winning_days} of ${m.active_days}`
            : "no active days"}
        </span>
        {m.best_day && (
          <span
            title={`The UTC day with the highest net P&L: ${m.best_day.date}`}
          >
            best {shortDate(m.best_day.date)}{" "}
            {analyticsMoney(m.best_day.net_usd)}
          </span>
        )}
      </div>
      {tip && (
        <div
          data-overlay
          role="tooltip"
          data-day-tip={tip.cell.date}
          className="pointer-events-none fixed z-[60] min-w-[168px] rounded-ctl border border-line-strong bg-elevated px-2 py-1.5 text-read shadow-2xl"
          style={{
            left: Math.max(
              8,
              Math.min(
                tip.rect.left + tip.rect.width / 2 - 84,
                window.innerWidth - 184,
              ),
            ),
            top: tip.rect.top > 150 ? tip.rect.top - 6 : tip.rect.bottom + 6,
            transform: tip.rect.top > 150 ? "translateY(-100%)" : undefined,
          }}
        >
          <div className="mb-0.5 font-semibold text-fg-strong">
            {tip.cell.date} UTC
          </div>
          {lines ? (
            lines.map((line) => (
              <div
                key={line.label}
                className="flex items-baseline justify-between gap-3"
              >
                <span className="text-fg-dim">{line.label}</span>
                <span
                  className={cx(
                    "mono",
                    line.tone === "none"
                      ? "text-fg"
                      : inkClass(INK_OF[line.tone]),
                  )}
                >
                  {line.value}
                </span>
              </div>
            ))
          ) : (
            <div className="text-fg-faint">No fills or funding</div>
          )}
        </div>
      )}
    </PagePanel>
  );
}

// by tool

function ByTool(props: { answer: Analytics }) {
  const rows = useMemo(
    () => engineRows(props.answer.metrics.by_engine),
    [props.answer],
  );
  const best = rows[0];
  const columns: Column<EngineRow>[] = [
    {
      key: "engine",
      head: "Tool",
      left: true,
      cell: (row) => (
        <span className="font-sans text-value font-semibold text-fg">
          {row.name}
        </span>
      ),
    },
    { key: "trades", head: "Trades", cell: (row) => row.trades.toLocaleString("en-US") },
    {
      key: "win",
      head: "Won",
      cell: (row) => (row.winPct == null ? "0 closed" : `${fmtFixed(row.winPct, 0)}%`),
    },
    {
      key: "hold",
      head: "Held on average",
      cell: (row) => (row.holdMs != null ? holdText(row.holdMs) : row.trades > 0 ? "not known" : <span title="No closed trade is counted to this tool: what it opened is still open, or another tool closed it.">none closed</span>),
    },
    {
      key: "fees",
      head: "Fees",
      cell: (row) => (
        <span title={`${row.costBps == null ? "0.00" : row.costBps.toFixed(2)} bps of the volume`}>
          {plainMoney(row.fees)}
        </span>
      ),
    },
    {
      key: "net",
      head: "Result",
      cell: (row) => (
        <span className={cx("font-semibold", inkClass(inkOf(row.net)))}>
          {analyticsMoney(row.net)}
        </span>
      ),
    },
  ];
  return (
    <Fold
      id="review-by-tool"
      title="By tool"
      start
      flush
      summary={!best ? "which one made money" : best.net > 0.004 ? `${best.name} made the most, ${analyticsMoney(best.net)}` : "none has made money yet"}
      data={{ "data-analytics-engines": "" }}
    >
      {rows.length === 0 ? (
        <Empty
          title={
            props.answer.metrics.fills > 0
              ? "Nothing to split by tool yet"
              : "No fills in this range"
          }
        >
          Each tool that traded gets a row here: Smart Maker, your own orders,
          TWAP, bots, with its trades, its fees and its result.
        </Empty>
      ) : (
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(row) => row.name}
          label="Result by tool"
          data="engines"
          minWidth={560}
        />
      )}
      {rows.length > 0 && (
        <p className="px-2.5 py-2 text-read text-fg-faint" data-engines-note>
          {BY_TOOL_NOTE}
        </p>
      )}
    </Fold>
  );
}

// the rest of the figures, folded

function MoreNumbers(props: { answer: Analytics; journal: Journal | null }) {
  const m = props.answer.metrics;
  const sideText = (side: { trades: number; net_usd: number } | undefined) => {
    const trades = side?.trades ?? 0;
    const net = side?.net_usd ?? 0;
    return (
      <span>
        {trades.toLocaleString("en-US")} ·{" "}
        <span className={inkClass(inkOf(net))}>{analyticsMoney(net)}</span>
      </span>
    );
  };
  const money = (value: number | null | undefined) => (
    <span className={inkClass(value == null ? "fg" : inkOf(value))}>
      {analyticsMoney(value)}
    </span>
  );
  const savedUsd = props.journal?.total.saved_vs_taker_usd ?? 0;
  const items: {
    key: string;
    label: string;
    value: React.ReactNode;
    title?: string;
  }[] = [
      {
        key: "profit_factor",
        label: "Profit factor",
        value: m.profit_factor == null ? (m.wins > 0 ? "no loss yet" : "none yet") : fmtFixed(m.profit_factor, 2),
        title: "Gross won over gross lost by the closed trades, each net of its share of the entry fees and funding. Empty until a closed trade loses.",
      },
      {
        key: "sharpe",
        label: "Sharpe, daily",
        value: m.sharpe_active_days == null ? "from the second day" : fmtFixed(m.sharpe_active_days, 1),
        title: `Sharpe ratio over the active UTC days (${m.active_days} here): the mean of their net P&L over its standard deviation, times the square root of 365. Needs two active days.`,
      },
      {
        key: "avg_win",
        label: "Average win",
        value: money(m.avg_win_usd),
        title:
          "Average of the winning closed trades, each net of its fee, its share of the entry fees and the funding accrued.",
      },
      {
        key: "avg_loss",
        label: "Average loss",
        value: money(m.avg_loss_usd),
        title:
          "Average of the losing closed trades, each net of its fee, its share of the entry fees and the funding accrued.",
      },
      {
        key: "largest_win",
        label: "Best trade",
        value: money(m.largest_win_usd),
        title: "The best closed trade, net of its fee, entry fees and funding.",
      },
      {
        key: "largest_loss",
        label: "Worst trade",
        value: money(m.largest_loss_usd),
        title: "The worst closed trade, net of its fee, entry fees and funding.",
      },
      {
        key: "longs",
        label: "Longs",
        value: sideText(m.longs),
        title: "Closed trades that closed a long, and their net.",
      },
      {
        key: "shorts",
        label: "Shorts",
        value: sideText(m.shorts),
        title: "Closed trades that closed a short, and their net.",
      },
      {
        key: "maker",
        label: "Filled by limit orders",
        value: `${fmtFixed(m.maker_pct ?? 0, 0)}%`,
        title: "Share of the volume that was filled as a maker.",
      },
      {
        key: "fees",
        label: "Fees",
        value: plainMoney(m.fees_usd),
        title: "Exchange and builder fees of every fill.",
      },
      {
        key: "funding",
        label: "Funding",
        value: money(m.funding_usd),
        title: "Funding payments: positive received, negative paid.",
      },
      {
        key: "saved",
        label: savedUsd < -0.005 ? "Limit orders cost more by" : "Saved by limit orders",
        value: savedUsd < -0.005 ? plainMoney(-savedUsd) : money(savedUsd),
        title:
          "What the fills saved against taking the same size as a taker (the journal of the same range).",
      },
      {
        key: "stops",
        label: "Stops hit",
        value: (m.stops_hit ?? 0).toLocaleString("en-US"),
        title: "Closing fills of a trigger order: a stop or a take-profit the exchange fired.",
      },
      {
        key: "volume",
        label: "Volume",
        value: plainMoney(m.volume_usd),
        title: "Notional traded by the fills of the range.",
      },
    ];
  // a figure of no trade (no win yet, no loss yet) is left out, not drawn as a dash
  const none: Record<string, number | null | undefined> = { avg_win: m.avg_win_usd, avg_loss: m.avg_loss_usd, largest_win: m.largest_win_usd, largest_loss: m.largest_loss_usd };
  const shown = items.filter((item) => !(item.key in none) || none[item.key] != null);
  const note = openCostsNote(m);
  const summary = [
    m.profit_factor == null ? null : `profit factor ${fmtFixed(m.profit_factor, 2)}`,
    m.largest_win_usd == null ? null : `best trade ${analyticsMoney(m.largest_win_usd)}`,
    m.largest_loss_usd == null ? null : `worst ${analyticsMoney(m.largest_loss_usd)}`,
    `funding ${analyticsMoney(m.funding_usd)}`,
    `${m.stops_hit ?? 0} stop${m.stops_hit === 1 ? "" : "s"} hit`,
  ].filter(Boolean).join(" · ");
  return (
    <Fold
      id="review-more-numbers"
      title="More numbers"
      summary={summary}
      data={{ "data-analytics-edge": "" }}
    >
      <div
        className="grid grid-cols-2 gap-x-[28px] lg:grid-cols-3 xl:grid-cols-4"
        data-analytics-metrics-list
      >
        {shown.map((item) => (
          <div
            key={item.key}
            className="bv-kv"
            title={item.title}
            data-metric={item.key}
          >
            <span>{item.label}</span>
            <span className="min-w-0 truncate text-fg">{item.value}</span>
          </div>
        ))}
      </div>
      {note && (
        <div
          className="mt-2 text-read leading-snug text-fg-faint"
          title={note}
          data-analytics-open-costs
        >
          {note}
        </div>
      )}
    </Fold>
  );
}

// the page

export function AnalyticsPage() {
  const range = reviewRangePref.use();
  const { answer, error } = useAnalytics(range);
  const { journal } = useJournal(range);
  const outdated = answer != null && answer.range !== range;
  // the sandbox says it is one, once, in the bar's chip: here PAPER marks simulated fills on a desk that is not the sandbox
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const simulated = answer ? answer.mode !== "live" && !sandbox : false;
  const unsaved = unsavedWords(answer?.dropped_writes);
  return (
    <ReviewFrame data="analytics">
      <Controls answer={answer} range={range} />
      {error && (
        <Notice tone="bad" role="alert" title={error}>
          {error}
        </Notice>
      )}
      {!answer ? (
        <PagePanel
          title="Running total"
          className="flex-1"
          flush
          data={{ "data-analytics-view": "page" }}
        >
          <Empty
            title={error ? "No results yet" : "Reading your results"}
            data="analytics"
          >
            {error
              ? "KERF has not answered yet. It is asked again every few seconds."
              : "Reading the journal of this range."}
          </Empty>
        </PagePanel>
      ) : (
        <div
          className={cx("flex flex-1 flex-col gap-1.5", outdated && "opacity-50")}
          data-analytics-view="page"
        >
          <Tiles answer={answer} />
          <div className="grid gap-1.5 lg:grid-cols-[minmax(0,1fr)_400px]">
            <PagePanel
              title="Running total"
              sub={`after fees and funding · bars: each day, UTC`}
              right={
                <>
                  {simulated && (
                    <State
                      tone="wait"
                      title="Paper mode: the fills are simulated on real market data. These numbers are not exchange results."
                      data={{ "data-kit-status": "simulated" }}
                    >
                      Paper · simulated
                    </State>
                  )}
                  <span
                    className="mono text-read text-fg-faint"
                    title={`The journal of this network, mode and account. Days are UTC.${answer.skipped_lines > 0 ? ` ${answer.skipped_lines} unreadable journal line${answer.skipped_lines === 1 ? "" : "s"} skipped.` : ""}`}
                  >
                    {answer.network} · {answer.mode}
                    {answer.skipped_lines > 0 && (
                      <span className="text-amber">
                        {" "}
                        · {answer.skipped_lines} unreadable
                      </span>
                    )}
                    {unsaved && (
                      <span className="text-amber" title={unsaved.title} data-unsaved>
                        {" "}
                        · {unsaved.text}
                      </span>
                    )}
                  </span>
                </>
              }
            >
              <PnlChart answer={answer} />
            </PagePanel>
            <Calendar answer={answer} />
          </div>
          <ByTool answer={answer} />
          <MoreNumbers answer={answer} journal={journal} />
        </div>
      )}
    </ReviewFrame>
  );
}
