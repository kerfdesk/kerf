// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Spot markets and Spot-Perp Cash & Carry: how a spot market and a radar row read, what a carry
// preview says and when it stops START, the bodies the desk sends, and how much of a token a spot
// sell may take. No DOM and no React in here, so it is tested on its own (tests/carry.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtCompact, fmtFixed, fmtPx, fmtUsd, rounded } from "./format.ts";
import { MIN_ORDER_USD, floorCents, floorUsd } from "./order.ts";
import type { CarryPreview, CarryRow, CloseMode, FlattenSpotLeg, FlattenSpotPlan, FundingGuardConfig, Market, Pair, SpotState } from "./types";

/** Next to every control the core refuses on a spot market. */
export const NOT_ON_SPOT = "not on spot markets";

const HOURS_PER_YEAR = 24 * 365;

export function isSpot(market: Pick<Market, "kind"> | null | undefined): boolean {
  return market?.kind === "spot";
}

/** What to show for a market: its `name` ("HYPE/USDC" for the coin "@107"), else the coin. */
export function marketName(coin: string, market: Pick<Market, "name"> | null | undefined): string {
  return market?.name || coin;
}

/** The same, looked up in the market list by coin (a coin the list does not know shows as is). */
export function nameOf(coin: string, markets: ReadonlyMap<string, Pick<Market, "name">>): string {
  return marketName(coin, markets.get(coin));
}

/** What a spread leg can be: every perp, most traded first. The core refuses a spot leg in a spread. */
export function spreadLegOptions(markets: readonly Pick<Market, "coin" | "kind" | "volume">[]): string[] {
  return markets
    .filter((m) => !isSpot(m))
    .sort((a, b) => b.volume - a.volume)
    .map((m) => m.coin);
}

/** Why a spread cannot take these legs (`null`: no spot market among them). */
export function spreadLegProblem(a: Pick<Market, "coin" | "kind" | "name"> | null | undefined, b: Pick<Market, "coin" | "kind" | "name"> | null | undefined): string | null {
  const spot = [a, b].find((m) => isSpot(m));
  return spot ? `A spread pairs two perps: ${marketName(spot.coin, spot)} is a spot market. For a spot leg against its perp, use Spot-Perp Carry.` : null;
}

/** Base and quote token of a spot market, from its fields or else from its name. */
export function spotTokens(market: Pick<Market, "coin" | "name" | "base" | "quote">): { base: string; quote: string } {
  const [base, quote] = (market.name || market.coin).split("/");
  return { base: market.base || base || market.coin, quote: market.quote || quote || "" };
}

/**
 * Free balance of a spot market's base token: `null` when the core sends no spot wallet (an older
 * core) or the market is not spot, 0 when the token is not held.
 */
export function spotAvailable(spot: SpotState | null | undefined, market: Market | null | undefined): number | null {
  if (!spot || !market || !isSpot(market)) return null;
  const { base } = spotTokens(market);
  const holdings = spot.holdings ?? [];
  const holding = holdings.find((h) => h.market === market.coin) ?? holdings.find((h) => h.token === base);
  return holding && holding.available > 0 ? holding.available : 0;
}

/** What of a balance a sell can take: down to the lot, never more. */
export function sellableSize(available: number, szDecimals: number): number {
  if (!(available > 0)) return 0;
  const factor = 10 ** szDecimals;
  return Math.floor(available * factor + 1e-6) / factor;
}

/** The free balance a spot sell is checked against. */
export interface SpotFree {
  token: string;
  available: number;
  szDecimals: number;
}

/** The balance a sell on this market is checked against (`null`: not a spot market, or no spot wallet). */
export function spotFree(spot: SpotState | null | undefined, market: Market | null | undefined): SpotFree | null {
  const available = spotAvailable(spot, market);
  if (available == null || !market) return null;
  return { token: spotTokens(market).base, available, szDecimals: market.sz_decimals };
}

/**
 * Why a spot sell of `usd` cannot go out: there are no shorts on spot, so a sell takes at most the
 * free balance of the token, down to the lot. `null` when it fits, and when the balance or the
 * price is not known (the core checks again).
 */
