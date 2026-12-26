// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ANALYTICS tab's logic: what the backend's answer becomes on screen - metric rows with their
// definitions, the month grid of the calendar, the geometry of the equity curve with its drawdown
// mark, and the stats card. No DOM and no React in here, so it is tested on its own
// (tests/analytics.test.mjs).

// with its extension, so node --test loads this module as it is
import { deskClock, deskMinute, deskMoment } from "./deskTime.ts";
import { fmtCompact, fmtFixed, fmtSignedUsd, fmtUsd } from "./format.ts";
import { JOURNAL_RANGES, dayStart } from "./journal.ts";
import { CHART_FAMILY } from "./typeScale.ts";
import { theme, type TokenName } from "./theme/theme.ts";
import type { Analytics, AnalyticsDay, AnalyticsEngine, AnalyticsMetrics, JournalRange } from "./types";

export const ANALYTICS_RANGES = JOURNAL_RANGES;

const DAY_MS = 86_400_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function analyticsUrl(range: JournalRange, startH?: number): string {
  return `/api/analytics?range=${range}${dayStart(range, startH)}`;
}

/** The calendar of the range as a CSV file, one row per UTC day (a plain download link). */
export function analyticsCsvUrl(range: JournalRange, startH?: number): string {
  return `/api/analytics.csv?range=${range}${dayStart(range, startH)}`;
}

const RANGE_TITLE: Record<JournalRange, string> = { session: "This session", today: "Today", "7d": "Last 7 days", "30d": "Last 30 days", all: "All time" };

export function rangeTitle(range: JournalRange): string {
  return RANGE_TITLE[range] ?? RANGE_TITLE.session;
}

// numbers

export type Tone = "pos" | "neg" | "flat" | "none";

/** Green, red, or neither: a value that shows as zero is neither, and a missing one is "none". */
export function toneOf(value: number | null | undefined): Tone {
  if (value == null || !Number.isFinite(value)) return "none";
  if (Math.abs(value) < 0.00005) return "flat";
  return value > 0 ? "pos" : "neg";
}

/** Cents for every dollar figure; four decimals only under a cent, where two would read as $0.00 (a session's first fills can be that small). */
const centsOrLess = (abs: number): number => (abs > 0 && abs < 0.01 ? 4 : 2);

/** Signed dollars: two decimals from a cent up, four under it, "—" for no value. */
export function analyticsMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return fmtSignedUsd(value, centsOrLess(Math.abs(value)));
}

/** Dollars without a sign (fees, volume): two decimals from a cent up, four under it, whole dollars from $10,000. */
export function plainMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  return fmtUsd(value, abs >= 10_000 ? 0 : centsOrLess(abs));
}

/** A fall from a peak, always shown as a loss whichever sign the core sends. */
export function drawdownMoney(depth: number | null | undefined): string {
  if (depth == null || !Number.isFinite(depth)) return "—";
  const abs = Math.abs(depth);
  return fmtUsd(abs === 0 ? 0 : -abs, centsOrLess(abs));
}

function count(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : value.toLocaleString("en-US");
}

/** "2026-11-28" -> "Nov 28" */
export function shortDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  if (!year || !month || !day) return date;
  return `${MONTHS[month - 1].slice(0, 3)} ${day}`;
}

/** `YYYY-MM-DD` of a time, in UTC. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD HH:MM UTC` */
export function utcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// metrics

export interface MetricRow {
  key: string;
  label: string;
  value: string;
  tone: Tone;
  /** the one-line definition, for the tooltip */
  hint: string;
}

function dayCell(day: AnalyticsDay | null | undefined): string {
  return day ? `${shortDate(day.date)} ${analyticsMoney(day.net_usd)}` : "—";
}

function dayHint(text: string, day: AnalyticsDay | null | undefined): string {
  if (!day) return text;
  return `${text}\n${day.date} UTC: net ${analyticsMoney(day.net_usd)} · ${day.fills} fill${day.fills === 1 ? "" : "s"}`;
}

/** True when positions still open (or funding no position owns) carry costs that no closed trade has. */
function hasOpenCosts(m: Pick<AnalyticsMetrics, "open_costs_usd">): boolean {
  return m.open_costs_usd != null && Number.isFinite(m.open_costs_usd) && Math.abs(m.open_costs_usd) >= 0.00005;
}

