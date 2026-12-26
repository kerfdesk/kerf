// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The overlay buttons of the chart's toolbar. Walls, Whale Liq, Ghost, Whales and Fills draw what only a live desk knows (the
// order book, the accounts X-Ray reads, another venue's price, the user's own fills); each is one toggle, off until it is
// pressed, with a small popover for its threshold (a caret that appears once it is on). The Panes group has the two sub-panes
// (CVD, OI + Funding) and the Auto Key Levels, one click each. The choices are kept in this browser (src/chartOverlayStore.ts).

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { toggleStudy, useAnalysisChoice } from "../analysisState";
import { LIMITS, OVERLAY_INFO, type OverlayId } from "../chartOverlays";
import { setOverlay, toggleOverlay, useOverlays } from "../chartOverlayStore";
import { chartFlowPref } from "../deskPrefs";
import { formatFlow, parseFlow } from "../flow";
import { cx } from "../format";
import { useKeyTip } from "../hotkeyBindings";
import { useReferenceFeeds } from "../referenceFeeds";
import { useStore } from "../store";
import { toast } from "../toast";
import { useTopTradersView } from "../topTradersCell";
import { ensureTopTraders } from "../topTradersStore";
import { AmountField, ChartPopover } from "./ChartPopover";
import { ReferenceConsent } from "./setup/ReferenceConsent";
import { TopTradersConsent } from "./setup/TopTradersConsent";

const WALL_HELP = "Large resting limit orders of the live order book, as heat bands over the candles. A wall that stays leaves its band behind while this chart is open.";

/** One overlay: its toggle and, once it is on and has something to set, the caret of its popover. */
function OverlayToggle(props: { id: OverlayId; on: boolean; popover?: (close: () => void) => ReactNode; onPress?: () => void }) {
  const { id } = props;
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const info = OVERLAY_INFO[id];
  const caret = props.on && props.popover !== undefined;
  const close = () => setOpen(false);
  return (
    <span className="seg-group seg-group-sm grid-flow-col" data-overlay-toggle={id}>
      <button
        ref={caret ? undefined : setAnchor}
        type="button"
        title={info.title}
        aria-pressed={props.on}
        className={cx("seg px-1.5", props.on && "seg-on")}
        onClick={() => {
          if (props.onPress) props.onPress();
          else toggleOverlay(id);
          setOpen(false);
        }}
      >
        {info.label}
      </button>
      {caret && (
        <button ref={setAnchor} type="button" aria-haspopup="dialog" aria-expanded={open} title={`${info.label}: threshold`} data-overlay-caret={id} className={cx("seg px-1", open && "seg-on")} onClick={() => setOpen((was) => !was)}>
          ▾
        </button>
      )}
      {open && caret && anchor && props.popover && (
        <ChartPopover anchor={anchor} name={`${info.label} threshold`} onClose={close}>
          {props.popover(close)}
        </ChartPopover>
      )}
    </span>
  );
}

function Heading(props: { children: string; help: string }) {
  return (
    <div className="mb-1.5 space-y-0.5">
      <div className="label">{props.children}</div>
      <div className="whitespace-normal text-fg-dim">{props.help}</div>
    </div>
  );
}

export function WallsPopover() {
  const walls = useOverlays().walls;
  return (
    <div className="space-y-2" data-overlay-popover="walls">
      <Heading help={WALL_HELP}>Walls</Heading>
      <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="How a wall is told">
        {(
          [
            ["median", "× median level", "a level at least this many times the median level of the book: it scales from a thin market to a deep one"],
            ["usd", "$ size", "a level of at least this many dollars"],
          ] as const
        ).map(([mode, label, title]) => (
          <button key={mode} type="button" title={title} aria-pressed={walls.mode === mode} className={cx("seg px-1.5", walls.mode === mode && "seg-on")} onClick={() => setOverlay("walls", { mode })}>
            {label}
          </button>
        ))}
      </span>
      {walls.mode === "median" ? (
        <AmountField label="At least" aria="Wall size as a multiple of the median level" value={walls.median} min={LIMITS.wallMedian.min} max={LIMITS.wallMedian.max} plain suffix="×" onCommit={(median) => setOverlay("walls", { median })} />
      ) : (
        <AmountField label="At least" aria="Wall size in dollars" value={walls.usd} min={LIMITS.wallUsd.min} max={LIMITS.wallUsd.max} suffix="$" onCommit={(usd) => setOverlay("walls", { usd })} />
      )}
      <div className="whitespace-normal text-fg-faint">From the order book of the selected market (20 levels a side): a chart of another market says so under its i chip.</div>
    </div>
  );
}

