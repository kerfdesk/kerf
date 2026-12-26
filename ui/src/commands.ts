// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The command palette's catalog: every feature of the desk as one row with its category, its hotkey
// when it has one, and the reason when it cannot run now. What a command does is handed in
// (`PaletteActions`), so the list, the ranking and the remembered commands are tested on their own
// (tests/commands.test.mjs). No DOM and no React in here.

import { stopWord } from "./stopWord.ts";
import { STUDY_MENU, type StudyMenuId } from "./analysis.ts";
import { BULK_CHOICES, type BulkChoice } from "./bulk.ts";
import { NOT_ON_SPOT } from "./carry.ts";
import { INTERVALS } from "./chart.ts";
import type { NavCommand } from "./chartNav.ts";
import { FLOW_VIEWS, type FlowViewId } from "./flow.ts";
import { fmtCompact, fmtTickPx, shortAddr, symbolOf } from "./format.ts";
import { FUZZY_MIN, TICKER_TYPO_SCORE, TRANSPOSED_SCORE, subsequenceScore, transposedFit, wordsOf } from "./fuzzy.ts";
import { actionById, defaultBindings, keyOf, type Bindings } from "./hotkeyCatalog.ts";
import { CLOSE_KEYS } from "./hotkeyOrders.ts";
import { otherMarket } from "./hotkeys.ts";
import type { ShownOrder } from "./leanTicket.ts";
import { awakeCommands } from "./keepAwake.ts";
import type { BottomHeight, BottomTabId, ChartLayout, ChartMode, DomView, MainTab } from "./layouts.ts";
import { POP_TITLES, SANDBOX_POP_TITLE, type PopPanel, type PopRequest } from "./popout.ts";
import { percentOf, QUICK_FRACTIONS, quickCloseProblem, type QuickWay } from "./quickClose.ts";
import { SETUP_TABS, setupControlsFor, tabLabel, type SetupTabId } from "./setupSearch.ts";
import { LABS_NAME, scriptsTabHint, scriptsTabLabel } from "./labs.ts";
import type { TiltToggle } from "./tilt.ts";
import { TOXICITY_HINT, TOXICITY_TAG } from "./toxicity.ts";
import type { CandleInterval, KeepAwake, Market, SavedAccount } from "./types";

export type CommandGroup = "Recent" | "Navigate" | "Charts" | "Orders" | "Positions" | "Risk" | "Layouts" | "Pop-out" | "Desk" | "Setup" | "Accounts" | "Markets";

/** The order the groups are listed in. */
export const GROUP_ORDER: readonly CommandGroup[] = ["Recent", "Navigate", "Charts", "Orders", "Positions", "Risk", "Layouts", "Pop-out", "Desk", "Setup", "Accounts", "Markets"];

export interface Entry {
  id: string;
  group: CommandGroup;
  label: string;
  /** what it does, in a few words */
  hint?: string;
  /** its hotkey, as the bindings in force print it */
  keys?: string;
  /** why the hotkey does nothing now (execution hotkeys are off) */
  keysOff?: string;
  /** the action of the hotkey catalogue the row stands for (src/hotkeyCatalog.ts) */
  action?: string;
  /** extra words the search matches */
  keywords?: string;
  /**
   * What a search puts this row first for, ahead of the rows that merely fit: words or phrases separated by commas. A word leads
   * from three letters ("unlock", "unl"); a phrase only once its first word is whole and the next has begun ("close a"), so
   * "close" alone still finds the closes. A row that cannot run now never leads.
   */
  lead?: string;
  /** The row sends an order, at once or after a question: a search finds it by its own words only, never by letters that happen to be in it. */
  sends?: true;
  /** its longer explanation, as the row's tooltip */
  title?: string;
  tone?: "ask";
  /** why it cannot run now: the row stays listed with the reason in place of its hint */
  disabled?: string;
  /**
   * Not in the list that nothing typed shows. `true`: a search finds it like any row. `"key"`: a search finds it only by its
   * key (a row that is there so that a key has a row, for an account or a workspace that is not saved): it would only be noise
   * among the rows of the accounts and the workspaces that are.
   */
  quiet?: boolean | "key";
  /**
   * v1.3: the palette asks before it runs this row. A market order chosen while the execution hotkeys are OFF is shown first as what
   * it would send (side, size, how, what it costs) and goes only after Enter; with the hotkeys ON the row sends at once, as the key does.
   */
  confirm?: { kind: "market"; isBuy: boolean };
  /** `shown`: a row that asked first sends the order as it was shown */
  run: (shown?: ShownOrder) => void | Promise<unknown>;
}

/** What the palette needs to know of the desk. */
export interface PaletteState {
  /** the panel of the pop-out window the palette is open in; null on the desk page */
  popout: PopPanel | null;
  sandbox: boolean;
  /** the market the commands act on: the selected one ("" for none), by its name, perp or spot */
  coin: string;
  name: string;
  spot: boolean;
  /** the market of the order entry, where its chip has taken it off the desk's (left out: the same): what opens or sends its form is on it */
  ticket?: { coin: string; name: string; spot: boolean };
  /** a position on that market */
  hasPosition: boolean;
  openPositions: number;
  oneClick: boolean;
  execHotkeys: boolean;
  sound: boolean;
  chartLayout: ChartLayout;
  chartMode: ChartMode;
  /** the timeframe of the main chart */
  interval: CandleInterval;
  domView: DomView;
  bottomTab: BottomTabId;
  bottomHeight: BottomHeight;
  accounts: SavedAccount[];
  /** the Multi-Account Desk shows (absent: when two accounts are saved) */
  multiAccount?: boolean;
  /** the active account's address */
  account: string | null;
  /** the order flow switches: the chart studies and the two guards of the order forms, which are on */
  flow: FlowToggles;
  /** every study of the Studies menu, on or off (absent: only the three of `flow`) */
  studies?: Partial<Record<StudyMenuId, boolean>>;
  /** the order flow views of the chart (CVD, Footprint, VPVR, Heatmap), on or off */
  flowViews?: Partial<Record<FlowViewId, boolean>>;
  /** v1.3: which desk is on screen and its mode (absent: the rows of the modes, the focus mode and the sliding panels are not offered) */
  desk?: { shell: "modes" | "classic"; mode: string; focus: boolean; layout: string | null; density: "comfortable" | "compact" | "large" };
  /** whether the rules are paused; null before the desk has said */
  rulesPaused: boolean | null;
  /** the bots of the local automation API: PAUSE BOTS is listed while they are in the bar (absent: not listed) */
  bots?: { paused: boolean; working: number } | null;
  /** Keep Awake, as the desk last said (absent from an older desk) */
  awake: KeepAwake | undefined;
  /** the chart's own choices, as saved (absent: the defaults) */
  chart?: { auto: boolean | null; lock: boolean; crosshair: boolean; magnet: boolean };
  /**
   * The desk can go LIVE from here: it is in PAPER, and `ready` says an account and a usable agent key are in place (`live_ready` of
   * `hello`). `mainnetLocked`: this is mainnet and its lock is still closed (`allow_mainnet_live` is false): the way in is Setup, and
   * `unlock` says where: the unlock dialog of the Go Live step (the lock is all that is left), the Connect wallet wizard (the wallet or the
   * trading agent is missing), or Setup on the step that needs something else first.
   */
  goLive?: { ready: boolean; why: string | null; network: string; mainnetLocked?: boolean; unlock?: "dialog" | "setup" | "wizard" } | null;
  /** the mode the desk is in: LIVE now, whether the mainnet lock is open, and whether this is testnet, which has none (absent: not said yet) */
  mode?: { live: boolean; mainnetOpen: boolean; testnet?: boolean } | null;
  /** what "Toggle Tilt Guard" does now (src/tilt.ts, `tiltToggle`); absent: the row is not listed */
  tilt?: TiltToggle | null;
  /** the hotkey bindings in force (absent: the defaults) */
  bindings?: Bindings;
  /** how the quick 25% and 50% closes go: a Chase Exit or at market (absent: a Chase Exit) */
  quickWay?: QuickWay;
  /** Crosshair Sync: whether it is on, and how many charts are on screen (absent: not listed) */
  sync?: { on: boolean; charts: number };
  /** share mode (src/shareMode.ts): whether it is on (absent: off; the row is always listed, as every action of the hotkey catalogue has one) */
  share?: boolean;
  /** the workspaces one can choose, built-in and saved, as the workspace module lists them (absent: none) */
  workspaces?: { name: string; kind: "preset" | "saved" }[];
  /** the panels one can add to the workspace (absent: none) */
  panels?: { kind: string; title: string }[];
  /**
   * The Experimental / Labs switch (src/labs.ts): off, the commands of KERF Script, News-to-Trade, Pairs / Spread and the Edge Radar are not
   * listed, and the SCRIPTS tab's command is the L2 Replay Lab's. Absent: on (a test of the whole catalogue); the page always says.
   */
  labs?: boolean;
  /** the Pro switch (src/pro.ts): whether the advanced microstructure readouts show (absent: on, as a desk that was used before has it) */
  pro?: boolean;
}

