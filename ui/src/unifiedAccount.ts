// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The unified account, for every place of the page that reads what an account holds. On a Unified (or Portfolio Margin) account
// Hyperliquid keeps the collateral in the SPOT wallet: the perps `clearinghouseState` then says an account value of 0.0, a
// withdrawable of 0.0 and no liquidation price for a position. The core already sends the collateral of the account's mode
// (`state.session.account_value` / `withdrawable`, `state.account.balance`); what is here is what the page does with those figures
// and with the perps-only ones of the account overview, so that nothing falls to $0, NaN or an empty cell. No DOM and no React in
// here, so it is tested on its own (tests/v114-unified.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtUsd } from "./format.ts";
import type { AccountMode } from "./types";

/** What a position of a unified account says where a liquidation price would be. */
export const UNIFIED_LIQ_TEXT = "unified (no isolated liq)";
export const UNIFIED_LIQ_TITLE = "This position is margined by the whole unified balance (the spot USDC backs every perp): Hyperliquid reports no liquidation price for it, so there is no isolated liquidation price to show.";

/** A perps wallet under this is empty (dust). */
export const EMPTY_WALLET_USD = 0.01;

/** What a standard account says when its perps wallet is empty and the USDC sits in spot. */
export const PERPS_EMPTY_NOTE = "Perps balance $0. USDC is in Spot: transfer to Perps to trade perps";

/** A figure as the core or the exchange writes it: a number, or a numeric string ("0.0"). Anything else (empty, NaN, Infinity, an object) is null. */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** A figure above zero, or null: what a share of the equity or a division may use. */
export function positiveNumber(value: unknown): number | null {
  const number = toNumber(value);
  return number !== null && number > 0 ? number : null;
}

/** `a / b`, or null when either is no number or `b` is zero: never NaN, never Infinity. */
export function safeDiv(a: unknown, b: unknown): number | null {
  const top = toNumber(a);
  const bottom = toNumber(b);
  if (top === null || bottom === null || bottom === 0) return null;
  const quotient = top / bottom;
  return Number.isFinite(quotient) ? quotient : null;
}

/** `part` in percent of `total`; null when the total is not above zero or a figure is missing. */
export function percentOf(part: unknown, total: unknown): number | null {
  const whole = positiveNumber(total);
  const share = toNumber(part);
  return whole === null || share === null ? null : safeDiv(share * 100, whole);
}

/** The margin of a position of `notional` dollars at `leverage`; null without a leverage above zero. */
export function marginAt(notional: unknown, leverage: unknown): number | null {
  const lev = positiveNumber(leverage);
  const size = toNumber(notional);
  return lev === null || size === null ? null : safeDiv(Math.abs(size), lev);
}

/** The dollars a share of the equity is: `pct` percent of `equity`; null unless the equity is above zero and the share is above 0 up to 100. */
export function riskBudget(equity: unknown, pct: unknown): number | null {
  const base = positiveNumber(equity);
  const share = positiveNumber(pct);
  return base === null || share === null || share > 100 ? null : (base * share) / 100;
}

// ---------------------------------------------------------------------------------------------
// the mode

/** What the page reads of `state.account`. */
export interface AccountView {
  mode?: AccountMode | string | null;
  mode_label?: string | null;
  balance?: {
    effective?: AccountMode | string | null;
    collateral_usd?: number | null;
    available_usd?: number | null;
    perps_value_usd?: number | null;
    spot_usdc_available?: number | null;
    spot?: readonly { coin: string; total: number; hold: number }[] | null;
    note?: string | null;
  } | null;
}

/** Whether `mode` pools the collateral in spot (Unified, Portfolio Margin). */
export function pooledMode(mode: unknown): boolean {
  return mode === "unified" || mode === "portfolio_margin";
}

/** The mode the balances are read in: the core's `effective` one when it has one, else the account's mode. `unknown` while none is read. */
export function effectiveMode(account: AccountView | null | undefined): string {
  const effective = account?.balance?.effective;
  if (typeof effective === "string" && effective !== "unknown") return effective;
  const mode = account?.mode;
  return typeof mode === "string" && mode !== "" ? mode : "unknown";
}

