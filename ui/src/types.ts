// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Shapes of the JSON messages the Rust core streams to the browser.

export type Network = "mainnet" | "testnet";
export type ExecMode = "paper" | "live";
export type CloseMode = "taker" | "maker";

export interface Market {
  coin: string;
  dex: string;
  hip3: boolean;
  asset_id: number;
  sz_decimals: number;
  max_leverage: number;
  growth_mode: boolean;
  only_isolated: boolean;
  margin_mode: string | null;
  /** HIP-3 market with isolated margin only: the dex's backstop liquidator takes cross-margin markets only, so a squeeze ends in auto-deleveraging */
  isolated_only: boolean;
  /** open-interest cap, USD notional (HIP-3 deployers publish one) */
  oi_cap_usd: number | null;
  taker_bps: number;
  maker_bps: number;
  /** builder fee this terminal charges on this market (0.2 on growth mode, 0.5 elsewhere) */
  builder_bps: number;
  mark: number;
  oracle: number;
  prev_day: number;
  volume: number;
  funding: number;
  // Spot markets. An older core sends none of these: every market is then a perp.
  kind?: "perp" | "spot";
  /** what to show: "HYPE/USDC" for the spot coin "@107", the coin itself for a perp */
  name?: string;
  /** token names of a spot market (null for perps) */
  base?: string | null;
  quote?: string | null;
  /** 6 for perps, 8 for spot: a price carries at most `px_max_decimals - sz_decimals` decimals */
  px_max_decimals?: number;
  /** spot only: the perp it is linked to for Cash & Carry */
  carry_perp?: string | null;
}

export interface SavedAccount {
  name: string;
  address: string;
}

/** The answer of `POST /api/session`. */
export interface SessionAnswer {
  network: Network;
  exec_mode: ExecMode;
  live_blockers: string[];
  /** what the desk says of its mode (an older core says only `exec_mode`): see src/modeLine.ts */
  mode?: ExecMode;
  /** why the desk is in PAPER, one sentence (null when it is LIVE) */
  mode_reason?: string | null;
  /** an account and a usable agent key are in place and LIVE is allowed here */
  live_ready?: boolean;
  /** the switch happened, but the choice could not be saved for the next start */
  save_error?: string | null;
}

export type AccountRole = { kind: "unknown" } | { kind: "master" } | { kind: "sub"; master: string } | { kind: "unsupported"; reason: string };

export interface FeeTier {
  source: "account" | "base";
  /** validator perps, after the referral discount (HIP-3 markets scale these by their deployer) */
  taker_bps: number;
  maker_bps: number;
  spot_taker_bps: number;
  spot_maker_bps: number;
  referral_discount: number;
  staking_discount: number;
  volume_14d: number;
  read_ms: number | null;
}

export interface ZeroTrust {
  /** the only hosts this process can open a connection to */
  allowed_hosts: string[];
  /** checked at runtime: foreign and look-alike hosts are refused */
  lock_holds: boolean;
  telemetry: number;
  key_scope: string;
  master_key_held: boolean;
  /** public source repository (empty in a dev build) */
  repo_url: string;
  /** the read-only market feeds are on, by the switch in Setup or the --allow-reference-feeds flag (an older core sends none) */
  reference_feeds?: boolean;
  /** the public market-data hosts that option opens; empty without it */
  reference_hosts?: string[];
  /** (RC7 «B») the person's read endpoints: the bots' reads of the market only, never an order */
  read_endpoint_hosts?: string[];
  /** Top traders (opt-in) is on, by the switch in Setup or the --allow-top-traders flag (an older core sends none) */
  top_traders?: boolean;
  /** the leaderboard host that option opens; empty without it */
  top_traders_hosts?: string[];
}

export interface Hello {
  /** when this core started (ms): a new value is a new core session, even with identical settings */
  session?: number;
  version: string;
  network: Network;
  /** what the next start without --network will use (null: nothing saved) */
  network_saved?: Network | null;
  exec_mode: ExecMode;
  requested_mode: ExecMode;
  live_blockers: string[];
  /** what the desk says of its mode (an older core says only `exec_mode`): see src/modeLine.ts */
  mode?: ExecMode;
  mode_reason?: string | null;
  live_ready?: boolean;
  allow_mainnet_live: boolean;
  config_path: string;
  account: string | null;
  account_role: AccountRole;
  accounts: SavedAccount[];
  agent: string | null;
  agent_approved: boolean | null;
  /** where the agent's private key is kept: a credential store's name, or a plain key file */
  agent_key_store?: string | null;
  /** the key is in a credential store or the encrypted vault, not in a plain file */
  agent_key_encrypted?: boolean;
  /** the fee rates every estimate is priced with: the account's (`userFees`) or the base tier */
  fees?: FeeTier;
  zero_trust: ZeroTrust;
  guard_profiles: { key: GuardProfile; label: string; hint: string }[];
  builder: {
    active: boolean;
    /** paper mode charges the configured rate even without a builder address */
    simulated: boolean;
    address: string | null;
    /** a release build carries its publisher's builder address; a dev build has none */
    default_compiled: boolean;
    /** the address was set in kerf.toml (Advanced override, developer builds only) */
    overridden: boolean;
    /** this build may use another builder address (developer builds only) */
    override_allowed: boolean;
    fee_bps_growth: number;
    fee_bps_standard: number;
    nominal_bps_growth: number;
    nominal_bps_standard: number;
    max_fee_bps: number;
    max_fee_rate: string;
    approved_tenths: number | null;
  };
  dexs: { name: string; full_name: string; index: number; loaded: boolean }[];
  dex_count: number;
  universe_error: string | null;
  /** v1.2.3: the HIP-3 dexes whose market list has not loaded (still being read, or failed): empty once the list is whole (an older core sends none) */
  dexs_missing?: string[];
  /** v1.2.3: one sentence about a market list that is not whole ("Still reading the xyz dex"); null once it is (an older core sends none) */
  markets_note?: string | null;
  /** set only by the website's sandbox (ui/src/demo): a simulated core on simulated market data */
  sandbox?: boolean;
}

/** [price, size, number of orders] */
export type BookLevel = [string, string, number];

