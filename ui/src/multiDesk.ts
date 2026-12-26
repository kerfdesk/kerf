// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Multi-Account Desk: one leader mirrored on up to seven local follower accounts, each through its own
// desk and its own verified Trade-only agent. What is decided here, with no DOM and no React so it is
// tested on its own (tests/multi-desk.test.mjs): whether any of it shows at all, how a follower's sizing is
// chosen, what an account lacks before it may be armed (the core makes the same check in
// crates/kerf/src/desks_group.rs and refuses in the same words), how the preview and the group's day read,
// and what FLATTEN ALL ACCOUNTS says it will do and did.

// with its extension, so node --test loads this module as it is
import { deskName, isSummary, shortCopyAddress, type FollowerDraft } from "./desks.ts";
import { fmtSignedUsd, fmtUsd } from "./format.ts";
import { positiveNumber, toNumber } from "./unifiedAccount.ts";
import type { CopyConfig, CopyPreview, CopyStatus, DeskRow, DeskSummary, DesksFeed, GroupOutcome, GroupReport, PreviewOrder, PreviewRow, PreviewVerdict, SavedAccount } from "./types";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const object = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

// ---------------------------------------------------------------------------------------------
// who sees any of this

/**
 * Whether the Multi-Account Desk exists on this page: with one saved wallet there is nothing to mirror
 * onto, so no tab, no palette entry and no empty panel show. Two saved accounts (or two desks that
 * already run) bring it in.
 */
export function multiAccountVisible(saved: readonly SavedAccount[] | undefined, feed: DesksFeed | null): boolean {
  return (saved?.length ?? 0) >= 2 || (feed?.desks.length ?? 0) >= 2;
}

// ---------------------------------------------------------------------------------------------
// how a follower is sized

/** The multipliers of the one-click choices; anything else is a custom one. */
export const MULTIPLIER_PRESETS = ["0.5", "1", "2"] as const;

export type SizingChoice = (typeof MULTIPLIER_PRESETS)[number] | "custom" | "equity";

/** Which choice a follower's form is on: a preset, its own multiplier, or the share of equity. */
export function sizingChoice(row: Pick<FollowerDraft, "mode" | "ratio">): SizingChoice {
  if (row.mode === "equity") return "equity";
  const value = Number(row.ratio.trim());
  const preset = MULTIPLIER_PRESETS.find((p) => Number(p) === value);
  return row.ratio.trim() !== "" && preset ? preset : "custom";
}

/** The change of a follower's form that a choice makes. Custom keeps the number that was there. */
export function choose(row: Pick<FollowerDraft, "mode" | "ratio">, choice: SizingChoice): Partial<FollowerDraft> {
  if (choice === "equity") return { mode: "equity" };
  if (choice === "custom") {
    // a multiplier of its own stays as it is; from a preset or the equity share it starts at 1.5, which no preset is
    const keep = row.mode === "fixed" && sizingChoice(row) === "custom" && row.ratio.trim() !== "";
    return { mode: "fixed", ratio: keep ? row.ratio : "1.5" };
  }
  return { mode: "fixed", ratio: choice };
}

/** "0.5x", "1.25x" or "equity share": the sizing in one word, for a row's title. */
export function sizingWord(row: Pick<FollowerDraft, "mode" | "ratio">): string {
  if (row.mode === "equity") return "equity share";
  const value = Number(row.ratio.trim());
  return Number.isFinite(value) ? `${Number(value.toFixed(4))}x` : "?";
}

// ---------------------------------------------------------------------------------------------
// what an account needs before it is armed

export type LackKind = "no_desk" | "agent_key" | "agent_unverified" | "agent_not_approved" | "role";

/** One thing an account lacks, in the words the core's refusal uses. */
export interface Lack {
  address: string;
  what: LackKind;
  text: string;
}

const STEP = "Setup, Account & Mode, step 2";

/**
 * What a desk's row says the account lacks before the group may send real orders through it. A desk in PAPER sends
 * no real order and needs no agent. A LIVE desk needs its own agent key on this machine and the exchange's word that
 * the agent is approved for this account. The same rules and words as `lacks` in crates/kerf/src/desks_group.rs.
 */
