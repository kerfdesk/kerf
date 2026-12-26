// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS mode of the desk (v1.3): what `GET /api/bots/state` says of each bot, read into what the screen shows - the bot's
// status (in words, with a sign, coloured only where a person is needed), the order of the list (the ones that need a person
// first), how much of each limit is used, the line of its checklist and the next step to LIVE. Pure: the screen is in
// components/bots/BotsPage.tsx, the requests at the end of this file. The words of the server are shown as they are.

import { fmtFixed } from "./format.ts";

export type World = "paper" | "replay" | "live";
export type Leave = "stay" | "cancel" | "close";

export interface BotLimits {
  max_position_usd: number;
  max_total_usd: number;
  max_day_loss_usd: number;
  day_loss: Leave;
  max_price_bps: number;
  max_orders_min: number;
  hours: unknown[];
  silence_s: number | null;
  silence: Leave;
  /** the token is of a pre-release build and nobody has saved its limits since: LIVE it opens nothing */
  unchecked?: boolean;
  /** a person chose NO LIMITS */
  no_limits?: boolean;
}

export interface MarketState {
  coin: string;
  position: string;
  /** the core sends a decimal string */
  position_usd: number | string;
  worst_usd: number | string;
  outside: string;
  held: boolean;
}

/** Where the recording of a REPLAY bot is (times by the server's clock; `end_ms` 0: not known). */
export interface TapeProgress {
  coin: string;
  start_ms: number;
  end_ms: number;
  playing: boolean;
  /** why it stopped, once it has */
  ended: string | null;
}

/** When a recording starts to play: within five minutes, or at the minute of the hour it was recorded at. */
export type TapeStart = "soon" | "hour";

export interface BotState {
  /** REPLAY only (an older desk sends none) */
  tape?: TapeProgress;
  orders_min: number;
  open_orders: number;
  /** its fills in LIVE while its first orders are held to $50; null: they are not (an older desk sends none) */
  run_in_fills?: number | null;
  open_now: boolean;
  markets: MarketState[];
  day: {
    pnl_usd: number | null;
    fee_usd: number;
    funding_usd: number;
    lost_usd: number | null;
    stopped: boolean;
    all_pnl_usd: number | null;
  };
  insurance: { armed: boolean; until_ms: number | null; why: string | null };
  refused: Record<string, number>;
  heard_ms: number | null;
  now_ms: number;
  paused: boolean;
  costs: {
    cost_after_30s_bps?: number | null;
    fills?: number;
    fee_bps?: number | null;
    slippage_bps?: number | null;
    markout_30s_bps?: number | null;
    volume_usd?: number;
  } | null;
  events: { event: string; at_ms: number; [key: string]: unknown }[];
  /** what happened between the bot and the exchange, oldest first (an older desk sends none) */
  flow?: Pulse[];
  /** the PnL of the day minute by minute: [minute start ms, USD] */
  spark?: [number, number][];
  /** what keeps the bot in its world and what to press, in the server's words (`left` null: nothing; an older desk sends none) */
  held?: { left: string | null; way_out: string; orders?: number; opening?: number; positions?: string[] } | null;
  /** what the bot has resting on the book (an older desk sends none) */
  orders?: BotOrder[];
}

/** What a clean quit does with the bots that trade LIVE: the orders it takes off (those that can open), and what stays. */
export interface QuitBots {
  opening: number;
  closing: number;
  positions: number;
}

export function quitBots(rows: { mode: World; state?: Pick<BotState, "held"> | null }[]): QuitBots {
  const sum: QuitBots = { opening: 0, closing: 0, positions: 0 };
  for (const row of rows) {
    const held = row.mode === "live" ? row.state?.held : null;
    if (!held) continue;
    const opening = held.opening ?? held.orders ?? 0;
    sum.opening += opening;
    sum.closing += Math.max(0, (held.orders ?? 0) - opening);
    sum.positions += held.positions?.length ?? 0;
  }
  return sum;
}

export interface BotOrder {
  oid: number;
  coin: string;
  buy: boolean;
  px: string;
  sz: string;
  t_ms: number;
}

