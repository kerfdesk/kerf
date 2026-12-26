// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A simulated KERF core for the website's sandbox: it speaks the desk's own protocol (the stream
// of ../store.ts, the answers of /api/*) over a seeded, self-contained market. Nothing here opens
// a connection, reads a wallet or knows a real price. It runs in the browser and, for the tests,
// in plain Node: no DOM, erasable TypeScript only.
//
// Simplifications against the real engines, on purpose: orders are acknowledged at once (the SIGN
// and ACK columns show simulated latencies), a resting order is filled by simulated prints at its
// price, margin is not checked on perps, and one exchange stop is kept per market. A Smart Maker
// split across deployers (`RouterE`) keeps the shares it started with: the simulated HIP-3 Guard
// never holds a venue, so there is nothing to reallocate (a split TWAP does move the share of a
// venue its Price Guard or Max Spread Guard holds).
//
// Order flow (./micro.ts): every market's imbalance, VPIN and absorptions are made from the book
// and prints this simulator streams, with the core's formulas (`state.micro` is the selected
// market's). A Smart Maker that asks for the Toxicity Guard reads them like the core's chaser; a
// Passive TWAP that asks for Adaptive Slice sizes and times its slices on the simulated book. The
// simulated flow has no informed trader ahead of its moves, so the guard seldom has a reason to act.
//
// The desks are here (./desks.ts): a second simulated desk that can be started and stopped, and
// Copy / Lead that mirrors this desk's fills onto it. What a real desk does with its machine, a
// wallet or the exchange is not here: saving accounts, the wallet's approvals, LIVE mode and the
// networks, the automation API and its modules, the signed webhook, the desk's own window and the
// system browser. The sandbox refuses those in the
// desk's error envelope, saying why (`NEEDS_THE_DESK`); tests/sandbox-parity.test.mjs holds the
// table of every route of the desk against what the sandbox does with it.

import { passiveDriftBps } from "../estimate.ts";
import { pxDecimals, pxText } from "../format.ts";
import {
  carriesKerfFee,
  costDelayBps,
  costFeesUsd,
  costSlippageBps,
  costToWire,
  costTotalBps,
  costTotalUsd,
  estimate,
  fillCost,
  makerFeeSaving,
  markout,
  ratesOf,
  reportedFees,
  usdPerMillion,
  type Method,
} from "../cost.ts";
import { MIN_ORDER_USD, sizeForUsd } from "../order.ts";
import { FAR_PRICE, limitSlip, sizingPrice } from "../limitOrder.ts";
import { ladderSizes, MAX_RUNGS, rungLevel } from "../tpLadder.ts";
import { analyticsOf, analyticsRangeProblem, daysCsv } from "./analytics.ts";
import {
  leaksCsv,
  leaksOf,
  startHourOf,
  todayOf,
  type LeakSource,
} from "./leaks.ts";
import {
  bookFeeSavings,
  feeSavingsValue,
  newFeeSavings,
  tcaNote,
  tcaOf,
  tcaStop,
} from "./tca.ts";
import { SimPriceAlerts } from "./alerts.ts";
import { VenueSet } from "./venues.ts";
import type { VenueQuote } from "./venues.ts";
import { SimEntries } from "./entries.ts";
import { SimDesks } from "./desks.ts";
import type { SimAccount } from "./desks.ts";
import { SimIcebergs } from "./iceberg.ts";
import { SimLayouts } from "./layouts.ts";
import { SimRecording } from "./recording.ts";
import { SimPrefs } from "./prefs.ts";
import {
  ADAPTIVE_DEFAULTS,
  adaptiveProblem,
  Microstructure,
  OBI_LEVELS,
  planAdaptive,
} from "./micro.ts";
import type { FlowSignals, Level } from "./micro.ts";
import { hash01, mulberry32 } from "./rng.ts";
import { INTERVAL_WORDS, SimScripts } from "./scripts.ts";
import { SimImports } from "./importer.ts";
import { SimBots } from "./bots.ts";
import { SimBotsDesk } from "./botsDesk.ts";
import { SimMcp, type MarketFacts } from "./mcp.ts";
import { SimProposals, type AgentProposal } from "./proposals.ts";
import { SimTheme } from "./theme.ts";
import { SANDBOX_VERSION } from "./version.ts";
import { SimNews } from "./news.ts";
import { pulseView } from "./pulse.ts";
import { SimCrash } from "./crash.ts";
import { SimRules } from "./rules.ts";
import { SimLeaders } from "./shield.ts";
import { SimSnipe } from "./snipe.ts";
import { SimLink } from "./link.ts";
import type { RuleReadings } from "./rules.ts";
import { SimXray } from "./xray.ts";
import { SimTopTraders } from "./topTraders.ts";
import { SimSetup } from "./setup.ts";
import { SimL2Lab } from "./l2lab.ts";
import { SimStageC } from "./stageC.ts";
import { referenceView, wallFactor } from "./chartLive.ts";
import { SimTilt } from "./tilt.ts";
import { barUsd, DEXS, MARKET_DEFS, PAIR_SHARE, printsPerSecond, printUsd, tradedPerMs } from "./markets.ts";
import {
  MIN_POINTS,
  netFundingApr,
  pairStats as computePairStats,
  zAt,
} from "./pairstats.ts";
import type { Stats as PairStatsResult } from "./pairstats.ts";
import { orderPlan } from "./plan.ts";
import { SimPositions, closeSizeOf } from "./positions.ts";
import { breakevenProblem, breakevenTriggerPct } from "./protection.ts";
import type { PosQuote } from "./positions.ts";
import type { MarketDef } from "./markets.ts";
import { FUNDING_PERIOD_MS, paymentRows, settlePayment } from "./funding.ts";
import type { SimPayment } from "./funding.ts";
import { weekMinute, weekTimeAt, weekTimeText, windowAt } from "../weekend.ts";
import type {
  AdaptiveConfig,
  AdaptiveSliceView,
  BarInterval,
  Candle,
  CandleInterval,
  ChaseToxicity,
  DeskSummary,
  EngineEvent,
  ExecLog,
  GuardConfig,
  GuardProfile,
  Hip3View,
  Micro,
  ProtectConfig,
  PulsePoint,
  TapePrint,
  Timing,
  ToxicityConfig,
  TpRung,
  WeekendMode,
} from "../types";

export const TICK_MS = 125;
const DT = TICK_MS / 1000;
const SQRT_DT = Math.sqrt(DT);
const MAX_ORDER_USD = 250_000;
const PAPER_BALANCE_USD = 100_000;
/** The Unified profile (`useUnifiedProfile`): the spot USDC that is the whole collateral, as on the live account the profile copies */
export const UNIFIED_SPOT_USDC = 13.13;
const REQUOTE_MS = 400;
const EVENTS_KEEP = 60;
/** the rows of the execution log the desk keeps (v1.2.0: 1000), and the newest of them the state carries; `GET /api/exec-log` answers the rest */
const LOG_KEEP = 1000;
const LOG_STATE = 120;
const HIST_KEEP = 1200;
const CANDLES = 360;
const INTERVAL_MS: Record<BarInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

// requests that only ask: no new state follows them
const QUESTIONS = [
  "/api/accounts/preview",
  "/api/prefs",
  "/api/impact",
  "/api/cost/estimate",
  "/api/ticket/open",
  "/api/risk",
  "/api/size-pct",
  "/api/venues",
  "/api/twap/preview",
  "/api/entry/preview",
  "/api/ladder/preview",
  "/api/carry/preview",
  "/api/diagnostics",
  "/api/extensions/status",
  "/api/extensions/reload",
  "/api/extensions/self-test",
  "/api/accounts/overview",
  "/api/accounts/discover",
  "/api/desks/start",
  "/api/desks/stop",
  "/api/copy/config",
  "/api/copy/start",
  "/api/copy/stop",
  "/api/copy/preview",
  "/api/candles/watch",
  "/api/pairs/watch",
  "/api/radar/view",
  "/api/positions/stress",
  "/api/order/plan",
  "/api/pairs/stats",
  "/api/layouts/save",
  "/api/layouts/rename",
  "/api/layouts/remove",
  "/api/xray/config",
  "/api/xray/watch",
  "/api/xray/dossier",
  "/api/xray/alert-next",
];

const MIN_LADDER_ORDERS = 2;
const MAX_LADDER_ORDERS = 20;
/** the Flatten Slippage Cap, in percent of the touch (crates/kerf/src/core_flatten.rs) */
const FLATTEN_DEFAULT_CAP_PCT = 3;
const FLATTEN_MIN_CAP_PCT = 0.1;
const FLATTEN_FORCE_CAP_PCT = 10;
const FLATTEN_ESCALATION_PCT = [2, 5, 10] as const;
/** after a ladder's entries are off the book, this long before the moved grid goes out */
const LADDER_MOVE_QUIET_MS = 1_500;

/** The `q` quantile of times to fill in seconds, the nearest rank (savings.rs `quantile_s`); null when nothing filled. */
function fillQuantile(ms: number[], q: number): number | null {
  if (ms.length === 0) return null;
  const sorted = [...ms].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1] / 1_000;
}

const SANDBOX_ONLY =
  "not available in the sandbox - download KERF to use it on testnet or mainnet";
const NO_OTHER_DEPLOYER =
  "no other deployer of this contract can take a share right now (no live book yet, thin, held by the guard or a different unit) - retry in a few seconds or start it on this market alone";
const NO_WEBHOOK =
  "the sandbox has no webhook: download KERF to run the signed webhook on your machine";
const NO_API =
  "the sandbox runs no automation API: it is a local server of the desk for your own scripts, with tokens that only a script on your machine could use";
/** what only the real desk can do, and why the sandbox cannot: the first words of its refusal (the rest is SANDBOX_ONLY) */
const NEEDS_THE_DESK: Record<string, string> = {
  "/api/accounts/save":
    "saving an account: the sandbox has no config file to keep it in",
  "/api/accounts/select":
    "switching account: the sandbox has its one simulated paper account",
  "/api/accounts/remove":
    "removing an account: the sandbox keeps no saved accounts",
  "/api/onboarding/connect-link":
    "connecting a wallet: the sandbox has no wallet and no system browser to open a link in",
  "/api/config/open-folder":
    "opening the config folder: the browser sandbox has no config folder",
  "/api/copy/align":
    "aligning a follower: the sandbox never has a group direction desync to close",
  "/api/ui/takeover":
    "taking control of the desk: the sandbox is one window, there is no other window to take it from",
  "/api/onboarding/typed-data":
    "approvals: the sandbox has no wallet to sign them in",
  "/api/onboarding/submit":
    "approvals: the sandbox has no wallet to sign them in",
  "/api/extensions/config": NO_API,
  "/api/extensions/rotate-token": NO_API,
  "/api/extensions/reload":
    "extension modules: the sandbox reads no folder of *.kerf.json files",
  "/api/extensions/module":
    "extension modules: the sandbox reads no folder of *.kerf.json files",
  "/api/extensions/self-test": NO_API,
  "/api/read-endpoints":
    "read endpoints: the sandbox reads its simulated market itself and has no key store to keep an endpoint's key in",
  "/api/read-endpoints/test":
    "read endpoints: the sandbox reads its simulated market itself and has no key store to keep an endpoint's key in",
};
const NO_WINDOW =
  "the sandbox has no desk window to leave: it is this page. Download KERF to open Setup in your browser, with your wallet extension";
/** what the simulated session says about its mode: it is paper, and why */
const PAPER_NO_ACCOUNT =
  "no account is set up yet: the sandbox runs its one simulated paper account";
/** the simulated mainnet lock, in the core's own words for it */
const LOCK_BLOCKER =
  "mainnet live trading is locked (allow_mainnet_live = false)";
const PAPER_LOCKED =
  "the simulated mainnet lock is closed (Setup, step 3 opens it). This is the sandbox: it simulates the account, its agent key and the lock, and sends nothing to an exchange";
const PAPER_UNLOCKED =
  "the simulated mainnet lock is open and the desk is in PAPER: LIVE is one switch away (simulated - the sandbox sends nothing to an exchange)";
const SANDBOX_LOCKED = `LIVE: ${LOCK_BLOCKER}. Unlock it in Setup, step 3 - the sandbox walks the same steps on its simulated desk and sends nothing to an exchange`;
const STOP_ENGINES_FIRST = "Stop active engines before switching account";
/** the agent key of a simulated account: obviously not an address of anyone */
const SANDBOX_AGENT = "0x000000000000000000000000000000000a9e17ed";
const SANDBOX_BOUND_NAME = "Simulated account";
/** the made-up address of the preset account of the public demo: obviously not an address of anyone */
const SANDBOX_PRESET_ACCOUNT = "0x00000000000000000000000000000000000000a0";
/** the one account of the sandbox, and the sub-accounts it offers as an example: obviously not addresses of anyone */
const SANDBOX_ACCOUNT = "0x0000000000000000000000000000000000000000";
const SANDBOX_ACCOUNT_NAME = "Sandbox paper account";
/** the saved accounts of the sandbox that can run a desk in the background, each with a paper balance of its own */
const SANDBOX_DESK_ACCOUNTS: SimAccount[] = [
  {
    name: "Example follower",
    address: "0x00000000000000000000000000000000000000b1",
    balance: 5_000,
  },
  {
    name: "Example hedge",
    address: "0x00000000000000000000000000000000000000b2",
    balance: 25_000,
  },
];

type Json = Record<string, unknown>;
type Out = (message: Json) => void;
type Liquidity = "maker" | "taker";

export interface DeskOptions {
  /** the whole market path follows from it */
  seed?: number;
  /** wall clock of the first tick, ms */
  now?: number;
  /** ticks of market history generated before the first message (default: five minutes) */
  warmupTicks?: number;
  /** a few simulated bots are at work (the BOTS chip is in the bar): `?bots=1` */
  bots?: boolean;
  /** the preset `Simulated account` is bound from the start (the public demo): Setup can be walked with no wallet */
  account?: boolean;
  /** `false`: a core of 1.2.2, which has no theme file (no `theme` message, no `/api/theme`): `?theme=0` */
  theme?: boolean;
  /** the market the desk opens on (default HYPE, the market every fixture of the tests is written on); the page's address picks BTC for a visitor, see install.ts */
  coin?: string;
  /** the price a market starts at in place of its own (`?px=BTC:1234567`: the tests of long prices) */
  prices?: Record<string, number>;
}

export interface Answer {
  status: number;
  /** a refusal of the proposal routes carries its code (`expired`, `refused`...) as the real core's does */
  body:
    { ok: true; data: unknown } | { ok: false; error: string; code?: string };
}

const wire = (value: number, decimals: number): string =>
  String(Number(value.toFixed(decimals)));
const bps = (value: number): number => value / 10_000;
const NO_TIMING: Timing = { decide_us: null, sign_us: null, ack_ms: null };

/** The one distance a trailing stop is set with: in % of the best mark (bps are hundredths of it) or in price units; null for none or several. */
function trailDistance(
  cfg: ProtectConfig,
): { pct?: number; usd?: number } | null {
  if (cfg.mode !== "trail") return null;
  const set = [
    cfg.trail_pct > 0,
    (cfg.trail_bps ?? 0) > 0,
    (cfg.trail_usd ?? 0) > 0,
  ].filter(Boolean).length;
  if (set !== 1) return null;
  if (cfg.trail_pct > 0) return { pct: cfg.trail_pct };
  if ((cfg.trail_bps ?? 0) > 0) return { pct: (cfg.trail_bps ?? 0) / 100 };
  return { usd: cfg.trail_usd ?? 0 };
}

/** The Toxicity Guard of a task that did not ask for it: the core's `ToxicityConfig::default`, off. */
const TOXICITY_DEFAULTS: ToxicityConfig = {
  enabled: false,
  vpin_high: 0.6,
  vpin_pause: 0.8,
  obi_against: 0.3,
  retreat_ticks: 1,
  hold_ms: 1_500,
  vpin_release: 0.1,
  absorption_returns: true,
};
/** While the flow stays one-sided, a step back is held this much past each reading. */
const STEP_BACK_TICK_MS = 250;
/** How far the Toxicity Guard holds an order back: 0 not at all, 1 a step back, 2 off the book. */
type ToxLevel = 0 | 1 | 2;

interface ToxState {
  level: ToxLevel;
  until: number;
  vpin: number | null;
  obi: number | null;
  stats: ChaseToxicity["stats"];
}

const noToxState = (): ToxState => ({
  level: 0,
  until: 0,
  vpin: null,
  obi: null,
  stats: { retreats: 0, pauses: 0, absorption_returns: 0 },
});

/** A signed number as the core writes it in an event: "+0.35", "-0.10". */
const signed2 = (value: number): string =>
  `${value < 0 ? "-" : "+"}${Math.abs(value).toFixed(2)}`;

interface Print {
  t: number;
  px: number;
  sz: number;
  buy: boolean;
  /** the opaque key of the account that took (the tape's fifth element): prints of one order share it */
  k?: number;
  /** ticks through the book the tape shows this fill at (the order took the next level): the tape only, the market's own prints stay as they were */
  through?: number;
}

interface Mkt extends MarketDef {
  idx: number;
  /** price decimals and tick, lot */
  d: number;
  tick: number;
  lot: number;
  spot: boolean;
  takerBps: number;
  makerBps: number;
  builderBps: number;
  ratio: number;
  /** venue offset from the shared underlying, a fraction */
  off: number;
  oracleOff: number;
  mid: number;
  bidIdx: number;
  spr: number;
  bid: number;
  ask: number;
  oracle: number;
  sprMedian: number;
  depthMedian: number;
  hist: PulsePoint[];
  prints: Print[];
  /** the prints of the tick being processed */
  fresh: Print[];
}

interface Rest {
  oid: number;
  coin: string;
  isBuy: boolean;
  px: number;
  sz: number;
  orig: number;
  owner: string;
  reduceOnly: boolean;
  t: number;
  manual: boolean;
  onFill: (qty: number, px: number) => void;
}

interface Trig {
  oid: number;
  coin: string;
  isBuy: boolean;
  trigger: number;
  sz: number;
  tpsl: "sl" | "tp";
  t: number;
}

interface Pos {
  szi: number;
  entry: number;
  realized: number;
}

interface StopCfg {
  stop_pct: number | null;
  stop_px: number | null;
  tp_pct: number | null;
  tp_px: number | null;
  /** a take-profit ladder instead of the single take-profit; a rung that fired is `done` */
  tp_ladder?: TpRung[] | null;
}

interface StopE {
  id: number;
  coin: string;
  cfg: StopCfg;
  sl: Trig | null;
  tp: Trig | null;
  /** one trigger per rung of `cfg.tp_ladder` (null: fired, under $10, or nothing to place) */
  rungs?: (Trig | null)[];
  positionStop: boolean;
  /** an engine's stop closes what the engine filled; a position stop follows the position */
  sz: number;
  events: EngineEvent[];
  status: "armed" | "flat";
  flatAt: number | null;
}

interface ChaseE {
  id: number;
  owner: string;
  coin: string;
  isBuy: boolean;
  total: number;
  filled: number;
  filledUsd: number;
  rest: Rest | null;
  offset: number;
  maxChaseBps: number;
  sliceSz: number | null;
  stealth: boolean;
  reduceOnly: boolean;
  zero: boolean;
  shieldOn: boolean;
  limitPx: number;
  arrivalMid: number;
  benchPx: number;
  parked: boolean;
  events: EngineEvent[];
  stats: {
    placed: number;
    requotes: number;
    alo_rejects: number;
    cancels: number;
    fills: number;
    slices_done: number;
    cancel_reprices: number;
    takes: number;
    steps_in: number;
  };
  shield: {
    retreats: number;
    depth_shocks: number;
    imbalances: number;
    oracle_shifts: number;
    verdicts: number;
    confirmed: number;
    false_alarms: number;
    adverse_bps_sum: number;
    saved_usd_est: number;
  };
  retreatUntil: number | null;
  /** the Toxicity Guard's settings (off unless the task asked for it) and what it did */
  tox: ToxicityConfig;
  toxState: ToxState;
  verdicts: { at: number; mid: number }[];
  outcome: "done" | "canceled" | "failed" | null;
  reason: string;
  started: number;
  finished: number | null;
  lastQuote: number;
  nextPlaceAt: number;
  stop: StopCfg | null;
  feesPaid: number;
  builderFee: number;
  takerFee: number;
  priceSaved: number;
  /** kept by a TWAP or a pair: not listed among the Smart Maker tasks, and never done on its own */
  hidden: boolean;
  /** the shortest time between two re-quotes (`min_requote_ms` of the start, 50 to 10000 as the core clamps it) */
  requoteMs: number;
  keepOpen: boolean;
  /** v1.3: how hard it presses, when it takes what is left (null: never), why it is taking, and what it took */
  /** KERF's fee rides on its orders (a part of a TWAP or a pair; never a person's Smart Maker) */
  kerfFee: boolean;
  /** rests a tick inside the spread where there is room (urgency Normal) */
  inside: boolean;
  urgency: "passive" | "normal" | "urgent" | "now";
  takeAt: number | null;
  taking: string | null;
  taken: number;
  onFill: ((qty: number, px: number) => void) | null;
  onDone: (() => void) | null;
}

interface LegE {
  coin: string;
  pos: number;
  target: number;
  cost: number;
  fees: number;
  /** the builder's part of `fees`, the notional opened, the funding booked */
  builder?: number;
  opened?: number;
  funding?: number;
}

interface PairE {
  id: number;
  kind: "spread" | "carry";
  cfg: Json;
  long: boolean;
  usd: number;
  beta: number;
  slippageBps: number;
  tpPct: number | null;
  slPct: number | null;
  closeMode: "taker" | "maker";
  state: "opening" | "open" | "closing" | "closed" | "reverted" | "failed";
  reason: string;
  a: LegE;
  b: LegE;
  hedged: number;
  hedges: number;
  lastHedgeMs: number | null;
  maxHedgeMs: number | null;
  lastHedgeTiming: Timing;
  chase: ChaseE;
  closeChase: ChaseE | null;
  closeDeadline: number | null;
  series: { t_ms: number; spread_pct: number; pnl_pct: number | null }[];
  spread0: number | null;
  started: number;
  finished: number | null;
  events: EngineEvent[];
  guard: { min_net_apr_pct: number; sustain_ms: number } | null;
  /** the first fill, the funding payments booked and the newest one's time */
  held?: number;
  payments?: number;
  lastFunding?: number;
}

interface LadderLevelE {
  px: number;
  sz: number;
  usd: number;
  distBps: number;
  filled: number;
  state: "pending" | "resting" | "filled" | "canceled" | "rejected";
  rest: Rest | null;
}

interface LadderTpE {
  level: number;
  px: number;
  sz: number;
  filled: number;
  state: "pending" | "resting" | "filled" | "canceled" | "rejected";
  rest: Rest | null;
}

interface LadderE {
  id: number;
  coin: string;
  isBuy: boolean;
  profile: string;
  /** what the grid was asked with: a move lays it out again with the same settings */
  skew: number;
  orders: number;
  limit: boolean;
  tpBps: number | null;
  levels: LadderLevelE[];
  tps: LadderTpE[];
  phase:
    | "placing"
    | "working"
    | "take-profit"
    | "settling"
    | "failed"
    | "pulled"
    | "done";
  reason: string;
  totalUsd: number;
  filledUsd: number;
  filledSz: number;
  realized: number;
  fees: number;
  started: number;
  finished: number | null;
  events: EngineEvent[];
  stop: StopCfg | null;
  /** the first id of the chain of grids a move makes of this one, and the neighbours in it */
  origin: number;
  movedFrom: number | null;
  movedTo: number | null;
  /** a move was asked: the entries are off the book and the new grid is not up yet */
  movePending: boolean;
}

/** One venue of a Passive TWAP: its share of what has been released and its own Smart Maker. */
interface TwapLeg {
  /** engine id of this venue's orders and of its exchange stop; the first venue's is the TWAP's */
  id: number;
  coin: string;
  /** its share of every slice while no venue is held, 0 to 1 */
  weight: number;
  released: number;
  chase: ChaseE;
  takerSz: number;
  takerUsd: number;
  benchUsd: number;
  /** why this venue is not quoting: the Price Guard or the Max Spread Guard */
  hold: "guard" | "spread" | null;
}

/** A Smart Maker split across deployers of one contract: a Smart Maker on each venue, one size. */
interface RouterE {
  /** the first venue's engine id */
  id: number;
  isBuy: boolean;
  total: number;
  legs: { id: number; coin: string; share: number; chase: ChaseE }[];
  outcome: "done" | "canceled" | "failed" | null;
  reason: string;
  started: number;
  finished: number | null;
  events: EngineEvent[];
}

interface TwapE {
  id: number;
  coin: string;
  isBuy: boolean;
  total: number;
  released: number;
  mode: "carry" | "strict_passive" | "catch_up";
  randomize: boolean;
  slices: number;
  slicesReleased: number;
  intervalMs: number;
  durationMs: number;
  elapsed: number;
  nextAt: number;
  maxSpreadBps: number | null;
  priceGuard: number | null;
  pause: "spread" | "guard" | null;
  /** one venue, or up to three when the TWAP is split */
  legs: TwapLeg[];
  outcome: "done" | "canceled" | "failed" | null;
  reason: string;
  started: number;
  finished: number | null;
  events: EngineEvent[];
  routerEvents: EngineEvent[];
  catchUps: number;
  iocs: number;
  /** slices released to fewer venues than the TWAP has, because one was held */
  reallocations: number;
  stop: StopCfg | null;
  /** Adaptive Slice: slices sized and timed on the book (null: the even schedule), and what the last one was made of */
  adaptive: AdaptiveConfig | null;
  adaptiveLast: AdaptiveSliceView | null;
}

interface ProtectE {
  coin: string;
  isLong: boolean;
  cfg: ProtectConfig;
  state:
    "armed" | "moving" | "trailing" | "done" | "closed" | "canceled" | "paused";
  badge: "BE ARMED" | "BE DONE" | "TRAIL ARMED" | "TRAILING";
  entry: number;
  /** the mark that fires it; null for an Auto-BE only after the first take-profit and for a trail that follows from the start */
  triggerPx: number | null;
  /** Auto-BE: the profit trigger was reached or the first take-profit filled, so the stop goes to breakeven as soon as the mark leaves room for it */
  fired: boolean;
  /** Auto-BE after TP1: the first take-profit of the position's ladder has filled */
  tp1: boolean;
  stopPx: number | null;
  peak: number | null;
  moves: number;
  lastMove: number | null;
  message: string;
  started: number;
  finished: number | null;
  events: EngineEvent[];
}

interface FillRec {
  t: number;
  id: number;
  coin: string;
  name: string;
  owner: string;
  isBuy: boolean;
  px: number;
  sz: number;
  usd: number;
  liquidity: Liquidity;
  fee: number;
  builder: number;
  realized: number;
  saved: number;
  m5: number | null;
  m30: number | null;
  log: ExecLog;
}

interface GuardWatch {
  coin: string;
  samples: number;
  oracleStop: { is_long: boolean; stop_px: number; manual: boolean } | null;
}

const GUARD_PROFILES: Record<GuardProfile, GuardConfig> = {
  standard: {
    oracle_warn_pct: 0.5,
    oracle_trip_pct: 1,
    depth_window_pct: 0.5,
    depth_drop_pct: 65,
    spread_mult: 6,
    spread_min_bps: 15,
    median_window: 300,
    min_samples: 20,
    recover_ms: 20000,
    auto_cancel: true,
    protective_mode: false,
    oracle_stop_pct: 1.5,
    cross_deployer: false,
    cross_deployer_trip_pct: 1.5,
  },
  weekend_strict: {
    oracle_warn_pct: 0.3,
    oracle_trip_pct: 0.6,
    depth_window_pct: 0.5,
    depth_drop_pct: 45,
    spread_mult: 4,
    spread_min_bps: 12,
    median_window: 300,
    min_samples: 20,
    recover_ms: 60000,
    auto_cancel: true,
    protective_mode: false,
    oracle_stop_pct: 1,
    cross_deployer: true,
    cross_deployer_trip_pct: 1.5,
  },
  scalp: {
    oracle_warn_pct: 0.4,
    oracle_trip_pct: 0.8,
    depth_window_pct: 0.3,
    depth_drop_pct: 55,
    spread_mult: 5,
    spread_min_bps: 10,
    median_window: 120,
    min_samples: 10,
    recover_ms: 8000,
    auto_cancel: true,
    protective_mode: false,
    oracle_stop_pct: 1,
    cross_deployer: false,
    cross_deployer_trip_pct: 1.5,
  },
};

const GUARD_PROFILE_CARDS = [
  {
    key: "standard",
    label: "STANDARD",
    hint: "Weekdays. Trips at 1% oracle divergence, a 65% depth drop or 6x the usual spread; back after 20 s of calm.",
  },
  {
    key: "weekend_strict",
    label: "WEEKEND STRICT",
    hint: "Closed underlyings, thin weekend books. Trips at 0.6% divergence, a 45% depth drop, 4x the spread or a deployer oracle 1.5% off the others; back only after 60 s of calm.",
  },
  {
    key: "scalp",
    label: "SCALP",
    hint: "Fast reaction. 2-minute baseline, warm after 10 s, trips at 0.8% divergence or a 55% depth drop; back after 8 s.",
  },
];

class Refusal extends Error {
  /** the HTTP status the core answers with: 400 for a refused request, 409 for a state the request cannot be served in */
  status = 400;
  /** the refusal's code, for the routes that have codes (the proposals': `expired`, `not_pending`...) */
  code?: string;
  /** more fields of the refusal's body (the theme route lists its `problems`) */
  extra?: Json;
}
const refuse = (
  message: string,
  status = 400,
  code?: string,
  extra?: Json,
): never => {
  const refusal = new Refusal(message);
  refusal.status = status;
  if (code) refusal.code = code;
  if (extra) refusal.extra = extra;
  throw refusal;
};

/** The width of a candle watch: none is the core's 1m, a word that is not one of its widths is refused as its reader would refuse it. */
const candleWidth = (value: unknown): CandleInterval => {
  if (value === undefined) return "1m";
  if (typeof value !== "string")
    return refuse(
      `interval: invalid type: ${typeText(value)}, expected a string`,
    );
  return Object.prototype.hasOwnProperty.call(INTERVAL_MS, value)
    ? (value as CandleInterval)
    : refuse(
        `unknown variant ${JSON.stringify(value)}, expected one of ${INTERVAL_WORDS}`,
      );
};

/** What a field of a request body is: a JSON number, a whole number of the stated width, a boolean, or a number or null. */
type FieldKind = "f64" | "i32" | "u64" | "bool" | "f64?";

/** A value as the core's JSON reader names it when it is not what the field takes. */
function typeText(value: unknown): string {
  if (typeof value === "string") return `string ${JSON.stringify(value)}`;
  if (typeof value === "boolean") return `boolean \`${value}\``;
  if (typeof value === "number")
    return Number.isInteger(value)
      ? `integer \`${value}\``
      : `floating point \`${value}\``;
  if (Array.isArray(value)) return "sequence";
  return value === null ? "null" : "map";
}

/**
 * The settings object of a request body over its defaults, read the way the core reads it: a field
 * that is missing keeps its default, one of the wrong kind is refused saying what it is and what
 * the field takes. Null when the whole object is not given (absent or null).
 */
function readFields<T extends object>(
  where: string,
  raw: unknown,
  kinds: { [K in keyof T]: FieldKind },
  defaults: T,
): T | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw))
    return refuse(`${where}: invalid type: ${typeText(raw)}, expected a map`);
  const body = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {
    ...(defaults as Record<string, unknown>),
  };
  for (const [name, kind] of Object.entries(kinds) as [string, FieldKind][]) {
    const value = body[name];
    if (value === undefined) continue;
    const ok =
      kind === "bool"
        ? typeof value === "boolean"
        : kind === "f64"
          ? typeof value === "number" && Number.isFinite(value)
          : kind === "f64?"
            ? value === null ||
              (typeof value === "number" && Number.isFinite(value))
            : typeof value === "number" &&
              Number.isInteger(value) &&
              (kind === "u64" ? value >= 0 : Math.abs(value) <= 2 ** 31 - 1);
    if (!ok)
      return refuse(
        `${where}.${name}: invalid type: ${typeText(value)}, expected ${kind === "f64?" ? "f64 or null" : kind}`,
      );
    out[name] = value;
  }
  return out as T;
}

export class DemoDesk {
  now: number;
  readonly seed: number;
  readonly started: number;
  stopped = false;
  private tickNo = 0;
  private mrnd: () => number;
  private ernd: () => number;
  private markets: Mkt[] = [];
  private byCoin = new Map<string, Mkt>();
  private groups = new Map<
    string,
    { u: number; u0: number; drift: number; sigma: number }
  >();
  private selected = "HYPE";
  private out: Out | null = null;
  private connections = 0;
  private nextId = 1;
  private nextOid = 1001;
  private rests = new Map<number, Rest>();
  private positions = new Map<string, Pos>();
  private usdc = 10_000;
  /**
   * The Unified account profile (`useUnifiedProfile`, for the tests and screenshots; the default sandbox is not in it): the collateral is the
   * spot USDC, the perps wallet reads 0.0 (account value and withdrawable), a position has no liquidation price and the account's mode is Unified.
   */
  private unified = false;
  private holdings = new Map<string, number>();
  private chases: ChaseE[] = [];
  /** the Smart Maker line of the scorecard (the core's MakerTally): tasks that sent an order, filled whole, took at their end, and the times to fill */
  private makerTally = { sent: 0, filled: 0, crossed: 0, fillMs: [] as number[] };
  /** the Smart Makers that are a CHASE EXIT: a reduce-only close that follows the touch and never goes to market */
  private chaseExits = new Set<number>();
  private pairs: PairE[] = [];
  private ladders: LadderE[] = [];
  /** the settings of the desk (the chart's choices, the hotkeys, the workspace), kept in this browser */
  private prefs = new SimPrefs();
  /** the address a visitor bound as the account (a simulation: nothing is signed, nothing leaves the page) */
  private bound: string | null = null;
  /** the simulated mainnet lock (allow_mainnet_live) and the simulated LIVE mode behind it: Setup's step 3 walks them, nothing is sent anywhere */
  private mainnetUnlocked = false;
  private simulatedLive = false;
  private ladderMoves = new Map<
    number,
    { startPx: number; endPx: number; at: number }
  >();
  private twaps: TwapE[] = [];
  private routers: RouterE[] = [];
  // conditional breakout entries (./entries.ts) reach the simulated exchange through these
  private entries = new SimEntries({
    now: () => this.now,
    nextId: () => this.nextId++,
    quote: (coin) => {
      const m = this.market(coin);
      return {
        coin: m.coin,
        name: m.name,
        spot: m.spot,
        base: m.base ?? null,
        bid: m.bid,
        ask: m.ask,
        trigger: m.spot ? this.bookMid(m) : this.snap(m, m.mid),
        d: m.d,
        tick: m.tick,
        szDecimals: m.szDecimals,
        lot: m.lot,
        fee: bps(m.takerBps + m.builderBps),
      };
    },
    refuse,
    live: () => this.now >= this.feedDownUntil,
    net: (decide) => this.net(decide),
    log: (owner, kind, coin, detail, result, timing, ok) =>
      void this.log(owner, kind, coin, detail, result, timing, ok),
    alert: (level, coin, message) => this.alert(level, coin, message),
    take: (coin, isBuy, qty, px, owner) =>
      void this.fill(this.market(coin), isBuy, qty, px, "taker", owner),
    rest: (coin, isBuy, px, sz, owner, onFill) => {
      const m = this.market(coin);
      const fills = owner.replace(/^entry#/, "engine#");
      return this.place(m, isBuy, px, sz, owner, false, (qty, at) => {
        this.fill(m, isBuy, qty, at, "maker", fills);
        onFill(qty, at);
      }).oid;
    },
    cancel: (oid, owner) => {
      const rest = this.rests.get(oid) ?? null;
      this.cancelRest(rest, owner);
      return rest !== null;
    },
    gate: (coin, isBuy, notional) =>
      this.tilt.gate(coin, isBuy, null, notional),
    stop: (raw, isLong, price) => this.stopCfg(raw, { isLong, price }),
    armStop: (id, coin, stop, qty) =>
      void this.armStop(id, this.market(coin), stop, false, qty),
    protect: (coin, config) => void this.protect(this.market(coin), config),
    spotTokens: (coin) => this.holdings.get(this.market(coin).base ?? "") ?? 0,
  });
  // icebergs (./iceberg.ts): one visible slice rests at a time
  private icebergs = new SimIcebergs({
    now: () => this.now,
    nextId: () => this.nextId++,
    quote: (coin) => {
      const m = this.market(coin);
      return {
        coin: m.coin,
        name: m.name,
        spot: m.spot,
        base: m.base ?? null,
        bid: m.bid,
        ask: m.ask,
        d: m.d,
        tick: m.tick,
        szDecimals: m.szDecimals,
        lot: m.lot,
      };
    },
    refuse,
    live: () => this.now >= this.feedDownUntil,
    random: () => this.ernd(),
    net: (decide) => this.net(decide),
    log: (owner, kind, coin, detail, result, timing, ok) =>
      void this.log(owner, kind, coin, detail, result, timing, ok),
    alert: (level, coin, message) => this.alert(level, coin, message),
    take: (coin, isBuy, qty, px, owner) =>
      void this.fill(
        this.market(coin),
        isBuy,
        qty,
        px,
        "taker",
        owner.replace(/^iceberg#/, "engine#"),
      ),
    rest: (coin, isBuy, px, sz, owner, reduceOnly, onFill) => {
      const m = this.market(coin);
      const fills = owner.replace(/^iceberg#/, "engine#");
      return this.place(m, isBuy, px, sz, owner, reduceOnly, (qty, at) => {
        this.fill(m, isBuy, qty, at, "maker", fills);
        onFill(qty, at);
      }).oid;
    },
    resting: (oid) => this.rests.has(oid),
    cancel: (oid, owner) => this.cancelRest(this.rests.get(oid) ?? null, owner),
    position: (coin) => this.positions.get(coin)?.szi ?? 0,
    spotTokens: (coin) => this.holdings.get(this.market(coin).base ?? "") ?? 0,
    gate: (coin, isBuy, size, notional) =>
      this.tilt.gate(coin, isBuy, size, notional),
  });
  // the second desk and Copy / Lead (./desks.ts)
  private desks = new SimDesks(
    {
      now: () => this.now,
      refuse,
      shown: () => this.shownDesk(),
      quote: (coin) => {
        const m = this.byCoin.get(coin);
        return m
          ? {
              coin: m.coin,
              name: m.name,
              spot: m.spot,
              bid: m.bid,
              ask: m.ask,
              mid: this.bookMid(m),
              d: m.d,
              szDecimals: m.szDecimals,
              takerBps: m.takerBps,
              builderBps: m.builderBps,
            }
          : null;
      },
      flatten: () => {
        const held = this.positions.size;
        this.flattenAll(false);
        return held;
      },
      cancel: () => void this.cancelAll(null),
    },
    SANDBOX_DESK_ACCOUNTS,
  );
  /** the statistics last computed for a pair of legs, kept for the pair cards (`/api/pairs/stats`) */
  private pairStatsKept = new Map<
    string,
    { stats: PairStatsResult; interval: string; bars: number; at: number }
  >();
  // the passive close, Reverse, the bulk actions, the basket and the stress test (./positions.ts)
  private positionsSim = new SimPositions({
    now: () => this.now,
    nextId: () => this.nextId++,
    quote: (coin): PosQuote => {
      const m = this.market(coin);
      return {
        coin: m.coin,
        name: m.name,
        spot: m.spot,
        base: m.base ?? null,
        bid: m.bid,
        ask: m.ask,
        mid: this.bookMid(m),
        d: m.d,
        tick: m.tick,
        szDecimals: m.szDecimals,
        lot: m.lot,
        maxLeverage: m.maxLeverage,
      };
    },
    refuse,
    live: () => this.now >= this.feedDownUntil,
    net: (decide) => this.net(decide),
    log: (owner, kind, coin, detail, result, timing, ok) =>
      void this.log(owner, kind, coin, detail, result, timing, ok),
    positions: () =>
      [...this.positions].map(([coin, pos]) => ({
        coin,
        szi: pos.szi,
        entry: pos.entry,
        realized: pos.realized,
      })),
    leverage: (coin) =>
      this.leverageOf(this.market(coin)) as { value: number; cross: boolean },
    balance: () => (this.unified ? this.usdc : PAPER_BALANCE_USD),
    take: (coin, isBuy, qty, owner, what) =>
      void this.take(this.market(coin), isBuy, qty, owner, what),
    close: (coin, fraction, maker) => {
      try {
        const done = this.route(
          "POST",
          "/api/positions/close",
          new URLSearchParams(),
          { coin, fraction, maker },
        ) as { size: string };
        return { ok: true, size: done.size };
      } catch (error) {
        if (error instanceof Refusal) return { ok: false, why: error.message };
        throw error;
      }
    },
    closeChase: (coin, isBuy, size) => {
      const chase = this.newChase(this.market(coin), isBuy, size, "", {
        reduceOnly: true,
      });
      return {
        id: chase.id,
        filled: () => chase.filled,
        over: () => chase.outcome,
        stop: (reason) => this.finishChase(chase, "canceled", reason),
      };
    },
    makerLeg: (coin, isBuy, size) => {
      try {
        return {
          ok: true,
          id: this.startChase({ coin, is_buy: isBuy, size }).id,
        };
      } catch (error) {
        if (error instanceof Refusal) return { ok: false, why: error.message };
        throw error;
      }
    },
    stopDistances: (coin) => {
      const stop = this.stopFor(coin);
      const pos = this.positions.get(coin);
      if (!stop || !pos || !(pos.entry > 0)) return null;
      const away = (trig: Trig | null) =>
        trig ? (Math.abs(trig.trigger - pos.entry) / pos.entry) * 100 : null;
      const distances = { stop_pct: away(stop.sl), tp_pct: away(stop.tp) };
      return distances.stop_pct === null && distances.tp_pct === null
        ? null
        : distances;
    },
    armStop: (coin, distances, qty) =>
      void this.armStop(
        this.nextId++,
        this.market(coin),
        {
          stop_pct: distances.stop_pct,
          stop_px: null,
          tp_pct: distances.tp_pct,
          tp_px: null,
        },
        true,
        qty,
      ),
    pairLegs: () =>
      new Set(
        this.pairs
          .filter((pair) => pair.finished === null)
          .flatMap((pair) => [pair.a.coin, pair.b.coin]),
      ),
    spotFree: (coin) => {
      const m = this.market(coin);
      const hold = [...this.rests.values()]
        .filter((rest) => rest.coin === m.coin && !rest.isBuy)
        .reduce((sum, rest) => sum + rest.sz, 0);
      return this.lots(
        m,
        Math.max(0, (this.holdings.get(m.base ?? "") ?? 0) - hold),
      );
    },
    usdcFree: () => this.usdc,
    gate: (coin, isBuy, size, notional) =>
      this.tilt.gate(coin, isBuy, size, notional),
  });
  private stops: StopE[] = [];
  private protectors: ProtectE[] = [];
  private guardConfig: GuardConfig = { ...GUARD_PROFILES.standard };
  private guardWatch: GuardWatch[] = [];
  private guardEvents: EngineEvent[] = [];
  // `guardConfig` holds the user's own settings; WEEKEND STRICT stands in for them while `strict`
  private guardWeekend: {
    mode: WeekendMode;
    start: string;
    end: string;
    strict: boolean;
  } = { mode: "off", start: "Fri 20:45", end: "Sun 22:15", strict: false };
  /** Desktop notifications: the choice the real desk keeps in kerf.toml (`POST /api/window/notifications`). */
  private notifyMode: "off" | "critical" | "all" = "critical";
  private execLog: ExecLog[] = [];
  /** the number of the newest row of the execution log: every row has its own, growing by one */
  private logSeq = 0;
  /** above 0: the fills are those of an emergency close (an exchange stop-loss, FLATTEN ALL, FORCE FLATTEN) and are charged no builder fee, as on the exchange */
  private builderFree = 0;
  /** above zero while a fill of an algorithm KERF is paid for is being booked */
  private builderPaid = 0;
  /** the round trips of the simulated link (./link.ts) */
  private link: SimLink;
  /** exits a network stall cut short, as a test made them (`setStuckExit`); they leave with their position */
  private stuck: {
    coin: string;
    what: string;
    why: string;
    auto: boolean;
    since: number;
  }[] = [];
  private alerts: Json[] = [];
  private alertSeq = 0;
  private fills: FillRec[] = [];
  private fillSeq = 0;
  private fundings: SimPayment[] = [];
  /** the funding period last settled (see ./funding.ts) */
  private fundingPeriod: number | null = null;
  private ordersSent = 0;
  /** when each exchange action of the last minute was sent: the IP weight a desk doing the same would spend (one each) */
  private actionTimes: number[] = [];
  /** the kill switch's epoch and its check, as the core reports them (`state.panic`); the sandbox's book is its own exchange, so the check is clean at once */
  private panic: {
    epoch: number;
    last: string | null;
    last_ms: number | null;
    dropped: number;
    verify: {
      state: "clean";
      reason: string;
      started_ms: number;
      rounds: number;
      canceled: number;
      left: number;
      took_ms: number;
    } | null;
  } = { epoch: 0, last: null, last_ms: null, dropped: 0, verify: null };

  /**
   * FLATTEN ALL as two steps, as the core has it (crates/kerf/src/core_flatten.rs): the Flatten Slippage Cap (GET / POST
   * /api/flatten/config), the rounds, and what a thin book leaves (state.flatten, the page's RESIDUAL POSITION REMAINS alert and its
   * FORCE FLATTEN button, POST /api/flatten/force). The sandbox's book is deep: a FLATTEN ALL closes everything in one round unless a
   * test turns the thin book on (setThinBook).
   */
  private flat: {
    mode: "capped" | "escalating";
    cap: number;
    /** Unwind spot carry legs: a FLATTEN ALL that is not told sells the spot legs of a carry too */ unwind: boolean;
    residual: {
      coin: string;
      szi: string;
      usd: number | null;
      confirmed: boolean;
    }[];
    residualMs: number | null;
    residualCap: number;
    last: Json | null;
    thin: number;
  } = {
    mode: "capped",
    cap: FLATTEN_DEFAULT_CAP_PCT,
    unwind: true,
    residual: [],
    residualMs: null,
    residualCap: FLATTEN_DEFAULT_CAP_PCT,
    last: null,
    thin: 0,
  };

  /**
   * Test hook: a thin book. The next FLATTEN ALL closes only part of every position inside its cap and leaves "left" (a share of the
   * size, 0.4 by default) as a residual; FORCE FLATTEN, at the widest cap, closes it. setThinBook(false) is a deep book again.
   */
  setThinBook(on: boolean, left = 0.4): void {
    this.flat.thin = on ? Math.min(0.95, Math.max(0.05, left)) : 0;
  }

  /** The caps of the closing rounds a FLATTEN ALL pressed now would use, in percent of the touch. */
  private flattenCaps(): number[] {
    return this.flat.mode === "capped"
      ? [this.flat.cap, this.flat.cap]
      : [...FLATTEN_ESCALATION_PCT];
  }

  /** state.flatten and the answer of GET / POST /api/flatten/config. A residual that is closed by any means is not shown any more. */
  private flattenView(): Json {
    const before = this.flat.residual.length;
    this.flat.residual = this.flat.residual.filter((row) =>
      this.positions.has(row.coin),
    );
    if (this.flat.residual.length === 0 && before > 0)
      this.flat.residualMs = null;
    return {
      mode: this.flat.mode,
      slippage_cap_pct: this.flat.cap,
      unwind_spot: this.flat.unwind,
      caps_pct: this.flattenCaps(),
      escalation_pct: [...FLATTEN_ESCALATION_PCT],
      force_cap_pct: FLATTEN_FORCE_CAP_PCT,
      min_cap_pct: FLATTEN_MIN_CAP_PCT,
      default_cap_pct: FLATTEN_DEFAULT_CAP_PCT,
      running: null,
      last: this.flat.last,
      residual: this.flat.residual.map((row) => ({ ...row })),
      residual_ms: this.flat.residualMs,
      residual_cap_pct: this.flat.residualCap,
      spot_plan: this.flattenSpotPlan(),
    };
  }

  /**
   * What FLATTEN ALL does with spot right now: it sells only the spot legs of the active Cash & Carry pairs (`carry_legs`); spot held
   * outside any pair is never sold, and while a perp short of the same asset is open it is listed as `unhedged` (closing the short leaves it so).
   */
  private flattenSpotPlan(): { carry_legs: Json[]; unhedged: Json[] } {
    const carryLegs: Json[] = [];
    const inPairs = new Map<string, number>();
    for (const pair of this.pairs) {
      if (pair.kind !== "carry" || pair.finished !== null) continue;
      const m = this.byCoin.get(pair.a.coin);
      if (!m || !m.spot || !m.base) continue;
      const qty = Math.min(
        Math.abs(pair.a.pos),
        this.holdings.get(m.base) ?? 0,
      );
      if (qty < m.lot / 2) continue;
      inPairs.set(m.base, (inPairs.get(m.base) ?? 0) + qty);
      carryLegs.push({
        coin: m.name,
        sz: wire(qty, 5),
        usd: qty * this.bookMid(m),
        pair_id: pair.id,
        perp: pair.b.coin,
      });
    }
    const unhedged: Json[] = [];
    for (const [token, total] of this.holdings) {
      const m = this.markets.find(
        (candidate) => candidate.spot && candidate.base === token,
      );
      const perp = m?.carryPerp ? this.byCoin.get(m.carryPerp) : undefined;
      if (!m || !perp || perp.spot) continue;
      const rest = total - (inPairs.get(token) ?? 0);
      if (rest < m.lot / 2) continue;
      if ((this.positions.get(perp.coin)?.szi ?? 0) >= 0) continue;
      unhedged.push({
        coin: m.name,
        sz: wire(rest, 5),
        usd: rest * this.bookMid(m),
        pair_id: null,
        perp: perp.coin,
      });
    }
    return { carry_legs: carryLegs, unhedged };
  }

  /** POST /api/flatten/config: either field may be left out; the words of a refusal are the core's. */
  private flattenConfig(body: Json): Json {
    for (const key of Object.keys(body))
      if (key !== "mode" && key !== "slippage_cap_pct" && key !== "unwind_spot")
        refuse(
          "unknown field " +
            key +
            ", expected one of mode, slippage_cap_pct, unwind_spot",
        );
    const mode =
      body.mode === undefined || body.mode === null
        ? this.flat.mode
        : body.mode;
    if (mode !== "capped" && mode !== "escalating")
      return refuse(
        "unknown variant " +
          String(mode).slice(0, 32) +
          ", expected capped or escalating",
      );
    let cap = this.flat.cap;
    if (body.slippage_cap_pct !== undefined && body.slippage_cap_pct !== null) {
      const asked = body.slippage_cap_pct;
      if (
        typeof asked !== "number" ||
        !Number.isFinite(asked) ||
        asked < FLATTEN_MIN_CAP_PCT ||
        asked > FLATTEN_FORCE_CAP_PCT
      )
        return refuse(
          "the Flatten Slippage Cap is " +
            FLATTEN_MIN_CAP_PCT +
            "-" +
            FLATTEN_FORCE_CAP_PCT +
            " % of the touch",
        );
      cap = Math.round(asked * 100) / 100;
    }
    let unwind = this.flat.unwind;
    if (body.unwind_spot !== undefined && body.unwind_spot !== null) {
      if (typeof body.unwind_spot !== "boolean")
        return refuse("invalid type: unwind_spot, expected a boolean");
      unwind = body.unwind_spot;
    }
    if (
      mode !== this.flat.mode ||
      cap !== this.flat.cap ||
      unwind !== this.flat.unwind
    ) {
      const policy = mode !== this.flat.mode || cap !== this.flat.cap;
      const spotChanged = unwind !== this.flat.unwind;
      this.flat.mode = mode;
      this.flat.cap = cap;
      this.flat.unwind = unwind;
      let text =
        mode === "capped"
          ? "FLATTEN ALL closes with IOC orders capped at " +
            cap +
            " % of the touch; what a thin book leaves is reported, never sold through the cap"
          : "FLATTEN ALL closes with IOC orders escalating 2 % -> 5 % -> 10 % of the touch";
      if (spotChanged) {
        const spot = unwind
          ? "FLATTEN ALL also sells the spot legs of a carry (capped IOC, no builder code)"
          : "FLATTEN ALL closes perps only: the spot leg of a carry stays in the wallet, unhedged";
        text = policy ? text + "; " + spot : spot;
      }
      this.log("manual", "flatten", "", text, "ok");
      this.send(this.stateMessage());
    }
    return this.flattenView();
  }

  /** POST /api/flatten/force (FORCE FLATTEN (10% CAP)): every position still open is closed at the widest cap. */
  private flattenForce(): Json {
    if (this.positions.size === 0) {
      this.flat.residual = [];
      this.flat.residualMs = null;
      return refuse("no position is open: nothing to force");
    }
    const open = this.positions.size;
    // an emergency close: no builder fee
    this.withoutBuilder(() => {
      for (const [coin, pos] of [...this.positions])
        this.take(
          this.byCoin.get(coin)!,
          pos.szi < 0,
          Math.abs(pos.szi),
          "flatten",
          "reduce-only",
        );
    });
    this.flat.residual = [];
    this.flat.residualMs = null;
    this.flat.last = {
      reason: "FORCE FLATTEN",
      started_ms: this.now,
      rounds_sent: 1,
      caps_pct: [FLATTEN_FORCE_CAP_PCT],
      flat_ms: 80,
      took_ms: 80,
      state: "flat",
      residual: 0,
    };
    this.alert(
      "critical",
      "",
      "FORCE FLATTEN: closing " +
        open +
        " position(s) with reduce-only IOC orders capped at " +
        FLATTEN_FORCE_CAP_PCT +
        " % of the touch",
    );
    this.log(
      "panic",
      "flatten",
      "",
      "FORCE FLATTEN: no position is left (1 closing round(s), flat 80 ms after the press)",
      "flat",
    );
    this.send(this.stateMessage());
    return { positions: open, cap_pct: FLATTEN_FORCE_CAP_PCT };
  }

  /** What FLATTEN ALL left after its closing rounds: the verdict of step 2 (a residual with its alert, or flat). */
  private flattenVerdict(): void {
    const rounds =
      this.flat.mode === "capped" ? 2 : FLATTEN_ESCALATION_PCT.length;
    const caps = this.flattenCaps();
    const cap = caps[caps.length - 1];
    const rows = [...this.positions].map(([coin, pos]) => {
      const m = this.byCoin.get(coin)!;
      return {
        coin,
        szi: wire(pos.szi, m.szDecimals),
        usd: Math.abs(pos.szi) * this.bookMid(m),
        confirmed: true,
      };
    });
    this.flat.residual = rows;
    this.flat.residualMs = rows.length > 0 ? this.now : null;
    this.flat.residualCap = cap;
    // one cap per round that went out: caps_pct.length === rounds_sent
    const sent = rows.length > 0 ? rounds : 1;
    this.flat.last = {
      reason: "FLATTEN ALL",
      started_ms: this.now,
      rounds_sent: sent,
      caps_pct: caps.slice(0, sent),
      flat_ms: rows.length > 0 ? null : 80,
      took_ms: rows.length > 0 ? 900 : 80,
      state: rows.length > 0 ? "residual" : "flat",
      residual: rows.length,
    };
    if (rows.length === 0) return;
    const list = rows
      .map(
        (row) =>
          this.byCoin.get(row.coin)!.name +
          " " +
          row.szi +
          " ($" +
          row.usd!.toFixed(2) +
          ")",
      )
      .join(", ");
    const text =
      "RESIDUAL POSITION REMAINS after FLATTEN ALL: " +
      list +
      " - the book did not take it within " +
      cap +
      " % of the price at the press (the slippage cap). FORCE FLATTEN (" +
      FLATTEN_FORCE_CAP_PCT +
      "% CAP) closes it now, or close it by hand";
    this.log("panic", "flatten", "", text, "residual", NO_TIMING, false);
    this.alert("critical", "", text);
  }

  private panicBegin(reason: string): number {
    this.panic = {
      epoch: this.panic.epoch + 1,
      last: reason,
      last_ms: Date.now(),
      dropped: this.panic.dropped,
      verify: {
        state: "clean",
        reason,
        started_ms: Date.now(),
        rounds: 1,
        canceled: 0,
        left: 0,
        took_ms: 700,
      },
    };
    return this.panic.epoch;
  }
  private savingsUsd = 0;
  /** the fee savings of every maker fill of the session, added up as each fill is booked (the header's SESSION FEE SAVINGS) */
  private feeSavings = newFeeSavings();
  private feeSaved = 0;
  private impactSaved = 0;
  private passiveUsd = 0;
  private twapSaved = 0;
  private twapUsd = 0;
  private retreats = 0;
  private verdicts = 0;
  private confirmed = 0;
  private leverage = new Map<string, { value: number; cross: boolean }>();
  private oneClick = false;
  private dmsEnabled = false;
  /** Keep Awake: a browser page cannot keep a computer awake, and the state says so */
  private keepAwake = {
    on: false,
    display: false,
    active: false,
    method: null as string | null,
    error: "not available in the browser" as string | null,
  };
  private radarFilter: {
    class: "all" | "hip3" | "crypto";
    min_volume_usd: number;
  } = { class: "all", min_volume_usd: 250_000 };
  private candleWatch: { coin: string; interval: CandleInterval } | null = null;
  private candleCache = new Map<string, Candle[]>();
  /** further connections of the page, each with a candle chart of its own (`attachSide`) */
  private sides = new Map<
    number,
    { out: Out; watch: { coin: string; interval: CandleInterval } | null }
  >();
  // what the desk recorded since the sandbox started (./recording.ts)
  private recording = new SimRecording({
    now: () => this.now,
    live: () => this.now >= this.feedDownUntil,
    coins: () => this.markets.map((m) => m.coin),
    fresh: (coin) => this.byCoin.get(coin)?.fresh ?? [],
    book: (coin) => {
      const book = this.bookMessage(this.market(coin)) as {
        bids: [string, string, number][];
        asks: [string, string, number][];
      };
      const levels = (side: [string, string, number][]): [number, number][] =>
        side.map(([px, sz]) => [Number(px), Number(sz)]);
      return { bids: levels(book.bids), asks: levels(book.asks) };
    },
    oi: (coin) => {
      const m = this.byCoin.get(coin);
      return m && !m.spot ? m.oiUsd / m.mid : null;
    },
    known: (coin) => this.byCoin.has(coin),
    refuse,
  });
  // the fee tier, the referral code and the read-only feeds switch of Setup (./setup.ts)
  readonly setup = new SimSetup({
    now: () => this.now,
    bound: () => this.bound,
    live: () => this.simulatedLive,
    refuse,
    // the feeds switch changed: the hello, and what hangs on it (the rules' status and the Shield) go out at once
    announce: () => {
      this.send(this.hello());
      this.send({ t: "rules", ...this.rules.view() });
      this.send(this.stateMessage());
    },
  });
  // the L2 Replay Lab: recordings of the book and tape, and replays of them (./l2lab.ts)
  readonly l2lab = new SimL2Lab({
    now: () => this.now,
    selected: () => this.selected,
    refuse,
  });
  // the fill history, the position shortcuts and the sub-accounts of Stage C (./stageC.ts)
  readonly stageC = new SimStageC({
    now: () => this.now,
    selected: () => this.selected,
    refuse,
    seed: () => this.seed,
    bound: () => this.bound,
    desks: this.desks,
    desksChanged: () => this.send(this.desks.message()),
    announce: () => this.send(this.hello()),
    market: (coin) => {
      const m = this.byCoin.get(coin);
      return m
        ? {
            coin: m.coin,
            name: m.name,
            spot: m.spot,
            d: m.d,
            tick: m.tick,
            szDecimals: m.szDecimals,
            lot: m.lot,
            mid: this.bookMid(m),
            takerBps: m.takerBps,
            makerBps: m.makerBps,
            builderBps: m.builderBps,
          }
        : null;
    },
    candles: (coin, interval) => this.candlesOf(coin, interval),
    position: (coin) => {
      const pos = this.positions.get(coin);
      return pos ? { szi: pos.szi, entry: pos.entry } : null;
    },
    sessionFills: (coin) =>
      this.fills
        .filter((fill) => fill.coin === coin)
        .map((fill) => ({
          id: fill.id,
          t: fill.t,
          px: fill.px,
          sz: fill.sz,
          usd: fill.usd,
          isBuy: fill.isBuy,
          fee: fill.fee,
          realized: fill.realized,
          liquidity: fill.liquidity,
        })),
  });
  // price alerts (./alerts.ts)
  private priceAlerts = new SimPriceAlerts({
    now: () => this.now,
    nextId: () => this.nextId++,
    quote: (coin) => {
      const m = this.market(coin);
      return {
        coin: m.coin,
        name: m.name,
        price: m.spot ? this.bookMid(m) : this.snap(m, m.mid),
      };
    },
    refuse,
    alert: (level, coin, message) => this.alert(level, coin, message),
  });
  // named layouts (./layouts.ts)
  private layouts = new SimLayouts({ now: () => this.now, refuse });
  // KERF Script (./scripts.ts): the desk's script routes over this market, strategies that trade through the engines above
  private scripts = new SimScripts({
    now: () => this.now,
    started: () => this.started,
    refuse,
    coins: () => this.markets.map((m) => m.coin),
    market: (coin) => {
      const m = this.market(coin);
      return {
        coin: m.coin,
        name: m.name,
        spot: m.spot,
        idx: m.idx,
        shape: this.shapeIdx(m),
        tradedPerMs: tradedPerMs(m),
        sigma: this.groups.get(m.group)!.sigma,
        takerBps: m.takerBps,
        makerBps: m.makerBps,
        builderBps: m.builderBps,
        funding: m.funding,
        oiUsd: m.oiUsd,
        mid: this.bookMid(m),
        oracle: m.oracle,
      };
    },
    candles: (coin, interval) => this.candlesOf(coin, interval),
    snap: (coin, px) => this.snap(this.market(coin), px),
    flow: (coin, from, to, span) => {
      const read = this.recording.flow(
        new URLSearchParams({
          coin,
          from: String(from),
          to: String(to),
          interval: String(span),
        }),
      );
      return {
        bars: read.bars.map((bar) => ({
          t_ms: bar.t_ms,
          buy: bar.buy,
          sell: bar.sell,
        })),
        intervals: read.coverage.intervals,
        dropped: read.dropped,
      };
    },
    position: (coin) => {
      const pos = this.positions.get(coin);
      return {
        szi: pos?.szi ?? 0,
        upnl: pos ? pos.szi * (this.bookMid(this.market(coin)) - pos.entry) : 0,
      };
    },
    pnlSince: (coin, since) => {
      const pos = this.positions.get(coin);
      const open = pos
        ? pos.szi * (this.bookMid(this.market(coin)) - pos.entry)
        : 0;
      return this.fills
        .filter((fill) => fill.coin === coin && fill.t >= since)
        .reduce((sum, fill) => sum + fill.realized - fill.fee, open);
    },
    busy: (coin) => {
      const working =
        this.chases.some(
          (chase) => chase.coin === coin && !chase.outcome && !chase.hidden,
        ) ||
        this.ladders.some(
          (ladder) =>
            ladder.coin === coin &&
            (ladder.phase === "placing" || ladder.phase === "working"),
        );
      return working ? "an order of this market is still working" : null;
    },
    enter: (coin, isBuy, usd, mode, stop) => {
      const m = this.market(coin);
      const exchangeStop = stop.stop_pct || stop.tp_pct ? stop : undefined;
      if (mode === "ioc") {
        const sz = this.orderSize(m, usd, undefined);
        this.take(m, isBuy, sz, "script", "Ioc");
        if (exchangeStop)
          this.route("POST", "/api/positions/stop", new URLSearchParams(), {
            coin,
            ...exchangeStop,
          });
        return `${this.side(isBuy)} ${this.sz(m, sz)} ${m.name} IOC at the touch`;
      }
      if (mode === "scaled") {
        const done = this.route(
          "POST",
          "/api/ladder/start",
          new URLSearchParams(),
          {
            coin,
            is_buy: isBuy,
            orders: 5,
            start_bps: 0,
            end_bps: 50,
            total_usd: usd,
            exchange_stop: exchangeStop,
          },
        ) as { id: number };
        return `${this.side(isBuy)} ladder #${done.id}: 5 orders to 50 bps, $${usd}`;
      }
      const chase = this.startChase({
        coin,
        is_buy: isBuy,
        usd,
        exchange_stop: exchangeStop,
      });
      return `${this.side(isBuy)} Smart Maker #${chase.id}, $${usd} ${m.name}`;
    },
    leave: (coin, mode) => {
      const m = this.market(coin);
      if (mode === "flatten") {
        this.route("POST", "/api/positions/flatten", new URLSearchParams(), {
          coin,
        });
        return `FLATTEN ${m.name}`;
      }
      const done = this.route(
        "POST",
        "/api/positions/close",
        new URLSearchParams(),
        { coin, fraction: 1, maker: true },
      ) as { id: number };
      return `Chase Close #${done.id} on ${m.name}`;
    },
    flatten: (coin) => {
      this.route("POST", "/api/positions/flatten", new URLSearchParams(), {
        coin,
      });
      return `FLATTEN ${this.market(coin).name}`;
    },
    // Propose mode: the strategy asks the proposal queue below (./proposals.ts) instead of placing
    propose: (ask) => {
      const p = this.proposals.scriptPropose(ask);
      return {
        id: p.id,
        status: p.status,
        task_id: p.execution?.task_id ?? null,
      };
    },
    proposalOf: (name, id) => this.proposals.scriptStatus(name, id),
    withdraw: (name, id, why) => this.proposals.scriptWithdraw(name, id, why),
    dataset: (id) => {
      try {
        return this.imports.load(id);
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
    },
  });
  private pairWatch: {
    a: string;
    b: string;
    long: boolean;
    beta: number;
    points: Json[];
  } | null = null;
  // Tilt Guard (./tilt.ts): a port of the desk's discipline limits, fed with this account's fills
  readonly tilt: SimTilt = new SimTilt({
    now: () => this.now,
    refuse,
    equity: () => this.paperAccount().value,
    position: (coin) => this.positions.get(coin)?.szi ?? 0,
    isSpot: (coin) => this.byCoin.get(coin)?.spot === true,
    log: (owner, kind, coin, detail, result, ok) =>
      void this.log(owner, kind, coin, detail, result, NO_TIMING, ok),
    alert: (level, coin, message) => this.alert(level, coin, message),
    close: (positions) =>
      void (positions
        ? this.flattenAll(this.flat.unwind, this.flat.thin)
        : this.cancelAll(null)),
  });
  // X-Ray (./xray.ts): the whale accounts and a vault, and the scanner that reads them; made once the markets exist
  readonly xray: SimXray;
  // Top traders (./topTraders.ts): a made-up leaderboard and the positions of its best, behind the switch of the real desk (off until the person agrees)
  readonly top: SimTopTraders;
  private feedDownUntil = 0;
  private dirty = false;
  /** the order flow signals of each market, made once its first book is in (./micro.ts) */
  private micro = new Map<string, Microstructure>();
  // News-to-Trade (./news.ts): the headlines the test button puts in, and the rules they match
  private news: SimNews = new SimNews({
    now: () => this.now,
    markets: () =>
      this.markets
        .filter((m) => !m.spot)
        .map((m) => ({
          coin: m.coin,
          symbol: m.coin.includes(":")
            ? m.coin.slice(m.coin.indexOf(":") + 1)
            : m.coin,
        })),
    has: (coin) => this.byCoin.has(coin),
    refuse,
    match: (item) => this.rules.matchNews(item),
  });
  // the No-Code rule matrix (./rules.ts): judged on this market's own flow, its order actions go to the paper desk
  private rules: SimRules = new SimRules({
    now: () => this.now,
    has: (coin) => this.byCoin.has(coin),
    readings: (coin) => this.ruleReadings(coin),
    live: () => false,
    refuse,
    alert: (level, coin, text) => this.alert(level, coin, text),
    smartMaker: (coin, action) =>
      this.ruleOrder(() => {
        const done = this.route(
          "POST",
          "/api/chase/start",
          new URLSearchParams(),
          {
            coin,
            is_buy: action.side === "buy",
            usd: action.usd,
            offset_ticks: action.offset_ticks,
            reduce_only: action.reduce_only,
            exchange_stop: action.stop_pct
              ? { stop_pct: action.stop_pct }
              : undefined,
          },
        ) as { id: number };
        return `Smart Maker #${done.id} started`;
      }),
    closePosition: (coin, action) => {
      const m = this.market(coin);
      const held = Math.abs(this.positions.get(coin)?.szi ?? 0);
      const closed = (sz: number, usd: number) =>
        `closed ${this.sz(m, sz)} ${m.name} at ${pxText(this.px(m, usd / sz))} ($${usd.toFixed(2)})`;
      const maker: { chase?: ChaseE } = {};
      const done = this.ruleOrder(() => {
        const answer = this.route(
          "POST",
          "/api/positions/close",
          new URLSearchParams(),
          { coin, fraction: action.fraction, maker: action.maker },
        ) as { id?: number };
        if (answer.id === undefined) {
          const fill = this.fills[this.fills.length - 1];
          return closed(fill.sz, fill.usd);
        }
        maker.chase = this.chases.find((c) => c.id === answer.id);
        return `Smart Maker #${answer.id} is closing ${Math.round(action.fraction * 100)}% of ${this.sz(m, held)} ${m.name}`;
      });
      const { chase } = maker;
      if (!chase) return done;
      return {
        ...done,
        over: () => {
          if (!chase.outcome) return null;
          if (!(chase.filled > 0))
            return {
              ok: false,
              detail: `Smart Maker #${chase.id} ended: nothing was closed`,
            };
          const left = chase.total - chase.filled;
          const words = closed(chase.filled, chase.filledUsd);
          return left > chase.total * 1e-9
            ? {
                ok: false,
                detail: `${words}, ${this.sz(m, left)} more did not fill`,
              }
            : { ok: true, detail: words };
        },
      };
    },
    cancelOrders: (coin) =>
      this.ruleOrder(() => {
        this.cancelAll(coin);
        return "the market's orders canceled";
      }),
    news: () => this.news.list(),
    feedsOn: () => this.setup.referenceOn(),
    hold: () => this.snipe.view(this.now),
    leaderMid: (coin) => {
      const m = this.byCoin.get(coin);
      return m && !m.spot && !m.hip3 ? this.bookMid(m) : null;
    },
    cancelMakers: (scope, ruleCoin, leaders, by) =>
      this.snipeCancelMakers(scope, ruleCoin, leaders, by),
    pauseMaker: (seconds, by) => {
      this.snipe.pause(seconds, by, this.now);
      this.alert(
        "info",
        "",
        `Anti-Snipe: Smart Maker held for ${seconds} s by rule ${by}; stops and positions untouched`,
      );
      const engines = this.chases.filter(
        (chase) => !chase.outcome && !chase.hidden,
      ).length;
      return {
        ok: true,
        detail: `${engines} engine${engines === 1 ? "" : "s"} held for ${seconds} s, quotes pulled; stops untouched`,
      };
    },
  });
  /** the hold the Anti-Snipe actions put on the Smart Makers (./snipe.ts) */
  private snipe = new SimSnipe();
  /** Crash Mode: the surge detector, the person's choice and the test storm (./crash.ts) */
  readonly crash: SimCrash = new SimCrash({
    now: () => this.now,
    refuse,
    burst: () => this.stormBurst(),
    send: (message) => this.send(message),
  });
  // the tasks of the bots the BOTS chip lists, and its routes (./bots.ts)
  readonly bots = new SimBots({
    now: () => this.now,
    refuse,
    mid: (coin) => this.byCoin.get(coin)?.mid ?? null,
  });
  /** the BOTS mode's routes: five bots as the design draws them with `?bots=1`, none without */
  botsDesk = new SimBotsDesk(
    {
      now: () => this.now,
      refuse,
      // a bot's orders stand at the price of the sandbox's market, and not beside a position of the account
      mid: (coin) => {
        const m = this.byCoin.get(coin);
        return m ? this.bookMid(m) : null;
      },
      position: (coin) => this.positions.get(coin)?.szi ?? 0,
    },
    true,
  );
  // the MCP panel and the simulated MCP server behind its Inspector (./mcp.ts), and the offline data imports (./importer.ts)
  private mcp = new SimMcp(refuse, {
    now: () => this.now,
    selected: () => this.selected,
    market: (coin, levels) => this.mcpMarket(coin, levels),
    micro: (coin) => this.microOf(coin),
    xray: () => this.xray.message(),
    zones: (coin) => this.xray.zonesAt(coin),
    read: (path) => this.mcpRoute("GET", path, {}),
    ask: (path, body) => this.mcpRoute("POST", path, body),
    state: () => this.stateMessage(),
    propose: (args, client) => {
      const answer = this.proposals.mcpPropose(args, client);
      // the page learns of it at once, as it does of a proposal the core takes
      this.dirty = true;
      return answer;
    },
    proposeLook: (kind, args, client) => {
      const answer = this.proposals.mcpProposeLook(kind, args, client);
      this.dirty = true;
      return answer;
    },
    proposals: (args, client) => this.proposals.mcpMine(args, client),
    scorecard: (args, client) => this.proposals.mcpScorecard(args, client),
    rules: () => {
      const view = this.rules.list();
      return { count: view.rules.length, paused: view.paused };
    },
  });
  // kerf-theme.toml without a file (./theme.ts): the chosen palette is kept in memory
  private readonly themeSim = new SimTheme();
  /** whether this core has a theme file at all (an older one does not: it sends no message and answers no route) */
  private readonly themeOn: boolean;
  // the agents' proposals (./proposals.ts): a confirm runs the order form's own routes on this desk
  readonly proposals = new SimProposals({
    now: () => this.now,
    mode: () => (this.simulatedLive ? "live" : "paper"),
    botsPaused: () => this.bots.isPaused,
    botsWhy: () => this.bots.pauseText,
    market: (coin) => {
      const m = this.byCoin.get(coin);
      return m
        ? {
            coin: m.coin,
            name: m.name,
            spot: m.spot,
            mid: this.bookMid(m),
            bid: m.bid,
            ask: m.ask,
            tick: m.tick,
            makerBps: m.makerBps,
            builderBps: m.builderBps,
            takerBps: m.takerBps,
          }
        : null;
    },
    position: (coin) => this.positions.get(coin)?.szi ?? 0,
    stale: () => this.now < this.feedDownUntil,
    taskActive: (id) =>
      this.chases.some((chase) => chase.id === id && !chase.outcome),
    oneClick: () => this.oneClick,
    run: (path, body) => {
      try {
        return {
          ok: true,
          data: this.route("POST", path, new URLSearchParams(), body) as Record<
            string,
            unknown
          >,
        };
      } catch (error) {
        if (error instanceof Refusal)
          return { ok: false, error: error.message };
        throw error;
      }
    },
    request: (method, path, body) => {
      try {
        return {
          ok: true,
          data: this.route(method, path, new URLSearchParams(), body) as Record<
            string,
            unknown
          >,
        };
      } catch (error) {
        if (error instanceof Refusal)
          return { ok: false, error: error.message };
        throw error;
      }
    },
    log: (kind, coin, detail, result, ok) =>
      void this.log("proposal", kind, coin, detail, result, NO_TIMING, ok),
    audit: (row) => this.mcp.record(row),
    refuse,
  });
  private imports = new SimImports(
    () => this.now,
    () => this.seed,
  );

  constructor(options: DeskOptions = {}) {
    this.seed = options.seed ?? 20_261_127;
    this.link = new SimLink(this.seed);
    if (options.account) this.bound = SANDBOX_PRESET_ACCOUNT;
    this.themeOn = options.theme !== false;
    this.mrnd = mulberry32(this.seed);
    this.ernd = mulberry32(this.seed ^ 0x5bd1e995);
    const warmup = options.warmupTicks ?? 2400;
    const now = options.now ?? 1_795_800_000_000;
    this.now = now - warmup * TICK_MS;
    MARKET_DEFS.forEach((listed, idx) => {
      const asked = options.prices?.[listed.coin];
      const def = asked && asked > 0 ? { ...listed, px: asked } : listed;
      const spot = def.kind === "spot";
      const d = pxDecimals(def.px, def.szDecimals, spot ? 8 : 6);
      let group = this.groups.get(def.group);
      if (!group) {
        group = {
          u: def.px,
          u0: def.px,
          drift: 0,
          sigma: def.hip3
            ? 0.00009
            : def.volume > 500_000_000
              ? 0.00013
              : 0.00017,
        };
        this.groups.set(def.group, group);
      }
      const growth = Boolean(def.growth);
      const market: Mkt = {
        ...def,
        idx,
        d,
        tick: Number(`1e-${d}`),
        lot: Number(`1e-${def.szDecimals}`),
        spot,
        takerBps: spot ? 7 : def.hip3 ? (growth ? 0.9 : 9) : 4.5,
        makerBps: spot ? 4 : def.hip3 ? (growth ? 0.3 : 3) : 1.5,
        builderBps: growth ? 0.2 : 0.5,
        ratio: def.px / group.u0,
        off: 0,
        oracleOff: 0,
        mid: def.px,
        bidIdx: 0,
        spr: def.spreadTicks,
        bid: def.px,
        ask: def.px,
        oracle: def.px,
        sprMedian: 0,
        depthMedian: 0,
        hist: [],
        prints: [],
        fresh: [],
      };
      this.markets.push(market);
      this.byCoin.set(def.coin, market);
    });
    // the market the desk opens on: the one asked for when the simulation lists it
    if (options.coin && this.byCoin.has(options.coin))
      this.selected = options.coin;
    this.xray = new SimXray(
      {
        now: () => this.now,
        selected: () => this.selected,
        live: () => this.now >= this.feedDownUntil,
        refuse,
        quote: (coin) => {
          const m = this.byCoin.get(coin);
          return m && !m.spot
            ? {
                coin: m.coin,
                name: m.name,
                dex: m.dex,
                mid: this.bookMid(m),
                bid: m.bid,
                ask: m.ask,
                tick: m.tick,
                lot: m.lot,
                szDecimals: m.szDecimals,
                maxLeverage: m.maxLeverage,
                depthUsd: m.depthUsd,
              }
            : null;
        },
        perps: () =>
          this.markets
            .filter((m) => !m.spot)
            .map((m) => ({
              coin: m.coin,
              name: m.name,
              dex: m.dex,
              mid: this.bookMid(m),
              bid: m.bid,
              ask: m.ask,
              tick: m.tick,
              lot: m.lot,
              szDecimals: m.szDecimals,
              maxLeverage: m.maxLeverage,
              depthUsd: m.depthUsd,
            })),
        alert: (coin, message) => this.alert("info", coin, message, "signal"),
        // the prints of an account's order are prints of the market: the tape, the recording and the book's resting orders see them like any other
        tape: (coin, buy, prices, sz) => {
          const m = this.market(coin);
          const each = Math.max(m.lot, this.lots(m, sz / prices.length));
          // one account's order: its fills carry one key
          const k = 1000 + (this.tickNo % 50);
          for (const px of prices) {
            const print = { t: this.now, px, sz: each, buy, k };
            m.prints.push(print);
            m.fresh.push(print);
          }
          if (m.prints.length > 240) m.prints.splice(0, m.prints.length - 200);
        },
      },
      this.seed,
    );
    this.top = new SimTopTraders(
      {
        now: () => this.now,
        selected: () => this.selected,
        perps: () =>
          this.markets
            .filter((m) => !m.spot)
            .map((m) => ({
              coin: m.coin,
              mid: this.bookMid(m),
              szDecimals: m.szDecimals,
            })),
        refuse,
        // an alert of the X-Ray kind, and its row in the execution log (owner and action `xray`), as the core makes them
        alert: (coin, message, sound) => {
          this.log("xray", "xray", coin, message, "alert", NO_TIMING, true);
          this.alert("info", coin, message, sound);
        },
        send: (message) => this.send(message as Json),
        announce: () => this.send(this.hello()),
      },
      this.seed,
    );
    for (let i = 0; i < warmup; i += 1) {
      this.marketTick();
      this.xray.step();
      this.stepMicro();
    }
    this.started = this.now;
    if (options.bots) this.bots.demo();
    if (options.bots)
      this.botsDesk = new SimBotsDesk({
        now: () => this.now,
        refuse,
        mid: (coin) => {
          const m = this.markets.find((x) => x.coin === coin);
          return m ? this.bookMid(m) : null;
        },
        position: (coin) => this.positions.get(coin)?.szi ?? 0,
      });
  }

  // numbers

  private market(coin: unknown): Mkt {
    const market = typeof coin === "string" ? this.byCoin.get(coin) : undefined;
    return market ?? refuse(`unknown market ${String(coin)}`);
  }

  private px(m: Mkt, px: number): string {
    return wire(px, m.d);
  }

  private sz(m: Mkt, sz: number): string {
    return wire(sz, m.szDecimals);
  }

  private snap(m: Mkt, px: number): number {
    return Number((Math.round(px / m.tick) * m.tick).toFixed(m.d));
  }

  private lots(m: Mkt, sz: number): number {
    return Number(
      (Math.floor(sz / m.lot + 1e-9) * m.lot).toFixed(m.szDecimals),
    );
  }

  private gauss(): number {
    // the sum of three uniforms: bell-shaped enough for a price walk
    return (this.mrnd() + this.mrnd() + this.mrnd() - 1.5) * 2;
  }

  private signUs(): number {
    return Math.round(
      42 + this.ernd() * 190 + (this.ernd() < 0.08 ? this.ernd() * 260 : 0),
    );
  }

  private ackMs(): number {
    return (
      Math.round(
        (86 +
          this.ernd() * 120 +
          (this.ernd() < 0.06 ? this.ernd() * 180 : 0)) *
          10,
      ) / 10
    );
  }

  private net(decide = false): Timing {
    return {
      decide_us: decide ? Math.round(140 + this.ernd() * 800) : null,
      sign_us: this.signUs(),
      ack_ms: this.ackMs(),
    };
  }

  /** the size resting at the k-th level from the touch (0 = best) */
  private levelSz(m: Mkt, bid: boolean, k: number): number {
    const index = bid ? m.bidIdx - k : m.bidIdx + m.spr + k;
    const epoch = Math.floor((this.tickNo + (Math.abs(index) % 37)) / 40);
    const noise = 0.25 + 1.6 * hash01(m.idx * 2 + (bid ? 0 : 1), index, epoch);
    const depth = k === 0 ? 0.45 : 1 + 0.06 * k;
    return Math.max(m.lot, this.lots(m, (m.depthUsd * noise * depth) / m.mid));
  }

  private sideUsd(m: Mkt, bid: boolean): number {
    let usd = 0;
    for (let k = 0; k < 20; k += 1)
      usd +=
        this.levelSz(m, bid, k) *
        (bid ? m.bid - k * m.tick : m.ask + k * m.tick);
    return usd;
  }

  // order flow signals

  /**
   * The size the book message shows at the k-th level: the engines' own (`levelSz`), and now and then a wall in the levels a
   * little away from the touch (./chartLive.ts), so the chart's Walls overlay has some to show. The signals read the same book.
   */
  private shownSz(m: Mkt, bid: boolean, k: number): number {
    const index = bid ? m.bidIdx - k : m.bidIdx + m.spr + k;
    return (
      this.levelSz(m, bid, k) *
      (k >= OBI_LEVELS ? wallFactor(m.idx, index, this.tickNo) : 1)
    );
  }

  /** The top `n` levels of a side as the book message gives them (same prices and sizes), best first. */
  private bookLevels(m: Mkt, bid: boolean, n: number): Level[] {
    const out: Level[] = [];
    for (let k = 0; k < n; k += 1) {
      const px = bid ? m.bid - k * m.tick : m.ask + k * m.tick;
      if (!(px > 0)) break;
      out.push([
        Number(px.toFixed(m.d)),
        Number(this.shownSz(m, bid, k).toFixed(m.szDecimals)),
      ]);
    }
    return out;
  }

  /**
   * The signals of every market follow its book and its prints: the book first, then the prints,
   * then what they complete. Nothing arrives while the feed is down. The Smart Maker tasks of a
   * market read its flow after that.
   */
  private stepMicro() {
    if (this.now < this.feedDownUntil) return;
    for (const m of this.markets) {
      let micro = this.micro.get(m.coin);
      if (!micro) {
        micro = new Microstructure(m.volume);
        this.micro.set(m.coin, micro);
      }
      micro.onBook(
        this.bookLevels(m, true, OBI_LEVELS),
        this.bookLevels(m, false, OBI_LEVELS),
        m.tick,
        this.now,
      );
      for (const print of m.fresh)
        micro.onTrade(print.px, print.sz, print.buy, this.now);
    }
    for (const chase of this.chases) {
      const micro = this.micro.get(chase.coin);
      if (micro && !chase.outcome)
        this.toxicityFlow(chase, micro.signals(this.now));
    }
  }

  /** What a rule reads of a market: the book, the flow, X-Ray, the position (./rules.ts). */
  private ruleReadings(coin: string): RuleReadings | null {
    const m = this.byCoin.get(coin);
    if (!m) return null;
    const micro = this.microOf(coin);
    const mid = this.bookMid(m);
    const pos = this.positions.get(coin);
    const lastAt = (side: "bid" | "ask") =>
      micro?.absorptions.find((a) => a.side === side)?.at_ms ?? null;
    return {
      mid: mid > 0 ? mid : null,
      obi: micro?.obi ?? null,
      vpin: micro?.vpin ?? null,
      absorbed: { bid: lastAt("bid"), ask: lastAt("ask") },
      xray:
        !m.spot &&
        (coin === this.selected ||
          this.xray.config.scan_markets.includes(coin) ||
          this.xray.rows.some((row) => row.coin === coin)),
      prints_from: this.xray.config.min_print_usd,
      prints: this.xray.rows
        .filter((row) => row.coin === coin)
        .map((row) => ({
          buy: row.buy,
          usd: row.usd,
          intent: row.intent,
          at_ms: row.seen_ms,
        })),
      zones: this.xray
        .zonesAt(coin)
        .map((zone) => ({
          longs: zone.side === "long",
          usd: zone.notional_usd,
          distance_bps: zone.distance_bps,
        })),
      funding_bps_h: m.spot ? null : m.funding * 10_000,
      spread_bps: m.mid > 0 ? ((m.ask - m.bid) / m.mid) * 10_000 : null,
      position: pos?.szi ?? 0,
      upnl: pos ? pos.szi * (mid - pos.entry) : null,
    };
  }

  /** An order of a rule on the paper desk: what it did, or the desk's reason for refusing. */
  private ruleOrder(run: () => string): { ok: boolean; detail: string } {
    try {
      return { ok: true, detail: run() };
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, detail: error.message };
      throw error;
    }
  }

  /** The signals of a market as `state.micro` shows them: null before its first book. */
  microOf(coin: string): Micro | null {
    const micro = this.micro.get(coin);
    return micro && micro.last() > 0 ? micro.view(coin, this.now) : null;
  }

  /**
   * The Toxicity Guard of a task reads the flow of its market (`on_flow` of the core's chaser):
   * an absorption on the order's own side brings it back at once; one-sided flow (VPIN) with the
   * book leaning against the order steps it back, and very one-sided flow takes it off the book
   * until the flow calms down.
   */
  private toxicityFlow(chase: ChaseE, flow: FlowSignals) {
    const state = chase.toxState;
    state.vpin = flow.vpin;
    state.obi = flow.obi;
    const cfg = chase.tox;
    if (!cfg.enabled || chase.outcome) return;
    const own = chase.isBuy ? "bid" : "ask";
    if (cfg.absorption_returns && flow.absorbing === own) {
      const shieldBack =
        chase.retreatUntil !== null && this.now < chase.retreatUntil;
      if (state.level !== 0 || shieldBack) {
        state.level = 0;
        state.until = 0;
        chase.retreatUntil = null;
        // the next requote is not held back by the throttle
        chase.lastQuote = 0;
        state.stats.absorption_returns += 1;
        this.event(
          chase.events,
          "toxicity",
          `absorption on the ${own}: back to the best ${own}`,
        );
      }
      return;
    }
    const against = flow.obi === null ? 0 : chase.isBuy ? -flow.obi : flow.obi;
    const vpin = flow.vpin ?? 0;
    // A step back or a pause holds while the flow stays one-sided and the book still leans against
    // the order: the book leveling out is what says the move is over.
    if (
      state.level !== 0 &&
      vpin >= cfg.vpin_high - cfg.vpin_release &&
      against >= cfg.obi_against * 0.5
    )
      state.until = Math.max(state.until, this.now + STEP_BACK_TICK_MS);
    const want: ToxLevel =
      against < cfg.obi_against
        ? 0
        : vpin >= cfg.vpin_pause
          ? 2
          : vpin >= cfg.vpin_high
            ? 1
            : 0;
    if (want === 0) return;
    state.until = Math.max(state.until, this.now + cfg.hold_ms);
    if (want > state.level) {
      let text: string;
      if (want === 2) {
        state.stats.pauses += 1;
        text = `toxicity: VPIN ${vpin.toFixed(2)}, book ${signed2(against)} against the order - off the book until the flow calms down`;
      } else {
        state.stats.retreats += 1;
        text = `toxicity: VPIN ${vpin.toFixed(2)}, book ${signed2(against)} against the order - ${cfg.retreat_ticks} tick(s) back`;
      }
      state.level = want;
      chase.lastQuote = 0;
      this.event(chase.events, "toxicity", text);
    }
  }

  /** How far the Toxicity Guard holds a task's order back now: a hold that ran out is over. */
  private toxLevel(chase: ChaseE): ToxLevel {
    const state = chase.toxState;
    if (state.level !== 0 && this.now >= state.until) {
      state.level = 0;
      chase.lastQuote = 0;
    }
    return state.level;
  }

  private toxicityJson(chase: ChaseE): ChaseToxicity {
    const { level, until, vpin, obi, stats } = chase.toxState;
    return {
      enabled: chase.tox.enabled,
      state: level === 2 ? "pause" : level === 1 ? "retreat" : "none",
      ticks: level === 0 ? 0 : chase.tox.retreat_ticks,
      until_ms: level === 0 ? null : until,
      vpin,
      obi,
      stats: { ...stats },
    };
  }

  /** The Toxicity Guard a request asks for: the core's defaults for what it leaves out, a refusal for what is not a number or a switch. */
  private toxicityOf(raw: unknown): ToxicityConfig {
    const read = readFields<ToxicityConfig>(
      "toxicity",
      raw,
      {
        enabled: "bool",
        vpin_high: "f64",
        vpin_pause: "f64",
        obi_against: "f64",
        retreat_ticks: "i32",
        hold_ms: "u64",
        vpin_release: "f64",
        absorption_returns: "bool",
      },
      TOXICITY_DEFAULTS,
    );
    return read ?? { ...TOXICITY_DEFAULTS };
  }

  /** The Adaptive Slice a request asks for (null: the even schedule), refused with the core's words when it is outside its limits. */
  private adaptiveOf(raw: unknown): AdaptiveConfig | null {
    const read = readFields<AdaptiveConfig>(
      "adaptive",
      raw,
      {
        depth_share: "f64",
        depth_bps: "f64",
        min_interval_ms: "u64",
        max_interval_ms: "u64",
        max_slice_usd: "f64?",
        pace_cap: "f64",
      },
      ADAPTIVE_DEFAULTS,
    );
    if (read === null) return null;
    const problem = adaptiveProblem(read);
    if (problem) refuse(problem);
    return read;
  }

  // the market

  private marketTick() {
    this.now += TICK_MS;
    this.tickNo += 1;
    for (const group of this.groups.values()) {
      group.drift = group.drift * 0.985 + this.gauss() * group.sigma * 0.06;
      group.u *=
        1 +
        group.sigma * SQRT_DT * this.gauss() +
        group.drift * DT -
        0.004 * (group.u / group.u0 - 1) * DT;
    }
    const sample = this.tickNo % 2 === 0;
    for (const m of this.markets) {
      const group = this.groups.get(m.group)!;
      const venueNoise = m.hip3
        ? 0.00006
        : m.group !== m.coin || m.spot
          ? 0.00002
          : 0;
      m.off = m.off * 0.985 + this.gauss() * venueNoise;
      m.oracleOff = m.oracleOff * 0.97 + this.gauss() * 0.000025;
      m.mid = group.u * m.ratio * (1 + m.off);
      m.oracle = m.spot ? 0 : group.u * m.ratio * (1 + m.oracleOff);
      if (this.tickNo % 16 === m.idx % 16)
        m.spr = Math.max(
          1,
          m.spreadTicks +
            Math.floor(this.mrnd() * 3) -
            (m.spreadTicks > 2 ? 1 : 0),
        );
      m.bidIdx = Math.floor((m.mid - (m.spr * m.tick) / 2) / m.tick + 1e-9);
      m.bid = Number((m.bidIdx * m.tick).toFixed(m.d));
      m.ask = Number(((m.bidIdx + m.spr) * m.tick).toFixed(m.d));
      // trades: a busier market prints more often
      m.fresh = [];
      if (this.mrnd() < printsPerSecond(m.volume) * DT) {
        const count = this.mrnd() < PAIR_SHARE ? 2 : 1;
        for (let i = 0; i < count; i += 1) {
          const buy =
            this.mrnd() <
            0.5 +
              Math.max(-0.2, Math.min(0.2, group.drift / (group.sigma || 1)));
          const usd = printUsd(m.depthUsd, this.mrnd(), this.mrnd());
          const print: Print = {
            t: this.now,
            px: buy ? m.ask : m.bid,
            sz: Math.max(m.lot, this.lots(m, usd / m.mid)),
            buy,
          };
          m.fresh.push(print);
          m.prints.push(print);
        }
        // who took: a few accounts, by the clock (no draw of the market's own stream). Two prints of a tick on one side are mostly
        // one order that took the next level too: the tape shows them as one aggressor with a range of prices, while the prints
        // the market and its resting orders see stay exactly as they were
        m.fresh.forEach((print, i) => {
          print.k = 1 + Math.floor(hash01(m.idx * 8 + i, this.tickNo, 41) * 9);
        });
        if (
          m.fresh.length === 2 &&
          m.fresh[0].buy === m.fresh[1].buy &&
          hash01(m.idx, this.tickNo, 43) < 0.8
        ) {
          const [head, next] = m.fresh;
          next.k = head.k;
          next.through = 1;
        }
        if (m.prints.length > 240) m.prints.splice(0, m.prints.length - 200);
      }
      // open interest: more prints open a position than close one, and it drifts back to its usual size
      if (!m.spot) {
        let change = 0;
        m.fresh.forEach((print, i) => {
          change +=
            (hash01(m.idx * 8 + i, this.tickNo, 31) < 0.56 ? 1 : -1) *
            print.sz *
            m.mid *
            0.5;
        });
        m.oiUsd += change + (MARKET_DEFS[m.idx].oiUsd - m.oiUsd) * 0.0004;
      }
      if (sample) {
        const spreadBps = ((m.ask - m.bid) / m.mid) * 10_000;
        const bidUsd = this.sideUsd(m, true);
        const askUsd = this.sideUsd(m, false);
        m.sprMedian =
          m.sprMedian === 0 ? spreadBps : m.sprMedian * 0.98 + spreadBps * 0.02;
        m.depthMedian =
          m.depthMedian === 0
            ? bidUsd + askUsd
            : m.depthMedian * 0.98 + (bidUsd + askUsd) * 0.02;
        m.hist.push({
          t: this.now,
          mid: (m.bid + m.ask) / 2,
          spread_bps: spreadBps,
          div_bps:
            m.oracle > 0 ? ((m.mid - m.oracle) / m.oracle) * 10_000 : null,
          bid_usd: bidUsd,
          ask_usd: askUsd,
        });
        if (m.hist.length > HIST_KEEP) m.hist.shift();
      }
    }
    for (const [key, candles] of this.candleCache)
      this.rollCandles(key, candles);
  }

  private bookMid(m: Mkt): number {
    return (m.bid + m.ask) / 2;
  }

  /** What the simulated MCP server reads of a market: the quote, the context and `levels` levels of the book a side. */
  private mcpMarket(coin: string, levels: number): MarketFacts | null {
    // a market by its coin or, for a spot pair, by the name it is shown under (HYPE/USDC)
    const m =
      this.byCoin.get(coin) ??
      this.markets.find((market) => market.name === coin);
    if (!m) return null;
    const mid = this.bookMid(m);
    return {
      coin: m.coin,
      name: m.name,
      kind: m.spot ? "spot" : m.coin.includes(":") ? "hip3_perp" : "perp",
      mid,
      tick: m.tick,
      spreadBps: mid > 0 ? ((m.ask - m.bid) / mid) * 10_000 : null,
      mark: this.snap(m, m.mid),
      oracle: m.spot ? null : this.snap(m, m.oracle),
      funding: m.spot ? null : m.funding,
      openInterestUsd: m.spot ? null : m.oiUsd,
      dayVolumeUsd: m.volume,
      bids: this.bookLevels(m, true, levels).map(([px, sz]) => [px, sz]),
      asks: this.bookLevels(m, false, levels).map(([px, sz]) => [px, sz]),
    };
  }

  /** One of the desk's own routes for the simulated MCP server (a read, or a question that changes nothing). */
  private mcpRoute(method: string, url: string, body: Json): unknown {
    const [path, query = ""] = url.split("?");
    return this.route(method, path, new URLSearchParams(query), body);
  }

  /** `POST /mcp`: one JSON-RPC message of the simulated MCP server (./mcp.ts), answered as the real one answers. */
  mcpRpc(
    message: unknown,
    session: string | null = null,
  ): { status: number; body: unknown; session?: string } {
    if (this.stopped)
      return {
        status: 503,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "the simulated engine has stopped" },
        },
      };
    const answer = this.mcp.rpc(message, session);
    if (this.dirty) {
      this.send(this.stateMessage());
      this.dirty = false;
    }
    return answer;
  }

  /** The index whose walk a market's candles follow: a spot pair follows its perp, every other market itself. */
  private shapeIdx(m: Mkt): number {
    return m.carryPerp ? this.market(m.carryPerp).idx : m.idx;
  }

  // candles

  private candlesOf(coin: string, interval: BarInterval): Candle[] {
    const key = `${coin}|${interval}`;
    const cached = this.candleCache.get(key);
    if (cached) return cached;
    const m = this.market(coin);
    const span = INTERVAL_MS[interval];
    // a spot pair's candles move with its perp's: the basis between them is a few bps, not two walks apart
    const rnd = mulberry32(
      this.seed ^ Math.imul(this.shapeIdx(m) + 1, 7919) ^ span,
    );
    const step =
      (this.groups.get(m.group)!.sigma * Math.sqrt(span / 1000)) / 1.6;
    // a walk that reverts to its start, then scaled so that it ends at the price on screen
    const closes: number[] = [];
    let level = 0;
    for (let i = 0; i < CANDLES; i += 1) {
      level = level * 0.992 + (rnd() + rnd() + rnd() - 1.5) * 2 * step;
      closes.push(level);
    }
    const mid = this.bookMid(m);
    const last = closes[closes.length - 1];
    const bucket = Math.floor(this.now / span) * span;
    const perMs = tradedPerMs(m);
    const candles: Candle[] = [];
    let open = mid * Math.exp(closes[0] - last - step);
    for (let i = 0; i < CANDLES; i += 1) {
      const close = i === CANDLES - 1 ? mid : mid * Math.exp(closes[i] - last);
      const wick = step * mid * (0.3 + rnd());
      const hi = Math.max(open, close) + wick * rnd();
      const lo = Math.min(open, close) - wick * rnd();
      // the open candle has the part of its time that has passed: the live trades add the rest
      const part = i === CANDLES - 1 ? (this.now - bucket) / span : 1;
      const volume = (barUsd(perMs, span, rnd()) * part) / mid;
      candles.push({
        t: bucket - (CANDLES - 1 - i) * span,
        o: this.snap(m, open),
        h: this.snap(m, hi),
        l: this.snap(m, lo),
        c: this.snap(m, close),
        v: Number(volume.toFixed(2)),
        n: Math.round((40 + rnd() * 500) * part),
      });
      open = close;
    }
    this.candleCache.set(key, candles);
    return candles;
  }

  private rollCandles(key: string, candles: Candle[]) {
    const [coin, interval] = key.split("|") as [string, BarInterval];
    const m = this.byCoin.get(coin);
    if (!m) return;
    const span = INTERVAL_MS[interval];
    const bucket = Math.floor(this.now / span) * span;
    const mid = this.snap(m, this.bookMid(m));
    let last = candles[candles.length - 1];
    if (bucket > last.t) {
      last = {
        t: bucket,
        o: last.c,
        h: Math.max(last.c, mid),
        l: Math.min(last.c, mid),
        c: mid,
        v: 0,
        n: 0,
      };
      candles.push(last);
      if (candles.length > CANDLES) candles.shift();
    }
    last.c = mid;
    if (mid > last.h) last.h = mid;
    if (mid < last.l) last.l = mid;
    for (const print of m.fresh) {
      last.v = Number((last.v + print.sz).toFixed(2));
      last.n += 1;
    }
  }

  // the stream

  /** A page connected: it gets everything a new tab gets from the real core. */
  attach(out: Out): number {
    this.out = out;
    this.connections += 1;
    out({ t: "connection", id: this.connections });
    out(this.hello());
    if (this.themeOn) out(this.themeSim.message());
    out(this.desks.message());
    out({
      t: "extensions",
      presets: { pairs: [], ladders: [], guard_profiles: [] },
      modules: { dirs: ["memory only"], modules: [] },
      rules: 0,
    });
    out(this.marketsMessage());
    out(this.midsMessage());
    this.sendSelected();
    out({ t: "pair_pulse_init", leg_a: "", leg_b: "", points: [] });
    out(this.radarMessage());
    out(this.stateMessage());
    out(this.xrayMessage());
    out({ t: "rules", ...this.rules.view() });
    const bots = this.bots.push(true);
    if (bots) out(bots);
    return this.connections;
  }

  detach() {
    this.out = null;
  }

  /**
   * A further connection of the page. Like the real core, each connection has one candle chart: it
   * is told its own number and then hears only the history and the live candle of what it watches.
   */
  attachSide(out: Out): number {
    this.connections += 1;
    const id = this.connections;
    this.sides.set(id, { out, watch: null });
    out({ t: "connection", id });
    if (this.themeOn) out(this.themeSim.message());
    return id;
  }

  detachSide(id: number) {
    this.sides.delete(id);
  }

  /** Test hook: the core pushes this `theme` message as it is, to every window. */
  pushTheme(message: Json): void {
    if (!this.themeOn) return;
    const out = { t: "theme", ...message };
    this.send(out);
    for (const side of this.sides.values()) side.out(out);
  }

  /** Test hook: `count` records were lost to a full queue at the clock now (the real writer's `dropped`). */
  dropRecords(count: number) {
    this.recording.drop(count);
  }

  private send(message: Json) {
    this.out?.(message);
  }

  private hello(): Json {
    return {
      t: "hello",
      sandbox: true,
      session: this.started,
      version: SANDBOX_VERSION,
      network: "mainnet",
      network_saved: null,
      exec_mode: this.simulatedLive ? "live" : "paper",
      requested_mode: this.simulatedLive ? "live" : "paper",
      ...this.modeAnswer(),
      allow_mainnet_live: this.mainnetUnlocked,
      config_path: "memory only (nothing is stored)",
      account: this.bound,
      account_role: this.bound ? { kind: "master" } : { kind: "unknown" },
      // the accounts that can run a desk in the background: saving or switching to one is refused
      accounts: [
        ...(this.bound
          ? [{ name: SANDBOX_BOUND_NAME, address: this.bound }]
          : []),
        ...this.desks.accounts.map(({ name, address }) => ({ name, address })),
      ],
      agent: this.bound ? SANDBOX_AGENT : null,
      agent_approved: this.bound ? true : null,
      window: {
        shown: "browser",
        native_built: false,
        note: null,
        notify_mode: this.notifyMode,
        notifications: false,
      },
      zero_trust: {
        allowed_hosts: [],
        lock_holds: true,
        telemetry: 0,
        key_scope: "no key: the sandbox signs nothing",
        master_key_held: false,
        repo_url: "https://github.com/kerfdesk/kerf",
        reference_feeds: this.setup.referenceOn(),
        reference_hosts: this.setup.referenceHosts(),
        top_traders: this.top.isOn(),
        top_traders_hosts: this.top.hosts(),
      },
      guard_profiles: GUARD_PROFILE_CARDS,
      builder: {
        active: true,
        simulated: true,
        address: null,
        default_compiled: true,
        overridden: false,
        override_allowed: false,
        fee_bps_growth: 0.2,
        fee_bps_standard: 0.5,
        nominal_bps_growth: 0.2,
        nominal_bps_standard: 0.5,
        max_fee_bps: 0.5,
        max_fee_rate: "0.005%",
        approved_tenths: this.bound ? 5 : null,
      },
      dexs: DEXS.map((dex, index) => ({ ...dex, index, loaded: true })),
      dex_count: DEXS.length,
      universe_error: null,
    };
  }

  /**
   * What `hello` and the answers of the session and account routes say of the mode: the desk is in PAPER and why,
   * whether LIVE could be switched on, and what stands in its way. The sandbox simulates an account and its agent key
   * once an address is bound, and still sends nothing to an exchange: its LIVE switch is refused in plain words.
   */
  private modeAnswer(): Json {
    if (this.simulatedLive)
      return {
        mode: "live",
        mode_reason: null,
        live_ready: true,
        live_blockers: [],
      };
    if (!this.bound)
      return {
        mode: "paper",
        mode_reason: PAPER_NO_ACCOUNT,
        live_ready: false,
        live_blockers: ["the sandbox has no wallet and no exchange connection"],
      };
    if (!this.mainnetUnlocked)
      return {
        mode: "paper",
        mode_reason: PAPER_LOCKED,
        live_ready: false,
        live_blockers: [LOCK_BLOCKER],
      };
    return {
      mode: "paper",
      mode_reason: PAPER_UNLOCKED,
      live_ready: true,
      live_blockers: [],
    };
  }

  /** The answer of the lock routes: where the simulated desk is now. */
  private lockAnswer(): Json {
    return {
      network: "mainnet",
      exec_mode: this.simulatedLive ? "live" : "paper",
      ...this.modeAnswer(),
      allow_mainnet_live: this.mainnetUnlocked,
    };
  }

  /** A switch of mode replaces the core, as on the desk: nothing may be running on the old one. */
  private idleForSwitch() {
    const running = this.inspect().running;
    if (running > 0)
      refuse(
        `${STOP_ENGINES_FIRST}: ${running} simulated task${running === 1 ? "" : "s"} running`,
      );
  }

  /**
   * `POST /api/live/unlock`: the simulated mainnet lock opens and, with `go_live`, the simulated desk says LIVE. The checks
   * and their words are the core's (crates/kerf/src/api.rs); nothing is written anywhere and nothing is sent to an exchange.
   */
  private liveUnlock(body: Json): Json {
    const word = typeof body.confirm === "string" ? body.confirm : "";
    if (word !== "LIVE")
      refuse(
        `type LIVE to confirm: the word was ${JSON.stringify(word.slice(0, 16))}`,
      );
    if (body.go_live === true) this.idleForSwitch();
    if (body.expect_network !== "mainnet") {
      refuse(
        typeof body.expect_network === "string"
          ? `network mismatch: this page shows ${body.expect_network.toUpperCase()} but the engine runs on MAINNET - reload the desk before unlocking LIVE`
          : "network mismatch: the page did not say which network it shows - reload the desk before unlocking LIVE",
      );
    }
    if (!this.bound)
      refuse("no account is set: bind an account before unlocking LIVE");
    const shown =
      typeof body.expect_account === "string"
        ? body.expect_account.trim().toLowerCase()
        : "";
    if (!/^0x[0-9a-f]{40}$/.test(shown))
      refuse(
        "account mismatch: the page did not say which account it shows - reload the desk before unlocking LIVE",
      );
    if (shown !== this.bound)
      refuse(
        `account mismatch: this page shows ${shown} but the desk trades ${this.bound} - reload the desk before unlocking LIVE`,
      );
    this.mainnetUnlocked = true;
    if (body.go_live === true) this.simulatedLive = true;
    this.send(this.hello());
    return this.lockAnswer();
  }

  /** `POST /api/live/lock`: the simulated lock closes, and a simulated LIVE desk comes back in PAPER. */
  private liveLock(): Json {
    if (this.simulatedLive) this.idleForSwitch();
    this.mainnetUnlocked = false;
    this.simulatedLive = false;
    this.send(this.hello());
    return this.lockAnswer();
  }

  /** `POST /api/accounts/preview`: any well-formed address is a master account with the sandbox's simulated paper balance (the page labels it simulated). */
  private accountPreview(body: Json): Json {
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(address))
      refuse(
        `${JSON.stringify(address.slice(0, 64))} is not an account address (0x followed by 40 hex digits)`,
      );
    const lower = address.toLowerCase();
    const { value, free } = this.paperAccount();
    const known =
      lower === this.bound
        ? SANDBOX_BOUND_NAME
        : (this.desks.accounts.find((account) => account.address === lower)
            ?.name ?? null);
    return {
      address: lower,
      network: "mainnet",
      role: { kind: "master" },
      balance: { collateral_usd: value, available_usd: free },
      mode_label: this.unified ? "Unified" : "Simulated paper account",
      scope:
        "simulated: the sandbox reads nothing from Hyperliquid, the balance is its own paper account's",
      saved: known !== null,
      name: known,
      active: lower === this.bound,
      read_ms: this.now,
    };
  }

  /** `POST /api/onboarding/account`: binds an address as the simulated account; `go_live` cannot be granted here. */
  private bindAccount(body: Json): Json {
    const address = typeof body.address === "string" ? body.address : "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(address))
      refuse(
        `"${address.slice(0, 64)}" is not an account address (0x followed by 40 hex digits)`,
      );
    // another account is another desk: it comes up in PAPER, as on the real one
    this.bound = address.toLowerCase();
    this.simulatedLive = false;
    this.send(this.hello());
    return {
      account: this.bound,
      ...this.modeAnswer(),
      ...(body.go_live === true
        ? {
            go_live:
              "refused: the sandbox sends nothing to an exchange, so it stays in PAPER",
          }
        : {}),
    };
  }

  /** `POST /api/onboarding/agent`: the simulated account's agent key (nothing is generated or signed). */
  private makeAgent(body: Json): Json {
    if (!this.bound)
      refuse("save the account first: the agent key is made for it");
    // a rotation replaces a key file: the sandbox has one simulated key and no file
    if (body.force === true) refuse(`rotating the agent key: ${SANDBOX_ONLY}`);
    return { agent: SANDBOX_AGENT, ...this.modeAnswer() };
  }

  /** `POST /api/session`: PAPER is where the sandbox is; LIVE and another network are refused in plain words. */
  private session(body: Json): Json {
    if (body.network !== undefined && body.network !== "mainnet")
      refuse(`Network: ${SANDBOX_ONLY}`);
    if (body.exec_mode === "live" && !this.simulatedLive) {
      // without an account the sandbox has nothing to simulate LIVE with; with one, the simulated mainnet lock is the way (Setup, step 3)
      if (!this.bound)
        refuse(
          "LIVE: the sandbox sends nothing to an exchange, so it cannot go live - it stays in PAPER. Download KERF to trade with your own account",
        );
      if (!this.mainnetUnlocked) refuse(SANDBOX_LOCKED);
      const named = typeof body.expect_account === "string" ? body.expect_account.trim().toLowerCase() : null;
      if (named === null) refuse("account mismatch: the page did not say which account it shows - reload the desk before going LIVE");
      if (named !== this.bound)
        refuse(
          `account mismatch: this page shows ${named} but the desk trades ${this.bound} - reload the desk before going LIVE`,
        );
      this.idleForSwitch();
      this.simulatedLive = true;
      this.send(this.hello());
    } else if (body.exec_mode === "paper" && this.simulatedLive) {
      this.idleForSwitch();
      this.simulatedLive = false;
      this.send(this.hello());
    }
    return {
      network: "mainnet",
      exec_mode: this.simulatedLive ? "live" : "paper",
      ...this.modeAnswer(),
    };
  }

  private xrayMessage(): Json {
    return this.xray.message() as unknown as Json;
  }

  private marketsMessage(): Json {
    return {
      t: "markets",
      markets: this.markets.map((m) => ({
        coin: m.coin,
        name: m.name,
        dex: m.dex,
        hip3: Boolean(m.hip3),
        kind: m.kind,
        asset_id: m.assetId,
        sz_decimals: m.szDecimals,
        px_max_decimals: m.spot ? 8 : 6,
        max_leverage: m.maxLeverage,
        growth_mode: Boolean(m.growth),
        only_isolated: Boolean(m.isolatedOnly),
        isolated_only: Boolean(m.isolatedOnly),
        margin_mode: m.isolatedOnly ? "strictIsolated" : null,
        oi_cap_usd: m.oiCapUsd ?? null,
        taker_bps: m.takerBps,
        maker_bps: m.makerBps,
        builder_bps: m.builderBps,
        mark: this.snap(m, m.mid),
        oracle: m.spot ? 0 : this.snap(m, m.oracle),
        prev_day: this.snap(
          m,
          m.px * (1 - 0.012 + 0.03 * hash01(m.idx, 7, this.seed)),
        ),
        volume: m.volume,
        funding: m.funding,
        base: m.base ?? null,
        quote: m.quote ?? null,
        carry_perp: m.carryPerp ?? null,
      })),
    };
  }

  private midsMessage(): Json {
    const mids: Record<string, number> = {};
    for (const m of this.markets) mids[m.coin] = this.bookMid(m);
    return { t: "mids", mids };
  }

  private bookMessage(m: Mkt): Json {
    const bids: [string, string, number][] = [];
    const asks: [string, string, number][] = [];
    for (let k = 0; k < 20; k += 1) {
      const bidPx = m.bid - k * m.tick;
      if (bidPx > 0)
        bids.push([
          this.px(m, bidPx),
          this.sz(m, this.shownSz(m, true, k)),
          1 + Math.floor(hash01(m.idx, m.bidIdx - k, 3) * 7),
        ]);
      asks.push([
        this.px(m, m.ask + k * m.tick),
        this.sz(m, this.shownSz(m, false, k)),
        1 + Math.floor(hash01(m.idx, m.bidIdx + m.spr + k, 5) * 7),
      ]);
    }
    return { t: "book", coin: m.coin, time: this.now, bids, asks };
  }

  private cvd(m: Mkt): Json {
    const window = (ms: number) => {
      let buy = 0;
      let sell = 0;
      for (const print of m.prints) {
        if (print.t < this.now - ms) continue;
        if (print.buy) buy += print.px * print.sz;
        else sell += print.px * print.sz;
      }
      return { buy, sell };
    };
    return { m1: window(60_000), m5: window(300_000) };
  }

  private tapeRow(m: Mkt, print: Print): TapePrint {
    const shown = print.through
      ? Number(
          (print.px + (print.buy ? 1 : -1) * print.through * m.tick).toFixed(
            m.d,
          ),
        )
      : print.px;
    const row: TapePrint = [
      print.t,
      this.px(m, shown),
      this.sz(m, print.sz),
      print.buy ? "B" : "A",
    ];
    if (print.k !== undefined) row.push(print.k);
    return row;
  }

  private sendSelected() {
    const m = this.market(this.selected);
    this.send(this.bookMessage(m));
    this.send({ t: "pulse_init", coin: m.coin, points: m.hist });
    this.send({
      t: "tape_init",
      coin: m.coin,
      prints: m.prints.slice(-200).map((print) => this.tapeRow(m, print)),
      cvd: this.cvd(m),
    });
  }

  /** Runs the simulated clock forward; the page calls it with the real time that passed. */
  advance(ms: number) {
    let ticks = Math.min(80, Math.floor(ms / TICK_MS));
    if (ms > 80 * TICK_MS) this.now += Math.floor(ms / TICK_MS - 80) * TICK_MS;
    while (ticks > 0 && !this.stopped) {
      this.tick();
      ticks -= 1;
    }
  }

  tick() {
    this.marketTick();
    this.xray.step();
    this.top.step();
    for (const push of this.xray.drainPushes()) this.send(push as Json);
    this.tilt.tick();
    this.stepMicro();
    this.recording.step();
    const live = this.now >= this.feedDownUntil;
    if (live) this.scripts.step();
    if (live) {
      this.match();
      this.priceAlerts.step();
      this.stepStops();
      for (const chase of [...this.chases]) this.stepChase(chase);
      for (const twap of this.twaps) this.stepTwap(twap);
      for (const pair of this.pairs) this.stepPair(pair);
      for (const ladder of this.ladders) this.stepLadder(ladder);
      this.stepLadderMoves();
      this.stepProtectors();
      this.stepMarkouts();
    }
    this.entries.step();
    this.icebergs.step();
    this.positionsSim.step();
    this.desks.step();
    this.bots.step();
    this.proposals.step();
    const bots = this.bots.push();
    if (bots) this.send(bots);
    if (live) this.rules.step();
    this.link.sample(this.tickNo, this.seed);
    if (this.tickNo % 8 === 0) this.stepGuard();
    // the exchange pays funding whether the feed is up or not
    this.stepFunding();
    this.stepWeekend();
    const m = this.market(this.selected);
    if (live) this.send(this.bookMessage(m));
    if (this.tickNo % 2 === 0) {
      if (live) {
        this.send({ t: "pulse", coin: m.coin, p: m.hist[m.hist.length - 1] });
        const recent = m.prints.filter(
          (print) => print.t > this.now - 2 * TICK_MS,
        );
        if (recent.length > 0)
          this.send({
            t: "tape",
            coin: m.coin,
            prints: recent.map((print) => this.tapeRow(m, print)),
            cvd: this.cvd(m),
          });
        this.stepPairPulse();
      }
      this.send(this.stateMessage());
      this.dirty = false;
    }
    if (this.tickNo % 4 === 0 && this.candleWatch && live) {
      const candles = this.candlesOf(
        this.candleWatch.coin,
        this.candleWatch.interval,
      );
      this.send({
        t: "candle",
        coin: this.candleWatch.coin,
        interval: this.candleWatch.interval,
        cs: candles.slice(-2),
      });
    }
    if (this.tickNo % 4 === 0 && live) {
      for (const side of this.sides.values()) {
        if (side.watch)
          side.out({
            t: "candle",
            coin: side.watch.coin,
            interval: side.watch.interval,
            cs: this.candlesOf(side.watch.coin, side.watch.interval).slice(-2),
          });
      }
    }
    // Crash Mode slows the secondary topics four times, as the desk does
    if (this.tickNo % 8 === 0 && !this.crash.slow(this.tickNo / 8)) {
      this.send(this.midsMessage());
      this.send(this.radarMessage());
      this.send(this.desks.message());
    }
    if (this.tickNo % 240 === 0) this.send(this.marketsMessage());
    // X-Ray goes out on change, at most twice a second, and at least every 5 seconds
    if (this.xray.pushDue()) this.send(this.xrayMessage());
    // Top traders goes out on change, at most every 2 seconds, and at least every 10 (only while it is on, or once when it went off)
    if (this.top.pushDue()) this.send(this.top.message());
    // the rules go out on change, at most twice a second
    const rulesPush = this.rules.push();
    if (rulesPush) this.send({ ...rulesPush });
    this.crash.step();
  }

  /** One tick of market data of the selected market, for the storm of the tests: a book, the latest prints, the pulse. */
  private stormBurst(): Json[] {
    const m = this.market(this.selected);
    const out: Json[] = [this.bookMessage(m)];
    const recent = m.prints.slice(-3).map((print) => this.tapeRow(m, print));
    if (recent.length > 0)
      out.push({ t: "tape", coin: m.coin, prints: recent, cvd: this.cvd(m) });
    out.push({ t: "pulse", coin: m.coin, p: m.hist[m.hist.length - 1] });
    if (this.candleWatch)
      out.push({
        t: "candle",
        coin: this.candleWatch.coin,
        interval: this.candleWatch.interval,
        cs: this.candlesOf(
          this.candleWatch.coin,
          this.candleWatch.interval,
        ).slice(-2),
      });
    return out;
  }

  /** `cancel_makers` of a rule: the Smart Makers of the scope are held a moment (they pull their quote), the plain limit orders go. */
  private snipeCancelMakers(
    scope: "alts" | "all" | "market",
    ruleCoin: string,
    leaders: readonly string[],
    by: string,
  ): { ok: boolean; detail: string } {
    const inScope = (coin: string) =>
      scope === "all"
        ? true
        : scope === "market"
          ? coin === ruleCoin
          : leaders.length > 0
            ? !leaders.includes(coin)
            : coin !== ruleCoin;
    const held = this.chases.filter(
      (chase) => !chase.outcome && !chase.hidden && inScope(chase.coin),
    );
    this.snipe.pull(new Set(held.map((chase) => chase.coin)), by, this.now);
    let orders = 0;
    for (const rest of [...this.rests.values()]) {
      if (!rest.manual || rest.reduceOnly || !inScope(rest.coin)) continue;
      this.cancelRest(rest, "manual");
      orders += 1;
    }
    this.dirty = true;
    return {
      ok: true,
      detail: `${held.length} engine${held.length === 1 ? "" : "s"} pulled, ${orders} plain limit order${orders === 1 ? "" : "s"} canceled`,
    };
  }

  // orders and fills

  private log(
    owner: string,
    kind: string,
    coin: string,
    detail: string,
    result: string,
    timing: Timing = NO_TIMING,
    ok = true,
  ): ExecLog {
    this.logSeq += 1;
    const entry: ExecLog = {
      seq: this.logSeq,
      t_ms: this.now,
      owner,
      kind,
      coin,
      detail,
      result,
      ok,
      paper: true,
      ...timing,
    };
    this.execLog.unshift(entry);
    if (this.execLog.length > LOG_KEEP) this.execLog.length = LOG_KEEP;
    if (
      [
        "place",
        "cancel",
        "modify",
        "ioc",
        "trigger",
        "batch",
        "cancels",
      ].includes(kind)
    ) {
      this.ordersSent += 1;
      this.actionTimes.push(this.now);
    }
    this.dirty = true;
    return entry;
  }

  private event(
    list: EngineEvent[],
    kind: string,
    text: string,
    timing: Timing = NO_TIMING,
  ) {
    list.unshift({ t_ms: this.now, kind, text, ...timing });
    if (list.length > EVENTS_KEEP) list.length = EVENTS_KEEP;
    this.dirty = true;
  }

  private alert(
    level: "info" | "critical",
    coin: string,
    message: string,
    sound?: "signal",
  ) {
    this.alertSeq += 1;
    this.alerts.unshift({
      id: this.alertSeq,
      t_ms: this.now,
      level,
      coin,
      message,
      ...(sound ? { sound } : {}),
    });
    if (this.alerts.length > 30) this.alerts.length = 30;
    this.dirty = true;
  }

  private place(
    m: Mkt,
    isBuy: boolean,
    px: number,
    sz: number,
    owner: string,
    reduceOnly: boolean,
    onFill: Rest["onFill"],
    manual = false,
  ): Rest {
    const rest: Rest = {
      oid: this.nextOid++,
      coin: m.coin,
      isBuy,
      px,
      sz,
      orig: sz,
      owner,
      reduceOnly,
      t: this.now,
      manual,
      onFill,
    };
    this.rests.set(rest.oid, rest);
    return rest;
  }

  private side(isBuy: boolean): string {
    return isBuy ? "BUY" : "SELL";
  }

  /** Resting orders against this tick's prices and prints. */
  private match() {
    for (const rest of [...this.rests.values()]) {
      if (!this.rests.has(rest.oid)) continue;
      const m = this.byCoin.get(rest.coin)!;
      const crossed = rest.isBuy ? m.ask <= rest.px : m.bid >= rest.px;
      if (crossed) {
        this.fillRest(rest, rest.sz);
        continue;
      }
      // at the touch or inside the spread: aggressive prints on the other side reach it
      const front = rest.isBuy ? rest.px >= m.bid : rest.px <= m.ask;
      if (!front) continue;
      for (const print of m.fresh) {
        if (print.buy === rest.isBuy || !this.rests.has(rest.oid)) continue;
        // not every print reaches our place in the queue
        if (this.ernd() < 0.35) continue;
        // an order small against the book goes in two or three fills, a large one in a dozen
        const share = Math.max(
          0.1,
          Math.min(0.55, (m.depthUsd * 0.3) / (rest.orig * rest.px)),
        );
        let qty =
          rest.orig * rest.px < 60
            ? rest.sz
            : rest.orig * share * (0.6 + 0.8 * this.ernd());
        qty = Math.min(rest.sz, Math.max(m.lot, this.lots(m, qty)));
        // never leave a remainder too small to rest on its own
        if ((rest.sz - qty) * rest.px < MIN_ORDER_USD * 1.5) qty = rest.sz;
        this.fillRest(rest, qty);
      }
    }
  }

  private fillRest(rest: Rest, qty: number) {
    const m = this.byCoin.get(rest.coin)!;
    rest.sz = Number((rest.sz - qty).toFixed(m.szDecimals));
    if (rest.sz <= 0) this.rests.delete(rest.oid);
    rest.onFill(qty, rest.px);
  }

  /** Books one fill: the wallet or the position, fees, the session numbers, the log, the journal. */
  private fill(
    m: Mkt,
    isBuy: boolean,
    qty: number,
    px: number,
    liquidity: Liquidity,
    owner: string,
    saved = 0,
  ): FillRec {
    // where the position stood before this fill: a copier mirrors fills, not positions
    const startPosition = m.spot ? 0 : (this.positions.get(m.coin)?.szi ?? 0);
    const usd = qty * px;
    const rate = bps(liquidity === "maker" ? m.makerBps : m.takerBps);
    const fee = usd * rate;
    // The builder rule, as the core applies it (src/cost.ts): KERF's fee rides only on a post-only order of a Passive TWAP
    // or of a bot's Smart Maker (`withBuilder`). Every other fill carries no builder code: no builder fee.
    let builder =
      this.builderFree > 0 ||
      !carriesKerfFee(
        liquidity === "taker"
          ? "taker"
          : this.builderPaid > 0
            ? "algo"
            : "limit",
      )
        ? 0
        : usd * bps(m.builderBps);
    let realized = 0;
    if (m.spot) {
      const token = m.base!;
      const held = this.holdings.get(token) ?? 0;
      if (isBuy) {
        // a spot buy pays its fee in the token it buys, and no builder fee
        builder = 0;
        this.usdc -= usd;
        this.holdings.set(token, held + qty * (1 - rate));
      } else {
        this.usdc += usd - fee - builder;
        const left = held - qty;
        if (left < m.lot / 2) this.holdings.delete(token);
        else this.holdings.set(token, left);
      }
    } else {
      const pos = this.positions.get(m.coin) ?? {
        szi: 0,
        entry: 0,
        realized: 0,
      };
      const signed = isBuy ? qty : -qty;
      if (pos.szi === 0 || Math.sign(pos.szi) === Math.sign(signed)) {
        pos.entry =
          (pos.entry * Math.abs(pos.szi) + px * qty) /
          (Math.abs(pos.szi) + qty);
        pos.szi += signed;
      } else {
        const closing = Math.min(qty, Math.abs(pos.szi));
        realized = (px - pos.entry) * closing * Math.sign(pos.szi);
        pos.szi += signed;
        if (Math.abs(pos.szi) < m.lot / 2) pos.szi = 0;
        else if (Math.sign(pos.szi) === Math.sign(signed)) pos.entry = px;
      }
      pos.szi = Number(pos.szi.toFixed(m.szDecimals));
      pos.realized += realized - fee - builder;
      if (pos.szi === 0) this.positions.delete(m.coin);
      else this.positions.set(m.coin, pos);
    }
    if (liquidity === "maker") this.passiveUsd += usd;
    const log = this.log(
      owner,
      "fill",
      m.coin,
      `${this.side(isBuy)} ${this.sz(m, qty)} @ ${this.px(m, px)} ($${usd.toFixed(2)})`,
      liquidity,
    );
    log.fill = true;
    // as the core's line has it: everything the fill paid, the builder's share inside
    log.fee_usd = fee + builder;
    this.fillSeq += 1;
    // `fee` is everything the fill paid: the exchange's fee and, where one applies, the builder's
    const record: FillRec = {
      t: this.now,
      id: this.fillSeq,
      coin: m.coin,
      name: m.name,
      owner,
      isBuy,
      px,
      sz: qty,
      usd,
      liquidity,
      fee: fee + builder,
      builder,
      realized,
      saved,
      m5: null,
      m30: null,
      log,
    };
    this.fills.push(record);
    tcaNote(record, this.bookMid(m), this.bookMid(m) > 0 ? ((m.ask - m.bid) / 2 / this.bookMid(m)) * 10_000 : undefined);
    bookFeeSavings(this.feeSavings, record, m);
    if (this.fills.length > 600) this.fills.shift();
    if (!m.spot) this.positionChanged(m);
    // the guard counts the account's trades: a perp's fill with what it realized and what it paid
    if (!m.spot)
      this.tilt.onFill({
        coin: m.coin,
        is_buy: isBuy,
        sz: qty,
        px,
        realized,
        fees: fee + builder,
      });
    this.desks.onFill({
      tid: this.fillSeq,
      coin: m.coin,
      isBuy,
      sz: qty,
      startPosition,
      timeMs: this.now,
      spot: m.spot,
      net: (realized ?? 0) - (fee + builder),
    });
    return record;
  }

  /** Runs `run` as a fill of an algorithm KERF is paid for: a Passive TWAP's part, a bot's Smart Maker. */
  private withBuilder<T>(run: () => T): T {
    this.builderPaid += 1;
    try {
      return run();
    } finally {
      this.builderPaid -= 1;
    }
  }

  /** Runs `run` as an emergency close: what it fills is charged no builder fee. */
  private withoutBuilder<T>(run: () => T): T {
    this.builderFree += 1;
    try {
      return run();
    } finally {
      this.builderFree -= 1;
    }
  }

  /** An order that takes: filled at the touch at once. */
  private take(
    m: Mkt,
    isBuy: boolean,
    qty: number,
    owner: string,
    what: string,
  ): FillRec {
    const px = isBuy ? m.ask : m.bid;
    this.log(
      owner,
      "ioc",
      m.coin,
      `${this.side(isBuy)} ${this.sz(m, qty)} @ ${this.px(m, px)} Ioc${what ? ` ${what}` : ""}`,
      "filled",
      this.net(true),
    );
    return this.fill(
      m,
      isBuy,
      qty,
      px,
      "taker",
      owner.replace(/^(pair|twap|chase|ladder)#/, "engine#"),
    );
  }

  /** Ends the task whose order `oid` is, like the core's cancel of an engine's order; null when it is no task's. */
  private stopTaskOf(oid: number): string | null {
    const reason = "canceled by user";
    if (this.entries.cancelOrder(oid)) return "entry stopped";
    const twap = this.twaps.find((t) => !t.outcome && t.legs.some((leg) => leg.chase.rest?.oid === oid));
    if (twap) {
      this.finishTwap(twap, "canceled", reason);
      return `twap#${twap.id} stopped`;
    }
    const router = this.routers.find((r) => !r.outcome && r.legs.some((leg) => leg.chase.rest?.oid === oid));
    if (router) {
      this.finishRouter(router, reason);
      return `split#${router.id} stopped`;
    }
    const ladder = this.ladders.find((l) => l.finished === null && l.levels.some((level) => level.rest?.oid === oid));
    if (ladder) {
      // one level of a ladder goes alone, the rest of it works on
      const level = ladder.levels.find((l) => l.rest?.oid === oid)!;
      this.cancelRest(level.rest, `ladder#${ladder.id}`);
      level.rest = null;
      level.state = level.filled > 0 ? "filled" : "canceled";
      return `ladder #${ladder.id}: level canceled`;
    }
    const chase = this.chases.find((c) => !c.outcome && c.rest?.oid === oid);
    if (!chase) return null;
    this.finishChase(chase, "canceled", reason);
    return `Smart Maker #${chase.id} stopped`;
  }

  private cancelRest(rest: Rest | null, owner: string, quiet = false) {
    if (!rest || !this.rests.has(rest.oid)) return;
    this.rests.delete(rest.oid);
    if (!quiet)
      this.log(
        owner,
        "cancel",
        rest.coin,
        `oid ${rest.oid}`,
        "canceled",
        this.net(),
      );
  }

  private stepMarkouts() {
    for (let i = this.fills.length - 1; i >= 0; i -= 1) {
      const fill = this.fills[i];
      if (fill.m30 !== null) break;
      const m = this.byCoin.get(fill.coin)!;
      const signed =
        (fill.isBuy ? 1 : -1) * (this.bookMid(m) / fill.px - 1) * 10_000;
      if (fill.m5 === null && this.now - fill.t >= 5000) {
        fill.m5 = signed;
        fill.log.m5_bps = signed;
        fill.log.m5_usd = (signed / 10_000) * fill.usd;
        this.dirty = true;
      }
      if (this.now - fill.t >= 30_000) {
        fill.m30 = signed;
        fill.log.m30_bps = signed;
        fill.log.m30_usd = (signed / 10_000) * fill.usd;
        this.dirty = true;
      }
    }
  }

  // exchange stops

  private stopFor(coin: string): StopE | undefined {
    return this.stops.find(
      (stop) => stop.coin === coin && stop.status === "armed",
    );
  }

  private armStop(
    id: number,
    m: Mkt,
    cfg: StopCfg,
    positionStop: boolean,
    sz: number,
  ): boolean {
    const pos = this.positions.get(m.coin);
    if (!pos) return false;
    const long = pos.szi > 0;
    const dir = long ? 1 : -1;
    const previous = this.stopFor(m.coin);
    const stop: StopE = previous ?? {
      id,
      coin: m.coin,
      cfg,
      sl: null,
      tp: null,
      positionStop,
      sz,
      events: [],
      status: "armed",
      flatAt: null,
    };
    if (previous) {
      // a ladder replaces the single take-profit and the other way round; neither given keeps what rests
      const ladder =
        (cfg.tp_ladder?.length ?? 0) > 0
          ? cfg.tp_ladder
          : cfg.tp_pct !== null || cfg.tp_px !== null
            ? null
            : previous.cfg.tp_ladder;
      const single =
        (ladder?.length ?? 0) > 0
          ? { tp_pct: null, tp_px: null }
          : {
              tp_pct: cfg.tp_pct ?? previous.cfg.tp_pct,
              tp_px: cfg.tp_px ?? previous.cfg.tp_px,
            };
      stop.cfg = { ...cfg, ...single, tp_ladder: ladder };
      stop.positionStop = stop.positionStop || positionStop;
      stop.sz = positionStop ? sz : Math.min(Math.abs(pos.szi), stop.sz + sz);
    } else {
      this.stops.unshift(stop);
    }
    const size = Math.min(
      Math.abs(pos.szi),
      stop.positionStop ? Math.abs(pos.szi) : stop.sz,
    );
    const slPx =
      stop.cfg.stop_px ??
      (stop.cfg.stop_pct
        ? pos.entry * (1 - (dir * stop.cfg.stop_pct) / 100)
        : null);
    const tpPx =
      stop.cfg.tp_px ??
      (stop.cfg.tp_pct
        ? pos.entry * (1 + (dir * stop.cfg.tp_pct) / 100)
        : null);
    const owner = `stop#${stop.id}`;
    const leg = (
      kind: "sl" | "tp",
      level: number | null,
      old: Trig | null,
    ): Trig | null => {
      if (level === null) return old;
      const trigger = this.snap(m, level);
      if (old && old.trigger === trigger && old.sz === size) return old;
      const trig: Trig = {
        oid: this.nextOid++,
        coin: m.coin,
        isBuy: !long,
        trigger,
        sz: size,
        tpsl: kind,
        t: this.now,
      };
      const timing = this.net(true);
      const limit = this.px(m, this.snap(m, trigger * (long ? 0.9 : 1.1)));
      this.log(
        owner,
        "trigger",
        m.coin,
        `${kind === "sl" ? "STOP" : "TAKE-PROFIT"} ${this.side(!long)} ${this.sz(m, size)} trigger ${this.px(m, trigger)} (market, limit ${limit}) reduce-only, rests on Hyperliquid`,
        `resting oid ${trig.oid}`,
        timing,
      );
      const text =
        kind === "sl"
          ? `EXCHANGE SL ARMED: ${this.sz(m, size)} ${m.name} @ ${this.px(m, trigger)} on Hyperliquid`
          : `exchange take-profit armed: ${this.sz(m, size)} ${m.name} @ ${this.px(m, trigger)} on Hyperliquid`;
      this.event(
        stop.events,
        old ? "requote" : "place",
        old
          ? `exchange ${kind === "sl" ? "stop" : "take-profit"} moved to ${this.px(m, trigger)}`
          : text,
        timing,
      );
      return trig;
    };
    stop.sl = leg("sl", slPx, stop.sl);
    stop.tp =
      (stop.cfg.tp_ladder?.length ?? 0) > 0 ? null : leg("tp", tpPx, stop.tp);
    this.settleRungs(stop, m, pos, size);
    return Boolean(previous);
  }

  /**
   * The rungs of a stop's ladder against the position, as the core cuts them: each its own
   * reduce-only take-profit on the lot grid, a fired one not placed again, one under $10 at the
   * limit of its market order left under the stop. A rung that changes is canceled first.
   */
  private settleRungs(stop: StopE, m: Mkt, pos: Pos, size: number) {
    const ladder = stop.cfg.tp_ladder ?? [];
    const long = pos.szi > 0;
    const sizes = ladderSizes(ladder, size, m.szDecimals);
    const before = stop.rungs ?? [];
    stop.rungs = ladder.map((rung, i) => {
      const old = before[i] ?? null;
      const level = rung.done ? null : rungLevel(rung, long, pos.entry);
      const sz = sizes[i];
      const trigger = level === null ? 0 : this.snap(m, level);
      const small =
        sz < size && (long ? trigger * 0.9 : trigger) * sz < MIN_ORDER_USD;
      if (level === null || !(sz > 0) || small) return null;
      if (old && old.trigger === trigger && old.sz === sz) return old;
      const trig: Trig = {
        oid: this.nextOid++,
        coin: m.coin,
        isBuy: !long,
        trigger,
        sz,
        tpsl: "tp",
        t: this.now,
      };
      const timing = this.net(true);
      if (old)
        this.log(
          `stop#${stop.id}`,
          "cancel",
          m.coin,
          `oid ${old.oid}`,
          "canceled",
          timing,
        );
      this.log(
        `stop#${stop.id}`,
        "trigger",
        m.coin,
        `TAKE-PROFIT ${this.side(!long)} ${this.sz(m, sz)} trigger ${this.px(m, trigger)} (market) reduce-only, rung ${i + 1} of ${ladder.length}`,
        `resting oid ${trig.oid}`,
        this.net(true),
      );
      this.event(
        stop.events,
        old ? "requote" : "place",
        `take-profit rung ${i + 1} of ${ladder.length} armed: ${this.sz(m, sz)} ${m.name} @ ${this.px(m, trigger)} on Hyperliquid`,
        timing,
      );
      return trig;
    });
  }

  private positionChanged(m: Mkt) {
    const pos = this.positions.get(m.coin);
    for (const stop of this.stops) {
      if (stop.coin !== m.coin || stop.status !== "armed") continue;
      if (!pos || (stop.sl ?? stop.tp)?.isBuy === pos.szi > 0) {
        stop.status = "flat";
        stop.flatAt = this.now;
        stop.sl = null;
        stop.tp = null;
        stop.rungs = [];
        this.event(
          stop.events,
          "closed",
          "position closed: canceling the exchange stop",
        );
        continue;
      }
      const size = Math.min(
        Math.abs(pos.szi),
        stop.positionStop ? Math.abs(pos.szi) : stop.sz,
      );
      for (const trig of [stop.sl, stop.tp]) if (trig) trig.sz = size;
      if ((stop.cfg.tp_ladder?.length ?? 0) > 0)
        this.settleRungs(stop, m, pos, size);
    }
    if (!pos) {
      for (const protector of this.protectors) {
        if (protector.coin === m.coin && protector.finished === null) {
          protector.state = "closed";
          protector.finished = this.now;
          protector.message = "position closed";
        }
      }
    }
  }

  private stepStops() {
    for (const stop of [...this.stops]) {
      if (stop.status === "flat") {
        if (stop.flatAt !== null && this.now - stop.flatAt > 4000)
          this.stops.splice(this.stops.indexOf(stop), 1);
        continue;
      }
      const m = this.byCoin.get(stop.coin)!;
      const pos = this.positions.get(stop.coin);
      if (!pos) continue;
      const long = pos.szi > 0;
      const mark = m.mid;
      let fired = false;
      for (const trig of [stop.sl, stop.tp]) {
        if (!trig) continue;
        const below = (trig.tpsl === "sl") === long;
        if (below ? mark > trig.trigger : mark < trig.trigger) continue;
        const qty = Math.min(trig.sz, Math.abs(pos.szi));
        const what = trig.tpsl === "sl" ? "Exchange SL" : "Exchange TP";
        this.log(
          `stop#${stop.id}`,
          "trigger",
          m.coin,
          `${what} fired at mark ${this.px(m, mark)}`,
          "triggered",
        );
        // a trigger order carries no builder code: the stop-loss (an emergency close) and the take-profit alike
        const fill =
          trig.tpsl === "sl"
            ? this.withoutBuilder(() =>
                this.fill(
                  m,
                  !long,
                  qty,
                  long ? m.bid : m.ask,
                  "taker",
                  `stop#${stop.id}`,
                ),
              )
            : this.fill(
                m,
                !long,
                qty,
                long ? m.bid : m.ask,
                "taker",
                `stop#${stop.id}`,
              );
        tcaStop(fill, trig.trigger, trig.tpsl);
        this.alert(
          trig.tpsl === "sl" ? "critical" : "info",
          m.coin,
          `${what} filled: ${this.side(!long)} ${this.sz(m, qty)} @ ${this.px(m, fill.px)}`,
        );
        if (trig.tpsl === "tp") this.protectTakeProfit(m.coin);
        fired = true;
        break;
      }
      if (!fired) this.fireRung(stop, m, pos, mark);
    }
  }

  /** The nearest rung the mark has crossed fires: it closes its share, then the stop shrinks to what is left. One per tick. */
  private fireRung(stop: StopE, m: Mkt, pos: Pos, mark: number) {
    const long = pos.szi > 0;
    const ladder = stop.cfg.tp_ladder ?? [];
    const i = (stop.rungs ?? []).findIndex(
      (trig) =>
        trig !== null && (long ? mark >= trig.trigger : mark <= trig.trigger),
    );
    const trig = i >= 0 ? stop.rungs?.[i] : null;
    if (!trig || !ladder[i]) return;
    ladder[i] = { ...ladder[i], done: true };
    stop.rungs![i] = null;
    const qty = Math.min(trig.sz, Math.abs(pos.szi));
    this.log(
      `stop#${stop.id}`,
      "trigger",
      m.coin,
      `take-profit rung ${i + 1} of ${ladder.length} fired at mark ${this.px(m, mark)}`,
      "triggered",
    );
    const fill = this.fill(
      m,
      !long,
      qty,
      long ? m.bid : m.ask,
      "taker",
      `stop#${stop.id}`,
    );
    this.event(
      stop.events,
      "done",
      `take-profit rung ${i + 1} of ${ladder.length} triggered: closed ${this.sz(m, qty)} @ ${this.px(m, fill.px)}`,
    );
    this.alert(
      "info",
      m.coin,
      `Take-profit rung ${i + 1} of ${ladder.length} filled: ${this.side(!long)} ${this.sz(m, qty)} @ ${this.px(m, fill.px)}`,
    );
    const left = this.positions.get(m.coin);
    if (left && stop.sl && stop.status === "armed") {
      // the smaller stop is placed first, the old one canceled once it rests
      const old = stop.sl;
      stop.sl = { ...old, oid: this.nextOid++, t: this.now };
      this.log(
        `stop#${stop.id}`,
        "trigger",
        m.coin,
        `STOP ${this.side(!long)} ${this.sz(m, stop.sl.sz)} trigger ${this.px(m, stop.sl.trigger)} (market) reduce-only, rests on Hyperliquid`,
        `resting oid ${stop.sl.oid}`,
        this.net(true),
      );
      this.log(
        `stop#${stop.id}`,
        "cancel",
        m.coin,
        `oid ${old.oid}`,
        "canceled",
        this.net(),
      );
      this.event(
        stop.events,
        "requote",
        `exchange stop resized to ${this.sz(m, stop.sl.sz)} after the take-profit`,
      );
    }
    this.protectTakeProfit(m.coin);
  }

  // Smart Maker

  private newChase(
    m: Mkt,
    isBuy: boolean,
    total: number,
    owner: string,
    options: Partial<ChaseE> = {},
  ): ChaseE {
    const mid = this.bookMid(m);
    const maxChaseBps = options.maxChaseBps ?? 50;
    const usd = total * mid;
    const impact = Math.min(8, (usd / (m.depthUsd * 6)) * 1.2);
    const id = options.id ?? this.nextId++;
    const chase: ChaseE = {
      owner: owner || `chase#${id}`,
      coin: m.coin,
      isBuy,
      total,
      filled: 0,
      filledUsd: 0,
      rest: null,
      offset: 0,
      maxChaseBps,
      sliceSz: null,
      stealth: false,
      reduceOnly: false,
      zero: false,
      shieldOn: true,
      limitPx: this.snap(m, mid * (1 + (isBuy ? 1 : -1) * bps(maxChaseBps))),
      arrivalMid: mid,
      benchPx: isBuy ? m.ask * (1 + bps(impact)) : m.bid * (1 - bps(impact)),
      parked: false,
      events: [],
      stats: {
        placed: 0,
        requotes: 0,
        alo_rejects: 0,
        cancels: 0,
        fills: 0,
        slices_done: 0,
        cancel_reprices: 0,
        takes: 0,
        steps_in: 0,
      },
      shield: {
        retreats: 0,
        depth_shocks: 0,
        imbalances: 0,
        oracle_shifts: 0,
        verdicts: 0,
        confirmed: 0,
        false_alarms: 0,
        adverse_bps_sum: 0,
        saved_usd_est: 0,
      },
      retreatUntil: null,
      tox: { ...TOXICITY_DEFAULTS },
      toxState: noToxState(),
      verdicts: [],
      outcome: null,
      reason: "",
      started: this.now,
      finished: null,
      lastQuote: 0,
      nextPlaceAt: this.now,
      stop: null,
      feesPaid: 0,
      builderFee: 0,
      takerFee: 0,
      priceSaved: 0,
      hidden: false,
      requoteMs: REQUOTE_MS,
      keepOpen: false,
      // an engine that works in parts names its owner; a Smart Maker of the person's own does not, and pays KERF nothing
      kerfFee: false,
      inside: false,
      urgency: "passive",
      takeAt: null,
      taking: null,
      taken: 0,
      onFill: null,
      onDone: null,
      ...options,
      id,
    };
    this.chases.unshift(chase);
    if (!chase.hidden)
      this.event(
        chase.events,
        "start",
        `start ${this.side(isBuy)} ${this.sz(m, total)} ${m.name}`,
      );
    return chase;
  }

  private chaseTarget(chase: ChaseE, m: Mkt): number {
    // the shield's step back and the Toxicity Guard's: the larger of the two
    const shield =
      chase.retreatUntil !== null && chase.retreatUntil > this.now ? 2 : 0;
    const toxic =
      chase.toxState.level !== 0 ? Math.max(0, chase.tox.retreat_ticks) : 0;
    const back =
      chase.offset -
      (chase.inside && chase.offset === 0 ? 1 : 0) +
      Math.max(shield, toxic);
    // our own order inside the spread is not part of the simulated book
    const px = chase.isBuy
      ? Math.min(m.bid - back * m.tick, m.ask - m.tick)
      : Math.max(m.ask + back * m.tick, m.bid + m.tick);
    return Number(px.toFixed(m.d));
  }

  private stepChase(chase: ChaseE) {
    if (chase.verdicts.length > 0 && this.now >= chase.verdicts[0].at) {
      const verdict = chase.verdicts.shift()!;
      const m = this.byCoin.get(chase.coin)!;
      const moved = (this.bookMid(m) / verdict.mid - 1) * 10_000;
      const adverse = chase.isBuy ? -moved : moved;
      const confirmed = adverse > 0.6;
      chase.shield.verdicts += 1;
      chase.shield.adverse_bps_sum += adverse;
      this.verdicts += 1;
      if (confirmed) {
        chase.shield.confirmed += 1;
        chase.shield.saved_usd_est +=
          bps(adverse) * (chase.sliceSz ?? chase.total) * verdict.mid;
        this.confirmed += 1;
      } else {
        chase.shield.false_alarms += 1;
      }
      const text = `retreat verdict: price moved ${moved >= 0 ? "+" : ""}${moved.toFixed(1)} bps in 3 s - ${confirmed ? "confirmed, the retreat avoided it" : "false alarm"}`;
      this.event(chase.events, "shield", text);
      this.log(
        chase.owner,
        "verdict",
        chase.coin,
        text,
        confirmed ? "confirmed" : "false alarm",
      );
    }
    if (chase.outcome) return;
    const m = this.byCoin.get(chase.coin)!;
    // an Anti-Snipe hold takes the quote off the book and posts nothing until it is over
    if (this.snipe.holds(chase.coin, this.now)) {
      if (chase.rest) {
        const oid = chase.rest.oid;
        this.cancelRest(chase.rest, chase.owner, true);
        this.log(chase.owner, "cancel", m.coin, `oid ${oid}`, "canceled");
        this.event(
          chase.events,
          "pause",
          "paused (Anti-Snipe hold): the quote was pulled",
        );
        chase.stats.cancels += 1;
        chase.rest = null;
      }
      return;
    }
    const remaining = Number(
      (chase.total - chase.filled).toFixed(m.szDecimals),
    );
    if (remaining < m.lot / 2) {
      if (!chase.keepOpen) this.finishChase(chase, "done", "filled");
      return;
    }
    if (!chase.taking && chase.takeAt !== null && this.now >= chase.takeAt)
      chase.taking =
        chase.urgency === "now"
          ? "urgency Now"
          : `not filled in ${chase.urgency === "urgent" ? 15 : 60} s`;
    if (chase.taking) {
      this.chaseTake(chase, m, remaining);
      return;
    }
    if (chase.retreatUntil !== null && chase.retreatUntil <= this.now)
      chase.retreatUntil = null;
    // the Toxicity Guard's pause takes the order off the book and posts nothing until the flow calms down
    if (this.toxLevel(chase) === 2) {
      if (chase.rest) {
        const oid = chase.rest.oid;
        this.cancelRest(chase.rest, chase.owner, true);
        this.log(chase.owner, "cancel", m.coin, `oid ${oid}`, "canceled");
        this.event(chase.events, "cancel", "order canceled");
        chase.stats.cancels += 1;
        chase.rest = null;
      }
      return;
    }
    const target = this.chaseTarget(chase, m);
    const beyond = chase.isBuy
      ? target > chase.limitPx
      : target < chase.limitPx;
    if (beyond) {
      if (!chase.parked) {
        chase.parked = true;
        this.event(
          chase.events,
          "pause",
          `max chase reached: the price left the ${chase.maxChaseBps} bps band - parked at ${this.px(m, chase.limitPx)}`,
        );
      }
      return;
    }
    chase.parked = false;
    if (!chase.rest) {
      if (this.now < chase.nextPlaceAt) return;
      let size = remaining;
      if (chase.sliceSz) {
        const jitter = chase.stealth ? 0.85 + 0.3 * this.ernd() : 1;
        size = Math.min(
          remaining,
          Math.max(m.lot, this.lots(m, chase.sliceSz * jitter)),
        );
        if ((remaining - size) * target < MIN_ORDER_USD) size = remaining;
      }
      this.chasePlace(chase, m, target, size);
      return;
    }
    if (
      chase.rest.px === target ||
      this.now - chase.lastQuote < chase.requoteMs
    )
      return;
    // the shield steps back when the book thins out in front of the order
    if (chase.shieldOn && chase.retreatUntil === null && this.ernd() < 0.07) {
      chase.retreatUntil = this.now + 1000;
      chase.shield.retreats += 1;
      chase.shield.depth_shocks += 1;
      this.retreats += 1;
      chase.verdicts.push({ at: this.now + 3000, mid: this.bookMid(m) });
      this.event(
        chase.events,
        "shield",
        `toxic retreat #${chase.shield.retreats}: depth on our side collapsed ${Math.round(70 + this.ernd() * 22)}% within 500 ms - 2 tick(s) back for 1000 ms`,
      );
    }
    const next = this.chaseTarget(chase, m);
    const size = chase.rest.sz;
    if (chase.zero) {
      this.event(
        chase.events,
        "requote",
        "Strict Zero-Overfill: a fill of the order on its way could over-fill a batchModify - re-pricing with cancel + replace",
      );
      const timing = this.net(true);
      this.cancelRest(chase.rest, chase.owner, true);
      this.log(
        chase.owner,
        "cancel",
        m.coin,
        `oid ${chase.rest.oid}`,
        "canceled",
        timing,
      );
      this.event(chase.events, "cancel", "order canceled", timing);
      chase.stats.cancels += 1;
      chase.stats.cancel_reprices += 1;
      chase.rest = null;
      this.chasePlace(chase, m, next, size);
    } else {
      const from = this.px(m, chase.rest.px);
      const timing = this.net(true);
      this.rests.delete(chase.rest.oid);
      const fresh = this.place(
        m,
        chase.isBuy,
        next,
        size,
        chase.owner,
        chase.reduceOnly,
        chase.rest.onFill,
      );
      fresh.orig = chase.rest.orig;
      chase.rest = fresh;
      chase.lastQuote = this.now;
      chase.stats.requotes += 1;
      this.log(
        chase.owner,
        "modify",
        m.coin,
        `${this.side(chase.isBuy)} ${this.sz(m, size)} @ ${this.px(m, next)} Alo (was ${from})`,
        `resting oid ${fresh.oid}`,
        timing,
      );
      this.event(
        chase.events,
        "requote",
        `requote ${from} -> ${this.px(m, next)} (${this.sz(m, size)})`,
        timing,
      );
    }
  }

  private chasePlace(chase: ChaseE, m: Mkt, px: number, size: number) {
    const timing = this.net();
    chase.rest = this.place(
      m,
      chase.isBuy,
      px,
      size,
      chase.owner,
      chase.reduceOnly,
      (qty, at) => this.chaseFill(chase, m, qty, at),
    );
    chase.lastQuote = this.now;
    chase.stats.placed += 1;
    this.log(
      chase.owner,
      "place",
      m.coin,
      `${this.side(chase.isBuy)} ${this.sz(m, size)} @ ${this.px(m, px)} Alo${chase.reduceOnly ? " reduce-only" : ""}`,
      `resting oid ${chase.rest.oid}`,
      timing,
    );
    this.event(
      chase.events,
      "place",
      `post ${this.sz(m, size)} @ ${this.px(m, px)}`,
      timing,
    );
  }

  private chaseFill(chase: ChaseE, m: Mkt, qty: number, px: number) {
    // Strict Zero-Overfill and the plain mode alike: the simulated task never takes more than its size
    qty = Math.min(
      qty,
      Number((chase.total - chase.filled).toFixed(m.szDecimals)),
    );
    if (qty <= 0) return;
    const usd = qty * px;
    const priceSaved =
      (chase.isBuy ? chase.benchPx - px : px - chase.benchPx) * qty;
    const takerFee = usd * bps(m.takerBps);
    const paid =
      usd *
      bps(
        m.makerBps +
          (!chase.kerfFee || (m.spot && chase.isBuy) ? 0 : m.builderBps),
      );
    const saved = priceSaved + takerFee - paid;
    const book = () =>
      this.fill(m, chase.isBuy, qty, px, "maker", `engine#${chase.id}`, saved);
    const fill = chase.kerfFee ? this.withBuilder(book) : book();
    chase.filled = Number((chase.filled + qty).toFixed(m.szDecimals));
    chase.filledUsd += usd;
    chase.feesPaid += paid;
    chase.builderFee += fill.builder;
    chase.takerFee += takerFee;
    chase.priceSaved += priceSaved;
    chase.stats.fills += 1;
    this.savingsUsd += saved;
    this.feeSaved += takerFee - paid;
    this.impactSaved += priceSaved;
    this.event(
      chase.events,
      "fill",
      `fill ${this.sz(m, qty)} @ ${this.px(m, px)}`,
    );
    if (chase.rest && !this.rests.has(chase.rest.oid)) {
      chase.rest = null;
      if (chase.sliceSz) {
        chase.stats.slices_done += 1;
        chase.nextPlaceAt =
          this.now + (chase.stealth ? 100 + this.ernd() * 300 : 0);
      }
    }
    chase.onFill?.(qty, px);
    if (!chase.keepOpen && chase.total - chase.filled < m.lot / 2)
      this.finishChase(chase, "done", "filled");
  }

  /** What is left of a Smart Maker is taken at market: the resting order goes, an IOC fills the rest, and the task ends as the task it was (its stop is armed for all it filled). */
  private chaseTake(chase: ChaseE, m: Mkt, remaining: number) {
    if (chase.rest) {
      this.cancelRest(chase.rest, chase.owner, true);
      chase.stats.cancels += 1;
      chase.rest = null;
    }
    const qty = Number(remaining.toFixed(m.szDecimals));
    if (qty < m.lot / 2) return;
    this.event(chase.events, "take", `taking what is left: ${chase.taking}`);
    // the core's log has this line too: by it the desk tells a market order with a stop from a Smart Maker (logWords.taskOwners)
    this.log(chase.owner, "shield", m.coin, `taking what is left: ${chase.taking}`, "");
    const fill = this.take(m, chase.isBuy, qty, chase.owner, "");
    const usd = qty * fill.px;
    const takerFee = usd * bps(m.takerBps);
    const priceSaved =
      (chase.isBuy ? chase.benchPx - fill.px : fill.px - chase.benchPx) * qty;
    chase.filled = Number((chase.filled + qty).toFixed(m.szDecimals));
    chase.filledUsd += usd;
    chase.taken = Number((chase.taken + qty).toFixed(m.szDecimals));
    // a taken part pays the taker fee and no KERF fee: against the benchmark it saves the price only
    chase.feesPaid += takerFee;
    chase.takerFee += takerFee;
    chase.priceSaved += priceSaved;
    chase.stats.fills += 1;
    chase.stats.takes += 1;
    this.savingsUsd += priceSaved;
    this.impactSaved += priceSaved;
    this.event(
      chase.events,
      "take",
      `took ${this.sz(m, qty)} @ ${this.px(m, fill.px)}`,
    );
    chase.onFill?.(qty, fill.px);
    if (!chase.keepOpen)
      this.finishChase(
        chase,
        "done",
        `filled (${this.sz(m, chase.taken)} of it taken: ${chase.taking})`,
      );
  }

  /** The sandbox's stand-in for the queue model: the dollars resting against the market's depth, as a waiting time. An illustration, like every figure of the sandbox. */
  private chaseForecast(chase: ChaseE, m: Mkt): Json | null {
    if (!chase.rest || chase.outcome) return null;
    const usd = chase.rest.sz * chase.rest.px;
    const expected = Math.max(
      2,
      Math.min(180, 4 + (usd / Math.max(1, m.depthUsd)) * 240),
    );
    const chance = (horizon: number) =>
      Number((1 - Math.exp(-horizon / expected)).toFixed(3));
    return {
      ahead: 0,
      trade_rate: 0,
      cancel_rate: 0,
      expected_s: expected,
      median_s: Number((expected * Math.LN2).toFixed(1)),
      behind_bps: 0,
      vol_bps: null,
      p10: chance(10),
      p30: chance(30),
      p60: chance(60),
    };
  }

  private finishChase(
    chase: ChaseE,
    outcome: "done" | "canceled" | "failed",
    reason: string,
  ) {
    if (chase.outcome) return;
    const m = this.byCoin.get(chase.coin)!;
    if (chase.rest) {
      this.cancelRest(chase.rest, chase.owner);
      chase.stats.cancels += 1;
      chase.rest = null;
    }
    if (!chase.sliceSz && outcome === "done") chase.stats.slices_done = 1;
    chase.outcome = outcome;
    chase.reason = reason;
    chase.finished = this.now;
    if (chase.stats.placed > 0) {
      this.makerTally.sent += 1;
      if (chase.taking) this.makerTally.crossed += 1;
      if (outcome === "done" && chase.filled >= chase.total * (1 - 1e-9)) {
        this.makerTally.filled += 1;
        this.makerTally.fillMs.push(Math.max(0, this.now - chase.started));
      }
    }
    this.event(chase.events, outcome === "done" ? "done" : "cancel", reason);
    if (chase.stop && chase.filled > 0 && !m.spot)
      this.armStop(chase.id, m, chase.stop, false, chase.filled);
    chase.onDone?.();
  }

  private chaseJson(chase: ChaseE): Json {
    const m = this.byCoin.get(chase.coin)!;
    const filled = chase.filled > 0;
    const saved = chase.priceSaved + chase.takerFee - chase.feesPaid;
    const savedBps = filled ? (saved / chase.filledUsd) * 10_000 : 0;
    const builderBps =
      !chase.kerfFee || (m.spot && chase.isBuy) ? 0 : m.builderBps;
    const phase =
      chase.outcome ??
      (chase.taking
        ? "taking"
        : this.snipe.holds(chase.coin, this.now)
          ? "paused"
          : chase.toxState.level === 2
            ? "retreat"
            : chase.parked
              ? "parked"
              : chase.rest
                ? chase.retreatUntil !== null || chase.toxState.level === 1
                  ? "retreat"
                  : "resting"
                : "waiting");
    return {
      id: chase.id,
      coin: chase.coin,
      is_buy: chase.isBuy,
      total_sz: this.sz(m, chase.total),
      filled_sz: this.sz(m, chase.filled),
      progress: chase.total > 0 ? Math.min(1, chase.filled / chase.total) : 0,
      phase,
      outcome: chase.outcome,
      reason: chase.reason,
      resting_px: chase.rest ? this.px(m, chase.rest.px) : null,
      resting_sz: chase.rest ? this.sz(m, chase.rest.sz) : null,
      limit_px: this.px(m, chase.limitPx),
      offset_ticks: chase.offset,
      max_chase_bps: chase.maxChaseBps,
      slice_sz: chase.sliceSz ? this.sz(m, chase.sliceSz) : null,
      stealth: chase.stealth,
      reduce_only: chase.reduceOnly,
      reprice_mode: "modify",
      zero_overfill: chase.zero,
      requote_interval_ms: chase.requoteMs,
      builder_lost_on_modify: false,
      stats: chase.stats,
      shield: {
        enabled: chase.shieldOn,
        active_until_ms: chase.retreatUntil,
        stats: chase.shield,
      },
      toxicity: this.toxicityJson(chase),
      savings: {
        saved_usd: saved,
        saved_bps: savedBps,
        price_saved_usd: chase.priceSaved,
        fee_saved_usd: chase.takerFee - chase.feesPaid,
        benchmark_px: chase.benchPx,
        benchmark_complete: true,
        arrival_mid: chase.arrivalMid,
        fill_vwap: filled ? chase.filledUsd / chase.filled : null,
        filled_sz: chase.filled,
        filled_usd: chase.filledUsd,
        taker_fee_usd: chase.takerFee,
        fees_paid_usd: chase.feesPaid,
        builder_fee_usd: chase.builderFee,
        taker_fee_bps: m.takerBps,
        maker_fee_bps: m.makerBps,
        builder_fee_bps: builderBps,
        headline: filled
          ? `Saved vs Market Taker: ${saved >= 0 ? "+" : "-"}$${Math.abs(saved).toFixed(2)} (${savedBps >= 0 ? "+" : ""}${savedBps.toFixed(1)} bps) - ${builderBps > 0 ? `net of ${builderBps} bps builder fee` : "no builder fee"}`
          : "Waiting for the first fill",
      },
      started_ms: chase.started,
      finished_ms: chase.finished,
      events: chase.events,
      urgency: chase.urgency,
      take_at_ms: chase.takeAt,
      taking: chase.taking,
      maker_sz: this.sz(m, Math.max(0, chase.filled - chase.taken)),
      taker_sz: this.sz(m, chase.taken),
      forecast: this.chaseForecast(chase, m),
    };
  }

  /**
   * An exchange stop as sent. `order`: it goes with an entry of this side, checked as the core checks it (`BracketConfig::validate`); `price` is what it is
   * measured from (null: the caller checks a stop's price itself).
   */
  private stopCfg(
    raw: unknown,
    order?: { isLong: boolean; price: number | null },
  ): StopCfg | null {
    if (!raw || typeof raw !== "object") return null;
    const cfg = raw as {
      stop_pct?: number;
      stop_px?: number;
      tp_pct?: number;
      tp_px?: number;
      tp_ladder?: TpRung[];
    };
    const stopPct = Number(cfg.stop_pct) > 0 ? Number(cfg.stop_pct) : null;
    const stopPx = Number(cfg.stop_px) > 0 ? Number(cfg.stop_px) : null;
    if (stopPct === null && stopPx === null) {
      if (order && order.price !== null)
        refuse("set a stop distance (%) or a stop price");
      return null;
    }
    if (order) {
      const { isLong, price } = order;
      if (stopPx !== null) {
        if (price !== null && (isLong ? stopPx >= price : stopPx <= price))
          refuse(
            `a ${isLong ? "long" : "short"}'s stop must be ${isLong ? "below" : "above"} the price (stop ${stopPx} ${isLong ? ">=" : "<="} ${price})`,
          );
      } else if (stopPct !== null && stopPct >= 50)
        refuse("the stop distance must be below 50%");
      const tp = cfg.tp_pct == null ? null : Number(cfg.tp_pct);
      if (tp !== null && !(tp > 0 && tp < 500))
        refuse("the take-profit distance must be between 0 and 500%");
      if (tp !== null && !isLong && tp >= 100)
        refuse("a short's take-profit distance must be below 100%");
      if (Array.isArray(cfg.tp_ladder))
        cfg.tp_ladder.forEach((rung, i) => {
          if (rung.done === true || rung.pct == null) return;
          if (!(Number(rung.pct) > 0 && Number(rung.pct) < 500))
            refuse(
              `rung ${i + 1}: the take-profit distance must be between 0 and 500%`,
            );
          if (!isLong && Number(rung.pct) >= 100)
            refuse(
              `rung ${i + 1}: a short's take-profit distance must be below 100%`,
            );
        });
    }
    const ladder = this.ladderCfg(cfg.tp_ladder);
    if (ladder.length > 0 && Number(cfg.tp_pct) > 0)
      refuse("set one take-profit or a ladder of rungs, not both");
    // the core leaves an empty ladder out of what it sends back
    const tpPx = Number(cfg.tp_px) > 0 ? Number(cfg.tp_px) : null;
    if (tpPx !== null && Number(cfg.tp_pct) > 0)
      refuse("set the take-profit as a price or as a distance, not both");
    return {
      stop_pct: stopPct,
      stop_px: stopPx,
      tp_pct: Number(cfg.tp_pct) > 0 ? Number(cfg.tp_pct) : null,
      tp_px: tpPx,
      ...(ladder.length > 0 ? { tp_ladder: ladder } : {}),
    };
  }

  /** A take-profit ladder as sent, checked like the core checks it. */
  private ladderCfg(raw: unknown): TpRung[] {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    if (raw.length > MAX_RUNGS)
      refuse(
        `a take-profit ladder has at most ${MAX_RUNGS} rungs (${raw.length} given)`,
      );
    let total = 0;
    const rungs = raw.map((item, i) => {
      const rung = item as TpRung;
      const share = Number(rung.share_pct);
      if (!(share > 0 && share <= 100))
        refuse(
          `rung ${i + 1}: the share must be above 0 and at most 100% of the position`,
        );
      const px = Number(rung.px) > 0 ? Number(rung.px) : undefined;
      const pct =
        Number(rung.pct) > 0 && Number(rung.pct) < 500
          ? Number(rung.pct)
          : undefined;
      if (px === undefined && pct === undefined)
        refuse(`rung ${i + 1}: set a price or a distance (%)`);
      total += share;
      // a rung sent back as fired (the stop moved with its ladder) is not placed again
      const done = rung.done === true ? { done: true } : {};
      return px !== undefined
        ? { px, share_pct: share, ...done }
        : { pct, share_pct: share, ...done };
    });
    if (total > 100 + 1e-6)
      refuse(
        `the rungs' shares add up to ${Math.round(total * 1e4) / 1e4}%: at most 100% of the position can be closed`,
      );
    return rungs;
  }

  /** The size of an order asked in USD or in coins, checked against the venue's and the sandbox's limits. */
  private orderSize(m: Mkt, usd: unknown, size: unknown): number {
    // dollars become a size the way the core does it (and the way the form shows it): down to the
    // lot, one lot more when that alone keeps a $10 request above the minimum
    const sz =
      Number(size) > 0
        ? this.lots(m, Number(size))
        : sizeForUsd(Number(usd), this.bookMid(m), m.szDecimals);
    const notional = sz * this.bookMid(m);
    if (!(notional >= MIN_ORDER_USD))
      refuse("Order must have minimum value of $10");
    if (notional > MAX_ORDER_USD)
      refuse(
        `the sandbox caps one order at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
      );
    return sz;
  }

  private startChase(body: Json): ChaseE {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    let total = this.orderSize(m, body.usd, body.size);
    const reduceOnly = Boolean(body.reduce_only) && !m.spot;
    if (m.spot) {
      if (isBuy && total * m.ask > this.usdc)
        refuse(`not enough USDC on spot: $${this.usdc.toFixed(2)} free`);
      if (!isBuy && total > (this.holdings.get(m.base!) ?? 0) + 1e-9)
        refuse(
          `only ${this.sz(m, this.lots(m, this.holdings.get(m.base!) ?? 0))} ${m.base} free to sell: there are no spot shorts`,
        );
    }
    if (reduceOnly) {
      const pos = this.positions.get(m.coin);
      if (!pos || pos.szi > 0 === isBuy)
        refuse(
          `reduce-only: no ${isBuy ? "short" : "long"} ${m.name} position to reduce`,
        );
      total = Math.min(total, Math.abs(pos!.szi));
    }
    if (!reduceOnly)
      this.tilt.gate(m.coin, isBuy, total, total * this.bookMid(m));
    if (!reduceOnly) {
      const held = this.snipe.refusal(m.coin, this.now);
      if (held) refuse(held);
    }
    const sliceUsd = Number(body.slice_usd);
    // like the core: no urgency is the passive order of 1.2
    const urgency =
      body.urgency === "normal" ||
      body.urgency === "urgent" ||
      body.urgency === "now"
        ? body.urgency
        : "passive";
    return this.newChase(m, isBuy, total, "", {
      urgency,
      inside: urgency === "normal" && body.join_best !== true,
      takeAt:
        urgency === "now"
          ? this.now
          : urgency === "urgent"
            ? this.now + 15_000
            : urgency === "normal"
              ? this.now + 60_000
              : null,
      offset: Math.max(
        -1,
        Math.min(20, Math.round(Number(body.offset_ticks) || 0)),
      ),
      maxChaseBps:
        Number(body.max_chase_bps) > 0 ? Number(body.max_chase_bps) : 50,
      sliceSz:
        sliceUsd >= MIN_ORDER_USD
          ? Math.max(m.lot, this.lots(m, sliceUsd / m.mid))
          : null,
      stealth: Boolean(body.stealth),
      reduceOnly,
      // like the core: a pace under 50 ms or over 10 s is clamped, none keeps the engine's own
      ...(Number(body.min_requote_ms) > 0
        ? {
            requoteMs: Math.max(
              50,
              Math.min(10_000, Math.round(Number(body.min_requote_ms))),
            ),
          }
        : {}),
      zero: Boolean(body.zero_overfill),
      shieldOn: body.shield_enabled !== false,
      tox: this.toxicityOf(body.toxicity),
      stop: reduceOnly
        ? null
        : this.stopCfg(body.exchange_stop, {
            isLong: body.is_buy !== false,
            price: this.bookMid(m),
          }),
    });
  }

  // Passive TWAP

  /** Where a split order goes: the market and the other deployers' listings of its contract that can take a share, or a refusal in the core's words. */
  private splitRoute(
    m: Mkt,
    isBuy: boolean,
    usd: number,
  ): { m: Mkt; weight: number }[] {
    const route = this.venueSet(m, isBuy, usd, false).route();
    if (route.length < 2) refuse(NO_OTHER_DEPLOYER);
    return route.map((leg) => ({
      m: this.byCoin.get(leg.coin)!,
      weight: leg.weight,
    }));
  }

  private startTwap(body: Json): TwapE {
    const m = this.market(body.coin);
    if (m.spot) refuse("the sandbox runs the Passive TWAP on perps");
    const isBuy = body.is_buy !== false;
    const total = this.orderSize(m, body.usd, null);
    this.tilt.gate(m.coin, isBuy, total, total * this.bookMid(m));
    const durationMs = Math.max(1, Number(body.duration_min) || 30) * 60_000;
    const adaptive = this.adaptiveOf(body.adaptive);
    const mode =
      body.mode === "catch_up" || body.mode === "strict_passive"
        ? body.mode
        : "carry";
    const shape = this.twapShape(
      durationMs,
      this.twapWindow(body, adaptive !== null),
      total * m.mid,
    );
    const route =
      body.split === true
        ? this.splitRoute(m, isBuy, total * m.mid)
        : [{ m, weight: 1 }];
    const id = this.nextId++;
    const options = {
      hidden: true,
      keepOpen: true,
      kerfFee: true,
      offset:
        Math.round(Number(body.offset_ticks) || 0) - (mode === "carry" ? 1 : 0),
      shieldOn:
        mode === "carry"
          ? body.shield_enabled === true
          : body.shield_enabled !== false,
      maxChaseBps: 10_000,
    };
    const legs: TwapLeg[] = route.map((venue, i) => {
      const chase = this.newChase(
        venue.m,
        isBuy,
        0,
        i === 0 ? `twap#${id}` : "",
        { ...options, ...(i === 0 ? { id } : {}) },
      );
      chase.limitPx = isBuy ? Number.MAX_SAFE_INTEGER : 0;
      return {
        id: chase.id,
        coin: venue.m.coin,
        weight: venue.weight,
        released: 0,
        chase,
        takerSz: 0,
        takerUsd: 0,
        benchUsd: 0,
        hold: null,
      };
    });
    const twap: TwapE = {
      id,
      coin: m.coin,
      isBuy,
      total,
      released: 0,
      mode,
      randomize: body.randomize !== false,
      slices: shape.slices,
      slicesReleased: 0,
      intervalMs: shape.intervalMs,
      durationMs,
      elapsed: 0,
      nextAt: 0,
      maxSpreadBps:
        Number(body.max_spread_bps) > 0 ? Number(body.max_spread_bps) : null,
      priceGuard:
        Number(body.price_guard) > 0 ? Number(body.price_guard) : null,
      pause: null,
      legs,
      outcome: null,
      reason: "",
      started: this.now,
      finished: null,
      events: [],
      routerEvents: [],
      catchUps: 0,
      iocs: 0,
      reallocations: 0,
      stop: this.stopCfg(body.exchange_stop, {
        isLong: isBuy,
        price: this.bookMid(m),
      }),
      adaptive,
      adaptiveLast: null,
    };
    this.twaps.unshift(twap);
    const minutes = durationMs / 60_000;
    const where =
      legs.length > 1
        ? ` across ${legs.map((leg) => leg.coin).join(" + ")}`
        : "";
    this.event(
      twap.events,
      "start",
      adaptive
        ? `TWAP ${this.side(isBuy)} ${this.sz(m, total)} ${m.name} over ${minutes} min, each slice sized on the book (Adaptive Slice)${where}`
        : `TWAP ${this.side(isBuy)} ${this.sz(m, total)} ${m.name} over ${minutes} min in ${twap.slices} slices${where}`,
    );
    this.event(
      twap.routerEvents,
      "start",
      `start ${this.side(isBuy)} 0 on ${legs.map((leg) => this.byCoin.get(leg.coin)!.name).join(" + ")}`,
    );
    return twap;
  }

  /** The slice window asked for, or the mode's own: two minutes when the rest is carried over, but not for adaptive slices (SliceMode::auto_interval_ms). */
  private twapWindow(body: Json, adaptive: boolean): unknown {
    const carry = body.mode !== "catch_up" && body.mode !== "strict_passive";
    return body.slice_interval_s ?? (carry && !adaptive ? 120 : null);
  }

  private twapShape(
    durationMs: number,
    interval: unknown,
    usd: number,
  ): { slices: number; intervalMs: number } {
    let intervalMs =
      Number(interval) > 0
        ? Number(interval) * 1000
        : Math.max(10_000, durationMs / 20);
    let slices = Math.max(1, Math.round(durationMs / intervalMs));
    // every slice has to clear the venue's minimum
    slices = Math.max(
      1,
      Math.min(slices, Math.floor(usd / (MIN_ORDER_USD * 1.5))),
    );
    intervalMs = durationMs / slices;
    return { slices, intervalMs };
  }

  /** What a TWAP has filled, in coins of its first venue: the passive fills and the catch-up takes of every venue. */
  private twapFilled(twap: TwapE): number {
    return twap.legs.reduce(
      (sum, leg) => sum + leg.chase.filled + leg.takerSz,
      0,
    );
  }

  /** Why a venue is not quoting: its price beyond the Price Guard, or its spread above the Max Spread Guard. */
  private twapHold(twap: TwapE, m: Mkt): "guard" | "spread" | null {
    const spreadBps = ((m.ask - m.bid) / m.mid) * 10_000;
    if (
      twap.priceGuard !== null &&
      (twap.isBuy ? m.bid > twap.priceGuard : m.ask < twap.priceGuard)
    )
      return "guard";
    return twap.maxSpreadBps !== null && spreadBps > twap.maxSpreadBps
      ? "spread"
      : null;
  }

  private stepTwap(twap: TwapE) {
    if (twap.outcome) return;
    const m = this.byCoin.get(twap.coin)!;
    for (const leg of twap.legs)
      leg.hold = this.twapHold(twap, this.byCoin.get(leg.coin)!);
    // the TWAP waits only when no venue can take a share
    const pause = twap.legs.every((leg) => leg.hold !== null)
      ? twap.legs[0].hold
      : null;
    if (pause !== twap.pause) {
      twap.pause = pause;
      const spreadBps = ((m.ask - m.bid) / m.mid) * 10_000;
      this.event(
        twap.events,
        "pause",
        pause === "guard"
          ? "paused: the price is beyond the Price Guard"
          : pause === "spread"
            ? `paused: spread ${spreadBps.toFixed(1)} bps above the guard`
            : "resumed",
      );
    }
    if (pause) return;
    twap.elapsed += TICK_MS;
    const filled = this.twapFilled(twap);
    if (this.twapReleased(twap, m)) {
      if (twap.total - filled < m.lot / 2)
        return this.finishTwap(twap, "done", "filled");
      if (
        twap.elapsed >=
        twap.durationMs + (twap.mode === "carry" ? 0 : twap.intervalMs)
      ) {
        if (twap.mode !== "strict_passive") this.twapCatchUp(twap);
        return this.finishTwap(
          twap,
          "done",
          twap.mode !== "strict_passive"
            ? "filled"
            : "schedule over: the unfilled rest was left, never taken",
        );
      }
      return;
    }
    if (twap.elapsed < twap.nextAt) return;
    if (twap.mode === "catch_up" && twap.slicesReleased > 0)
      this.twapCatchUp(twap);
    let slice: number;
    let view: AdaptiveSliceView | null = null;
    if (twap.adaptive) {
      // sized and timed on the book: the next slice comes after the wait it works out
      const planned = this.adaptiveSlice(twap, m, twap.adaptive);
      slice = planned.slice;
      view = planned.view;
      twap.adaptiveLast = view;
    } else {
      const left = twap.slices - twap.slicesReleased;
      const even = (twap.total - twap.released) / left;
      slice =
        left === 1
          ? twap.total - twap.released
          : even * (twap.randomize ? 0.8 + 0.4 * this.ernd() : 1);
      slice =
        left === 1
          ? Number(slice.toFixed(m.szDecimals))
          : Math.max(m.lot, this.lots(m, slice));
    }
    twap.released = Number((twap.released + slice).toFixed(m.szDecimals));
    twap.slicesReleased += 1;
    twap.nextAt = view
      ? twap.elapsed + view.interval_ms
      : twap.slicesReleased * twap.intervalMs;
    // the slice goes to the venues that can take it, by their shares; a held venue's share goes to the others
    const open = twap.legs.filter((leg) => leg.hold === null);
    const weight = open.reduce((sum, leg) => sum + leg.weight, 0);
    if (open.length < twap.legs.length) {
      twap.reallocations += 1;
      this.event(
        twap.routerEvents,
        "reallocate",
        `${twap.legs
          .filter((leg) => leg.hold !== null)
          .map((leg) => leg.coin)
          .join(
            ", ",
          )} held: its share of the slice goes to ${open.map((leg) => leg.coin).join(", ")}`,
      );
    }
    let given = 0;
    open.forEach((leg, i) => {
      const lm = this.byCoin.get(leg.coin)!;
      const part =
        i === open.length - 1
          ? Number((slice - given).toFixed(lm.szDecimals))
          : this.lots(lm, (slice * leg.weight) / weight);
      given = Number((given + part).toFixed(lm.szDecimals));
      leg.released = Number((leg.released + part).toFixed(lm.szDecimals));
      leg.benchUsd +=
        part *
        (twap.isBuy ? lm.ask : lm.bid) *
        (1 + ((twap.isBuy ? 1 : -1) * lm.takerBps) / 10_000);
      leg.chase.total = Number(
        (leg.released - leg.takerSz).toFixed(lm.szDecimals),
      );
      leg.chase.benchPx = twap.isBuy ? lm.ask : lm.bid;
    });
    const released = `${this.sz(m, slice)} released (${this.sz(m, twap.released)} of ${this.sz(m, twap.total)})`;
    if (view && twap.adaptive) {
      this.event(
        twap.events,
        "slice",
        `slice ${twap.slicesReleased}: ${released}, ${(twap.adaptive.depth_share * 100).toFixed(0)}% of $${view.depth_usd.toFixed(0)} shown near the mid, urgency ${view.urgency < 0 ? "-" : "+"}${Math.abs(view.urgency).toFixed(2)}${view.held_to_schedule ? ", raised to keep the duration" : view.pace_capped ? ", held to the pace cap" : ""}, next in ${Math.floor(view.interval_ms / 1000)} s`,
      );
    } else {
      this.event(
        twap.events,
        "slice",
        `slice ${twap.slicesReleased}/${twap.slices}: ${released}`,
      );
    }
  }

  /** Everything the TWAP will release is released: the even schedule's last slice went, or an adaptive one took what was left. */
  private twapReleased(twap: TwapE, m: Mkt): boolean {
    return twap.adaptive
      ? twap.total - twap.released < m.lot / 2
      : twap.slicesReleased >= twap.slices;
  }

  /**
   * An adaptive slice: a share of what the book shows on the order's side near the mid, held to
   * the pace cap times the even pace over its gap, never less than the even schedule would have
   * released by now, and the wait before the next one. A
   * slice after which no other comes before the schedule's last window takes what is left, so
   * the duration holds.
   */
  private adaptiveSlice(
    twap: TwapE,
    m: Mkt,
    adaptive: AdaptiveConfig,
  ): { slice: number; view: AdaptiveSliceView } {
    const px = this.bookMid(m);
    const left = Number((twap.total - twap.released).toFixed(m.szDecimals));
    const schedule =
      twap.total * Math.min(1, twap.elapsed / Math.max(1, twap.durationMs));
    const behindUsd = Math.max(0, schedule - twap.released) * px;
    // the first venue that quotes is the book the slice is read from
    const venue = this.byCoin.get(
      twap.legs.find((leg) => leg.hold === null)?.coin ?? twap.coin,
    )!;
    // the even schedule's pace: the whole order's worth over the whole duration
    const paceUsdPerMs = (twap.total * px) / Math.max(1, twap.durationMs);
    const view = planAdaptive(
      {
        bids: this.bookLevels(venue, true, 20),
        asks: this.bookLevels(venue, false, 20),
      },
      px,
      twap.isBuy,
      adaptive,
      twap.intervalMs,
      paceUsdPerMs,
      behindUsd,
    );
    if (twap.randomize) {
      // a jitter of +-20% on the wait, from a hash of the slice (the random streams of the sandbox stay as they are)
      const jitter =
        1 + (2 * hash01(twap.id, twap.slicesReleased, 0x0ada) - 1) * 0.2;
      view.interval_ms = Math.floor(
        Math.max(
          adaptive.min_interval_ms,
          Math.min(
            Math.max(adaptive.max_interval_ms, adaptive.min_interval_ms),
            view.interval_ms * jitter,
          ),
        ),
      );
    }
    let slice = Math.min(
      left,
      Math.max(m.lot, this.lots(m, view.slice_usd / px)),
    );
    if ((left - slice) * px < MIN_ORDER_USD * 1.05) slice = left;
    if (
      slice < left &&
      twap.elapsed + view.interval_ms > twap.durationMs - twap.intervalMs
    ) {
      slice = left;
      view.held_to_schedule = true;
      view.pace_capped = false;
    }
    view.slice_usd = slice * px;
    return { slice, view };
  }

  private twapCatchUp(twap: TwapE) {
    for (const leg of twap.legs) {
      const lm = this.byCoin.get(leg.coin)!;
      const behind = Number(
        (leg.chase.total - leg.chase.filled).toFixed(lm.szDecimals),
      );
      if (behind * lm.mid < MIN_ORDER_USD) continue;
      if (leg.chase.rest) {
        this.cancelRest(leg.chase.rest, leg.chase.owner);
        leg.chase.rest = null;
      }
      leg.takerUsd += this.take(
        lm,
        twap.isBuy,
        behind,
        leg.chase.owner,
        "catch-up",
      ).usd;
      leg.takerSz = Number((leg.takerSz + behind).toFixed(lm.szDecimals));
      leg.chase.total = Number(
        (leg.chase.total - behind).toFixed(lm.szDecimals),
      );
      twap.catchUps += 1;
      twap.iocs += 1;
      this.event(
        twap.events,
        "catch-up",
        `catch-up: took the ${this.sz(lm, behind)} the last slice left unfilled${twap.legs.length > 1 ? ` on ${lm.name}` : ""}`,
      );
    }
  }

  private finishTwap(
    twap: TwapE,
    outcome: "done" | "canceled",
    reason: string,
  ) {
    if (twap.outcome) return;
    for (const leg of twap.legs) {
      leg.chase.keepOpen = false;
      this.finishChase(leg.chase, outcome, reason);
    }
    twap.outcome = outcome;
    twap.reason = reason;
    twap.finished = this.now;
    this.event(twap.events, outcome === "done" ? "done" : "cancel", reason);
    // an exchange stop on every venue, for what it filled
    for (const leg of twap.legs) {
      const filled = leg.chase.filled + leg.takerSz;
      if (twap.stop && filled > 0)
        this.armStop(
          leg.id,
          this.byCoin.get(leg.coin)!,
          twap.stop,
          false,
          filled,
        );
    }
    const saved = this.twapSavings(twap).saved_usd;
    this.twapSaved += saved;
    this.twapUsd += twap.legs.reduce((sum, leg) => sum + leg.benchUsd, 0);
  }

  /** A TWAP's fills against taking each slice at its start, which is what the exchange's own TWAP does: summed over its venues. */
  private twapSavings(twap: TwapE) {
    let saved = 0;
    let feeSaved = 0;
    let builder = 0;
    let benchmark = 0;
    let filledUsd = 0;
    for (const leg of twap.legs) {
      const lm = this.byCoin.get(leg.coin)!;
      const filledSz = leg.chase.filled + leg.takerSz;
      const legUsd = leg.chase.filledUsd + leg.takerUsd;
      const share = leg.released > 0 ? Math.min(1, filledSz / leg.released) : 0;
      const bench = leg.benchUsd * share;
      const paid =
        legUsd +
        (twap.isBuy ? 1 : -1) *
          (leg.chase.feesPaid + leg.takerUsd * bps(lm.takerBps));
      saved += filledSz > 0 ? (twap.isBuy ? bench - paid : paid - bench) : 0;
      feeSaved += leg.chase.takerFee - leg.chase.feesPaid;
      // a slice that had to take carries no builder code
      builder += leg.chase.builderFee;
      benchmark += bench;
      filledUsd += legUsd;
    }
    return {
      saved_usd: saved,
      saved_bps: filledUsd > 0 ? (saved / filledUsd) * 10_000 : 0,
      price_saved_usd: saved - feeSaved,
      fee_saved_usd: feeSaved,
      builder_fee_usd: builder,
      benchmark_usd: benchmark,
      filled_usd: filledUsd,
    };
  }

  private twapJson(twap: TwapE): Json {
    const m = this.byCoin.get(twap.coin)!;
    const filled = Number(this.twapFilled(twap).toFixed(m.szDecimals));
    const savings = this.twapSavings(twap);
    const phase = twap.outcome ?? (twap.pause ? "paused" : "working");
    const avg = filled > 0 ? savings.filled_usd / filled : null;
    return {
      id: twap.id,
      coin: twap.coin,
      is_buy: twap.isBuy,
      total_sz: this.sz(m, twap.total),
      released_sz: this.sz(m, twap.released),
      filled_sz: this.sz(m, filled),
      filled_usd: savings.filled_usd,
      avg_px: avg,
      progress: twap.total > 0 ? Math.min(1, filled / twap.total) : 0,
      phase,
      pause_reason: twap.pause,
      outcome: twap.outcome,
      reason: twap.reason,
      mode: twap.mode,
      randomize: twap.randomize,
      slices: twap.slices,
      slices_released: twap.slicesReleased,
      slice_interval_ms: Math.round(twap.intervalMs),
      next_slice_in_ms:
        twap.outcome || this.twapReleased(twap, m)
          ? null
          : Math.max(0, Math.round(twap.nextAt - twap.elapsed)),
      duration_ms: twap.durationMs,
      elapsed_ms: Math.min(twap.elapsed, twap.durationMs),
      max_spread_bps: twap.maxSpreadBps,
      savings,
      adaptive: twap.adaptive ? { ...twap.adaptive } : null,
      adaptive_last: twap.adaptiveLast ? { ...twap.adaptiveLast } : null,
      router: {
        id: twap.id,
        is_buy: twap.isBuy,
        coins: twap.legs.map((leg) => leg.coin),
        split: twap.legs.length > 1,
        total_sz: this.sz(m, twap.released),
        filled_sz: this.sz(m, filled),
        filled_usd: savings.filled_usd,
        avg_px: avg,
        progress: twap.released > 0 ? Math.min(1, filled / twap.released) : 0,
        phase,
        outcome: twap.outcome,
        reason: twap.reason,
        price_limit:
          twap.priceGuard !== null ? this.px(m, twap.priceGuard) : null,
        legs: twap.legs.map((leg) => {
          const lm = this.byCoin.get(leg.coin)!;
          return {
            id: leg.id,
            coin: leg.coin,
            share_sz: this.sz(lm, leg.released),
            filled_sz: this.sz(lm, leg.chase.filled + leg.takerSz),
            taker_sz: this.sz(lm, leg.takerSz),
            state: twap.outcome ? "closed" : (leg.hold ?? "working"),
            message: "",
            chase: this.chaseJson(leg.chase),
          };
        }),
        stats: {
          reallocations: twap.reallocations,
          catch_ups: twap.catchUps,
          iocs_sent: twap.iocs,
          fills:
            twap.legs.reduce((sum, leg) => sum + leg.chase.stats.fills, 0) +
            twap.iocs,
        },
        started_ms: twap.started,
        finished_ms: twap.finished,
        events: twap.routerEvents,
      },
      started_ms: twap.started,
      finished_ms: twap.finished,
      events: twap.events,
    };
  }

  // Smart Maker split across deployers

  /** The Smart Maker's "Split across valid deployers": a Smart Maker on each of up to three listings of one contract, one size and one budget. */
  private startRouter(body: Json): RouterE {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    if (body.reduce_only === true)
      refuse(
        "a split order opens a position on several deployers; a reduce-only order works one market",
      );
    if (Number(body.slice_usd) > 0)
      refuse("iceberg slices and split routing cannot be combined");
    const total = this.orderSize(m, body.usd, body.size);
    const route = this.splitRoute(m, isBuy, total * this.bookMid(m));
    this.tilt.gate(m.coin, isBuy, total, total * this.bookMid(m));
    // a share per venue on its own lot grid; what the others do not take is the first venue's
    const rest = route
      .slice(1)
      .map((venue) => this.lots(venue.m, total * venue.weight));
    const shares = [
      this.lots(m, total - rest.reduce((sum, share) => sum + share, 0)),
      ...rest,
    ];
    const stop = this.stopCfg(body.exchange_stop, {
      isLong: isBuy,
      price: this.bookMid(m),
    });
    const options = {
      hidden: true,
      offset: Math.max(
        -1,
        Math.min(20, Math.round(Number(body.offset_ticks) || 0)),
      ),
      maxChaseBps:
        Number(body.max_chase_bps) > 0 ? Number(body.max_chase_bps) : 50,
      zero: Boolean(body.zero_overfill),
      shieldOn: body.shield_enabled !== false,
      stop,
    };
    const router: RouterE = {
      id: 0,
      isBuy,
      total,
      legs: [],
      outcome: null,
      reason: "",
      started: this.now,
      finished: null,
      events: [],
    };
    route.forEach((venue, i) => {
      const chase = this.newChase(venue.m, isBuy, shares[i], "", {
        ...options,
        onFill: (qty, px) =>
          this.event(
            router.events,
            "fill",
            `${venue.m.name}: ${this.sz(venue.m, qty)} @ ${this.px(venue.m, px)}`,
          ),
        onDone: () => this.settleRouter(router),
      });
      router.legs.push({
        id: chase.id,
        coin: venue.m.coin,
        share: shares[i],
        chase,
      });
    });
    router.id = router.legs[0].id;
    this.routers.unshift(router);
    this.event(
      router.events,
      "start",
      `start ${this.side(isBuy)} ${this.sz(m, total)} across ${route.map((venue) => venue.m.name).join(" + ")}`,
    );
    return router;
  }

  /** A venue's Smart Maker is over: the router is over when every venue is. */
  private settleRouter(router: RouterE) {
    if (router.outcome || router.legs.some((leg) => !leg.chase.outcome)) return;
    const failed = router.legs.find((leg) => leg.chase.outcome === "failed");
    const stopped = router.legs.find((leg) => leg.chase.outcome === "canceled");
    router.outcome = failed ? "failed" : stopped ? "canceled" : "done";
    router.reason = failed?.chase.reason ?? stopped?.chase.reason ?? "filled";
    router.finished = this.now;
    this.event(
      router.events,
      router.outcome === "done" ? "done" : "cancel",
      router.reason,
    );
  }

  /** The user's cancel, CANCEL ALL or CANCEL MARKET: every venue's order is pulled. */
  private finishRouter(router: RouterE, reason: string) {
    if (router.outcome) return;
    router.outcome = "canceled";
    router.reason = reason;
    router.finished = this.now;
    this.event(router.events, "cancel", reason);
    for (const leg of router.legs)
      this.finishChase(leg.chase, "canceled", reason);
  }

  private routerJson(router: RouterE): Json {
    const m = this.byCoin.get(router.legs[0].coin)!;
    const filled = router.legs.reduce((sum, leg) => sum + leg.chase.filled, 0);
    const filledUsd = router.legs.reduce(
      (sum, leg) => sum + leg.chase.filledUsd,
      0,
    );
    return {
      id: router.id,
      is_buy: router.isBuy,
      coins: router.legs.map((leg) => leg.coin),
      split: true,
      total_sz: this.sz(m, router.total),
      filled_sz: this.sz(m, filled),
      filled_usd: filledUsd,
      avg_px: filled > 0 ? filledUsd / filled : null,
      progress: router.total > 0 ? Math.min(1, filled / router.total) : 0,
      phase: router.outcome ?? "working",
      outcome: router.outcome,
      reason: router.reason,
      price_limit: null,
      legs: router.legs.map((leg) => {
        const lm = this.byCoin.get(leg.coin)!;
        return {
          id: leg.id,
          coin: leg.coin,
          share_sz: this.sz(lm, leg.share),
          filled_sz: this.sz(lm, leg.chase.filled),
          taker_sz: this.sz(lm, 0),
          state: leg.chase.outcome ? "closed" : "working",
          message: "",
          chase: this.chaseJson(leg.chase),
        };
      }),
      stats: {
        reallocations: 0,
        catch_ups: 0,
        iocs_sent: 0,
        fills: router.legs.reduce((sum, leg) => sum + leg.chase.stats.fills, 0),
      },
      started_ms: router.started,
      finished_ms: router.finished,
      events: router.events,
    };
  }

  // Pairs and Cash & Carry

  private startPair(body: Json): PairE {
    const carry = body.kind === "carry";
    const a = this.market(body.leg_a);
    const b = this.market(body.leg_b);
    if (carry) {
      if (!a.spot) refuse(`a carry buys a spot market: ${a.name} is a perp`);
      if (b.spot)
        refuse(
          `a carry hedges with a perp short: leg B must be a perp, ${b.name} is a spot market`,
        );
      if (a.carryPerp !== b.coin)
        refuse(`${a.name} is hedged with ${a.carryPerp}, not with ${b.name}`);
    } else {
      if (a.spot || b.spot)
        refuse(
          "a spread pairs two perps: for a spot leg against its perp, start a Cash & Carry",
        );
      if (a.coin === b.coin) refuse("the two legs must be different markets");
    }
    const usd = Number(body.usd_per_leg);
    if (!(usd >= MIN_ORDER_USD)) refuse("min $10 per leg (Hyperliquid)");
    if (usd > MAX_ORDER_USD)
      refuse(
        `the sandbox caps one leg at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
      );
    // both legs are new exposure, whichever way each one faces
    this.tilt.gate(a.coin, body.long_spread !== false, null, usd);
    // the funds, as the preview says: the spot leg from the spot USDC, the perp's margin from the perps balance
    if (carry) {
      const reason = this.carryPlan(a.coin, b.coin, usd).reason;
      if (reason) refuse(reason);
    }
    const long = carry ? true : body.long_spread !== false;
    const entryName = body.entry == null ? "passive" : String(body.entry);
    if (entryName !== "passive" && entryName !== "synchronized")
      refuse(`unknown entry '${entryName}' (passive or synchronized)`);
    if (carry && entryName === "synchronized")
      refuse(
        "a carry is entered passively: the spot is bought as a maker and its perp hedged on the fills",
      );
    const hedgeName = body.hedge == null ? "beta" : String(body.hedge);
    if (hedgeName !== "beta" && hedgeName !== "dollar_neutral")
      refuse(`unknown hedge '${hedgeName}' (beta or dollar_neutral)`);
    // dollar-neutral sizes leg B at the notional of leg A: the beta given is ignored and reads 1
    const beta =
      carry || hedgeName === "dollar_neutral"
        ? 1
        : Number(body.beta) > 0
          ? Number(body.beta)
          : 1;
    const totalA = this.lots(a, usd / this.bookMid(a));
    const totalB = carry
      ? this.lots(b, totalA)
      : this.lots(b, (usd * beta) / this.bookMid(b));
    if (
      !(totalA * a.mid >= MIN_ORDER_USD) ||
      !(totalB * b.mid >= MIN_ORDER_USD)
    )
      refuse("min $10 per leg (Hyperliquid)");
    const guard =
      body.funding_guard && typeof body.funding_guard === "object"
        ? (body.funding_guard as {
            min_net_apr_pct: number;
            sustain_ms: number;
          })
        : null;
    const sliceUsd = Number(body.slice_usd);
    const closeMode = body.close_mode === "maker" ? "maker" : "taker";
    const id = this.nextId++;
    const chase = this.newChase(a, long, totalA, `pair#${id}`, {
      id,
      hidden: true,
      shieldOn: body.shield_enabled !== false,
      sliceSz:
        sliceUsd >= MIN_ORDER_USD
          ? Math.max(a.lot, this.lots(a, sliceUsd / a.mid))
          : null,
    });
    const pair: PairE = {
      id: chase.id,
      kind: carry ? "carry" : "spread",
      cfg: {
        kind: carry ? "carry" : "spread",
        leg_a: a.coin,
        leg_b: b.coin,
        long_spread: long,
        usd_per_leg: usd,
        beta,
        tp_pct: carry
          ? null
          : Number(body.tp_pct) > 0
            ? Number(body.tp_pct)
            : null,
        sl_pct: carry
          ? null
          : Number(body.sl_pct) > 0
            ? Number(body.sl_pct)
            : null,
        hedge_slippage_bps:
          Number(body.hedge_slippage_bps) > 0
            ? Number(body.hedge_slippage_bps)
            : 10,
        fee_a: {
          tier: a.growth ? "growth" : "standard",
          tenths_bps: 0,
          charged: false,
        },
        fee_b: {
          tier: b.growth ? "growth" : "standard",
          tenths_bps: 0,
          charged: false,
        },
        close_mode: closeMode,
        maker_close_timeout_ms: 20_000,
        shield_enabled: body.shield_enabled !== false,
        funding_guard: guard,
        entry: entryName,
        slice_usd: sliceUsd >= MIN_ORDER_USD ? sliceUsd : null,
        max_chase_bps: 50,
        offset_ticks: 0,
        reprice_mode: "modify",
        trigger_confirm_ms: 750,
      },
      long,
      usd,
      beta,
      slippageBps:
        Number(body.hedge_slippage_bps) > 0
          ? Number(body.hedge_slippage_bps)
          : 10,
      tpPct: carry
        ? null
        : Number(body.tp_pct) > 0
          ? Number(body.tp_pct)
          : null,
      slPct: carry
        ? null
        : Number(body.sl_pct) > 0
          ? Number(body.sl_pct)
          : null,
      closeMode,
      state: "opening",
      reason: "",
      a: { coin: a.coin, pos: 0, target: totalA, cost: 0, fees: 0 },
      b: { coin: b.coin, pos: 0, target: totalB, cost: 0, fees: 0 },
      hedged: 0,
      hedges: 0,
      lastHedgeMs: null,
      maxHedgeMs: null,
      lastHedgeTiming: NO_TIMING,
      chase,
      closeChase: null,
      closeDeadline: null,
      series: [],
      spread0: null,
      started: this.now,
      finished: null,
      events: [],
      guard,
    };
    chase.onFill = () => this.pairEntryFill(pair);
    chase.onDone = () => this.pairEntryDone(pair);
    this.pairs.unshift(pair);
    const text = carry
      ? `open carry: buy ${this.sz(a, totalA)} ${a.name} on spot, short ${this.sz(b, totalB)} ${b.name}`
      : `open ${long ? "long" : "short"} spread: ${this.sz(a, totalA)} ${a.name} vs ${this.sz(b, totalB)} ${b.name}`;
    this.event(pair.events, "start", text);
    if (entryName === "synchronized")
      this.synchronizedEntry(pair, a, b, totalA, totalB);
    return pair;
  }

  /**
   * Both legs at once as IOC orders within the hedge slippage: leg A for its size, leg B for its
   * whole hedge. The simulated exchange fills an IOC at the touch in full, so the pair is open at
   * the end of the step.
   */
  private synchronizedEntry(
    pair: PairE,
    a: Mkt,
    b: Mkt,
    totalA: number,
    totalB: number,
  ) {
    const timing = this.net(true);
    this.event(
      pair.events,
      "entry",
      `synchronized entry: IOC ${this.side(pair.long)} ${this.sz(a, totalA)} ${a.name} and IOC ${this.side(!pair.long)} ${this.sz(b, totalB)} ${b.name} sent in the same step, within ${pair.slippageBps} bps of the best`,
      timing,
    );
    const fill = this.take(
      a,
      pair.long,
      totalA,
      `pair#${pair.id}`,
      "synchronized entry",
    );
    this.legFill(pair.a, fill, a);
    pair.held ??= this.now;
    pair.chase.filled = totalA;
    pair.chase.filledUsd = fill.usd;
    pair.chase.stats.fills = 1;
    // leg A's whole size is in: its entry is done, and the hedge of leg B goes out as the last step of it
    this.finishChase(pair.chase, "done", "filled");
  }

  private legFill(leg: LegE, fill: FillRec, m: Mkt) {
    // a spot buy keeps the quantity less the fee taken in the token
    const got =
      m.spot && fill.isBuy
        ? fill.sz *
          (1 - bps(fill.liquidity === "maker" ? m.makerBps : m.takerBps))
        : fill.isBuy
          ? fill.sz
          : -fill.sz;
    if (Math.abs(leg.pos + got) > Math.abs(leg.pos))
      leg.opened = (leg.opened ?? 0) + fill.usd;
    leg.pos = Number((leg.pos + got).toFixed(m.spot ? 8 : m.szDecimals));
    leg.cost += got * fill.px;
    leg.fees += fill.fee;
    leg.builder = (leg.builder ?? 0) + fill.builder;
  }

  private pairEntryFill(pair: PairE) {
    pair.held ??= this.now;
    const a = this.byCoin.get(pair.a.coin)!;
    this.legFill(pair.a, this.fills[this.fills.length - 1], a);
    this.pairHedge(pair, false);
  }

  /** Leg B follows what leg A filled; a remainder under the venue's minimum waits for the next fill. */
  private pairHedge(pair: PairE, final: boolean) {
    const b = this.byCoin.get(pair.b.coin)!;
    const share = Math.min(1, pair.chase.filled / pair.a.target);
    const due = this.lots(b, pair.b.target * share + 1e-9) - pair.hedged;
    const qty = Number(due.toFixed(b.szDecimals));
    if (qty < b.lot / 2 || (!final && qty * b.mid < MIN_ORDER_USD)) return;
    const sell = pair.long;
    const timing = this.net(true);
    const px = sell ? b.bid : b.ask;
    this.log(
      `pair#${pair.id}`,
      "ioc",
      b.coin,
      `${this.side(!sell)} ${this.sz(b, qty)} @ ${this.px(b, this.snap(b, px * (1 + (sell ? -1 : 1) * bps(pair.slippageBps))))} Ioc hedge`,
      "filled",
      timing,
    );
    const fill = this.fill(b, !sell, qty, px, "taker", `engine#${pair.id}`);
    this.legFill(pair.b, fill, b);
    pair.hedged = Number((pair.hedged + qty).toFixed(b.szDecimals));
    pair.hedges += 1;
    pair.lastHedgeMs = 1 + Math.floor(this.ernd() * 3);
    pair.maxHedgeMs = Math.max(pair.maxHedgeMs ?? 0, pair.lastHedgeMs);
    pair.lastHedgeTiming = timing;
    this.event(
      pair.events,
      "hedge",
      `hedge ${sell ? "sell" : "buy"} ${this.sz(b, qty)} ${b.name} @ ${this.px(b, px)}`,
      timing,
    );
  }

  private pairEntryDone(pair: PairE) {
    if (pair.state !== "opening") return;
    this.pairHedge(pair, true);
    if (pair.chase.filled <= 0) {
      this.finishPair(
        pair,
        "closed",
        pair.chase.reason === "filled"
          ? "closed"
          : "canceled before the first fill",
      );
      return;
    }
    pair.state = "open";
    this.event(
      pair.events,
      "open",
      pair.chase.outcome === "done"
        ? "both legs in place"
        : "entry stopped: the filled part is hedged and stays open",
    );
  }

  private pairMid(coin: string): number {
    return this.bookMid(this.byCoin.get(coin)!);
  }

  private legPnl(leg: LegE): number {
    return leg.pos * this.pairMid(leg.coin) - leg.cost - leg.fees;
  }

  /** At each funding period every open perp position is paid, and its pairs get their part. */
  private stepFunding() {
    const period = Math.floor(this.now / FUNDING_PERIOD_MS);
    if (this.fundingPeriod === null || period <= this.fundingPeriod) {
      this.fundingPeriod ??= period;
      return;
    }
    this.fundingPeriod = period;
    const t = period * FUNDING_PERIOD_MS;
    for (const [coin, pos] of this.positions) {
      const m = this.byCoin.get(coin)!;
      const legs = this.pairs.flatMap((pair) =>
        [pair.a, pair.b]
          .filter((leg) => leg.coin === coin)
          .map((leg) => ({ pair: pair.id, szi: leg.pos })),
      );
      const payment = settlePayment(
        t,
        coin,
        m.name,
        pos.szi,
        m.oracle,
        m.funding,
        legs,
      );
      if (!payment) continue;
      pos.realized += payment.usdc;
      for (const share of payment.shares) {
        const pair = this.pairs.find((p) => p.id === share.pair)!;
        const leg = pair.a.coin === coin ? pair.a : pair.b;
        leg.funding = (leg.funding ?? 0) + share.usdc;
        // the two legs of a spread paid in one period are one payment of the pair's
        if (pair.lastFunding !== t) pair.payments = (pair.payments ?? 0) + 1;
        pair.lastFunding = t;
      }
      const owners = payment.shares
        .map(
          (share) =>
            ` - ${share.owner} ${share.usdc < 0 ? "-" : "+"}$${Math.abs(share.usdc).toFixed(4)}`,
        )
        .join("");
      this.log(
        "funding",
        "funding",
        coin,
        `funding ${payment.usdc < 0 ? "-" : "+"}$${Math.abs(payment.usdc).toFixed(4)} on ${this.sz(m, pos.szi)} at ${(m.funding * 100).toFixed(4)}%/h${owners}`,
        "booked",
      );
      this.fundings.push(payment);
      if (this.fundings.length > 600) this.fundings.shift();
    }
  }

  private stepPair(pair: PairE) {
    if (pair.finished !== null) return;
    if (this.tickNo % 8 === 0) {
      const ratio = this.pairMid(pair.a.coin) / this.pairMid(pair.b.coin);
      if (pair.spread0 === null) pair.spread0 = ratio;
      const pnl =
        pair.a.pos !== 0 || pair.b.pos !== 0
          ? ((this.legPnl(pair.a) + this.legPnl(pair.b)) / pair.usd) * 100
          : null;
      pair.series.push({
        t_ms: this.now,
        spread_pct: Number(((ratio / pair.spread0 - 1) * 100).toFixed(5)),
        pnl_pct: pnl,
      });
      if (pair.series.length > 900) pair.series.shift();
    }
    if (pair.state === "open") {
      const pnlPct =
        ((this.legPnl(pair.a) + this.legPnl(pair.b)) / pair.usd) * 100;
      if (pair.tpPct !== null && pnlPct >= pair.tpPct)
        this.closePair(pair, "taker", `take-profit: +${pnlPct.toFixed(2)}%`);
      else if (pair.slPct !== null && pnlPct <= -pair.slPct)
        this.closePair(pair, "taker", `stop-loss: ${pnlPct.toFixed(2)}%`);
    } else if (
      pair.state === "closing" &&
      pair.closeDeadline !== null &&
      this.now >= pair.closeDeadline
    ) {
      this.event(
        pair.events,
        "close",
        "maker close not done after 20 s - finishing as taker",
      );
      if (pair.closeChase)
        this.finishChase(
          pair.closeChase,
          "canceled",
          "taken over by a taker close",
        );
      this.pairCloseNow(pair, true);
    }
  }

  private closePair(
    pair: PairE,
    mode: "taker" | "maker",
    reason: string,
    sellSpot = true,
  ) {
    if (pair.finished !== null || pair.state === "closing") return;
    if (pair.state === "opening") {
      pair.chase.onDone = null;
      this.finishChase(pair.chase, "canceled", "close requested");
      this.pairHedge(pair, true);
    }
    pair.reason = reason;
    this.event(pair.events, "close", `close requested: ${reason}`);
    if (pair.a.pos === 0 && pair.b.pos === 0)
      return this.finishPair(pair, "closed", "canceled before the first fill");
    pair.state = "closing";
    const a = this.byCoin.get(pair.a.coin)!;
    const size = this.lots(a, Math.abs(pair.a.pos));
    if (mode === "maker" && sellSpot && size * a.mid >= MIN_ORDER_USD) {
      pair.closeDeadline = this.now + 20_000;
      const chase = this.newChase(a, pair.a.pos < 0, size, `pair#${pair.id}`, {
        id: pair.id,
        hidden: true,
      });
      chase.onFill = () => {
        this.legFill(pair.a, this.fills[this.fills.length - 1], a);
        this.pairCloseHedge(pair);
      };
      chase.onDone = () => {
        if (chase.outcome === "done") this.pairCloseNow(pair, true);
      };
      pair.closeChase = chase;
      return;
    }
    this.pairCloseNow(pair, sellSpot);
  }

  private pairCloseHedge(pair: PairE) {
    const b = this.byCoin.get(pair.b.coin)!;
    const a = this.byCoin.get(pair.a.coin)!;
    const leftShare =
      Math.abs(pair.a.pos) < a.lot ? 0 : Math.abs(pair.a.pos) / pair.a.target;
    const keep = this.lots(b, pair.hedged * Math.min(1, leftShare));
    const qty = Number((Math.abs(pair.b.pos) - keep).toFixed(b.szDecimals));
    if (qty * b.mid < MIN_ORDER_USD) return;
    const fill = this.take(b, pair.b.pos < 0, qty, `pair#${pair.id}`, "close");
    this.legFill(pair.b, fill, b);
  }

  /** Both legs out with orders that take; a carry can keep its spot. */
  private pairCloseNow(pair: PairE, sellSpot: boolean) {
    for (const leg of [pair.a, pair.b]) {
      const m = this.byCoin.get(leg.coin)!;
      if (m.spot && !sellSpot) continue;
      const held = m.spot
        ? Math.min(Math.abs(leg.pos), this.holdings.get(m.base!) ?? 0)
        : Math.abs(leg.pos);
      const qty = this.lots(m, held + 1e-9);
      if (qty >= m.lot / 2) {
        const fill = this.take(m, leg.pos < 0, qty, `pair#${pair.id}`, "close");
        this.legFill(leg, fill, m);
        this.event(
          pair.events,
          "close",
          `closed ${this.sz(m, qty)} ${m.name} @ ${this.px(m, fill.px)}`,
          { decide_us: null, sign_us: this.signUs(), ack_ms: this.ackMs() },
        );
      }
      if (m.spot) {
        // what the leg has left is smaller than one lot: the exchange drops such dust from the wallet; spot that is no part of the leg stays
        const legDust = held - (qty >= m.lot / 2 ? qty : 0);
        const left = (this.holdings.get(m.base!) ?? 0) - Math.max(0, legDust);
        if (left < m.lot) this.holdings.delete(m.base!);
        else this.holdings.set(m.base!, left);
        leg.pos = 0;
      }
    }
    const kept = !sellSpot && pair.kind === "carry";
    this.finishPair(
      pair,
      "closed",
      kept
        ? `${pair.reason} - perp leg closed, spot kept`
        : pair.reason || "closed",
    );
  }

  private finishPair(pair: PairE, state: "closed" | "failed", reason: string) {
    pair.state = state;
    pair.reason = reason;
    pair.finished = this.now;
    pair.closeDeadline = null;
    this.event(pair.events, "closed", reason);
  }

  private pairJson(pair: PairE): Json {
    const leg = (side: LegE): Json => {
      const m = this.byCoin.get(side.coin)!;
      return {
        coin: side.coin,
        position: wire(side.pos, m.spot ? 5 : m.szDecimals),
        target_sz: this.sz(m, side.target),
        entry_px: side.pos !== 0 ? side.cost / side.pos : null,
        mid: this.bookMid(m),
        pnl_usd: this.legPnl(side),
        fees_usd: side.fees,
        builder_fees_usd: side.builder ?? 0,
        funding_usd: side.funding ?? 0,
        opened_usd: side.opened ?? 0,
      };
    };
    const pnl = this.legPnl(pair.a) + this.legPnl(pair.b);
    const perp = this.byCoin.get(pair.b.coin)!;
    const funding =
      perp.funding * 24 * 365 * 100 * (pair.long ? 1 : -1) -
      (pair.kind === "carry"
        ? 0
        : this.byCoin.get(pair.a.coin)!.funding *
          24 *
          365 *
          100 *
          (pair.long ? 1 : -1));
    const midA = this.pairMid(pair.a.coin);
    const midB = this.pairMid(pair.b.coin);
    // the z-score only with statistics built with the hedge the pair trades
    const kept =
      pair.kind === "spread"
        ? this.pairStatsKept.get(`${pair.a.coin}|${pair.b.coin}`)
        : undefined;
    const matching =
      kept && Math.abs(kept.stats.hedge - pair.beta) < 1e-9 ? kept : undefined;
    const combined =
      pair.kind === "carry"
        ? netFundingApr(true, 1, 0, perp.funding)
        : netFundingApr(
            pair.long,
            pair.beta,
            this.byCoin.get(pair.a.coin)!.funding,
            perp.funding,
          );
    return {
      id: pair.id,
      config: pair.cfg,
      state: pair.state,
      reason: pair.reason,
      leg_a: leg(pair.a),
      leg_b: leg(pair.b),
      pnl_usd: pnl,
      pnl_pct: (pnl / pair.usd) * 100,
      funding_usd: (pair.a.funding ?? 0) + (pair.b.funding ?? 0),
      funding_payments: pair.payments ?? 0,
      last_funding_ms: pair.lastFunding ?? null,
      held_since_ms: pair.held ?? null,
      unhedged_usd:
        pair.kind === "carry"
          ? pair.a.pos * this.pairMid(pair.a.coin) +
            pair.b.pos * this.pairMid(pair.b.coin)
          : pair.a.pos * this.pairMid(pair.a.coin) +
            (pair.b.pos * this.pairMid(pair.b.coin)) / pair.beta,
      hedges: pair.hedges,
      last_hedge_ms: pair.lastHedgeMs,
      max_hedge_ms: pair.maxHedgeMs,
      last_hedge_timing: pair.lastHedgeTiming,
      chase: this.chaseJson(pair.chase),
      close_chase: pair.closeChase ? this.chaseJson(pair.closeChase) : null,
      close_mode: pair.closeMode,
      series: pair.series,
      started_ms: pair.started,
      finished_ms: pair.finished,
      events: pair.events,
      funding_guard: pair.guard
        ? {
            config: pair.guard,
            net_apr_pct: funding,
            below_since_ms: null,
            tripped: false,
          }
        : null,
      ratio: midB > 0 ? midA / midB : null,
      z_score: matching ? zAt(matching.stats, midA, midB) : null,
      z_stats: matching
        ? {
            interval: matching.interval,
            bars: matching.bars,
            at_ms: matching.at,
            mean_ratio: matching.stats.ratio_mean,
            half_life_bars: matching.stats.half_life_bars,
            correlation: matching.stats.correlation,
          }
        : null,
      net_funding_apr_pct: combined,
      net_pnl_usd: pnl + (pair.a.funding ?? 0) + (pair.b.funding ?? 0),
    };
  }

  /** `/api/order/plan`: the order form's preview on the simulated market. */
  private orderPlanOf(body: Json): unknown {
    const m = this.market(body.coin);
    const leverage = (this.leverageOf(m) as { value: number }).value;
    return orderPlan(
      {
        coin: m.coin,
        name: m.name,
        spot: m.spot,
        bid: m.bid,
        ask: m.ask,
        mid: this.bookMid(m),
        szDecimals: m.szDecimals,
        maxLeverage: m.maxLeverage,
        leverage,
        makerFee: bps(m.makerBps),
        takerFee: bps(m.takerBps),
        builderFee: bps(m.builderBps),
      },
      {
        equityUsd: this.paperAccount().value,
        availableUsd: this.paperAccount().free,
      },
      body,
      refuse,
    );
  }

  /** `/api/pairs/stats`: the statistics of two perps' candle closes, from the sandbox's own candles. */
  private pairStatsOf(body: Json): unknown {
    const a = this.market(body.leg_a);
    const b = this.market(body.leg_b);
    if (a.coin === b.coin) refuse("the two legs must be different markets");
    const interval = (
      body.interval == null ? "1h" : String(body.interval)
    ) as CandleInterval;
    if (interval !== "15m" && interval !== "1h")
      refuse("pair statistics use 15m or 1h candles");
    const bars = Math.max(
      MIN_POINTS,
      Math.min(CANDLES, Math.round(Number(body.bars ?? 168)) || 168),
    );
    const hedgeMode =
      body.hedge === "dollar_neutral" ? "dollar_neutral" : "beta";
    let hedge: number | null = null;
    if (hedgeMode === "dollar_neutral") hedge = 1;
    else if (body.beta != null) {
      if (!(Number.isFinite(Number(body.beta)) && Number(body.beta) > 0))
        refuse("beta must be a positive number");
      hedge = Number(body.beta);
    }
    for (const leg of [a, b])
      if (leg.spot)
        refuse(`${leg.name} is a spot pair: pair statistics are for two perps`);
    const closes = (m: Mkt) =>
      this.candlesOf(m.coin, interval)
        .slice(-bars)
        .map((candle) => ({ t: candle.t, c: candle.c }));
    let stats: PairStatsResult;
    try {
      stats = computePairStats(closes(a), closes(b), hedge);
    } catch (error) {
      return refuse((error as Error).message);
    }
    this.pairStatsKept.set(`${a.coin}|${b.coin}`, {
      stats,
      interval,
      bars,
      at: this.now,
    });
    const midA = this.bookMid(a);
    const midB = this.bookMid(b);
    const leg = (m: Mkt, mid: number) => ({
      coin: m.coin,
      name: m.name,
      mid,
      funding_hourly: m.funding,
      spot: false,
    });
    return {
      ...stats,
      interval,
      bars_asked: bars,
      z_now: zAt(stats, midA, midB),
      hedge_mode: hedgeMode,
      net_funding_apr_pct: {
        long_spread: netFundingApr(true, stats.hedge, a.funding, b.funding),
        short_spread: netFundingApr(false, stats.hedge, a.funding, b.funding),
      },
      legs: { leg_a: leg(a, midA), leg_b: leg(b, midB) },
    };
  }

  private stepPairPulse() {
    const watch = this.pairWatch;
    if (!watch) return;
    const p = this.pairPoint(
      watch,
      this.now,
      this.pairMid(watch.a),
      this.pairMid(watch.b),
    );
    watch.points.push(p);
    if (watch.points.length > HIST_KEEP) watch.points.shift();
    this.send({ t: "pair_pulse", leg_a: watch.a, leg_b: watch.b, p });
  }

  private pairPoint(
    watch: {
      a: string;
      b: string;
      long: boolean;
      beta: number;
      points: Json[];
    },
    t: number,
    midA: number,
    midB: number,
  ): Json {
    const b = this.byCoin.get(watch.b)!;
    const a = this.byCoin.get(watch.a)!;
    const spread = Math.log(midA / midB) * 10_000;
    const recent = watch.points.slice(-240).map((point) => point.raw as number);
    let z: number | null = null;
    if (recent.length >= 40) {
      const mean =
        recent.reduce((sum, value) => sum + value, 0) / recent.length;
      const sd = Math.sqrt(
        recent.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
          recent.length,
      );
      z = sd > 0 ? (spread - mean) / sd : 0;
    }
    const first =
      watch.points.length > 0 ? (watch.points[0].raw as number) : spread;
    const funding =
      (watch.long ? 1 : -1) *
      (b.funding * watch.beta - a.funding) *
      24 *
      365 *
      100;
    return {
      t,
      mid_a: midA,
      mid_b: midB,
      spread_bps: spread - first,
      z,
      funding_apr_pct: funding,
      raw: spread,
    };
  }

  // Scaled Ladder

  private ladderGrid(body: Json): {
    m: Mkt;
    isBuy: boolean;
    levels: { px: number; sz: number; usd: number; distBps: number }[];
    reference: number;
    risk: Json | null;
  } {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    const orders = body.orders == null ? 5 : Math.round(Number(body.orders));
    if (!(orders >= MIN_LADDER_ORDERS && orders <= MAX_LADDER_ORDERS))
      refuse(
        `number of orders must be between ${MIN_LADDER_ORDERS} and ${MAX_LADDER_ORDERS}`,
      );
    const reference = isBuy ? m.bid : m.ask;
    const dir = isBuy ? -1 : 1;
    const startPx =
      Number(body.start_px) > 0
        ? Number(body.start_px)
        : reference * (1 + dir * bps(Number(body.start_bps) || 0));
    const endPx =
      Number(body.end_px) > 0
        ? Number(body.end_px)
        : reference * (1 + dir * bps(Number(body.end_bps) || 0));
    // the nearest level of the grid must rest: a plain limit through the market is refused like a post-only one
    if (
      isBuy
        ? Math.max(startPx, endPx) >= m.ask
        : Math.min(startPx, endPx) <= m.bid
    ) {
      refuse(
        Boolean(body.limit)
          ? `a ${isBuy ? "buy" : "sell"} ladder rests ${isBuy ? "below" : "above"} the market: the first level would cross the best ${isBuy ? "ask" : "bid"}`
          : "the first level would cross the book: post-only orders must rest",
      );
    }
    if (Math.abs(startPx - endPx) / Math.max(startPx, endPx) < 1e-9)
      refuse("start and end are the same price - give the ladder a range");
    const skew = Math.min(20, Math.max(1, Number(body.skew) || 3));
    const weights: number[] = [];
    for (let i = 0; i < orders; i += 1) {
      const t = orders === 1 ? 0 : i / (orders - 1);
      weights.push(
        body.profile === "exponential"
          ? skew ** t
          : body.profile === "front_loaded"
            ? skew ** (1 - t)
            : body.profile === "linear"
              ? 1 + (skew - 1) * t
              : 1,
      );
    }
    const weightSum = weights.reduce((sum, w) => sum + w, 0);
    const riskUsd = Number(body.risk_usd);
    let totalUsd = Number(body.total_usd);
    let risk: Json | null = null;
    if (riskUsd > 0) {
      const stop = this.stopCfg(body.exchange_stop);
      const avg =
        weights.reduce(
          (sum, w, i) =>
            sum +
            w * (startPx + ((endPx - startPx) * i) / Math.max(1, orders - 1)),
          0,
        ) / weightSum;
      const stopPx =
        stop?.stop_px ??
        avg *
          (1 + dir * ((stop?.stop_pct ?? 2) / 100 + Math.abs(endPx / avg - 1)));
      const lossPerUsd =
        Math.abs(stopPx / avg - 1) + bps(m.makerBps + m.takerBps);
      totalUsd = Math.min(MAX_ORDER_USD, riskUsd / lossPerUsd);
      // never larger than the page's button said (core.rs, `ladder_plan`)
      if (body.max_total_usd != null) {
        const most = Number(body.max_total_usd);
        if (!(most > 0))
          refuse("max_total_usd must be above 0 (leave it out for none)");
        totalUsd = Math.min(totalUsd, most);
      }
      risk = {
        risk_usd: riskUsd,
        total_usd: totalUsd,
        target_usd: totalUsd,
        avg_entry_px: avg,
        stop_px: stopPx,
        loss_usd: totalUsd * lossPerUsd,
        fees_usd: totalUsd * bps(m.makerBps + m.takerBps),
      };
    }
    if (!(totalUsd > 0)) refuse("enter a total size");
    if (totalUsd > MAX_ORDER_USD)
      refuse(
        `the sandbox caps a ladder at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
      );
    const levels = weights.map((w, i) => {
      const px = this.snap(
        m,
        startPx + ((endPx - startPx) * i) / Math.max(1, orders - 1),
      );
      const sz = this.lots(m, (totalUsd * w) / weightSum / px);
      return {
        px,
        sz,
        usd: sz * px,
        distBps: Math.abs(px / reference - 1) * 10_000,
      };
    });
    // in the core's words (hl-engines/ladder.rs): which level, and what it would be worth
    const small = levels.findIndex((level) => level.usd < MIN_ORDER_USD);
    if (small >= 0)
      refuse(
        `level ${small + 1} would be $${levels[small].usd.toFixed(2)} - every order needs at least $10; raise the total or use fewer orders`,
      );
    return { m, isBuy, levels, reference, risk };
  }

  private startLadder(body: Json, from?: LadderE): LadderE {
    const grid = this.ladderGrid(body);
    const { m, isBuy } = grid;
    if (m.spot && !isBuy)
      refuse("the sandbox places sell ladders on perps only");
    this.tilt.gate(
      m.coin,
      isBuy,
      null,
      grid.levels.reduce((sum, level) => sum + level.usd, 0),
    );
    const ladder: LadderE = {
      id: this.nextId++,
      coin: m.coin,
      isBuy,
      profile: typeof body.profile === "string" ? body.profile : "flat",
      skew: Math.min(20, Math.max(1, Number(body.skew) || 3)),
      orders: grid.levels.length,
      limit: Boolean(body.limit),
      tpBps: Number(body.tp_bps) > 0 ? Number(body.tp_bps) : null,
      levels: [],
      tps: [],
      phase: "working",
      reason: "",
      totalUsd: grid.levels.reduce((sum, level) => sum + level.usd, 0),
      filledUsd: 0,
      filledSz: 0,
      realized: 0,
      fees: 0,
      started: this.now,
      finished: null,
      events: [],
      stop: this.stopCfg(body.exchange_stop, {
        isLong: isBuy,
        price: this.bookMid(m),
      }),
      origin: from?.origin ?? 0,
      movedFrom: from?.id ?? null,
      movedTo: null,
      movePending: false,
    };
    if (ladder.origin === 0) ladder.origin = ladder.id;
    const owner = `ladder#${ladder.id}`;
    grid.levels.forEach((level, index) => {
      const entry: LadderLevelE = {
        ...level,
        filled: 0,
        state: "resting",
        rest: null,
      };
      entry.rest = this.place(
        m,
        isBuy,
        level.px,
        level.sz,
        owner,
        false,
        (qty, px) => this.ladderFill(ladder, index, qty, px),
      );
      ladder.levels.push(entry);
    });
    const timing = this.net();
    const first = grid.levels[0];
    const last = grid.levels[grid.levels.length - 1];
    const profile =
      ladder.profile === "flat"
        ? "Flat"
        : ladder.profile === "linear"
          ? "Linear"
          : ladder.profile === "exponential"
            ? "Exponential"
            : "Front-loaded";
    this.event(
      ladder.events,
      "start",
      `${this.side(isBuy)} ladder: ${grid.levels.length} ${ladder.limit ? "limit" : "post-only"} orders ${this.px(m, first.px)} -> ${this.px(m, last.px)}, ${profile}, $${Math.round(ladder.totalUsd)}${ladder.tpBps ? `, auto-TP +${ladder.tpBps} bps` : ""}`,
    );
    this.event(
      ladder.events,
      "place",
      `batch placed: ${grid.levels.length} orders resting (one request)`,
      timing,
    );
    this.log(
      owner,
      "batch",
      m.coin,
      `${grid.levels.length} x ${this.side(isBuy)} ${ladder.limit ? "Gtc" : "Alo"} ${this.px(m, first.px)} -> ${this.px(m, last.px)}`,
      `${grid.levels.length} resting`,
      timing,
    );
    this.ladders.unshift(ladder);
    return ladder;
  }

  private ladderFill(ladder: LadderE, index: number, qty: number, px: number) {
    const m = this.byCoin.get(ladder.coin)!;
    const level = ladder.levels[index];
    const fill = this.fill(
      m,
      ladder.isBuy,
      qty,
      px,
      "maker",
      `engine#${ladder.id}`,
    );
    level.filled = Number((level.filled + qty).toFixed(m.szDecimals));
    ladder.filledSz = Number((ladder.filledSz + qty).toFixed(m.szDecimals));
    ladder.filledUsd += fill.usd;
    ladder.fees += fill.fee;
    this.event(
      ladder.events,
      "fill",
      `level ${index + 1} filled ${this.sz(m, qty)} @ ${this.px(m, px)}`,
    );
    if (level.rest && !this.rests.has(level.rest.oid)) {
      level.state = "filled";
      level.rest = null;
      if (ladder.tpBps && !m.spot) {
        const tpPx = this.snap(
          m,
          px * (1 + (ladder.isBuy ? 1 : -1) * bps(ladder.tpBps)),
        );
        const tp: LadderTpE = {
          level: index + 1,
          px: tpPx,
          sz: level.filled,
          filled: 0,
          state: "resting",
          rest: null,
        };
        tp.rest = this.place(
          m,
          !ladder.isBuy,
          tpPx,
          level.filled,
          `ladder#${ladder.id}`,
          true,
          (tpQty, at) => {
            const out = this.fill(
              m,
              !ladder.isBuy,
              tpQty,
              at,
              "maker",
              `engine#${ladder.id}`,
            );
            tp.filled = Number((tp.filled + tpQty).toFixed(m.szDecimals));
            ladder.realized += out.realized;
            ladder.fees += out.fee;
            if (tp.rest && !this.rests.has(tp.rest.oid)) {
              tp.state = "filled";
              tp.rest = null;
            }
            this.event(
              ladder.events,
              "fill",
              `take-profit of level ${tp.level} filled ${this.sz(m, tpQty)} @ ${this.px(m, at)}`,
            );
          },
        );
        ladder.tps.push(tp);
        const timing = this.net(true);
        this.log(
          `ladder#${ladder.id}`,
          "place",
          m.coin,
          `${this.side(!ladder.isBuy)} ${this.sz(m, tp.sz)} @ ${this.px(m, tpPx)} Alo reduce-only`,
          `resting oid ${tp.rest.oid}`,
          timing,
        );
        this.event(
          ladder.events,
          "place",
          `take-profit for level ${tp.level}: ${this.sz(m, tp.sz)} @ ${this.px(m, tpPx)}`,
          timing,
        );
      }
      if (ladder.stop && !m.spot)
        this.armStop(ladder.id, m, ladder.stop, false, level.filled);
    }
  }

  private stepLadder(ladder: LadderE) {
    if (ladder.finished !== null) return;
    const entries = ladder.levels.some((level) => level.state === "resting");
    const tps = ladder.tps.some((tp) => tp.state === "resting");
    if (entries) return;
    if (tps) {
      if (ladder.phase === "working") ladder.phase = "take-profit";
      return;
    }
    ladder.phase = ladder.phase === "pulled" ? "pulled" : "done";
    ladder.finished = this.now;
    ladder.reason =
      ladder.phase === "pulled"
        ? ladder.reason
        : "every level and take-profit is done";
    this.event(ladder.events, "done", ladder.reason);
  }

  /**
   * A ladder's bounds dragged on the chart: the entries still resting are pulled and, once they are
   * off the book, what the grid has not filled goes out again between the new bounds as a ladder of
   * its own, with the same profile, skew, take-profit and exchange stop.
   */
  private moveLadder(body: Json): Json {
    for (const [name, px] of [
      ["start", Number(body.start_px)],
      ["end", Number(body.end_px)],
    ] as const) {
      if (!(Number.isFinite(px) && px > 0))
        refuse(`the ${name} of the grid must be a price`);
    }
    if (Math.abs(Number(body.start_px) - Number(body.end_px)) < Number.EPSILON)
      refuse("start and end are the same price - give the ladder a range");
    // any id of the chain: the move acts on the grid that is current
    const ladder = this.currentLadder(Number(body.id));
    const pending = this.ladderMoves.get(ladder.id);
    if (pending) {
      // a move is on its way: the newer target replaces it
      pending.startPx = Number(body.start_px);
      pending.endPx = Number(body.end_px);
      return { id: ladder.id, asked: Number(body.id), moving: true };
    }
    if (!ladder.levels.some((level) => level.state === "resting"))
      refuse("this ladder has no entries left on the book to move");
    this.pullLadder(
      ladder,
      false,
      "grid moved: its open entries were pulled and are laid out again",
    );
    ladder.movePending = true;
    this.ladderMoves.set(ladder.id, {
      startPx: Number(body.start_px),
      endPx: Number(body.end_px),
      at: this.now,
    });
    return { id: ladder.id, asked: Number(body.id), moving: true };
  }

  /** The grid of a chain that is current: follows `moved_to` from any id of it. */
  private currentLadder(id: number): LadderE {
    let ladder =
      this.ladders.find((candidate) => candidate.id === id) ??
      refuse("no such ladder");
    for (let hops = 0; ladder.movedTo !== null && hops < 64; hops += 1) {
      const next = this.ladders.find(
        (candidate) => candidate.id === ladder.movedTo,
      );
      if (!next) break;
      ladder = next;
    }
    return ladder;
  }

  /** `POST /api/ladder/pull` and `/cancel`: on the current grid of the chain, and a move still on its way is cancelled with it. */
  private ladderEnd(body: Json, cancel: boolean): Json {
    const ladder = this.currentLadder(Number(body.id));
    const dropped = this.ladderMoves.delete(ladder.id);
    ladder.movePending = false;
    this.pullLadder(
      ladder,
      cancel,
      cancel ? "canceled by user" : "pulled by user: take-profits keep working",
    );
    return { id: ladder.id, asked: Number(body.id), move_dropped: dropped };
  }

  /** The moves whose old entries have been off the book for a moment: the new grid goes out. */
  private stepLadderMoves() {
    for (const [id, pending] of [...this.ladderMoves]) {
      if (this.now < pending.at + LADDER_MOVE_QUIET_MS) continue;
      this.ladderMoves.delete(id);
      const old = this.ladders.find((candidate) => candidate.id === id);
      if (!old) continue;
      old.movePending = false;
      const m = this.byCoin.get(old.coin)!;
      const left =
        old.levels.reduce((sum, level) => sum + level.usd, 0) - old.filledUsd;
      const orders = Math.min(
        old.orders,
        old.levels.filter((level) => level.state === "canceled").length,
        Math.floor(left / MIN_ORDER_USD),
      );
      let text: string;
      let ok = true;
      try {
        if (orders < MIN_LADDER_ORDERS)
          refuse(
            `$${Math.max(0, left).toFixed(2)} is left: not enough for a grid of ${MIN_LADDER_ORDERS} orders of $10`,
          );
        const started = this.startLadder(
          {
            coin: old.coin,
            is_buy: old.isBuy,
            total_usd: left,
            orders,
            start_px: pending.startPx,
            end_px: pending.endPx,
            profile: old.profile,
            skew: old.skew,
            tp_bps: old.tpBps,
            exchange_stop: old.stop,
            limit: old.limit,
          },
          old,
        );
        old.movedTo = started.id;
        text = `grid moved to ${this.px(m, pending.startPx)} - ${this.px(m, pending.endPx)}: ladder#${started.id} works the rest`;
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        ok = false;
        text = `grid not moved: ${error.message} (the old entries are off the book)`;
      }
      if (!ok) this.alert("critical", old.coin, `ladder#${id}: ${text}`);
      this.log(
        `ladder#${id}`,
        "ladder",
        old.coin,
        text,
        ok ? "moved" : "failed",
        NO_TIMING,
        ok,
      );
    }
  }

  private pullLadder(ladder: LadderE, tpsToo: boolean, reason: string) {
    const owner = `ladder#${ladder.id}`;
    let canceled = 0;
    for (const level of ladder.levels) {
      if (level.state !== "resting") continue;
      this.cancelRest(level.rest, owner, true);
      level.rest = null;
      level.state = level.filled > 0 ? "filled" : "canceled";
      canceled += 1;
    }
    if (tpsToo) {
      for (const tp of ladder.tps) {
        if (tp.state !== "resting") continue;
        this.cancelRest(tp.rest, owner, true);
        tp.rest = null;
        tp.state = "canceled";
        canceled += 1;
      }
    }
    if (canceled > 0) {
      const timing = this.net();
      this.log(
        owner,
        "cancels",
        ladder.coin,
        `${canceled} orders`,
        "canceled",
        timing,
      );
      this.event(
        ladder.events,
        "cancel",
        `${canceled} orders canceled in one request`,
        timing,
      );
    }
    ladder.phase = "pulled";
    ladder.reason = reason;
    return canceled;
  }

  private ladderJson(ladder: LadderE): Json {
    const m = this.byCoin.get(ladder.coin)!;
    return {
      id: ladder.id,
      coin: ladder.coin,
      is_buy: ladder.isBuy,
      profile: ladder.profile,
      tp_bps: ladder.tpBps,
      phase: ladder.phase,
      reason: ladder.reason,
      levels: ladder.levels.map((level) => ({
        px: level.px.toFixed(m.d),
        sz: this.sz(m, level.sz),
        usd: level.usd,
        dist_bps: level.distBps,
        filled: this.sz(m, level.filled),
        state: level.state,
        oid: level.rest?.oid ?? null,
        message: "",
      })),
      tps: ladder.tps.map((tp) => ({
        level: tp.level,
        px: tp.px.toFixed(m.d),
        sz: this.sz(m, tp.sz),
        filled: this.sz(m, tp.filled),
        state: tp.state,
        tif: "Alo",
        message: "",
      })),
      total_usd: ladder.totalUsd,
      filled_usd: ladder.filledUsd,
      filled_sz: this.sz(m, ladder.filledSz),
      avg_fill_px:
        ladder.filledSz > 0 ? ladder.filledUsd / ladder.filledSz : null,
      resting: ladder.levels.filter((level) => level.state === "resting")
        .length,
      filled_levels: ladder.levels.filter((level) => level.state === "filled")
        .length,
      tp_resting: ladder.tps.filter((tp) => tp.state === "resting").length,
      tp_filled: ladder.tps.filter((tp) => tp.state === "filled").length,
      realized_usd: ladder.realized,
      fees_usd: ladder.fees,
      started_ms: ladder.started,
      finished_ms: ladder.finished,
      events: ladder.events,
      origin: ladder.origin,
      moved_from: ladder.movedFrom,
      moved_to: ladder.movedTo,
      move_pending: ladder.movePending,
    };
  }

  // position protection

  private stepProtectors() {
    for (const protector of [...this.protectors]) {
      if (protector.finished !== null) {
        if (this.now - protector.finished > 6000 && protector.state !== "done")
          this.protectors.splice(this.protectors.indexOf(protector), 1);
        continue;
      }
      this.stepProtector(protector);
    }
  }

  /**
   * The breakeven stop of a long or a short at `entry`, as the core computes it: the entry beyond the
   * round-trip fees (the taker rate both ways: a stop carries no builder code), then `offsetBps` further, rounded onto the tick
   * grid toward profit.
   */
  private breakevenStop(
    m: Mkt,
    long: boolean,
    entry: number,
    offsetBps: number,
  ): number {
    const fee = Math.min(0.05, bps(m.takerBps));
    const offset = bps(offsetBps);
    const raw = long
      ? ((entry * (1 + fee)) / (1 - fee)) * (1 + offset)
      : ((entry * (1 - fee)) / (1 + fee)) * (1 - offset);
    return Number(
      (
        (long
          ? Math.ceil(raw / m.tick - 1e-9)
          : Math.floor(raw / m.tick + 1e-9)) * m.tick
      ).toFixed(m.d),
    );
  }

  /** The mark that fires a protector at `entry`: null for an Auto-BE only after the first take-profit and for a trail that follows from the start. */
  private protectTrigger(
    cfg: ProtectConfig,
    long: boolean,
    entry: number,
  ): number | null {
    if (cfg.mode === "trail" && cfg.activate_px) return cfg.activate_px;
    const pct =
      cfg.mode === "trail"
        ? cfg.activate_pct > 0
          ? cfg.activate_pct
          : null
        : breakevenTriggerPct(cfg);
    return pct === null ? null : entry * (1 + ((long ? 1 : -1) * pct) / 100);
  }

  /** The first take-profit of the position's ladder filled: an Auto-BE set to follow it fires, and moves the stop at once if the mark leaves room. */
  private protectTakeProfit(coin: string) {
    for (const protector of this.protectors) {
      const cfg = protector.cfg;
      if (
        protector.coin !== coin ||
        protector.finished !== null ||
        cfg.mode !== "auto_be" ||
        cfg.after_tp1 !== true ||
        protector.tp1
      )
        continue;
      protector.tp1 = true;
      if (!protector.fired) {
        protector.fired = true;
        protector.message = "breakeven triggered: the first take-profit filled";
        this.event(protector.events, "start", protector.message);
      }
      this.stepProtector(protector);
    }
  }

  private stepProtector(protector: ProtectE) {
    const m = this.byCoin.get(protector.coin)!;
    const pos = this.positions.get(protector.coin);
    if (!pos) return;
    const dir = protector.isLong ? 1 : -1;
    const mark = m.mid;
    const cfg = protector.cfg;
    // a position added to has another entry: the trigger and the breakeven are measured from it, a take-profit that filled stays filled
    if (Math.abs(pos.entry - protector.entry) > 1e-9 * protector.entry) {
      this.event(
        protector.events,
        "sync",
        `entry moved from ${this.px(m, protector.entry)} to ${this.px(m, pos.entry)}`,
      );
      protector.entry = pos.entry;
      protector.triggerPx = this.protectTrigger(
        cfg,
        protector.isLong,
        pos.entry,
      );
      if (cfg.mode === "auto_be") protector.fired = protector.tp1;
    }
    if (cfg.mode === "auto_be") {
      if (!protector.fired) {
        if (
          protector.triggerPx === null ||
          (mark - protector.triggerPx) * dir < 0
        )
          return;
        protector.fired = true;
        protector.message = `breakeven triggered: mark ${this.px(m, mark)} reached ${this.px(m, protector.triggerPx)}`;
        this.event(protector.events, "start", protector.message);
      }
      const level = this.breakevenStop(
        m,
        protector.isLong,
        protector.entry,
        cfg.offset_bps ?? 0,
      );
      // the stop that rests, also one moved by hand, is the floor: nothing loosens it
      const resting = this.stopFor(m.coin)?.sl?.trigger ?? null;
      const floor =
        protector.stopPx === null
          ? resting
          : resting === null
            ? protector.stopPx
            : dir > 0
              ? Math.max(protector.stopPx, resting)
              : Math.min(protector.stopPx, resting);
      if (floor !== null && (floor - level) * dir >= 0) {
        protector.state = "done";
        protector.badge = "BE DONE";
        protector.message = `the stop at ${this.px(m, floor)} is already at or beyond breakeven (${this.px(m, level)}): nothing to move`;
        protector.finished = this.now;
        this.event(protector.events, "done", protector.message);
        return;
      }
      // a stop less than a tick from the mark, or past it, would fire at once: it waits
      if (protector.isLong ? level + m.tick > mark : level - m.tick < mark) {
        const waiting = `waiting for the mark to clear breakeven at ${this.px(m, level)}`;
        if (protector.message !== waiting) {
          protector.message = waiting;
          this.dirty = true;
        }
        return;
      }
      this.moveStopTo(m, level, `protector: Auto-BE`);
      protector.stopPx = level;
      protector.moves += 1;
      protector.lastMove = this.now;
      protector.state = "done";
      protector.badge = "BE DONE";
      protector.message = `stop moved to breakeven ${this.px(m, level)}`;
      protector.finished = this.now;
      this.event(protector.events, "move", protector.message, this.net(true));
    } else {
      if (protector.state === "armed") {
        if (
          protector.triggerPx === null ||
          (mark - protector.triggerPx) * dir < 0
        )
          return;
        protector.state = "trailing";
        protector.badge = "TRAILING";
        protector.peak = mark;
        this.event(
          protector.events,
          "start",
          `trailing started at ${this.px(m, mark)}`,
        );
      }
      protector.peak =
        dir > 0
          ? Math.max(protector.peak ?? mark, mark)
          : Math.min(protector.peak ?? mark, mark);
      const distance = trailDistance(cfg) ?? { pct: cfg.trail_pct };
      const want = this.snap(
        m,
        distance.usd !== undefined
          ? protector.peak - dir * distance.usd
          : protector.peak * (1 - (dir * (distance.pct ?? 0)) / 100),
      );
      // only ever tighter than the stop that rests, also one moved by hand
      const resting = this.stopFor(m.coin)?.sl?.trigger ?? null;
      if (resting !== null && (want - resting) * dir <= 0) return;
      const better =
        protector.stopPx === null ||
        (want - protector.stopPx) * dir >
          protector.stopPx * bps(cfg.min_step_bps);
      if (
        !better ||
        (protector.lastMove !== null &&
          this.now - protector.lastMove < cfg.cooldown_ms)
      )
        return;
      this.moveStopTo(m, want, "protector: trailing stop");
      protector.stopPx = want;
      protector.moves += 1;
      protector.lastMove = this.now;
      protector.message = `stop trails at ${this.px(m, want)}`;
      this.event(protector.events, "move", protector.message, this.net(true));
    }
  }

  private moveStopTo(m: Mkt, level: number, by: string) {
    const pos = this.positions.get(m.coin);
    if (!pos) return;
    const stop = this.stopFor(m.coin);
    this.armStop(
      stop?.id ?? this.nextId++,
      m,
      {
        stop_pct: null,
        stop_px: level,
        tp_pct: stop?.cfg.tp_pct ?? null,
        tp_px: stop?.cfg.tp_px ?? null,
      },
      stop ? stop.positionStop : true,
      Math.abs(pos.szi),
    );
    this.log(
      "protect",
      "stop",
      m.coin,
      `exchange stop moved by ${by} -> ${this.px(m, level)}`,
      "sent",
    );
  }

  /** What fires a protector, as the core names it. */
  private protectTriggerKind(protector: ProtectE): string {
    const cfg = protector.cfg;
    if (cfg.mode === "trail")
      return protector.triggerPx === null ? "at_once" : "activation";
    if (cfg.after_tp1 === true)
      return protector.triggerPx === null ? "tp1" : "profit_or_tp1";
    return "profit";
  }

  private protectJson(protector: ProtectE): Json {
    return {
      coin: protector.coin,
      is_long: protector.isLong,
      mode: protector.cfg.mode,
      state: protector.state,
      badge: protector.badge,
      entry_px: protector.entry,
      trigger_px: protector.triggerPx,
      trigger: this.protectTriggerKind(protector),
      breakeven_px:
        protector.cfg.mode === "auto_be"
          ? this.breakevenStop(
              this.byCoin.get(protector.coin)!,
              protector.isLong,
              protector.entry,
              protector.cfg.offset_bps ?? 0,
            )
          : null,
      stop_px: protector.stopPx,
      peak_px: protector.peak,
      mark_px: this.byCoin.get(protector.coin)!.mid,
      moves: protector.moves,
      refused: 0,
      last_move_ms: protector.lastMove,
      message: protector.message,
      config: protector.cfg,
      started_ms: protector.started,
      finished_ms: protector.finished,
      events: protector.events,
    };
  }

  // HIP-3 Guard

  private stepGuard() {
    for (const watch of this.guardWatch) watch.samples += 1;
  }

  private guardJson(): Json {
    const config = this.guardInForce();
    return {
      config: this.withWeekend(config),
      profile: this.guardProfileOf(config),
      weekend: this.weekendJson(),
      coins: this.guardWatch.map((watch) => {
        const m = this.byCoin.get(watch.coin)!;
        const point = m.hist[m.hist.length - 1];
        const depth = point.bid_usd + point.ask_usd;
        const peers = this.markets.filter(
          (peer) =>
            peer.group === m.group && peer.coin !== m.coin && !peer.spot,
        );
        const peerOracle =
          peers.length > 0
            ? peers
                .map((peer) => (peer.oracle / peer.ratio) * m.ratio)
                .sort((x, y) => x - y)[Math.floor(peers.length / 2)]
            : null;
        const div = ((m.mid - m.oracle) / m.oracle) * 100;
        const warm = watch.samples >= config.min_samples;
        const warn = warm && Math.abs(div) >= config.oracle_warn_pct;
        return {
          coin: m.coin,
          status: !warm ? "warmup" : warn ? "warn" : "ok",
          reasons: warn
            ? [
                `mark ${div >= 0 ? "above" : "below"} the oracle by ${Math.abs(div).toFixed(2)}%`,
              ]
            : [],
          sensors: {
            mark_px: this.snap(m, m.mid),
            oracle_px: this.snap(m, m.oracle),
            oracle_div_pct: div,
            depth_usd: depth,
            depth_median_usd: m.depthMedian,
            depth_drop_pct: Math.max(0, (1 - depth / m.depthMedian) * 100),
            spread_bps: point.spread_bps,
            spread_median_bps: m.sprMedian,
            samples: watch.samples,
            peer_oracle_median:
              peerOracle === null ? null : this.snap(m, peerOracle),
            peer_oracle_dev_pct:
              peerOracle === null ? null : (m.oracle / peerOracle - 1) * 100,
            peers: peers.length,
            peer_units_ok: true,
          },
          tripped_since_ms: null,
          reduce_only: false,
          oracle_stop: watch.oracleStop,
          position: this.sz(m, this.positions.get(m.coin)?.szi ?? 0),
        };
      }),
      trips: 0,
      events: this.guardEvents,
    };
  }

  // HIP-3 Guard weekend schedule: the core's rules (hip3_weekend.rs) on the simulated clock, which
  // never steps back

  private guardProfileOf(config: GuardConfig): GuardProfile | null {
    const same = (profile: GuardConfig) =>
      (Object.keys(profile) as (keyof GuardConfig)[]).every(
        (key) =>
          key === "auto_cancel" ||
          key === "protective_mode" ||
          profile[key] === config[key],
      );
    return (
      (Object.keys(GUARD_PROFILES) as GuardProfile[]).find((key) =>
        same(GUARD_PROFILES[key]),
      ) ?? null
    );
  }

  private guardInForce(): GuardConfig {
    const own = this.guardConfig;
    return this.guardWeekend.strict
      ? {
          ...GUARD_PROFILES.weekend_strict,
          auto_cancel: own.auto_cancel,
          protective_mode: own.protective_mode,
        }
      : own;
  }

  private withWeekend(config: GuardConfig): GuardConfig {
    const w = this.guardWeekend;
    return {
      ...config,
      weekend_mode: w.mode,
      weekend_start: w.start,
      weekend_end: w.end,
    };
  }

  private weekendStrictAt(now: number): boolean {
    const w = this.guardWeekend;
    return (
      w.mode === "on" ||
      (w.mode === "auto" && Boolean(windowAt(w.start, w.end, now)?.inside))
    );
  }

  private weekendJson(): Json {
    const w = this.guardWeekend;
    const next =
      w.mode === "auto"
        ? (windowAt(w.start, w.end, this.now)?.nextChange ?? null)
        : null;
    return {
      mode: w.mode,
      start: w.start,
      end: w.end,
      strict: w.strict,
      next_change_ms: next,
      weekday: this.withWeekend(this.guardConfig),
      weekday_profile: this.guardProfileOf(this.guardConfig),
    };
  }

  private ownLabel(): string {
    const profile = this.guardProfileOf(this.guardConfig);
    return profile
      ? GUARD_PROFILE_CARDS.find((card) => card.key === profile)!.label
      : "custom thresholds";
  }

  private logWeekend(what: string, until: string, alert: boolean) {
    this.log("guard", "weekend", "", what, until);
    this.event(this.guardEvents, "weekend", `${what} - ${until}`);
    if (alert) this.alert("info", "", `HIP-3 Guard: ${what} - ${until}`);
  }

  /** The first tick at or after a boundary of the window switches, with a line and a quiet alert. */
  private stepWeekend() {
    const w = this.guardWeekend;
    const strict = this.weekendStrictAt(this.now);
    if (strict === w.strict) return;
    w.strict = strict;
    const next = weekTimeAt(
      windowAt(w.start, w.end, this.now)?.nextChange ?? this.now,
    );
    if (strict)
      this.logWeekend(
        `WEEKEND STRICT in force: the weekend window opened (${w.start} - ${w.end} UTC)`,
        `until ${next} UTC`,
        true,
      );
    else
      this.logWeekend(
        `${this.ownLabel()} back in force: the weekend window closed (${w.start} - ${w.end} UTC)`,
        `WEEKEND STRICT again ${next} UTC`,
        true,
      );
  }

  /** New own settings and schedule, in force at once; a line when the mode or a window in use changed. */
  private setGuard(
    own: GuardConfig,
    mode: WeekendMode,
    start: string,
    end: string,
  ) {
    const before = { ...this.guardWeekend };
    this.guardConfig = own;
    this.guardWeekend = { mode, start, end, strict: false };
    this.guardWeekend.strict = this.weekendStrictAt(this.now);
    const after = this.guardWeekend;
    const schedule = `WEEKEND STRICT every week from ${start} to ${end} UTC`;
    const next = windowAt(start, end, this.now);
    const scheduled = next
      ? `${after.strict ? "in force now, until" : "starts"} ${weekTimeAt(next.nextChange)} UTC`
      : "";
    const byHand = "in force until you switch it off";
    const lines: Record<string, [string, string] | null> = {
      "auto>auto":
        before.start === start && before.end === end
          ? null
          : [`weekend window changed: ${schedule}`, scheduled],
      "off>auto": [`weekend AUTO on: ${schedule}`, scheduled],
      "on>auto": [`weekend AUTO on: ${schedule}`, scheduled],
      "auto>off": [
        "weekend AUTO off: the calendar is ignored",
        `${this.ownLabel()} in force`,
      ],
      "auto>on": [
        "weekend AUTO off: WEEKEND STRICT switched on by hand",
        byHand,
      ],
      "off>on": ["WEEKEND STRICT switched on by hand", byHand],
      "on>off": ["WEEKEND STRICT switched off", `${this.ownLabel()} in force`],
    };
    const line = lines[`${before.mode}>${mode}`];
    if (line) this.logWeekend(line[0], line[1], false);
    this.dirty = true;
  }

  private guardAnswer(): Json {
    return {
      ok: true,
      config: this.withWeekend(this.guardInForce()),
      settings: this.withWeekend(this.guardConfig),
      weekend: this.weekendJson(),
    };
  }

  private setWeekend(body: Json): Json {
    const w = this.guardWeekend;
    const time = (value: unknown, which: string): string | null => {
      if (value === undefined || value === null) return null;
      const minute = weekMinute(String(value));
      if (minute === null)
        refuse(
          `weekend window ${which}: "${String(value).slice(0, 40)}" is not a weekday and a UTC time: write it like "Fri 20:45" (Mon to Sun, 00:00 to 23:59)`,
        );
      return weekTimeText(minute!);
    };
    const mode =
      body.mode === undefined || body.mode === null
        ? null
        : (body.mode as WeekendMode);
    if (mode !== null && !["off", "on", "auto"].includes(mode))
      refuse("unknown weekend mode: send off, on or auto");
    const start = time(body.start, "start");
    const end = time(body.end, "end");
    if (mode === null && start === null && end === null)
      refuse(
        'nothing to change: send mode (off, on, auto), start or end ("Fri 20:45")',
      );
    const next = {
      mode: mode ?? w.mode,
      start: start ?? w.start,
      end: end ?? w.end,
    };
    if (next.start === next.end)
      refuse(
        `the weekend window is empty: it starts and ends at ${next.start} UTC - set two different times`,
      );
    this.setGuard(this.guardConfig, next.mode, next.start, next.end);
    return this.guardAnswer();
  }

  // radar

  private apr(m: Mkt): number {
    return m.funding * 24 * 365 * 100;
  }

  private radarMessage(): Json {
    const filter = this.radarFilter;
    const shown = (m: Mkt) =>
      !m.spot &&
      m.volume >= filter.min_volume_usd &&
      (filter.class === "all" || (filter.class === "hip3") === Boolean(m.hip3));
    const perps = this.markets.filter(shown);
    const age = () =>
      300 + Math.floor(hash01(this.tickNo, 11, this.seed) * 700);
    const spreadBps = (m: Mkt) => ((m.ask - m.bid) / m.mid) * 10_000;
    const arbs: Json[] = [];
    const byGroup = new Map<string, Mkt[]>();
    for (const m of perps)
      if (m.hip3) byGroup.set(m.group, [...(byGroup.get(m.group) ?? []), m]);
    for (const [base, venues] of byGroup) {
      if (venues.length < 2) continue;
      const sorted = [...venues].sort(
        (x, y) => x.mid / x.ratio - y.mid / y.ratio,
      );
      const long = sorted[0];
      const short = sorted[sorted.length - 1];
      const unit = short.ratio / long.ratio;
      const gap = (short.mid / unit / long.mid - 1) * 10_000;
      const oracleGap = (short.oracle / unit / long.oracle - 1) * 10_000;
      const edge =
        gap - oracleGap + Math.abs(this.apr(short) - this.apr(long)) / 87.6;
      const exec = edge - (spreadBps(long) + spreadBps(short)) / 2;
      arbs.push({
        base,
        long: long.coin,
        short: short.coin,
        long_px: this.bookMid(long),
        short_px: this.bookMid(short),
        gap_bps: gap,
        oracle_gap_bps: oracleGap,
        edge_bps: edge,
        exec_edge_bps: exec,
        // two taker legs: no builder code on either
        net_exec_bps: exec - long.takerBps - short.takerBps,
        funding_apr_pct: this.apr(short) - this.apr(long),
        long_growth: Boolean(long.growth),
        short_growth: Boolean(short.growth),
        same_collateral: true,
        venues: venues.length,
        volume_usd: Math.min(long.volume, short.volume),
        hip3: true,
        age_ms: age(),
        long_iso: Boolean(long.isolatedOnly),
        short_iso: Boolean(short.isolatedOnly),
        oi_flag: null,
      });
    }
    arbs.sort((x, y) => (y.edge_bps as number) - (x.edge_bps as number));
    const oiFlag = (m: Mkt) =>
      m.oiCapUsd && m.oiUsd / m.oiCapUsd > 0.35 ? "CAP" : null;
    const dislocations = perps
      .map((m) => ({
        coin: m.coin,
        hip3: Boolean(m.hip3),
        growth_mode: Boolean(m.growth),
        mark: this.snap(m, m.mid),
        oracle: this.snap(m, m.oracle),
        dislocation_bps: (m.mid / m.oracle - 1) * 10_000,
        mid_dislocation_bps: (this.bookMid(m) / m.oracle - 1) * 10_000,
        funding_apr_pct: this.apr(m),
        volume_usd: m.volume,
        oi_usd: m.oiUsd,
        live: true,
        age_ms: age(),
        iso: Boolean(m.isolatedOnly),
        oi_flag: oiFlag(m),
      }))
      .sort(
        (x, y) => Math.abs(y.dislocation_bps) - Math.abs(x.dislocation_bps),
      );
    const funding = perps
      .map((m) => ({
        coin: m.coin,
        hip3: Boolean(m.hip3),
        growth_mode: Boolean(m.growth),
        funding_hourly: m.funding,
        apr_pct: this.apr(m),
        earns: m.funding >= 0 ? "short" : "long",
        premium_bps: (this.bookMid(m) / m.oracle - 1) * 10_000,
        mark: this.snap(m, m.mid),
        volume_usd: m.volume,
        oi_usd: m.oiUsd,
        age_ms: age(),
        iso: Boolean(m.isolatedOnly),
        oi_flag: oiFlag(m),
      }))
      .sort((x, y) => Math.abs(y.apr_pct) - Math.abs(x.apr_pct));
    const thin = perps
      .map((m) => {
        const bidUsd = this.levelSz(m, true, 0) * m.bid;
        const askUsd = this.levelSz(m, false, 0) * m.ask;
        const spread = spreadBps(m);
        const imbalance = (bidUsd - askUsd) / (bidUsd + askUsd);
        return {
          coin: m.coin,
          hip3: Boolean(m.hip3),
          spread_bps: spread,
          median_spread_bps: m.sprMedian,
          widening: m.sprMedian > 0 ? spread / m.sprMedian : null,
          bid_usd: bidUsd,
          ask_usd: askUsd,
          depth_source: m.coin === this.selected ? "book" : "top",
          imbalance,
          impact_width_bps: spread * 2.7,
          oi_usd: m.oiUsd,
          funding_apr_pct: this.apr(m),
          score:
            spread * (1 + Math.abs(imbalance)) + 40_000 / (bidUsd + askUsd),
          iso: Boolean(m.isolatedOnly),
          oi_flag: oiFlag(m),
        };
      })
      .sort((x, y) => y.score - x.score);
    const carry = this.markets
      .filter((m) => m.spot && m.carryPerp && filter.class !== "hip3")
      .map((spotMarket) => {
        const perp = this.byCoin.get(spotMarket.carryPerp!)!;
        const cost = this.carryCost(spotMarket, perp);
        return {
          spot: spotMarket.coin,
          perp: perp.coin,
          name: spotMarket.name,
          base: spotMarket.base,
          spot_mid: this.bookMid(spotMarket),
          perp_mid: this.bookMid(perp),
          basis_bps:
            (this.bookMid(perp) / this.bookMid(spotMarket) - 1) * 10_000,
          funding_apr_pct: this.apr(perp),
          funding_avg_apr_pct: this.apr(perp) * 1.257,
          entry_cost_bps: cost.entry,
          round_trip_cost_bps: cost.roundTrip,
          breakeven_hours: cost.breakevenHours,
          spot_volume_usd: spotMarket.volume,
          perp_volume_usd: perp.volume,
          funding_avg_note:
            "average of the last 24 h of settled hourly funding",
          linked_by: "price",
        };
      })
      .sort((x, y) => y.funding_apr_pct - x.funding_apr_pct);
    return {
      t: "radar",
      now: this.now,
      connected: this.now >= this.feedDownUntil,
      rule_hits: [],
      carry,
      radar: {
        filter,
        arbs,
        dislocations,
        funding,
        thin,
        stats: {
          markets: perps.length,
          with_ctx: perps.length,
          live_ctx: perps.length,
          with_bbo: perps.length,
          groups: byGroup.size,
          newest_ctx_ms: this.now,
          unit_mismatch_groups: 0,
        },
      },
    };
  }

  private carryCost(
    spotMarket: Mkt,
    perp: Mkt,
  ): { entry: number; roundTrip: number; breakevenHours: number | null } {
    const halfSpread = (m: Mkt) => (((m.ask - m.bid) / m.mid) * 10_000) / 2;
    // as the core's carry: the spot rests both ways , the perp takes both ways; a pair's legs carry no
    // builder code
    const entry = spotMarket.makerBps + perp.takerBps + halfSpread(perp);
    const exit = spotMarket.makerBps + perp.takerBps + halfSpread(perp);
    const roundTrip = entry + exit - 5;
    const hourlyBps = perp.funding * 10_000;
    return {
      entry,
      roundTrip,
      breakevenHours: hourlyBps > 0 ? roundTrip / hourlyBps : null,
    };
  }

  // the state message

  private sessionJson(): Json {
    const volume = this.fills.reduce((sum, fill) => sum + fill.usd, 0);
    const fees = this.fills.reduce((sum, fill) => sum + fill.fee, 0);
    const builder = this.fills.reduce((sum, fill) => sum + fill.builder, 0);
    const markout = (key: "m5" | "m30") => {
      const done = this.fills.filter((fill) => fill[key] !== null);
      const usd = done.reduce((sum, fill) => sum + fill.usd, 0);
      return {
        n: done.length,
        bps:
          usd > 0
            ? done.reduce((sum, fill) => sum + fill[key]! * fill.usd, 0) / usd
            : null,
        usd: done.reduce(
          (sum, fill) => sum + (fill[key]! / 10_000) * fill.usd,
          0,
        ),
      };
    };
    const m5 = markout("m5");
    const m30 = markout("m30");
    const net = this.savingsUsd + this.twapSaved;
    return {
      // the page is on the simulated core: nothing here is an account's
      simulated: true,
      savings_usd: net,
      fee_savings_usd: feeSavingsValue(this.feeSavings),
      fills: this.fills.length,
      volume_usd: volume,
      fees_usd: fees,
      builder_fees_usd: builder,
      orders_sent: this.ordersSent,
      // the sandbox reads no account: its equity is its paper account's value (the core does the same for a desk with no account of
      // its own); in the unified profile, the collateral of the account's mode
      account_value: this.paperAccount().value,
      withdrawable: this.unified ? this.paperAccount().free : null,
      rate_used: null,
      rate_cap: null,
      modify_strips_builder: false,
      toxic_retreats: this.retreats,
      retreats_confirmed: this.confirmed,
      fills_journal: this.fills.length,
      scorecard: {
        fee_saved_usd: this.feeSaved,
        fee_saved_bps:
          this.passiveUsd > 0
            ? (this.feeSaved / this.passiveUsd) * 10_000
            : null,
        impact_saved_usd: this.impactSaved,
        passive_usd: this.passiveUsd,
        retreats: this.retreats,
        verdicts: this.verdicts,
        confirmed: this.confirmed,
        confirmed_pct:
          this.verdicts > 0
            ? (this.confirmed / this.verdicts) * 100
            : this.retreats > 0
              ? 0
              : null,
        shield_saved_usd: this.chases.reduce(
          (sum, chase) => sum + chase.shield.saved_usd_est,
          0,
        ),
        maker_sent: this.makerTally.sent,
        maker_filled: this.makerTally.filled,
        maker_crossed: this.makerTally.crossed,
        maker_fill_p50_s: fillQuantile(this.makerTally.fillMs, 0.5),
        maker_fill_p90_s: fillQuantile(this.makerTally.fillMs, 0.9),
        markout_5s_bps: m5.bps,
        markout_30s_bps: m30.bps,
        markout_5s_usd: m5.usd,
        markout_30s_usd: m30.usd,
        markouts_5s: m5.n,
        markouts_30s: m30.n,
        kerf_fee_usd: builder,
        value_usd: net + builder,
        net_usd: net,
        fills: this.fills.length,
        volume_usd: volume,
        twap_saved_usd: this.twapSaved,
        twap_saved_bps:
          this.twapUsd > 0 ? (this.twapSaved / this.twapUsd) * 10_000 : null,
        twap_usd: this.twapUsd,
      },
    };
  }

  private leverageOf(m: Mkt): Json {
    const own = this.leverage.get(m.coin);
    return {
      value: own?.value ?? Math.min(10, m.maxLeverage),
      cross: m.isolatedOnly ? false : (own?.cross ?? true),
      source: own ? "paper" : "default",
      max: m.maxLeverage,
      cross_allowed: !m.isolatedOnly,
    };
  }

  private ordersJson(): Json[] {
    const orders: Json[] = [];
    for (const rest of this.rests.values()) {
      const m = this.byCoin.get(rest.coin)!;
      orders.push({
        oid: rest.oid,
        coin: rest.coin,
        is_buy: rest.isBuy,
        px: this.px(m, rest.px),
        sz: this.sz(m, rest.sz),
        orig_sz: this.sz(m, rest.orig),
        owner: rest.owner,
        reduce_only: rest.reduceOnly,
        t_ms: rest.t,
        ...(rest.manual ? { movable: true } : {}),
      });
    }
    for (const stop of this.stops) {
      const m = this.byCoin.get(stop.coin)!;
      for (const trig of [stop.sl, stop.tp]) {
        if (!trig) continue;
        orders.push({
          oid: trig.oid,
          coin: trig.coin,
          is_buy: trig.isBuy,
          px: this.px(m, this.snap(m, trig.trigger * (trig.isBuy ? 1.1 : 0.9))),
          sz: this.sz(m, trig.sz),
          orig_sz: this.sz(m, trig.sz),
          owner: `stop#${stop.id}`,
          reduce_only: true,
          t_ms: trig.t,
          trigger_px: this.px(m, trig.trigger),
          tpsl: trig.tpsl,
          movable: true,
        });
      }
      const ladder = stop.cfg.tp_ladder ?? [];
      (stop.rungs ?? []).forEach((trig, index) => {
        if (!trig || !ladder[index]) return;
        const rung = {
          index,
          of: ladder.length,
          share_pct: ladder[index].share_pct,
        };
        orders.push({
          oid: trig.oid,
          coin: trig.coin,
          is_buy: trig.isBuy,
          px: this.px(m, this.snap(m, trig.trigger * (trig.isBuy ? 1.1 : 0.9))),
          sz: this.sz(m, trig.sz),
          orig_sz: this.sz(m, trig.sz),
          owner: `stop#${stop.id}`,
          reduce_only: true,
          t_ms: trig.t,
          trigger_px: this.px(m, trig.trigger),
          tpsl: "tp",
          movable: true,
          rung,
        });
      });
    }
    return orders.sort(
      (x, y) =>
        (y.t_ms as number) - (x.t_ms as number) ||
        (y.oid as number) - (x.oid as number),
    );
  }

  private stateMessage(): Json {
    const m = this.market(this.selected);
    const positions: Json[] = [];
    let longUsd = 0;
    let shortUsd = 0;
    const risk = this.positionsSim.risk();
    for (const [coin, pos] of this.positions) {
      const market = this.byCoin.get(coin)!;
      const mark = this.bookMid(market);
      const notional = Math.abs(pos.szi) * mark;
      if (pos.szi > 0) longUsd += notional;
      else shortUsd += notional;
      positions.push({
        coin,
        szi: this.sz(market, pos.szi),
        entry_px: pos.entry,
        mark_px: mark,
        notional,
        upnl: (mark - pos.entry) * pos.szi,
        realized: pos.realized,
        ...risk.get(coin),
        be: this.beOf(coin),
      });
    }
    const live = this.now >= this.feedDownUntil;
    const stale: Record<string, string> = {};
    if (!live) stale[this.selected] = "reconnect drill: market data paused";
    const holdings = [...this.holdings].map(([token, total]) => {
      const market = this.markets.find(
        (candidate) => candidate.spot && candidate.base === token,
      );
      const hold = [...this.rests.values()]
        .filter((rest) => rest.coin === market?.coin && !rest.isBuy)
        .reduce((sum, rest) => sum + rest.sz, 0);
      return {
        token,
        market: market?.coin ?? null,
        name: market?.name ?? null,
        total,
        hold,
        available: Math.max(0, total - hold),
        value_usd: market ? total * this.bookMid(market) : null,
      };
    });
    const usdcHold = [...this.rests.values()]
      .filter((rest) => this.byCoin.get(rest.coin)!.spot && rest.isBuy)
      .reduce((sum, rest) => sum + rest.sz * rest.px, 0);
    const active =
      this.chases.some((chase) => !chase.outcome) ||
      this.ladders.some((ladder) => ladder.finished === null) ||
      this.pairs.some((pair) => pair.finished === null);
    const alternatives = this.markets
      .filter(
        (peer) =>
          peer.group === m.group &&
          peer.coin !== m.coin &&
          !peer.spot &&
          !m.spot,
      )
      .map((peer) => ({
        coin: peer.coin,
        dex: peer.dex,
        growth_mode: Boolean(peer.growth),
        spread_bps: ((peer.ask - peer.bid) / peer.mid) * 10_000,
        funding: peer.funding,
        volume: peer.volume,
        mark: this.snap(peer, peer.mid),
        taker_bps: peer.takerBps,
        maker_bps: peer.makerBps,
        same_collateral: true,
        better: [],
      }));
    return {
      t: "state",
      now: this.now,
      uptime_ms: this.now - this.started,
      ws: {
        connected: live,
        rtt_ms: this.link.wsNow(this.tickNo, this.seed),
        reconnects: 0,
      },
      api_rtt_ms: this.link.ackNow(this.tickNo, this.seed),
      selected: {
        coin: m.coin,
        ctx: {
          mark: this.snap(m, m.mid),
          oracle: m.spot ? 0 : this.snap(m, m.oracle),
          mid: this.bookMid(m),
          funding: m.funding,
          div_pct: m.spot ? 0 : (m.mid / m.oracle - 1) * 100,
          open_interest: m.oiUsd / m.mid,
        },
        reduce_only: false,
        alternatives,
        isolated_only: Boolean(m.isolatedOnly),
        oi_cap_usd: m.oiCapUsd ?? null,
        hip3: m.hip3 ? this.hip3View(m) : null,
        leverage: this.leverageOf(m),
      },
      dms: {
        enabled: this.dmsEnabled,
        armed:
          this.dmsEnabled &&
          active &&
          this.stops.every((stop) => stop.status !== "armed"),
        until_ms: this.dmsEnabled && active ? this.now + 35_000 : null,
        simulated: true,
        renewals: 0,
        error: null,
        unavailable: null,
        held_for_stop:
          this.dmsEnabled && this.stops.some((stop) => stop.status === "armed"),
        requirement: "requires >= $1M cumulative volume on exchange",
      },
      exposure: {
        long_usd: longUsd,
        short_usd: shortUsd,
        net_usd: longUsd - shortUsd,
        gross_usd: longUsd + shortUsd,
        positions: positions.length,
      },
      ladders: this.ladders.map((ladder) => this.ladderJson(ladder)),
      stops: this.stops.map((stop) => this.stopJson(stop)),
      stale,
      feed: {
        connected: live,
        silent_ms: live
          ? Math.floor(hash01(this.tickNo, 3, this.seed) * 120)
          : this.now - (this.feedDownUntil - 3000),
        reconnects: 0,
      },
      rate_guard: {
        state: "ok",
        sent: this.ordersSent,
        actions: this.ordersSent,
        denied: 0,
        rate_limited: 0,
        backoff_ms_left: 0,
        tokens: 30,
        budget_left: null,
        reserve: 300,
        slowed: false,
        paused: false,
        wallet_quota: {
          level: "ok",
          left: null,
          used: null,
          cap: null,
          cum_vlm: null,
          reserve: 300,
          hits: 0,
          last_ms: null,
        },
        ip_429: {
          level: "ok",
          on_orders: 0,
          on_reads: 0,
          hits: 0,
          last_ms: null,
          backoff_ms_left: 0,
          ...this.ipWeight(),
        },
      },
      panic: this.panic,
      flatten: this.flattenView(),
      feed_watchdog: {
        state: "ok",
        held_ms: null,
        waiting_for: null,
        trips: 0,
        last_trip_ms: null,
        last_recovery_ms: null,
      },
      one_click: this.oneClick,
      contacted_hosts: [],
      session: this.sessionJson(),
      account: this.unifiedAccountJson(usdcHold) ?? {
        mode: "unknown",
        mode_label: "unknown",
        balance: null,
      },
      spot: {
        usdc: {
          total: this.usdc,
          hold: usdcHold + (this.unified ? this.paperAccount().margin : 0),
          available: Math.max(
            0,
            this.usdc -
              usdcHold -
              (this.unified ? this.paperAccount().margin : 0),
          ),
        },
        holdings,
      },
      chases: this.chases
        .filter((chase) => !chase.hidden)
        .map((chase) => this.chaseJson(chase)),
      tilt: this.tilt.view(),
      chase_exits: [...this.chaseExits]
        .filter((id) =>
          this.chases.some((chase) => chase.id === id && !chase.hidden),
        )
        .sort((x, y) => x - y),
      routers: this.routers.map((router) => this.routerJson(router)),
      twaps: this.twaps.map((twap) => this.twapJson(twap)),
      entries: this.entries.json(),
      icebergs: this.icebergs.json(),
      protectors: this.protectors.map((protector) =>
        this.protectJson(protector),
      ),
      reverses: this.positionsSim.reversesJson(),
      pairs: this.pairs.map((pair) => this.pairJson(pair)),
      guard: this.guardJson(),
      orders: this.ordersJson(),
      positions,
      exec_log: this.execLog.slice(0, LOG_STATE),
      exec_log_total: this.execLog.length,
      shield: this.rules.shield(),
      rtt: this.link.view(),
      stuck_exits: this.stuckExits(),
      alerts: this.alerts,
      recording: this.recording.state(),
      price_alerts: this.priceAlerts.list(),
      reference: this.referenceOf(),
      reference_contacted: [],
      micro: this.microOf(this.selected),
      keep_awake: this.keepAwake,
      pulse: this.pulseOf(),
      news: this.news.view(),
      crash_mode: this.crash.view(),
      anti_snipe: this.snipe.view(this.now),
      proposals: this.proposals.view(),
    };
  }

  /** `state.reference`: the other venues' prices of the selected market, off until the page turns the feeds on (./chartLive.ts). */
  private referenceOf(): Json {
    const m = this.market(this.selected);
    return referenceView({
      coin: m.coin,
      none: m.spot
        ? "a spot pair has no reference symbol"
        : m.coin.includes(":")
          ? "a HIP-3 market has no reference symbol"
          : null,
      mid: this.bookMid(m),
      now: this.now,
      seed: this.seed,
      decimals: m.d,
    });
  }

  /** The Aggregated Perp Pulse of the selected market (./pulse.ts): simulated, and labelled so. */
  private pulseOf(): Json {
    const m = this.market(this.selected);
    return pulseView({
      now: () => this.now,
      tick: () => this.tickNo,
      seed: () => this.seed,
      selected: () => ({
        coin: m.coin,
        symbol: m.coin.includes(":")
          ? m.coin.slice(m.coin.indexOf(":") + 1)
          : (m.base ?? m.coin),
        mid: this.bookMid(m),
        mark: this.snap(m, m.mid),
        funding: m.funding,
        oiUsd: m.oiUsd,
        volume: m.volume,
        spot: m.spot,
        hip3: Boolean(m.hip3),
      }),
    }) as unknown as Json;
  }

  private stopJson(stop: StopE): Json {
    const m = this.byCoin.get(stop.coin)!;
    const pos = this.positions.get(stop.coin);
    const leg = (trig: Trig | null) =>
      trig
        ? {
            trigger_px: this.px(m, trig.trigger),
            sz: this.sz(m, trig.sz),
            state: "armed",
            message: "",
          }
        : null;
    return {
      engine_id: stop.id,
      coin: stop.coin,
      is_long: pos ? pos.szi > 0 : !(stop.sl ?? stop.tp)?.isBuy,
      position: this.sz(m, pos?.szi ?? 0),
      avg_entry: pos?.entry ?? null,
      status: stop.status,
      sl: leg(stop.sl),
      tp: leg(stop.tp),
      stop_pct: stop.cfg.stop_pct,
      stop_px: stop.cfg.stop_px,
      tp_pct: stop.cfg.tp_pct,
      tp_px: stop.cfg.tp_px,
      tp_ladder: this.rungViews(stop, m, pos),
      position_stop: stop.positionStop,
      adopted: false,
      events: stop.events,
    };
  }

  /** The ladder rung by rung, as the core shows it: done, armed, under $10, or waiting. */
  private rungViews(stop: StopE, m: Mkt, pos: Pos | undefined): Json[] {
    const ladder = stop.cfg.tp_ladder ?? [];
    if (ladder.length === 0 || stop.status !== "armed") return [];
    const long = pos ? pos.szi > 0 : !stop.sl?.isBuy;
    const size = pos
      ? Math.min(
          Math.abs(pos.szi),
          stop.positionStop ? Math.abs(pos.szi) : stop.sz,
        )
      : 0;
    const sizes = ladderSizes(ladder, size, m.szDecimals);
    return ladder.map((rung, i) => {
      const trig = stop.rungs?.[i] ?? null;
      const level = pos ? rungLevel(rung, long, pos.entry) : null;
      const state = rung.done
        ? "done"
        : trig
          ? "armed"
          : sizes[i] > 0 && level !== null
            ? "small"
            : "waiting";
      return {
        share_pct: rung.share_pct,
        pct: rung.pct ?? null,
        trigger_px: trig
          ? this.px(m, trig.trigger)
          : level !== null
            ? this.px(m, this.snap(m, level))
            : "",
        sz: this.sz(m, trig ? trig.sz : rung.done ? 0 : sizes[i]),
        state,
        message:
          state === "small"
            ? `take-profit rung ${i + 1} not placed: under the exchange's $10 minimum order value - its share stays under the stop`
            : "",
      };
    });
  }

  // requests

  /** One request of the page: `POST /api/...` with its JSON body, or a `GET`. */
  request(
    method: string,
    url: string,
    body: unknown = {},
    raw?: Uint8Array,
  ): Answer {
    const [path, query = ""] = url.split("?");
    if (this.stopped)
      return {
        status: 503,
        body: { ok: false, error: "the simulated engine has stopped" },
      };
    // the one route the core answers outside its envelope and without a sign-in: a page whose socket was refused asks it whether a KERF runs
    if (path === "/api/health" && method === "GET")
      return { status: 200, body: { app: "kerf", version: SANDBOX_VERSION, stopping: false } as unknown as Answer["body"] };
    try {
      const data =
        path === "/api/import" && method === "POST"
          ? this.importFile(new URLSearchParams(query), raw ?? new Uint8Array())
          : this.route(
              method,
              path,
              new URLSearchParams(query),
              (body && typeof body === "object" ? body : {}) as Json,
            );
      // an engine that quits takes its orders off after its last word to the pages
      if (this.dirty && !this.stopped) {
        this.send(this.stateMessage());
        this.dirty = false;
      }
      return { status: 200, body: { ok: true, data } };
    } catch (error) {
      if (error instanceof Refusal)
        return {
          status: error.status,
          body: {
            ok: false,
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
            ...(error.extra ?? {}),
          },
        };
      throw error;
    }
  }

  /**
   * A kill switch holds the proposal bus of a desk where an agent may propose (Setup -> MCP, Read-only off) the way it holds the automation API:
   * PAUSE BOTS with the reason `kill_switch`, until the person's one RESUME BOTS (the core's `panic_begin`).
   */
  private holdAgentsAfter(press: string): void {
    if (!this.mcp.agentsMayPropose || this.bots.isPaused) return;
    this.bots.pauseBecause(
      "kill_switch",
      `${press} was pressed: the kill switch holds the agents' proposals until RESUME BOTS`,
    );
    const bots = this.bots.push(true);
    if (bots) this.send(bots);
  }

  private route(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Json,
  ): unknown {
    if (this.scripts.handles(method, path))
      return this.scripts.request(method, path, body);
    if (this.setup.handles(method, path))
      return this.setup.request(method, path, body);
    if (this.botsDesk.handles(method, path))
      return this.botsDesk.request(method, path, body);
    if (this.bots.handles(method, path)) {
      const answer = this.bots.request(method, path, body);
      // the core pushes what changed at once, not at the next tick
      const bots = this.bots.push(true);
      if (bots) this.send(bots);
      return answer;
    }
    if (this.crash.handles(method, path))
      return this.crash.request(method, path, body);
    if (this.themeOn && this.themeSim.handles(method, path)) {
      const answer = this.themeSim.request(method, path, body, refuse);
      // every window of the desk hears the new look at once, as on the real core
      if (answer.push) {
        const message = this.themeSim.message();
        this.send(message);
        for (const side of this.sides.values()) side.out(message);
      }
      return answer.data;
    }
    if (this.proposals.handles(method, path)) {
      // the queue changes with every one of its requests (the push that follows says so at once)
      this.dirty = true;
      return this.proposals.request(method, path, query, body);
    }
    if (this.l2lab.handles(method, path))
      return this.l2lab.request(method, path, body, query);
    if (this.top.handles(method, path))
      return this.top.request(method, path, body);
    if (this.stageC.handles(method, path))
      return this.stageC.request(method, path, body, query);
    // a question changes nothing: only a command is followed by a fresh state
    if (method !== "GET" && !QUESTIONS.includes(path)) this.dirty = true;
    if (method === "GET") {
      if (path === "/api/journal")
        return this.journal(query.get("range") ?? "session");
      if (path === "/api/analytics") return this.analytics(query.get("range"));
      if (path === "/api/analytics/tca") return this.tca(query.get("range"));
      if (path === "/api/cost/fill")
        return this.explainFill(query.get("tid"), query.get("coin"));
      if (path === "/api/cost/today") {
        return todayOf(
          this.leakSource(),
          startHourOf(query.get("start_h")) ??
            refuse("start_h is an hour of the UTC day, 0 to 23"),
        );
      }
      if (path === "/api/cost/receipt")
        refuse(
          `the receipt of an order (its estimate next to its fills): ${SANDBOX_ONLY}`,
        );
      if (path === "/api/analytics/leaks")
        return this.leaks(query.get("range"), query.get("start_h"));
      // no order of the sandbox is sent with an estimate that is kept: the list is empty, and says so by its zeros
      if (path === "/api/cost/accuracy") {
        const range = query.get("range") ?? "session";
        if (!["session", "today", "7d", "30d", "all"].includes(range))
          refuse("range is session, today, 7d, 30d or all");
        const none = {
          orders: 0,
          compared: 0,
          median_abs_diff_bps: null,
          median_diff_bps: null,
          median_abs_wait_bps: null,
          median_abs_diff_less_wait_bps: null,
          in_range_pct: null,
        };
        return {
          range,
          from_ms: 0,
          total: none,
          by_way: [],
          by_market: [],
          rows: [],
          network: "sandbox",
          mode: "paper",
        };
      }
      // the tapes' model: the sandbox's orders fill by its own simulation, which says nothing of a market's queue
      if (path === "/api/queue/fit") {
        const tapes = { a: -0.08, bh: 1.22, be: 0.22, bd: 3.78 };
        const calibration = [10, 30, 60].map((horizon_s) => ({
          horizon_s,
          forecasts: 0,
          buckets: Array.from({ length: 10 }, (_, i) => ({
            from: i / 10,
            to: (i + 1) / 10,
            orders: 0,
            forecast: null,
            filled: null,
          })),
        }));
        return {
          model: tapes,
          tapes,
          orders: 0,
          outcomes: 0,
          shift: 0,
          scale: 1,
          own_share: 0,
          tapes_worth_orders: 30,
          samples: 0,
          since_ms: null,
          complete: true,
          calibration,
        };
      }
      // paper sends nothing to an exchange: nothing is held, and cancels need no flag
      if (path === "/api/priority")
        return {
          fast_cancels: false,
          working: 0,
          hold: null,
          allowed_until_ms: null,
          reprice: "modify",
        };
      if (path === "/api/layouts") return this.layouts.list();
      if (path === "/api/xray") return this.xray.message();
      if (path === "/api/tilt") return this.tilt.view();
      if (path === "/api/rules") return this.rules.list();
      if (path === "/api/mcp") return this.mcp.view();
      // the person's own info API addresses: none in the sandbox (saving or testing one is the real desk's)
      if (path === "/api/read-endpoints") return { endpoints: [], default_budget: 600, max: 8 };
      if (path === "/api/import") return this.imports.list();
      if (path === "/api/desks") return this.desks.list();
      if (path === "/api/copy") return this.desks.copyAnswer();
      if (path === "/api/record/status") return this.recording.status();
      if (path === "/api/record/flow") return this.recording.flow(query);
      if (path === "/api/record/trades") return this.recording.trades(query);
      if (path === "/api/record/books") return this.recording.books(query);
      if (path === "/api/record/oi-profile")
        return this.recording.oiProfile(query);
      if (path === "/api/prefs") return this.prefs.view();
      if (path === "/api/flatten/config") return this.flattenView();
      if (path === "/api/exec-log")
        return this.execLogAnswer(query.get("limit"));
      return refuse(`${path}: ${SANDBOX_ONLY}`);
    }
    switch (path) {
      case "/api/select": {
        const m = this.market(body.coin);
        this.selected = m.coin;
        this.sendSelected();
        this.send(this.xrayMessage());
        if (this.top.isOn()) this.send(this.top.message());
        return { selected: m.coin };
      }
      case "/api/xray/config": {
        const done = this.xray.configure(body);
        this.send(this.xrayMessage());
        return done;
      }
      case "/api/xray/watch": {
        const done = this.xray.watch(body);
        this.send(this.xrayMessage());
        return done;
      }
      case "/api/xray/alert-next": {
        const done = this.xray.alertNext(body);
        this.send(this.xrayMessage());
        return done;
      }
      case "/api/xray/dossier": {
        const answer = this.xray.dossier(body);
        for (const push of this.xray.drainPushes()) this.send(push as Json);
        return answer;
      }
      case "/api/tilt/config": {
        const view = this.tilt.configure(body);
        this.send(this.stateMessage());
        return view;
      }
      case "/api/rules/save":
        return this.rulesAnswer(this.rules.save(body));
      case "/api/rules/remove":
        return this.rulesAnswer(this.rules.remove(body));
      case "/api/rules/pause":
        return this.rulesAnswer(this.rules.pause(body));
      case "/api/rules/enable":
        return this.rulesAnswer(this.rules.enable(body));
      case "/api/news/test":
        return this.news.test(body);
      case "/api/mcp/config":
        return this.mcp.config(body);
      case "/api/mcp/token":
      case "/api/mcp/rotate-token":
        return this.mcp.token();
      case "/api/keep-awake":
        return this.setKeepAwake(body);
      case "/api/record/size":
        return this.recording.size(body);
      case "/api/import/remove":
        return this.importRemove(body);
      case "/api/alerts":
        return this.priceAlerts.add(body);
      case "/api/alerts/remove":
        return this.priceAlerts.remove(body);
      case "/api/layouts/save":
        return this.layouts.save(body);
      case "/api/layouts/rename":
        return this.layouts.rename(body);
      case "/api/layouts/remove":
        return this.layouts.remove(body);
      case "/api/candles/watch": {
        // the body is read before anything else, as at the core: a width it does not serve is refused in serde's words
        const interval = candleWidth(body.interval);
        const side =
          typeof body.connection === "number"
            ? this.sides.get(body.connection)
            : undefined;
        if (side) {
          if (!body.coin) {
            side.watch = null;
            return { ok: true };
          }
          const m = this.market(body.coin);
          side.watch = { coin: m.coin, interval };
          // `history`: where the exchange download stands, as the core says it (the sandbox has its candles at once)
          side.out({
            t: "candles_init",
            coin: m.coin,
            interval,
            candles: this.candlesOf(m.coin, interval),
            history: "ready",
            error: null,
          });
          return { ok: true };
        }
        if (!body.coin) {
          this.candleWatch = null;
          return { ok: true };
        }
        const m = this.market(body.coin);
        this.candleWatch = { coin: m.coin, interval };
        this.send({
          t: "candles_init",
          coin: m.coin,
          interval,
          candles: this.candlesOf(m.coin, interval),
          history: "ready",
          error: null,
        });
        return { ok: true };
      }
      case "/api/radar/view": {
        const klass =
          body.class === "hip3" || body.class === "crypto" ? body.class : "all";
        this.radarFilter = {
          class: klass,
          min_volume_usd: Math.max(0, Number(body.min_volume_usd) || 0),
        };
        this.send(this.radarMessage());
        return { ok: true };
      }
      case "/api/pairs/watch": {
        // empty legs stop the chart, as at the core
        if (
          typeof body.leg_a !== "string" ||
          typeof body.leg_b !== "string" ||
          body.leg_a === "" ||
          body.leg_b === ""
        ) {
          this.pairWatch = null;
          this.send({ t: "pair_pulse_init", leg_a: "", leg_b: "", points: [] });
          return { ok: true };
        }
        const a = this.market(body.leg_a);
        const b = this.market(body.leg_b);
        if (a.coin === b.coin) refuse("the two legs must be different markets");
        const watch = {
          a: a.coin,
          b: b.coin,
          long: body.long_spread !== false,
          beta: Number(body.beta) > 0 ? Number(body.beta) : 1,
          points: [] as Json[],
        };
        const n = Math.min(a.hist.length, b.hist.length);
        for (let i = 0; i < n; i += 1) {
          const pa = a.hist[a.hist.length - n + i];
          const pb = b.hist[b.hist.length - n + i];
          watch.points.push(this.pairPoint(watch, pa.t, pa.mid, pb.mid));
        }
        this.pairWatch = watch;
        this.send({
          t: "pair_pulse_init",
          leg_a: a.coin,
          leg_b: b.coin,
          same_asset: a.group === b.group,
          long_spread: watch.long,
          beta: watch.beta,
          points: watch.points,
        });
        return { ok: true };
      }
      case "/api/impact":
        return this.impact(
          this.market(body.coin),
          body.is_buy !== false,
          Number(body.usd),
        );
      case "/api/cost/estimate":
        return this.estimateCost(body);
      case "/api/priority/allow":
        // the same half minute as the core gives; the sandbox holds nothing back in the first place
        return { until_ms: this.now + 30_000, working: 0 };
      case "/api/ticket/open": {
        // the mid when the ticket was opened: the core keeps it for the order's fills, the sandbox only answers it
        const m = this.market(body.coin);
        return { coin: m.coin, mid: this.bookMid(m), t_ms: this.now };
      }
      case "/api/risk":
        return this.riskSize(body);
      case "/api/size-pct":
        return this.sizePct(body);
      case "/api/venues":
        return this.venues(
          this.market(body.coin),
          body.is_buy !== false,
          Number(body.usd),
          body.taker === true,
        );
      case "/api/leverage": {
        const m = this.market(body.coin);
        if (m.spot)
          refuse(`${m.name} is a spot market: there is no leverage to set`);
        const value = Math.round(Number(body.leverage));
        if (!(value >= 1) || value > m.maxLeverage)
          refuse(`${m.name} allows 1x to ${m.maxLeverage}x`);
        const cross = m.isolatedOnly ? false : body.cross !== false;
        this.leverage.set(m.coin, { value, cross });
        return { coin: m.coin, leverage: value, cross, simulated: true };
      }
      case "/api/chase/start": {
        if (body.split === true) {
          const router = this.startRouter(body);
          return { id: router.id, venues: router.legs.map((leg) => leg.coin) };
        }
        return { id: this.startChase(body).id };
      }
      case "/api/demo": {
        const m = this.market(body.coin ?? this.selected);
        const chase = this.startChase({
          coin: m.coin,
          is_buy: true,
          usd: 1000,
          offset_ticks: -1,
          shield_enabled: true,
          zero_overfill: false,
        });
        return { id: chase.id, coin: m.coin, usd: 1000 };
      }
      case "/api/chase/take": {
        const id = Number(body.id);
        if (this.routers.some((candidate) => candidate.id === id))
          refuse(
            "a split order works on several venues: cancel it and send a taker order instead",
          );
        const chase =
          this.chases.find(
            (candidate) => candidate.id === id && !candidate.hidden,
          ) ?? refuse("no such Smart Maker order");
        if (chase.outcome) refuse("this order has already ended");
        chase.taking ??= "asked to take now";
        this.stepChase(chase);
        return { id, taking: true };
      }
      case "/api/chase/cancel": {
        // like the core: a task that is over stays over, and asking again changes nothing
        const id = Number(body.id);
        const router = this.routers.find((candidate) => candidate.id === id);
        if (router) {
          this.finishRouter(router, "canceled by user");
          return { id };
        }
        const chase =
          this.chases.find(
            (candidate) => candidate.id === id && !candidate.hidden,
          ) ?? refuse("no such chase");
        this.finishChase(chase, "canceled", "canceled by user");
        return { id };
      }
      case "/api/twap/start": {
        const twap = this.startTwap(body);
        return {
          id: twap.id,
          venues: twap.legs.map((leg) => leg.coin),
          slices: twap.slices,
          slice_interval_ms: Math.round(twap.intervalMs),
        };
      }
      case "/api/twap/preview":
        return this.twapPreview(body);
      case "/api/twap/cancel": {
        const id = Number(body.id);
        const twap =
          this.twaps.find((candidate) => candidate.id === id) ??
          refuse("no such TWAP");
        this.finishTwap(twap, "canceled", "canceled by user");
        return { id };
      }
      case "/api/entry/start":
      case "/api/entry/preview":
      case "/api/entry/cancel":
      case "/api/entry/move":
        return this.entries.request(path, body);
      case "/api/iceberg/start":
      case "/api/iceberg/cancel":
        return this.icebergs.request(path, body);
      case "/api/order/plan":
        return this.orderPlanOf(body);
      case "/api/pairs/stats":
        return this.pairStatsOf(body);
      case "/api/dismiss": {
        const id = Number(body.id);
        const listed =
          this.chases.filter((chase) => !chase.hidden).length +
          this.routers.length +
          this.twaps.length +
          this.pairs.length +
          this.ladders.length;
        const entry = this.entries.dismiss(id);
        this.chases = this.chases.filter(
          (chase) => chase.id !== id || !chase.outcome || chase.hidden,
        );
        this.twaps = this.twaps.filter(
          (twap) => twap.id !== id || !twap.outcome,
        );
        this.routers = this.routers.filter(
          (router) => router.id !== id || !router.outcome,
        );
        this.pairs = this.pairs.filter(
          (pair) => pair.id !== id || pair.finished === null,
        );
        this.ladders = this.ladders.filter(
          (ladder) => ladder.id !== id || ladder.finished === null,
        );
        this.chases = this.chases.filter(
          (chase) =>
            !chase.hidden ||
            this.twaps.some((twap) =>
              twap.legs.some((leg) => leg.chase === chase),
            ) ||
            this.routers.some((router) =>
              router.legs.some((leg) => leg.chase === chase),
            ) ||
            this.pairs.some(
              (pair) => pair.chase === chase || pair.closeChase === chase,
            ),
        );
        const left =
          this.chases.filter((chase) => !chase.hidden).length +
          this.routers.length +
          this.twaps.length +
          this.pairs.length +
          this.ladders.length;
        if (!entry && left === listed)
          refuse("only finished engines can be dismissed");
        return { ok: true };
      }
      case "/api/prefs": {
        const saved = this.prefs.save(
          body as { section?: unknown; value?: unknown },
        );
        if (saved.refusal) return refuse(saved.refusal);
        this.send({ t: "prefs", ...saved.view });
        return saved.view;
      }
      case "/api/onboarding/account":
        return this.bindAccount(body);
      case "/api/onboarding/agent":
        return this.makeAgent(body);
      case "/api/session":
        return this.session(body);
      case "/api/live/unlock":
        return this.liveUnlock(body);
      case "/api/live/lock":
        return this.liveLock();
      case "/api/accounts/preview":
        return this.accountPreview(body);
      case "/api/ladder/preview": {
        const grid = this.ladderGrid(body);
        const total = grid.levels.reduce((sum, level) => sum + level.usd, 0);
        return {
          levels: grid.levels.map((level) => ({
            px: level.px.toFixed(grid.m.d),
            sz: this.sz(grid.m, level.sz),
            usd: level.usd,
            dist_bps: level.distBps,
          })),
          total_usd: total,
          maker_fee_bps: grid.m.makerBps,
          fees_if_filled_usd: total * bps(grid.m.makerBps),
          reference: this.px(grid.m, grid.reference),
          risk: grid.risk,
        };
      }
      case "/api/ladder/start":
        return { id: this.startLadder(body).id };
      case "/api/ladder/move":
        return this.moveLadder(body);
      case "/api/ladder/pull":
      case "/api/ladder/cancel":
        return this.ladderEnd(body, path.endsWith("cancel"));
      case "/api/pairs/start":
        return { id: this.startPair(body).id };
      case "/api/pairs/close": {
        const pair = this.pairs.find(
          (candidate) => candidate.id === Number(body.id),
        );
        if (!pair) return refuse("no such pair");
        if (pair.finished !== null) refuse("this pair is already closed");
        this.closePair(
          pair,
          body.mode === "maker" ? "maker" : "taker",
          "closed by user",
        );
        return { id: pair.id };
      }
      case "/api/carry/preview":
        return this.carryPreview(body);
      case "/api/oneclick/arm":
        this.oneClick = Boolean(body.on);
        return { one_click: this.oneClick };
      case "/api/oneclick/order": {
        if (!this.oneClick)
          refuse(
            "1-click trading is off - unlock it in the order book header first",
          );
        const m = this.market(body.coin);
        const isBuy = body.is_buy !== false;
        const px = this.snap(m, Number(body.px));
        if (!(px > 0)) refuse("the price must be above zero");
        if (isBuy ? px >= m.ask : px <= m.bid)
          refuse("post-only order would cross the book: nothing was placed");
        let sz = this.lots(m, Number(body.usd) / px);
        if (!(sz * px >= MIN_ORDER_USD))
          refuse("Order must have minimum value of $10");
        if (sz * px > MAX_ORDER_USD)
          refuse(
            `the sandbox caps one order at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
          );
        if (m.spot && !isBuy && sz > (this.holdings.get(m.base!) ?? 0))
          refuse(`not enough ${m.base} to sell: there are no spot shorts`);
        const reduces = body.reduce_only === true;
        const held = this.positions.get(m.coin)?.szi ?? 0;
        if (reduces && (m.spot || held === 0 || held > 0 === isBuy))
          refuse("no position on this market to reduce on that side");
        if (reduces) sz = Math.min(sz, Math.abs(held));
        else this.tilt.gate(m.coin, isBuy, sz, sz * px);
        const rest = this.place(
          m,
          isBuy,
          px,
          sz,
          "manual",
          reduces,
          (qty, at) => void this.fill(m, isBuy, qty, at, "maker", "manual"),
          true,
        );
        this.log(
          "manual",
          "place",
          m.coin,
          `${this.side(isBuy)} ${this.sz(m, sz)} @ ${this.px(m, px)} Alo`,
          `resting oid ${rest.oid}`,
          this.net(),
        );
        return { ok: true };
      }
      case "/api/oneclick/cancel-level": {
        const m = this.market(body.coin);
        const px = this.snap(m, Number(body.px));
        const mine = [...this.rests.values()].filter(
          (rest) => rest.coin === m.coin && rest.px === px,
        );
        if (mine.length === 0) refuse("no order of yours at this price");
        const stopped: string[] = [];
        for (const rest of mine) {
          const ended = rest.manual ? null : this.stopTaskOf(rest.oid);
          if (ended) stopped.push(ended);
          else this.cancelRest(rest, "manual");
        }
        return { canceled: mine.length, ...(stopped.length > 0 ? { stopped } : {}) };
      }
      case "/api/orders/cancel":
        return this.cancelOrder(this.market(body.coin), Number(body.oid));
      case "/api/orders/move":
        return this.moveOrder(
          this.market(body.coin),
          String(body.kind),
          Number(body.px),
          Number(body.oid),
        );
      case "/api/positions/stop": {
        const m = this.market(body.coin);
        const pos =
          this.positions.get(m.coin) ?? refuse("no position on this market");
        const stop = this.stopFor(m.coin);
        const cover = body.cover === true;
        const held = Math.abs(pos.szi);
        // what the stop closes now: all of a position's stop, the size a task's stop was placed for
        const grows = cover && !!stop && !stop.positionStop && stop.sz < held;
        const levels = this.stopCfg(body, {
          isLong: pos.szi > 0,
          price: null,
        });
        if (cover && !levels) {
          // Cover all, like the core: the stop closes the whole position from now on, at the price it stands at
          const armed =
            stop ??
            refuse("this position has no exchange stop to widen: set one first");
          this.armStop(
            armed.id,
            m,
            {
              stop_pct: null,
              stop_px: armed.sl?.trigger ?? armed.cfg.stop_px,
              tp_pct: null,
              tp_px: null,
            },
            true,
            held,
          );
          return { id: armed.id, covered: grows };
        }
        const cfg = levels ?? refuse("enter a stop distance or a stop price");
        if (cfg.stop_px !== null) {
          const problem =
            pos.szi > 0 ? cfg.stop_px >= m.mid : cfg.stop_px <= m.mid;
          if (problem)
            refuse(
              `a ${pos.szi > 0 ? "long" : "short"}'s stop must stay ${pos.szi > 0 ? "below" : "above"} the price: it would fire at once`,
            );
        }
        const id = stop?.id ?? this.nextId++;
        // like the core: a stop that was already there is moved ("moved": true), a new one is just placed. A task's stop keeps the size it was placed for
        // unless the request says `cover` (Move stop on the row of the position): then it is the position's
        const whole = !stop || stop.positionStop || cover;
        const moved = this.armStop(id, m, cfg, whole, whole ? held : 0);
        return {
          id,
          ...(moved ? { moved: true } : {}),
          ...(cover ? { covered: grows } : {}),
        };
      }
      case "/api/positions/breakeven": {
        const m = this.market(body.coin);
        const pos =
          this.positions.get(m.coin) ?? refuse("no position on this market");
        // the entry plus the round-trip fees as the core takes them (the way out: the account's taker rate, a stop carries no builder code; the way
        // in: what the opening fills paid, a taker fill when that is not known): the price that pays them, rounded on the tick grid toward profit.
        // The preview (GET /api/positions/breakeven, ./stageC.ts) shows this very stop.
        const quote = this.stageC.breakeven(m.coin);
        if (!quote.ok)
          refuse(quote.problem ?? "no breakeven stop is possible now");
        const level = quote.stop_px;
        const buffer = quote.buffer_bps;
        const stop = this.stopFor(m.coin);
        const id = stop?.id ?? this.nextId++;
        const moved = this.armStop(
          id,
          m,
          { stop_pct: null, stop_px: level, tp_pct: null, tp_px: null },
          stop ? stop.positionStop : true,
          Math.abs(pos.szi),
        );
        return {
          id,
          ...(moved ? { moved: true } : {}),
          stop_px: level,
          buffer_bps: buffer,
          entry_px: pos.entry,
          round_trip_bps: quote.round_trip_bps,
          fee_tier: quote.fee_tier,
        };
      }
      case "/api/positions/flatten": {
        // one market's position closed at once, as FLATTEN ALL closes each one: a reduce-only IOC for all of it
        const m = this.market(body.coin);
        const pos =
          this.positions.get(m.coin) ?? refuse("no position on this market");
        this.take(m, pos.szi < 0, Math.abs(pos.szi), "manual", "reduce-only");
        return { ok: true };
      }
      case "/api/positions/close": {
        const m = this.market(body.coin);
        const pos =
          this.positions.get(m.coin) ?? refuse("no position on this market");
        const fraction =
          body.fraction === undefined || body.fraction === null
            ? 1
            : Number(body.fraction);
        const maker = body.maker === true;
        // a maker rests at its own side of the touch, a taker goes through the other one: valued where the order is priced
        const size = closeSizeOf(
          pos.szi,
          fraction,
          m,
          pos.szi > 0 ? (maker ? m.ask : m.bid) : maker ? m.bid : m.ask,
          maker,
          refuse,
        );
        // a maker close is a reduce-only Smart Maker and answers its id; a taker's is an IOC and answers the size
        if (maker)
          return {
            id: this.newChase(m, pos.szi < 0, size, "", { reduceOnly: true })
              .id,
          };
        this.take(m, pos.szi < 0, size, "manual", "reduce-only");
        return { size: this.sz(m, size) };
      }
      case "/api/order/market":
        return this.marketOrder(body);
      case "/api/order/limit":
        return this.limitOrder(body);
      case "/api/orders/cancel-last":
        return this.cancelLast(body);
      case "/api/positions/chase-exit":
        return this.chaseExit(body);
      case "/api/positions/chase-close":
      case "/api/positions/reverse":
      case "/api/positions/bulk":
      case "/api/positions/stress":
      case "/api/basket":
        return this.positionsSim.request(path, body);
      case "/api/positions/protect":
        return this.protect(
          this.market(body.coin),
          body.protect as ProtectConfig | null,
        );
      case "/api/cancel-all": {
        this.proposals.clear("CANCEL ALL");
        this.holdAgentsAfter("CANCEL ALL");
        const epoch = this.panicBegin("CANCEL ALL");
        this.rules.pauseAll("CANCEL ALL");
        // the rules and the state go out together: the Shield says PAUSED in the very next state
        this.send({ t: "rules", ...this.rules.view() });
        return { ...(this.cancelAll(null) as object), epoch };
      }
      case "/api/cancel-market":
        return this.cancelAll(this.market(body.coin).coin);
      case "/api/flatten-all": {
        this.proposals.clear("FLATTEN ALL");
        this.holdAgentsAfter("FLATTEN ALL");
        const epoch = this.panicBegin("FLATTEN ALL");
        this.rules.pauseAll("FLATTEN ALL");
        this.send({ t: "rules", ...this.rules.view() });
        // not said: the saved choice (Unwind spot carry legs)
        const done = {
          ...(this.flattenAll(
            typeof body.sell_spot === "boolean"
              ? body.sell_spot
              : this.flat.unwind,
            this.flat.thin,
          ) as object),
          epoch,
        };
        this.flattenVerdict();
        return done;
      }
      case "/api/flatten/config":
        return this.flattenConfig(body);
      case "/api/flatten/force":
        return this.flattenForce();
      case "/api/guard/watch": {
        const m = this.market(body.coin);
        if (body.on === false) {
          this.guardWatch = this.guardWatch.filter(
            (watch) => watch.coin !== m.coin,
          );
        } else {
          if (m.spot)
            refuse(
              `${m.name} is a spot market: the guard watches a perp against its oracle`,
            );
          if (!this.guardWatch.some((watch) => watch.coin === m.coin))
            this.guardWatch.push({
              coin: m.coin,
              samples: 0,
              oracleStop: null,
            });
        }
        return { watched: this.guardWatch.map((watch) => watch.coin) };
      }
      case "/api/guard/config": {
        // the thresholds in force sent back while WEEKEND STRICT stands in: the switches only;
        // sent while it does not, they ask for it (ON); anything else is the user's own (ON ends)
        const w = this.guardWeekend;
        const next = { ...this.guardConfig };
        for (const key of Object.keys(next) as (keyof GuardConfig)[]) {
          const value = body[key];
          if (typeof value === typeof next[key])
            (next as Record<string, unknown>)[key] = value;
        }
        const switches = {
          auto_cancel: next.auto_cancel,
          protective_mode: next.protective_mode,
        };
        if (this.guardProfileOf(next) === "weekend_strict")
          this.setGuard(
            { ...this.guardConfig, ...switches },
            w.strict ? w.mode : "on",
            w.start,
            w.end,
          );
        else
          this.setGuard(next, w.mode === "on" ? "off" : w.mode, w.start, w.end);
        return this.guardAnswer();
      }
      case "/api/guard/profile": {
        const key = body.profile as GuardProfile;
        if (!(key in GUARD_PROFILES)) refuse("unknown protection profile");
        const w = this.guardWeekend;
        const own = this.guardConfig;
        if (key === "weekend_strict") this.setGuard(own, "on", w.start, w.end);
        else
          this.setGuard(
            {
              ...GUARD_PROFILES[key],
              auto_cancel: own.auto_cancel,
              protective_mode: own.protective_mode,
            },
            w.mode === "on" ? "off" : w.mode,
            w.start,
            w.end,
          );
        return this.guardAnswer();
      }
      case "/api/guard/weekend":
        return this.setWeekend(body);
      case "/api/guard/drill": {
        const m = this.market(body.coin);
        this.event(this.guardEvents, "drill", `${m.name}: test alert`);
        this.alert("critical", m.coin, "DRILL - test alert");
        return { ok: true };
      }
      case "/api/guard/oracle-stop": {
        const m = this.market(body.coin);
        const px = Number(body.stop_px);
        const known = this.guardWatch.find(
          (candidate) => candidate.coin === m.coin,
        );
        if (!(px > 0)) {
          if (known) known.oracleStop = null;
          return { ok: true };
        }
        const pos =
          this.positions.get(m.coin) ?? refuse("no position on this market");
        if (m.spot || !(m.oracle > 0))
          refuse("no oracle price for this market yet - select it and retry");
        // the stop is judged against the oracle: one on the wrong side would fire on the next context. The market is watched from now on, even when this is refused
        const watch = known ?? { coin: m.coin, samples: 0, oracleStop: null };
        if (!known) this.guardWatch.push(watch);
        if (pos.szi > 0 && px >= m.oracle)
          refuse(
            `a stop for a long must be below the oracle price (${this.px(m, m.oracle)})`,
          );
        if (pos.szi < 0 && px <= m.oracle)
          refuse(
            `a stop for a short must be above the oracle price (${this.px(m, m.oracle)})`,
          );
        watch.oracleStop = {
          is_long: pos.szi > 0,
          stop_px: this.snap(m, px),
          manual: true,
        };
        return { ok: true };
      }
      case "/api/dms":
        this.dmsEnabled = Boolean(body.on);
        return { enabled: this.dmsEnabled, unavailable: null };
      case "/api/drill/reconnect":
        this.feedDownUntil = this.now + 3000;
        return { hold_ms: 3000 };
      case "/api/diagnostics":
        return { text: this.diagnostics() };
      case "/api/extensions/status":
      case "/api/extensions/reload":
        // the sandbox reads no module folder: a reload finds what was there, nothing
        return this.extensionsStatus();
      case "/api/extensions/self-test":
        return this.extensionsSelfTest();
      case "/api/extensions/config":
        if (body.webhook !== undefined || body.webhook_window_s !== undefined)
          return refuse(NO_WEBHOOK);
        return refuse(`${NEEDS_THE_DESK[path]}: ${SANDBOX_ONLY}`);
      case "/api/extensions/rotate-hook-secret":
        return refuse(NO_WEBHOOK);
      case "/api/desks/start":
        return this.desksChanged(this.desks.start(body));
      case "/api/desks/stop":
        return this.desksChanged(this.desks.stop(body));
      case "/api/copy/config":
        return this.desks.copyConfig(body);
      case "/api/copy/start":
        return this.desksChanged(this.desks.copyStart());
      case "/api/copy/stop":
        return this.desksChanged(this.desks.copyStop());
      case "/api/copy/preview":
        return this.desks.preview(body);
      case "/api/copy/flatten-all":
        return this.desksChanged(this.desks.flattenAll());
      case "/api/accounts/overview":
        return this.accountsOverview();
      case "/api/window/browser":
        return refuse(NO_WINDOW);
      case "/api/markets/refresh":
        // the sandbox lists a fixed set of markets: the read finds the same ones (a test names a new listing with `mangleAnswer`)
        this.send(this.marketsMessage());
        // `read_ms` is how long the read took: the sandbox reads nothing, so a round figure of a quick read
        return {
          markets: this.markets.length,
          added: [],
          added_coins: [],
          removed: [],
          read_ms: 180,
        };
      case "/api/onboarding/check":
        // the simulated account is approved when one is bound; with none there is nothing to read
        return {
          account: this.bound,
          agent: this.bound ? SANDBOX_AGENT : null,
          agent_approved: this.bound ? true : null,
          fee_approved: this.bound ? true : null,
        };
      case "/api/window/notifications": {
        // the choice is kept (the real desk writes it to kerf.toml) and said in the hello that follows, as the real core does
        const mode = (body as { mode?: unknown }).mode;
        if (mode !== "off" && mode !== "critical" && mode !== "all")
          return refuse("unknown notification mode: off, critical or all");
        this.notifyMode = mode;
        const hello = this.hello();
        this.send(hello);
        return { mode, window: (hello as { window: unknown }).window };
      }
      case "/api/window/notifications/test":
        // the core's own answer for a desk with no window of its own
        return refuse(
          "System notifications come from the KERF window. This desk runs without one (a browser tab or headless).",
        );
      case "/api/window/show":
        // the core's own answer for a desk shown in a browser tab
        return refuse("this desk has no window of its own", 409);
      case "/api/quit":
        this.cancelAll(null);
        this.stopped = true;
        // the real engine says it to every window on the socket before it answers the one that asked
        this.send({ t: "engine_quit" });
        return { stopping: true };
      default:
        return refuse(
          `${NEEDS_THE_DESK[path] ?? path.replace("/api/", "")}: ${SANDBOX_ONLY}`,
        );
    }
  }

  /** An answer of the rule routes: the rules as they are now, and the push that follows. */
  private rulesAnswer(view: unknown): unknown {
    this.send({ t: "rules", ...this.rules.view() });
    return view;
  }

  /** `POST /api/keep-awake`: a page cannot keep a computer awake; the switch says so and stays off. */
  private setKeepAwake(body: Json): unknown {
    if (typeof body.on !== "boolean") refuse("missing field `on`");
    if (body.on === true)
      refuse(
        "Keep Awake is not available in the browser sandbox: a web page cannot keep a computer awake. The desk (kerf.exe) does it.",
      );
    this.keepAwake = {
      ...this.keepAwake,
      on: false,
      display: body.display === true ? false : this.keepAwake.display,
    };
    return this.keepAwake;
  }

  /** `POST /api/import?name=&format=`: the raw file is the body; a refusal has the desk's words. */
  private importFile(query: URLSearchParams, raw: Uint8Array): unknown {
    try {
      return {
        dataset: this.imports.import(
          query.get("name") ?? "imported",
          query.get("format"),
          raw,
        ),
      };
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
  }

  private importRemove(body: Json): unknown {
    try {
      return { datasets: this.imports.remove(String(body.id ?? "")) };
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
  }

  /** `POST /api/extensions/status`: the automation API as the sandbox has it, switched off. */
  private extensionsStatus(): Json {
    return {
      enabled: false,
      listening: "sandbox",
      max_order_usd: 5000,
      allowed_coins: [],
      trade_token: null,
      read_token: null,
      trade_token_file: "kerf-ext.token",
      read_token_file: "kerf-ext-read.token",
      base_url: "http://127.0.0.1:8787/api/ext/v1",
      clients: 0,
      requests: 0,
      refused: 0,
      signals_remembered: 0,
      schema: "kerf.ext.v1",
      events: [
        "fill",
        "markout",
        "toxic_retreat",
        "guard_trip",
        "radar_signal",
        "funding_flip",
        "alert",
      ],
      limits: {
        read_per_s: 20,
        read_burst: 40,
        trade_per_s: 5,
        trade_burst: 10,
        max_streams: 16,
        signal_ttl_s: 600,
        heartbeat_ms: 15000,
      },
      activity: [],
      extensions: { dirs: ["memory only"], modules: [] },
      webhook: {
        enabled: false,
        url: "http://127.0.0.1:8787/api/hook/v1/signals",
        secret: null,
        secret_file: "kerf-hook.secret",
        window_s: 30,
        window_range_s: [5, 300],
        per_s: 2,
        burst: 5,
        body_limit: 65536,
        accepted: 0,
        refused: 0,
      },
    };
  }

  /** `POST /api/extensions/self-test`: what the core answers while the API is off, which in the sandbox it always is. */
  private extensionsSelfTest(): Json {
    return {
      ok: false,
      status: "OFF",
      listening: "sandbox",
      clients: 0,
      modules: { loaded: 0, enabled: 0, errors: 0 },
      checks: [
        {
          name: "Gateway",
          ok: false,
          detail: "the API is off - switch it on above",
        },
      ],
    };
  }

  /** The simulated paper account: the balance plus what the positions earned and hold, at the marks now. */
  /**
   * The weight a desk doing what this sandbox does would spend in a minute, against the 1200 Hyperliquid allows an address: the market's
   * contexts once a minute (20), the account's perp and spot state every 5 s (2 + 2, as read_account does), and one per exchange action.
   */
  private ipWeight(): { weight_60s: number; weight_cap: number; by_kind: { kind: string; weight: number; requests: number }[] } {
    const since = this.now - 60_000;
    this.actionTimes = this.actionTimes.filter((t) => t > since);
    const actions = this.actionTimes.length;
    const by_kind = [
      { kind: "spotClearinghouseState", weight: 24, requests: 12 },
      { kind: "clearinghouseState", weight: 24, requests: 12 },
      { kind: "metaAndAssetCtxs", weight: 20, requests: 1 },
      ...(actions > 0 ? [{ kind: "order", weight: actions, requests: actions }] : []),
    ].sort((a, b) => b.weight - a.weight);
    return { weight_60s: by_kind.reduce((sum, k) => sum + k.weight, 0), weight_cap: 1200, by_kind };
  }

  private paperAccount(): {
    value: number;
    unrealized: number;
    realized: number;
    margin: number;
    free: number;
  } {
    let unrealized = 0;
    let realized = 0;
    let margin = 0;
    for (const [coin, pos] of this.positions) {
      const m = this.byCoin.get(coin)!;
      const mark = this.bookMid(m);
      unrealized += (mark - pos.entry) * pos.szi;
      realized += pos.realized;
      margin +=
        (Math.abs(pos.szi) * mark) /
        ((this.leverageOf(m) as { value: number }).value || 1);
    }
    // the collateral of the account's mode: the perps balance of a paper session, or (unified) the spot USDC that backs every perp
    const value =
      (this.unified ? this.usdc : PAPER_BALANCE_USD) + realized + unrealized;
    return {
      value,
      unrealized,
      realized,
      margin,
      free: Math.max(0, value - margin),
    };
  }

  /**
   * Puts the simulated core into the Unified account profile of a live account whose collateral sits in spot (perps account value 0.0, spot USDC
   * `spotUsdc`, a position's margin held on the spot USDC, no liquidation price, `account.balance.effective` "unified"), or takes it out.
   * An account is bound (the preset one) so the header and Setup read it. The default sandbox is never in this profile: only a test or a screenshot asks.
   */
  useUnifiedProfile(on = true, spotUsdc = UNIFIED_SPOT_USDC): void {
    this.unified = on;
    this.usdc = on ? spotUsdc : 10_000;
    if (on && !this.bound) this.bound = SANDBOX_PRESET_ACCOUNT;
    this.send(this.hello());
    this.dirty = true;
  }

  /** What a unified account's `state.account` says: the mode, the one balance and its holds. Null (the sandbox's `unknown`) outside the profile. */
  private unifiedAccountJson(usdcHold: number): Json | null {
    if (!this.unified) return null;
    const { value, margin, free } = this.paperAccount();
    return {
      mode: "unified",
      mode_label: "Unified",
      balance: {
        mode: "unified",
        effective: "unified",
        collateral_usd: value,
        available_usd: free,
        perps_value_usd: 0,
        per_dex: [],
        spot: [
          {
            coin: "USDC",
            token: 0,
            total: this.usdc,
            hold: margin + usdcHold,
            entry_ntl: this.usdc,
          },
        ],
        spot_usdc_available: free,
        perps_available: free,
        portfolio_margin_ratio: null,
        note: "Unified account: one balance per collateral token, shared by spot and every perp dex. Hyperliquid reports the perps account value as 0.0 and no liquidation price for a position.",
      },
    };
  }

  /** The list of desks changed: the page hears it now, not with the next push. */
  private desksChanged(answer: unknown): unknown {
    this.send(this.desks.message());
    return answer;
  }

  /** The desk on screen as a row of the desks list: the simulated paper account and what it works. */
  private shownDesk(): Omit<DeskSummary, "copy_lead"> {
    const { value, unrealized } = this.paperAccount();
    const positions = [...this.positions].map(([coin, pos]) => {
      const m = this.byCoin.get(coin)!;
      return {
        coin,
        szi: this.sz(m, pos.szi),
        upnl: (this.bookMid(m) - pos.entry) * pos.szi,
      };
    });
    return {
      address: SANDBOX_ACCOUNT,
      name: SANDBOX_ACCOUNT_NAME,
      shown: true,
      account: SANDBOX_ACCOUNT,
      network: "mainnet",
      exec_mode: "paper",
      active: this.inspect().running,
      account_value: value,
      upnl: unrealized,
      positions,
      ws_connected: this.now >= this.feedDownUntil,
    };
  }

  /** `/api/accounts/overview`: the sandbox's one account, a simulated paper account, with figures from the simulated positions. */
  private accountsOverview(): unknown {
    const { value, unrealized, margin, free } = this.paperAccount();
    return {
      accounts: [
        {
          address: SANDBOX_ACCOUNT,
          name: SANDBOX_ACCOUNT_NAME,
          selected: true,
          // the perps wallet as `clearinghouseState` reads it: a unified account's is 0.0 while its collateral sits in spot
          account_value: this.unified ? 0 : value,
          margin_used: margin,
          withdrawable: this.unified ? 0 : free,
          positions: this.positions.size,
          unrealized_pnl: unrealized,
          spot_usdc: this.usdc,
          error: null,
        },
      ],
      skipped: 0,
      read_ms: this.now,
      scope:
        "simulated figures of the sandbox's paper account. The desk reads validator perps and spot USDC from Hyperliquid; HIP-3 dexes show for the active account",
    };
  }

  /**
   * `POST /api/order/market`: an IOC through the touch, capped by a slippage cap (default 50 bps, 1 to 500). The words
   * are the core's (crates/kerf/src/core_market.rs); the sandbox fills it at the touch at once, which is all a simulated
   * book can say of a fill.
   */
  private marketOrder(body: Json): unknown {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    const cap =
      body.slippage_bps === undefined || body.slippage_bps === null
        ? 50
        : Number(body.slippage_bps);
    if (!(Number.isFinite(cap) && cap >= 1 && cap <= 500))
      refuse("the slippage cap is 1 to 500 bps");
    const reduceOnly = body.reduce_only === true;
    if (m.spot && reduceOnly)
      refuse("a spot order cannot be reduce-only: sell the tokens you hold");
    // an order that only takes exposure off is never held back by stale data
    const reduces = reduceOnly || (m.spot && !isBuy);
    if (!reduces && this.now < this.feedDownUntil)
      refuse(
        `${m.name}: market data is stale (reconnect drill: market data paused) - new orders wait until it is live again`,
      );
    const mid = this.bookMid(m);
    const coins = Number(body.size);
    const usd = Number(body.usd);
    let size =
      coins > 0 && Number.isFinite(coins)
        ? this.lots(m, coins)
        : usd > 0 && Number.isFinite(usd)
          ? sizeForUsd(usd, mid, m.szDecimals)
          : refuse("enter a size");
    if (!(size > 0)) refuse("the size rounds to zero on this market's lot");
    const pos = this.positions.get(m.coin);
    if (reduceOnly) {
      const against = pos !== undefined && pos.szi > 0 !== isBuy;
      if (!pos || !against)
        return refuse("no position on this market to reduce on that side");
      size = Math.min(size, Math.abs(pos.szi));
    }
    const notional = size * mid;
    // Hyperliquid takes an order under $10 only when it closes the whole position
    const closesAll =
      reduceOnly && pos !== undefined && size === Math.abs(pos.szi);
    if (notional < MIN_ORDER_USD && !closesAll)
      refuse("order must be worth at least $10");
    if (notional > MAX_ORDER_USD)
      refuse(
        `the sandbox caps one order at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
      );
    if (m.spot && isBuy && size * m.ask > this.usdc)
      refuse(`not enough USDC on spot: $${this.usdc.toFixed(2)} free`);
    if (m.spot && !isBuy && size > (this.holdings.get(m.base!) ?? 0) + 1e-9)
      refuse(
        `only ${this.sz(m, this.lots(m, this.holdings.get(m.base!) ?? 0))} ${m.base} free to sell: there are no spot shorts`,
      );
    if (!reduceOnly) this.tilt.gate(m.coin, isBuy, size, notional);
    // the limit is the touch moved by the cap, away from the book, on the tick grid
    const through = (isBuy ? m.ask : m.bid) * (1 + (isBuy ? 1 : -1) * bps(cap));
    const limit = Number(
      (
        (isBuy
          ? Math.ceil(through / m.tick - 1e-9)
          : Math.floor(through / m.tick + 1e-9)) * m.tick
      ).toFixed(m.d),
    );
    this.take(
      m,
      isBuy,
      size,
      "manual",
      reduceOnly
        ? `reduce-only, cap ${this.px(m, limit)}`
        : `cap ${this.px(m, limit)}`,
    );
    return {
      coin: m.coin,
      side: isBuy ? "buy" : "sell",
      size: this.sz(m, size),
      limit_px: this.px(m, limit),
      slippage_bps: cap,
      notional_usd: notional,
      reduce_only: reduceOnly,
    };
  }

  /**
   * `POST /api/order/limit`, the ticket's Limit: the checks of a market order, and the question about a price that looks like a slip
   * (crates/kerf/src/core_market.rs `limit_order`). Through the touch it takes what the touch shows; the rest of it waits at its price.
   */
  private limitOrder(body: Json): unknown {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    const typed = Number(body.px);
    if (!(typed > 0 && Number.isFinite(typed)))
      refuse("enter a price above zero");
    const usd = Number(body.usd);
    const coins = Number(body.size);
    const inCoins = coins > 0 && Number.isFinite(coins);
    if (!inCoins && !(usd > 0 && Number.isFinite(usd))) refuse("enter a size");
    const reduceOnly = body.reduce_only === true;
    if (m.spot && reduceOnly)
      refuse("a spot order cannot be reduce-only: sell the tokens you hold");
    const pos = this.positions.get(m.coin);
    if (reduceOnly && (!pos || pos.szi > 0 === isBuy))
      refuse("no position on this market to reduce on that side");
    if (!(reduceOnly || (m.spot && !isBuy)) && this.now < this.feedDownUntil)
      refuse(
        `${m.name}: market data is stale (reconnect drill: market data paused) - new orders wait until it is live again`,
      );
    // on the grid, never at a worse price than the one typed
    const px = Number(
      (
        (isBuy
          ? Math.floor(typed / m.tick + 1e-9)
          : Math.ceil(typed / m.tick - 1e-9)) * m.tick
      ).toFixed(m.d),
    );
    if (!(px > 0)) refuse("the price is below one tick of this market");
    const touch = isBuy ? m.ask : m.bid;
    const crosses = isBuy ? px >= touch : px <= touch;
    if (body.post_only === true && crosses)
      refuse(
        `a post-only ${isBuy ? "buy" : "sell"} at ${this.px(m, px)} would fill at once: the best ${isBuy ? "ask" : "bid"} is ${this.px(m, touch)}. Set a ${isBuy ? "lower" : "higher"} price, or switch Post only off`,
      );
    const mid = this.bookMid(m);
    const slip = limitSlip(isBuy, px, { bid: m.bid, ask: m.ask, mid });
    if (slip && body.far_ok !== true)
      refuse(
        slip.through
          ? `${FAR_PRICE}a ${isBuy ? "buy" : "sell"} at ${this.px(m, px)} is ${slip.pct.toFixed(1)} % through the best ${isBuy ? "ask" : "bid"} (${this.px(m, touch)}): it would fill at once, at any price up to it`
          : `${FAR_PRICE}${this.px(m, px)} is ${slip.pct.toFixed(1)} % ${slip.above ? "above" : "below"} the market (${this.px(m, mid)})`,
      );
    const worthAt = sizingPrice(isBuy, px, { bid: m.bid, ask: m.ask, mid });
    let size = inCoins ? this.lots(m, coins) : sizeForUsd(usd, worthAt, m.szDecimals);
    if (!(size > 0)) refuse("the size rounds to zero on this market's lot");
    if (reduceOnly) size = Math.min(size, Math.abs(pos!.szi));
    const notional = size * worthAt;
    if (
      size * px < MIN_ORDER_USD &&
      !(reduceOnly && size === Math.abs(pos!.szi))
    )
      refuse("order must be worth at least $10");
    if (notional > MAX_ORDER_USD)
      refuse(
        `the sandbox caps one order at $${MAX_ORDER_USD.toLocaleString("en-US")}`,
      );
    if (m.spot && isBuy && notional > this.usdc)
      refuse(`not enough USDC on spot: $${this.usdc.toFixed(2)} free`);
    if (m.spot && !isBuy && size > (this.holdings.get(m.base!) ?? 0) + 1e-9)
      refuse(`not enough ${m.base} to sell: there are no spot shorts`);
    if (!reduceOnly) this.tilt.gate(m.coin, isBuy, size, notional);
    if (crosses) {
      this.take(
        m,
        isBuy,
        size,
        "manual",
        `limit ${this.px(m, px)}${reduceOnly ? " reduce-only" : ""}`,
      );
    } else {
      const rest = this.place(
        m,
        isBuy,
        px,
        size,
        "manual",
        reduceOnly,
        (qty, at) => void this.fill(m, isBuy, qty, at, "maker", "manual"),
        true,
      );
      this.log(
        "manual",
        "place",
        m.coin,
        `${this.side(isBuy)} ${this.sz(m, size)} @ ${this.px(m, px)} ${body.post_only === true ? "Alo" : "Gtc"}`,
        `resting oid ${rest.oid}`,
        this.net(),
      );
    }
    return {
      coin: m.coin,
      side: isBuy ? "buy" : "sell",
      size: this.sz(m, size),
      px: this.px(m, px),
      notional_usd: notional,
      post_only: body.post_only === true,
      crosses,
      reduce_only: reduceOnly,
    };
  }

  /**
   * `POST /api/orders/cancel-last`: the newest resting order, on one market or on any. Exchange stops and take-profits
   * are protection, never "the last order". An order a task works stops that task, as a cancel from the orders table does.
   */
  private cancelLast(body: Json): unknown {
    const coin =
      typeof body.coin === "string" && body.coin !== "" ? body.coin : null;
    const mine = this.ordersJson().filter(
      (order) =>
        order.tpsl === undefined &&
        order.trigger_px === undefined &&
        (coin === null || order.coin === coin),
    );
    const last = mine[0];
    if (!last)
      refuse(
        coin === null
          ? "no resting order to cancel"
          : `no resting order on ${this.byCoin.get(coin)?.name ?? coin} to cancel`,
      );
    const m = this.byCoin.get(last.coin as string)!;
    const oid = last.oid as number;
    const owner = String(last.owner);
    const rest = this.rests.get(oid);
    let routed: string | undefined;
    if (this.entries.cancelOrder(oid)) routed = "entry stopped";
    else if (rest?.manual) this.cancelRest(rest, "manual");
    else {
      const id = Number(owner.slice(owner.indexOf("#") + 1));
      const chase = owner.startsWith("chase#")
        ? this.chases.find(
            (candidate) =>
              candidate.id === id && !candidate.hidden && !candidate.outcome,
          )
        : undefined;
      const twap = owner.startsWith("twap#")
        ? this.twaps.find(
            (candidate) => candidate.id === id && !candidate.outcome,
          )
        : undefined;
      const ladder = owner.startsWith("ladder#")
        ? this.ladders.find(
            (candidate) => candidate.id === id && candidate.finished === null,
          )
        : undefined;
      const level = ladder?.levels.find(
        (candidate) => candidate.rest?.oid === oid,
      );
      if (chase) {
        this.finishChase(chase, "canceled", "canceled by user");
        routed = `Smart Maker #${id} stopped`;
      } else if (twap) {
        this.finishTwap(twap, "canceled", "canceled by user");
        routed = `Passive TWAP #${id} stopped`;
      } else if (ladder && level) {
        this.cancelRest(level.rest, owner);
        level.state = "canceled";
        routed = `ladder #${id}: level canceled`;
      } else this.cancelOrder(m, oid);
    }
    return {
      oid,
      coin: m.coin,
      name: m.name,
      side: last.is_buy ? "buy" : "sell",
      px: last.px,
      owner,
      ...(routed ? { routed } : {}),
    };
  }

  /**
   * `POST /api/positions/chase-exit`: part or all of a position closed by a reduce-only Smart Maker that follows the touch
   * until it is filled or canceled. It never goes to market: no taker fee, no slippage, and no promise of a fill.
   */
  private chaseExit(body: Json): unknown {
    const m = this.market(body.coin);
    const maxChase =
      body.max_chase_bps === undefined || body.max_chase_bps === null
        ? 10_000
        : Number(body.max_chase_bps);
    if (!(Number.isFinite(maxChase) && maxChase >= 1 && maxChase <= 10_000))
      refuse("the chase limit is between 1 and 10000 bps");
    if (m.spot)
      refuse(
        `CHASE EXIT closes a perp position: ${m.name} is a spot pair - sell it with Smart Maker`,
      );
    const exiting = this.chases.some(
      (chase) =>
        this.chaseExits.has(chase.id) &&
        chase.coin === m.coin &&
        !chase.outcome,
    );
    if (exiting || this.positionsSim.passiveCloseOn(m.coin))
      refuse(
        "a passive close is already working on this market: cancel it first",
      );
    const pos =
      this.positions.get(m.coin) ?? refuse("no position on this market");
    const fraction =
      body.fraction === undefined || body.fraction === null
        ? 1
        : Number(body.fraction);
    if (!(fraction > 0 && fraction <= 1))
      refuse("close between 1% and 100% of the position");
    const held = Math.abs(pos.szi);
    const size = fraction >= 1 ? held : this.lots(m, held * fraction);
    if (!(size > 0)) refuse("the position is too small to split - close 100%");
    const isBuy = pos.szi < 0;
    const px = Math.min(isBuy ? m.bid : m.ask, this.bookMid(m));
    const notional = size * px;
    if (size < held && notional < MIN_ORDER_USD)
      refuse(
        `${(fraction * 100).toFixed(0)}% of this position is $${notional.toFixed(2)}: Hyperliquid refuses a partial close under $10 - close 100% at market (allowed below $10) or a larger share`,
      );
    if (notional < MIN_ORDER_USD)
      refuse(
        `this close is $${notional.toFixed(2)}: a maker order under $10 cannot rest on Hyperliquid - close 100% at market (allowed below $10)`,
      );
    const chase = this.newChase(m, isBuy, size, "", {
      reduceOnly: true,
      maxChaseBps: maxChase,
    });
    this.chaseExits.add(chase.id);
    this.log(
      chase.owner,
      "close",
      m.coin,
      `CHASE EXIT: ${isBuy ? "buy" : "sell"} ${this.sz(m, size)} reduce-only, passive at the best ${isBuy ? "bid" : "ask"}`,
      "started",
    );
    return {
      id: chase.id,
      size: this.sz(m, size),
      side: isBuy ? "buy" : "sell",
      reduce_only: true,
      passive: true,
      max_chase_bps: maxChase,
    };
  }

  private cancelOrder(m: Mkt, oid: number): unknown {
    // an entry's resting order goes through the entry, like a task's
    if (this.entries.cancelOrder(oid)) return { routed: "entry stopped" };
    const rest = this.rests.get(oid);
    if (rest && rest.coin === m.coin) {
      if (!rest.manual)
        refuse("this order belongs to a running task: cancel the task");
      this.cancelRest(rest, "manual");
      return { ok: true };
    }
    for (const stop of this.stops) {
      // the x on a rung removes that rung only: its share stays under the stop
      const rung = (stop.rungs ?? []).findIndex((trig) => trig?.oid === oid);
      if (rung >= 0 && stop.cfg.tp_ladder) {
        const of = stop.cfg.tp_ladder.length;
        stop.cfg = {
          ...stop.cfg,
          tp_ladder: stop.cfg.tp_ladder.filter((_, i) => i !== rung),
        };
        stop.rungs = stop.rungs!.filter((_, i) => i !== rung);
        this.log(
          `stop#${stop.id}`,
          "cancel",
          m.coin,
          `oid ${oid}`,
          "canceled",
          this.net(),
        );
        this.log(
          "manual",
          "stop",
          m.coin,
          `take-profit rung ${rung + 1} of stop#${stop.id} removed by user`,
          "sent",
        );
        this.event(
          stop.events,
          "cancel",
          `take-profit rung ${rung + 1} of ${of} removed by the user`,
        );
        return { routed: `take-profit rung ${rung + 1} removed` };
      }
      for (const kind of ["sl", "tp"] as const) {
        const trig = stop[kind];
        if (!trig || trig.oid !== oid) continue;
        stop[kind] = null;
        if (kind === "sl")
          stop.cfg = { ...stop.cfg, stop_pct: null, stop_px: null };
        else stop.cfg = { ...stop.cfg, tp_pct: null, tp_px: null };
        this.log(
          `stop#${stop.id}`,
          "cancel",
          m.coin,
          `oid ${oid}`,
          "canceled",
          this.net(),
        );
        this.event(
          stop.events,
          "cancel",
          `exchange ${kind === "sl" ? "stop" : "take-profit"} removed by the user`,
        );
        // the x on the stop removes the whole stop: its take-profit and every rung go with it
        if (kind === "sl") {
          for (const trig of [stop.tp, ...(stop.rungs ?? [])])
            if (trig)
              this.log(
                `stop#${stop.id}`,
                "cancel",
                m.coin,
                `oid ${trig.oid}`,
                "canceled",
                this.net(),
              );
          stop.tp = null;
          stop.rungs = [];
          stop.cfg = {
            ...stop.cfg,
            tp_pct: null,
            tp_px: null,
            tp_ladder: null,
          };
        }
        if (!stop.sl && !stop.tp) {
          stop.status = "flat";
          stop.flatAt = this.now - 4000;
        }
        return { ok: true };
      }
    }
    return refuse("no such open order");
  }

  private moveOrder(m: Mkt, kind: string, rawPx: number, oid: number): unknown {
    const px = this.snap(m, rawPx);
    if (!(px > 0)) refuse("the price must be above zero");
    if (kind === "limit") {
      const rest = this.rests.get(oid);
      if (!rest || !rest.manual || rest.coin !== m.coin)
        return refuse("there is nothing to move");
      if (rest.isBuy ? px >= m.ask : px <= m.bid)
        refuse(
          `a ${rest.isBuy ? "buy" : "sell"} limit must stay ${rest.isBuy ? "below" : "above"} the last price`,
        );
      const timing = this.net();
      this.rests.delete(rest.oid);
      const moved = this.place(
        m,
        rest.isBuy,
        px,
        rest.sz,
        rest.owner,
        rest.reduceOnly,
        rest.onFill,
        true,
      );
      moved.orig = rest.orig;
      this.log(
        "manual",
        "modify",
        m.coin,
        `${this.side(rest.isBuy)} ${this.sz(m, rest.sz)} @ ${this.px(m, px)} Alo (was ${this.px(m, rest.px)})`,
        `resting oid ${moved.oid}`,
        timing,
      );
      return { kind, px: this.px(m, px), moved: 1 };
    }
    if (kind !== "sl" && kind !== "tp") return refuse("unknown level");
    // a rung of a take-profit ladder moves alone, the other rungs and the stop stay
    const laddered =
      kind === "tp"
        ? this.stops.find(
            (candidate) =>
              candidate.coin === m.coin &&
              (candidate.rungs ?? []).some((trig) => trig?.oid === oid),
          )
        : undefined;
    if (laddered) return this.moveRung(m, laddered, oid, px);
    const stop = this.stops.find(
      (candidate) => candidate.coin === m.coin && candidate[kind]?.oid === oid,
    );
    const pos = this.positions.get(m.coin);
    if (!stop || !pos) return refuse("there is nothing to move");
    const long = pos.szi > 0;
    const below = (kind === "sl") === long;
    const what = `a ${long ? "long" : "short"}'s ${kind === "sl" ? "stop" : "take-profit"}`;
    if (below ? px >= m.mid : px <= m.mid)
      refuse(`${what} must stay ${below ? "below" : "above"} the price`);
    const old = stop[kind]!;
    if (kind === "sl") this.handOver(m, long, px);
    const timing = this.net();
    const trig: Trig = {
      ...old,
      oid: this.nextOid++,
      trigger: px,
      t: this.now,
    };
    stop[kind] = trig;
    if (kind === "sl") stop.cfg = { ...stop.cfg, stop_pct: null, stop_px: px };
    else stop.cfg = { ...stop.cfg, tp_pct: null, tp_px: px };
    this.log(
      "manual",
      "stop",
      m.coin,
      `exchange ${kind === "sl" ? "stop" : "take-profit"} moved by user -> ${this.px(m, px)} (chart)`,
      "sent",
    );
    this.log(
      `stop#${stop.id}`,
      "cancel",
      m.coin,
      `oid ${old.oid}`,
      "canceled",
      timing,
    );
    this.log(
      `stop#${stop.id}`,
      "trigger",
      m.coin,
      `${kind === "sl" ? "STOP" : "TAKE-PROFIT"} ${this.side(!long)} ${this.sz(m, trig.sz)} trigger ${this.px(m, px)} (market) reduce-only, rests on Hyperliquid`,
      `resting oid ${trig.oid}`,
      this.net(),
    );
    this.event(
      stop.events,
      "requote",
      `exchange ${kind === "sl" ? "stop" : "take-profit"} moved by the user: ${this.px(m, old.trigger)} -> ${this.px(m, px)}`,
      timing,
    );
    return { kind, px: this.px(m, px), moved: 1 };
  }

  private moveRung(m: Mkt, stop: StopE, oid: number, px: number): unknown {
    const pos = this.positions.get(m.coin);
    const i = (stop.rungs ?? []).findIndex((trig) => trig?.oid === oid);
    const old = stop.rungs?.[i];
    if (!pos || !old || !stop.cfg.tp_ladder?.[i])
      return refuse("there is nothing to move");
    const long = pos.szi > 0;
    if (long ? px <= m.mid : px >= m.mid)
      refuse(
        `a ${long ? "long" : "short"}'s take-profit must stay ${long ? "above" : "below"} the price`,
      );
    stop.cfg.tp_ladder[i] = { px, share_pct: stop.cfg.tp_ladder[i].share_pct };
    // cancel first: two orders for one share never rest together
    const trig: Trig = {
      ...old,
      oid: this.nextOid++,
      trigger: px,
      t: this.now,
    };
    stop.rungs![i] = trig;
    const of = stop.cfg.tp_ladder.length;
    this.log(
      "manual",
      "stop",
      m.coin,
      `exchange take-profit moved by user -> ${this.px(m, px)} (chart)`,
      "sent",
    );
    this.log(
      `stop#${stop.id}`,
      "cancel",
      m.coin,
      `oid ${old.oid}`,
      "canceled",
      this.net(),
    );
    this.log(
      `stop#${stop.id}`,
      "trigger",
      m.coin,
      `TAKE-PROFIT ${this.side(!long)} ${this.sz(m, trig.sz)} trigger ${this.px(m, px)} (market) reduce-only, rung ${i + 1} of ${of}`,
      `resting oid ${trig.oid}`,
      this.net(),
    );
    this.event(
      stop.events,
      "requote",
      `take-profit rung ${i + 1} of ${of} moved by the user: ${this.px(m, old.trigger)} -> ${this.px(m, px)}`,
    );
    return { kind: "tp", px: this.px(m, px), moved: 1 };
  }

  /**
   * The stop dragged by hand while a protector runs: a level tighter than the protector's own is
   * the floor it goes on from; a looser one ends it, since it would only pull the stop back.
   */
  private handOver(m: Mkt, long: boolean, px: number) {
    const protector = this.protectors.find(
      (candidate) => candidate.coin === m.coin && candidate.finished === null,
    );
    if (!protector) return;
    const own = protector.stopPx;
    if (own !== null && (long ? px < own : px > own)) {
      protector.state = "canceled";
      protector.finished = this.now;
      protector.message = `removed: the exchange stop was moved by hand to a looser level (${this.px(m, px)}) that the protector would pull back`;
      this.event(protector.events, "cancel", protector.message);
      this.log("manual", "protect", m.coin, protector.message, "removed");
      return;
    }
    protector.stopPx = px;
  }

  private protect(m: Mkt, cfg: ProtectConfig | null): unknown {
    if (!cfg) {
      this.protectors = this.protectors.filter(
        (protector) => protector.coin !== m.coin,
      );
      return { ok: true };
    }
    // the core checks an Auto-BE config before it looks at the position
    const problem = cfg.mode === "auto_be" ? breakevenProblem(cfg) : null;
    if (problem) refuse(problem);
    const pos = this.positions.get(m.coin);
    if (!pos) return refuse("no position on this market");
    const long = pos.szi > 0;
    const trail = cfg.mode === "trail";
    const distance = trail ? trailDistance(cfg) : null;
    if (trail && (!(cfg.activate_pct >= 0) || distance === null))
      refuse("set one trailing distance: in percent, in bps or in USD");
    if (trail && cfg.activate_px && cfg.activate_pct > 0)
      refuse(
        "set the trailing activation as a profit (%) or as a price, not both",
      );
    if (
      distance?.usd !== undefined &&
      !(distance.usd / pos.entry >= 0.0005 && distance.usd / pos.entry <= 0.5)
    ) {
      refuse(
        `a trailing distance of $${distance.usd} is ${Math.round((distance.usd / pos.entry) * 1e6) / 1e4}% of the entry ${this.px(m, pos.entry)}: it must be between 0.05 and 50%`,
      );
    }
    // a short's trigger at 100% would be a price of zero, never reached
    const profit = trail ? cfg.activate_pct : breakevenTriggerPct(cfg);
    if (!long && profit !== null && profit >= 100)
      refuse("a short's trigger must be below 100%");
    const triggerPx = this.protectTrigger(cfg, long, pos.entry);
    // no activation: it trails from the first mark
    const atOnce = trail && triggerPx === null;
    const side = long ? "long" : "short";
    const behind =
      distance?.usd !== undefined
        ? `$${distance.usd}`
        : cfg.mode === "trail" && cfg.trail_bps
          ? `${cfg.trail_bps} bps`
          : `${distance?.pct}%`;
    const level = triggerPx === null ? "" : this.px(m, triggerPx);
    const afterTp1 = cfg.mode === "auto_be" && cfg.after_tp1 === true;
    let message: string;
    if (trail) {
      message = atOnce
        ? `trailing stop for the ${side} ${m.name}, ${behind} behind the best price, from now`
        : `trailing stop for the ${side} ${m.name}: starts at ${level}, ${behind} behind the best price`;
    } else if (afterTp1) {
      message =
        triggerPx === null
          ? `breakeven stop for the ${side} ${m.name} as soon as its first take-profit fills`
          : `breakeven stop for the ${side} ${m.name} once the mark reaches ${level} or its first take-profit fills`;
    } else {
      message = `breakeven stop for the ${side} ${m.name} once the mark reaches ${level}`;
    }
    // a rung of the position's ladder that already fired counts as the first take-profit
    const rungDone = (this.stopFor(m.coin)?.cfg.tp_ladder ?? []).some(
      (rung) => rung.done,
    );
    const tp1 = afterTp1 && rungDone;
    const state = atOnce ? "trailing" : "armed";
    const badge = atOnce ? "TRAILING" : trail ? "TRAIL ARMED" : "BE ARMED";
    const protector: ProtectE = {
      coin: m.coin,
      isLong: long,
      cfg,
      state,
      badge,
      entry: pos.entry,
      triggerPx,
      fired: tp1,
      tp1,
      stopPx: this.stopFor(m.coin)?.sl?.trigger ?? null,
      peak: atOnce ? m.mid : null,
      moves: 0,
      lastMove: null,
      message,
      started: this.now,
      finished: null,
      events: [],
    };
    this.event(protector.events, "start", message);
    if (tp1) {
      protector.message = "breakeven triggered: the first take-profit filled";
      this.event(protector.events, "start", protector.message);
    }
    this.protectors = this.protectors.filter(
      (candidate) => candidate.coin !== m.coin,
    );
    this.protectors.unshift(protector);
    return this.protectJson(protector);
  }

  /** CANCEL ALL (or one market): every engine stops quoting, manual limits go; exchange stops stay. */
  private cancelAll(coin: string | null): { engines: number; orders: number } {
    const on = (candidate: string) => coin === null || candidate === coin;
    let engines = 0;
    if (coin === null) this.scripts.stopAll("stopped by CANCEL ALL");
    for (const chase of this.chases) {
      if (chase.outcome || chase.hidden || !on(chase.coin)) continue;
      this.finishChase(chase, "canceled", "CANCEL ALL");
      engines += 1;
    }
    for (const router of this.routers) {
      if (router.outcome || !router.legs.some((leg) => on(leg.coin))) continue;
      this.finishRouter(router, "CANCEL ALL");
      engines += 1;
    }
    for (const twap of this.twaps) {
      if (twap.outcome || !twap.legs.some((leg) => on(leg.coin))) continue;
      this.finishTwap(twap, "canceled", "CANCEL ALL");
      engines += 1;
    }
    for (const ladder of this.ladders) {
      if (ladder.finished !== null || !on(ladder.coin)) continue;
      this.pullLadder(ladder, true, "CANCEL ALL");
      engines += 1;
    }
    for (const pair of this.pairs) {
      if (!on(pair.a.coin) && !on(pair.b.coin)) continue;
      if (pair.state === "opening") {
        // the entry stops; what filled is hedged and stays open
        this.finishChase(pair.chase, "canceled", "CANCEL ALL");
        engines += 1;
      } else if (
        pair.state === "closing" &&
        pair.closeChase &&
        !pair.closeChase.outcome
      ) {
        this.finishChase(pair.closeChase, "canceled", "CANCEL ALL");
        this.pairCloseNow(pair, true);
        engines += 1;
      }
    }
    engines += this.entries.cancelAll(
      coin,
      coin === null
        ? "stopped by CANCEL ALL / FLATTEN ALL"
        : "stopped by CANCEL MARKET",
    );
    engines += this.icebergs.cancelAll(
      coin,
      coin === null
        ? "stopped by CANCEL ALL / FLATTEN ALL"
        : "stopped by CANCEL MARKET",
    );
    engines += this.positionsSim.cancelAll(
      coin,
      coin === null
        ? "stopped by CANCEL ALL / FLATTEN ALL"
        : "stopped by CANCEL MARKET",
    );
    let orders = 0;
    for (const rest of [...this.rests.values()]) {
      if (!rest.manual || !on(rest.coin)) continue;
      this.cancelRest(rest, "manual");
      orders += 1;
    }
    // the stops, their take-profit rungs and Auto-BE / trailing stay: they only ever protect the position
    return { engines, orders };
  }

  /** "leave": the share of every position a thin book does not take inside the cap (the test hook setThinBook); 0 closes it all. */
  private flattenAll(sellSpot: boolean, leave = 0): unknown {
    // every close of the run is an emergency close: no builder fee
    return this.withoutBuilder(() => this.flattenRun(sellSpot, leave));
  }

  private flattenRun(sellSpot: boolean, leave: number): unknown {
    // what is unhedged is counted before the closes: closing a perp short leaves the spot of the same asset without its hedge
    const unhedged = this.flattenSpotPlan().unhedged.length;
    this.scripts.stopAll("stopped by FLATTEN ALL");
    const stopped = this.cancelAll(null);
    this.alert(
      "critical",
      "",
      "FLATTEN ALL: orders canceled, closing every position with reduce-only orders",
    );
    let pairsClosing = 0;
    let spotKept = 0;
    let spotUnwinding = 0;
    for (const pair of this.pairs) {
      if (pair.finished !== null) continue;
      if (pair.state === "closing") {
        if (pair.closeChase)
          this.finishChase(pair.closeChase, "canceled", "FLATTEN ALL");
        this.pairCloseNow(pair, sellSpot);
      } else {
        this.closePair(pair, "taker", "FLATTEN ALL", sellSpot);
      }
      if (pair.kind === "carry") {
        if (sellSpot) spotUnwinding += 1;
        else spotKept += 1;
      }
      pairsClosing += 1;
    }
    for (const [coin, pos] of [...this.positions]) {
      const m = this.byCoin.get(coin)!;
      const qty =
        leave > 0
          ? this.lots(m, Math.abs(pos.szi) * (1 - leave))
          : Math.abs(pos.szi);
      if (qty > 0) this.take(m, pos.szi < 0, qty, "flatten", "reduce-only");
    }
    // the spot legs of the carry pairs went out with their pairs above; spot outside a pair is never sold, whatever the switch says
    const spotLeft: Json[] = [];
    for (const [token, total] of [...this.holdings]) {
      const m = this.markets.find(
        (candidate) => candidate.spot && candidate.base === token,
      );
      if (!m) continue;
      if (total >= m.lot)
        spotLeft.push({
          token,
          market: m.coin,
          name: m.name,
          total,
          value_usd: total * m.mid,
        });
      else this.holdings.delete(token);
    }
    this.protectors = this.protectors.filter(
      (protector) =>
        protector.finished === null && this.positions.has(protector.coin),
    );
    // spot_unhedged: the spot outside any pair that has a perp short of its asset open, which closing the short leaves unhedged
    return {
      ...stopped,
      pairs_closing: pairsClosing,
      spot_kept: spotKept,
      spot_unwinding: spotUnwinding,
      spot_unhedged: unhedged,
      spot_left: spotLeft,
    };
  }

  // previews

  private impact(m: Mkt, isBuy: boolean, usd: number): unknown {
    if (!(usd > 0)) refuse("enter a size");
    const mid = this.bookMid(m);
    const size = this.lots(m, usd / mid);
    let left = size;
    let cost = 0;
    let levels = 0;
    let worst = isBuy ? m.ask : m.bid;
    for (let k = 0; k < 60 && left > 0; k += 1) {
      const px = isBuy ? m.ask + k * m.tick : m.bid - k * m.tick;
      const take = Math.min(left, this.levelSz(m, !isBuy, Math.min(k, 19)));
      cost += take * px;
      left -= take;
      worst = px;
      levels += 1;
    }
    const complete = left <= 0;
    const vwap = size > left ? cost / (size - left) : worst;
    const half = ((m.ask - m.bid) / 2 / mid) * 10_000;
    const impactBps = Math.abs(vwap / mid - 1) * 10_000;
    const notional = size * mid;
    const takerBps = impactBps + m.takerBps;
    // as a person's Smart Maker: no KERF fee
    const makerBps = m.makerBps - half;
    return {
      coin: m.coin,
      is_buy: isBuy,
      size,
      notional_usd: notional,
      mid,
      touch_px: isBuy ? m.ask : m.bid,
      touch_usd: this.levelSz(m, !isBuy, 0) * (isBuy ? m.ask : m.bid),
      maker_px: isBuy ? m.bid : m.ask,
      sweep_vwap: vwap,
      sweep_worst_px: worst,
      sweep_levels: levels,
      book_complete: complete,
      impact_bps: impactBps,
      half_spread_bps: half,
      taker_fee_bps: m.takerBps,
      maker_fee_bps: m.makerBps,
      builder_fee_bps: 0,
      taker_cost_usd: notional * bps(takerBps),
      taker_cost_bps: takerBps,
      maker_cost_usd: notional * bps(makerBps),
      maker_cost_bps: makerBps,
      est_savings_usd: notional * bps(takerBps - makerBps),
      est_savings_bps: takerBps - makerBps,
    };
  }

  /**
   * `POST /api/cost/estimate` (core_cost.rs): an order of `usd` priced three ways by the cost module (src/cost.ts, the port
   * of the core's): a taker, the person's own limit, a post-only order of a KERF algorithm. `method` picks the one the answer
   * leads with.
   */
  private estimateCost(body: Json): unknown {
    const m = this.market(body.coin);
    const isBuy = body.is_buy !== false;
    const usd = Number(body.usd);
    if (!(usd > 0) || !Number.isFinite(usd)) refuse("enter a size");
    const limitPx =
      body.limit_px === undefined || body.limit_px === null
        ? null
        : Number(body.limit_px);
    if (limitPx !== null && !(limitPx > 0 && Number.isFinite(limitPx)))
      refuse("the limit price is a positive number");
    const asked: Method =
      body.method === undefined || body.method === null
        ? "taker"
        : body.method === "taker" ||
            body.method === "limit" ||
            body.method === "algo"
          ? body.method
          : refuse("method is taker, limit or algo");
    const impact = this.impact(m, isBuy, usd) as {
      size: number;
      notional_usd: number;
      mid: number;
      touch_px: number;
      maker_px: number;
      sweep_vwap: number;
      book_complete: boolean;
    };
    // KERF's fee where its order would be charged one (no builder fee on a spot buy)
    const builderBps = m.spot && isBuy ? 0 : m.builderBps;
    const rates = ratesOf({
      takerBps: m.takerBps,
      makerBps: m.makerBps,
      builderBps,
    });
    const line = (
      method: Method,
      fillsAs: Method,
      fillPx: number,
      note: string | null,
    ) => {
      const cost = estimate(
        isBuy,
        impact.size,
        impact.mid,
        fillPx,
        fillsAs,
        rates,
      );
      return {
        method,
        fills_as: fillsAs,
        fill_px: fillPx,
        cost: costToWire(cost),
        fees_usd: costFeesUsd(cost),
        kerf_fee_usd: cost.builderFeeUsd,
        slippage_usd: cost.slippageUsd,
        total_usd: costTotalUsd(cost),
        total_bps: costTotalBps(cost),
        usd_per_million: usdPerMillion(cost),
        note,
      };
    };
    const taker = line(
      "taker",
      "taker",
      impact.sweep_vwap,
      impact.book_complete
        ? null
        : "the visible book does not hold the size: the real cost is higher",
    );
    const crosses =
      limitPx !== null &&
      (isBuy ? limitPx >= impact.touch_px : limitPx <= impact.touch_px);
    const limit = crosses
      ? line(
          "limit",
          "taker",
          impact.sweep_vwap,
          "the limit crosses the book: it takes, and pays the taker fee",
        )
      : line(
          "limit",
          "limit",
          limitPx ?? impact.maker_px,
          "manual order - no KERF fee; the cost of the fill when it comes",
        );
    const algo = line(
      "algo",
      "algo",
      impact.maker_px,
      builderBps > 0
        ? "a post-only order of a KERF algorithm: the maker fee and KERF's fee"
        : "a post-only order of a KERF algorithm: no KERF fee on this fill",
    );
    return {
      coin: m.coin,
      name: m.name,
      is_buy: isBuy,
      size: impact.size,
      notional_usd: impact.notional_usd,
      mid: impact.mid,
      book_complete: impact.book_complete,
      rates: {
        taker_bps: m.takerBps,
        maker_bps: m.makerBps,
        kerf_bps: builderBps,
        kerf_tier: m.growth ? "growth" : "standard",
      },
      estimate: asked === "taker" ? taker : asked === "limit" ? limit : algo,
      ways: [taker, limit, algo],
      t_ms: this.now,
    };
  }

  /**
   * `GET /api/cost/fill?tid=&coin=` (api_cost.rs): one fill of the sandbox's journal taken apart by the cost module, the numbers
   * and a few lines of plain words. The sandbox keeps no mid of the send: that part is null, as for an order of another app.
   */
  private explainFill(tidText: string | null, coin: string | null): unknown {
    const tid = Number(tidText);
    if (tidText === null || !Number.isInteger(tid) || tid < 0)
      refuse("tid is the fill's trade id (a whole number)");
    const fill =
      [...this.fills]
        .reverse()
        .find((f) => f.id === tid && (coin === null || f.coin === coin)) ??
      refuse(`no fill with trade id ${tid} in this desk's journal`);
    const m = this.byCoin.get(fill.coin);
    const fees = reportedFees(fill.fee, fill.builder);
    const cost = fillCost({
      isBuy: fill.isBuy,
      px: fill.px,
      sz: fill.sz,
      fees,
    });
    const money = (value: number) =>
      value < 0 ? `-$${(-value).toFixed(4)}` : `$${value.toFixed(4)}`;
    const maker = fill.liquidity === "maker";
    const lines = [
      `${fill.isBuy ? "Bought" : "Sold"} ${fill.sz} ${fill.name} @ ${fill.px} ($${fill.usd.toFixed(2)}), a ${fill.liquidity} fill of ${fill.owner}`,
    ];
    lines.push(
      fees.builderUsd !== 0
        ? `Fees ${money(fill.fee)}: the exchange ${money(fees.exchangeUsd)} and KERF ${money(fees.builderUsd)} (its order carried the builder code)`
        : `Fees ${money(fill.fee)}: all the exchange's; no KERF fee on this fill`,
    );
    lines.push(
      "The mid when its order was sent is not known (an order of another app, of an earlier version, or a stop)",
    );
    const takerRate = m ? m.takerBps / 10_000 : null;
    const saving = makerFeeSaving(maker, fill.usd, takerRate, fees);
    const saved = typeof saving === "number" ? saving : null;
    if (saved !== null && takerRate !== null)
      lines.push(
        `As a taker the same fill would have paid ${money(fill.usd * takerRate)} in fees: resting saved ${money(saved)}`,
      );
    const after = (bpsAfter: number | null, horizon: number) => {
      const mid =
        bpsAfter === null
          ? null
          : fill.px * (1 + ((fill.isBuy ? 1 : -1) * bpsAfter) / 10_000);
      const m =
        mid === null ? null : markout(fill.isBuy, fill.px, mid, fill.sz);
      if (m)
        lines.push(
          `+${horizon} s the mid was ${m.usd >= 0 ? "better" : "worse"} for the fill: ${money(m.usd)} (${m.bps.toFixed(2)} bps)`,
        );
      return {
        horizon_s: horizon,
        bps: m ? m.bps : null,
        usd: m ? m.usd : null,
      };
    };
    return {
      tid: fill.id,
      t_ms: fill.t,
      time_utc: new Date(fill.t).toISOString(),
      coin: fill.coin,
      name: fill.name,
      owner: fill.owner,
      is_buy: fill.isBuy,
      px: fill.px,
      size: fill.sz,
      notional_usd: fill.usd,
      maker,
      mid_at_send: null,
      mid_at_open: null,
      trigger_px: null,
      cost: costToWire(cost),
      fees: {
        exchange_usd: fees.exchangeUsd,
        builder_usd: fees.builderUsd,
        priority_usd: fees.priorityUsd,
      },
      total_usd: costTotalUsd(cost),
      total_bps: costTotalBps(cost),
      slippage_bps: costSlippageBps(cost),
      delay_bps: costDelayBps(cost),
      stop_overrun_usd: null,
      fee_saved_vs_taker_usd: saved,
      markouts: [after(null, 1), after(fill.m5, 5), after(fill.m30, 30)],
      realized_pnl_usd: fill.realized,
      lines,
      network: "simulated",
      mode: "paper",
    };
  }

  private riskSize(body: Json): unknown {
    const m = this.market(body.coin);
    const risk = Number(body.risk_usd);
    const stopPct = Number(body.stop_pct);
    if (!(risk > 0) || !Number.isFinite(risk))
      refuse("enter the dollar amount you are willing to lose");
    if (!(stopPct > 0 && stopPct < 100))
      refuse("stop distance must be between 0 and 100%");
    // the leverage asked for, else the one the market is set to, never above the market's maximum
    const asked = Number(body.leverage);
    const leverageOf = (peer: Mkt): number =>
      Math.min(
        Math.max(1, peer.maxLeverage),
        asked > 0 ? asked : (this.leverageOf(peer) as { value: number }).value,
      );
    // the exit at a stop is a taker order: no builder code
    const exitFee = bps(m.takerBps);
    if (typeof body.leg_b === "string" && body.leg_b) {
      // a pair: the stop loss is on the combined P&L after the entry fees, so only the exit fees of both legs go on top
      const b = this.market(body.leg_b);
      const beta =
        body.beta === undefined || body.beta === null ? 1 : Number(body.beta);
      if (!(beta > 0)) refuse("beta must be positive");
      const exitFraction = exitFee + beta * bps(b.takerBps);
      const usd = risk / (stopPct / 100 + exitFraction);
      const notionalB = usd * beta;
      if (usd < MIN_ORDER_USD || notionalB < MIN_ORDER_USD)
        refuse(
          "each leg would be below the $10 minimum; raise the risk or tighten the stop",
        );
      return {
        usd_per_leg: usd,
        notional_b_usd: notionalB,
        margin_usd: usd / leverageOf(m) + notionalB / leverageOf(b),
        leverage_source: "paper",
        loss_at_stop_usd: risk,
        exit_fees_usd: usd * exitFraction,
      };
    }
    const mid = this.bookMid(m);
    // the entry rests (maker) unless asked as a taker; the exit at a stop is always a taker
    const entryFee =
      body.maker === false
        ? Math.max(0, bps(m.takerBps))
        : Math.max(0, bps(m.makerBps));
    const fee = entryFee + exitFee;
    const lossFraction = stopPct / 100 + fee;
    const size = this.lots(m, risk / lossFraction / mid);
    if (!(size > 0))
      refuse("the risk is smaller than one lot at this stop distance");
    const notional = size * mid;
    if (notional < MIN_ORDER_USD)
      refuse(
        `that is a $${notional.toFixed(2)} position - below the $10 minimum; raise the risk or tighten the stop`,
      );
    const leverage = leverageOf(m);
    const direction = body.is_buy === false ? 1 : -1;
    return {
      size: this.sz(m, size),
      notional_usd: notional,
      margin_usd: notional / leverage,
      leverage,
      leverage_source: "paper",
      loss_at_stop_usd: notional * lossFraction,
      fees_usd: notional * fee,
      stop_px: mid * (1 + (direction * stopPct) / 100),
    };
  }

  private sizePct(body: Json): unknown {
    const m = this.market(body.coin);
    const pct = Number(body.pct);
    if (m.spot) {
      const usd = this.shareOf(
        this.usdc,
        pct,
        [[1, 1]],
        `no free USDC in the spot wallet to buy ${m.name}`,
      );
      return {
        usd,
        available_usd: this.usdc,
        leverage: 1,
        cross: false,
        leverage_source: "paper",
        note: `${pct.toFixed(0)}% of $${this.usdc.toFixed(0)} paper spot USDC, no leverage on spot, 5% kept for fees and slippage`,
      };
    }
    const own = this.leverageOf(m) as { value: number; cross: boolean };
    const legs: [number, number][] = [[own.value, 1]];
    if (typeof body.leg_b === "string" && body.leg_b) {
      const b = this.market(body.leg_b);
      const beta =
        Number.isFinite(Number(body.beta)) && Number(body.beta) > 0
          ? Number(body.beta)
          : 1;
      legs.push([(this.leverageOf(b) as { value: number }).value, beta]);
    }
    const available = this.paperAccount().free;
    const usd = this.shareOf(
      available,
      pct,
      legs,
      "no free margin on this account",
    );
    return {
      usd,
      available_usd: available,
      leverage: own.value,
      cross: own.cross,
      leverage_source: "paper",
      note: `${pct.toFixed(0)}% of $${available.toFixed(0)} paper balance at ${own.value}x ${own.cross ? "cross" : "isolated"}, 5% kept for fees and slippage`,
    };
  }

  /** The dollars `pct` percent of the free margin opens: each leg needs weight / leverage of margin per dollar of the first, and 5% stays back for fees and slippage. */
  private shareOf(
    available: number,
    pct: number,
    legs: [number, number][],
    noMargin: string,
  ): number {
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100)
      refuse("the share must be between 0 and 100 %");
    if (!(available > 0)) refuse(noMargin);
    const marginPerUsd = legs.reduce(
      (sum, [leverage, weight]) =>
        sum + Math.max(0, weight) / Math.max(1, leverage),
      0,
    );
    return (available * 0.95 * pct) / 100 / marginPerUsd;
  }

  /** One listing as the venue advisor sees it: the touch, the dollars resting within 10 bps of the mid, the fees and the next funding. */
  private venueQuote(
    m: Mkt,
    isBuy: boolean,
    usd: number,
    personal: boolean,
  ): VenueQuote {
    const mid = (m.bid + m.ask) / 2;
    let depthUsd = 0;
    for (let k = 0; k < 20; k += 1) {
      const bidPx = m.bid - k * m.tick;
      const askPx = m.ask + k * m.tick;
      if (bidPx >= mid * 0.999) depthUsd += this.levelSz(m, true, k) * bidPx;
      if (askPx <= mid * 1.001) depthUsd += this.levelSz(m, false, k) * askPx;
    }
    const fill = this.impact(m, isBuy, usd) as {
      sweep_vwap: number;
      book_complete: boolean;
    };
    return {
      coin: m.coin,
      bid: m.bid,
      ask: m.ask,
      depthUsd,
      sweepPx: fill.sweep_vwap,
      sweepComplete: fill.book_complete,
      makerFee: bps(m.makerBps),
      takerFee: bps(m.takerBps),
      builderFee: personal ? 0 : bps(m.builderBps),
      funding: m.funding,
      growthMode: Boolean(m.growth),
      isolatedOnly: Boolean(m.isolatedOnly),
    };
  }

  /** `selected.hip3`: the simulated market's base is always open, so its oracle moves at every reading. */
  private hip3View(m: Mkt): Hip3View {
    const spread = ((m.ask - m.bid) / this.bookMid(m)) * 10_000;
    const steps = Math.min(60, Math.floor((this.now - this.started) / 5_000));
    const usual =
      this.now - this.started >= 300_000
        ? { bps: m.sprMedian, hours: 1 }
        : null;
    const wide = usual && spread >= 3 * usual.bps;
    return {
      dex: m.dex,
      dex_name: DEXS.find((dex) => dex.name === m.dex)?.full_name ?? null,
      deployer: null,
      category: null,
      about: null,
      oracle: {
        base: steps < 24 ? "reading" : "open",
        moved: steps,
        steps,
        gap_bps: (m.mid / m.oracle - 1) * 10_000,
      },
      spread_bps: spread,
      usual_spread: usual,
      oi_usd: m.oiUsd,
      oi_cap_usd: m.oiCapUsd ?? null,
      taker_bps: m.takerBps,
      maker_bps: m.makerBps,
      growth_mode: Boolean(m.growth),
      warnings: wide
        ? [
            `The spread is ${(spread / usual.bps).toFixed(1)}x its usual: ${spread.toFixed(1)} bps against ${usual.bps.toFixed(1)}`,
          ]
        : [],
    };
  }

  /** `m` and the other deployers' listings of the same contract, for an order of `usd`. */
  private venueSet(
    m: Mkt,
    isBuy: boolean,
    usd: number,
    personal: boolean,
    taker = false,
  ): VenueSet {
    const others = this.markets.filter(
      (peer) =>
        peer.group === m.group &&
        !peer.spot &&
        !m.spot &&
        peer.coin !== m.coin &&
        peer.hip3 &&
        m.hip3,
    );
    return new VenueSet(
      isBuy,
      usd,
      this.venueQuote(m, isBuy, usd, personal),
      others.map((peer) => this.venueQuote(peer, isBuy, usd, personal)),
      taker,
    );
  }

  /** `/api/venues`: the comparison for one order, the better venue if there is one, and whether the order could be split. */
  private venues(m: Mkt, isBuy: boolean, usd: number, taker: boolean): unknown {
    if (!(Number.isFinite(usd) && usd > 0)) refuse("enter a size");
    const set = this.venueSet(m, isBuy, usd, true, taker);
    return {
      coin: m.coin,
      taker,
      advice: set.advise(),
      rows: set.rows(),
      valid_venues: set.validVenues(),
      split: set.isSplit(),
      mismatched: set.mismatched,
    };
  }

  private twapPreview(body: Json): unknown {
    const m = this.market(body.coin);
    const usd = Number(body.usd);
    if (!(usd >= MIN_ORDER_USD)) refuse("Order must have minimum value of $10");
    const durationMs = Math.max(1, Number(body.duration_min) || 30) * 60_000;
    // the numbers below are the even schedule's; the settings are only checked
    const adaptive = this.adaptiveOf(body.adaptive);
    const shape = this.twapShape(
      durationMs,
      this.twapWindow(body, adaptive !== null),
      usd,
    );
    const half = ((m.ask - m.bid) / 2 / m.mid) * 10_000;
    const sliceUsd = usd / shape.slices;
    const impactBps = Math.min(6, (sliceUsd / (m.depthUsd * 6)) * 1.2);
    const taker = half + impactBps + m.takerBps;
    const passive = m.makerBps + m.builderBps - half + passiveDriftBps(null);
    return {
      slices: shape.slices,
      slice_interval_ms: Math.round(shape.intervalMs),
      slice_usd: sliceUsd,
      total_usd: usd,
      est_saved_bps: taker - passive,
      est_saved_usd: usd * bps(taker - passive),
      taker_cost_bps: taker,
      passive_cost_bps: passive,
      book_complete: true,
      taker_fee_bps: m.takerBps,
      maker_fee_bps: m.makerBps,
      builder_fee_bps: m.builderBps,
    };
  }

  private carryPreview(body: Json): unknown {
    return this.carryPlan(
      String(body.spot),
      String(body.perp),
      Number(body.usd),
    ).value;
  }

  /**
   * What a Cash & Carry of `usd` a leg needs and costs now, and why it cannot start (`reason`):
   * the spot leg is paid from the spot USDC and the perp's margin from the perps balance, as
   * the core checks a standard account (crates/hl-core/src/account.rs, `carry_funds`).
   */
  private carryPlan(
    spot: string,
    perpCoin: string,
    usd: number,
  ): { value: Json; reason: string | null } {
    const spotMarket = this.market(spot);
    const perp = this.market(perpCoin);
    if (!spotMarket.spot || perp.spot)
      refuse("a carry buys a spot market and shorts its perp");
    if (!(Number.isFinite(usd) && usd > 0))
      refuse("enter a size in USD per leg");
    const size = this.lots(spotMarket, usd / this.bookMid(spotMarket));
    const leverage = (this.leverageOf(perp) as { value: number }).value;
    const spotUsd = size * this.bookMid(spotMarket);
    const perpUsd = size * this.bookMid(perp);
    const margin = perpUsd / Math.max(1, leverage);
    const perpsFree = this.paperAccount().free;
    const cost = this.carryCost(spotMarket, perp);
    let reason: string | null = null;
    if (!(size > 0) || Math.min(spotUsd, perpUsd) < MIN_ORDER_USD) {
      reason = `each leg must be worth at least $10: ${this.sz(spotMarket, size)} ${spotMarket.base} is $${spotUsd.toFixed(2)}`;
    } else {
      // float noise of a sum of balances is not a shortfall
      const short = (need: number, have: number) =>
        need > have + 1e-9 ? need - have : 0;
      const spotShort = short(spotUsd, this.usdc);
      const perpsShort = short(margin, perpsFree);
      if (spotShort > 0 && perpsShort > 0) {
        reason = `Spot USDC is short by $${spotShort.toFixed(2)} and perps collateral by $${perpsShort.toFixed(2)}: add USDC or lower the size`;
      } else if (spotShort > 0) {
        const spare = perpsFree - margin;
        reason =
          spare + 1e-9 >= spotShort
            ? `Spot USDC is short by $${spotShort.toFixed(2)}: move USDC from the perps account to spot, or lower the size`
            : `Spot USDC is short by $${spotShort.toFixed(2)} and the perps account can spare only $${spare.toFixed(2)}: add USDC or lower the size`;
      } else if (perpsShort > 0) {
        const spare = this.usdc - spotUsd;
        reason =
          spare + 1e-9 >= perpsShort
            ? `Perps collateral is short by $${perpsShort.toFixed(2)}: move USDC from spot to the perps account, or lower the size`
            : `Perps collateral is short by $${perpsShort.toFixed(2)} and spot can spare only $${spare.toFixed(2)}: add USDC or lower the size`;
      }
    }
    const value = {
      spot: spotMarket.coin,
      perp: perp.coin,
      name: spotMarket.name,
      base_sz: size,
      spot_usd: spotUsd,
      perp_margin_usd: margin,
      leverage,
      leverage_source: "paper",
      account_mode: "standard",
      spot_usdc_available: this.usdc,
      perps_available: perpsFree,
      funds_ok: reason === null,
      reason,
      basis_bps: (this.bookMid(perp) / this.bookMid(spotMarket) - 1) * 10_000,
      funding_apr_pct: this.apr(perp),
      funding_avg_apr_pct: this.apr(perp) * 1.257,
      entry_cost_bps: cost.entry,
      round_trip_cost_bps: cost.roundTrip,
      breakeven_hours: cost.breakevenHours,
    };
    return { value, reason };
  }

  // journal

  private journal(range: string): unknown {
    const row = (
      coin: string,
      name: string,
      fills: FillRec[],
      fundings: SimPayment[],
    ): Json => {
      const volume = fills.reduce((sum, fill) => sum + fill.usd, 0);
      const fees = fills.reduce((sum, fill) => sum + fill.fee, 0);
      const realized = fills.reduce((sum, fill) => sum + fill.realized, 0);
      const funding = fundings.reduce((sum, payment) => sum + payment.usdc, 0);
      const markout = (key: "m5" | "m30") => {
        const done = fills.filter((fill) => fill[key] !== null);
        const usd = done.reduce((sum, fill) => sum + fill.usd, 0);
        return usd > 0
          ? done.reduce((sum, fill) => sum + fill[key]! * fill.usd, 0) / usd
          : null;
      };
      return {
        coin,
        name,
        trades: fills.length,
        volume_usd: volume,
        maker_pct:
          volume > 0
            ? (fills
                .filter((fill) => fill.liquidity === "maker")
                .reduce((sum, fill) => sum + fill.usd, 0) /
                volume) *
              100
            : 0,
        saved_vs_taker_usd: fills.reduce((sum, fill) => sum + fill.saved, 0),
        saved_vs_twap_usd: 0,
        fees_usd: fees,
        builder_fees_usd: fills.reduce((sum, fill) => sum + fill.builder, 0),
        realized_pnl_usd: realized,
        funding_usd: funding,
        // a spot buy's fee was taken in the token: it is in the position, not in the dollars
        net_pnl_usd:
          realized -
          fills.reduce(
            (sum, fill) =>
              sum +
              (this.byCoin.get(fill.coin)!.spot && fill.isBuy ? 0 : fill.fee),
            0,
          ) +
          funding,
        markout_5s_bps: markout("m5"),
        markout_30s_bps: markout("m30"),
      };
    };
    // a market paid funding has its row, also without a fill
    const coins = [
      ...new Set([
        ...this.fills.map((fill) => fill.coin),
        ...this.fundings.map((payment) => payment.coin),
      ]),
    ];
    return {
      range: ["session", "7d", "30d", "all"].includes(range)
        ? range
        : "session",
      from_ms: this.started,
      network: "simulated",
      account: null,
      mode: "paper",
      rows: coins.map((coin) =>
        row(
          coin,
          this.byCoin.get(coin)!.name,
          this.fills.filter((fill) => fill.coin === coin),
          this.fundings.filter((payment) => payment.coin === coin),
        ),
      ),
      total: row("*", "*", this.fills, this.fundings),
      file: {
        name: "sandbox (nothing is written)",
        bytes: 0,
        records: this.fills.length + this.fundings.length,
        limit_bytes: 8_388_608,
      },
    };
  }

  /** `GET /api/analytics`: the curve, the days and the metrics of this visit's fills and funding payments (see ./analytics.ts). */
  private analytics(range: string | null) {
    const problem = analyticsRangeProblem(range);
    if (problem) refuse(problem);
    return analyticsOf(
      {
        fills: this.fills.map((fill) => ({
          t: fill.t,
          usd: fill.usd,
          maker: fill.liquidity === "maker",
          fee: fill.fee,
          realized: fill.realized,
          feeInKind: fill.isBuy && this.byCoin.get(fill.coin)!.spot,
          coin: fill.coin,
          isBuy: fill.isBuy,
          sz: fill.sz,
          spot: this.byCoin.get(fill.coin)!.spot,
          owner: fill.owner,
        })),
        fundings: this.fundings.map((payment) => ({
          t: payment.t,
          usdc: payment.usdc,
          coin: payment.coin,
        })),
        from_ms: this.started,
        to_ms: this.now,
        network: "simulated",
        account: null,
        mode: "paper",
      },
      range,
    );
  }

  /** `GET /api/analytics/tca`: the Execution Leak Audit of this visit's fills, funding and markouts (see ./tca.ts). */
  private tca(range: string | null) {
    const problem = analyticsRangeProblem(range);
    if (problem) refuse(problem);
    return tcaOf(
      {
        fills: this.fills,
        fundings: this.fundings,
        market: (coin) => this.byCoin.get(coin) ?? null,
        from_ms: this.started,
        to_ms: this.now,
        session_fee_savings: this.feeSavings,
      },
      range,
    );
  }

  private leakSource(): LeakSource {
    return {
      fills: this.fills,
      fundings: this.fundings,
      market: (coin) => this.byCoin.get(coin) ?? null,
      name: (coin) => this.byCoin.get(coin)?.name ?? coin,
      now: this.now,
    };
  }

  /** `GET /api/analytics/leaks`: the Leak Audit of this visit's fills, funding and markouts (see ./leaks.ts). */
  private leaks(range: string | null, startText: string | null) {
    const startH =
      startHourOf(startText) ??
      refuse("start_h is an hour of the UTC day, 0 to 23");
    return (
      leaksOf(this.leakSource(), range, startH) ??
      refuse("unknown range (session, today, 7d, 30d or all)")
    );
  }

  /** `GET /api/analytics/leaks.csv`: the same audit as the desk's CSV download. */
  leaksCsv(range: string | null, startText: string | null): string {
    return leaksCsv(this.leaks(range, startText));
  }

  /** `GET /api/analytics.csv`: the days of the range, as the desk's CSV download. */
  analyticsCsv(range: string | null): string {
    return daysCsv(this.analytics(range));
  }

  /** The session's fills and funding payments as the desk's CSV export, merged by time. */
  csv(): string {
    const head =
      "time_utc,trade_id,market,name,owner,side,price,size,notional_usd,liquidity,fee_usd,builder_fee_usd,realized_pnl_usd,markout_5s_bps,markout_30s_bps,funding_usd,funding_rate";
    const lines: string[] = [];
    let next = 0;
    const fundingUntil = (t: number) => {
      while (next < this.fundings.length && this.fundings[next].t < t)
        lines.push(...paymentRows(this.fundings[next++], 7));
    };
    for (const fill of this.fills) {
      fundingUntil(fill.t);
      const m = this.byCoin.get(fill.coin)!;
      const coin = /^[=+\-@]/.test(fill.coin) ? `'${fill.coin}` : fill.coin;
      lines.push(
        [
          new Date(fill.t).toISOString(),
          fill.id,
          coin,
          fill.name,
          fill.owner,
          this.side(fill.isBuy),
          this.px(m, fill.px),
          this.sz(m, fill.sz),
          fill.usd.toFixed(2),
          fill.liquidity,
          fill.fee.toFixed(6),
          fill.builder > 0 ? fill.builder.toFixed(6) : "",
          fill.realized.toFixed(6),
          fill.m5?.toFixed(2) ?? "",
          fill.m30?.toFixed(2) ?? "",
          "",
          "",
        ].join(","),
      );
    }
    fundingUntil(Infinity);
    return `${[head, ...lines].join("\n")}\n`;
  }

  /**
   * The report for a bug ticket (`/api/diagnostics`): safe facts only - the version, that this is the demo, the seed and the clock, and how many
   * tasks run. No balance, no position, no order or fill of the account: the desk page puts its own `client:` section after this text.
   */
  private diagnostics(): string {
    const running = (list: { finished: number | null }[]) =>
      list.filter((item) => item.finished === null).length;
    return [
      `KERF ${SANDBOX_VERSION} (website sandbox)`,
      "network: none · mode: demo (simulated market, simulated execution)",
      `seed: ${this.seed} · simulated clock: ${new Date(this.now).toISOString()}`,
      "connections opened by this page: 0 · wallet: none · agent key: none",
      `tasks: ${this.chases.filter((chase) => !chase.outcome && !chase.hidden).length} smart maker, ${running(this.pairs)} pairs, ${running(this.ladders)} ladders, ${this.stops.filter((stop) => stop.status === "armed").length} exchange stops, ${this.guardWatch.length} guarded markets`,
      `markets: ${this.markets.length} simulated`,
    ].join("\n");
  }

  /**
   * The sandbox's own control, on the demo strip of the website and for the tests (it is no route of the desk): a round trip
   * on a perp that holds nothing, bought at the mid and sold 1 % lower, which loses about $5. Its fills are the paper
   * account's fills like any other, so the Tilt Guard counts it as a losing trade; the log says it was simulated.
   */
  simulateLosingTrade(): {
    coin: string;
    name: string;
    usd: number;
    lossUsd: number;
  } {
    const flat = this.markets.filter(
      (market) => !market.spot && !this.positions.has(market.coin),
    );
    const m =
      flat.find((market) => market.coin === this.selected) ??
      flat.find((market) =>
        ["BTC", "ETH", "SOL", "HYPE"].includes(market.coin),
      ) ??
      flat[0];
    if (!m)
      return refuse(
        "close a position first: the simulated trade needs a market where the account holds none",
      );
    const mid = this.bookMid(m);
    const sz = Math.max(m.lot, this.lots(m, 500 / mid));
    const entry = this.snap(m, mid);
    const exit = this.snap(m, mid * 0.99);
    this.log(
      "sandbox",
      "simulated",
      m.coin,
      `SIMULATED losing trade (a control of the sandbox, not an order): ${this.sz(m, sz)} ${m.name} bought at ${this.px(m, entry)}, sold at ${this.px(m, exit)}`,
      "simulated",
    );
    const buy = this.fill(m, true, sz, entry, "taker", "sandbox");
    const sell = this.fill(m, false, sz, exit, "taker", "sandbox");
    return {
      coin: m.coin,
      name: m.name,
      usd: sz * entry,
      lossUsd: buy.fee + sell.fee - sell.realized,
    };
  }

  // v1.2.0: the Shield's leaders, the round trips, a stuck exit, the exec log, the breakeven stop of a position

  /** The rules and the state go out together, as after any command that changes what the Shield says. */
  private announceShield(): void {
    this.send({ t: "rules", ...this.rules.view() });
    this.send(this.stateMessage());
    this.dirty = false;
  }

  /** Test hook: how a simulated leader feed is connected (`direct`, `fallback` or `down`), for one coin of a venue or all of them. Answers the Shield. */
  setLeader(options: { venue: string; coin?: string; mode: string }): unknown {
    const venue =
      SimLeaders.venueOf(options?.venue) ??
      refuse(`there is no leader feed on ${JSON.stringify(options?.venue)}`);
    const mode = options.mode;
    if (mode !== "direct" && mode !== "fallback" && mode !== "down")
      return refuse(
        "a leader is connected `direct`, on its `fallback` stream or `down`",
      );
    const coin =
      typeof options.coin === "string" && options.coin.trim() !== ""
        ? options.coin.trim()
        : undefined;
    try {
      this.rules.leaders.set(venue, coin, mode);
    } catch (error) {
      refuse(error instanceof Error ? error.message : String(error));
    }
    this.announceShield();
    return this.rules.shield();
  }

  /** Test hook: the simulated link's round trips (ms). `rtt({ ack_ms: 980 })` makes the acknowledgement slow; `rtt(null)` is the fast link again. */
  setRtt(
    options: { ack_ms?: number | null; ws_ms?: number | null } | null,
  ): unknown {
    try {
      this.link.set(options, this.seed, this.tickNo);
    } catch (error) {
      refuse(error instanceof Error ? error.message : String(error));
    }
    this.send(this.stateMessage());
    this.dirty = false;
    return this.link.view();
  }

  /**
   * Test hook: an exit of an open position that a network stall cut short (`state.stuck_exits`), with the critical alert the core raises.
   * `null` takes every one away. It also leaves by itself when its position closes.
   */
  setStuckExit(
    spec: { coin: string; what?: string; auto?: boolean; why?: string } | null,
  ): unknown {
    if (spec === null || spec === undefined) {
      this.stuck = [];
    } else {
      const m = this.market(spec.coin);
      const pos =
        this.positions.get(m.coin) ??
        refuse(
          `no position on ${m.name}: an exit that was cut short needs an open position`,
        );
      const auto = spec.auto === true;
      const what = spec.what ?? (auto ? "Chase + IOC" : "Chase Exit");
      if (
        what !== "Chase Exit" &&
        what !== "Chase + IOC" &&
        what !== "reduce-only close"
      )
        refuse(
          "what is one of `Chase Exit`, `Chase + IOC` or `reduce-only close`",
        );
      const entry = {
        coin: m.coin,
        what,
        why: spec.why ?? "STALE_FEED",
        auto,
        since: this.now,
      };
      this.stuck = [
        ...this.stuck.filter((other) => other.coin !== m.coin),
        entry,
      ];
      this.alert("critical", m.coin, this.stuckText(entry, pos.szi));
    }
    this.send(this.stateMessage());
    this.dirty = false;
    return this.stuckExits();
  }

  private stuckText(
    entry: { coin: string; what: string; why: string; auto: boolean },
    szi: number,
  ): string {
    const m = this.byCoin.get(entry.coin)!;
    const cause =
      entry.why === "no answer from the exchange"
        ? `got no answer from the exchange`
        : `was cut short by ${entry.why}`;
    const ending = entry.auto
      ? "the desk finishes it by itself when the feed is back, or close it at market or FLATTEN ALL"
      : "close it at market or FLATTEN ALL";
    return `${m.name}: ${entry.what} ${cause} with ${this.sz(m, Math.abs(szi))} still open - ${ending}`;
  }

  /** `state.stuck_exits`: the exits a stall cut short whose position is still open. A position that closed took its entry with it. */
  private stuckExits(): Json[] {
    this.stuck = this.stuck.filter((entry) => this.positions.has(entry.coin));
    return this.stuck.map((entry) => {
      const m = this.byCoin.get(entry.coin)!;
      const szi = this.positions.get(entry.coin)!.szi;
      const id =
        this.chases.find(
          (chase) =>
            !chase.outcome &&
            !chase.hidden &&
            chase.coin === entry.coin &&
            this.chaseExits.has(chase.id),
        )?.id ?? null;
      return {
        coin: entry.coin,
        what: entry.what,
        id,
        since_ms: entry.since,
        szi: this.sz(m, szi),
        why: entry.why,
        auto: entry.auto,
        text: this.stuckText(entry, szi),
      };
    });
  }

  /**
   * Test hook: the fake agent proposes an order, as the MCP tool `propose_order` would on the real desk (the same checks, the same refusals as
   * `<code>: <words>`, which are thrown). The state goes out at once.
   */
  propose(spec: AgentProposal): unknown {
    const row = this.proposals.propose(spec);
    this.send(this.stateMessage());
    this.dirty = false;
    return row;
  }

  /** Test hook: the fake agent proposes a theme or a layout, as the MCP tools do (thrown refusals are `<code>: <words>`). The state goes out at once. */
  proposeLook(
    kind: "theme" | "layout",
    args: Record<string, unknown>,
    client?: string | null,
  ): unknown {
    const row = this.proposals.mcpProposeLook(
      kind,
      args,
      client ?? "test-agent",
    );
    this.send(this.stateMessage());
    this.dirty = false;
    return row;
  }

  /** Test hook: spot in the virtual wallet that no pair opened (a market's token or its spot pair: `HYPE`, `HYPE/USDC`, `@107`). */
  giveSpot(coin: string, sz: number): void {
    const asked = String(coin);
    const m =
      this.markets.find(
        (candidate) =>
          candidate.spot &&
          (candidate.coin === asked ||
            candidate.name === asked ||
            candidate.base === asked),
      ) ?? refuse(`there is no spot market ${asked}`);
    if (!(typeof sz === "number" && Number.isFinite(sz) && sz > 0))
      refuse("the size is a number above 0");
    this.holdings.set(m.base!, (this.holdings.get(m.base!) ?? 0) + sz);
    this.send(this.stateMessage());
    this.dirty = false;
  }

  /** `GET /api/exec-log?limit=N`: the newest rows of the execution log, newest first, and how many rows the desk keeps. */
  private execLogAnswer(limit: string | null): {
    rows: ExecLog[];
    total: number;
  } {
    const asked =
      limit === null || limit.trim() === "" ? LOG_KEEP : Number(limit);
    const count = Number.isFinite(asked)
      ? Math.min(LOG_KEEP, Math.max(1, Math.floor(asked)))
      : LOG_KEEP;
    return {
      rows: this.execLog.slice(0, count).map((row) => ({ ...row })),
      total: this.execLog.length,
    };
  }

  /** `state.positions[].be`: where BE would put the stop, from the very function the BE route uses (./stageC.ts `breakeven`). */
  private beOf(coin: string): Json | null {
    const m = this.byCoin.get(coin);
    if (!m || m.spot) return null;
    const quote = this.stageC.breakeven(coin);
    return {
      stop_px: quote.entry_px > 0 ? quote.stop_px : null,
      buffer_bps: quote.buffer_bps,
      ok: quote.ok,
      problem: quote.problem,
    };
  }

  // what the tests look at

  /** A plain view of what the simulated account holds and works. */
  inspect(): {
    orders: number;
    positions: Record<string, number>;
    holdings: Record<string, number>;
    usdc: number;
    savingsUsd: number;
    fills: number;
    running: number;
  } {
    const positions: Record<string, number> = {};
    for (const [coin, pos] of this.positions) positions[coin] = pos.szi;
    const holdings: Record<string, number> = {};
    for (const [token, total] of this.holdings) holdings[token] = total;
    const running =
      this.chases.filter((chase) => !chase.outcome).length +
      this.twaps.filter((twap) => !twap.outcome).length +
      this.pairs.filter((pair) => pair.finished === null).length +
      this.ladders.filter((ladder) => ladder.finished === null).length +
      this.entries.running() +
      this.icebergs.running() +
      this.positionsSim.running();
    const triggers = this.stops.reduce(
      (sum, stop) =>
        sum +
        (stop.sl ? 1 : 0) +
        (stop.tp ? 1 : 0) +
        (stop.rungs ?? []).filter(Boolean).length,
      0,
    );
    return {
      orders: this.rests.size + triggers,
      positions,
      holdings,
      usdc: this.usdc,
      savingsUsd: this.savingsUsd + this.twapSaved,
      fills: this.fills.length,
      running,
    };
  }

  /** The last `state` message, as the page would get it. */
  state(): Json {
    return this.stateMessage();
  }
}
