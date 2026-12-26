// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The L2 Replay Lab, the parts that need no desk: the shapes the core answers in (`/api/l2/...`), the
// settings form and its checks (the same bounds as the core's), the words and numbers the panel
// writes, and the geometry of its equity curve and markout bars. The panel itself is
// components/ReplayLab.tsx, what changes while the page is open is replayLabStore.ts.

import { deskStamp } from "./deskTime.ts";

export type ReplayStrategy = "smart_maker" | "join";
export type ReplaySide = "buy" | "sell" | "both";
export type QueueModel = "proportional" | "pessimistic" | "optimistic";
export type FeeTierName = "standard" | "pro" | "desk";

/** What the core replays with (`Params` of hl-engines' l2lab). */
export interface ReplayParams {
  strategy: ReplayStrategy;
  side: ReplaySide;
  size_usd: number;
  offset_ticks: number;
  anti_snipe: boolean;
  latency_ms: number;
  cancel_model: QueueModel;
  tier: FeeTierName;
  referral: boolean;
  max_chase_bps: number;
  min_requote_ms: number;
  reprice: "modify" | "cancel_replace";
}

/** The recording that is being made (`GET /api/l2/status`). */
export interface RecordStatus {
  on: boolean;
  coin: string | null;
  file: string | null;
  started_ms: number | null;
  elapsed_ms: number;
  max_ms: number;
  bytes: number;
  max_bytes: number;
  books: number;
  trades: number;
  reference: number;
  /** records that were not kept: a full queue, or a number the format cannot hold */
  dropped: number;
  frames: number;
  /** the recording has ended and its last frames are being written */
  finishing: boolean;
  error: string | null;
  last: string | null;
}

export interface RecordingInfo {
  name: string;
  market: string;
  network: string;
  source: string;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  bytes: number;
  books: number;
  trades: number;
  reference: number;
  gaps: number;
  dropped: number;
  complete: boolean;
  problem: string | null;
  streams: string[];
  format_version: number;
  /** being written now */
  active: boolean;
  /** it comes with KERF (`examples/recordings` beside the program), it is not in the person's folder */
  sample?: boolean;
}

/** `GET /api/l2/recordings`. */
export interface RecordingsFolder {
  dir: string;
  recordings: RecordingInfo[];
  folder_bytes: number;
  folder_cap_bytes: number;
  max_recording_bytes: number;
  default_minutes: number;
  max_minutes: number;
  reference_feeds: boolean;
  status: RecordStatus;
}

export interface FillRow {
  t_ms: number;
  side: "buy" | "sell";
  px: number;
  sz: number;
  usd: number;
  fee_usd: number;
  wait_ms: number;
  ahead_usd: number;
  kind: "queue" | "through" | "book_through";
  m5_bps: number | null;
  m5_usd: number | null;
  m30_bps: number | null;
  m30_usd: number | null;
}

export interface Horizon {
  measured: number;
  bps: number | null;
  usd: number;
}

export interface ReplayReport {
  schema_version: number;
  coin: string;
  from_ms: number;
  to_ms: number;
  params: ReplayParams;
  tape: { events: number; books: number; trades: number; reference: number; gaps: number; dropped: number };
  orders: {
    rounds_started: number;
    rounds_done: number;
    rounds_failed: number;
    posted: number;
    filled: number;
    fill_rate_orders: number | null;
    target_usd: number;
    filled_usd: number;
    fill_rate_size: number | null;
    requotes: number;
    modifies: number;
    cancels: number;
    post_only_rejects: number;
    other_rejects: number;
    lost_cancel_races: number;
    shield_retreats: number;
    requests: number;
  };
  fees: { maker_bps: number; builder_bps: number; taker_bps: number; maker_usd: number; builder_usd: number; total_usd: number; tier: string };
  pnl: {
    gross_usd: number;
    net_usd: number;
    net_bps_of_volume: number | null;
    max_drawdown_usd: number;
    position: number;
    position_usd: number;
    buys: number;
    sells: number;
    volume_usd: number;
    /** 1.3.0: the fills against taking the same size at the touch, fees included (minus: cheaper) */
    cost_vs_taker_bps?: number | null;
  };
  markout_5s: Horizon;
  markout_30s: Horizon;
  queue: { queue_fills: number; through_fills: number; book_through_fills: number; avg_wait_ms: number | null; median_wait_ms: number | null; p90_wait_ms?: number | null };
  curve: [number, number][];
  fills: FillRow[];
  fills_total: number;
  notes: string[];
  /** the core's own note for the queue model the run used, and for how a fill is modelled (the page builds the same from `params`) */
  queue_model_note?: string;
  fill_model_note?: string;
}