export type FlowToggles = Record<"absorption" | "oiProfile" | "whaleVwap" | "toxicity" | "adaptive", boolean>;
/** The chart studies of the order flow the palette had first (the Studies menu has more: `StudyMenuId`). */
export type FlowStudy = "absorption" | "oiProfile" | "whaleVwap";

export type OrderForm = "maker" | "ladder" | "twap" | "iceberg" | "entry";

/** What a command does. The palette closes before one runs; a rejection becomes a toast. */
export interface PaletteActions {
  tab(tab: MainTab): void;
  bottom(tab: BottomTabId): void;
  expandAnalytics(): void;
  bottomHeight(height: BottomHeight): void;
  charts(layout: ChartLayout): void;
  interval(interval: CandleInterval): void;
  domView(view: DomView): void;
  /** the order book card shows X-Ray, on its tape of orders or on its wallets */
  xray(view: "tape" | "wallets" | "top"): void;
  /** switches a study of the Studies menu on or off, on every chart */
  flowStudy(study: StudyMenuId): void;
  /** switches an order flow view of the chart (CVD, Footprint, VPVR, Heatmap) on or off */
  flowView(view: FlowViewId): void;
  /** switches the Smart Maker form's Toxicity Guard, or the Passive TWAP form's Adaptive Slice, on or off (both are off by default) */
  flowGuard(guard: "toxicity" | "adaptive", on: boolean): void;
  order(form: OrderForm, isBuy: boolean): void;
  reverse(): void;
  bulk(choice: BulkChoice): void;
  cancelAll(): Promise<unknown>;
  cancelMarket(): Promise<unknown>;
  flatten(): void;
  /** FLATTEN ALL ACCOUNTS: opens the DESKS tab, which asks first (absent: the command is not listed) */
  flattenAccounts?(): void;
  setup(): void;
  hotkeys(): void;
  quit(): void;
  sound(on: boolean): void;
  testAudio(): void;
  drill(): Promise<unknown>;
  diagnostics(): Promise<unknown>;
  /** opens the bug form of the repository in the system browser, with the version and the mode filled in */
  reportBug(): void;
  /** v1.3.1: a page of Automation by its name, or by one it had before (absent: the rows are not listed) */
  automation?(page: string): void;
  /** v1.3.1: a page of Review by its name (absent: the row is not listed) */
  review?(page: string): void;
  /** opens "How KERF earns" */
  earns?(): void;
  layoutsMenu(): void;
  popOut(request: PopRequest): void;
  switchAccount(account: SavedAccount): Promise<unknown>;
  selectMarket(coin: string): Promise<unknown>;
  /** Pause all rules / RESUME */
  rulesPause(paused: boolean): Promise<unknown>;
  /** PAUSE BOTS / RESUME BOTS: the tasks of the local automation API */
  botsPause(paused: boolean): Promise<unknown>;
  /** Setup, on its MCP section */
  mcp(): void;
  /** the Connect your AI panel: switch, copy, test (absent: the command is not listed) */
  connectAi?(): void;
  /** the Connect a bot dialog: name, Create, copy the line (absent: the command is not listed) */
  connectBot?(): void;
  /** the Connect to my server dialog: the address, Connect, and the KERF installed there opens (absent: the command is not listed) */
  connectServer?(): void;
  /** the Execution Scorecard's Agents view: what each AI agent's proposals did (absent: the command is not listed) */
  agentScorecard?(): void;
  /** Setup on a tab, scrolled to a control of it when one is named */
  setupOn(tab: SetupTabId, control?: string): void;
  /** the Experimental / Labs switch (absent: its row is not listed) */
  labs?(on: boolean): void;
  /** turns the Pro metrics on or off (absent: the row is not listed) */
  pro?(on: boolean): void;
  /** share mode on or off (absent: its row is not listed) */
  share?(): void;
  /** Keep Awake on or off; `display` keeps the screen on too */
  keepAwake(on: boolean, display?: boolean): Promise<unknown>;
  /** a command of the chart under the pointer (or the one the pointer was on last) */
  chart(command: NavCommand): void;
  /** brings the card of the four gestures back once */
  chartTips(): void;
  /** asks, in the page, whether to go LIVE (no restart) */
  goLive(): void;
  /** goes through the door the top bar's LIVE goes through: the unlock dialog of the Go Live step, the Connect wallet wizard, or Setup on the step that needs something first; it never unlocks by itself */
  unlockLive(): void;
  /** back to PAPER, with the mainnet lock closed (`POST /api/live/lock`); on testnet, which has no lock, the plain switch to PAPER */
  lockToPaper(): Promise<unknown>;
  /** the Tilt Guard's mode, with its limits as they are (`POST /api/tilt/config`) */
  tiltMode(mode: "off" | "soft"): Promise<unknown>;
  /** an action of the hotkey catalogue, run as its key would run it (the same rules: a stale market, a missing position or size blocks it with the reason) */
  action(id: string, shown?: ShownOrder): void | Promise<unknown>;
  /** v1.3: a layout of TRADING that comes with the desk, the classic desk of v1.2.3, the density */
  deskLayout?(id: "standard" | "clean" | "scalper" | "orderflow"): void;
  classicDesk?(): void;
  density?(density: "comfortable" | "compact"): void;
  /** puts the screen as the built-in or saved workspace `name` says */
  applyWorkspace(name: string): Promise<unknown> | void;
  /** the Save As dialog for the screen as it is */
  saveWorkspaceAs(): void;
  /** the layouts manager: rename, duplicate, delete, export and import */
  openLayoutsManager(): void;
  /** shows a panel of this kind, opening it if need be */
  addPanel(kind: string): void;
  /** the two-step factory reset of the workspace: asks first */
  resetWorkspace(): void;
}

const NO_MARKET = "no market selected";
const EXEC_OFF = "execution hotkeys are off: switch them on in Setup";

const CHART_LAYOUT_LABELS: Record<ChartLayout, string> = { "1": "Show one chart", "2": "Show two charts", "4": "Show four charts" };

/** What a study of the Studies menu is called in the palette when it is on and when it is off; the three the palette had first keep their words. */
const STUDY_WORDS: Partial<Record<StudyMenuId, { on: string; off: string; hint: string; keywords: string }>> = {
  absorption: { on: "Show absorption markers on the chart", off: "Hide absorption markers on the chart", hint: "where a level took the flow and held", keywords: "absorption absorbed support resistance iceberg touch flow" },
  oiProfile: { on: "Show the OI profile (net longs/shorts)", off: "Hide the OI profile", hint: "open interest added or taken, by price", keywords: "oi open interest profile net longs shorts new closing recording" },
  whaleVwap: { on: "Show Whale VWAP", off: "Hide Whale VWAP", hint: "VWAP of the large prints, recorded", keywords: "whale vwap large prints size recorded average" },
};

/** Whether the Multi-Account Desk exists on this page: two saved accounts or more (see src/multiDesk.ts). */
export const multiAccount = (state: Pick<PaletteState, "accounts" | "multiAccount">): boolean => state.multiAccount ?? state.accounts.length >= 2;

