// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desks of several accounts that run in one process, and Copy / Lead between them: what the
// DESKS tab and the header chip show, what the copy form sends, and the settings check that the
// sandbox's simulated core shares, so a setting is refused in the same words by both. No DOM and
// no React in here, so it is tested on its own (tests/desks.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtSignedUsd, fmtUsd, shortAddr } from "./format.ts";
import type { AccountRole, CopyConfig, CopyEvent, CopyDesync, CopyEventKind, CopyFollower, CopyFollowerStatus, CopyGroupLimits, CopyGroupStatus, CopyStatus, DayFigure, DeskPosition, DeskRow, DesksFeed, DeskSummary, ExecMode, GroupAccountDay, GroupOutcome, GroupReport, Network, SavedAccount, SelectAnswer } from "./types";

/** Most followers of one leader (the core's limit). */
export const MAX_FOLLOWERS = 7;
/** The smallest and the largest fixed multiplier a follower may copy with (0.5x, 1x and 2x are the presets). */
export const MIN_FIXED_RATIO = 0.01;
export const MAX_FIXED_RATIO = 10;
/** The largest daily loss limit of a group, in USD (a typo guard, not a recommendation). */
export const MAX_GROUP_LOSS_USD = 100_000_000;
/** The slippage cap of a copied order, in bps. */
export const MIN_SLIPPAGE_BPS = 1;
export const MAX_SLIPPAGE_BPS = 500;
export const DEFAULT_SLIPPAGE_BPS = 30;
/** Copy Stagger, in ms: the pause between one follower's order and the next. Empty is auto: 25 ms from three enabled followers on, none below. */
export const MIN_STAGGER_MS = 0;
export const MAX_STAGGER_MS = 100;
export const AUTO_STAGGER_FROM = 3;
export const AUTO_STAGGER_MS = 25;
/** What the empty field says: the choice the core makes by itself. */
export const STAGGER_AUTO_TEXT = `auto: ${AUTO_STAGGER_MS} ms from ${AUTO_STAGGER_FROM} followers`;
/** What the core says of a Copy Stagger that is not a whole number of ms from 0 to 100. */
export const STAGGER_WORDS = `the Copy Stagger is a whole number of ms, ${MIN_STAGGER_MS} to ${MAX_STAGGER_MS}, or empty for auto`;
/** WebSocket connections one desk holds on Hyperliquid while it runs, and how many the exchange allows one IP address. */
export const WS_PER_DESK = 3;
export const WS_PER_IP = 10;
/**
 * Most desks one process runs at once, the one on screen included: three desks hold 9 of the 10 connections
 * (it was 8 before 1.2.2, up to 24 connections).
 */
export const MAX_DESKS = 3;
/** Why there are no more, in the core's words. */
export const DESKS_LIMIT_WHY = `each desk holds ${WS_PER_DESK} of the ${WS_PER_IP} WebSocket connections Hyperliquid allows one IP address`;
/** Most followers that copy at once: a follower that copies needs a desk of its own, beside the leader's. */
export const MAX_COPYING_FOLLOWERS = MAX_DESKS - 1;
/** Hyperliquid refuses an order under $10. */
export const MIN_COPY_ORDER_USD = 10;

export const isSummary = (row: DeskRow): row is DeskSummary => !("error" in row);

const object = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const number = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const numberOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const KINDS: readonly CopyEventKind[] = ["copied", "skipped", "failed", "stopped", "missed"];

/** A size as the core sends it, a number or a string, as the text it is read from: "" for anything else. */
const sizeText = (value: unknown): string => (typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "");

/** The followers that point the other way from the leader (`copy.desync`); a row without a follower, a market or a size is left out, an older core sends none. */
export function parseDesync(value: unknown): CopyDesync[] {
  const rows: CopyDesync[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const entry = object(item);
    if (!entry || typeof entry.follower !== "string" || typeof entry.coin !== "string" || entry.follower === "" || entry.coin === "") continue;
    const leader = sizeText(entry.leader_szi);
    const follower = sizeText(entry.follower_szi);
    if (leader === "" || follower === "" || !Number.isFinite(Number(leader)) || !Number.isFinite(Number(follower))) continue;
    rows.push({ follower: entry.follower, coin: entry.coin, leader_szi: leader, follower_szi: follower, since_ms: number(entry.since_ms) });
  }
  return rows;
}