/** What the door measured of a bot (an older desk sends none). */
export interface GateRow {
  client: string | null;
  orders_min: number;
  weight_min: number;
  p50_ms: number | null;
  p95_ms: number | null;
  last_ms: number | null;
  reconnects: number;
}

/** What the door measured of itself. */
export interface GateDoor {
  overhead_p50_us?: number | null;
  overhead_p95_us?: number | null;
  upstream_p50_ms?: number | null;
  upstream_p95_ms?: number | null;
  waits_p95_ms?: number | null;
  waits?: number;
  requests?: number;
}

export interface Pulse {
  seq: number;
  at_ms: number;
  kind: "order" | "fill" | "cancel" | "refusal";
  coin?: string;
  buy?: boolean;
  rule?: string;
  /** an order or a fill: its price and size as the exchange writes them; a fill: whether it was a maker's */
  px?: string;
  sz?: string;
  maker?: boolean;
  /** a fill that closed something of the bot's own position: what that made against the bot's entry, less the fill's fee, in USD */
  pnl?: number;
}

/**
 * The answer of a bot route: the desk answers them as they are (the bot, its address) and refuses with { code, msg }; the sandbox's
 * simulated core wraps them in { ok, data }. A refusal throws the server's words with its code.
 */
export function readBotAnswer<T>(status: number, body: unknown): T {
  const json = (body && typeof body === "object" ? body : {}) as Record<
    string,
    unknown
  >;
  const wrapped =
    typeof json.ok === "boolean" && ("data" in json || "error" in json);
  if (status >= 400 || (wrapped && json.ok === false)) {
    const why = (json.msg ?? json.error ?? `HTTP ${status}`) as string;
    throw Object.assign(new Error(why), { code: json.code, status });
  }
  return (wrapped ? json.data : json) as T;
}

/** Where the flow has got to with a bot: the desk's pulses by their number, the door's refusals by their time. */
export interface FlowSeen {
  seq: number;
  at: number;
}

/**
 * What the flow draws of a bot, oldest first: its orders, fills and cancels as the desk tells them, and its refusals from the
 * door's journal, which has every refusal (a market outside the token is refused at the door, a limit by the desk; both are
 * in the bot's answer, so both are in the journal). `fresh` is what came after `seen`; nothing is fresh on the first look.
 */
export function flowOf(
  row: Pick<BotRow, "state" | "journal">,
  seen?: FlowSeen,
): { all: Pulse[]; fresh: Pulse[]; seen: FlowSeen } {
  const own = (row.state?.flow ?? []).filter((p) => p.kind !== "refusal");
  const refused: Pulse[] = (row.journal ?? [])
    .filter((j) => j.kind === "refusal")
    .map((j) => ({
      seq: 0,
      at_ms: j.at_ms,
      kind: "refusal",
      rule: j.rule,
      coin: /^(?:limit \w+: )?([A-Z0-9]+(?::[A-Z0-9]+)?) is not\b/.exec(
        j.text,
      )?.[1],
    }));
  const all = [...own, ...refused].sort((a, b) => a.at_ms - b.at_ms);
  const next = {
    seq: Math.max(seen?.seq ?? 0, ...own.map((p) => p.seq)),
    at: Math.max(seen?.at ?? 0, ...refused.map((p) => p.at_ms)),
  };
  const fresh =
    seen === undefined
      ? []
      : all.filter((p) =>
          p.kind === "refusal" ? p.at_ms > seen.at : p.seq > seen.seq,
        );
  return { all, fresh, seen: next };
}

export interface ChecklistItem {
  n: number;
  ok: boolean;
  what: string;
  [key: string]: unknown;
}

export interface ReadWays {
  stream: number;
  rest: number;
  endpoint: number;
}