function openCostsHint(m: Pick<AnalyticsMetrics, "closed_net_usd" | "open_costs_usd">): string {
  const note = openCostsNote(m);
  return note ? `\n${note}` : "";
}

/**
 * The footnote of the metrics: what is in the net P&L but in no closed trade yet (the entry fees and the funding of
 * positions still open), so closed trades + this = net P&L always. `null` when nothing is left over (or the core
 * does not say).
 */
export function openCostsNote(m: Pick<AnalyticsMetrics, "closed_net_usd" | "open_costs_usd">): string | null {
  if (!hasOpenCosts(m) || m.closed_net_usd == null || !Number.isFinite(m.closed_net_usd)) return null;
  const open = m.open_costs_usd as number;
  const closed = m.closed_net_usd;
  return `Still open: ${analyticsMoney(open)} of entry fees and funding is in the net P&L but in no closed trade yet. Closed trades ${analyticsMoney(closed)} + open ${analyticsMoney(open)} = net P&L ${analyticsMoney(closed + open)}.`;
}

/** The metrics table in the order it is read: the six figures of the stats card first, then what made the result, how the closing fills went and the days. */
export function metricRows(m: AnalyticsMetrics): MetricRow[] {
  const row = (key: string, label: string, value: string, tone: Tone, hint: string): MetricRow => ({ key, label, value, tone, hint });
  const drawdown =
    m.max_drawdown_usd > 0 && m.max_drawdown_from_ms != null && m.max_drawdown_to_ms != null
      ? `\nfrom ${deskMoment(m.max_drawdown_from_ms)} to ${deskMoment(m.max_drawdown_to_ms)}`
      : "";
  return [
    row("net", "Net P&L", analyticsMoney(m.net_usd), toneOf(m.net_usd), `Net P&L = realized P&L minus fees plus funding. The unrealized P&L of what is still open is not included.${openCostsHint(m)}`),
    row("win_rate", "Win rate", m.win_rate_pct == null ? "—" : `${fmtFixed(m.win_rate_pct, 1)}% · ${m.wins}W ${m.losses}L`, "none", "Closed trades won over closed trades. A closed trade wins when its net beats zero: its realized P&L, less its own fee, less the entry fees of the lots it closed and the funding they accrued."),
    row("profit_factor", "Profit factor", m.profit_factor == null ? "—" : fmtFixed(m.profit_factor, 2), "none", "Gross won over gross lost by the closed trades, each net of its share of the entry fees and funding. Empty until a closed trade loses."),
    row("drawdown", "Max drawdown", drawdownMoney(m.max_drawdown_usd), m.max_drawdown_usd > 0 ? "neg" : "flat", `The deepest fall of the net P&L curve from a peak.${drawdown}`),
    row("fills", "Fills", count(m.fills), "none", "Fills in the range, opening and closing ones."),
    row("volume", "Volume", plainMoney(m.volume_usd), "none", "Notional traded by the fills of the range."),
    row("realized", "Realized", analyticsMoney(m.realized_usd), toneOf(m.realized_usd), "Realized P&L of the closing fills, before their fees."),
    row("fees", "Fees", plainMoney(m.fees_usd), "none", "Exchange and builder fees of every fill. The fee of a spot buy is paid in the token it buys: it is in this total, but not taken from the net P&L."),
    row("funding", "Funding", analyticsMoney(m.funding_usd), toneOf(m.funding_usd), "Funding payments: positive received, negative paid."),
    row("maker", "Maker share", m.maker_pct == null ? "—" : `${fmtFixed(m.maker_pct, 1)}%`, "none", "Share of the volume that was filled as a maker."),
    row("closing", "Closing fills", count(m.closing_fills), "none", "Fills that closed part of a position, one closed trade each (a fill that flips a position closes one trade and opens the next). Win rate, profit factor and the averages below count these."),
    row("avg_win", "Avg win", analyticsMoney(m.avg_win_usd), toneOf(m.avg_win_usd), "Average of the winning closed trades, each net of its fee, its share of the entry fees and the funding accrued."),
    row("avg_loss", "Avg loss", analyticsMoney(m.avg_loss_usd), toneOf(m.avg_loss_usd), "Average of the losing closed trades, each net of its fee, its share of the entry fees and the funding accrued."),
    row("expectancy", "Expectancy", analyticsMoney(m.expectancy_usd), toneOf(m.expectancy_usd), "The average closed trade: all their nets added up over their count. With nothing open it times the count is the net P&L."),
    row("largest_win", "Largest win", analyticsMoney(m.largest_win_usd), toneOf(m.largest_win_usd), "The best closed trade, net of its fee, entry fees and funding."),
    row("largest_loss", "Largest loss", analyticsMoney(m.largest_loss_usd), toneOf(m.largest_loss_usd), "The worst closed trade, net of its fee, entry fees and funding."),
    row("active_days", "Active days", count(m.active_days), "none", "UTC days with a fill or a funding payment."),
    row("winning_days", "Winning days", m.active_days > 0 ? `${m.winning_days} of ${m.active_days}` : "—", "none", "Active days that ended with a positive net P&L."),
    row("best_day", "Best day", dayCell(m.best_day), toneOf(m.best_day?.net_usd), dayHint("The UTC day with the highest net P&L.", m.best_day)),
    row("worst_day", "Worst day", dayCell(m.worst_day), toneOf(m.worst_day?.net_usd), dayHint("The UTC day with the lowest net P&L.", m.worst_day)),
    row("sharpe", "Sharpe", m.sharpe_active_days == null ? "—" : fmtFixed(m.sharpe_active_days, 2), toneOf(m.sharpe_active_days), "Sharpe ratio over the active UTC days: the mean of their net P&L over its standard deviation, times the square root of 365. Needs two active days."),
  ];
}