/** Whether the account's collateral sits in spot (a Unified or Portfolio Margin account). */
export function isPooled(account: AccountView | null | undefined): boolean {
  return pooledMode(effectiveMode(account));
}

// The account of the page, for the live numbers of an R:R box on the chart: they are worked out from the state alone, in a module that
// knows nothing of the account's mode, so the page tells it once (the hook of the box's plans does, src/components/RiskBoxPanel.tsx).
let pooledNow = false;

/** The page's account pools its collateral in spot (set by the page, read by the R:R box's numbers); false until told. */
export function ambientPooled(): boolean {
  return pooledNow;
}

export function setAmbientPooled(value: boolean): void {
  pooledNow = value;
}

/** Hyperliquid calls separate perps and spot balances a "standard" account; the core says "Manual". */
export function modeWord(account: AccountView | null | undefined): string {
  const mode = effectiveMode(account);
  if (mode === "manual") return "Standard";
  if (mode === "unified") return "Unified";
  if (mode === "portfolio_margin") return "Portfolio Margin";
  const label = account?.mode_label;
  return typeof label === "string" && label.trim() !== "" ? label : "unknown";
}

// ---------------------------------------------------------------------------------------------
// the mode and the mempool (v1.2.2)

/**
 * What an account set to Unified Account or Portfolio Margin on Hyperliquid is told, `null` for any other: the exchange's documentation
 * ("Optimizing latency") says its mempool prioritization works only for accounts in Standard mode, and that latency-sensitive users should
 * not use the two. Words only: KERF trades the account as before. The account's own setting decides (`mode`), not the way its balances
 * are read: an account that never chose a mode ("default") is not told anything, the documentation does not say where it stands.
 */
export function priorityNote(account: AccountView | null | undefined): { short: string; full: string } | null {
  const mode = account?.mode;
  const word = mode === "unified" ? "Unified Account" : mode === "portfolio_margin" ? "Portfolio Margin" : null;
  if (!word) return null;
  return {
    short: `${word}: no mempool priority. Cancels and post-only orders can reach the book later than a Standard account's.`,
    full: `Hyperliquid's documentation (Optimizing latency): mempool prioritization works only for accounts in Standard mode, and latency-sensitive users should not use Unified Account or Portfolio Margin. This account is set to ${word}, so its cancels and post-only orders can reach the book later than a Standard account's; that matters most to the maker engines (Smart Maker, the ladder, the Shield). KERF trades the account as before and does not change its mode: that is done on Hyperliquid.`,
  };
}

// ---------------------------------------------------------------------------------------------
// the collateral of the session

export interface Collateral {
  /** the collateral of the account's mode, USD; null while it has not been read */
  equity: number | null;
  /** what is free to open new positions, USD; null while not read */
  free: number | null;
  /** "$13.13", or a dash while the equity is not read: never "$0.00" for a balance nobody read */
  text: string;
  freeText: string;
  /** why the figure is a dash or zero; null when it is a real, positive balance */
  why: string | null;
}

/** The collateral and the free amount from `state.session` (the core sends the ones of the account's mode). */
export function collateralOf(session: { account_value?: unknown; withdrawable?: unknown } | null | undefined): Collateral {
  const equity = toNumber(session?.account_value);
  const free = toNumber(session?.withdrawable);
  const why = equity === null ? "the account's balance has not been read yet" : equity <= 0 ? "the collateral read is $0.00: there is nothing to size a position from" : null;
  return { equity, free, text: equity === null ? "—" : fmtUsd(equity), freeText: free === null ? "—" : fmtUsd(free), why };
}

/** The desk follows an account whose first read has not come: its value is not known, and no list of its positions is the account's yet. */
export function accountUnread(hello: { account?: string | null } | null | undefined, state: { session: { account_value: number | null } } | null | undefined): boolean {
  return !!hello?.account && !!state && state.session.account_value == null;
}

