// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connection to the local Rust core: one WebSocket in, plain JSON POSTs out.

import { useSyncExternalStore } from "react";
import { plainWords } from "./plainWords.ts";
import { looksOnTry, lookForEngine, NEW_SIGN_IN } from "./signIn";
import { withTaskOwners } from "./placement";
import { priceTargetFor, subscribePriceTarget } from "./priceTarget";
import { ownsCandles } from "./chart";
import { askedAgain, takeInit, type CandlesHeld } from "./chartLoad";
import { INTERVAL_MS } from "./flow";
import type { StopDraft } from "./components/stops";
import { stopByDistance, withoutStopPrice } from "./stopDraft.ts";
import { SLOW_KEYS, applyCoreCrash, createLane, isCrashMode, isSlowKey, onCrashChange, startFrameWatch } from "./crashMode";
import { parseDesks } from "./desks";
import { RepeatedPress, STILL_ON_ITS_WAY, errorText, explain } from "./errors";
import { DEFAULT_ADAPTIVE, type AdaptiveForm } from "./adaptive";
import { EMPTY_LOG, mergeAbsorptions, type AbsorptionLog } from "./microflow";
import { emptyTape, tapeAppend, tapeInit, type Tape } from "./tape";
import { DEFAULT_TOXICITY, type ToxicityForm } from "./toxicity";
import { emptyVolume, volumeAppend, volumeInit, type VolumeProfile } from "./volume";
import { PAGE_TOKEN_KEY, pageAwaited, pageChannelName, pageOf, pageSide, passHeard, type PageMessage, type PagePass } from "./pagePass";
import { NUMBER_OWED, TAKEOVER_ROUTE, isViewOnlyAnswer, numberOwed, parseUiSessions, sessionRole, viewOnlyText, withConnection, type SessionRole, type UiSessions } from "./sessions";
import { receiveTheme } from "./theme/themeStore";
import { rememberNames } from "./shareTerms";
import { deskMoved } from "./askedOn.ts";
import { tabStorage } from "./formKept.ts";
import { allAnew } from "./kept.ts";
import { currentTrading, makerFormPatch, resetSizeFit } from "./tradingDefaults.ts";
import { admitEntry, currentPress, isEntryRoute, type Press } from "./pressGuard.ts";
import { answeredByCore, keyFor, REQUEST_KEY_HEADER, WINDOW_SHOWS_HEADER, windowShows } from "./requestKey.ts";
import { toast } from "./toast";
import { LOOK_MS, silenceWatch, silentWords } from "./silence.ts";
import { mergeXray } from "./xray";
import { receiveTopTraders } from "./topTradersCell";
import type { Book, Candle, CandleInterval, CrashModeView, Cvd, DesksFeed, Extensions, Hello, Market, PairKind, PairPoint, PulsePoint, Radar, RuleHit, RulesView, SliceMode, State, TapePrint, Xray } from "./types";

/**
 * How this page reaches the core. The desk uses the browser's own WebSocket and fetch. The
 * website's sandbox puts a simulated core in `globalThis.__KERF_TRANSPORT__` before this module
 * loads (ui/src/demo); nothing in the desk's own bundle sets it.
 */
export type DeskSocket = Pick<WebSocket, "onopen" | "onclose" | "onmessage"> & { close?: () => void };

/** What a request to the core comes back with: the status and the JSON body, and the headers when the transport has them (the MCP session id is one). */
export interface TransportAnswer {
  status: number;
  json(): Promise<unknown>;
  headers?: { get(name: string): string | null };
}

export interface DeskTransport {
  socket(url: string): DeskSocket;
  fetch(path: string, init?: RequestInit): Promise<TransportAnswer>;
  /** a simulated core has a clock of its own and may stand still: its silence is no fault */
  quiet?: boolean;
}

const transport: DeskTransport = (globalThis as { __KERF_TRANSPORT__?: DeskTransport }).__KERF_TRANSPORT__ ?? {
  socket: (url) => new WebSocket(url),
  fetch: (path, init) => fetch(path, init),
};

/** A further connection to the core: it carries a candle chart of its own (the core gives each connection one). */
export function openSideSocket(): DeskSocket {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return transport.socket(`${scheme}://${location.host}/ws`);
}

const PULSE_KEEP = 1200; // 5 minutes at 4 samples per second
// same bound as the engine
const CANDLES_KEEP = 360;

export interface CandleFeed extends CandlesHeld {
  coin: string;
  interval: CandleInterval;
}

export type Tab = "radar" | "pairs" | "smart" | "guard";

/** A request (from the radar or a preset) to load a pair into the Pairs form. */
export interface PairIntent {
  legA: string;
  legB: string;
  long: boolean;
  /** "carry": leg A is a spot market and leg B its linked perp (absent: a spread) */
  kind?: PairKind;
  nonce: number;
}

/** The forms of the Smart Maker tab. */
export type OrderMode = "maker" | "ladder" | "twap" | "entry" | "iceberg";

export interface MakerIntent {
  coin: string;
  isBuy: boolean;
  mode: OrderMode;
  nonce: number;
}

/**
 * The Smart Maker form, as typed. It lives here, not in the form, so it survives a tab switch and
 * an execution hotkey sends exactly what the form shows.
 */
export interface MakerForm {
  /** how the size is given: `usd` Notional $, `size` coins, `risk` Risk $ or `risk_pct` Risk % of equity */
  sizing: "usd" | "size" | "risk" | "risk_pct";
  usd: string;
  /** Size mode: the order's size in coins */
  coins: string;
  /** Risk $: dollars lost if the stop fills */
  risk: string;
  /** Risk % Equity: that loss as a percent of the account's equity */
  riskPct: string;
  /** the plan's prices (empty: the touch, no stop, no take-profit); cleared with the market */
  entryPx: string;
  /** the stop-loss price; the risk modes size from it */
  stop: string;
  tpPx: string;
  /** leverage the plan counts the margin at; empty: the market's own setting */
  leverage: string;
  /** ticks from the best bid / ask (0 = join) */
  offset: number;
  maxChase: string;
  slice: string;
  reduceOnly: boolean;
  shield: boolean;
  stealth: boolean;
  /** split across the valid deployers of the contract; switched off when another market is selected */
  split: boolean;
  /** Strict Zero-Overfill: never a batchModify a fill on its way could over-fill */
  strict: boolean;
  /** the shortest time between two re-quotes, in ms (50 to 10000); empty: the engine's own pace. Set in Setup, Risk & Execution */
  requoteMs?: string;
  /** urgency Normal joins the best price instead of resting a tick inside the spread; off when absent */
  joinBest?: boolean;
  /** the Toxicity Guard: off by default (src/toxicity.ts) */
  toxicity: ToxicityForm;
  stopDraft: StopDraft;
}

/** The Passive TWAP form, kept here like the Smart Maker's. */
export interface TwapForm {
  isBuy: boolean;
  usd: string;
  /** minutes */
  duration: string;
  /** seconds between slices; empty = picked by the core from the duration */
  interval: string;
  randomize: boolean;
  /** highest price to buy at / lowest to sell at; empty = none. Cleared with the market and the side. */
  priceGuard: string;
  mode: SliceMode;
  maxSpread: string;
  offset: number;
  shield: boolean;
  split: boolean;
  /** Adaptive Slice: off by default (src/adaptive.ts) */
  adaptive: AdaptiveForm;
  stopDraft: StopDraft;
}

export interface PairPulse {
  legA: string;
  legB: string;
  sameAsset: boolean;
  longSpread: boolean;
  beta: number;
  points: PairPoint[];
}