export interface Book {
  coin: string;
  time: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

/**
 * One trade of the tape: [time ms, price, size, aggressor, key]. "B": the buyer took, "A": the seller. The key is an
 * opaque number that names the account that took (the same one on every print of it, in no way its address); a core
 * that does not know the parties sends no key, and such a print is a row of its own.
 */
export type TapePrint = [number, string, string, "B" | "A", number?];

/** Aggressive buy and sell notional of one window, USD. */
export interface CvdWindow {
  buy: number;
  sell: number;
}

/** The last minute and the last five minutes, computed by the core. */
export interface Cvd {
  m1: CvdWindow;
  m5: CvdWindow;
}

export interface PulsePoint {
  t: number;
  mid: number;
  spread_bps: number;
  div_bps: number | null;
  bid_usd: number;
  ask_usd: number;
}

export interface Timing {
  decide_us: number | null;
  sign_us: number | null;
  ack_ms: number | null;
  /** 1.3.0: µs from the handing to the signer to the request leaving (an older line has none) */
  send_us?: number | null;
  /** 1.3.0: the nonce the action was signed with */
  nonce?: number | null;
  /** 1.3.0: the client order id of the action's (first) order */
  cloid?: string | null;
  /** 1.3.0: the builder code the order left with: `none`, `kerf:<tenths of a bp>`, `other:<…>` */
  builder?: string | null;
}

export interface EngineEvent extends Timing {
  t_ms: number;
  kind: string;
  text: string;
}

export interface Savings {
  saved_usd: number;
  saved_bps: number;
  price_saved_usd: number;
  fee_saved_usd: number;
  benchmark_px: number;
  benchmark_complete: boolean;
  arrival_mid: number;
  fill_vwap: number | null;
  filled_sz: number;
  filled_usd: number;
  taker_fee_usd: number;
  fees_paid_usd: number;
  builder_fee_usd: number;
  taker_fee_bps: number;
  maker_fee_bps: number;
  builder_fee_bps: number;
  headline: string;
}

export interface ShieldStats {
  retreats: number;
  depth_shocks: number;
  imbalances: number;
  oracle_shifts: number;
  verdicts: number;
  confirmed: number;
  false_alarms: number;
  adverse_bps_sum: number;
  /** estimated adverse selection avoided by confirmed retreats, USD */
  saved_usd_est: number;
}

export interface Chase {
  id: number;
  coin: string;
  is_buy: boolean;
  total_sz: string;
  filled_sz: string;
  progress: number;
  phase: string;
  outcome: "done" | "canceled" | "failed" | null;
  reason: string;
  resting_px: string | null;
  resting_sz: string | null;
  limit_px: string | null;
  offset_ticks: number;
  max_chase_bps: number;
  slice_sz: string | null;
  /** iceberg slices randomized (+-15 % size, 100-400 ms pauses) */
  stealth: boolean;
  reduce_only: boolean;
  reprice_mode: "modify" | "cancel_replace";
  /** Strict Zero-Overfill: re-priced by cancel + final status + new order (absent from older cores) */
  zero_overfill?: boolean;
  requote_interval_ms: number;
  builder_lost_on_modify: boolean;
  stats: { placed: number; requotes: number; alo_rejects: number; cancels: number; fills: number; slices_done: number; /** v1.3: orders that took liquidity, and steps one tick in front of the queue */ takes?: number; steps_in?: number };
  shield: { enabled: boolean; active_until_ms: number | null; stats: ShieldStats };
  /** v1.3: how hard the order presses for its fill (a core of 1.2 sends none: passive) */
  urgency?: "passive" | "normal" | "urgent" | "now";
  /** when what is left is taken through the spread, if nothing else does it first; null: never (passive) */
  take_at_ms?: number | null;
  /** what is left is being taken at market, and why */
  taking?: string | null;
  /** what filled resting, and what was taken */
  maker_sz?: string;
  taker_sz?: string;
  /** the queue model's view of the resting order; null with nothing resting or too little tape read */
  forecast?: import("./urgency").QueueForecast | null;
  /** the Toxicity Guard of the task (absent from older cores) */
  toxicity?: ChaseToxicity;
  savings: Savings;
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
}

/** What a Smart Maker task does on one-sided flow: `none`, a step back (`retreat`) or off the book (`pause`). */
export type ToxicityState = "none" | "retreat" | "pause";

/** The Toxicity Guard of a task as the core reports it. */
export interface ChaseToxicity {
  enabled: boolean;
  state: ToxicityState;
  /** ticks behind the touch the guard holds the order now */
  ticks: number;
  until_ms: number | null;
  vpin: number | null;
  obi: number | null;
  stats: { retreats: number; pauses: number; absorption_returns: number };
}

/** The Toxicity Guard as `POST /api/chase/start` takes it (absent: off). */
export interface ToxicityConfig {
  enabled: boolean;
  vpin_high: number;
  vpin_pause: number;
  obi_against: number;
  retreat_ticks: number;
  hold_ms: number;
  vpin_release: number;
  absorption_returns: boolean;
}

/** Adaptive Slice as `POST /api/twap/start` and `/api/twap/preview` take it (absent: the even schedule). */
export interface AdaptiveConfig {
  depth_share: number;
  depth_bps: number;
  min_interval_ms: number;
  max_interval_ms: number;
  max_slice_usd: number | null;
  /** a slice trades at most this many times the even schedule's pace over its gap (1 to 20) */
  pace_cap: number;
}

/** What the last adaptive slice of a TWAP was sized and timed on. */
export interface AdaptiveSliceView {
  /** the size on the order's side within `depth_bps` of the mid, USD */
  depth_usd: number;
  obi: number | null;
  spread_bps: number | null;
  /** -1 (the book leans the order's way) to +1 (it leans toward the price leaving the order) */
  urgency: number;
  slice_usd: number;
  interval_ms: number;
  /** the slice was made larger to keep to the duration */
  held_to_schedule: boolean;
  /** the book would have taken more: the pace cap held the slice back (never together with `held_to_schedule`) */
  pace_capped: boolean;
}

export type RouterPhase = "working" | "paused" | "catching up" | "closing" | "done" | "canceled" | "failed";

/** Why a venue (or a whole TWAP) is not quoting: stale data or the HIP-3 guard, the Price Guard, the Max Spread Guard. */
export type HoldReason = "paused" | "guard" | "spread" | "no book" | "failed";

/** One deployer's share of a routed order. */
export interface RouterLeg {
  /** engine id of this venue's orders and of its exchange stop */
  id: number;
  coin: string;
  share_sz: string;
  filled_sz: string;
  taker_sz: string;
  /** "closed" once the task is over */
  state: "working" | "closed" | HoldReason;
  message: string;
  chase: Chase;
}

/** A size worked on one market or split across deployers of the same contract. */
export interface RouterSnapshot {
  id: number;
  is_buy: boolean;
  /** the venues' markets, the first one first */
  coins: string[];
  split: boolean;
  total_sz: string;
  filled_sz: string;
  filled_usd: number;
  avg_px: number | null;
  progress: number;
  phase: RouterPhase;
  outcome: Chase["outcome"];
  reason: string;
  price_limit: string | null;
  legs: RouterLeg[];
  stats: { reallocations: number; catch_ups: number; iocs_sent: number; fills: number };
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
}

export type SliceMode = "carry" | "strict_passive" | "catch_up";

/** A TWAP's fills against taking each slice at its start, which is what the exchange's own TWAP does. */
export interface TwapSavings {
  saved_usd: number;
  saved_bps: number;
  price_saved_usd: number;
  fee_saved_usd: number;
  builder_fee_usd: number;
  benchmark_usd: number;
  filled_usd: number;
}

export interface TwapSnapshot {
  id: number;
  coin: string;
  is_buy: boolean;
  total_sz: string;
  released_sz: string;
  filled_sz: string;
  filled_usd: number;
  avg_px: number | null;
  progress: number;
  phase: RouterPhase;
  pause_reason: HoldReason | null;
  outcome: Chase["outcome"];
  reason: string;
  mode: SliceMode;
  randomize: boolean;
  slices: number;
  slices_released: number;
  slice_interval_ms: number;
  next_slice_in_ms: number | null;
  duration_ms: number;
  /** the schedule's own clock: it stands still while paused */
  elapsed_ms: number;
  max_spread_bps: number | null;
  savings: TwapSavings;
  /** Adaptive Slice settings, and what its last slice was sized on (absent or null: the even schedule) */
  adaptive?: AdaptiveConfig | null;
  adaptive_last?: AdaptiveSliceView | null;
  router: RouterSnapshot;
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
}

/** What a TWAP with the form's settings would do (`est_*` are null while the book is not live). */
export interface TwapPreview {
  slices: number;
  slice_interval_ms: number;
  slice_usd: number;
  total_usd: number;
  est_saved_bps: number | null;
  est_saved_usd: number | null;
  taker_cost_bps: number | null;
  passive_cost_bps: number | null;
  book_complete: boolean | null;
  taker_fee_bps: number;
  maker_fee_bps: number;
  builder_fee_bps: number;
}

/** `armed`: an exchange trigger was sent and rests on Hyperliquid, not fired yet */
export type EntryState = "waiting" | "armed" | "fired" | "resting" | "closing" | "filled" | "unfilled" | "canceled" | "expired" | "missed" | "failed" | "interrupted";

/** Who watches the level: this desk (`local`) or a trigger order resting on Hyperliquid (`exchange`). */
export type EntryTrigger = "local" | "exchange";

/**
 * A conditional breakout entry: one capped order when the price crosses a level. With the local
 * trigger nothing rests on the exchange before the cross and the desk watches the trigger price
 * itself; an exchange trigger rests on Hyperliquid from the moment it is armed.
 */
export interface EntrySnapshot {
  id: number;
  coin: string;
  /** the market as shown (a spot pair by its name) */
  name: string;
  /** what crosses: "mark price" (perp) or "book mid" (spot) */
  trigger: string;
  is_buy: boolean;
  cross: "up" | "down";
  level: string;
  /** the order's limit: the level moved by the cap against the order */
  limit_px: string;
  total_sz: string;
  style: "ioc" | "limit";
  cap_bps: number;
  rest_ms: number;
  expires_ms: number | null;
  state: EntryState;
  reason: string;
  /** why readings do not count right now (stale data, a lapsed dead man's switch) */
  held: string | null;
  /** why a cross would be refused right now (the HIP-3 Guard) */
  refusal: string | null;
  /** readings beyond the level in a row, and how many a cross needs */
  confirm: [number, number];
  last_px: number | null;
  filled_sz: string;
  avg_px: string | null;
  partial: boolean;
  created_ms: number;
  fired_ms: number | null;
  finished_ms: number | null;
  rest_until_ms: number | null;
  bracket: ExchangeStopConfig | null;
  protect?: ProtectConfig | null;
  risk_usd: number | null;
  /** restored from the last session and not yet checked against a live price */
  restored: boolean;
  /** an older core sends neither of the two: its triggers are all local */
  trigger_mode?: EntryTrigger;
  /** the exchange trigger was acknowledged and rests on Hyperliquid */
  on_exchange?: boolean;
  events: EngineEvent[];
}

/** What an entry with the form's settings would be (`/api/entry/preview`). */
export interface EntryPreview {
  coin: string;
  is_buy: boolean;
  cross: "up" | "down";
  level: string;
  limit_px: string;
  size: string;
  notional_usd: number;
  /** the trigger price right now */
  price: number;
  trigger: string;
  distance_pct: number;
  loss_at_stop_usd: number | null;
  risk_usd: number | null;
  confirm_readings: number;
  confirm_ms: number;
  /** buy on a cross up or sell on a cross down */
  natural: boolean;
  trigger_mode?: EntryTrigger;
  /** what an exchange trigger means for the exchange stop; null for a local trigger */
  notice?: string | null;
}

export type ProtectConfig =
  | {
      mode: "auto_be";
      /** profit in % of the entry that moves the stop to breakeven; 0 when `trigger_bps` sets it or only the first take-profit does */
      trigger_pct: number;
      /** or that profit in bps of the entry (1 to 10000); never both */
      trigger_bps?: number;
      /** bps beyond the fee breakeven (the entry and the round-trip fees at the account's rates), 0 to 500; null or 0: exactly the fee breakeven */
      offset_bps: number | null;
      /** moves to breakeven as soon as the first take-profit of the position's ladder fills; with a profit trigger too: whichever comes first, alone it is valid */
      after_tp1?: boolean;
      cooldown_ms: number;
    }
  | {
      mode: "trail";
      /** profit in % of the entry that starts the trail; 0 with no `activate_px`: it trails at once */
      activate_pct: number;
      /** distance in % of the best mark; 0 when `trail_bps` or `trail_usd` sets it */
      trail_pct: number;
      min_step_bps: number;
      /** or the distance in bps of the best mark */
      trail_bps?: number | null;
      /** or the distance in price units */
      trail_usd?: number | null;
      /** or the mark price that starts the trail */
      activate_px?: number | null;
      cooldown_ms: number;
    };

/** What fires a protector: Auto-BE by profit, by the first take-profit or by whichever comes first; a trail at its activation or at once. */
export type ProtectTrigger = "profit" | "tp1" | "profit_or_tp1" | "activation" | "at_once";

/** Auto-BE or a step trailing stop on a position: it moves the real exchange stop. */
export interface ProtectSnapshot {
  coin: string;
  is_long: boolean;
  mode: ProtectConfig["mode"];
  state: "armed" | "moving" | "trailing" | "done" | "closed" | "canceled" | "paused";
  badge: "BE ARMED" | "BE DONE" | "TRAIL ARMED" | "TRAILING";
  entry_px: number;
  /** mark level that fires Auto-BE / starts the trail; null for Auto-BE only after the first take-profit and for a trail that follows from the start */
  trigger_px: number | null;
  /** what fires it */
  trigger: ProtectTrigger;
  /** the breakeven stop as it stands, on the tick grid (Auto-BE; null for a trail) */
  breakeven_px: number | null;
  stop_px: number | null;
  peak_px: number | null;
  /** the exchange's mark price as last seen (its triggers fire on it, not on the book's middle) */
  mark_px: number | null;
  moves: number;
  refused: number;
  last_move_ms: number | null;
  message: string;
  config: ProtectConfig;
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
}

/** A cheaper listing of the same contract for a passive entry of this size. */
export interface VenueAdvice {
  coin: string;
  saves_bps: number;
  saves_usd: number;
  isolated_only: boolean;
  growth_mode: boolean;
  price_bps: number;
  fee_bps: number;
  funding_bps: number;
  label: string;
}

export interface VenuesView {
  coin: string;
  /** compared for a market order (a core before 1.3 compares passive entries only) */
  taker?: boolean;
  advice: VenueAdvice | null;
  rows: { coin: string; current: boolean; cost: { price_bps: number; fee_bps: number; funding_bps: number; total_bps: number }; depth_usd: number; spread_bps: number; growth_mode: boolean; isolated_only: boolean }[];
  /** venues a split could use, the current one included */
  valid_venues: number;
  /** a split of this size is possible right now */
  split: boolean;
  mismatched: number;
}

export interface Leg {
  coin: string;
  position: string;
  target_sz: string;
  entry_px: number | null;
  mid: number | null;
  pnl_usd: number | null;
  fees_usd: number;
  /** the part of `fees_usd` that went to the builder */
  builder_fees_usd?: number;
  /** funding booked to the leg: positive received, negative paid (not in `pnl_usd`) */
  funding_usd?: number;
  /** notional of everything the leg bought or sold to open */
  opened_usd?: number;
}

export interface SpreadPoint {
  t_ms: number;
  spread_pct: number;
  pnl_pct: number | null;
}

/** KERF's fee on one market: tier and rate (tenths of a basis point). */
export interface FeeStamp {
  tier: "growth" | "standard";
  tenths_bps: number;
  charged: boolean;
}

/** The client-side guard of Hyperliquid's request budgets. */
export interface RateGuard {
  state: "ok" | "burst" | "backoff" | "budget-low" | "budget-reserve" | "budget-exhausted";
  /** requests sent */
  sent: number;
  /** actions sent: a batch of n orders counts n (what the wallet's quota is charged) */
  actions?: number;
  denied: number;
  rate_limited: number;
  backoff_ms_left: number;
  tokens: number;
  budget_left: number | null;
  /** actions kept back for CANCEL ALL, FLATTEN ALL and Anti-Snipe */
  reserve?: number;
  /** re-quotes and new entries are slowed / stopped */
  slowed?: boolean;
  paused?: boolean;
  /** the wallet's quota (`userRateLimit`) */
  wallet_quota?: { level: "ok" | "warned" | "slowed" | "paused"; left: number | null; used: number | null; cap: number | null; cum_vlm: number | null; reserve: number; hits: number; last_ms: number | null };
  /** the IP address's weight: HTTP 429 answers to orders and to reads */
  ip_429?: {
    level: "ok" | "warned" | "paused";
    on_orders: number;
    on_reads: number;
    hits: number;
    last_ms: number | null;
    backoff_ms_left: number;
    /** the desk's own reads that wait for room in the minute (its own line, not a refusal of Hyperliquid's), and when the next one goes; null when none waits */
    waiting?: { reads: number; next_ms: number } | null;
    /** the request weight this IP address spent in the last 60 s, and the cap Hyperliquid allows it (1200 a minute): every account run from this machine shares them */
    weight_60s?: number;
    weight_cap?: number;
    /** what that weight went to, the heaviest first (at most twelve): the kind of request (`metaAndAssetCtxs`, `frontendOpenOrders`, `order`...), its weight with what its answers added, and how many were sent */
    by_kind?: { kind: string; weight: number; requests: number }[];
  };
}

/** The kill switch's epoch and its check against the exchange (`state.panic`). */
export interface PanicView {
  epoch: number;
  /** what started the epoch: "CANCEL ALL", "FLATTEN ALL", "Anti-Snipe" */
  last: string | null;
  last_ms: number | null;
  /** commands and requests from before the switch that were dropped */
  dropped: number;
  verify: { state: "checking" | "retrying" | "clean" | "leftovers" | "unverified"; reason: string; started_ms: number; rounds: number; canceled: number; left?: number; took_ms?: number; /** when the exchange was last asked what it still holds */ check_ms?: number } | null;
}

/** How FLATTEN ALL bounds its reduce-only IOC closes: the same cap each round, or 2 % -> 5 % -> 10 % (`state.flatten.mode`). */
export type FlattenMode = "capped" | "escalating";

/** The start-up check: what Hyperliquid already held when this session began, and that no algorithm of the last session was resumed. */
export interface StartupCheck {
  t_ms: number;
  positions: number;
  orders: number;
  stops: number;
  /** engines of the last session that were cut off */
  interrupted: number;
  /** the automation API starts on PAUSE BOTS */
  bots_paused: boolean;
  /** nothing found, nothing interrupted */
  clean: boolean;
}

/** A FLATTEN ALL (or Force flatten) that is closing now. */
export interface FlattenRun {
  reason: string;
  started_ms: number;
  running_ms: number;
  /** v1.3: until the last sweep that is set; null while only a pair's legs are left to close (an older core sends none) */
  left_ms?: number | null;
  rounds_sent: number;
  /** v1.2.2: closes Hyperliquid answered with HTTP 429 (the IP address's request limit): they never reached the book and are sent again */
  refused_429?: number;
  rounds: number;
  caps_pct: number[];
  /** how long after the press the account first showed no position */
  flat_ms: number | null;
}

/** How the last FLATTEN ALL ended: flat, or with a residual (`residual` is how many positions). */
export interface FlattenLast {
  reason: string;
  started_ms?: number;
  /**
   * `dust`: what is left is under Hyperliquid's $10 minimum order (nothing more can be sent for it). `unverified` (v1.2.1): nothing was found
   * to close, but a dex of the account could not be read since the press (`unread_dexs`), so a position there is unknown, not closed.
   */
  state: "flat" | "residual" | "dust" | "unverified";
  /** v1.2.1: the dexes Hyperliquid did not answer for (their own words: "Hyperliquid's own perps", "the xyz dex") */
  unread_dexs?: string[];
  rounds_sent: number;
  /** v1.2.2: closes of the run Hyperliquid answered with HTTP 429 */
  refused_429?: number;
  caps_pct: number[];
  flat_ms: number | null;
  took_ms: number;
  residual: number;
}

/** A position FLATTEN ALL could not close inside its cap. `confirmed` false: the account could not be read, and this is the position as last seen. */
export interface FlattenResidual {
  coin: string;
  szi: string;
  usd: number | null;
  confirmed: boolean;
  /** under Hyperliquid's $10 minimum order: no order can close it (an older core sends none) */
  dust?: boolean;
  /** the spot leg of a carry that FLATTEN ALL could not sell (an older core sends none) */
  spot?: boolean;
}

/** `state.flatten` and the answer of `GET` / `POST /api/flatten/config`: the Flatten Slippage Cap, the run in progress, how the last one ended and what is left. */
export interface FlattenView {
  mode: FlattenMode;
  /** the cap of the capped mode, percent of the price at the first closing round */
  slippage_cap_pct: number;
  /** the cap of each closing round of the next FLATTEN ALL */
  caps_pct: number[];
  /** the rounds of the escalating mode */
  escalation_pct: number[];
  /** the cap of Force flatten, and the widest a cap can be set */
  force_cap_pct: number;
  min_cap_pct: number;
  default_cap_pct: number;
  running: FlattenRun | null;
  last: FlattenLast | null;
  residual: FlattenResidual[];
  /** v1.2.1: the dexes the last FLATTEN ALL could not read and that are still unread (empty once they are read, or with the next run) */
  unread_dexs?: string[];
  residual_ms: number | null;
  /** the cap the residual survived, percent */
  residual_cap_pct: number;
  /** the saved default of FLATTEN ALL: it also sells the spot legs of the active Cash & Carry pairs opened in KERF (true when an older core sends none) */
  unwind_spot?: boolean;
  /** v1.2.0: what FLATTEN ALL would do with spot right now; an older core sends none */
  spot_plan?: FlattenSpotPlan;
}

/** v1.2.0: a spot holding in FLATTEN ALL's plan. */
export interface FlattenSpotLeg {
  /** the spot pair, as the desk names it ("HYPE/USDC") */
  coin: string;
  sz: string;
  usd: number | null;
  /** the Cash & Carry pair it is the leg of; null for spot outside any pair */
  pair_id: number | null;
  /** the perp of the same asset (the pair's short leg, or the open short that this spot happens to hedge) */
  perp: string | null;
}

/** v1.2.0 (`state.flatten.spot_plan`): FLATTEN ALL sells only the spot legs of active KERF Cash & Carry pairs; spot outside a pair is never sold. */
export interface FlattenSpotPlan {
  /** spot legs of the active Cash & Carry pairs opened in KERF: the only spot "Unwind spot carry legs" sells */
  carry_legs: FlattenSpotLeg[];
  /** spot held outside any KERF pair while a perp short of the same asset is open: never sold; closing the short leaves it unhedged */
  unhedged: FlattenSpotLeg[];
}

/** `POST /api/flatten/config`: any field may be left out. */
export interface FlattenConfigRequest {
  mode?: FlattenMode;
  slippage_cap_pct?: number;
  unwind_spot?: boolean;
}

/** `POST /api/flatten/force`. */
export interface FlattenForceAnswer {
  positions: number;
  cap_pct: number;
}

/** The watchdog of a market data connection that is open and silent (`state.feed_watchdog`). */
export interface FeedWatchdogView {
  state: "ok" | "STALE_FEED";
  held_ms: number | null;
  waiting_for: string[] | null;
  trips: number;
  last_trip_ms: number | null;
  last_recovery_ms: number | null;
}

/** A pair of two perps, or Spot-Perp Cash & Carry: buy the spot, short the same quantity of its perp. */
export type PairKind = "spread" | "carry";

export interface Pair {
  id: number;
  config: {
    /** "carry": leg A is the spot market, leg B its perp (an older core sends none: a spread) */
    kind?: PairKind;
    leg_a: string;
    leg_b: string;
    long_spread: boolean;
    usd_per_leg: number;
    beta: number;
    tp_pct: number | null;
    sl_pct: number | null;
    hedge_slippage_bps: number;
    fee_a: FeeStamp;
    fee_b: FeeStamp;
    close_mode: CloseMode;
    maker_close_timeout_ms: number;
    shield_enabled: boolean;
    funding_guard: FundingGuardConfig | null;
    /** how the pair was entered (an older core does not send it: passive). A dollar-neutral pair is one whose beta is 1: the core keeps no other word for it */
    entry?: PairEntry;
  };
  /** "reverted": a carry whose perp hedge was refused for good sold its spot back by itself (flat, aborted) */
  state: "opening" | "open" | "closing" | "closed" | "reverted" | "failed";
  reason: string;
  leg_a: Leg;
  leg_b: Leg;
  pnl_usd: number | null;
  pnl_pct: number | null;
  /** funding booked to the pair (both legs): positive received, negative paid. Not in `pnl_usd`. */
  funding_usd?: number;
  /** settlements (hours) the pair was paid at; a spread's two legs of one hour count once */
  funding_payments?: number;
  last_funding_ms?: number | null;
  /** when the pair's first fill arrived */
  held_since_ms?: number | null;
  unhedged_usd: number;
  hedges: number;
  last_hedge_ms: number | null;
  max_hedge_ms: number | null;
  last_hedge_timing: Timing;
  chase: Chase;
  close_chase: Chase | null;
  close_mode: CloseMode;
  series: SpreadPoint[];
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
  funding_guard: { config: FundingGuardConfig; net_apr_pct: number | null; below_since_ms: number | null; tripped: boolean } | null;
  /** mid A / mid B; null while a leg has no mid */
  ratio?: number | null;
  /** z-score of the spread at the current mids, against the last statistics of these legs built with the beta the pair trades; null without them */
  z_score?: number | null;
  z_stats?: PairZStats | null;
  /** what the pair collects now at its beta, % a year of leg A's notional */
  net_funding_apr_pct?: number | null;
  /** `pnl_usd` plus `funding_usd` */
  net_pnl_usd?: number | null;
}

/** The statistics behind a pair card's z-score. */
export interface PairZStats {
  interval: PairInterval;
  bars: number;
  at_ms: number;
  mean_ratio: number;
  half_life_bars: number | null;
  correlation: number;
}

/** Funding-Flip Auto-Exit of a pair. */
export interface FundingGuardConfig {
  min_net_apr_pct: number;
  sustain_ms: number;
}

export interface GuardConfig {
  oracle_warn_pct: number;
  oracle_trip_pct: number;
  depth_window_pct: number;
  depth_drop_pct: number;
  spread_mult: number;
  spread_min_bps: number;
  median_window: number;
  min_samples: number;
  recover_ms: number;
  auto_cancel: boolean;
  protective_mode: boolean;
  oracle_stop_pct: number;
  /** Cross-Deployer Oracle Guard */
  cross_deployer: boolean;
  cross_deployer_trip_pct: number;
  /** Weekend strict by the calendar: never, always, or inside the weekly window (an older core sends none) */
  weekend_mode?: WeekendMode;
  /** the window of `auto`, in UTC: "Fri 20:45" */
  weekend_start?: string;
  weekend_end?: string;
}

export interface GuardCoin {
  coin: string;
  status: "warmup" | "ok" | "warn" | "tripped";
  reasons: string[];
  sensors: {
    mark_px: number | null;
    oracle_px: number | null;
    oracle_div_pct: number | null;
    depth_usd: number | null;
    depth_median_usd: number | null;
    depth_drop_pct: number | null;
    spread_bps: number | null;
    spread_median_bps: number | null;
    samples: number;
    peer_oracle_median: number | null;
    peer_oracle_dev_pct: number | null;
    peers: number;
    peer_units_ok: boolean;
  };
  tripped_since_ms: number | null;
  reduce_only: boolean;
  oracle_stop: { is_long: boolean; stop_px: number; manual: boolean } | null;
  position: string;
}

export type GuardProfile = "standard" | "weekend_strict" | "scalp";

export type WeekendMode = "off" | "on" | "auto";

/** The guard's weekend mode, and the user's own settings Weekend strict stands in for. */
export interface GuardWeekend {
  mode: WeekendMode;
  /** the weekly window of `auto`, in UTC: "Fri 20:45" */
  start: string;
  end: string;
  /** Weekend strict is in force by the mode: `on`, or `auto` inside the window */
  strict: boolean;
  /** `auto`: when the thresholds switch next, by the core's clock (null before its first reading) */
  next_change_ms: number | null;
  /** the user's own settings: in force whenever Weekend strict is not, and what is saved */
  weekday: GuardConfig;
  /** the one-click profile those match (null = custom) */
  weekday_profile: GuardProfile | null;
}

export interface Guard {
  /** the settings in force */
  config: GuardConfig;
  /** the one-click profile the thresholds match (null = custom) */
  profile: GuardProfile | null;
  /** an older core sends none */
  weekend?: GuardWeekend;
  coins: GuardCoin[];
  trips: number;
  events: EngineEvent[];
}

export interface Order {
  oid: number;
  coin: string;
  is_buy: boolean;
  px: string;
  sz: string;
  orig_sz: string;
  owner: string;
  reduce_only: boolean;
  t_ms: number;
  /** trigger orders (exchange stops) */
  trigger_px?: string;
  tpsl?: "sl" | "tp";
  /** a take-profit rung of a ladder: which one (0-based), of how many, and its share of the position */
  rung?: OrderRung;
  /** the core can move it (`/api/orders/move`): the chart draws a drag handle on its line */
  movable?: boolean;
}

export interface OrderRung {
  index: number;
  of: number;
  share_pct: number;
}

/** An exchange-side stop attached to a Smart Maker or Ladder task. */
export interface ExchangeStopConfig {
  stop_pct?: number;
  stop_px?: number;
  tp_pct?: number;
  tp_px?: number;
  /** or a take-profit ladder: up to 4 rungs, each closing its share of the position */
  tp_ladder?: TpRung[];
}

/** One rung of a take-profit ladder as sent: a price or a distance from the entry, and a share. */
export interface TpRung {
  px?: number;
  pct?: number;
  share_pct: number;
  /** set by the core once the rung has fired */
  done?: boolean;
}

/** One rung of a take-profit ladder as the core shows it. */
export interface RungView {
  share_pct: number;
  pct: number | null;
  /** on the tick grid; empty while a rung set in percent has no entry to count from */
  trigger_px: string;
  sz: string;
  state: "waiting" | "placing" | "armed" | "moving" | "done" | "small" | "rejected";
  message: string;
}

export interface StopLeg {
  trigger_px: string;
  sz: string;
  state: "placing" | "armed" | "canceling" | "gone" | "rejected";
  message: string;
}

export interface ExchangeStop {
  engine_id: number;
  coin: string;
  is_long: boolean;
  position: string;
  avg_entry: number | null;
  status: "waiting" | "arming" | "armed" | "resizing" | "rejected" | "flat" | "disarmed";
  sl: StopLeg | null;
  tp: StopLeg | null;
  stop_pct: number | null;
  stop_px: number | null;
  tp_pct: number | null;
  /** the take-profit ladder rung by rung (empty with a single take-profit; `tp` is null with one) */
  tp_ladder?: RungView[];
  /** set from the positions table on a position held already (follows its size) */
  position_stop: boolean;
  events: EngineEvent[];
}

export interface Position {
  coin: string;
  szi: string;
  entry_px: number;
  mark_px: number | null;
  notional: number | null;
  upnl: number | null;
  realized: number | null;
  /** of `realized`, what came in since the position held now was opened; absent in LIVE, on a flat market and from an older core */
  realized_open?: number | null;
  /** the exchange's margin of the position (live), or notional / leverage (paper); absent from an older core */
  margin_used?: number | null;
  /** the exchange's liquidation price; none on paper */
  liquidation_px?: number | null;
  leverage?: number | null;
  cross?: boolean | null;
  /** Hyperliquid's auto-deleveraging index of the position, and its rank among the account's positions in profit (1 = first) */
  adl_index?: number | null;
  adl_rank?: number | null;
  /** v1.2.0: where BE would put the stop right now, by the core's own formula (the button's tooltip prints this and computes nothing); an older core sends none */
  be?: PositionBe | null;
}

/** v1.2.0: the breakeven stop of a position as the core would set it now (`state.positions[].be`). */
export interface PositionBe {
  /** the stop's trigger price on the market's price grid; null while there is no entry price */
  stop_px: number | null;
  /** how far beyond the entry it stands, in bps (the fees of the way in and out, and the funding paid) */
  buffer_bps: number;
  /** BE can be set now: the position is far enough in profit */
  ok: boolean;
  /** why not, in the core's words (the same words the button refuses with) */
  problem: string | null;
}

export interface ExecLog extends Timing {
  /** v1.2.0: the row's own number, growing by one; stable for the life of the row (an older core sends none) */
  seq?: number;
  t_ms: number;
  owner: string;
  kind: string;
  coin: string;
  detail: string;
  result: string;
  ok: boolean;
  paper: boolean;
  /** a fill row: markouts arrive at +1 s / +5 s / +30 s */
  fill?: boolean;
  m1_bps?: number;
  m1_usd?: number;
  m5_bps?: number;
  m5_usd?: number;
  m30_bps?: number;
  m30_usd?: number;
  /** a fill row: what it cost against the mid its order was sent at, when that mid is known (positive: worse than the mid) */
  slip_usd?: number;
  slip_bps?: number;
  /** a fill row: its fees, KERF's share inside */
  fee_usd?: number;
  /** a fill row: the estimate its order was sent with, when it had one (its receipt: `GET /api/cost/receipt?est=`) */
  est?: number;
}

export interface Alert {
  id: number;
  t_ms: number;
  level: "info" | "critical";
  coin: string;
  message: string;
  /** a cue to play with it (extension radar rules ask for "signal") */
  sound?: "signal";
}

/** The HIP-3 market of the ticket (`selected.hip3`): who lists it, what its oracle does, the spread against the usual. */
export interface Hip3View {
  dex: string;
  dex_name: string | null;
  deployer: string | null;
  category: string | null;
  /** the deployer's note on the market */
  about: string | null;
  /** `closed`: the oracle rarely moves and the mark left it */
  oracle: { base: "reading" | "open" | "quiet" | "closed"; moved: number; steps: number; gap_bps: number | null };
  spread_bps: number | null;
  usual_spread: { bps: number; hours: number } | null;
  oi_usd: number | null;
  oi_cap_usd: number | null;
  taker_bps: number;
  maker_bps: number;
  growth_mode: boolean;
  warnings: string[];
}

export interface Alternative {
  coin: string;
  dex: string;
  growth_mode: boolean;
  spread_bps: number | null;
  funding: number;
  volume: number;
  mark: number;
  taker_bps: number;
  maker_bps: number;
  same_collateral: boolean;
  better: string[];
}

export interface Impact {
  coin: string;
  is_buy: boolean;
  size: number;
  notional_usd: number;
  mid: number;
  touch_px: number;
  touch_usd: number;
  maker_px: number;
  sweep_vwap: number;
  sweep_worst_px: number;
  sweep_levels: number;
  book_complete: boolean;
  impact_bps: number;
  half_spread_bps: number;
  taker_fee_bps: number;
  maker_fee_bps: number;
  builder_fee_bps: number;
  taker_cost_usd: number;
  taker_cost_bps: number;
  maker_cost_usd: number;
  maker_cost_bps: number;
  est_savings_usd: number;
  est_savings_bps: number;
  /** the readings of the market's flow meter for the side the order would rest on (a core of 1.3; null while it has read too little of the tape) */
  flow?: import("./estimate").Flow | null;
  /** the queue model the desk works with: the tapes' one corrected by the desk's own orders (a core of 1.3) */
  model?: import("./estimate").Model | null;
}

export type OrderState = "pending" | "resting" | "filled" | "canceled" | "rejected";
export type Profile = "flat" | "linear" | "exponential" | "front_loaded";

export interface LadderLevel {
  px: string;
  sz: string;
  usd: number;
  dist_bps: number;
  filled: string;
  state: OrderState;
  oid: number | null;
  message: string;
}

export interface LadderTp {
  level: number;
  px: string;
  sz: string;
  filled: string;
  state: OrderState;
  tif: string;
  message: string;
}

export interface Ladder {
  id: number;
  coin: string;
  is_buy: boolean;
  profile: Profile;
  tp_bps: number | null;
  phase: "placing" | "working" | "take-profit" | "settling" | "failed" | "pulled" | "done";
  reason: string;
  levels: LadderLevel[];
  tps: LadderTp[];
  total_usd: number;
  filled_usd: number;
  filled_sz: string;
  avg_fill_px: number | null;
  resting: number;
  filled_levels: number;
  tp_resting: number;
  tp_filled: number;
  realized_usd: number;
  fees_usd: number;
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
  /** a move gives the grid a new id: the first id of the chain, the neighbours in it, and whether a move is on its way (an older core sends none) */
  origin?: number;
  moved_from?: number | null;
  moved_to?: number | null;
  move_pending?: boolean;
}

export interface LadderPreview {
  levels: { px: string; sz: string; usd: number; dist_bps: number }[];
  total_usd: number;
  maker_fee_bps: number;
  fees_if_filled_usd: number;
  reference: string | null;
  /** Max Risk ($) mode: the sizing behind the grid */
  risk: { risk_usd: number; total_usd: number; target_usd: number; avg_entry_px: number; stop_px: number; loss_usd: number; fees_usd: number } | null;
}

/** Whose leverage a margin estimate is counted at: "unread" is LIVE before the exchange has named the account's. */
export type LeverageSource = "account" | "paper" | "typed" | "unread";

export interface RiskSize {
  size: string;
  notional_usd: number;
  /** null while the account's leverage on the market is unread */
  margin_usd: number | null;
  leverage: number | null;
  leverage_source?: LeverageSource;
  loss_at_stop_usd: number;
  fees_usd: number;
  stop_px: number;
}

export interface PairRiskSize {
  usd_per_leg: number;
  notional_b_usd: number;
  margin_usd: number | null;
  leverage_source?: LeverageSource;
  loss_at_stop_usd: number;
  exit_fees_usd: number;
}

/** A share of the available margin as an order size (`usd` is per leg for a pair). */
export interface PctSize {
  /** null while the account's leverage is unread: no size is offered then, and `note` says so */
  usd: number | null;
  available_usd: number;
  leverage: number | null;
  cross: boolean | null;
  leverage_source?: LeverageSource;
  note: string;
}

export type RadarClass = "all" | "hip3" | "crypto";

export interface ArbRow {
  base: string;
  long: string;
  short: string;
  long_px: number;
  short_px: number;
  gap_bps: number;
  oracle_gap_bps: number;
  edge_bps: number;
  exec_edge_bps: number | null;
  net_exec_bps: number | null;
  funding_apr_pct: number;
  long_growth: boolean;
  short_growth: boolean;
  same_collateral: boolean;
  venues: number;
  volume_usd: number;
  hip3: boolean;
  age_ms: number;
  long_iso: boolean;
  short_iso: boolean;
  oi_flag: OiFlag | null;
}

/** near the market's OI cap, or crowded open interest with a wide basis or high funding */
export type OiFlag = "CAP" | "OI STRESS";

export interface DislocationRow {
  coin: string;
  hip3: boolean;
  growth_mode: boolean;
  mark: number;
  oracle: number;
  dislocation_bps: number;
  mid_dislocation_bps: number | null;
  funding_apr_pct: number;
  volume_usd: number;
  oi_usd: number;
  live: boolean;
  age_ms: number;
  iso: boolean;
  oi_flag: OiFlag | null;
}

export interface FundingRow {
  coin: string;
  hip3: boolean;
  growth_mode: boolean;
  funding_hourly: number;
  apr_pct: number;
  earns: "long" | "short";
  premium_bps: number | null;
  mark: number;
  volume_usd: number;
  oi_usd: number;
  age_ms: number;
  iso: boolean;
  oi_flag: OiFlag | null;
}

export interface ThinRow {
  coin: string;
  hip3: boolean;
  spread_bps: number;
  median_spread_bps: number | null;
  widening: number | null;
  bid_usd: number;
  ask_usd: number;
  depth_source: "book" | "top";
  imbalance: number;
  impact_width_bps: number | null;
  oi_usd: number;
  funding_apr_pct: number;
  score: number;
  iso: boolean;
  oi_flag: OiFlag | null;
}

/**
 * A spot market with a linked perp, scored for Cash & Carry (buy the spot, short the perp). Costs
 * are bps of one leg; `breakeven_hours` is null while funding is not positive.
 */
export interface CarryRow {
  spot: string;
  perp: string;
  name: string;
  base: string;
  spot_mid: number;
  perp_mid: number;
  /** (perp mid - spot mid) / spot mid */
  basis_bps: number;
  funding_apr_pct: number;
  funding_avg_apr_pct: number | null;
  /** Net Entry Cost: fees and spread of both legs on the way in */
  entry_cost_bps: number;
  round_trip_cost_bps: number;
  /** hours of funding that pay for entry + exit */
  breakeven_hours: number | null;
  spot_volume_usd: number;
  perp_volume_usd: number;
  /** where the average comes from, or how far its sampling got ("collecting 3/15 min") */
  funding_avg_note?: string;
  /** "ticker" on testnet, where spot and perp prices are unrelated; "price" otherwise */
  linked_by?: "ticker" | "price";
}

/** `POST /api/carry/preview`: what a carry of this size buys, needs and costs. */
export interface CarryPreview {
  /** spot quantity bought, and the same quantity shorted on the perp */
  base_sz: string | number;
  spot_usd: number;
  /** `null` (with `leverage`): live, the account's leverage on the perp is not read from Hyperliquid yet, so there is no margin to count */
  perp_margin_usd: number | null;
  leverage: number | null;
  /** whose leverage that is: the account's as Hyperliquid has it, the paper session's, or none yet (`reason` says why); an older core sends none */
  leverage_source?: "account" | "paper" | "unread";
  account_mode: "standard" | "unified";
  spot_usdc_available: number;
  perps_available: number;
  funds_ok: boolean;
  /** which side is short of funds and by how much, or why the leverage is not known yet */
  reason: string | null;
  basis_bps: number;
  funding_apr_pct: number;
  entry_cost_bps: number;
  round_trip_cost_bps: number;
  breakeven_hours: number | null;
}

export interface Radar {
  filter: { class: RadarClass; min_volume_usd: number };
  arbs: ArbRow[];
  dislocations: DislocationRow[];
  funding: FundingRow[];
  thin: ThinRow[];
  /** sorted by funding APR, best first; an older core sends none */
  carry?: CarryRow[];
  stats: { markets: number; with_ctx: number; live_ctx: number; with_bbo: number; groups: number; newest_ctx_ms: number; unit_mismatch_groups: number };
}

export interface PairPoint {
  t: number;
  mid_a: number;
  mid_b: number;
  spread_bps: number;
  z: number | null;
  funding_apr_pct: number | null;
}

export interface Exposure {
  long_usd: number;
  short_usd: number;
  net_usd: number;
  gross_usd: number;
  positions: number;
}

export interface State {
  now: number;
  uptime_ms: number;
  ws: { connected: boolean; rtt_ms: number | null; reconnects: number };
  api_rtt_ms: number | null;
  selected: {
    coin: string;
    ctx: { mark: number; oracle: number; mid: number | null; funding: number; div_pct: number; open_interest: number } | null;
    reduce_only: boolean;
    alternatives: Alternative[];
    isolated_only: boolean;
    oi_cap_usd: number | null;
    /** null for a market of the validators or a spot pair; an older core sends none */
    hip3?: Hip3View | null;
    /** leverage and margin mode: the account's (live), this paper session's, or the default */
    leverage: LeverageView;
  };
  dms: {
    /** turned on by the user for this session (off at every start); an older core sends none */
    enabled?: boolean;
    armed: boolean;
    until_ms: number | null;
    simulated: boolean;
    renewals: number;
    error: string | null;
    unavailable: string | null;
    /** an exchange stop is managed, so the switch stays off (it would cancel the stop) */
    held_for_stop: boolean;
    /** what the exchange-side switch needs, in the core's words; an older core sends none */
    requirement?: string | null;
  };
  exposure: Exposure;
  /** Crash Mode: the rate of market data and whether the secondary pushes are slowed; an older core sends none */
  crash_mode?: CrashModeView;
  /** the hold the Anti-Snipe actions put on the passive engines; an older core sends none */
  anti_snipe?: AntiSnipeView;
  panic?: PanicView;
  /** the Flatten Slippage Cap, the FLATTEN ALL in progress and what it left (an older core sends none) */
  flatten?: FlattenView;
  /** what the desk found on the exchange at start-up (an older core sends none; null: not checked yet) */
  startup?: StartupCheck | null;
  /** the agent wallet is not valid on the exchange: the core stopped sending orders */
  agent_invalid?: boolean;
  /** the local clock against the exchange's, ms (no screen of its own) */
  clock_skew_ms?: number | null;
  feed_watchdog?: FeedWatchdogView;
  /** v1.2.0: the Anti-Snipe Shield as the core judges it (the chip prints `shield.label`); the same object as `rules.shield`; an older core sends none */
  shield?: ShieldView;
  /** v1.2.0: the round trips to the exchange and whether the link is too slow for Anti-Snipe and the Smart Maker; an older core sends none */
  rtt?: RttView;
  /** v1.2.0: exits a network stall cut short while the position is still open; an older core sends none */
  stuck_exits?: StuckExit[];
  /** v1.2.0: rows the core keeps in its execution log (up to 1000); `exec_log` is the newest 120 of them */
  exec_log_total?: number;
  /** v1.2.0: Hyperliquid's price corridor as the desk prices every IOC inside it; an older core and the sandbox send none */
  price_corridor?: PriceCorridorView;
  /** v1.2.0: what the desk asks the exchange over REST and how often; an older core and the sandbox send none */
  rest_polls?: RestPollsView;
  ladders: Ladder[];
  stops: ExchangeStop[];
  /** followed markets whose market data cannot be trusted right now, with the reason */
  stale: Record<string, string>;
  feed: { connected: boolean; silent_ms: number; reconnects: number };
  rate_guard: RateGuard;
  /** 1-click trading in the order book (off by default) */
  one_click: boolean;
  /** hosts this process has actually connected to */
  contacted_hosts: string[];
  session: {
    /** the engines' saving against a market order (a better price plus the fee edge, net of KERF's fee): the Scorecard's own figure */
    savings_usd: number;
    /** the header's SESSION FEE SAVINGS: every maker fill at the taker rate, minus what it paid the exchange; `null`: maker fills it cannot price */
    fee_savings_usd: number | null;
    fills: number;
    volume_usd: number;
    fees_usd: number;
    builder_fees_usd: number;
    orders_sent: number;
    account_value: number | null;
    withdrawable: number | null;
    rate_used: number | null;
    rate_cap: number | null;
    modify_strips_builder: boolean;
    toxic_retreats: number;
    retreats_confirmed: number;
    scorecard: Scorecard;
    fills_journal: number;
  };
  account: { mode: AccountMode; mode_label: string; balance: AccountBalance | null };
  /** the spot wallet (paper mode has a virtual one); an older core sends none */
  spot?: SpotState;
  chases: Chase[];
  /** the ids of the Smart Makers that are a CHASE EXIT (a reduce-only close that follows the touch); an older core sends none */
  chase_exits?: number[];
  /** Tilt Guard: the limits, the day's figures, the streak, the size limit and a running lock; an older core sends none */
  tilt?: TiltView | null;
  /** split Smart Maker tasks, newest first */
  routers: RouterSnapshot[];
  twaps: TwapSnapshot[];
  /** conditional breakout entries, newest first (an older core sends none) */
  entries: EntrySnapshot[];
  /** icebergs, newest first (an older core sends none) */
  icebergs: IcebergSnapshot[];
  /** one per protected market */
  protectors: ProtectSnapshot[];
  /** reverses working or finished, newest first (an older core sends none) */
  reverses: ReverseSnapshot[];
  pairs: Pair[];
  guard: Guard;
  orders: Order[];
  positions: Position[];
  exec_log: ExecLog[];
  alerts: Alert[];
  /** the session recorder (an older core sends none) */
  recording?: RecordingStatus;
  /** price levels that raise an alert, waiting and fired (an older core sends none) */
  price_alerts?: PriceAlert[];
  /** reference quotes from other venues: `{ allowed: false }` while the read-only market feeds are off */
  reference?: ReferenceView;
  /** the reference hosts this process has actually connected to */
  reference_contacted?: string[];
  /** order flow signals of the selected market; null before its first book (an older core sends none) */
  micro?: Micro | null;
  /** whether the desk keeps this computer awake (an older core sends none) */
  keep_awake?: KeepAwake;
  /** the Aggregated Perp Pulse: `{ allowed: false }` while the read-only market feeds are off (an older core sends none) */
  pulse?: PulseView;
  /** headlines for the NEWS tab and the news trigger of the rules (an older core sends none) */
  news?: NewsView;
  /** v1.2.3: what AI agents proposed and what became of it; an older core sends none */
  proposals?: ProposalsFeed;
}

/** An absorption at the touch: a level took the aggressive flow of `hit_usd` while it showed `shown_usd` and held. */
export interface MicroAbsorption {
  /** `bid`: sells were absorbed at the best bid (support); `ask`: buys at the best ask (resistance) */
  side: "bid" | "ask";
  px: number;
  hit_usd: number;
  shown_usd: number;
  at_ms: number;
}

/** `state.micro`: the order flow signals of the selected market (crates/kerf/src/core_micro.rs). */
export interface Micro {
  coin: string;
  /** weighted imbalance of the top ten levels, -1 to +1; positive when the bids are heavier */
  obi: number | null;
  /** volume-synchronized probability of informed trading, 0 to 1; null until five buckets are full */
  vpin: number | null;
  vpin_buckets: number;
  vpin_window: number;
  /** how full the bucket being filled is, 0 to 1 */
  vpin_filling: number;
  bucket_usd: number;
  /** a side that absorbed flow in the last 5 s */
  absorbing: "bid" | "ask" | null;
  /** newest first, at most 16 */
  absorptions: MicroAbsorption[];
}

/** what execution did for the session, next to what KERF charged */
export interface Scorecard {
  fee_saved_usd: number;
  fee_saved_bps: number | null;
  impact_saved_usd: number;
  passive_usd: number;
  retreats: number;
  verdicts: number;
  confirmed: number;
  confirmed_pct: number | null;
  shield_saved_usd: number;
  markout_5s_bps: number | null;
  markout_30s_bps: number | null;
  markout_5s_usd: number;
  markout_30s_usd: number;
  markouts_5s: number;
  markouts_30s: number;
  kerf_fee_usd: number;
  value_usd: number;
  net_usd: number;
  fills: number;
  volume_usd: number;
  /** Passive TWAP fills against taking each slice; part of the totals above */
  twap_saved_usd: number;
  twap_saved_bps: number | null;
  /** taker cost of the size the TWAPs filled */
  twap_usd: number;
  /** 1.3.0: Smart Maker tasks that sent an order, filled whole, crossed at their end */
  maker_sent?: number;
  maker_filled?: number;
  maker_crossed?: number;
  /** 1.3.0: seconds from a filled task's start to its last fill, median and p90 */
  maker_fill_p50_s?: number | null;
  maker_fill_p90_s?: number | null;
}

export type AccountMode = "manual" | "unified" | "portfolio_margin" | "default" | "dex_abstraction" | "unknown";

export interface AccountBalance {
  mode: AccountMode;
  effective: AccountMode;
  collateral_usd: number | null;
  available_usd: number | null;
  perps_value_usd: number | null;
  per_dex: [string, number][];
  spot: { coin: string; token: number; total: number; hold: number; entry_ntl?: number }[];
  /** USDC free to buy spot with (total - hold); unified / portfolio margin: the one pool, the same as `perps_available` (an older core sends none) */
  spot_usdc_available?: number | null;
  /** collateral free to margin a validator perp: manual, the validator dex's withdrawable; unified / portfolio margin, the one pool (an older core sends none) */
  perps_available?: number | null;
  portfolio_margin_ratio: number | null;
  note: string | null;
}

export interface SpotBalance {
  total: number;
  hold: number;
  available: number;
}

export interface SpotHolding extends SpotBalance {
  token: string;
  /** the spot coin to trade this token against USDC, if there is one */
  market: string | null;
  /** the pair to show (HYPE/USDC); null without a USDC pair */
  name: string | null;
  /** null while the pair has no price */
  value_usd: number | null;
}

export interface SpotState {
  /** null until the live account was read once */
  usdc: SpotBalance | null;
  holdings: SpotHolding[];
}

export type JournalRange = "session" | "today" | "7d" | "30d" | "all";

/** One market of the execution journal (`coin` is "*" in the total row). */
export interface JournalRow {
  coin: string;
  name: string;
  trades: number;
  volume_usd: number;
  maker_pct: number;
  saved_vs_taker_usd: number;
  saved_vs_twap_usd: number;
  fees_usd: number;
  builder_fees_usd: number;
  realized_pnl_usd: number;
  /** funding payments: positive received, negative paid (an older core sends none) */
  funding_usd?: number;
  /** realized PnL minus fees (the builder fee is part of the fees) plus funding */
  net_pnl_usd: number;
  markout_5s_bps: number | null;
  markout_30s_bps: number | null;
  /** what the fills cost (a core of 1.3): the slippage against the mid at the send, over the fills that have one */
  cost?: { slippage_usd: number; slippage_notional_usd: number };
}

/** `GET /api/journal?range=...` */
export interface Journal {
  range: JournalRange;
  from_ms: number;
  network: Network;
  account: string | null;
  mode: ExecMode;
  rows: JournalRow[];
  total: JournalRow;
  file: { name: string; bytes: number; records: number; limit_bytes: number };
}

export interface RuleHit {
  module: string;
  rule: string;
  label: string;
  coin: string;
  level: "info" | "warn";
  sound: boolean;
  since_ms: number;
  summary: string;
}

export interface ExtModuleView {
  id: string;
  name: string;
  description: string;
  file: string;
  enabled: boolean;
  error: string | null;
  rules: number;
  presets: number;
}

export interface PairPreset { name: string; module?: string; leg_a: string; leg_b: string; long_spread?: boolean; usd_per_leg?: number; beta?: number }
export interface LadderPresetDef { name: string; module?: string; is_buy?: boolean; orders: number; start_bps: number; end_bps: number; profile: Profile; skew?: number; total_usd?: number; risk_usd?: number; tp_bps?: number }
export interface GuardPresetDef { name: string; module?: string; config: Partial<GuardConfig> }

export interface Extensions {
  presets: { pairs: PairPreset[]; ladders: LadderPresetDef[]; guard_profiles: GuardPresetDef[] };
  modules: { dirs: string[]; modules: ExtModuleView[] };
  rules: number;
}

/** Setup -> Extensions & API */
export interface ExtStatus {
  enabled: boolean;
  /** the desk's loopback address (the API listens there when it is on) */
  listening: string;
  /** null: no cap (`max_order_usd = "none"`, the default of 1.3.0); 0 refuses every sized task */
  max_order_usd: number | null;
  /** markets extensions may trade (empty = all) */
  allowed_coins: string[];
  trade_token: string | null;
  read_token: string | null;
  trade_token_file: string;
  read_token_file: string;
  base_url: string;
  clients: number;
  requests: number;
  refused: number;
  signals_remembered: number;
  schema: string;
  events: string[];
  limits: { read_per_s: number; read_burst: number; trade_per_s: number; trade_burst: number; max_streams: number; signal_ttl_s: number; heartbeat_ms: number };
  activity: ExtActivity[];
  extensions: { dirs: string[]; modules: ExtModuleView[] };
}

export interface ExtActivity {
  t_ms: number;
  method: string;
  path: string;
  source: string | null;
  scope: "read" | "trade" | null;
  status: number;
  reason: string | null;
}

/** Setup -> Test API Connection */
export interface ExtSelfTest {
  ok: boolean;
  status: "OFF" | "LISTENING";
  listening: string;
  base_url?: string;
  clients: number;
  modules: { loaded: number; enabled: number; errors: number };
  checks: { name: string; ok: boolean; detail: string }[];
  duration_ms?: number;
}

export interface LeverageView {
  value: number;
  cross: boolean;
  source: "account" | "paper" | "default" | "unread";
  max: number | null;
  /** false on markets that allow isolated margin only (onlyIsolated / strictIsolated / noCross) */
  cross_allowed: boolean;
}

/** The six candle widths the core serves (`Interval` in hl-core), in the order of the keys 1 to 6. */
export type CandleInterval = "1m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d";

/** The candle widths `POST /api/script/bars` answers: the chart's own. */
export type BarInterval = CandleInterval;

// order plan, iceberg and pair statistics

/** How the order form's size is given (`/api/order/plan`). */
export type PlanMode = "notional_usd" | "size" | "risk_usd" | "risk_pct_equity";

/** `/api/order/plan`: what an order of this size, entry and stop would be; nothing is sent. */
export interface OrderPlan {
  size: string;
  notional_usd: number;
  /** null while the account's leverage on the market is unread (`leverage_source`), with `margin_ok` */
  required_margin_usd: number | null;
  leverage: number | null;
  leverage_source?: LeverageSource;
  /** why the leverage is unread, in the words to show */
  leverage_unread?: string;
  /** the loss if the stop fills, fees and the slippage buffer included; null without a stop */
  est_max_loss_usd: number | null;
  reward_usd: number | null;
  rr: number | null;
  fees_usd: number;
  /** null while the free margin is not known */
  margin_ok: boolean | null;
  warnings: string[];
  entry_px: number;
  entry_fee_bps: number;
  exit_fee_bps: number;
  /** the account's own rates once they are read, the base rates before */
  fees_source: "account" | "base";
}

export type IcebergState = "working" | "crossed" | "stopping" | "filled" | "canceled" | "failed";

/** A large order shown in slices: one visible slice rests at a time. */
export interface IcebergSnapshot {
  id: number;
  coin: string;
  is_buy: boolean;
  px: string;
  total_sz: string;
  display_sz: string;
  variance_pct: number;
  tif: "post-only" | "limit";
  reduce_only: boolean;
  filled_sz: string;
  /** filled / total, 0 to 1 */
  progress: number;
  /** the slice on the book now */
  visible_sz: string | null;
  slices_done: number;
  state: IcebergState;
  reason: string;
  started_ms: number;
  finished_ms: number | null;
  events: EngineEvent[];
}

export type PairEntry = "passive" | "synchronized";
export type PairHedge = "beta" | "dollar_neutral";
export type PairInterval = "15m" | "1h";

/** `/api/pairs/stats`: statistics of two perps' candle closes. */
export interface PairStats {
  points: number;
  from_ms: number;
  to_ms: number;
  /** last close of A over last close of B */
  ratio: number;
  ratio_mean: number;
  /** least-squares slope of A's log returns on B's */
  beta: number;
  correlation: number;
  /** the h of the spread ln(a) - h ln(b) */
  hedge: number;
  spread_mean: number;
  spread_std: number;
  /** z-score of the last close */
  z: number;
  /** z-score at the current mids */
  z_now: number | null;
  /** left out when the spread does not revert */
  half_life_bars?: number | null;
  interval: PairInterval;
  bars_asked: number;
  hedge_mode: PairHedge;
  net_funding_apr_pct: { long_spread: number | null; short_spread: number | null };
  legs: { leg_a: PairStatsLeg; leg_b: PairStatsLeg };
}

export interface PairStatsLeg {
  coin: string;
  name: string;
  mid: number | null;
  funding_hourly: number | null;
  spot: boolean;
}

/** One OHLCV candle from Hyperliquid (`candleSnapshot` / `candle` stream). */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
}

