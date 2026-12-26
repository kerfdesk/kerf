// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Leak Audit of REVIEW (v1.3): where a day, a week or a month lost money to execution, line by line. Pure: no page, no
// store. The figures are the core's (`GET /api/analytics/leaks`, crates/kerf/src/leaks.rs): every `*_usd` is a COST - positive is
// money lost, negative a gain - and a line nothing was measured on is null, never a zero.

/** The ranges of the audit: the day (from the desk's hour), a week, a month; REVIEW's Cost page also has the session and the whole journal. */
export type LeakRange = "session" | "today" | "7d" | "30d" | "all";
export const LEAK_RANGES: readonly LeakRange[] = ["today", "7d", "30d"];
/** REVIEW, Cost (1.3.0): the ranges of Analytics and the Journal too */
export const COST_RANGES: readonly LeakRange[] = ["session", "today", "7d", "30d", "all"];
export const LEAK_RANGE_LABEL: Readonly<Record<LeakRange, string>> = { session: "Session", today: "Day", "7d": "Week", "30d": "Month", all: "All" };
export const LEAK_RANGE_HINT: Readonly<Record<LeakRange, string>> = { session: "since this desk started", today: "since the day began", "7d": "the last 7 days", "30d": "the last 30 days", all: "the whole journal" };

export type LeakId = "fees" | "spread" | "slippage" | "markout" | "funding" | "stop_overrun" | "priority";

/** The lines, in the order they are read. */
export const LEAK_LINES: readonly { id: LeakId; label: string; what: string }[] = [
  { id: "fees", label: "Fees", what: "What the fills paid: the exchange's fee and KERF's, a rebate taken off" },
  { id: "spread", label: "Spread", what: "Half the spread of the market when the order was sent: paid by a fill that took, earned by one that rested" },
  { id: "slippage", label: "Slippage", what: "The fill against the mid when its order was sent, less the spread: the depth a taker walked and the move met on the way" },
  { id: "markout", label: "Markout", what: "Where the mid was 30 s after a maker fill, against the fill: what resting lost to those who knew more" },
  { id: "funding", label: "Funding", what: "Funding paid on the positions, less funding received" },
  { id: "stop_overrun", label: "Stop overrun", what: "How far past its trigger a stop was filled" },
  { id: "priority", label: "Priority", what: "Priority fees paid to be first (none on Hyperliquid's own book today)" },
];

export interface LeakLine {
  fills: number;
  volume_usd: number;
  fees_usd: number;
  /** KERF's part of `fees_usd` */
  kerf_fee_usd: number;
  unpriced_fees: number;
  spread_usd: number | null;
  spread_fills: number;
  slippage_usd: number | null;
  slippage_fills: number;
  markout_usd: number | null;
  markout_fills: number;
  funding_usd: number;
  stop_overrun_usd: number | null;
  stop_fills: number;
  priority_usd: number;
  total_usd: number;
  total_bps: number | null;
}

/** A market (`key` is its wire name) or an hour of the UTC day (`key` "00" to "23"). */
export interface LeakRow extends LeakLine {
  key: string;
  name: string;
}

/** The core's answer. */
export interface Leaks {
  range: string;
  from_ms: number;
  to_ms: number;
  total: LeakLine;
  /** the largest line that is a cost */
  main: LeakId | null;
  by_market: LeakRow[];
  by_hour: LeakRow[];
  network?: string;
  mode?: string;
}

/** The line that is no payment: where the price went after a limit order filled. The page shows it apart, and no sum of what trading cost counts it. */
const HINT_LINE: LeakId = "markout";

const paidLine = <T extends LeakLine>(line: T): T => {
  const total = line.total_usd - (line.markout_usd ?? 0);
  return { ...line, total_usd: total, total_bps: line.volume_usd > 0 ? (total / line.volume_usd) * 10_000 : null };
};

/**
 * The core's answer with its sums made of what a person paid: fees, the spread, slippage (a stop's too), funding, priority. The core adds the markout to
 * its total, and Costs then said "$0.22" where the trade had lost "$0.13" in Results. Every page reads the audit through this (`useLeaks`).
 */