export interface Snapshot {
  link: "connecting" | "open" | "closed";
  /**
   * The engine was stopped on purpose (QUIT ENGINE in this window or another one of the desk, Ctrl+C in its console): the page shows the
   * stopped screen and asks for nothing until a socket of the desk opens again (`noteEngineQuit`).
   */
  engineStopped: boolean;
  /** a KERF runs on the desk's address again and refuses this tab: it has a new sign-in (src/signIn.ts). The stopped screen says so */
  engineSignIn: boolean;
  hello: Hello | null;
  /**
   * Counts the core sessions this page has seen. A new core (network/mode/account switch, new
   * agent, restart) knows nothing about the views this page asked it to follow (pair chart,
   * candle chart, radar filter), so they are asked again when this changes: on the first `hello`
   * of each WebSocket connection and on a `hello` whose `sessionKey` differs from the last one.
   * The periodic `hello` of the same core changes nothing, so two tabs never fight over the views.
   */
  sessionSeq: number;
  markets: Market[];
  marketByCoin: Map<string, Market>;
  mids: Record<string, number>;
  book: Book | null;
  /** when the last book frame reached the browser */
  bookAt: number;
  state: State | null;
  /** rolling samples of the selected market for the live micro-chart */
  pulse: { coin: string; points: PulsePoint[] };
  /** the last trades of the selected market (at most 200) with the core's CVD windows */
  tape: Tape;
  /** traded volume per price, from the prints this page received since it began recording (not the 200 the tape keeps) */
  volume: VolumeProfile;
  radar: Radar | null;
  radarConnected: boolean;
  /** markets matching an extension radar rule right now */
  ruleHits: RuleHit[];
  /** presets and modules of the local extension modules */
  extensions: Extensions | null;
  /** the desks that run in this process and the copy between them, as the core last listed them */
  desks: DesksFeed | null;
  /** when this page last got the list of desks (its own clock): the question of FLATTEN ALL ACCOUNTS says as of when its list is */
  desksAt: number | null;
  /** the absorptions at the touch this page has seen of the selected market, oldest first (the chart's markers; the core sends the newest sixteen) */
  absorptions: AbsorptionLog;
  /** X-Ray of the selected market: the large orders and who is behind them, the liquidation zones, the accounts. Each part keeps its identity while it does not change. */
  xray: Xray | null;
  /** the pair being built in the Pairs form, sampled by the core */
  pairPulse: PairPulse;
  /** the No-Code rules and the log of their fires, as the core last said (null until it has) */
  rules: RulesView | null;
  /** the candle chart's market and interval, with its candles (empty while no chart is shown) */
  candles: CandleFeed;
  tab: Tab;
  pairIntent: PairIntent | null;
  makerIntent: MakerIntent | null;
  makerForm: MakerForm;
  twapForm: TwapForm;
  /** execution hotkeys, switched in Setup: off by default, remembered in this browser */
  execHotkeys: boolean;
  /** this tab's connection number on the desk (`{"t": "connection"}`), null until the socket said it */
  connection: number | null;
  /** the pages connected to the desk and the one that may trade (`{"t": "ui_sessions"}`); null: an older core, or none said yet (src/sessions.ts) */
  uiSessions: UiSessions | null;
  /** a pop-out window: what the desk page it was opened from last said of itself (src/pagePass.ts); null: not a pop-out, or its page is not found */
  pagePass: PagePass | null;
}

const EXEC_HOTKEYS_KEY = "kerf.hotkeys";

function readExecHotkeys(): boolean {
  try {
    return localStorage.getItem(EXEC_HOTKEYS_KEY) === "on";
  } catch {
    return false;
  }
}

/** The dollars the TWAP form of the classic desk starts with. */
const TWAP_USD = "10000";

let snapshot: Snapshot = {
  link: "connecting",
  engineStopped: false,
  engineSignIn: false,
  hello: null,
  sessionSeq: 0,
  markets: [],
  marketByCoin: new Map(),
  mids: {},
  book: null,
  bookAt: 0,
  state: null,
  pulse: { coin: "", points: [] },
  tape: emptyTape(),
  volume: emptyVolume(),
  radar: null,
  radarConnected: false,
  ruleHits: [],
  extensions: null,
  desks: null,
  desksAt: null,
  absorptions: EMPTY_LOG,
  xray: null,
  pairPulse: { legA: "", legB: "", sameAsset: false, longSpread: true, beta: 1, points: [] },
  rules: null,
  candles: { coin: "", interval: "1m", items: [] },
  tab: "radar",
  pairIntent: null,
  makerIntent: null,
  makerForm: {
    sizing: "usd",
    usd: "1000",
    coins: "",
    risk: "100",
    riskPct: "0.5",
    entryPx: "",
    stop: "",
    tpPx: "",
    leverage: "",
    offset: 0,
    maxChase: "50",
    slice: "",
    reduceOnly: false,
    shield: true,
    stealth: false,
    split: false,
    strict: false,
    requoteMs: "",
    toxicity: { ...DEFAULT_TOXICITY },
    // DEFAULT_STOP of components/stops, spelled out: that module imports this one
    stopDraft: { on: false, mode: "pct", stop: "2", tp: "" },
  },
  twapForm: {
    isBuy: true,
    usd: TWAP_USD,
    duration: "30",
    interval: "",
    randomize: true,
    priceGuard: "",
    mode: "carry",
    maxSpread: "",
    offset: 0,
    // the default way was measured without the shield (docs/features.md, Passive TWAP)
    shield: false,
    split: false,
    adaptive: { ...DEFAULT_ADAPTIVE },
    stopDraft: { on: false, mode: "pct", stop: "2", tp: "" },
  },
  execHotkeys: readExecHotkeys(),
  connection: null,
  uiSessions: null,
  pagePass: null,
};
/** The forms as a new page has them, before the person's defaults come. */
const { makerForm: FIRST_MAKER, twapForm: FIRST_TWAP } = snapshot;

const listeners = new Set<() => void>();
let scheduled = false;

// What the components read (`useStore`) is `shown`: the snapshot itself, except in Crash Mode, where the panels of
// `SLOW_KEYS` keep what they last showed until the one slow lane repaints them together (src/crashMode.ts). Code that
// is not a panel reads the live snapshot (`getSnapshot`).
let shown: Snapshot = snapshot;
let held: Partial<Snapshot> = {};

/** Brings `shown` up to date with the snapshot: the same object normally, the slow panels held back in Crash Mode. */
function commit() {
  shown = isCrashMode() ? { ...snapshot, ...held } : snapshot;
}

const slowLane = createLane(() => {
  held = pickSlow();
  commit();
  listeners.forEach((listener) => listener());
});

function pickSlow(): Partial<Snapshot> {
  const picked: Partial<Snapshot> = {};
  for (const key of SLOW_KEYS) (picked as Record<string, unknown>)[key] = snapshot[key];
  return picked;
}

// the mode starts: the slow panels stay as they are; it ends: everything is shown as it is at once
onCrashChange(() => {
  if (isCrashMode()) {
    held = pickSlow();
    commit();
    return;
  }
  slowLane.cancel();
  held = {};
  commit();
  listeners.forEach((listener) => listener());
});

// Frame budgets per stream. The engine paces them too (book <= 25/s, radar 1/s), but a burst
// must never cost more than one update per budget here.
const BOOK_MIN_GAP_MS = 33;
const RADAR_MIN_GAP_MS = 400;

interface Gate {
  last: number;
  timer: ReturnType<typeof setTimeout> | null;
  next: (() => void) | null;
}

const gates = new Map<string, Gate>();

function dropPending(stream: string) {
  const gate = gates.get(stream);
  if (!gate) return;
  if (gate.timer !== null) clearTimeout(gate.timer);
  gate.timer = null;
  gate.next = null;
  gate.last = performance.now();
}

// runs `update` now if the budget allows, else later; only the newest pending update survives
function gated(stream: string, gapMs: number, update: () => void) {
  let gate = gates.get(stream);
  if (!gate) {
    gate = { last: -Infinity, timer: null, next: null };
    gates.set(stream, gate);
  }
  const wait = gate.last + gapMs - performance.now();
  if (wait <= 0 && gate.timer === null) {
    gate.last = performance.now();
    update();
    return;
  }
  gate.next = update;
  if (gate.timer === null) {
    const g = gate;
    g.timer = setTimeout(
      () => {
        g.timer = null;
        g.last = performance.now();
        const run = g.next;
        g.next = null;
        run?.();
      },
      Math.max(0, wait),
    );
  }
}

function notify() {
  if (!scheduled) return;
  scheduled = false;
  listeners.forEach((listener) => listener());
}

const pageHidden = () => typeof document !== "undefined" && document.hidden;

// A hidden tab gets no animation frames. Without a timer fallback nothing would render, and the
// execution sounds and alert toasts (they play from renders) would stay silent.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    // a frame or timer requested before the switch may never fire: ask again
    if (scheduled) {
      if (document.hidden) setTimeout(notify, 0);
      else requestAnimationFrame(notify);
    }
  });
}