/** On Live the positions and orders of such an account are not known either: an empty list, a 0 or FLAT would be a word on it. PAPER knows its own. */
export function holdingsUnread(s: { hello: { account?: string | null; exec_mode?: string } | null; state: { session: { account_value: number | null } } | null }): boolean {
  return s.hello?.exec_mode === "live" && accountUnread(s.hello, s.state);
}

/** The equity a share of it may be taken of: above zero, else null. */
export function usableEquity(value: unknown): number | null {
  return positiveNumber(value);
}

/**
 * What Equity is, for its tooltip. In Paper with a wallet connected the core says the wallet's own value on the exchange (so a size by "% acct" is
 * the one Live would use), and paper fills never change it: their result is in Unrealized and in Today. Without a wallet Paper shows its virtual
 * balance, which does move with the paper trades.
 */
export function equityTitle(mode: string | undefined, account: string | null | undefined): string {
  if (mode === "live") return "The account's value on the exchange";
  if (mode !== "paper") return "The account's value on the exchange (paper: the virtual balance)";
  if (account) return "Paper with a wallet connected: the wallet's real value on the exchange. Paper trades do not change it: their result is in Unrealized and in Today.";
  return "Paper: the virtual balance, with what the paper trades made and lost";
}

/**
 * The equity as a form that must not follow every tick reads it: to the cent while it is small, in whole dollars from $1,000. Null while
 * it is not read; zero and below stay what they are (the caller tells "not read" from "nothing there").
 */
export function roundedEquity(value: unknown): number | null {
  const number = toNumber(value);
  if (number === null) return null;
  return Math.abs(number) < 1000 ? Math.round(number * 100) / 100 : Math.round(number);
}

/** The short words next to a "% of equity" size: what the share is in dollars of the equity, or why there is no figure (a dash, never a $0 nobody read). */
export function riskPctHint(pct: unknown, equity: unknown): string {
  const known = toNumber(equity);
  if (known === null) return "equity — (not read yet)";
  if (!(known > 0)) return `equity ${fmtUsd(known)}`;
  const dollars = riskBudget(known, pct);
  return dollars === null ? `of the equity ${fmtUsd(known)}` : `${fmtUsd(dollars)} of ${fmtUsd(known)}`;
}

// ---------------------------------------------------------------------------------------------
// the liquidation price of a position

/** The cell of a position whose exchange liquidation price is missing on a unified account; null when the account is not pooled or the exchange gave one. */
export function unifiedLiquidation(liquidationPx: unknown, pooled: boolean): { text: string; title: string } | null {
  if (!pooled || positiveNumber(liquidationPx) !== null) return null;
  return { text: UNIFIED_LIQ_TEXT, title: UNIFIED_LIQ_TITLE };
}

// ---------------------------------------------------------------------------------------------
// the account line

/** The USDC of the spot balances, total (the figure a standard account's perps are funded from). */
function spotUsdcOf(account: AccountView | null | undefined, spotUsdc: number | null | undefined): number | null {
  const own = account?.balance?.spot_usdc_available;
  const fromBalance = toNumber(own);
  if (fromBalance !== null) return fromBalance;
  const listed = account?.balance?.spot?.find((entry) => entry.coin === "USDC");
  if (listed) return toNumber(listed.total - listed.hold);
  return toNumber(spotUsdc);
}

/**
 * The words for a standard account whose perps wallet is empty while USDC sits in spot (null otherwise): a bare "$0" reads as "no
 * money", and the money is there, in the wallet that does not pay for perps.
 */
export function perpsEmptyNote(account: AccountView | null | undefined, spotUsdc?: number | null): string | null {
  if (effectiveMode(account) !== "manual") return null;
  const perps = toNumber(account?.balance?.perps_value_usd) ?? toNumber(account?.balance?.collateral_usd);
  const spot = spotUsdcOf(account, spotUsdc);
  return perps !== null && perps <= EMPTY_WALLET_USD && spot !== null && spot > EMPTY_WALLET_USD ? PERPS_EMPTY_NOTE : null;
}