// calendar

export interface MonthRef {
  year: number;
  /** 0 to 11 */
  month: number;
}

export function monthOfMs(ms: number): MonthRef {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() };
}

export function sameMonth(a: MonthRef, b: MonthRef): boolean {
  return a.year === b.year && a.month === b.month;
}

/** A number that grows with the month: 2026-11 -> 24_322. */
export function monthIndex(m: MonthRef): number {
  return m.year * 12 + m.month;
}

export function shiftMonth(m: MonthRef, delta: number): MonthRef {
  const index = monthIndex(m) + delta;
  return { year: Math.floor(index / 12), month: ((index % 12) + 12) % 12 };
}

export function monthLabel(m: MonthRef): string {
  return `${MONTHS[m.month]} ${m.year}`;
}

/** The first and the last month the calendar can show: the first active day's, and the one of `to_ms`. */
export function monthBounds(answer: Pick<Analytics, "days" | "to_ms">): { first: MonthRef; last: MonthRef } {
  const last = monthOfMs(Math.max(answer.to_ms, answer.days[answer.days.length - 1]?.start_ms ?? 0));
  const first = answer.days.length > 0 ? monthOfMs(answer.days[0].start_ms) : last;
  return { first: monthIndex(first) > monthIndex(last) ? last : first, last };
}

export function clampMonth(m: MonthRef, bounds: { first: MonthRef; last: MonthRef }): MonthRef {
  if (monthIndex(m) < monthIndex(bounds.first)) return bounds.first;
  if (monthIndex(m) > monthIndex(bounds.last)) return bounds.last;
  return m;
}

export interface CalendarCell {
  /** YYYY-MM-DD, UTC */
  date: string;
  day: number;
  /** false for the days of the neighbouring months that fill the first and the last week */
  inMonth: boolean;
  /** Saturday or Sunday */
  weekend: boolean;
  data: AnalyticsDay | null;
}

/**
 * The month as six weeks of seven UTC days, Monday first (the grid keeps its height from one
 * month to the next). A day's numbers come from `days`, matched by its date.
 */