export function lacksOf(row: DeskRow, name: string): Lack[] {
  const who = `${name} (${shortCopyAddress(row.address)})`;
  if (!isSummary(row)) return [{ address: row.address, what: "no_desk", text: `${who}: its desk did not answer (${row.error})` }];
  const lack = (what: LackKind, text: string): Lack => ({ address: row.address, what, text });
  const out: Lack[] = [];
  if (row.role?.kind === "unsupported") out.push(lack("role", `${who}: ${row.role.reason || "this kind of account cannot trade through an agent"}`));
  if (row.exec_mode !== "live") return out;
  if (row.agent == null) out.push(lack("agent_key", `${who}: no agent key of its own on this machine. Open ${STEP} (Trade-only agent) for this account`));
  else if (row.agent_approved === false) out.push(lack("agent_not_approved", `${who}: its agent is not approved for this account. Approve it in ${STEP}`));
  else if (row.agent_approved == null) out.push(lack("agent_unverified", `${who}: its agent is not verified yet (Hyperliquid has not answered). Wait a moment, or open ${STEP}`));
  return out;
}

/** The accounts of a copy that have to be ready: the leader and every follower that is on. */
export function armedAddresses(config: Pick<CopyConfig, "leader" | "followers">): string[] {
  return [config.leader, ...config.followers.filter((follower) => follower.enabled).map((follower) => follower.address)];
}

/** What every account that is to take part lacks: no desk, or what `lacksOf` says. */
export function groupLacks(config: Pick<CopyConfig, "leader" | "followers">, feed: DesksFeed | null, saved: readonly SavedAccount[]): Lack[] {
  const out: Lack[] = [];
  for (const address of armedAddresses(config)) {
    const row = feed?.desks.find((desk) => same(desk.address, address));
    const name = row ? deskName(row) : (saved.find((account) => same(account.address, address))?.name ?? shortCopyAddress(address));
    if (!row) out.push({ address, what: "no_desk", text: `${name} (${shortCopyAddress(address)}): no desk runs for this account. Start it in the background first` });
    else out.push(...lacksOf({ ...row, name }, name));
  }
  return out;
}

/** The core's refusal of a start, from the lacks: one sentence each. */
export function armingRefusal(lacks: readonly Lack[]): string | null {
  return lacks.length === 0 ? null : `copying is not armed: ${lacks.map((lack) => lack.text).join("; ")}`;
}

/** Which step of Setup fixes a lack, as the palette and the Setup link name it (`openSetupOn(tab, control)`); none for a desk that does not run. */
export function setupStepOf(kind: LackKind): { tab: "account"; control: string } | null {
  return kind === "no_desk" ? null : { tab: "account", control: kind === "role" ? "connect-wallet" : "agent" };
}

/** The line a follower's row shows beside its name: what the account is ready for, or what is missing. */
export interface ReadyState {
  kind: "ready" | "paper" | "lacks" | "no_desk" | "off";
  label: string;
  title: string;
}

export function readyState(enabled: boolean, row: DeskRow | undefined, name: string): ReadyState {
  if (!enabled) return { kind: "off", label: "Off", title: "Left out of the copy by its switch" };
  if (!row) return { kind: "no_desk", label: "No desk", title: `${name} has no desk running: start it in the background` };
  const lacks = lacksOf(row, name);
  if (lacks.length > 0) {
    const first = lacks[0];
    const label = first.what === "agent_key" ? "No agent" : first.what === "agent_not_approved" ? "Agent not approved" : first.what === "agent_unverified" ? "Agent not verified" : first.what === "role" ? "Cannot trade" : "No answer";
    return { kind: "lacks", label, title: lacks.map((lack) => lack.text).join("\n") };
  }
  if (!isSummary(row)) return { kind: "no_desk", label: "No answer", title: "its desk did not answer" };
  return row.exec_mode === "live" ? { kind: "ready", label: "Live · verified", title: "Its own agent is approved for this account: real orders" } : { kind: "paper", label: "Paper", title: "Simulated: this desk sends no real order, so it needs no agent" };
}

// ---------------------------------------------------------------------------------------------
// equity

/**
 * What a desk's account holds, from its row: the core's `equity_usd` (both wallets, a unified balance once) when it sends one, else `account_value`,
 * which the core already reads in the account's mode (a unified account's is its spot USDC). Null while neither is read: never zero.
 */
export function deskEquity(row: Pick<DeskSummary, "account_value" | "equity_usd">): number | null {
  const given = toNumber(row.equity_usd);
  return given !== null ? given : toNumber(row.account_value);
}

/** The Equity cell of a desk: the figure, or a dash while it is not read. */
export function deskEquityText(row: Pick<DeskSummary, "account_value" | "equity_usd">): string {
  return fmtUsd(deskEquity(row));
}