/** The account line of the header's menu: the mode, the collateral and what is free, and the standard account's empty-perps words. Null while the mode is not read. */
export function accountLine(account: AccountView | null | undefined, spotUsdc?: number | null): { text: string; note: string | null } | null {
  const mode = effectiveMode(account);
  if (!account || mode === "unknown") return null;
  const balance = account.balance;
  const collateral = toNumber(balance?.collateral_usd);
  const available = toNumber(balance?.available_usd);
  const money = (value: number | null) => (value === null ? "— (not read yet)" : fmtUsd(value));
  const word = modeWord(account);
  if (pooledMode(mode)) return { text: `${word} account · available ${money(available)} of ${money(collateral)} collateral (one balance: the spot USDC backs every perp)`, note: null };
  const spot = spotUsdcOf(account, spotUsdc);
  const spotPart = spot !== null ? ` · spot USDC ${fmtUsd(spot)} free` : "";
  return { text: `${word} account · available ${money(available)} of ${money(collateral)}${spotPart}`, note: perpsEmptyNote(account, spotUsdc) };
}

// ---------------------------------------------------------------------------------------------
// the overview of the accounts and the sub-accounts

/** The figures of one account of the overview, or of a sub-account. */
export interface WalletFigures {
  account_value?: number | null;
  spot_usdc?: number | null;
  margin_used?: number | null;
  withdrawable?: number | null;
  equity_usd?: number | null;
  withdrawable_usd?: number | null;
}

/** What an account holds, from its two wallets: the spot USDC when the perps wallet is empty (a unified balance counts once), else both. The same rule as `equity_of` in the core. */
export function walletEquity(perps: unknown, spot: unknown): { value: number | null; source: "perps" | "spot" | "both" | null } {
  const p = toNumber(perps);
  const s = toNumber(spot);
  if (p !== null && s !== null) return p <= EMPTY_WALLET_USD ? { value: s, source: "spot" } : { value: p + s, source: s > EMPTY_WALLET_USD ? "both" : "perps" };
  if (p !== null) return { value: p, source: "perps" };
  if (s !== null) return { value: s, source: "spot" };
  return { value: null, source: null };
}

/**
 * What a sub-account holds: the core's `equity_usd` (which is null when the exchange did not say, and then stays a dash), else, from an older core
 * that sends none (the field is absent), the two wallets by the same rule.
 */
export function subEquity(sub: WalletFigures): number | null {
  if (sub.equity_usd !== undefined) return toNumber(sub.equity_usd);
  return walletEquity(sub.account_value, sub.spot_usdc).value;
}

/**
 * The money of one account of the overview as its table shows it. The "value" column is the account value of the perps wallet; on
 * an account whose perps wallet is empty while the USDC sits in spot (a unified account) that is $0.00 and means nothing, so the
 * spot balance stands in for it, and the figure says where it comes from.
 */
export function glanceFigures(account: WalletFigures): { value: number | null; free: number | null; fromSpot: boolean; note: string | null } {
  const perps = toNumber(account.account_value);
  const spot = toNumber(account.spot_usdc);
  const fromSpot = perps !== null && perps <= EMPTY_WALLET_USD && spot !== null && spot > EMPTY_WALLET_USD;
  if (!fromSpot) return { value: perps, free: toNumber(account.withdrawable), fromSpot: false, note: null };
  const given = toNumber(account.equity_usd);
  const givenFree = toNumber(account.withdrawable_usd);
  const margin = toNumber(account.margin_used);
  const free = givenFree !== null ? givenFree : margin !== null && margin > 0 ? Math.max(0, (spot as number) - margin) : (spot as number);
  return {
    value: given !== null ? given : (spot as number),
    free,
    fromSpot: true,
    note: `The perps wallet is empty: this is the spot USDC, which backs a unified account (perps ${fmtUsd(perps)}, spot USDC ${fmtUsd(spot)})`,
  };
}