// Reverse, bulk actions, basket order and stress test (positions table and bottom panel)

export type ReverseState = "closing" | "opening" | "done" | "failed";

/** One Reverse of a position: the close, then the opposite order for the size that was closed. */
export interface ReverseSnapshot {
  id: number;
  coin: string;
  /** the side that was closed */
  was_long: boolean;
  position_sz: string;
  closed_sz: string;
  opened_sz: string;
  state: ReverseState;
  reason: string;
  started_ms: number;
  events: EngineEvent[];
}

export interface ChaseCloseAnswer {
  id: number;
  size: string;
  escalate_bps: number;
}

export type BulkAction = "close_losers" | "close_winners" | "trim";

export interface BulkAnswer {
  /** what the core ran, in words: "close losers", "trim 25%" */
  action: string;
  closed: { coin: string; name: string; upnl: number | null; result: { size?: string } | null }[];
  skipped: { coin: string; name: string; why: string }[];
}

export interface BasketLegAnswer {
  coin: string;
  name: string;
  is_buy: boolean;
  usd: number;
  size: string;
  /** an IOC leg: the limit it was sent with */
  limit_px?: string;
  /** a Smart Maker leg: its task id, or why it did not start */
  id?: number;
  error?: string;
}

export interface BasketAnswer {
  legs: BasketLegAnswer[];
}