export function spotSellProblem(usd: number, price: number | null | undefined, free: SpotFree | null): string | null {
  if (!free) return null;
  const sellable = sellableSize(free.available, free.szDecimals);
  if (sellable <= 0) return `no free ${free.token} to sell (no shorts on spot)`;
  if (!(usd > 0) || price == null || !(price > 0)) return null;
  // half a cent of slack: a size picked as 100% of the balance must not trip on rounding
  if (usd <= sellable * price + 0.005) return null;
  return `only ${fmtFixed(sellable, free.szDecimals)} ${free.token} free to sell (${fmtUsd(sellable * price)})`;
}

/**
 * Quick size on a spot market, USD: a share of the spot USDC free for a buy, of the token's free
 * balance at `price` for a sell. Rounded down like the margin-based quick size.
 */
export function spotPctSize(pct: number, isBuy: boolean, usdcFree: number | null, free: SpotFree | null, price: number | null | undefined): { usd: number; note: string } {
  if (isBuy) {
    if (usdcFree == null) return { usd: 0, note: "No spot wallet from the engine yet" };
    if (!(usdcFree > 0)) return { usd: 0, note: "No spot USDC free to buy with" };
    return { usd: floorUsd((usdcFree * pct) / 100), note: `${pct}% of ${fmtUsd(usdcFree)} spot USDC free` };
  }
  if (!free) return { usd: 0, note: "No spot wallet from the engine yet" };
  const sellable = sellableSize(free.available, free.szDecimals);
  if (sellable <= 0) return { usd: 0, note: `No free ${free.token} to sell` };
  if (price == null || !(price > 0)) return { usd: 0, note: "No price yet" };
  return { usd: floorUsd((sellable * price * pct) / 100), note: `${pct}% of ${fmtFixed(sellable, free.szDecimals)} ${free.token} free at ${fmtPx(price)}` };
}

// one decimal, whole from 100 so a narrow column keeps its width; rounded first, so a value
// shown as zero never carries a minus sign
function shortValue(value: number): number {
  return rounded(value, Math.abs(value) >= 99.95 ? 0 : 1);
}

function signedShort(value: number): string {
  const r = shortValue(value);
  return `${r >= 0 ? "+" : "-"}${Math.abs(r).toFixed(Math.abs(value) >= 99.95 ? 0 : 1)}`;
}

/** A signed number for a narrow column whose header names the unit: "+4.2", "-0.8", "+123"; "-" when missing. */
export function signedText(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "-" : signedShort(value);
}

/** A funding APR: "+10.9%", "-3.2%"; "-" when missing. */
export function aprText(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "-" : `${signedShort(value)}%`;
}

/** A cost in bps, never signed: "6.2"; "-" when missing. */
export function costText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  const digits = Math.abs(value) >= 99.95 ? 0 : 1;
  return rounded(value, digits).toFixed(digits);
}

/** Hours of funding that pay for entry and exit: "<0.1h", "41.5h", "1,250h"; "-" when funding does not pay. */
export function breakevenText(hours: number | null | undefined): string {
  if (hours == null || !Number.isFinite(hours) || hours <= 0) return "-";
  const tenths = Number(hours.toFixed(1));
  if (tenths === 0) return "<0.1h";
  return tenths < 100 ? `${tenths.toFixed(1)}h` : `${Math.round(hours).toLocaleString("en-US")}h`;
}

export interface CarryCells {
  name: string;
  /** bps, signed */
  basis: string;
  /** % a year, signed: now and averaged ("-" when the core has no average yet) */
  fundingNow: string;
  fundingAvg: string;
  /** of the funding as shown: 1 the short receives it, -1 it pays, 0 neither */
  fundingSign: number;
  /** bps */
  entry: string;
  breakeven: string;
  /** what the row has no column for: both mids, the round trip, the volumes */
  title: string;
}

/** One row of the radar's carry card as text (the column headers carry the units). */
export function carryCells(row: CarryRow): CarryCells {
  const name = row.name || row.spot;
  return {
    name,
    basis: signedText(row.basis_bps),
    fundingNow: signedText(row.funding_apr_pct),
    fundingAvg: signedText(row.funding_avg_apr_pct),
    fundingSign: Number.isFinite(row.funding_apr_pct) ? Math.sign(shortValue(row.funding_apr_pct)) : 0,
    entry: costText(row.entry_cost_bps),
    breakeven: breakevenText(row.breakeven_hours),
    title: `${name}: spot ${fmtPx(row.spot_mid)}, ${row.perp} perp ${fmtPx(row.perp_mid)}; funding ${aprText(row.funding_apr_pct)} a year now, ${row.funding_avg_apr_pct == null ? `average ${row.funding_avg_note || "not known yet"}` : `${aprText(row.funding_avg_apr_pct)} on average${row.funding_avg_note ? ` (${row.funding_avg_note})` : ""}`}; round trip ${costText(row.round_trip_cost_bps)} bps; 24h volume spot $${fmtCompact(row.spot_volume_usd)}, perp $${fmtCompact(row.perp_volume_usd)}${row.linked_by === "ticker" ? "; testnet: linked by ticker, the two prices are unrelated" : ""}`,
  };
}