export interface BotRow {
  id: number;
  name: string;
  mode: World;
  tape: string | null;
  coins: string[];
  max_order_usd: number;
  max_leverage: number;
  limits: BotLimits;
  world_epoch: number;
  chaos: boolean;
  ack_host_risk: boolean;
  run_in: boolean;
  /** KERF's own sample bot (Connect a bot, "I have no bot yet"): its market, when its run stops by itself (0 while it does not run) and
   * whether it runs now (the desk starts no run by itself, a restart included). It stays in Paper. */
  sample?: { coin: string; ends_ms: number; running?: boolean } | null;
  latency: "laptop" | "server" | "none";
  ws: { connections: number; subscriptions: number };
  /** (RC7 «A») the bot's reads of the market by the way they were answered: the desk's socket, REST, a read endpoint */
  reads?: { all: ReadWays; minute: ReadWays; by_kind: (ReadWays & { kind: string })[] };
  state?: BotState;
  state_error?: string;
  /** what Chaos brought in for the bot (no `what`) and how the bot met it (`what`, `ok`), newest first (an older desk sends none) */
  chaos_journal?: { at_ms: number; situation: string; world: string; ok?: boolean; what?: string }[];
  /** the door's journal of the bot, newest first: refusals in the server's words and its moves */
  journal: {
    at_ms: number;
    kind: "refusal" | "event" | "info" | "rejected" | "late";
    rule: string;
    text: string;
  }[];
  /** what the door measured of it */
  gate?: GateRow;
  checklist?: { green: boolean; items: ChecklistItem[] };
}

export type Tone = "ask" | "amber" | "accent" | "dim" | "faint" | "none";

export interface Status {
  /** the sign that says it without colour */
  mark: string;
  word: string;
  tone: Tone;
  /** its place in the list: lower comes first; 1-5 are pinned to the top */
  rank: number;
  /** what the person may do */
  act: "resume" | "none";
}

/** A bot is ON LINE while its last request is younger than this. */
export const ONLINE_MS = 30_000;

const worldWords: Record<World, string> = {
  paper: "PAPER",
  replay: "REPLAY",
  live: "LIVE",
};

/**
 * Whether the bot trades in a sandbox, a practice desk in a process of its own: a REPLAY bot, a bot under Chaos, and a PAPER bot while
 * the desk is in LIVE (the door's `sandbox_of`). Nobody but the bots of that world trades there: no person can close what one leaves.
 */
export function inSandbox(row: Pick<BotRow, "mode" | "chaos">, deskLive: boolean): boolean {
  if (row.mode === "live") return false;
  return row.mode === "replay" || row.chaos || deskLive;
}

/**
 * What a person is asked before a bot is removed. On the desk itself a position the bot leaves stays, the account's, with its stops. In
 * a sandbox there is nobody to close it, and it kept the other bots of that world off the market: there the removal closes it.
 */
export function removeAsks(row: Pick<BotRow, "name" | "mode" | "chaos">, deskLive: boolean): string {
  const head = `Remove ${row.name}? The token dies at once and its sockets close.`;
  return inSandbox(row, deskLive)
    ? `${head} All its orders are canceled and its position is closed at market: it trades in a practice world of its own, where nobody else could close it.`
    : `${head} Its resting orders are canceled; the stops of a position it leaves stay with the position on the account.`;
}

/** The world of a bot as a word: `PAPER`, `REPLAY sol-1217`, `LIVE`. */
export function worldWord(row: Pick<BotRow, "mode" | "tape">): string {
  if (row.mode === "replay" && row.tape)
    return `REPLAY ${row.tape.replace(/\.kl2$/, "")}`;
  return worldWords[row.mode] ?? String(row.mode).toUpperCase();
}

/** How long ago, in the screen's short words. */
/** The list's Costs bps: a bot with no fill yet has no number (the desk sends null), never a crash of the screen. */
export function costsText(state: BotState | undefined): string {
  const bps = state?.costs?.cost_after_30s_bps;
  return typeof bps === "number" && Number.isFinite(bps) ? fmtFixed(bps, 1) : "—";
}

export function ago(ms: number): string {
  if (ms < 1_000) return `${(ms / 1_000).toFixed(1)} s`;
  if (ms < 60_000) return `${Math.floor(ms / 1_000)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} m`;
  return `${Math.floor(ms / 3_600_000)} h`;
}

/** Whether the bot holds anything on the market: resting orders or a position. */
export function holds(state: BotState | undefined): boolean {
  if (!state) return false;
  return (
    state.open_orders > 0 || state.markets.some((m) => Number(m.position) !== 0)
  );
}

/** Whether anything keeps the bot in its world: a work with its quote pulled or an order on its way does too. */
export function tied(state: BotState | undefined): boolean {
  return state?.held ? state.held.left !== null : holds(state);
}