export interface StressPositionOutcome {
  coin: string;
  pnl_change_usd: number;
  notional_after_usd: number;
  isolated_equity_after_usd: number | null;
  liquidated: boolean;
}

export interface StressScenario {
  shock_pct: number;
  pnl_change_usd: number;
  account_value_after_usd: number;
  cross_equity_after_usd: number;
  cross_maintenance_after_usd: number;
  /** maintenance over equity: 1 or more is liquidation; none without cross positions */
  cross_margin_ratio: number | null;
  cross_liquidated: boolean;
  positions: StressPositionOutcome[];
}

export interface StressMargin {
  coin: string;
  name: string;
  cross: boolean;
  /** an isolated position's own margin; none for a cross one */
  margin: number | null;
  /** where that margin was read from */
  margin_from: string;
  max_leverage: number;
}

export interface StressAnswer {
  account_value_usd: number;
  scenarios: StressScenario[];
  /** the move of every mark, in percent, at which the cross positions would be liquidated */
  cross_liquidation_shock_pct: number | null;
  positions: StressMargin[];
  maintenance_rule: string;
}

// Analytics, price alerts, the session recorder and the reference quotes

/** One UTC day of the analytics calendar. Only days with a fill or a funding payment are listed. */
export interface AnalyticsDay {
  /** YYYY-MM-DD, UTC */
  date: string;
  start_ms: number;
  net_usd: number;
  realized_usd: number;
  fees_usd: number;
  funding_usd: number;
  fills: number;
  closing_fills: number;
  volume_usd: number;
}