export interface CarryLink {
  spot: string;
  perp: string;
  name: string;
}

/**
 * The spot markets a carry can be opened on, with their perps: the links of the market list, then
 * any the radar scores that the list does not link (yet). Most traded first, so the order holds
 * while the funding moves.
 */
export function carryLinks(markets: Market[], rows: CarryRow[]): CarryLink[] {
  const byCoin = new Map(markets.map((m) => [m.coin, m]));
  const links = new Map<string, CarryLink & { volume: number }>();
  for (const m of markets) {
    if (isSpot(m) && m.carry_perp) links.set(m.coin, { spot: m.coin, perp: m.carry_perp, name: marketName(m.coin, m), volume: m.volume });
  }
  for (const row of rows) {
    if (!row.spot || !row.perp || links.has(row.spot)) continue;
    const market = byCoin.get(row.spot);
    links.set(row.spot, { spot: row.spot, perp: row.perp, name: row.name || marketName(row.spot, market), volume: market?.volume ?? row.spot_volume_usd });
  }
  return [...links.values()].sort((a, b) => b.volume - a.volume || a.name.localeCompare(b.name)).map(({ spot, perp, name }) => ({ spot, perp, name }));
}

/** Net funding of a carry, % a year: the perp's, which the short receives while it is positive (spot pays none). */
export function carryNetAprPct(perpFundingHourly: number): number {
  return perpFundingHourly * HOURS_PER_YEAR * 100;
}

/** The body of `/api/carry/preview`, or `null` while there is nothing to ask (no market, no perp, under $10). */
export function carryPreviewBody(spot: string, perp: string | null, usd: number): { spot: string; perp: string; usd: number } | null {
  if (!spot || !perp || !(usd >= MIN_ORDER_USD)) return null;
  return { spot, perp, usd: floorCents(usd) };
}

/**
 * Why a preview stops START (`null`: nothing in it does): funds first, then a size the lot cannot
 * carry. Only what the preview says counts: a field it leaves out stops nothing.
 */
export function previewProblem(preview: CarryPreview | null | undefined): string | null {
  if (!preview) return null;
  if (preview.funds_ok === false) return preview.reason?.trim() || "Not enough funds for this carry: lower the size or move USDC.";
  if (preview.base_sz != null && !(Number(preview.base_sz) > 0)) return "The size buys less than one lot of the spot token: raise it.";
  if (Number.isFinite(preview.spot_usd) && preview.spot_usd < MIN_ORDER_USD) return `After rounding to the lot the spot leg is ${fmtUsd(preview.spot_usd)}: Hyperliquid's minimum is $${MIN_ORDER_USD}, raise the size.`;
  return null;
}

/** How long a carry preview speaks for the market: two of its 5 s polls, and a little for the answer to travel. */
export const CARRY_PREVIEW_MAX_AGE_MS = 12_000;

/**
 * Whether a preview answered at `answeredAt` for the request `answeredKey` still speaks for the
 * form: the same inputs, and not older than two polls. A page that was hidden (it does not poll)
 * or an engine that stopped answering leaves a preview on screen that says nothing about now.
 */
export function previewFresh(answeredKey: string, key: string, answeredAt: number, now: number): boolean {
  return key !== "" && answeredKey === key && now - answeredAt <= CARRY_PREVIEW_MAX_AGE_MS;
}

/**
 * Why START cannot open the carry, as a sentence for the button (`null`: ready). `preview` is the
 * preview of these inputs while it is fresh, else `null`: without one START waits, because the
 * preview is what says whether the funds cover both legs. `previewError`: why the last one failed.
 */
