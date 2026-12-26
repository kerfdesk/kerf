// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// EDGE RADAR: every loaded market scanned live for four kinds of edge. Each row has a one-click
// route into the tool that trades it.

import { useEffect, useState, type ReactNode } from "react";
import { carryCells, marketName } from "../carry";
import { cx, fmtBps, fmtCompact, fmtFixed, fmtPx, fmtSignedBps, rounded, symbolOf } from "../format";
import { getSnapshot, openGuard, openMaker, openPair, post, useStore } from "../store";
import type { ArbRow, CarryRow, DislocationRow, FundingRow, OiFlag, RadarClass, RuleHit, ThinRow } from "../types";
import { NextFunding } from "./funding";
import { SLOW_MONEY_NOTE } from "./LeggingRisk";
import { EmptyState, Truncated } from "./ui";

export const ISO_ADL_HINT =
  "ISO · ADL - isolated margin only. HIP-3 backstop liquidators only take markets with cross margin enabled, so a position that cannot be liquidated in a squeeze is closed by auto-deleveraging (ADL) against profitable traders. Size down and keep margin buffers.";

const OI_HINT: Record<OiFlag, string> = {
  CAP: "CAP - open interest is at 90% or more of this market's OI cap: new positions may be refused, and a squeeze finds no fresh liquidity.",
  "OI STRESS": "OI STRESS - crowded open interest (at least 2 days of volume, $250k+) meeting a very wide basis (|mark - oracle| >= 50 bps) or funding (>= 50% APR): the set-up of a squeeze. A heuristic flag, not a prediction.",
};

/** Amber micro-badge of an isolated-only market (`compact`: "ISO" for the narrow arb legs, same meaning). */
function IsoBadge(props: { compact?: boolean }) {
  return (
    <span className="ml-1 whitespace-nowrap border border-amber/50 px-0.5 text-caption font-bold leading-3 text-amber" title={ISO_ADL_HINT}>
      {props.compact ? "ISO" : "ISO · ADL"}
    </span>
  );
}

/** OI flag badge; `compact` (inside an Open interest column) says "STRESS" for OI STRESS. */
function OiBadge(props: { flag: OiFlag | null; compact?: boolean }) {
  if (!props.flag) return null;
  return (
    <span className={cx("ml-1 whitespace-nowrap border px-0.5 text-caption font-bold leading-3", props.flag === "CAP" ? "border-ask/60 text-ask" : "border-amber/50 text-amber")} title={OI_HINT[props.flag]}>
      {props.compact && props.flag === "OI STRESS" ? "Stress" : props.flag}
    </span>
  );
}

/** The rule mark of a market an extension rule matches right now. */
function HitMark(props: { hit: RuleHit | undefined }) {
  if (!props.hit) return null;
  return (
    <span className={cx("mr-1 text-read", props.hit.level === "warn" ? "text-amber" : "text-fg-dim")} title={`Extension rule "${props.hit.label}" (${props.hit.module}): ${props.hit.summary}`}>
      ⚑
    </span>
  );
}

type Category = "arb" | "dislocation" | "funding" | "thin";

const HINTS: Record<Category, string> = {
  arb: "Same underlying on different deployers. Funding pulls every perp to its own oracle, so the premium gap closes - long the discounted venue, short the rich one, and collect the funding difference while you wait.",
  dislocation:
    "Mark trading away from its oracle (amber > 10 bps, red > 25 bps). Funding charges the crowded side every hour until the gap closes - HIP-3 weekends and news are where it gets wide.",
  funding: "Hourly funding × 24 × 365. Hold the side that receives it and enter as a maker so fees don't eat the carry; hedge the price on another venue if you only want the yield.",
  thin: "Spread blown out against its own last minute, depth piled on one side: a sweep through the thin side travels far. Guard your orders there - or rest a wick-catcher ladder in its path.",
};

const LIQUID_USD = 250_000;

function fmtApr(value: number | null | undefined): string {
  if (value == null || !isFinite(value)) return "—";
  const abs = Math.abs(value);
  const text = Number(abs.toFixed(1)) >= 1000 ? abs.toFixed(0) : abs.toFixed(1);
  return `${value >= 0 || Number(text) === 0 ? "+" : "−"}${text}%`;
}