/** What the tooltip of that cell says: the figure's meaning, or why there is none. */
export function deskEquityTitle(row: Pick<DeskSummary, "account_value" | "equity_usd">): string {
  const value = deskEquity(row);
  if (value === null) return "the desk has not read this account's balance yet";
  return value > 0 ? "Equity as the desk reads it for the account's mode: a unified account's is its spot USDC, counted once" : "The balance the desk read is $0.00";
}

/**
 * The line of the preview about the leader's equity, which an "Equity %" follower is sized by: the figure, or why an equity share cannot
 * be worked out (never a share of a missing or zero equity).
 */
export function leaderEquityLine(leaderEquity: number | null | undefined): string {
  const value = positiveNumber(leaderEquity);
  if (value !== null) return `Leader's equity ${fmtUsd(value)}: an Equity % follower copies the fill times its own equity over this`;
  return leaderEquity == null ? "Leader's equity not read yet: an Equity % follower sends nothing until it is" : "Leader's equity is $0.00: an Equity % follower has no share of nothing and sends nothing";
}

// ---------------------------------------------------------------------------------------------
// the group's day

/** What an account made or lost today: the copy's figure when it runs, else the one on the account's row of the list; `null` when none was read. */
export function todayOf(address: string, status: CopyStatus | null, feed: DesksFeed | null): number | null {
  const fromCopy = status?.followers.find((follower) => same(follower.address, address))?.day_pnl_usd;
  if (fromCopy != null) return fromCopy;
  const row = feed?.desks.find((desk) => same(desk.address, address));
  return row && isSummary(row) ? (row.day?.total_usd ?? null) : null;
}

/** "-$12.30" / "+$4.00": what an account or the group made today. */
export function dayText(total: number | null | undefined): string {
  return total == null ? "—" : fmtSignedUsd(total);
}

export type GroupTone = "ok" | "warn" | "breach" | "quiet";

/** The group's day against its limit: the words, how much of the limit is used (0 to 1) and a tone. */
export function groupReadout(limit: number | null, total: number | null): { text: string; used: number | null; tone: GroupTone } {
  // a limit that is no amount above zero is no limit (a share of it would be NaN or Infinity)
  if (limit != null && !(Number.isFinite(limit) && limit > 0)) limit = null;
  if (total != null && !Number.isFinite(total)) total = null;
  if (total == null) return { text: limit == null ? "no shared limit" : `limit ${fmtUsd(limit)} · not read yet`, used: null, tone: "quiet" };
  if (limit == null) return { text: `today ${dayText(total)} · no shared limit`, used: null, tone: "quiet" };
  const used = Math.max(0, Math.min(1, -total / limit));
  const tone: GroupTone = -total >= limit ? "breach" : used >= 0.7 ? "warn" : "ok";
  return { text: `today ${dayText(total)} of a ${fmtUsd(limit)} limit (${Math.round(used * 100)}% used)`, used, tone };
}

// ---------------------------------------------------------------------------------------------
// the preview

const VERDICTS: readonly PreviewVerdict[] = ["sends", "cut", "nothing", "held", "off", "no_desk", "error"];

function parseOrder(value: unknown): PreviewOrder | null {
  const raw = object(value);
  if (!raw || typeof raw.size !== "string") return null;
  return { size: raw.size, reduce_only: raw.reduce_only === true, notional_usd: typeof raw.notional_usd === "number" ? raw.notional_usd : 0 };
}

function parseRow(value: unknown): PreviewRow | null {
  const raw = object(value);
  if (!raw || typeof raw.address !== "string") return null;
  const verdict = VERDICTS.find((v) => v === raw.verdict) ?? "error";
  const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
  return {
    address: raw.address,
    name: typeof raw.name === "string" ? raw.name : "",
    enabled: raw.enabled !== false,
    verdict,
    ratio: typeof raw.ratio === "number" ? raw.ratio : undefined,
    ratio_words: typeof raw.ratio_words === "string" ? raw.ratio_words : undefined,
    orders: (Array.isArray(raw.orders) ? raw.orders : []).map(parseOrder).filter((order): order is PreviewOrder => order !== null),
    skipped: texts(raw.skipped),
    held_back: typeof raw.held_back === "string" ? raw.held_back : null,
    fee_bps: typeof raw.fee_bps === "number" ? raw.fee_bps : undefined,
    fee_tier: typeof raw.fee_tier === "string" ? raw.fee_tier : undefined,
    mid: typeof raw.mid === "number" ? raw.mid : undefined,
    exec_mode: raw.exec_mode === "live" ? "live" : raw.exec_mode === "paper" ? "paper" : undefined,
    note: typeof raw.note === "string" ? raw.note : null,
  };
}