export function LiqPopover() {
  const liq = useOverlays().liq;
  return (
    <div className="space-y-2" data-overlay-popover="liq">
      <Heading help="The liquidation price of each large account X-Ray reads on this market, as a tag on the price scale, nearest to the price first.">Whale Liq</Heading>
      <AmountField label="Position of at least" aria="Smallest position in dollars" value={liq.minUsd} min={LIMITS.liqUsd.min} max={LIMITS.liqUsd.max} suffix="$" onCommit={(minUsd) => setOverlay("liq", { minUsd })} />
      <AmountField label="Tags, at most" aria="Most tags" value={liq.count} min={LIMITS.liqCount.min} max={LIMITS.liqCount.max} plain onCommit={(count) => setOverlay("liq", { count: Math.round(count) })} />
    </div>
  );
}

export function BubblesPopover() {
  const bubbles = useOverlays().bubbles;
  return (
    <div className="space-y-2" data-overlay-popover="bubbles">
      <Heading help="A circle for each large market hit X-Ray saw on this market. Click a circle that has a wallet behind it to open its dossier.">Whale Bubbles</Heading>
      <AmountField label="Hit of at least" aria="Smallest hit in dollars" value={bubbles.minUsd} min={LIMITS.bubbleUsd.min} max={LIMITS.bubbleUsd.max} suffix="$" onCommit={(minUsd) => setOverlay("bubbles", { minUsd })} />
    </div>
  );
}

export function GhostPopover() {
  const ghost = useOverlays().ghost;
  return (
    <div className="space-y-2" data-overlay-popover="ghost">
      <Heading help="A thin dashed line of another venue's price over the candles, with its gap to Hyperliquid in bps. Prices only; nothing is sent there.">Other venues</Heading>
      <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Venue">
        {(["auto", "binance", "coinbase"] as const).map((venue) => (
          <button key={venue} type="button" aria-pressed={ghost.venue === venue} className={cx("seg px-1.5 capitalize", ghost.venue === venue && "seg-on")} title={venue === "auto" ? "Binance, then Coinbase where it has no price" : `only ${venue}`} onClick={() => setOverlay("ghost", { venue })}>
            {venue}
          </button>
        ))}
      </span>
    </div>
  );
}

/** The overlays of the toolbar. */
/** The press of the other venues' line: with the feeds off the first press asks for them (one click, the consent inside); the line appears once they are on. */
export function useGhostPress(): { press: () => void; consent: (anchor: HTMLElement | null) => ReactNode } {
  const on = useOverlays().ghost.on;
  const feeds = useReferenceFeeds();
  const referenceAllowed = useStore((s) => s.state?.reference?.allowed);
  // the feeds are off when the switch says so, or (while the switch is not known) the core says no quotes are allowed
  const feedsOff = feeds ? !feeds.enabled : referenceAllowed === false;
  const [asking, setAsking] = useState(false);
  return {
    press: () => (!on && feedsOff ? setAsking(true) : toggleOverlay("ghost")),
    consent: (anchor) =>
      asking && anchor ? (
        <ConsentPopover
          anchor={anchor}
          onClose={() => setAsking(false)}
          onEnabled={() => {
            toggleOverlay("ghost", true);
            setAsking(false);
          }}
        />
      ) : null,
  };
}

/** The press of Top traders: opt-in like the feeds. With it off the first press asks (the dialog names the host) and the lines appear once it is on; on testnet it says it is not there. */
export function useTopPress(): { press: () => void; consent: ReactNode } {
  const on = useOverlays().top.on;
  const top = useTopTradersView();
  const testnet = useStore((s) => s.hello?.network === "testnet");
  const [asking, setAsking] = useState(false);
  // whether it is on is the desk's to say (a request to the desk, once; the push keeps it)
  useEffect(() => ensureTopTraders(), []);
  return {
    press: () => {
      if (on) toggleOverlay("top");
      else if (testnet) toast("Top traders follows Hyperliquid's mainnet leaderboard; this desk is on testnet.", "warn");
      else if (!top || top.state === "off") setAsking(true);
      else toggleOverlay("top", true);
    },
    consent: (
      <TopTradersConsent
        open={asking}
        onClose={() => setAsking(false)}
        onEnabled={() => {
          toggleOverlay("top", true);
          setAsking(false);
        }}
      />
    ),
  };
}

/** The three layers a trader turns on and off all day, in the head of the new desk's chart. Their thresholds are in Tools. */
export const HEAD_LAYERS: readonly { id: "walls" | "bubbles" | "ghost"; label: string }[] = [
  { id: "walls", label: "Walls" },
  { id: "bubbles", label: "Whales" },
  { id: "ghost", label: "Other venues" },
];