/** Why the bot does not move now and what to press for it. */
export function heldText(row: BotRow): string {
  const held = row.state?.held;
  return held?.left
    ? `Move is off: ${row.name} still holds ${held.left} where it trades now: ${held.way_out}.`
    : `Move is off: ${row.name} still holds orders or a position where it trades now: press Stop and close on its card.`;
}

function lastEvent(
  state: BotState | undefined,
  kinds: string[],
): { event: string; at_ms: number; [key: string]: unknown } | undefined {
  return state?.events.find((e) => kinds.includes(e.event));
}

/** The status of a bot, from the server's state of it (its clock is the server's: `state.now_ms`). */
export function statusOf(row: BotRow, deskLive: boolean): Status {
  const s = row.state;
  if (!s) {
    const word = row.state_error
      ? `SANDBOX DOWN · ${row.state_error}`
      : "WAITING · no answer yet";
    return row.state_error
      ? { mark: "■", word, tone: "ask", rank: 3, act: "none" }
      : { mark: "○", word, tone: "faint", rank: 11, act: "none" };
  }
  if (s.day.stopped)
    return {
      mark: "■",
      word: "STOPPED · day loss",
      tone: "ask",
      rank: 1,
      act: "resume",
    };
  if (s.markets.some((m) => m.held || Number(m.outside) !== 0))
    return {
      mark: "■",
      word: "HELD · outside trade",
      tone: "ask",
      rank: 2,
      act: "resume",
    };
  if (row.mode === "live" && !deskLive)
    return {
      mark: "■",
      word: "NO DESK · desk is PAPER",
      tone: "amber",
      rank: 4,
      act: "none",
    };
  const stoppedByYou = lastEvent(s, ["stopped", "resumed"]);
  // its exit was not confirmed, and something of it is still there: it sends nothing new, and it is not over (LEDGER 101)
  const exit = s.events.find((e) => e.event === "exit_report" && e.kind === "exit" && e.at_ms >= (lastEvent(s, ["resumed"])?.at_ms ?? 0));
  if (stoppedByYou?.event === "stopped" && exit && exit.confirmed === false && holds(s))
    return {
      mark: "■",
      word: "STOPPED · exit not confirmed",
      tone: "amber",
      rank: 3,
      act: "resume",
    };
  if (stoppedByYou?.event === "stopped")
    return {
      mark: "■",
      // the desk's own stop names itself (the sample bot's run that ended: `by: "KERF: ..."`); a person's names nobody or "a person"
      word: String(stoppedByYou.by ?? "").startsWith("KERF") ? "STOPPED · its run is over" : "STOPPED · by you",
      tone: "none",
      rank: 6,
      act: "resume",
    };
  const quiet = s.heard_ms === null ? null : s.now_ms - s.heard_ms;
  const silence = row.limits.silence_s ?? 0;
  if (quiet !== null && quiet >= ONLINE_MS && holds(s)) {
    if (silence > 0 && row.limits.silence !== "stay") {
      const left = Math.max(0, silence * 1_000 - quiet);
      return {
        mark: "▲",
        word: `SILENT ${ago(quiet)} · ${left > 0 ? `${row.limits.silence} in ${ago(left)}` : "taken off"}`,
        tone: "amber",
        rank: 5,
        act: "none",
      };
    }
    const usd = s.markets.reduce((sum, m) => sum + Math.abs(Number(m.position_usd) || 0), 0);
    return {
      mark: "▲",
      word: `SILENT ${ago(quiet)} · holds $${Math.round(usd).toLocaleString("en-US")}, no silence rule`,
      tone: "amber",
      rank: 5,
      act: "none",
    };
  }
  if (s.paused)
    return { mark: "‖", word: "PAUSED", tone: "amber", rank: 7, act: "none" };
  // REPLAY: before the recording starts the bot has no market to trade, and after its end neither
  if (s.tape && !s.tape.playing)
    return s.tape.ended
      ? { mark: "▲", word: "TAPE ENDED · play it again", tone: "amber", rank: 7, act: "none" }
      : { mark: "◇", word: `TAPE · starts in ${tapeWait(s)}`, tone: "accent", rank: 8, act: "none" };
  // (owner 20.12) a read the gateway held back is never silent: THROTTLED for a minute after the journal's line
  const throttled = (row.journal ?? []).find((j) => j.rule === "throttled");
  if (throttled && s.now_ms - throttled.at_ms < 60_000)
    return {
      mark: "▲",
      word: /minute is busy/.test(throttled.text)
        ? "THROTTLED · minute busy"
        : `THROTTLED · ${/used (\d+ of \d+)/.exec(throttled.text)?.[1] ?? "its share"} weight`,
      tone: "amber",
      rank: 7,
      act: "none",
    };
  const moved = (row.journal ?? []).find(
    (j) => j.kind === "event" && j.rule === "world",
  );
  if (moved && (s.heard_ms === null || s.heard_ms < moved.at_ms))
    return {
      mark: "◇",
      word: "MOVED · waiting",
      tone: "accent",
      rank: 8,
      act: "none",
    };
  if (!s.open_now)
    return {
      mark: "◐",
      word: "CLOSED · outside its hours",
      tone: "dim",
      rank: 9,
      act: "none",
    };
  if (quiet !== null && quiet < ONLINE_MS)
    return { mark: "●", word: "ON LINE", tone: "none", rank: 10, act: "none" };
  if (s.heard_ms === null)
    return {
      mark: "○",
      word: "WAITING · no request yet",
      tone: "faint",
      rank: 11,
      act: "none",
    };
  return {
    mark: "○",
    word: `SILENT ${ago(quiet ?? 0)}`,
    tone: "faint",
    rank: 11,
    act: "none",
  };
}