/** The answer of `POST /api/copy/preview`; `null` when it is not one. */
export function parsePreview(value: unknown): CopyPreview | null {
  const raw = object(value);
  const fill = object(raw?.fill);
  if (!raw || !fill || !Array.isArray(raw.rows)) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    source: raw.source === "example" ? "example" : "last fill",
    leader: typeof raw.leader === "string" ? raw.leader : "",
    leader_equity: toNumber(raw.leader_equity),
    fill: { coin: typeof fill.coin === "string" ? fill.coin : "", is_buy: fill.is_buy !== false, sz: n(fill.sz), reduce: n(fill.reduce), open: n(fill.open), px: n(fill.px), spot: fill.spot === true, start_position: n(fill.start_position) },
    rows: raw.rows.map(parseRow).filter((row): row is PreviewRow => row !== null),
  };
}

const num = (value: number) => String(Number(value.toFixed(8)));

/** "BUY 2 SOAK2 (the leader's last fill): 0 closes, 2 opens". */
export function previewTitle(preview: CopyPreview, name: string): string {
  const { fill } = preview;
  const side = fill.is_buy ? "Buy" : "Sell";
  const source = preview.source === "example" ? "example" : "the leader's last fill";
  const parts = [fill.reduce > 0 ? `${num(fill.reduce)} closes` : "", fill.open > 0 ? `${num(fill.open)} opens` : ""].filter(Boolean).join(", ");
  return `${side} ${num(fill.sz)} ${name} (${source})${parts ? `: ${parts}` : ""}`;
}

export const VERDICT_WORDS: Record<PreviewVerdict, string> = {
  sends: "Sends",
  cut: "Sends, cut",
  nothing: "Sends nothing",
  held: "Held back",
  off: "Off",
  no_desk: "No desk",
  error: "Refused",
};

/** One order of a follower: "Buys 0.81 open ($19.93)" or "Sells 1 reduce-only ($24.60)". */
export function orderText(order: PreviewOrder, isBuy: boolean): string {
  return `${isBuy ? "Buys" : "Sells"} ${order.size} ${order.reduce_only ? "reduce-only" : "open"} (${fmtUsd(order.notional_usd)})`;
}

/** What a row of the preview says in one line: its orders, or why it has none. */
export function rowSummary(row: PreviewRow, isBuy: boolean): string {
  if (row.orders.length > 0) return row.orders.map((order) => orderText(order, isBuy)).join(" + ");
  return row.note ?? (row.skipped.length > 0 ? "nothing is sent" : "nothing to send");
}