/** LONG, SHORT or FLAT, and the size without its sign, for a signed size. */
function sideOf(szi: string): { side: "Long" | "Short" | "Flat"; size: string } {
  const n = Number(szi);
  const size = szi.replace(/^[-+]/, "");
  return { side: n > 0 ? "Long" : n < 0 ? "Short" : "Flat", size: size === "" ? "0" : size };
}

/** What a desync row says: who is on which side of which market, against the leader, or (v1.2.2) who still holds a position on a market the leader has left. `market` is the market as the page names it (HYPE/USDC for @107). */
export function desyncText(row: CopyDesync, market: string): string {
  const follower = sideOf(row.follower_szi);
  const leader = sideOf(row.leader_szi);
  if (leader.side === "Flat") return `Group direction desync: ${shortAddr(row.follower)} is still ${follower.side.toLowerCase()} ${follower.size} ${market} while the leader is flat`;
  return `Group direction desync: ${shortAddr(row.follower)} is ${follower.side.toLowerCase()} ${follower.size} ${market} while the leader is ${leader.side.toLowerCase()} ${leader.size}`;
}

/** The label of the button that closes the follower's side of a desync. */
export const desyncButton = (market: string): string => `Align (close follower's ${market})`;

/** The copy's status as the core sends it; anything that is not one is `null`. */
export function parseCopyStatus(value: unknown): CopyStatus | null {
  const raw = object(value);
  if (!raw) return null;
  const followers: CopyFollowerStatus[] = [];
  for (const item of Array.isArray(raw.followers) ? raw.followers : []) {
    const entry = object(item);
    if (!entry || typeof entry.address !== "string") continue;
    followers.push({
      address: entry.address,
      copied: number(entry.copied),
      skipped: number(entry.skipped),
      failed: number(entry.failed),
      last: textOrNull(entry.last),
      equity_start: numberOrNull(entry.equity_start),
      equity_now: numberOrNull(entry.equity_now),
      stopped: textOrNull(entry.stopped),
      day_pnl_usd: numberOrNull(entry.day_pnl_usd),
    });
  }
  const events: CopyEvent[] = [];
  for (const item of Array.isArray(raw.events) ? raw.events : []) {
    const entry = object(item);
    if (!entry || typeof entry.text !== "string") continue;
    const kind = KINDS.find((known) => known === entry.kind);
    if (!kind) continue;
    events.push({ t_ms: number(entry.t_ms), follower: text(entry.follower), kind, text: entry.text });
  }
  return { running: raw.running === true, leader: text(raw.leader), started_ms: number(raw.started_ms), fills: number(raw.fills), missed: number(raw.missed), followers, events, group: parseGroupStatus(raw.group), ended: textOrNull(raw.ended), report: parseGroupReport(raw.report), desync: parseDesync(raw.desync) };
}

/** What a desk made or lost since the UTC day began, as the core sends it; anything that is not one is `null`. */
export function parseDayFigure(value: unknown): DayFigure | null {
  const raw = object(value);
  if (!raw) return null;
  const realized = numberOrNull(raw.realized_usd);
  const unrealized = numberOrNull(raw.unrealized_usd);
  if (realized === null || unrealized === null) return null;
  const day = numberOrNull(raw.day_start_ms);
  return { realized_usd: realized, unrealized_usd: unrealized, total_usd: realized + unrealized, fills: number(raw.fills), complete: raw.complete === true, ...(day === null ? {} : { day_start_ms: day }) };
}

function parseGroupStatus(value: unknown): CopyGroupStatus | undefined {
  const raw = object(value);
  if (!raw) return undefined;
  const accounts: GroupAccountDay[] = [];
  for (const item of Array.isArray(raw.accounts) ? raw.accounts : []) {
    const entry = object(item);
    if (!entry || typeof entry.address !== "string") continue;
    accounts.push({ address: entry.address, figure: parseDayFigure(entry.figure), error: textOrNull(entry.error) });
  }
  const breach = object(raw.breach);
  return {
    limit_usd: numberOrNull(raw.limit_usd),
    flatten_on_breach: raw.flatten_on_breach !== false,
    total_usd: numberOrNull(raw.total_usd),
    accounts,
    breach: breach && typeof breach.reason === "string" ? { t_ms: number(breach.t_ms), reason: breach.reason, loss_usd: number(breach.loss_usd), limit_usd: number(breach.limit_usd) } : null,
  };
}