export interface AnalyticsMetrics {
  /** realized minus fees plus funding; unrealized P&L is not in it */
  net_usd: number;
  realized_usd: number;
  fees_usd: number;
  funding_usd: number;
  volume_usd: number;
  maker_pct: number | null;
  fills: number;
  closing_fills: number;
  wins: number;
  losses: number;
  win_rate_pct: number | null;
  profit_factor: number | null;
  avg_win_usd: number | null;
  avg_loss_usd: number | null;
  expectancy_usd: number | null;
  largest_win_usd: number | null;
  largest_loss_usd: number | null;
  /** the nets of the closed trades added up (each net of its share of the entry fees and funding) */
  closed_net_usd?: number;
  /** the entry fees and funding of positions still open: always `net_usd = closed_net_usd + open_costs_usd` */
  open_costs_usd?: number;
  max_drawdown_usd: number;
  max_drawdown_from_ms: number | null;
  max_drawdown_to_ms: number | null;
  best_day: AnalyticsDay | null;
  worst_day: AnalyticsDay | null;
  active_days: number;
  winning_days: number;
  sharpe_active_days: number | null;
  /** 1.3.0: the closed trades that closed a long, a short */
  longs?: { trades: number; net_usd: number };
  shorts?: { trades: number; net_usd: number };
  /** 1.3.0: closing fills of a trigger order */
  stops_hit?: number;
  /** 1.3.0: the range by engine (owner without its task number), the largest net first */
  by_engine?: AnalyticsEngine[];
}

export interface AnalyticsEngine {
  engine: string;
  fills: number;
  trades: number;
  wins: number;
  net_usd: number;
  fees_usd: number;
  volume_usd: number;
  cost_bps: number | null;
  avg_hold_ms: number | null;
}

/** `GET /api/analytics?range=...` */
export interface Analytics {
  range: JournalRange;
  from_ms: number;
  to_ms: number;
  /** [time ms, cumulative net P&L], from the first record of the range */
  curve: [number, number][];
  days: AnalyticsDay[];
  metrics: AnalyticsMetrics;
  skipped_lines: number;
  /** records of this start of KERF that are not in the journal: the disk was full, or its folder could not be written */
  dropped_writes?: number;
  network: Network | "simulated";
  account: string | null;
  mode: ExecMode;
}

export type AlertWay = "up" | "down";

/** A sloped line an alert watches: two points of the chart (times in ms) and how far it goes beyond them. */
export interface AlertLine {
  t1: number;
  p1: number;
  t2: number;
  p2: number;
  extend: "none" | "right" | "both";
}

/** A zone an alert watches: it fires when the price comes inside it (`enter`) or leaves it (`exit`). */
export interface AlertZone {
  lo: number;
  hi: number;
  on: "enter" | "exit";
}

/**
 * A price level that raises an alert once: waiting while `fired_ms` is null. `px` is the level when
 * it was set; an alert on a `line` follows the line (its level moves with time) and one on a `zone`
 * watches the price against it.
 */
export interface PriceAlert {
  id: number;
  coin: string;
  px: number;
  way: AlertWay;
  note: string;
  created_ms: number;
  fired_ms: number | null;
  fired_px: number | null;
  line?: AlertLine;
  zone?: AlertZone;
}

/** `state.recording`: the session recorder's counters. */
export interface RecordingStatus {
  on: boolean;
  dir: string;
  written: number;
  dropped: number;
  bytes: number;
  ring_bytes: number;
  segments: number;
  first_ms: number | null;
  error: string | null;
}

/** One reference venue's quote of the selected market; the numbers are null until it has sent one. */
export interface ReferenceQuote {
  venue: string;
  symbol: string;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  /** Hyperliquid's mid over this venue's mid, in bps */
  basis_bps: number | null;
  age_ms: number | null;
  stale: boolean;
  /** live: a fresh quote; otherwise what the feed reported last (absent: the venue does not list the symbol; blocked: the venue refuses this region) */
  state?: "live" | "connecting" | "waiting" | "absent" | "blocked" | "down";
  reason?: string | null;
  /** the venue host the feed is connected to (data-stream.binance.vision after a regional refusal of stream.binance.com) */
  host?: string | null;
  /** a perp of the venue (Binance's 1000X contracts for Hyperliquid's k markets), not its spot pair */
  perp?: boolean;
}

export type ReferenceView =
  | { allowed: false }
  | {
      allowed: true;
      /** the Hyperliquid market the quotes stand for */
      coin?: string;
      quotes: ReferenceQuote[];
      /** why the market has no reference symbols (HIP-3 market, spot pair) */
      none_reason?: string | null;
      error?: string | null;
      note?: string;
    };

// The desk's own recording, as the chart reads it (`GET /api/record/*`)

/** When the desk recorded a market: intervals in time order, ends inclusive. */
export interface RecordCoverage {
  intervals: [number, number][];
  /** the first record the recording holds for the market */
  first_ms: number | null;
}

/** `[level, buy, sell]`: a price bucket's lower edge and the aggressive size bought and sold in it, in coins. */
export type FlowLevel = [number, number, number];

/** The aggressive buying and selling of one bar. Only bars with a trade are listed. */
export interface FlowBar {
  /** the bar's open time, ms */
  t_ms: number;
  buy: number;
  sell: number;
  buy_usd: number;
  sell_usd: number;
  trades: number;
  /** empty without a price bucket */
  levels: FlowLevel[];
}

/** `GET /api/record/flow`: the recorded trades summed by bar and by price bucket. */
export interface RecordFlow {
  coin: string;
  from_ms: number;
  to_ms: number;
  interval_ms: number;
  bucket: number;
  bars: FlowBar[];
  /** the whole range by level, lowest first */
  profile: FlowLevel[];
  coverage: RecordCoverage;
  /** records lost in the range: the data has holes there */
  dropped: number;
  truncated: boolean;
}

/** `GET /api/record/trades`: the recorded public trades of a market, `[t_ms, px, sz, "B" | "A"]` (the buyer or the seller was the aggressor), oldest first. */
export interface RecordTrades {
  coin: string;
  from_ms: number;
  to_ms: number;
  trades: [number, number, number, "B" | "A"][];
  coverage: RecordCoverage;
  /** records lost in the range: the data has holes there */
  dropped: number;
  truncated: boolean;
}

/** Open interest that changed at a price level, by what changed it (coins). */
export interface OiLevel {
  /** the level's lower edge (0 in `totals`) */
  level: number;
  new_longs: number;
  new_shorts: number;
  longs_closing: number;
  shorts_closing: number;
  /** everything traded at the level in the intervals read */
  volume: number;
}

/** `GET /api/record/oi-profile`: where open interest was added or taken out, by price level and side, from the desk's recording. */
export interface RecordOiProfile {
  coin: string;
  from_ms: number;
  to_ms: number;
  bucket: number;
  /** lowest first */
  levels: OiLevel[];
  totals: OiLevel;
  /** intervals between two open interest samples that were read */
  intervals: number;
  /** open interest that changed in an interval without a trade, and so has no price (coins) */
  unplaced_oi: number;
  /** intervals the recording stopped in: not read */
  skipped: number;
  coverage: RecordCoverage;
  truncated: boolean;
}

/** A recorded book: 20 levels a side, `[price, size]`. */
export interface RecordedBook {
  t_ms: number;
  bids: [number, number][];
  asks: [number, number][];
}

/** `GET /api/record/books` */
export interface RecordBooks {
  coin: string;
  from_ms: number;
  to_ms: number;
  step_ms: number;
  books: RecordedBook[];
  coverage: RecordCoverage;
  truncated: boolean;
}

/** `GET /api/record/status`: `state.recording` and the trades held per market, with what Setup's size control needs (every one optional: an older core sends none). */
export interface RecordStatus extends RecordingStatus {
  markets: Record<string, number>;
  /** the disk left on the drive of the recording folder (null: not known) */
  free_bytes?: number | null;
  /** the disk the desk keeps free when it fills a ring of this size */
  margin_bytes?: number;
  /** the sizes the desk offers, in bytes */
  choices?: number[];
  /** what one busy market (BTC) adds to the recording in a day, in bytes: Setup's "about N days" is made from it */
  market_day_bytes?: number;
  network?: "mainnet" | "testnet";
}

/** What a smaller ring would drop: its oldest segments, said before they go. */
export interface RecordShrink {
  bytes_now: number;
  drops_bytes: number;
  drops_segments: number;
  keeps_bytes: number;
  /** the start of the oldest history now, and of the oldest that stays */
  first_ms: number | null;
  keeps_from_ms: number | null;
}

/** `POST /api/record/size` (`check: true` changes nothing): what the size takes, and what it drops. */
export interface RecordSizeAnswer {
  applied: boolean;
  plan: { bytes: number; grows_by: number; free_bytes: number | null; margin_bytes: number; shrink: RecordShrink | null };
  status?: RecordingStatus;
}

/** One account of `POST /api/accounts/overview`; a figure the exchange did not give is `null`, never 0. */
export interface AccountGlance {
  address: string;
  name: string;
  /** the account the desk trades for now */
  selected: boolean;
  account_value: number | null;
  margin_used: number | null;
  withdrawable: number | null;
  /** open validator perps positions */
  positions: number | null;
  unrealized_pnl: number | null;
  spot_usdc: number | null;
  /** what the account holds in the mode it trades in (both wallets, a unified balance once) and what is free; an older core sends none: the page works it out of the figures above (src/unifiedAccount.ts) */
  equity_usd?: number | null;
  withdrawable_usd?: number | null;
  /** why this account could not be read */
  error: string | null;
}

/** `POST /api/accounts/overview` */
export interface AccountsOverview {
  accounts: AccountGlance[];
  /** accounts beyond the 20 an overview reads */
  skipped: number;
  /** when the read finished, unix ms */
  read_ms: number;
  /** what the figures cover, to show as a footnote */
  scope: string;
}

/** A sub-account of `POST /api/accounts/discover`. */
export interface SubAccountInfo {
  name: string;
  address: string;
  account_value: number | null;
  spot_usdc: number | null;
  /** both wallets, a unified balance once (an older core sends none) */
  equity_usd?: number | null;
  /** already among the saved accounts of this network */
  saved: boolean;
}

export interface SubAccountsAnswer {
  master: string;
  sub_accounts: SubAccountInfo[];
}

/** `hello.window`: how the desk is shown. */
export interface DeskWindow {
  /** `native`: the desk's own window; `browser`: the system browser; `none`: started without either */
  shown: "native" | "browser" | "none";
  /** this build carries a native window */
  native_built: boolean;
  /** why the desk is not shown the way it was meant to be */
  note: string | null;
  /** the trader's choice of Windows notifications, kept in kerf.toml (an older core does not say it: it sent the critical ones) */
  notify_mode?: NotifyMode;
  /** whether a system notification can come from this desk right now: its own window is up, the system accepted it as a sender, the choice is not Off */
  notifications: boolean;
}

/** Which of the desk's events also reach the trader as Windows notifications: none, the critical alerts (the default), or every alert and every fill. */
export type NotifyMode = "off" | "critical" | "all";

/** `POST /api/window/notifications`. */
export interface NotifyModeAnswer {
  mode: NotifyMode;
  window: DeskWindow;
}

/** `webhook` of `POST /api/extensions/status`. */
export interface WebhookStatus {
  enabled: boolean;
  url: string;
  secret: string | null;
  secret_file: string;
  window_s: number;
  /** [lowest, highest] replay window in seconds */
  window_range_s: [number, number];
  per_s: number;
  burst: number;
  body_limit: number;
  accepted: number;
  refused: number;
}

/** The `window` field of `Hello` (declared above). */
export interface Hello {
  window: DeskWindow;
}

/** The `webhook` field of `ExtStatus` (declared above). */
export interface ExtStatus {
  webhook: WebhookStatus;
}

/** One named layout of `GET /api/layouts`: what the page sent, kept as it is. */
export interface SavedLayout {
  name: string;
  layout: Record<string, unknown>;
  saved_ms: number;
}

/** `GET /api/layouts` (`note`: a damaged file was set aside) and, without `note`, the answer of a save or a remove. */
export interface LayoutsAnswer {
  layouts: SavedLayout[];
  note?: string | null;
}

/** One open position in a row of the desks list. */
export interface DeskPosition {
  coin: string;
  szi: string;
  upnl: number | null;
}