function fmtAge(ms: number, live: boolean): string {
  if (live && ms < 5_000) return "live";
  return ms < 1_000 ? "now" : `${Math.round(ms / 1000)}s`;
}

function Venue(props: { coin: string; growth?: boolean; iso?: boolean; compact?: boolean }) {
  // a spot pair listed here (a thin spot book, say) shows as its name, never as "@107 perp"; the
  // radar re-renders every second, so reading the market list here keeps up
  const market = getSnapshot().marketByCoin.get(props.coin);
  const spot = market?.kind === "spot";
  const [dex] = spot ? ["spot"] : props.coin.includes(":") ? props.coin.split(":") : ["perp"];
  return (
    <span className="whitespace-nowrap">
      <span className="text-fg">{spot ? marketName(props.coin, market) : symbolOf(props.coin)}</span> <span className="text-caption uppercase tracking-wider text-fg-faint">{dex}</span>
      {props.growth && (
        <span className="ml-0.5 text-read font-bold text-bid" title="growth mode: fees 90% lower">
          G
        </span>
      )}
      {props.iso && <IsoBadge compact={props.compact} />}
    </span>
  );
}

function RowButton(props: { onClick: () => void; children: ReactNode; tone?: "lime" | "plain"; title?: string }) {
  return (
    <button
      type="button"
      title={props.title}
      onClick={props.onClick}
      className={cx("btn btn-sm whitespace-nowrap px-2 text-read", props.tone === "lime" ? "btn-strong" : "")}
    >
      {props.children}
    </button>
  );
}

function bpsTone(value: number, warm: number, hot: number): string {
  const abs = Math.abs(value);
  return abs >= hot ? "font-bold text-ask" : abs >= warm ? "font-semibold text-amber" : "text-fg";
}