function set(patch: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...patch };
  commit();
  // Crash Mode: what only the slow panels read waits for their lane, and a change of nothing else renders nothing now
  if (isCrashMode()) {
    const keys = Object.keys(patch);
    if (keys.some(isSlowKey)) slowLane.mark();
    if (keys.every(isSlowKey)) return;
  }
  // coalesce bursts into one render per animation frame (hidden tab: per timer tick, ~1/s)
  if (!scheduled) {
    scheduled = true;
    if (pageHidden()) setTimeout(notify, 0);
    else requestAnimationFrame(notify);
  }
}

/**
 * What tells one core session from another in a `hello`: session id (start time, so a restart with
 * identical settings counts), network, modes, account, agent, builder, and the dexs loaded so far.
 * A new core loads its markets just after its first `hello`; views asked for before that are
 * refused as unknown markets, so they are asked again once the dexs show up.
 */
function sessionKey(hello: Hello): string {
  const dexs = (hello.dexs ?? []).map((d) => d.name).join(",");
  return [hello.session ?? "", hello.network, hello.exec_mode, hello.requested_mode, hello.account ?? "", hello.agent ?? "", hello.builder?.address ?? "", dexs].join("|");
}

// an older core sends no split orders, TWAPs or protectors (and no spot wallet, tape or journal:
// those are optional wherever they are read)
function withDefaults(state: State): State {
  const card = state.session.scorecard;
  // an order's owner by its task ("engine#5" is the ladder #5: "ladder#5"), as every list of the page reads it (placement.ts)
  return withTaskOwners({
    ...state,
    // why a market cannot be traded now stands in a dozen places: the core's code is put in words here, once
    stale: state.stale && Object.fromEntries(Object.entries(state.stale).map(([coin, why]) => [coin, plainWords(why)])),
    routers: state.routers ?? [],
    twaps: state.twaps ?? [],
    entries: state.entries ?? [],
    icebergs: state.icebergs ?? [],
    protectors: state.protectors ?? [],
    reverses: state.reverses ?? [],
    session: { ...state.session, scorecard: { ...card, twap_saved_usd: card.twap_saved_usd ?? 0, twap_saved_bps: card.twap_saved_bps ?? null, twap_usd: card.twap_usd ?? 0 } },
  });
}

/** Pushes of the core that a module outside this file listens for (the saved settings): by their tag. */
const pushHandlers = new Map<string, (message: Record<string, unknown>) => void>();

export function onPush(tag: string, handler: (message: Record<string, unknown>) => void): void {
  pushHandlers.set(tag, handler);
}

function connect() {
  linkPage();
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  // the desk page itself says so (`?page=1`): the core counts pages, not a page's side sockets or pop-out windows
  const page = new URLSearchParams(location.search).has("pop") ? "" : "?page=1";
  const socket = transport.socket(`${scheme}://${location.host}/ws${page}`);
  // the first `hello` on a connection always starts a new session: KERF may have restarted, or
  // this page was dropped for falling behind
  let session: string | null = null;
  // a core that hangs closes nothing: a socket that is open and silent is dropped here (src/silence.ts)
  const watch = silenceWatch(Date.now());
  let looking: ReturnType<typeof setInterval> | undefined;
  let over = false;
  // a socket that ends without ever opening was refused, or nothing listens: `lookForEngine` tells which
  let opened = false;
  socket.onopen = () => {
    if (over) return;
    opened = true;
    failedTries = 0;
    watch.heard(Date.now());
    looking = setInterval(() => {
      if (!watch.look(Date.now()) || transport.quiet || engineQuit || quitExpected()) return;
      for (const give of [...unanswered]) give();
      lost();
      socket.close?.();
    }, LOOK_MS);
    // a new engine (or the same one back): what QUIT ENGINE silenced is asked again
    engineQuit = false;
    forgetQuit();
    set({ link: "open", engineStopped: false, engineSignIn: false });
    // a tab left on the stopped screen of the engine before this one comes back with it
    sayEngineUp();
  };
  const lost = () => {
    if (over) return;
    over = true;
    clearInterval(looking);
    // the window count belongs to the connection that is gone: the next socket says it again
    set({ link: "closed", uiSessions: null, connection: null });
    connectionId = null;
    sayPage();
    // After a confirmed QUIT ENGINE nothing listens on the port until KERF is started again, and a browser logs every attempt at a closed
    // port as an error: the page does not knock once a second, it looks again when someone comes back to it (`awaitEngine`).
    // A window that did not ask for the quit itself reads it here: another window of the desk said a quit is on its way (`quitExpected`),
    // so the connection that just ended is the engine stopping, not a crash to retry.
    const next = () => {
      if (quitExpected()) noteEngineQuit();
      if (engineQuit) awaitEngine();
      else connect();
    };
    if (quitExpected()) noteEngineQuit();
    // the socket never opened: a KERF that was started again refuses this tab (its sign-in is new), and the page says that, not "stopped"
    if (!opened) {
      failedTries += 1;
      if (looksOnTry(failedTries, engineQuit)) {
        lookForEngine((path) => transport.fetch(path)).then(
          (look) => {
            if (look === "signin") noteNewSignIn();
            else if (snapshot.engineSignIn && look !== "up") set({ engineSignIn: false });
          },
          () => {},
        );
      }
    }
    setTimeout(next, engineQuit ? 0 : 1000);
  };
  socket.onclose = lost;
  socket.onmessage = (event) => {
    // what a dropped connection still delivers is older than what the next one says
    if (over) return;
    watch.heard(Date.now());
    const message = JSON.parse(event.data as string);
    switch (message.t) {
      case "connection":
        // this tab's number on the desk: its chart requests carry it, so each tab keeps its own
        connectionId = typeof message.id === "number" ? message.id : null;
        set({ connection: connectionId });
        sayPage();
        break;
      case "engine_quit":
        // the engine says it is stopping on purpose (QUIT ENGINE in any window of the desk, Ctrl+C in its console): this window goes quiet now
        noteEngineQuit();
        break;
      case "ui_sessions":
        // how many windows of the desk are open and which one may trade (an older core never sends it)
        set({ uiSessions: parseUiSessions(message as Record<string, unknown>) });
        sayPage();
        break;
      case "hello": {
        const hello = message as Hello;
        const key = sessionKey(hello);
        const fresh = key !== session;
        session = key;
        const first = snapshot.hello === null;
        const before = windowShows(snapshot.hello) ?? deskOfTab();
        const now = windowShows(hello);
        // the candles of the other network are other prices: they never stay over a restart
        const moved = snapshot.hello !== null && snapshot.hello.network !== hello.network;
        set(fresh ? { hello, sessionSeq: snapshot.sessionSeq + 1 } : { hello });
        keepDeskOfTab(now);
        if (deskMoved(before, now) !== null) {
          // a page that comes back on another desk brings nothing of its form there; one that saw the desk go keeps the side and the kind of the order
          if (first) formsAnew();
          sizesAnew();
        }
        // follow the candle chart on screen again, or it stays frozen
        if (fresh && snapshot.candles.coin) followAgain(moved);
        break;
      }
      case "theme":
        // the desk's look (kerf-theme.toml): applied at once, in every window; a core without the feature never sends it
        receiveTheme(message);
        break;
      case "markets": {
        const markets = message.markets as Market[];
        set({ markets, marketByCoin: new Map(markets.map((m) => [m.coin, m])) });
        // these are the markets of the core whose hello is on screen: the charts that waited for them are asked now
        marketsSession = { session: snapshot.hello?.session ?? null, at: performance.now() };
        wakeListWaiters();
        break;
      }
      case "mids":
        set({ mids: message.mids as Record<string, number> });
        break;
      case "book": {
        const book = message as Book;
        const at = performance.now();
        // this book is the connected core's own: what is measured against a book (the ticket's BOOK IMPACT) is asked from now on
        bookSession = { session: snapshot.hello?.session ?? null, coin: book.coin };
        // a new market is shown at once; the same market is held to the frame budget
        if (snapshot.book?.coin !== book.coin) {
          dropPending("book"); // a held frame of the previous market must not land after this one
          set({ book, bookAt: at });
        } else {
          gated("book", BOOK_MIN_GAP_MS, () => set({ book, bookAt: at }));
        }
        break;
      }
      case "state": {
        const state = withDefaults(message as State);
        applyCoreCrash(state.crash_mode);
        // the chart's absorption markers: what the page has seen of this market
        const absorptions = mergeAbsorptions(snapshot.absorptions, state.micro);
        if (snapshot.state && snapshot.state.selected.coin !== state.selected.coin) {
          set({
            state,
            // the order entry goes along with the desk's market, unless its chip keeps it where it is
            ...(ticketStays() ? {} : forNextMarket(snapshot)),
            // the old market's prints go; the new market's tape_init may have come first
            tape: snapshot.tape.coin === state.selected.coin ? snapshot.tape : emptyTape(),
            volume: snapshot.volume.coin === state.selected.coin ? snapshot.volume : emptyVolume(),
            absorptions,
          });
        } else {
          set(absorptions === snapshot.absorptions ? { state } : { state, absorptions });
        }
        break;
      }
      case "pulse_init":
        set({ pulse: { coin: message.coin as string, points: (message.points as PulsePoint[]).slice(-PULSE_KEEP) } });
        break;
      case "pulse": {
        const current = snapshot.pulse;
        const point = message.p as PulsePoint;
        if (current.coin !== message.coin) {
          set({ pulse: { coin: message.coin as string, points: [point] } });
        } else {
          const points = current.points.length >= PULSE_KEEP ? current.points.slice(1) : current.points.slice();
          points.push(point);
          set({ pulse: { coin: current.coin, points } });
        }
        break;
      }
      case "tape_init":
        set({
          tape: tapeInit(message.coin as string, message.prints as TapePrint[] | undefined, message.cvd as Cvd | undefined),
          // a new tape is a new recording: what was heard before it is not carried over
          volume: volumeInit(message.coin as string, message.prints as TapePrint[] | undefined),
        });
        break;
      case "tape":
        // at most 5 a second from the core; the buffer drops its oldest prints, it never grows
        set({
          tape: tapeAppend(snapshot.tape, message.coin as string, message.prints as TapePrint[] | undefined, message.cvd as Cvd | undefined),
          volume: volumeAppend(snapshot.volume, message.coin as string, message.prints as TapePrint[] | undefined),
        });
        break;
      case "radar": {
        // the carry rows come next to the snapshot, not inside it
        const carry = message.carry as Radar["carry"];
        const radar = carry ? { ...(message.radar as Radar), carry } : (message.radar as Radar);
        const connected = Boolean(message.connected);
        const hits = (message.rule_hits as RuleHit[] | undefined) ?? [];
        // an unchanged empty list keeps its identity (no re-render of the hit strip)
        const ruleHits = hits.length === 0 && snapshot.ruleHits.length === 0 ? snapshot.ruleHits : hits;
        gated("radar", RADAR_MIN_GAP_MS, () => set({ radar, radarConnected: connected, ruleHits }));
        break;
      }
      case "crash":
        // the core says the mode started or ended: no wait for the next state
        applyCoreCrash(message as unknown as CrashModeView);
        break;
      case "extensions":
        set({ extensions: { presets: message.presets, modules: message.modules, rules: message.rules } as Extensions });
        break;
      case "desks":
        set({ desks: parseDesks(message), desksAt: Date.now() });
        break;
      case "xray":
        set({ xray: mergeXray(snapshot.xray, message as unknown as Xray) });
        break;
      case "top_traders":
        // Top traders (opt-in, X-Ray): the view has a cell of its own (src/topTradersCell.ts), so the page's store does not change for it
        receiveTopTraders(message);
        break;
      case "rules": {
        // the push is the answer of `GET /api/rules` with its message tag
        const { t: _tag, ...view } = message;
        set({ rules: view as unknown as RulesView });
        break;
      }
      case "pair_pulse_init":
        set({
          pairPulse: {
            legA: message.leg_a as string,
            legB: message.leg_b as string,
            sameAsset: Boolean(message.same_asset),
            longSpread: message.long_spread !== false,
            beta: (message.beta as number) ?? 1,
            points: ((message.points as PairPoint[]) ?? []).slice(-PULSE_KEEP),
          },
        });
        break;
      case "pair_pulse": {
        const current = snapshot.pairPulse;
        if (current.legA !== message.leg_a || current.legB !== message.leg_b) break;
        const points = current.points.length >= PULSE_KEEP ? current.points.slice(1) : current.points.slice();
        points.push(message.p as PairPoint);
        set({ pairPulse: { ...current, points } });
        break;
      }
      case "candles_init":
        // another tab's chart: every tab hears every chart's history
        if (!ownsCandles(snapshot.candles, message)) break;
        // what the core says of the history (loading, answered, failed) is what tells an empty chart from a waiting one
        set({ candles: { coin: snapshot.candles.coin, interval: snapshot.candles.interval, ...takeInit(snapshot.candles, message, Date.now(), INTERVAL_MS[snapshot.candles.interval]) } });
        break;
      case "candle": {
        // the candle being built, and the one before it so a close between two pushes is kept
        const current = snapshot.candles;
        if (current.coin !== message.coin || current.interval !== message.interval) break;
        const items = current.items.slice();
        for (const candle of (message.cs as Candle[]) ?? []) {
          const last = items[items.length - 1];
          if (!last || candle.t > last.t) items.push(candle);
          else {
            const index = items.findIndex((c) => c.t === candle.t);
            if (index >= 0) items[index] = candle;
          }
        }
        set({ candles: { ...current, items: items.length > CANDLES_KEEP ? items.slice(-CANDLES_KEEP) : items } });
        break;
      }
      default:
        pushHandlers.get(message.t as string)?.(message as Record<string, unknown>);
    }
  };
}