export function carryBlocked(input: { spot: string; perp: string | null; sizeProblem: string | null; guardProblem: string | null; preview: CarryPreview | null; previewError?: string }): string | null {
  if (!input.spot) return "Pick a spot market with a linked perp.";
  if (!input.perp) return "This spot market has no linked perp right now.";
  if (input.sizeProblem) return `Size: ${input.sizeProblem}.`;
  if (input.guardProblem) return `Funding Guard: ${input.guardProblem}.`;
  if (!input.preview) return input.previewError ? `No carry preview: ${input.previewError.split("\n")[0]}` : "Waiting for the carry preview: it says what the carry buys and whether the funds cover both legs.";
  return previewProblem(input.preview);
}

export interface CarryPreviewText {
  /** "16.52 HYPE" */
  base: string;
  spot: string;
  /** "$100.01 at 10x"; "not known yet" while the account's leverage is not read (live) */
  margin: string;
  /** live: where the leverage of the margin is from ("" in PAPER and from a core that does not say) */
  leverageNote: string;
  /** what the account mode means for the two legs */
  mode: string;
  basis: string;
  funding: string;
  entry: string;
  roundTrip: string;
  breakeven: string;
  balances: string;
}

/** The preview line as text; `token` is the spot's base token. */
export function previewText(preview: CarryPreview, token: string, szDecimals?: number): CarryPreviewText {
  const size = typeof preview.base_sz === "string" ? preview.base_sz : fmtFixed(preview.base_sz, szDecimals ?? 2);
  const leverage = typeof preview.leverage === "number" && Number.isFinite(preview.leverage) && preview.leverage > 0 ? `${Number(preview.leverage.toFixed(2))}x` : "-";
  // live, the margin is counted at the account's leverage as Hyperliquid has it, and at nothing else: until it is read there is none
  const unread = preview.leverage_source === "unread" || preview.perp_margin_usd == null;
  return {
    base: `${size} ${token}`,
    spot: fmtUsd(preview.spot_usd),
    margin: unread ? "not known yet" : `${fmtUsd(preview.perp_margin_usd as number)} at ${leverage}`,
    leverageNote: preview.leverage_source === "unread" ? "leverage: not read from Hyperliquid yet" : preview.leverage_source === "account" ? `leverage ${leverage}: the account's, read from Hyperliquid` : "",
    mode: preview.account_mode === "unified" ? "unified account: one balance pays the spot and backs the short" : "standard account: spot USDC pays the spot, perps collateral backs the short",
    basis: `${signedText(preview.basis_bps)} bps`,
    funding: `${aprText(preview.funding_apr_pct)} APR`,
    entry: `${costText(preview.entry_cost_bps)} bps`,
    roundTrip: `${costText(preview.round_trip_cost_bps)} bps`,
    breakeven: breakevenText(preview.breakeven_hours),
    balances: `spot USDC ${fmtUsd(preview.spot_usdc_available)} free, perps ${fmtUsd(preview.perps_available)} free`,
  };
}

/** The carry form as the Pairs tab holds it. */
export interface CarryStart {
  spot: string;
  perp: string;
  usd: number;
  slippageBps: number;
  sliceUsd: number | null;
  closeMode: CloseMode;
  shield: boolean;
  guard: FundingGuardConfig | null;
}

/**
 * The body of `/api/pairs/start` for a carry. The core always buys the spot and shorts the same
 * base quantity of the perp: `long_spread` and `beta` are sent only because the request carries
 * them, and a carry has no TP / SL (its exits are Unwind Carry and the Funding Guard).
 */
export function carryStartBody(form: CarryStart): Record<string, unknown> {
  return {
    kind: "carry",
    leg_a: form.spot,
    leg_b: form.perp,
    long_spread: true,
    usd_per_leg: floorCents(form.usd),
    beta: 1,
    tp_pct: null,
    sl_pct: null,
    hedge_slippage_bps: form.slippageBps,
    slice_usd: form.sliceUsd,
    close_mode: form.closeMode,
    shield_enabled: form.shield,
    funding_guard: form.guard,
  };
}

/** A carry pair that still holds a leg: FLATTEN ALL then asks whether its spot is sold too. */
export function holdsCarry(pairs: Pair[] | null | undefined): boolean {
  return (pairs ?? []).some(
    (p) => p.config.kind === "carry" && p.state !== "closed" && p.state !== "reverted" && (p.state !== "failed" || Number(p.leg_a.position) !== 0 || Number(p.leg_b.position) !== 0),
  );
}

/** A spot token worth this much or more (USD) counts as a spot position FLATTEN ALL has to ask about. */
export const SPOT_DETECTED_MIN_USD = 10;