export interface ReplaySource {
  name: string;
  market: string;
  network: string;
  start_ms: number;
  px_decimals: number;
  sz_decimals: number;
  levels: number;
  streams: string[];
  format_version: number;
  complete: boolean;
  problem: string | null;
}

export interface ReplayResult {
  source: ReplaySource;
  report: ReplayReport;
}

export type ReplayJobState = "running" | "done" | "cancelled" | "failed";

/** `GET /api/l2/replay?id=`. */
export interface ReplayJob {
  id: number;
  name: string;
  state: ReplayJobState;
  /** 0 to 1 */
  progress: number;
  latencies: number[];
  results: ReplayResult[];
  error: string | null;
  started_ms: number;
  finished_ms: number | null;
}

// ---- the form ----

/** The settings of a replay as the fields hold them. */
export interface ReplayForm {
  strategy: ReplayStrategy;
  side: ReplaySide;
  size: string;
  offset: string;
  latency: string;
  shield: boolean;
  model: QueueModel;
  tier: FeeTierName;
  referral: boolean;
}

export const DEFAULT_REPLAY_FORM: ReplayForm = {
  strategy: "smart_maker",
  side: "buy",
  size: "100",
  offset: "0",
  latency: "50",
  shield: true,
  model: "proportional",
  tier: "standard",
  referral: false,
};

/** The latencies of "compare latency", in ms. */
export const COMPARE_LATENCIES = [0, 50, 200] as const;

export type ParsedForm = { ok: true; params: ReplayParams } | { ok: false; error: string };

function whole(text: string): number | null {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) && Number.isInteger(value) ? value : null;
}

/** The settings of a form, or what is wrong with them (the bounds are the core's). */
export function parseReplayForm(form: ReplayForm): ParsedForm {
  const size = Number(form.size.trim());
  if (form.size.trim() === "" || !Number.isFinite(size) || size < 10 || size > 1_000_000) return { ok: false, error: "the size is $10 to $1,000,000" };
  const offset = whole(form.offset);
  if (offset === null || offset < -5 || offset > 20) return { ok: false, error: "the offset is -5 to 20 ticks, a whole number" };
  const latency = whole(form.latency);
  if (latency === null || latency < 0 || latency > 5_000) return { ok: false, error: "the latency is 0 to 5000 ms, a whole number" };
  return {
    ok: true,
    params: {
      strategy: form.strategy,
      side: form.side,
      size_usd: size,
      offset_ticks: offset,
      anti_snipe: form.shield,
      latency_ms: latency,
      cancel_model: form.model,
      tier: form.tier,
      referral: form.referral,
      max_chase_bps: 50,
      min_requote_ms: 200,
      reprice: "modify",
    },
  };
}

// ---- words and numbers ----

/** 1536 -> "1.5 KB". */
export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 125000 -> "2:05", 7380000 -> "2:03:00". */
export function fmtLength(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  if (secs >= 3600) return `${Math.floor(secs / 3600)}:${two(Math.floor((secs % 3600) / 60))}:${two(secs % 60)}`;
  return `${Math.floor(secs / 60)}:${two(secs % 60)}`;
}

export function fmtCount(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "-";
}

/** `$1,234.56`, with a minus when it is below zero. */
export function fmtUsd(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "-";
  const text = Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return value < 0 && Number(Math.abs(value).toFixed(digits)) !== 0 ? `-$${text}` : `$${text}`;
}