/** The commands of the desk, in the order they are listed within a group. */
export function buildCommands(state: PaletteState, act: PaletteActions): Entry[] {
  const entries: Entry[] = [];
  const add = (entry: Entry) => entries.push(entry);
  const desk = state.popout === null;
  const on = state.coin !== "";
  const whyNoMarket = on ? undefined : NO_MARKET;
  const bindings = state.bindings ?? defaultBindings();
  /** the row of an action of the catalogue: its id and the key it has now (the key of an execution action is dimmed while the switch is off) */
  const keyed = (id: string): Pick<Entry, "action" | "keys" | "keysOff"> => {
    const keys = keyOf(bindings, id);
    return { action: id, keys: keys || undefined, keysOff: keys && actionById(id)?.gate === "exec" && !state.execHotkeys ? EXEC_OFF : undefined };
  };
  const name = state.name || state.coin;
  // the rows of the order entry's form name the market it is on, as its button does
  const order = state.ticket ?? { name, spot: state.spot };
  // a pop-out sends that form's order only while it is on the market the window shows, as its keys do (hotkeys.ts)
  const whyNoOrder = whyNoMarket ?? (state.ticket && (state.popout === "chart" || state.popout === "dom") ? otherMarket(name, state.ticket.name) : undefined);
  const whyNoJoin = whyNoOrder ?? (state.oneClick ? undefined : "1-click trading is locked");
  const labs = state.labs ?? true;

  if (desk) {
    if (labs) {
      add({ id: "tab:radar", group: "Navigate", label: "Open Edge Radar", ...keyed("tab_radar"), keywords: "switch scanner arb funding", run: () => act.tab("radar") });
      add({ id: "tab:pairs", group: "Navigate", label: "Open Pairs / Spread", ...keyed("tab_pairs"), keywords: "switch pair spread hedge", run: () => act.tab("pairs") });
    }
    add({ id: "tab:smart", group: "Navigate", label: "Open Smart Maker & Ladder", ...keyed("tab_smart"), keywords: "switch maker ladder chase", run: () => act.tab("smart") });
    add({ id: "tab:guard", group: "Navigate", label: "Open HIP-3 Guard", ...keyed("tab_guard"), keywords: "switch guard protect weekend", run: () => act.tab("guard") });
    if (state.desk) {
      const at = state.desk;
      add({ id: "mode:trading", group: "Navigate", label: "Trading mode", ...keyed("mode_trading"), hint: "chart, book, order, positions", keywords: "mode trade desk trading chart book ticket", lead: "trading", run: () => act.action("mode_trading") });
      add({ id: "mode:review", group: "Navigate", label: "Review mode", ...keyed("mode_review"), hint: "Results, Costs, Journal, Replay", keywords: "mode review results leak audit scorecard journal analytics replay cost fees slippage", lead: "review", run: () => act.action("mode_review") });
      add({ id: "mode:automation", group: "Navigate", label: "Automation mode", ...keyed("mode_automation"), hint: "Rules, Strategies, AI assistant, Basket", keywords: "mode automation bots script rules agent mcp api backtest basket", lead: "automation", run: () => act.action("mode_automation") });
      add({ id: "mode:bots", group: "Navigate", label: "Bots mode", ...keyed("mode_bots"), hint: "worlds, limits, checklist to Live, costs, journal", keywords: "mode bots bot freqtrade ccxt sdk paper replay live checklist chaos stop", lead: "bots", run: () => act.action("mode_bots") });
      if (at.shell === "modes") {
        if (act.automation) {
          const go = act.automation;
          add({ id: "page:strategies", group: "Navigate", label: "Open Strategies", hint: "write a script, test it on history, run it", keywords: "strategies strategy kerf script scripts editor library example backtest test history indicator automation", lead: "backtest, script", run: () => go("script") });
          add({ id: "page:assistant", group: "Navigate", label: "Open AI assistant", hint: "it proposes orders, you confirm", keywords: "ai assistant agent mcp connect proposals propose confirm automation", lead: "agent", run: () => go("agent") });
          add({ id: "page:developers", group: "Navigate", label: "Open MCP & API", hint: "AI assistant, For developers: tools, calls, HTTP address and token", keywords: "mcp api tools inspector audit log http token developers automation", lead: "mcp", run: () => go("mcp") });
        }
        // the L2 Replay Lab of the classic desk's SCRIPTS tab is a page of Review here, whatever the Labs switch says
        if (act.review) {
          const open = act.review;
          add({ id: "page:cost", group: "Navigate", label: "Open Costs", hint: "Review: fees, spread, slippage, funding", keywords: "cost costs fees fee slippage spread funding leak audit scorecard tca review", lead: "cost, costs, fees, leak audit", run: () => open("cost") });
          add({ id: "page:journal", group: "Navigate", label: "Open Journal", hint: "Review: every order and fill, and what became of it", keywords: "journal orders fills history trades executions review csv", lead: "journal", run: () => open("journal") });
          add({ id: "page:replay", group: "Navigate", label: "Open Replay", hint: "Review: play a recorded market again", keywords: "l2 replay lab record book tape queue latency limit orders recorded market", lead: "replay lab, l2 replay lab", run: () => open("replay") });
        }
        add({ id: "mode:focus", group: "Navigate", label: at.focus ? "Leave focus mode" : "Focus mode", ...keyed("focus_mode"), hint: "chart, book and order on the whole window", keywords: "focus zen full screen distraction", run: () => act.action("focus_mode") });
        add({ id: "drawer:markets", group: "Navigate", label: "Show markets", ...keyed("drawer_markets"), keywords: "slide over the grid markets list watchlist favourites favorites price change 24h panel drawer", run: () => act.action("drawer_markets") });
        add({ id: "drawer:xray", group: "Navigate", label: "Show X-Ray", ...keyed("drawer_xray"), keywords: "slide over the grid xray x-ray whales large orders panel drawer", run: () => act.action("drawer_xray") });
        add({ id: "drawer:dossier", group: "Navigate", label: "Show the Whale Dossier", ...keyed("drawer_dossier"), keywords: "slide over the grid whale dossier wallets watched liquidation panel drawer", run: () => act.action("drawer_dossier") });
        add({ id: "drawer:top", group: "Navigate", label: "Show Top traders", ...keyed("drawer_top"), keywords: "slide over the grid top traders largest positions panel drawer", run: () => act.action("drawer_top") });
        add({ id: "drawer:pulse", group: "Navigate", label: "Show Perp Pulse", ...keyed("drawer_pulse"), keywords: "slide over the grid perp pulse venues basis funding open interest panel drawer", run: () => act.action("drawer_pulse") });
        if (labs) add({ id: "drawer:news", group: "Navigate", label: "Show News", ...keyed("drawer_news"), keywords: "slide over the grid news headlines panel drawer", run: () => act.action("drawer_news") });
      }
    }
    add({ id: "bottom:log", group: "Navigate", label: "Show the execution log", keywords: "journal engine events bottom panel", run: () => act.bottom("log") });
    add({ id: "bottom:orders", group: "Navigate", label: "Show open orders", keywords: "resting bottom panel cancel", run: () => act.bottom("orders") });
    add({ id: "bottom:positions", group: "Navigate", label: "Show positions", keywords: "bottom panel close stop protect", run: () => act.bottom("positions") });
    add({ id: "bottom:analytics", group: "Navigate", label: state.desk?.shell === "modes" ? "Open Results" : "Open Analytics", ...keyed("open_analytics"), hint: "equity, calendar, metrics", keywords: "analytics results pnl performance journal equity curve drawdown", run: () => act.bottom("analytics") });
    add({ id: "analytics:expand", group: "Navigate", label: "Expand Analytics in a larger window", keywords: "analytics pnl large", run: act.expandAnalytics });
    // with one saved wallet none of the Multi-Account Desk is offered
    if (multiAccount(state)) add({ id: "bottom:desks", group: "Navigate", label: "Open the desks", hint: "one per account · Multi-Account Desk", keywords: "desks accounts background parallel copy lead follower follow mirror multi account group", run: () => act.bottom("desks") });
    add({ id: "bottom:proposals", group: "Navigate", label: "Open agent proposals", hint: "orders an AI agent proposed · confirm or reject", keywords: "proposals proposal agent ai mcp confirm reject propose order pending", run: () => act.bottom("proposals") });
    if (act.agentScorecard) add({ id: "scorecard:agents", group: "Navigate", label: "Open agent scorecard", hint: "what each AI agent's proposals did", keywords: "scorecard agents agent ai mcp proposals pnl markout slippage rejected shadow", run: act.agentScorecard });
    add({ id: "bottom:alerts", group: "Navigate", label: "Open price alerts", hint: "a level that raises an alert", keywords: "alert price level watch notify", run: () => act.bottom("alerts") });
    add({ id: "bottom:rules", group: "Navigate", label: "Open Rules", hint: "No-Code rule matrix · triggers and actions", keywords: "rules no-code automation trigger action whale vpin obi alert matrix fire", run: () => act.bottom("rules") });
    if (labs) {
      add({ id: "bottom:news", group: "Navigate", label: "Open News", hint: "headlines and the rules they match", keywords: "news headlines webhook feed rule trigger buy sell", run: () => act.bottom("news") });
      add({ id: "bottom:scripts", group: "Navigate", label: "Open scripts", hint: "KERF Script · indicators, backtests, strategies", keywords: "script scripts kerf script indicator backtest strategy editor library", run: () => act.bottom("scripts") });
    } else if (state.desk?.shell !== "modes") {
      // the SCRIPTS tab is the L2 Replay Lab alone while the Labs switch is off (on the new desk the Lab is Review, Replay: `page:replay`)
      add({ id: "bottom:scripts", group: "Navigate", label: `Open ${scriptsTabLabel(false)}`, hint: scriptsTabHint(false), keywords: "l2 replay lab record book tape queue latency backtest limit orders", run: () => act.bottom("scripts") });
    }
    add({ id: "basket", group: "Navigate", label: "Open the basket order", hint: "2 to 6 markets · one total", keywords: "basket multi leg weights split order", run: () => act.bottom("basket") });
    // the Stress test tab is a Labs tab (src/labs.ts): with the switch off there is no tab to open
    if (labs) add({ id: "stress", group: "Navigate", label: "Open the stress test", hint: "every mark moved by a percent", keywords: "stress liquidation scenario risk margin cross isolated", run: () => act.bottom("stress") });
    add({
      id: "bottom:height",
      group: "Navigate",
      label: state.bottomHeight === "tall" ? "Make the bottom panel shorter" : "Make the bottom panel taller",
      keywords: "bottom panel height size resize",
      run: () => act.bottomHeight(state.bottomHeight === "tall" ? "standard" : "tall"),
    });

    for (const layout of ["1", "2", "4"] as const) {
      add({
        id: `charts:${layout}`,
        group: "Charts",
        label: CHART_LAYOUT_LABELS[layout],
        hint: state.chartMode === "candles" && state.chartLayout === layout ? "now" : "the market card's candle charts",
        keywords: "chart layout candles grid split",
        run: () => act.charts(layout),
      });
    }
    INTERVALS.forEach((interval, index) => {
      add({
        id: `chart:tf:${interval}`,
        group: "Charts",
        label: `Chart timeframe ${interval}`,
        ...keyed(`tf_${index + 1}`),
        hint: state.interval === interval ? "now" : "main chart",
        keywords: "interval candles period timeframe tf",
        run: () => act.interval(interval),
      });
    });
    add({ id: "dom:book", group: "Charts", label: "Show the order book", hint: state.domView === "book" ? "now" : "depth and your orders", keywords: "dom depth bids asks", run: () => act.domView("book") });
    add({ id: "dom:dom", group: "Charts", label: "Show the DOM ladder", hint: state.domView === "dom" ? "now" : "price ladder with volume", keywords: "dom ladder price grid volume", run: () => act.domView("dom") });
    add({ id: "dom:tape", group: "Charts", label: "Show the tape", hint: state.domView === "tape" ? "now" : "the last trades", keywords: "dom trades prints cvd", run: () => act.domView("tape") });
    add({ id: "dom:xray", group: "Charts", label: "Show X-Ray", hint: state.domView === "xray" ? "now" : "who is behind the large orders", keywords: "xray x-ray whale whales large orders taker intent mirror fade liquidation magnets", run: () => act.xray("tape") });
    add({ id: "xray:top", group: "Charts", label: "X-Ray: top traders", hint: "the leaderboard's best by profit and what they hold (opt-in)", keywords: "xray x-ray top traders leaderboard best traders pnl positions whales follow", run: () => act.xray("top") });
    add({ id: "xray:wallets", group: "Charts", label: "X-Ray: wallets and watch list", hint: "watched wallets, vaults, large accounts, settings", keywords: "xray x-ray wallets watch list vault hlp whales budget scan markets", run: () => act.xray("wallets") });

    // every study of the Studies menu and every order flow view of the chart: the row says which way it goes
    const studyOn = (id: StudyMenuId): boolean => state.studies?.[id] ?? (id in state.flow ? state.flow[id as FlowStudy] : false);
    for (const study of STUDY_MENU) {
      const words = STUDY_WORDS[study.id];
      const now = studyOn(study.id);
      const needsFootprint = study.id === "footTable" && state.flowViews !== undefined && !state.flowViews.footprint;
      add({
        id: `study:${study.id}`,
        group: "Charts",
        label: now ? (words?.off ?? `Hide ${study.label}`) : (words?.on ?? `Show ${study.label}`),
        hint: now ? "now on" : (words?.hint ?? "off now"),
        keywords: `${words?.keywords ?? study.label.toLowerCase()} chart study studies layer overlay pane`,
        disabled: needsFootprint ? "switch Footprint on in Flow first" : undefined,
        run: () => act.flowStudy(study.id),
      });
    }
    for (const view of FLOW_VIEWS) {
      const now = state.flowViews?.[view.id] === true;
      add({ id: `flow:${view.id}`, group: "Charts", label: now ? `Hide ${view.label}` : `Show ${view.label}`, hint: now ? "now on" : "order flow view, from the desk's recording", keywords: `${view.label.toLowerCase()} order flow view layer chart recording`, run: () => act.flowView(view.id) });
    }
    add({ id: "tool:rr", group: "Charts", label: "R:R Box Tool", ...keyed("tool_rr"), hint: "click the entry, drag the stop and targets", keywords: "risk reward long short box drawing tool position planner", run: () => act.action("tool_rr") });
    add({ id: "tool:hline", group: "Charts", label: "Horizontal Line", ...keyed("tool_hline"), hint: "click a price", keywords: "draw drawing tool line level horizontal", run: () => act.action("tool_hline") });

    const forms: { id: OrderForm; label: (name: string) => string; hint: string; keywords: string; perpOnly?: boolean }[] = [
      { id: "ladder", label: (market) => `Scaled Ladder on ${market}`, hint: "wick-catcher grid", keywords: "ladder grid scale", perpOnly: true },
      { id: "twap", label: (market) => `Passive TWAP on ${market}`, hint: "slices over minutes", keywords: "twap slices passive", perpOnly: true },
      { id: "iceberg", label: (market) => `Iceberg on ${market}`, hint: "one large order in slices", keywords: "iceberg slices hidden" },
      { id: "entry", label: (market) => `Breakout entry on ${market}`, hint: "an order when a level breaks", keywords: "breakout entry level trigger" },
    ];
    add({
      id: "guard:toxicity",
      group: "Orders",
      label: state.flow.toxicity ? "Smart Maker: turn the Toxicity Guard off" : "Smart Maker: turn the Toxicity Guard on",
      hint: state.flow.toxicity ? `now on · ${TOXICITY_TAG}` : TOXICITY_TAG,
      title: `Toxicity Guard (${TOXICITY_TAG}): ${TOXICITY_HINT}`,
      keywords: "toxicity guard toxic flow vpin obi imbalance retreat pause smart maker chase form experimental",
      run: () => act.flowGuard("toxicity", !state.flow.toxicity),
    });
    add({
      id: "guard:adaptive",
      group: "Orders",
      label: state.flow.adaptive ? "Passive TWAP: turn Adaptive Slice off" : "Passive TWAP: turn Adaptive Slice on",
      hint: state.flow.adaptive ? "now on" : "slices follow the book, the duration holds",
      keywords: "adaptive slice twap depth book follow passive form",
      disabled: state.spot ? NOT_ON_SPOT : undefined,
      run: () => act.flowGuard("adaptive", !state.flow.adaptive),
    });
    add({ id: "order:maker:buy", group: "Orders", label: `Smart Maker: buy ${order.name}`, ...keyed("buy_maker"), hint: "opens the form on the Smart Maker tab", keywords: "buy long maker entry order", disabled: whyNoMarket, run: () => act.order("maker", true) });
    add({ id: "order:maker:sell", group: "Orders", label: `Smart Maker: sell ${order.name}`, ...keyed("sell_maker"), hint: "opens the form on the Smart Maker tab", keywords: "sell short maker entry order", disabled: whyNoMarket, run: () => act.order("maker", false) });
    for (const form of forms) {
      add({
        id: `order:${form.id}`,
        group: "Orders",
        label: form.label(order.name),
        hint: form.hint,
        keywords: `${form.keywords} order form`,
        disabled: whyNoMarket ?? (form.perpOnly && order.spot ? NOT_ON_SPOT : undefined),
        run: () => act.order(form.id, true),
      });
    }
  }

  // the orders the keys send, as rows: they send what the key sends, under the key's own rules (a stale market or a missing size blocks them with the reason)
  const sendsOrders = desk || state.popout === "chart" || state.popout === "dom" || state.popout === "positions" || state.popout === "orders";
  if (sendsOrders) {
    // the size is the Smart Maker form's: the hint is kept short so that the row's name stays whole
    add({ id: "order:market:buy", sends: true, group: "Orders", label: `Buy Market ${order.name}`, ...keyed("buy_market"), hint: "IOC through the touch, capped", keywords: "buy market form size taker ioc long order slippage", disabled: whyNoOrder, confirm: state.execHotkeys ? undefined : { kind: "market", isBuy: true }, run: (shown) => act.action("buy_market", shown) });
    add({ id: "order:market:sell", sends: true, group: "Orders", label: `Sell Market ${order.name}`, ...keyed("sell_market"), hint: "IOC through the touch, capped", keywords: "sell market form size taker ioc short order slippage", disabled: whyNoOrder, confirm: state.execHotkeys ? undefined : { kind: "market", isBuy: false }, run: (shown) => act.action("sell_market", shown) });
    add({ id: "order:join:bid", sends: true, group: "Orders", label: `Join Best Bid on ${order.name}`, ...keyed("join_bid"), hint: "post-only at the touch", keywords: "join bid form size best buy post-only 1-click maker", disabled: whyNoJoin, run: () => act.action("join_bid") });
    add({ id: "order:join:ask", sends: true, group: "Orders", label: `Join Best Ask on ${order.name}`, ...keyed("join_ask"), hint: "post-only at the touch", keywords: "join ask form size best sell post-only 1-click maker", disabled: whyNoJoin, run: () => act.action("join_ask") });
    add({ id: "order:one-click", group: "Orders", label: state.oneClick ? "Lock 1-click trading" : "Unlock 1-click trading", ...keyed("toggle_one_click"), hint: state.oneClick ? "now unlocked: a click in the book places an order" : "locked at every start", keywords: "1-click one click arm disarm unlock lock dom ladder", run: () => act.action("toggle_one_click") });
    add({ id: "order:size:half", group: "Orders", label: "Halve the Smart Maker size", ...keyed("size_half"), hint: "the form's size field", keywords: "size half smaller form amount", run: () => act.action("size_half") });
    add({ id: "order:size:double", group: "Orders", label: "Double the Smart Maker size", ...keyed("size_double"), hint: "the form's size field", keywords: "size double bigger form amount", run: () => act.action("size_double") });
  }

  // the two keys of an AI agent's proposal act on the oldest one that waits (src/proposalsStore.ts): a market is not needed
  if (desk) {
    add({ id: "proposal:confirm", sends: true, group: "Orders", label: "Confirm the oldest agent proposal", ...keyed("proposal_confirm"), hint: "asks twice above the double-confirm size", keywords: "proposal proposals agent ai mcp confirm accept approve yes order", run: () => act.action("proposal_confirm") });
    add({ id: "proposal:reject", group: "Orders", label: "Reject the oldest agent proposal", ...keyed("proposal_reject"), hint: "nothing is sent", keywords: "proposal proposals agent ai mcp reject decline refuse no order", run: () => act.action("proposal_reject") });
  }

  if (state.hasPosition && on) {
    add({
      id: "reverse",
      sends: true,
      group: "Positions",
      label: `Reverse the position on ${state.name || state.coin}`,
      ...keyed("reverse"),
      hint: "asks first unless 1-click is on",
      keywords: "flip reverse close open opposite",
      run: act.reverse,
    });
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
      const percent = Math.round(fraction * 100);
      add({
        id: `close:${percent}`,
        sends: true,
        group: "Positions",
        label: `Close ${percent}% of ${state.name || state.coin}`,
        ...keyed(`close_${percent}`),
        // what the key of the same name does: the share as a reduce-only Smart Maker (50%) or at market as a reduce-only IOC
        hint: CLOSE_KEYS[`close_${percent}`]?.maker ? "maker, reduce-only" : "market IOC, reduce-only",
        keywords: "close reduce exit position maker market",
        run: () => act.action(`close_${percent}`),
      });
    }
    add({ id: "chase-exit", sends: true, group: "Positions", label: `Chase Exit ${state.name || state.coin}`, ...keyed("chase_exit"), hint: "reduce-only Smart Maker that follows the touch, never at market", keywords: "chase exit close passive maker follow reduce only", disabled: state.spot ? "CHASE EXIT closes a perp position" : undefined, run: () => act.action("chase_exit") });
    add({ id: "stop-to-be", group: "Positions", label: `Move the stop of ${state.name || state.coin} to breakeven`, ...keyed("stop_to_be"), hint: "the entry plus the round-trip fees", keywords: "breakeven be stop move protect exchange stop", disabled: state.spot ? "a spot market has no exchange stop" : undefined, run: () => act.action("stop_to_be") });
    // the quick closes of the chart's position buttons: the way is the switch next to +IOC in the positions table
    const way = state.quickWay ?? "chase";
    for (const fraction of QUICK_FRACTIONS) {
      const percent = percentOf(fraction);
      add({
        id: `quick-close:${percent}`,
        sends: true,
        group: "Positions",
        label: `Quick close ${percent}% of ${state.name || state.coin}`,
        ...keyed(`quick_close_${percent}`),
        hint: way === "chase" ? "passive Chase Exit, reduce-only" : "market IOC, reduce-only",
        keywords: "quick close reduce exit position chase passive maker market muscle memory",
        disabled: quickCloseProblem(way, state.spot) ?? undefined,
        run: () => act.action(`quick_close_${percent}`),
      });
    }
  }
  const noPositions = state.openPositions === 0 ? "no open positions" : undefined;
  for (const { choice, label } of BULK_CHOICES) {
    add({ id: `bulk:${label}`, sends: true, group: "Positions", label, hint: "positions · asks first", keywords: "bulk close trim positions losers winners", disabled: noPositions, run: () => act.bulk(choice) });
  }

  add({
    id: "rules:pause",
    group: "Risk",
    label: state.rulesPaused ? "Resume all rules" : "Pause all rules",
    hint: state.rulesPaused ? "paused now · rules fire again" : "no rule fires until you resume",
    keywords: "rules pause resume stop automation no-code",
    run: () => act.rulesPause(!state.rulesPaused),
  });
  if (state.bots) {
    const bots = state.bots;
    add({
      id: "bots:pause",
      group: "Risk",
      label: bots.paused ? "Resume Bots" : "Pause Bots",
      hint: bots.paused ? "paused now · intents of the bots are taken again" : "bots stop quoting, new intents refused · positions and exchange stops stay",
      keywords: "bots pause resume automation api intents programs headless stop halt",
      lead: "pause bots, bots",
      tone: bots.paused ? undefined : "ask",
      run: () => act.botsPause(!bots.paused),
    });
  }
  add({ id: "cancel-all", group: "Risk", label: "Cancel All", ...keyed("cancel_all"), hint: "every engine stops quoting, your bots pause · positions stay", keywords: "kill orders", run: act.cancelAll });
  if (on) add({ id: "cancel-market", group: "Risk", label: `Cancel orders on ${name}`, ...keyed("cancel_market"), hint: "KERF's working orders · exchange stops stay", keywords: "cancel market orders engines", run: act.cancelMarket });
  if (on) add({ id: "cancel-last", group: "Risk", label: `Cancel the last order on ${name}`, ...keyed("cancel_last"), hint: "the newest resting order · never an exchange stop", keywords: "cancel last newest recent order undo", run: () => act.action("cancel_last") });
  if (on) add({ id: "take-now", sends: true, group: "Risk", label: `Take the working Smart Maker on ${name} now`, ...keyed("take_now"), hint: "a market order for what is left · its stop stays", keywords: "take now market taker cross smart maker urgency fill", run: () => act.action("take_now") });
  add({ id: "flatten-all", sends: true, group: "Risk", label: "Flatten All", ...keyed("flatten_all"), hint: "asks first · closes every position, reduce-only", keywords: "close everything exit panic flat all", lead: "flatten, flat, close all, panic", tone: "ask", run: act.flatten });
  // the whole group of the Multi-Account Desk: only with two saved accounts or more, and only on the desk page
  if (desk && multiAccount(state) && act.flattenAccounts) add({ id: "flatten-accounts", sends: true, group: "Risk", label: "Flatten all accounts", hint: "asks first · every account of the group, all at once", keywords: "flatten all accounts multi account group leader follower copy emergency panic close everything stop copying", lead: "flatten accounts, panic", tone: "ask", run: act.flattenAccounts });
  if (desk && state.tilt) {
    const toggle = state.tilt;
    const next = toggle.next;
    add({
      id: "tilt-toggle",
      group: "Risk",
      label: toggle.label,
      hint: toggle.hint,
      keywords: "tilt guard discipline toggle switch turn on off soft hard enable disable lock limits risk",
      lead: "tilt, toggle tilt",
      disabled: toggle.disabled ?? undefined,
      run: () => (next === null ? undefined : act.tiltMode(next)),
    });
  }
  if (desk) add({ id: "tilt-guard", group: "Risk", label: "Tilt Guard settings", hint: "daily loss, losing streak, revenge size · opens Setup", keywords: "tilt guard discipline daily max loss consecutive losses cooldown revenge size multiplier lock limits risk", lead: "tilt", run: () => act.setupOn("risk", "tilt-guard") });

  if (desk) {
    if (state.desk?.shell === "modes") {
      const at = state.desk;
      const layouts: [("standard" | "clean" | "scalper" | "orderflow"), string, string][] = [["standard", "Standard", "chart, book, order; the strip below"], ["clean", "Clean", "only the chart and Order"], ["scalper", "Scalper", "the DOM ladder large, the tape under it"], ["orderflow", "Orderflow", "the chart with CVD, Footprint and VPVR, the DOM and X-Ray"]];
      for (const [id, label, hint] of layouts) add({ id: `desk:layout:${id}`, group: "Layouts", label: `Layout: ${label}`, hint: at.layout === id ? `${hint} · on screen` : hint, keywords: "layout preset desk trading arrangement workspace", run: () => act.deskLayout?.(id) });
      add({ id: "desk:classic", group: "Layouts", label: "Layout: Classic (the desk of 1.2.3)", hint: "the fixed page with its main tabs; a mode key brings this desk back", keywords: "classic layout old 1.2.3 desk fixed page tabs", run: () => act.classicDesk?.() });
      add({ id: "desk:density", group: "Layouts", label: at.density === "compact" ? "Density: Comfortable" : "Density: Compact", hint: "the height of rows and controls", keywords: "density compact normal comfortable rows size", run: () => act.density?.(at.density === "compact" ? "comfortable" : "compact") });
    }
    add({ id: "layout:menu", group: "Layouts", label: "Open the layouts menu", ...keyed("layouts_menu"), hint: "saved and built-in layouts", keywords: "layout workspace arrangement presets", run: act.layoutsMenu });
    add({ id: "workspace:manager", group: "Layouts", label: "Layouts manager", hint: "rename, duplicate, delete, export, import", keywords: "layout workspace manage rename duplicate delete export import", run: act.openLayoutsManager });
    add({ id: "workspace:save", group: "Layouts", label: "Save layout as…", hint: "the screen as it is, under a name", keywords: "layout save workspace store name", run: act.saveWorkspaceAs });
    // the workspaces: the built-in ones, then the saved layouts by name; the n-th saved one carries the key of workspace n
    const workspaces = state.workspaces ?? [];
    const saved = workspaces.filter((workspace) => workspace.kind === "saved");
    for (const workspace of workspaces.filter((candidate) => candidate.kind === "preset")) {
      add({ id: `workspace:apply:${workspace.name}`, group: "Layouts", label: `Workspace: ${workspace.name}`, hint: "built-in workspace", keywords: "layout workspace preset built-in clean scalper orderflow classic cockpit", run: () => act.applyWorkspace(workspace.name) });
    }
    saved.forEach((workspace, index) => {
      add({ id: `workspace:apply:${workspace.name}`, group: "Layouts", label: `Workspace: ${workspace.name}`, ...(index < 9 ? keyed(`workspace_${index + 1}`) : {}), hint: "saved layout", keywords: "layout workspace saved", run: () => act.applyWorkspace(workspace.name) });
    });
    // a workspace key with no saved workspace of its number falls back to the classic page of that number (1 to 4)
    const PAGES = ["Edge Radar", "Pairs / Spread", "Smart Maker & Ladder", "HIP-3 Guard"];
    for (let n = saved.length + 1; n <= 9; n += 1) {
      add({
        id: `workspace:slot:${n}`,
        group: "Layouts",
        label: `Switch to workspace ${n}`,
        ...keyed(`workspace_${n}`),
        hint: n <= 4 && (labs || n >= 3) ? `none saved: the ${PAGES[n - 1]} page` : "none saved",
        keywords: "workspace layout switch number key",
        quiet: n > 4 ? "key" : undefined,
        disabled: n > 4 ? "no saved workspace of this number" : undefined,
        run: () => act.action(`workspace_${n}`),
      });
    }
    for (const panel of state.panels ?? []) {
      add({ id: `workspace:add:${panel.kind}`, group: "Layouts", label: `+ Add panel: ${panel.title}`, hint: "shown where it is, or opened beside the focused panel", keywords: "add panel open show workspace layout window", run: () => act.addPanel(panel.kind) });
    }
    add({ id: "workspace:reset", group: "Layouts", label: "Reset workspace", hint: "asks first · the screen back to CLASSIC, saved layouts stay", keywords: "reset workspace factory classic default layout restore", run: act.resetWorkspace });

    const popOut = (panel: PopPanel, label: string, request: PopRequest | null, why?: string) =>
      add({
        id: `pop:${panel}`,
        group: "Pop-out",
        label,
        ...(panel === "chart" ? keyed("pop_out_chart") : {}),
        hint: "its own window, live",
        keywords: `pop out popout window detach float monitor${panel === "dom" ? " dom ladder" : ""}`,
        disabled: state.sandbox ? SANDBOX_POP_TITLE : why,
        run: () => {
          if (request) act.popOut(request);
        },
      });
    popOut("chart", "Pop out the main chart", { panel: "chart", coin: state.coin, interval: state.interval }, whyNoMarket);
    popOut("dom", "Pop out the order book", { panel: "dom", coin: state.coin }, whyNoMarket);
    for (const panel of ["positions", "orders", "log", "analytics", "alerts"] as const) {
      popOut(panel, `Pop out ${panel === "log" ? "the execution log" : POP_TITLES[panel].toLowerCase()}`, { panel });
    }
  } else if (state.popout === "chart") {
    INTERVALS.forEach((interval, index) => {
      add({ id: `chart:tf:${interval}`, group: "Charts", label: `Chart timeframe ${interval}`, ...keyed(`tf_${index + 1}`), hint: state.interval === interval ? "now" : "this window", keywords: "interval candles period timeframe tf", run: () => act.interval(interval) });
    });
  }

  // the chart under the pointer: its price scale, its crosshair, its magnet
  if (desk || state.popout === "chart") {
    const chart = state.chart ?? { auto: null, lock: false, crosshair: true, magnet: false };
    const chartKeywords = "chart price scale zoom pan navigate view";
    add({ id: "chart:auto", group: "Charts", label: "Auto-scale the chart", ...keyed("chart_auto"), hint: chart.auto === true ? "now on · double click an empty spot of the chart" : "the price scale follows the candles again", keywords: `${chartKeywords} auto autoscale`, run: () => act.chart("auto") });
    add({ id: "chart:fit", group: "Charts", label: "Fit the chart", ...keyed("chart_fit"), hint: "the candles in view; again: every loaded candle", keywords: `${chartKeywords} fit all candles`, run: () => act.chart("fit") });
    add({ id: "chart:reset", group: "Charts", label: "Reset chart scale", ...keyed("chart_reset"), hint: "Auto, the default bar width, the newest bar at the right", keywords: `${chartKeywords} reset home default`, lead: "reset, reset chart", run: () => act.chart("reset") });
    add({ id: "chart:lock", group: "Charts", label: chart.lock ? "Unlock price-to-bar ratio" : "Lock price-to-bar ratio", ...keyed("chart_lock"), hint: chart.lock ? "now locked: a time zoom scales the prices too" : "a time zoom then scales the prices by the same factor", keywords: `${chartKeywords} lock ratio aspect`, run: () => act.chart("lock") });
    add({ id: "chart:crosshair", group: "Charts", label: chart.crosshair ? "Hide the crosshair" : "Show the crosshair", ...keyed("toggle_crosshair"), hint: chart.crosshair ? "now on" : "now off", keywords: `${chartKeywords} crosshair cursor`, run: () => act.chart("crosshair") });
    add({ id: "chart:magnet", group: "Charts", label: chart.magnet ? "Turn the magnet off" : "Turn the magnet on", ...keyed("toggle_magnet"), hint: chart.magnet ? "now on: snaps to open, high, low, close" : "snaps the crosshair and new drawings to the candle's open, high, low and close", keywords: `${chartKeywords} magnet snap ohlc`, run: () => act.chart("magnet") });
    if (state.sync) {
      const sync = state.sync;
      add({ id: "chart:sync", group: "Charts", label: sync.on ? "Turn Crosshair Sync off" : "Turn Crosshair Sync on", ...keyed("toggle_sync"), hint: sync.charts < 2 ? "needs two charts or more" : sync.on ? "now on: the time line follows the pointer on every chart" : "now off", keywords: `${chartKeywords} sync crosshair time line linked charts`, run: () => act.action("toggle_sync") });
    }
    add({ id: "chart:levels", group: "Charts", label: "Auto Key Levels", ...keyed("key_levels"), hint: "PDH / PDL, the Asia, London and New York ranges, POC / VAH / VAL", keywords: `${chartKeywords} levels key previous day high low pdh pdl session asia london new york poc vah val`, run: () => act.action("key_levels") });
    add({ id: "chart:tips", group: "Charts", label: "Show chart tips", hint: "drag, wheel, axes, Shift+Click", keywords: `${chartKeywords} help tips gestures hint`, run: act.chartTips });
  }

  // one command for going LIVE, in the words of the state: with the mainnet lock closed the way in is the last step of the Connect wallet wizard, with the
  // lock open (or on testnet, which has none) it is the page's own question
  if (desk && state.goLive) {
    const goLive = state.goLive;
    if (goLive.mainnetLocked) {
      const where = goLive.unlock === "wizard" ? "opens Connect wallet on the step that is missing" : goLive.unlock === "setup" ? "opens Setup on the step that is missing" : "opens the last check in Connect wallet · asks first";
      add({ id: "go-live", group: "Desk", label: "Unlock Live Mode", hint: where, keywords: "go live mainnet lock locked allow real orders switch paper mode", lead: "unlock, live, go live", tone: "ask", run: act.unlockLive });
    } else {
      add({ id: "go-live", group: "Desk", label: `Go live (${goLive.network})`, hint: goLive.ready ? "asks first · real orders, no restart" : undefined, keywords: "live paper mode real orders switch unlock", lead: "live, go live", tone: "ask", disabled: goLive.ready ? undefined : (goLive.why ?? "Live is not available yet"), run: act.goLive });
    }
  }
  // back to PAPER: from LIVE it stops real orders, and the mainnet lock closes again; in PAPER with the lock open it only closes the lock
  if (desk && state.mode) {
    const { live, mainnetOpen, testnet } = state.mode;
    const can = live || mainnetOpen;
    add({
      id: "lock-paper",
      group: "Desk",
      // testnet has no lock to close: there it is the switch back to PAPER
      label: live && testnet ? "Back to Paper" : "Lock to Paper",
      hint: live ? (testnet ? "real orders stop · testnet has no lock" : "real orders stop · the mainnet lock closes") : mainnetOpen ? "stays in Paper · the mainnet lock closes" : undefined,
      keywords: "paper live lock mode simulated back real orders off mainnet close stop",
      lead: live ? "lock, paper, live, lock to paper, back to paper" : "lock, paper, lock to paper",
      disabled: can ? undefined : "already in Paper, with the mainnet lock closed",
      quiet: can ? undefined : true,
      run: act.lockToPaper,
    });
  }

  // the Experimental / Labs switch: one row that says which way it goes
  if (desk && act.labs) {
    add({
      id: "labs:toggle",
      group: "Desk",
      label: labs ? `Turn off ${LABS_NAME}` : `Turn on ${LABS_NAME}`,
      hint: labs ? "hides KERF Script, News-to-Trade, Pairs / Spread and the Edge Radar" : "KERF Script, News-to-Trade, Pairs / Spread, the Edge Radar",
      keywords: "labs experimental modules script news pairs spread carry radar arbitrage arb switch show hide enable disable",
      lead: "labs, experimental",
      run: () => act.labs?.(!labs),
    });
  }
  // the Pro switch: one row that says which way it goes
  if (desk && act.pro) {
    const pro = state.pro ?? true;
    add({
      id: "pro:toggle",
      group: "Desk",
      label: "Toggle Pro metrics",
      hint: pro ? "now on: OBI, VPIN and the reference quotes show · click to hide them" : "now off: OBI, VPIN and the reference quotes are hidden · click to show them",
      keywords: "pro advanced metrics microstructure obi vpin order book imbalance toxicity reference ref quotes flow readout show hide switch enable disable clutter",
      lead: "pro, toggle pro",
      run: () => act.pro?.(!pro),
    });
  }
  if (desk) add({ id: "setup", group: "Desk", label: "Open Setup", ...keyed("open_setup"), keywords: "account agent builder live paper settings preferences", lead: "setup, open setup", run: act.setup });
  if (desk && act.connectServer) add({ id: "connect-server", group: "Desk", label: "Connect to my server", hint: "type user@host · the KERF installed there opens in your browser", keywords: "server ssh remote vps cloud tunnel connect second kerf headless", run: act.connectServer });
  if (desk && act.connectBot) add({ id: "connect-bot", group: "Desk", label: "Connect a bot", hint: "one line for the Python SDK · a token for your own program", keywords: "bot sdk python api token connect hyperliquid base_url algo", lead: "connect a bot", run: act.connectBot });
  if (desk && act.connectAi) add({ id: "connect-ai", group: "Desk", label: "Connect your AI", hint: "switch, copy, test · an agent proposes, you confirm", keywords: "ai assistant agent desktop mcp connect model context protocol token propose proposals", lead: "connect, connect your ai", run: act.connectAi });
  if (desk) add({ id: "setup:mcp", group: "Desk", label: "Open the MCP panel", hint: "an AI assistant reads the desk · proposals wait for you", keywords: "mcp cursor ai assistant model context protocol server tools token audit", run: act.mcp });
  const awake = awakeCommands(state.awake, state.sandbox);
  add({ id: "awake:toggle", group: "Desk", label: awake.toggle.label, hint: awake.disabled ?? awake.toggle.hint, keywords: "keep awake sleep computer caffeine power screen saver", disabled: awake.disabled, run: () => act.keepAwake(state.awake?.on !== true) });
  add({ id: "awake:screen", group: "Desk", label: awake.screen.label, hint: awake.disabled ?? awake.screen.hint, keywords: "keep awake screen display monitor sleep power", disabled: awake.disabled, run: () => act.keepAwake(true, state.awake?.display !== true) });
  if (act.share) add({ id: "share", group: "Desk", label: state.share ? "Turn share mode off" : "Turn share mode on", ...keyed("toggle_share"), hint: state.share ? "shows addresses, balances and sizes again" : "hides addresses, balances and sizes so the screen can be shown", keywords: "share mode screenshot stream streaming hide private privacy blur mask addresses balances", lead: "share, streaming, screenshot", run: act.share });
  add({ id: "sound", group: "Desk", label: state.sound ? "Mute execution sounds" : "Unmute execution sounds", keywords: "audio sound beep", run: () => act.sound(!state.sound) });
  add({ id: "test-audio", group: "Desk", label: "Test audio", hint: "fill · retreat · signal · alarm", keywords: "sound speakers check", run: act.testAudio });
  add({ id: "drill-reconnect", group: "Desk", label: "Test reconnect (6 s outage)", hint: "STALE DATA, paused entries, then a clean re-sync", keywords: "drill websocket disconnect stale resync network", run: act.drill });
  add({ id: "diagnostics", group: "Desk", label: "Copy sanitized diagnostics", hint: "no keys, addresses or balances", keywords: "bug report support debug", run: act.diagnostics });
  if (act.earns) add({ id: "earns", group: "Desk", label: "How KERF earns", hint: "what is free, and the three things KERF is paid for", keywords: "fee fees cost price money builder commission referral subscription", lead: "how kerf earns, fees", run: act.earns });
  add({ id: "report-bug", group: "Desk", label: "Report bug", hint: "opens the bug form on GitHub · version and mode filled in", keywords: "issue github ticket report support feedback problem", run: act.reportBug });
  add({ id: "hotkeys", group: "Desk", label: "Show hotkeys", ...keyed("hotkey_help"), keywords: "keyboard shortcuts", run: act.hotkeys });
  // the palette's own key: it is the row you are in, listed so that its key is findable
  add({ id: "palette", group: "Desk", label: "Command palette", ...keyed("palette"), hint: "you are in it", keywords: "search commands markets ctrl k cmd k", quiet: true, disabled: "you are in it", run: () => undefined });
  if (desk) add({ id: "quit", group: "Desk", label: "Quit engine", hint: `cancels working orders · ${stopWord().exchange} stays`, keywords: "exit close shutdown", tone: "ask", run: act.quit });

  // Setup: a row for each of its tabs and for each control that can be found in it; each opens Setup there
  if (desk) {
    // the look is asked for by the word "theme": its own row, before the rows that only have the letters of it
    add({ id: "theme", group: "Setup", label: "Choose a theme", hint: "the default look and eight palettes, dark and light", keywords: "theme colour color palette look skin appearance dark light mode", lead: "theme, dark theme, light theme, dark mode, light mode", run: () => act.setupOn("workspace", "appearance") });
    for (const tab of SETUP_TABS) add({ id: `setup:tab:${tab.id}`, group: "Setup", label: `Setup: ${tab.label}`, hint: tab.hint, keywords: "setup settings preferences tab", run: () => act.setupOn(tab.id) });
    for (const item of setupControlsFor(labs)) {
      if (!item.palette) continue;
      add({ id: `setup:control:${item.id}`, group: "Setup", label: `Setup: ${item.label}`, hint: `${tabLabel(item.tab)}${item.level === "advanced" ? " · Advanced" : ""}`, keywords: `${item.help} ${item.keywords} setup settings`, run: () => act.setupOn(item.tab, item.id) });
    }
  }

  // the saved accounts: the one on screen and the numbers beyond the accounts that are saved are listed too, with the reason, for the key's sake
  if (desk) {
    const current = state.account?.toLowerCase();
    state.accounts.forEach((account, index) => {
      const key = index < 9 ? keyed(`account_${index + 1}`) : {};
      if (account.address.toLowerCase() === current) {
        // the account on screen is not offered: its number and its key are still named, for a search of the key
        add({ id: `account:active:${account.address}`, group: "Accounts", label: `Active account: ${account.name}`, ...key, hint: shortAddr(account.address), keywords: `sub-account subaccount active ${account.address}`, quiet: "key", disabled: "already the active account", run: () => undefined });
        return;
      }
      add({
        id: `account:${account.address}`,
        group: "Accounts",
        label: `Switch account -> ${account.name}`,
        ...key,
        hint: shortAddr(account.address),
        keywords: `sub-account subaccount ${account.address}`,
        lead: "account, switch account",
        run: () => act.switchAccount(account),
      });
    });
    // with no other account saved there is nothing to switch to: a search for it says so, and where one is added
    if (!state.accounts.some((account) => account.address.toLowerCase() !== current)) {
      add({ id: "account:switch", group: "Accounts", label: "Switch Account", hint: "to another saved account or sub-account", keywords: "account switch sub-account subaccount saved other change", quiet: true, disabled: "no other account saved: add one in Setup", run: () => undefined });
    }
    for (let n = state.accounts.length + 1; n <= 9; n += 1) {
      add({ id: `account:slot:${n}`, group: "Accounts", label: `Switch to saved account ${n}`, ...keyed(`account_${n}`), hint: "no account saved under this number", keywords: "account switch number key sub-account", quiet: "key", disabled: `no saved account ${n}`, run: () => undefined });
    }
  }
  return entries;
}