/** Why: the follower's share, what was cut or dropped, what holds the order back, and the fee its own tier puts on it. */
export function rowReasons(row: PreviewRow): string[] {
  const out: string[] = [];
  if (row.ratio_words) out.push(`Sizing: ${row.ratio_words}`);
  out.push(...row.skipped);
  if (row.held_back) out.push(`Held back: ${row.held_back}`);
  if (row.fee_bps != null && row.orders.length > 0) out.push(`Fee: ${row.fee_bps === 0 ? "no builder fee" : `${num(row.fee_bps)} bps builder fee`}${row.fee_tier ? ` (its own ${row.fee_tier} tier)` : ""}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// FLATTEN ALL ACCOUNTS

/** What the question of Start copying says when the core holds other settings than the ones it lists. */
export const COPY_CHANGED = "The copy settings were changed elsewhere since this question opened. Nothing was started. The question shows them as they are now: read it again, then start.";

/** Whether two answers of the core are the same copy settings: the leader, each follower with its switch and its limits, the slippage, the stagger and the group's limits. */
export function sameCopyConfig(a: CopyConfig | null, b: CopyConfig | null): boolean {
  if (a === null || b === null) return a === b;
  const shape = (config: CopyConfig) =>
    JSON.stringify({
      leader: config.leader.toLowerCase(),
      followers: config.followers.map((follower) => ({ ...follower, address: follower.address.toLowerCase() })),
      slippage_bps: config.slippage_bps,
      stagger_ms: config.stagger_ms ?? null,
      group: config.group ?? null,
    });
  return shape(a) === shape(b);
}

/** An account the emergency button will flatten, with what it holds now (the confirmation lists them). */
export interface FlattenTarget {
  address: string;
  name: string;
  positions: number;
  /** the account's desk is in LIVE: real orders */
  live: boolean;
  off: boolean;
}

/**
 * The accounts FLATTEN ALL ACCOUNTS closes: the leader and every follower of the copy (the ones switched off too: it is an
 * emergency button), among the desks that run; with no settings, every desk that runs. The core picks the same group.
 */
export function flattenTargets(config: Pick<CopyConfig, "leader" | "followers"> | null, feed: DesksFeed | null): FlattenTarget[] {
  const rows = feed?.desks ?? [];
  const wanted = config ? [{ address: config.leader, off: false }, ...config.followers.map((follower) => ({ address: follower.address, off: !follower.enabled }))] : rows.map((row) => ({ address: row.address, off: false }));
  const targets: FlattenTarget[] = [];
  for (const item of wanted) {
    const row = rows.find((desk) => same(desk.address, item.address));
    if (!row || targets.some((target) => same(target.address, item.address))) continue;
    targets.push({ address: row.address, name: deskName(row), positions: isSummary(row) ? row.positions.length : 0, live: isSummary(row) && row.exec_mode === "live", off: item.off });
  }
  return targets;
}

/** The confirmation's lines: what is about to happen, account by account. */
export function flattenWarning(targets: readonly FlattenTarget[]): string[] {
  const lines = ["Copying stops. Then every account below cancels its resting orders and closes its positions with reduce-only orders, all at once, each through its own desk and its own guards."];
  if (targets.some((target) => target.live)) lines.push("A desk in Live sends real orders to Hyperliquid.");
  lines.push("The stops and targets of a closed position go with it. One account that refuses or does not answer never holds up the others: the report says what each did.");
  return lines;
}

/** The list is read again when the pointer or the keyboard comes to the button and when the question opens: one older than this was not renewed. */
export const FLATTEN_LIST_FRESH_MS = 10_000;

/** The older of the two moments the list is made of: the group's settings as the page read them, the desks as KERF pushed them. `null`: one is missing. */
export function flattenListAt(settingsAt: number | null, desksAt: number | null): number | null {
  return settingsAt === null || desksAt === null ? null : Math.min(settingsAt, desksAt);
}

/**
 * As of when the list in the question is. Who is in the group is what the page last read of the group's settings, and each account's
 * positions are what KERF last pushed; KERF flattens the group as it has it at the press, and the report names each account. A list that
 * was not renewed (`heard` false: the page has lost KERF; or the read did not come) says how old it is. `clock` writes a moment as the
 * desk's clock does.
 */
export function flattenListAsOf(at: number | null, now: number, clock: (ms: number) => string, heard: boolean): { text: string; old: boolean; /** beside the button, when the page has lost KERF */ short: string } {
  const does = "KERF flattens the group as it has it when you press: the report names each account.";
  if (at === null) return { text: `This page has not read the group from KERF yet: the list may be incomplete. ${does}`, old: true, short: "group not read yet" };
  const age = Math.max(0, now - at);
  if (heard && age <= FLATTEN_LIST_FRESH_MS) return { text: `The list as read from KERF at ${clock(at)}. ${does}`, old: false, short: "" };
  const seconds = Math.round(age / 1000);
  const ago = seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
  return {
    text: `The list is ${ago} old (read from KERF at ${clock(at)})${heard ? "" : ", and this page does not hear KERF now"}: accounts and positions may have changed since. ${does}`,
    old: true,
    short: `list ${ago} old`,
  };
}

export function targetLine(target: FlattenTarget): string {
  const held = target.positions === 0 ? "no open position" : target.positions === 1 ? "1 open position" : `${target.positions} open positions`;
  return `${target.name} · ${held}${target.live ? " · Live" : " · Paper"}${target.off ? " · switched off in the copy" : ""}`;
}

/** The headline of a report: how many accounts took the order and how many are flat. */
export function reportHeadline(report: GroupReport): string {
  const ok = report.accounts.filter((account) => account.ok).length;
  const settled = report.accounts.filter((account) => account.settled).length;
  const total = report.accounts.length;
  const what = report.flattened ? "flattened" : "cancelled";
  const noun = total === 1 ? "account" : "accounts";
  return report.flattened ? `${report.reason}: ${ok} of ${total} ${noun} took the order, ${settled} seen flat` : `${report.reason}: ${what} on ${ok} of ${total} ${noun}`;
}

/** One account's line in the report. */
export function outcomeLine(outcome: GroupOutcome): { text: string; tone: "ok" | "warn" | "bad" } {
  const tone = !outcome.ok ? "bad" : outcome.settled ? "ok" : "warn";
  return { text: `${outcome.name || shortCopyAddress(outcome.address)}: ${outcome.text}`, tone };
}
