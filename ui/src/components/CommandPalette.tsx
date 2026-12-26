// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Ctrl+K: jump to any market (HIP-3 and crypto) or run any command of the desk without leaving the
// keyboard. The list is built in src/commands.ts; this is its window and what each command does.
//
// It is a keyboard tool first: it opens focused, the arrows wrap, Home / End / PageUp / PageDown jump, Enter runs the selected
// row (a row that cannot run now says why, in its row and in a toast, and runs nothing), Esc closes. The pointer selects a row only when it really moves
// (a list that scrolls under a resting pointer must not take the selection away from the keys).
// It holds the keyboard like every modal dialog (v1.2.3): Esc closes it wherever the focus is, Tab goes between the field and the two kill switches
// of the page behind it (which its veil leaves open: header/killPass.ts), and the focus goes back to where it was.

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { holdKeys } from "../topKeys";
import { activeNav, chartCommand, chartPrefs, showChartTips } from "../chartNav";
import { chartSyncPref, useChartsOnScreen } from "../chartSync";
import { quickClosePref } from "../quickClose";
import { botsPalette, setBotsPaused, useBots } from "../bots";
import { goLiveOf, requestGoLive } from "../modeLine";
import { usePrefSection } from "../prefsStore";
import { arrange, buildCommands, marketEntries, parseRecent, pushRecent, type Entry, type PaletteActions, type PaletteState } from "../commands";
import { toggleStudy, useAnalysisChoice } from "../analysisState";
import { isSpot, nameOf } from "../carry";
import { ticketCoin, useTicketCoin } from "../linkStore";
import { bottomHeightPref, candleIntervalPref, chartFlowPref, chartLayoutPref, chartModePref, domViewPref, recentCommandsPref, xrayViewPref } from "../deskPrefs";
import { openEarns } from "./HowKerfEarns";
import { cancelMarketOrders, copyDiagnostics, popOut, postSession, reportBug, runReconnectDrill, switchAccount } from "../deskActions";
import { runAction } from "../deskKeys";
import { applyDeskLayout, enterClassicDesk, setDeskDensity } from "../deskRun";
import { deskFocus, useDesk, currentDesk } from "../deskShell";
import { panelName } from "../workspaceTree";
import { useDensity } from "../density";
import { deskLayoutOfName } from "../workspaceTree";
import { marketEstimate } from "../hotkeyActions";
import { marketConfirmRows, type MarketEstimate } from "../leanTicket";
import { formatFlow, parseFlow } from "../flow";
import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { isLabsPreset, panelKindsFor, setLabs, useLabs } from "../labs";
import { setPro, useProMetrics } from "../pro";
import { keyOf } from "../hotkeyCatalog";
import type { PopPanel } from "../popout";
import { popInterval } from "../popoutState";
import { openAutomation, openBottomTab, openMainTab, openReview } from "../openPanel";
import { useBottomTab } from "../prefs";
import { reverseNeedsConfirm } from "../reverse";
import { toggleShare, useShare } from "../shareMode";
import { setSoundEnabled, testAudio, useSoundEnabled } from "../sound";
import { deskMoved } from "../askedOn";
import { deskNow, deskShown, openMaker, post, setMakerForm, setRules, setTwapForm, getSnapshot, useDeskShown, useStore } from "../store";
import { factsOf, liveDoor } from "../setupSteps";
import { openConnectWizard } from "../wizardStore";

/** Where the palette's Unlock Live Mode row says it goes, from the door the top bar's LIVE goes through. */
const unlockWay = (door: ReturnType<typeof liveDoor> | null): "dialog" | "setup" | "wizard" => (door === "wizard" ? "wizard" : door === "setup" ? "setup" : "dialog");
import { blockInSandbox } from "../demoLock";
import { openLiveWay, openSetupOn } from "../setupTab";
import { hasLimits, tiltToggle, type TiltToggle } from "../tilt";
import { tiltNow } from "../tiltStore";
import { TOXICITY_TAG } from "../toxicity";
import type { RulesView } from "../types";
import { toast, toastError } from "../toast";
import { PANEL_KINDS, addPanel, applyWorkspace, listWorkspaces, openLayoutsManager, resetWorkspace, saveWorkspaceAs, savedLayouts, workspaceCell, type PanelKind } from "../workspace";
import { openConnectAi } from "../connectAiStore";
import { openConnectBot } from "../connectBot";
import { CONNECT_SERVER, openConnectServer } from "../connectServer";
import { expandAnalytics } from "./AnalyticsView";
import { setKeepAwake } from "./KeepAwake";
import { useModeFacts } from "./ModeNotice";
import { requestBulk, requestReverse } from "./PositionActions";
import { openAgentScorecard } from "./Scorecard";
import { requestFlattenAccounts } from "../deskActions";
import { cancelAll, requestFlatten } from "./RiskControls";
import { trapTab, useKillPass } from "./header/killPass";
import { restoreFocus } from "./popFocus";
import { GroupHead, Icon, IconTile, Kbd, type IconName } from "./Rows";

