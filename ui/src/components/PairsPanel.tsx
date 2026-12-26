// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useMemo, useRef, useState } from "react";
import { chasePhaseWords } from "../chasing";
import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { CARRY_PREVIEW_MAX_AGE_MS, aprText, breakevenText, carryBlocked, carryLinks, carryNetAprPct, carryPreviewBody, carryStartBody, defaultGuards, guardChipText, guardSustainWarning, isSpot, marketName, previewFresh, previewProblem, previewText, spotTokens, spreadLegOptions, spreadLegProblem, sustainText, type CarryLink } from "../carry";
import { explain } from "../errors";
import { cx, fmtDuration, fmtFixed, fmtPct, fmtPx, fmtSignedBps, fmtSignedUsd, fmtSizeUsd, fmtUsd, rounded, symbolOf, pxText } from "../format";
import { CLOSE_MODE_NOTE, FUNDING_GUARD_NOTE, SHIELD_NOTE } from "../notices";
import { MIN_ORDER_USD, floorCents } from "../order";
import { MAX_BARS, MIN_BARS, DEFAULT_BARS, STATS_INTERVALS, barsProblem, betaOf, betaSent, betaText, betaWarning, cardCells, entryOf, estimateRequest, statsRows, tradedStatsRequest, zAgeText } from "../pairStats";
import { getSnapshot, onSizesAnew, post, pressOnDesk, useStore } from "../store";
import { toast } from "../toast";
import type { CarryPreview, CarryRow, CloseMode, Pair, PairEntry, PairHedge, PairInterval, PairKind, PairRiskSize, PairStats } from "../types";
import { ShieldLine } from "./ChasePanel";
import { ShieldChip } from "./ShieldChip";
import { TicketGroup } from "./TicketSummary";
import { FundingPayback, pairNetFundingApr, pairRoundTripBps } from "./funding";
import { PairPulse } from "./MarketPulse";
import { PairLedgerLine, StatTile } from "./PairLedger";
import { RiskFields, SizePct, useRiskSize } from "./sizing";
import { LeggingRisk, SLOW_MONEY_NOTE } from "./LeggingRisk";
import { ActionButton, Disclosure, EmptyState, ErrorLine, EventFeed, ExecNote, FeeEdge, Field, NumberInput, Segmented, SizingSwitch, Spark, TimingReadout, Toggle } from "./ui";
import { theme } from "../theme/theme";
import { useThemeVersion } from "../theme/useTheme";
import { Select } from "./Select";

const STATE_TONE: Record<Pair["state"], string> = {
  opening: "border-line text-fg",
  open: "border-ink-600 text-fg-strong",
  closing: "border-amber/50 text-amber",
  closed: "border-line text-fg-dim",
  reverted: "border-amber/50 text-amber",
  failed: "border-ask/60 text-ask",
};

/** One-click pairs: [label, leg A symbol, leg B symbol, where to look first]. */
const PRESETS: [string, string, string, "hip3" | "crypto"][] = [
  ["NVDA / XYZ100", "NVDA", "XYZ100", "hip3"],
  ["GOLD / SILVER", "GOLD", "SILVER", "hip3"],
  ["ETH / BTC", "ETH", "BTC", "crypto"],
  ["SOL / ETH", "SOL", "ETH", "crypto"],
];

/** Finds the listing of a symbol: the validator perp for crypto, else xyz, else any deployer. */
function resolveSymbol(symbol: string, prefer: "hip3" | "crypto"): string | null {
  const { marketByCoin, markets } = getSnapshot();
  if (prefer === "crypto" && marketByCoin.has(symbol)) return symbol;
  if (marketByCoin.has(`xyz:${symbol}`)) return `xyz:${symbol}`;
  const listed = markets.filter((m) => m.hip3 && symbolOf(m.coin).toUpperCase() === symbol).sort((a, b) => b.volume - a.volume)[0];
  if (listed) return listed.coin;
  return marketByCoin.has(symbol) ? symbol : null;
}