/**
 * The markets as rows, most traded first. A spot pair is listed by its name (HYPE/USDC) and still found by its coin (@107). The
 * palette opens with all of them (700 and more) and shows a dozen or sixty: a row's hint, which costs a price and a volume to
 * write, is written when a row is first shown, not for every market at every open.
 */
export function marketEntries(markets: readonly Market[], selectMarket: (coin: string) => Promise<unknown>): Entry[] {
  return [...markets]
    .sort((a, b) => b.volume - a.volume)
    .map((m): Entry => {
      let hint: string | undefined;
      return {
        id: `market:${m.coin}`,
        group: "Markets",
        label: m.kind === "spot" && m.name ? m.name : m.coin,
        get hint() {
          hint ??= `${m.kind === "spot" ? "spot" : m.hip3 ? `HIP-3 · ${m.dex}` : "crypto"} · ${fmtTickPx(m.mark, m.sz_decimals, m.px_max_decimals)} · $${fmtCompact(m.volume)}`;
          return hint;
        },
        keywords: m.kind === "spot" ? `spot ${m.coin} ${m.base ?? ""}` : `${m.dex} ${m.hip3 ? "hip3 stock" : "crypto perp"}`,
        run: () => selectMarket(m.coin),
      };
    });
}

// search

/** What a row is matched on, lowercased once: the palette asks again on every keystroke. */
interface Prepared {
  label: string;
  symbol: string;
  words: string[];
  keywords: string;
  /** the lead words and phrases, lowercased and trimmed */
  lead: string[];
  /** the words of the keywords, for a typo, made the first time a typo is asked about */
  keywordWords?: string[];
}

