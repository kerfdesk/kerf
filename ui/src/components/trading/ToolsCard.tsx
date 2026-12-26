// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Tools of a chart on the new desk (v1.3.1): every layer, pane and flow view is a tile with its sign, its name, a few words and a switch, in groups
// with a name; what opens a list of its own (Studies, Compare, Replay, the number of charts, another window) has its button at the right of its tile.
// The controls behind them are the ones of the Classic tools (OverlayBar.tsx, ChartDock.tsx): the same settings, the same questions before a feed is read.

import { useMemo, useState, type ReactNode } from "react";
import { toggleStudy, useAnalysisChoice } from "../../analysisState";
import { chartFlowPref } from "../../deskPrefs";
import { cx } from "../../format";
import { FLOW_VIEWS, formatFlow, parseFlow, type FlowViewId } from "../../flow";
import { OVERLAY_INFO, type OverlayId } from "../../chartOverlays";
import { toggleOverlay, useOverlays } from "../../chartOverlayStore";
import { useKeyTip } from "../../hotkeyBindings";
import { ChartPopover } from "../ChartPopover";
import { BubblesPopover, GhostPopover, LiqPopover, WallsPopover, useGhostPress, useTopPress } from "../OverlayBar";
import { ControlLine, MenuGroup, SwitchLine } from "./menuRows";
import type { SignId } from "./signs";

/** What a layer is called here and what it does, in a few words; its whole story is in the tooltip. */
const LAYERS: readonly { id: OverlayId; name: string; note: string; settings?: () => ReactNode }[] = [
  { id: "walls", name: "Walls", note: "Large resting orders", settings: () => <WallsPopover /> },
  { id: "bubbles", name: "Whales", note: "Large market orders", settings: () => <BubblesPopover /> },
  { id: "ghost", name: "Other venues", note: "Binance or Coinbase price", settings: () => <GhostPopover /> },
  { id: "liq", name: "Whale liquidations", note: "Large accounts at risk", settings: () => <LiqPopover /> },
  { id: "fills", name: "My fills", note: "Your trades on the chart" },
  { id: "top", name: "Top traders", note: "Entries and liquidations" },
  { id: "levels", name: "Key levels", note: "Day range and sessions" },
];

const FLOW: Record<Exclude<FlowViewId, "cvd">, { note: string; sign: SignId }> = {
  footprint: { note: "Buys, sells at each price", sign: "footprint" },
  vpvr: { note: "Volume by price", sign: "vpvr" },
  heatmap: { note: "The book over time", sign: "heatmap" },
};