/** `+$1.20` / `-$0.40`: a result carries its sign. */
export function fmtPnl(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "-";
  const text = fmtUsd(Math.abs(value), digits);
  return Number(Math.abs(value).toFixed(digits)) === 0 ? text : value < 0 ? `-${text}` : `+${text}`;
}

export function fmtBps(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "-" : `${value >= 0 ? "+" : ""}${value.toFixed(2)} bps`;
}

export function fmtPct(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "-" : `${(value * 100).toFixed(1)}%`;
}

/** `01.12 15:30` by the desk's clock, the way the backtest's trades are stamped. */
export const fmtStamp = (ms: number): string => deskStamp(ms);

/** A wait in ms as "0.4 s" / "12 s" / "3:05". */
export function fmtWait(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "-";
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  return fmtLength(ms);
}

/**
 * The cost against the taker as the tile writes it, and what it means. The core leaves the figure out when no fill had a best price of
 * the book at its moment to be compared with: with fills that is said as it is, not as "0 fills".
 */
export function costVsTaker(bps: number | null | undefined, fills = 0): { value: string; note: string; ink: "lime" | "red" | "fg" } {
  if (bps == null || !Number.isFinite(bps)) {
    return fills > 0
      ? { value: "not measured", note: "needs the taker price at each fill", ink: "fg" }
      : { value: "0 fills", note: "nothing filled to compare", ink: "fg" };
  }
  const r = Math.round(bps * 10) / 10;
  if (r === 0) return { value: "0.0 bps", note: "as taking, fees included", ink: "fg" };
  return r < 0
    ? { value: `\u2212${Math.abs(r).toFixed(1)} bps`, note: "cheaper, fees included", ink: "lime" }
    : { value: `+${r.toFixed(1)} bps`, note: "dearer, fees included", ink: "red" };
}

/** How a fill came to be, in words. */
export function kindWord(kind: FillRow["kind"]): string {
  return kind === "queue" ? "queue" : kind === "through" ? "through" : "book moved";
}

export const KIND_TITLE: Record<FillRow["kind"], string> = {
  queue: "the prints at its price went through the queue ahead of it",
  through: "the price traded through the order: it filled at its own price",
  book_through: "the book moved through the price with no print recorded: it filled at its own price",
};

/** What a recording is called in a list: the market and when it started. */
export function recordingLabel(info: Pick<RecordingInfo, "market" | "start_ms" | "name">): string {
  return info.market ? `${info.market} ${fmtStamp(info.start_ms)}` : info.name;
}

/** Why a recording may be less than whole, or "" when it is whole. */
export function recordingWarning(info: RecordingInfo): string {
  if (info.active) return "still recording";
  if (info.problem) return info.problem;
  if (!info.complete) return "not finished: it has no end";
  if (info.dropped > 0) return `${fmtCount(info.dropped)} records were dropped while it was made`;
  return "";
}

/** The word on the Record button and under it: what is being recorded and how far it is. */
export function recordLine(status: RecordStatus): string {
  if (!status.on) return status.finishing ? "finishing the file…" : status.last ? status.last : "";
  return `${fmtLength(status.elapsed_ms)} of ${fmtLength(status.max_ms)}`;
}

/** The share of the folder's cap that is used. */
export function folderShare(folder: Pick<RecordingsFolder, "folder_bytes" | "folder_cap_bytes">): number {
  return folder.folder_cap_bytes > 0 ? Math.min(1, folder.folder_bytes / folder.folder_cap_bytes) : 0;
}

/** Minutes the Record field holds, or why not (1 to the core's maximum). */
export function parseMinutes(text: string, max: number): { ok: true; minutes: number } | { ok: false; error: string } {
  const minutes = whole(text);
  if (minutes === null || minutes < 1 || minutes > max) return { ok: false, error: `a recording is 1 to ${max} minutes` };
  return { ok: true, minutes };
}

// ---- the result card ----