const prepared = new WeakMap<object, Prepared>();

type Searched = Pick<Entry, "label" | "group" | "keywords" | "lead" | "disabled" | "sends">;

function prepare(entry: Searched): Prepared {
  let value = prepared.get(entry);
  if (!value) {
    const label = entry.label.toLowerCase();
    const lead = (entry.lead ?? "").toLowerCase().split(",").map((phrase) => phrase.trim()).filter(Boolean);
    value = { label, symbol: entry.group === "Markets" ? symbolOf(entry.label).toLowerCase() : label, words: wordsOf(label), keywords: (entry.keywords ?? "").toLowerCase(), lead };
    prepared.set(entry, value);
  }
  return value;
}

/** What a row that leads scores for a search it leads: over every prefix of a label or a market's symbol, under an exact symbol. */
export const LEAD_SCORE = 90;
/** The fewest letters a word needs to lead ("unl" leads "unlock"; "un" is too little to say). */
const LEAD_MIN = 3;

/** Whether the query is a lead word (or the start of one, from three letters), or a lead phrase once its first word is whole and the next has begun. */
function leads(lead: readonly string[], query: string): boolean {
  const spaced = query.includes(" ");
  return lead.some((phrase) => (phrase.includes(" ") ? spaced : query.length >= LEAD_MIN) && phrase.startsWith(query));
}