/** A reason longer than this does not fit beside the row's name: it goes under it. */
const REASON_BESIDE = 34;

interface RowProps {
  entry: Entry;
  index: number;
  selected: boolean;
  /** the group's name when this row opens it */
  header: string | null;
  onRun: (entry: Entry) => void;
  onPointer: (index: number, event: ReactMouseEvent) => void;
}

/** The icons of the panels and of the parts of the desk, the ones their menus use. A command that only does something has none. */
const ICONS: Record<string, IconName> = {
  "mode:trading": "line",
  "mode:review": "bars",
  "mode:automation": "flow",
  "mode:bots": "feed",
  "mode:focus": "layout",
  "tab:radar": "radar",
  "tab:pairs": "pairs",
  "tab:smart": "plus",
  "tab:guard": "shield",
  "drawer:markets": "globe",
  "drawer:xray": "bars",
  "drawer:dossier": "account",
  "drawer:top": "star",
  "drawer:pulse": "news",
  "drawer:news": "news",
  "bottom:log": "docs",
  "bottom:orders": "list",
  "bottom:positions": "list",
  "bottom:analytics": "line",
  "bottom:desks": "account",
  "bottom:proposals": "wallet",
  "bottom:alerts": "bell",
  "bottom:rules": "flow",
  "bottom:news": "news",
  "bottom:scripts": "back",
  "scorecard:agents": "bars",
  basket: "copy",
  stress: "pulse",
  "setup:tab:account": "account",
  "setup:tab:risk": "shield",
  "setup:tab:hotkeys": "keyboard",
  "setup:tab:workspace": "layout",
  "setup:tab:feeds": "feed",
  "workspace:add:chart": "line",
  "workspace:add:dom": "book",
  "workspace:add:order": "plus",
  "workspace:add:positions": "list",
  "workspace:add:xray": "bars",
  "workspace:add:footprint": "grid",
  "workspace:add:derivs": "pulse",
  "workspace:add:pulse": "news",
  "workspace:add:rules": "flow",
  "workspace:add:script": "back",
  "workspace:add:radar": "radar",
  "workspace:add:pairs": "pairs",
  "workspace:add:guard": "shield",
  "workspace:add:analytics": "line",
  "workspace:add:markets": "globe",
};

/** One row of the list. It re-renders only when its own selection or content changes, so an arrow key costs two rows, not the list. */
const Row = memo(function Row({ entry, index, selected, header, onRun, onPointer }: RowProps) {
  const off = entry.disabled;
  const stacked = off !== undefined && off.length > REASON_BESIDE;
  return (
    <div>
      {header && <GroupHead className="!mt-3 !px-1">{header}</GroupHead>}
      <button
        type="button"
        role="option"
        id={`palette-option-${index}`}
        tabIndex={-1}
        aria-selected={selected}
        aria-disabled={off ? true : undefined}
        data-index={index}
        data-command={entry.id}
        data-public={entry.group === "Markets" ? "" : undefined}
        title={entry.title ?? (stacked ? off : entry.hint ? `${entry.label}: ${entry.hint}` : undefined)}
        // the pointer must not take the focus from the search field: the keys go on working after a click on a row that does nothing
        onMouseDown={(event) => event.preventDefault()}
        onMouseMove={(event) => onPointer(index, event)}
        onClick={() => onRun(entry)}
        className={cx("flex w-full min-w-0 items-center gap-2.5 rounded-ctl border px-2 py-1 text-left", selected ? "border-ink-600 bg-ink-750" : "border-transparent", off && "cursor-default")}
      >
        {ICONS[entry.id] && <IconTile icon={ICONS[entry.id]} off={off !== undefined} />}
        <span className={cx("flex min-w-0 flex-1", stacked ? "flex-col gap-0.5" : "items-baseline justify-between gap-3")}>
        <span className={cx("min-w-0 max-w-full flex-1 truncate text-read", entry.tone === "ask" ? "text-ask" : entry.group === "Markets" ? "num font-semibold text-fg" : "text-fg", off && "opacity-60")}>
          {entry.label}
        </span>
        {off ? (
          <span className={cx("num text-read text-amber", stacked ? "break-words pl-3 leading-snug" : "max-w-[55%] shrink-0 truncate")} title={stacked ? undefined : off} data-reason>
            {off}
          </span>
        ) : (
          (entry.keys || entry.hint) && (
            <span className="num min-w-0 max-w-[58%] shrink truncate text-read text-fg-faint" title={entry.hint ? entry.hint : undefined}>
              {entry.keys && (
                <span className={cx(entry.keysOff && "opacity-60")} title={entry.keysOff} data-keys>
                  {entry.keys}
                </span>
              )}
              {entry.keys && entry.hint && " · "}
              {entry.hint}
            </span>
          )
        )}
        </span>
      </button>
    </div>
  );
});