export interface CurveShape {
  /** the SVG path of the equity curve */
  path: string;
  /** y of the zero line, when zero is inside the picture */
  zeroY: number | null;
  min: number;
  max: number;
  last: number;
}

/**
 * The equity curve of `[t_ms, usd]` points as an SVG path in a box of `width` x `height`: time
 * runs left to right, the scale holds zero, and a curve with no spread is a flat line in the middle.
 */
export function curveShape(points: [number, number][], width: number, height: number, pad = 3): CurveShape | null {
  const usable = points.filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v));
  if (usable.length < 2) return null;
  const t0 = usable[0][0];
  const t1 = usable[usable.length - 1][0];
  const values = usable.map((p) => p[1]);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const spread = max - min;
  const x = (t: number) => pad + (t1 > t0 ? ((t - t0) / (t1 - t0)) * (width - 2 * pad) : 0);
  const y = (v: number) => (spread > 0 ? pad + (1 - (v - min) / spread) * (height - 2 * pad) : height / 2);
  const path = usable.map(([t, v], i) => `${i === 0 ? "M" : "L"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return { path, zeroY: min < 0 && max > 0 ? y(0) : null, min, max, last: values[values.length - 1] };
}

export interface MarkoutBar {
  key: "m5" | "m30";
  label: string;
  bps: number | null;
  usd: number;
  measured: number;
  /** -1 to 1: the bar's length against the longer of the two */
  fraction: number;
}

/** The two markout bars of a report, `+5 s` and `+30 s`. */
export function markoutBars(report: Pick<ReplayReport, "markout_5s" | "markout_30s">): MarkoutBar[] {
  const rows = [
    { key: "m5" as const, label: "+5 s", h: report.markout_5s },
    { key: "m30" as const, label: "+30 s", h: report.markout_30s },
  ];
  const longest = Math.max(0, ...rows.map((r) => Math.abs(r.h.bps ?? 0)));
  return rows.map(({ key, label, h }) => ({
    key,
    label,
    bps: h.bps,
    usd: h.usd,
    measured: h.measured,
    fraction: longest > 0 && h.bps !== null ? Math.max(-1, Math.min(1, h.bps / longest)) : 0,
  }));
}

/** One line of the side-by-side table of runs at different latencies. */
export interface CompareRow {
  latency_ms: number;
  fills: number;
  fill_rate_size: number | null;
  net_usd: number;
  markout_5s_bps: number | null;
  requests: number;
  lost_cancel_races: number;
  max_drawdown_usd: number;
}

export function compareRows(results: ReplayResult[]): CompareRow[] {
  return results.map(({ report }) => ({
    latency_ms: report.params.latency_ms,
    fills: report.fills_total,
    fill_rate_size: report.orders.fill_rate_size,
    net_usd: report.pnl.net_usd,
    markout_5s_bps: report.markout_5s.bps,
    requests: report.orders.requests,
    lost_cancel_races: report.orders.lost_cancel_races,
    max_drawdown_usd: report.pnl.max_drawdown_usd,
  }));
}

/** The per-fill table as a CSV (times in UTC). */
export function fillsCsv(report: ReplayReport): string {
  const rows = [["time_utc", "side", "price", "size", "usd", "fee_usd", "wait_ms", "how", "markout_5s_bps", "markout_5s_usd", "markout_30s_bps", "markout_30s_usd"].join(",")];
  const cell = (v: number | null) => (v === null ? "" : String(v));
  for (const f of report.fills) rows.push([new Date(f.t_ms).toISOString(), f.side, f.px, f.sz, f.usd, f.fee_usd, f.wait_ms, f.kind, cell(f.m5_bps), cell(f.m5_usd), cell(f.m30_bps), cell(f.m30_usd)].join(","));
  return `${rows.join("\n")}\n`;
}

export function csvName(report: ReplayReport, latency: number): string {
  return `l2-replay-${report.coin.replace(/[^A-Za-z0-9]+/g, "-")}-${report.params.strategy}-${latency}ms.csv`;
}

/** A line under the result that says where the numbers stand: what to read them as, and what to doubt. */
export const HONESTY =
  "A replay of the tape as it was, without your orders in it: the queue position is a model, not a fact, and nothing here moves the market.";

// ---- the notes that belong to a result ----

/** What a result says of its adverse selection when it ran with the pure fill-through queue (PESS.). Also the core's (hl-engines l2lab.rs). */
export const NOTE_FILL_THROUGH = "Fill-through model: adverse selection shown is an upper bound";
/** What a result says when it ran with PROP. or OPT.: the place in the queue is an estimate. Also the core's. */
export const NOTE_QUEUE_ESTIMATE = "Queue-position estimate (PROP/OPT): L2 approximation — actual adverse selection may be higher than shown";
/** How a fill is modelled, under the metrics. Also the core's (`fill_model_note`). */
export const FILL_FOOTNOTE = "Size filled: partial fills follow the tape at the order's price; a print or book move through the price fills no more than the size that came through, an L2 estimate, not L3 precision";

export const QUEUE_TAG: Record<QueueModel, "PROP" | "PESS" | "OPT"> = { proportional: "PROP", pessimistic: "PESS", optimistic: "OPT" };

const TITLE_FILL_THROUGH =
  "A passive order counts as filled only when trades eat the queue ahead of it or the price trades through its level. A touch that bounces first is not filled, so the fills kept lean toward the ones the price keeps trading through. With the pure fill-through queue (Pess.) read the markouts as an upper bound on toxicity, not a forecast.";
const TITLE_QUEUE_ESTIMATE =
  "The place of your order in the queue is estimated from the size shown at each price level (the recording has no order-by-order data, L3), and the size that leaves a level without a trade is split between ahead and behind by the queue setting. So the fills and their markouts are an approximation: the real adverse selection may be higher than shown. Opt. assumes every cancellation was ahead of your order and is for comparison only.";

export interface ModelNote {
  tag: "PROP" | "PESS" | "OPT";
  /** the sentence under the markout bars */
  text: string;
  title: string;
  /** the sentence calls the adverse selection shown an upper bound (the pure fill-through queue only) */
  upperBound: boolean;
}

/** The note of a result, by the queue model the result was run with (not the one the control shows now). */
export function modelNote(model: QueueModel): ModelNote {
  return model === "pessimistic"
    ? { tag: "PESS", text: NOTE_FILL_THROUGH, title: TITLE_FILL_THROUGH, upperBound: true }
    : { tag: QUEUE_TAG[model], text: NOTE_QUEUE_ESTIMATE, title: TITLE_QUEUE_ESTIMATE, upperBound: false };
}

/** The tooltip of the Size filled figure: what it counts and how a fill is modelled. */
export function sizeFilledTitle(filledUsd: number, targetUsd: number): string {
  return `${fmtUsd(filledUsd)} of the ${fmtUsd(targetUsd)} of the orders started. Partial fills are modeled against the tape at the order's price: only what reaches the order past the queue ahead of it fills it. A print or a book move through its price fills no more than the size that came through. An L2 estimate, not L3 precision.`;
}