function scoreWord(entry: Searched, query: string): number {
  const text = prepare(entry);
  if (text.symbol === query) return 100;
  // a row that cannot run now never goes first for what it is led by: the row that can is the one a search is after
  if (text.lead.length > 0 && !entry.disabled && leads(text.lead, query)) return LEAD_SCORE;
  // the whole label, typed as it stands: before the rows whose label only begins with it ("Add panel: Order" and "Add panel: Order book")
  if (text.label === query || text.label === `+ ${query}`) return 90;
  // what is on the screen is asked for by its name alone: "x-ray" is Show X-Ray, before the rows that only begin with the word
  if (text.label === `show ${query}` && !entry.disabled) return 85;
  if (text.symbol.startsWith(query)) return 80;
  if (text.label.startsWith(query)) return 70;
  if (text.words.some((word) => word.startsWith(query))) return 60;
  // the label ends with what was typed: "add panel: order" is Order before Order book, whose name only begins with it
  if (text.label.endsWith(query)) return 55;
  // An order is found by the start of its own words, never by letters inside them: "theme" gave "Take the working Smart Maker on BTC now", an order at
  // market, as its second row.
  if (entry.sends) {
    if (text.keywords.startsWith(query) || text.keywords.includes(` ${query}`)) return 30;
    text.keywordWords ??= wordsOf(text.keywords);
    return query.length >= FUZZY_MIN && [...text.words, ...text.keywordWords].some((word) => transposedFit(word, query)) ? TRANSPOSED_SCORE : 0;
  }
  if (text.label.includes(query)) return 50;
  if (text.keywords.includes(query)) return 30;
  if (query.length < FUZZY_MIN) return 0;
  // a market is found by its name: its symbol with two letters swapped is still it (BCT for BTC), nothing looser
  if (entry.group === "Markets") return query.length === text.symbol.length && transposedFit(text.symbol, query, FUZZY_MIN) ? TICKER_TYPO_SCORE : 0;
  // typed letters in order, a start of a word and a run of letters worth more: "sstr" finds the stress test
  const fuzzy = subsequenceScore(text.label, query);
  if (fuzzy > 0) return fuzzy;
  // one pair of letters swapped in a word of the label or of its keywords: "reveres" finds reverse
  if (text.words.some((word) => transposedFit(word, query))) return TRANSPOSED_SCORE;
  text.keywordWords ??= wordsOf(text.keywords);
  return text.keywordWords.some((word) => transposedFit(word, query)) ? TRANSPOSED_SCORE : 0;
}