/** The report of a cancel / flatten of the whole group; `null` when it is not one. */
export function parseGroupReport(value: unknown): GroupReport | null {
  const raw = object(value);
  if (!raw || !Array.isArray(raw.accounts)) return null;
  const accounts: GroupOutcome[] = [];
  for (const item of raw.accounts) {
    const entry = object(item);
    if (!entry || typeof entry.address !== "string") continue;
    accounts.push({
      address: entry.address,
      name: text(entry.name),
      ok: entry.ok === true,
      settled: entry.settled === true,
      text: text(entry.text),
      engines_stopped: number(entry.engines_stopped),
      orders_cancelled: number(entry.orders_cancelled),
      positions_before: number(entry.positions_before),
      positions_left: numberOrNull(entry.positions_left),
    });
  }
  return { t_ms: number(raw.t_ms), reason: text(raw.reason), flattened: raw.flattened === true, accounts };
}

function parseRow(value: unknown): DeskRow | null {
  const raw = object(value);
  if (!raw || typeof raw.address !== "string") return null;
  const base = { address: raw.address, name: text(raw.name), shown: raw.shown === true };
  if (typeof raw.error === "string") return { ...base, error: raw.error };
  const positions: DeskPosition[] = [];
  for (const item of Array.isArray(raw.positions) ? raw.positions : []) {
    const position = object(item);
    if (position && typeof position.coin === "string") positions.push({ coin: position.coin, szi: typeof position.szi === "number" ? String(position.szi) : text(position.szi, "0"), upnl: numberOrNull(position.upnl) });
  }
  return {
    ...base,
    account: textOrNull(raw.account),
    network: raw.network === "mainnet" ? "mainnet" : ("testnet" as Network),
    exec_mode: raw.exec_mode === "live" ? "live" : ("paper" as ExecMode),
    active: number(raw.active),
    account_value: numberOrNull(raw.account_value),
    upnl: number(raw.upnl),
    positions,
    copy_lead: raw.copy_lead === true,
    ws_connected: raw.ws_connected === true,
    agent: textOrNull(raw.agent),
    agent_approved: typeof raw.agent_approved === "boolean" ? raw.agent_approved : null,
    role: parseRole(raw.role),
    fee_tier: textOrNull(raw.fee_tier) ?? undefined,
    fee_bps: numberOrNull(raw.fee_bps) ?? undefined,
    flattening: raw.flattening === true,
    day: parseDayFigure(raw.day),
  };
}

function parseRole(value: unknown): AccountRole | undefined {
  const raw = object(value);
  if (!raw) return undefined;
  if (raw.kind === "master") return { kind: "master" };
  if (raw.kind === "sub" && typeof raw.master === "string") return { kind: "sub", master: raw.master };
  if (raw.kind === "unsupported") return { kind: "unsupported", reason: text(raw.reason) };
  return { kind: "unknown" };
}

/** `{"t": "desks"}` or the answer of `GET /api/desks`; `null` when it is neither. */
export function parseDesks(value: unknown): DesksFeed | null {
  const raw = object(value);
  if (!raw || !Array.isArray(raw.desks)) return null;
  const desks = raw.desks.map(parseRow).filter((row): row is DeskRow => row !== null);
  return { desks, copy: parseCopyStatus(raw.copy), max_desks: number(raw.max_desks, MAX_DESKS), max_desks_why: text(raw.max_desks_why) || DESKS_LIMIT_WHY };
}

