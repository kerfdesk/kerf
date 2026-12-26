// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Live micro-chart of the selected market: spread and mark - oracle in bps, plus the bid/ask
// depth imbalance within 10 bps of the mid. Five-minute window, four samples a second, fed by the
// core from the moment the terminal starts, so it already moves before the first trade.

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cx, fmtBps, fmtCompact, fmtFixed, fmtPct, fmtPx, fmtSignedBps, pnlSign, pnlTone, rounded, symbolOf } from "../format";
import { INTERVALS } from "../chart";
import { candleIntervalPref, chartModePref } from "../deskPrefs";
import { useKeyTip } from "../hotkeyBindings";
import type { ChartMode } from "../layouts";
import { post, useStore } from "../store";
import type { Alternative, CandleInterval, PairPoint, PulsePoint } from "../types";
import { CandlePane, ChartDock, IndicatorChips, MiniSeg, RR_BOX_MIN_PX, TimeframeSeg, drawPanelRoom, riskBoxOnChart, useChartCount } from "./ChartDock";
import { NextFunding } from "./funding";
import { PopButton } from "./PopButton";
import { EmptyState, useHeight, useWidth } from "./ui";
import { DEPTH_TIP, MARK_ORACLE_TIP, SPREAD_TIP, fundTip } from "../glossary";
import { theme } from "../theme/theme";
import { CHART_FAMILY, CHART_PX } from "../typeScale";
import { useThemeVersion } from "../theme/useTheme";

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key) as T | null;
    return value && allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // remembered for this page only
  }
}

// a chart mode remembered per chart (best effort: storage may be unavailable)
function usePref<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => readPref(key, allowed, fallback));
  return [
    value,
    (next: T) => {
      setValue(next);
      writePref(key, next);
    },
  ];
}

const WINDOW_MAX_MS = 300_000;
const WINDOW_MIN_MS = 60_000;
const GUTTER = 64; // right-hand value labels

/**
 * A signed figure that is not money (a z-score), written from the RAW value like `fmtPct` and `fmtSignedBps` do: a plus for a gain and for zero, none for a loss,
 * and a loss that rounds to zero is a plain "0.00" (it was "+0.00" when the sign was taken from the rounded figure).
 */
function signedNum(value: number, digits: number): string {
  const r = rounded(value, digits);
  return `${r > 0 || (r === 0 && value >= 0) ? "+" : ""}${r.toFixed(digits)}`;
}

function imbalanceOf(p: PulsePoint): number {
  const total = p.bid_usd + p.ask_usd;
  return total > 0 ? (p.bid_usd - p.ask_usd) / total : 0;
}

/** What the micro chart is at least tall: the two lines' row, the imbalance band and their margins. */
const PULSE_MIN_PX = 132;

