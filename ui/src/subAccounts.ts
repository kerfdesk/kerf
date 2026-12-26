// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sub-accounts of the connected master wallet as a short list in the Multi-Account Desk: which wallet is asked about, what each
// row says, and which button each row gets (add it to the desk, say that it is in already, or say why it cannot be added now). The
// list is asked once when the wallet is connected or the panel opens, never in a loop. No DOM and no React in here, so it is tested
// on its own (tests/sub-accounts.test.mjs). The core's side is crates/kerf/src/core_accounts.rs (the balances) and api_desks.rs
// (`POST /api/copy/followers/add`).

// with its extension, so node --test loads this module as it is
import { fmtUsd, shortAddr } from "./format.ts";
import { subEquity } from "./unifiedAccount.ts";
import type { AccountRole, CopyConfig, SubAccountRow, SubAccountsBalances } from "./types";

/** Most followers of one leader: the core's rule. */
export const MAX_FOLLOWERS = 7;

/** How long an answer is kept before the next panel that opens asks again, ms. */
export const ASK_TTL_MS = 60_000;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The master wallet whose sub-accounts are listed, or null: only a connected wallet that Hyperliquid says is a master has any. A
 * sub-account itself, an account of another kind and a role that is not confirmed yet list nothing (the list stays out of the way).
 */
export function askedMaster(hello: { account: string | null; account_role: AccountRole } | null | undefined): string | null {
  if (!hello?.account) return null;
  return hello.account_role.kind === "master" ? hello.account : null;
}

/** What one answer is kept under: the list belongs to a wallet of a network. */
export function askKey(network: string, master: string): string {
  return `${network}|${master.toLowerCase()}`;
}

/** Whether the answer kept at `at` is still the one a panel that opens at `now` uses. */
export function askFresh(at: number, now: number): boolean {
  return now - at >= 0 && now - at < ASK_TTL_MS;
}

/** What decides whether a sub-account can be added now: whether a copy exists (the core keeps the settings still while one runs, and after it ended until Stop), and how many followers the settings have. */
export interface Standing {
  copy: "off" | "running" | "ended";
  followers: number;
}

/** The standing from the copy settings the page holds and the status the core pushes (null: no copy). */
export function standingOf(config: CopyConfig | null | undefined, status: { running: boolean } | null | undefined): Standing {
  return { copy: !status ? "off" : status.running ? "running" : "ended", followers: config?.followers.length ?? 0 };
}

export const IN_DESK_WORDS = "In the desk";

/** What the button of a row is. */
export type RowAction = { kind: "add" } | { kind: "in_desk" } | { kind: "blocked"; why: string };

/**
 * The button of a sub-account: the desk holds it already, copying is running (its settings are not touched then: stop copying first),
 * or the desk has its seven followers; otherwise it adds. The words are the core's, a copy that ended told as such.
 */
export function actionOf(sub: Pick<SubAccountRow, "in_group">, standing: Standing): RowAction {
  if (sub.in_group) return { kind: "in_desk" };
  if (standing.copy === "running") return { kind: "blocked", why: "Copying runs: stop copying first" };
  if (standing.copy === "ended") return { kind: "blocked", why: "The last copy ended and is not cleared yet: press Stop copying first" };
  if (standing.followers >= MAX_FOLLOWERS) return { kind: "blocked", why: `The desk has ${MAX_FOLLOWERS} followers already, the most: remove one in the Multi-Account Desk first` };
  return { kind: "add" };
}

/** What a row of the list shows. */
export interface SubView {
  address: string;
  name: string;
  short: string;
  /** the account's equity, or a dash when the exchange did not say (never $0.00) */
  equity: string;
  /** says what the dash is */
  equityTitle: string;
  action: RowAction;
  saved: boolean;
}

/** The name a row shows: the one Hyperliquid gave the sub-account, else its short address. */
export function nameOfSub(sub: Pick<SubAccountRow, "name" | "address">): string {
  return sub.name.trim() || `Sub ${shortAddr(sub.address)}`;
}

/** A balance in whole dollars from five figures on, to the cent below: a row is short. */
export function equityText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return fmtUsd(value, Math.abs(value) >= 10_000 ? 0 : 2);
}

/** The rows of an answer, in the order Hyperliquid listed them, each with its button. */
export function viewsOf(answer: SubAccountsBalances | null, standing: Standing): SubView[] {
  return (answer?.sub_accounts ?? []).map((sub) => {
    // the core's `equity_usd` (both wallets, a unified balance once); an older core sends the two wallets only, and the same rule works it out
    const equity = subEquity(sub);
    return {
      address: sub.address,
      name: nameOfSub(sub),
      short: shortAddr(sub.address),
      equity: equityText(equity),
      equityTitle:
        equity == null
          ? "Hyperliquid did not report this account's balance"
          : `Equity ${fmtUsd(equity)}${sub.withdrawable_usd != null ? ` · withdrawable ${fmtUsd(sub.withdrawable_usd)}` : ""} (perps wallet and spot USDC)`,
      action: actionOf(sub, standing),
      saved: sub.saved,
    };
  });
}

/** Whether the block shows at all: a master with no sub-accounts (or an answer that did not come) shows nothing. */
export function shown(answer: SubAccountsBalances | null): boolean {
  return (answer?.sub_accounts.length ?? 0) > 0;
}

/** "3 sub-accounts · 1 in the desk". */
export function summaryOf(answer: SubAccountsBalances | null): string {
  const subs = answer?.sub_accounts ?? [];
  const held = subs.filter((sub) => sub.in_group).length;
  return `${subs.length} sub-account${subs.length === 1 ? "" : "s"}${held > 0 ? ` · ${held} in the desk` : ""}`;
}

/** The answer after the desk's settings changed: every row's place in the desk follows the settings, and an account that joined is saved. */
export function afterSettings(answer: SubAccountsBalances, config: CopyConfig | null): SubAccountsBalances {
  const members = new Set(config ? [config.leader, ...config.followers.map((follower) => follower.address)].map((address) => address.toLowerCase()) : []);
  return {
    ...answer,
    sub_accounts: answer.sub_accounts.map((sub) => {
      const held = members.has(sub.address.toLowerCase());
      return { ...sub, in_group: held, saved: sub.saved || held };
    }),
  };
}

/** The request that adds a sub-account: its address and the name it is saved under when it was not saved yet. */
export function addRequest(sub: Pick<SubAccountRow, "address" | "name">): { address: string; name?: string } {
  const name = sub.name.trim();
  return name ? { address: sub.address, name } : { address: sub.address };
}

/** The tooltip of the add button. */
export const ADD_TITLE = "Saves the account if it is not saved yet and adds it to the Multi-Account Desk as a follower that is switched off: a fixed 1x, no cap. Its size and its switch are in the follower row; arming it needs its own verified agent.";

/** The toast after a sub-account joined. */
export function addedText(name: string): string {
  return `${name} is in the Multi-Account Desk as a follower, switched off. Set its size in the follower row and switch it on when its agent is verified.`;
}

/** Whether `address` is the leader or a follower of the settings. */
export function inSettings(config: CopyConfig | null | undefined, address: string): boolean {
  return !!config && (same(config.leader, address) || config.followers.some((follower) => same(follower.address, address)));
}