export function monthGrid(m: MonthRef, days: AnalyticsDay[]): CalendarCell[][] {
  const byDate = new Map<string, AnalyticsDay>();
  for (const day of days) byDate.set(day.date ?? utcDate(day.start_ms), day);
  const first = Date.UTC(m.year, m.month, 1);
  const lead = (new Date(first).getUTCDay() + 6) % 7;
  const weeks: CalendarCell[][] = [];
  for (let week = 0; week < 6; week += 1) {
    const cells: CalendarCell[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const at = new Date(first + (week * 7 + weekday - lead) * DAY_MS);
      const date = at.toISOString().slice(0, 10);
      cells.push({ date, day: at.getUTCDate(), inMonth: at.getUTCMonth() === m.month, weekend: weekday >= 5, data: byDate.get(date) ?? null });
    }
    weeks.push(cells);
  }
  return weeks;
}

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** What the days of a month add up to: the net P&L, and how many of them had activity. */
export function monthTotal(m: MonthRef, days: AnalyticsDay[]): { net: number; active: number } {
  let net = 0;
  let active = 0;
  for (const day of days) {
    if (!sameMonth(monthOfMs(day.start_ms), m)) continue;
    net += day.net_usd;
    active += 1;
  }
  return { net, active };
}

/** The net that fills a cell completely: the largest day, so one big day does not wash out the rest. */
export function dayScale(days: AnalyticsDay[]): number {
  const largest = days.reduce((top, day) => Math.max(top, Math.abs(day.net_usd)), 0);
  return largest > 0 ? largest : 1;
}

export interface DayShade {
  tone: Tone;
  /** the opacity of the cell's fill, 0.14 to 0.62 */
  alpha: number;
}

/** How much of its tint a day of a neighbouring month keeps. The cell is not faded: its figures stay legible, so the tint alone says "not this month". */
export const OUTSIDE_TINT = 0.4;

export function dayShade(net: number, scale: number, inMonth = true): DayShade {
  const tone = toneOf(net);
  const keep = inMonth ? 1 : OUTSIDE_TINT;
  if (tone === "flat" || tone === "none") return { tone, alpha: Number((0.14 * keep).toFixed(3)) };
  // 0.14 to 0.26: the day's figure on it (green, or the soft red) keeps 4.5:1; a stronger tint made it unreadable
  return { tone, alpha: Number(((0.14 + 0.12 * Math.min(1, Math.abs(net) / (scale > 0 ? scale : 1))) * keep).toFixed(3)) };
}

const SHADE_TOKEN: Record<Tone, TokenName> = { pos: "bid", neg: "ask", flat: "neutral", none: "neutral" };

/** The background of a calendar cell: the tone's colour at the day's alpha (read when the cell is drawn: the page's own style says `rgba(239, 68, 68, 0.3)`). */
export const shadeColor = (tone: Tone, alpha: number): string => theme.rgba(SHADE_TOKEN[tone], alpha);

/**
 * A day's net in a cell too small for more than five characters, the sign among them: +12.5, -1.2K, -0.09. A sixth pushes the minus under the border,
 * and a loss of nine cents read "0.090". The steps stand where rounding would add a character (99.96 is +100, not +100.0). Below half a cent: 0; the
 * numbers under the pointer have it whole.
 */