const clock = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1_000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const tapeWait = (s: BotState): string => clock((s.tape?.start_ms ?? 0) - s.now_ms);

/** Where the bot's recording is, in words for its card; empty when it is on none. */
export function tapeLine(row: BotRow): string {
  const s = row.state;
  if (!s?.tape) return "";
  if (s.tape.ended) return `The recording has played to its end (${s.tape.ended}). Play it from the start, or move the bot to PAPER.`;
  if (!s.tape.playing) return `The recording starts in ${tapeWait(s)}. The bot can read the candles before it now; it can trade once it plays.`;
  return s.tape.end_ms > s.now_ms ? `The recording plays, ${clock(s.tape.end_ms - s.now_ms)} left.` : "The recording plays.";
}

/** Rows that need a person stay on top whatever the sort (ranks 1-5). */
export const PINNED_RANK = 5;

export type SortKey =
  "attention" | "name" | "world" | "pnl" | "refused" | "last";

/** The list's order: by attention (then by name), or by a column with the rows that need a person on top. */
export function sortRows(
  rows: BotRow[],
  key: SortKey,
  deskLive: boolean,
  reverse = false,
): BotRow[] {
  const rank = new Map(rows.map((r) => [r.id, statusOf(r, deskLive).rank]));
  const by: Record<SortKey, (a: BotRow, b: BotRow) => number> = {
    attention: (a, b) =>
      rank.get(a.id)! - rank.get(b.id)! || a.name.localeCompare(b.name),
    name: (a, b) => a.name.localeCompare(b.name),
    world: (a, b) => worldWord(a).localeCompare(worldWord(b)),
    pnl: (a, b) => (a.state?.day.pnl_usd ?? 0) - (b.state?.day.pnl_usd ?? 0),
    refused: (a, b) => refusedToday(a) - refusedToday(b),
    last: (a, b) => (b.state?.heard_ms ?? 0) - (a.state?.heard_ms ?? 0),
  };
  const sorted = [...rows].sort(
    (a, b) => (reverse && key !== "attention" ? -1 : 1) * by[key](a, b),
  );
  if (key === "attention") return sorted;
  const pinned = sorted
    .filter((r) => rank.get(r.id)! <= PINNED_RANK)
    .sort(by.attention);
  return [...pinned, ...sorted.filter((r) => rank.get(r.id)! > PINNED_RANK)];
}

export function refusedToday(row: BotRow): number {
  return Object.values(row.state?.refused ?? {}).reduce((sum, n) => sum + n, 0);
}

