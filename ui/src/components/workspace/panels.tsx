// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What each kind of panel shows: the component of the desk that has always shown it, given the room of
// the panel. A panel of the workspace never rewrites one of them: it gives it a box (`fill`, `layout`,
// `only`) and, where the desk has no one component for a kind (the Pulse / News, Derivatives and
// X-Ray panels), puts a few of them together. A panel that throws stays in its own PanelBoundary.

import { type ReactNode } from "react";
import { marketName } from "../../carry";
import { candleIntervalPref } from "../../deskPrefs";
import { useDesk } from "../../deskShell";
import { cx, fmtBps, fmtCompact, fmtPct, fmtSignedBps, fmtTickPx } from "../../format";
import { isSpot } from "../../carry";
import { isShown, PANEL_TITLES, panelsOfKind, stackOf, type PanelKind, type Workspace } from "../../workspaceTree";
import { isLabsPanelKind, pulseViewFor, useLabs } from "../../labs";
import { LabsPlaceholder } from "../Labs";
import { poppedPanels, setPanelState, workspaceCell } from "../../workspace";
import { useStore } from "../../store";
import { AnalyticsTab } from "../AnalyticsView";
import { BottomPanel } from "../BottomPanel";
import { ChartCell, ChartDock, ChartSolo, MiniSeg } from "../ChartDock";
import { ChartStrip, ToolsOver, useChartTools, type ChartToolsState } from "../ChartStrip";
import { ChasePanel } from "../ChasePanel";
import { NextFunding } from "../funding";
import { GuardPanel } from "../GuardPanel";
import { Dom, MarketList, TapeArea } from "../MarketPanel";
import { MarketPulse } from "../MarketPulse";
import { NewsTab } from "../NewsTab";
import { PairsPanel } from "../PairsPanel";
import { PerpPulse } from "../PerpPulse";
import { RadarPanel } from "../RadarPanel";
import { RulesTab } from "../RulesTab";
import { ReplayLabPage } from "../ReplayLab";
import { ScriptsTab } from "../ScriptsTab";
import { XrayArea } from "../XrayPanel";
import { MarketText } from "../MarketText";
import { PanelHeadContent } from "./PanelHead";

/** The tabs of the Positions & Orders panel: the bottom panel's, less the ones that have a panel of their own (Analytics, Scripts, Rules, News). */
/** v1.3: the strip under TRADING on the new desk: Positions, Orders, Execution. */
export const DESK_STRIP_TABS = ["positions", "orders", "log"] as const;
export const POSITIONS_TABS = ["positions", "proposals", "orders", "log", "basket", "stress", "alerts", "desks"] as const;

/** The chart slots the panels that draw one chart of their own use (scripts, spreads and replays are kept per slot): the last two, after the dock's own. */
const FOOTPRINT_SLOT = 3;
const DERIVS_SLOT = 2;

function Scroll(props: { children: ReactNode; className?: string }) {
  return <div className={cx("h-full min-h-0 overflow-auto", props.className)}>{props.children}</div>;
}

/** The market the panels that follow the selection show: the core streams the book, the tape and X-Ray of the selected one only. */
function useSelectedMarket() {
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const market = useStore((s) => (selected ? s.marketByCoin.get(selected) : undefined));
  const link = useStore((s) => s.link);
  const staleReason = useStore((s) => (s.state ? s.state.stale?.[selected] : undefined));
  const stale = link !== "open" ? "no connection to the local KERF engine" : staleReason;
  return { coin: selected, market, stale, name: marketName(selected, market) };
}

/**
 * The chart's tools (overlays, panes, flow views, studies, replay, the number of charts) open over the top of the
 * chart from the Tools button of its one row and go away again; they are never a row of their own above the candles
 * (src/chartStrip.ts).
 */
const useTools = useChartTools;

/** Where the dock puts its tools: over the chart while the Tools button is pressed. */
const toolsWrap = (tools: ChartToolsState) => (rows: ReactNode) => (tools.place === "over" ? <ToolsOver onClose={tools.dismiss} anchor={tools.anchor}>{rows}</ToolsOver> : rows);