/** The threshold of a layer that is on, one press away beside its switch. */
function LayerSettings(props: { id: OverlayId; name: string; children: () => ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${props.name}: threshold`}
        title={`${props.name}: threshold`}
        data-overlay-caret={props.id}
        className={cx("my-1.5 mr-1.5 grid w-7 shrink-0 cursor-pointer place-items-center rounded-ctl border border-ink-600 text-fg hover:bg-ink-650 focus-visible:-outline-offset-2", open ? "bg-seg-on" : "bg-ink-700")}
        onClick={() => setOpen((was) => !was)}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="M2 5h6M12 5h2M10 3.200v3.600M2 11h2M8 11h6M6 9.200v3.600" />
        </svg>
      </button>
      {open && anchor && (
        <ChartPopover anchor={anchor} name={`${props.name} threshold`} onClose={() => setOpen(false)}>
          {props.children()}
        </ChartPopover>
      )}
    </>
  );
}

function LayerTile(props: { id: OverlayId; name: string; note: string; settings?: () => ReactNode; onPress?: () => void; keyTip?: string }) {
  const on = useOverlays()[props.id].on;
  return (
    <SwitchLine
      tile
      role="switch"
      sign={props.id}
      name={props.name}
      note={props.note}
      title={`${OVERLAY_INFO[props.id].title}${props.keyTip ?? ""}`}
      on={on}
      onPress={props.onPress ?? (() => toggleOverlay(props.id))}
      data={props.id === "levels" ? { "data-pane-toggle": "levels" } : { "data-overlay-switch": props.id }}
      extra={on && props.settings ? <LayerSettings id={props.id} name={props.name}>{props.settings}</LayerSettings> : undefined}
    />
  );
}

const GRID = "grid grid-cols-1 gap-1.5 [@container(min-width:32em)]:grid-cols-2";

export function ToolsCard(props: {
  /** what the recording of the desk says of itself, beside the name of the flow group */
  recording: ReactNode;
  /** the controls that open lists or change the chart itself, as the Classic tools draw them; null: not on this chart */
  studies: ReactNode;
  compare: ReactNode;
  replay: ReactNode;
  charts: ReactNode;
  window: ReactNode;
}) {
  const flowText = chartFlowPref.use();
  const flow = useMemo(() => parseFlow(flowText), [flowText]);
  const toggleFlow = (id: FlowViewId) => {
    const now = parseFlow(chartFlowPref.get());
    chartFlowPref.set(formatFlow({ ...now, [id]: !now[id] }));
  };
  const analysis = useAnalysisChoice();
  const ghost = useGhostPress();
  const top = useTopPress();
  const levelsKey = useKeyTip("key_levels");
  const [ghostAnchor, setGhostAnchor] = useState<HTMLElement | null>(null);
  return (
    <div className="px-3 pb-1 pt-1" style={{ containerType: "inline-size" }} data-chart-tools data-chart-tools-stack="">
      <MenuGroup first name="Over the candles" data={{ "data-overlay-group": "" }}>
        <div className={GRID} ref={setGhostAnchor}>
          {LAYERS.map((layer) => (
            <LayerTile key={layer.id} {...layer} onPress={layer.id === "ghost" ? ghost.press : layer.id === "top" ? top.press : undefined} keyTip={layer.id === "levels" ? levelsKey : undefined} />
          ))}
        </div>
        {top.consent}
        {ghost.consent(ghostAnchor)}
      </MenuGroup>
      <MenuGroup name="Under the candles" data={{ "data-pane-group": "" }}>
        <div className={GRID}>
          <SwitchLine
            tile
            role="switch"
            sign="cvd"
            name="CVD"
            note="Buying less selling"
            title="CVD: the cumulative delta (aggressive buying minus selling) in a pane under the candles, from the desk's recording of trades only"
            on={flow.cvd}
            onPress={() => toggleFlow("cvd")}
            data={{ "data-pane-toggle": "cvd" }}
          />
          <SwitchLine
            tile
            role="switch"
            sign="oifund"
            name="OI + Funding"
            note="Both in one pane"
            title="OI + Funding: open interest and the funding rate in one pane under the candles"
            on={analysis.oifund}
            onPress={() => toggleStudy("oifund")}
            data={{ "data-pane-toggle": "oifund" }}
          />
        </div>
      </MenuGroup>
      <MenuGroup name="Order flow" note={props.recording} data={{ "data-flow-group": "" }}>
        <div className={GRID}>
          {FLOW_VIEWS.map((view) =>
            view.id === "cvd" ? null : (
              <SwitchLine key={view.id} tile role="switch" sign={FLOW[view.id].sign} name={view.label} note={FLOW[view.id].note} title={view.title} on={flow[view.id]} onPress={() => toggleFlow(view.id)} data={{ "data-flow-toggle": view.id }} />
            ),
          )}
        </div>
      </MenuGroup>
      <MenuGroup name="Analysis and this chart">
        <div className={GRID}>
          <ControlLine tile sign="studies" name="Studies" note="Profiles, more panes">
            {props.studies}
          </ControlLine>
          {props.compare && (
            <ControlLine tile sign="spread" name="Compare" note="Two markets">
              {props.compare}
            </ControlLine>
          )}
          {props.replay && (
            <ControlLine tile sign="replay" name="Bar replay" note="The past, on paper">
              {props.replay}
            </ControlLine>
          )}
          {props.charts && (
            <ControlLine tile sign="charts" name="Charts" note="Side by side">
              {props.charts}
            </ControlLine>
          )}
          <ControlLine tile sign="window" name="Elsewhere" note="A window, TradingView">
            {props.window}
          </ControlLine>
        </div>
      </MenuGroup>
    </div>
  );
}