// ---- the settings a result was produced with ----

/** What a replay was started with, kept with its result: the form can change afterwards, this does not. */
export interface RunSettings {
  recording: string;
  /** the market of the recording ("" when the folder did not say) */
  market: string;
  form: ReplayForm;
  compare: boolean;
}

export type RunField = "recording" | "strategy" | "side" | "size" | "offset" | "latency" | "shield" | "model" | "tier" | "referral" | "compare";

const FIELD_WORD: Record<RunField, string> = {
  recording: "RECORDING",
  strategy: "STRATEGY",
  side: "SIDE",
  size: "SIZE",
  offset: "OFFSET",
  latency: "LATENCY",
  shield: "ANTI-SNIPE",
  model: "QUEUE",
  tier: "FEE",
  referral: "REFERRAL",
  compare: "COMPARE",
};

/** Two field texts hold the same value: the same text, or the same number ("150" and "150.0"). */
function sameText(a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  if (x === y) return true;
  const n = Number(x);
  const m = Number(y);
  return x !== "" && y !== "" && Number.isFinite(n) && Number.isFinite(m) && n === m;
}

/** What the form and the picker say now. */
export interface ReplayInputs {
  recording: string | null;
  form: ReplayForm;
  compare: boolean;
}

/**
 * The inputs of the replay that differ now from what `run` was started with. A setting that the run did not use does not count: the
 * join reference has no offset and no shield, and a run that compared latencies took none from the field.
 */