/** The Chart panel: the dock (its own 1, 2 or 4 charts inside); a further Chart panel is one of the dock's further charts alone. */
function ChartPanel(props: { id: string }) {
  const more = workspaceCell.use().ws;
  const cell = /^chart-(\d+)$/.exec(props.id);
  const { coin, market } = useSelectedMarket();
  const interval = candleIntervalPref.use();
  const tools = useTools();
  const lean = useDesk().shell === "modes";
  if (cell) return <ChartCell index={Number(cell[1]) - 1} />;
  // with the further charts in panels of their own, this one shows the first chart alone
  const single = panelsOfKind(more, "chart").length > 1;
  return (
    <div ref={tools.measure} className="relative flex h-full min-h-0 flex-col overflow-hidden" data-chart-panel data-chart-box>
      <ChartStrip name={market?.name || coin} single={single} tools={tools} lean={lean} />
      <div className="min-h-0 flex-1">
        <ChartDock coin={coin} interval={interval} onInterval={candleIntervalPref.set} fill single={single} tools={tools.place !== "closed"} toolsWrap={toolsWrap(tools)} strip />
      </div>
    </div>
  );
}

/** A chart of the market selected, on a connection of its own, with the tools of the dock above it. */
function SoloChart(props: { slot: number }) {
  const { coin, market } = useSelectedMarket();
  const interval = candleIntervalPref.use();
  const tools = useTools();
  if (!coin) return <div className="flex h-full items-center justify-center text-read text-fg-faint">Waiting for a market…</div>;
  return (
    <div ref={tools.measure} className="relative flex h-full min-h-0 flex-col overflow-hidden" data-chart-box>
      <ChartStrip name={market?.name || coin} single tools={tools} />
      <div className="min-h-0 flex-1">
        <ChartSolo coin={coin} interval={interval} slot={props.slot} tools={tools.place !== "closed"} toolsWrap={toolsWrap(tools)} strip />
      </div>
    </div>
  );
}

function Stat(props: { label: string; value: ReactNode; title?: string; tone?: string; /** a value of several figures that must be read whole: it breaks onto a second line instead of being cut */ wrap?: boolean }) {
  const text = typeof props.value === "string" || typeof props.value === "number" ? String(props.value) : "";
  return (
    <div className="min-w-0" title={props.title ?? (text ? `${props.label}: ${text}` : props.label)}>
      <div className="label truncate">{props.label}</div>
      {/* a value the card has no room for is cut with an ellipsis and says its whole text on hover (the cut box's own tooltip) */}
      <div className={cx("num text-read", props.wrap ? "break-words" : "truncate", props.tone ?? "text-fg")} title={text ? (props.title ? `${text}: ${props.title}` : `${props.label}: ${text}`) : undefined}>
        {props.value}
      </div>
    </div>
  );
}

/** The market's numbers in one card: price, the mark against the oracle, volume, open interest, funding and what trading it costs. */
export function StatsCard() {
  const { coin, market, name } = useSelectedMarket();
  const ctx = useStore((s) => s.state?.selected.ctx);
  const mid = useStore((s) => s.mids[coin]);
  if (!coin || !market) return <div className="px-3 py-3 text-read text-fg-faint">Waiting for a market…</div>;
  const spot = isSpot(market);
  const price = mid && mid > 0 ? mid : market.mark;
  const change = market.prev_day > 0 ? (price / market.prev_day - 1) * 100 : 0;
  const mark = ctx?.mark ?? market.mark;
  const oracle = ctx?.oracle ?? market.oracle;
  const divBps = oracle > 0 ? ((mark - oracle) / oracle) * 10_000 : null;
  const funding = ctx?.funding ?? market.funding;
  const oiUsd = ctx ? ctx.open_interest * mark : null;
  const szd = market.sz_decimals;
  const pxMax = market.px_max_decimals;
  return (
    <div className="grid gap-x-4 gap-y-2 border-b border-line px-3 py-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(104px, 1fr))" }} data-stats-card data-public>
      <Stat label="Market" value={name} title={spot ? `spot ${coin}` : market.hip3 ? `HIP-3 market of ${market.dex}` : "validator perp"} />
      <Stat label="Price" value={fmtTickPx(price, szd, pxMax)} />
      <Stat label="24 h" value={fmtPct(change, 2)} tone={change >= 0 ? "text-bid" : "text-ask"} title="against the previous day's close" />
      <Stat label="24 h volume" value={`$${fmtCompact(market.volume)}`} />
      <Stat label="Mark" value={fmtTickPx(mark, szd, pxMax)} />
      <Stat label="Oracle" value={fmtTickPx(oracle, szd, pxMax)} />
      <Stat label="Mark - oracle" value={divBps === null ? "—" : fmtSignedBps(divBps, 1)} title="the gap between the mark price and the oracle price" />
      <Stat label="Open interest" value={oiUsd === null || spot ? "—" : `$${fmtCompact(oiUsd)}`} title={spot ? "a spot pair has no open interest" : "open interest of the market in USD at the mark"} />
      <Stat label="Funding" value={spot ? "—" : fmtBps(funding * 10_000, 3)} title="the hourly funding rate in bps: a long pays it when it is positive" />
      <Stat label="Funding a year" value={spot ? "—" : fmtPct(funding * 24 * 365 * 100, 1)} title="the hourly rate carried over a year, simple" />
      <Stat label="Next funding" value={spot ? "—" : <NextFunding />} />
      <Stat label={spot ? "Tokens" : "Max leverage"} value={spot ? "spot" : `${market.max_leverage}x`} />
      <Stat label="Fees t / m / b" wrap value={`${market.taker_bps.toFixed(2)} / ${market.maker_bps.toFixed(2)} / ${market.builder_bps.toFixed(2)}`} title="taker, maker and KERF's builder fee, in bps. KERF's fee is charged on the post-only orders of its algorithms only: a manual or a taker order pays the exchange alone." />
      <Stat label="Tick · lot" value={`${fmtTickPx(price / 10 ** 5, szd, pxMax)} · ${(10 ** -szd).toFixed(szd)}`} />
      <Stat label="OI cap" value={market.oi_cap_usd ? `$${fmtCompact(market.oi_cap_usd)}` : "—"} title="the open interest cap the deployer published" />
      <Stat label="Asset id" value={market.asset_id} />
    </div>
  );
}