export function paidLeaks(leaks: Leaks): Leaks {
  let main: LeakId | null = null;
  let most = 0;
  for (const { id } of LEAK_LINES) {
    const usd = id === HINT_LINE ? null : leakUsd(leaks.total, id);
    if (usd != null && usd > most) [main, most] = [id, usd];
  }
  return { ...leaks, total: paidLine(leaks.total), main, by_market: leaks.by_market.map(paidLine), by_hour: leaks.by_hour.map(paidLine) };
}

const startOf = (range: LeakRange, startH?: number): string => (range === "today" && startH ? `&start_h=${startH}` : "");
export const leaksUrl = (range: LeakRange, startH?: number): string => `/api/analytics/leaks?range=${range}${startOf(range, startH)}`;
export const leaksCsvUrl = (range: LeakRange, startH?: number): string => `/api/analytics/leaks.csv?range=${range}${startOf(range, startH)}`;

/** A line of a group in dollars; null when nothing of the group measured it. */
export function leakUsd(line: LeakLine, id: LeakId): number | null {
  switch (id) {
    case "fees":
      return line.fees_usd;
    case "spread":
      return line.spread_usd;
    case "slippage":
      return line.slippage_usd;
    case "markout":
      return line.markout_usd;
    case "funding":
      return line.funding_usd;
    case "stop_overrun":
      return line.stop_overrun_usd;
    case "priority":
      return line.priority_usd;
  }
}

/** On how many fills a line was measured; null for a line that is not counted by fills (funding, priority). */
export function leakFills(line: LeakLine, id: LeakId): number | null {
  switch (id) {
    case "fees":
      return line.fills - line.unpriced_fees;
    case "spread":
      return line.spread_fills;
    case "slippage":
      return line.slippage_fills;
    case "markout":
      return line.markout_fills;
    case "stop_overrun":
      return line.stop_fills;
    default:
      return null;
  }
}

/** A cost in dollars: "$12.40", "$0.042", and a gain with its minus ("-$1.20"). */
export function leakMoney(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return "—";
  const abs = Math.abs(usd);
  const text = abs >= 1000 ? abs.toLocaleString("en-US", { maximumFractionDigits: 0 }) : abs >= 0.095 || abs < 0.0005 ? abs.toFixed(2) : abs.toFixed(3);
  return `${usd < 0 && /[1-9]/.test(text) ? "-" : ""}$${text}`;
}

/** A cost in bps of a volume: "3.1", "-0.4"; a dash without a volume. */
export function leakBps(usd: number | null | undefined, volumeUsd: number): string {
  if (usd == null || !Number.isFinite(usd) || !(volumeUsd > 0)) return "—";
  const bps = (usd / volumeUsd) * 10_000;
  const text = Math.abs(bps).toFixed(Math.abs(bps) < 0.095 && Math.abs(bps) >= 0.0005 ? 2 : 1);
  return `${bps < 0 && /[1-9]/.test(text) ? "-" : ""}${text}`;
}

export interface LeakView {
  id: LeakId;
  label: string;
  what: string;
  usd: number | null;
  money: string;
  /** bps of the group's volume */
  bps: string;
  /** 0..1: the line against the largest line of the group, for its bar */
  bar: number;
  tone: "cost" | "gain" | "none";
  /** "on 12 of 14 fills", "" when the line is not counted by fills or covers all of them */
  measured: string;
  main: boolean;
}