/**
 * The core whose `markets` the page last heard (its hello's `session`), or null before any. A new core (the LIVE lock closed or opened, another
 * network or account) says hello first and lists its markets a moment later; until then the markets in `marketByCoin` are the core's before it.
 */
let marketsSession: { session: unknown; at: number } | null = null;

/** How long a chart waits for a market the core's list does not hold before it asks anyway (the core's own refusal is then shown). */
const LIST_FUSE_MS = 3000;

/**
 * Whether the connected core lists `coin`. `session`: the core a further connection said hello to (the desk's own hello when left out).
 * A candle watch for a market the core does not know is refused (HTTP 400, "unknown market"): nothing asks for one before this is true.
 */
export function coreLists(coin: string, session?: unknown): boolean {
  const current = session !== undefined && session !== null ? session : (snapshot.hello?.session ?? null);
  return marketsSession !== null && marketsSession.session === current && snapshot.marketByCoin.has(coin);
}

/**
 * The core (its hello's `session`) that sent the book on screen, and that book's market. A new core - the LIVE lock was opened or closed, another
 * network or account - has no book of a market until its own subscription answers; the book on screen is then still the core's before it.
 */
let bookSession: { session: unknown; coin: string } | null = null;

/** When (`performance.now()`) the connected core listed its markets; null while it has not. */
export function coreListedAt(): number | null {
  return marketsSession !== null && marketsSession.session === (snapshot.hello?.session ?? null) ? marketsSession.at : null;
}

/**
 * Whether the connected core lists `coin` and has sent its book. What the core measures against the book (the ticket's BOOK IMPACT, asked once a
 * second) is refused before that: nothing asks for it until this is true.
 */
export function coreHasBook(coin: string): boolean {
  return coreLists(coin) && bookSession !== null && bookSession.coin === coin && bookSession.session === (snapshot.hello?.session ?? null);
}

interface ListWaiter {
  coin: string;
  session: unknown;
  ready: () => void;
  fuse: number;
}
const listWaiters = new Set<ListWaiter>();

function fireListWaiter(waiter: ListWaiter): void {
  if (!listWaiters.delete(waiter)) return;
  window.clearTimeout(waiter.fuse);
  waiter.ready();
}

/** A market the core's list lacks gets a fuse once the list is there: it is asked for anyway after a while, so a market that does not exist says so. */
function armListFuse(waiter: ListWaiter): void {
  window.clearTimeout(waiter.fuse);
  const current = waiter.session !== undefined && waiter.session !== null ? waiter.session : (snapshot.hello?.session ?? null);
  if (marketsSession !== null && marketsSession.session === current) waiter.fuse = window.setTimeout(() => fireListWaiter(waiter), LIST_FUSE_MS);
}

function wakeListWaiters(): void {
  for (const waiter of [...listWaiters]) {
    if (coreLists(waiter.coin, waiter.session)) fireListWaiter(waiter);
    else armListFuse(waiter);
  }
}

/**
 * Calls `ready` once, as soon as the connected core lists `coin` (at once when it already does), and returns what cancels the wait. No retry:
 * the one call is made when the `markets` of the core arrive, or, for a market that list does not hold, a few seconds after they did.
 */