/** The Derivatives panel: the market's stats card, and a chart with the derivative panes the Studies menu has on (open interest, funding, basis, mark - oracle). */
function DerivsPanel() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto" data-derivs-panel>
      <StatsCard />
      <div className="min-h-[300px] flex-1">
        <SoloChart slot={DERIVS_SLOT} />
      </div>
    </div>
  );
}

/** A DOM panel of the window is on screen (shown in its tab stack, not popped out, not covered by a maximised panel): its veil carries the words of a stale feed. */
function domOnScreen(ws: Workspace, popped: readonly string[]): boolean {
  return Object.keys(ws.panels).some((id) => ws.panels[id]?.kind === "dom" && isShown(ws, id) && !popped.includes(id) && (!ws.maximised || ws.maximised === id));
}

/** The X-Ray Tape panel: the large taker orders and the accounts behind them, or the trade tape. */
function XrayTapePanel(props: { id: string }) {
  const popped = poppedPanels.use();
  const quiet = domOnScreen(workspaceCell.use().ws, popped);
  const state = workspaceCell.use().ws.panels[props.id];
  const view = state?.view === "tape" ? "tape" : "xray";
  const { coin, market, stale } = useSelectedMarket();
  const set = (next: "xray" | "tape") => setPanelState(props.id, { view: next });
  return (
    <div className="flex h-full min-h-0 flex-col" data-xray-panel={view}>
      {/* the view switch stands in the panel's head on the new desk (no second row); in a window of its own and on the classic page it is a row here */}
      <PanelHeadContent>
        {/* the switch is found as a part of the panel wherever it is drawn */}
        <span className="contents" data-xray-panel={view}>
        <span className="seg-group seg-group-sm shrink-0 grid-flow-col" data-head-names>
          <button type="button" aria-pressed={view === "xray"} className={cx("seg px-1.5", view === "xray" && "seg-on")} onClick={() => set("xray")} title="X-Ray: the large taker orders with the account behind each and what it did with its position, Mirror and Fade, watched wallets and vaults">
            X-Ray
          </button>
          <button type="button" aria-pressed={view === "tape"} className={cx("seg px-1.5", view === "tape" && "seg-on")} onClick={() => set("tape")} title="Tape: the last trades, newest on top, with the buy / sell split of the last 1 and 5 minutes">
            Tape
          </button>
        </span>
        {/* the market's name: the bar says it too, so a narrow head leaves it out */}
        <span className="min-w-0 truncate" data-head-extra>
          {coin ? <MarketText name={marketName(coin, market)} className="num text-read text-fg-dim" /> : <span className="num text-read text-fg-dim">—</span>}
        </span>
        </span>
      </PanelHeadContent>
      <div className="relative min-h-0 flex-1 overflow-hidden" data-dom-extra={view === "tape" ? "tape" : "xray"}>
        {!coin ? (
          <div className="flex h-full items-center justify-center text-read text-fg-faint">Waiting for a market…</div>
        ) : view === "tape" ? (
          <TapeArea coin={coin} szd={market?.sz_decimals ?? 2} pxMax={market?.px_max_decimals} stale={stale} quiet={quiet} />
        ) : (
          <XrayArea coin={coin} szd={market?.sz_decimals ?? 2} pxMax={market?.px_max_decimals} />
        )}
      </div>
    </div>
  );
}