export interface LimitUse {
  label: string;
  limit: string;
  now: string;
  /** 0..: share of the limit used; null: nothing to measure */
  share: number | null;
  tone: Tone;
  sign: "" | "▲" | "■";
}

/**
 * A sum of a bot's limits: a whole one without cents ($50), one under $100 with them ($0.58), a larger one to the dollar. A limit of $0.50
 * read "$1", and a day of $0.58 against it "$1 of $1".
 */
export function usd(v: number): string {
  const a = Math.abs(v);
  if (a === 0 || a >= 100 || Number.isInteger(a)) return `$${fmtFixed(a, 0)}`;
  return a < 0.01 ? "under $0.01" : `$${fmtFixed(a, 2)}`;
}

function used(
  label: string,
  limit: number,
  now: number,
  money = true,
): LimitUse {
  const share = limit > 0 ? now / limit : null;
  const tone: Tone =
    share === null
      ? "none"
      : share >= 1
        ? "ask"
        : share >= 0.8
          ? "amber"
          : "none";
  return {
    label,
    limit: limit > 0 ? (money ? usd(limit) : String(limit)) : "—",
    now: money ? usd(now) : String(now),
    share,
    tone,
    sign: tone === "ask" ? "■" : tone === "amber" ? "▲" : "",
  };
}

/**
 * Whether the bot's orders are held to $50 now. The token's `run_in` is the person's choice and stays after the 20 fills: in LIVE the desk says when
 * the limit is over, and the card showed one that no longer held.
 */
export const inRunIn = (row: Pick<BotRow, "mode" | "run_in" | "state">): boolean => row.run_in && !(row.mode === "live" && row.state?.run_in_fills === null);

/** Each limit of the token against what is used of it now. */
export function limitsUse(row: BotRow): LimitUse[] {
  const s = row.state;
  const markets = s?.markets ?? [];
  const worstOne = markets.reduce(
    (m, x) => Math.max(m, Math.abs(Number(x.worst_usd) || 0)),
    0,
  );
  const all = markets.reduce((sum, x) => sum + Math.abs(Number(x.worst_usd) || 0), 0);
  const lost = Math.max(0, s?.day.lost_usd ?? 0);
  const order = inRunIn(row)
    ? Math.min(row.max_order_usd || 50, 50)
    : row.max_order_usd;
  return [
    {
      label: inRunIn(row) ? "Order (run-in $50)" : "Order",
      limit: order > 0 ? usd(order) : "—",
      now: "—",
      share: null,
      tone: "none",
      sign: "",
    },
    used("Position/market", row.limits.max_position_usd, worstOne),
    used("All markets", row.limits.max_total_usd, all),
    used("Day loss", row.limits.max_day_loss_usd, lost),
    used("Orders/min", row.limits.max_orders_min, s?.orders_min ?? 0, false),
  ];
}

/**
 * What a person is asked before Resume lets a bot go on that its day loss stopped; null: nothing is asked. The desk counts the loss anew
 * from the press, so the bot may lose its whole limit once more the same day: one press did that without a word (audit, 24.12). The sum of
 * today is the whole day's (`pnl_usd`), not `lost_usd`, which starts again at every Resume. A stop for another reason asks nothing; when the
 * desk does not say whether the day loss stopped it, the question is asked. `hideUsd`: share mode, the same question without its sums.
 */
export function resumeAsks(row: Pick<BotRow, "name" | "limits" | "state">, hideUsd = false): { text: string; button: string } | null {
  const day = row.state?.day;
  if (day?.stopped === false) return null;
  const limit = row.limits.max_day_loss_usd;
  const pnl = day?.pnl_usd;
  const known = typeof pnl === "number" && Number.isFinite(pnl);
  const lost = known ? Math.max(0, -pnl) : 0;
  const why = day?.stopped === true ? "Its day loss limit stopped it." : "The desk does not say why it stands: its day loss limit may have stopped it.";
  const today = !known ? `What ${row.name} lost today is not known yet.` : lost > 0 ? `${row.name} lost ${hideUsd ? "money" : usd(lost)} today.` : `${row.name} has lost nothing today.`;
  if (!(limit > 0)) return { text: `${today} ${why} It has no day loss limit now: after Resume no loss of the day stops it.`, button: "Resume with no day loss limit" };
  const more = lost > 0 || !known ? " more" : "";
  return hideUsd
    ? { text: `${today} ${why} Resume counts its loss from zero again: it can lose about its whole limit${more ? " once more" : ""} today before KERF stops it again.`, button: `Resume, about one${more} limit today` }
    : { text: `${today} ${why} Resume counts its loss from zero again: it can lose about ${usd(limit)}${more} today before KERF stops it again.`, button: `Resume, about ${usd(limit)}${more} today` };
}

