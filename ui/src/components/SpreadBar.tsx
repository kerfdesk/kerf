// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The spread of a chart: instead of one market it can show two put together (a ratio, a difference
// with a weight for the second, or a perp against its spot pair), with a Z-Score pane. For two perps
// the chart can open the pair it stands for, long or short, and close it through the Pairs tab's own
// requests, each asking first; the pair that is open draws its entry level on the chart.

import { useMemo, useState } from "react";
import { spreadLegOptions } from "../carry";
import { chartSpreadsPref } from "../deskPrefs";
import { cx, fmtSizeUsd, fmtTickPx } from "../format";
import { useLabs } from "../labs";
import { PAIR_KNOBS, SPREAD_MODES, Z_DEFAULT, Z_MAX, Z_MIN, chartHedge, openPairOf, pairCloseBody, pairOpenBody, pairProblem, pairSideText, parseSpreads, spreadName, spreadProblem, withSpread, formatSpreads, type SpreadConfig, type SpreadMode } from "../spread";
import { getSnapshot, post, useStore } from "../store";
import { toast } from "../toast";
import type { Market, Pair } from "../types";
import { ConfirmDialog, useAmountField } from "./ui";
import { Check } from "./Check";
import { Select } from "./Select";

/** The spread chart `index` shows; null while it shows one market. */
export function useSpreadConfig(index: number): SpreadConfig | null {
  const text = chartSpreadsPref.use();
  return useMemo(() => parseSpreads(text)[index] ?? null, [text, index]);
}

export function setSpreadConfig(index: number, config: SpreadConfig | null) {
  chartSpreadsPref.set(formatSpreads(withSpread(parseSpreads(chartSpreadsPref.get()), index, config)));
}

/** The other market a spread of `coin` starts with: the most traded perp that is not `coin`. */
function startingLeg(markets: readonly Market[], coin: string): string {
  return spreadLegOptions(markets).find((other) => other !== coin) ?? "";
}

/** The spot pair a perp is linked to, if the list has one. */
function spotOf(markets: readonly Market[], coin: string): string | null {
  return markets.find((market) => market.kind === "spot" && market.carry_perp === coin)?.coin ?? null;
}

/** The markets B can be for a mode: the perps for a ratio and a difference, the spot pairs (the linked one first) for the basis. */
function legOptions(markets: readonly Market[], coin: string, mode: SpreadMode): string[] {
  if (mode !== "basis_bps") return spreadLegOptions(markets).filter((other) => other !== coin);
  const linked = spotOf(markets, coin);
  const spots = markets
    .filter((market) => market.kind === "spot")
    .sort((a, b) => b.volume - a.volume)
    .map((market) => market.coin);
  return linked ? [linked, ...spots.filter((other) => other !== linked)] : spots;
}

/** The button that puts a chart on a spread and takes it back to one market. */
export function SpreadToggle(props: { index: number; coin: string }) {
  const { index, coin } = props;
  const config = useSpreadConfig(index);
  const markets = useStore((s) => s.markets);
  const labs = useLabs();
  // the spread chart is Pairs / Spread's (a Labs module): its button is not on the chart while the switch is off, unless this chart shows a spread (it is the way back)
  if (!labs && !config) return null;
  return (
    <span className="seg-group seg-group-sm grid-flow-col">
      <button
        type="button"
        className={cx("seg px-1.5", config && "seg-on")}
        aria-pressed={config !== null}
        data-spread-toggle={index}
        title={config ? "Back to one market" : "Show the spread of two markets on this chart instead of one market: a ratio, a difference or a perp's basis"}
        disabled={!coin && !config}
        onClick={() => {
          if (config) {
            setSpreadConfig(index, null);
            return;
          }
          const legB = startingLeg(markets, coin);
          if (legB) setSpreadConfig(index, { legB, mode: "ratio", beta: 1, z: Z_DEFAULT });
        }}
      >
        Spread
      </button>
    </span>
  );
}