type PulseView = "pulse" | "perp" | "news";

/** The Pulse / News panel: Market Pulse, the Aggregated Perp Pulse card and the News tab, one at a time. */
function PulsePanel(props: { id: string }) {
  const labs = useLabs();
  const kept = workspaceCell.use().ws.panels[props.id]?.view;
  // News is a Labs view: a panel saved on it shows the pulse while the switch is off
  const view: PulseView = pulseViewFor(kept === "perp" || kept === "news" ? kept : "pulse", labs);
  const setView = (next: PulseView) => setPanelState(props.id, { view: next });
  const news = useStore((s) => s.state?.news?.items.length) ?? 0;
  return (
    <div className="flex h-full min-h-0 flex-col" data-pulse-panel={view}>
      <PanelHeadContent>
        <MiniSeg
          value={view}
          onChange={setView}
          options={[
            { value: "pulse", label: "Market pulse", title: "spread, mark - oracle and depth imbalance of the selected market, four samples a second" },
            { value: "perp", label: "Perp pulse", title: "the same perp on the other venues: price, basis, funding, open interest" },
            ...(labs ? [{ value: "news" as const, label: news > 0 ? `News ${news}` : "News", title: "headlines that senders post to the desk's webhook, with a Buy and a Sell button on each" }] : []),
          ]}
        />
      </PanelHeadContent>
      <div className="min-h-0 flex-1 overflow-auto">
        {view === "pulse" && <MarketPulse forced="pulse" />}
        {view === "perp" && <PerpPulse alone />}
        {view === "news" && <NewsTab />}
      </div>
    </div>
  );
}

/**
 * The DOM panel: the order book and the DOM ladder; the tape and X-Ray are the X-Ray Tape panel. When the market list is a tab of the same box (the
 * built-in workspaces of a short window), the panel's head carries the market chips: the open market opens the list, a few pinned ones are one click.
 */
function DomPanel(props: { id: string }) {
  const ws = workspaceCell.use().ws;
  const state = ws.panels[props.id];
  const marketsBehind = (stackOf(ws, props.id)?.panels ?? []).some((id) => ws.panels[id]?.kind === "markets");
  const lean = useDesk().shell === "modes";
  return <Dom fill views={["book", "dom"]} quick={state?.quick === true} strip={state?.strip !== false} chips={marketsBehind} lean={lean} />;
}

/** The body of the panel `id` of this kind. */
export function PanelBody(props: { kind: PanelKind; id: string }): ReactNode {
  const labs = useLabs();
  // v1.3: on the new desk the ticket, the book and the strip are the lean ones
  const lean = useDesk().shell === "modes";
  // a Labs panel of a saved workspace stays in its tree and shows a placeholder while the switch is off (it is the panel again the moment it is on)
  if (!labs && isLabsPanelKind(props.kind)) return <LabsPlaceholder name={PANEL_TITLES[props.kind]} />;
  switch (props.kind) {
    case "chart":
      return <ChartPanel id={props.id} />;
    case "footprint":
      return <SoloChart slot={FOOTPRINT_SLOT} />;
    case "derivs":
      return <DerivsPanel />;
    case "dom":
      return <DomPanel id={props.id} />;
    case "order":
      return <ChasePanel layout={lean ? "lean" : "stack"} />;
    case "positions":
      return lean ? <BottomPanel fill only={DESK_STRIP_TABS} lean /> : <BottomPanel fill only={POSITIONS_TABS} />;
    case "xray":
      return <XrayTapePanel id={props.id} />;
    case "pulse":
      return <PulsePanel id={props.id} />;
    case "rules":
      return (
        <Scroll>
          <RulesTab />
        </Scroll>
      );
    case "script":
      // with the switch off the Script panel is the L2 Replay Lab alone (KERF Script itself is a Labs module)
      return labs ? (
        <Scroll>
          <div className="h-full min-h-[380px] min-w-[780px]">
            <ScriptsTab />
          </div>
        </Scroll>
      ) : (
        <ReplayLabPage />
      );
    case "radar":
      return (
        <Scroll>
          <RadarPanel />
        </Scroll>
      );
    case "pairs":
      return (
        <Scroll>
          <PairsPanel />
        </Scroll>
      );
    case "guard":
      return (
        <Scroll>
          <GuardPanel />
        </Scroll>
      );
    case "analytics":
      return <AnalyticsTab canPop={false} />;
    case "markets":
      return (
        <div className="flex h-full min-h-0 flex-col" data-ws-solo>
          <MarketList />
        </div>
      );
    default:
      return null;
  }
}
