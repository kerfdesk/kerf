// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The multi-account overview of Setup: what its table shows, in which order, the totals row, and
// the sub-accounts offered for saving. No DOM and no React in here, so it is tested on its own
// (tests/accounts.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtClock, fmtSignedUsd, fmtUsd, shortAddr } from "./format.ts";
import { glanceFigures } from "./unifiedAccount.ts";
import type { AccountGlance, AccountRole, SubAccountInfo } from "./types";

/** The overview is read again this often while it is on screen. */
export const ACCOUNTS_REFRESH_MS = 30_000;

export type AccountColumn = "name" | "account_value" | "margin_used" | "withdrawable" | "positions" | "unrealized_pnl" | "spot_usdc";

export interface AccountSort {
  column: AccountColumn;
  descending: boolean;
}

/** From this size on a figure is shown in whole dollars: the cents of a five-figure balance are noise in a table that must fit. */
export const WHOLE_DOLLARS_FROM = 10_000;

const digitsOf = (value: number | null | undefined): number => (value != null && Math.abs(value) >= WHOLE_DOLLARS_FROM ? 0 : 2);

/** A figure the exchange did not give is a dash, never $0.00. */
export function moneyText(value: number | null | undefined): string {
  return fmtUsd(value, digitsOf(value));
}

export function pnlText(value: number | null | undefined): string {
  return fmtSignedUsd(value, digitsOf(value));
}

/** The figure to the cent, for the tooltip of one shown in whole dollars; `null` when the cell already shows it. */
export function exactText(value: number | null | undefined, signed = false): string | null {
  if (digitsOf(value) !== 0) return null;
  return signed ? fmtSignedUsd(value) : fmtUsd(value);
}

export function countText(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : String(value);
}

/**
 * The figure of one column of an account. The exchange reports the perps wallet's own value and free amount, which are $0.00 on a unified account whose
 * collateral sits in spot: there the spot USDC stands in for them (src/unifiedAccount.ts `glanceFigures`), so a row never reads $0.00 for an account with money.
 */
export function figureValue(account: AccountGlance, column: Exclude<AccountColumn, "name">): number | null | undefined {
  if (column === "account_value") return glanceFigures(account).value;
  if (column === "withdrawable") return glanceFigures(account).free;
  return account[column];
}

/** What a tooltip says of an account's value or free amount when the spot USDC stands in for the empty perps wallet; null otherwise. */
export function standInNote(account: AccountGlance, column: Exclude<AccountColumn, "name">): string | null {
  return column === "account_value" || column === "withdrawable" ? glanceFigures(account).note : null;
}

/** The cell of one column: the figure as the table shows it. */
export function cellText(account: AccountGlance, column: Exclude<AccountColumn, "name">): string {
  if (column === "positions") return countText(account.positions);
  if (column === "unrealized_pnl") return pnlText(account.unrealized_pnl);
  return moneyText(figureValue(account, column));
}

const FIRST_DESCENDING: Record<AccountColumn, boolean> = {
  name: false,
  account_value: true,
  margin_used: true,
  withdrawable: true,
  positions: true,
  unrealized_pnl: true,
  spot_usdc: true,
};

/**
 * What a click on a column header does: the first click orders by it (names A to Z, figures from
 * the largest), the second reverses it, the third goes back to the order the desk saved them in.
 */
export function nextSort(current: AccountSort | null, column: AccountColumn): AccountSort | null {
  if (!current || current.column !== column) return { column, descending: FIRST_DESCENDING[column] };
  if (current.descending === FIRST_DESCENDING[column]) return { column, descending: !FIRST_DESCENDING[column] };
  return null;
}

function figureOf(account: AccountGlance, column: Exclude<AccountColumn, "name">): number | null {
  const value = figureValue(account, column);
  return value == null || !Number.isFinite(value) ? null : value;
}