/** Name and short address of a desk, as its row and the switch toasts call it. */
export function deskName(row: Pick<DeskRow, "name" | "address">): string {
  return row.name || shortAddr(row.address);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type CopyRole = "leader" | "follower";

/** Which side of the copy a desk is on; `null` when it takes no part in it. */
export function copyRoleOf(address: string, copy: CopyStatus | null): CopyRole | null {
  if (!copy) return null;
  if (same(copy.leader, address)) return "leader";
  return copy.followers.some((follower) => same(follower.address, address)) ? "follower" : null;
}

/** Why a desk cannot be stopped from the list; `null` when it can. */
export function stopBlocker(row: DeskRow, copy: CopyStatus | null): string | null {
  const role = copyRoleOf(row.address, copy);
  return role ? `This desk is the ${role} of the copy: stop the copy first.` : null;
}

/** Why no further desk can be started; `null` when there is room. */
export function startBlocker(feed: DesksFeed | null): string | null {
  if (!feed) return null;
  return feed.desks.length >= feed.max_desks ? `At most ${feed.max_desks} desks run at once (${feed.max_desks_why}): stop one in the desks list.` : null;
}

/** What the count of desks says when the pointer rests on it: the cap and where it comes from. */
export function desksCapTitle(feed: DesksFeed | null): string {
  const cap = feed?.max_desks ?? MAX_DESKS;
  return `At most ${cap} desks run at once, the one on screen included: ${feed?.max_desks_why ?? DESKS_LIMIT_WHY}. KERF keeps to 9 so that one is left for kerf record or another tool on this machine.`;
}

/**
 * Why a copy with `enabled` followers switched on cannot run (the core's words), `null` when it can: it needs a desk for the leader
 * and one for each of them.
 */
export function copyDesksRefusal(enabled: number, maxDesks = MAX_DESKS, why = DESKS_LIMIT_WHY): string | null {
  if (enabled <= maxDesks - 1) return null;
  return `this copy has ${enabled} followers switched on and needs ${enabled + 1} desks; at most ${maxDesks} desks run at once (${why}): switch followers off until ${maxDesks - 1} are on`;
}

/** The saved accounts that have no desk yet: the ones that can be started in the background. */
export function startable(saved: readonly SavedAccount[], feed: DesksFeed | null): SavedAccount[] {
  const running = (feed?.desks ?? []).map((row) => row.address.toLowerCase());
  return saved.filter((account) => !running.includes(account.address.toLowerCase()));
}

/** The accounts a copy can use: the saved ones, and any desk that runs (a desk is always an account of this network). */
export function copyAccounts(saved: readonly SavedAccount[], feed: DesksFeed | null): SavedAccount[] {
  const accounts = [...saved];
  for (const row of feed?.desks ?? []) {
    if (!accounts.some((account) => same(account.address, row.address))) accounts.push({ name: deskName(row), address: row.address });
  }
  return accounts;
}

/** How many desks run, the one on screen included. */
export function deskCount(feed: DesksFeed | null): number {
  return feed?.desks.length ?? 0;
}

/** A desk in the background trades real orders. */
export function backgroundLive(feed: DesksFeed | null): boolean {
  return (feed?.desks ?? []).some((row) => !row.shown && isSummary(row) && row.exec_mode === "live");
}

export function enginesText(active: number): string {
  return active === 1 ? "1 engine" : `${active} engines`;
}

/** The tooltip of a desk's positions count: one line per position. */
export function positionsTitle(row: DeskSummary): string {
  if (row.positions.length === 0) return "No open position";
  return row.positions.map((position) => `${position.coin} ${position.szi} ${position.upnl == null ? "—" : fmtSignedUsd(position.upnl)}`).join("\n");
}

export interface DesksChip {
  label: string;
  title: string;
  /** a desk in the background is in LIVE */
  live: boolean;
}

/** The header's "N DESKS": there only while more than one desk runs. */
export function desksChip(feed: DesksFeed | null): DesksChip | null {
  const count = deskCount(feed);
  if (!feed || count < 2) return null;
  const live = backgroundLive(feed);
  const parts = feed.desks.map((row) => {
    const mode = isSummary(row) ? row.exec_mode.toUpperCase() : "no answer";
    return `${deskName(row)} (${row.shown ? "on screen, " : ""}${mode}${isSummary(row) && row.active > 0 ? `, ${enginesText(row.active)}` : ""})`;
  });
  return {
    label: `${count} desks`,
    live,
    title: `${count} desks run in this process: ${parts.join("; ")}.${live ? " A desk in the background is in Live: it trades real orders." : ""} Click to open the list.`,
  };
}

/** What is said when the account on screen was switched: the toasts, in order. */
export interface SwitchNote {
  text: string;
  tone: "ok" | "info" | "warn";
}

/** What a desk that left the screen still does, for the toast and the list. */
export function leftWork(active: number, copying: boolean): string {
  const parts: string[] = [];
  if (active > 0) parts.push(`${enginesText(active)} at work`);
  if (copying) parts.push("in the copy");
  return parts.length > 0 ? parts.join(", ") : "its stops and protectors go on";
}

/**
 * The toasts of `POST /api/accounts/select`: the switch itself, the desk that keeps running in the
 * background and the desk that came back. `left` describes the desk that left the screen, from the
 * list as it stood before the switch.
 */
export function switchNotes(answer: SelectAnswer | null | undefined, target: { name: string; address: string }, left: { name: string; active: number; copying: boolean } | null): SwitchNote[] {
  if (answer?.unchanged) return [{ text: `${target.name} is the account on screen already`, tone: "info" }];
  const notes: SwitchNote[] = [];
  notes.push(answer?.resumed ? { text: `Back to ${target.name}: its desk ran in the background`, tone: "ok" } : { text: `Switched to ${target.name} (${shortAddr(target.address)})`, tone: "ok" });
  if (answer?.left_running) {
    const who = left?.name ?? shortAddr(answer.left_running);
    notes.push({ text: `${who} keeps running in the background (${leftWork(left?.active ?? 0, left?.copying ?? false)})`, tone: "info" });
  }
  return notes;
}

// ---------------------------------------------------------------------------------------------
// the settings of the copy: the form's draft, and the check the core makes

/** A follower as the form holds it: every number is the text of its field. */
export interface FollowerDraft {
  address: string;
  mode: "equity" | "fixed";
  /** the fixed ratio, when `mode` is fixed */
  ratio: string;
  maxOrder: string;
  maxPosition: string;
  killLoss: string;
  enabled: boolean;
}

export interface CopyDraft {
  leader: string;
  followers: FollowerDraft[];
  slippage: string;
  /** the group's daily loss limit in USD, empty for none */
  dailyLoss: string;
  /** every account is flattened at the limit, not only cancelled */
  flatten: boolean;
  /** Copy Stagger in ms, empty for auto (an older caller's draft has none: auto) */
  stagger?: string;
}

export function emptyFollower(address = ""): FollowerDraft {
  return { address, mode: "equity", ratio: "1", maxOrder: "", maxPosition: "", killLoss: "", enabled: true };
}

const fieldText = (value: number | null | undefined): string => (value == null ? "" : String(value));

/** The form for a saved setting (or an empty one). */
export function draftOf(config: CopyConfig | null): CopyDraft {
  if (!config) return { leader: "", followers: [], slippage: String(DEFAULT_SLIPPAGE_BPS), dailyLoss: "", flatten: true, stagger: "" };
  return {
    leader: config.leader,
    slippage: String(config.slippage_bps),
    stagger: fieldText(config.stagger_ms),
    dailyLoss: fieldText(config.group?.daily_loss_usd),
    flatten: config.group?.flatten_on_breach !== false,
    followers: config.followers.map((follower) => ({
      address: follower.address,
      mode: follower.sizing.mode,
      ratio: follower.sizing.mode === "fixed" ? String(follower.sizing.value) : "1",
      maxOrder: fieldText(follower.max_order_usd),
      maxPosition: fieldText(follower.max_position_usd),
      killLoss: fieldText(follower.kill_loss_usd),
      enabled: follower.enabled,
    })),
  };
}

/** What the core calls an address in a sentence: `0x1234..abcd`. */
export function shortCopyAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}..${address.slice(-4)}` : address;
}

/** An amount field: empty is none, a number is that number, anything else is not an amount. */
function amountOf(value: string): number | null | "bad" {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : "bad";
}

const LIMITS = [
  ["maxOrder", "max_order_usd", "largest order"],
  ["maxPosition", "max_position_usd", "largest position"],
  ["killLoss", "kill_loss_usd", "loss limit"],
] as const;

/** The settings the form describes, or what is wrong with a field before anything is sent. */
export function configOf(draft: CopyDraft): { config: CopyConfig } | { error: string } {
  if (!draft.leader) return { error: "choose the leader" };
  const slippage = Number(draft.slippage.trim() === "" ? NaN : draft.slippage);
  if (!Number.isFinite(slippage)) return { error: `the slippage cap is ${MIN_SLIPPAGE_BPS} to ${MAX_SLIPPAGE_BPS} bps` };
  const followers: CopyFollower[] = [];
  for (const [index, row] of draft.followers.entries()) {
    if (!row.address) return { error: `choose the account of follower ${index + 1}` };
    const who = shortCopyAddress(row.address.toLowerCase());
    const follower: CopyFollower = { address: row.address, sizing: { mode: "equity" }, enabled: row.enabled };
    if (row.mode === "fixed") {
      const ratio = amountOf(row.ratio);
      if (typeof ratio !== "number") return { error: `${who}: a fixed multiplier is from ${MIN_FIXED_RATIO} to ${MAX_FIXED_RATIO}` };
      follower.sizing = { mode: "fixed", value: ratio };
    }
    for (const [field, key, what] of LIMITS) {
      const value = amountOf(row[field]);
      if (value === "bad") return { error: `${who}: the ${what} is a positive amount in USD, or empty` };
      follower[key] = value;
    }
    followers.push(follower);
  }
  // a draft without the group fields (an older caller) has no shared limit and flattens
  const loss = amountOf(draft.dailyLoss ?? "");
  if (loss === "bad") return { error: GROUP_LOSS_WORDS };
  // an empty Copy Stagger stays null: the core chooses (auto)
  const stagger = amountOf(draft.stagger ?? "");
  if (stagger === "bad" || (stagger !== null && !validStagger(stagger))) return { error: STAGGER_WORDS };
  return { config: { leader: draft.leader, followers, slippage_bps: slippage, stagger_ms: stagger, group: { daily_loss_usd: loss, flatten_on_breach: draft.flatten !== false } } };
}

/** A Copy Stagger the core takes: a whole number of ms from 0 to 100. */
export function validStagger(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_STAGGER_MS && value <= MAX_STAGGER_MS;
}

/** The pause between one follower's order and the next, as the core resolves it: the set one, else auto (25 ms from three enabled followers on). */
export function staggerMs(stagger: number | null | undefined, enabledFollowers: number): { ms: number; auto: boolean } {
  if (stagger != null) return { ms: stagger, auto: false };
  return { ms: enabledFollowers >= AUTO_STAGGER_FROM ? AUTO_STAGGER_MS : 0, auto: true };
}

/** One short line for the Copy Stagger field: what it comes to with the followers that are on. */
export function staggerLine(stagger: number | null | undefined, enabledFollowers: number): string {
  const now = staggerMs(stagger, enabledFollowers);
  const followers = `${enabledFollowers} follower${enabledFollowers === 1 ? "" : "s"}`;
  if (!now.auto) return now.ms === 0 ? "no pause between followers' orders" : `${now.ms} ms between followers' orders`;
  return now.ms === 0 ? `auto: no pause with ${followers} (from ${AUTO_STAGGER_FROM}: ${AUTO_STAGGER_MS} ms)` : `auto: ${now.ms} ms between followers' orders with ${followers}`;
}