/**
 * Spot detected, for FLATTEN ALL: a carry pair still holds a leg, or the spot wallet holds a token other than USDC worth
 * $10 or more. Closing the perps alone would then leave a naked long spot, so the confirmation always asks and says so.
 */
export function spotDetected(pairs: Pair[] | null | undefined, spot: Pick<SpotState, "holdings"> | null | undefined): boolean {
  if (holdsCarry(pairs)) return true;
  return (spot?.holdings ?? []).some((holding) => holding.token !== "USDC" && Number(holding.value_usd) >= SPOT_DETECTED_MIN_USD);
}

/** The body of `/api/flatten-all`: empty while no spot is detected (the core then has nothing to ask), else whether the spot legs are sold too. */
export function flattenBody(spotFound: boolean, sellSpot: boolean): { sell_spot?: boolean } {
  return spotFound ? { sell_spot: sellSpot } : {};
}

/**
 * What FLATTEN ALL's confirmation shows about spot (v1.2.0, contract C4). The core sells only the spot legs of active Cash & Carry pairs
 * opened in KERF (`state.flatten.spot_plan.carry_legs`); spot held outside a pair (`spot_plan.unhedged`) is never sold.
 * - `carryLegs`: how many spot legs the one checkbox (Unwind spot carry legs) is about; 0 draws no checkbox.
 * - `legs`: the same as a count the words can use; null on an older core, which sends no plan (the old detection decides, the count is unknown).
 * - `unhedged`: the spot the dialog says it never sells.
 * - `asked`: the dialog is asked for at all (a carry leg or an unhedged holding is there); else the plain two-click button.
 */
export interface FlattenSpotAsk {
  asked: boolean;
  /** the checkbox is drawn */
  checkbox: boolean;
  /** the number in the checkbox and in the warning; null: unknown (an older core) */
  legs: number | null;
  unhedged: FlattenSpotLeg[];
  /** the body of the request: the choice only while there is a leg to choose about */
  body: (sellSpot: boolean) => { sell_spot?: boolean };
}

/** The plan of the core when it sends one; else the old detection (`spotDetected`: a carry holds a leg, or a token worth $10 or more is in the wallet). */
export function flattenSpotAsk(plan: FlattenSpotPlan | null | undefined, pairs: Pair[] | null | undefined, spot: Pick<SpotState, "holdings"> | null | undefined): FlattenSpotAsk {
  if (plan) {
    const carry = plan.carry_legs?.length ?? 0;
    const unhedged = plan.unhedged ?? [];
    return { asked: carry > 0 || unhedged.length > 0, checkbox: carry > 0, legs: carry, unhedged, body: (sellSpot) => flattenBody(carry > 0, sellSpot) };
  }
  const found = spotDetected(pairs, spot);
  return { asked: found, checkbox: found, legs: null, unhedged: [], body: (sellSpot) => flattenBody(found, sellSpot) };
}

/** Whether the confirmation is asked for (a primitive, so the header's buttons re-draw only when it changes). */
export function flattenAsked(plan: FlattenSpotPlan | null | undefined, pairs: Pair[] | null | undefined, spot: Pick<SpotState, "holdings"> | null | undefined): boolean {
  return flattenSpotAsk(plan, pairs, spot).asked;
}