export function CommandPalette(props: {
  onClose: () => void;
  onSetup: () => void;
  onHotkeys: () => void;
  onQuit: () => void;
  /** the panel of the pop-out window this palette is open in; absent on the desk page */
  popout?: PopPanel;
  /** a pop-out's own market: the commands that act on "the market" act on it */
  coin?: string;
}) {
  const markets = useStore((s) => s.markets);
  const hello = useStore((s) => s.hello);
  const { facts: modeNow } = useModeFacts();
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const coin = props.coin || selected;
  const name = useStore((s) => (coin ? nameOf(coin, s.marketByCoin) : ""));
  const spot = useStore((s) => isSpot(s.marketByCoin.get(coin)));
  const hasPosition = useStore((s) => (s.state?.positions ?? []).some((p) => p.coin === coin && Number(p.szi) !== 0));
  // the order entry's market: the rows that open or send its form are on it, whatever the desk shows
  const ticket = useTicketCoin();
  const ticketName = useStore((s) => (ticket ? nameOf(ticket, s.marketByCoin) : ""));
  const ticketSpot = useStore((s) => isSpot(s.marketByCoin.get(ticket)));
  const openPositions = useStore((s) => (s.state?.positions ?? []).filter((p) => Number(p.szi) !== 0).length);
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const execHotkeys = useStore((s) => s.execHotkeys);
  const sound = useSoundEnabled();
  const shareOn = useShare().on;
  const chartLayout = chartLayoutPref.use();
  const chartMode = chartModePref.use();
  const deskInterval = candleIntervalPref.use();
  const windowInterval = popInterval.use();
  const domView = domViewPref.use();
  const bottomTab = useBottomTab();
  const bottomHeight = bottomHeightPref.use();
  // the saved layouts change the list of workspaces: the cell is read for the render it asks for
  const saved = savedLayouts.use();
  const workspaceNow = workspaceCell.use();
  const bindings = useBindings();
  const labs = useLabs();
  const pro = useProMetrics();
  const flowChoice = chartFlowPref.use();
  const recentText = recentCommandsPref.use();
  const analysis = useAnalysisChoice();
  const toxicityOn = useStore((s) => Boolean(s.makerForm.toxicity?.enabled));
  const adaptiveOn = useStore((s) => Boolean(s.twapForm.adaptive?.enabled));
  const rulesPaused = useStore((s) => (s.rules ? s.rules.paused : null));
  // PAUSE BOTS is listed while the BOTS chip is in the bar; read as text so the list is built again only when it changes
  const botsText = JSON.stringify(botsPalette(useBots()));
  const bots = useMemo(() => JSON.parse(botsText) as { paused: boolean; working: number } | null, [botsText]);
  const awake = useStore((s) => s.state?.keep_awake);
  // what "Toggle Tilt Guard" would do: read as text, so the list is built again when its words change (a lock counting down), not on every push
  const tiltText = useStore((s) => JSON.stringify(tiltToggle(s.state?.tilt, tiltNow())));
  const tiltChoice = useMemo(() => JSON.parse(tiltText) as TiltToggle, [tiltText]);
  // the chart's choices as saved, and whether the chart the commands go to is on Auto: read when the palette opens and when a choice changes
  usePrefSection("chart");
  const chartPrefsNow = chartPrefs();
  const chartAuto = activeNav()?.snapshot().auto ?? null;
  const quickWay = quickClosePref.use();
  const syncChoice = chartSyncPref.use();
  const chartsShown = useChartsOnScreen();
  // the mode as the page says it, read when a command runs (it must not rebuild the actions, and so the market rows, at every push)
  const modeRef = useRef({ hello, facts: modeNow });
  modeRef.current = { hello, facts: modeNow };
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  // v1.3: a market order chosen while the execution hotkeys are off waits here for Enter, with what it would send
  const [confirming, setConfirming] = useState<{ entry: Entry; coin: string; /** the desk it was asked on */ desk: string | null; estimate: MarketEstimate | null; error: string } | null>(null);
  const desk = useDesk();
  const focusOn = deskFocus.use();
  const density = useDensity();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closing = useRef(props.onClose);
  closing.current = props.onClose;
  // a confirmation on screen: Esc takes it away and leaves the palette open
  const asking = useRef(false);
  asking.current = confirming !== null;
  // what had the keyboard before the palette: read before the field takes it (layout effects run in the order they are written)
  const before = useRef<Element | null>(null);
  // the selection moved by a key is scrolled into view; one moved by the pointer is already in view
  const byKey = useRef(false);
  const pointer = useRef({ x: -1, y: -1 });
  const popout = props.popout ?? null;

  // before the first paint: the first key typed after Ctrl+K goes into the field
  useLayoutEffect(() => {
    before.current = document.activeElement;
    input.current?.focus();
  }, []);
  useKillPass(veil);
  // the keyboard stays here: Esc closes wherever the focus is (it went to the page behind when a key left the field), Tab never leaves
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (asking.current) {
          setConfirming(null);
          input.current?.focus();
        } else closing.current();
      } else trapTab(event, panel.current, true);
    };
    const release = holdKeys(onKey);
    return () => {
      release();
      // back to where it was; from nowhere (the palette key pressed with the focus on the page) to the Search button of the bar, never to a kill switch the focus was last on
      restoreFocus(before.current, () => document.querySelector<HTMLElement>('header [aria-label="Search"]'));
    };
  }, []);

  const actions = useMemo<PaletteActions>(
    () => ({
      tab: openMainTab,
      bottom: openBottomTab,
      automation: openAutomation,
      review: openReview,
      expandAnalytics: () => {
        if (currentDesk().shell !== "modes") openBottomTab("analytics");
        expandAnalytics();
      },
      bottomHeight: (height) => bottomHeightPref.set(height),
      charts: (layout) => {
        chartModePref.set("candles");
        chartLayoutPref.set(layout);
      },
      interval: (interval) => {
        if (popout) popInterval.set(interval);
        else {
          chartModePref.set("candles");
          candleIntervalPref.set(interval);
        }
      },
      domView: (view) => domViewPref.set(view),
      xray: (view) => {
        xrayViewPref.set(view);
        domViewPref.set("xray");
      },
      flowStudy: (id) => toggleStudy(id),
      flowGuard: (guard, on) => {
        const snapshot = getSnapshot();
        if (guard === "toxicity") setMakerForm({ toxicity: { ...snapshot.makerForm.toxicity, enabled: on } });
        else setTwapForm({ adaptive: { ...snapshot.twapForm.adaptive, enabled: on } });
        toast(guard === "toxicity" ? `Toxicity Guard ${on ? "on" : "off"} in the Smart Maker form${on ? ` (${TOXICITY_TAG}): the A/B run did not show a clear edge` : ""}` : `Adaptive Slice ${on ? "on" : "off"} in the Passive TWAP form`, "ok");
      },
      order: (form, isBuy) => openMaker(ticket || coin, isBuy, form),
      reverse: () => requestReverse(coin, reverseNeedsConfirm(oneClick)),
      bulk: requestBulk,
      cancelAll,
      cancelMarket: () => cancelMarketOrders(coin),
      flatten: requestFlatten,
      flattenAccounts: requestFlattenAccounts,
      setup: props.onSetup,
      hotkeys: props.onHotkeys,
      quit: props.onQuit,
      sound: setSoundEnabled,
      share: toggleShare,
      labs: (on) => {
        setLabs(on);
        toast(on ? "Labs modules are on: KERF Script, News-to-Trade, Pairs / Spread and the Edge Radar are back" : "Labs modules are off: the desk is the execution core only", "info", "Experimental / Labs modules");
      },
      pro: (on) => {
        setPro(on);
        toast(on ? "Pro metrics are on: OBI, VPIN and the reference quotes show" : "Pro metrics are off: OBI, VPIN and the reference quotes are hidden", "info", "Pro metrics");
      },
      testAudio: () => (testAudio() ? toast("Test audio: fill · retreat · signal · alarm", "ok") : toast("No audio output in this browser: check the sound device and the tab's permission to play sound", "warn")),
      drill: runReconnectDrill,
      diagnostics: copyDiagnostics,
      reportBug,
      earns: openEarns,
      layoutsMenu: () => runAction("layouts_menu"),
      popOut,
      switchAccount,
      selectMarket: (target) => post("/api/select", { coin: target }),
      rulesPause: async (paused) => {
        setRules(await post<RulesView>("/api/rules/pause", { paused }));
        toast(paused ? "All rules paused" : "Rules resumed", "ok");
      },
      botsPause: async (paused) => {
        await setBotsPaused(paused);
        toast(paused ? "Bots paused: their orders are pulled, new intents are refused" : "Bots resumed", "ok");
      },
      mcp: () => {
        openSetupOn("mcp");
        props.onSetup();
      },
      connectAi: openConnectAi,
      connectBot: openConnectBot,
      connectServer: CONNECT_SERVER ? openConnectServer : undefined,
      agentScorecard: openAgentScorecard,
      setupOn: (tab, control) => {
        openSetupOn(tab, control);
        props.onSetup();
      },
      keepAwake: (on, display) => setKeepAwake(on, display),
      chart: (command) => void chartCommand("active", command),
      chartTips: () => showChartTips(),
      goLive: () => {
        // the browser sandbox cannot go LIVE: the lockdown modal says so
        if (!blockInSandbox("live")) requestGoLive();
      },
      // the door the top bar's LIVE goes through: the last step of the Connect wallet wizard when the mainnet lock is all that is left, the wizard from its start
      // while the wallet or the trading agent is missing, Setup on the step that needs something otherwise; the two ticks and the word LIVE stay in that last step
      unlockLive: () => {
        if (blockInSandbox("live")) return;
        const { hello: now, facts } = modeRef.current;
        const way = now ? liveDoor(factsOf(now, { mode: facts?.mode, blockers: facts?.blockers })) : "setup";
        if (way === "switch") requestGoLive();
        else if (way === "wizard") openConnectWizard();
        else if (way === "unlock") openConnectWizard("live");
        else {
          openLiveWay(way);
          props.onSetup();
        }
      },
      // the core says the words of a refusal (engines running on a LIVE desk): the row's toast shows them as they are
      lockToPaper: async () => {
        // testnet has no lock: the way back is the plain switch (a lock call there leaves a LIVE desk LIVE)
        if (modeRef.current.hello?.network === "testnet") {
          await postSession({ exec_mode: "paper" });
          toast("Paper: simulated fills, nothing is sent to the exchange", "ok");
          return;
        }
        const answer = await post<{ mode?: string; allow_mainnet_live?: boolean }>("/api/live/lock", {});
        toast(answer.mode === "live" ? "Still Live" : "Back in Paper: simulated fills, and mainnet Live is locked again. Unlock it in Setup, Account & Mode", "ok");
      },
      // the limits stay as they are: only the mode changes (a Hard guard is never offered here, see tiltToggle)
      tiltMode: async (mode) => {
        const tilt = getSnapshot().state?.tilt;
        if (!tilt) throw new Error("waiting for the desk: an older engine has no Tilt Guard");
        await post("/api/tilt/config", { ...tilt.config, mode });
        if (mode === "off") toast("Tilt Guard off", "ok");
        else if (hasLimits(tilt.config)) toast("Tilt Guard on (soft): it warns, and refuses nothing. Hard is turned on in Setup", "ok");
        else toast("Tilt Guard on (soft), but no limit is switched on: it checks nothing yet. Set the limits in Setup, Risk & Execution", "warn");
      },
      // a key's row sends what the key sends, under the key's rules; a pop-out window acts on its own market
      action: runAction,
      flowView: (view) => chartFlowPref.set(formatFlow({ ...parseFlow(chartFlowPref.get()), [view]: !parseFlow(chartFlowPref.get())[view] })),
      applyWorkspace: (workspace) => Promise.resolve(applyWorkspace(workspace)),
      saveWorkspaceAs,
      openLayoutsManager,
      addPanel: (kind) => void addPanel(kind as PanelKind),
      resetWorkspace,
      deskLayout: applyDeskLayout,
      classicDesk: enterClassicDesk,
      density: setDeskDensity,
    }),
    [coin, ticket, oneClick, popout, props.onSetup, props.onHotkeys, props.onQuit],
  );

  const commands = useMemo(
    () => {
      // a desk that says LIVE (or that an answer just said is LIVE) is offered no Go LIVE
      const live = modeNow?.mode === "live";
      const goLive = live ? null : goLiveOf(hello);
      const state: PaletteState = {
        popout,
        sandbox: hello?.sandbox === true,
        coin,
        name,
        spot,
        ticket: ticket && ticket !== coin ? { coin: ticket, name: ticketName, spot: ticketSpot } : undefined,
        hasPosition,
        openPositions,
        oneClick,
        execHotkeys,
        sound,
        share: shareOn,
        chartLayout,
        chartMode,
        interval: popout ? windowInterval : deskInterval,
        domView,
        bottomTab,
        bottomHeight,
        accounts: hello?.accounts ?? [],
        account: hello?.account ?? null,
        flow: { absorption: analysis.absorption, oiProfile: analysis.oiProfile, whaleVwap: analysis.whaleVwap, toxicity: toxicityOn, adaptive: adaptiveOn },
        studies: analysis,
        flowViews: parseFlow(flowChoice),
        rulesPaused,
        bots,
        awake,
        bindings,
        // the Experimental / Labs switch: its modules' tabs, panels, layouts and commands are not offered while it is off
        labs,
        pro,
        workspaces: listWorkspaces().filter((workspace) => labs || workspace.kind !== "preset" || !isLabsPreset(workspace.name.toLowerCase())),
        panels: panelKindsFor(PANEL_KINDS, labs).map((kind) => ({ kind, title: panelName(kind, labs, desk.shell === "modes") })),
        chart: { auto: chartAuto, lock: chartPrefsNow.lock, crosshair: chartPrefsNow.crosshair, magnet: chartPrefsNow.magnet },
        quickWay,
        sync: { on: syncChoice === "on", charts: chartsShown },
        goLive: goLive && { ...goLive, mainnetLocked: goLive.network === "mainnet" && hello?.allow_mainnet_live === false, unlock: unlockWay(hello ? liveDoor(factsOf(hello, { mode: modeNow?.mode, blockers: modeNow?.blockers })) : null) },
        mode: modeNow ? { live, mainnetOpen: hello?.network === "mainnet" && hello.allow_mainnet_live === true, testnet: hello?.network === "testnet" } : null,
        tilt: tiltChoice,
        desk: popout ? undefined : { shell: desk.shell, mode: desk.mode, focus: focusOn, layout: workspaceNow.dirty ? null : deskLayoutOfName(workspaceNow.name), density },
      };
      return buildCommands(state, actions);
    },
    [desk, focusOn, density, workspaceNow, popout, hello, modeNow, coin, name, spot, ticket, ticketName, ticketSpot, hasPosition, openPositions, oneClick, execHotkeys, sound, shareOn, chartLayout, chartMode, windowInterval, deskInterval, domView, bottomTab, bottomHeight, saved.items, actions, labs, pro, analysis, flowChoice, bindings, toxicityOn, adaptiveOn, rulesPaused, bots, awake, tiltChoice, chartAuto, chartPrefsNow.lock, chartPrefsNow.crosshair, chartPrefsNow.magnet, quickWay, syncChoice, chartsShown],
  );
  const marketRows = useMemo(() => marketEntries(markets, actions.selectMarket), [markets, actions]);
  const recent = useMemo(() => parseRecent(recentText), [recentText]);
  const results = useMemo(() => arrange([...commands, ...marketRows], query, recent), [commands, marketRows, query, recent]);
  // the rows of the list with the group each one opens, once per list
  const rows = useMemo(() => {
    let last = "";
    return results.map((entry) => {
      const header = entry.group !== last ? entry.group : null;
      last = entry.group;
      return { entry, header };
    });
  }, [results]);

  // the selection is a place in the list as it is now: a list that got shorter never leaves it past the end
  const at = results.length === 0 ? 0 : Math.min(index, results.length - 1);

  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    const box = list.current;
    if (!box) return;
    // the first row shows its group's name above it, the last one the end of the list
    if (at === 0) box.scrollTop = 0;
    else box.querySelector(`[data-index="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const onDesk = useDeskShown();
  // the desk, or the market, of the figures on screen is not the order entry's any more: back to the list, whose rows name the new one, and nothing goes
  const movedOn = () => {
    const now = ticketCoin() || coin;
    if (confirming) toast(`${confirming.entry.label}: ${deskMoved(confirming.desk, deskNow()) ?? `not sent, the order entry is on ${nameOf(now, getSnapshot().marketByCoin)} now`}`, "warn");
    setConfirming(null);
  };
  useEffect(() => {
    if (confirming && (confirming.coin !== (ticket || coin) || deskMoved(confirming.desk, deskNow()) !== null)) movedOn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket, coin, onDesk]);

  const runRef = useRef<(entry: Entry | undefined) => Promise<void>>(async () => {});
  runRef.current = async (entry) => {
    if (!entry) return;
    // a command that cannot run now says why in its row, and once more, as a toast, to the key or the click that chose it, so that
    // Enter is never silent (an identical toast is not repeated): nothing runs, and the palette stays open for another choice
    if (entry.disabled) {
      toast(`${entry.label}: ${entry.disabled}`, "warn");
      return;
    }
    // a row that asks first: what it would send is shown, and Enter on that sends it
    if (entry.confirm && confirming?.entry.id !== entry.id) {
      const asked = { entry, coin: ticket || coin, desk: deskShown(), estimate: null, error: "" };
      setConfirming(asked);
      const told = (answer: { estimate: MarketEstimate | null; error: string }) => setConfirming((now) => (now?.entry.id === entry.id && now.coin === asked.coin ? { ...asked, ...answer } : now));
      marketEstimate(asked.coin, entry.confirm.isBuy).then(
        (estimate) => told({ estimate, error: "" }),
        (error: unknown) => told({ estimate: null, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    // nothing goes before the figures are on screen, and nothing on another market than theirs
    if (entry.confirm && !confirming?.estimate) return;
    if (entry.confirm && confirming && (confirming.coin !== (ticketCoin() || coin) || deskMoved(confirming.desk, deskNow()) !== null)) return movedOn();
    // what goes is what was shown: the size and the form as they were then
    const shown = confirming?.estimate?.order;
    props.onClose();
    if (!entry.id.startsWith("market:")) recentCommandsPref.set(JSON.stringify(pushRecent(recent, entry.id)));
    try {
      await entry.run(shown);
    } catch (e) {
      toastError(`${entry.label}: not done`, e);
    }
  };
  const onRun = useCallback((entry: Entry) => void runRef.current(entry), []);
  const onPointer = useCallback((row: number, event: ReactMouseEvent) => {
    // only a real move selects: the list moves under a resting pointer when a key scrolls it, and that is no choice of the pointer's
    if (event.clientX === pointer.current.x && event.clientY === pointer.current.y) return;
    pointer.current = { x: event.clientX, y: event.clientY };
    setIndex(row);
  }, []);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    // Enter held down chooses once: the step that shows what a row would send is not passed by the same press
    if (event.key === "Enter" && event.repeat) return event.preventDefault();
    if (confirming) {
      // Enter sends what is shown, Esc goes back to the list; nothing else is a choice here
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setConfirming(null);
      } else if (event.key === "Enter") {
        event.preventDefault();
        void runRef.current(confirming.entry);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      props.onClose();
      return;
    }
    // Ctrl, Alt and Cmd belong to the page's keys (Ctrl+K closes the palette); Shift only shifts a letter
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const count = results.length;
    const move = (to: number) => {
      event.preventDefault();
      byKey.current = true;
      setIndex(count === 0 ? 0 : to);
    };
    // a page of rows: what the list shows, less one for the row the eye stays on
    const box = list.current;
    const height = box?.querySelector<HTMLElement>("[data-index]")?.offsetHeight || 28;
    const page = Math.max(1, Math.floor((box?.clientHeight ?? 280) / height) - 1);
    if (event.key === "ArrowDown") move((at + 1) % Math.max(1, count));
    else if (event.key === "ArrowUp") move((at - 1 + Math.max(1, count)) % Math.max(1, count));
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else if (event.key === "PageDown") move(Math.min(count - 1, at + page));
    else if (event.key === "PageUp") move(Math.max(0, at - page));
    else if (event.key === "Enter") {
      event.preventDefault();
      void runRef.current(results[at]);
    }
  };

  return (
    <div ref={veil} data-overlay className="fixed inset-0 z-[60] flex items-start veil justify-center pt-[12vh]" onMouseDown={(event) => event.detail < 2 && props.onClose()}>
      <div ref={panel} className="pop-in w-[600px] max-w-[calc(100vw-32px)] overflow-hidden rounded-card border border-line-strong bg-panel shadow-[0_24px_64px_rgba(var(--k-shadow),0.65)]" role="dialog" aria-label="Search markets and commands" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        {/* the search row wears the focus: the accent border of a field */}
        <div className="p-2.5 pb-1.5">
        <div className="field-box flex items-center gap-2 px-3">
          <Icon name="search" size={14} className="text-fg-faint" />
          <input
            ref={input}
            className="h-9 w-full bg-transparent text-value text-fg outline-none placeholder:text-fg-faint"
            placeholder={`Search ${markets.length} markets or type a command`}
            value={query}
            readOnly={confirming !== null}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={results.length > 0 ? `palette-option-${at}` : undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              // a new search starts at its best row, at the top of the list
              setQuery(e.target.value);
              setIndex(0);
              if (list.current) list.current.scrollTop = 0;
            }}
          />
          <Kbd>Esc</Kbd>
        </div>
        </div>
        {confirming && (
          <div className="px-4 py-3" data-palette-confirm={confirming.entry.id} role="alertdialog" aria-label={`Confirm: ${confirming.entry.label}`}>
            <div className="flex items-baseline justify-between gap-3">
              <span className={cx("text-title font-semibold", confirming.entry.confirm?.isBuy ? "text-bid" : "text-ask")}>{confirming.entry.label}</span>
              <span className="text-read text-fg-dim">Execution hotkeys are off: this order waits for Enter</span>
            </div>
            {confirming.error ? (
              <div className="mt-2 text-read text-amber" data-palette-confirm-error>
                Not sent: {confirming.error}
              </div>
            ) : confirming.estimate ? (
              <dl className="mt-2 grid grid-cols-[84px_1fr] gap-x-3 gap-y-1 text-read" data-palette-confirm-rows>
                {marketConfirmRows(confirming.estimate).map(([label, value]) => (
                  <Fragment key={label}>
                    <dt className="text-fg-dim">{label}</dt>
                    <dd className="num text-fg" data-confirm-row={label}>
                      {value}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            ) : (
              <div className="mt-2 text-read text-fg-dim">Working out the size and the cost…</div>
            )}
            <div className="mt-3 flex items-center justify-end gap-2">
              <button type="button" className="btn btn-sm" data-palette-confirm-back onClick={() => setConfirming(null)}>
                Back (Esc)
              </button>
              <button type="button" className={cx("btn btn-sm", confirming.entry.confirm?.isBuy ? "btn-buy" : "btn-side-sell")} data-palette-confirm-send disabled={!confirming.estimate} onClick={() => void runRef.current(confirming.entry)}>
                Send (Enter)
              </button>
            </div>
          </div>
        )}
        <div ref={list} id="palette-list" className={cx("max-h-[56vh] overflow-y-auto overflow-x-hidden px-2.5 pb-2", confirming && "hidden")} role="listbox" aria-label="Commands and markets">
          {results.length === 0 && (
            <div className="px-4 py-6 text-center">
              <div className="text-value font-semibold text-fg">Nothing matches "{query}"</div>
              <div className="mt-1 text-read text-fg-dim">Try a market name or a word of a command.</div>
            </div>
          )}
          {rows.map(({ entry, header }, i) => (
            <Row key={`${entry.group}:${entry.id}`} entry={entry} index={i} selected={i === at} header={header} onRun={onRun} onPointer={onPointer} />
          ))}
        </div>
        <div className="flex items-center gap-3 border-t border-line bg-ink-800/60 px-3 py-1.5 text-read text-fg-faint">
          <span>↑↓ navigate</span>
          <span>Enter select</span>
          <span>Esc close</span>
          <span className="ml-auto" data-palette-key>{keyOf(bindings, "palette")}</span>
        </div>
      </div>
    </div>
  );
}