/** What the core says of a group limit that is not an amount. */
export const GROUP_LOSS_WORDS = "the group's daily loss limit is a positive amount in USD, or empty";

/** The group's limits of a setting: an older one has none, which is no shared limit and flattening on. */
export function groupOf(config: Pick<CopyConfig, "group">): CopyGroupLimits {
  return { daily_loss_usd: config.group?.daily_loss_usd ?? null, flatten_on_breach: config.group?.flatten_on_breach !== false };
}

/** What a follower's settings come to, to tell two forms of the same settings apart from a change. */
function followerKey(follower: CopyFollower): string {
  const sizing = follower.sizing.mode === "fixed" ? `fixed ${follower.sizing.value}` : "equity";
  return [follower.address.toLowerCase(), sizing, follower.max_order_usd ?? "", follower.max_position_usd ?? "", follower.kill_loss_usd ?? "", follower.enabled].join("|");
}

/** The two settings are the same: addresses in any letter case, a limit that is empty or missing alike. */
export function sameConfig(a: CopyConfig, b: CopyConfig): boolean {
  const [ga, gb] = [groupOf(a), groupOf(b)];
  return a.leader.toLowerCase() === b.leader.toLowerCase() && a.slippage_bps === b.slippage_bps && (a.stagger_ms ?? null) === (b.stagger_ms ?? null) && ga.daily_loss_usd === gb.daily_loss_usd && ga.flatten_on_breach === gb.flatten_on_breach && a.followers.length === b.followers.length && a.followers.every((follower, index) => followerKey(follower) === followerKey(b.followers[index]));
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** An account address in the one form the core keeps (lower case), or the core's words for what it is not. */
export function addressOf(value: string): { address: string } | { error: string } {
  const trimmed = value.trim();
  if (ADDRESS.test(trimmed)) return { address: trimmed.toLowerCase() };
  return { error: `${JSON.stringify(value.slice(0, 64))} is not an account address` };
}

/**
 * The check the core makes of copy settings before it keeps them, in its words: the addresses in
 * one form (lower case), one leader and 1 to 7 followers that are all saved accounts, nobody twice,
 * a multiplier from 0.01 to 10, positive limits, a slippage cap of 1 to 500 bps, a group limit that
 * is a positive amount or none. `saved`: the accounts saved on this network.
 */
export function checkCopyConfig(config: CopyConfig, saved: readonly string[]): { config: CopyConfig } | { error: string } {
  const leader = addressOf(config.leader);
  if ("error" in leader) return leader;
  if (config.followers.length < 1 || config.followers.length > MAX_FOLLOWERS) {
    return { error: `a leader has 1 to ${MAX_FOLLOWERS} followers, these settings ${config.followers.length}` };
  }
  if (!(config.slippage_bps >= MIN_SLIPPAGE_BPS && config.slippage_bps <= MAX_SLIPPAGE_BPS)) {
    return { error: `the slippage cap is ${MIN_SLIPPAGE_BPS} to ${MAX_SLIPPAGE_BPS} bps` };
  }
  const stagger = config.stagger_ms ?? null;
  if (stagger !== null && !validStagger(stagger)) return { error: STAGGER_WORDS };
  const group = groupOf(config);
  if (group.daily_loss_usd !== null && !(Number.isFinite(group.daily_loss_usd) && group.daily_loss_usd > 0 && group.daily_loss_usd <= MAX_GROUP_LOSS_USD)) return { error: GROUP_LOSS_WORDS };
  const known = (address: string) => saved.some((item) => same(item, address));
  if (!known(leader.address)) return { error: `the leader ${shortCopyAddress(leader.address)} is not a saved account of this network` };
  const followers: CopyFollower[] = [];
  for (const follower of config.followers) {
    const checked = addressOf(follower.address);
    if ("error" in checked) return checked;
    const address = checked.address;
    if (address === leader.address) return { error: "the leader cannot follow itself" };
    if (followers.some((item) => item.address === address)) return { error: `${shortCopyAddress(address)} follows twice` };
    if (!known(address)) return { error: `the follower ${shortCopyAddress(address)} is not a saved account of this network` };
    if (follower.sizing.mode === "fixed") {
      const ratio = follower.sizing.value;
      if (!(Number.isFinite(ratio) && ratio >= MIN_FIXED_RATIO && ratio <= MAX_FIXED_RATIO)) return { error: `${shortCopyAddress(address)}: a fixed multiplier is from ${MIN_FIXED_RATIO} to ${MAX_FIXED_RATIO}` };
    }
    for (const [, key, what] of LIMITS) {
      const value = follower[key];
      if (value != null && !(Number.isFinite(value) && value > 0)) return { error: `${shortCopyAddress(address)}: the ${what} is a positive amount in USD, or empty` };
    }
    followers.push({ ...follower, address });
  }
  return { config: { leader: leader.address, followers, slippage_bps: config.slippage_bps, stagger_ms: stagger, group } };
}

// ---------------------------------------------------------------------------------------------
// what the copy's status shows

/** "12 copied · 3 skipped · 0 failed" */
export function followerCounts(status: Pick<CopyFollowerStatus, "copied" | "skipped" | "failed">): string {
  return `${status.copied} copied · ${status.skipped} skipped · ${status.failed} failed`;
}

/** "$1,000.00 → $1,012.40 (+$12.40)"; a figure the desk has not read yet is a dash. */
export function equityMove(start: number | null, now: number | null): string {
  if (start == null && now == null) return "—";
  const move = start != null && now != null ? ` (${fmtSignedUsd(now - start)})` : "";
  return `${start == null ? "—" : fmtUsd(start)} → ${now == null ? "—" : fmtUsd(now)}${move}`;
}

/** The way a follower left the copy: "OUT: equity fell $12.00 since copying started (limit $10.00)". */
export function outText(status: Pick<CopyFollowerStatus, "stopped">): string | null {
  return status.stopped ? `Out: ${status.stopped}` : null;
}

/**
 * An event of the copy as a sentence. The core words an order it sent as the list it sent
 * (`sent [{"limit_px":"1601.2","reduce_only":true,"size":"0.5"}]`): shown as "sent 0.5 reduce-only
 * no worse than 1601.2". Anything else is shown as it is.
 */
export function copyEventText(event: Pick<CopyEvent, "kind" | "text">): string {
  // an order the desk cut says so beside what went out: `sent [...] (cut: clipped by ...)`
  const cut = /^(sent \[.*\]) \(cut: (.*)\)$/.exec(event.text);
  if (cut) {
    const sent = copyEventText({ kind: event.kind, text: cut[1] });
    return sent === cut[1] ? event.text : `${sent} (cut: ${cut[2]})`;
  }
  const match = /^(sent|nothing sent: ) ?(\[.*\])$/.exec(event.text);
  if (!match) return event.text;
  let list: unknown;
  try {
    list = JSON.parse(match[2]);
  } catch {
    return event.text;
  }
  if (!Array.isArray(list)) return event.text;
  if (match[1] === "sent") {
    const orders = list.map(object).filter((order): order is Record<string, unknown> => order !== null && order.size !== undefined);
    if (orders.length === 0) return event.text;
    return `sent ${orders.map((order) => `${String(order.size)}${order.reduce_only === true ? " reduce-only" : " open"}${order.limit_px === undefined ? "" : ` no worse than ${String(order.limit_px)}`}`).join(" + ")}`;
  }
  const reasons = list.filter((item): item is string => typeof item === "string");
  return reasons.length > 0 ? `nothing sent: ${reasons.join("; ")}` : event.text;
}

/** The desks of a copy and the mode each trades in, for the confirmation that starts it. */
export function copyModes(config: Pick<CopyConfig, "leader" | "followers">, feed: DesksFeed | null): { live: string[]; paper: string[] } {
  const addresses = [config.leader, ...config.followers.filter((follower) => follower.enabled).map((follower) => follower.address)];
  const live: string[] = [];
  const paper: string[] = [];
  for (const address of addresses) {
    const row = (feed?.desks ?? []).find((desk) => same(desk.address, address));
    if (!row || !isSummary(row)) continue;
    (row.exec_mode === "live" ? live : paper).push(deskName(row));
  }
  return { live, paper };
}

/** The words of the confirmation that starts a copy. */
export function copyStartWarning(modes: { live: string[]; paper: string[] }): string[] {
  const lines: string[] = [];
  if (modes.live.length > 0) {
    lines.push(`These desks are in Live and trade real orders on Hyperliquid: ${modes.live.join(", ")}.`);
    lines.push("Every fill of the leader sends an IOC order on each follower's account, with real money, until you press Stop.");
  } else {
    lines.push("Every desk of this copy is in Paper: the copied orders are simulated.");
  }
  if (modes.paper.length > 0 && modes.live.length > 0) lines.push(`In Paper, simulated: ${modes.paper.join(", ")}.`);
  lines.push("Copying is off at every start of KERF.");
  return lines;
}

/** Under the group's daily loss limit while the limit is set and Flatten every account at the limit is off: what the limit does then. */
export const FLATTEN_OFF_HINT = "Limit pauses new copies only: existing open positions stay open until flattened";

/** What each part of the copy does, for the tooltips of the form. */
export const COPY_HELP = {
  desks: `A follower that copies needs a desk of its own, and at most ${MAX_DESKS} desks run at once (${DESKS_LIMIT_WHY}): the leader and ${MAX_COPYING_FOLLOWERS} followers copy at a time, the others stay in the settings switched off.`,
  fills: "The leader's fills are mirrored, not its positions: a follower never gets the same move twice.",
  sizing: "A follower's order is the fill's closing part (reduce-only, never more than the follower holds) plus the fill's opening part, times its multiplier: 0.5x, 1x or 2x (or one of your own, 0.01 to 10), or its equity over the leader's (Equity).",
  limits: "An order is clipped by the follower's cap per trade and largest position. Under $10 it is skipped, and the log says so.",
  group: "One daily loss limit for the leader and every follower together, counted from the start of the UTC day (realized after fees plus unrealized). When it is reached copying stops, every account cancels its orders and, if you leave it on, flattens.",
  slippage: "Each copied order is an IOC within this many bps of the touch. Fills of one burst of the leader's IOC are copied as one order.",
  stagger: `Copy Stagger: a pause, ${MIN_STAGGER_MS} to ${MAX_STAGGER_MS} ms, between one follower's order and the next, so the followers do not all hit the book and the IP address's request budget at the same instant. Empty is auto: ${AUTO_STAGGER_MS} ms from ${AUTO_STAGGER_FROM} enabled followers on, none below.`,
  burst: "Followers copying into a thin book move the price against each other (self-slippage), and every account run from this machine shares one IP address's request limit (1200 weight a minute). Copy Stagger spreads that burst.",
  loss: "A follower that lost more than its loss limit since the start, by its equity or by its trades, copies no new entries: it still closes when the leader closes. The others go on.",
  isolation: "One follower's refusal or absence changes nothing for the others.",
} as const;