/** One running desk of `{"t": "desks"}` and `GET /api/desks`: what it trades and what it holds. */
export interface DeskSummary {
  address: string;
  name: string;
  /** the desk on screen: the one this page talks to */
  shown: boolean;
  account: string | null;
  network: Network;
  exec_mode: ExecMode;
  /** engines at work */
  active: number;
  /** the collateral of the account's mode as the core reads it (a unified account: its spot USDC); null while not read */
  account_value: number | null;
  /** both wallets, a unified balance once, when the core says it (an older core sends none: `account_value` stands) */
  equity_usd?: number | null;
  upnl: number;
  positions: DeskPosition[];
  /** a copy follows this desk's fills */
  copy_lead: boolean;
  ws_connected: boolean;
  /** what a real order of this account needs: its own agent key here, and the exchange's word that it is approved (an older core sends none) */
  agent?: string | null;
  agent_approved?: boolean | null;
  role?: AccountRole;
  /** the VIP tier of this account and the builder fee, in bps, its orders carry on a validator perp */
  fee_tier?: string;
  fee_bps?: number;
  /** its own FLATTEN ALL is still sweeping the account */
  flattening?: boolean;
  /** what the account made or lost since the UTC day began, once more than one desk runs */
  day?: DayFigure | null;
}

/** What one account made or lost since the UTC day began: realized after fees, plus unrealized. */
export interface DayFigure {
  realized_usd: number;
  unrealized_usd: number;
  total_usd: number;
  fills: number;
  /** the journal's rows of the day from before this session are in */
  complete: boolean;
  day_start_ms?: number;
}

/** A desk that did not answer the list in time. */
export interface DeskUnreachable {
  address: string;
  name: string;
  shown: boolean;
  error: string;
}

export type DeskRow = DeskSummary | DeskUnreachable;

/** How a follower's orders are sized from the leader's fills. */
export type CopySizing = { mode: "equity" } | { mode: "fixed"; value: number };

export interface CopyFollower {
  address: string;
  sizing: CopySizing;
  max_order_usd?: number | null;
  max_position_usd?: number | null;
  kill_loss_usd?: number | null;
  enabled: boolean;
}

/** The group's shared limit: the leader and every follower that is on, together. */
export interface CopyGroupLimits {
  /** what the whole group may lose since the UTC day began, in USD; null: no shared limit */
  daily_loss_usd: number | null;
  /** at the limit every account is flattened, not only cancelled (on unless switched off) */
  flatten_on_breach: boolean;
}

/** `POST /api/copy/config`: who leads, who follows and how far a copied order may run past the touch. */
export interface CopyConfig {
  leader: string;
  followers: CopyFollower[];
  slippage_bps: number;
  /**
   * Copy Stagger: the pause in ms between one follower's order and the next, 0 to 100. Null or missing: auto (25 ms from three enabled
   * followers on, none below), so the followers' orders do not all hit the book and the IP's request budget at the same instant.
   */
  stagger_ms?: number | null;
  /** an older core has none: no shared limit, flatten on */
  group?: CopyGroupLimits;
}

export interface CopyFollowerStatus {
  address: string;
  copied: number;
  skipped: number;
  failed: number;
  last: string | null;
  equity_start: number | null;
  equity_now: number | null;
  /** why this follower is out of the copy */
  stopped: string | null;
  /** what this account made or lost since the UTC day began (realized after fees plus unrealized) */
  day_pnl_usd?: number | null;
}

/** One account's day in the group's status, or why it could not be read. */
export interface GroupAccountDay {
  address: string;
  figure: DayFigure | null;
  error: string | null;
}

export interface GroupBreach {
  t_ms: number;
  reason: string;
  loss_usd: number;
  limit_usd: number;
}

/** The group's limit as it stands. */
export interface CopyGroupStatus {
  limit_usd: number | null;
  flatten_on_breach: boolean;
  /** all the accounts together; null until the first read */
  total_usd: number | null;
  accounts: GroupAccountDay[];
  breach: GroupBreach | null;
}

/** What one desk did when the group asked it to cancel or flatten. */
export interface GroupOutcome {
  address: string;
  name: string;
  /** the desk took the order */
  ok: boolean;
  /** its positions are gone */
  settled: boolean;
  text: string;
  engines_stopped: number;
  orders_cancelled: number;
  positions_before: number;
  positions_left: number | null;
}

/** The report of a cancel / flatten of the whole group (FLATTEN ALL ACCOUNTS, a breached limit), account by account. */
export interface GroupReport {
  t_ms: number;
  reason: string;
  flattened: boolean;
  accounts: GroupOutcome[];
}

export type CopyEventKind = "copied" | "skipped" | "failed" | "stopped" | "missed";

export interface CopyEvent {
  t_ms: number;
  /** the follower it is about; empty for the leader */
  follower: string;
  kind: CopyEventKind;
  text: string;
}

/** The copy that runs: the leader's fills mirrored on the followers' desks. Events come newest first. */
export interface CopyStatus {
  running: boolean;
  leader: string;
  started_ms: number;
  fills: number;
  missed: number;
  followers: CopyFollowerStatus[];
  events: CopyEvent[];
  /** the group's limit (an older core has none) */
  group?: CopyGroupStatus;
  /** why copying ended before anyone stopped it: a breached limit, FLATTEN ALL ACCOUNTS */
  ended?: string | null;
  /** what the last cancel / flatten of the whole group did */
  report?: GroupReport | null;
  /** followers whose position on a market points the other way from the leader's (an older core sends none) */
  desync?: CopyDesync[];
}

/** A follower on the other side of the leader on one market: the group is not a group any more. Sizes are signed (long positive). */
export interface CopyDesync {
  follower: string;
  coin: string;
  leader_szi: string;
  follower_szi: string;
  since_ms: number;
}

/** `{"t": "desks"}`, once a second, and `GET /api/desks`. */
export interface DesksFeed {
  desks: DeskRow[];
  copy: CopyStatus | null;
  max_desks: number;
  /** why there are no more (v1.2.2): each desk's share of the WebSocket connections Hyperliquid allows one IP address */
  max_desks_why: string;
}

/** One order a follower's desk would send for the previewed trade. */
export interface PreviewOrder {
  size: string;
  reduce_only: boolean;
  notional_usd: number;
}

export type PreviewVerdict = "sends" | "cut" | "nothing" | "held" | "off" | "no_desk" | "error";

/** What one follower would do with the previewed trade, and why. */
export interface PreviewRow {
  address: string;
  name: string;
  enabled: boolean;
  verdict: PreviewVerdict;
  /** the follower's share of the leader's size */
  ratio?: number;
  ratio_words?: string;
  orders: PreviewOrder[];
  /** what was cut or dropped, in the core's words */
  skipped: string[];
  /** what would hold the order back right now */
  held_back: string | null;
  fee_bps?: number;
  fee_tier?: string;
  mid?: number;
  exec_mode?: ExecMode;
  /** why there is no order at all (no desk, off, equity unknown, the desk's refusal) */
  note?: string | null;
}

/** `POST /api/copy/preview`. */
export interface CopyPreview {
  source: "last fill" | "example";
  leader: string;
  leader_equity: number | null;
  fill: { coin: string; is_buy: boolean; sz: number; reduce: number; open: number; px: number; spot: boolean; start_position: number };
  rows: PreviewRow[];
}

/** `GET /api/copy`. */
export interface CopyAnswer {
  config: CopyConfig | null;
  status: CopyStatus | null;
  /** a damaged settings file was set aside, and why */
  note: string | null;
}

/** `POST /api/accounts/select`. */
export interface SelectAnswer {
  network?: Network;
  exec_mode?: ExecMode;
  live_blockers?: string[];
  mode?: ExecMode;
  mode_reason?: string | null;
  live_ready?: boolean;
  /** the desk that came to the front had run in the background */
  resumed?: boolean;
  /** the desk that left the screen goes on in the background: its account */
  left_running?: string | null;
  /** the account on screen was already the one asked for */
  unchanged?: boolean;
}

/**
 * `POST /api/onboarding/connect-link` (body `{ open?: boolean }`, default true): a one-time wallet page for the system browser.
 * With `open: false` nothing is opened and the link is only handed back, for Copy link.
 */
export interface ConnectLinkAnswer {
  /** the desk opened the page in the system browser itself */
  opened: boolean;
  expires_s: number;
  page: string;
  /**
   * v1.2.1: the one-time address itself (`http://127.0.0.1:<port>/connect-wallet?token=...`), ONLY when the request said `{ open: false }`
   * (Copy link: the desk opens nothing). When the desk opens the browser itself the page never sees the token.
   */
  url?: string;
}

/** `POST /api/onboarding/check` (v1.2.1): the core reads the approvals from Hyperliquid now instead of at its next minute; a fresh `hello` follows. */
export interface OnboardingCheckAnswer {
  /** the account the approvals were read for (null: none is set) */
  account: string | null;
  agent: string | null;
  /** null: Hyperliquid did not answer in time */
  agent_approved: boolean | null;
  /** the builder fee is approved up to the desk's rate (true as well when this build charges none) */
  fee_approved: boolean | null;
}

/** `POST /api/markets/refresh` (v1.2.1): the list of markets read from Hyperliquid now, past the ten-minute cache. */
export interface MarketsRefreshAnswer {
  /** how many markets the desk lists after the read */
  markets: number;
  /** the names that were not listed before this read (new listings) */
  added: string[];
  /** the same markets by their coin ids */
  added_coins?: string[];
  /** the names Hyperliquid no longer lists (they stay on the desk until it restarts: a task may still run on one) */
  removed: string[];
  /** how long the read took, ms (until 1.2.2 the core sent the time of day the read ended at) */
  read_ms?: number;
}

/**
 * `POST /api/live/unlock` and `POST /api/live/lock`: the mainnet lock of the config, opened or closed from the page with no
 * restart. The desk's mode after the call is in the answer; a fresh `hello` follows on the socket.
 */
export interface LiveLockAnswer {
  network: Network;
  exec_mode: ExecMode;
  live_blockers: string[];
  mode: ExecMode;
  /** why the desk is in PAPER (the lock was opened and something else still stands in the way of LIVE) */
  mode_reason: string | null;
  live_ready: boolean;
  allow_mainnet_live: boolean;
}

/** `POST /api/accounts/preview`: what Hyperliquid says of an address before anything is saved. */
export interface AccountPreview {
  address: string;
  network: Network;
  role: AccountRole;
  /** null while it could not be read */
  balance: { collateral_usd: number; available_usd: number } | null;
  /** how the account's balances are held ("Unified", "Standard"), when it was read */
  mode_label: string | null;
  /** the address is one of the saved accounts already, under `name` */
  saved: boolean;
  name: string | null;
  /** the address is the account the desk trades now */
  active?: boolean;
  /** what the balance covers (validator perps and spot USDC) */
  scope?: string;
  /** when it was read (absent while the desk is offline) */
  read_ms?: number;
}

/** `POST /api/config/open-folder`: the folder of the config, opened in the system's file manager. */
export interface OpenFolderAnswer {
  path: string;
}

// X-Ray: who is behind the large prints, and where the read positions would be liquidated
// (`{"t": "xray"}` and `GET /api/xray`, docs/api-spec.md 3.14).

export type XrayIntent = "open_long" | "add_long" | "close_long" | "open_short" | "add_short" | "close_short" | "flip" | "liquidation";

export type XrayWatchKind = "whale" | "vault";

/** One taker order (all prints of one aggressor in one block) or, from a read, a watched account's position change. */
export interface XrayRow {
  id: number;
  source: "print" | "read";
  coin: string;
  /** the market as the desk names it (a spot pair is HYPE/USDC); the coin when absent */
  display?: string;
  /** the exchange's time of the order and the desk's clock when the row was made, ms */
  t_ms: number;
  seen_ms: number;
  buy: boolean;
  px: number;
  sz: number;
  usd: number;
  prints: number;
  taker: string;
  taker_short?: string;
  /** "whale", the label of a watched wallet, or the vault and the member's number ("HLP · 3") */
  tag: string | null;
  /** the largest account on the other side and its share of the notional, USD */
  maker: string | null;
  maker_usd: number;
  /** null: the account was not read yet */
  intent: XrayIntent | null;
  intent_label?: string | null;
  /** false: estimated from the last read and the prints since */
  confirmed: boolean;
  before_szi: number | null;
  after_szi: number | null;
}

/** A price zone where the read positions of large accounts would be liquidated. */
export interface XrayMagnet {
  /** "long" zones lie below the price (longs are liquidated there), "short" zones above */
  side: "long" | "short";
  lo: number;
  hi: number;
  /** the zone's notional-weighted liquidation price */
  px: number;
  notional_usd: number;
  wallets: number;
  /** from the mid, in bps: negative below the price */
  distance_bps: number;
}

export interface XrayPosition {
  coin: string;
  szi: number;
  entry_px: number;
  position_value: number;
  liquidation_px: number | null;
  leverage: number;
  cross: boolean;
  unrealized_pnl: number;
}

/** A watched account (or a large one the scanner found) with its position on the selected market. */
export interface XrayWhale {
  address: string;
  label: string | null;
  /** null: found by the scanner, not watched */
  kind: XrayWatchKind | null;
  /** the vault this account is a member of */
  vault: string | null;
  account_value: number | null;
  read_ms: number | null;
  positions: number;
  largest_usd: number;
  position: XrayPosition | null;
}

export interface XrayStatus {
  enabled: boolean;
  budget_per_min: number;
  used_last_min: number;
  weight_per_read: number;
  queue: number;
  profiles: number;
  in_flight: boolean;
  /** ms; in the future while the scanner waits after an HTTP 429 */
  paused_until: number | null;
  stats: {
    reads: number;
    vault_reads: number;
    rate_limited: number;
    errors: number;
    dropped_queue: number;
    last_error: string | null;
  };
}

export interface XrayWatchEntry {
  address: string;
  label: string;
  kind: XrayWatchKind;
  added_ms: number;
  /** one alert on this account's next print on a market X-Ray follows (the flag clears itself); an older core sends none */
  alert_next?: boolean;
}

export interface XrayConfig {
  enabled: boolean;
  min_print_usd: number;
  min_position_usd: number;
  budget_per_min: number;
  watch: XrayWatchEntry[];
  scan_markets: string[];
}

/** The X-Ray view of the selected market, as the core pushes it and `GET /api/xray` answers it. */
export interface Xray {
  coin: string;
  mid: number | null;
  network: Network;
  /** the settings file was damaged and set aside: why */
  note: string | null;
  rows: XrayRow[];
  magnets: XrayMagnet[];
  whales: XrayWhale[];
  status: XrayStatus;
  config: XrayConfig;
  /** the markets whose prints are followed for scanning */
  scan_markets: string[];
}

// The dossier of an account clicked in X-Ray (`POST /api/xray/dossier` and the `{"t": "dossier"}` push)

export type DossierState = "ready" | "loading" | "waiting" | "failed" | "none";
export type DossierKind = "wallet" | "vault" | "vault_member";

export interface DossierPosition {
  coin: string;
  name: string;
  /** "" is the main dex */
  dex: string;
  side: "long" | "short";
  szi: number;
  entry_px: number;
  mark_px: number | null;
  value_usd: number;
  unrealized_pnl: number;
  leverage: number;
  cross: boolean;
  liquidation_px: number | null;
  /** signed percent of the mark: -12.4 is 12.4 % below it */
  liq_distance_pct: number | null;
}

export interface DossierFill {
  t_ms: number;
  coin: string;
  name: string;
  side: "buy" | "sell";
  /** "Open Long", "Close Short", ... as the exchange words it */
  dir: string;
  px: number;
  sz: number;
  usd: number;
  closed_pnl: number | null;
  fee: number | null;
  taker: boolean | null;
}

export interface DossierSeen {
  t_ms: number;
  coin: string;
  name: string;
  side: "buy" | "sell";
  as: "taker" | "maker";
  px: number;
  usd: number;
  intent_label: string | null;
  confirmed: boolean;
}

export interface Dossier {
  address: string;
  short: string;
  label: string | null;
  kind: DossierKind;
  vault: string | null;
  watched: boolean;
  alert_next: boolean;
  fetched_ms: number;
  age_ms: number;
  account_value: number;
  positions: DossierPosition[];
  totals: { long_usd: number; short_usd: number; net_usd: number; unrealized_pnl: number; positions: number };
  nearest_liq: { coin: string; name: string; distance_pct: number } | null;
  dexs: string[];
  fills: { state: "ready" | "loading" | "waiting" | "failed"; error: string | null; rows: DossierFill[]; more: boolean; window_h: number };
  seen: DossierSeen[];
  errors: string[];
  /** the request weight this dossier cost */
  weight: number;
}