export function onCoreLists(coin: string, ready: () => void, session?: unknown): () => void {
  if (coreLists(coin, session)) {
    ready();
    return () => {};
  }
  const waiter: ListWaiter = { coin, session, ready, fuse: 0 };
  listWaiters.add(waiter);
  armListFuse(waiter);
  return () => {
    window.clearTimeout(waiter.fuse);
    listWaiters.delete(waiter);
  };
}

// Candle watch requests are serialized: a chart switching markets sends "stop" and then the new
// market back to back, and over two connections they could reach the core in the opposite order
// (feed stopped while the new chart waits for it).
let candleWatches: Promise<unknown> = Promise.resolve();
/** this tab's connection number on the desk (`{"t": "connection"}`), once the socket said it */
let connectionId: number | null = null;
// the desk page's side of its windows' link, and whether this load of the page has made the link (`linkPage`, below). Declared here, above the
// module's own first `connect()`: that call reaches them
let pageSaid: ReturnType<typeof pageSide> | null = null;
let pageLinked = false;
// a pop-out window: when it asked for its page, and when the page last said anything of itself (`pageAwaited`, src/pagePass.ts)
let pageAskedAt: number | null = null;
let pageHeardAt: number | null = null;
/** cancels the watch that waits for the core's markets (only the newest ask matters) */
let waitingWatch: (() => void) | null = null;

function sendCandleWatch(coin: string | null, interval: CandleInterval): Promise<unknown> {
  const request = candleWatches.then(() => post("/api/candles/watch", connectionId === null ? { coin, interval } : { coin, interval, connection: connectionId }));
  candleWatches = request.catch(() => {});
  return request;
}

/**
 * The watch of the chart on screen. It is not sent for a market the connected core has not listed yet (a core that just started says hello
 * and lists its markets a moment later: the request would be refused, "unknown market"): it is sent once, when they are there. A stop goes at once.
 * A newer ask replaces one that waits; the waiting one then resolves with nothing.
 */
function postCandleWatch(coin: string | null, interval: CandleInterval): Promise<unknown> {
  waitingWatch?.();
  waitingWatch = null;
  if (!coin || coreLists(coin)) return sendCandleWatch(coin, interval);
  return new Promise<unknown>((resolve, reject) => {
    const cancel = onCoreLists(coin, () => {
      waitingWatch = null;
      sendCandleWatch(coin, interval).then(resolve, reject);
    });
    waitingWatch = () => {
      cancel();
      resolve(undefined);
    };
  });
}

/** `null` as the coin stops the feed */
export function watchCandles(coin: string | null, interval: CandleInterval) {
  if (!coin) set({ candles: { coin: "", interval, items: [] } });
  else if (snapshot.candles.coin !== coin || snapshot.candles.interval !== interval) set({ candles: { coin, interval, items: [], history: "loading", asked: Date.now() } });
  return postCandleWatch(coin, interval);
}

/**
 * A core that started knows no watch: the chart on screen asks it again, and its candles stay until the new history is there (`moved`: the other
 * network's candles do not). A refused ask is said on the feed, so that the chart asks again by itself.
 */
function followAgain(moved: boolean): void {
  const { coin, interval } = snapshot.candles;
  const asked = Date.now();
  set({ candles: { ...snapshot.candles, ...(moved ? { items: [], whole: false } : {}), ...askedAgain(asked) } });
  postCandleWatch(coin, interval).catch((error: Error) => {
    const now = snapshot.candles;
    if (now.coin === coin && now.interval === interval && now.asked === asked) set({ candles: { ...now, history: "failed", why: error.message } });
  });
}

/** The chart's history is asked for again (Retry, or the chart by itself): the time it has to answer starts over, candles on show stay. */
export function retryCandles(coin: string, interval: CandleInterval) {
  const held = snapshot.candles.coin === coin && snapshot.candles.interval === interval ? snapshot.candles : { items: [] };
  set({ candles: { ...held, coin, interval, ...askedAgain(Date.now()) } });
  return postCandleWatch(coin, interval);
}

export function setTab(tab: Tab) {
  set({ tab });
}

export function setMakerForm(patch: Partial<MakerForm>) {
  snapshot = { ...snapshot, makerForm: { ...snapshot.makerForm, ...patch } };
  commit();
  // told at once, not on the next frame like set(): a typed character has to be back in its
  // field within the same event, or React restores the old text and the caret jumps
  listeners.forEach((listener) => listener());
}

/**
 * The forms as the next market gets them. A size in coins was the last market's: 10 HYPE for $641 became 10 BTC for $602,455 with the button ready.
 * It is emptied, dollars and risk stay. So are a split, a Price Guard and every price: they were set for the market before, the price of the exchange stop
 * too (its switch stays on and its field is empty, so nothing goes out until a price is typed). A distance in percent holds for any market.
 */
export function forNextMarket(s: Pick<Snapshot, "makerForm" | "twapForm">): Pick<Snapshot, "makerForm" | "twapForm"> {
  return {
    makerForm: { ...s.makerForm, split: false, coins: "", entryPx: "", stop: "", tpPx: "", stopDraft: withoutStopPrice(s.makerForm.stopDraft) },
    twapForm: { ...s.twapForm, split: false, priceGuard: "", stopDraft: withoutStopPrice(s.twapForm.stopDraft) },
  };
}

/**
 * The prices of the ticket's stop have served: the order they were typed for has gone, or its position is closed. They were those of one entry, and
 * stayed switched on for the next one ($46,750 stood on Market after Flatten all). The stop goes back to percent and its switch stays. `sent`: the
 * form that has gone; prices typed since, or an order of another form (an X-ray's), change nothing here.
 */
export function stopPricesSpent(sent?: Pick<MakerForm, "entryPx" | "stop" | "tpPx" | "stopDraft" | "reduceOnly">) {
  const now = snapshot.makerForm;
  // an order that only reduces carries no stop: the prices still wait for the entry they were typed for
  if (sent?.reduceOnly) return;
  if (sent && (sent.entryPx !== now.entryPx || sent.stop !== now.stop || sent.tpPx !== now.tpPx || sent.stopDraft.stop !== now.stopDraft.stop || sent.stopDraft.mode !== now.stopDraft.mode)) return;
  if (now.entryPx !== "" || now.stop !== "" || now.tpPx !== "" || now.stopDraft.mode === "px") setMakerForm({ entryPx: "", stop: "", tpPx: "", stopDraft: stopByDistance(now.stopDraft) });
  if (!sent && snapshot.twapForm.stopDraft.mode === "px") setTwapForm({ stopDraft: stopByDistance(snapshot.twapForm.stopDraft) });
}

const DESK_OF_TAB_KEY = "kerf.formDesk";
/** The desk the tab's kept size (src/formKept.ts) was typed on: the desk may have gone to another one while the page loaded again. */
function deskOfTab(): string | null {
  try {
    return tabStorage()?.getItem(DESK_OF_TAB_KEY) ?? null;
  } catch {
    return null;
  }
}
function keepDeskOfTab(desk: string | null) {
  try {
    if (desk !== null) tabStorage()?.setItem(DESK_OF_TAB_KEY, desk);
  } catch {
    // a browser that keeps nothing keeps no size either
  }
}

const sizeListeners = new Set<() => void>();
let anew = false;
/** Whether this page has started its sizes anew: what a reload had kept is of another desk then. */
export const sizesWereAnew = (): boolean => anew;
/** A form that keeps a size of its own hears here that it starts anew. */
export function onSizesAnew(listener: () => void): () => void {
  sizeListeners.add(listener);
  return () => void sizeListeners.delete(listener);
}
/**
 * The desk has gone to another mode, network or account: every size starts as a new page starts it, with the person's defaults. $50,000 typed on a Paper
 * account is not a size of the real one, where one press would send it. The side and the kind of the order stay.
 */
function sizesAnew() {
  anew = true;
  const { sizing, usd, risk, riskPct } = makerFormPatch(currentTrading());
  resetSizeFit();
  setMakerForm({ sizing, usd, risk, riskPct, coins: "", slice: "" });
  setTwapForm({ usd: TWAP_USD });
  sizeListeners.forEach((listener) => listener());
}

function formsAnew() {
  allAnew();
  setMakerForm({ ...FIRST_MAKER, ...makerFormPatch(currentTrading()) });
  setTwapForm(FIRST_TWAP);
}

/** The order entry has moved to another market by its chip (src/linkStore.ts). */
export function ticketMoved() {
  const { makerForm, twapForm } = forNextMarket(snapshot);
  setMakerForm(makerForm);
  setTwapForm(twapForm);
}