/** The seven lines of a group as the page writes them. */
export function leakViews(line: LeakLine, main: LeakId | null = null): LeakView[] {
  const largest = Math.max(0, ...LEAK_LINES.map(({ id }) => Math.abs(leakUsd(line, id) ?? 0)));
  return LEAK_LINES.map(({ id, label, what }) => {
    const usd = leakUsd(line, id);
    const fills = leakFills(line, id);
    const partly = fills != null && line.fills > 0 && fills < line.fills;
    return {
      id,
      label,
      what,
      usd,
      money: leakMoney(usd),
      bps: leakBps(usd, line.volume_usd),
      bar: usd != null && largest > 0 ? Math.abs(usd) / largest : 0,
      tone: usd == null || Math.abs(usd) < 0.0005 ? "none" : usd > 0 ? "cost" : "gain",
      measured: usd == null ? (id === "stop_overrun" ? "no stop was filled" : "not measured") : partly ? `on ${fills} of ${line.fills} fills` : "",
      main: main === id,
    };
  });
}

/** The headline: "Execution cost $12.40 · 3.1 bps of $40K in 52 fills". */
export function leakHeadline(total: LeakLine): string {
  if (total.fills === 0 && Math.abs(total.funding_usd) < 0.0005) return "No fills in this range";
  const volume = total.volume_usd >= 1000 ? `$${(total.volume_usd / 1000).toFixed(total.volume_usd >= 100_000 ? 0 : 1)}K` : `$${total.volume_usd.toFixed(0)}`;
  const word = total.total_usd < -0.0005 ? "Execution earned" : "Execution cost";
  return `${word} ${leakMoney(Math.abs(total.total_usd))} · ${leakBps(total.total_usd, total.volume_usd)} bps of ${volume} in ${total.fills} fill${total.fills === 1 ? "" : "s"}`;
}

/** The main leak in words, or what there is to say without one. */
export function leakVerdict(leaks: Leaks): string {
  if (leaks.total.fills === 0) return "Nothing was filled in this range.";
  const main = LEAK_LINES.find((line) => line.id === leaks.main);
  if (!main) return "No line of this range is a cost.";
  const usd = leakUsd(leaks.total, main.id);
  const share = usd != null && leaks.total.total_usd > 0 ? ` (${Math.min(999, Math.round((usd / leaks.total.total_usd) * 100))}% of the total)` : "";
  return `The largest leak is ${main.label.toLowerCase()}: ${leakMoney(usd)}${share}. ${main.what}.`;
}

/**
 * The card for sharing: the range, the lines in bps of the volume and the maker markets by name - no dollars, no volume, no
 * address, no account. A line nothing measured is left out.
 */
export function leakCardLines(leaks: Leaks, range: LeakRange): { title: string; total: string; lines: { label: string; bps: string; tone: LeakView["tone"] }[]; foot: string } {
  const views = leakViews(leaks.total, leaks.main).filter((view) => view.usd != null && view.id !== "priority" && view.id !== HINT_LINE);
  const markets = leaks.by_market
    .filter((row) => row.fills > 0)
    .slice(0, 4)
    .map((row) => row.name);
  return {
    title: `Execution cost · ${LEAK_RANGE_LABEL[range].toLowerCase()}`,
    total: `${leakBps(leaks.total.total_usd, leaks.total.volume_usd)} bps`,
    lines: views.map((view) => ({ label: view.label, bps: `${view.bps} bps`, tone: view.tone })),
    foot: markets.length > 0 ? `${markets.join(" · ")}${leaks.by_market.length > markets.length ? " · ..." : ""}` : "",
  };
}

/** The card as plain text, for the clipboard. */
export function leakCardText(leaks: Leaks, range: LeakRange): string {
  const card = leakCardLines(leaks, range);
  return [`KERF - ${card.title.toLowerCase()}: ${card.total} of volume`, ...card.lines.map((line) => `${line.label}: ${line.bps}`), ...(card.foot ? [card.foot] : [])].join("\n");
}

/** The hours of the day as bars: each hour's total against the largest of them. */
export function hourBars(hours: LeakRow[]): { key: string; name: string; usd: number; height: number; fills: number }[] {
  const largest = Math.max(0, ...hours.map((hour) => Math.abs(hour.total_usd)));
  return hours.map((hour) => ({ key: hour.key, name: hour.name, usd: hour.total_usd, height: largest > 0 ? Math.abs(hour.total_usd) / largest : 0, fills: hour.fills }));
}