/** What the route answers and the push carries (the push has the tag `dossier` besides). */
export interface DossierAnswer {
  address: string;
  state: DossierState;
  /** waiting for room in the request budget: about this long */
  retry_ms: number | null;
  errors: string[];
  budget: { per_min: number; ttl_ms: number };
  /** what was read before stays here while a refresh runs */
  dossier: Dossier | null;
}

// Tilt Guard (`GET /api/tilt`, `POST /api/tilt/config` and the `tilt` of the state push)

export type TiltMode = "off" | "soft" | "hard";

export interface TiltConfig {
  mode: TiltMode;
  daily_max_loss_usd: number | null;
  daily_max_loss_pct: number | null;
  max_consecutive_losses: number | null;
  revenge_multiplier: number | null;
  revenge_window_min: number;
  cooldown_min: number;
  day_start_utc_hour: number;
  /** this many trades opened in a day lock new entries until it ends */
  max_trades_day: number | null;
  /** the minute of the day (UTC) the desk closes for the day */
  close_at_utc_min: number | null;
  /** the closing time closes the positions too, or only cancels the working orders */
  close_positions: boolean;
}

export type TiltLockKind = "daily_loss" | "loss_streak" | "trade_count" | "closing_time";

export interface TiltLock {
  kind: TiltLockKind;
  reason: string;
  since_ms: number;
  until_ms: number;
  left_ms: number;
  /** hard: new entries are refused; soft: the desk only warns */
  enforced: boolean;
}

export interface TiltView {
  schema_version: number;
  mode: TiltMode;
  /** this desk is on a paper account */
  paper: boolean;
  /** the settings file was damaged and set aside: why */
  note: string | null;
  config: TiltConfig;
  day: { start_ms: number; ends_ms: number; net_usd: number; limit_usd: number | null; start_equity: number | null; trades: number; wins: number; losses: number; opened: number; max_trades: number | null; closes_ms: number | null };
  streak: { losses: number; max: number | null };
  revenge: { active: boolean; until_ms: number | null; base_usd: number | null; max_entry_usd: number | null; coin: string | null };
  lock: TiltLock | null;
  /** entries held back since the lock began */
  blocked: number;
  last_block: string | null;
  /**
   * A PAPER desk: the account of this start (PAPER keeps none between starts), when it began, and whether the desk had traded on an account
   * before it. The day's figures count from it. A LIVE desk, and a core older than 1.3.0, send none.
   */
  account?: { since_ms: number; earlier_trades: boolean };
}

// No-code rules (`GET /api/rules` and the `{"t": "rules"}` push)

export type RuleMatch = "all" | "any";
export type RuleSide = "bid" | "ask" | "any";
export type WhaleSide = "buy" | "sell" | "any";
export type MagnetSide = "longs" | "shorts" | "any";
export type PositionState = "flat" | "long" | "short";

/** One condition of a rule: `kind` says which, the other fields are its own. */
export type RuleTrigger =
  | { kind: "price_above"; px: number }
  | { kind: "price_below"; px: number }
  | { kind: "obi_above"; value: number }
  | { kind: "obi_below"; value: number }
  | { kind: "vpin_above"; value: number }
  | { kind: "absorption"; side: RuleSide }
  | { kind: "whale_print"; min_usd: number; side: WhaleSide; intents: string[] }
  | { kind: "magnet_near"; within_bps: number; min_usd: number; side: MagnetSide }
  | { kind: "funding_above"; bps_per_hour: number }
  | { kind: "funding_below"; bps_per_hour: number }
  | { kind: "spread_below"; bps: number }
  | { kind: "pnl_above"; usd: number }
  | { kind: "pnl_below"; usd: number }
  | { kind: "position"; state: PositionState }
  | { kind: "time_between"; from: string; to: string }
  | { kind: "news"; keywords: string[]; window_s: number }
  | { kind: "reference_move"; venue: RefVenue; coin: string; bps: number; window_ms: number; direction: MoveDirection };

/** The venues of the read-only market feeds a `reference_move` trigger reads; `any` is whichever moves first. */
export type RefVenue = "binance" | "coinbase" | "bybit" | "okx" | "any";
export type MoveDirection = "up" | "down" | "either";
/** What `cancel_makers` pulls the resting maker orders of: every market but the leader, every market, or the rule's own. */
export type MakerScope = "alts" | "all" | "market";

export type RuleAction =
  // (what a person left empty comes from the core as null, never as a missing field)
  | { kind: "alert"; text?: string | null }
  | { kind: "smart_maker"; side: "buy" | "sell"; usd: number; offset_ticks: number; stop_pct?: number | null; reduce_only: boolean }
  | { kind: "close_position"; fraction: number; maker: boolean }
  | { kind: "cancel_orders" }
  | { kind: "pause_rules" }
  | { kind: "cancel_makers"; scope: MakerScope }
  | { kind: "pause_smart_maker"; seconds: number };

/** A rule as it is saved and posted. */
export interface Rule {
  /** absent on a new rule: the core assigns "r1", "r2"... */
  id?: string;
  name: string;
  enabled: boolean;
  coin: string;
  match: RuleMatch;
  triggers: RuleTrigger[];
  actions: RuleAction[];
  cooldown_s: number;
  max_fires_per_hour: number;
  /** required when an action places an order: the most the rule may send in any 60 minutes */
  max_notional_usd: number | null;
  /** false: on a live desk the order actions are skipped and alerted instead */
  live: boolean;
}

/** `dry` (v1.2.0): enabled and would fire, but not armed for a live desk and its actions touch the exchange - on a live desk it only alerts. */
export type RuleStatus = "armed" | "dry" | "cooling" | "capped" | "off" | "paused" | "no_data" | "needs_feeds";

export interface RuleState {
  status: RuleStatus;
  detail: string;
  /** the combined condition right now; null: not enough data */
  now: boolean | null;
  /** per trigger, in order; null: no data */
  truth: (boolean | null)[];
  /** per trigger, the value it looked at */
  readings: string[];
  last_fired_ms: number | null;
  fires_hour: number;
  notional_hour: number;
}

export interface RuleView extends Rule {
  id: string;
  state: RuleState;
}

export interface FireAction {
  kind: RuleAction["kind"];
  ok: boolean;
  detail: string;
}

export interface Fire {
  t_ms: number;
  rule_id: string;
  name: string;
  coin: string;
  why: string;
  paper: boolean;
  actions: FireAction[];
}

export interface RulesLimits {
  rules: number;
  triggers: number;
  actions: number;
  coins: number;
}

export interface RulesView {
  schema_version: number;
  paused: boolean;
  paused_reason: string | null;
  live: boolean;
  /** the read-only market feeds are on (news needs them) */
  news_allowed: boolean;
  /** the same switch, said for the leading markets of `reference_move`; an older core sends none (then `news_allowed` is it) */
  reference_allowed?: boolean;
  limits: RulesLimits;
  rules: RuleView[];
  log: Fire[];
  /** the leading markets the rules read: one feed per venue; an older core sends none */
  leaders?: {
    feeds: {
      venue: string;
      coin: string;
      state: string;
      reason: string | null;
      age_ms: number | null;
      /** v1.2.0: the host actually connected, the time its quotes are judged by, whether it is the fallback stream, and the line to print */
      host?: string | null;
      time?: "event" | "local" | null;
      fallback?: boolean;
      line?: string;
    }[];
    quotes: number;
    error: string | null;
  };
  /** the Anti-Snipe hold in force; an older core sends none */
  hold?: AntiSnipeView;
  /** v1.2.0: the Anti-Snipe Shield as the core judges it (the same object as `state.shield`); an older core sends none */
  shield?: ShieldView;
}

/** v1.2.0: the states of the Anti-Snipe Shield, in the core's order of precedence. */
export type ShieldCoreState = "no_feeds" | "off" | "paused" | "dry" | "degraded" | "on";

/** v1.2.0: a leader feed the enabled Anti-Snipe rules read. */
export interface ShieldLeader {
  venue: string;
  coin: string;
  /** "live" | "connecting" | "waiting" | "absent" | "blocked" | "down" */
  state: string;
  /** the host actually connected ("fstream.binance.com"); null while not connected */
  host: string | null;
  /** "event": the venue's own event time (Binance futures field E); "local": the time the quote arrived here */
  time: "event" | "local" | null;
  /** reading the spot twin because the futures stream refused this address */
  fallback: boolean;
  reason: string | null;
  /** ready to print: "Leader: fstream.binance.com · event time E · live" */
  line: string;
}

/** v1.2.0 (`state.shield`, `rules.shield`): the one source of truth of the Anti-Snipe Shield's status. */
export interface ShieldView {
  state: ShieldCoreState;
  /** the chip: "Shield BOOK ONLY" | "Shield OFF" | "Shield PAUSED" | "Shield DRY (alerts only)" | "Shield DEGRADED (fallback)" | "Shield DEGRADED (feed down)" | "Shield ON" */
  label: string;
  /** one sentence for the tooltip */
  reason: string;
  /** enabled Anti-Snipe rules, and how many of them are armed for a live desk */
  rules_on: number;
  rules_armed: number;
  /** what paused the rule book ("CANCEL ALL", "FLATTEN ALL", "the person"); null when it is not paused */
  paused_by: string | null;
  degraded: "fallback" | "feed_down" | null;
  leaders: ShieldLeader[];
}

/** v1.2.0 (`state.rtt`): the round trips to the exchange. `high`: too slow for Anti-Snipe and the Smart Maker to beat a CEX impulse (display only: v1.2.3 says it from 600 ms, src/rttLevel.ts). */
export interface RttView {
  /** median of the last (up to 20) exchange acknowledgements, ms; null with fewer than 3 */
  ack_p50_ms: number | null;
  ack_samples: number;
  /** median of the last (up to 10) pings of the trading socket, ms; null with fewer than 5 */
  ws_p50_ms: number | null;
  ws_samples: number;
  /** ack_p50 from 600 ms, or the last 5 socket pings all from 600 ms (v1.2.2 and before: above 300 ms / above 200 ms) */
  high: boolean;
  /** the figure the badge prints, ms */
  shown_ms: number | null;
  /** "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses"; "Slow (~1250 ms): ..." from 1000 ms */
  text: string | null;
}

/** v1.2.0 (`state.price_corridor`): the exchange's price corridor and what the desk did to stay inside it. */
export interface PriceCorridorView {
  /** the exchange refuses an order priced further than this from its reference price, % */
  band_pct: number;
  /** the desk prices as if the reference had moved this much against the order, % */
  drift_pct: number;
  /** IOCs sent at the corridor's edge instead of the price asked */
  clamped: number;
  /** IOCs the exchange refused for the corridor that went again, narrower */
  resent: number;
  /** markets whose corridor a refusal narrowed */
  narrowed: { coin: string; band_pct: number; at_oracle: boolean }[];
}

/** v1.2.0 (`state.rest_polls`): the desk's REST reads, the ones that weigh on the IP address's 1200 a minute. */
export interface RestPollsView {
  /** perp dexes of the account's universe */
  dexs: number;
  /** the dexes read with every account snapshot ("" is the validator dex) */
  hot_dexs: string[];
  account_full_every_ms: number;
  account_reads: { full: number; hot: number };
  resyncs: { full: number; working: number };
  /** looks of the kill switch's REST check */
  sweep_looks: { full: number; scoped: number };
  /** age of the last read of every dex's open orders that still stands, s */
  orders_known_s: number | null;
  /** role, agent approval and builder fee are in order: asked every 5 minutes */
  onboarding_settled: boolean;
}

/** v1.2.0 (`state.stuck_exits`): an exit a network stall cut short while the position is still open. */
export interface StuckExit {
  coin: string;
  /** "Chase Exit" | "Chase + IOC" | "reduce-only close" */
  what: string;
  /** the engine, when it still exists */
  id: number | null;
  since_ms: number;
  /** the position still open, signed */
  szi: string;
  /** "STALE_FEED" | "no answer from the exchange" */
  why: string;
  /** the desk finishes it by itself when the feed is back (Chase + IOC with escalation allowed) */
  auto: boolean;
  /** one sentence for the banner */
  text: string;
}

/** v1.2.0: `GET /api/exec-log?limit=1000`. */
export interface ExecLogAnswer {
  /** newest first */
  rows: ExecLog[];
  total: number;
}

/** What the Anti-Snipe actions hold on the desk (`state.anti_snipe` and `rules.hold`). */
export interface AntiSnipeView {
  /** every passive engine is held (`pause_smart_maker`) */
  holding: boolean;
  until_ms: number | null;
  left_ms: number | null;
  /** the rule that asked for the hold in force */
  by: string | null;
  /** markets a `cancel_makers` pulled a moment ago */
  pulled_markets: string[];
  starts: number;
  /** from the leader's quote reaching the desk to the cancel and hold requests built, in microseconds */
  reaction_us: number | null;
}

/** Crash Mode as the core says it (`state.crash_mode`, `GET /api/crash-mode` and the `{"t": "crash"}` push). */
export interface CrashModeView {
  on: boolean;
  since_ms: number | null;
  /** market data events (book updates and prints) a second */
  rate: number;
  baseline: number;
  /** the rate that starts the mode now */
  enter_at: number;
  override: "auto" | "off";
  /** a secondary push is this many times slower while it is on */
  slowdown: number;
  starts: number;
  events: number;
}

// The local MCP server (`GET /api/mcp`)

export interface McpTool {
  name: string;
  title: string;
  description: string;
  enabled: boolean;
  why_off: string | null;
}

export interface McpClient {
  name: string;
  version: string;
  transport: "stdio" | "http";
  last_ms: number;
}

export interface McpAudit {
  t_ms: number;
  client: string;
  /** `stdio` or `http` for a call of a client; `core`, `desk` or `auto_paper` for a `proposal/<event>` row the desk wrote */
  transport: "stdio" | "http" | "core" | "desk" | "auto_paper";
  method: string;
  tool: string | null;
  args: string;
  ok: boolean;
  error: string | null;
  ms: number;
  bytes: number;
}

export interface McpView {
  enabled: boolean;
  read_only: boolean;
  /** "May propose themes and layouts": on unless a person switched it off; a core of 1.2.2 sends none */
  propose_look?: boolean;
  /** the desk was started with --mcp-allow-backtest */
  backtest_flag: boolean;
  tools: McpTool[];
  http: { url: string };
  stdio: { command: string; args: string[] };
  /** a ready mcpServers block for the stdio form */
  client_config: Record<string, unknown>;
  /** the first 4 characters of the token and an ellipsis; null before the first token is made */
  token_hint: string | null;
  clients: McpClient[];
  audit: McpAudit[];
}

// Keep Awake, Perp Pulse and News: parts of the main state push

export interface KeepAwake {
  on: boolean;
  display: boolean;
  active: boolean;
  /** "SetThreadExecutionState", "IOPMAssertion", "systemd-inhibit" */
  method: string | null;
  error: string | null;
}

export type PulseVenueName = "Hyperliquid" | "Binance" | "Bybit" | "OKX" | "Coinbase";
export type PulseVenueState = "live" | "connecting" | "absent" | "blocked" | "down" | "stale";

export interface PulseVenue {
  venue: PulseVenueName;
  symbol: string;
  kind: "perp" | "spot";
  mid: number | null;
  mark: number | null;
  /** Hyperliquid's mid against this venue's; positive: Hyperliquid richer */
  basis_bps: number | null;
  funding_1h_bps: number | null;
  funding_interval_h: number | null;
  next_funding_ms: number | null;
  oi_usd: number | null;
  volume_24h_usd: number | null;
  state: PulseVenueState;
  reason: string | null;
  host: string | null;
  age_ms: number | null;
}

export interface PulseAggregate {
  mid_median: number | null;
  hl_premium_bps: number | null;
  /** the other perps, weighted by open interest where known */
  funding_1h_bps_weighted: number | null;
  hl_funding_minus_others_bps: number | null;
  oi_total_usd: number | null;
  hl_oi_share: number | null;
  venues_live: number;
}

export type PulseView =
  | { allowed: false }
  | {
      allowed: true;
      coin: string;
      venues: PulseVenue[];
      aggregate: PulseAggregate;
      none_reason: string | null;
      note: string;
      /** set by the sandbox only: the venues are simulated */
      simulated?: boolean;
    };