/** Whether the order entry stays on its market while the desk selects another: said by src/linkStore.ts, which holds the chips. */
let ticketStays = () => false;
export function whenTicketStays(answer: () => boolean) {
  ticketStays = answer;
}

/** The whole Smart Maker form, as another page of the desk has it (a pop-out takes the desk page's). */
export function replaceMakerForm(form: MakerForm) {
  snapshot = { ...snapshot, makerForm: form };
  commit();
  listeners.forEach((listener) => listener());
}

/**
 * The desk page's form for a window whose ticket stands on another market: its settings and its size in dollars or risk; the coins, the prices,
 * the stop and the leverage were given for that page's market, and stay the window's own.
 */
export function formElsewhere(desk: MakerForm, own: MakerForm): MakerForm {
  const { entryPx, stop, tpPx, coins, leverage, stopDraft } = own;
  return { ...desk, entryPx, stop, tpPx, coins, leverage, stopDraft, split: false, sizing: desk.sizing === "size" ? own.sizing : desk.sizing };
}

export function setTwapForm(patch: Partial<TwapForm>) {
  snapshot = { ...snapshot, twapForm: { ...snapshot.twapForm, ...patch } };
  commit();
  // at once, for the same reason
  listeners.forEach((listener) => listener());
}

// the switch is changed in another window of the desk: this one follows
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === EXEC_HOTKEYS_KEY) set({ execHotkeys: event.newValue === "on" });
  });
}

export function setExecHotkeys(on: boolean) {
  try {
    localStorage.setItem(EXEC_HOTKEYS_KEY, on ? "on" : "off");
  } catch {
    // the switch still works for this page
  }
  set({ execHotkeys: on });
}

export function openPair(legA: string, legB: string, long: boolean, kind?: PairKind) {
  set({ pairIntent: { legA, legB, long, kind, nonce: Date.now() }, tab: "pairs" });
}

export function openMaker(coin: string, isBuy: boolean, mode: OrderMode = "maker") {
  post("/api/select", { coin }).catch(() => {});
  set({ makerIntent: { coin, isBuy, mode, nonce: Date.now() }, tab: "smart" });
}

export function openGuard(coin: string) {
  post("/api/select", { coin })
    .then(() => post("/api/guard/watch", { coin, on: true }))
    .catch(() => {});
  set({ tab: "guard" });
}

// click-to-fill (src/priceTarget.ts): a price picked in the book or on a chart goes to the field that waits for a price of that market

/** The label of the field a click on a price of `coin` goes to, or null. */
export function usePriceTargetLabel(coin: string): string | null {
  return useSyncExternalStore(subscribePriceTarget, () => priceTargetFor(coin)?.label ?? null);
}

// highlights an element; the forced reflow restarts the animation if it is already running
export function flash(element: HTMLElement | null | undefined) {
  if (!element) return;
  element.classList.remove("flash");
  void element.offsetWidth;
  element.classList.add("flash");
}

/** Gives a price of `coin` to the field that waits for one of that market; its label, or null: none waits, or it is on another market. */
export function sendPrice(px: string, coin: string): string | null {
  const target = priceTargetFor(coin);
  if (!target) return null;
  target.set(px);
  flash(target.element);
  return target.label;
}

connect();
// the page watches its own frames: slow ones for a stretch start Crash Mode even if the core did not say so
startFrameWatch();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStore<T>(selector: (snapshot: Snapshot) => T): T {
  return useSyncExternalStore(subscribe, () => selector(shown));
}

export function getSnapshot(): Snapshot {
  return snapshot;
}

/** The desk this window is on, in the words an entry says it with (`windowShows`): a question that holds an order is of one desk (src/askedOn.ts). */
export const deskShown = (): string | null => windowShows(shown.hello);
/** The desk as the core has said it last: it is ahead of what is on screen until the next frame. */
export const deskNow = (): string | null => windowShows(snapshot.hello);
/** The press an order belongs to (`currentPress`) and the desk it is made up for, taken before anything is awaited: `post` sends it to no other desk. */
export function pressOnDesk(): Press {
  const by = currentPress();
  by.desk = deskShown();
  return by;
}
export const useDeskShown = (): string | null => useStore((s) => windowShows(s.hello));

/** Hears every change of the store, for what lives outside React (a layout kept in step with another window). */
export function subscribeStore(listener: () => void): () => void {
  return subscribe(listener);
}

/** A pop-out window is a part of the desk page, not a second window of it: it never counts as one and never carries the connection header. */
function isPopWindow(): boolean {
  try {
    return /[?&]pop=/.test(location.search);
  } catch {
    return false;
  }
}

// A pop-out window and its desk page (src/pagePass.ts, v1.3.1). A desk page says its connection number and whether it is view-only to the
// windows opened from it; a window takes the word of its own page, carries that page's number on its requests and is view-only with it.