/** A size as the wallet shows it: up to four decimals, no trailing zeros ("0.0252", "12", "500"); a dust under 0.0001 says so. */
export function spotSizeText(sz: string | number): string {
  const n = Math.abs(Number(sz));
  if (!Number.isFinite(n)) return String(sz);
  if (n > 0 && n < 0.0001) return "<0.0001";
  const text = n.toFixed(4);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** The token of a spot pair as the desk names it ("HYPE/USDC" -> "HYPE"). */
function spotToken(leg: FlattenSpotLeg): string {
  const base = leg.coin.split("/")[0];
  return base || leg.perp || leg.coin;
}

/** "HYPE 0.0252", "HYPE 0.0252 and PURR 12", "HYPE 1, PURR 2 and SOL 3". */
function joinWords(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The information line of the dialog for spot outside any KERF pair (null when there is none): no control, one sentence for every coin. */
export function unhedgedLine(unhedged: readonly FlattenSpotLeg[]): string | null {
  if (unhedged.length === 0) return null;
  const many = unhedged.length > 1;
  const names = joinWords(unhedged.map((leg) => `${spotToken(leg)} ${spotSizeText(leg.sz)}`));
  return `Spot not in a KERF pair is never sold: ${names} ${many ? "stay" : "stays"}; closing ${many ? "their perp shorts leaves them" : "its perp short leaves it"} unhedged.`;
}

/** The red text while the checkbox is off: the carry's spot would stay while its perp short is bought back. `legs` null: an older core, no count. */
export function carryWarning(legs: number | null): string {
  if (legs === null) return 'ACTIVE CARRY: closing the perps alone leaves the spot unhedged. Tick "Unwind spot carry legs" above to sell it too.';
  return `ACTIVE CARRY: closing the perps alone leaves ${legs === 1 ? "1 spot leg" : `${legs} spot legs`} unhedged. Tick "Unwind spot carry legs" above to sell ${legs === 1 ? "it" : "them"} too.`;
}

/** What the confirmation says it does with the positions: "close 1 position", "close 3 positions"; none open: it only cancels. */
export function flattenClosesText(positions: number): string {
  return positions <= 0 ? "Cancel the resting orders; no position is open." : `Cancel the resting orders, then close ${positions === 1 ? "1 position" : `${positions} positions`} with reduce-only orders.`;
}

/** The same for the tooltip of the header's button. */
export function flattenTitle(positions: number, tail = ""): string {
  return positions <= 0 ? `Cancel the resting orders; no position is open${tail}` : `Cancel the resting orders, then close ${positions === 1 ? "1 position" : `${positions} positions`} with reduce-only orders${tail}`;
}

/** What `POST /api/flatten-all` says of the spot legs (an older core says nothing). */
export interface FlattenSpotAnswer {
  spot_unwinding?: number;
  spot_kept?: number;
  spot_left?: unknown[];
  /** v1.2.0: the spot holdings outside any KERF pair, which are never touched (replaces `spot_naked`) */
  spot_unhedged?: number;
}

/**
 * The end of FLATTEN ALL's toast about the spot: what was asked (`sellSpot`: the request's own field, absent when the saved default
 * applies) and what the core says it did. Empty when no spot was involved. The core of v1.2.0 says what it did (`spot_unwinding`): the
 * keeping is told only for carry legs that were kept (`spot_kept`), and the spot outside a pair is told as never touched.
 */
export function flattenSpotNote(sellSpot: boolean | undefined, answer: FlattenSpotAnswer | null | undefined): string {
  const unwinding = answer?.spot_unwinding ?? 0;
  const kept = answer?.spot_kept ?? 0;
  const untouched = answer?.spot_unhedged ?? 0;
  let note = "";
  if (answer?.spot_unwinding !== undefined) {
    if (unwinding > 0) note = `, selling ${unwinding} spot leg${unwinding === 1 ? "" : "s"}`;
    else if (kept > 0) note = ", keeping the spot: it stays in your wallet";
  } else if (sellSpot === true) note = ", selling the spot legs";
  else if (sellSpot === false) note = ", keeping the spot: it stays in your wallet";
  if (untouched > 0) note += `; ${untouched} spot holding${untouched === 1 ? "" : "s"} outside a pair ${untouched === 1 ? "is" : "are"} not touched`;
  return note;
}

/** What `POST /api/flatten-all` says it found (v1.2.2; an older core, and the sandbox, say none of it). */
export interface FlattenFoundAnswer {
  /** `closing`: closes were sent; `flat`: the account was read and holds nothing; `positions_open`: read, a position shown, no close sent yet; `unverified`: the account was not read in time */
  state?: string;
  message?: string;
  closes?: { coin: string; szi: string }[];
  account_read?: boolean;
}

/**
 * What FLATTEN ALL took off, for its toast: the tasks, the orders, and the stops and take-profits that rest on the positions it closes. The core counts
 * the first two; a stop goes with its position, so the toast said "0 orders canceled" while the Journal showed two stops canceled (24.12).
 */
export function flattenTookOff(result: { engines: number; orders: number }, stops: number): string {
  const many = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const parts = [`${many(result.engines, "engine")} stopped`];
  if (result.orders > 0 || stops === 0) parts.push(`${many(result.orders, "order")} canceled`);
  if (stops > 0) parts.push(`${many(stops, "stop")} ${stops === 1 ? "goes with its position" : "go with their positions"}`);
  return parts.join(", ");
}

/** The stops and take-profits at rest on the open positions. */
export function restingStops(state: { orders?: readonly { coin: string; tpsl?: string | null; trigger_px?: string | null; reduce_only?: boolean }[]; positions?: readonly { coin: string }[] } | null | undefined): number {
  const held = new Set((state?.positions ?? []).map((p) => p.coin));
  return (state?.orders ?? []).filter((o) => held.has(o.coin) && (o.tpsl || (o.trigger_px && o.reduce_only))).length;
}

/**
 * The part of FLATTEN ALL's toast about the positions, and the toast's tone. The counts before it (engines, orders) say what was cancelled and
 * nothing of positions: found live on 2026-12-09, "0 engines, 0 orders" read as "nothing to do" while a position was open. `unverified` is
 * never said as a success: the account was not read, so what it holds is unknown.
 */
export function flattenFoundNote(answer: FlattenFoundAnswer | null | undefined): { text: string; tone: "ok" | "warn" | "error" } {
  const closes = Array.isArray(answer?.closes) ? answer.closes : [];
  switch (answer?.state) {
    case "closing":
      return { text: closes.length > 0 ? `closing ${closes.map((c) => `${c.coin} ${c.szi}`).join(", ")} (reduce-only)` : "the pairs close their own legs (reduce-only)", tone: "ok" };
    case "flat":
      return { text: "the account was read after the press: no position to close", tone: "ok" };
    case "positions_open":
      return { text: answer.message || "a position is still shown and no close has been sent for it yet: watch the FLATTEN strip", tone: "warn" };
    case "unverified":
      return { text: "Hyperliquid has NOT answered the account read: positions are UNKNOWN, not closed. The run stays open and closes what the answer shows - watch the FLATTEN strip and check the account on Hyperliquid", tone: "error" };
    default:
      return { text: "closing every position (reduce-only)", tone: "ok" };
  }
}

// ---- the Funding Guard of the pair form ----

/** The Funding Guard fields of one pair form mode (the sustain in minutes, as the field holds it). */
export interface GuardFormValues {
  on: boolean;
  apr: string;
  sustain: string;
}

/** A sustain this short unwinds a carry on noise: under it the form says so. */
export const GUARD_SUSTAIN_WARN_MIN = 120;
/** The sustain a Funding Guard starts with once it is switched on: 8 hours (a carry's break-even is days of funding, not minutes). */
export const GUARD_SUSTAIN_DEFAULT_MIN = 480;

/**
 * What the Funding Guard of a new pair form starts with. It is OFF for both a spread and a carry: a guard that exits after 15 minutes of
 * funding below the threshold unwinds a carry on the first dip, long before its round trip is paid for (break-even is often 100 hours or
 * more). Switched on, it waits 8 hours.
 */
export function defaultGuards(): { spread: GuardFormValues; carry: GuardFormValues } {
  const start = (): GuardFormValues => ({ on: false, apr: "0", sustain: String(GUARD_SUSTAIN_DEFAULT_MIN) });
  return { spread: start(), carry: start() };
}

/** A sustain in minutes as a person reads it: "8h", "2.5h", "90m". */
export function sustainText(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "-";
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return minutes > 120 ? `${Number((minutes / 60).toFixed(1))}h` : `${Number(minutes.toFixed(1))}m`;
}

/**
 * The chip of a pair's Funding Guard, its threshold and its window as they are set: `<15% / 1.5m`. Until 1.2.2 the row rounded the
 * window to whole minutes, so a 90 s window read `2m` (and the engine's own reason said "for 2 min").
 */
export function guardChipText(config: { min_net_apr_pct: number; sustain_ms: number }): string {
  return `<${config.min_net_apr_pct}% / ${sustainText(config.sustain_ms / 60_000)}`;
}

/**
 * The warning under the Sustain field: set under 2 hours the guard unwinds on a short dip of the funding and the fees of the round trip
 * are lost. `breakevenHours`: how many hours of funding pay for this carry's round trip (the preview), when known. Null from 2 hours up.
 */
export function guardSustainWarning(sustainMin: number, breakevenHours?: number | null): string | null {
  if (!Number.isFinite(sustainMin) || sustainMin <= 0 || sustainMin >= GUARD_SUSTAIN_WARN_MIN) return null;
  const payback = breakevenHours != null && Number.isFinite(breakevenHours) && breakevenHours > 0 ? ` This one needs about ${breakevenText(breakevenHours)} of funding to pay for its round trip.` : "";
  return `Under 2 h: a short dip of the funding unwinds the position, and the fees of the round trip are lost for nothing.${payback} Use 8 h or more.`;
}