export interface NewsMatch {
  rule_id: string;
  name: string;
}

export interface NewsItem {
  id: string;
  t_ms: number;
  source: string;
  headline: string;
  url: string | null;
  coins: string[];
  matched: NewsMatch[];
}

export interface NewsView {
  allowed: boolean;
  webhook: { path: string; enabled: boolean };
  items: NewsItem[];
}

// Offline data import (`/api/import`)

export interface Dataset {
  id: string;
  name: string;
  format: "csv" | "parquet";
  bars: number;
  first_ms: number;
  last_ms: number;
  interval_ms: number;
  /** which column of the file each field came from; the optional ones only when the file has them */
  columns: { time: string; open: string; high: string; low: string; close: string; volume?: string; buy_volume?: string; sell_volume?: string; oi?: string; funding?: string };
  skipped_rows: number;
  imported_ms: number;
  has_volume: boolean;
  has_flow: boolean;
}

export interface ImportLimits {
  max_bytes: number;
  max_bars: number;
  max_datasets: number;
}

export interface ImportList {
  datasets: Dataset[];
  limits: ImportLimits;
}

// Stage C: the fill history of a market, the breakeven preview and the sub-accounts' balances
// (`GET /api/fills/history`, `GET /api/positions/breakeven`, `POST /api/accounts/discover`,
// `POST /api/copy/followers/add`; crates/kerf/src/core_fill_history.rs, core_breakeven.rs, core_accounts.rs)

/** One fill of `GET /api/fills/history`: the exchange's trade id is the id; `session` marks one this session made. */
export interface FillHistoryRow {
  id: string;
  t_ms: number;
  px: number;
  sz: number;
  side: "buy" | "sell";
  /** `Open Long`, `Close Short`, `Buy` ... */
  dir: string;
  fee_usd: number;
  closed_pnl: number;
  oid: number | null;
  maker: boolean;
  session: boolean;
}

/** `GET /api/fills/history?coin=`, oldest first, no duplicates. */
export interface FillsHistoryAnswer {
  coin: string;
  /** `exchange`: Hyperliquid's list for the account; `session`: this session's fills only (the note says why) */
  source: "exchange" | "session";
  account: string | null;
  from_ms: number;
  fills: FillHistoryRow[];
  truncated: boolean;
  note: string | null;
}

/** `GET /api/positions/breakeven?coin=`: what BE would do, with nothing sent. */
export interface BreakevenPreviewAnswer {
  coin: string;
  entry_px: number;
  stop_px: number;
  buffer_bps: number;
  round_trip_bps: number;
  /** the account's VIP tier: `standard`, `pro` or `desk` */
  fee_tier: "standard" | "pro" | "desk";
  ok: boolean;
  problem: string | null;
  entry_fee_bps?: number;
  exit_fee_bps?: number;
  /** KERF's share of the way out at that tier, 0 when the referral waiver holds */
  builder_bps?: number;
  /** the entry fee is what the opening fills paid, not an assumption */
  entry_fee_known?: boolean;
}

/** A sub-account of `POST /api/accounts/discover` with its balance and where it stands in the Multi-Account Desk. */
export interface SubAccountRow extends SubAccountInfo {
  /** what the account holds (perps wallet and spot USDC); null when the exchange did not say */
  equity_usd: number | null;
  withdrawable_usd: number | null;
  /** already the leader or a follower of the copy settings */
  in_group: boolean;
}

export interface SubAccountsBalances {
  master: string;
  sub_accounts: SubAccountRow[];
}

// Agent proposals (v1.2.3): an AI agent over MCP proposes an order, a person confirms it on the desk page. The shapes are the core's
// (crates/kerf/src/core_proposals.rs, the wire contract of stream B); every field the page reads is optional on the wire, an older
// core sends none of it.

export type ProposalStatus = "pending" | "executed" | "failed" | "rejected" | "expired" | "cancelled";
export type ProposalMethod = "smart_maker" | "limit" | "chase_exit";

/** The cost of the order as the desk judges it when it is proposed (the order form's maker-versus-market line). */
export interface ProposalEstimate {
  available?: boolean;
  note?: string;
  mid?: number;
  touch_px?: number;
  expected_px?: number;
  fee_bps?: number;
  fee_usd?: number;
  slippage_bps?: number;
  market_slippage_bps?: number;
  market_cost_bps?: number;
  maker_cost_bps?: number;
  savings_vs_market_usd?: number;
  half_spread_bps?: number;
  book_complete?: boolean;
  basis?: string;
}

/** What a confirmed proposal became: the task of the desk (Smart Maker, CHASE EXIT) or the client order id of a 1-click limit. */
export interface ProposalExecution {
  task_id?: number | null;
  task_label?: string | null;
  fill_owner?: string | null;
  cloid?: string | null;
  started_ms?: number;
}

export interface ProposalFills {
  count?: number;
  maker_count?: number;
  sz?: number;
  usd?: number;
  avg_px?: number | null;
  fee_usd?: number;
  builder_fee_usd?: number;
  first_ms?: number | null;
  last_ms?: number | null;
}

export interface Proposal {
  id: string;
  /** `mcp` today; `script` and `plugin` are reserved */
  source?: string;
  /** the name the source gave itself: untrusted text, shown as text */
  client?: string;
  /** `mcp:<client>` */
  label?: string;
  coin: string;
  name?: string;
  side: "buy" | "sell";
  size_usd: number;
  method: ProposalMethod;
  limit_px?: number | null;
  stop_px?: number | null;
  /** a Smart Maker's urgency, when the agent asked for one other than passive */
  urgency?: "normal" | "urgent" | null;
  /** the agent's words: untrusted text, shown as text and nothing else */
  reason?: string;
  ttl_s?: number;
  created_ms: number;
  expires_ms: number;
  expires_in_ms?: number | null;
  needs_double_confirm?: boolean;
  status: ProposalStatus;
  status_reason?: string | null;
  decided_ms?: number | null;
  decided_by?: "desk" | "auto_paper" | null;
  mid_at_proposal?: number | null;
  mid_at_decision?: number | null;
  time_to_decision_ms?: number | null;
  estimate?: ProposalEstimate;
  /** a pending Smart Maker proposal as the ticket would estimate it now (a core of 1.3); null for a plain limit or without a book */
  way?: ProposalWay | null;
  mode?: string;
  network?: string;
  warnings?: string[];
  execution?: ProposalExecution | null;
  fills?: ProposalFills;
}

/** The limits of the proposal queue (changed from the desk page only). */
/** The ticket's estimate of the order a proposal asks for: the way, its middle cost, the time and the chance, with a taker's cost beside it. */
export interface ProposalWay {
  way: "taker" | "smart_maker" | "twap";
  urgency?: string;
  usd: number;
  bps: number | null;
  median_s: number | null;
  chance: number | null;
  within_s: number | null;
  taker_usd: number;
}

export interface ProposalSettings {
  max_usd_per_proposal: number;
  max_usd_per_hour: number;
  max_pending: number;
  /** the effective size above which a confirm needs two presses */
  double_confirm_usd: number;
  double_confirm_is_default?: boolean;
  auto_confirm_paper: boolean;
  /** how long a proposal waits when the agent names no time, seconds */
  ttl_default_s?: number;
  /** the bot whose limits judge each proposal before it is queued (one firewall for bots and agents); null: none */
  agent_bot?: number | null;
}

/** `state.proposals` and the answer of `GET /api/proposals`. */
export interface ProposalsFeed {
  /** oldest first */
  pending: Proposal[];
  /** newest first */
  finished: Proposal[];
  finished_total?: number;
  seq?: number;
  mode?: "paper" | "live";
  /** `auto_confirm_paper` is on and the desk is PAPER */
  auto_confirm_active?: boolean;
  /** PAUSE BOTS is on: no proposal is taken and none can be confirmed */
  bots_paused?: boolean;
  settings?: ProposalSettings;
  used?: { hour_usd: number; pending: number; look_pending?: number };
  ttl?: { default_s: number; min_s: number; max_s: number };
  note?: string | null;
  /** the themes and layouts agents proposed (v1.2.3): not orders, kept apart from them; read by src/lookProposals.ts, which trusts none of it */
  looks?: unknown;
}

// Themes and layouts an agent proposes (v1.2.3, crates/kerf/src/core_proposals_look.rs): a person previews and applies them, nothing is confirmed.
export type LookKind = "theme" | "layout";
export type LookStatus = "pending" | "applied" | "rejected" | "expired" | "cancelled" | "refused";

/** What the notice shows of a theme (the colours that tell most) or a layout (the panels it holds, before the page has read it itself). */
export interface LookSummary {
  swatches?: { token: string; color: string }[];
  colors?: number;
  chart_colors?: number;
  author?: string | null;
  fonts?: boolean;
  shape?: boolean;
  borders?: boolean;
  panel_opacity?: boolean;
  background_image?: boolean;
  effects?: boolean;
  panels?: string[];
  classic?: boolean;
  tab?: string | null;
  bytes?: number;
}

export interface LookProposal {
  id: string;
  kind: LookKind;
  source: string;
  /** the name the agent gave itself: untrusted text, shown as text */
  client: string;
  /** `mcp:<client>` */
  label?: string;
  /** the theme's name or the layout's title: plain words, untrusted */
  title: string;
  reason: string;
  ttl_s: number;
  created_ms: number;
  expires_ms: number;
  expires_in_ms?: number | null;
  status: LookStatus;
  status_reason?: string | null;
  decided_ms?: number | null;
  decided_by?: "desk" | null;
  mode?: string;
  summary: LookSummary;
  applied?: { saved_as?: string | null; backed_up?: boolean; changed?: boolean; undone_ms?: number | null } | null;
  /** the desk can still take the theme back (one step, to the earlier theme) */
  can_undo?: boolean;
}

export interface LooksFeed {
  pending: LookProposal[];
  finished: LookProposal[];
  finished_total: number;
}

// ---- the Agent Scorecard (v1.2.3): `GET /api/proposals/scorecard`, and `agents` in the automation API's scorecard answer.
// Every field of it is optional on the wire (a core of 1.2.2 sends none); a number the core cannot know is null and has a `why`.

export type AgentScorecardMode = "paper" | "live";
export type AgentScorecardRange = "session" | "24h" | "7d" | "all";

/** A measure added up over fills: dollars and volume-weighted bps on the notional it covers. Null when nothing was measured. */
export interface AgentMeasure {
  /** fills for a markout, proposals for a slippage */
  n: number;
  usd: number | null;
  bps: number | null;
  notional: number;
}

export interface AgentCounts {
  proposed: number;
  pending: number;
  /** a person confirmed (the ones a guard then refused are in `failed` too) */
  confirmed_desk: number;
  /** the PAPER auto-confirm confirmed */
  confirmed_auto: number;
  executed: number;
  failed: number;
  rejected: number;
  expired: number;
  cancelled: number;
  refused_limits: number;
}

export interface AgentSpread {
  n: number;
  median_ms: number | null;
  p90_ms: number | null;
}

export interface AgentOpen {
  proposals: number;
  usd_at_entry: number;
  /** mark-to-market of what is still open, no fees; null when a price is missing */
  mark_usd: number | null;
  /** left the position by an order that is neither the agent's own nor a Chase Exit proposal of the same agent (a click, a rule, another agent), at the entry price */
  closed_elsewhere_usd: number;
  /** closed by the same agent's own Chase Exit proposals, at the entry price (1.2.3; a core before it sends none: 0) */
  closed_by_own_exit_usd: number;
  why: string | null;
}

export interface AgentExecuted {
  proposals: number;
  with_fills: number;
  size_usd: number;
  filled_usd: number;
  fill_ratio: number | null;
  volume_usd: number;
  /** a COST: positive is paid */
  fees_usd: number;
  builder_fee_usd: number;
  realized_usd: number | null;
  /** realized minus fees; positive made money */
  pnl_usd: number | null;
  pnl_why: string | null;
  open: AgentOpen;
  net_usd: number | null;
  /** positive: the price moved the fill's way */
  markout_5s: AgentMeasure;
  markout_30s: AgentMeasure;
  /** a COST against the mid when it was proposed: positive is worse */
  slippage_vs_mid: AgentMeasure;
  slippage_vs_limit: AgentMeasure;
}

export interface AgentHorizon {
  measured: number;
  waiting: number;
  unknown: number;
  /** had the proposed size been filled at the mid at the decision: positive made money; no fees, no slippage */
  pnl_usd: number | null;
  bps: number | null;
  why: string | null;
}

export interface AgentShadowSum {
  count: number;
  h30s: AgentHorizon;
  h5m: AgentHorizon;
}

export interface AgentRow {
  key: string;
  /** `mcp:<name>`: UNTRUSTED text, drawn as text */
  label: string;
  source: string;
  client: string;
  first_ms: number | null;
  last_ms: number | null;
  counts: AgentCounts;
  confirm_ms: AgentSpread;
  reject_ms: AgentSpread;
  executed: AgentExecuted;
  shadow: { all: AgentShadowSum; rejected: AgentShadowSum };
}

export interface AgentScorecardFeed {
  mode: AgentScorecardMode;
  network: string;
  range: AgentScorecardRange;
  since_ms: number;
  now_ms: number;
  /** the store is full and the range reaches back past its oldest proposal */
  truncated: boolean;
  store: { kept: number; limit: number; full: boolean; oldest_ms: number | null };
  /** this desk runs in `mode`, so what is open can be marked to market */
  marks_available: boolean;
  rows: AgentRow[];
}

// --- kerf-theme.toml (the core validates the file; the page applies what comes: see briefs/C3-contract.md) ---

/** a colour the core checked: `#rrggbb` or `#rrggbbaa`, lower case */
export type ThemeColour = string;

export interface ThemeFont {
  /** plain font names, in order of preference; the page quotes every name that is not monospace, sans-serif or system-ui */
  family?: string[];
  /** 9 to 20 */
  size_px?: number;
  /** 300, 400, 500, 600, 700 or 800 */
  weight?: number;
}

/** The theme as the core validated it. Every key is optional: `{}` is the default look. */
export interface ThemeFile {
  /** at most 60 characters, drawn as text */
  name?: string;
  author?: string;
  /** token name (`[a-z][a-z0-9-]{0,39}`, at most 128) -> colour; the page owns the list of names and reports the ones it does not know */
  colors?: Record<string, ThemeColour>;
  chart?: Record<string, ThemeColour>;
  fonts?: { numbers?: ThemeFont; labels?: ThemeFont; headings?: ThemeFont };
  /** 0 to 16 each */
  shape?: { radius_card_px?: number; radius_control_px?: number; gap_px?: number };
  borders?: {
    /** 0 to 3 */
    width_px?: number;
    color?: ThemeColour;
    gradient?: [ThemeColour, ThemeColour];
  };
  /** 0.5 to 1 */
  panels?: { opacity?: number };
  background?: {
    /** a file name in the config folder, never a path: load it from `GET /api/theme/background?v=<rev>` */
    image?: string;
    /** 0 to 0.95 */
    dim?: number;
    /** 0 to 24 */
    blur_px?: number;
  };
  effects?: { animations?: boolean; price_flash?: boolean };
}

export interface ThemeProblem {
  /** error: the value was left out (or the file is not TOML); warning: nothing known was lost */
  level: "error" | "warning";
  /** 1-based line in the file; absent for a posted theme */
  line?: number;
  /** `section.key`, or "" for the file as a whole; drawn as text */
  key: string;
  /** what was written, at most 40 characters; drawn as text */
  value: string;
  why: string;
}

/** `GET /api/theme`'s data, and the push without `t`. */
export interface ThemeData {
  theme: ThemeFile;
  problems: ThemeProblem[];
  /** where kerf-theme.toml is (it may not exist), for display */
  file: string;
  /** "file": a kerf-theme.toml exists (the last good theme stays while it is broken); "default": none */
  source: "file" | "default";
  /** changes with every message that differs from the one before: the key for the background image's URL */
  rev: number;
}

/** `{"t": "theme"}`: pushed when what is shown changes and after every page's hello. It replaces the previous theme, it does not patch it. */
export interface ThemeMessage extends ThemeData {
  t: "theme";
}

/** The answer of `POST /api/theme` (`{"theme": ThemeFile}`) and `DELETE /api/theme`. */
export interface ThemeSaved extends ThemeData {
  saved?: boolean;
  backed_up?: boolean;
  removed?: boolean;
}