/**
 * How well a query fits a row: 0 for none. The whole query first (the market symbol exactly, its
 * start, the label's start, a word's start, a part of the label, a keyword, letters in order with a
 * bonus for word starts and runs, a word with two letters swapped); a query of several words fits when
 * each word fits.
 */
export function score(entry: Searched, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const whole = scoreWord(entry, q);
  if (whole > 0) return whole;
  const words = q.split(/\s+/);
  if (words.length < 2) return 0;
  let worst = Infinity;
  for (const word of words) {
    const fit = scoreWord(entry, word);
    // a word of the keywords or the label's text counts as before; a looser fit of one word makes the whole a looser fit
    if (fit === 0) return 0;
    worst = Math.min(worst, fit);
  }
  return worst >= 30 ? 25 : 12;
}

export const RECENT_MAX = 5;
const MARKETS_SHOWN = 12;
const RESULTS_SHOWN = 60;

/** The remembered command ids: a JSON list, at most five, anything else is nothing. */
export function parseRecent(text: string): string[] {
  try {
    const list: unknown = JSON.parse(text || "[]");
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length < 120 && !id.startsWith("market:")).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** The list after `id` was used: it is the newest, the same id is not kept twice, five at most. */
export function pushRecent(recent: readonly string[], id: string): string[] {
  if (id.startsWith("market:")) return [...recent];
  return [id, ...recent.filter((other) => other !== id)].slice(0, RECENT_MAX);
}

/**
 * The rows to show. Nothing typed: the commands used last, then every group in its order, then the
 * most traded markets. Something typed: the rows that fit, best first, the recent one first among
 * equals.
 */
export function arrange(entries: readonly Entry[], query: string, recent: readonly string[]): Entry[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const used = recent.map((id) => byId.get(id)).filter((entry): entry is Entry => entry !== undefined && entry.disabled === undefined && entry.group !== "Markets");
    const usedIds = new Set(used.map((entry) => entry.id));
    const commands = entries.filter((entry) => entry.group !== "Markets" && !entry.quiet && !usedIds.has(entry.id));
    const order = (entry: Entry) => GROUP_ORDER.indexOf(entry.group);
    const grouped = commands.map((entry, at) => ({ entry, at })).sort((a, b) => order(a.entry) - order(b.entry) || a.at - b.at);
    return [...used.map((entry) => ({ ...entry, group: "Recent" as const })), ...grouped.map((item) => item.entry), ...entries.filter((entry) => entry.group === "Markets").slice(0, MARKETS_SHOWN)];
  }
  const rank = (id: string) => {
    const at = recent.indexOf(id);
    return at < 0 ? RECENT_MAX : at;
  };
  // a row that is only there for its key is found by the key (alt+5, ctrl+alt 5), and by nothing else
  const compact = q.replace(/[\s+]+/g, "");
  const keyFit = (entry: Entry) => compact.length >= 2 && (entry.keys ?? "").toLowerCase().replace(/[\s+]+/g, "").includes(compact);
  return entries
    .map((entry, at) => ({ entry, at, s: entry.quiet === "key" ? (keyFit(entry) ? 40 : 0) : score(entry, q) }))
    .filter((item) => item.s > 0)
    .sort((a, b) => b.s - a.s || rank(a.entry.id) - rank(b.entry.id) || a.at - b.at)
    .slice(0, RESULTS_SHOWN)
    .map((item) => item.entry);
}