function PairCard(props: { pair: Pair; paper: boolean; now: number }) {
  useThemeVersion();
  const { pair } = props;
  const [error, setError] = useState("");
  const [open, setOpen] = useState(pair.state !== "closed");
  // Spot-Perp Cash & Carry: leg A the spot, leg B its perp, always long spot / short perp
  const carry = pair.config.kind === "carry";
  const active = pair.state === "opening" || pair.state === "open";
  const closing = pair.state === "closing";
  const pnl = pair.pnl_usd ?? 0;
  const series = pair.series.map((p) => p.pnl_pct ?? p.spread_pct);
  const hasPnl = pair.series.some((p) => p.pnl_pct != null);
  const lines = [];
  if (hasPnl && pair.config.tp_pct) lines.push({ value: pair.config.tp_pct, color: theme.color("spark-up"), label: `TP +${pair.config.tp_pct}%` });
  if (hasPnl && pair.config.sl_pct) lines.push({ value: -pair.config.sl_pct, color: theme.color("ask"), label: `SL -${pair.config.sl_pct}%` });
  const canFlatten = pair.state === "failed" && (Number(pair.leg_a.position) !== 0 || Number(pair.leg_b.position) !== 0);
  const makerClosing = closing && pair.close_mode === "maker" && pair.close_chase && !pair.close_chase.outcome;
  const close = (mode: CloseMode) => post("/api/pairs/close", { id: pair.id, mode });
  // Net funding of the pair from the latest market contexts, and what the round trip costs.
  const marketA = useStore((s) => s.marketByCoin.get(pair.config.leg_a));
  const marketB = useStore((s) => s.marketByCoin.get(pair.config.leg_b));
  const nameA = marketName(pair.config.leg_a, marketA);
  const nameB = marketName(pair.config.leg_b, marketB);
  // a carry collects the perp's funding on its short; the spot pays none
  // the core's own figure when it sends one (an older core sends none)
  const netApr = pair.net_funding_apr_pct != null ? pair.net_funding_apr_pct : carry ? (marketB ? carryNetAprPct(marketB.funding) : null) : marketA && marketB ? pairNetFundingApr(pair.config.long_spread, pair.config.beta, marketA.funding, marketB.funding) : null;
  const cells = cardCells(pair, props.now);
  // round first (to the tenth): a rate of -0.04 % reads "+0.0% APR", not "-0.0% APR"
  const aprShown = netApr == null ? null : rounded(netApr, 1);
  const guard = pair.funding_guard;
  const unwindHint =
    pair.config.close_mode === "maker" ? "Sell the spot passively (Anti-Snipe on) and buy the perp back in step; taker after the timeout" : "Sell the spot and buy the perp back now, with IOC orders";

  return (
    <div className={cx("panel task-card", (active || closing) && "border-ink-600")}>
      {/* wraps in a narrow column (1080p at 150 %): the close buttons never end up past the card's edge */}
      <div className="flex flex-wrap items-center gap-2 gap-y-1 border-b border-line px-3 py-2">
        {carry ? (
          <span className="chip border-ink-600 text-fg-strong" title="Spot-Perp Cash & Carry: long the spot, short the same quantity of its perp, collecting the funding">
            carry
          </span>
        ) : (
          <span className={cx("chip", pair.config.long_spread ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{pair.config.long_spread ? "long spread" : "short spread"}</span>
        )}
        <span className="text-value font-bold text-fg">
          {nameA} <span className="text-fg-faint">/</span> {nameB}
        </span>
        <span className={cx("chip", STATE_TONE[pair.state])} title={pair.state === "reverted" ? "The perp hedge was refused: the spot was sold back and the carry aborted" : undefined}>
          {pair.state}
          {closing && ` · ${pair.close_mode}`}
        </span>
        <PlacementBadge info={placementOfTask("pair")} />
        {/* one unit, so a narrow card wraps it whole onto a second line; a card narrower than that wraps the unit too */}
        <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 gap-y-1">
          <span className={cx("num whitespace-nowrap text-hero-sm font-bold leading-none", pnl > 0 ? "text-bid" : pnl < 0 ? "text-ask" : "text-fg-dim")}>{fmtSignedUsd(pair.pnl_usd)}</span>
          <span className={cx("num whitespace-nowrap text-read", pnl >= 0 ? "text-bid" : "text-ask")}>{fmtPct(pair.pnl_pct, 3)}</span>
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{pair.id} · {fmtDuration((pair.finished_ms ?? props.now) - pair.started_ms)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0" onClick={() => setOpen(!open)} title={open ? "Collapse" : "Expand"} aria-expanded={open}>
            {open ? "−" : "+"}
          </button>
          {active &&
            (carry ? (
              <ActionButton onError={setError} onClick={() => close(pair.config.close_mode)} title={unwindHint}>
                Unwind Carry
              </ActionButton>
            ) : (
              <>
                <span className="label">Unwind</span>
                <ActionButton onError={setError} onClick={() => close("maker")} title="Unwind the pair: leg A passively (Anti-Snipe on), leg B in step; taker after the timeout">
                  Maker close
                </ActionButton>
                <ActionButton onError={setError} onClick={() => close("taker")} title="Unwind the pair now: both legs with IOC orders">
                  Taker close
                </ActionButton>
              </>
            ))}
          {makerClosing && (
            <ActionButton className="btn-ask" onError={setError} onClick={() => close("taker")}>
              Close now (taker)
            </ActionButton>
          )}
          {canFlatten && (
            <ActionButton className="btn-ask" onError={setError} onClick={() => close("taker")} title={carry ? "Sell the spot and buy the perp back now, with IOC orders" : undefined}>
              {carry ? "Unwind" : "Flatten"}
            </ActionButton>
          )}
          {!active && !closing && !canFlatten && (
            <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/dismiss", { id: pair.id })}>
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>

      {open && (
        <div className="task-grid grid grid-cols-[minmax(0,6fr)_minmax(0,5fr)] gap-3 p-3">
          <div className="space-y-2">
            <div className="overflow-x-auto" data-pair-legs>
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">Leg</th>
                  <th className="th text-right">Position</th>
                  <th className="th text-right">Target</th>
                  <th className="th text-right">Entry</th>
                  <th className="th text-right">Mid</th>
                  <th className="th text-right">PnL</th>
                  <th className="th text-right">Fees</th>
                </tr>
              </thead>
              <tbody>
                {[
                  { leg: pair.leg_a, name: nameA, role: carry ? "spot · maker" : "A · maker" },
                  { leg: pair.leg_b, name: nameB, role: carry ? "perp · hedge" : "B · hedge" },
                ].map(({ leg, name, role }) => (
                  <tr key={leg.coin}>
                    <td className="td">
                      <span className="text-fg">{leg.coin === pair.config.leg_a || leg.coin === pair.config.leg_b ? name : leg.coin}</span> <span className="text-read text-fg-faint">{role}</span>
                    </td>
                    <td className={cx("td text-right", Number(leg.position) > 0 ? "text-bid" : Number(leg.position) < 0 ? "text-ask" : "text-fg-dim")}>{leg.position}</td>
                    <td className="td text-right text-fg-dim">{leg.target_sz}</td>
                    <td className="td text-right">{fmtPx(leg.entry_px)}</td>
                    <td className="td text-right">{fmtPx(leg.mid)}</td>
                    <td className={cx("td text-right", (leg.pnl_usd ?? 0) >= 0 ? "text-bid" : "text-ask")}>{fmtSignedUsd(leg.pnl_usd)}</td>
                    <td className="td text-right text-fg-dim">{fmtUsd(leg.fees_usd, 3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <div className="grid grid-cols-4 gap-1.5" data-pair-hedge-tiles>
              <StatTile label="Unhedged" title="Notional of leg A not yet covered by leg B" valueClass={Math.abs(pair.unhedged_usd) > 25 ? "text-amber" : "text-fg-strong"}>
                {fmtSignedUsd(pair.unhedged_usd)}
              </StatTile>
              <StatTile label="Hedges">{pair.hedges}</StatTile>
              <StatTile label="Last hedge" title="Leg A fill received, then hedge acknowledged">
                {pair.last_hedge_ms != null ? `${pair.last_hedge_ms} ms` : "—"}
              </StatTile>
              <StatTile label="Worst hedge">{pair.max_hedge_ms != null ? `${pair.max_hedge_ms} ms` : "—"}</StatTile>
            </div>
            {!carry && (
              <div data-pair-stats className="num flex flex-wrap gap-x-3 gap-y-0.5 text-read text-fg-dim">
                <span className="whitespace-nowrap" title="price of leg A over the price of leg B, from the current mids">
                  ratio <span className="text-fg">{cells.ratio}</span>
                </span>
                <span className="whitespace-nowrap" title={cells.zTitle}>
                  z <span className="text-fg">{cells.z}</span>
                  {pair.z_stats && <span className="text-fg-faint"> · {zAgeText(pair.z_stats, props.now)}</span>}
                </span>
                <span className="whitespace-nowrap" title="the funding the pair collects now at its beta, % a year of leg A's notional">
                  combined funding <span className={cx("font-semibold", aprShown == null ? "text-fg" : aprShown >= 0 ? "text-bid" : "text-ask")}>{cells.funding}</span>
                </span>
              </div>
            )}
            <PairLedgerLine pair={pair} carry={carry} now={props.now} aprNowPct={aprShown} />
            <ShieldLine chase={pair.close_chase ?? pair.chase} now={props.now} />
            {(active || guard) && (
              <div className="num flex flex-wrap items-baseline gap-x-3 text-read text-fg-dim">
                <span title="net funding the pair collects per year on the leg-A notional">
                  net funding <span className={cx("font-semibold", aprShown == null ? "text-fg" : aprShown >= 0 ? "text-bid" : "text-ask")}>{aprShown == null ? "—" : `${aprShown >= 0 ? "+" : ""}${aprShown.toFixed(1)}% APR`}</span>
                </span>
                {active && marketA && marketB && (
                  <FundingPayback aprPct={netApr} legUsd={pair.config.usd_per_leg} feesBps={pairRoundTripBps(marketA, marketB, pair.config.beta, pair.config.close_mode === "maker")} />
                )}
                {guard && (
                  <span
                    className={guard.tripped ? "text-amber" : guard.below_since_ms != null ? "text-amber" : "text-fg-dim"}
                    title={FUNDING_GUARD_NOTE}
                  >
                    Funding Guard {guardChipText(guard.config)}
                    {guard.tripped ? " · unwound" : guard.below_since_ms != null ? ` · below for ${fmtDuration(props.now - guard.below_since_ms)}` : " · armed"}
                  </span>
                )}
              </div>
            )}
            <div className="text-read text-fg-faint">
              entry {chasePhaseWords(pair.chase.phase).word} · {pair.chase.filled_sz}/{pair.chase.total_sz}
              {pair.close_chase && (
                <span className="text-amber">
                  {" "}
                  · maker close {chasePhaseWords(pair.close_chase.phase).word} {pair.close_chase.filled_sz}/{pair.close_chase.total_sz}
                  {pair.close_chase.resting_px && ` @ ${pxText(pair.close_chase.resting_px)}`}
                </span>
              )}{" "}
              {carry ? `· unwind: ${pair.config.close_mode} · ` : `· ${Number(pair.config.beta) === 1 ? "dollar-neutral (β 1)" : `β ${pair.config.beta}`} · entry: ${entryOf(pair)} · close: ${pair.config.close_mode} (stop loss: taker) · `}
              <TimingReadout timing={pair.last_hedge_timing} paper={props.paper} />
            </div>
            {pair.reason && <div className={cx("whitespace-pre-line text-read", pair.state === "failed" ? "text-ask" : pair.state === "reverted" ? "text-amber" : "text-fg-dim")}>{explain(pair.reason)}</div>}
            <ErrorLine message={error} />
            <div className="border border-line bg-ink-900">
              <div className="label border-b border-line px-2 py-1">Events</div>
              <EventFeed events={pair.events} paper={props.paper} className="h-[104px]" />
            </div>
          </div>
          <div className="border border-line bg-ink-900 p-2">
            <div className="label mb-1">{hasPnl ? "Pair PnL, % of leg size" : "Spread since start, %"}</div>
            <Spark values={series} height={226} lines={lines} format={(v) => `${rounded(v, 3) >= 0 ? "+" : ""}${rounded(v, 3).toFixed(3)}%`} />
          </div>
        </div>
      )}
    </div>
  );
}

/** The estimate under the Estimate button: ratio, z at the current mids, correlation, half-life and the funding of the direction chosen. */
function EstimateBox(props: { stats: PairStats; long: boolean; betaTyped: number | null }) {
  const { stats } = props;
  const rows = statsRows(stats, props.long);
  const edited = props.betaTyped != null && stats.hedge_mode === "beta" && Math.abs(props.betaTyped - Number(betaText(stats.beta))) > 1e-9;
  const warning = betaWarning(stats.beta);
  return (
    <div data-pair-estimate className="num border border-ink-600 bg-ink-800 px-2 py-1.5 text-read text-fg-dim" title={`${rows.window}, ${stats.interval} candle closes`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="whitespace-nowrap">
          beta <span className="text-value font-bold text-fg">{rows.beta}</span>
        </span>
        <span className="whitespace-nowrap">
          correlation <span className="text-fg">{rows.correlation}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2">
        <span className="whitespace-nowrap">
          ratio <span className="text-fg">{rows.ratio}</span> <span className="text-fg-faint">(mean {rows.mean})</span>
        </span>
        <span className="whitespace-nowrap" title="the spread's distance from the window's mean at the current prices, in standard deviations">
          z now <span className="font-semibold text-fg">{rows.zNow}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2">
        <span className="whitespace-nowrap" title="bars for half of a gap to the mean to close, when the spread reverts">
          half-life <span className="text-fg">{rows.halfLife}</span>
        </span>
      </div>
      <div className="whitespace-nowrap" title={`what the pair collects now in funding, long A / short B for ${props.long ? "this direction" : "the other direction"}, % a year of leg A's notional`}>
        funding ({props.long ? "long" : "short"} spread) <span className="text-fg">{rows.funding}</span>
      </div>
      <div className="text-fg-faint">
        {rows.window}
        {edited && ` · the field was edited from this estimate (${rows.beta})`}
      </div>
      {warning && <div className="mt-0.5 whitespace-normal break-words font-sans text-amber">{warning}</div>}
    </div>
  );
}

interface PairPreview {
  kind: PairKind;
  legA: string;
  legB: string;
  long: boolean;
  legUsd: number;
  tp: number | null;
  sl: number | null;
  fundingGuard: boolean;
  shield: boolean;
}

// READY TO EXECUTE (Pairs): the pair the form would open, its fees and its exits, until a pair runs
function PairReadyCard(props: { preview: PairPreview }) {
  const p = props.preview;
  const carry = p.kind === "carry";
  const marketA = useStore((s) => s.marketByCoin.get(p.legA));
  const marketB = useStore((s) => s.marketByCoin.get(p.legB));
  const ready = Boolean(marketA && marketB);
  const toggles = (
    <>
      Funding Guard <span className={p.fundingGuard ? "font-semibold text-fg-strong" : "text-fg-faint"}>{p.fundingGuard ? "ON" : "OFF"}</span> · <span title={SHIELD_NOTE}>Anti-Snipe</span>{" "}
      <span className={p.shield ? "font-semibold text-fg-strong" : "text-fg-faint"}>{p.shield ? "ON" : "OFF"}</span>
    </>
  );
  return (
    <section className="panel shrink-0">
      <div className="panel-hd">
        <span className="panel-title">Ready to execute</span>
        <span className="text-read text-fg-faint">no pair running</span>
      </div>
      {ready && carry ? (
        <div className="space-y-1.5 px-3 py-2.5 text-read">
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Carry</span>
            <span className="min-w-0 text-fg">
              <span className="text-bid">BUY</span> spot <span className="num font-semibold text-fg-strong">{marketName(p.legA, marketA)}</span> / <span className="text-ask">SHORT</span> perp{" "}
              <span className="num font-semibold text-fg-strong">{marketName(p.legB, marketB)}</span> · <span className="num">{fmtSizeUsd(p.legUsd)}</span> per leg
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Fees</span>
            <span className="min-w-0 text-fg-dim">
              {/* builder codes do not apply to the buying side of spot trades */}
              spot maker <span className="num text-fg">{fmtFixed(marketA?.maker_bps ?? 0, 2)} bps</span> (no builder fee on a spot buy) · perp taker hedge{" "}
              <span className="num text-fg">{fmtFixed(marketB?.taker_bps ?? 0, 2)} bps</span>
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Exits</span>
            <span className="min-w-0 text-fg-dim">Unwind Carry on the card · {toggles}</span>
            <ShieldChip className="self-center" />
          </div>
        </div>
      ) : ready ? (
        <div className="space-y-1.5 px-3 py-2.5 text-read">
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Pair</span>
            <span className="min-w-0 text-fg">
              <span className={p.long ? "text-bid" : "text-ask"}>{p.long ? "LONG" : "SHORT"}</span> <span className="num font-semibold text-fg-strong">{marketName(p.legA, marketA)}</span> /{" "}
              <span className={p.long ? "text-ask" : "text-bid"}>{p.long ? "SHORT" : "LONG"}</span> <span className="num font-semibold text-fg-strong">{marketName(p.legB, marketB)}</span> · <span className="num">{fmtSizeUsd(p.legUsd)}</span> per leg
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Fees</span>
            <span className="min-w-0 text-fg-dim">
              leg A maker <span className="num text-fg">{fmtFixed(marketA?.maker_bps ?? 0, 2)} bps</span> · leg B taker hedge{" "}
              <span className="num text-fg">{fmtFixed(marketB?.taker_bps ?? 0, 2)} bps</span>, no KERF fee
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="label w-16 shrink-0">Exits</span>
            <span className="min-w-0 text-fg-dim">
              TP <span className="num text-fg">{p.tp ? `${p.tp}%` : "off"}</span> · SL <span className="num text-fg">{p.sl ? `${p.sl}%` : "off"}</span> · {toggles}
            </span>
            <ShieldChip className="self-center" />
          </div>
        </div>
      ) : (
        <EmptyState
          name="pair-ready"
          className="!h-auto"
          title={carry ? "No carry open" : "No pair open"}
          hint={
            carry
              ? "Pick a spot market with a linked perp on the left, or press Open carry on the Edge Radar: the carry, its fees and its exits show here before you open it."
              : "Pick two legs on the left (or a preset), or press Open arb pair on the Edge Radar: the pair, its fees and its exits show here before you open it."
          }
        />
      )}
    </section>
  );
}

const CARRY_PREVIEW_POLL_MS = 5000;
/** how soon a preview that waits for the account's leverage is asked again */
const CARRY_LEVERAGE_RETRY_MS = 1000;

/**
 * `/api/carry/preview`: asked 400 ms after the inputs change and every 5 s while the page is on
 * screen (a hidden page asks nothing). `fresh` is false for another size, and once the answer is
 * older than two polls: a page that comes back from the background asks at once, and until that
 * answer is in the preview is dimmed and START waits for it. A live engine that has no reading
 * of the account's leverage on the perp yet (`leverage_source: "unread"`) has just asked
 * Hyperliquid for it: it is asked again a second later, not a whole poll later.
 */
function useCarryPreview(body: { spot: string; perp: string; usd: number } | null): { preview: CarryPreview | null; fresh: boolean; error: string } {
  const key = body ? JSON.stringify(body) : "";
  // another market drops the last answer at once; another size keeps it until the next one is in
  const scope = body ? `${body.spot}|${body.perp}` : "";
  const [answer, setAnswer] = useState<{ key: string; scope: string; data: CarryPreview; at: number } | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  // moves on every poll tick and on a return from the background, so an answer ages on screen
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!key) return;
    let alive = true;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      setNow(Date.now());
      if (document.hidden) return;
      post<CarryPreview>("/api/carry/preview", JSON.parse(key))
        .then((data) => {
          if (!alive) return;
          const at = Date.now();
          setAnswer({ key, scope, data, at });
          setNow(at);
          setError(null);
          clearTimeout(soon);
          if (data.leverage_source === "unread") soon = setTimeout(run, CARRY_LEVERAGE_RETRY_MS);
        })
        .catch((e: Error) => alive && setError({ key, message: e.message }));
    };
    const first = setTimeout(run, 400);
    const timer = setInterval(run, CARRY_PREVIEW_POLL_MS);
    const onVisible = () => !document.hidden && run();
    document.addEventListener("visibilitychange", onVisible);
    // an answer that never comes (the engine is gone) must still age: checked once it is due
    const aging = setInterval(() => setNow(Date.now()), CARRY_PREVIEW_MAX_AGE_MS);
    return () => {
      alive = false;
      clearTimeout(first);
      clearTimeout(soon);
      clearInterval(timer);
      clearInterval(aging);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, scope]);
  return {
    preview: answer && answer.scope === scope ? answer.data : null,
    fresh: answer !== null && previewFresh(answer.key, key, answer.at, now),
    error: error && error.key === key ? error.message : "",
  };
}

/** The carry preview under the size: what it buys, the margin, basis, funding, costs, and the funds it lacks. */
function CarryPreviewBox(props: { preview: CarryPreview | null; fresh: boolean; error: string; token: string; szDecimals?: number; waiting: string }) {
  const { preview } = props;
  if (props.error) return <div className="whitespace-pre-line break-words border border-ask/40 bg-ask/[0.06] px-2 py-1.5 text-read text-ask">No carry preview: {props.error}</div>;
  if (!preview) return <div className="num border border-line bg-ink-900 px-2 py-1.5 text-read text-fg-faint">{props.waiting}</div>;
  const text = previewText(preview, props.token, props.szDecimals);
  const problem = props.fresh ? previewProblem(preview) : null;
  const funding = rounded(preview.funding_apr_pct, 1);
  return (
    <div
      data-carry-preview={props.fresh ? "fresh" : "stale"}
      className={cx("num border px-2 py-1.5 text-read", problem ? "border-ask/40 bg-ask/[0.06]" : "border-ink-600 bg-ink-800", !props.fresh && "opacity-60")}
      title={`${props.fresh ? "" : "Out of date: waiting for a fresh answer of the engine. "}${text.mode}. Entry: fees and spread of both legs on the way in; round trip: in and out; break-even: hours of funding at the current rate that pay for the round trip.`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-fg-dim">Buys</span>
        <span className="truncate whitespace-nowrap text-value font-bold text-fg">
          {text.base} <span className="text-read font-normal text-fg-dim">= {text.spot}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2 text-fg-dim">
        <span className="whitespace-nowrap">
          perp margin <span className="text-fg">{text.margin}</span>
        </span>
        <span className="whitespace-nowrap">
          basis <span className="text-fg">{text.basis}</span>
        </span>
      </div>
      <div className="flex justify-between gap-2 text-fg-dim">
        <span className="whitespace-nowrap">
          funding <span className={funding > 0 ? "text-bid" : funding < 0 ? "text-ask" : "text-fg"}>{text.funding}</span>
        </span>
        <span className="whitespace-nowrap">
          break-even <span className="font-semibold text-fg-strong">{text.breakeven}</span>
        </span>
      </div>
      <div className="text-fg-dim">
        entry <span className="text-fg">{text.entry}</span> · round trip <span className="text-fg">{text.roundTrip}</span>
      </div>
      {/* the whole line, wrapped: two balances in dollars and cents do not fit one line of this column, and an ellipsis ate the perps one */}
      <div className="break-words text-fg-faint" data-carry-balances>
        {text.balances}
      </div>
      {/* live: whose leverage the margin above is counted at - the account's by Hyperliquid, or none read yet (START waits for it) */}
      {text.leverageNote && (
        <div className="break-words text-fg-faint" data-carry-leverage={preview.leverage_source}>
          {text.leverageNote}
        </div>
      )}
      {problem && <div className="mt-1 border-t border-ask/30 pt-1 font-sans text-read font-semibold leading-snug text-ask">{problem}</div>}
      {!props.fresh && <div className="mt-1 border-t border-line pt-1 font-sans text-fg-dim">out of date - refreshing…</div>}
    </div>
  );
}

// the pair cards: the only part of this tab that follows the 4 Hz state stream
function PairList(props: { paper: boolean; preview: PairPreview }) {
  const pairs = useStore((s) => s.state?.pairs) ?? [];
  const now = useStore((s) => s.state?.now) ?? 0;
  const active = pairs.some((p) => p.state === "opening" || p.state === "open" || p.state === "closing");
  return (
    <>
      {!active && <PairReadyCard preview={props.preview} />}
      {pairs.map((pair) => (
        <PairCard key={pair.id} pair={pair} paper={props.paper} now={now} />
      ))}
    </>
  );
}

const NO_CARRY: CarryRow[] = [];

/** The Funding Guard fields of one form mode. */
interface GuardForm {
  on: boolean;
  apr: string;
  /** minutes */
  sustain: string;
}

export function PairsPanel() {
  const markets = useStore((s) => s.markets);
  const selected = useStore((s) => s.state?.selected.coin) ?? "";
  const hello = useStore((s) => s.hello);
  const intent = useStore((s) => s.pairIntent);
  // select the stored array itself: a selector must return a stable reference
  const radarArbs = useStore((s) => s.radar?.arbs);
  const topArbs = (radarArbs ?? []).slice(0, 3);
  const radarCarry = useStore((s) => s.radar?.carry) ?? NO_CARRY;
  const paper = hello?.exec_mode !== "live";

  const [kind, setKind] = useState<PairKind>("spread");
  const carry = kind === "carry";
  const [legA, setLegA] = useState("");
  const [legB, setLegB] = useState("");
  // the carry's spot market; its perp is the market's link
  const [carrySpot, setCarrySpot] = useState("");
  const [direction, setDirection] = useState<"long" | "short">("long");
  const [usd, setUsd] = useState("1000");
  const [sizing, setSizing] = useState<"usd" | "risk">("usd");
  const [risk, setRisk] = useState("50");
  // the desk went to another mode or account: the sizes typed for the one before are gone
  useEffect(
    () =>
      onSizesAnew(() => {
        setUsd("1000");
        setSizing("usd");
        setRisk("50");
      }),
    [],
  );
  const [leverage, setLeverage] = useState("10");
  const [beta, setBeta] = useState("1");
  const [hedge, setHedge] = useState<PairHedge>("beta");
  const [entryMode, setEntryMode] = useState<PairEntry>("passive");
  const [statsInterval, setStatsInterval] = useState<PairInterval>("1h");
  const [statsBars, setStatsBars] = useState(String(DEFAULT_BARS));
  // the last estimate, with the legs it was made for
  const [estimate, setEstimate] = useState<{ legs: string; data: PairStats } | null>(null);
  const [statsError, setStatsError] = useState("");
  const [tp, setTp] = useState("0.5");
  const [sl, setSl] = useState("0.5");
  const [slippage, setSlippage] = useState("10");
  const [slice, setSlice] = useState("250");
  const [closeMode, setCloseMode] = useState<CloseMode>("maker");
  const [shield, setShield] = useState(true);
  // the Funding Guard starts OFF for both (src/carry.ts `defaultGuards`): a 15 minute sustain unwound a carry on the first dip of the funding, long before its round trip was paid; switched on it waits 8 hours
  const [guards, setGuards] = useState<Record<PairKind, GuardForm>>(defaultGuards);
  const [error, setError] = useState("");
  const extPresets = useStore((s) => s.extensions?.presets.pairs);
  const { on: fundingGuard, apr: guardApr, sustain: guardSustain } = guards[kind];
  const setGuard = (patch: Partial<GuardForm>) => setGuards((all) => ({ ...all, [kind]: { ...all[kind], ...patch } }));

  // defaults once markets are known, and only once: a leg the user clears to type another market
  // must stay empty
  const defaulted = useRef(false);
  useEffect(() => {
    if (defaulted.current || markets.length === 0) return;
    defaulted.current = true;
    const has = (coin: string) => getSnapshot().marketByCoin.has(coin);
    // a spread pairs two perps: a selected spot pair is no default for leg A
    const perp = selected && !isSpot(getSnapshot().marketByCoin.get(selected)) ? selected : "";
    if (!legA) setLegA(has("xyz:NVDA") ? "xyz:NVDA" : perp || "ETH");
    if (!legB) setLegB(has("xyz:XYZ100") ? "xyz:XYZ100" : "BTC");
  }, [markets.length, selected, legA, legB]);

  // OPEN ARB PAIR / OPEN CARRY from the radar.
  const seen = useRef(0);
  useEffect(() => {
    if (!intent || intent.nonce === seen.current) return;
    seen.current = intent.nonce;
    if (intent.kind === "carry") {
      setKind("carry");
      setCarrySpot(intent.legA);
      return;
    }
    setKind("spread");
    setLegA(intent.legA);
    setLegB(intent.legB);
    setDirection(intent.long ? "long" : "short");
    setBeta("1");
  }, [intent]);

  // the spot markets a carry can be opened on: linked in the market list, or scored by the radar
  const links = useMemo(() => carryLinks(markets, radarCarry), [markets, radarCarry]);
  const carryPerp = links.find((link) => link.spot === carrySpot)?.perp ?? null;
  // carry mode without a market yet: the radar's best carry, else the most traded link
  useEffect(() => {
    if (!carry || carrySpot || links.length === 0) return;
    const best = radarCarry.find((row) => links.some((link) => link.spot === row.spot));
    setCarrySpot(best?.spot ?? links[0].spot);
  }, [carry, carrySpot, links, radarCarry]);

  // the legs the form works with, in either mode
  const a = carry ? carrySpot : legA;
  const b = carry ? (carryPerp ?? "") : legB;
  const long = carry || direction === "long";
  const statsForm = { interval: statsInterval, bars: statsBars, hedge, beta };
  const betaValue = carry ? 1 : betaSent(statsForm);

  // the legs' suggestions: perps only, so the list never offers a spot coin (@107) the core refuses
  const options = useMemo(() => spreadLegOptions(markets), [markets]);
  const marketA = useStore((s) => s.marketByCoin.get(a));
  const marketB = useStore((s) => s.marketByCoin.get(b));
  const nameA = marketName(a, marketA);
  const nameB = marketName(b, marketB);
  const legsValid = Boolean(a && b && a !== b && marketA && marketB);
  // The pair's net funding as the core samples it for the chart (null until it charts these legs).
  const pulseFunding = useStore((s) => {
    const pulse = s.pairPulse;
    if (pulse.legA !== a || pulse.legB !== b) return null;
    return pulse.points[pulse.points.length - 1]?.funding_apr_pct ?? null;
  });

  // The core samples the pair for the chart above the cards - asked again for every new core
  // session (network, mode or account switch; KERF restarted), which follows no pair yet.
  const session = useStore((s) => s.sessionSeq);
  useEffect(() => {
    if (!legsValid) return;
    const timer = setTimeout(() => {
      post("/api/pairs/watch", { leg_a: a, leg_b: b, long_spread: long, beta: betaValue }).catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [a, b, long, betaValue, legsValid, session]);

  // a carry is sized in USD per leg only
  const sizingMode = carry ? "usd" : sizing;
  const sized = useRiskSize<PairRiskSize>(
    sizingMode === "risk" && legsValid && Number(risk) > 0 && Number(sl) > 0
      ? { coin: legA, leg_b: legB, beta: betaValue, risk_usd: Number(risk), stop_pct: Number(sl), leverage: Number(leverage) || null }
      : null,
  );
  const legUsd = sizingMode === "risk" ? (sized.data?.usd_per_leg ?? 0) : Number(usd);
  const usdNumber = Number(usd);
  const sizeProblem = sizingMode !== "usd" ? null : !(usdNumber > 0) ? "enter a size" : usdNumber < MIN_ORDER_USD ? `min $${MIN_ORDER_USD} per leg (Hyperliquid)` : null;
  const sustainMin = Number(guardSustain);
  const guardProblem = !fundingGuard
    ? null
    : !isFinite(Number(guardApr)) || guardApr.trim() === ""
      ? "enter the minimum net funding (% APR)"
      : !(sustainMin >= 1 && sustainMin <= 1440)
        ? "sustain between 1 and 1,440 minutes"
        : null;
  const preview = useCarryPreview(carry ? carryPreviewBody(carrySpot, carryPerp, legUsd) : null);
  // set under 2 hours the guard unwinds on a short dip: said under the field, with this carry's break-even when the preview has it
  const sustainWarning = fundingGuard ? guardSustainWarning(sustainMin, carry ? preview.preview?.breakeven_hours : null) : null;
  // why "Open pair" cannot run yet: said on click, never a silent button
  const blocked = carry
    ? carryBlocked({ spot: carrySpot, perp: carryPerp, sizeProblem, guardProblem, preview: preview.fresh ? preview.preview : null, previewError: preview.error })
    : !legA || !legB
      ? "Pick both legs first."
      : legA === legB
        ? "Leg A and leg B must be different markets."
        : spreadLegProblem(marketA, marketB) ||
          (!marketA || !marketB || !options.includes(legA) || !options.includes(legB)
            ? "One of the legs is not a market on this network."
          : sizing === "usd"
            ? sizeProblem && `Size: ${sizeProblem}.`
            : !(legUsd > 0)
              ? sized.error || "Waiting for the safe size…"
              : legUsd < MIN_ORDER_USD
                ? `The safe size per leg is below Hyperliquid's $${MIN_ORDER_USD} minimum - raise the risk or tighten the stop.`
                : guardProblem && `Funding Guard: ${guardProblem}.`);
  const guardConfig = fundingGuard ? { min_net_apr_pct: Number(guardApr) || 0, sustain_ms: Math.round(sustainMin * 60_000) } : null;

  // all that a person has set: Max and a percent are counted by the core, and its answer came under the press (src/pressedOn.ts). A size by risk goes with
  // the market by itself: of it only the risk is here
  const orderForm = [kind, carry ? [carrySpot, carryPerp] : [legA, legB, direction, beta, hedge, entryMode, tp, sl], sizingMode, sizingMode === "risk" ? [risk, leverage] : usd, slippage, slice, closeMode, shield, guardConfig];

  async function start() {
    // the statistics are asked for before the order goes: a desk that has gone Live meanwhile gets nothing
    const by = pressOnDesk();
    if (carry && carryPerp) {
      const started = await post<{ id: number }>(
        "/api/pairs/start",
        carryStartBody({
          spot: carrySpot,
          perp: carryPerp,
          usd: legUsd,
          slippageBps: Number(slippage) || 10,
          sliceUsd: Number(slice) > 0 ? Number(slice) : null,
          closeMode,
          shield,
          guard: guardConfig,
        }),
        undefined,
        by,
      );
      toast(`Carry #${started.id} opening · BUY ${nameA} / SHORT ${nameB} perp · ${fmtSizeUsd(legUsd)} per leg`, "ok");
      return;
    }
    // the card's z-score needs statistics built with the hedge this pair trades: asked again now,
    // so an edited beta is not left with the numbers of the last estimate
    const stats = tradedStatsRequest(legA, legB, statsForm);
    if (stats) await post<PairStats>("/api/pairs/stats", stats).catch((e: Error) => toast(`No z-score for this pair: ${explain(e.message)}`, "warn"));
    const started = await post<{ id: number }>("/api/pairs/start", {
      kind: "spread",
      leg_a: legA,
      leg_b: legB,
      long_spread: direction === "long",
      usd_per_leg: floorCents(legUsd),
      beta: betaValue,
      entry: entryMode,
      hedge,
      tp_pct: Number(tp) > 0 ? Number(tp) : null,
      sl_pct: Number(sl) > 0 ? Number(sl) : null,
      hedge_slippage_bps: Number(slippage) || 10,
      slice_usd: Number(slice) > 0 ? Number(slice) : null,
      close_mode: closeMode,
      shield_enabled: shield,
      funding_guard: guardConfig,
    }, undefined, by);
    toast(`Pair #${started.id} opening · ${direction === "long" ? "LONG" : "SHORT"} ${legA} / ${legB} · ${fmtSizeUsd(legUsd)} per leg`, "ok");
  }

  const applyPreset = (x: string, y: string, isLong = true) => {
    setLegA(x);
    setLegB(y);
    setDirection(isLong ? "long" : "short");
    setBeta("1");
    setEstimate(null);
  };

  const estimateBody = estimateRequest(legA, legB, statsForm);
  const betaProblem = hedge === "beta" && betaOf(beta) == null ? "a beta above zero" : null;
  async function runEstimate() {
    if (!estimateBody) return;
    const data = await post<PairStats>("/api/pairs/stats", estimateBody);
    setEstimate({ legs: `${legA}|${legB}`, data });
    setStatsError("");
    // the estimate fills the field, which stays editable; a beta that is not above zero is shown, not filled
    if (!betaWarning(data.beta)) setBeta(betaText(data.beta));
  }
  const shownEstimate = estimate && estimate.legs === `${legA}|${legB}` ? estimate.data : null;

  // the carry picker; a market whose link dropped stays listed while it is the one chosen
  const pickable: CarryLink[] = carrySpot && !carryPerp ? [{ spot: carrySpot, perp: "", name: `${nameA} (no linked perp now)` }, ...links] : links;
  const spotToken = marketA ? spotTokens(marketA).base : nameA;
  const tuning = `${carry ? "" : `${hedge === "dollar_neutral" ? "Dollar-neutral" : `Beta ${beta || "1"}`} · ${entryMode === "synchronized" ? "Synchronized" : "Passive"} · `}${Number(slice) > 0 ? `Slice $${slice}` : "No slice"} · Anti-Snipe ${shield ? "ON" : "OFF"}`;

  return (
    <div className="split-box h-full min-h-0 overflow-y-auto">
    <div className="split flex h-full min-h-0 gap-[6px]">
      <section className="panel flex w-[310px] shrink-0 flex-col">
        <div className="panel-hd">
          <span className="panel-title">Pair entry</span>
          <span className="num min-w-0 truncate text-read text-fg-dim">{a && b ? `${nameA} / ${nameB}` : carry ? "spot and perp" : "two legs"}</span>
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          <Segmented
            small
            value={kind}
            onChange={setKind}
            options={[
              { value: "spread", label: "Spread", title: "Two perps: leg A worked passively, every fill hedged on leg B" },
              { value: "carry", label: "Spot-Perp Carry", title: "Cash & Carry: buy a spot token and short the same quantity of its perp, collecting the funding" },
            ]}
          />
          <div>
            <div className="label">{carry ? "Spot-Perp Cash & Carry" : "Pairs / Spread"}</div>
            <div className="mt-0.5 text-read text-fg-dim">
              {carry
                ? "The spot is bought passively; every fill is hedged with a short of the same quantity on its perp, which collects the funding while it is positive."
                : "Leg A is worked passively; every fill is hedged on leg B."}
            </div>
            <div className="mt-1 text-read leading-snug text-fg-faint" data-slow-note>
              {SLOW_MONEY_NOTE}
            </div>
          </div>
          {carry ? (
            radarCarry.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {radarCarry.slice(0, 3).map((row) => (
                  <button
                    key={row.spot}
                    type="button"
                    onClick={() => setCarrySpot(row.spot)}
                    className={cx("num whitespace-nowrap border px-1.5 py-0.5 text-read font-semibold transition-colors", row.spot === carrySpot ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line text-fg-dim hover:text-fg")}
                    title={`Edge radar: buy ${row.name || row.spot}, short ${row.perp} perp, funding ${aprText(row.funding_apr_pct)} a year, break-even ${breakevenText(row.breakeven_hours)}`}
                  >
                    ⇄ {row.base || row.name} {aprText(row.funding_apr_pct)}
                  </button>
                ))}
              </div>
            )
          ) : (
            <div className="flex flex-wrap gap-1">
              {PRESETS.map(([label, presetA, presetB, prefer]) => {
                const coinA = resolveSymbol(presetA, prefer);
                const coinB = resolveSymbol(presetB, prefer);
                const on = coinA === legA && coinB === legB;
                return (
                  <button
                    key={label}
                    type="button"
                    disabled={!coinA || !coinB}
                    onClick={() => coinA && coinB && applyPreset(coinA, coinB)}
                    className={cx("num target-sm whitespace-nowrap border px-1.5 text-read font-semibold transition-colors disabled:opacity-30", on ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line text-fg-dim hover:text-fg")}
                    title={coinA && coinB ? `${coinA} / ${coinB}` : "not listed on this network"}
                  >
                    {label}
                  </button>
                );
              })}
              {(extPresets ?? []).map((preset) => {
                const valid = getSnapshot().marketByCoin.has(preset.leg_a) && getSnapshot().marketByCoin.has(preset.leg_b);
                const on = preset.leg_a === legA && preset.leg_b === legB;
                return (
                  <button
                    key={`ext-${preset.module}-${preset.name}`}
                    type="button"
                    disabled={!valid}
                    onClick={() => {
                      applyPreset(preset.leg_a, preset.leg_b, preset.long_spread !== false);
                      if (preset.beta) setBeta(String(preset.beta));
                      if (preset.usd_per_leg) {
                        setSizing("usd");
                        setUsd(String(preset.usd_per_leg));
                      }
                    }}
                    className={cx("num target-sm max-w-full truncate border px-1.5 text-read font-semibold transition-colors disabled:opacity-30", on ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line border-dashed text-fg-dim hover:text-fg")}
                    title={`${preset.name} - extension preset (${preset.module ?? "local module"}): ${preset.leg_a} / ${preset.leg_b}${valid ? "" : " - not listed on this network"}`}
                  >
                    ⊕ {preset.name}
                  </button>
                );
              })}
              {topArbs.map((arb) => (
                <button
                  key={arb.base}
                  type="button"
                  onClick={() => applyPreset(arb.long, arb.short, true)}
                  className={cx("num target-sm whitespace-nowrap border px-1.5 text-read font-semibold transition-colors", arb.long === legA && arb.short === legB ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line text-fg-dim hover:text-fg")}
                  title={`Edge radar: long ${arb.long} / short ${arb.short}, edge ${fmtSignedBps(arb.edge_bps, 1)}`}
                >
                  ⇄ {arb.base} {fmtSignedBps(arb.edge_bps, 0)}
                </button>
              ))}
            </div>
          )}
          <datalist id="markets">
            {options.map((coin) => (
              <option key={coin} value={coin} />
            ))}
          </datalist>
          {carry ? (
            <>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Spot · maker">
                  <Select
                    label="Spot market of the carry"
                    value={carrySpot}
                    disabled={pickable.length === 0}
                    onChange={setCarrySpot}
                    title="Spot markets with a perp linked for Cash & Carry (same token, prices within 5%)"
                    options={pickable.length === 0 ? [{ value: "", label: "no spot market with a linked perp" }] : pickable.map((link) => ({ value: link.spot, label: link.name }))}
                  />
                </Field>
                <Field label="Perp · hedge">
                  <div className="num truncate border border-line bg-ink-950 px-2 py-1.5 text-value text-fg" title={carryPerp ? `${carryPerp}: the perp linked to this spot market, shorted as the hedge` : "no perp is linked to this spot market right now"}>
                    {carryPerp ? nameB : "—"}
                  </div>
                </Field>
              </div>
              <div className="flex items-baseline justify-between gap-2 border border-line bg-ink-950 px-2 py-1.5 text-read" title="A carry always buys the spot and shorts the same base quantity of the perp">
                <span className="label">Direction</span>
                <span className="font-semibold">
                  <span className="text-bid">Buy spot</span>
                  <span className="text-fg-dim">, </span>
                  <span className="text-ask">short perp</span>
                </span>
              </div>
              <Field label="Size per leg" error={sizeProblem}>
                <NumberInput value={usd} onChange={setUsd} suffix="USD" invalid={!!sizeProblem} />
              </Field>
              <CarryPreviewBox
                preview={preview.preview}
                fresh={preview.fresh}
                error={preview.error}
                token={spotToken}
                szDecimals={marketA?.sz_decimals}
                waiting={!carrySpot || !carryPerp ? "Pick a spot market with a linked perp: what the carry buys, needs and costs shows here." : sizeProblem ? `Enter a size of $${MIN_ORDER_USD} or more per leg.` : "computing the carry…"}
              />
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Leg A · maker">
                  <input className="field" list="markets" value={legA} onChange={(e) => setLegA(e.target.value)} />
                </Field>
                <Field label="Leg B · hedge">
                  <input className="field" list="markets" value={legB} onChange={(e) => setLegB(e.target.value)} />
                </Field>
              </div>
              <Segmented
                value={direction}
                onChange={setDirection}
                options={[
                  { value: "long", label: "Long A / Short B", tone: "bid" },
                  { value: "short", label: "Short A / Long B", tone: "ask" },
                ]}
              />
              <Field label="Hedge" hint={hedge === "beta" ? "leg B = beta x leg A" : "equal notionals"}>
                <Segmented
                  value={hedge}
                  onChange={(next) => {
                    setHedge(next);
                    setStatsError("");
                  }}
                  options={[
                    { value: "dollar_neutral", label: "Dollar-Neutral", title: "Leg B is sized at the dollar notional of leg A; the beta reads 1" },
                    { value: "beta", label: "Beta-Ratio", title: "Leg B is sized at beta times the notional of leg A, so the pair does not move with the market" },
                  ]}
                />
              </Field>
              {hedge === "beta" ? (
                <div className="space-y-1.5" data-pair-hedge="beta">
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Beta" hint="B / A" error={betaProblem} title="Dollars of leg B per dollar of leg A. Edit it freely: the estimate only fills it.">
                      <NumberInput value={beta} onChange={setBeta} invalid={!!betaProblem} />
                    </Field>
                    <Field label="Window" hint={`${MIN_BARS}-${MAX_BARS}`} error={barsProblem(statsBars)} title="Candle closes the statistics are computed from">
                      <NumberInput value={statsBars} onChange={setStatsBars} suffix="bars" invalid={!!barsProblem(statsBars)} />
                    </Field>
                  </div>
                  <div className="grid grid-cols-[1fr_auto] items-center gap-2">
                    <Segmented small value={statsInterval} onChange={setStatsInterval} options={STATS_INTERVALS.map((value) => ({ value, label: value, title: `${value} candles` }))} />
                    <ActionButton
                      className="btn-strong"
                      blocked={!legsValid ? "Pick two perp legs first." : barsProblem(statsBars) ? `Window: ${barsProblem(statsBars)}.` : null}
                      onError={(message) => setStatsError(message)}
                      onClick={runEstimate}
                      title="Least-squares slope of leg A's log returns on leg B's over the window; fills Beta, which stays editable"
                    >
                      Estimate
                    </ActionButton>
                  </div>
                  {shownEstimate && <EstimateBox stats={shownEstimate} long={direction === "long"} betaTyped={betaOf(beta)} />}
                  <ErrorLine message={statsError} />
                  <div className="text-read text-fg-faint">The card's z-score needs statistics built with the beta the pair trades: they are recomputed with the beta above when the pair opens.</div>
                </div>
              ) : (
                <div className="text-read text-fg-faint" data-pair-hedge="dollar_neutral">
                  Leg B is sized at the notional of leg A: the beta reads 1. The z-score on the card is built with a hedge of 1.
                </div>
              )}
              <Field label="Entry" hint={entryMode === "passive" ? "leg A post-only, B on its fills" : "both legs now, IOC"}>
                <Segmented
                  value={entryMode}
                  onChange={setEntryMode}
                  options={[
                    { value: "passive", label: "Passive", title: "Leg A is chased post-only and every fill is hedged on leg B" },
                    { value: "synchronized", label: "Synchronized", title: "Both legs go out at once as IOC orders within the hedge slippage: taker fees on both, no chase" },
                  ]}
                />
              </Field>
              <div className="flex items-center justify-between">
                <span className="label">Sizing</span>
                <SizingSwitch value={sizing} onChange={setSizing} />
              </div>
              {sizing === "risk" ? (
                <>
                  <RiskFields risk={risk} setRisk={setRisk} stop={sl} setStop={setSl} leverage={leverage} setLeverage={setLeverage} stopLabel="Stop (pair SL)" />
                  <div className={cx("num border px-2 py-1.5 text-read", sized.data ? "border-bid/40 bg-bid/[0.06]" : "border-line bg-ink-900")}>
                    {sized.data ? (
                      <>
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-fg-dim">Size per leg</span>
                          <span className="whitespace-nowrap text-value font-bold text-fg">{fmtSizeUsd(sized.data.usd_per_leg)}</span>
                        </div>
                        <div className="text-fg-dim">
                          leg B <span className="whitespace-nowrap text-fg">{fmtSizeUsd(sized.data.notional_b_usd)}</span> · margin <span className="whitespace-nowrap text-fg">{fmtSizeUsd(sized.data.margin_usd)}</span> · loss at
                          the {sl}% stop ~ <span className="whitespace-nowrap text-fg">{fmtUsd(sized.data.loss_at_stop_usd)}</span>
                        </div>
                      </>
                    ) : (
                      <span className="text-fg-faint">{sized.error || "computing…"}</span>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <Field label="Size per leg" error={sizeProblem}>
                    <NumberInput value={usd} onChange={setUsd} suffix="USD" invalid={!!sizeProblem} />
                  </Field>
                  <SizePct coin={legA} legB={legB} beta={betaValue} onUsd={(value) => setUsd(String(value))} disabled={!legsValid} />
                </>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Field label="Take profit">
                  <NumberInput value={tp} onChange={setTp} suffix="%" placeholder="off" />
                </Field>
                {sizing === "usd" ? (
                  <Field label="Stop loss">
                    <NumberInput value={sl} onChange={setSl} suffix="%" placeholder="off" />
                  </Field>
                ) : (
                  <div>
                    <div className="label mb-1">Stop loss</div>
                    <div className="num border border-line bg-ink-950 px-2 py-1.5 text-value text-fg">
                      {sl}% <span className="text-read text-fg-faint">= max risk</span>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
          <Field label="Close mode" hint={closeMode === "maker" ? (carry ? "spot sold passively, taker after 20 s" : "leg A passive, taker after 20 s") : "both legs at once, IOC"}>
            <Segmented
              value={closeMode}
              onChange={setCloseMode}
              options={[
                { value: "maker", label: "Maker close", title: CLOSE_MODE_NOTE.maker },
                { value: "taker", label: "Taker close", title: CLOSE_MODE_NOTE.taker },
              ]}
            />
          </Field>
          {!carry && marketA && marketB && legUsd > 0 && (
            <FundingPayback aprPct={pulseFunding} legUsd={legUsd} feesBps={pairRoundTripBps(marketA, marketB, betaValue, closeMode === "maker")} />
          )}
          <LeggingRisk carry={carry} />
          <ActionButton className="btn-lime w-full text-value" blocked={blocked} form={orderForm} onError={setError} onClick={start}>
            {carry ? "Open carry" : "Open pair"}
            {legUsd > 0 && ` · ${fmtSizeUsd(legUsd)} per leg`}
          </ActionButton>
          <ErrorLine message={error} />
          <TicketGroup name="pairs-execution" label="Execution" aside={<ShieldChip />}>
          <Disclosure
            id="pairs-tuning"
            title="Execution tuning"
            summary={fundingGuard ? `Funding Guard: ON <${guardApr || "0"}% / ${sustainText(sustainMin) === "-" ? "?" : sustainText(sustainMin)} · ${tuning}` : `${tuning} · Funding Guard: OFF`}
            wrap
          >
            <div className="grid grid-cols-2 gap-2">
              <Field label="Hedge slip.">
                <NumberInput value={slippage} onChange={setSlippage} suffix="bps" />
              </Field>
              <Field label="Entry slice" hint={Number(slice) > 0 && Number(slice) < MIN_ORDER_USD ? `shown as $${MIN_ORDER_USD} (min)` : undefined}>
                <NumberInput value={slice} onChange={setSlice} suffix="$" placeholder="off" />
              </Field>
            </div>
            <Toggle checked={shield} onChange={setShield} label={carry ? "Anti-Snipe Shield on the spot" : "Anti-Snipe Shield on leg A"} hint="The passive leg steps back when the flow turns against it." title={SHIELD_NOTE} />
            <Toggle
              checked={fundingGuard}
              onChange={(on) => setGuard({ on })}
              label="Funding Guard: auto-unwind on a funding flip"
              hint="when the net funding stays below the threshold: maker close, taker fallback"
              title={FUNDING_GUARD_NOTE}
            />
            {fundingGuard && (
              <div className="grid grid-cols-2 gap-2">
                <Field label="Min net APR" error={guardProblem && !isFinite(Number(guardApr)) ? guardProblem : null}>
                  <NumberInput value={guardApr} onChange={(apr) => setGuard({ apr })} suffix="%" />
                </Field>
                <Field label="Sustain" hint={sustainMin >= 1 && sustainMin <= 1440 ? `= ${sustainText(sustainMin)}` : undefined} error={guardProblem && !(sustainMin >= 1 && sustainMin <= 1440) ? guardProblem : null}>
                  <NumberInput value={guardSustain} onChange={(sustain) => setGuard({ sustain })} suffix="min" invalid={!(sustainMin >= 1 && sustainMin <= 1440)} />
                </Field>
              </div>
            )}
            {sustainWarning && (
              <div role="note" className="rounded-ctl border border-amber/60 bg-amber/10 px-2 py-1.5 text-read leading-snug text-amber" data-guard-warning>
                {sustainWarning}
              </div>
            )}
            {marketA && <FeeEdge taker={marketA.taker_bps} maker={marketA.maker_bps} builder={0} simulated={hello?.builder.simulated} compact />}
            {marketB && (
              <div className="num text-read text-fg-faint">
                {carry ? "perp" : "leg B"} hedge (taker): {fmtFixed(marketB.taker_bps, 2)} bps, no KERF fee
              </div>
            )}
          </Disclosure>
          </TicketGroup>
          <div className="text-read text-fg-faint">
            {carry
              ? "Exit: Unwind Carry on the card, or the Funding Guard once the funding stays below its threshold. FLATTEN ALL sells the spot leg too, unless you turn that off in Setup."
              : "TP / SL: combined PnL of both legs, % of the leg size, net of fees. Stop loss always closes as taker."}
          </div>
          <ExecNote paper={paper} />
        </div>
      </section>
      <div className="flex min-w-0 flex-1 flex-col gap-[6px] overflow-y-auto">
        <PairPulse />
        <PairList paper={paper} preview={{ kind, legA: a, legB: b, long, legUsd, tp: carry ? null : Number(tp) || null, sl: carry ? null : Number(sl) || null, fundingGuard, shield }} />
      </div>
    </div>
    </div>
  );
}