/** `3/6 · ✕2 ✕3`: green items of the checklist and the red ones. */
export function checklistLine(row: BotRow): string {
  const items = row.checklist?.items ?? [];
  if (!items.length) return "—";
  const ok = items.filter((i) => i.ok).length;
  const red = items
    .filter((i) => !i.ok && i.n <= 5 && hasFailed(i))
    .map((i) => `✕${i.n}`);
  return [`${ok}/${items.length}`, ...red]
    .join(" · ")
    .replace(/ · ✕/g, " ✕")
    .replace(/(\d\/\d) ✕/, "$1 · ✕");
}

function hasFailed(item: ChecklistItem): boolean {
  const failed = item.failed;
  return Array.isArray(failed) && failed.length > 0;
}

/** The one next step to LIVE, as a line of text (never a scale or a reward). */
export function nextStep(row: BotRow): string {
  if (row.mode === "live")
    return inRunIn(row)
      ? "LIVE: the first 20 fills are held to orders of $50"
      : "LIVE";
  const items = row.checklist?.items ?? [];
  const red = items.filter((i) => i.n <= 5 && !i.ok);
  if (!red.length)
    return tied(row.state)
      ? "Empty its world, then Move to Live"
      : "Move to Live";
  if (!row.chaos) return "turn Chaos on";
  if (row.state?.tape?.ended && Number(items.find((i) => i.n === 1)?.replay_min ?? 0) < CHAOS_MIN) return "the recording has ended: play it from the start";
  if (row.state?.tape && !row.state.tape.playing && !row.state.tape.ended) return `wait: the recording starts in ${tapeWait(row.state)}`;
  const one = items.find((i) => i.n === 1);
  if (one && !one.ok) {
    const replay = Number(one.replay_min ?? 0);
    const paper = Number(one.paper_min ?? 0);
    if (row.mode === "paper" && paper >= 60 && replay < 60)
      return "move to REPLAY";
    if (row.mode === "replay" && replay >= 60 && paper < 60)
      return "move to PAPER";
  }
  const failed = red.filter(hasFailed).map((i) => i.n);
  if (failed.length)
    return `fix item${failed.length > 1 ? "s" : ""} ${failed.join(" and ")}, then Start over`;
  // the hour in each world is the longest item: how much of it is done, not only that it is open
  const minutes = one && !one.ok ? chaosMinutes(row) : "";
  return minutes ? `keep it running: ${minutes}` : `keep it running: ${red.map((i) => i.n).join(", ")} open`;
}

/** What Chaos asks of a bot in each world, in minutes at work. */
const CHAOS_MIN = 60;

/** "6 of 60 min in PAPER, 0 of 60 in REPLAY" while Chaos is on and an hour is not full; empty otherwise. */
export function chaosMinutes(row: BotRow): string {
  const one = row.checklist?.items.find((i) => i.n === 1);
  if (!row.chaos || !one || one.ok) return "";
  const done = (n: unknown) => Math.min(CHAOS_MIN, Math.floor(Number(n ?? 0)));
  return `${done(one.paper_min)} of ${CHAOS_MIN} min in PAPER, ${done(one.replay_min)} of ${CHAOS_MIN} in REPLAY`;
}

/** The same for the world the bot is in now: "6 of 60 min". */
export function chaosHere(row: BotRow): string {
  const one = row.checklist?.items.find((i) => i.n === 1);
  if (!row.chaos || row.mode === "live" || !one) return "";
  const n = Math.min(CHAOS_MIN, Math.floor(Number((row.mode === "replay" ? one.replay_min : one.paper_min) ?? 0)));
  return `${n} of ${CHAOS_MIN} min`;
}