/** The choices of a chart that shows a spread: the other market, how the two are put together, the Z-Score and the pair. */
export function SpreadControls(props: { index: number; coin: string; name: string }) {
  const { index, coin } = props;
  const config = useSpreadConfig(index);
  const markets = useStore((s) => s.markets);
  const marketByCoin = useStore((s) => s.marketByCoin);
  const pairs = useStore((s) => s.state?.pairs);
  const [asking, setAsking] = useState<"long" | "short" | "close" | null>(null);
  const nameOf = (c: string) => marketByCoin.get(c)?.name || c;
  const marketsKnown = { isSpot: (c: string) => (marketByCoin.has(c) ? marketByCoin.get(c)?.kind === "spot" : null) };
  if (!config) return null;

  const problem = spreadProblem(coin, config, marketsKnown);
  const options = legOptions(markets, coin, config.mode);
  const nameB = nameOf(config.legB);
  const pair = openPairOf(pairs, coin, config.legB);
  const pairIssue = pairProblem(config);
  const set = (patch: Partial<SpreadConfig>) => setSpreadConfig(index, { ...config, ...patch });
  const pick = (mode: SpreadMode) => {
    const now = legOptions(markets, coin, mode);
    set({ mode, legB: now.includes(config.legB) ? config.legB : (now[0] ?? config.legB), beta: mode === "diff" ? config.beta : 1 });
  };

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 pb-0.5 text-read" data-spread-bar={index}>
      <span className="num text-fg" title="A is this chart's market">
        A {props.name}
      </span>
      <label className="flex items-center gap-1">
        <span className="label">B</span>
        <Select size="sm" className="max-w-[150px]" value={config.legB} label={`Second market of chart ${index + 1}`} options={[...(options.includes(config.legB) ? [] : [{ value: config.legB, label: nameB }]), ...options.slice(0, 150).map((other) => ({ value: other, label: nameOf(other) }))]} onChange={(legB) => set({ legB })} />
      </label>
      <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Spread mode">
        {SPREAD_MODES.map((mode) => (
          <button key={mode.value} type="button" title={mode.title} aria-pressed={config.mode === mode.value} className={cx("seg px-1.5", config.mode === mode.value && "seg-on")} onClick={() => pick(mode.value)}>
            {mode.label}
          </button>
        ))}
      </span>
      {config.mode === "diff" && (
        <label className="flex items-center gap-1" title="the weight of B: the spread is A less beta times B">
          <span className="label">β</span>
          <input
            className="field field-sm num w-[70px] text-read"
            type="number"
            step="any"
            min="0"
            defaultValue={config.beta}
            key={`${index}:${config.beta}`}
            aria-label="Beta"
            onChange={(event) => {
              const beta = Number(event.target.value);
              if (Number.isFinite(beta) && beta > 0 && beta <= 1e6) set({ beta });
            }}
          />
        </label>
      )}
      <span className="flex items-center gap-1">
        <Check className="gap-1" label="Z-Score" title="Z-Score of the spread: how far the close is from the mean of the last bars, in standard deviations, in a pane with lines at plus and minus 2" checked={config.z > 0} onChange={(on) => set({ z: on ? Z_DEFAULT : 0 })}>
          <span className="label">Z-Score</span>
        </Check>
        {config.z > 0 && (
          <input
            className="field field-sm num w-[54px] text-read"
            type="number"
            min={Z_MIN}
            max={Z_MAX}
            step="1"
            defaultValue={config.z}
            key={`z:${index}`}
            aria-label="Z-Score window"
            title={`the window in bars, ${Z_MIN} to ${Z_MAX}`}
            onChange={(event) => {
              const z = Math.round(Number(event.target.value));
              if (z >= Z_MIN && z <= Z_MAX) set({ z });
            }}
          />
        )}
      </span>
      {problem || pairIssue ? (
        <span className={problem ? "text-amber" : "text-fg-faint"} data-spread-problem>
          {problem ?? pairIssue}
        </span>
      ) : (
        <span className="flex items-center gap-1" data-spread-pair>
          <span className="label">Pair</span>
          <button type="button" className="btn btn-sm px-1.5" disabled={pairIssue !== null || !!pair} title={pairIssue ?? (pair ? "this pair is open already: close it first" : "Open the pair long: buy A, sell B")} data-open-pair="long" onClick={() => setAsking("long")}>
            Long spread
          </button>
          <button type="button" className="btn btn-sm px-1.5" disabled={pairIssue !== null || !!pair} title={pairIssue ?? (pair ? "this pair is open already: close it first" : "Open the pair short: sell A, buy B")} data-open-pair="short" onClick={() => setAsking("short")}>
            Short spread
          </button>
          {pair && (
            <button type="button" className="btn btn-sm px-1.5" data-close-pair onClick={() => setAsking("close")} title={`Close pair #${pair.id}`}>
              Close pair
            </button>
          )}
        </span>
      )}
      {asking && asking !== "close" && <OpenPairDialog config={config} coin={coin} nameA={props.name} nameB={nameB} long={asking === "long"} onClose={() => setAsking(null)} />}
      {asking === "close" && pair && <ClosePairDialog pair={pair} nameA={props.name} nameB={nameB} onClose={() => setAsking(null)} />}
    </div>
  );
}