/** Once per page load: a desk page starts to answer its windows, a pop-out window asks for its page. Nothing where the browser has no channel. */
function linkPage(): void {
  if (pageLinked) return;
  pageLinked = true;
  let channel: BroadcastChannel;
  try {
    if (typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel(pageChannelName(location.port));
  } catch {
    return;
  }
  if (isPopWindow()) {
    const mine = pageOf(location.search);
    if (mine === null) return;
    channel.onmessage = (event) => {
      const pass = passHeard(mine, event.data);
      if (!pass) return;
      pageHeardAt = Date.now();
      set({ pagePass: pass });
    };
    pageAskedAt = Date.now();
    channel.postMessage({ t: "who" } satisfies PageMessage);
    return;
  }
  let kept: string | null = null;
  try {
    kept = sessionStorage.getItem(PAGE_TOKEN_KEY);
  } catch {
    kept = null;
  }
  pageSaid = pageSide(kept, {
    post: (message) => channel.postMessage(message),
    now: () => ({ connection: connectionId, viewOnly: sessionRole(snapshot.uiSessions, connectionId) === "view-only" }),
    save: (token) => {
      try {
        sessionStorage.setItem(PAGE_TOKEN_KEY, token);
      } catch {
        // a browser that keeps nothing: the token lives for this load of the page
      }
    },
    later: (run, ms) => void setTimeout(run, ms),
  });
  channel.onmessage = (event) => pageSaid?.heard(event.data);
  // a tab that loads again or closes: its windows hold their entries until the page that comes back names its number
  window.addEventListener("pagehide", () => pageSaid?.leave());
}

/** A desk page tells its windows its connection number and its role: on every change of either. */
function sayPage(): void {
  pageSaid?.say();
}

/**
 * The token a window opened from here carries in its address: this page's own, or, in a pop-out window that opens another one, the token of
 * the page it belongs to itself. Null before the page is linked, and where there is no channel.
 */
export function pageTokenNow(): string | null {
  if (isPopWindow()) {
    try {
      return pageOf(location.search);
    } catch {
      return null;
    }
  }
  return pageSaid?.token() ?? null;
}

/** What this window is among the windows of the desk, now (src/sessions.ts). */
export function sessionRoleNow(): SessionRole {
  return sessionRole(snapshot.uiSessions, snapshot.connection, isPopWindow(), snapshot.pagePass);
}

/**
 * Whether this window may NOT trade because another one holds the control. Anything that sends a request by itself (a
 * client-side trigger that fires with nobody pressing anything: an alert that runs an action, a drawing that places an order)
 * asks first and sends nothing while this is true; what a person presses is sent, and the core's HTTP 409 is the answer.
 */
export function isViewOnly(): boolean {
  return sessionRoleNow() === "view-only";
}

/** This window's role, for a component: it renders again when the core says another window came or went. */
export function useSessionRole(): SessionRole {
  const sessions = useStore((s) => s.uiSessions);
  const connection = useStore((s) => s.connection);
  const page = useStore((s) => s.pagePass);
  return sessionRole(sessions, connection, isPopWindow(), page);
}

/** The last time a view-only refusal was told in a toast: one per burst, not one per request. */
let viewOnlyToldAt = 0;

/**
 * Makes this window the controller: the core pushes the new `ui_sessions` to every window. From a pop-out window it is the window's page that
 * takes the control (the window is a part of it). Rejects like `post`.
 */
export function takeControl(): Promise<void> {
  const mine = isPopWindow() ? (snapshot.pagePass?.connection ?? null) : connectionId;
  if (mine === null) return Promise.reject(new Error("This window has no connection to the desk yet"));
  return post(TAKEOVER_ROUTE, { connection: mine }).then(() => undefined);
}

/**
 * QUIT ENGINE was confirmed: the engine answered that it is stopping, or dropped its connection while the request was out. Until a socket of
 * the desk opens again (a new engine) the page asks it for nothing: the desk unmounts behind the stopped screen, and what unmounts with it
 * (a chart stops watching its candles, a poll takes its last turn) would only be refused by an engine that is stopping - an HTTP 400 in the
 * browser's log at the moment of a clean quit. A request made in that time rejects here, with no call made.
 */
let engineQuit = false;
const ENGINE_QUIT = "The engine has quit: start KERF again to come back";
/** The tries of the socket that ended without opening, in a row (see `looksOnTry`). */
let failedTries = 0;

/**
 * A KERF runs on the desk's address and refuses this tab: it was started again, and its sign-in is new. The page stops knocking (every try is
 * a refusal in the browser's log) and its stopped screen says where the new sign-in comes from; it looks again when the tab comes back into
 * view, as after a quit. A browser that gets the new sign-in (the app opens the desk, `kerf attach`) lets this tab in at that look.
 */
function noteNewSignIn(): void {
  engineQuit = true;
  if (!snapshot.engineStopped || !snapshot.engineSignIn) set({ engineStopped: true, engineSignIn: true });
}

/**
 * The engine has stopped on purpose (see `engineQuit`): from here the page asks it for nothing, and the stopped screen takes the place of
 * whatever this window shows (the desk, a pop-out, the wallet page). Said by the engine itself on the socket (`engine_quit`), by the answer
 * to this window's own QUIT ENGINE, or by a connection that ends while a quit is expected (`quitExpected`).
 */
function noteEngineQuit(): void {
  if (engineQuit && snapshot.engineStopped) return;
  engineQuit = true;
  set({ engineStopped: true });
}

/**
 * What the windows of this desk (same origin) tell each other about a quit. The engine tells every window it still reaches; these two reach
 * the ones it does not (a socket that is reconnecting, a frame that was never read): a BroadcastChannel, and the same word under a
 * localStorage key - a flag every window can read at the moment its own connection ends, and a `storage` event where there is no channel.
 * "quitting": the request is out. "quit": the engine confirmed. "cancel": it refused, nothing stops.
 */
const ENGINE_QUIT_CHANNEL = "kerf-engine-quit";
const ENGINE_QUIT_KEY = "kerf.engineQuit";
type QuitWord = "quitting" | "quit" | "cancel";
/** How long a quit that was announced stands for a connection that ends: the engine finishes its requests (10 s at most) and cancels its orders first. */
const QUIT_EXPECTED_MS = 30_000;
let quitExpectedUntil = 0;

function hearQuit(word: unknown, at = Date.now()): void {
  if (word === "cancel") quitExpectedUntil = 0;
  else if (word === "quitting" || word === "quit") quitExpectedUntil = Math.max(quitExpectedUntil, at + QUIT_EXPECTED_MS);
}

/** The word and its time as the flag keeps them (null: no flag, or not one of ours). */
function readQuitFlag(raw: string | null): { word: QuitWord; at: number } | null {
  if (!raw) return null;
  try {
    const flag = JSON.parse(raw) as { word?: unknown; at?: unknown };
    if ((flag.word === "quitting" || flag.word === "quit") && typeof flag.at === "number" && Number.isFinite(flag.at)) return { word: flag.word, at: flag.at };
  } catch {
    // not ours
  }
  return null;
}

/** Whether a quit of this desk's engine was announced a moment ago, by this window or another one. */
function quitExpected(): boolean {
  const now = Date.now();
  if (now < quitExpectedUntil) return true;
  try {
    const flag = readQuitFlag(localStorage.getItem(ENGINE_QUIT_KEY));
    return flag !== null && now - flag.at < QUIT_EXPECTED_MS && flag.at <= now + 1000;
  } catch {
    return false;
  }
}

function sayQuit(word: QuitWord): void {
  hearQuit(word);
  // the flag first: a window whose connection ends before the word reaches it reads it there
  try {
    if (word === "cancel") localStorage.removeItem(ENGINE_QUIT_KEY);
    else localStorage.setItem(ENGINE_QUIT_KEY, JSON.stringify({ word, at: Date.now() }));
  } catch {
    // no storage: the channel and the engine's own word still say it
  }
  if (typeof BroadcastChannel !== "function") return;
  try {
    const channel = new BroadcastChannel(ENGINE_QUIT_CHANNEL);
    channel.postMessage(word);
    channel.close();
  } catch {
    // no channel in this browser: the flag says it
  }
}

/** An engine answers again: the quit before it is over, for this window and (the flag) for the ones opened next. */
function forgetQuit(): void {
  quitExpectedUntil = 0;
  try {
    if (localStorage.getItem(ENGINE_QUIT_KEY) !== null) localStorage.removeItem(ENGINE_QUIT_KEY);
  } catch {
    // no storage
  }
}

if (typeof window !== "undefined") {
  try {
    if (typeof BroadcastChannel === "function") new BroadcastChannel(ENGINE_QUIT_CHANNEL).onmessage = (event) => hearQuit(event.data);
  } catch {
    // no channel in this browser: the flag and its storage event say it
  }
  window.addEventListener("storage", (event) => {
    if (event.key !== ENGINE_QUIT_KEY) return;
    const flag = readQuitFlag(event.newValue);
    // the flag was removed: the quit was refused, or an engine answers again
    if (flag) hearQuit(flag.word, flag.at);
    else hearQuit("cancel");
  });
}

/** What an answer that never came reads like: the request did not get through (the engine is gone). */
const NO_ANSWER = /no answer from the local kerf engine/i;

/** Whether the desk's socket is closed, or closes within `ms`: an engine that exits does not say goodbye, its connection simply ends. */
function linkClosesWithin(ms: number): Promise<boolean> {
  if (snapshot.link === "closed") return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = 0;
    const stop = subscribe(() => {
      if (snapshot.link === "closed") finish(true);
    });
    const finish = (closed: boolean) => {
      stop();
      window.clearTimeout(timer);
      resolve(closed);
    };
    timer = window.setTimeout(() => finish(false), ms);
  });
}

/**
 * QUIT ENGINE, once it is confirmed by the trader (the dialog, the emergency bar): exactly one `POST /api/quit`. Resolves when the engine has
 * quit: it answered `{ stopping: true }` (it exits 300 ms later), or its connection ended while the request was out (a core that exits
 * before it answers has quit, that is not a refusal). The other windows of the desk are told before the request goes out and again when it
 * is confirmed. Rejects with the engine's reason when it refused; nothing stops then, here or in the other windows.
 */
export async function quitEngine(): Promise<void> {
  sayQuit("quitting");
  try {
    await post("/api/quit");
  } catch (error) {
    // the connection ended with the request out and this window has read it as the quit already (`quitExpected`)
    const gone = engineQuit || (NO_ANSWER.test(error instanceof Error ? error.message : String(error)) && (await linkClosesWithin(3000)));
    if (!gone) {
      sayQuit("cancel");
      throw error;
    }
  }
  sayQuit("quit");
  noteEngineQuit();
}

/** Tabs of this desk (same origin) tell each other on it that an engine answers: a tab on the stopped screen then comes back. */
const ENGINE_UP_CHANNEL = "kerf-engine-up";

function sayEngineUp(): void {
  if (typeof BroadcastChannel !== "function") return;
  try {
    const channel = new BroadcastChannel(ENGINE_UP_CHANNEL);
    channel.postMessage("up");
    channel.close();
  } catch {
    // no channel in this browser: the other tab comes back when it is returned to
  }
}

/** Ends the wait of `awaitEngine` (null: the page is not waiting - its socket is open, or its own retry runs). */
let stopAwaiting: (() => void) | null = null;

/**
 * The engine has quit and the page waits for the next one without knocking: one look for it when the tab comes back into view or gets the
 * focus, when another tab of the desk says an engine is up, and when RECONNECT is pressed on the stopped screen (`reconnectNow`). A look
 * that finds no engine ends here again.
 */
function awaitEngine(): void {
  if (stopAwaiting) return;
  const back = () => {
    if (document.visibilityState !== "hidden") reconnectNow();
  };
  let channel: BroadcastChannel | null = null;
  try {
    channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(ENGINE_UP_CHANNEL) : null;
  } catch {
    channel = null;
  }
  if (channel) channel.onmessage = () => reconnectNow();
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  stopAwaiting = () => {
    window.removeEventListener("focus", back);
    document.removeEventListener("visibilitychange", back);
    channel?.close();
    stopAwaiting = null;
  };
}