/** Why Move to LIVE is off, in the screen's words; empty: it is on. */
export function liveBlockers(row: BotRow): string[] {
  // the checklist is advice and the markets are the person's choice (owner 19.12): only a world that still holds something stops the move
  // (and a token of a pre-release build whose limits nobody has looked at: a 0 there meant something else)
  return [
    ...(tied(row.state) ? ["world not empty"] : []),
    ...(row.limits.unchecked ? ["its limits are not checked"] : []),
  ];
}

/** The checklist items 1 to 5 that are not passed: shown in Move to LIVE, they do not hold the move. */
export function checklistOpen(row: BotRow): number[] {
  return (row.checklist?.items ?? [])
    .filter((i) => i.n <= 5 && !i.ok)
    .map((i) => i.n);
}

/** The three ways to stop a bot, as the server carries them out. */
export const STOPS: readonly {
  id: string;
  label: string;
  body: { flatten: boolean; keep_reduce_only: boolean };
  hold: boolean;
  what: string;
}[] = [
  {
    id: "keep",
    label: "Stop, keep stops",
    body: { flatten: false, keep_reduce_only: true },
    hold: false,
    what: "Its orders are taken off; its reduce-only stops stay and its position stays under them. Exchange insurance stays off while a stop rests.",
  },
  {
    id: "cancel",
    label: "Stop, cancel all",
    body: { flatten: false, keep_reduce_only: false },
    hold: true,
    what: "Every order of the bot is taken off, its stops too; its position stays without a stop.",
  },
  {
    id: "close",
    label: "Stop and close",
    body: { flatten: true, keep_reduce_only: false },
    hold: true,
    // (1.3.0, the list's No. 29) the tokens of a spot pair are no position: the desk does not sell them, its report names them
    what: "Every order is taken off and its position is closed reduce-only, no more than the bot holds. Spot tokens it bought are not sold: the report names them, and they stay in the wallet until you sell them.",
  },
];

/**
 * The report of a stop, in words: never "Stopped" before the exchange confirmed it. `simulated`: a bot in Paper or Replay, where the
 * desk's simulator plays the exchange. `notKept`: the bot is stopped, but the desk could not write the stop in its file, and a restart
 * of KERF would let the bot trade again: the desk's words for that, to be shown as a fault and not as a stop that went well.
 */
export function stopReport(answer: any, simulated = false): { ok: boolean; text: string; notKept?: string } {
  const report = answer?.response?.data ?? answer?.exit_report ?? {};
  if (answer?.status !== "ok" || report.confirmed !== true) {
    const why =
      typeof answer?.response === "string"
        ? answer.response
        : "the exchange did not confirm it";
    return { ok: false, text: `NOT CONFIRMED: ${why}` };
  }
  const canceled = Number(report.orders_canceled ?? 0);
  const closed = (report.closed ?? []).map(
    (c: { coin: string; szi: string }) =>
      `${c.szi.replace(/^-/, "")} ${c.coin} closed`,
  );
  const secs = (Number(report.ms ?? 0) / 1_000).toFixed(1);
  const notKept = typeof answer?.not_kept === "string" && answer.not_kept ? `NOT KEPT: ${answer.not_kept}` : undefined;
  return {
    ok: true,
    text: [
      `Stopped in ${secs} s: ${canceled} order${canceled === 1 ? "" : "s"} canceled`,
      ...closed,
      `nothing left · ${simulated ? "confirmed, simulated" : "confirmed by the exchange"}`,
    ].join(", "),
    ...(notKept ? { notKept } : {}),
  };
}

/**
 * What the Pause button of the bots does, for its hint (the list's Pause all, the chip's Pause bots). A pause holds the proposals
 * of AI agents as well: the ones waiting are cleared and no new one is taken. Nothing on the screen said so (LEDGER 168), and a
 * person who paused their bots found their agent refused.
 */
export function pauseHint(paused: boolean): string {
  return paused
    ? "Resume all bots: they open again, their tasks quote again and new intents are taken. The proposals of AI agents are taken again."
    : "Pause all bots: their resting entries come off the book, their tasks pull their quotes, and no new order or intent is taken. Positions, stops and exits stay. The proposals of AI agents are held as well: the ones waiting are cleared, and no new one is taken until you resume.";
}