/** The confirmation of a pair opened from a chart: its legs, side, the size per leg and the hedge the chart's spread asks for. */
function OpenPairDialog(props: { config: SpreadConfig; coin: string; nameA: string; nameB: string; long: boolean; onClose: () => void }) {
  const { config, coin } = props;
  const network = useStore((s) => s.hello?.network);
  const form = useStore((s) => s.makerForm);
  const midA = useStore((s) => s.mids[coin]);
  const midB = useStore((s) => s.mids[config.legB]);
  const [usd, setUsd] = useState(() => (Number(form.usd) >= 10 ? String(Number(form.usd)) : "100"));
  const usdField = useAmountField(usd);
  const hedge = chartHedge(config, midA, midB);
  const size = Number(usd);
  const problem = !hedge ? "No prices for the two markets yet." : !(size >= 10) ? "Min $10 per leg (Hyperliquid)." : null;
  return (
    <ConfirmDialog
      order
      title={`Open pair · ${spreadName(props.nameA, props.nameB, config)}`}
      confirmLabel={`Open ${props.long ? "long" : "short"} spread`}
      network={network}
      onConfirm={async () => {
        if (problem || !hedge) throw new Error(problem ?? "no hedge");
        const answer = await post<{ id: number }>("/api/pairs/start", pairOpenBody(config, coin, props.long, size, hedge));
        toast(`Pair #${answer.id} opening · ${pairSideText(props.long, props.nameA, props.nameB)} · ${fmtSizeUsd(size)} per leg`, "ok");
      }}
      onClose={props.onClose}
    >
      <div className="text-fg" data-pair-side>
        {pairSideText(props.long, props.nameA, props.nameB)}
      </div>
      <label className="flex items-center justify-between gap-3">
        <span className="text-fg-dim">Size per leg (leg A)</span>
        <input className="field num w-[110px] text-read" type="number" step="any" value={usd} aria-label="Size per leg" onChange={(event) => setUsd(event.target.value)} {...usdField} />
      </label>
      <div className="space-y-0.5 rounded-ctl border border-line bg-ink-900 px-3 py-2">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-fg-dim">Hedge</span>
          <span className="num text-fg">{hedge ? (hedge.hedge === "dollar_neutral" ? "dollar-neutral: equal notionals" : `leg B = ${hedge.beta} x leg A (the chart's weight at today's prices)`) : "—"}</span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-fg-dim">Now</span>
          <span className="num text-fg">
            {fmtTickPx(midA, getSnapshot().marketByCoin.get(coin)?.sz_decimals ?? 2)} / {fmtTickPx(midB, getSnapshot().marketByCoin.get(config.legB)?.sz_decimals ?? 2)}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-fg-dim">Exits</span>
          <span className="num text-fg">
            TP {PAIR_KNOBS.tpPct}% · SL {PAIR_KNOBS.slPct}% of the pair, closed as a {PAIR_KNOBS.closeMode}
          </span>
        </div>
      </div>
      {problem && <div className="text-amber">{problem}</div>}
      <div className="text-fg-faint">The pair is the same one the Pairs tab opens: leg A is worked passively, every fill is hedged on leg B.</div>
    </ConfirmDialog>
  );
}

function ClosePairDialog(props: { pair: Pair; nameA: string; nameB: string; onClose: () => void }) {
  const network = useStore((s) => s.hello?.network);
  const [mode, setMode] = useState<"maker" | "taker">("maker");
  const pnl = props.pair.pnl_usd;
  return (
    <ConfirmDialog
      order
      title={`Close pair #${props.pair.id}`}
      confirmLabel={`Close pair (${mode})`}
      network={network}
      danger
      onConfirm={async () => {
        await post("/api/pairs/close", pairCloseBody(props.pair, mode));
        toast(`Pair #${props.pair.id} closing · ${mode}`, "ok");
      }}
      onClose={props.onClose}
    >
      <div className="text-fg">
        {props.pair.config.long_spread ? "LONG" : "SHORT"} spread {props.nameA} / {props.nameB} · {fmtSizeUsd(props.pair.config.usd_per_leg)} per leg{pnl == null ? "" : ` · P&L ${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)}`}
      </div>
      <span className="seg-group seg-even" role="group" aria-label="How to close">
        {(
          [
            ["maker", "Maker close", "leg A passively with the shield on, leg B in step; taker after the timeout"],
            ["taker", "Taker close", "both legs now with IOC orders"],
          ] as const
        ).map(([value, label, title]) => (
          <button key={value} type="button" title={title} aria-pressed={mode === value} className={cx("seg px-2", mode === value && "seg-on")} onClick={() => setMode(value)}>
            {label}
          </button>
        ))}
      </span>
    </ConfirmDialog>
  );
}

export function pairEntryName(pair: Pair): string {
  return `PAIR ENTRY #${pair.id}`;
}