/** One look for an engine now, while the page waits for one after QUIT ENGINE (nothing otherwise: the socket is open or retries on its own). */
export function reconnectNow(): void {
  if (!stopAwaiting) return;
  stopAwaiting();
  connect();
}

/** The requests on their way: each is given up with words when the core hangs. */
const unanswered = new Set<() => void>();

/** A request that a core that hangs does not hold for ever: the button that sent it would say "Sending…" for as long. */
function answered<T>(work: Promise<T>, sends: boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const give = () => {
      unanswered.delete(give);
      reject(Object.assign(new Error(silentWords(sends)), { silent: true }));
    };
    unanswered.add(give);
    work.finally(() => unanswered.delete(give)).then(resolve, reject);
  });
}

/**
 * One request to the core. Every desk endpoint answers `{ ok, data }` or `{ ok: false, error }`.
 * A refusal, an answer that is not JSON and a request that never got through (the engine is not
 * running) all reject with an Error whose message is ready for the screen: the reason, what to do
 * about it, and for an exchange refusal the exchange's own words on a second line (errors.ts).
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (engineQuit) throw new Error(snapshot.engineSignIn ? NEW_SIGN_IN : ENGINE_QUIT);
  // what starts trading waits for the number the core knows this window by: without one the core cannot refuse a window that only watches
  if (numberOwed(path, init, connectionId, isPopWindow(), pageAwaited(snapshot.pagePass, pageAskedAt, pageHeardAt, Date.now()))) throw new Error(NUMBER_OWED);
  let payload: { ok: boolean; data?: T; error?: unknown; code?: unknown };
  let status = 0;
  try {
    const asked = transport.fetch(path, withConnection(path, init, connectionId, isPopWindow(), snapshot.pagePass?.connection ?? null)).then(async (response) => {
      status = response.status;
      return (await response.json()) as { ok: boolean; data?: T; error?: unknown };
    });
    payload = await answered(asked, (init?.method ?? "GET") !== "GET");
  } catch (error) {
    if ((error as { silent?: boolean }).silent) throw error;
    throw new Error(explain(status ? `HTTP ${status}` : errorText(error)));
  }
  if (!payload.ok) {
    const text = errorText(payload.error);
    // another window holds the control: its words go to a toast, once for a burst of requests (the request still fails for whoever sent it)
    const watching = isViewOnlyAnswer(status, text);
    if (watching && Date.now() - viewOnlyToldAt > 3000) {
      viewOnlyToldAt = Date.now();
      toast(viewOnlyText(text), "warn", "View-only window");
    }
    // the refusal's own code, status and words ride on the error: the proposals' confirm tells `expired` from `refused` by the code and says the core's words, whatever hint `explain` put in front of them
    // (a form that shows the reason itself says it without the prefix too: Setup read "1-click not unlocked: view_only: another KERF window ...")
    throw Object.assign(new Error(watching ? viewOnlyText(text) : explain(text || `HTTP ${status}`)), { code: typeof payload.code === "string" ? payload.code : watching ? "view_only" : undefined, status, raw: text });
  }
  // the names of the person's accounts in an answer join what share mode hides (src/shareTerms.ts)
  rememberNames(path, payload.data);
  return payload.data as T;
}

/** The routes whose answer says what mode the desk is in after the call (`mode`, `mode_reason`, `live_ready`, `live_blockers`). */
const MODE_ROUTES = new Set(["/api/session", "/api/onboarding/account", "/api/onboarding/agent", "/api/onboarding/submit", "/api/accounts/select", "/api/accounts/save", "/api/accounts/remove", "/api/live/lock"]);
let modeAnswerHandler: ((answer: unknown) => void) | null = null;

/** The page hears the mode an answer of the account and session routes reports, at once (before the next `hello`). */
export function onModeAnswer(handler: (answer: unknown) => void): void {
  modeAnswerHandler = handler;
}

/** POST a command to the core; rejects with the reason as it is shown. An entry goes out once a press (`admitEntry`): a second one rejects with `RepeatedPress`. `by`: the press it belongs to, when something was awaited since. An entry carries a key (`keyFor`): sent again after no answer came, it is the same request to the core, which does it once. It also says what this window shows (`windowShows`): the core refuses it when the desk trades something else by then. */
export function post<T = unknown>(path: string, body: unknown = {}, onSent?: () => void, by?: Press): Promise<T> {
  // the desk went from Paper to Live, or to another account, while the core was asked for the size
  const moved = isEntryRoute(path) ? deskMoved(by?.desk ?? null, deskNow()) : null;
  if (moved !== null) return Promise.reject(new Error(moved));
  const answer = isEntryRoute(path) ? admitEntry(path, body, undefined, undefined, by) : undefined;
  if (answer === null) return Promise.reject(new RepeatedPress());
  if (answer === "waiting") return Promise.reject(new Error(STILL_ON_ITS_WAY));
  onSent?.();
  const key = isEntryRoute(path) ? keyFor(path, body) : undefined;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers[REQUEST_KEY_HEADER] = key.key;
  // what this window shows as the entry leaves it: the core sends nothing for a window that is behind the desk
  const shows = isEntryRoute(path) ? windowShows(shown.hello) : null;
  if (shows) headers[WINDOW_SHOWS_HEADER] = shows;
  const sent = request<T>(path, { method: "POST", headers, body: JSON.stringify(body) });
  if (key) void sent.then(
    () => key.answered(),
    (error) => (answeredByCore(error) ? key.answered() : key.lost()),
  );
  if (answer) void sent.then(
    () => answer(),
    () => answer(),
  );
  if (MODE_ROUTES.has(path)) void sent.then((said) => modeAnswerHandler?.(said), () => {});
  return sent;
}

/** POST a file as it is (the import's body: the raw bytes, not JSON); rejects like `post` */
export function postFile<T = unknown>(path: string, file: Blob): Promise<T> {
  return request<T>(path, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
}

/** GET a read-only answer of the core (same origin, so the session cookie rides along); rejects like `post` */
export function get<T = unknown>(path: string): Promise<T> {
  return request<T>(path);
}

/** DELETE on the core (the theme file's reset); rejects like `post` */
export function del<T = unknown>(path: string): Promise<T> {
  return request<T>(path, { method: "DELETE" });
}

/**
 * A request to something that is not one of the desk's own routes and answers in its own way (the MCP
 * endpoint speaks JSON-RPC, not `{ ok, data }`): the answer as it comes, through the same transport as
 * every other call, so the sandbox's simulated core can answer it too and nothing leaves the page there.
 */
export function rawRequest(path: string, init?: RequestInit): Promise<TransportAnswer> {
  return transport.fetch(path, init);
}

let xrayAsked = false;

/**
 * Reads X-Ray once if the core has not pushed it yet (it pushes on change and at least every 5 s),
 * so a view that opens right after the page loads does not wait for the next push.
 */
export function ensureXray(): void {
  if (snapshot.xray || xrayAsked) return;
  xrayAsked = true;
  get<Xray>("/api/xray")
    .then((view) => {
      if (!snapshot.xray) set({ xray: mergeXray(null, view) });
    })
    .catch(() => {
      // the next push fills it in; ask again the next time a view needs it
      xrayAsked = false;
    });
}

let rulesAsked = false;

/** Keeps the rules an answer of the core carried (a save, a remove, a pause) without waiting for the push. */
export function setRules(view: RulesView): void {
  set({ rules: view });
}

/** Reads the rules once if the core has not pushed them yet, so the RULES tab does not open empty. */
export function ensureRules(): void {
  if (snapshot.rules || rulesAsked) return;
  rulesAsked = true;
  get<RulesView>("/api/rules")
    .then((view) => {
      if (!snapshot.rules) set({ rules: view });
    })
    .catch(() => {
      rulesAsked = false;
    });
}

/** Reads the list of desks now, instead of waiting for the next push (after a start, a stop or a switch). */
export async function refreshDesks(): Promise<void> {
  const feed = parseDesks(await get("/api/desks"));
  if (feed) set({ desks: feed, desksAt: Date.now() });
}

// live mid if we have one, else the last mark
export function priceOf(coin: string): number | undefined {
  const mid = snapshot.mids[coin];
  if (mid && mid > 0) return mid;
  const market = snapshot.marketByCoin.get(coin);
  return market && market.mark > 0 ? market.mark : undefined;
}