/** What each layer of the head does on a press, and the question the other venues' line may ask. `anchor`: where the question opens. */
export function useHeadLayers(): { layers: { id: OverlayId; label: string; title: string; on: boolean; press: () => void }[]; consent: (anchor: HTMLElement | null) => ReactNode } {
  const settings = useOverlays();
  const ghost = useGhostPress();
  return {
    layers: HEAD_LAYERS.map(({ id, label }) => ({ id, label, title: OVERLAY_INFO[id].title, on: settings[id].on, press: () => (id === "ghost" ? ghost.press() : toggleOverlay(id)) })),
    consent: ghost.consent,
  };
}

export function OverlayControls() {
  const settings = useOverlays();
  const ghost = useGhostPress();
  const [ghostAnchor, setGhostAnchor] = useState<HTMLElement | null>(null);
  const top = useTopPress();
  return (
    <span className="flex items-center gap-1.5" data-overlay-group data-tools-once>
      <span className="label" title="What only a live desk can draw on the chart: the order book, the accounts X-Ray reads, another venue's price and your own fills. All off until you switch one on.">
        Overlays
      </span>
      <OverlayToggle id="walls" on={settings.walls.on} popover={() => <WallsPopover />} />
      <OverlayToggle id="liq" on={settings.liq.on} popover={() => <LiqPopover />} />
      <span ref={setGhostAnchor} className="inline-flex">
        <OverlayToggle
          id="ghost"
          on={settings.ghost.on}
          popover={() => <GhostPopover />}
          onPress={ghost.press}
        />
      </span>
      <OverlayToggle id="bubbles" on={settings.bubbles.on} popover={() => <BubblesPopover />} />
      <OverlayToggle id="fills" on={settings.fills.on} />
      <OverlayToggle id="top" on={settings.top.on} onPress={top.press} />
      {top.consent}
      {ghost.consent(ghostAnchor)}
    </span>
  );
}

/** The one-click popover of the Ghost button while the feeds are off: what it needs, and the consent dialog's own Enable. */
function ConsentPopover(props: { anchor: HTMLElement; onClose: () => void; onEnabled: () => void }) {
  return (
    <ChartPopover anchor={props.anchor} name="Other venues: needs the market feeds" onClose={props.onClose} width={300}>
      <div className="space-y-2" data-overlay-popover="ghost-consent">
        <Heading help="The dashed line is Binance's or Coinbase's price. It comes from the desk's read-only market feeds, which are off: turning them on lets KERF read public quotes from those venues. Nothing else leaves this computer, and no key or order ever goes there.">Other venues: needs the market feeds</Heading>
        <ReferenceConsent open onClose={props.onClose} onEnabled={props.onEnabled} />
      </div>
    </ChartPopover>
  );
}

const flowText = () => chartFlowPref.get();

function toggleCvd() {
  const next = { ...parseFlow(flowText()) };
  next.cvd = !next.cvd;
  chartFlowPref.set(formatFlow(next));
}

/** The sub-panes and the key levels: one click each. */
export function PaneControls() {
  const flowChoice = chartFlowPref.use();
  const cvd = useMemo(() => parseFlow(flowChoice).cvd, [flowChoice]);
  const analysis = useAnalysisChoice();
  const settings = useOverlays();
  const levelsKey = useKeyTip("key_levels");
  return (
    <span className="flex items-center gap-1.5" data-pane-group data-tools-once>
      <span className="label" title="Panes under the candles that share their time axis and crosshair, and the key levels over them.">
        Panes
      </span>
      <span className="seg-group seg-group-sm grid-flow-col">
        <button type="button" title="CVD: the cumulative delta (aggressive buying minus selling) in a pane under the candles, from the desk's recording of trades only" aria-pressed={cvd} data-pane-toggle="cvd" className={cx("seg px-1.5", cvd && "seg-on")} onClick={toggleCvd}>
          CVD
        </button>
        <button type="button" title="OI + Funding: open interest and the funding rate in one pane under the candles" aria-pressed={analysis.oifund} data-pane-toggle="oifund" className={cx("seg px-1.5", analysis.oifund && "seg-on")} onClick={() => toggleStudy("oifund")}>
          OI + Funding
        </button>
        <button type="button" title={`${OVERLAY_INFO.levels.title}${levelsKey}`} aria-pressed={settings.levels.on} data-pane-toggle="levels" className={cx("seg px-1.5", settings.levels.on && "seg-on")} onClick={() => toggleOverlay("levels")}>
          Levels
        </button>
      </span>
    </span>
  );
}