export function changedSince(run: RunSettings, now: ReplayInputs): RunField[] {
  const a = run.form;
  const b = now.form;
  const changed: RunField[] = [];
  if (run.recording !== (now.recording ?? "")) changed.push("recording");
  if (a.strategy !== b.strategy) changed.push("strategy");
  if (a.side !== b.side) changed.push("side");
  if (!sameText(a.size, b.size)) changed.push("size");
  const joined = a.strategy === "join" && b.strategy === "join";
  if (!joined && !sameText(a.offset, b.offset)) changed.push("offset");
  if (!(run.compare && now.compare) && !sameText(a.latency, b.latency)) changed.push("latency");
  if (!joined && a.shield !== b.shield) changed.push("shield");
  if (a.model !== b.model) changed.push("model");
  if (a.tier !== b.tier) changed.push("tier");
  if (a.referral !== b.referral) changed.push("referral");
  if (run.compare !== now.compare) changed.push("compare");
  return changed;
}

/** The result on screen was run with other settings than the ones in the form now. */
export const isStale = (run: RunSettings, now: ReplayInputs): boolean => changedSince(run, now).length > 0;

/** The badge over a result whose settings were changed after its run. */
export const STALE_BADGE = "STALE: settings changed (re-run to update)";

/** The tooltip of the badge: what changed. */
export function staleTitle(run: RunSettings, now: ReplayInputs): string {
  return `Changed since this result was run: ${changedSince(run, now).map((f) => FIELD_WORD[f]).join(", ")}. The numbers below are those of the settings in the line under this badge; run again to see the current ones.`;
}

const TIER_WORD: Record<FeeTierName, string> = { standard: "STD", pro: "PRO", desk: "DESK" };

/** One line: the settings a result was produced with, in the words of the controls, from the run's own copy of them. */
export function runWithLine(run: RunSettings): string {
  const f = run.form;
  const joining = f.strategy === "join";
  const size = Number(f.size.trim());
  const latency = run.compare ? "LATENCY 0 / 50 / 200 ms" : `LATENCY ${f.latency.trim()} ms`;
  const parts = [
    `QUEUE ${QUEUE_TAG[f.model]}`,
    joining ? "Anti-snipe n/a (join best)" : `Anti-snipe ${f.shield ? "ON" : "OFF"}`,
    latency,
    `SIZE ${Number.isFinite(size) && f.size.trim() !== "" ? fmtUsd(size, Number.isInteger(size) ? 0 : 2) : f.size.trim()}`,
    joining ? "OFFSET n/a" : `OFFSET ${f.offset.trim()}`,
    `FEE ${TIER_WORD[f.tier]}${f.referral ? " + referral" : ""}`,
    f.side === "both" ? "both sides" : f.side,
  ];
  return `run with: ${parts.join(" · ")}`;
}

/** The tooltip of that line: the recording the result was run on, and the market. */
export function runWithTitle(run: RunSettings): string {
  return `${run.market ? `${run.market}, ` : ""}run on ${run.recording || "a recording"} with the settings above, as they were when Run replay was pressed`;
}

/** At most `most` of the items, spread evenly from the first to the last: a lane of the tape drawn from the first ones alone would look as if the fills had stopped. */
export function spreadOver<T>(items: readonly T[], most: number): readonly T[] {
  if (items.length <= most || most < 2) return items.slice(0, most);
  return Array.from({ length: most }, (_, i) => items[Math.round((i * (items.length - 1)) / (most - 1))]);
}