export function cellNet(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "+";
  if (abs < 0.005) return "0";
  if (abs < 9.995) return `${sign}${abs.toFixed(2)}`;
  if (abs < 99.95) return `${sign}${abs.toFixed(1)}`;
  if (abs < 999.5) return `${sign}${abs.toFixed(0)}`;
  if (abs < 9_950) return `${sign}${(abs / 1000).toFixed(1)}K`;
  if (abs < 999_500) return `${sign}${(abs / 1000).toFixed(0)}K`;
  if (abs < 9_950_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  return `${sign}${(abs / 1_000_000).toFixed(0)}M`;
}

export interface DayLine {
  label: string;
  value: string;
  tone: Tone;
}

/** The numbers shown when the pointer rests on a day. */
export function dayLines(day: AnalyticsDay): DayLine[] {
  return [
    { label: "Net P&L", value: analyticsMoney(day.net_usd), tone: toneOf(day.net_usd) },
    { label: "Realized", value: analyticsMoney(day.realized_usd), tone: toneOf(day.realized_usd) },
    { label: "Fees", value: plainMoney(day.fees_usd), tone: "none" },
    { label: "Funding", value: analyticsMoney(day.funding_usd), tone: toneOf(day.funding_usd) },
    { label: "Fills", value: `${count(day.fills)} (${count(day.closing_fills)} closing)`, tone: "none" },
    { label: "Volume", value: plainMoney(day.volume_usd), tone: "none" },
  ];
}

/** A day as one line, for the cell's accessible name. */
export function dayText(day: AnalyticsDay): string {
  return `${day.date} UTC: net ${analyticsMoney(day.net_usd)}, ${day.fills} fill${day.fills === 1 ? "" : "s"}`;
}

// equity curve

export interface CurveFrame {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CurvePoint {
  t: number;
  v: number;
  x: number;
  y: number;
}

export interface CurveGeometry {
  /** the curve as drawn: its baseline start, its points, and a flat run to the end of the range */
  points: CurvePoint[];
  /** SVG path of the line */
  line: string;
  /** SVG path of the line closed down to the zero line */
  area: string;
  zeroY: number;
  t0: number;
  t1: number;
  min: number;
  max: number;
  x(t: number): number;
  y(v: number): number;
  yTicks: { value: number; y: number; label: string }[];
  xTicks: { t: number; x: number; label: string }[];
}

/** The value of the curve at a time: its last point at or before it, zero before the first one. */
export function valueAt(curve: [number, number][], t: number): number {
  let value = 0;
  for (const [at, v] of curve) {
    if (at > t) break;
    value = v;
  }
  return value;
}

function niceStep(range: number, ticks: number): number {
  const raw = range / Math.max(1, ticks);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / magnitude;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * magnitude;
}

/** Round values from `min` to `max`, about `ticks` of them: -5, 0, 5, 10. */
export function niceTicks(min: number, max: number, ticks: number): { values: number[]; step: number } {
  if (!(max > min)) return { values: [min], step: 1 };
  const step = niceStep(max - min, ticks);
  const values: number[] = [];
  for (let k = Math.ceil(min / step - 1e-9); k * step <= max + step * 1e-9; k += 1) values.push(Number((k * step).toFixed(10)));
  return { values, step };
}

/** An axis value in as few characters as it needs: $12, -$1.5, $1.2K. */
export function axisMoney(value: number, step: number): string {
  const abs = Math.abs(value);
  if (abs < step * 1e-6) return "$0";
  const sign = value < 0 ? "-" : "";
  if (abs >= 1000) return `${sign}$${fmtCompact(abs)}`;
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4;
  return `${sign}$${abs.toFixed(decimals)}`;
}

/** A time on the x axis: with seconds within a quarter of an hour, the hour and minute within two days, by the desk's clock; the date beyond, of the UTC days the bars are. */
export function axisTime(t: number, spanMs: number): string {
  if (spanMs <= 15 * 60_000) return deskClock(t);
  if (spanMs <= 2 * DAY_MS) return deskMinute(t);
  return shortDate(utcDate(t));
}

const fixed = (n: number) => (Math.round(n * 100) / 100).toString();

/**
 * Where the equity curve goes in `frame`. It starts at zero at its first record, runs through the
 * points the core sent and, when the range goes on after the last one, stays flat to its end. The
 * vertical range always holds zero. `null` without a point.
 */
export function curveGeometry(curve: [number, number][], toMs: number, frame: CurveFrame): CurveGeometry | null {
  if (curve.length === 0) return null;
  const series: [number, number][] = [[curve[0][0], 0], ...curve];
  const last = curve[curve.length - 1];
  const t0 = curve[0][0];
  const t1 = Math.max(toMs, last[0], t0 + 60_000);
  if (t1 > last[0]) series.push([t1, last[1]]);
  const values = series.map(([, v]) => v);
  let min = Math.min(0, ...values);
  let max = Math.max(0, ...values);
  if (!(max > min)) {
    min = -1;
    max = 1;
  }
  const pad = (max - min) * 0.08;
  const lo = min - pad;
  const hi = max + pad;
  const plotW = Math.max(1, frame.width - frame.left - frame.right);
  const plotH = Math.max(1, frame.height - frame.top - frame.bottom);
  const x = (t: number) => frame.left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v: number) => frame.top + ((hi - v) / (hi - lo)) * plotH;
  const points = series.map(([t, v]) => ({ t, v, x: x(t), y: y(v) }));
  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${fixed(p.x)} ${fixed(p.y)}`).join(" ");
  const zeroY = y(0);
  const area = `${line} L${fixed(points[points.length - 1].x)} ${fixed(zeroY)} L${fixed(points[0].x)} ${fixed(zeroY)} Z`;
  const { values: tickValues, step } = niceTicks(lo, hi, Math.max(2, Math.min(5, Math.round(plotH / 34))));
  const xCount = Math.max(2, Math.min(5, Math.round(plotW / 90)));
  const xTicks = Array.from({ length: xCount }, (_, i) => {
    const t = t0 + ((t1 - t0) * i) / (xCount - 1);
    return { t, x: x(t), label: axisTime(t, t1 - t0) };
  });
  return {
    points,
    line,
    area,
    zeroY,
    t0,
    t1,
    min: lo,
    max: hi,
    x,
    y,
    yTicks: tickValues.map((value) => ({ value, y: y(value), label: axisMoney(value, step) })),
    xTicks,
  };
}

/** The index of the point nearest to an x position (the points are in time order). */
export function nearestPoint(points: CurvePoint[], x: number): number {
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].x < x) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(points[lo - 1].x - x) <= Math.abs(points[lo].x - x)) return lo - 1;
  return lo;
}

export interface DrawdownMark {
  from_ms: number;
  to_ms: number;
  /** the curve's value at the peak and at the bottom of the fall */
  peak: number;
  trough: number;
  depth: number;
}

/**
 * The deepest fall of the curve, as the core measured it. The bottom is the curve at the time the
 * fall ended and the peak lies `max_drawdown_usd` above it, so the mark always agrees with the
 * table whatever the core thinned out of the curve. `null` when the curve never fell.
 */
export function drawdownMark(curve: [number, number][], m: Pick<AnalyticsMetrics, "max_drawdown_usd" | "max_drawdown_from_ms" | "max_drawdown_to_ms">): DrawdownMark | null {
  const depth = Math.abs(m.max_drawdown_usd);
  if (!(depth > 0) || m.max_drawdown_from_ms == null || m.max_drawdown_to_ms == null) return null;
  const trough = valueAt(curve, m.max_drawdown_to_ms);
  return { from_ms: m.max_drawdown_from_ms, to_ms: m.max_drawdown_to_ms, peak: trough + depth, trough, depth };
}

// stats card

export const CARD_WIDTH = 640;
export const CARD_HEIGHT = 360;

export interface CardData {
  range: string;
  span: string;
  /** "MAINNET" or "TESTNET" */
  network: string;
  /** "PAPER · SIMULATED" or "LIVE" */
  mode: string;
  simulated: boolean;
  net: string;
  netTone: Tone;
  stats: { label: string; value: string; tone: Tone }[];
  curve: [number, number][];
  toMs: number;
  generated: string;
  note: string;
}

/** The first and last active UTC day of the answer as one line, or why there is none. */
export function spanText(answer: Pick<Analytics, "days" | "from_ms" | "range">): string {
  const days = answer.days;
  if (days.length === 0) return "no fills in this range";
  if (days.length === 1) return `${days[0].date} UTC`;
  return `${days[0].date} to ${days[days.length - 1].date} UTC`;
}

export function cardData(answer: Analytics, generatedMs: number): CardData {
  const m = answer.metrics;
  const simulated = answer.mode !== "live";
  // the demo of the site: its market is made up too
  const demo = String(answer.network) === "simulated";
  return {
    range: rangeTitle(answer.range),
    span: spanText(answer),
    network: demo ? "DEMO MARKET" : String(answer.network ?? "").toUpperCase(),
    mode: simulated ? "Paper · simulated" : "Live",
    simulated,
    net: analyticsMoney(m.net_usd),
    netTone: toneOf(m.net_usd),
    stats: [
      { label: "Win rate", value: m.win_rate_pct == null ? "—" : `${fmtFixed(m.win_rate_pct, 1)}%`, tone: "none" },
      { label: "Profit factor", value: m.profit_factor == null ? "—" : fmtFixed(m.profit_factor, 2), tone: "none" },
      { label: "Max drawdown", value: drawdownMoney(m.max_drawdown_usd), tone: m.max_drawdown_usd > 0 ? "neg" : "none" },
      { label: "Fills", value: count(m.fills), tone: "none" },
      { label: "Volume", value: plainMoney(m.volume_usd), tone: "none" },
      { label: "Fees", value: plainMoney(m.fees_usd), tone: "none" },
    ],
    curve: answer.curve,
    toMs: answer.to_ms,
    generated: utcStamp(generatedMs),
    note: demo ? "Simulated fills on a made-up market. Not exchange results." : simulated ? "Simulated fills on real market data. Not exchange results." : "Net P&L = realized - fees + funding. Unrealized P&L not included.",
  };
}

/** The card's numbers as plain text: what is copied when the browser will not take an image. */
export function cardText(card: CardData): string {
  return [
    `KERF performance - ${card.range} (${card.span})`,
    `${card.network} · ${card.mode}`,
    `Net P&L ${card.net}`,
    ...card.stats.map((stat) => `${stat.label} ${stat.value}`),
    `Generated ${card.generated}`,
    card.note,
  ].join("\n");
}

export type CardOp =
  | { op: "rect"; x: number; y: number; w: number; h: number; fill?: string; stroke?: string }
  | { op: "text"; x: number; y: number; text: string; font: string; fill: string; align?: "left" | "right" | "center" }
  | { op: "path"; points: [number, number][]; stroke: string; width: number; dash?: number[] }
  /** KERF's mark on its tile, a square of `size` */
  | { op: "mark"; x: number; y: number; size: number };

const CARD_COLORS = theme.palette({ surface: "panel", header: "ink-800", line: "chart-sep", text: "fg", dim: "fg-dim", faint: "neutral", pos: "bid", neg: "ask", amber: "amber" });
const SANS = CHART_FAMILY;
const MONO = CHART_FAMILY;

function cardTone(tone: Tone): string {
  return tone === "pos" ? CARD_COLORS.pos : tone === "neg" ? CARD_COLORS.neg : CARD_COLORS.text;
}

/** The card as drawing operations on a CARD_WIDTH x CARD_HEIGHT surface, so the drawing itself can be checked without a canvas. */
export function cardOps(card: CardData): CardOp[] {
  const c = CARD_COLORS;
  const ops: CardOp[] = [
    { op: "rect", x: 0, y: 0, w: CARD_WIDTH, h: CARD_HEIGHT, fill: c.surface },
    { op: "rect", x: 0, y: 0, w: CARD_WIDTH, h: 44, fill: c.header },
    { op: "rect", x: 0.5, y: 0.5, w: CARD_WIDTH - 1, h: CARD_HEIGHT - 1, stroke: c.line },
    { op: "mark", x: 24, y: 12, size: 20 },
    { op: "text", x: 52, y: 27, text: "KERF · performance", font: `700 14px Geologica, ${SANS}`, fill: c.text },
    { op: "text", x: CARD_WIDTH - 24, y: 28, text: card.mode, font: `700 12px ${SANS}`, fill: card.simulated ? c.amber : c.neg, align: "right" },
    { op: "text", x: 24, y: 74, text: card.range, font: `600 15px ${SANS}`, fill: c.text },
    { op: "text", x: 24, y: 94, text: `${card.span} · ${card.network}`, font: `12px ${SANS}`, fill: c.dim },
    { op: "text", x: 24, y: 126, text: "Net P&L", font: `600 11px ${SANS}`, fill: c.faint },
    { op: "text", x: 24, y: 168, text: card.net, font: `700 40px ${MONO}`, fill: cardTone(card.netTone) },
  ];
  const frame: CurveFrame = { width: 270, height: 96, left: 0, right: 0, top: 6, bottom: 6 };
  const geometry = curveGeometry(card.curve, card.toMs, frame);
  if (geometry) {
    const dx = CARD_WIDTH - 24 - frame.width;
    const dy = 62;
    ops.push({ op: "path", points: [[dx, dy + geometry.zeroY], [dx + frame.width, dy + geometry.zeroY]], stroke: c.line, width: 1, dash: [3, 3] });
    ops.push({ op: "path", points: geometry.points.map((p) => [dx + p.x, dy + p.y] as [number, number]), stroke: card.netTone === "neg" ? c.neg : c.pos, width: 1.6 });
  }
  card.stats.forEach((stat, i) => {
    const x = 24 + (i % 3) * 200;
    const y = 210 + Math.floor(i / 3) * 56;
    ops.push({ op: "text", x, y, text: stat.label, font: `600 10px ${SANS}`, fill: c.faint });
    ops.push({ op: "text", x, y: y + 24, text: stat.value, font: `700 20px ${MONO}`, fill: cardTone(stat.tone) });
  });
  ops.push({ op: "path", points: [[24, 326], [CARD_WIDTH - 24, 326]], stroke: c.line, width: 1 });
  ops.push({ op: "text", x: 24, y: 346, text: `Generated ${card.generated}`, font: `11px ${SANS}`, fill: c.faint });
  ops.push({ op: "text", x: CARD_WIDTH - 24, y: 346, text: card.note, font: `11px ${SANS}`, fill: card.simulated ? c.amber : c.faint, align: "right" });
  return ops;
}

// ---- 1.3.0: by engine, the drawdown in percent ----

const ENGINE_LABEL: Record<string, string> = {
  manual: "By hand",
  chase: "Smart Maker",
  split: "Smart Maker",
  ladder: "Ladders",
  stop: "Stops",
  protect: "Stops",
  twap: "TWAP",
  bot: "Bots",
  pair: "Pairs",
  carry: "Carry pairs",
  iceberg: "Iceberg",
  reverse: "Reverse",
  entry: "Breakout Entry",
  // an older line of the journal has the number of the task and not its tool
  engine: "Orders KERF worked",
  earlier: "An earlier session",
  external: "Another app",
};

export interface EngineRow {
  name: string;
  trades: number;
  /** wins over trades, % (null: no closed trade) */
  winPct: number | null;
  holdMs: number | null;
  costBps: number | null;
  /** the exchange's fee and KERF's, USD */
  fees: number;
  net: number;
}

/** Under the table: why its results do not add up to the closed trades, and why a bot's can differ from its card on the Bots page. */
export const BY_TOOL_NOTE =
  "A result goes to the tool whose order closed the position, so a bot's position closed by hand or by a rule is not under Bots. Entry fees of what is still open are counted, funding is not.";

/** The engines of the range as the table shows them: the owners of one kind together, the largest net first. */
export function engineRows(lines: readonly AnalyticsEngine[] | undefined): EngineRow[] {
  const by = new Map<string, { trades: number; wins: number; net: number; fees: number; volume: number; holdW: number; hold: number }>();
  for (const line of lines ?? []) {
    const name = ENGINE_LABEL[line.engine] ?? line.engine;
    const row = by.get(name) ?? { trades: 0, wins: 0, net: 0, fees: 0, volume: 0, holdW: 0, hold: 0 };
    row.trades += line.trades;
    row.wins += line.wins;
    row.net += line.net_usd;
    row.fees += line.fees_usd;
    row.volume += line.volume_usd;
    if (line.avg_hold_ms != null && line.trades > 0) {
      row.holdW += line.trades;
      row.hold += line.avg_hold_ms * line.trades;
    }
    by.set(name, row);
  }
  return [...by.entries()]
    .map(([name, r]) => ({
      name,
      trades: r.trades,
      winPct: r.trades > 0 ? (r.wins / r.trades) * 100 : null,
      holdMs: r.holdW > 0 ? r.hold / r.holdW : null,
      costBps: r.volume > 0 ? (r.fees / r.volume) * 10_000 : null,
      fees: r.fees,
      net: r.net,
    }))
    .sort((a, b) => b.net - a.net || a.name.localeCompare(b.name));
}

/** A holding time as the table writes it: 42 s, 7 min, 3.2 h, 2.1 d. */
export function holdText(ms: number): string {
  const s = ms / 1000;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86_400).toFixed(1)} d`;
}

/**
 * The deepest fall as a share of the equity at its peak: the equity now, less the range's net,
 * plus the curve at the peak. Null when the equity is not known or the peak had none.
 */
export function drawdownPct(
  m: Pick<AnalyticsMetrics, "max_drawdown_usd" | "max_drawdown_from_ms" | "net_usd">,
  curve: readonly [number, number][],
  equityNow: number | null | undefined,
): number | null {
  if (!(m.max_drawdown_usd > 0) || equityNow == null || !Number.isFinite(equityNow)) return null;
  let peak = 0;
  for (const [t, v] of curve) {
    if (m.max_drawdown_from_ms != null && t > m.max_drawdown_from_ms) break;
    peak = v;
  }
  const atPeak = equityNow - m.net_usd + Math.max(0, peak);
  return atPeak > 0 ? (m.max_drawdown_usd / atPeak) * 100 : null;
}