function ArbTable(props: { rows: ArbRow[] }) {
  if (props.rows.length === 0) return <EmptyState name="radar" title="No cross-deployer gap in this view" hint="An underlying needs two deployers with live prices. Pick All above, or turn off the liquid filter." />;
  return (
    // measured at 1280 px (1080p at 150 %): the funding header's longest word and the button need these (the button's column takes a point from the two venues' columns, whose cells cut with their tooltip: Inter's button is 4 px wider than Segoe UI's)
    <table className="tbl-fixed min-w-[860px]">
      <colgroup>
        <col style={{ width: "12%" }} />
        <col style={{ width: "14%" }} />
        <col style={{ width: "14.5%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "7.5%" }} />
        <col style={{ width: "6.5%" }} />
        <col style={{ width: "13.5%" }} />
      </colgroup>
      <thead>
        <tr>
          <th className="th">Asset</th>
          <th className="th">Long · discount</th>
          <th className="th">Short · premium</th>
          <th className="th text-right" title="raw price gap, short leg vs long leg">
            Price gap
          </th>
          <th className="th text-right" title="how far the two deployers' oracles are apart - this part does not close">
            Oracle basis
          </th>
          <th className="th text-right" title="premium of the short venue minus premium of the long venue: what funding works to close">
            Edge vs oracle
          </th>
          <th className="th text-right" title="the edge vs oracle at executable prices - sell the short venue's bid, buy the long venue's ask - minus the taker fee on both legs (a taker order carries no KERF fee). Still a convergence trade, not a riskless cross.">
            Exec edge, net
          </th>
          <th className="th text-right" title="funding the pair collects per year on the leg notional (negative = pays)">
            Pair funding APR
          </th>
          <th className="th text-right">24h vol</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => (
          <tr key={row.base} className="hover:bg-ink-800/60">
            <td className="td">
              <span className="font-semibold text-fg" title={`${row.venues} venues`}>
                {row.base}
              </span>{" "}
              {row.oi_flag ? <OiBadge flag={row.oi_flag} /> : <span className="text-read text-fg-faint">{row.venues} venues</span>}
            </td>
            <td className="td" title={`${row.long} ${fmtPx(row.long_px)}`}>
              <Venue coin={row.long} growth={row.long_growth} iso={row.long_iso} compact /> <span className="text-fg-dim">{fmtPx(row.long_px)}</span>
            </td>
            <td className="td" title={`${row.short} ${fmtPx(row.short_px)}`}>
              <Venue coin={row.short} growth={row.short_growth} iso={row.short_iso} compact /> <span className="text-fg-dim">{fmtPx(row.short_px)}</span>
              {!row.same_collateral && (
                <span className="ml-1 text-read text-amber" title="The two venues settle in different collateral: the gap includes the collateral's own price">
                  != coll.
                </span>
              )}
            </td>
            <td className="td text-right text-fg-dim">{fmtSignedBps(row.gap_bps, 1)}</td>
            <td className="td text-right text-fg-faint">{fmtSignedBps(row.oracle_gap_bps, 1)}</td>
            <td className={cx("td text-right", row.edge_bps >= 25 ? "font-bold text-bid" : row.edge_bps >= 10 ? "font-semibold text-bid" : "text-fg")}>{fmtSignedBps(row.edge_bps, 1)}</td>
            <td className={cx("td text-right", row.net_exec_bps != null && row.net_exec_bps > 0 ? "font-bold text-bid" : "text-fg-faint")}>
              {row.net_exec_bps != null ? fmtSignedBps(row.net_exec_bps, 1) : "…"}
            </td>
            <td className={cx("td text-right", row.funding_apr_pct > 0 ? "text-bid" : row.funding_apr_pct < 0 ? "text-ask" : "text-fg-dim")}>{fmtApr(row.funding_apr_pct)}</td>
            <td className="td text-right text-fg-dim">${fmtCompact(row.volume_usd)}</td>
            <td className="td !px-1 text-right">
              <RowButton tone="lime" onClick={() => openPair(row.long, row.short, true)} title={`Pairs tab: long ${row.long} / short ${row.short}`}>
                Open arb pair
              </RowButton>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DislocationTable(props: { rows: DislocationRow[]; hits: Map<string, RuleHit> }) {
  if (props.rows.length === 0) return <EmptyState name="radar" title="No market passes this filter" hint="Pick All above, or turn off the liquid filter." />;
  return (
    <table className="tbl-fixed min-w-[860px]">
      <colgroup>
        <col style={{ width: "19%" }} />
        <col style={{ width: "8.5%" }} />
        <col style={{ width: "8.5%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "7.5%" }} />
        <col style={{ width: "11%" }} />
        <col style={{ width: "5%" }} />
        <col style={{ width: "14.5%" }} />
      </colgroup>
      <thead>
        <tr>
          <th className="th">Market</th>
          <th className="th text-right">Mark</th>
          <th className="th text-right">Oracle</th>
          <th className="th text-right">Mark - oracle</th>
          <th className="th text-right" title="book mid against the oracle">
            Mid - oracle
          </th>
          <th className="th text-right">Funding APR</th>
          <th className="th text-right">24h vol</th>
          <th className="th text-right">Open interest</th>
          <th className="th text-right">Data</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => (
          <tr key={row.coin} className={cx("hover:bg-ink-800/60", Math.abs(row.dislocation_bps) >= 25 && "bg-ask/[0.06]")}>
            <td className="td">
              <HitMark hit={props.hits.get(row.coin)} />
              <Venue coin={row.coin} growth={row.growth_mode} iso={row.iso} />
            </td>
            <td className="td text-right">{fmtPx(row.mark)}</td>
            <td className="td text-right text-fg-dim">{fmtPx(row.oracle)}</td>
            <td className={cx("td text-right", bpsTone(row.dislocation_bps, 10, 25))}>{fmtSignedBps(row.dislocation_bps, 1)}</td>
            <td className="td text-right text-fg-dim">{fmtSignedBps(row.mid_dislocation_bps, 1)}</td>
            <td className={cx("td text-right", row.funding_apr_pct > 0 ? "text-bid" : row.funding_apr_pct < 0 ? "text-ask" : "text-fg-dim")}>{fmtApr(row.funding_apr_pct)}</td>
            <td className="td text-right text-fg-dim">${fmtCompact(row.volume_usd)}</td>
            <td className="td text-right text-fg-dim" title={row.oi_flag ? OI_HINT[row.oi_flag] : undefined}>
              <OiBadge flag={row.oi_flag} compact /> ${fmtCompact(row.oi_usd)}
            </td>
            <td className={cx("td text-right text-read", row.live ? "text-bid" : "text-fg-faint")}>{fmtAge(row.age_ms, row.live)}</td>
            <td className="td text-right">
              <span className="inline-flex gap-1">
                <RowButton onClick={() => openMaker(row.coin, row.dislocation_bps < 0)} title={`Smart Maker ${row.dislocation_bps < 0 ? "buy" : "sell"} toward the oracle`}>
                  Trade
                </RowButton>
                <RowButton onClick={() => openGuard(row.coin)} title="Watch with the HIP-3 Guard">
                  Guard
                </RowButton>
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FundingTable(props: { rows: FundingRow[]; hits: Map<string, RuleHit> }) {
  if (props.rows.length === 0) return <EmptyState name="radar" title="No market passes this filter" hint="Pick All above, or turn off the liquid filter." />;
  return (
    <table className="tbl-fixed min-w-[860px]">
      <colgroup>
        <col style={{ width: "19%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "10%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "12%" }} />
        <col style={{ width: "16%" }} />
      </colgroup>
      <thead>
        <tr>
          <th className="th">Market</th>
          <th className="th text-right">Funding / h</th>
          <th className="th text-right">APR</th>
          <th className="th">Receives</th>
          <th className="th text-right" title="the exchange's premium estimate that drives the rate">
            Premium
          </th>
          <th className="th text-right">Mark</th>
          <th className="th text-right">24h vol</th>
          <th className="th text-right">Open interest</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => (
          <tr key={row.coin} className="hover:bg-ink-800/60">
            <td className="td">
              <HitMark hit={props.hits.get(row.coin)} />
              <Venue coin={row.coin} growth={row.growth_mode} iso={row.iso} />
            </td>
            <td className="td text-right text-fg-dim">{rounded(row.funding_hourly * 100, 4).toFixed(4)}%</td>
            <td className={cx("td text-right font-semibold", Math.abs(row.apr_pct) >= 100 ? "font-bold text-fg" : "text-fg-dim")}>{fmtApr(row.apr_pct)}</td>
            <td className={cx("td font-semibold uppercase", row.earns === "long" ? "text-bid" : "text-ask")}>{row.earns}s</td>
            <td className="td text-right text-fg-dim">{fmtSignedBps(row.premium_bps, 1)}</td>
            <td className="td text-right">{fmtPx(row.mark)}</td>
            <td className="td text-right text-fg-dim">${fmtCompact(row.volume_usd)}</td>
            <td className="td text-right text-fg-dim" title={row.oi_flag ? OI_HINT[row.oi_flag] : undefined}>
              <OiBadge flag={row.oi_flag} compact /> ${fmtCompact(row.oi_usd)}
            </td>
            <td className="td text-right">
              <RowButton tone="lime" onClick={() => openMaker(row.coin, row.earns === "long")} title={`Smart Maker ${row.earns === "long" ? "buy" : "sell"}: the side that receives funding`}>
                Maker entry
              </RowButton>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ThinTable(props: { rows: ThinRow[]; hits: Map<string, RuleHit> }) {
  if (props.rows.length === 0) return <EmptyState name="radar" title="No thin book to show" hint="The radar is still collecting live tops of book, or every book in this view is deep." />;
  return (
    // measured at 1280 px (1080p at 150 %): WIDENING and the two buttons need these
    <table className="tbl-fixed min-w-[860px]">
      <colgroup>
        <col style={{ width: "15.5%" }} />
        <col style={{ width: "8%" }} />
        <col style={{ width: "9%" }} />
        <col style={{ width: "8.5%" }} />
        <col style={{ width: "16%" }} />
        <col style={{ width: "9.5%" }} />
        <col style={{ width: "8.5%" }} />
        <col style={{ width: "10%" }} />
        <col style={{ width: "15%" }} />
      </colgroup>
      <thead>
        <tr>
          <th className="th">Market</th>
          <th className="th text-right">Spread</th>
          <th className="th text-right">Median 60 s</th>
          <th className="th text-right">Widening</th>
          <th className="th text-right" title="resting USD within 10 bps of the mid (book) or at the best level (top)">
            Depth bid / ask
          </th>
          <th className="th text-right">Imbalance</th>
          <th className="th text-right" title="width of the exchange's impact prices">
            Impact width
          </th>
          <th className="th text-right">Open interest</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => {
          const thinBids = row.imbalance < 0;
          // whole percent, rounded first: under half a percent is "+0% bid", never "-0% ask"
          const imbalancePct = rounded(row.imbalance * 100, 0);
          return (
            <tr key={row.coin} className="hover:bg-ink-800/60">
              <td className="td">
                <HitMark hit={props.hits.get(row.coin)} />
                <Venue coin={row.coin} iso={row.iso} />
              </td>
              <td className="td text-right">{fmtBps(row.spread_bps, 2)}</td>
              <td className="td text-right text-fg-dim">{row.median_spread_bps != null ? fmtBps(row.median_spread_bps, 2) : "warming up"}</td>
              <td className={cx("td text-right", row.widening != null && row.widening >= 2 ? "font-bold text-ask" : row.widening != null && row.widening >= 1.4 ? "text-amber" : "text-fg-dim")}>
                {row.widening != null ? `×${fmtFixed(row.widening, 1)}` : "—"}
              </td>
              <td className="td text-right">
                <span className="text-bid">${fmtCompact(row.bid_usd)}</span> / <span className="text-ask">${fmtCompact(row.ask_usd)}</span>{" "}
                <span className="text-read text-fg-faint">{row.depth_source}</span>
              </td>
              <td className={cx("td text-right", Math.abs(row.imbalance) >= 0.6 ? "font-semibold" : "", imbalancePct >= 0 ? "text-bid" : "text-ask")}>
                {imbalancePct >= 0 ? "+" : "−"}
                {Math.abs(imbalancePct).toFixed(0)}% {imbalancePct >= 0 ? "bid" : "ask"}
              </td>
              <td className="td text-right text-fg-dim">{fmtBps(row.impact_width_bps, 1)}</td>
              <td className="td text-right text-fg-dim" title={row.oi_flag ? OI_HINT[row.oi_flag] : undefined}>
                <OiBadge flag={row.oi_flag} compact /> ${fmtCompact(row.oi_usd)}
              </td>
              <td className="td text-right">
                <span className="inline-flex gap-1">
                  <RowButton onClick={() => openMaker(row.coin, thinBids, "ladder")} title={`Scaled ladder: ${thinBids ? "buy below a thin bid side" : "sell above a thin ask side"}`}>
                    Ladder
                  </RowButton>
                  <RowButton onClick={() => openGuard(row.coin)} title="Watch with the HIP-3 Guard">
                    Watch
                  </RowButton>
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Headline(props: { active: boolean; onClick: () => void; title: string; count: number; value: ReactNode; detail: ReactNode }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={cx("min-w-0 flex-1 rounded-ctl border px-3 py-2 text-left transition-colors", props.active ? "border-accent/60 bg-elevated" : "border-line bg-ink-900 hover:border-line-strong")}
      aria-pressed={props.active}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className={cx("label whitespace-nowrap", props.active && "!text-fg-strong")}>{props.title}</span>
        <span className="num text-read text-fg-faint">{props.count}</span>
      </div>
      <Truncated className="num mt-0.5 text-value font-bold text-fg-strong">{props.value}</Truncated>
      <Truncated className="num text-read text-fg-dim">{props.detail}</Truncated>
    </button>
  );
}

const CARRY_HINT =
  "Spot-Perp Cash & Carry: buy the spot and short the same quantity of its perp. The price risk cancels out and the short collects funding while it is positive. Net entry: fees and spread of both legs on the way in. Break-even: hours of funding at the current rate that pay for entry and exit.";

// compact cells, so six columns fit beside the headlines at 1280 px (1080p at 150 %)
const CARRY_TD = "td px-1.5 py-0.5";
const CARRY_BUTTON_TD = "td py-0 pl-1 pr-1.5 text-right";
const CARRY_TH = "th bg-ink-900 px-1.5 py-1";

/**
 * SPOT-PERP CARRY: the spot markets with a linked perp, best funding first. It takes the height of
 * the headline cards beside it and scrolls inside, so nothing below moves when rows come and go.
 */
function CarryCard(props: { rows: CarryRow[] }) {
  const { rows } = props;
  return (
    // the absolute box adds no height of its own: the headlines set the height of the block
    <div className="relative min-h-0 min-w-0">
      <div className="absolute inset-0 flex flex-col overflow-hidden rounded-ctl border border-line bg-ink-900">
        <div className="flex shrink-0 items-baseline justify-between gap-2 px-3 pt-1.5" title={CARRY_HINT}>
          <span className="label whitespace-nowrap">Spot-perp carry</span>
          {rows.some((row) => row.linked_by === "ticker") && (
            <span className="chip py-0 text-caption text-fg-dim" title="Testnet spot and perp prices are unrelated: pairs are linked by ticker so the order flow can be tried. Basis and costs mean nothing here.">
              testnet: by ticker
            </span>
          )}
          <span className="num text-read text-fg-faint">{rows.length}</span>
        </div>
        {rows.length === 0 ? (
          <EmptyState name="carry" className="!min-h-0 px-3 py-2" title="No carry to show" hint="A spot market needs a linked perp with live prices." />
        ) : (
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="tbl-fixed">
              <colgroup>
                {/* the market takes what is left */}
                <col />
                <col style={{ width: 46 }} />
                <col style={{ width: 100 }} />
                <col style={{ width: 74 }} />
                <col style={{ width: 82 }} />
                <col style={{ width: 100 }} />
              </colgroup>
              <thead>
                <tr>
                  <th className={CARRY_TH}>Market</th>
                  <th className={cx(CARRY_TH, "text-right")} title="perp mid against spot mid, bps">
                    Basis
                  </th>
                  <th className={cx(CARRY_TH, "text-right")} title="the perp's funding, % a year: now / average. The short receives it while it is positive.">
                    Funding APR
                  </th>
                  <th className={cx(CARRY_TH, "text-right")} title="Net Entry Cost: fees and spread of both legs on the way in, bps">
                    Net entry
                  </th>
                  <th className={cx(CARRY_TH, "text-right")} title="hours of funding at the current rate that pay for entry and exit; - while funding is not positive">
                    Break-even
                  </th>
                  <th className={CARRY_TH} />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const cells = carryCells(row);
                  return (
                    <tr key={row.spot} className="hover:bg-ink-800/60" title={cells.title}>
                      <td className={cx(CARRY_TD, "font-semibold text-fg")}>{cells.name}</td>
                      <td className={cx(CARRY_TD, "text-right")}>{cells.basis}</td>
                      <td className={cx(CARRY_TD, "text-right")}>
                        <span className={cells.fundingSign > 0 ? "text-bid" : cells.fundingSign < 0 ? "text-ask" : "text-fg-dim"}>{cells.fundingNow}</span>
                        <span className="text-fg-faint"> / {cells.fundingAvg}</span>
                      </td>
                      <td className={cx(CARRY_TD, "text-right text-fg-dim")}>{cells.entry}</td>
                      <td className={cx(CARRY_TD, "text-right")}>{cells.breakeven}</td>
                      <td className={CARRY_BUTTON_TD}>
                        <RowButton onClick={() => openPair(row.spot, row.perp, true, "carry")} title={`Pairs tab in carry mode: buy ${cells.name}, short ${row.perp} perp`}>
                          Open carry
                        </RowButton>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/** Markets matching an extension radar rule right now (shown only while there are some). */
function RuleHits(props: { hits: RuleHit[] }) {
  if (props.hits.length === 0) return null;
  const all = props.hits.map((h) => `${h.coin} - ${h.label} (${h.module}): ${h.summary}`).join("\n");
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-hidden border-t border-line px-3 py-1 text-read" title={all}>
      <span className="shrink-0 font-semibold uppercase tracking-wider text-amber">⚑ {props.hits.length} rule hit{props.hits.length === 1 ? "" : "s"}</span>
      <span className="min-w-0 flex-1 truncate text-fg-dim">
        {props.hits.slice(0, 6).map((hit, index) => (
          <span key={`${hit.module}-${hit.rule}-${hit.coin}`}>
            {index > 0 && <span className="text-fg-faint"> · </span>}
            <button type="button" className="num text-fg hover:text-fg-strong" onClick={() => post("/api/select", { coin: hit.coin }).catch(() => {})} title={`${hit.label}: ${hit.summary} - click to select`}>
              {hit.coin}
            </button>{" "}
            <span className={hit.level === "warn" ? "text-amber" : "text-fg-dim"}>{hit.summary}</span>
          </span>
        ))}
      </span>
    </div>
  );
}

export function RadarPanel() {
  const radar = useStore((s) => s.radar);
  const connected = useStore((s) => s.radarConnected);
  const ruleHits = useStore((s) => s.ruleHits);
  const hitByCoin = new Map(ruleHits.map((h) => [h.coin, h] as const));
  // Re-rendered with each radar frame (about once a second), never by the 4 Hz state stream.
  const now = Date.now();
  const [category, setCategory] = useState<Category>("arb");
  const [klass, setKlass] = useState<RadarClass>(radar?.filter.class ?? "all");
  const [liquid, setLiquid] = useState((radar?.filter.min_volume_usd ?? LIQUID_USD) > 0);

  // Asked again for every new core session (network, mode or account switch; KERF restarted): a
  // new core starts with its default view, not the one these buttons show.
  const session = useStore((s) => s.sessionSeq);
  useEffect(() => {
    post("/api/radar/view", { class: klass, min_volume_usd: liquid ? LIQUID_USD : 0 }).catch(() => {});
  }, [klass, liquid, session]);

  const arbs = radar?.arbs ?? [];
  const dislocations = radar?.dislocations ?? [];
  const funding = radar?.funding ?? [];
  const thin = radar?.thin ?? [];
  // an older core sends no carry list: the headlines then keep their single row
  const carry = radar ? radar.carry : [];
  const stats = radar?.stats;
  const topArb = arbs[0];
  const topDis = dislocations[0];
  const topFund = funding[0];
  const topThin = thin[0];
  const hot = dislocations.filter((d) => Math.abs(d.dislocation_bps) >= 25).length;
  const warm = dislocations.filter((d) => Math.abs(d.dislocation_bps) >= 10).length;

  const headlines = (
    <>
      <Headline
        active={category === "arb"}
        onClick={() => setCategory("arb")}
        title="Cross-deployer arb"
        count={arbs.length}
        value={topArb ? `${topArb.base} ${fmtSignedBps(topArb.edge_bps, 1)}` : "—"}
        detail={topArb ? `long ${topArb.long} / short ${topArb.short} · funding ${fmtApr(topArb.funding_apr_pct)}` : "no gap yet"}
      />
      <Headline
        active={category === "dislocation"}
        onClick={() => setCategory("dislocation")}
        title="Oracle dislocation"
        count={dislocations.length}
        value={topDis ? `${topDis.coin} ${fmtSignedBps(topDis.dislocation_bps, 1)}` : "—"}
        detail={`${warm} over 10 bps · ${hot} over 25 bps in this view`}
      />
      <Headline
        active={category === "funding"}
        onClick={() => setCategory("funding")}
        title="High funding carry"
        count={funding.length}
        value={topFund ? `${topFund.coin} ${fmtApr(topFund.apr_pct)}` : "—"}
        detail={topFund ? `${topFund.earns}s receive · $${fmtCompact(topFund.oi_usd)} open interest` : ""}
      />
      <Headline
        active={category === "thin"}
        onClick={() => setCategory("thin")}
        title="Thin book / squeeze"
        count={thin.length}
        value={topThin ? `${topThin.coin} ${topThin.widening != null ? `×${fmtFixed(topThin.widening, 1)}` : fmtBps(topThin.spread_bps, 1)}` : "—"}
        detail={topThin ? `spread ${fmtBps(topThin.spread_bps, 2)} · ${Math.abs(rounded(topThin.imbalance * 100, 0)).toFixed(0)}% ${rounded(topThin.imbalance * 100, 0) >= 0 ? "bid" : "ask"}-heavy` : "collecting tops of book"}
      />
    </>
  );

  return (
    // On a short window (1080p at 150%) the blocks above would leave the table no row: the table
    // keeps a few rows and the panel scrolls as a whole instead.
    <div className="split-box panel flex h-full min-h-0 flex-col overflow-y-auto" data-public>
      <div className="panel-hd flex-wrap gap-x-4 gap-y-1 py-1.5">
        <span className="flex shrink-0 items-center gap-2">
          <span className={cx("h-2 w-2 rounded-full", connected ? "pulse bg-fg-strong" : "bg-ask")} />
          <span className="panel-title">Edge radar</span>
        </span>
        {/* One line of whole counters, the most useful first: a counter that does not fit wraps to
            a second row, and that row is clipped. Nothing is ever cut in the middle of a word. */}
        <span
          className="num flex h-3.5 min-w-0 flex-1 flex-wrap content-start overflow-hidden whitespace-nowrap text-read text-fg-dim"
          title={
            stats
              ? `scanning ${stats.markets} markets · ${stats.groups} cross-deployer groups · contexts ${stats.with_ctx} · per-second ${stats.live_ctx} · live books ${stats.with_bbo}${stats.unit_mismatch_groups > 0 ? ` · ${stats.unit_mismatch_groups} unit-mismatch skipped` : ""}`
              : undefined
          }
        >
          {/* a flex line keeps its first item even when it is too wide: this empty one, a line tall, takes that place */}
          <span className="h-3.5" />
          {stats ? (
            <>
              <span>
                scanning <span className="text-fg">{stats.markets}</span> markets
              </span>
              <span className="pl-1.5">
                · <span className="text-fg">{stats.groups}</span> cross-deployer groups
              </span>
              {stats.newest_ctx_ms > 0 && <span className="pl-1.5">· last context {Math.max(0, Math.round((now - stats.newest_ctx_ms) / 1000))}s ago</span>}
              <span className="pl-1.5">
                · live books <span className="text-fg">{stats.with_bbo}</span>
              </span>
              <span className="pl-1.5">
                · per-second <span className="text-fg">{stats.live_ctx}</span>
              </span>
              <span className="pl-1.5">
                · contexts <span className="text-fg">{stats.with_ctx}</span>
              </span>
            </>
          ) : (
            <span>Waiting for the market list…</span>
          )}
        </span>
        {stats && stats.unit_mismatch_groups > 0 && (
          <span
            className="num shrink-0 whitespace-nowrap text-read text-amber"
            title="Listings of the same name whose prices differ by more than 25% quote different units (e.g. a 1000x contract) - they are kept out of the arb list"
          >
            {stats.unit_mismatch_groups} unit-mismatch skipped
          </span>
        )}
        <NextFunding className="shrink-0" />
        <div className="seg-group seg-group-sm seg-even shrink-0" data-radar-class>
          {(
            [
              ["all", "All"],
              ["hip3", "HIP-3 only"],
              ["crypto", "Crypto"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setKlass(value)}
              aria-pressed={klass === value}
              className={cx("seg px-2.5", klass === value && "seg-on")}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setLiquid(!liquid)}
          className={cx("chip shrink-0 whitespace-nowrap py-1", liquid ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line text-fg-faint")}
          title="Hide markets that traded less than $250k in 24 h"
        >
          {liquid ? "✓" : "○"} liquid ≥ $250k
        </button>
      </div>

      {/* the four headlines two by two, the carry card beside them at their height: the block
          grows by one headline row, and the tables below keep the rest */}
      {carry ? (
        <div className="radar-head grid shrink-0 grid-cols-[minmax(0,4fr)_minmax(0,5fr)] gap-2 px-3 pt-2">
          <div className="grid grid-cols-2 gap-2">{headlines}</div>
          <CarryCard rows={carry} />
        </div>
      ) : (
        <div className="flex shrink-0 gap-2 px-3 pt-2">{headlines}</div>
      )}
      <div className="flex shrink-0 items-center gap-3 px-3 py-1.5 text-read text-fg-dim">
        <span className="min-w-0 flex-1">
          <span className="font-semibold text-fg">How it pays: </span>
          {HINTS[category]}
        </span>
        {/* the radar's one primary action: the best cross-deployer gap, straight into the Pairs form */}
        {category === "arb" && topArb && (
          <button type="button" className="btn btn-lime shrink-0 px-3" onClick={() => openPair(topArb.long, topArb.short, true)} title={`Pairs tab: long ${topArb.long} / short ${topArb.short} - ${fmtSignedBps(topArb.edge_bps, 1)} edge`}>
            Open arb pair · {topArb.base}
          </button>
        )}
      </div>
      <p className="shrink-0 px-3 pb-1.5 text-read leading-snug text-fg-faint" data-slow-note>
        {SLOW_MONEY_NOTE}
      </p>
      <RuleHits hits={ruleHits} />
      <div className="min-h-[132px] shrink-0 grow overflow-y-hidden overflow-x-auto rounded-b-[5px] border-t border-line" data-scroll-x data-radar-table>
        {category === "arb" && <ArbTable rows={arbs} />}
        {category === "dislocation" && <DislocationTable rows={dislocations} hits={hitByCoin} />}
        {category === "funding" && <FundingTable rows={funding} hits={hitByCoin} />}
        {category === "thin" && <ThinTable rows={thin} hits={hitByCoin} />}
      </div>
    </div>
  );
}