/** The accounts in `sort`'s order; an account without that figure goes last either way. Without `sort`: as they came. */
export function sortAccounts(accounts: readonly AccountGlance[], sort: AccountSort | null): AccountGlance[] {
  const indexed = accounts.map((account, index) => ({ account, index }));
  if (!sort) return indexed.map((row) => row.account);
  const sign = sort.descending ? -1 : 1;
  indexed.sort((a, b) => {
    if (sort.column === "name") {
      const byName = a.account.name.localeCompare(b.account.name, "en", { sensitivity: "base" });
      return byName !== 0 ? sign * byName : a.index - b.index;
    }
    const left = figureOf(a.account, sort.column);
    const right = figureOf(b.account, sort.column);
    if (left === null || right === null) return left === right ? a.index - b.index : left === null ? 1 : -1;
    return left !== right ? sign * (left - right) : a.index - b.index;
  });
  return indexed.map((row) => row.account);
}

export interface AccountTotals {
  /** accounts that answered with their value */
  read: number;
  /** accounts asked */
  of: number;
  account_value: number | null;
  margin_used: number | null;
  withdrawable: number | null;
  positions: number | null;
  unrealized_pnl: number | null;
  spot_usdc: number | null;
}

/**
 * The totals row: each column adds up the accounts that were read and gave that figure. A column
 * no account gave is `null`; an account that could not be read adds nothing anywhere.
 */
export function accountTotals(accounts: readonly AccountGlance[]): AccountTotals {
  const readable = accounts.filter((account) => !account.error);
  const sum = (column: Exclude<AccountColumn, "name">): number | null => {
    let total: number | null = null;
    for (const account of readable) {
      const value = figureOf(account, column);
      if (value !== null) total = (total ?? 0) + value;
    }
    return total;
  };
  return {
    read: readable.filter((account) => figureOf(account, "account_value") !== null).length,
    of: accounts.length,
    account_value: sum("account_value"),
    margin_used: sum("margin_used"),
    withdrawable: sum("withdrawable"),
    positions: sum("positions"),
    unrealized_pnl: sum("unrealized_pnl"),
    spot_usdc: sum("spot_usdc"),
  };
}

/** "2 of 3 read" */
export function readText(totals: Pick<AccountTotals, "read" | "of">): string {
  return `${totals.read} of ${totals.of} read`;
}

/** When the overview was read: "read 14:03:22". */
export function readAtText(readMs: number | null | undefined): string {
  return readMs == null || !Number.isFinite(readMs) || readMs <= 0 ? "not read yet" : `read ${fmtClock(readMs)}`;
}

/** The note under the table when the desk left accounts out (it reads 20 at a time). */
export function skippedText(skipped: number): string | null {
  return skipped > 0 ? `${skipped} more saved account${skipped === 1 ? " is" : "s are"} not shown: an overview reads 20 at a time.` : null;
}

/** The master whose sub-accounts can be listed: the active account itself, or the master of an active sub-account. `null` until the role is known. */
export function masterOf(hello: { account: string | null; account_role: AccountRole }): string | null {
  if (!hello.account) return null;
  if (hello.account_role.kind === "master") return hello.account;
  if (hello.account_role.kind === "sub") return hello.account_role.master;
  return null;
}

/** Why the sub-accounts cannot be listed right now; `null` when they can. */
export function discoverBlocker(hello: { account: string | null; account_role: AccountRole }): string | null {
  if (!hello.account) return "Save an account first: sub-accounts are listed for its master.";
  const role = hello.account_role;
  if (role.kind === "unsupported") return `The active account cannot be traded: ${role.reason}`;
  if (role.kind === "unknown") return "Hyperliquid has not confirmed the role of the active account yet.";
  return null;
}

/** The name a sub-account is saved under unless it is edited: the one Hyperliquid gave it. */
export function defaultSubName(sub: Pick<SubAccountInfo, "name" | "address">): string {
  return sub.name.trim() || `Sub ${shortAddr(sub.address)}`;
}

/** Why a name cannot be saved; `null` when it can. */
export function nameProblem(name: string): string | null {
  return name.trim() ? null : "give the account a name";
}

/** The sub-accounts that are not saved yet, among those listed and those saved since. */
export function unsavedSubs(subs: readonly SubAccountInfo[], savedAddresses: readonly string[]): SubAccountInfo[] {
  const saved = new Set(savedAddresses.map((address) => address.toLowerCase()));
  return subs.filter((sub) => !sub.saved && !saved.has(sub.address.toLowerCase()));
}