function Chart(props: { points: PulsePoint[]; width: number; /** the room the card gives it; the chart is never shorter than PULSE_MIN_PX */ room?: number }) {
  useThemeVersion();
  const { points, width } = props;
  const plotW = Math.max(50, width - GUTTER);
  const bandH = 34;
  // the lines' row takes what the room leaves over once the band (and its two margins of 12 px) is drawn
  const topH = Math.max(74, Math.floor((props.room ?? PULSE_MIN_PX) - bandH - 24));
  const bandTop = topH + 12;
  const height = bandTop + bandH + 12;

  const geometry = useMemo(() => {
    if (points.length < 2) return null;
    const tEnd = points[points.length - 1].t;
    const span = Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, tEnd - points[0].t));
    const t0 = tEnd - span;
    const visible = points.filter((p) => p.t >= t0);
    const x = (t: number) => ((t - t0) / span) * plotW;

    const spreads = visible.map((p) => p.spread_bps);
    const divs = visible.map((p) => p.div_bps).filter((v): v is number => v != null);
    let lo = Math.min(0, ...divs);
    let hi = Math.max(0.5, ...spreads, ...divs);
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;
    const y = (v: number) => 4 + (topH - 8) - ((v - lo) / (hi - lo)) * (topH - 8);
    const line = (values: (number | null)[]) => {
      let d = "";
      let pen = false;
      visible.forEach((p, i) => {
        const v = values[i];
        if (v == null) {
          pen = false;
          return;
        }
        d += `${pen ? "L" : "M"}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
        pen = true;
      });
      return d;
    };
    const mid = bandTop + bandH / 2;
    const yb = (v: number) => mid - v * (bandH / 2);
    const area = (sign: 1 | -1) => {
      let d = `M${x(visible[0].t).toFixed(1)},${mid}`;
      for (const p of visible) {
        const v = imbalanceOf(p);
        d += `L${x(p.t).toFixed(1)},${yb(sign > 0 ? Math.max(v, 0) : Math.min(v, 0)).toFixed(1)}`;
      }
      return `${d}L${x(visible[visible.length - 1].t).toFixed(1)},${mid}Z`;
    };
    return {
      spreadPath: line(visible.map((p) => p.spread_bps)),
      divPath: line(visible.map((p) => p.div_bps)),
      zeroY: y(0),
      posArea: area(1),
      negArea: area(-1),
      mid,
      last: visible[visible.length - 1],
      lastX: x(visible[visible.length - 1].t),
      y,
      yb,
      span,
    };
  }, [points, plotW, bandTop, bandH, topH]);

  if (!geometry) {
    return (
      <div style={{ height }} className="flex items-center justify-center">
        <EmptyState name="pulse-waiting" title="Waiting for the first samples…" hint="The chart fills in as the order book streams, within a few seconds." />
      </div>
    );
  }
  const { last } = geometry;
  // round first: never "-0.00" / "-0%"
  const lastImbRaw = imbalanceOf(last) * 100;
  const label = (y: number) => Math.min(height - 4, Math.max(9, y + 3));
  return (
    <svg width={width} height={height} className="block">
      {/* row 1: spread and mark - oracle, bps */}
      <line x1={0} x2={plotW} y1={geometry.zeroY} y2={geometry.zeroY} stroke={theme.color("pulse-grid")} strokeDasharray="2 3" />
      <path d={geometry.divPath} fill="none" stroke={theme.color("fg-dim")} strokeWidth={1.6} />
      <path d={geometry.spreadPath} fill="none" stroke={theme.color("sky")} strokeWidth={1.6} />
      <circle cx={geometry.lastX} cy={geometry.y(last.spread_bps)} r={2.4} fill={theme.color("sky")} />
      {last.div_bps != null && <circle cx={geometry.lastX} cy={geometry.y(last.div_bps)} r={2.4} fill={theme.color("bright")} />}
      <text x={plotW + 6} y={label(geometry.y(last.spread_bps))} fill={theme.color("sky")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        {fmtFixed(last.spread_bps, 2)}
      </text>
      {last.div_bps != null && (
        <text x={plotW + 6} y={label(geometry.y(last.div_bps)) + (Math.abs(geometry.y(last.div_bps) - geometry.y(last.spread_bps)) < 11 ? 11 : 0)} fill={theme.color("bright")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
          {fmtSignedBps(last.div_bps, 2).replace(/ bps$/, "")}
        </text>
      )}
      {/* row 2: depth imbalance within 10 bps */}
      <line x1={0} x2={plotW} y1={geometry.mid} y2={geometry.mid} stroke={theme.color("pulse-grid")} />
      <path d={geometry.posArea} fill={theme.color("bid")} fillOpacity={0.45} />
      <path d={geometry.negArea} fill={theme.color("ask")} fillOpacity={0.45} />
      <text x={plotW + 6} y={geometry.mid + 3} fill={lastImbRaw >= 0 ? theme.color("bid") : theme.color("ask")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        {fmtPct(lastImbRaw, 0)}
      </text>
      <text x={0} y={height - 1} fill={theme.color("neutral")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        −{Math.round(geometry.span / 1000)} s
      </text>
      <text x={plotW - 18} y={height - 1} fill={theme.color("neutral")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        now
      </text>
    </svg>
  );
}

function VenueHint(props: { coin: string; alternatives: Alternative[] }) {
  const better = props.alternatives.filter((a) => a.better.length > 0).sort((a, b) => b.better.length - a.better.length || b.volume - a.volume);
  if (props.alternatives.length === 0) return null;
  const best = better[0];
  if (!best) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3 py-1 text-read text-fg-faint">
        <span>Same asset elsewhere:</span>
        {props.alternatives.slice(0, 4).map((alt) => (
          <button key={alt.coin} className="num rounded-[3px] border border-line px-1.5 text-fg-dim hover:border-ink-600 hover:text-fg" title={fundTip(alt.coin)} onClick={() => post("/api/select", { coin: alt.coin }).catch(() => {})}>
            {alt.coin} {alt.spread_bps != null && <span className="text-fg-faint">{fmtBps(alt.spread_bps, 2)}</span>}
            <span className="text-fg-faint"> · fund {rounded(alt.funding * 100, 4).toFixed(4)}%/h</span>
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 rounded-b-[5px] border-t border-line bg-ink-800 px-3 py-1.5 text-read">
      <span className="font-semibold text-fg">⇄ Better venue</span>
      <span className="num font-semibold text-fg">{best.coin}</span>
      <span className="min-w-0 flex-1 truncate text-fg-dim">
        {best.better.join(" · ")}
        {!best.same_collateral && <span className="text-amber"> · different collateral</span>}
      </span>
      <button className="btn btn-sm btn-strong px-2" onClick={() => post("/api/select", { coin: best.coin }).catch(() => {})}>
        Switch to {symbolOf(best.coin)} on {best.dex}
      </button>
    </div>
  );
}

/** Spread of the pair with its mean and +-2 sigma band, and the Z-score as a band underneath. */
function PairChart(props: { points: PairPoint[]; width: number }) {
  useThemeVersion();
  const { points, width } = props;
  const plotW = Math.max(50, width - GUTTER);
  const topH = 132;
  const bandTop = topH + 10;
  const bandH = 34;
  const height = bandTop + bandH + 12;

  const geometry = useMemo(() => {
    if (points.length < 2) return null;
    const tEnd = points[points.length - 1].t;
    const span = Math.min(WINDOW_MAX_MS, Math.max(WINDOW_MIN_MS, tEnd - points[0].t));
    const t0 = tEnd - span;
    const visible = points.filter((p) => p.t >= t0);
    const values = visible.map((p) => p.spread_bps);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const std = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
    let lo = Math.min(...values, mean - 2 * std);
    let hi = Math.max(...values, mean + 2 * std);
    if (hi - lo < 0.5) {
      hi += 0.25;
      lo -= 0.25;
    }
    const pad = (hi - lo) * 0.1;
    lo -= pad;
    hi += pad;
    const x = (t: number) => ((t - t0) / span) * plotW;
    const y = (v: number) => 4 + (topH - 8) - ((v - lo) / (hi - lo)) * (topH - 8);
    const path = visible.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.spread_bps).toFixed(1)}`).join("");
    const mid = bandTop + bandH / 2;
    const zClamp = (z: number) => Math.max(-3, Math.min(3, z));
    const yz = (z: number) => mid - (zClamp(z) / 3) * (bandH / 2);
    let zPath = "";
    let pen = false;
    for (const p of visible) {
      if (p.z == null) {
        pen = false;
        continue;
      }
      zPath += `${pen ? "L" : "M"}${x(p.t).toFixed(1)},${yz(p.z).toFixed(1)}`;
      pen = true;
    }
    const last = visible[visible.length - 1];
    return { path, zPath, y, yz, mean, std, mid, last, lastX: x(last.t), span };
  }, [points, plotW, topH, bandTop, bandH]);

  if (!geometry) {
    return (
      <div style={{ height }} className="flex items-center justify-center text-read text-fg-faint">
        waiting for both legs…
      </div>
    );
  }
  const { last } = geometry;
  const z = last.z ?? 0;
  const zTone = Math.abs(z) >= 2 ? theme.color("ask") : Math.abs(z) >= 1 ? theme.color("amber") : theme.color("sky");
  // round first: never "-0.0" / "-0.00"
  const zText = signedNum(z, 2);
  return (
    <svg width={width} height={height} className="block">
      <rect x={0} y={geometry.y(geometry.mean + 2 * geometry.std)} width={plotW} height={Math.max(0, geometry.y(geometry.mean - 2 * geometry.std) - geometry.y(geometry.mean + 2 * geometry.std))} fill={theme.color("sky")} fillOpacity={0.07} />
      <line x1={0} x2={plotW} y1={geometry.y(geometry.mean)} y2={geometry.y(geometry.mean)} stroke={theme.color("sky")} strokeOpacity={0.6} strokeDasharray="4 3" />
      <path d={geometry.path} fill="none" stroke={theme.color("fg-dim")} strokeWidth={1.6} />
      <circle cx={geometry.lastX} cy={geometry.y(last.spread_bps)} r={2.6} fill={theme.color("bright")} />
      <text x={plotW + 6} y={Math.min(topH - 2, Math.max(10, geometry.y(last.spread_bps) + 3))} fill={theme.color("bright")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        {signedNum(last.spread_bps, 1)}
      </text>
      <text x={4} y={Math.max(10, geometry.y(geometry.mean + 2 * geometry.std) - 2)} fill={theme.color("sky")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        +2σ
      </text>
      <line x1={0} x2={plotW} y1={geometry.mid} y2={geometry.mid} stroke={theme.color("pulse-grid")} />
      {[-2, 2].map((level) => (
        <line key={level} x1={0} x2={plotW} y1={geometry.yz(level)} y2={geometry.yz(level)} stroke={theme.color("ask")} strokeOpacity={0.35} strokeDasharray="2 3" />
      ))}
      <path d={geometry.zPath} fill="none" stroke={zTone} strokeWidth={1.4} />
      <text x={plotW + 6} y={geometry.mid + 3} fill={zTone} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        z {last.z != null ? zText : "…"}
      </text>
      <text x={0} y={height - 1} fill={theme.color("neutral")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        −{Math.round(geometry.span / 1000)} s
      </text>
      <text x={plotW - 18} y={height - 1} fill={theme.color("neutral")} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
        now
      </text>
    </svg>
  );
}

// the pair being built in the Pairs tab, sampled four times a second by the core
function PairPulseView() {
  const pulse = useStore((s) => s.pairPulse);
  // a spot leg shows as its name (HYPE/USDC), not as its coin (@107)
  const nameA = useStore((s) => s.marketByCoin.get(pulse.legA)?.name) || pulse.legA;
  const nameB = useStore((s) => s.marketByCoin.get(pulse.legB)?.name) || pulse.legB;
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const [mode, setMode] = usePref<"spread" | "candles">("kerf.pairChart", ["spread", "candles"], "spread");
  const [interval, setCandleInterval] = usePref<CandleInterval>("kerf.pairCandles", INTERVALS, "1m");
  const last = pulse.points[pulse.points.length - 1];
  // the sign and the tone are the raw figure's: a rate of -0.04 %/yr reads "0.0%/yr (costs you)" in red, never "+0.0%/yr (pays you)" in green
  const funding = last?.funding_apr_pct;
  if (!pulse.legA || !pulse.legB) {
    return (
      <div className="panel shrink-0 px-3 py-6 text-center text-read text-fg-faint">
        Pick two legs (or a preset) to see the live spread, its Z-score and the pair's net funding.
      </div>
    );
  }
  return (
    <div className="panel shrink-0">
      <div className="panel-hd flex-wrap gap-x-4 gap-y-0.5 py-1">
        <span className="panel-title">
          {mode === "spread" ? "Pair spread" : "Leg A candles"} · <span className="num">{mode === "spread" ? `${nameA} / ${nameB}` : nameA}</span>
        </span>
        {mode === "spread" ? (
          <>
            <span className="whitespace-nowrap text-read text-fg-dim" title={pulse.sameAsset ? "same underlying on two venues: the price gap A / B - 1" : "beta-weighted spread since the chart started: (A/A0 - 1) - beta (B/B0 - 1)"}>
              <span className="text-fg">━</span> {pulse.sameAsset ? "gap A vs B" : `spread (β ${pulse.beta})`}{" "}
              <span className="num inline-block min-w-[10ch] text-fg">{last ? fmtSignedBps(last.spread_bps, 1) : "—"}</span>
            </span>
            <span className="whitespace-nowrap text-read text-fg-dim" title="distance from the mean of the chart window, in standard deviations">
              Z-score{" "}
              <span className={cx("num inline-block min-w-[10ch]", last?.z != null && Math.abs(last.z) >= 2 ? "font-bold text-ask" : last?.z != null && Math.abs(last.z) >= 1 ? "text-amber" : "text-fg")}>
                {last?.z != null ? signedNum(last.z, 2) : "warming up"}
              </span>
            </span>
            <span className="whitespace-nowrap text-read text-fg-dim" title={pulse.longSpread ? "long A / short B: collects B's funding, pays A's" : "short A / long B: collects A's funding, pays B's"}>
              net funding{" "}
              <span className={cx("num inline-block min-w-[21ch] font-semibold", funding == null ? "text-fg" : pnlTone(funding))}>
                {funding == null ? "—" : `${fmtPct(funding, 1)}/yr ${pnlSign(funding) >= 0 ? "(pays you)" : "(costs you)"}`}
              </span>
            </span>
            {last && (
              <span className="num inline-block min-w-[24ch] whitespace-nowrap text-read text-fg-faint">
                A {fmtPx(last.mid_a)} · B {fmtPx(last.mid_b)}
              </span>
            )}
          </>
        ) : (
          <span className="flex items-center gap-2">
            <TimeframeSeg value={interval} onChange={setCandleInterval} />
            <IndicatorChips />
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          <NextFunding />
          <MiniSeg
            value={mode}
            onChange={setMode}
            options={[
              { value: "spread", label: "Spread", title: "the live spread of the pair, its +-2σ band and Z-score" },
              { value: "candles", label: "Candles", title: "leg A candles from Hyperliquid, with your entry, stop and orders" },
            ]}
          />
        </span>
      </div>
      {mode === "spread" ? (
        <div ref={ref} className="px-3 pt-1.5">
          <PairChart points={pulse.points} width={width - 24 > 0 ? width - 24 : width} />
        </div>
      ) : (
        <div className="px-2 pb-1 pt-1.5">
          <CandlePane coin={pulse.legA} interval={interval} />
        </div>
      )}
    </div>
  );
}

/** Under this height of its card the classic page's chart tools are one line that scrolls sideways (index.css): the chart keeps the room. */
const DENSE_BELOW_PX = 560;

/** The least height of the card: its header, the tools' line and the chart's 150 px at the very least. */
const CARD_MIN_PX = 228;

/**
 * Whether the classic card is short (its tools are then one line), from the card's own height: the room its column leaves it. While the panel of a
 * selected drawing stands in the card (`kept`) the answer is the one it had: the card may then be as tall as it is only because the panel asked for the
 * room, and tools that were laid out again when a drawing is selected would move under the pointer.
 */
function useShortCard(card: HTMLDivElement | null, kept: boolean): boolean {
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    if (!card || kept) return;
    const read = () => setShort(card.clientHeight > 0 && card.clientHeight < DENSE_BELOW_PX);
    // read here as well: when the panel leaves, the card is measured as it stands without it, before it is painted
    read();
    const observer = new ResizeObserver(read);
    observer.observe(card);
    return () => observer.disconnect();
  }, [card, kept]);
  return short;
}

/**
 * The dense card's one line: the indicator chips, then the dock's tools, scrolling together. Nothing the wide card has is left out.
 * The line is longer than the card, so the side that has more of it fades out (`data-fade`, src/index.css) instead of ending in half
 * a word at the card's edge.
 */
function DenseTools(props: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [fade, setFade] = useState<"none" | "left" | "right" | "both">("none");
  useEffect(() => {
    const line = ref.current;
    if (!line) return;
    const read = () => {
      const left = line.scrollLeft > 1;
      const right = line.scrollLeft + line.clientWidth < line.scrollWidth - 1;
      setFade(left && right ? "both" : left ? "left" : right ? "right" : "none");
    };
    read();
    line.addEventListener("scroll", read, { passive: true });
    const watch = new ResizeObserver(read);
    watch.observe(line);
    for (const child of Array.from(line.children)) watch.observe(child);
    return () => {
      line.removeEventListener("scroll", read);
      watch.disconnect();
    };
  }, []);
  return (
    <div ref={ref} className="fade-x flex items-center gap-3 overflow-x-auto overflow-y-hidden pl-2 [&::-webkit-scrollbar]:hidden" style={{ scrollbarWidth: "none" }} data-classic-tools-line data-scroll-x data-fade={fade}>
      <span className="shrink-0">
        <IndicatorChips />
      </span>
      {props.children}
    </div>
  );
}

const denseTools = (tools: ReactNode) => <DenseTools>{tools}</DenseTools>;

/**
 * `forced`: the card of the workspace that is the live pulse alone, whatever the candle chart's switch says.
 * `fill`: the classic page's card. It is as tall as the room its column gives it and the chart takes all of it that the header,
 * the tools and the venue hint leave over (it used to be a fixed 214 px under a column that scrolled).
 */
function MarketPulseView(props: { forced?: ChartMode; fill?: boolean }) {
  const coin = useStore((s) => s.state?.selected.coin) ?? "";
  // a spot pair by its name (HYPE/USDC), not its coin (@107)
  const name = useStore((s) => s.marketByCoin.get(coin)?.name) || coin;
  const pulse = useStore((s) => s.pulse);
  const alternatives = useStore((s) => s.state?.selected.alternatives) ?? [];
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const stored = chartModePref.use();
  const mode = props.forced ?? stored;
  const setMode = chartModePref.set;
  const interval = candleIntervalPref.use();
  const setCandleInterval = candleIntervalPref.set;
  const charts = useChartCount();
  const popKey = useKeyTip("pop_out_chart");
  // two or four charts are as tall as each wants to be (the column scrolls, as it always did): only one chart, or the pulse, takes the room that is left
  const fill = props.fill === true && (mode !== "candles" || charts === 1);
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const [roomRef, room] = useHeight<HTMLDivElement>(0);
  // an R:R box on the chart (the chart says so): the card keeps RR_BOX_MIN_PX of candles for it
  const riskBox = riskBoxOnChart.use() && fill && mode === "candles";
  // the panel of a drawing selected on the chart stands under the candles, inside this card: the card asks for its room as well, so the candles keep theirs
  const panelRoom = drawPanelRoom.use();
  const leastHeight = (riskBox ? RR_BOX_MIN_PX + 100 : CARD_MIN_PX) + (mode === "candles" ? panelRoom : 0);
  // the card's own height decides whether the tools are one line (the card is as tall as its column leaves it), but not a height the panel made
  const dense = useShortCard(fill ? card : null, panelRoom > 0) && fill;
  const points = pulse.coin === coin ? pulse.points : [];
  const last = points[points.length - 1];
  // whole percent, rounded first: never "(-0% ask)"
  const imbalanceRaw = last ? imbalanceOf(last) * 100 : 0;

  return (
    <div
      ref={fill ? setCard : undefined}
      className={cx("panel", fill ? "flex flex-1 flex-col" : "shrink-0")}
      style={fill ? { minHeight: leastHeight } : undefined}
      data-classic-chart={fill ? mode : undefined}
      data-dense={dense ? "" : undefined}
    >
      {/* the pulse's head is one row wherever the card stands (its readings put their values under their names when the card is narrow); the candles' head of a card that does not fill its column wraps */}
      <div className={cx("panel-hd gap-x-3", fill || mode === "pulse" ? "min-h-[28px] flex-nowrap gap-y-0 overflow-hidden py-0.5" : "flex-wrap gap-y-0.5 py-1")}>
        <span className={cx("panel-title", (fill || mode === "pulse") && "shrink-0")}>
          Market pulse · <span className="num">{name || "—"}</span>
        </span>
        {mode === "pulse" ? (
          <>
            {/* the readings share the room between the title and the Pulse / Candles switch and wrap onto a second row when it is short (the switch keeps its place at
                the right, nothing runs under it); each reading is its name and its value: in a narrow card the value goes under the name whole, never broken in the middle */}
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-4 gap-y-0.5" data-pulse-legends>
              <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1 text-read text-fg-dim" data-pulse-legend="spread" title={SPREAD_TIP}>
                <span className="whitespace-nowrap">
                  <span className="text-sky">━</span> spread
                </span>
                <span className="num inline-block min-w-[9ch] whitespace-nowrap text-fg">{fmtBps(last?.spread_bps, 2)}</span>
              </span>
              <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1 text-read text-fg-dim" data-pulse-legend="basis" title={MARK_ORACLE_TIP}>
                <span className="whitespace-nowrap">
                  <span className="text-fg-dim">━</span> mark - oracle
                </span>
                <span className="num inline-block min-w-[10ch] whitespace-nowrap text-fg">{last?.div_bps != null ? fmtSignedBps(last.div_bps) : "—"}</span>
              </span>
              <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1 text-read text-fg-dim" data-pulse-legend="depth" data-public title={DEPTH_TIP}>
                <span className="whitespace-nowrap">
                  <span className={imbalanceRaw >= 0 ? "text-bid" : "text-ask"}>▮</span> depth ±10 bps
                </span>
                {/* the bid / ask pair and the imbalance are two pieces: the imbalance goes under the pair when a wide font leaves no room beside it */}
                <span className="inline-flex flex-wrap items-baseline gap-x-1">
                  <span className="whitespace-nowrap">
                    <span className="num inline-block min-w-[7ch] text-right text-bid">${fmtCompact(last?.bid_usd)}</span> / <span className="num inline-block min-w-[7ch] text-ask">${fmtCompact(last?.ask_usd)}</span>
                  </span>
                  <span className={cx("num inline-block min-w-[11ch] whitespace-nowrap", imbalanceRaw >= 0 ? "text-bid" : "text-ask")}>
                    ({fmtPct(imbalanceRaw, 0)} {imbalanceRaw >= 0 ? "bid" : "ask"})
                  </span>
                </span>
              </span>
            </span>
          </>
        ) : fill ? (
          // one row whatever the width: the timeframes stay, the indicator chips scroll sideways in the room that is left
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {charts === 1 && (
              <span className="shrink-0">
                <TimeframeSeg value={interval} onChange={setCandleInterval} />
              </span>
            )}
            {/* in a short card the chips stand at the head of the tools' line instead (below) */}
            {!dense && (
              <span className="min-w-0 overflow-x-auto [&::-webkit-scrollbar]:hidden" style={{ scrollbarWidth: "none" }} data-indicator-chips>
                <IndicatorChips />
              </span>
            )}
          </span>
        ) : (
          <span className="flex items-center gap-2">
            {charts === 1 && <TimeframeSeg value={interval} onChange={setCandleInterval} />}
            <IndicatorChips />
          </span>
        )}
        {fill && mode === "candles" && (
          // the fill layout puts the dock's own pop-out button away (it has no room in a panel); the classic page keeps it, here
          <PopButton request={coin ? { panel: "chart", coin, interval } : null} why="no market selected" title={`Pop out the main chart in a window of its own${popKey}`} className="shrink-0" />
        )}
        {!props.forced && (
          <span className={cx(fill ? "shrink-0" : mode === "pulse" ? "ml-auto shrink-0" : "ml-auto")}>
            <MiniSeg
              value={mode}
              onChange={setMode}
              options={[
                { value: "pulse", label: "Pulse", title: "spread, mark - oracle and depth imbalance, four samples a second" },
                { value: "candles", label: "Candles", title: "candles from Hyperliquid (candleSnapshot + live stream) with your entry, stop and orders" },
              ]}
            />
          </span>
        )}
      </div>
      {mode === "pulse" ? (
        fill ? (
          <div ref={roomRef} className="min-h-0 flex-1 overflow-hidden">
            <div ref={ref} className="px-3 pt-1.5">
              <Chart points={points} width={width - 24 > 0 ? width - 24 : width} room={room - 6} />
            </div>
          </div>
        ) : (
          <div ref={ref} className="px-3 pt-1.5">
            <Chart points={points} width={width - 24 > 0 ? width - 24 : width} />
          </div>
        )
      ) : fill ? (
        <div className="min-h-0 flex-1">
          <ChartDock coin={coin} interval={interval} onInterval={setCandleInterval} fill toolsWrap={dense ? denseTools : undefined} />
        </div>
      ) : (
        <div className="pt-1">
          <ChartDock coin={coin} interval={interval} onInterval={setCandleInterval} />
        </div>
      )}
      <VenueHint coin={coin} alternatives={alternatives} />
    </div>
  );
}

// re-rendered by its own sample stream (4 Hz), not by the panel around it
export const PairPulse = memo(PairPulseView);
export const MarketPulse = memo(MarketPulseView);
