// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The trading core: one task that owns all mutable state.
//!
//! Market data, user commands, order acknowledgements and clock ticks all arrive on a single
//! channel and are handled one at a time, so the engines need no locks and every decision sees
//! one consistent state. Anything slow (HTTP requests) runs in spawned tasks that report back on
//! the same channel.
//!
//! ```text
//!   Hyperliquid WS -> CoreMsg::Ws --+                       +-> sign + POST /exchange (live)
//!   browser (REST) -> CoreMsg::Api -+-> Core -> ExecCmd ----+
//!   order results --> CoreMsg::Exec +    |                  +-> PaperExchange (paper)
//!                                        +-> JSON snapshots -> browser (WS)
//! ```
//!
//! Three Hyperliquid connections: the trading feed (books, contexts and trades of the markets
//! being traded, user streams), the guard's aggregated books, and the radar feed (contexts of
//! every market, marks / mids of everything, tops of book of the radar's watch list). Separate
//! sockets so a burst of radar data can't delay a book frame an engine is waiting for.

use crate::config::{Config, ExecMode, SavedAccount};
use crate::extensions::{ExtensionSet, Level, RuleEngine, RuleHit};
use crate::paper::{PaperExchange, PaperFees, PaperFinal};
use crate::worth::Written;
use hl_core::account::{AccountBalance, AccountMode};
use hl_core::actions::Cloid;
use hl_core::actions::{Action, CancelByCloidWire, CancelWire, ModifyWire, OidOrCloid, OrderWire};
use hl_core::book::L2Book;
use hl_core::builder::{
    BuilderConfig, CertifiedOrderBatch, FeeStamp, FeeStanding, FeeTier, OrderSource,
};
use hl_core::candles::{self, Candle, Interval};
use hl_core::client::{sign_action, HlClient, OrderStatus};
use hl_core::discovery::DiscoveryPart;
use hl_core::hip3::{self, AssetCtx, DiscoverOptions, Universe};
use hl_core::px::{self, to_f64, Round};
use hl_core::ratelimit::{rate_limit_class, ActionClass, ActionLimiter, RateLimitClass, Verdict};
use hl_core::signing::{Address, Wallet};
use hl_core::ws::{Subscription, UserFill, WsClient, WsEvent, WsMessage};
use hl_core::{now_ms, Network};
use hl_engines::bracket::{self, Bracket, BracketConfig};
use hl_engines::hip3_guard::{AlertLevel, GuardCmd, GuardConfig, Hip3Guard};
use hl_engines::impact::book_impact;
use hl_engines::ladder::RiskPlan;
use hl_engines::ladder::{Ladder, LadderConfig, Profile};
use hl_engines::maker_chase::{ChaseConfig, MakerChase, RepriceMode};
use hl_engines::markout::{MarkoutResult, MarkoutTracker};
use hl_engines::pair_stats::PairHedge;
use hl_engines::pairs_engine::FundingGuardConfig;
use hl_engines::pairs_engine::{
    CloseMode, PairConfig, PairEntry, PairKind, PairSnapshot, PairState, PairsEngine,
};
use hl_engines::passive_twap::PassiveTwap;
use hl_engines::position_protector::{PositionProtector, ProtectConfig};
use hl_engines::radar::{funding_apr_pct, Radar, RadarClass, RadarFilter, RadarMarket};
use hl_engines::risk::{pair_size_from_risk, size_from_risk, PairRiskInput, RiskInput};
use hl_engines::savings::{SavingsTotals, Scorecard, ShieldTotals};
use hl_engines::smart_router::SmartRouter;
use hl_engines::{
    cloid_session, make_cloid, parse_cloid, BoundedSet, ExecCmd, ExecResult, Fill, MarketSpec,
    RejectKind, Tif, Timing, Tpsl,
};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::str::FromStr;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, oneshot};

pub type UiTx = broadcast::Sender<Arc<str>>;
/// Events for the local automation API's stream (`/api/ext/v1/stream`).
pub type ExtTx = broadcast::Sender<Arc<str>>;

/// What a core needs from the extension layer: the stream to publish events on, and the loaded
/// extension modules (radar rules, presets).
#[derive(Clone)]
pub struct ExtLink {
    pub tx: ExtTx,
    pub set: Arc<ExtensionSet>,
    /// the switches shared with the API layer (PAUSE BOTS, the API being on)
    pub flags: Arc<ExtFlags>,
}

impl ExtLink {
    /// No stream listener, no modules (tests, benchmarks).
    pub fn detached() -> Self {
        ExtLink {
            tx: broadcast::channel(16).0,
            set: Arc::new(ExtensionSet::default()),
            flags: Arc::new(ExtFlags::default()),
        }
    }
}

const TICK_MS: u64 = 50;
const STATE_EVERY_MS: u64 = 250;
/// A request that changed what the state shows (a market selected, a leverage set, a client
/// reconnected) has it pushed on the next tick, but never twice within this: each push is a full
/// state, several hundred KB under load, serialized on the core thread.
const STATE_DIRTY_MIN_MS: u64 = 100;
const MIDS_EVERY_MS: u64 = 1_000;
const ACCOUNT_EVERY_MS: u64 = 5_000;
/// A read of the account that is not answered for this long is taken for lost, and the next one goes.
const ACCOUNT_LOST_MS: u64 = 15_000;
const CTX_REFRESH_EVERY_MS: u64 = 60_000;
/// Market metadata (growth mode, fees, margin flags) is read again this often, so a deployer's
/// change reaches the fee stamps without a restart.
const META_REFRESH_EVERY_MS: u64 = 600_000;
/// The account's fee rates (`userFees`) are read again this often; this soon while unknown.
const USER_FEES_EVERY_MS: u64 = 600_000;
const USER_FEES_RETRY_MS: u64 = 60_000;
const ONBOARDING_EVERY_MS: u64 = 60_000;
/// After an approval was sent it is looked for this long at the pace of a person who waits.
const APPROVAL_WATCHED_MS: u64 = 30_000;
/// The API connection is used at least this often (see `Core::keep_warm`).
const KEEP_WARM_IDLE_MS: u64 = 20_000;
/// After the exchange refused the agent, an approval counts only when read this much later (the
/// read sent at the refusal itself may still show the old approval).
const AGENT_RECHECK_GAP_MS: u64 = 5_000;
/// Rows of the execution log the desk keeps (the page reads the newest 120 with every state and
/// the rest over `GET /api/exec-log`): a session of 500+ actions keeps its first fills.
const MAX_EXEC_LOG: usize = 1_000;
/// Rows of the execution log in every state push.
const STATE_EXEC_LOG: usize = 120;
const MAX_FINISHED_ENGINES: usize = 12;
/// A finished pair stays this long past its close (on the fill stream's clock): a late entry fill
/// can still reopen it.
const PAIR_SETTLE_MS: u64 = 3_000;
/// Finished pairs kept at most, settled or not. Only reached when the fill stream stalls (live,
/// socket down for a long time) while pairs keep finishing.
const MAX_FINISHED_PAIRS: usize = 64;
/// The same alarm about an exchange stop (one the stop keeps retrying) is raised at most this often.
const STOP_ALARM_REPEAT_MS: u64 = 60_000;
/// Slippage allowed for guard / manual flatten orders.
const FLATTEN_SLIPPAGE_BPS: f64 = 50.0;
/// Dead man's switch: renew every 10 s to now + 35 s while any engine is working.
const DMS_HEARTBEAT_MS: u64 = 10_000;
const DMS_WINDOW_MS: u64 = 35_000;
/// After the exchange refused a `scheduleCancel`, retry this rarely (requests are rate-limited)...
const DMS_RETRY_AFTER_ERROR_MS: u64 = 60_000;
/// ...except while a deadline is armed: a renewal (or a disarm) that failed is retried this soon,
/// well before the deadline passes (waiting longer would let the switch fire and cancel every
/// open order of the account).
const DMS_RETRY_WHILE_ARMED_MS: u64 = 3_000;
/// Essential actions the rate guard held back (clicks, guard protections, re-sync cleanups) that
/// wait to be sent again; beyond this many, a refusal is final (and raised as an alert).
const MAX_DEFERRED: usize = 256;
/// A market context counts as live this long after it arrived (oracle stops feed only live ones
/// to the guard).
const FRESH_CTX_MS: u64 = 10_000;
/// Orders the order stream saw closed are remembered until a re-sync requested after the close
/// has been applied, at most this long and this many.
const CLOSED_OIDS_KEEP_MS: u64 = 600_000;
const MAX_CLOSED_OIDS: usize = 4_096;
/// The node that answers a read of the open orders may be this far behind the order stream: it still lists an
/// order that closed this long before the read was asked for.
const READ_LAGS_MS: u64 = 5_000;

/// Whether a read of the account is from after the stop's position was last heard of. A Reverse sets its stop on the
/// answer to its order, before the stream tells of the fills, so neither the time of the last streamed fill nor the time
/// the read was asked for says it alone: Hyperliquid may answer with a state (`state`, by its own clock) from before the
/// order. A read that is not says nothing against the stop; the next one, some seconds later, does.
fn knows_stop(stop: &Bracket, requested: u64, state: Option<u64>, skew_ms: i64) -> bool {
    let heard = stop.last_fill_ms();
    let by_exchange = heard.saturating_add_signed(-skew_ms);
    heard < requested && state.is_none_or(|at| at > by_exchange)
}
/// Orders on their way to the book the desk keeps until their answers (`Core::placing`).
const MAX_PLACING: usize = 1_024;
/// Protective closes waiting for an account snapshot to tell whether they left something open.
const MAX_GUARD_CLOSE_CHECKS: usize = 64;
/// Market pulse: one sample per 250 ms, five minutes kept per market.
const PULSE_EVERY_MS: u64 = 250;
const PULSE_KEEP: usize = 1_200;
/// Radar: a snapshot to the browser every second; its streams are re-chosen every 10 s.
const RADAR_EVERY_MS: u64 = 1_000;
const RADAR_STREAMS_EVERY_MS: u64 = 10_000;
/// Markets whose oracle the radar follows every second (the largest dislocations).
const RADAR_HOT_CTX: usize = 16;
/// What [`ApiRequest::Impact`] says while a core that has just started has not listed its markets
/// yet, and while the book of the market asked about has not arrived (the start, another market
/// selected): both pass on their own within a moment. The page asks once a second, so the HTTP
/// layer answers them as "not yet" and not as a refusal (`api::impact`).
pub const IMPACT_NO_MARKETS_YET: &str = "the markets are still loading";
pub const IMPACT_NO_BOOK_YET: &str = "no order book for this market yet";
/// How many kinds of request the state lists under the IP weight of the last minute.
const IP_WEIGHT_KINDS_SHOWN: usize = 12;
/// Most traded markets per class that get a live top of book (spread / thin-book coverage).
const RADAR_TOP_VOLUME: usize = 30;
const RADAR_MAX_BBO: usize = 150;
/// The full market list is re-sent at most this often (contexts change every ~20 s per dex).
const MARKETS_EVERY_MS: u64 = 2_000;
/// Without a dex-wide context message for this long, fall back to one REST refresh.
const DEX_CTX_SILENCE_MS: u64 = 60_000;
/// FLATTEN ALL closes what is left after the engines had time to cancel and close.
const FLATTEN_SWEEPS_MS: [u64; 2] = [1_200, 5_000];
/// A market FLATTEN ALL already sent a close for is closed again only on a position read after
/// that close: while the account still shows the position from before it, the sweep waits for a
/// fresh snapshot and looks again this often (live: the snapshot trails the fill by a second or
/// more, and a second close of a closed position is refused by the exchange).
const FLATTEN_RECHECK_MS: u64 = 1_000;
/// ...but only this long after the press: with no fresh snapshot by then (the account requests
/// keep failing) the sweep closes what it last saw - reduce-only, so never more than the position.
const FLATTEN_STALE_MS: u64 = 15_000;
/// A close of FLATTEN ALL the exchange has not answered yet is not sent again for this long: a
/// snapshot asked for after the close was sent can be answered before the exchange has taken the
/// order (at a slow link the read is the quicker of the two), and it then shows the position
/// from before the close. Past this the sweep goes on what the account shows, as before.
const FLATTEN_ANSWER_WAIT_MS: u64 = 3_000;
/// (v1.2.2) A close of FLATTEN ALL that the exchange answers with HTTP 429 never reached the
/// book: the REST budget of 1200 weight a minute is the IP address's, and another program on the
/// address (a script that polls `/info`, a second terminal) can have spent it. While that goes
/// on no round is spent and no verdict is passed - a run of two or three rounds would be over in
/// seconds with "the book did not take it" and not one order on the book. A round whose closes
/// came back that way is given back, and one close per market is kept on its way (the rate guard
/// spaces them 1 to 10 s apart while the exchange pushes back), for as long as this after the
/// press: the exchange counts the weight by the minute, so a budget spent elsewhere is back
/// within one. Past it the rounds are spent as before and the verdict names the refusals.
const FLATTEN_REFUSED_WAIT_MS: u64 = 60_000;
/// A position smaller than the exchange's minimum order is dust: it does not stop a pair whose
/// leg would net against it (see `Core::pair_leg_nets`).
const MIN_PAIR_NETTING_USD: f64 = 10.0;
/// A market a pair is still closing stays that pair's (a second closer would close its legs twice)
/// and is swept once the pair is done. Pairs are followed this long after FLATTEN ALL; what they
/// still hold then is raised.
const FLATTEN_FOLLOW_MS: u64 = 30_000;
/// Stale-data guard: the trading socket must speak at least this often (contexts arrive about
/// every second, books on every change)...
const STALE_SOCKET_MS: u64 = 5_000;
/// ...and a book older than this is stale if the market evidently moved without it.
const STALE_BOOK_MS: u64 = 5_000;
/// How long after the start a market that has shown no book yet is waited for without a warning.
const FIRST_DATA_GRACE_MS: u64 = 15_000;
/// A followed market whose context and book have both been silent this long is stale too.
const STALE_SILENT_MS: u64 = 15_000;
/// Re-synchronization with the exchange (live): soon after a network error on an order, and as a
/// safety net while anything of ours is working.
const RESYNC_AFTER_ERROR_MS: u64 = 1_500;
/// An order whose cancel was accepted is expected off the order stream within this.
const CANCEL_STREAM_WAIT_MS: u64 = 1_200;
/// A cancel refused because the order is gone, for an order the desk still lists: the account is
/// read this soon (the stream's frame may be a few milliseconds behind the answer).
const CANCEL_GONE_CHECK_MS: u64 = 250;
/// Answered cancels watched at once, at most.
const MAX_CANCEL_WATCH: usize = 256;
const RESYNC_EVERY_MS: u64 = 60_000;
/// After a reconnect whose re-sync did not complete, it is asked again this often.
const RESYNC_RETRY_MS: u64 = 10_000;
/// A re-sync reads its fills with `userFillsByTime`, which answers at most this many (the oldest
/// first): a full answer is followed by the next page...
const FILLS_PAGE: usize = 2_000;
/// ...at most this many per re-sync (Hyperliquid keeps an account's 10,000 most recent fills).
const FILLS_PAGES_MAX: usize = 8;
/// Each re-sync reads again the fills of this long before the newest fill a complete answer held,
/// and tells them apart by trade id (see `FillWindow`).
const FILLS_OVERLAP_MS: u64 = 60_000;
/// Fills remembered for that overlap at most; it is cut by time first.
const FILL_WINDOW_MAX: usize = 50_000;
/// Fills of the last this-many trades are remembered to drop duplicates (a session never gets
/// near it; the bound keeps a 24/7 process flat).
const SEEN_TIDS: usize = 50_000;
/// Order-book frames to the browser at most this often (the DOM needs no more than ~25 fps).
const BOOK_PUSH_MS: u64 = 40;
/// Prefix of the local rate-guard refusals (to tell them from the exchange's own answers).
const RATE_GUARD: &str = "KERF rate guard";
/// Fills kept for the session journal (Export Session CSV); bounded so a 24/7 desk stays flat.
/// What the fills of one market have settled since the core began.
#[derive(Debug, Default, Clone, Copy)]
struct MarketSettled {
    /// what they closed, before fees: the exchange's `closedPnl` in LIVE, the session's own arithmetic in PAPER
    closed_usd: f64,
    /// the fees they paid, the builder's share in them
    fees_usd: f64,
    fills: u64,
}

const MAX_FILL_JOURNAL: usize = 5_000;
/// Funding guards, cross-deployer oracle checks and extension rules run once a second.
const SECOND_MS: u64 = 1_000;
/// The cross-deployer oracle check uses contexts no older than this.
const PEER_ORACLE_MAX_AGE_MS: u64 = 10_000;
/// Prefix of a refusal by the extension order cap (the API answers it with 403).
pub const EXT_CAP: &str = "extension cap";
/// Candle chart: the candle being built goes to the browser at most this often...
const CANDLE_PUSH_MS: u64 = 250;
/// ...after a history that fills the chart's whole buffer.
const CANDLE_HISTORY: usize = candles::DEFAULT_CANDLE_CAP;
/// Candles fetched for the automation API are reused this long, for at most this many charts.
const CANDLE_CACHE_TTL_MS: u64 = 15_000;
const CANDLE_CACHE_MAX: usize = 8;
// Scripts share the desk's Hyperliquid weight budget: the uncached candleSnapshot downloads they
// cause get a burst of 10, then one every 5 s. The chart's own downloads don't count.
const CANDLE_FETCH_BURST: f64 = 10.0;
const CANDLE_FETCHES_PER_MINUTE: u32 = 12;
const CANDLE_FETCH_PER_MS: f64 = CANDLE_FETCHES_PER_MINUTE as f64 / 60_000.0;
/// The Paper Demo: a Smart Maker of this size, one tick inside the spread.
const PAPER_DEMO_USD: f64 = 1_000.0;
/// The tape's new prints go to the browser at most this often.
const TAPE_PUSH_MS: u64 = 200;
/// Paper: trade ids remembered per market for the newest print time (one sweep is many prints).
const PRINTS_PER_MS_KEPT: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LeverageSetting {
    pub value: u32,
    pub cross: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Owner {
    Chase(u32),
    Pair(u32),
    Ladder(u32),
    /// A Smart Maker split across deployers.
    Router(u32),
    Twap(u32),
    /// A conditional entry: one order when the price crosses a level.
    Entry(u32),
    /// A large order shown a slice at a time.
    Iceberg(u32),
    /// A position closed and opened the other way.
    Reverse(u32),
    /// The exchange stop attached to the task with this id.
    Bracket(u32),
    Guard,
    Manual,
    /// Cleanup after a re-synchronization (orphans, leftovers of an earlier session).
    Resync,
}

impl Owner {
    /// Who placed the order, as the fee rule sees it (`hl_core::builder::carries_builder`): the
    /// algorithm KERF is paid for, the ones it is not, the person's own orders (the API's and an
    /// agent's with them), and what only protects. A bot's Smart Maker is told from a person's by
    /// [`Core::source_of`].
    fn source(&self) -> OrderSource {
        match self {
            Owner::Twap(_) => OrderSource::Algorithm,
            Owner::Chase(_)
            | Owner::Router(_)
            | Owner::Pair(_)
            | Owner::Ladder(_)
            | Owner::Entry(_)
            | Owner::Iceberg(_) => OrderSource::FreeAlgorithm,
            Owner::Reverse(_) | Owner::Manual => OrderSource::Manual,
            Owner::Bracket(_) | Owner::Guard | Owner::Resync => OrderSource::Protective,
        }
    }

    fn label(&self) -> String {
        match self {
            Owner::Chase(id) => format!("chase#{id}"),
            Owner::Pair(id) => format!("pair#{id}"),
            Owner::Ladder(id) => format!("ladder#{id}"),
            Owner::Router(id) => format!("split#{id}"),
            Owner::Twap(id) => format!("twap#{id}"),
            Owner::Entry(id) => format!("entry#{id}"),
            Owner::Iceberg(id) => format!("iceberg#{id}"),
            Owner::Reverse(id) => format!("reverse#{id}"),
            Owner::Bracket(id) => format!("stop#{id}"),
            Owner::Guard => "guard".into(),
            Owner::Manual => "manual".into(),
            Owner::Resync => "resync".into(),
        }
    }
}

/// How hard the rate guard may hold an action back: exits, protective orders, hedges and the
/// user's own clicks are never dropped; new entries and re-quotes may wait. On spot (`spot`) a
/// sell only ever takes exposure off - there is no short - so it counts as an exit, like a
/// reduce-only order on a perp.
fn action_class(owner: Owner, cmd: &ExecCmd, spot: bool) -> ActionClass {
    let essential = match cmd {
        _ if cmd.is_cancel() => true,
        ExecCmd::PlaceTrigger { .. } | ExecCmd::ModifyTrigger { .. } => true,
        ExecCmd::Place {
            reduce_only: true, ..
        }
        | ExecCmd::Modify {
            reduce_only: true, ..
        } => true,
        ExecCmd::Place { is_buy: false, .. } | ExecCmd::Modify { is_buy: false, .. } if spot => {
            true
        }
        ExecCmd::PlaceBatch { orders, .. } => {
            orders.iter().all(|o| o.reduce_only || (spot && !o.is_buy))
        }
        ExecCmd::PlaceTpsl { entry, .. } => entry.reduce_only,
        // a pair's hedge, a guard's protective close, a manual click; the catch-up of a TWAP
        // is an entry like any other and waits its turn
        ExecCmd::Place { tif: Tif::Ioc, .. } => !matches!(owner, Owner::Router(_) | Owner::Twap(_)),
        // a conditional entry's resting limit is the one order the user asked for, like a click
        ExecCmd::Place { .. } if matches!(owner, Owner::Entry(_)) => true,
        _ => matches!(owner, Owner::Manual | Owner::Guard | Owner::Resync),
    };
    if essential {
        ActionClass::Essential
    } else {
        ActionClass::Optional
    }
}

/// What stands for a secret that was cut out of a report.
const REDACTED: &str = "[redacted]";

/// A character a token, a key in text form or the contents of a secret file is made of.
fn token_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn blank(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

/// `text` with a rule tried at every ASCII byte. `rule(bytes, at)` answers `(keep, cut, with)`:
/// the text up to `keep` stays, `keep..cut` is replaced by `with`, and the scan goes on from
/// `cut`. The rules below only ever answer positions next to ASCII bytes, so every slice holds
/// whole characters and text that is not ASCII passes through as it is.
fn rewrite(
    text: &str,
    rule: impl Fn(&[u8], usize) -> Option<(usize, usize, &'static str)>,
) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut from, mut at) = (0, 0);
    while at < bytes.len() {
        if bytes[at].is_ascii() {
            if let Some((keep, cut, with)) = rule(bytes, at) {
                out.push_str(&text[from..keep]);
                out.push_str(with);
                from = cut;
                at = cut.max(at + 1);
                continue;
            }
        }
        at += 1;
    }
    out.push_str(&text[from..]);
    out
}

/// The end of the run of bytes `of` accepts that starts at `from`.
fn run_end(bytes: &[u8], from: usize, of: impl Fn(u8) -> bool) -> usize {
    let mut end = from;
    while end < bytes.len() && of(bytes[end]) {
        end += 1;
    }
    end
}

/// `bytes[at..]` starts with `word`, whatever the case of its letters.
fn starts_with_word(bytes: &[u8], at: usize, word: &[u8]) -> bool {
    bytes
        .get(at..at + word.len())
        .is_some_and(|found| found.eq_ignore_ascii_case(word))
}

/// Cuts out of a text everything that may be a secret or name an account, before it goes into a
/// report a person may paste into a public issue (the diagnostics, and every error text in
/// them). Five passes, in this order:
///
/// 1. `Bearer <token>` (the word in any case): the token becomes `[redacted]`;
/// 2. the `k` parameter of an address (`?k=...`, `&k=...`: the desk's sign-in link `/?k=<secret>`):
///    its value becomes `[redacted]`;
/// 3. what follows the name of a `*.token` or `*.secret` file and reads as its contents (16 or
///    more token characters, after an optional `:` or `=` and quotes): `[redacted]`;
/// 4. `0x` and 8 or more hex digits (an address, a key, a hash): `0x...`, as before 1.2.2;
/// 5. any run of 64 or more hex digits (a private key or a token written without `0x`, a
///    signature): `[redacted]`.
///
/// Running it twice changes nothing more. The page's `sanitizeDiagnostics`
/// (`ui/src/diagnostics.ts`) is the same five passes for what the page itself adds to a report,
/// and both are held to `testdata/sanitize_vectors.json`.
pub fn sanitize(text: &str) -> String {
    let text = rewrite(text, |bytes, at| {
        // 1. Bearer <token>
        if !starts_with_word(bytes, at, b"bearer")
            || (at > 0 && bytes[at - 1].is_ascii_alphanumeric())
        {
            return None;
        }
        let word_end = at + 6;
        let token = run_end(bytes, word_end, blank);
        let token_end = run_end(bytes, token, token_char);
        (token > word_end && token_end > token).then_some((word_end, token_end, " [redacted]"))
    });
    let text = rewrite(&text, |bytes, at| {
        // 2. ?k=<value> and &k=<value>
        if !matches!(bytes[at], b'?' | b'&') || bytes.get(at + 1..at + 3) != Some(b"k=") {
            return None;
        }
        let value = at + 3;
        let end = run_end(bytes, value, |byte| {
            !blank(byte) && !matches!(byte, b'&' | b'#' | b'"' | b'\'' | b'<' | b'>' | b')')
        });
        (end > value).then_some((value, end, REDACTED))
    });
    let text = rewrite(&text, |bytes, at| {
        // 3. the contents of a *.token or *.secret file, said after its name
        let name_end = [&b".token"[..], &b".secret"[..]]
            .into_iter()
            .find(|word| starts_with_word(bytes, at, word))
            .map(|word| at + word.len())?;
        if bytes.get(name_end).is_some_and(u8::is_ascii_alphanumeric) {
            return None;
        }
        let quote = |from: usize| match bytes.get(from) {
            Some(b'"' | b'\'' | b'`') => from + 1,
            _ => from,
        };
        let mut value = run_end(bytes, quote(name_end), blank);
        if matches!(bytes.get(value), Some(b':' | b'=')) {
            value += 1;
        }
        let value = quote(run_end(bytes, value, blank));
        let end = run_end(bytes, value, token_char);
        (end - value >= 16).then_some((value, end, REDACTED))
    });
    let text = rewrite(&text, |bytes, at| {
        // 4. 0x and 8 or more hex digits
        if bytes[at] != b'0' || !matches!(bytes.get(at + 1), Some(b'x' | b'X')) {
            return None;
        }
        let end = run_end(bytes, at + 2, |byte| byte.is_ascii_hexdigit());
        (end - (at + 2) >= 8).then_some((at, end, "0x..."))
    });
    rewrite(&text, |bytes, at| {
        // 5. 64 or more hex digits in a row
        if !bytes[at].is_ascii_hexdigit() || (at > 0 && bytes[at - 1].is_ascii_hexdigit()) {
            return None;
        }
        let end = run_end(bytes, at, |byte| byte.is_ascii_hexdigit());
        (end - at >= 64).then_some((at, end, REDACTED))
    })
}

/// A character of the name of a file or of a host: a letter, a digit, `_`, `-` or `.`.
fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
}

/// The source files a stack frame names: a place in one of them is kept by [`mask_amounts`].
const SOURCE_EXTENSIONS: [&[u8]; 5] = [b".js", b".mjs", b".ts", b".tsx", b".rs"];

/// The end of `:N` at `at`, where N is a whole number of at most `max_digits` digits and not the
/// head of an amount (`:98.5`, `:1,234` are amounts).
fn place_number_end(bytes: &[u8], at: usize, max_digits: usize) -> Option<usize> {
    if bytes.get(at) != Some(&b':') {
        return None;
    }
    let end = run_end(bytes, at + 1, |byte| byte.is_ascii_digit());
    let digits = end - (at + 1);
    let amount = matches!(bytes.get(end), Some(b'.' | b','))
        && bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
    ((1..=max_digits).contains(&digits) && !amount).then_some(end)
}

/// A name starts at `at`. When it is a source file (`index-4821abcd.js`, `core.rs`) the end of
/// the file's name with its `:line` and `:column`; when it is the local desk's own host
/// (`127.0.0.1`, `localhost`) the end of the host with its `:port`. Nothing for any other name.
fn kept_place_end(bytes: &[u8], at: usize) -> Option<usize> {
    let run = run_end(bytes, at, is_name_byte);
    // a dot that ends a sentence is not a part of the name
    let mut end = run;
    while end > at && bytes[end - 1] == b'.' {
        end -= 1;
    }
    let name = &bytes[at..end];
    let local = name == b"127.0.0.1" || name.eq_ignore_ascii_case(b"localhost");
    let source = SOURCE_EXTENSIONS
        .iter()
        .any(|ext| name.len() > ext.len() && name.ends_with(ext));
    if !local && !source {
        return None;
    }
    if local {
        return Some(place_number_end(bytes, end, 5).unwrap_or(end));
    }
    let Some(line) = place_number_end(bytes, end, 9) else {
        return Some(end);
    };
    Some(place_number_end(bytes, line, 9).unwrap_or(line))
}

/// The end of a version at `start`: exactly three whole numbers through dots (`1.2.2`), with no
/// fourth number and no comma group after them. `1.234.567` is thousands written with dots, an
/// amount, and is not one.
fn version_end(bytes: &[u8], start: usize) -> Option<usize> {
    let digit = |byte: u8| byte.is_ascii_digit();
    let first = run_end(bytes, start, digit);
    if bytes.get(first) != Some(&b'.') {
        return None;
    }
    let second = run_end(bytes, first + 1, digit);
    if second == first + 1 || bytes.get(second) != Some(&b'.') {
        return None;
    }
    let third = run_end(bytes, second + 1, digit);
    if third == second + 1 {
        return None;
    }
    let more = matches!(bytes.get(third), Some(b'.' | b','))
        && bytes.get(third + 1).is_some_and(u8::is_ascii_digit);
    let thousands = second - (first + 1) == 3 && third - (second + 1) == 3;
    (!more && !thousands).then_some(third)
}

/// The numbers of an error's text that read as an amount become `#`: a number after `$`, a number
/// with a decimal part (a price, a size, a balance), and a whole number of four or more digits
/// (a balance in whole dollars, an order id, a raw amount). Short whole numbers stay (an HTTP
/// status, a count), and so does a number that is part of a word (`SOAK0`, `x64`) unless a `$`
/// stands before it. An exchange or an engine may
/// quote a balance, a position or an order in a refusal ("need $512.40, have $498.17"): the
/// diagnostics carry the words and never those numbers. The page's `maskAmounts` is the same
/// rule; both are held to `testdata/amount_vectors.json`.
///
/// Three things a trace needs are not amounts and stay as they are: the place in a source file
/// (the name of a `.js`, `.mjs`, `.ts`, `.tsx` or `.rs` file, digits of its name included, and
/// the `:line:column` right after it: `index-4821abcd.js:41:12873`), the local desk's own host
/// with its port (`127.0.0.1:8787`, `localhost:5173`), and a version of exactly three numbers
/// through dots (`1.2.2`). The same number anywhere else is masked as before.
pub fn mask_amounts(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut from, mut at) = (0, 0);
    while at < bytes.len() {
        let name_starts = is_name_byte(bytes[at]) && (at == 0 || !is_name_byte(bytes[at - 1]));
        if name_starts {
            if let Some(end) = kept_place_end(bytes, at) {
                at = end;
                continue;
            }
        }
        let dollar = bytes[at] == b'$' && bytes.get(at + 1).is_some_and(u8::is_ascii_digit);
        let start = if dollar { at + 1 } else { at };
        if !bytes[start].is_ascii_digit() {
            at += 1;
            continue;
        }
        if !dollar && (at == 0 || bytes[at - 1] != b'.') {
            if let Some(end) = version_end(bytes, start) {
                at = end;
                continue;
            }
        }
        // digits, groups after commas, then a decimal part
        let (mut end, mut whole) = (start, 0);
        loop {
            let group = run_end(bytes, end, |byte| byte.is_ascii_digit());
            whole += group - end;
            end = group;
            if bytes.get(end) == Some(&b',') && bytes.get(end + 1).is_some_and(u8::is_ascii_digit) {
                end += 1;
            } else {
                break;
            }
        }
        let decimal =
            bytes.get(end) == Some(&b'.') && bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
        if decimal {
            end = run_end(bytes, end + 1, |byte| byte.is_ascii_digit());
        }
        let in_word = at > 0 && (bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_');
        if dollar || (!in_word && (decimal || whole >= 4)) {
            out.push_str(&text[from..start]);
            out.push('#');
            from = end;
        }
        at = end;
    }
    out.push_str(&text[from..]);
    out
}

/// The text of an error as a report may carry it: no secret, no address ([`sanitize`]) and no
/// amount ([`mask_amounts`]).
pub fn sanitize_error(text: &str) -> String {
    mask_amounts(&sanitize(text))
}

/// Which markets the automation API lists: perps (validator and HIP-3) unless asked otherwise, so
/// a script written before spot existed sees what it always saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketsKind {
    #[default]
    Perp,
    Spot,
    All,
}

/// Client-order-id leg tag of 1-click orders (engine id 0 = manual).
const ONE_CLICK_LEG: u8 = 5;

/// What the active account is, as told by Hyperliquid (`userRole`). A sub-account is traded by
/// its master's agent wallet with the sub-account as the vault address - which is why live
/// orders wait until this is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountRole {
    Unknown,
    /// A master account (or a fresh address the exchange does not know yet).
    Master,
    SubAccount {
        master: Address,
    },
    /// A vault or an agent address: signing for it as a master would put the orders on another
    /// account than the one the desk watches, so live orders are refused with this reason.
    Unsupported(&'static str),
}

const VAULT_ROLE: &str =
    "this address is a vault: KERF trades your own account or one of its sub-accounts, not vaults";
const AGENT_ROLE: &str =
    "this is an API (agent) wallet, not an account: enter the account that approved it";

/// Reasons not to switch account, network or mode right now.
pub fn switch_blockers(
    chases: usize,
    pairs: usize,
    ladders: usize,
    guarded: usize,
    stops: usize,
) -> Vec<String> {
    let plural =
        |n: usize, one: &str, many: &str| format!("{n} {}", if n == 1 { one } else { many });
    let mut out = Vec::new();
    if chases > 0 {
        out.push(plural(chases, "Smart Maker task", "Smart Maker tasks"));
    }
    if pairs > 0 {
        out.push(plural(pairs, "pair", "pairs"));
    }
    if ladders > 0 {
        out.push(plural(ladders, "ladder", "ladders"));
    }
    if guarded > 0 {
        out.push(plural(
            guarded,
            "market watched by the HIP-3 Guard",
            "markets watched by the HIP-3 Guard",
        ));
    }
    if stops > 0 {
        out.push(plural(
            stops,
            "exchange stop being managed",
            "exchange stops being managed",
        ));
    }
    out
}

pub struct ExecDone {
    owner: Owner,
    req_id: u64,
    result: ExecResult,
    timing: Timing,
    kind: &'static str,
    coin: String,
    detail: String,
}

/// The size an order that takes was sent with, when the exchange filled less of it: the rest is
/// cancelled at once (Hyperliquid fills what the free margin allows, not only what the book has).
fn short_fill(done: &ExecDone) -> Option<String> {
    let ExecResult::Filled { total_sz, .. } = &done.result else {
        return None;
    };
    if done.kind != "ioc" {
        return None;
    }
    let asked = Decimal::from_str(done.detail.split(' ').nth(1)?).ok()?;
    (asked > *total_sz).then(|| px::wire(asked))
}

/// An essential action of an owner with no retry logic of its own (a click, a guard protection, a
/// re-sync cleanup) that the rate guard spaced out: it is sent again once the guard allows.
struct Deferred {
    due_ms: u64,
    owner: Owner,
    cmd: ExecCmd,
}

/// "Reduce only order would increase position": the exchange (or the paper simulator) sees no
/// position on the side the order would reduce.
/// Why the exchange refused an action for its builder code, when it did: the whole action
/// (`{"status":"err"}`) or every order of it.
fn builder_refusal_of(
    answer: &hl_core::Result<(
        hl_core::client::ExchangeResponse,
        hl_core::client::ExecTiming,
    )>,
) -> Option<String> {
    use hl_core::builder::is_builder_refusal;
    match answer {
        Err(hl_core::Error::Exchange(message)) if is_builder_refusal(message) => {
            Some(message.clone())
        }
        Ok((response, _)) if !response.statuses.is_empty() => {
            let mut first = None;
            for status in &response.statuses {
                match status {
                    OrderStatus::Error(message) if is_builder_refusal(message) => {
                        first.get_or_insert_with(|| message.clone());
                    }
                    _ => return None,
                }
            }
            first
        }
        _ => None,
    }
}

/// The exchange does not know the key that signed: the agent wallet expired, was replaced by
/// another approval of the same name, or was never approved for this account ("User or API Wallet
/// 0x... does not exist."). No retry can succeed until the person approves an agent again.
pub(crate) fn is_agent_gone(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("api wallet") && m.contains("does not exist")
}

/// What every order is answered with while the agent is not valid: nothing reaches the exchange.
pub(crate) const AGENT_GONE: &str = "AGENT_INVALID: Hyperliquid does not know this agent wallet (expired or replaced) - nothing is sent until it is approved again in Setup -> Account";

/// The clock of this machine may differ from the exchange's by this much before the desk says so.
const CLOCK_SKEW_WARN_MS: i64 = 2_000;

/// See `Core::listed_but_closed`: the same over the two lists, for a caller that holds another part of the core.
fn listed_but_closed(
    closed: &HashMap<u64, u64>,
    went_on: &HashSet<u64>,
    oid: u64,
    asked_ms: u64,
) -> bool {
    let Some(at) = closed.get(&oid) else {
        return false;
    };
    let lag = if went_on.contains(&oid) {
        0
    } else {
        READ_LAGS_MS
    };
    at.saturating_add(lag) >= asked_ms
}

fn is_reduce_only_refusal(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("reduce only order would increase position")
}

fn default_max_chase() -> f64 {
    50.0
}

/// Markets whose tape is kept for the queue model before the ones without a book are dropped.
const MAX_FLOW_METERS: usize = 48;

fn default_beta() -> f64 {
    1.0
}

fn default_slippage() -> f64 {
    10.0
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChaseParams {
    pub coin: String,
    pub is_buy: bool,
    /// Order size in USD notional (converted at the current mid)...
    pub usd: Option<f64>,
    /// ...or directly in contracts / shares.
    pub size: Option<f64>,
    #[serde(default)]
    pub offset_ticks: i32,
    #[serde(default = "default_max_chase")]
    pub max_chase_bps: f64,
    pub slice_usd: Option<f64>,
    #[serde(default)]
    pub reduce_only: bool,
    pub min_requote_ms: Option<u64>,
    /// Anti-toxic flow shield (default on).
    pub shield_enabled: Option<bool>,
    /// Attach an exchange-side stop-loss (and take-profit) to what this task fills.
    pub exchange_stop: Option<BracketConfig>,
    /// Stealth Randomization of the iceberg slices (+-15 % size, 100-400 ms pauses).
    #[serde(default)]
    pub stealth: bool,
    /// Split the order across the valid deployers of the same contract.
    #[serde(default)]
    pub split: bool,
    /// Strict Zero-Overfill: re-price only by cancel + final status + new order unless no fill
    /// could over-fill (see `ChaseConfig::zero_overfill`).
    #[serde(default)]
    pub zero_overfill: bool,
    /// Toxicity Guard of the task (`None`: the guard's defaults, off).
    #[serde(default)]
    pub toxicity: Option<hl_engines::maker_chase::ToxicityConfig>,
    /// How hard the order pushes for its fill: passive (never takes; what `None` means, and what
    /// the Smart Maker of 1.2 did), normal, urgent or now (`hl_engines::urgency`).
    #[serde(default)]
    pub urgency: Option<hl_engines::urgency::Urgency>,
    /// Normal waits at the best price and steps in front only while its chance is low, instead of
    /// resting a tick inside the spread (`UrgencyPlan::joining`). Off by default; no other
    /// urgency reads it.
    #[serde(default)]
    pub join_best: bool,
    /// The task of a bot (the extension API sets it, a request cannot): KERF's fee rides on it.
    #[serde(skip)]
    pub from_bot: bool,
    /// Nothing rests or takes beyond it (a bot's `limit_px`).
    #[serde(skip)]
    pub limit_px: Option<Decimal>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairParams {
    pub leg_a: String,
    pub leg_b: String,
    pub long_spread: bool,
    pub usd_per_leg: f64,
    #[serde(default = "default_beta")]
    pub beta: f64,
    pub tp_pct: Option<f64>,
    pub sl_pct: Option<f64>,
    #[serde(default = "default_slippage")]
    pub hedge_slippage_bps: f64,
    #[serde(default)]
    pub offset_ticks: i32,
    #[serde(default = "default_max_chase")]
    pub max_chase_bps: f64,
    pub slice_usd: Option<f64>,
    pub close_mode: Option<CloseMode>,
    pub shield_enabled: Option<bool>,
    /// Funding-Flip Auto-Exit (`None` = off).
    #[serde(default)]
    pub funding_guard: Option<FundingGuardConfig>,
    /// `spread` (two perps) or `carry` (spot leg A against its linked perp, leg B).
    #[serde(default)]
    pub kind: PairKind,
    /// `passive` (leg A chased post-only, leg B hedged on its fills) or `synchronized` (both
    /// legs at once as IOCs).
    #[serde(default)]
    pub entry: PairEntry,
    /// `beta` (leg B = `beta` x leg A) or `dollar_neutral` (equal notionals, `beta` ignored).
    #[serde(default)]
    pub hedge: PairHedge,
}

impl PairParams {
    /// Which way the spread faces and the beta its engine works with: a carry buys the spot and shorts the same base
    /// quantity of the perp, a dollar-neutral pair has two equal legs, whatever beta the request names.
    pub fn works_with(&self) -> (bool, f64) {
        match (self.kind, self.hedge) {
            (PairKind::Carry, _) => (true, 1.0),
            (_, PairHedge::DollarNeutral) => (self.long_spread, 1.0),
            _ => (self.long_spread, self.beta),
        }
    }

    /// What the two legs come to, before the lot rounding.
    pub fn both_legs_usd(&self) -> f64 {
        self.usd_per_leg * (1.0 + self.works_with().1.max(0.0))
    }
}

fn default_ladder_orders() -> u32 {
    6
}

fn default_skew() -> f64 {
    3.0
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct LadderParams {
    pub coin: String,
    pub is_buy: bool,
    #[serde(default)]
    pub total_usd: f64,
    #[serde(default = "default_ladder_orders")]
    pub orders: u32,
    #[serde(default)]
    pub start_bps: f64,
    #[serde(default)]
    pub end_bps: f64,
    pub start_px: Option<f64>,
    pub end_px: Option<f64>,
    pub profile: Profile,
    #[serde(default = "default_skew")]
    pub skew: f64,
    pub tp_bps: Option<f64>,
    /// Attach an exchange-side stop-loss to what the ladder fills.
    pub exchange_stop: Option<BracketConfig>,
    /// `Max Risk ($)`: size the whole grid so the loss at the exchange stop, every level filled
    /// and fees included, stays within this many dollars (`total_usd` is then ignored).
    #[serde(default)]
    pub risk_usd: Option<f64>,
    /// With `risk_usd`: the grid is never larger than this, whatever the risk allows at the prices of
    /// the moment. The page sends the total its button shows.
    #[serde(default)]
    pub max_total_usd: Option<f64>,
    /// plain limit orders instead of post-only
    #[serde(default)]
    pub limit: bool,
}

/// The pair shown in the spread chart of the Pairs tab (the one being built in the form).
#[derive(Debug, Clone, Deserialize)]
pub struct PairWatchParams {
    pub leg_a: String,
    pub leg_b: String,
    pub long_spread: bool,
    #[serde(default = "default_beta")]
    pub beta: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RiskParams {
    pub coin: String,
    #[serde(default = "default_true")]
    pub is_buy: bool,
    pub risk_usd: f64,
    pub stop_pct: f64,
    /// Leverage for the margin estimate (default: 10x, or the market maximum if lower).
    pub leverage: Option<f64>,
    /// Entry as a maker (Smart Maker, ladder) or as a taker.
    #[serde(default = "default_true")]
    pub maker: bool,
    /// Pair mode: leg B and the hedge ratio.
    pub leg_b: Option<String>,
    pub beta: Option<f64>,
}

#[derive(Debug)]
pub enum ApiRequest {
    /// An `info` request of a bot (`core_bots.rs`).
    BotInfo {
        grant: crate::bots::BotGrant,
        body: Value,
    },
    /// An `exchange` action of a bot, in Hyperliquid's own shape (`core_bots.rs`); answered when the
    /// exchange has answered.
    BotAction {
        grant: crate::bots::BotGrant,
        action: Value,
        cap_usd: f64,
        /// the nonce and the hash of the signed request (none: it carried no nonce)
        request: Option<String>,
    },
    /// A person lets a bot go on after its daily loss or somebody else's trade on its market.
    BotResume {
        bot: u32,
    },
    /// A bot's markets as a person named them, in the exchange's spelling (`crate::bots::exact_coins`).
    BotCoins {
        coins: Vec<String>,
    },
    /// Is this name, as it is written, a market the desk has read of the exchange?
    BotListed {
        coin: String,
    },
    Select {
        coin: String,
    },
    /// X-Ray of the selected market: the tape of large orders, liquidation zones, accounts.
    XrayView,
    XrayConfig(hl_engines::xray::XrayConfig),
    XrayWatch(XrayWatchParams),
    /// The dossier of an account clicked in X-Ray: its positions on every dex, its fills.
    XrayDossier(DossierParams),
    /// One alert on a watched account's next print.
    XrayAlertNext(AlertNextParams),
    /// Top traders: the leaderboard's best by profit, their positions and changes (opt-in).
    TopTradersView,
    TopTradersConfig(TopTradersParams),
    /// The fills of a market over the last days: the exchange's list for the bound account merged
    /// with this session's (answered at once; see `core_fill_history.rs`).
    FillsHistory {
        coin: String,
    },
    /// Tilt Guard: its settings, the day's figures, a running lock.
    TiltView,
    TiltConfig(hl_engines::tilt::TiltConfig),
    /// The no-code rules: the book, its states and the log of fires.
    RulesView,
    RulesSave(Box<hl_engines::rules::Rule>),
    RulesRemove {
        id: String,
    },
    RulesEnable {
        id: String,
        enabled: bool,
    },
    /// PAUSE ALL RULES, or resume them.
    RulesPause {
        paused: bool,
    },
    /// Crash Mode: the state of the mode, and the person's choice when one is given.
    CrashMode(Option<crash_desk::CrashOverride>),
    /// A headline for News-to-Trade (`test`: from the desk's own page).
    NewsAdd {
        params: NewsParams,
        test: bool,
    },
    /// MCP: one market's book, flow signals and context.
    McpMarket {
        coin: String,
        levels: usize,
    },
    /// MCP: the large orders, accounts and liquidation zones X-Ray has for a market.
    McpWhales {
        coin: Option<String>,
        limit: usize,
        min_usd: f64,
    },
    /// MCP: the portfolio's risk.
    McpRisk,
    /// MCP: add a proposal to the queue, or read the status of one's own (never confirm one).
    McpProposal(proposals_desk::McpProposalOp),
    /// A KERF Script strategy started in Propose mode: ask the queue for an order, read what became
    /// of its own proposals, take one back. Never confirms or rejects one.
    ScriptProposal(proposals_desk::ScriptProposalOp),
    /// The desk page's side of the proposal queue: confirm, reject, read, the limits. Only the
    /// routes behind the browser session send it.
    Proposal(proposals_desk::ProposalOp),
    /// The desk page's side of the theme file (`core_theme.rs`): read it, look at it again after
    /// the page wrote it. Only the routes behind the browser session send it.
    Theme(theme_desk::ThemeOp),
    /// Keep the computer awake while this desk runs (and the screen on).
    KeepAwake {
        on: bool,
        display: bool,
    },
    ChaseStart(ChaseParams),
    ChaseCancel {
        id: u32,
    },
    /// Take what is left of a working Smart Maker order now (an IOC through the spread). The
    /// task stays the same task, so its exchange stop and take-profit go on.
    ChaseTake {
        id: u32,
    },
    LadderStart(LadderParams),
    /// The grid a ladder would place right now, without placing it.
    LadderPreview(LadderParams),
    /// PULL LADDER: cancel the resting entries (take-profits keep working).
    LadderPull {
        id: u32,
    },
    /// Cancel the entries and the take-profits.
    LadderCancel {
        id: u32,
    },
    /// The grid's bounds dragged on the chart: the rest re-placed between the new ones.
    LadderMove(LadderMoveParams),
    IcebergStart(IcebergParams),
    IcebergCancel {
        id: u32,
    },
    /// Positions table / hotkey: close the position and open the opposite of what closed.
    Reverse(ReverseParams),
    /// Close part of a position passively, at market once the price runs against it.
    ChaseClose(ChaseCloseParams),
    /// CHASE EXIT: close part or all of a position passively, reduce-only, never at market.
    ChaseExit(ChaseExitParams),
    /// An IOC through the touch, within a slippage cap (the Buy Market / Sell Market hotkeys).
    MarketOrder(MarketOrderParams),
    /// A limit order at a price of the person's own (the ticket's Limit).
    LimitOrder(LimitOrderParams),
    /// Cancel the newest resting order (on one market, or on any).
    CancelLast {
        coin: Option<String>,
    },
    /// The order form's preview: size, margin, loss at the stop, reward-to-risk.
    OrderPlan(OrderPlanParams),
    /// Positions table: Close Losers, Close Winners, Trim.
    PositionsBulk(BulkParams),
    /// 2 to 6 orders at once, a total split by weight.
    Basket(BasketParams),
    /// The markets an order is about to name: the desk listens to them from now on, and answers which of them have
    /// no order book yet (`waiting`).
    Listen {
        coins: Vec<String>,
    },
    /// A conditional entry: one capped order when the price crosses a level.
    EntryStart(EntryParams),
    /// The size, the capped price and the trigger price an entry would have, without arming it.
    EntryPreview(EntryParams),
    EntryCancel {
        id: u32,
    },
    /// A waiting entry's line dragged on the chart to a new level.
    EntryMove {
        id: u32,
        level: f64,
    },
    RadarView(RadarFilter),
    PairWatch(Option<PairWatchParams>),
    /// Both legs' mids and funding rates, for the pair form and its statistics.
    PairQuote {
        leg_a: String,
        leg_b: String,
    },
    /// Where the market data recording is and what it holds.
    RecordInfo,
    /// The size of the market data ring, taken up at once (see `recorder`).
    RecordSize {
        bytes: u64,
    },
    /// The L2 recording of one market: its state, start and stop (see `core_l2`).
    L2(crate::l2rec::L2Op),
    /// Every saved account of this network read from the exchange (see `core_accounts`).
    AccountsOverview,
    /// The sub-accounts a master owns.
    SubAccounts {
        master: Address,
    },
    /// What Hyperliquid says of an address before it is saved: its role and its balance.
    AccountPreview {
        address: Address,
    },
    /// The mainnet lock (`allow_mainnet_live`) was changed from the desk and is on file: the
    /// running core takes the new value (it started from the config as it was). `changed`: the
    /// file said otherwise before, so the log keeps a line of it.
    MainnetLatch {
        open: bool,
        changed: bool,
    },
    /// A price alert at a level (a line on the chart).
    AlertAdd(AlertParams),
    AlertRemove {
        id: u32,
    },
    /// The positions table's stress test: every mark moved by each shock (percent).
    Stress {
        shocks_pct: Option<Vec<f64>>,
    },
    /// The statistics of two legs' candles, kept for the pair cards' z-score.
    PairStatsKeep {
        leg_a: String,
        leg_b: String,
        kept: Box<KeptStats>,
    },
    Risk(RiskParams),
    /// Stop every engine from quoting and cancel every resting order (positions and their
    /// exchange stops stay).
    CancelAll,
    /// CANCEL ALL, then close every position with reduce-only IOC orders. `sell_spot`: whether
    /// the spot leg of a carry is sold too - a Cash & Carry pair's, and the spot that hedges a perp
    /// short outside a pair - or only the perps are closed. `None`: the person's saved choice
    /// (`Unwind spot carry legs`, `core_flatten.rs`).
    FlattenAll {
        sell_spot: Option<bool>,
    },
    /// What the FLATTEN ALL in progress (or the last one) has found and sent so far: the answer
    /// of the press waits for it (`core_v122.rs`).
    FlattenProgress,
    /// `GET` / `POST /api/flatten/config`: FLATTEN ALL's slippage cap and mode (`core_flatten.rs`).
    FlattenConfig(Option<flatten_desk::FlattenConfig>),
    /// FORCE FLATTEN (10% CAP): closes what FLATTEN ALL left, at the widest cap.
    FlattenForce,
    /// What a Cash & Carry of `usd` per leg would need and cost right now.
    CarryPreview {
        spot: String,
        perp: String,
        usd: f64,
    },
    /// Unlock / lock 1-click trading in the order book.
    OneClickArm {
        on: bool,
    },
    /// Turn the dead man's switch on or off for this session (off at every start).
    DmsEnable {
        on: bool,
    },
    /// 1-click: a post-only order at a clicked price level. `reduce_only`: it only closes, no more
    /// than the position.
    OneClickOrder {
        coin: String,
        is_buy: bool,
        px: f64,
        usd: f64,
        reduce_only: bool,
    },
    /// 1-click: cancel our resting orders at a price level (right click).
    OneClickCancelLevel {
        coin: String,
        px: f64,
    },
    /// The saved accounts changed (Setup): refresh what the browser shows.
    SetAccounts(Vec<SavedAccount>),
    /// The network the next start without `--network` comes up on changed (or could not be saved).
    NetworkSaved(Option<Network>),
    /// Where this desk's Execution Journal is, for `/api/journal` to read it off the trading thread.
    JournalInfo,
    /// A line dragged on the candle chart: the exchange stop-loss / take-profit of the position, or
    /// one of the desk's 1-click limit orders (`oid`), to a new price.
    MoveOrder {
        coin: String,
        kind: tasks::MoveKind,
        px: f64,
        oid: Option<u64>,
    },
    /// Drop the market-data connection for `hold_ms`, then reconnect (exercises the stale-data
    /// guard and the re-synchronization, like a real outage).
    DrillReconnect {
        hold_ms: u64,
    },
    /// A request with the panic epoch it was admitted in (the automation API, a script, the
    /// copier): one that an older epoch decided opens nothing (see `core_panic.rs`).
    Stamped {
        epoch: u64,
        inner: Box<ApiRequest>,
    },
    /// A sanitized diagnostics block for a bug report (no keys, addresses or balances).
    Diagnostics,
    PairStart(PairParams),
    PairClose {
        id: u32,
        mode: Option<CloseMode>,
    },
    /// Live book impact of an order of `usd` on `coin`.
    Impact {
        coin: String,
        is_buy: bool,
        usd: f64,
    },
    /// What an order of `usd` on `coin` would cost now, three ways (`core_cost.rs`). A read.
    EstimateCost {
        coin: String,
        is_buy: bool,
        usd: f64,
        method: Option<hl_core::cost::Method>,
        limit_px: Option<f64>,
        /// the urgency of the Smart Maker in the outlook (default: passive)
        urgency: Option<hl_engines::urgency::Urgency>,
        /// the duration of its Passive TWAP, in seconds (default: five minutes)
        twap_s: Option<f64>,
    },
    /// The page opened the ticket of `coin`: the mid now is kept for the order that follows
    /// (`core_decision.rs`). Changes nothing else.
    TicketOpened {
        coin: String,
    },
    /// Arm (`Some`) or clear (`None`) a user oracle-anchored stop.
    GuardOracleStop {
        coin: String,
        stop_px: Option<f64>,
    },
    GuardConfig(GuardConfig),
    /// Thresholds and switches sent by a client (`/api/guard/config`): the core puts them onto
    /// the user's own settings by what the guard has in force at that moment.
    GuardEdit(GuardConfig),
    GuardWatch {
        coin: String,
        on: bool,
    },
    GuardDrill {
        coin: String,
    },
    CancelOrder {
        coin: String,
        oid: u64,
    },
    Flatten {
        coin: String,
    },
    /// Positions table: close a share of a position, as a maker (Smart Maker, reduce-only) or
    /// at market (reduce-only IOC).
    ClosePosition {
        coin: String,
        fraction: f64,
        maker: bool,
    },
    /// Positions table: an exchange stop on a position held already (Set SL); again on the
    /// same position it moves the stop.
    PositionStop {
        coin: String,
        cfg: BracketConfig,
    },
    /// Positions table, Cover all: the stop of a position that closes only a part of it (a
    /// task's stop after the position grew, one adopted from an earlier session) covers all of
    /// it from now on and follows the account, as a stop set on the position does. With `cfg`
    /// the stop is moved as well, as by `PositionStop`.
    PositionStopCover {
        coin: String,
        cfg: Option<BracketConfig>,
    },
    Dismiss {
        id: u32,
    },
    /// A browser connected: resend the static payloads.
    Resync,
    /// How many engines are still working (and whether the dead man's switch is still armed).
    ActiveCount,
    /// One line of the list of running desks (one per account).
    DeskSummary,
    /// What the fills of one market have settled since this desk began: what they closed (`closed_usd`), the fees
    /// they paid (`fees_usd`), how many they were (`fills`); and the funding booked on it since `since_ms` of this
    /// machine's clock (`funding_usd`, negative paid). A running strategy counts its loss limit from the change of
    /// these (`script_runner.rs`), and decides on the position the market's newest fill left (`held`), when nothing
    /// of the desk's is on its way to change it (`held_settled`).
    MarketResult {
        coin: String,
        since_ms: u64,
    },
    /// The account's Volume-Tiered VIP tier and the builder fee it gives (`GET /api/fee-tier`).
    FeeTier,
    /// What the Execution Leak Audit needs of these markets: the exchange's taker rate, growth
    /// mode, spot or perp (`GET /api/analytics/tca`).
    TcaMarkets {
        coins: Vec<String>,
    },
    /// Binds the referral code KERF through the agent (`POST /api/referral/apply`, live only).
    ReferralApply {
        code: String,
    },
    /// Offer (`true`) or stop offering this account's fills to a copier.
    CopyLead {
        on: bool,
    },
    /// A copier's order on this (follower) desk's account.
    CopyOrder(CopyOrderParams),
    /// A copier's order that closes the leader's part of what the copy holds here.
    CopyFollow(FollowOrder),
    /// A strategy's IOC with the stop and target of its script (see `core_strategy_stop.rs`).
    StrategyEntry {
        order: CopyOrderParams,
        stop: BracketConfig,
    },
    /// What became of the stop of a strategy's entry.
    StrategyStop {
        id: u32,
    },
    /// What a copier's order would come to on this account, worked out and not sent.
    CopyPreview(CopyOrderParams),
    CopyFollowPreview(FollowOrder),
    /// This desk's last burst of fills as a copier would take it (the preview's example).
    CopyLastFill,
    /// What this account made or lost since the UTC day began (the group's loss limit).
    DayPnl,
    /// The journal's rows of today from before this session, read off the trading thread.
    DayPnlBackfilled {
        rows: Vec<(u64, u64, f64)>,
    },
    /// Today's fees and what resting saved against taking, for a day that begins at `start_h`
    /// o'clock UTC (`core_today`).
    CostToday {
        start_h: u8,
    },
    /// `GET /api/queue/fit`: the desk's own fit of the queue model, and its forecasts against
    /// what happened.
    QueueFit,
    /// `GET /api/priority`: how cancels are sent and what holds a non-trading action now.
    Priority,
    /// `POST /api/priority/allow`: non-trading actions may go for half a minute.
    PriorityAllow,
    /// Whether a non-trading action of this kind may be sent now (the approvals a browser wallet
    /// signed are forwarded by the API, not by the core): `Err` with the reason when not.
    NonTradingCheck {
        kind: String,
    },
    /// The journal's rows of the last two days, read off the trading thread.
    CostTodayBackfilled {
        rows: Vec<TodayRow>,
        start_h: u8,
    },
    /// The group's word for this desk's log and alerts (a breached limit, FLATTEN ALL ACCOUNTS).
    GroupNote {
        text: String,
        critical: bool,
    },
    /// A switch replaces this core: it says nothing more to the browser (`true`), or carries on
    /// when the new core could not be started (`false`).
    MuteUi(bool),
    /// Shutdown: pull every resting entry order (positions are left untouched).
    StopAll,
    RefreshOnboarding,
    /// `POST /api/onboarding/check`: the role and the approvals read from Hyperliquid now, and
    /// answered (the wizard's "Already approved? Check status"; `core_v121.rs`).
    OnboardingCheck,
    /// What stands between this desk and LIVE as it is known now (`mode`, `mode_reason`,
    /// `live_ready`, `live_blockers`), with Hyperliquid asked about the agent first when its
    /// approval is not known to be given (`core_v122.rs`): the answer of a switch, and the check
    /// before one goes LIVE.
    LiveReadiness,
    /// `POST /api/markets/refresh`: the markets of every dex discovered again now, past the
    /// ten-minute clocks (`core_v121.rs`).
    RefreshMarkets,
    /// The session's fills with their markouts, as CSV (Export Session CSV).
    SessionCsv,
    /// Extension API: the radar snapshot (all four categories) plus the extension rule hits.
    ExtRadar(RadarFilter),
    /// Extension API: positions, orders, scorecard, connection and rate-guard state.
    ExtState,
    /// Extension API: a task or command from a local program. Its notional is checked against
    /// `cap_usd` first; then it runs exactly like the same request from the desk. `source` (a
    /// script's own tag, e.g. "tv-strategy") is shown in the execution log.
    Ext {
        label: String,
        cap_usd: f64,
        inner: Box<ApiRequest>,
        source: Option<String>,
    },
    /// Extension API: an intent (`POST /intents`). The path of `Ext`, with the intent's names
    /// kept: the same `client_id` and body is the task it started, never a second one.
    ExtIntent {
        tag: IntentTag,
        label: String,
        cap_usd: f64,
        inner: Box<ApiRequest>,
        source: Option<String>,
    },
    /// Extension API: every intent (`intents_only`) or every task the API started.
    ExtTasks {
        intents_only: bool,
    },
    /// Extension API: one task of the API, by intent id, `client_id` or task number.
    ExtTask {
        target: ExtRef,
    },
    /// Extension API: cancel one task of the API.
    ExtCancel {
        target: ExtRef,
    },
    /// PAUSE BOTS (`true`) / RESUME BOTS: the API's tasks stop quoting and pull their resting
    /// orders, and no new intent starts.
    ExtPause {
        paused: bool,
    },
    /// RESUME BOTS asked for with a token (`POST /api/ext/v1/resume`). It lifts a hold somebody asked for; what
    /// CANCEL ALL or FLATTEN ALL holds is a person's to let go, with RESUME BOTS on the desk's page.
    ExtResumeByToken,
    /// Extension API: the position on a market and its mid, to size an exit from a size or an
    /// amount in USD.
    ExtPosition {
        coin: String,
    },
    /// The extension modules were (re)loaded.
    SetExtensions(Arc<ExtensionSet>),
    /// Extension API: follow these markets' books for a minute (a script cannot "select" a
    /// market first like the desk does); answers whether their data is fresh already.
    Warm {
        coins: Vec<String>,
    },
    /// The candle chart (Market Pulse -> CANDLES) of one desk connection (a browser tab, `0` when
    /// it did not say which): follow this market and interval, or stop.
    CandleWatch {
        session: u64,
        watch: Option<(String, Interval)>,
    },
    /// A desk connection closed: its chart is let go.
    CandleSessionEnd(u64),
    /// Candles of a market (automation API): from the chart or a short-lived cache, else one
    /// `candleSnapshot` request - answered when the data is there.
    Candles {
        coin: String,
        interval: Interval,
        limit: usize,
    },
    /// The history a script runs over: up to 5,000 bars and the funding of a perp, with the fee
    /// rates a backtest charges (`core_script.rs`) - answered when the data is there.
    ScriptData {
        coin: String,
        interval: Interval,
        count: usize,
    },
    /// Leverage and margin mode of a market (`updateLeverage`; simulated in paper mode).
    SetLeverage {
        coin: String,
        leverage: u32,
        cross: bool,
    },
    /// Positions table -> BE: move (or set) the exchange stop to breakeven after fees.
    BreakevenStop {
        coin: String,
    },
    /// The same breakeven stop worked out and not placed: its price, its fees and its tier.
    BreakevenPreview {
        coin: String,
    },
    /// EXECUTION LOG: the newest `limit` rows the desk keeps (the state carries only 120).
    ExecLog {
        limit: usize,
    },
    /// READY TO EXECUTE -> Run $1,000 Paper Demo (paper mode only).
    PaperDemo {
        coin: Option<String>,
    },
    /// Extension API: the market list with its trading metadata, from the local cache.
    ExtMarkets {
        coin: Option<String>,
        class: RadarClass,
        kind: MarketsKind,
    },
    /// Extension API: the session's Execution Scorecard.
    ExtScorecard,
    TwapStart(TwapParams),
    /// The slicing a TWAP would use and what it is expected to save, without starting it.
    TwapPreview(TwapParams),
    TwapCancel {
        id: u32,
    },
    /// The venue advisor: `coin` against the other deployers of the same contract, for one order.
    Venues {
        coin: String,
        is_buy: bool,
        usd: f64,
        taker: bool,
    },
    /// Positions table -> Protect: Auto-BE or a step trailing stop (`None` removes it).
    Protect {
        coin: String,
        cfg: Option<ProtectConfig>,
    },
    /// The `%` size buttons: the size a share of the free margin opens (per leg, for a pair).
    SizePct {
        coin: String,
        pct: f64,
        leg_b: Option<String>,
        beta: Option<f64>,
    },
    /// Pull KERF's working orders on one market (exchange stops stay).
    CancelMarket {
        coin: String,
    },
}

/// A request answered later (an exchange round trip or a REST fetch): the reply travels with it.
type Reply = oneshot::Sender<Result<Value, String>>;
type CandleKey = (String, Interval);
/// API requests waiting for one candle fetch, each with the number of candles it asked for.
type CandleWaiters = HashMap<CandleKey, Vec<(usize, Reply)>>;

/// Open orders and recent fills as the exchange reports them, with what our engines believed was
/// resting when the snapshot was requested.
pub struct ResyncSnapshot {
    reason: &'static str,
    requested_ms: u64,
    expected: Vec<(Owner, Cloid)>,
    /// `None` when the request failed
    orders: Option<Vec<OrderView>>,
    /// every fill from the request's start on (see `FillPages`); `None` when any page failed
    fills: Option<Vec<UserFill>>,
    /// the dexes whose open orders were asked for; `None`: every dex of the account
    dexs: Option<HashSet<String>>,
}

/// The pages of one re-sync's `userFillsByTime`. A full page (`FILLS_PAGE` fills, the most one
/// answer holds) is followed by the next one, asked from that page's newest fill: the start is
/// inclusive, so the fills of that millisecond come again and are dropped by trade id. A short
/// page ends it, complete; a failed page, a full page that cannot move on (all of it in one
/// millisecond) or one page too many leave it incomplete.
#[derive(Debug)]
struct FillPages {
    /// `startTime` of the page to ask for next; `None` once done
    next: Option<u64>,
    fills: Vec<UserFill>,
    pages: usize,
    complete: bool,
}

impl FillPages {
    fn new(start_ms: u64) -> Self {
        FillPages {
            next: Some(start_ms),
            fills: Vec::new(),
            pages: 0,
            complete: false,
        }
    }

    fn next_start(&self) -> Option<u64> {
        self.next
    }

    /// The answer to the page asked for last.
    fn take(&mut self, page: Vec<UserFill>) {
        let Some(start) = self.next.take() else {
            return;
        };
        self.pages += 1;
        let full = page.len() >= FILLS_PAGE;
        let newest = page.iter().map(|f| f.time).max();
        self.fills.extend(page);
        if !full {
            self.complete = true;
        } else if let Some(newest) = newest.filter(|t| *t > start && self.pages < FILLS_PAGES_MAX) {
            self.next = Some(newest);
        }
    }

    /// The page asked for last could not be read.
    fn fail(&mut self) {
        self.next = None;
    }

    /// Every fill read, if the answer is complete.
    fn finish(self) -> Option<Vec<UserFill>> {
        self.complete.then_some(self.fills)
    }
}

/// The trade ids of this session's fills from `floor_ms` on, however many: a re-sync reads its
/// overlap again and tells those fills from new ones by these, not by `seen_tids`, which keeps
/// only the most recent ones by count.
#[derive(Debug, Default)]
struct FillWindow {
    /// trade id -> the fill's time
    tids: HashMap<u64, u64>,
    /// every fill routed with a time at or after this is in `tids`
    floor_ms: u64,
}

impl FillWindow {
    fn contains(&self, tid: u64) -> bool {
        self.tids.contains_key(&tid)
    }

    fn insert(&mut self, tid: u64, time_ms: u64) {
        if time_ms < self.floor_ms {
            return;
        }
        self.tids.insert(tid, time_ms);
        if self.tids.len() > FILL_WINDOW_MAX {
            // Bounded all the same (re-syncs that never complete): the oldest quarter goes, which
            // shortens the overlap the next request can ask for (see `fills_request_start`).
            let mut times: Vec<u64> = self.tids.values().copied().collect();
            let quarter = times.len() / 4;
            let cut = *times.select_nth_unstable(quarter).1;
            self.raise_floor(cut.saturating_add(1));
        }
    }

    fn raise_floor(&mut self, floor_ms: u64) {
        if floor_ms > self.floor_ms {
            self.floor_ms = floor_ms;
            self.tids.retain(|_, time| *time >= floor_ms);
        }
    }
}

/// What `userRateLimit` answered; nothing of it when it could not be read.
pub struct AddressBudget {
    requested_ms: u64,
    used: Option<u64>,
    cap: Option<u64>,
    cum_vlm: Option<f64>,
}

pub struct AccountUpdate {
    /// request order of this snapshot (monotonic, unlike the wall clock): answers can overtake
    /// each other, and an older one never replaces what a newer one read
    seq: u64,
    /// when this snapshot was requested (a snapshot older than a fill proves nothing about it)
    requested_ms: u64,
    positions: Vec<PositionView>,
    /// dexes whose `clearinghouseState` was read: positions elsewhere are unknown, not flat
    read_dexs: Vec<String>,
    /// every dex asked for was read
    complete: bool,
    /// every dex of the account was asked for (a snapshot of the hot dexes adds what was last read
    /// of the others to its balance, and says nothing new of them)
    full: bool,
    /// the address budget was asked for with this snapshot (once a minute)
    rate_asked: bool,
    /// the states read, for the next snapshot that leaves their dex out
    states: Vec<(String, Value)>,
    account_value: Option<f64>,
    withdrawable: Option<f64>,
    rate_used: Option<u64>,
    rate_cap: Option<u64>,
    /// `userRateLimit.cumVlm`: the volume the cap was earned with
    rate_cum_vlm: Option<f64>,
    /// collateral as the account's mode defines it (Manual / Unified / Portfolio Margin)
    balance: Option<AccountBalance>,
    /// Per dex read: the exchange's own time of the state it answered (`time`), when it gave one.
    state_ms: HashMap<String, u64>,
}

pub enum CoreMsg {
    Ws(WsMessage),
    /// REPLAY: the tape's market, played in place of the exchange's (`replay_tape.rs`)
    Tape(WsMessage),
    WsCoarse(WsMessage),
    WsRadar(WsMessage),
    Exec(ExecDone),
    PaperFill(Fill),
    /// A paper order's final status, queued behind the answer and the fills of the request that
    /// ended it (as the live order stream follows the fills).
    PaperFinal(PaperFinal),
    /// A reference quote of another venue, or what its feed reports (`--allow-reference-feeds`).
    Reference(hl_core::reference::RefEvent),
    /// A venue's perp for the Perp Pulse (opt-in, read-only).
    Pulse(hl_core::pulse::PulseEvent),
    /// A quote of a leading market a rule reads on another venue (opt-in, read-only).
    Leader(reference_desk::LeaderEvent),
    /// An X-Ray read came back (or failed).
    Xray {
        request: hl_engines::xray::XrayRequest,
        answer: Result<Value, hl_engines::xray::ReadError>,
    },
    /// The leaderboard file for Top traders was checked (or the check failed).
    TopBoard(Result<hl_core::leaderboard::Outcome, hl_core::leaderboard::FetchError>),
    /// The live fills of the top traders are waiting in their queue (`core_toplive.rs`): one
    /// message for any number of frames, handled with the market data, never before the desk's own.
    TopLive,
    /// A read of a top trader's positions came back (or failed).
    TopRead {
        address: Address,
        answer: Result<Value, hl_engines::xray::ReadError>,
    },
    /// A read of an account's dossier came back (or failed).
    Dossier {
        address: Address,
        part: DossierPart,
    },
    /// A read of an account's fills over the last days came back (see `core_fill_history.rs`).
    FillHistory {
        account: Address,
        read: HistoryRead,
    },
    Api(ApiRequest, oneshot::Sender<Result<Value, String>>),
    UniverseLoaded(Result<Universe, String>),
    /// One part of the start's discovery of the markets (`core_discovery.rs`).
    UniversePart(Box<DiscoveryPart>),
    /// Every request of the start's discovery has been answered or has failed.
    UniverseDone,
    Ctxs(Vec<(String, AssetCtx)>),
    /// What the deployer of a HIP-3 market says of it.
    Hip3About(String, hip3_desk::Hip3About),
    /// The loaded dexes' metadata, read again (periodic refresh).
    MetaRefreshed(Vec<hip3::Market>),
    /// The account's fee rates read again (`None`: the request failed).
    UserFees(Option<hip3::UserFeeRates>),
    /// The spot contexts (`spotMetaAndAssetCtxs`), read again (periodic refresh).
    SpotCtxs(Value),
    /// The last day of settled hourly funding of the perps linked to spot pairs: (perp, average
    /// hourly rate). Perps whose history could not be read are left out.
    FundingHistory(Vec<(String, f64)>),
    /// The same for the one perp a carry was planned on before its turn in the round came.
    FundingHistoryOf(String, Option<f64>),
    /// One page of the account's `userFunding`, or why it could not be read (live).
    FundingPage(Result<Vec<hl_core::funding::FundingPayment>, String>),
    /// `cumFunding` of the positions an account snapshot read (live).
    CumFunding(funding_desk::CumFundingRead),
    Account(AccountUpdate),
    /// The address budget, asked for beside an account snapshot: the positions do not wait for its answer.
    AddressBudget(AddressBudget),
    /// The markets discovered again on the person's request, or why not (`core_v121.rs`).
    MarketsRefreshed {
        result: Result<Universe, String>,
        reply: Reply,
    },
    /// The account's referral and volume, read again (`core_fee_tier`); `reply`: the page's
    /// `POST /api/referral/apply` waits for it.
    FeeTier {
        result: Result<(Option<String>, f64, f64), String>,
        reply: Option<Reply>,
    },
    /// The exchange refused the referral code, or it could not be sent.
    FeeTierRefused {
        reply: Reply,
        words: String,
    },
    /// A look at `kerf-theme.toml` came back (`core_theme.rs`).
    Theme(Box<crate::theme::Probe>),
    Onboarding {
        agent_approved: Option<bool>,
        approved_tenths: Option<u64>,
        role: Option<AccountRole>,
        mode: Option<AccountMode>,
    },
    /// The exchange's view of the account, fetched to re-synchronize (live).
    Resync(ResyncSnapshot),
    /// The same after a gap, of the dexes read so far: the others wait for room, and the whole answer comes after them.
    ResyncPart(ResyncSnapshot),
    /// The fills made since the journal's last one, read at the start (`core_journal_gap.rs`).
    MissedFills(Option<Vec<UserFill>>),
    /// What became of the bots' orders while KERF was closed (`core_bot_memory.rs`).
    BotPast(bot_memory_desk::BotPast),
    /// What the exchange holds of a bot that exits.
    BotExitRead(bot_memory_desk::BotExitRead),
    /// What the exchange says of an order whose answer was lost.
    OrderFate(order_fate_desk::OrderFate),
    /// The exchange's open orders, read to check a CANCEL ALL / FLATTEN ALL (see `core_panic.rs`).
    PanicSweep(PanicSnapshot),
    ApiPing(f64),
    /// A closing order went out again without its builder code (see `builder_refusal_of`).
    BuilderDropped {
        coin: String,
        reason: String,
    },
    /// The exchange refused KERF's code at a fee of 0: the order went again without it.
    ZeroCodeRefused {
        coin: String,
        reason: String,
    },
    /// The journal's samples of the queue model, read off the trading thread
    /// (`core_queue_fit.rs`).
    QueueHistory(Vec<(u64, hl_engines::queue_fit::Sample)>),
    /// A cancel went out again without the fast flag (`core_priority.rs`).
    FastCancelRefused {
        coin: String,
        reason: String,
        whole: bool,
    },
    /// An order that carried an `expiresAfter` was answered: refused for it, or not (`core_expiry.rs`).
    ExpiryAnswer {
        expired: bool,
        coin: String,
        message: String,
    },
    /// This machine's clock against the exchange's, in ms (positive: ours is ahead), with the
    /// round trip of the read it was taken from.
    ClockSkew {
        skew_ms: i64,
        rtt_ms: f64,
    },
    /// The reading of the exchange's clock failed: nothing waits for it any longer.
    ClockUnread,
    /// The exchange answered a `scheduleCancel`.
    DmsAck {
        until: Option<u64>,
        error: Option<String>,
        ack_ms: f64,
    },
    /// A `candleSnapshot` came back (or failed), for the chart and the API requests waiting on it.
    /// A script history download came back (or failed).
    ScriptHistory {
        key: script_data::ScriptKey,
        result: Result<script_data::ScriptFetch, String>,
    },
    CandlesFetched {
        coin: String,
        interval: Interval,
        result: Result<Vec<Candle>, String>,
    },
    /// The history of a shown chart, or its end, was read (`core_candles.rs`).
    ChartRead(candle_watches::ChartRead),
    /// The account's leverage on a market, as Hyperliquid reports it (`activeAssetData`, live).
    LeverageRead {
        coin: String,
        setting: LeverageSetting,
        requested_ms: u64,
    },
    /// The account's leverage on a market could not be read (`activeAssetData` failed, live).
    LeverageUnread {
        coin: String,
        error: String,
        /// the exchange answered HTTP 429 (the address is over its request weight)
        rate_limited: bool,
    },
    /// The exchange answered an `updateLeverage`.
    LeverageDone {
        coin: String,
        requested: LeverageSetting,
        result: Result<f64, String>,
        sign_us: Option<u64>,
        reply: Reply,
    },
    Shutdown,
}

/// Dead man's switch state.
#[derive(Debug, Default)]
struct DmsState {
    /// Off until the user turns it on (each session): when it fires, Hyperliquid cancels every
    /// open order of the account, exchange stops and other apps' orders included.
    enabled: bool,
    /// when the exchange will cancel everything unless renewed
    armed_until: Option<u64>,
    last_sent_ms: u64,
    inflight: bool,
    error: Option<String>,
    /// The exchange does not offer `scheduleCancel` to this account (it requires $1M of
    /// cumulative volume). Nothing more is sent this session; local cancel-on-exit stays on.
    unavailable: Option<String>,
    /// paper mode: nothing is sent, the state is mirrored locally
    simulated: bool,
    renewals: u64,
}

/// What a `scheduleCancel` answer means for the switch.
#[derive(Debug, Clone, PartialEq, Eq)]
enum DmsAckEffect {
    /// Armed for the first time, renewed, or disarmed; `announce` = worth a log line.
    Accepted { announce: bool },
    /// Refused because of the account's trading volume: not an error, just not available.
    VolumeGate,
    /// A real refusal (`repeated` = same message as last time).
    Refused { repeated: bool },
}

/// What Hyperliquid asks of an account before it accepts `scheduleCancel`, as the desk says it.
pub const DMS_REQUIREMENT: &str = "requires >= $1M cumulative volume on exchange";

/// Hyperliquid answers `scheduleCancel` from accounts below the volume threshold with
/// "Cannot set scheduled cancel time until enough volume traded. Required: $1000000. ...".
fn is_volume_gate(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("cannot set scheduled cancel")
        || m.contains("1000000")
        || (m.contains("volume") && m.contains("schedul"))
}

impl DmsState {
    /// What to send now: `Some(Some(t))` arms / renews the deadline to `t`, `Some(None)` disarms.
    fn due(&self, now: u64, working: bool) -> Option<Option<u64>> {
        if self.unavailable.is_some() || self.inflight {
            return None;
        }
        let since = now.saturating_sub(self.last_sent_ms);
        if working {
            let interval = match (&self.error, self.armed_until) {
                (None, _) => DMS_HEARTBEAT_MS,
                // A renewal failed while a deadline is armed: try again well before it passes.
                (Some(_), Some(_)) => DMS_RETRY_WHILE_ARMED_MS,
                (Some(_), None) => DMS_RETRY_AFTER_ERROR_MS,
            };
            (since >= interval).then_some(Some(now + DMS_WINDOW_MS))
        } else if self.armed_until.is_some() {
            // Disarm at once; after a refusal, retried like a renewal while the deadline is armed
            // (soon enough to beat it, not on every tick).
            (self.error.is_none() || since >= DMS_RETRY_WHILE_ARMED_MS).then_some(None)
        } else {
            None
        }
    }

    fn on_ack(&mut self, until: Option<u64>, error: Option<String>) -> DmsAckEffect {
        self.inflight = false;
        match error {
            None => {
                self.armed_until = until;
                self.error = None;
                self.renewals += 1;
                DmsAckEffect::Accepted {
                    announce: self.renewals <= 1 || until.is_none(),
                }
            }
            Some(message) if is_volume_gate(&message) => {
                self.armed_until = None;
                self.error = None;
                self.unavailable = Some(message);
                DmsAckEffect::VolumeGate
            }
            Some(message) => {
                let repeated = self.error.as_deref() == Some(message.as_str());
                self.error = Some(message);
                DmsAckEffect::Refused { repeated }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderView {
    pub oid: u64,
    pub coin: String,
    pub is_buy: bool,
    pub px: String,
    pub sz: String,
    pub orig_sz: String,
    pub owner: String,
    pub reduce_only: bool,
    pub t_ms: u64,
    /// trigger orders (exchange stops): the trigger price and "sl" / "tp"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_px: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tpsl: Option<String>,
    /// our client order id, when the order has one
    #[serde(skip)]
    pub cloid: Option<Cloid>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PositionView {
    pub coin: String,
    pub szi: String,
    pub entry_px: f64,
    pub mark_px: Option<f64>,
    pub notional: Option<f64>,
    pub upnl: Option<f64>,
    pub realized: Option<f64>,
    /// of `realized`, what came in since the position held now was opened (paper; none when flat)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub realized_open: Option<f64>,
    /// the exchange's margin of the position (live), or notional / leverage (paper)
    pub margin_used: Option<f64>,
    /// the exchange's liquidation price (live; none on paper)
    pub liquidation_px: Option<f64>,
    pub leverage: Option<u32>,
    pub cross: Option<bool>,
    /// the exchange's auto-deleveraging index, and the position's rank by it among the account's
    /// positions in profit (1 = deleveraged first); see `hl_engines::stress`
    pub adl_index: Option<f64>,
    pub adl_rank: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
struct ExecLogEntry {
    /// the row's own number, growing by one for the life of the desk: the page merges by it
    seq: u64,
    t_ms: u64,
    owner: String,
    kind: &'static str,
    coin: String,
    detail: String,
    result: String,
    ok: bool,
    paper: bool,
    #[serde(flatten)]
    timing: Timing,
    /// A fill row: its trade id (to attach the markouts), and the markouts once measured.
    #[serde(skip)]
    fill_id: Option<u64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    fill: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    m1_bps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m1_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m5_bps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m5_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m30_bps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m30_usd: Option<f64>,
    /// A fill row: what it cost against the mid its order was sent at (`hl_core::cost`), when
    /// that mid is known. Positive: worse than the mid.
    #[serde(skip_serializing_if = "Option::is_none")]
    slip_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    slip_bps: Option<f64>,
    /// its fees, the builder's share inside
    #[serde(skip_serializing_if = "Option::is_none")]
    fee_usd: Option<f64>,
    /// the estimate its order was sent with (`GET /api/cost/receipt?est=`), when it had one
    #[serde(skip_serializing_if = "Option::is_none")]
    est: Option<u64>,
}

impl ExecLogEntry {
    #[allow(clippy::too_many_arguments)]
    fn new(
        t_ms: u64,
        owner: String,
        kind: &'static str,
        coin: String,
        detail: String,
        result: String,
        ok: bool,
        paper: bool,
        timing: Timing,
    ) -> Self {
        ExecLogEntry {
            seq: 0,
            t_ms,
            owner,
            kind,
            coin,
            detail,
            result,
            ok,
            paper,
            timing,
            fill_id: None,
            fill: false,
            m1_bps: None,
            m1_usd: None,
            m5_bps: None,
            m5_usd: None,
            m30_bps: None,
            m30_usd: None,
            slip_usd: None,
            slip_bps: None,
            fee_usd: None,
            est: None,
        }
    }
}

/// One fill of the session, for Export Session CSV.
#[derive(Debug, Clone, Serialize)]
struct FillRecord {
    t_ms: u64,
    tid: u64,
    /// the order the fill belongs to (0 when not known)
    oid: u64,
    coin: String,
    /// what a person reads (`HYPE/USDC` for `@107`)
    name: String,
    owner: String,
    is_buy: bool,
    px: f64,
    sz: f64,
    notional: f64,
    /// took liquidity
    crossed: bool,
    fee: Option<f64>,
    builder_fee: Option<f64>,
    m5_bps: Option<f64>,
    m5_usd: Option<f64>,
    m30_bps: Option<f64>,
    m30_usd: Option<f64>,
    m1_bps: Option<f64>,
    m1_usd: Option<f64>,
    /// the mid when the order of the fill was sent, and when its ticket was opened
    mid_at_send: Option<f64>,
    mid_at_open: Option<f64>,
    /// what Hyperliquid writes on the row beside these (`core_bots.rs`)
    #[serde(skip)]
    hl: bots_desk::HlFill,
}

impl FillRecord {
    /// What the fill cost (`hl_core::cost::fill_cost`).
    fn cost(&self) -> hl_core::cost::Cost {
        hl_core::cost::fill_cost(
            &hl_core::cost::FillFacts::new(self.is_buy, self.px, self.sz)
                .fees(
                    self.fee
                        .map(|fee| hl_core::cost::Fees::reported(fee, self.builder_fee)),
                )
                .sent_at(self.mid_at_send)
                .opened_at(self.mid_at_open),
        )
    }
}

/// `2026-11-21T14:03:07.123Z` from epoch milliseconds (no date library needed).
pub fn utc_iso(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

/// The answer of the automation API's `/candles`: the newest `limit` candles.
fn candles_answer<'a>(
    coin: &str,
    interval: Interval,
    candles: impl Iterator<Item = &'a Candle>,
    limit: usize,
    source: &str,
) -> Value {
    let all: Vec<&Candle> = candles.collect();
    let tail = &all[all.len().saturating_sub(limit)..];
    json!({ "coin": coin, "interval": interval, "source": source, "candles": tail })
}

/// `funding`: the session's funding payments, merged in by time as rows of their own (see
/// `journal::funding_csv_rows`).
fn fills_csv(
    fills: &VecDeque<FillRecord>,
    funding: &VecDeque<crate::journal::JournalFunding>,
) -> String {
    let cell =
        |v: Option<f64>, decimals: usize| v.map(|x| format!("{x:.decimals$}")).unwrap_or_default();
    let mut out = String::from(
        "time_utc,trade_id,market,name,owner,side,price,size,notional_usd,liquidity,fee_usd,builder_fee_usd,markout_5s_bps,markout_5s_usd,markout_30s_bps,markout_30s_usd,funding_usd,funding_rate,markout_1s_bps,markout_1s_usd,mid_at_send,mid_at_open,slippage_usd,slippage_bps\n",
    );
    let mut funding = funding.iter().peekable();
    for f in fills {
        while let Some(payment) = funding.next_if(|p| p.t_ms < f.t_ms) {
            out.push_str(&session_funding_rows(payment));
        }
        // Text cells as in the journal's export: a spot coin starts with `@`, which a spreadsheet
        // runs as a formula, and names come from the exchange.
        out.push_str(&format!(
            "{},{},{},{},{},{},{},{},{:.2},{},{},{},{},{},{},{},,,{},{},{},{},{},{}\n",
            utc_iso(f.t_ms),
            f.tid,
            crate::journal::csv_text(&f.coin),
            crate::journal::csv_text(&f.name),
            crate::journal::csv_text(&f.owner),
            if f.is_buy { "BUY" } else { "SELL" },
            f.px,
            f.sz,
            f.notional,
            if f.crossed { "taker" } else { "maker" },
            cell(f.fee, 6),
            cell(f.builder_fee, 6),
            cell(f.m5_bps, 2),
            cell(f.m5_usd, 4),
            cell(f.m30_bps, 2),
            cell(f.m30_usd, 4),
            cell(f.m1_bps, 2),
            cell(f.m1_usd, 4),
            f.mid_at_send.map(|px| px.to_string()).unwrap_or_default(),
            f.mid_at_open.map(|px| px.to_string()).unwrap_or_default(),
            cell(f.mid_at_send.map(|_| f.cost().slippage_usd), 6),
            cell(f.cost().slippage_bps(), 2),
        ));
    }
    for payment in funding {
        out.push_str(&session_funding_rows(payment));
    }
    out
}

/// A funding payment's rows under the session export's header (six cost cells after
/// `funding_rate`, empty for a payment).
fn session_funding_rows(payment: &crate::journal::JournalFunding) -> String {
    crate::journal::session_funding_csv_rows(payment, "\n")
        .lines()
        .map(|line| format!("{line},,,,,,\n"))
        .collect()
}

#[derive(Debug, Clone, Serialize)]
struct AlertView {
    id: u64,
    t_ms: u64,
    level: AlertLevel,
    coin: String,
    message: String,
    /// A cue the browser plays with it ("signal": an extension radar rule matched).
    #[serde(skip_serializing_if = "Option::is_none")]
    sound: Option<&'static str>,
}

#[derive(Debug, Clone, Default, Serialize)]
struct SessionStats {
    fills: u64,
    volume_usd: f64,
    fees_usd: f64,
    builder_fees_usd: f64,
    /// savings of engines that were dismissed from the list
    archived_savings_usd: f64,
    /// the same, by component, and their shields (for the Execution Scorecard)
    archived: SavingsTotals,
    archived_shield: ShieldTotals,
    /// the Passive TWAPs among them
    archived_twap: SavingsTotals,
    orders_sent: u64,
    /// order actions assembled through `CertifiedOrderBatch` (every placement is)
    certified: u64,
    /// the fee savings of every maker fill of the session (`core_savings.rs`)
    fee_savings: crate::tca::FeeSavings,
}

/// One sample of the selected market for the live micro-chart.
#[derive(Debug, Clone, Serialize)]
struct PulsePoint {
    t: u64,
    mid: f64,
    spread_bps: f64,
    /// (mark - oracle) / oracle in bps
    div_bps: Option<f64>,
    /// resting notional within 10 bps of the mid
    bid_usd: f64,
    ask_usd: f64,
}

/// One sample of the pair shown in the chart of the Pairs tab.
#[derive(Debug, Clone, Serialize)]
struct PairPoint {
    t: u64,
    mid_a: f64,
    mid_b: f64,
    /// Same underlying on two venues: the price gap `A / B - 1` in bps. Otherwise: the
    /// beta-weighted spread `(A/A0 - 1) - beta (B/B0 - 1)` since the chart started, in bps.
    spread_bps: f64,
    /// how many standard deviations the spread is from its mean over the chart window
    z: Option<f64>,
    /// funding the pair collects per year on the leg-A notional (negative = pays)
    funding_apr_pct: Option<f64>,
}

struct PairWatch {
    params: PairWatchParams,
    /// both legs list the same underlying (cross-deployer pair): chart the absolute gap
    same_asset: bool,
    reference: Option<(f64, f64)>,
    series: VecDeque<PairPoint>,
}

fn owner_of_cloid(cloid: Option<&str>) -> String {
    let cloid = cloid.and_then(hl_engines::Cloid::from_hex);
    let earlier = cloid
        .as_ref()
        .and_then(cloid_session)
        .is_some_and(|tag| tag != hl_engines::current_cloid_session());
    match cloid.as_ref().and_then(parse_cloid) {
        // a bot's order: engine 0 like the person's (re-sync keeps it), written as the bot's
        Some((0, leg, seq)) if leg == bots_desk::BOT_LEG => format!("bot#{}", seq >> 48),
        Some((0, _, _)) | Some((_, strategy_stop_desk::STRATEGY_LEG, _)) => "manual".into(),
        // Engine ids start again at 1 every session: an earlier session's order (its exchange
        // stop, a leftover) belongs to no task or stop of this one that has the same id.
        Some((id, _, _)) if earlier => format!("earlier#{id}"),
        Some((id, leg, _)) if leg == bracket::LEG_SL || leg == bracket::LEG_TP => {
            format!("stop#{id}")
        }
        Some((id, _, _)) => format!("engine#{id}"),
        None => "external".into(),
    }
}

pub struct CoreHandle {
    pub tx: mpsc::UnboundedSender<CoreMsg>,
    pub network: Network,
    /// The mode actually in force (falls back to paper when live trading is not possible).
    pub exec_mode: ExecMode,
    /// The mode that was asked for.
    pub requested_mode: ExecMode,
    /// Why live trading is unavailable, if it is.
    pub live_blockers: Vec<String>,
    /// the account's fills, for a copier that follows this desk (`ApiRequest::CopyLead`)
    pub copy: broadcast::Sender<CopyFill>,
    /// the desk's panic epoch (see `core_panic.rs`): read to stamp a request, never written here
    pub epoch: Arc<AtomicU64>,
    task: Option<tokio::task::JoinHandle<()>>,
}

/// The execution mode in words, for the page's mode chip and for a script that has just bound
/// an account: "mode" is what is in force, "mode_reason" why the desk is in PAPER (null in LIVE),
/// "live_ready" whether the LIVE switch would work right now. The blockers are those the start
/// found and, since 1.2.2, an agent that Hyperliquid answered is not approved for the account
/// (`core_v122.rs`): a desk with such an agent said `live_ready: true` before.
pub fn mode_view(network: Network, exec_mode: ExecMode, blockers: &[String]) -> Value {
    let live = exec_mode == ExecMode::Live;
    let reason = if live {
        None
    } else if blockers.is_empty() {
        Some(format!(
            "PAPER by choice: the account and the agent key are in place. The LIVE switch \
             (POST /api/session with exec_mode \"live\", expect_network \"{network}\" and expect_account, the account's \
             address) goes LIVE without a restart"
        ))
    } else {
        Some(format!("LIVE is not possible yet: {}", blockers.join("; ")))
    };
    json!({
        "mode": if live { "live" } else { "paper" },
        "mode_reason": reason,
        "live_ready": blockers.is_empty(),
    })
}

/// Writes the fields of [`mode_view`] into an answer.
pub fn add_mode(answer: &mut Value, mode: Value) {
    for key in ["mode", "mode_reason", "live_ready"] {
        answer[key] = mode[key].clone();
    }
}

impl CoreHandle {
    /// The mode this desk runs in, in words (see [`mode_view`]).
    pub fn mode_view(&self) -> Value {
        mode_view(self.network, self.exec_mode, &self.live_blockers)
    }

    /// How this desk (of `address`) is reached by the desks list and a copier.
    pub fn link(&self, address: &str) -> crate::desks::DeskLink {
        crate::desks::DeskLink {
            address: address.to_ascii_lowercase(),
            tx: self.tx.clone(),
            copy: self.copy.clone(),
            epoch: self.epoch.clone(),
        }
    }

    /// The desk's panic epoch now.
    pub fn epoch(&self) -> u64 {
        self.epoch.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// A request of the automation API: stamped with the epoch its HTTP request was admitted in
    /// (the gate set it), so a CANCEL ALL pressed while its handler was still working drops it.
    pub async fn request_admitted(&self, request: ApiRequest) -> Result<Value, String> {
        match ADMITTED_EPOCH.try_with(|epoch| *epoch) {
            Ok(epoch) => {
                self.request(ApiRequest::Stamped {
                    epoch,
                    inner: Box::new(request),
                })
                .await
            }
            Err(_) => self.request(request).await,
        }
    }

    /// Tests: a core that never answers what Hyperliquid says of its agent, as in a minute with no room for a read.
    #[cfg(test)]
    pub(crate) fn silent_on_the_agent(self) -> CoreHandle {
        self.silent_on(|request| matches!(request, ApiRequest::LiveReadiness))
    }

    /// Tests: a core whose candles do not come, as those of a chart that waits for room in the minute.
    #[cfg(test)]
    pub(crate) fn silent_on_candles(self) -> CoreHandle {
        self.silent_on(|request| matches!(request, ApiRequest::Candles { .. }))
    }

    #[cfg(test)]
    fn silent_on(mut self, held: fn(&ApiRequest) -> bool) -> CoreHandle {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let core = std::mem::replace(&mut self.tx, tx);
        tokio::spawn(async move {
            let mut unanswered = Vec::new();
            while let Some(message) = rx.recv().await {
                if matches!(&message, CoreMsg::Api(request, _) if held(request)) {
                    unanswered.push(message);
                } else if core.send(message).is_err() {
                    return;
                }
            }
        });
        self
    }

    pub async fn request(&self, request: ApiRequest) -> Result<Value, String> {
        self.send(request)?.await
    }

    /// Sends a request; its answer is what is returned to wait for. Nobody holds the core's place meanwhile: a request
    /// that may wait for the exchange, awaited with the place in hand, kept a switch of the core (LIVE, the account)
    /// waiting, and behind the switch everything asked after it, FLATTEN ALL and the cancels too.
    pub fn send(
        &self,
        request: ApiRequest,
    ) -> Result<impl std::future::Future<Output = Result<Value, String>> + Send + 'static, String>
    {
        // the entry of a window that shows another mode, network or account than this core's is not sent
        crate::request_key::as_shown(self.exec_mode, self.network)?;
        let (reply, response) = oneshot::channel();
        self.tx
            .send(CoreMsg::Api(request, reply))
            .map_err(|_| "core is not running".to_string())?;
        Ok(async move {
            response
                .await
                .map_err(|_| "core dropped the request".to_string())?
        })
    }

    /// Stops the core. In live mode this also disarms the dead man's switch, so the exchange
    /// does not cancel the account's orders (including ones placed elsewhere) after we are gone.
    pub async fn shutdown(&mut self) {
        let _ = self.tx.send(CoreMsg::Shutdown);
        if let Some(task) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
    }
}

/// What the start of this process did on its own (an agent key moved into the key store, a
/// damaged kerf.toml set aside), `true` for what needs the person's attention: shown once, by the
/// first core.
static START_NOTES: std::sync::Mutex<Vec<(bool, String)>> = std::sync::Mutex::new(Vec::new());

pub fn note_at_start(critical: bool, note: String) {
    START_NOTES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push((critical, note));
}

fn take_start_notes() -> Vec<(bool, String)> {
    std::mem::take(&mut *START_NOTES.lock().unwrap_or_else(|e| e.into_inner()))
}

/// The client order id tag of the next core: random for the first core of the process (an
/// earlier process's orders carry another tag, but for a 1-in-255 chance; LIVE,
/// `StandingStore::unused_tag` takes that away), then the next value
/// for each core after it, never 0 (unit tests' tag), so the desks of one process never share one.
fn next_cloid_tag() -> u8 {
    static NEXT: std::sync::OnceLock<std::sync::atomic::AtomicU8> = std::sync::OnceLock::new();
    let next = NEXT.get_or_init(|| {
        let seed = (now_ms() ^ (std::process::id() as u64).wrapping_mul(2_654_435_761)) % 255;
        std::sync::atomic::AtomicU8::new(seed as u8 + 1)
    });
    loop {
        let tag = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if tag != 0 {
            return tag;
        }
    }
}

/// How the execution log names the time in force of a batch: the one its orders carry (`Gtc` for
/// a ladder placed as plain limits, `Alo` for a post-only one), as a single order's line does.
/// Until 1.2.2 the line said `Alo` whatever was sent. Orders of several kinds are all named, in
/// the order they first appear.
fn batch_tif_words(orders: &[hl_engines::BatchOrder]) -> String {
    let mut kinds: Vec<Tif> = Vec::new();
    for order in orders {
        if !kinds.contains(&order.tif) {
            kinds.push(order.tif);
        }
    }
    kinds
        .iter()
        .map(|tif| format!("{tif:?}"))
        .collect::<Vec<_>>()
        .join("/")
}

/// What a mainnet desk says while `allow_mainnet_live` is false. The lock is opened and closed
/// from the desk (`/api/live/unlock`, `/api/live/lock`) or by hand in kerf.toml.
pub(crate) const MAINNET_LOCKED: &str =
    "mainnet live trading is locked (allow_mainnet_live = false)";

/// `blockers` with the mainnet lock's line as the lock stands now: gone once it is open, there
/// (once, where a start would have put it) while it is closed on mainnet. Every other reason
/// stays: the lock is the only one that changes under a running core.
fn with_mainnet_latch(mut blockers: Vec<String>, network: Network, open: bool) -> Vec<String> {
    blockers.retain(|blocker| blocker != MAINNET_LOCKED);
    if network.is_mainnet() && !open {
        // before the line of a newer config, as `live_blockers` orders them
        let at = blockers
            .iter()
            .position(|blocker| blocker.starts_with("kerf.toml was written by a newer KERF"))
            .unwrap_or(blockers.len());
        blockers.insert(at, MAINNET_LOCKED.to_string());
    }
    blockers
}

/// What stands between this desk and LIVE, in words; empty when the LIVE switch would work.
fn live_blockers(
    cfg: &Config,
    network: Network,
    has_account: bool,
    has_agent: bool,
    key_problem: Option<String>,
) -> Vec<String> {
    let mut blockers = Vec::new();
    if !has_account {
        blockers.push("account address is not set".to_string());
    }
    if !has_agent {
        blockers.push(key_problem.unwrap_or_else(|| "no agent key on this machine".to_string()));
    }
    if network.is_mainnet() && !cfg.allow_mainnet_live {
        blockers.push(MAINNET_LOCKED.to_string());
    }
    if let Some(found) = cfg.newer_schema {
        blockers.push(format!(
            "kerf.toml was written by a newer KERF (config schema {found}): update KERF to trade live"
        ));
    }
    blockers
}

#[cfg(test)]
mod mode_tests {
    use super::*;

    /// The mainnet finding: a desk started without an account and bound later stayed in PAPER
    /// and nothing said so. The mode, its reason and whether LIVE is one switch away are now
    /// spelled out from the same facts the start decides on.
    #[test]
    fn the_mode_is_said_in_words_with_its_reason() {
        let mut cfg = Config::default();
        // nothing in place
        let none = live_blockers(&cfg, Network::Mainnet, false, false, None);
        let view = mode_view(Network::Mainnet, ExecMode::Paper, &none);
        assert_eq!(view["mode"], "paper");
        assert_eq!(view["live_ready"], false);
        let reason = view["mode_reason"].as_str().unwrap();
        assert!(reason.starts_with("LIVE is not possible yet:"), "{reason}");
        for part in [
            "account address is not set",
            "no agent key on this machine",
            "allow_mainnet_live = false",
        ] {
            assert!(reason.contains(part), "{reason}");
        }
        // a key that is there but cannot be read gives its own words
        let broken = live_blockers(
            &cfg,
            Network::Testnet,
            true,
            false,
            Some("the key file is damaged".into()),
        );
        assert_eq!(broken, vec!["the key file is damaged".to_string()]);
        // the account and the key in place, mainnet unlocked: PAPER by choice, LIVE one switch away
        cfg.allow_mainnet_live = true;
        let ready = live_blockers(&cfg, Network::Mainnet, true, true, None);
        assert!(ready.is_empty());
        let view = mode_view(Network::Mainnet, ExecMode::Paper, &ready);
        assert_eq!(view["mode"], "paper");
        assert_eq!(view["live_ready"], true);
        let reason = view["mode_reason"].as_str().unwrap();
        assert!(
            reason.contains("PAPER by choice") && reason.contains("expect_network \"mainnet\""),
            "{reason}"
        );
        // the lock closed again under a running core: its line is back, once, and goes when it opens
        let closed = with_mainnet_latch(ready.clone(), Network::Mainnet, false);
        assert_eq!(closed, vec![MAINNET_LOCKED.to_string()]);
        assert_eq!(
            with_mainnet_latch(closed.clone(), Network::Mainnet, false),
            closed
        );
        assert!(with_mainnet_latch(closed, Network::Mainnet, true).is_empty());
        // it never stands in a testnet desk's way, and every other reason stays where it was
        let others = vec!["no agent key on this machine".to_string()];
        assert_eq!(
            with_mainnet_latch(others.clone(), Network::Testnet, false),
            others
        );
        assert_eq!(
            with_mainnet_latch(none.clone(), Network::Mainnet, true),
            vec![
                "account address is not set".to_string(),
                "no agent key on this machine".to_string()
            ]
        );
        assert_eq!(
            with_mainnet_latch(none.clone(), Network::Mainnet, false),
            none
        );
        // live: no reason to give
        let view = mode_view(Network::Mainnet, ExecMode::Live, &ready);
        assert_eq!(view["mode"], "live");
        assert_eq!(view["mode_reason"], Value::Null);
        assert_eq!(view["live_ready"], true);
        // the fields land in an answer as they are
        let mut answer = json!({ "network": "mainnet" });
        add_mode(&mut answer, view);
        assert_eq!(answer["mode"], "live");
        assert_eq!(answer["network"], "mainnet");
    }
}

/// Starts a core for the given network and (requested) execution mode.
pub fn spawn(
    cfg: Config,
    network: Network,
    requested_mode: ExecMode,
    ui: UiTx,
    ext: ExtLink,
) -> Result<CoreHandle, String> {
    let user = cfg.account_address(network);
    let accounts = cfg.accounts(network);
    // A key file that is there but cannot be used is not "no key": the reason goes to the user.
    let (agent, key_problem) = match cfg.load_agent(network) {
        Ok(agent) => (agent, None),
        Err(error) => {
            tracing::warn!("could not load agent key: {error:#}");
            (None, Some(format!("{error:#}")))
        }
    };
    let blockers = live_blockers(&cfg, network, user.is_some(), agent.is_some(), key_problem);
    let exec_mode = if requested_mode == ExecMode::Live && blockers.is_empty() {
        ExecMode::Live
    } else {
        ExecMode::Paper
    };

    // Every client order id of this session carries its tag, so the orders of an earlier
    // session (and its exchange stops) are never mistaken for this one's. Each core is a session
    // of its own: two desks of one process (two accounts) never share a tag.
    let tag = next_cloid_tag();

    if cfg.prefer_ipv4 {
        hl_core::client::set_prefer_ipv4(true);
    }
    let client = Arc::new(HlClient::new(network).map_err(|e| e.to_string())?);
    let (tx, rx) = mpsc::unbounded_channel();
    let ws_tx = tx.clone();
    let ws = WsClient::spawn(network.ws_url(), move |m| {
        let _ = ws_tx.send(CoreMsg::Ws(m));
    })
    .map_err(|e| e.to_string())?;
    let coarse_tx = tx.clone();
    let ws_coarse = WsClient::spawn(network.ws_url(), move |m| {
        let _ = coarse_tx.send(CoreMsg::WsCoarse(m));
    })
    .map_err(|e| e.to_string())?;
    let radar_tx = tx.clone();
    let ws_radar = WsClient::spawn(network.ws_url(), move |m| {
        let _ = radar_tx.send(CoreMsg::WsRadar(m));
    })
    .map_err(|e| e.to_string())?;

    let links = Links {
        tx: tx.clone(),
        ui,
        client,
        ws,
        ws_coarse,
        ws_radar,
        ext,
    };
    let journal = journal_path(&cfg, network, exec_mode, user);
    // market data is the network's, whatever the account or the mode
    let recording = cfg.dir().join("recording").join(network.to_string());
    let standing = crate::standing::standing_file(
        &cfg.dir(),
        &network.to_string(),
        exec_mode == ExecMode::Paper,
        user.map(|u| u.to_hex()).as_deref(),
    );
    let mut core = new_core(
        cfg,
        network,
        exec_mode,
        requested_mode,
        blockers.clone(),
        user,
        agent,
        accounts,
        links,
    );
    core.cloid_tag = tag;
    core.quiet = crate::window::is_quiet();
    core.xray = xray_desk::XrayDesk::open(core.cfg.dir(), network);
    core.top = top_desk::TopDesk::open(core.cfg.dir());
    // this desk's account and connections count against what the exchange allows one address
    core.top.live.join(network.ws_url(), user);
    core.hip3 = hip3_desk::Hip3Desk::open(core.cfg.dir(), network);
    core.tilt = tilt_desk::TiltDesk::open(
        core.cfg.dir(),
        tilt_desk::tilt_key(network, exec_mode == ExecMode::Paper, user),
    );
    // PAPER keeps no account between starts: the day begins with the new one
    if exec_mode == ExecMode::Paper {
        core.tilt.new_paper_account(now_ms());
    }
    core.rule_book = rules_desk::RulesDesk::open(core.cfg.dir());
    core.proposals = proposals_desk::ProposalDesk::open(core.cfg.dir());
    core.proposals_recover(now_ms());
    core.crash = crash_desk::CrashDesk::open(core.cfg.dir());
    core.flat = flatten_desk::FlattenDesk::open(core.cfg.dir());
    if let Some(note) = core.rule_book.note.clone() {
        tracing::warn!("rules: {note}");
    }
    // a desk in the background keeps no one awake: the desk on screen does
    if !core.ui_muted {
        let (on, display) = (core.cfg.keep_awake.on, core.cfg.keep_awake.display);
        core.keep_awake.set(on, display);
    }
    core.journal = Some(crate::journal::Journal::open(
        journal,
        crate::journal::JOURNAL_LIMIT,
    ));
    core.standing = crate::standing::StandingStore::open(standing);
    core.copied_restore();
    // LIVE, orders of earlier starts may rest on the exchange: none of their tags is drawn again
    if exec_mode == ExecMode::Live {
        let mut first = Some(tag);
        core.cloid_tag = core
            .standing
            .unused_tag(|| first.take().unwrap_or_else(next_cloid_tag));
    }
    core.bot_open_memory();
    core.recording_dir = Some(recording.clone());
    core.recorder = crate::recorder::Recorder::start_with(
        recording,
        crate::recorder::Limits::for_ring(core.cfg.recording.ring_bytes(network)),
        now_ms(),
    );
    core.recorder.connection(core.ws_connected, now_ms());
    if let Some(problem) = core.standing.problem().map(str::to_string) {
        core.alert(AlertLevel::Critical, "", problem);
    }
    for (critical, note) in take_start_notes() {
        let level = if critical {
            AlertLevel::Critical
        } else {
            AlertLevel::Info
        };
        core.alert(level, "", note);
    }
    let copy = core.copy_tx.clone();
    let epoch = core.panic.epoch.clone();
    let task = tokio::spawn(core.run(rx));
    Ok(CoreHandle {
        tx,
        network,
        exec_mode,
        requested_mode,
        live_blockers: blockers,
        copy,
        epoch,
        task: Some(task),
    })
}

/// The connections a core talks through.
struct Links {
    tx: mpsc::UnboundedSender<CoreMsg>,
    ui: UiTx,
    client: Arc<HlClient>,
    ws: WsClient,
    ws_coarse: WsClient,
    ws_radar: WsClient,
    ext: ExtLink,
}

#[allow(clippy::too_many_arguments)]
fn new_core(
    cfg: Config,
    network: Network,
    exec_mode: ExecMode,
    requested_mode: ExecMode,
    blockers: Vec<String>,
    user: Option<Address>,
    agent: Option<Wallet>,
    accounts: Vec<SavedAccount>,
    links: Links,
) -> Core {
    let Links {
        tx,
        ui,
        client,
        ws,
        ws_coarse,
        ws_radar,
        ext,
    } = links;
    let exit_room = (exec_mode == ExecMode::Live)
        .then(|| hl_core::client::ip_weight::ExitRoom::keep(&client.host_key()));
    Core {
        _exit_room: exit_room,
        builder: cfg.builder_config(),
        guard: Hip3Guard::new(cfg.guard.clone()),
        theme: crate::theme::Watcher::new(cfg.dir()),
        cfg,
        network,
        exec_mode,
        requested_mode,
        live_blockers: blockers,
        tx,
        ui,
        client,
        agent: agent.map(Arc::new),
        paper_wallet: Arc::new(Wallet::random()),
        cloid_tag: 0,
        user,
        universe: Universe::default(),
        universe_error: None,
        discovery: discovery_desk::Discovery::default(),
        ws,
        ws_coarse,
        ws_radar,
        radar_connected: false,
        radar: Radar::new(Vec::new()),
        radar_view: RadarFilter {
            min_volume_usd: 250_000.0,
            ..RadarFilter::default()
        },
        radar_l2: HashSet::new(),
        radar_bbo: HashSet::new(),
        radar_ctx: HashSet::new(),
        radar_dexs: HashSet::new(),
        asset_ctxs_wait_ms: None,
        asset_ctxs_seen: false,
        asset_ctxs_missing: false,
        ctx_extras_ms: HashMap::new(),
        pac_seen: false,
        pac_silent_noted: false,
        dex_layouts: HashMap::new(),
        last_radar_ms: 0,
        last_radar_streams_ms: 0,
        last_dex_ctx_ms: now_ms(),
        markets_dirty: false,
        last_markets_ms: 0,
        ladders: BTreeMap::new(),
        brackets: BTreeMap::new(),
        pair_watch: None,
        pair_stats: HashMap::new(),
        flatten: None,
        one_click: false,
        account_role: AccountRole::Unknown,
        vault: None,
        accounts,
        account_seq: 0,
        account_applied_seq: 0,
        account_asked: None,
        account_answered: 0,
        balance_seq: 0,
        dex_seq: HashMap::new(),
        dex_requested_ms: HashMap::new(),
        ws_connected: false,
        ws_rtt_ms: None,
        ws_reconnects: 0,
        api_rtt_ms: None,
        funding_since_open: HashMap::new(),
        startup_checked: false,
        startup_orders_ms: 0,
        startup: None,
        last_keep_warm_ms: now_ms(),
        clock_skew_ms: None,
        clock_asked_ms: None,
        agent_gone_ms: None,
        builder_dropped_ms: 0,
        selected: String::new(),
        start_preferred: START_MARKETS.iter().map(|c| c.to_string()).collect(),
        start_watch: start_market::StartWatch::Off,
        start_watch_done: false,
        start_grace_ms: START_BOOK_GRACE_MS,
        books: HashMap::new(),
        flows: HashMap::new(),
        ctxs: HashMap::new(),
        mids: HashMap::new(),
        fine_subs: HashSet::new(),
        trade_subs: HashSet::new(),
        coarse_subs: HashMap::new(),
        chases: BTreeMap::new(),
        bot_chases: HashSet::new(),
        routers: BTreeMap::new(),
        twaps: BTreeMap::new(),
        entries: entries::EntryDesk::default(),
        venue_owner: HashMap::new(),
        protectors: BTreeMap::new(),
        protect_pending: HashMap::new(),
        protect_saved: protect::SavedProtection::default(),
        position_waits: protect::PositionWaits::default(),
        last_stop_move_ms: 0,
        pairs: BTreeMap::new(),
        next_engine_id: 1,
        icebergs: BTreeMap::new(),
        icebergs_restored: false,
        reverses: BTreeMap::new(),
        reverse_stops: HashMap::new(),
        reverses_logged: HashSet::new(),
        escalations: BTreeMap::new(),
        ladder_moves: BTreeMap::new(),
        ladder_chain: BTreeMap::new(),
        ladder_links: BTreeMap::new(),
        next_manual_req: 1,
        reduce_only: HashSet::new(),
        paused: HashSet::new(),
        paper: PaperExchange::new(),
        live_orders: Default::default(),
        live_positions: Vec::new(),
        account_value: None,
        withdrawable: None,
        rate_used: None,
        rate_cap: None,
        agent_approved: None,
        approved_tenths: None,
        zero_code: true,
        exec_log: VecDeque::new(),
        exec_log_seq: 0,
        rtt: v120::RttDesk::default(),
        stuck: v120::StuckDesk::default(),
        spot_cancel_waits: HashSet::new(),
        spot_race: HashMap::new(),
        cancel_acked: HashSet::new(),
        band: v120::BandDesk::default(),
        poll: v120::PollDesk::default(),
        alerts: VecDeque::new(),
        alert_seq: 0,
        stats: SessionStats::default(),
        seen_tids: BoundedSet::new(SEEN_TIDS),
        fill_history_loaded: false,
        missed_fills: Default::default(),
        fills_snapshot_seen: false,
        fills_watermark_ms: 0,
        fill_exchange_ms: HashMap::new(),
        fills_cursor_ms: 0,
        fill_window: FillWindow::default(),
        last_ws_rx_ms: now_ms(),
        book_rx: HashMap::new(),
        ctx_rx: HashMap::new(),
        mark_ms: HashMap::new(),
        stale: HashSet::new(),
        engines_paused: HashSet::new(),
        gap_started_ms: None,
        connected_ms: 0,
        resync_inflight: false,
        resync_wanted: None,
        resync_due_ms: None,
        last_resync_check_ms: now_ms(),
        leftover_stops_noted: false,
        earlier_taken: BoundedSet::new(1_024),
        placed_triggers: BoundedSet::new(4_096),
        limiter: ActionLimiter::new(),
        book_dirty: false,
        last_book_push_ms: 0,
        offline: false,
        last_fill_by_coin: HashMap::new(),
        origin: None,
        modify_strips_builder: false,
        fast_cancel_off: false,
        non_trading_ok_until: 0,
        dms: DmsState {
            simulated: exec_mode == ExecMode::Paper,
            ..DmsState::default()
        },
        bbo_subs: HashSet::new(),
        pulse: HashMap::new(),
        last_pulse_ms: 0,
        spread_samples: HashMap::new(),
        last_state_ms: 0,
        state_dirty: false,
        last_mids_ms: 0,
        last_account_ms: 0,
        last_ctx_ms: now_ms(),
        last_onboarding_ms: 0,
        approval_sent_ms: 0,
        fee_standing: FeeStanding::STANDARD,
        fee_tier: fee_desk::FeeTierState::default(),
        sent: decision_desk::DecisionLog::default(),
        estimates: estimate_desk::EstimateLog::default(),
        today: today_desk::TodayLedger::default(),
        queue: queue_fit_desk::QueueDesk::default(),
        last_resync_ms: 0,
        started_ms: now_ms(),
        markout: MarkoutTracker::new(),
        fill_journal: VecDeque::new(),
        account_mode: AccountMode::Unknown,
        balance: None,
        rules: RuleEngine::new(ext.set.rules()),
        ext: ext.tx,
        ext_set: ext.set,
        ext_flags: ext.flags,
        ext_book: intents_desk::ExtBook::default(),
        bots: bots_desk::BotDesk::default(),
        fates: order_fate_desk::Fates::default(),
        quiet: false,
        last_second_ms: 0,
        warm: HashMap::new(),
        candles: CandleWatches::default(),
        candle_dirty: false,
        last_candle_push_ms: 0,
        candle_cache: HashMap::new(),
        candle_waiters: HashMap::new(),
        candle_tokens: (CANDLE_FETCH_BURST, 0),
        leverage: HashMap::new(),
        deferred: VecDeque::new(),
        resending_held: false,
        pairs_stopped: HashSet::new(),
        stream_mids: HashMap::new(),
        stop_checks: HashMap::new(),
        last_meta_ms: now_ms(),
        markets_read_ms: 0,
        markets_refreshing: false,
        markets_refresh_asked: None,
        last_fees_ms: now_ms(),
        fees_read_ms: None,
        leverage_changed_ms: HashMap::new(),
        leverage_known_ms: HashMap::new(),
        leverage_ask: HashMap::new(),
        leverage_retry: HashMap::new(),
        closed_oids: HashMap::new(),
        went_on: HashSet::new(),
        cancel_oids: HashMap::new(),
        cancel_watch: Vec::new(),
        placing: HashMap::new(),
        cancel_on_rest: HashSet::new(),
        placing_more: HashMap::new(),
        rested_ms: HashMap::new(),
        stop_alarms: HashMap::new(),
        guard_closes: HashMap::new(),
        guard_close_checks: Vec::new(),
        tape: crate::tape::Tape::new(),
        recorder: crate::recorder::Recorder::off(),
        l2: crate::l2rec::L2Recorder::new(),
        reference: reference_desk::RefDesk::default(),
        perp_pulse: pulse_desk::PulseDesk::default(),
        xray: xray_desk::XrayDesk::in_memory(network),
        top: top_desk::TopDesk::in_memory(),
        dossiers: dossier_desk::DossierDesk::default(),
        fills_desk: fill_history_desk::HistoryDesk::default(),
        chase_exits: HashSet::new(),
        tilt: tilt_desk::TiltDesk::in_memory(),
        hip3: hip3_desk::Hip3Desk::default(),
        proposals: proposals_desk::ProposalDesk::in_memory(),
        tilt_bypass: false,
        micro: micro_desk::MicroDesk::default(),
        rule_book: rules_desk::RulesDesk::in_memory(),
        crash: crash_desk::CrashDesk::in_memory(),
        flat: flatten_desk::FlattenDesk::in_memory(),
        leaders: reference_desk::LeaderDesk::default(),
        anti_snipe: snipe_desk::AntiSnipe::default(),
        panic: panic_desk::PanicDesk::new(Arc::new(AtomicU64::new(0))),
        watchdog: panic_desk::FeedWatchdog::default(),
        beacon: panic_desk::Beacon::default(),
        news: news_desk::NewsDesk::default(),
        mcp_follow: HashMap::new(),
        keep_awake: crate::keep_awake::KeepAwake::default(),
        price_alerts: Vec::new(),
        alerts_restored: false,
        last_tape_push_ms: 0,
        paper_prints: HashMap::new(),
        journal: None,
        disk_trouble: disk_desk::DiskTrouble::default(),
        standing: crate::standing::StandingStore::in_memory(),
        journal_pnl: crate::journal::RealizedPnl::default(),
        market_results: HashMap::new(),
        incoming_closed_pnl: None,
        journaled: BoundedSet::new(4_096),
        maker_tally: Default::default(),
        maker_tallied: BoundedSet::new(4_096),
        limit_moves: HashMap::new(),
        last_spot_ms: now_ms(),
        funding_samples: HashMap::new(),
        last_funding_sample_ms: 0,
        funding_history: HashMap::new(),
        last_funding_history_ms: 0,
        funding_history_inflight: false,
        funding_history_asked: HashSet::new(),
        funding: funding_desk::FundingDesk::new(now_ms()),
        spot_fill_ms: HashMap::new(),
        balance_requested_ms: 0,
        ui_muted: false,
        recording_dir: None,
        script_histories: HashMap::new(),
        script_waiters: HashMap::new(),
        copy_ledger: None,
        day_ledger: copy_desk::DayLedger::default(),
        copy_tx: broadcast::channel(copy_desk::COPY_FILLS).0,
        incoming_start_position: None,
        incoming_hl: None,
        copy_book: copy_desk::CopyBook::default(),
        unfilled_stops: HashMap::new(),
        expiry: expiry_desk::ExpiryState::default(),
    }
}

/// Where the journal of a desk lives: next to its config, one file per network, mode (paper fills
/// are never mixed with real ones) and account.
fn journal_path(
    cfg: &Config,
    network: Network,
    mode: ExecMode,
    user: Option<Address>,
) -> std::path::PathBuf {
    crate::journal::journal_file(
        &cfg.dir(),
        &network.to_string(),
        mode == ExecMode::Paper,
        user.map(|u| u.to_hex()).as_deref(),
    )
}

struct Core {
    cfg: Config,
    network: Network,
    exec_mode: ExecMode,
    requested_mode: ExecMode,
    live_blockers: Vec<String>,
    tx: mpsc::UnboundedSender<CoreMsg>,
    ui: UiTx,
    client: Arc<HlClient>,
    /// The agent wallet. Present only if a key file exists; used only in live mode.
    agent: Option<Arc<Wallet>>,
    /// Throw-away key used in paper mode so the full sign path is exercised and timed.
    paper_wallet: Arc<Wallet>,
    user: Option<Address>,
    builder: BuilderConfig,
    /// the session tag of this core's client order ids (`next_cloid_tag`; 0 in unit tests)
    cloid_tag: u8,

    universe: Universe,
    universe_error: Option<String>,
    /// how far the start's discovery of the markets has come (`core_discovery.rs`)
    discovery: discovery_desk::Discovery,
    ws: WsClient,
    /// Second connection for price-aggregated books (the guard's depth sensor). A separate
    /// socket is needed because book messages do not say which aggregation they belong to.
    ws_coarse: WsClient,
    /// Third connection: everything the radar scans.
    ws_radar: WsClient,
    radar_connected: bool,
    radar: Radar,
    radar_view: RadarFilter,
    /// markets with a radar full-book feed / top-of-book feed / per-market context feed /
    /// dex-wide contexts
    radar_l2: HashSet<String>,
    radar_bbo: HashSet<String>,
    radar_ctx: HashSet<String>,
    /// the dexes whose optional `assetCtxs` stream (premium and impact prices only) is asked for
    radar_dexs: HashSet<String>,
    /// since when that stream is awaited without a frame (`None`: not asked, or it answered)
    asset_ctxs_wait_ms: Option<u64>,
    /// it has answered on this connection of the radar
    asset_ctxs_seen: bool,
    /// it did not answer and the log said so, once (`core_feed.rs`)
    asset_ctxs_missing: bool,
    /// when each market's premium and impact prices were last read from a source that has them (the
    /// per-market stream, a REST read): the `pac` stream carries none (`core_feed.rs`)
    ctx_extras_ms: HashMap<String, u64>,
    /// the `pac` stream has answered on this connection of the radar
    pac_seen: bool,
    /// the silence of the `pac` stream was said in the log (once, until it speaks again)
    pac_silent_noted: bool,
    /// coin names of each dex in universe order, to decode the positional `assetCtxs` stream
    dex_layouts: HashMap<String, Vec<String>>,
    last_radar_ms: u64,
    last_radar_streams_ms: u64,
    last_dex_ctx_ms: u64,
    markets_dirty: bool,
    last_markets_ms: u64,
    ladders: BTreeMap<u32, Ladder>,
    /// Exchange stops, keyed by the id of the task whose fills they protect. They outlive their
    /// task: a stop keeps protecting the position after the task finished.
    brackets: BTreeMap<u32, Bracket>,
    pair_watch: Option<PairWatch>,
    /// the last statistics of each pair of legs asked for (see `pair_stats`)
    pair_stats: HashMap<(String, String), KeptStats>,
    /// FLATTEN ALL still sweeping
    flatten: Option<Flatten>,
    /// 1-click trading in the order book (off at every start)
    one_click: bool,
    /// what the active account is; live orders wait until it is known
    account_role: AccountRole,
    /// the account signs as a sub-account of its master (vault address in every action)
    vault: Option<Address>,
    accounts: Vec<SavedAccount>,
    /// Account snapshots are ordered by request (a counter, not the wall clock, which can step
    /// back): answers can overtake each other, and an older one never replaces what a newer one
    /// read. `account_seq` is the last one asked for.
    account_seq: u64,
    /// the newest snapshot applied (rate budget)
    account_applied_seq: u64,
    /// the newest read of the account asked for (its number and when), and the newest answered
    account_asked: Option<(u64, u64)>,
    account_answered: u64,
    /// the newest complete snapshot applied (balances add up every dex and spot)
    balance_seq: u64,
    /// per dex, the snapshot its positions come from: an overtaken answer still updates the dexes
    /// a newer partial one could not read
    dex_seq: HashMap<String, u64>,
    /// per dex, when the snapshot its positions come from was asked for
    dex_requested_ms: HashMap<String, u64>,
    ws_connected: bool,
    ws_rtt_ms: Option<f64>,
    ws_reconnects: u32,
    api_rtt_ms: Option<f64>,
    /// funding paid by each open position since it was opened, in USDC (`cumFunding.sinceOpen`)
    funding_since_open: HashMap<String, f64>,
    /// the start-up check against the exchange has been made (see `startup_check`)
    startup_checked: bool,
    /// when the open orders this core first got an answer about were asked for (0: no answer
    /// yet): the start-up check waits for it (`core_v122.rs`)
    startup_orders_ms: u64,
    /// what it found, for the page
    startup: Option<Value>,
    /// when the connection to the API was last kept warm (see `keep_warm`)
    last_keep_warm_ms: u64,
    /// this machine's clock minus the exchange's, as read at the start
    clock_skew_ms: Option<i64>,
    /// when that reading was asked for (none in a core that asks for none)
    clock_asked_ms: Option<u64>,
    /// when the exchange said it does not know the agent wallet (see `is_agent_gone`)
    agent_gone_ms: Option<u64>,
    /// when the alert about a close sent without its builder code was last raised
    builder_dropped_ms: u64,

    selected: String,
    /// the markets a desk comes up on without a choice, best first (`core_start_market.rs`)
    start_preferred: Vec<String>,
    /// the watch over the market picked by default, and whether it was started (once per core)
    start_watch: start_market::StartWatch,
    start_watch_done: bool,
    /// how long after its first frame the start market's book is judged
    start_grace_ms: u64,
    books: HashMap<String, L2Book>,
    /// the tape of each market with a book, as the queue model reads it: a Smart Maker order
    /// starts with what the desk has already read
    flows: HashMap<String, hl_engines::queue_model::FlowMeter>,
    ctxs: HashMap<String, AssetCtx>,
    mids: HashMap<String, f64>,
    fine_subs: HashSet<String>,
    /// markets whose `trades` stream is followed: `fine_subs` and X-Ray's scan markets
    trade_subs: HashSet<String>,
    coarse_subs: HashMap<String, u8>,

    chases: BTreeMap<u32, MakerChase>,
    /// The chases a bot started through the automation API: one that takes at once is not the person's market order.
    bot_chases: HashSet<u32>,
    pairs: BTreeMap<u32, PairsEngine>,
    guard: Hip3Guard,
    next_engine_id: u32,
    /// Icebergs by engine id (see core_iceberg.rs).
    icebergs: BTreeMap<u32, hl_engines::iceberg::Iceberg>,
    /// the standing file's icebergs were read back
    icebergs_restored: bool,
    /// Reverses by engine id (see core_reverse.rs), the stop distances each carries to the new
    /// side, and the ones whose end is logged.
    reverses: BTreeMap<u32, hl_engines::reverse::Reverse>,
    reverse_stops: HashMap<u32, reverses::CarriedStop>,
    reverses_logged: HashSet<u32>,
    /// Chase closes watched for their escalation to an IOC, by chase id (see core_close.rs).
    escalations: BTreeMap<u32, closes::Escalation>,
    /// Smart Makers started by CHASE EXIT: reduce-only, passive to the end (see core_close.rs).
    chase_exits: HashSet<u32>,
    /// Ladders whose bounds were moved, waiting for their old entries to be off the book.
    ladder_moves: BTreeMap<u32, ladder_moves::LadderMove>,
    /// Every id a moved ladder had, to the grid that works its rest now.
    ladder_chain: BTreeMap<u32, u32>,
    /// A grid started by a move, to the ladder it came from.
    ladder_links: BTreeMap<u32, ladder_moves::LadderLink>,
    next_manual_req: u64,
    /// Markets the guard switched to reduce-only.
    reduce_only: HashSet<String>,
    /// Markets on which the guard paused passive engines.
    paused: HashSet<String>,

    paper: PaperExchange,
    live_orders: crate::noted::NotedList<OrderView>,
    live_positions: Vec<PositionView>,
    account_value: Option<f64>,
    withdrawable: Option<f64>,
    rate_used: Option<u64>,
    rate_cap: Option<u64>,
    agent_approved: Option<bool>,
    approved_tenths: Option<u64>,
    /// Orders that pay KERF nothing carry its code at a fee of 0 (so they are seen as KERF's),
    /// until the exchange refuses such a code once in this session.
    zero_code: bool,

    exec_log: VecDeque<ExecLogEntry>,
    /// the number of the last row of the execution log
    exec_log_seq: u64,
    /// the round trips the desk measured (`state.rtt`)
    rtt: v120::RttDesk,
    /// closes a stall of the network cut short (`state.stuck_exits`)
    stuck: v120::StuckDesk,
    /// Spot markets on which a taker sell was told to wait for FLATTEN ALL's cancels of the
    /// resting sells there (`spot_gate`): the sell is tried again the tick they are confirmed.
    spot_cancel_waits: HashSet<String>,
    /// Refusals for the spot balance in a row, per spot market (`spot_balance_race`).
    spot_race: HashMap<String, u32>,
    /// Orders whose cancel the exchange answered with success while the desk still lists them
    /// (the order stream closes them a moment later, or never on a silent socket): the exchange
    /// holds nothing for them any more, so their tokens count as free (`spot_free`) and a sell
    /// that waited for the cancel goes out (`spot_sells_leaving`).
    cancel_acked: HashSet<u64>,
    /// The exchange's price corridor, and the IOCs that may have to go again inside a narrower
    /// one (`core_v120.rs`).
    band: v120::BandDesk,
    /// what the desk asks the exchange over REST, and how often (see `core_v120.rs`)
    poll: v120::PollDesk,
    alerts: VecDeque<AlertView>,
    alert_seq: u64,
    stats: SessionStats,
    seen_tids: BoundedSet<u64>,
    /// the first fill snapshot of the session is history; later ones (after a reconnect) are not
    fill_history_loaded: bool,
    /// Fills made while KERF was closed, on their way into the journal (`core_journal_gap.rs`).
    missed_fills: journal_gap_desk::Missed,
    /// the user-fill stream delivered its snapshot since the last (re)connect
    fills_snapshot_seen: bool,
    /// the fill stream is known to be complete up to this time
    fills_watermark_ms: u64,
    /// The exchange's time of the newest fill of each market (see `on_account`).
    fill_exchange_ms: HashMap<String, u64>,
    /// Re-sync of fills (live): complete answers held every fill up to this time, the newest fill
    /// they held (0: none yet, the session start counts); the next one starts the overlap before.
    fills_cursor_ms: u64,
    /// The trade ids of the fills a re-sync can read again (see `FillWindow`).
    fill_window: FillWindow,
    /// when the trading socket last delivered anything / each market's book and context
    last_ws_rx_ms: u64,
    book_rx: HashMap<String, u64>,
    ctx_rx: HashMap<String, u64>,
    /// when the mark of a market last came, from any source: the bots' day is judged by a mark of
    /// that day only (`core_bot_ledger.rs`)
    mark_ms: HashMap<String, u64>,
    /// markets whose engines are paused because their market data is stale
    stale: HashSet<String>,
    /// markets whose engines are currently paused (guard or stale data)
    engines_paused: HashSet<String>,
    /// when the trading socket went down (start of the current gap); kept until a complete
    /// re-sync asked for after the socket came back has been applied
    gap_started_ms: Option<u64>,
    /// when the trading socket last connected
    connected_ms: u64,
    resync_inflight: bool,
    resync_wanted: Option<&'static str>,
    resync_due_ms: Option<u64>,
    last_resync_check_ms: u64,
    leftover_stops_noted: bool,
    /// Trigger orders of earlier sessions this session adopted or removed by hand: never adopted
    /// (again), also while the order book still lists them.
    earlier_taken: BoundedSet<Cloid>,
    /// Client ids of the trigger orders this session sent (newest kept).
    placed_triggers: BoundedSet<Cloid>,
    limiter: ActionLimiter,
    /// a book frame of the selected market is waiting to be pushed (throttled)
    book_dirty: bool,
    last_book_push_ms: u64,
    /// no network at all (benchmarks, tests)
    offline: bool,
    /// when each market last filled for this account (an older account snapshot cannot size
    /// a position stop)
    last_fill_by_coin: HashMap<String, u64>,
    /// When the market-data frame currently being processed was read from the socket.
    origin: Option<Instant>,
    /// Learned at runtime: fills of modified orders carried no builder fee.
    modify_strips_builder: bool,
    /// the exchange refused a whole cancel that carried the fast flag: none carries it until the next start
    fast_cancel_off: bool,
    /// non-trading actions may go until then although algorithms work (`core_priority.rs`)
    non_trading_ok_until: u64,
    dms: DmsState,
    /// Markets with a `bbo` subscription: every followed market plus the cross-deployer
    /// alternatives of the selected one (BBO only, for the venue hint).
    bbo_subs: HashSet<String>,
    /// Rolling 5-minute samples per followed market (spread, mark - oracle, depth +-10 bps).
    pulse: HashMap<String, VecDeque<PulsePoint>>,
    last_pulse_ms: u64,
    /// Last 60 s of spreads (bps) for every market with a BBO feed, for a venue hint that does
    /// not flip on a single wide tick.
    spread_samples: HashMap<String, VecDeque<f64>>,

    last_state_ms: u64,
    /// a request changed what the state shows: pushed on the next tick (see `STATE_DIRTY_MIN_MS`)
    state_dirty: bool,
    last_mids_ms: u64,
    last_account_ms: u64,
    last_ctx_ms: u64,
    last_onboarding_ms: u64,
    /// a LIVE core, on the screen or in the background: the room of its exits is nobody else's while it lives
    _exit_room: Option<hl_core::client::ip_weight::ExitRoom>,
    /// when an approval signed in the wallet was last sent to Hyperliquid
    approval_sent_ms: u64,
    /// the account's Volume-Tiered VIP standing as the order path reads it: plain numbers, made
    /// off the hot path (`core_fee_tier`)
    fee_standing: FeeStanding,
    fee_tier: fee_desk::FeeTierState,
    /// what taker orders and stops were sent at, until their fills come (`core_decision`)
    sent: decision_desk::DecisionLog,
    /// which estimate the fills of an order belong to (`core_estimate`)
    estimates: estimate_desk::EstimateLog,
    /// the fees and the savings of the last two days by the hour (`core_today`)
    today: today_desk::TodayLedger,
    /// the desk's own fit of the queue model (`core_queue_fit.rs`)
    queue: queue_fit_desk::QueueDesk,
    last_resync_ms: u64,
    started_ms: u64,

    /// Post-fill markout (+5 s / +30 s) of every fill.
    markout: MarkoutTracker,
    /// The session's fills (bounded), for Export Session CSV.
    fill_journal: VecDeque<FillRecord>,
    /// The account's abstraction mode (`userAbstraction`) and the collateral it leaves.
    account_mode: AccountMode,
    balance: Option<AccountBalance>,
    /// Automation stream and extension modules.
    ext: ExtTx,
    ext_set: Arc<ExtensionSet>,
    /// PAUSE BOTS and the API's state, shared with the API layer (`core_intents.rs`)
    ext_flags: Arc<ExtFlags>,
    /// the tasks the automation API started: fills, state, the hold of PAUSE BOTS
    ext_book: intents_desk::ExtBook,
    /// what the bots of the desk have in flight (`core_bots.rs`)
    bots: bots_desk::BotDesk,
    /// orders whose answer was lost, and what the exchange says of them (`core_order_fate.rs`)
    fates: order_fate_desk::Fates,
    /// `kerf run --headless`: no page push is built while no page listens (`page_attached`)
    quiet: bool,
    rules: RuleEngine,
    last_second_ms: u64,
    /// Markets an extension asked to follow, until when (their books feed the stale-data guard).
    warm: HashMap<String, u64>,
    /// The candle charts the desk connections show (one per tab, one series per market and
    /// interval) and the live candles' push state.
    candles: CandleWatches,
    candle_dirty: bool,
    last_candle_push_ms: u64,
    /// Candles fetched for the automation API (short-lived, bounded) and the requests waiting on
    /// a fetch in flight.
    candle_cache: HashMap<CandleKey, (u64, Arc<Vec<Candle>>)>,
    candle_waiters: CandleWaiters,
    /// the scripts' candle download budget: (tokens, last refill)
    candle_tokens: (f64, u64),
    /// Leverage and margin mode per market: the account's (live) or the simulated one (paper).
    leverage: HashMap<String, LeverageSetting>,
    /// Essential actions held back by the rate guard, sent again when it allows (oldest first).
    deferred: VecDeque<Deferred>,
    /// A held action is being sent again (its refusal was logged already).
    resending_held: bool,
    /// Pairs stopped by the user (CANCEL ALL, an entry order canceled by hand): their entry stays
    /// paused whatever the guard and the stale-data guard do (their close is never held by this).
    pairs_stopped: HashSet<u32>,
    /// The exchange-wide mid of every market (radar and trading socket mids streams) and when it
    /// arrived: the markouts' price when a market's own book cannot be trusted.
    stream_mids: HashMap<String, (f64, u64)>,
    /// Exchange stops refused as "reduce only order would increase position" while the account
    /// snapshot still showed the position open: settled by the next snapshot that reads the
    /// market (a closed position is no alarm, an open one without its stop is). Stop id -> (last
    /// account snapshot asked for when refused, message).
    stop_checks: HashMap<u32, (u64, String)>,
    last_meta_ms: u64,
    /// when the markets on hand were discovered (0: none yet): by this core, or by the core
    /// before it in the process that handed them over (`core_handover`)
    markets_read_ms: u64,
    /// a discovery asked for by `POST /api/markets/refresh` is on its way (`core_v121.rs`)
    markets_refreshing: bool,
    /// when that discovery was asked for: its answer says how long the read took (`read_ms`)
    markets_refresh_asked: Option<Instant>,
    /// when the account's fee rates were last asked for, and last read
    last_fees_ms: u64,
    fees_read_ms: Option<u64>,
    /// When the leverage of a market was last changed and confirmed: a read sent before is stale.
    leverage_changed_ms: HashMap<String, u64>,
    /// Live: as of when the leverage of a market is the account's own by Hyperliquid, read
    /// (`activeAssetData`: the moment it was asked for) or confirmed (`updateLeverage`). A carry
    /// counts the margin of its perp leg at a leverage that is in here, and at no default.
    leverage_known_ms: HashMap<String, u64>,
    /// Live: the last read a carry asked for, by perp: when it was sent, and why it failed if it
    /// did (`None`: answered, or no answer yet).
    leverage_ask: HashMap<String, (u64, Option<String>)>,
    /// Live: how the reads of `leverage_ask` back off while the exchange does not answer.
    leverage_retry: HashMap<String, spot_desk::LeverageRetry>,
    /// Orders the order stream reported closed, and when: a re-sync answer requested before that
    /// moment still lists them. Kept until a re-sync requested after the close has been applied
    /// (bounded by `CLOSED_OIDS_KEEP_MS` and `MAX_CLOSED_OIDS`).
    closed_oids: HashMap<u64, u64>,
    /// Those of `closed_oids` that go on as an order under the same id (a trigger that fired): a read asked for
    /// after that names an order that is there.
    went_on: HashSet<u64>,
    /// Cancels on their way to the exchange: the request and the orders it names.
    cancel_oids: HashMap<(Owner, u64), Vec<u64>>,
    /// Orders the exchange said are canceled or gone while the desk still lists them: (orders, when
    /// to look). If the order stream has not closed them by then, a frame was lost: the account
    /// is read over REST (`cancel_watch_tick`).
    cancel_watch: Vec<(Vec<u64>, u64)>,
    /// Live: the orders on their way to the book, by request id, until the exchange answers. An
    /// order the exchange says rests is in `live_orders` from that answer on, before the order
    /// stream tells of it: CANCEL ALL pressed in between must not miss it.
    placing: HashMap<(Owner, u64), OrderView>,
    /// Requests of `placing` and `placing_more` that CANCEL ALL caught on their way: an order of one
    /// that rests is canceled as soon as the exchange says so.
    cancel_on_rest: HashSet<(Owner, u64)>,
    /// Live: the same for a move (with the order it takes the place of), a batch, a trigger and an
    /// entry sent with its stop and target.
    placing_more: HashMap<(Owner, u64), (Option<u64>, Vec<OrderView>)>,
    /// When this desk learned that an order rests, by its own clock.
    rested_ms: HashMap<u64, u64>,
    /// When a protector last moved a stop: the protectors of a desk share one move a second.
    last_stop_move_ms: u64,
    /// Stop alarms already raised (stop id, text) -> when: the same refusal repeated by the stop's
    /// retries is raised at most once a minute.
    stop_alarms: HashMap<(u32, String), u64>,
    /// Split orders and Passive TWAPs by task id. A task's first venue trades under the task's
    /// id, every other venue under an id of its own, which `venue_owner` maps back.
    routers: BTreeMap<u32, SmartRouter>,
    twaps: BTreeMap<u32, PassiveTwap>,
    /// Conditional entries by engine id (see `core_entry.rs`).
    entries: entries::EntryDesk,
    venue_owner: HashMap<u32, Owner>,
    /// Auto-BE / trailing-stop protectors by market, and the stop move each one waits on:
    /// (stop price, when it was sent).
    protectors: BTreeMap<String, PositionProtector>,
    protect_pending: HashMap<String, tasks::PendingStopMove>,
    /// what the protectors keep in the standing store, and those of an earlier session still to
    /// be put back onto their positions
    protect_saved: protect::SavedProtection,
    /// what was asked about a position before the account was read
    position_waits: protect::PositionWaits,
    /// Protective closes in flight, by request id: to tell a close that left part of the position
    /// open.
    guard_closes: HashMap<u64, GuardClose>,
    /// Live protective closes that filled less than asked, waiting for an account snapshot to tell
    /// whether the position is still open.
    guard_close_checks: Vec<GuardCloseCheck>,
    /// The selected market's last prints and buy / sell delta (ORDER BOOK -> TAPE).
    tape: crate::tape::Tape,
    /// the market data recording on disk (see `recorder`)
    recorder: crate::recorder::Recorder,
    /// the L2 recording of one market, on request (see `core_l2`)
    l2: crate::l2rec::L2Recorder,
    /// reference prices of the selected market on other venues (opt-in)
    reference: reference_desk::RefDesk,
    /// the same perp on Binance, Bybit and OKX (opt-in, see `core_pulse.rs`)
    perp_pulse: pulse_desk::PulseDesk,
    xray: xray_desk::XrayDesk,
    /// the best traders of the public leaderboard (opt-in, see `core_toptraders.rs`)
    top: top_desk::TopDesk,
    /// dossiers of accounts clicked in X-Ray (see `core_dossier.rs`)
    dossiers: dossier_desk::DossierDesk,
    /// the account's fills of the last days, read off the trading thread (see `core_fill_history.rs`)
    fills_desk: fill_history_desk::HistoryDesk,
    /// Tilt Guard: the day's loss limit, the losing streak's cooldown (see `core_tilt.rs`)
    tilt: tilt_desk::TiltDesk,
    /// the HIP-3 line of the ticket
    hip3: hip3_desk::Hip3Desk,
    /// what agents proposed and what became of it (`core_proposals.rs`)
    proposals: proposals_desk::ProposalDesk,
    /// `kerf-theme.toml` next to the config: what the desk shows of it (`core_theme.rs`)
    theme: crate::theme::Watcher,
    /// set while the desk re-places an order it already had (a moved grid): not a new entry
    tilt_bypass: bool,
    micro: micro_desk::MicroDesk,
    /// the no-code rules (see `core_rules.rs`)
    rule_book: rules_desk::RulesDesk,
    /// Crash Mode: the rate of market data, the slowed pushes (see `core_crash.rs`)
    crash: crash_desk::CrashDesk,
    /// FLATTEN ALL's policy and what its last run left (`core_flatten.rs`)
    flat: flatten_desk::FlattenDesk,
    /// the leading markets the rules read on other venues (see `core_reference.rs`)
    leaders: reference_desk::LeaderDesk,
    /// the hold the Anti-Snipe actions put on the passive engines (see `core_snipe.rs`)
    anti_snipe: snipe_desk::AntiSnipe,
    /// the kill switch's epoch, barrier and check against the exchange (see `core_panic.rs`)
    panic: panic_desk::PanicDesk,
    /// the watchdog of a connection that is open and silent (see `core_panic.rs`)
    watchdog: panic_desk::FeedWatchdog,
    /// the liveness of BTC's `bbo` on the trading socket (the watchdog's second contour)
    beacon: panic_desk::Beacon,
    /// headlines sent to the desk (News-to-Trade, opt-in)
    news: news_desk::NewsDesk,
    /// markets followed because an MCP call asked about them, until when
    mcp_follow: HashMap<String, u64>,
    /// Keep Awake (see `keep_awake.rs`): held while this core runs
    keep_awake: crate::keep_awake::KeepAwake,
    /// price alerts (see `core_alerts.rs`), and whether the saved ones were read back
    price_alerts: Vec<alerts::PriceAlert>,
    alerts_restored: bool,
    last_tape_push_ms: u64,
    /// Paper: the newest print each market's trade stream delivered, its time and trade ids (see
    /// `fresh_prints`).
    paper_prints: HashMap<String, (u64, Vec<u64>)>,
    /// The Execution Journal of this network, mode and account, next to the config. `None` for an
    /// offline core that was not given one (tests, benchmarks).
    journal: Option<crate::journal::Journal>,
    disk_trouble: disk_desk::DiskTrouble,
    /// What the desk was told to keep doing and only it knows about (see `crate::standing`), kept
    /// next to the journal. In memory only for an offline core.
    standing: crate::standing::StandingStore,
    /// Paper: the realized PnL of each fill, from the session's own positions.
    journal_pnl: crate::journal::RealizedPnl,
    /// What the fills of each market closed and paid since this core began (`ApiRequest::MarketResult`).
    market_results: HashMap<String, MarketSettled>,
    /// Live: the exchange's `closedPnl` of the fill being routed right now.
    incoming_closed_pnl: Option<f64>,
    /// Tasks already written to the journal as finished.
    journaled: BoundedSet<u32>,
    /// the Smart Maker tasks of the session for the scorecard, and those already counted in it
    maker_tally: hl_engines::savings::MakerTally,
    maker_tallied: BoundedSet<u32>,
    /// 1-click limit orders being moved on the chart, by the request id of their cancel.
    limit_moves: HashMap<u64, tasks::LimitMove>,
    /// When the spot contexts were last read over REST.
    last_spot_ms: u64,
    /// The hourly funding of every perp linked to a spot pair, once a minute (the carry average).
    funding_samples: HashMap<String, VecDeque<f64>>,
    last_funding_sample_ms: u64,
    /// The average of the last day of settled hourly funding of those perps (`fundingHistory`),
    /// read at start and every hour: the carry average without waiting for samples.
    funding_history: HashMap<String, f64>,
    last_funding_history_ms: u64,
    funding_history_inflight: bool,
    /// perps whose history was asked for on its own, ahead of the round (a carry was previewed)
    funding_history_asked: HashSet<String>,
    /// Funding payments: read, booked once and split between the pairs (see `funding_desk`).
    funding: funding_desk::FundingDesk,
    /// Live: when a fill of each spot pair last arrived. A balance read requested before it may not
    /// show it yet, so a sell of those tokens waits for the next one (see `spot_gate`).
    spot_fill_ms: HashMap<String, u64>,
    /// When the balance on hand was requested.
    balance_requested_ms: u64,
    /// Replaced by a switch: nothing more goes to the browser (see `ApiRequest::MuteUi`).
    ui_muted: bool,
    /// where this desk records the network's market data while it is the one on screen
    recording_dir: Option<std::path::PathBuf>,
    /// KERF Script histories by market and interval, and the requests waiting on a download
    script_histories: HashMap<script_data::ScriptKey, script_data::ScriptHistory>,
    script_waiters: HashMap<script_data::ScriptKey, Vec<(usize, Reply)>>,
    /// while a copier follows this desk: the positions its paper fills are counted from
    copy_ledger: Option<HashMap<String, Decimal>>,
    /// what this account made or lost since the UTC day began, for the group's loss limit
    day_ledger: copy_desk::DayLedger,
    /// the fills offered to a copier (`CoreHandle::copy` subscribes)
    copy_tx: broadcast::Sender<copy_desk::CopyFill>,
    /// `startPosition` of the exchange fill being routed (live)
    incoming_start_position: Option<Decimal>,
    /// what else the exchange wrote on that fill (`dir`, `hash`, the fee's token)
    incoming_hl: Option<bots_desk::HlIncoming>,
    /// (v1.2.2) what a follower desk knows of its position beyond the account snapshot, and the
    /// copied closes it still owes
    copy_book: copy_desk::CopyBook,
    /// the stops of a strategy's entries that wait for the first fill, with the time the entry was sent
    unfilled_stops: HashMap<u32, u64>,
    /// (v1.2.3) the exchange's clock as its frames show it, and how `expiresAfter` has fared
    expiry: expiry_desk::ExpiryState,
}

/// FLATTEN ALL after the press: the sweeps still to come, and the markets left to pairs that were
/// still closing at the last sweep.
#[derive(Debug)]
struct Flatten {
    started_ms: u64,
    /// wall-clock times of the sweeps still to come
    sweeps: Vec<u64>,
    /// markets with a position that a pair was still closing
    held: HashSet<String>,
    /// when `held` was last looked at
    looked_ms: u64,
    /// markets a sweep sent a closing order for, and when (see `FLATTEN_RECHECK_MS`)
    closing: HashMap<String, u64>,
    /// closes of this run the exchange has not answered yet: the request, its market, when it
    /// was sent (see `FLATTEN_ANSWER_WAIT_MS`) and the closing round it went with (`sends`)
    unanswered: HashMap<u64, (String, u64, u32)>,
    /// (v1.2.2) sweeps of this run that sent a close, the ones given back included
    sends: u32,
    /// (v1.2.2) the latest of them that was given back: a close of it never reached the book
    /// (HTTP 429, or the rate guard's own refusal while the exchange pushes back)
    refunded: u32,
    /// (v1.2.2) closes of this run the exchange answered with HTTP 429
    refused_429: u32,
    /// the slippage cap of every closing round, in bps (`core_flatten.rs`)
    caps_bps: Vec<f64>,
    /// The price every cap of this run is measured from, per market: the touch when the first
    /// closing round went out. Later rounds do not follow the book down: 3 % is 3 % from here.
    anchors: HashMap<String, Decimal>,
    /// closing rounds sent so far; once all are spent the next sweep is the verdict
    step: usize,
    /// "FLATTEN ALL" or "FORCE FLATTEN"
    reason: &'static str,
    /// the first closing round went out
    first_done: bool,
    /// when the account first showed no position after a closing round, in ms from the press
    flat_ms: Option<u64>,
    /// markets whose close the exchange refused as below its $10 minimum: nothing more is sent
    /// for them in this run (see `flatten_verdict`)
    dust: HashSet<String>,
    /// when the account was last asked for again because a dex had not been read since the
    /// press (`core_v121.rs`); 0: never
    unread_asked_ms: u64,
    /// the moment the wait for a fresh snapshot is measured from (`FLATTEN_STALE_MS`): the press,
    /// or later while the run stays open for a dex that has not been read (`core_v121.rs`)
    stale_from_ms: u64,
    /// (v1.2.2) every position this run sent a close for, as it stood when the first close went:
    /// the market and the signed size. What the answer of the press reports (`core_v122.rs`).
    found: Vec<(String, Decimal)>,
}

/// A protective close in flight: the size it asks for (never more than the position known when
/// it was sent), its side, when it was sent.
#[derive(Debug, Clone, Copy)]
struct GuardClose {
    asked: Decimal,
    is_buy: bool,
    sent_ms: u64,
}

/// A live protective close that filled less than asked: the next account snapshot requested after
/// it (`after_seq`) that reads the market decides whether part of the position is still open.
#[derive(Debug, Clone)]
struct GuardCloseCheck {
    coin: String,
    is_buy: bool,
    filled: Decimal,
    asked: Decimal,
    after_seq: u64,
}

impl Core {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<CoreMsg>) {
        // The task may move between threads at every await: the session tag is set again before
        // each message, which is then handled to the end on one thread (no await in between).
        hl_engines::set_cloid_session(self.cloid_tag);
        self.start();
        let mut tick = tokio::time::interval(Duration::from_millis(TICK_MS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // What the desk is asked to do goes before the market data queued ahead of it, and the
        // clock keeps running through a backlog (`core_crash.rs`).
        let mut inbox = crash_desk::Inbox::default();
        let mut last_tick = Instant::now();
        let mut worked = 0u32;
        loop {
            let message = match inbox.next(&mut rx) {
                Some(message) => {
                    if !inbox.is_empty() && last_tick.elapsed() >= Duration::from_millis(TICK_MS) {
                        hl_engines::set_cloid_session(self.cloid_tag);
                        self.on_tick();
                        last_tick = Instant::now();
                        tick.reset();
                    }
                    worked += 1;
                    if worked.is_multiple_of(64) {
                        tokio::task::yield_now().await;
                    }
                    // snapshots passed over under a deep backlog are part of the storm all the same
                    let skipped = inbox.take_skipped();
                    if skipped > 0 {
                        self.crash.note(now_ms(), skipped);
                    }
                    message
                }
                None => {
                    worked = 0;
                    tokio::select! {
                        message = rx.recv() => match message {
                            Some(message) => message,
                            None => break,
                        },
                        _ = tick.tick() => {
                            hl_engines::set_cloid_session(self.cloid_tag);
                            self.on_tick();
                            last_tick = Instant::now();
                            continue;
                        }
                    }
                }
            };
            if matches!(message, CoreMsg::Shutdown) {
                break;
            }
            hl_engines::set_cloid_session(self.cloid_tag);
            self.handle(message);
        }
        hl_engines::set_cloid_session(self.cloid_tag);
        for line in self.held_actions() {
            tracing::warn!("core stopped: dropped an action still held by the rate guard: {line}");
        }
        // tasks stopped by QUIT ENGINE end within the last second: written before the core goes
        self.journal_finished_tasks(now_ms());
        self.proposals_stop(now_ms());
        self.funding_flush();
        // the core after this one in the process takes the markets as this one leaves them (a
        // fee tier or a lot size read since the discovery included), under the discovery's time
        if self.markets_read_ms != 0 && !self.offline {
            handover::keep_markets(&self.handover_key(), &self.universe, self.markets_read_ms);
        }
        self.keep_charts(now_ms());
        self.disarm_dms_on_exit().await;
        // the core after this one (if any) takes the lists of markets this one read moments ago (a discovery cut short by the stop)
        self.client.hand_over();
        tracing::info!("core for {} stopped", self.network);
    }

    /// Clean exit: nothing of ours rests any more, so the switch must not fire later and cancel
    /// orders the user placed elsewhere (it also counts toward the exchange's 10 triggers a day).
    /// An order of a bot that could not be taken off is what the switch is for: then it stays.
    async fn disarm_dms_on_exit(&mut self) {
        let left = self.bot_opening_orders().len();
        if self.exec_mode == ExecMode::Live && left > 0 {
            let armed = if self.dms.armed_until.is_some() {
                "the dead man's switch is left on Hyperliquid and cancels them within 35 s"
            } else {
                "cancel them on Hyperliquid"
            };
            tracing::warn!("{left} order(s) of bots may still rest: {armed}");
            return;
        }
        if self.exec_mode != ExecMode::Live
            || (self.dms.armed_until.is_none() && !self.dms.inflight)
        {
            return;
        }
        let Some(agent) = self.agent.clone() else {
            return;
        };
        let action = Action::ScheduleCancel { time: None };
        match tokio::time::timeout(
            Duration::from_secs(3),
            self.client
                .exchange_for(&agent, &action, self.vault.as_ref()),
        )
        .await
        {
            Ok(Ok(_)) => tracing::info!("dead man's switch disarmed"),
            Ok(Err(e)) => tracing::warn!("could not disarm the dead man's switch: {e}"),
            Err(_) => tracing::warn!("timed out disarming the dead man's switch"),
        }
    }

    fn start(&mut self) {
        tracing::info!(
            "core starting: network={} mode={:?}",
            self.network,
            self.exec_mode
        );
        // Stream clients stay connected across a network or mode switch: tell them what changed.
        self.ext_event(
            "session",
            json!({ "network": self.network, "exec_mode": self.exec_mode }),
        );
        if self.offline {
            // No network behind this core (tests): nothing to subscribe or discover.
            self.push_hello();
            return;
        }
        // Marks and mids of every market on every dex, about once a second, in one stream.
        self.ws_radar.subscribe(Subscription::FastAssetCtxs);
        // The contexts of every market on every dex - mark, oracle, funding, open interest, volume -
        // in one documented stream: a snapshot, then what changed every few seconds (`core_feed.rs`).
        self.ws_radar.subscribe(Subscription::Pac);
        // The beacon of the trading socket: BTC's best bid / offer, a stream of small frames that
        // never rests on a live exchange, so its silence behind live pongs is a stalled feed and
        // not a quiet pair (`core_panic.rs`). Never `allMids` here: its 26 KB frames would stand
        // in front of the account's own events on this connection.
        self.ws.subscribe(Subscription::Bbo {
            coin: panic_desk::BEACON_COIN.to_string(),
        });
        if let Some(user) = self.user {
            self.ws.subscribe(Subscription::OrderUpdates {
                user: user.to_hex(),
            });
            self.ws.subscribe(Subscription::UserFills {
                user: user.to_hex(),
            });
            // a paper desk books the paper exchange's funding, not the account's
            if self.exec_mode == ExecMode::Live {
                self.ws.subscribe(Subscription::UserFundings {
                    user: user.to_hex(),
                });
            }
        }
        let (client, tx) = (self.client.clone(), self.tx.clone());
        // What the core before this one in the process read moments ago (the LIVE lock was opened
        // or closed, a setting restarted the core) is not asked for again: see `core_handover`.
        let now = now_ms();
        let key = self.handover_key();
        let markets = handover::markets(&key, now)
            .or_else(|| handover::markets_of_another_account(&key, now));
        let discover = markets.is_none();
        // The clock is read beside the markets, not before them: the first prices wait for the
        // main dex alone (`core_discovery.rs`).
        self.clock_asked_ms = Some(now);
        tokio::spawn(async move {
            if let Ok(rtt) = client.ping().await {
                let _ = tx.send(CoreMsg::ApiPing(rtt));
            }
            // on the connection the ping just warmed: the round trip is one request, not a handshake
            let _ = tx.send(match client.clock_skew().await {
                Ok((skew_ms, rtt_ms)) => CoreMsg::ClockSkew { skew_ms, rtt_ms },
                Err(_) => CoreMsg::ClockUnread,
            });
        });
        if discover {
            self.spawn_discovery(Duration::ZERO);
        }
        let (agent, builder) = self.onboarding_asked_for();
        match handover::onboarding(&key, agent, builder, now) {
            Some((read, read_ms)) => {
                tracing::info!(
                    "the account's role and approvals were read {} s ago by the core before this one: not asked for again",
                    now.saturating_sub(read_ms) / 1_000
                );
                self.last_onboarding_ms = read_ms;
                self.handle(CoreMsg::Onboarding {
                    agent_approved: read.agent_approved,
                    approved_tenths: read.approved_tenths,
                    role: Some(read.role),
                    mode: Some(read.mode),
                });
            }
            None => self.refresh_onboarding(),
        }
        self.fee_tier_start();
        self.push_hello();
        self.push_extensions();
        if let Some((universe, read_ms)) = markets {
            tracing::info!(
                "the markets were read {} s ago by the core before this one: not asked for again",
                now.saturating_sub(read_ms) / 1_000
            );
            self.on_universe_read(universe, read_ms);
            // taken from another account's core: this account's own rates are asked for now
            if !self.universe.user_fees_known {
                self.last_fees_ms = now;
                self.refresh_user_fees();
            }
        }
    }

    /// Whose reads the core after this one in the process may take as its own.
    fn handover_key(&self) -> handover::Key {
        handover::Key {
            host: self.client.host(),
            user: self.user,
            featured: self.cfg.featured_dexs.clone(),
        }
    }

    /// The agent whose approval and the builder whose fee an onboarding round asks about.
    fn onboarding_asked_for(&self) -> (Option<Address>, Option<Address>) {
        (
            self.agent.as_ref().map(|a| a.address()),
            self.builder.address.filter(|_| self.builder.is_active()),
        )
    }

    fn handle(&mut self, message: CoreMsg) {
        match message {
            CoreMsg::Ws(mut message) => {
                // a sandbox that plays a tape has that market from the tape only
                if let Some(tape) = crate::replay_tape::active() {
                    if tape.hides(&mut message.event) {
                        return;
                    }
                }
                self.origin = Some(message.recv_at);
                self.on_ws(message.event);
                self.origin = None;
            }
            CoreMsg::Tape(message) => {
                self.origin = Some(message.recv_at);
                self.on_ws(message.event);
                self.origin = None;
            }
            CoreMsg::WsCoarse(mut message) => {
                if crate::replay_tape::active().is_some_and(|tape| tape.hides(&mut message.event)) {
                    return;
                }
                if let WsEvent::Book(book) = message.event {
                    let commands = self.guard.on_book(&book, now_ms());
                    self.run_guard(commands);
                }
            }
            CoreMsg::WsRadar(message) => self.on_ws_radar(message.event),
            CoreMsg::Resync(snapshot) => self.on_resync(snapshot),
            CoreMsg::ResyncPart(snapshot) => {
                // (what is on its way still is, and what is asked for behind it waits for it)
                let (wanted, flying) = (self.resync_wanted.take(), self.resync_inflight);
                self.on_resync(snapshot);
                self.resync_inflight = flying;
                self.resync_wanted = wanted;
            }
            CoreMsg::MissedFills(read) => self.missed_fills_read(read, now_ms()),
            CoreMsg::BotPast(past) => self.bot_past(past),
            CoreMsg::BotExitRead(read) => self.bot_exit_read(read),
            CoreMsg::OrderFate(fate) => self.on_order_fate(fate),
            CoreMsg::Exec(done) => self.on_exec_done(done),
            CoreMsg::PaperFill(fill) => self.route_fill(fill),
            CoreMsg::PaperFinal(last) => self.route_paper_finals(vec![last]),
            CoreMsg::Reference(event) => self.on_reference(event),
            CoreMsg::Pulse(event) => self.on_pulse(event),
            CoreMsg::Leader(event) => self.on_leader(event),
            CoreMsg::Xray { request, answer } => self.on_xray_answer(request, answer),
            CoreMsg::TopBoard(result) => self.on_top_board(result),
            CoreMsg::TopRead { address, answer } => self.on_top_read(address, answer),
            CoreMsg::TopLive => self.on_top_live(),
            CoreMsg::Dossier { address, part } => self.on_dossier_part(address, part),
            CoreMsg::FillHistory { account, read } => self.on_fill_history(account, read),
            // What needs a perp is refused on a spot pair before anything starts.
            CoreMsg::Api(ApiRequest::Stamped { epoch, inner }, reply) => {
                match self.panic_stamp(epoch, *inner) {
                    // a copied order decided before the switch keeps the part that closes
                    Ok((ApiRequest::CopyOrder(params), true)) => {
                        let answer = self
                            .copy_order(&params, now_ms(), true)
                            .map_err(|error| self.shown(error));
                        let _ = reply.send(answer);
                    }
                    Ok((ApiRequest::CopyFollow(params), true)) => {
                        let answer = self
                            .copy_follow(&params, now_ms(), true)
                            .map_err(|error| self.shown(error));
                        let _ = reply.send(answer);
                    }
                    Ok((request, _)) => self.handle(CoreMsg::Api(request, reply)),
                    Err(why) => {
                        let _ = reply.send(Err(why));
                    }
                }
            }
            CoreMsg::PanicSweep(snapshot) => self.on_panic_sweep(snapshot),
            CoreMsg::Api(request, reply) if self.request_refusal(&request).is_some() => {
                let _ = reply.send(Err(self.request_refusal(&request).unwrap_or_default()));
            }
            CoreMsg::Api(ApiRequest::BotInfo { grant, body }, reply) => {
                self.bot_info(grant, body, reply)
            }
            CoreMsg::Api(
                ApiRequest::BotAction {
                    grant,
                    action,
                    cap_usd,
                    request,
                },
                reply,
            ) => self.bot_action_of(grant, action, cap_usd, request, reply),
            // Requests answered after a round trip carry their reply along; the rest answer now.
            CoreMsg::Api(
                ApiRequest::SetLeverage {
                    coin,
                    leverage,
                    cross,
                },
                reply,
            ) if self.exec_mode == ExecMode::Live => {
                self.set_leverage_live(coin, leverage, cross, reply);
            }
            CoreMsg::Api(
                ApiRequest::Candles {
                    coin,
                    interval,
                    limit,
                },
                reply,
            ) => self.candles_request(coin, interval, limit, reply),
            CoreMsg::Api(
                ApiRequest::ScriptData {
                    coin,
                    interval,
                    count,
                },
                reply,
            ) => self.script_data(coin, interval, count, reply),
            CoreMsg::ScriptHistory { key, result } => self.on_script_history(key, result),
            CoreMsg::Api(ApiRequest::ReferralApply { code }, reply) => {
                self.referral_apply(code, reply)
            }
            CoreMsg::Api(ApiRequest::AccountsOverview, reply) => self.accounts_overview(reply),
            CoreMsg::Api(ApiRequest::DayPnl, reply) => self.day_pnl_request(reply),
            CoreMsg::Api(ApiRequest::CostToday { start_h }, reply) => {
                self.cost_today_request(start_h, reply)
            }
            CoreMsg::Api(ApiRequest::SubAccounts { master }, reply) => {
                self.sub_accounts(master, reply)
            }
            CoreMsg::Api(ApiRequest::AccountPreview { address }, reply) => {
                self.account_preview(address, reply)
            }
            CoreMsg::Api(ApiRequest::OnboardingCheck, reply) => self.onboarding_check(reply),
            CoreMsg::Api(ApiRequest::LiveReadiness, reply) => self.live_readiness(reply),
            CoreMsg::Api(ApiRequest::RefreshMarkets, reply) => self.markets_refresh(reply),
            CoreMsg::Api(request, reply) if self.waits_for_position(&request) => {
                self.wait_for_position(request, reply, now_ms());
            }
            CoreMsg::Api(request, reply) => {
                // a refusal is read by a person: a spot pair by its name
                let answer = self.on_api(request).map_err(|error| self.shown(error));
                let _ = reply.send(answer);
            }
            CoreMsg::CandlesFetched {
                coin,
                interval,
                result,
            } => self.on_script_candles(coin, interval, result),
            CoreMsg::ChartRead(read) => self.on_chart_read(read),
            CoreMsg::LeverageRead {
                coin,
                setting,
                requested_ms,
            } => {
                // it was answered: whatever kept the last read from an answer is over
                if let Some(ask) = self.leverage_ask.get_mut(&coin) {
                    ask.1 = None;
                }
                self.leverage_retry.remove(&coin);
                // A read sent before the last confirmed change still shows the old leverage; so
                // does one sent before the read the desk already holds.
                if self
                    .leverage_changed_ms
                    .get(&coin)
                    .is_none_or(|changed| *changed < requested_ms)
                    && self
                        .leverage_known_ms
                        .get(&coin)
                        .is_none_or(|known| *known <= requested_ms)
                {
                    self.leverage_known_ms.insert(coin.clone(), requested_ms);
                    self.leverage.insert(coin, setting);
                }
            }
            CoreMsg::LeverageUnread {
                coin,
                error,
                rate_limited,
            } => {
                self.leverage_retry
                    .entry(coin.clone())
                    .or_default()
                    .rate_limited = rate_limited;
                self.leverage_ask.entry(coin).or_insert((now_ms(), None)).1 = Some(error);
            }
            CoreMsg::LeverageDone {
                coin,
                requested,
                result,
                sign_us,
                reply,
            } => {
                let label = format!(
                    "{}x {}",
                    requested.value,
                    if requested.cross { "cross" } else { "isolated" }
                );
                let timing = Timing {
                    sign_us,
                    ack_ms: result.as_ref().ok().copied(),
                    ..Timing::default()
                };
                match result {
                    Ok(_) => {
                        self.limiter.on_accepted(now_ms());
                        self.leverage.insert(coin.clone(), requested);
                        self.leverage_changed_ms.insert(coin.clone(), now_ms());
                        self.leverage_known_ms.insert(coin.clone(), now_ms());
                        self.log_exec(
                            "manual",
                            "leverage",
                            &coin,
                            format!("updateLeverage {label}"),
                            "accepted".into(),
                            true,
                            timing,
                        );
                        let _ = reply.send(Ok(json!({ "coin": coin, "leverage": requested.value, "cross": requested.cross, "simulated": false })));
                    }
                    Err(error) => {
                        self.log_exec(
                            "manual",
                            "leverage",
                            &coin,
                            format!("updateLeverage {label}"),
                            error.clone(),
                            false,
                            timing,
                        );
                        let _ = reply.send(Err(format!(
                            "Hyperliquid refused the leverage change: {error}"
                        )));
                    }
                }
            }
            CoreMsg::UniverseLoaded(Ok(universe)) => self.on_universe(universe),
            CoreMsg::UniverseLoaded(Err(error)) => {
                tracing::error!("market discovery failed: {error}");
                let words = discovery_desk::no_markets_words(&error, &self.client.host());
                // it is asked again every few seconds: the same answer is said once
                if self.universe_error.as_deref() != Some(&words) {
                    self.universe_error = Some(words.clone());
                    self.alert(AlertLevel::Critical, "", words);
                    self.push_hello();
                }
                // Try again shortly.
                if !self.offline {
                    self.spawn_discovery(Duration::from_secs(5));
                }
            }
            CoreMsg::UniversePart(part) => self.on_universe_part(*part),
            CoreMsg::UniverseDone => self.on_universe_done(),
            CoreMsg::MetaRefreshed(markets) => self.on_meta_refreshed(markets),
            CoreMsg::MarketsRefreshed { result, reply } => self.on_markets_refreshed(result, reply),
            CoreMsg::UserFees(fees) => self.on_user_fees(fees),
            CoreMsg::SpotCtxs(ctxs) => self.on_spot_ctxs(ctxs),
            CoreMsg::FundingHistory(averages) => self.on_funding_history(averages),
            CoreMsg::FundingHistoryOf(perp, average) => self.on_funding_history_of(perp, average),
            CoreMsg::FundingPage(page) => self.on_funding_page(page),
            CoreMsg::CumFunding(read) => {
                // what each open position has paid in funding since it was opened: BE counts it
                for (coin, cum) in &read.positions {
                    self.funding_since_open
                        .insert(coin.clone(), to_f64(cum.since_open));
                }
                let open: HashSet<String> =
                    self.open_positions().into_iter().map(|(c, _)| c).collect();
                self.funding_since_open
                    .retain(|coin, _| open.contains(coin));
                self.funding_cross_check(&read)
            }
            CoreMsg::Hip3About(coin, about) => self.hip3_about(coin, about),
            CoreMsg::Ctxs(ctxs) => {
                let now = now_ms();
                for (coin, ctx) in ctxs {
                    if let Some(market) = self.universe.get_mut(&coin) {
                        market.ctx = Some(ctx);
                    }
                    note_mark(&mut self.mark_ms, &coin, now);
                    self.ctx_extras_ms.insert(coin.clone(), now);
                    self.radar.on_ctx(&coin, &ctx, false, now);
                }
                self.markets_dirty = true;
            }
            CoreMsg::Account(update) => self.on_account(update),
            CoreMsg::AddressBudget(budget) => self.on_address_budget(budget),
            CoreMsg::FeeTier { result, reply } => self.on_fee_tier(result, reply),
            CoreMsg::FeeTierRefused { reply, words } => self.on_fee_tier_refused(reply, words),
            CoreMsg::Theme(probe) => self.on_theme_probe(*probe, now_ms()),
            CoreMsg::Onboarding {
                agent_approved,
                approved_tenths,
                role,
                mode,
            } => {
                // The agent is approved again (a read asked for after the refusal): sending resumes.
                // The engines stay as they are; RESUME BOTS is the person's.
                if agent_approved == Some(true)
                    && self
                        .agent_gone_ms
                        .is_some_and(|at| self.last_onboarding_ms > at + AGENT_RECHECK_GAP_MS)
                {
                    self.agent_gone_ms = None;
                    self.alert(
                        AlertLevel::Info,
                        "",
                        "the agent wallet is approved on Hyperliquid again: orders are sent again"
                            .into(),
                    );
                    self.state_dirty = true;
                }
                self.agent_approved = agent_approved;
                self.approved_tenths = approved_tenths;
                if let Some(mode) = mode {
                    if mode != self.account_mode {
                        self.account_mode = mode;
                        self.last_account_ms = 0; // read the balances the way this mode keeps them
                        self.poll.full_account_wanted = true;
                    }
                }
                if let Some(role) = role {
                    self.account_role = role;
                    self.vault = match role {
                        AccountRole::SubAccount { .. } => self.user,
                        _ => None,
                    };
                }
                // every part read and in order: the core after this one in the process takes
                // them as read for two minutes (`core_handover`); anything else it asks itself
                if !self.offline {
                    let key = self.handover_key();
                    let (agent, builder) = self.onboarding_asked_for();
                    match (role, mode) {
                        (Some(role), Some(mode)) if self.onboarding_settled() => {
                            let read = handover::Onboarding {
                                agent,
                                builder,
                                agent_approved,
                                approved_tenths,
                                role,
                                mode,
                            };
                            handover::keep_onboarding(&key, read, self.last_onboarding_ms);
                        }
                        _ => handover::forget_onboarding(&key),
                    }
                }
                self.push_hello();
            }
            CoreMsg::ApiPing(rtt) => {
                self.api_rtt_ms = Some(rtt);
                self.rtt.note_api(now_ms(), rtt);
            }
            CoreMsg::BuilderDropped { coin, reason } => self.on_builder_dropped(&coin, reason),
            CoreMsg::ZeroCodeRefused { coin, reason } => self.on_zero_code_refused(&coin, reason),
            CoreMsg::FastCancelRefused {
                coin,
                reason,
                whole,
            } => self.on_fast_cancel_refused(&coin, reason, whole),
            CoreMsg::QueueHistory(rows) => self.queue_history_in(rows, now_ms()),
            CoreMsg::ClockSkew { skew_ms, rtt_ms } => self.on_clock_skew(skew_ms, rtt_ms),
            CoreMsg::ClockUnread => self.clock_asked_ms = None,
            CoreMsg::ExpiryAnswer {
                expired,
                coin,
                message,
            } => self.on_expiry_answer(expired, &coin, &message),
            CoreMsg::DmsAck {
                until,
                error,
                ack_ms,
            } => match self.dms.on_ack(until, error.clone()) {
                DmsAckEffect::Accepted { announce } => {
                    if announce {
                        let text = match until {
                            Some(_) => {
                                "dead man's switch armed (scheduleCancel, renewed every 10 s)"
                                    .to_string()
                            }
                            None => "dead man's switch disarmed".to_string(),
                        };
                        let timing = Timing {
                            ack_ms: Some(ack_ms),
                            ..Timing::default()
                        };
                        self.log_exec("dms", "dms", "", text, "accepted".into(), true, timing);
                    }
                }
                DmsAckEffect::VolumeGate => {
                    // Not an error: Hyperliquid offers scheduleCancel from $1M of volume. Say it
                    // once, stop asking, and rely on the local cancel-on-exit.
                    let text = format!("exchange-side dead man's switch (scheduleCancel) {DMS_REQUIREMENT} - local cancel-on-exit stays active");
                    self.log_exec(
                        "dms",
                        "dms",
                        "",
                        text,
                        error.unwrap_or_default(),
                        true,
                        Timing::default(),
                    );
                    self.alert(AlertLevel::Info, "", format!("Dead man's switch: scheduleCancel {DMS_REQUIREMENT}. Local cancel-on-exit remains active."));
                }
                DmsAckEffect::Refused { repeated } => {
                    let message = error.unwrap_or_default();
                    if !repeated {
                        self.alert(
                            AlertLevel::Critical,
                            "",
                            format!("dead man's switch not accepted: {message}"),
                        );
                        self.log_exec(
                            "dms",
                            "dms",
                            "",
                            "scheduleCancel".into(),
                            message,
                            false,
                            Timing::default(),
                        );
                    }
                }
            },
            CoreMsg::Shutdown => {}
        }
    }

    fn on_universe(&mut self, universe: Universe) {
        let now = now_ms();
        if !self.offline {
            handover::keep_markets(&self.handover_key(), &universe, now);
        }
        self.on_universe_read(universe, now);
    }

    /// The markets as the exchange listed them at `read_ms`: just now (a discovery), or when the
    /// core before this one in the process read them (`core_handover`). The periodic reads of
    /// their metadata and of the account's fee rates count from that moment.
    fn on_universe_read(&mut self, universe: Universe, read_ms: u64) {
        let hip3 = universe.markets.iter().filter(|m| m.is_hip3).count();
        tracing::info!(
            "discovered {} markets ({} HIP-3) across {} loaded dex(s)",
            universe.markets.len(),
            hip3,
            universe.loaded_dexs().len()
        );
        self.universe = universe;
        crate::bots::note_markets(&self.universe);
        self.markets_read_ms = read_ms;
        // the discovery read the premium and the impact prices with the rest of each context
        for market in self.universe.markets.iter().filter(|m| m.ctx.is_some()) {
            self.ctx_extras_ms.insert(market.coin.clone(), read_ms);
        }
        self.last_meta_ms = self.last_meta_ms.min(read_ms);
        self.last_fees_ms = self.last_fees_ms.min(read_ms);
        if self.universe.user_fees_known {
            self.fees_read_ms = Some(read_ms);
        }
        // testnet spot and perp prices are unrelated: carries link by ticker there, never on mainnet
        self.universe.carry_link_by_ticker = !self.network.is_mainnet();
        self.universe.link_carry();
        self.universe_error = None;
        // a discovery still on its way (the start's, read in parts) has nothing left to add
        self.discovery_taken_whole();
        self.rebuild_radar();
        self.restore_entries(now_ms());
        self.restore_icebergs(now_ms());
        self.restore_alerts();
        self.copied_restore();
        // (a dead market is traded for BTC once, a few seconds in: `core_start_market.rs`)
        self.pick_start_market();
        self.resync_subscriptions();
        // Live: the exchange's view of the account (orders, recent fills) before anything else -
        // this also clears what an earlier session may have left behind.
        self.resync_at_start();
        self.push_hello();
        self.push_markets();
        self.push_pulse_init();
    }

    /// (Re)builds the radar from the universe: every live market, seeded with the contexts the
    /// discovery request already returned, so the radar has rows from the first second.
    fn rebuild_radar(&mut self) {
        let now = now_ms();
        let markets: Vec<RadarMarket> = self
            .universe
            .markets
            .iter()
            .filter(|m| !m.is_delisted && !m.is_spot())
            .map(|m| RadarMarket {
                coin: m.coin.clone(),
                dex: m.dex.clone(),
                hip3: m.is_hip3,
                growth_mode: m.growth_mode,
                taker_fee: m.fees.taker,
                collateral: m.collateral_token,
                // ISO / ADL is a HIP-3 matter: the validator perps' liquidator vault backstops
                // isolated positions too; a HIP-3 dex's backstop takes cross-margin markets only.
                isolated_only: m.is_hip3 && m.isolated_only(),
                oi_cap_usd: m.oi_cap_usd,
            })
            .collect();
        self.radar = Radar::new(markets);
        for market in self
            .universe
            .markets
            .iter()
            .filter(|m| !m.is_delisted && !m.is_spot())
        {
            if let Some(ctx) = market.ctx {
                self.radar.on_ctx(&market.coin, &ctx, false, now);
            }
            if let Some(mid) = self.mids.get(&market.coin) {
                self.radar.on_fast(&market.coin, Some(*mid), now);
            }
        }
        self.dex_layouts = self
            .universe
            .loaded_dexs()
            .iter()
            .map(|dex| (dex.clone(), self.universe.dex_layout(dex)))
            .collect();
        // The one optional enrichment: the `assetCtxs` stream of every dex that still lists
        // something (about every 20 s) carries the premium and the impact prices `pac` has not.
        // Only those are taken from it; nothing waits for it (`core_feed.rs`).
        let live: HashSet<String> = self.universe.live_dexs().into_iter().collect();
        let mut asked = false;
        for dex in live.difference(&self.radar_dexs) {
            self.ws_radar.subscribe(Subscription::AssetCtxs {
                dex: (!dex.is_empty()).then(|| dex.clone()),
            });
            asked = true;
        }
        for dex in self.radar_dexs.difference(&live) {
            self.ws_radar.unsubscribe(Subscription::AssetCtxs {
                dex: (!dex.is_empty()).then(|| dex.clone()),
            });
        }
        self.radar_dexs = live;
        if asked && !self.asset_ctxs_seen {
            self.expect_asset_ctxs(now);
        }
        self.last_radar_streams_ms = 0; // choose the radar's per-market streams on the next tick
        tracing::info!(
            "radar: {} markets, {} cross-deployer groups",
            self.radar.len(),
            self.radar.group_members().len()
        );
    }

    /// Picks the per-market streams of the radar: a full book for every cross-deployer listing
    /// (the `l2` stream starts with a snapshot, so even a quiet weekend book has a price at once,
    /// and the depth feeds the thin-book view), the top of book of the most traded markets (the
    /// `bbo` stream only speaks when the top changes, which on those is constantly), and a
    /// per-second context for the largest dislocations and the cross-deployer listings.
    fn refresh_radar_streams(&mut self, now: u64) {
        let l2: HashSet<String> = self.radar.group_members().into_iter().collect();
        let mut bbo: Vec<String> = Vec::new();
        for coin in self
            .radar
            .top_by_volume(RADAR_TOP_VOLUME, true)
            .into_iter()
            .chain(self.radar.top_by_volume(RADAR_TOP_VOLUME, false))
        {
            if !l2.contains(&coin) && !bbo.contains(&coin) {
                bbo.push(coin);
            }
        }
        bbo.truncate(RADAR_MAX_BBO);
        let bbo: HashSet<String> = bbo.into_iter().collect();
        let mut ctx: HashSet<String> = self
            .radar
            .hot_dislocations(RADAR_HOT_CTX, 100_000.0, now)
            .into_iter()
            .collect();
        ctx.extend(l2.iter().cloned());

        for coin in l2.difference(&self.radar_l2) {
            self.ws_radar.subscribe(Subscription::L2 {
                coin: coin.clone(),
                n_sig_figs: None,
            });
        }
        for coin in self.radar_l2.difference(&l2) {
            self.ws_radar.unsubscribe(Subscription::L2 {
                coin: coin.clone(),
                n_sig_figs: None,
            });
        }
        self.radar_l2 = l2;
        for coin in bbo.difference(&self.radar_bbo) {
            self.ws_radar
                .subscribe(Subscription::Bbo { coin: coin.clone() });
        }
        for coin in self.radar_bbo.difference(&bbo) {
            self.ws_radar
                .unsubscribe(Subscription::Bbo { coin: coin.clone() });
        }
        for coin in ctx.difference(&self.radar_ctx) {
            self.ws_radar
                .subscribe(Subscription::ActiveAssetCtx { coin: coin.clone() });
        }
        for coin in self.radar_ctx.difference(&ctx) {
            self.ws_radar
                .unsubscribe(Subscription::ActiveAssetCtx { coin: coin.clone() });
        }
        self.radar_bbo = bbo;
        self.radar_ctx = ctx;
    }

    fn on_ws_radar(&mut self, event: WsEvent) {
        let now = now_ms();
        match event {
            WsEvent::Connected => {
                self.radar_connected = true;
                // the subscriptions are replayed: the optional stream is awaited again
                self.asset_ctxs_seen = false;
                self.expect_asset_ctxs(now);
            }
            WsEvent::Disconnected(reason) => {
                self.radar_connected = false;
                // Book streams only speak on change: without the connection nothing says a
                // book is still current, so forget them until the snapshots return.
                self.radar.clear_books();
                tracing::warn!("radar feed disconnected: {reason}");
            }
            WsEvent::FastCtxs(entries) => {
                for (coin, fast) in entries {
                    self.radar.on_fast(&coin, fast.mid, now);
                    self.on_spot_fast(&coin, &fast);
                    if let Some(mid) = fast
                        .mid
                        .filter(|m| m.is_finite() && *m > 0.0 && self.universe.get(&coin).is_some())
                    {
                        self.stream_mids.insert(coin.clone(), (mid, now));
                    }
                    if let Some(mid) = fast.mid {
                        // Books give a fresher mid for the markets we follow closely.
                        if !self.books.contains_key(&coin) {
                            self.mids.insert(coin, mid);
                        }
                    }
                }
            }
            WsEvent::PacCtxs { dexes, snapshot } => self.on_pac_ctxs(dexes, snapshot, now),
            // the optional stream: only its premium and impact prices are used (`core_feed.rs`)
            WsEvent::DexCtxs { dex, ctxs } => self.on_asset_ctxs(&dex, &ctxs, now),
            WsEvent::AssetCtx { coin, ctx } => {
                if let Some(market) = self.universe.get_mut(&coin) {
                    market.ctx = Some(ctx);
                }
                note_mark(&mut self.mark_ms, &coin, now);
                self.ctx_extras_ms.insert(coin.clone(), now);
                self.radar.on_ctx(&coin, &ctx, true, now);
            }
            WsEvent::Book(book) => {
                let full = self.radar_l2.contains(&book.coin);
                self.radar.on_book(&book, full, now);
            }
            _ => {}
        }
    }

    fn push_radar(&self, now: u64) {
        if !self.page_attached() {
            return;
        }
        let snapshot = self.radar.snapshot(&self.radar_view, now);
        let hits: Vec<RuleHit> = if self.rules.is_empty() {
            Vec::new()
        } else {
            self.rules.hits()
        };
        let carry = self.carry_rows();
        self.push(json!({ "t": "radar", "now": now, "connected": self.radar_connected, "radar": snapshot, "rule_hits": hits, "carry": carry }));
    }

    /// Extension radar rules: a market that starts matching raises an alert (audible when the
    /// rule asks for a sound) and a `radar_signal` stream event.
    fn evaluate_rules(&mut self, now: u64) {
        if self.rules.is_empty() {
            return;
        }
        let facts = self.radar.facts(now);
        let fired = self.rules.evaluate(&facts, now);
        // A rule is a signal, not an emergency: a notice (with the light "signal" cue when the rule
        // asks for a sound), never the red alarm of a guard trip.
        let shown = 5;
        for hit in fired.iter().take(shown) {
            let tag = if hit.level == Level::Warn { "!" } else { "-" };
            let sound = hit.sound.then_some("signal");
            self.alert_with_sound(
                AlertLevel::Info,
                &hit.coin,
                format!(
                    "{tag} radar rule '{}' ({}): {}",
                    hit.label, hit.module, hit.summary
                ),
                sound,
            );
        }
        if fired.len() > shown {
            self.alert(
                AlertLevel::Info,
                "",
                format!("radar rules: {} more markets matched", fired.len() - shown),
            );
        }
        for hit in fired {
            self.ext_event(
                "radar_signal",
                serde_json::to_value(&hit).unwrap_or_default(),
            );
        }
    }

    fn feed_funding_guards(&mut self, now: u64) {
        let ids: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| !p.is_terminal() && p.config().funding_guard.is_some())
            .map(|(id, _)| *id)
            .collect();
        if ids.is_empty() {
            return;
        }
        for id in ids {
            let apr = {
                let Some(pair) = self.pairs.get(&id) else {
                    continue;
                };
                let cfg = pair.config();
                if self.staleness(&cfg.leg_a, now).is_some()
                    || self.staleness(&cfg.leg_b, now).is_some()
                {
                    continue; // no decision on frozen data
                }
                let funding = |coin: &str| {
                    self.ctxs
                        .get(coin)
                        .copied()
                        .or_else(|| self.universe.get(coin).and_then(|m| m.ctx))
                        .map(|c| c.funding)
                };
                // the spot leg of a carry pays no funding: only the perp's rate decides
                let fa = if cfg.kind == PairKind::Carry {
                    Some(0.0)
                } else {
                    funding(&cfg.leg_a)
                };
                let (Some(fa), Some(fb)) = (fa, funding(&cfg.leg_b)) else {
                    continue;
                };
                pair.net_funding_apr(fa, fb)
            };
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.on_funding(apr, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        self.drain_notes();
    }

    /// Cross-Deployer Oracle Guard: each watched market's oracle against the other deployers'.
    fn feed_peer_oracles(&mut self, now: u64) {
        for coin in self.guard.watched() {
            let commands = match self.radar.peer_quotes(&coin, PEER_ORACLE_MAX_AGE_MS, now) {
                Some(quotes) => self.guard.on_peer_oracles(
                    &coin,
                    quotes.oracle,
                    quotes.price,
                    &quotes.peers,
                    now,
                ),
                // No other deployer with fresh data: the reading is cleared.
                None => self.guard.on_peer_oracles(&coin, 0.0, 0.0, &[], now),
            };
            self.run_guard(commands);
        }
    }

    /// The session's Execution Scorecard (live engines plus the ones already archived).
    fn savings_totals(&self) -> (SavingsTotals, ShieldTotals) {
        let mut savings = self.stats.archived.clone();
        let mut shield = self.stats.archived_shield.clone();
        for chase in self.chases.values() {
            savings.add(&chase.savings());
            shield.add(chase.shield_stats());
        }
        for pair in self.pairs.values() {
            for part in pair.savings_parts() {
                savings.add(&part);
            }
            for part in pair.shield_parts() {
                shield.add(&part);
            }
        }
        for router in self.routers.values() {
            for part in router.savings_parts() {
                savings.add(&part);
            }
            for part in router.shield_parts() {
                shield.add(&part);
            }
        }
        // A TWAP's savings are measured against taking each slice at its start.
        for twap in self.twaps.values() {
            savings.merge(&twap.savings_totals());
            for part in twap.shield_parts() {
                shield.add(&part);
            }
        }
        (savings, shield)
    }

    /// Counts each Smart Maker task once as it finishes, for the scorecard's Smart Maker line.
    fn tally_finished_makers(&mut self) {
        let done: Vec<(u32, bool, bool, bool, u64)> = self
            .chases
            .iter()
            .filter(|(id, c)| c.is_terminal() && !self.maker_tallied.contains(id))
            .map(|(id, c)| {
                let (started, finished) = c.span_ms();
                (
                    *id,
                    c.stats().placed > 0,
                    c.outcome() == Some(hl_engines::maker_chase::ChaseOutcome::Done),
                    !c.taken().is_zero(),
                    finished.unwrap_or(started).saturating_sub(started),
                )
            })
            .collect();
        for (id, sent, filled, crossed, took) in done {
            self.maker_tallied.insert(id);
            self.maker_tally.note(sent, filled, crossed, took);
        }
    }

    fn scorecard(&self) -> Scorecard {
        let (savings, shield) = self.savings_totals();
        Scorecard::build(
            &savings,
            &shield,
            &self.markout.stats(),
            self.stats.builder_fees_usd,
            self.stats.fills,
            self.stats.volume_usd,
        )
        .with_twap(&self.twap_totals())
        .with_makers(&self.maker_tally)
    }

    /// Finished tasks go to the journal once, with what they saved: a Smart Maker or a split order
    /// against crossing the spread when it started, a pair's passive legs the same way, a Passive
    /// TWAP against taking each slice when it was released. That last benchmark is what
    /// Hyperliquid's own TWAP does (a market order per slice), so it is also the TWAP's saving
    /// against the native TWAP. Ladders have no benchmark: their fills are in the journal, no task
    /// line. A task that filled nothing is not written.
    fn journal_finished_tasks(&mut self, now: u64) {
        use crate::journal::{JournalTask, TaskKind};
        self.tally_finished_makers();
        if self.journal.is_none() {
            return;
        }
        self.queue_history_ask(now);
        let task =
            |id: u32, kind: TaskKind, coin: &str, totals: &SavingsTotals, vs_twap: Option<f64>| {
                JournalTask {
                    t_ms: now,
                    id: u64::from(id),
                    kind,
                    coin: coin.to_string(),
                    name: self.display_name(coin),
                    volume_usd: totals.filled_usd,
                    saved_vs_taker_usd: totals.saved_usd,
                    saved_vs_twap_usd: vs_twap,
                }
            };
        let sum = |parts: Vec<hl_engines::savings::SavingsSnapshot>| {
            let mut totals = SavingsTotals::default();
            for part in &parts {
                totals.add(part);
            }
            totals
        };
        let mut finished: Vec<(u32, Option<JournalTask>)> = Vec::new();
        // the Smart Maker orders that finished: what the queue model is fitted on
        let mut samples = Vec::new();
        for (id, chase) in self
            .chases
            .iter()
            .filter(|(id, c)| c.is_terminal() && !self.journaled.contains(id))
        {
            if let Some((at, sample)) = chase.queue_sample() {
                samples.push((*id, chase.coin().to_string(), at, sample));
            }
            finished.push((
                *id,
                Some(task(
                    *id,
                    TaskKind::Maker,
                    chase.coin(),
                    &sum(vec![chase.savings()]),
                    None,
                )),
            ));
        }
        for (id, router) in self
            .routers
            .iter()
            .filter(|(id, r)| r.is_terminal() && !self.journaled.contains(id))
        {
            // the first venue is the market the order was started on
            let coin = router.coins().first().copied().unwrap_or_default();
            finished.push((
                *id,
                Some(task(
                    *id,
                    TaskKind::Split,
                    coin,
                    &sum(router.savings_parts()),
                    None,
                )),
            ));
        }
        for (id, twap) in self
            .twaps
            .iter()
            .filter(|(id, t)| t.is_terminal() && !self.journaled.contains(id))
        {
            let totals = twap.savings_totals();
            finished.push((
                *id,
                Some(task(
                    *id,
                    TaskKind::Twap,
                    twap.coin(),
                    &totals,
                    Some(totals.saved_usd),
                )),
            ));
        }
        // a pair that just closed can still be reopened by a late fill of its entry
        let pairs: Vec<u32> = self
            .pairs
            .keys()
            .copied()
            .filter(|id| !self.journaled.contains(id) && self.pair_settled(*id))
            .collect();
        for id in pairs {
            let Some(pair) = self.pairs.get(&id) else {
                continue;
            };
            let kind = if pair.config().kind == PairKind::Carry {
                TaskKind::Carry
            } else {
                TaskKind::Pair
            };
            finished.push((
                id,
                Some(task(
                    id,
                    kind,
                    pair.coins()[0],
                    &sum(pair.savings_parts()),
                    None,
                )),
            ));
        }
        for (id, _) in self
            .ladders
            .iter()
            .filter(|(id, l)| l.is_terminal() && !self.journaled.contains(id))
        {
            finished.push((*id, None));
        }
        finished.extend(self.entries_finished(now));
        for (id, coin, at, sample) in samples {
            self.queue_sample_in(id, &coin, at, sample, now);
        }
        for (id, line) in finished {
            self.journaled.insert(id);
            if let (Some(line), Some(journal)) =
                (line.filter(|t| t.volume_usd > 0.0), self.journal.as_mut())
            {
                journal.append_task(line);
            }
        }
    }

    /// What `/api/journal` needs to read this desk's journal off the trading thread.
    fn journal_info(&self) -> Result<Value, String> {
        let journal = self.journal.as_ref().ok_or("this desk keeps no journal")?;
        Ok(json!({
            "path": journal.path().display().to_string(),
            "limit_bytes": journal.limit_bytes(),
            "dropped": journal.dropped(),
            "session_start_ms": self.started_ms,
            "session_fee_savings": self.stats.fee_savings,
            "network": self.network,
            "mode": self.exec_mode,
            "account": self.user.map(|u| u.to_hex()),
        }))
    }

    fn archive_chase(&mut self, chase: &MakerChase) {
        let savings = chase.savings();
        self.stats.archived_savings_usd += savings.saved_usd;
        self.stats.archived.add(&savings);
        self.stats.archived_shield.add(chase.shield_stats());
    }

    fn archive_pair(&mut self, pair: &PairsEngine) {
        for part in pair.savings_parts() {
            self.stats.archived_savings_usd += part.saved_usd;
            self.stats.archived.add(&part);
        }
        for part in pair.shield_parts() {
            self.stats.archived_shield.add(&part);
        }
    }

    fn push_extensions(&self) {
        self.push(json!({
            "t": "extensions",
            "presets": self.ext_set.presets(),
            "modules": self.ext_set.view(),
            "rules": self.rules.rule_count(),
        }));
    }

    fn on_ws(&mut self, event: WsEvent) {
        let now = now_ms();
        self.last_ws_rx_ms = now;
        // the exchange stamps its frames with its own clock: what an expiry is measured in
        if let WsEvent::Book(book) = &event {
            self.expiry.sample(book.time_ms, now);
        }
        // The beacon: a frame of BTC's book on this socket says the exchange's fan-out is alive.
        // On a desk that follows BTC for no other reason it says nothing else and stops here:
        // no book kept, no engine fed, nothing counted for Crash Mode.
        if let WsEvent::Book(book) = &event {
            if book.coin == panic_desk::BEACON_COIN {
                self.beacon.on_frame(now);
                // (a core without sockets subscribes to nothing: what it is handed is its market)
                if !self.offline
                    && !self.fine_subs.contains(panic_desk::BEACON_COIN)
                    && !self.bbo_subs.contains(panic_desk::BEACON_COIN)
                {
                    return;
                }
            }
        }
        // what Crash Mode measures: book updates and prints (counted after they are handled)
        let surge = match &event {
            WsEvent::Book(_) => 1,
            WsEvent::Trades(trades) => trades.len() as u32,
            _ => 0,
        };
        self.on_ws_event(event, now);
        if surge > 0 {
            self.crash.note(now, surge);
        }
    }

    fn on_ws_event(&mut self, event: WsEvent, now: u64) {
        match event {
            WsEvent::Connected => {
                self.ws_connected = true;
                self.beacon.on_connected(now);
                self.recorder.connection(true, now);
                self.l2.on_connection(true, now);
                self.connected_ms = now;
                self.fills_snapshot_seen = false;
                self.charts_reconnected();
                tracing::info!("websocket connected");
                // Back after a gap: books are stale until their snapshots return (the stale guard
                // holds the engines), and the account is re-synchronized with the exchange.
                if self.gap_started_ms.is_some() {
                    self.request_resync("reconnect");
                }
            }
            WsEvent::Disconnected(reason) => {
                self.recorder.connection(false, now);
                self.l2.on_connection(false, now);
                if self.ws_connected {
                    self.ws_reconnects += 1;
                    self.alert(
                        AlertLevel::Critical,
                        "",
                        format!("market data connection lost: {reason}"),
                    );
                    self.gap_started_ms.get_or_insert(now);
                }
                self.ws_connected = false;
                self.fills_snapshot_seen = false;
                // Nothing says the books are current any more.
                self.book_rx.clear();
                tracing::warn!("websocket disconnected: {reason}");
                self.refresh_stale(now);
            }
            WsEvent::Latency { rtt_ms } => {
                self.ws_rtt_ms = Some(rtt_ms);
                self.rtt.note_ws(now, rtt_ms);
            }
            WsEvent::Book(book) => {
                upsert(&mut self.book_rx, &book.coin, now);
                self.start_watch_book(&book.coin, now);
                self.recorder.book(&book, now);
                // the L2 recording keeps every update of its market, an `l2Book` or a `bbo` (both
                // arrive here as a book), as `kerf record` does: until 1.2.2 only the book held
                // at the start was written
                self.l2.on_book(&book, now);
                if self.exec_mode == ExecMode::Paper {
                    let fees = self.paper_fees(&book.coin);
                    self.paper_margin_now(&book.coin);
                    let fills = self.paper.on_book(&book, fees, now);
                    // taken now: requests the engines send while the fills are routed bring their own
                    let finals = self.paper.take_finals();
                    for fill in fills {
                        self.route_fill(fill);
                    }
                    self.route_paper_finals(finals);
                }
                if let Some(mid) = book.mid() {
                    upsert(&mut self.mids, &book.coin, mid);
                }
                if book.coin == self.selected {
                    // At most ~25 frames a second to the browser; the last one always goes out.
                    if now.saturating_sub(self.last_book_push_ms) >= BOOK_PUSH_MS {
                        self.last_book_push_ms = now;
                        self.book_dirty = false;
                        self.push_book(&book);
                    } else {
                        self.book_dirty = true;
                    }
                }
                match self.books.get_mut(&book.coin) {
                    Some(held) => held.clone_from(&book),
                    None => {
                        self.books.insert(book.coin.clone(), book.clone());
                    }
                }
                {
                    let top = |level: Option<&hl_core::book::Level>| {
                        level.map(|l| (to_f64(l.px), to_f64(l.sz)))
                    };
                    let (bid, ask) = (top(book.best_bid()), top(book.best_ask()));
                    if self.flows.len() > MAX_FLOW_METERS && !self.flows.contains_key(&book.coin) {
                        let books = &self.books;
                        self.flows.retain(|coin, _| books.contains_key(coin));
                    }
                    self.flows
                        .entry(book.coin.clone())
                        .or_default()
                        .on_book(now, bid, ask);
                }
                if self.guard.is_watching(&book.coin) {
                    let commands = self.guard.on_fine_book(&book, now);
                    self.run_guard(commands);
                }
                self.radar
                    .on_book(&book, self.fine_subs.contains(&book.coin), now);
                self.reverses_on_book(&book);
                self.micro_book(&book, now);
                self.feed_book(&book, now);
                self.escalations_on_book(&book, now);
                // A market whose data was stale resumes only now that its engines hold this fresh
                // book: resuming them first would post orders priced from the pre-outage one.
                if self.stale.contains(&book.coin) {
                    self.refresh_stale(now);
                }
            }
            WsEvent::AssetCtx { coin, ctx } => {
                if let Some(market) = self.universe.get_mut(&coin) {
                    market.ctx = Some(ctx);
                }
                note_mark(&mut self.mark_ms, &coin, now);
                self.radar.on_ctx(&coin, &ctx, true, now);
                self.recorder.context(
                    &coin,
                    ctx.open_interest,
                    ctx.mark_px,
                    ctx.oracle_px,
                    ctx.funding,
                    now,
                );
                self.ctx_rx.insert(coin.clone(), now);
                self.ctxs.insert(coin.clone(), ctx);
                self.ctx_extras_ms.insert(coin.clone(), now);
                let commands = self.guard.on_ctx(&coin, ctx.mark_px, ctx.oracle_px, now);
                self.run_guard(commands);
                self.ensure_coarse_sub(&coin);
                // The engines' anti-toxic shields watch the oracle too.
                let ids: Vec<u32> = self
                    .chases
                    .iter()
                    .filter(|(_, c)| c.coin() == coin && !c.is_terminal())
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    let commands = self
                        .chases
                        .get_mut(&id)
                        .map(|c| c.on_ctx(ctx.oracle_px, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Chase(id), commands);
                }
                let ids: Vec<u32> = self
                    .pairs
                    .iter()
                    .filter(|(_, p)| p.coins()[0] == coin && !p.is_terminal())
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    let commands = self
                        .pairs
                        .get_mut(&id)
                        .map(|p| p.on_ctx(&coin, ctx.oracle_px, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Pair(id), commands);
                }
                self.entries_on_mark(&coin, ctx.mark_px, now);
                self.alerts_on_price(&coin, now);
                self.drive_tasks(Some(&coin), |task| task.on_ctx(&coin, ctx.oracle_px, now));
                self.protect_on_mark(&coin, ctx.mark_px, now);
                self.drain_notes();
            }
            WsEvent::Mids { mids, .. } => {
                for (coin, px) in mids {
                    if px.is_finite() && px > 0.0 && self.universe.get(&coin).is_some() {
                        self.stream_mids.insert(coin.clone(), (px, now));
                    }
                    // Books give a fresher mid for the markets we follow closely.
                    if !self.books.contains_key(&coin) {
                        self.mids.insert(coin, px);
                    }
                }
            }
            // A spot pair has no oracle and no funding: its context only says where the market is
            // (staleness, marks). The shields and the HIP-3 guard never see it.
            WsEvent::SpotCtx {
                coin,
                mark_px,
                mid_px,
                day_ntl_vlm,
                prev_day_px,
            } => {
                if let Some(market) = self.universe.get_mut(&coin).filter(|m| m.is_spot()) {
                    let ctx = AssetCtx::spot(mark_px, mid_px, day_ntl_vlm, prev_day_px);
                    market.ctx = Some(ctx);
                    note_mark(&mut self.mark_ms, &coin, now);
                    self.ctx_rx.insert(coin.clone(), now);
                    self.ctxs.insert(coin, ctx);
                }
            }
            // Market-wide context streams live on the radar connection.
            WsEvent::DexCtxs { .. } | WsEvent::FastCtxs(_) | WsEvent::PacCtxs { .. } => {}
            WsEvent::Candle {
                coin,
                interval,
                candle,
            } => {
                if self.candles.apply(&coin, interval, candle) {
                    self.candle_dirty = true;
                }
            }
            WsEvent::Trades(trades) => {
                for trade in &trades {
                    if let Some(flow) = self.flows.get_mut(&trade.coin) {
                        flow.on_trade(now, to_f64(trade.px), to_f64(trade.sz), trade.side == "B");
                    }
                    self.tape.on_trade(trade, now);
                    self.recorder.trade(trade);
                    self.l2.on_trade(trade, now);
                }
                self.xray_trades(&trades, now);
                self.xray_alert_prints(&trades);
                self.micro_trades(&trades, now);
                if self.exec_mode == ExecMode::Paper {
                    // One print at a time, its fills handed to the engines before the next print is
                    // applied: an engine that re-prices on a fill sizes the order on everything the
                    // paper exchange has filled, never on part of a batch.
                    for trade in self.fresh_prints(trades) {
                        self.paper_margin_now(&trade.coin);
                        let universe = &self.universe;
                        let (builder, standing) = (&self.builder, &self.fee_standing);
                        let fills = self.paper.on_trades(
                            std::slice::from_ref(&trade),
                            |coin| {
                                let market = universe.get(coin);
                                let fees = market.map(|m| m.fees);
                                PaperFees {
                                    taker: fees.map(|f| f.taker).unwrap_or(0.00045),
                                    maker: fees.map(|f| f.maker).unwrap_or(0.00015),
                                    // Paper mode charges the configured rate, exactly what live would.
                                    builder: builder.nominal_fee_rate_for(
                                        FeeTier::of(market.is_some_and(|m| m.growth_mode)),
                                        standing,
                                    ),
                                    spot: market.is_some_and(|m| m.is_spot()),
                                }
                            },
                            now,
                        );
                        let finals = self.paper.take_finals();
                        for fill in fills {
                            self.route_fill(fill);
                        }
                        self.route_paper_finals(finals);
                    }
                } else {
                    // Live: a print at a passive order's price may be a fill of it still in
                    // transit; the engines re-price with cancel + replace while that is possible.
                    for trade in &trades {
                        for chase in self
                            .chases
                            .values_mut()
                            .filter(|c| !c.is_terminal() && c.coin() == trade.coin)
                        {
                            chase.on_trade(trade, now);
                        }
                        for pair in self
                            .pairs
                            .values_mut()
                            .filter(|p| !p.is_terminal() && p.coins()[0] == trade.coin)
                        {
                            pair.on_trade(trade, now);
                        }
                        for router in self.routers.values_mut().filter(|r| !r.is_terminal()) {
                            router.on_trade(trade, now);
                        }
                        for twap in self.twaps.values_mut().filter(|t| !t.is_terminal()) {
                            twap.on_trade(trade, now);
                        }
                    }
                }
            }
            WsEvent::OrderUpdates(updates) => {
                for update in updates {
                    let order = update.order;
                    if update.status == "open" {
                        // The stream carries no trigger price: for an exchange stop of ours the
                        // stop that placed it knows it, so its line is there before the re-sync.
                        let cloid = order.cloid.as_deref().and_then(Cloid::from_hex);
                        let trigger = cloid.and_then(|c| {
                            self.brackets
                                .values()
                                .find_map(|b| b.trigger_of(c))
                                .or_else(|| self.entries.map.values().find_map(|e| e.trigger_of(c)))
                                .or_else(|| self.bots.safety.triggers.get(&c).copied())
                        });
                        self.rested_ms.entry(order.oid).or_insert(now);
                        self.live_orders.insert(
                            order.oid,
                            OrderView {
                                oid: order.oid,
                                is_buy: order.side == "B",
                                px: px::wire(order.limit_px),
                                sz: px::wire(order.sz),
                                orig_sz: px::wire(order.orig_sz),
                                owner: owner_of_cloid(order.cloid.as_deref()),
                                reduce_only: order.reduce_only,
                                t_ms: order.timestamp,
                                trigger_px: trigger.map(|(_, px)| px::wire(px)),
                                tpsl: trigger.map(|(tpsl, _)| {
                                    if tpsl == Tpsl::Sl {
                                        "sl".to_string()
                                    } else {
                                        "tp".to_string()
                                    }
                                }),
                                cloid,
                                coin: order.coin,
                            },
                        );
                    } else if update.status == "triggered" {
                        // A fired trigger goes on as a market order under the same id: a
                        // stop-entry's entry learns it fired before its fills arrive.
                        self.live_orders.remove(&order.oid);
                        self.remember_closed(order.oid, now);
                        self.went_on.insert(order.oid);
                        if self.exec_mode == ExecMode::Live {
                            self.bot_stream_word(&order, &update.status);
                            if let Some(cloid) = order.cloid.as_deref().and_then(Cloid::from_hex) {
                                self.entry_trigger_fired(&cloid, now);
                            }
                        }
                    } else {
                        self.live_orders.remove(&order.oid);
                        self.bot_order_ended(order.cloid.as_deref(), now);
                        if self.exec_mode == ExecMode::Live {
                            self.bot_stream_word(&order, &update.status);
                        }
                        // A re-sync answer in flight may still list it (see `on_resync`).
                        self.remember_closed(order.oid, now);
                        // A final status (filled, canceled, marginCanceled, rejected, ...; a fired
                        // trigger goes on as an order) says exactly what the order filled: the
                        // passive engines wait for it before posting again.
                        if self.exec_mode == ExecMode::Live && update.status != "triggered" {
                            if let Some(cloid) = order.cloid.as_deref().and_then(Cloid::from_hex) {
                                self.panic.caught.remove(&cloid);
                                self.route_order_final(
                                    cloid,
                                    (order.orig_sz - order.sz).max(Decimal::ZERO),
                                    now,
                                );
                                // A stop the exchange removed because its position closed: the
                                // stop that owns it must not cancel it again.
                                if update.status == "reduceOnlyCanceled" {
                                    if let Some(stop) =
                                        self.brackets.values_mut().find(|b| b.owns(cloid))
                                    {
                                        stop.on_leg_removed(cloid, now);
                                        self.stop_leg_removed(
                                            &order.coin,
                                            update.status_timestamp,
                                            now,
                                        );
                                    }
                                } else if update.status != "filled" && order.sz > Decimal::ZERO {
                                    self.on_stop_ended(cloid, &order.coin, &update.status, now);
                                }
                            }
                            // an order being moved from the chart: what it had left goes out now
                            self.limit_move_closed(order.oid, &update.status, order.sz);
                        }
                    }
                }
            }
            WsEvent::UserFills { is_snapshot, fills } => {
                let live = self.exec_mode == ExecMode::Live;
                let mut recovered = 0;
                // what was traded before this session is told to the copying first: a fill of this
                // session, applied before it, would make it old
                let mut away = Vec::new();
                let mut before = Vec::new();
                let mut sorted = Vec::with_capacity(fills.len());
                for fill in fills {
                    let followed = live
                        && fill
                            .cloid
                            .as_deref()
                            .and_then(Cloid::from_hex)
                            .is_some_and(|c| self.entry_holding(&c).is_some());
                    let fired = followed && !self.fill_seen(fill.tid);
                    let history = is_snapshot && live && !fired && self.fill_is_history(&fill);
                    if history {
                        away.push(copy_desk::AwayFill::from(&fill));
                        if !self.fill_history_loaded {
                            before.push(fill.clone());
                        }
                    }
                    sorted.push((fill, followed, history));
                }
                if is_snapshot {
                    // (it says whether the list goes back far enough: the copying counts no part of the time)
                    self.fills_from_before(before, now);
                    self.copied_while_away(away);
                }
                for (fill, followed, history) in sorted {
                    if !is_snapshot {
                        if live {
                            self.route_user_fill(fill);
                        }
                    } else if followed && !self.fill_seen(fill.tid) {
                        // A stop-entry trigger followed from an earlier session fired while KERF
                        // was closed: its entry learns what filled, and its stop is placed now.
                        recovered += 1;
                        self.route_user_fill(fill);
                    } else if !live || history {
                        // Older than this session: remember it, never replay.
                        self.seen_tids.insert(fill.tid);
                    } else if !self.fill_seen(fill.tid) {
                        // A snapshot after a reconnect: whatever filled during the gap is ours to
                        // process now (a pair's hedge, a chase's size, a stop's size).
                        recovered += 1;
                        self.route_user_fill(fill);
                    }
                }
                if is_snapshot {
                    self.copied_before_done();
                    let first = !std::mem::replace(&mut self.fill_history_loaded, true);
                    self.fills_snapshot_seen = true;
                    if recovered > 0 {
                        let when = if first {
                            "as KERF was starting"
                        } else {
                            "while the connection was down"
                        };
                        self.alert(
                            AlertLevel::Info,
                            "",
                            format!("{recovered} fill(s) that happened {when} were applied"),
                        );
                    }
                    // the engines held for the fills of a gap may go on (see `staleness`)
                    self.refresh_stale(now);
                }
                self.last_account_ms = 0; // positions may have changed: refresh soon
            }
            WsEvent::UserFundings { fundings, .. } => self.funding_on_stream(fundings),
            // only the watch connection of Top traders makes these, and its frames go elsewhere
            WsEvent::Watch(_) => {}
        }
    }

    /// Paper: the prints of a `trades` message that are new on their market's stream. A
    /// resubscription (after a reconnect) starts with the market's recent prints: they were applied
    /// already, or happened before the orders resting now, so none of them may fill a paper order.
    fn fresh_prints(&mut self, trades: Vec<hl_core::ws::Trade>) -> Vec<hl_core::ws::Trade> {
        let marks = &self.paper_prints;
        let fresh: Vec<hl_core::ws::Trade> = trades
            .into_iter()
            .filter(|t| {
                marks.get(&t.coin).is_none_or(|(time, tids)| {
                    t.time > *time || (t.time == *time && !tids.contains(&t.tid))
                })
            })
            .collect();
        for trade in &fresh {
            let mark = self.paper_prints.entry(trade.coin.clone()).or_default();
            if trade.time > mark.0 {
                *mark = (trade.time, vec![trade.tid]);
            } else if trade.time == mark.0 && mark.1.len() < PRINTS_PER_MS_KEPT {
                mark.1.push(trade.tid);
            }
        }
        fresh
    }

    fn feed_book(&mut self, book: &L2Book, now: u64) {
        let ids: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| c.coin() == book.coin)
            .map(|(id, _)| *id)
            .collect();
        // the market's flow first: a Smart Maker's Toxicity Guard decides on it with this book
        let flow = self.micro_signals(&book.coin, now);
        for id in ids {
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| {
                    if let Some(flow) = &flow {
                        c.on_flow(flow, now);
                    }
                    c.on_book(book, now)
                })
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
        }
        let ids: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.coins().contains(&book.coin.as_str()))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.on_book(book, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        let ids: Vec<u32> = self
            .ladders
            .iter()
            .filter(|(_, l)| l.coin() == book.coin)
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            let commands = self
                .ladders
                .get_mut(&id)
                .map(|l| l.on_book(book, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Ladder(id), commands);
        }
        self.entries_on_book(book, now);
        self.alerts_on_price(&book.coin, now);
        self.drive_tasks(Some(&book.coin), |task| task.on_book(book, now));
        self.drain_notes();
    }

    /// Mirrors the engines' shield events (retreats and their verdicts) into the execution log.
    fn drain_notes(&mut self) {
        // Runs after every book update: nothing is allocated for an engine without notes.
        let mut notes: Vec<(String, String, hl_engines::EngineEvent)> = Vec::new();
        for (id, chase) in self.chases.iter_mut() {
            let taken = chase.take_notes();
            if taken.is_empty() {
                continue;
            }
            let coin = chase.coin();
            notes.extend(
                taken
                    .into_iter()
                    .map(|e| (format!("chase#{id}"), coin.to_string(), e)),
            );
        }
        for (id, pair) in self.pairs.iter_mut() {
            let taken = pair.take_notes();
            if taken.is_empty() {
                continue;
            }
            let coin = pair.coins()[0];
            notes.extend(
                taken
                    .into_iter()
                    .map(|e| (format!("pair#{id}"), coin.to_string(), e)),
            );
        }
        for (id, router) in self.routers.iter_mut() {
            notes.extend(
                router
                    .take_notes()
                    .into_iter()
                    .map(|(coin, e)| (format!("split#{id}"), coin, e)),
            );
        }
        for (id, twap) in self.twaps.iter_mut() {
            notes.extend(
                twap.take_notes()
                    .into_iter()
                    .map(|(coin, e)| (format!("twap#{id}"), coin, e)),
            );
        }
        for (owner, coin, event) in notes {
            // a share moved between deployers, a catch-up, a slice released
            if matches!(event.kind, "route" | "catchup" | "slice") {
                self.log_exec(
                    owner,
                    event.kind,
                    &coin,
                    event.text,
                    "ok".into(),
                    true,
                    Timing::default(),
                );
                continue;
            }
            if event.kind == "funding" {
                // Funding-Flip Auto-Exit: the reason in the log, an audible alert, a stream event.
                self.log_exec(
                    owner.clone(),
                    "funding",
                    &coin,
                    event.text.clone(),
                    "auto-unwind".into(),
                    true,
                    Timing::default(),
                );
                self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!("{owner}: {}", event.text),
                );
                self.ext_event(
                    "funding_flip",
                    json!({ "owner": owner, "coin": coin, "text": event.text }),
                );
                continue;
            }
            if event.kind == "failed" {
                // A pair that failed may hold one leg unhedged (a refused hedge it could not unwind,
                // a leg it could not close): the user hears it wherever the desk is open, not only on
                // the pair's card. A carry's card sells its spot with Unwind.
                let carry = owner
                    .strip_prefix("pair#")
                    .and_then(|id| id.parse::<u32>().ok())
                    .and_then(|id| self.pairs.get(&id))
                    .is_some_and(|p| p.config().kind == PairKind::Carry);
                let remedy = if carry {
                    "sell what is left with Unwind on the pair's card or FLATTEN ALL"
                } else {
                    "flatten what is left from the pair's card or FLATTEN ALL"
                };
                self.log_exec(
                    owner.clone(),
                    "pair",
                    &coin,
                    event.text.clone(),
                    "failed".into(),
                    false,
                    Timing::default(),
                );
                self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!("{owner} failed: {} - {remedy}", event.text),
                );
                continue;
            }
            if event.kind == "reverted" {
                // A carry whose perp hedge was refused sold its spot back by itself: flat again, but
                // the carry is gone and the round trip cost something.
                self.log_exec(
                    owner.clone(),
                    "pair",
                    &coin,
                    event.text.clone(),
                    "reverted".into(),
                    false,
                    Timing::default(),
                );
                self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!("{owner}: {}", event.text),
                );
                continue;
            }
            let (kind, result) = if event.text.contains("verdict") {
                let result = if event.text.contains("confirmed") {
                    "toxic move confirmed"
                } else {
                    "false alarm"
                };
                ("verdict", result)
            } else {
                self.ext_event(
                    "toxic_retreat",
                    json!({ "owner": owner, "coin": coin, "text": event.text }),
                );
                ("shield", "retreat")
            };
            self.log_exec(
                owner,
                kind,
                &coin,
                event.text,
                result.into(),
                true,
                Timing::default(),
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn log_exec(
        &mut self,
        owner: impl Into<String>,
        kind: &'static str,
        coin: &str,
        detail: String,
        result: String,
        ok: bool,
        timing: Timing,
    ) {
        let entry = ExecLogEntry::new(
            now_ms(),
            owner.into(),
            kind,
            coin.to_string(),
            detail,
            result,
            ok,
            self.exec_mode == ExecMode::Paper,
            timing,
        );
        self.push_log(entry);
    }

    fn push_log(&mut self, mut entry: ExecLogEntry) {
        // engines and the exchange name a spot pair by its wire coin
        entry.detail = self.shown(entry.detail);
        entry.result = self.shown(entry.result);
        if self.exec_log.len() >= MAX_EXEC_LOG {
            self.exec_log.pop_front();
        }
        self.exec_log_seq += 1;
        entry.seq = self.exec_log_seq;
        self.exec_log.push_back(entry);
    }

    /// Publishes an event on the automation stream (only serialized when someone listens). A desk
    /// in the background (another account than the one on screen) publishes nothing: the
    /// automation API is the desk's on screen.
    fn ext_event(&self, kind: &str, data: Value) {
        if self.ext.receiver_count() == 0 || self.ui_muted {
            return;
        }
        let _ = self.ext.send(Arc::from(
            json!({ "type": kind, "t_ms": now_ms(), "data": data }).to_string(),
        ));
    }

    /// Every fill of the account: a row in the execution log (its markouts arrive later), a
    /// line in the session journal, a deferred +5 s / +30 s markout, and a `fill` event.
    fn record_fill(&mut self, fill: &Fill) {
        self.write_missed_fills_now();
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        let owner = self.owner_of(fill.cloid.as_ref());
        let notional = px * sz;
        let liquidity = if fill.crossed { "taker" } else { "maker" };
        let side = if fill.is_buy { "BUY" } else { "SELL" };
        let detail = format!(
            "{side} {} @ {} (${notional:.2})",
            px::wire(fill.sz),
            px::wire(fill.px)
        );
        let mut entry = ExecLogEntry::new(
            now_ms(),
            owner.clone(),
            "fill",
            fill.coin.clone(),
            detail,
            liquidity.into(),
            true,
            self.exec_mode == ExecMode::Paper,
            Timing::default(),
        );
        entry.fill = true;
        entry.fill_id = Some(fill.tid);
        // what the order was sent at (and its ticket opened at), and the trigger of a stop
        let (decision_px, trigger_px) = self.sent_for(fill.cloid.as_ref());
        let open_px = self.opened_for(fill.cloid.as_ref());
        let spread_bps = self.spread_for(fill.cloid.as_ref());
        let est = fill.cloid.as_ref().and_then(|c| self.estimates.of(c));
        let fees = fill
            .fee
            .map(|fee| hl_core::cost::Fees::reported(fee, fill.builder_fee));
        let cost = hl_core::cost::fill_cost(
            &hl_core::cost::FillFacts::new(fill.is_buy, px, sz)
                .fees(fees)
                .sent_at(decision_px)
                .opened_at(open_px),
        );
        entry.fee_usd = fees.map(|fees| fees.total_usd());
        entry.est = est;
        if decision_px.is_some() {
            entry.slip_usd = Some(cost.slippage_usd);
            entry.slip_bps = cost.slippage_bps();
        }
        self.push_log(entry);
        if self.fill_journal.len() >= MAX_FILL_JOURNAL {
            self.fill_journal.pop_front();
        }
        let name = self.display_name(&fill.coin);
        self.fill_journal.push_back(FillRecord {
            t_ms: if fill.time_ms > 0 {
                fill.time_ms
            } else {
                now_ms()
            },
            tid: fill.tid,
            oid: fill.oid,
            coin: fill.coin.clone(),
            name: name.clone(),
            owner: owner.clone(),
            is_buy: fill.is_buy,
            px,
            sz,
            notional,
            crossed: fill.crossed,
            fee: fill.fee,
            builder_fee: fill.builder_fee,
            m5_bps: None,
            m5_usd: None,
            m30_bps: None,
            m30_usd: None,
            m1_bps: None,
            m1_usd: None,
            mid_at_send: decision_px,
            mid_at_open: open_px,
            hl: bots_desk::HlFill::default(),
        });
        let at = if fill.time_ms > 0 {
            fill.time_ms
        } else {
            now_ms()
        };
        self.markout
            .register(fill.tid, &fill.coin, fill.is_buy, px, sz, at);
        // Live: what the exchange says this fill realized. Paper: what the session's own position
        // says (the paper exchange does the same arithmetic).
        let paper_start = self.journal_pnl.size_of(&fill.coin);
        let realized = match self.exec_mode {
            ExecMode::Live => self.incoming_closed_pnl.take(),
            ExecMode::Paper => Some(self.journal_pnl.on_fill(&fill.coin, fill.is_buy, sz, px)),
        };
        let settled = self.market_results.entry(fill.coin.clone()).or_default();
        settled.closed_usd += realized.filter(|r| r.is_finite()).unwrap_or(0.0);
        settled.fees_usd += fees.map_or(0.0, |fees| fees.total_usd());
        settled.fills += 1;
        // The row as Hyperliquid writes it. Live: the exchange's own words. Paper: the session's
        // position before the fill, and what the fill realized against it.
        let heard = self.incoming_hl.take().unwrap_or_default();
        let (spot, base) = self
            .universe
            .get(&fill.coin)
            .filter(|m| m.is_spot())
            .map_or((false, String::new()), |m| (true, m.base.clone()));
        let start = match self.exec_mode {
            ExecMode::Live => heard.start_position.unwrap_or(0.0),
            ExecMode::Paper => paper_start,
        };
        let hl = bots_desk::HlFill {
            start_position: start,
            dir: heard
                .dir
                .unwrap_or_else(|| bots_desk::hl_dir(spot, start, fill.is_buy, sz)),
            closed_pnl: realized.unwrap_or(0.0),
            hash: heard.hash.unwrap_or_else(|| bots_desk::NO_HASH.to_string()),
            fee: match fill.fee_base {
                Some(in_base) => px::wire(in_base),
                None => bots_desk::hl_num(fill.fee.unwrap_or(0.0), 6),
            },
            fee_token: heard.fee_token.unwrap_or_else(|| {
                if fill.fee_base.is_some() && !base.is_empty() {
                    base
                } else {
                    "USDC".to_string()
                }
            }),
            builder_fee: fill.builder_fee,
            cloid: fill.cloid,
        };
        if let Some(row) = self.fill_journal.back_mut() {
            row.hl = hl;
        }
        self.proposal_on_fill(fill, &owner, realized);
        self.tilt_fill(fill, realized, at);
        self.day_ledger_fill(fill, realized, at);
        self.book_fee_savings(fill, notional, at);
        self.today_fill(fill, notional, at);
        let fill_mid = self.mid_of(&fill.coin);
        let kerf_free = !fill.crossed && self.of_free_algorithm(fill.cloid.as_ref());
        let tool = if owner.starts_with("engine#") {
            self.tool_of(fill.cloid.as_ref()).to_string()
        } else {
            String::new()
        };
        if let Some(journal) = self.journal.as_mut() {
            journal.append_fill(crate::journal::JournalFill {
                t_ms: at,
                tid: fill.tid,
                coin: fill.coin.clone(),
                name,
                owner: owner.clone(),
                is_buy: fill.is_buy,
                px,
                sz,
                notional_usd: notional,
                maker: !fill.crossed,
                fee_usd: fill.fee,
                builder_fee_usd: fill.builder_fee,
                realized_pnl_usd: realized,
                decision_px,
                trigger_px,
                open_px,
                spread_bps,
                est,
                fill_mid,
                kerf_free,
                tool,
            });
        }
        self.bot_on_fill(fill);
        self.ext_event(
            "fill",
            json!({ "coin": fill.coin, "side": side, "px": px, "sz": sz, "notional": notional, "liquidity": liquidity, "fee": fill.fee, "owner": owner, "trade_id": fill.tid }),
        );
    }

    /// Takes the markouts that are due and writes them into the log rows and the journal.
    fn poll_markouts(&mut self, now: u64) {
        if self.markout.pending() == 0 {
            return;
        }
        // A market's own book while its data can be trusted; otherwise the exchange-wide mids
        // stream while it is current (never the mid of a frozen book); otherwise the measurement
        // waits, and is given up if no price comes.
        let trusted: HashMap<String, f64> = self
            .books
            .iter()
            .filter(|(coin, _)| self.staleness(coin, now).is_none())
            .filter_map(|(coin, book)| book.mid().map(|mid| (coin.clone(), mid)))
            .collect();
        let stream = &self.stream_mids;
        let results = self.markout.poll(now, |coin| {
            trusted.get(coin).copied().or_else(|| {
                stream
                    .get(coin)
                    .filter(|(_, at)| now.saturating_sub(*at) <= STALE_BOOK_MS)
                    .map(|(mid, _)| *mid)
            })
        });
        for result in results {
            self.apply_markout(&result);
        }
    }

    fn apply_markout(&mut self, result: &MarkoutResult) {
        let measured = (Some(result.bps), Some(result.usd));
        if let Some(entry) = self
            .exec_log
            .iter_mut()
            .rev()
            .find(|e| e.fill_id == Some(result.id))
        {
            match result.horizon_s {
                1 => (entry.m1_bps, entry.m1_usd) = measured,
                5 => (entry.m5_bps, entry.m5_usd) = measured,
                _ => (entry.m30_bps, entry.m30_usd) = measured,
            }
        }
        if let Some(record) = self
            .fill_journal
            .iter_mut()
            .rev()
            .find(|f| f.tid == result.id)
        {
            match result.horizon_s {
                1 => (record.m1_bps, record.m1_usd) = measured,
                5 => (record.m5_bps, record.m5_usd) = measured,
                _ => (record.m30_bps, record.m30_usd) = measured,
            }
        }
        if let Some(journal) = self.journal.as_mut() {
            journal.append_markout(result.id, result.horizon_s, result.bps, result.usd);
        }
        self.proposal_on_markout(result);
        self.bot_on_markout(result.id, u64::from(result.horizon_s));
        self.ext_event("markout", serde_json::to_value(result).unwrap_or_default());
    }

    fn active_engine_count(&self) -> usize {
        self.chases.values().filter(|c| !c.is_terminal()).count()
            + self.pairs.values().filter(|p| !p.is_terminal()).count()
            + self.ladders.values().filter(|l| !l.is_terminal()).count()
            + self.active_tasks()
            + self.entries_working()
            + self.iceberg_ids_working().len()
            + self.reverse_ids_working().len()
    }

    fn dms_tick(&mut self, now: u64) {
        self.entries_on_dms(now);
        // Fired while we were away (process hung, laptop slept): the exchange has already
        // canceled everything. Engines learn it from "order missing" results; say so once.
        if let Some(until) = self.dms.armed_until {
            if now > until + 2_000 && !self.dms.simulated {
                self.dms.armed_until = None;
                self.alert(
                    AlertLevel::Critical,
                    "",
                    "dead man's switch fired: the exchange canceled all resting orders".into(),
                );
                self.pause_rules_for("the dead man's switch");
            }
        }
        // Only our own engines keep the switch armed: when it fires, the exchange cancels every
        // open order of the account, including orders placed from other clients and (as far as we
        // know) resting trigger orders. An exchange stop has to survive this program, so while one
        // is managed the switch stays disarmed.
        // Not known (it needs $1M of volume to try): whether scheduleCancel leaves triggers alone.
        // A stop of a bot holds it off the same way, and bots alone arm it only when no trigger order
        // of anybody rests (`core_bot_safety.rs`).
        let working = self.dms.enabled
            && !self.stops_active()
            && ((self.active_engine_count() > 0 && self.bot_stop_rests().is_none())
                || self.bots_need_switch());
        if let Some(time) = self.dms.due(now, working) {
            self.send_dms(time, now);
        }
    }

    fn stops_active(&self) -> bool {
        self.brackets.values().any(|b| b.is_active())
    }

    fn send_dms(&mut self, time: Option<u64>, now: u64) {
        self.dms.last_sent_ms = now;
        match self.exec_mode {
            ExecMode::Paper => {
                self.dms.simulated = true;
                if self.dms.armed_until.is_none() != time.is_none() {
                    let text = if time.is_some() {
                        "dead man's switch armed: scheduleCancel now + 35 s, renewed every 10 s"
                    } else {
                        "dead man's switch disarmed"
                    };
                    self.log_exec(
                        "dms",
                        "dms",
                        "",
                        text.into(),
                        "simulated (paper)".into(),
                        true,
                        Timing::default(),
                    );
                }
                self.dms.armed_until = time;
            }
            ExecMode::Live => {
                let Some(agent) = self.agent.clone() else {
                    return;
                };
                if !matches!(
                    self.account_role,
                    AccountRole::Master | AccountRole::SubAccount { .. }
                ) {
                    return;
                }
                self.dms.inflight = true;
                let (client, tx, vault) = (self.client.clone(), self.tx.clone(), self.vault);
                tokio::spawn(async move {
                    let action = Action::ScheduleCancel { time };
                    let message = match client.exchange_for(&agent, &action, vault.as_ref()).await {
                        Ok((_, timing)) => CoreMsg::DmsAck {
                            until: time,
                            error: None,
                            ack_ms: timing.ack_ms,
                        },
                        Err(e) => CoreMsg::DmsAck {
                            until: None,
                            error: Some(e.to_string()),
                            ack_ms: 0.0,
                        },
                    };
                    let _ = tx.send(message);
                });
            }
        }
    }

    fn on_tick(&mut self) {
        let now = now_ms();
        self.bot_tick(now);
        // The clock is far ahead of the last message (the machine slept, the process was
        // suspended, the connection is half-open): the engines are held before they act on this
        // tick, not by the once-a-second check further down, after they have.
        // any frame of the trading socket counts as life, the protocol's pong included: a market
        // where nothing happens is not a dead connection
        self.last_ws_rx_ms = self.last_ws_rx_ms.max(self.ws.last_rx_ms());
        if now.saturating_sub(self.last_ws_rx_ms) > STALE_SOCKET_MS
            || self.beacon_silent_ms(now).is_some()
        {
            self.refresh_stale(now);
            // open and silent: dropped and opened again now, not at the transport's own timeout
            self.feed_watchdog(now);
        }
        self.keep_warm(now);
        self.startup_check(now);
        self.weekend_tick(now);
        self.crash_tick(now);
        self.snipe_tick(now);
        self.caught_tick(now);
        self.panic_tick(now);
        self.order_fates_tick(now);
        let ids: Vec<u32> = self.chases.keys().copied().collect();
        for id in ids {
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| c.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
        }
        let ids: Vec<u32> = self.pairs.keys().copied().collect();
        for id in ids {
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        let ids: Vec<u32> = self.ladders.keys().copied().collect();
        for id in ids {
            let commands = self
                .ladders
                .get_mut(&id)
                .map(|l| l.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Ladder(id), commands);
        }
        self.icebergs_tick(now);
        self.reverses_tick(now);
        self.escalations_tick();
        self.stuck_tick(now);
        self.spot_cancel_wait_tick(now);
        self.ladder_moves_tick(now);
        self.tilt_tick(now);
        self.xray_tick(now);
        self.top_tick(now);
        self.dossier_tick(now);
        self.rules_tick(now);
        self.proposals_tick(now);
        self.theme_tick(now);
        self.removed_stops_tick(now);
        self.position_waits_tick(now);
        self.unsure_stops_tick(now);
        let ids: Vec<u32> = self.brackets.keys().copied().collect();
        for id in ids {
            let commands = self
                .brackets
                .get_mut(&id)
                .map(|b| b.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(id), commands);
        }
        self.entries_tick(now);
        self.drive_tasks(None, |task| task.on_tick(now));
        self.send_deferred(now);

        self.drain_notes();
        self.dms_tick(now);
        self.poll_markouts(now);
        if now.saturating_sub(self.last_second_ms) >= SECOND_MS {
            self.last_second_ms = now;
            self.write_missed_fills(now);
            self.start_market_tick(now);
            self.asset_ctxs_tick(now);
            self.charts_second(now);
            self.ext_tick(now);
            self.feed_funding_guards(now);
            self.feed_peer_oracles(now);
            self.protect_tick(now);
            self.journal_finished_tasks(now);
            self.disk_tick(now);
            self.spot_second(now);
            self.funding_second(now);
            self.expire_limit_moves(now);
            self.mcp_follow_expire(now);
            let before = self.warm.len();
            self.warm.retain(|_, until| *until > now);
            if self.warm.len() != before {
                self.resync_subscriptions();
            }
        }
        if self.book_dirty && now.saturating_sub(self.last_book_push_ms) >= BOOK_PUSH_MS {
            if let Some(book) = self.books.get(&self.selected).cloned() {
                self.push_book(&book);
            }
            self.book_dirty = false;
            self.last_book_push_ms = now;
        }
        if now.saturating_sub(self.last_tape_push_ms) >= self.crash.gap(TAPE_PUSH_MS) {
            self.last_tape_push_ms = now;
            if self.page_attached() {
                if let Some(message) = self.tape.update_message(now) {
                    self.push(message);
                }
            }
        }
        // The candle being built, at most four times a second (a busy market trades far more often).
        if self.candle_dirty
            && now.saturating_sub(self.last_candle_push_ms) >= self.crash.gap(CANDLE_PUSH_MS)
            && self.page_attached()
        {
            self.candle_dirty = false;
            self.last_candle_push_ms = now;
            for key in self.candles.take_dirty() {
                if let Some(series) = self.candles.series(&key) {
                    // The last two: a candle that closed between two pushes keeps its final update.
                    let tail: Vec<&Candle> =
                        series.iter().skip(series.len().saturating_sub(2)).collect();
                    self.push(json!({ "t": "candle", "coin": series.coin, "interval": series.interval, "cs": tail }));
                }
            }
        }
        // The fill stream is complete up to "now" while it is connected and caught up; the
        // pairs settle unconfirmed IOCs against it.
        let watermark = match self.exec_mode {
            ExecMode::Paper => now,
            ExecMode::Live if self.ws_connected && self.fills_snapshot_seen => {
                live_fills_watermark(now, self.last_ws_rx_ms)
            }
            ExecMode::Live => self.fills_watermark_ms,
        };
        if watermark > self.fills_watermark_ms {
            self.fills_watermark_ms = watermark;
            let ids: Vec<u32> = self
                .pairs
                .iter()
                .filter(|(_, p)| !p.is_terminal())
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                let commands = self
                    .pairs
                    .get_mut(&id)
                    .map(|p| p.set_fills_watermark(watermark, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Pair(id), commands);
            }
        }
        if self.resync_due_ms.is_some_and(|due| due <= now) {
            self.resync_due_ms = None;
            self.request_resync_working("network error on an order");
        }
        self.cancel_watch_tick(now);
        self.keep_selected_leverage_read(now);
        self.copy_tick(now);
        if self.flatten.is_some() {
            self.flatten_tick(now);
        } else {
            // what the last run left is watched after it too: a residual closed by hand leaves
            // the strip, a dex it could not read is read at last (`core_v121.rs`)
            self.flatten_watch(now);
            self.flatten_unread_watch();
        }
        if now.saturating_sub(self.last_pulse_ms) >= PULSE_EVERY_MS {
            self.last_pulse_ms = now;
            self.sample_pulse(now);
            self.hip3_tick(now);
            self.sample_pair(now);
        }
        if now.saturating_sub(self.last_radar_ms) >= RADAR_EVERY_MS {
            self.last_radar_ms = now;
            self.radar.sample(now);
            self.evaluate_rules(now);
            if self.crash.radar_due() {
                self.push_radar(now);
            }
        }
        if !self.radar.is_empty()
            && now.saturating_sub(self.last_radar_streams_ms) >= RADAR_STREAMS_EVERY_MS
        {
            self.last_radar_streams_ms = now;
            self.refresh_radar_streams(now);
        }
        if self.markets_push_due(now) {
            self.push_markets();
        }
        self.discovery_tick(now);
        if now.saturating_sub(self.last_resync_ms) >= 1_000 {
            self.last_resync_ms = now;
            self.learn_from_engines();
            self.prune_finished();
            self.resync_subscriptions();
            self.refresh_stale(now);
            self.watchdog_tick(now);
            self.owed_resync_tick();
            // Safety net: a periodic re-sync while anything of ours is working on the exchange.
            let working = self.active_engine_count() > 0
                || self.stops_active()
                || !self.live_orders.is_empty();
            // A reconnect whose re-sync did not complete is asked again, sooner.
            let uncovered = self.exec_mode == ExecMode::Live
                && self.ws_connected
                && self.gap_started_ms.is_some()
                && !self.resync_inflight;
            if uncovered && now.saturating_sub(self.last_resync_check_ms) >= RESYNC_RETRY_MS {
                self.last_resync_check_ms = now;
                self.request_resync("reconnect");
            } else if working && now.saturating_sub(self.last_resync_check_ms) >= RESYNC_EVERY_MS {
                self.last_resync_check_ms = now;
                self.request_resync_working("periodic check");
            }
            if self.exec_mode == ExecMode::Paper {
                // Orders the simulator removed on its own reach their engines the way a re-sync
                // would, once a second (a stop whose market order keeps finding no liquidity is
                // placed again once a second, not on every book frame).
                self.deliver_paper_gone();
                self.sync_guard_positions();
                // Paper positions are always current.
                self.check_flat_brackets(|_| true);
                self.follow_account_positions(None, None, |_| true);
            }
        }
        if self.user.is_some()
            && now.saturating_sub(self.last_account_ms) >= self.account_every_ms(now)
            && !self.account_read_spared(now)
        {
            self.last_account_ms = now;
            // the dexes this desk has something on; every dex when its turn comes (30 s)
            self.refresh_account_hot();
        }
        // Contexts normally stream over the radar socket; one REST refresh a minute only if that
        // stream has gone silent.
        if now.saturating_sub(self.last_dex_ctx_ms) >= DEX_CTX_SILENCE_MS
            && now.saturating_sub(self.last_ctx_ms) >= CTX_REFRESH_EVERY_MS
        {
            self.last_ctx_ms = now;
            self.note_pac_silent();
            self.refresh_ctxs();
        }
        // (one request per dex: it waits while the minute is heavy, see `v120::IP_SOFT_CEILING`)
        if !self.universe.markets.is_empty()
            && now.saturating_sub(self.last_meta_ms) >= META_REFRESH_EVERY_MS
            && self.ip_room_for(20 * self.universe.loaded_dexs().len() as u32)
        {
            self.last_meta_ms = now;
            self.refresh_meta();
        }
        // The account's fee tier moves with its volume and its HYPE stake: read again every ten
        // minutes, every minute while the desk works with the base tier for lack of an answer.
        let fees_every = if self.universe.user_fees_known {
            USER_FEES_EVERY_MS
        } else {
            USER_FEES_RETRY_MS
        };
        if self.user.is_some()
            && !self.universe.markets.is_empty()
            && now.saturating_sub(self.last_fees_ms) >= fees_every
        {
            self.last_fees_ms = now;
            self.refresh_user_fees();
        }
        let every = self.onboarding_every(now);
        if now.saturating_sub(self.last_onboarding_ms) >= every {
            self.refresh_onboarding();
        }
        self.fee_tier_tick(now);
        self.l2_tick(now);
        self.reference_sync();
        self.leaders_sync();
        if now.saturating_sub(self.last_mids_ms) >= self.crash.gap(MIDS_EVERY_MS) {
            self.last_mids_ms = now;
            self.push_mids();
        }
        let since_state = now.saturating_sub(self.last_state_ms);
        if since_state >= STATE_EVERY_MS || (self.state_dirty && since_state >= STATE_DIRTY_MIN_MS)
        {
            self.last_state_ms = now;
            self.state_dirty = false;
            self.push_state(now);
            self.ext_bots_push(false);
        }
    }

    fn market_spec(&self, coin: &str) -> Option<MarketSpec> {
        let market = self.universe.get(coin)?;
        Some(MarketSpec {
            coin: market.coin.clone(),
            asset_id: market.asset_id,
            sz_decimals: market.sz_decimals,
            taker_fee: market.fees.taker,
            maker_fee: market.fees.maker,
            spot: market.is_spot(),
        })
    }

    /// Which builder fee tier a market is on (growth-mode HIP-3 markets pay the lower rate).
    fn builder_tier(&self, coin: &str) -> FeeTier {
        FeeTier::of(self.universe.get(coin).is_some_and(|m| m.growth_mode))
    }

    /// The fee stamp that goes on the wire with a market's orders. A release build always has a
    /// builder address, so it always stamps the charged rate; only a developer build without one
    /// sends orders with no builder code.
    fn action_stamp_for_tier(&self, tier: FeeTier) -> FeeStamp {
        #[cfg(any(
            debug_assertions,
            feature = "dev-allow-empty-builder",
            feature = "dev-custom-builder"
        ))]
        if !self.builder.is_active() {
            return FeeStamp::uncharged(tier);
        }
        self.builder.stamp_for(tier, &self.fee_standing)
    }

    /// The fee stamp the engines account with. Paper mode always charges the builder fee (even
    /// in a developer build without an address), so going live doesn't change the numbers.
    fn fee_stamp_for_tier(&self, tier: FeeTier) -> FeeStamp {
        match self.exec_mode {
            ExecMode::Paper => self.builder.stamp_for(tier, &self.fee_standing),
            ExecMode::Live => self.action_stamp_for_tier(tier),
        }
    }

    fn fee_stamp(&self, coin: &str) -> FeeStamp {
        self.fee_stamp_for_tier(self.builder_tier(coin))
    }

    /// The stamp an algorithm KERF takes nothing for accounts with (a person's Smart Maker, Ladder,
    /// Iceberg, a pair): no builder code, nothing charged.
    fn free_stamp(&self, coin: &str) -> FeeStamp {
        let tier = self.builder_tier(coin);
        match hl_core::builder::exempt_source(OrderSource::FreeAlgorithm) {
            Some(exempt) => FeeStamp::exempt(tier, exempt),
            None => self.fee_stamp_for_tier(tier),
        }
    }

    /// Whether a task KERF takes nothing for placed the order: any task but a Passive TWAP and a
    /// bot's Smart Maker.
    fn of_free_algorithm(&self, cloid: Option<&Cloid>) -> bool {
        cloid.and_then(parse_cloid).is_some_and(|(id, _, _)| {
            id != 0
                && self.source_of(Owner::Chase(id)) != OrderSource::Algorithm
                && !matches!(self.task_of_engine(id), Some(Owner::Twap(_)))
        })
    }

    /// [`Owner::source`], with a bot's Smart Maker told from a person's by the stamp it was
    /// started with: what the task accounts with is what its orders carry.
    fn source_of(&self, owner: Owner) -> OrderSource {
        match owner {
            Owner::Chase(id)
                if self
                    .chases
                    .get(&id)
                    .is_some_and(|chase| chase.config().fee.exempt_reason().is_none()) =>
            {
                OrderSource::Algorithm
            }
            _ => owner.source(),
        }
    }

    fn paper_fees(&self, coin: &str) -> PaperFees {
        let market = self.universe.get(coin);
        let fees = market.map(|m| m.fees);
        PaperFees {
            taker: fees.map(|f| f.taker).unwrap_or(0.00045),
            maker: fees.map(|f| f.maker).unwrap_or(0.00015),
            builder: self.fee_stamp(coin).rate(),
            spot: market.is_some_and(|m| m.is_spot()),
        }
    }

    /// One `order` action through the certified fee path: the builder code on a post-only order
    /// of an algorithm, no `builder` field on anything else (`hl_core::builder::exemption`).
    fn certified(
        &self,
        coin: &str,
        source: OrderSource,
        orders: Vec<OrderWire>,
    ) -> Result<Action, String> {
        let tier = self.builder_tier(coin);
        let exempt = hl_core::builder::exemption(source, &orders);
        let stamp = match exempt {
            Some(exempt) => FeeStamp::exempt(tier, exempt),
            None => self.action_stamp_for_tier(tier),
        };
        let mut action =
            CertifiedOrderBatch::new(orders.into_iter().map(|o| stamp.stamp(o)).collect())
                .and_then(|batch| batch.into_action(&self.builder))
                .map_err(|e| e.to_string())?;
        // an account the VIP rule lets go free carries no code, as in 1.2
        if exempt.is_some() && !self.action_stamp_for_tier(tier).is_waived() {
            self.zero_code(&mut action);
        }
        Ok(action)
    }

    /// An order the rule lets go free carries KERF's code at a fee of 0, as in 1.2 every order
    /// carried it: only on an account that has approved KERF's builder (an account that has not
    /// would have it refused), and not after the exchange refused such a code in this session.
    fn zero_code(&self, action: &mut Action) {
        let approved = self.approved_tenths.is_some_and(|t| t > 0);
        if let (true, Some(address), Action::Order { builder, .. }) =
            (self.zero_code && approved, self.builder.address, action)
        {
            if builder.is_none() {
                *builder = Some(hl_core::actions::BuilderWire {
                    b: address.to_hex(),
                    f: 0,
                });
            }
        }
    }

    fn on_zero_code_refused(&mut self, coin: &str, reason: String) {
        let first = self.zero_code;
        self.zero_code = false;
        self.log_exec(
            "builder",
            "zero code",
            coin,
            format!("the exchange refused KERF's code at a fee of 0 ({reason}) - the order went again at once without it; orders that pay KERF nothing go without the code for the rest of this session"),
            "sent without the builder code".into(),
            true,
            Timing::default(),
        );
        if first {
            self.alert(
                AlertLevel::Info,
                coin,
                "orders that pay KERF nothing now go without its code (the exchange refused a code at a fee of 0)".into(),
            );
        }
        self.state_dirty = true;
    }

    fn mid_of(&self, coin: &str) -> Option<f64> {
        self.books
            .get(coin)
            .and_then(|b| b.mid())
            .or_else(|| self.mids.get(coin).copied())
            .or_else(|| {
                self.universe
                    .get(coin)
                    .and_then(|m| m.ctx)
                    .map(|c| c.mid_px.unwrap_or(c.mark_px))
            })
    }

    /// The price a PAPER position is valued at: the exchange's mark, as Hyperliquid counts a live one, and the same
    /// number the market's header shows. The middle of the book while the mark has not come for a while, and for spot,
    /// which has no mark of its own.
    pub(super) fn paper_mark(&self, coin: &str) -> Option<f64> {
        let heard = self.ctx_rx.get(coin).copied().unwrap_or_default();
        self.ctxs
            .get(coin)
            .filter(|_| self.is_perp(coin) && now_ms().saturating_sub(heard) <= STALE_SILENT_MS)
            .map(|ctx| ctx.mark_px)
            .filter(|px| *px > 0.0)
            .or_else(|| self.mid_of(coin))
    }

    /// Builds the exchange action for a command of `owner`. This is the only place orders are
    /// assembled, and every order goes through the certified fee path ([`Core::certified`]).
    fn build_action(&self, owner: Owner, cmd: &ExecCmd) -> Result<Action, String> {
        let mut action = self.assemble_action(owner, cmd)?;
        self.bot_dress(cmd, &mut action);
        Ok(action)
    }

    fn assemble_action(&self, owner: Owner, cmd: &ExecCmd) -> Result<Action, String> {
        let source = self.source_of(owner);
        Ok(match cmd {
            ExecCmd::Place {
                coin,
                asset,
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
                ..
            } => self.certified(
                coin,
                source,
                vec![OrderWire::limit(
                    *asset,
                    *is_buy,
                    *px,
                    *sz,
                    *tif,
                    *reduce_only,
                    Some(*cloid),
                )],
            )?,
            ExecCmd::Modify {
                asset,
                oid,
                is_buy,
                px,
                sz,
                reduce_only,
                tif,
                cloid,
                ..
            } => Action::BatchModify {
                modifies: vec![ModifyWire {
                    oid: OidOrCloid::Oid(*oid),
                    order: OrderWire::limit(
                        *asset,
                        *is_buy,
                        *px,
                        *sz,
                        *tif,
                        *reduce_only,
                        Some(*cloid),
                    ),
                }],
            },
            // The same trigger with another size: one atomic replace, so the position is never without its stop.
            ExecCmd::ModifyTrigger {
                asset,
                oid,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
                ..
            } => Action::BatchModify {
                modifies: vec![ModifyWire {
                    oid: OidOrCloid::Oid(*oid),
                    order: OrderWire::trigger(
                        *asset,
                        *is_buy,
                        *limit_px,
                        *sz,
                        *reduce_only,
                        *trigger_px,
                        true,
                        *tpsl,
                        Some(*cloid),
                    ),
                }],
            },
            ExecCmd::Cancel { asset, oid, .. } => Action::Cancel {
                cancels: vec![CancelWire { a: *asset, o: *oid }],
                fast: self.fast_by_oid(std::iter::once(*oid)),
            },
            // One `order` action for the whole grid: one request, one signature, the builder
            // code on every order.
            ExecCmd::PlaceBatch {
                coin,
                asset,
                orders,
                ..
            } => self.certified(
                coin,
                source,
                orders
                    .iter()
                    .map(|o| {
                        OrderWire::limit(
                            *asset,
                            o.is_buy,
                            o.px,
                            o.sz,
                            o.tif,
                            o.reduce_only,
                            Some(o.cloid),
                        )
                    })
                    .collect(),
            )?,
            ExecCmd::CancelBatch { cancels, .. } => Action::Cancel {
                cancels: cancels
                    .iter()
                    .map(|(asset, oid)| CancelWire { a: *asset, o: *oid })
                    .collect(),
                fast: self.fast_by_oid(cancels.iter().map(|(_, oid)| *oid)),
            },
            // An entry with its target and stop: Hyperliquid's own `normalTpsl` group, whole. The
            // exchange holds the children until the entry fills; the desk never sends them apart.
            ExecCmd::PlaceTpsl {
                coin,
                asset,
                entry,
                children,
                ..
            } => {
                let mut wires = vec![OrderWire::limit(
                    *asset,
                    entry.is_buy,
                    entry.px,
                    entry.sz,
                    entry.tif,
                    entry.reduce_only,
                    Some(entry.cloid),
                )];
                wires.extend(children.iter().map(|c| {
                    OrderWire::trigger(
                        *asset,
                        c.is_buy,
                        c.limit_px,
                        c.sz,
                        true,
                        c.trigger_px,
                        true,
                        c.tpsl,
                        Some(c.cloid),
                    )
                }));
                let mut action = self.certified(coin, source, wires)?;
                if let Action::Order {
                    grouping, builder, ..
                } = &mut action
                {
                    *grouping = hl_core::actions::Grouping::NormalTpsl;
                    // a group of an entry and its stops goes without the code at a fee of 0
                    if builder.as_ref().is_some_and(|b| b.f == 0) {
                        *builder = None;
                    }
                }
                action
            }
            // A market trigger resting on Hyperliquid's servers: an exchange stop (reduce-only) or
            // a stop-entry.
            ExecCmd::PlaceTrigger {
                coin,
                asset,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
                ..
            } => self.certified(
                coin,
                source,
                vec![OrderWire::trigger(
                    *asset,
                    *is_buy,
                    *limit_px,
                    *sz,
                    *reduce_only,
                    *trigger_px,
                    true,
                    *tpsl,
                    Some(*cloid),
                )],
            )?,
            ExecCmd::CancelByCloid { asset, cloid, .. } => Action::CancelByCloid {
                cancels: vec![CancelByCloidWire {
                    asset: *asset,
                    cloid: cloid.to_hex(),
                }],
                fast: self.fast_by_cloid(std::iter::once(cloid)),
            },
            ExecCmd::CancelByCloidBatch { asset, cloids, .. } => Action::CancelByCloid {
                cancels: cloids
                    .iter()
                    .map(|c| CancelByCloidWire {
                        asset: *asset,
                        cloid: c.to_hex(),
                    })
                    .collect(),
                fast: self.fast_by_cloid(cloids.iter()),
            },
        })
    }

    fn run_cmds(&mut self, owner: Owner, commands: Vec<ExecCmd>) {
        for command in commands {
            self.exec(owner, command);
        }
    }

    fn exec(&mut self, owner: Owner, cmd: ExecCmd) {
        // The order check comes first: a price or a size that is not above zero (a missing or
        // non-finite number reads as zero) is refused here, before the price corridor could
        // turn it into an order, before the rate guard counts it, before anything is noted.
        if let Some(message) = self.bad_order_number(&cmd) {
            self.refuse_bad_number(owner, &cmd, message);
            return;
        }
        let decide_us = self.origin.map(|at| at.elapsed().as_micros() as u64);
        // Every IOC is priced inside the exchange's price corridor before anything else sees it.
        let (cmd, band_asked) = self.band_gate(cmd);
        let kind = cmd.kind();
        let coin = cmd.coin().to_string();
        // the dex an order of ours goes to is read with every snapshot from now on
        self.poll.touch(hip3::split_coin(&coin).0, now_ms());
        let req_id = cmd.req_id();
        let spot = self.universe.get(&coin).is_some_and(|m| m.is_spot());
        // A trigger this session sent: never taken for an earlier session's (see `own_trigger`).
        if let ExecCmd::PlaceTrigger { cloid, .. } | ExecCmd::ModifyTrigger { cloid, .. } = &cmd {
            self.placed_triggers.insert(*cloid);
        }
        self.note_placing(owner, &cmd);
        self.note_placing_more(owner, &cmd);
        self.note_sent(owner, &cmd);
        self.bot_work_order(&cmd);
        // Spot gate: nothing reduce-only, no stop, and no sell beyond the free tokens.
        let cmd = match self.spot_gate(cmd) {
            Ok(cmd) => cmd,
            Err(refused) => {
                let (refused, result) = *refused;
                // a sell that waits for the cancels of the resting sells: tried again the tick
                // the stream has closed them (`spot_cancel_wait_tick`)
                if matches!(&result, ExecResult::Rejected { message, .. } if message == spot_desk::SPOT_CANCEL_WAIT)
                {
                    self.spot_cancel_waits.insert(coin.clone());
                }
                let detail = self.exec_detail(&refused);
                let timing = Timing {
                    decide_us,
                    ..Default::default()
                };
                let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                    owner,
                    req_id,
                    result,
                    timing,
                    kind,
                    coin,
                    detail,
                }));
                return;
            }
        };
        let detail = self.exec_detail(&cmd);
        let detail = match band_asked {
            Some(asked) => format!(
                "{detail} (asked {}: outside the exchange's price corridor)",
                px::wire(asked)
            ),
            None => detail,
        };

        // Guard gate: a reduce-only market accepts nothing that could add exposure.
        if cmd.can_add_exposure() && self.reduce_only.contains(&coin) {
            let result = ExecResult::blocked("blocked by HIP-3 Guard: market is reduce-only");
            let timing = Timing {
                decide_us,
                ..Default::default()
            };
            let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                owner,
                req_id,
                result,
                timing,
                kind,
                coin,
                detail,
            }));
            return;
        }

        // Panic barrier: an engine from before CANCEL ALL / FLATTEN ALL places nothing new.
        if let Some(why) = self.panic_barrier(owner, &cmd) {
            let result = ExecResult::blocked(why);
            let timing = Timing {
                decide_us,
                ..Default::default()
            };
            let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                owner,
                req_id,
                result,
                timing,
                kind,
                coin,
                detail,
            }));
            return;
        }

        // Rate guard: no engine may burn the account's request budget in a loop.
        let class = action_class(owner, &cmd, spot);
        // The address budget is charged per action: a batch of n orders or cancels costs n.
        if let Verdict::Deny {
            reason,
            retry_in_ms,
        } = self
            .limiter
            .check_weighted(class, cmd.weight(), cmd.is_cancel(), now_ms())
        {
            let reason = serde_json::to_value(reason)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_default();
            // Engines retry by themselves. A click, a guard protection or a re-sync cleanup has
            // nobody to do that: it is held and sent as soon as the guard allows - never dropped.
            if class == ActionClass::Essential
                && matches!(owner, Owner::Manual | Owner::Guard | Owner::Resync)
                && self.deferred.len() < self.held_room(req_id)
            {
                let wait = retry_in_ms.max(1);
                if !self.resending_held {
                    let note = format!("{RATE_GUARD}: {reason} - held, sent again in {wait} ms");
                    self.log_exec(
                        owner.label(),
                        kind,
                        &coin,
                        detail,
                        note,
                        true,
                        Timing {
                            decide_us,
                            ..Default::default()
                        },
                    );
                }
                self.deferred.push_back(Deferred {
                    due_ms: now_ms() + wait,
                    owner,
                    cmd,
                });
                return;
            }
            let message = format!("{RATE_GUARD}: {reason} - retry in {retry_in_ms} ms");
            let result = ExecResult::Rejected {
                kind: RejectKind::RateLimited,
                message,
            };
            let timing = Timing {
                decide_us,
                ..Default::default()
            };
            let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                owner,
                req_id,
                result,
                timing,
                kind,
                coin,
                detail,
            }));
            return;
        }
        if cmd.is_cancel() {
            self.panic_note_cancel(owner, req_id);
            let oids: Vec<u64> = match &cmd {
                ExecCmd::Cancel { oid, .. } => vec![*oid],
                ExecCmd::CancelBatch { cancels, .. } => {
                    cancels.iter().map(|(_, oid)| *oid).collect()
                }
                _ => Vec::new(),
            };
            if !oids.is_empty() && self.exec_mode == ExecMode::Live {
                self.cancel_oids.insert((owner, req_id), oids);
            }
        }
        self.stats.orders_sent += match &cmd {
            ExecCmd::PlaceBatch { orders, .. } => orders.len() as u64,
            ExecCmd::CancelBatch { cancels, .. } => cancels.len() as u64,
            ExecCmd::CancelByCloidBatch { cloids, .. } => cloids.len() as u64,
            ExecCmd::PlaceTpsl { children, .. } => 1 + children.len() as u64,
            _ => 1,
        };

        // whether this went out as an emergency close, without the builder code
        let mut bare_close = false;
        let action = match self.build_action(owner, &cmd) {
            Ok(action) => {
                // `build_action` assembles every placement through `CertifiedOrderBatch`.
                if matches!(
                    cmd,
                    ExecCmd::Place { .. }
                        | ExecCmd::PlaceBatch { .. }
                        | ExecCmd::PlaceTrigger { .. }
                        | ExecCmd::PlaceTpsl { .. }
                ) {
                    self.stats.certified += 1;
                }
                // An emergency close carries no builder code from its first attempt: a refusal
                // over the fee would cost a round trip to the exchange (`emergency_close`).
                let action = match hl_core::builder::emergency_without_builder(&action) {
                    Some(bare) if self.emergency_close(owner, &cmd) => {
                        bare_close = true;
                        bare
                    }
                    _ => action,
                };
                // The randomized tests check every command that is about to be signed.
                #[cfg(test)]
                fuzz_tests::observe_wire(self, owner, &cmd, &action);
                action
            }
            Err(message) => {
                let result = ExecResult::rejected(message);
                let timing = Timing {
                    decide_us,
                    ..Default::default()
                };
                let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                    owner,
                    req_id,
                    result,
                    timing,
                    kind,
                    coin,
                    detail,
                }));
                return;
            }
        };
        // A protective close: what it can close at most (the guard sizes it from the position it
        // last saw, a reduce-only order fills no more than what is open), to tell a close that
        // left part of the position open (see `on_exec_done`).
        if let (
            Owner::Guard,
            ExecCmd::Place {
                sz,
                is_buy,
                tif: Tif::Ioc,
                ..
            },
        ) = (owner, &cmd)
        {
            let now = now_ms();
            let open = self.position_of(&coin).abs();
            let asked = if open.is_zero() { *sz } else { (*sz).min(open) };
            self.guard_closes
                .retain(|_, close| now.saturating_sub(close.sent_ms) < 120_000);
            self.guard_closes.insert(
                req_id,
                GuardClose {
                    asked,
                    is_buy: *is_buy,
                    sent_ms: now,
                },
            );
        }
        // the journal's ids of the line: the client order id and the builder code it leaves with
        let (line_cloid, line_builder) =
            line_ids_of(&action, self.builder.address.map(|a| a.to_hex()).as_deref());
        match self.exec_mode {
            ExecMode::Paper => {
                // Sign with a throw-away key: same code path as live, honest signing time,
                // and nothing is ever sent.
                let sign_us = sign_action(
                    &self.paper_wallet,
                    &action,
                    None,
                    self.client.next_nonce(&self.paper_wallet.address()),
                    self.network,
                )
                .map(|signed| signed.sign_us)
                .ok();
                let mut fees = self.paper_fees(&coin);
                // as live: only an order that leaves with the builder code pays the builder fee
                // (a post-only order of an algorithm; never an emergency close)
                let by_rule = match &action {
                    Action::Order { orders, .. } => {
                        hl_core::builder::exemption(self.source_of(owner), orders).is_none()
                    }
                    _ => false,
                };
                if bare_close || !by_rule {
                    fees.builder = 0.0;
                }
                if let Some(theirs) = self.bot_paper_extra(&cmd).filter(|_| !bare_close) {
                    fees.builder = theirs;
                }
                let cut = self.paper.cut_to(&cmd);
                let (result, fills) = match self.paper_refusal(&cmd) {
                    Some((words, status)) => (self.paper.refuse(&cmd, words, status), Vec::new()),
                    None => self
                        .paper
                        .execute(&cmd, self.books.get(&coin), fees, now_ms()),
                };
                let finals = self.paper.take_finals();
                self.bot_paper_done(req_id, &result, cut, &finals);
                let timing = Timing {
                    decide_us,
                    sign_us,
                    ack_ms: None,
                    cloid: line_cloid,
                    builder: line_builder,
                    ..Default::default()
                };
                let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                    owner,
                    req_id,
                    result,
                    timing,
                    kind,
                    coin,
                    detail,
                }));
                for fill in fills {
                    let _ = self.tx.send(CoreMsg::PaperFill(fill));
                }
                // the order stream's word on the orders this ended, after the answer and the fills
                for last in finals {
                    let _ = self.tx.send(CoreMsg::PaperFinal(last));
                }
            }
            ExecMode::Live => {
                let Some(agent) = self.agent.clone() else {
                    let result = ExecResult::rejected("no agent wallet loaded");
                    let timing = Timing {
                        decide_us,
                        ..Default::default()
                    };
                    let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                        owner,
                        req_id,
                        result,
                        timing,
                        kind,
                        coin,
                        detail,
                    }));
                    return;
                };
                // The exchange does not know this agent: nothing is sent until it is approved again.
                if self.agent_gone_ms.is_some() {
                    let result = ExecResult::blocked(AGENT_GONE);
                    let timing = Timing {
                        decide_us,
                        ..Default::default()
                    };
                    let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                        owner,
                        req_id,
                        result,
                        timing,
                        kind,
                        coin,
                        detail,
                    }));
                    return;
                }
                // A sub-account is traded with its address as the vault: until we know which
                // kind of account this is, nothing is signed (it could land on the master).
                let not_tradable = match self.account_role {
                    AccountRole::Unknown => {
                        Some("verifying the account with Hyperliquid - retrying shortly")
                    }
                    AccountRole::Unsupported(reason) => Some(reason),
                    AccountRole::Master | AccountRole::SubAccount { .. } => None,
                };
                if let Some(reason) = not_tradable {
                    let result = ExecResult::blocked(reason);
                    let timing = Timing {
                        decide_us,
                        ..Default::default()
                    };
                    let _ = self.tx.send(CoreMsg::Exec(ExecDone {
                        owner,
                        req_id,
                        result,
                        timing,
                        kind,
                        coin,
                        detail,
                    }));
                    return;
                }
                // an IOC is remembered until its answer: refused for its price, it goes again
                self.band_note_sent(owner, &cmd);
                // an ordinary placement carries an expiry in the exchange's time (`core_expiry.rs`)
                let desks = self.expires_after_for(owner, &cmd, now_ms());
                // a bot's own `expiresAfter` goes with its order when it is the sooner one; its refusal says
                // nothing of this machine's clock
                let expires_after = [desks, self.bot_expiry(&cmd)].into_iter().flatten().min();
                let desks_expiry = expires_after.is_some() && expires_after == desks;
                let expiry_s = self.cfg.expires_after_s;
                if desks_expiry {
                    self.expiry.sent += 1;
                }
                let vault = self.vault;
                let (client, tx) = (self.client.clone(), self.tx.clone());
                let is_cancel = cmd.is_cancel();
                let is_trigger = matches!(
                    cmd,
                    ExecCmd::PlaceTrigger { .. } | ExecCmd::ModifyTrigger { .. }
                );
                let batch_len = match &cmd {
                    ExecCmd::PlaceBatch { orders, .. } => Some(orders.len()),
                    ExecCmd::CancelBatch { cancels, .. } => Some(cancels.len()),
                    ExecCmd::CancelByCloidBatch { cloids, .. } => Some(cloids.len()),
                    ExecCmd::PlaceTpsl { children, .. } => Some(1 + children.len()),
                    _ => None,
                };
                tokio::spawn(async move {
                    let convert = |status: Option<&OrderStatus>| match status {
                        Some(OrderStatus::Resting { oid }) => ExecResult::Resting { oid: *oid },
                        Some(OrderStatus::Filled {
                            oid,
                            total_sz,
                            avg_px,
                        }) => ExecResult::Filled {
                            oid: *oid,
                            total_sz: *total_sz,
                            avg_px: *avg_px,
                        },
                        Some(OrderStatus::Success) if is_cancel => ExecResult::Canceled,
                        Some(OrderStatus::Error(message)) => ExecResult::rejected(message.clone()),
                        // A trigger order is accepted with a status that is not "resting" in some
                        // cases ("waitingForTrigger"): anything but an error means it is on the book.
                        Some(OrderStatus::Success | OrderStatus::Other(_)) if is_trigger => {
                            ExecResult::Resting { oid: 0 }
                        }
                        // a child of a `normalTpsl` group: held by the exchange until its entry
                        // fills ("waitingForFill"), or already armed ("waitingForTrigger")
                        Some(OrderStatus::Other(Value::String(word)))
                            if word.starts_with("waitingFor") =>
                        {
                            ExecResult::Resting { oid: 0 }
                        }
                        other => ExecResult::rejected(format!("unexpected status: {other:?}")),
                    };
                    let mut answer = client
                        .exchange_for_expiring(&agent, &action, vault.as_ref(), expires_after)
                        .await;
                    // an answer of the exchange's (not a lost one, not a 429): what an expiry is judged by
                    let heard = matches!(answer, Ok(_) | Err(hl_core::Error::Exchange(_)));
                    // The emergency path: a close the exchange refused for its builder code (the
                    // approval revoked, a fee cap, a market that takes none) goes again at once
                    // without the code. Only what cannot add exposure has such a copy.
                    if let Some(reason) = builder_refusal_of(&answer) {
                        // a code at a fee of 0 the exchange will not take: the order goes again
                        // at once without it, never refused to the person for it
                        if let Some(bare) = hl_core::builder::without_zero_code(&action) {
                            let _ = tx.send(CoreMsg::ZeroCodeRefused {
                                coin: coin.clone(),
                                reason,
                            });
                            answer = client.exchange_for(&agent, &bare, vault.as_ref()).await;
                        } else if let Some(bare) =
                            hl_core::builder::emergency_without_builder(&action)
                        {
                            let _ = tx.send(CoreMsg::BuilderDropped {
                                coin: coin.clone(),
                                reason,
                            });
                            answer = client.exchange_for(&agent, &bare, vault.as_ref()).await;
                        }
                    }
                    // A cancel that went with the fast flag and was refused for anything but the
                    // order being gone (a trigger takes none) goes again at once without it.
                    if let Some(plain) = action.without_fast() {
                        if let Some(refusal) = priority_desk::fast_refusal_of(&answer) {
                            let _ = tx.send(CoreMsg::FastCancelRefused {
                                coin: coin.clone(),
                                reason: refusal.reason,
                                whole: refusal.whole,
                            });
                            answer = client.exchange_for(&agent, &plain, vault.as_ref()).await;
                        }
                    }
                    let (result, timing) = match answer {
                        Ok((response, t)) => {
                            let result = match batch_len {
                                // One status per element, in order; one error for the whole
                                // batch is every element's.
                                Some(n) => ExecResult::Batch(
                                    v122::batch_statuses(&response.statuses, n)
                                        .into_iter()
                                        .map(convert)
                                        .collect(),
                                ),
                                None => convert(response.statuses.first()),
                            };
                            (
                                result,
                                Timing {
                                    decide_us,
                                    sign_us: Some(t.sign_us),
                                    ack_ms: Some(t.ack_ms),
                                    send_us: Some(t.send_us),
                                    nonce: Some(t.nonce),
                                    cloid: line_cloid,
                                    builder: line_builder,
                                },
                            )
                        }
                        Err(hl_core::Error::RateLimited) => (
                            ExecResult::Rejected {
                                kind: RejectKind::RateLimited,
                                message: "HTTP 429: rate limited".into(),
                            },
                            Timing {
                                decide_us,
                                ..Default::default()
                            },
                        ),
                        Err(hl_core::Error::Exchange(message)) => (
                            ExecResult::rejected(message),
                            Timing {
                                decide_us,
                                ..Default::default()
                            },
                        ),
                        Err(other) => (
                            ExecResult::transport(other.to_string()),
                            Timing {
                                decide_us,
                                ..Default::default()
                            },
                        ),
                    };
                    // an order that carried an expiry: refused for it (in the desk's own words), or not
                    let result = if desks_expiry {
                        let (result, expired) = expiry_desk::relabel(result, expiry_s);
                        if heard {
                            let message = match &result {
                                ExecResult::Rejected { message, .. } if expired => message.clone(),
                                _ => String::new(),
                            };
                            let _ = tx.send(CoreMsg::ExpiryAnswer {
                                expired,
                                coin: coin.clone(),
                                message,
                            });
                        }
                        result
                    } else {
                        result
                    };
                    let _ = tx.send(CoreMsg::Exec(ExecDone {
                        owner,
                        req_id,
                        result,
                        timing,
                        kind,
                        coin,
                        detail,
                    }));
                });
            }
        }
    }

    /// How the execution log describes a command (prices on the market's own grid).
    pub(super) fn exec_detail(&self, cmd: &ExecCmd) -> String {
        let grid = self
            .universe
            .get(cmd.coin())
            .map(|m| m.grid())
            .unwrap_or(px::Grid::perp(0));
        let tick_px =
            |value: Decimal| format!("{:.*}", px::px_decimals_at(value, grid) as usize, value);
        match cmd {
            ExecCmd::Place {
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                ..
            } => format!(
                "{} {} @ {} {:?}{}",
                if *is_buy { "BUY" } else { "SELL" },
                px::wire(*sz),
                tick_px(*px),
                tif,
                if *reduce_only { " reduce-only" } else { "" }
            ),
            ExecCmd::Modify { px, sz, oid, .. } => {
                format!("oid {oid} -> {} @ {}", px::wire(*sz), tick_px(*px))
            }
            ExecCmd::ModifyTrigger {
                trigger_px,
                sz,
                oid,
                ..
            } => format!(
                "oid {oid} -> {} trigger {}",
                px::wire(*sz),
                tick_px(*trigger_px)
            ),
            ExecCmd::Cancel { oid, .. } => format!("oid {oid}"),
            ExecCmd::PlaceBatch { orders, .. } => {
                let side = if orders.first().is_some_and(|o| o.is_buy) {
                    "BUY"
                } else {
                    "SELL"
                };
                let first = orders.first().map(|o| tick_px(o.px)).unwrap_or_default();
                let last = orders.last().map(|o| tick_px(o.px)).unwrap_or_default();
                let size: Decimal = orders.iter().map(|o| o.sz).sum();
                format!(
                    "{side} {} orders {first} ... {last}, {} total, {} - one request",
                    orders.len(),
                    px::wire(size),
                    batch_tif_words(orders)
                )
            }
            ExecCmd::CancelBatch { cancels, .. } => {
                format!("{} orders - one request", cancels.len())
            }
            ExecCmd::PlaceTpsl {
                entry, children, ..
            } => format!(
                "{} {} @ {} with {} TP/SL held by Hyperliquid until it fills - one request",
                if entry.is_buy { "BUY" } else { "SELL" },
                px::wire(entry.sz),
                tick_px(entry.px),
                children.len()
            ),
            ExecCmd::PlaceTrigger {
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only: false,
                ..
            } => format!(
                "ENTRY {} {} trigger {} (market, limit {}) rests on Hyperliquid, opens when the mark {} it",
                if *is_buy { "BUY" } else { "SELL" },
                px::wire(*sz),
                tick_px(*trigger_px),
                tick_px(*limit_px),
                if (*tpsl == Tpsl::Sl) == *is_buy {
                    "rises to"
                } else {
                    "falls to"
                }
            ),
            ExecCmd::PlaceTrigger {
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                ..
            } => format!(
                "{} {} {} trigger {} (market, limit {}) reduce-only, rests on Hyperliquid",
                if *tpsl == Tpsl::Sl {
                    "STOP"
                } else {
                    "TAKE-PROFIT"
                },
                if *is_buy { "BUY" } else { "SELL" },
                px::wire(*sz),
                tick_px(*trigger_px),
                tick_px(*limit_px)
            ),
            ExecCmd::CancelByCloid { cloid, .. } => format!("cloid {}", cloid.to_hex()),
            ExecCmd::CancelByCloidBatch { cloids, .. } => {
                format!("{} orders by client id - one request", cloids.len())
            }
        }
    }

    /// Keeps the HTTPS connection to the exchange open. A connection nothing has used for a while
    /// is closed by the far side, and the next request - CANCEL ALL after two quiet minutes -
    /// would then wait for a TCP and a TLS handshake (about 150 ms more from here, a second on a
    /// cold resolver). One light read (`exchangeStatus`, weight 2) when the client has been idle
    /// for `KEEP_WARM_IDLE_MS`: at most three a minute, none while the desk talks anyway.
    fn keep_warm(&mut self, now: u64) {
        if self.offline || now.saturating_sub(self.last_keep_warm_ms) < KEEP_WARM_IDLE_MS {
            return;
        }
        if self
            .client
            .idle_ms(now)
            .is_some_and(|idle| idle < KEEP_WARM_IDLE_MS)
        {
            return;
        }
        self.last_keep_warm_ms = now;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            if let Ok(rtt) = client.ping().await {
                let _ = tx.send(CoreMsg::ApiPing(rtt));
            }
        });
    }

    /// A close went out again without its builder code: said once a minute, never silently.
    fn on_builder_dropped(&mut self, coin: &str, reason: String) {
        let now = now_ms();
        let text = format!(
            "the exchange refused the builder code of a closing order ({reason}) - sent again at once without it. Closes never wait for a fee; approve the builder fee again in Setup -> Account"
        );
        self.log_exec(
            "builder",
            "emergency",
            coin,
            text.clone(),
            "sent without the builder code".into(),
            true,
            Timing::default(),
        );
        if now.saturating_sub(self.builder_dropped_ms) >= 60_000 {
            self.builder_dropped_ms = now;
            self.alert(AlertLevel::Critical, coin, text);
            // what the exchange says of the approval now, not at the next turn
            self.refresh_onboarding();
        }
        self.state_dirty = true;
    }

    /// The exchange's clock against ours, read once at the start.
    fn on_clock_skew(&mut self, skew_ms: i64, rtt_ms: f64) {
        self.clock_skew_ms = Some(skew_ms);
        // (a read slower than a second measures the network: not used for an expiry)
        if rtt_ms < 1_000.0 {
            self.expiry
                .sample((now_ms() as i64 - skew_ms) as u64, now_ms());
        }
        // a read slower than the limit itself measures the network, not the clock
        if skew_ms.abs() > CLOCK_SKEW_WARN_MS && rtt_ms < CLOCK_SKEW_WARN_MS as f64 {
            let text = format!(
                "this machine's clock is {:.1} s {} Hyperliquid's (read in {rtt_ms:.0} ms). Order nonces are the local time: the exchange refuses actions signed too far from its own clock. Synchronize the system clock (NTP), then restart KERF",
                skew_ms.abs() as f64 / 1_000.0,
                if skew_ms > 0 { "ahead of" } else { "behind" }
            );
            tracing::warn!("{text}");
            self.alert(AlertLevel::Critical, "", text);
        }
        self.state_dirty = true;
    }

    /// The exchange does not know the agent: every engine's next order is refused here, without a
    /// request (a retry storm against an unknown signer only burns the IP address's allowance), the
    /// automation API is put on PAUSE BOTS, and the person is told what to do, once.
    fn on_agent_gone(&mut self, message: &str, now: u64) {
        if self.agent_gone_ms.is_some() {
            return;
        }
        self.agent_gone_ms = Some(now);
        if self.ext_flags.is_api_on() && !self.ext_flags.is_paused() {
            self.ext_pause_because(
                "agent_gone",
                format!("Hyperliquid no longer accepts the agent wallet (\"{message}\"): approve the agent again in Setup -> Account, then RESUME BOTS"),
                now,
            );
        }
        let text = format!(
            "AGENT WALLET NOT VALID: Hyperliquid answered \"{message}\". The agent expired or was replaced: KERF has stopped sending - engines are held and nothing is retried. Open Setup -> Account and approve the agent again; resting orders and exchange stops stay on the exchange as they are"
        );
        self.log_exec(
            "agent",
            "agent",
            "",
            text.clone(),
            "held".into(),
            false,
            Timing::default(),
        );
        self.alert(AlertLevel::Critical, "", text);
        // what the exchange says about the agent now, not at the next minute
        self.refresh_onboarding();
        self.state_dirty = true;
    }

    fn on_exec_done(&mut self, done: ExecDone) {
        let now = now_ms();
        let done = self.spot_balance_race(done, now);
        if let ExecResult::Rejected { message, .. } = &done.result {
            if self.exec_mode == ExecMode::Live && is_agent_gone(message) {
                self.on_agent_gone(&message.clone(), now);
            }
        }
        // Every owner numbers its requests from one: an answer belongs to the owner AND the number.
        // A bot's orders go out as the person's.
        let asked = (done.owner, done.req_id);
        // a bot's own order that the exchange refused is told to the bot (its answer and its journal),
        // not raised on the desk as a failure of the person's; a bot's exit that fails still is
        let bots_order = done.owner == Owner::Manual && self.bots.is_order_in_flight(done.req_id);
        // the log names the bot whose action this was (its order, cancel or exit), not the person
        let label = match self.bots.bot_of_req(done.req_id) {
            Some(bot) if done.owner == Owner::Manual => format!("bot#{bot}"),
            _ => done.owner.label(),
        };
        if done.owner == Owner::Manual {
            self.bot_answer(done.req_id, &done.result);
        }
        self.panic_cancel_answered(asked, now);
        self.cancel_answered(asked, &done.result, now);
        self.placed_answer(asked, &done.result);
        self.placed_more_answer(asked, &done.result);
        // a new closing order of a bot rests now: with it its stops, or its targets, may be more than it holds
        if done.owner == Owner::Manual {
            self.bot_oversize_answered();
        }
        // the exchange's own acknowledgement of an order action: what the desk's maker races with
        if self.exec_mode == ExecMode::Live {
            if let Some(ack_ms) = done.timing.ack_ms {
                self.rtt.note_ack(now, ack_ms);
            }
        }
        match &done.result {
            ExecResult::Rejected {
                kind: RejectKind::RateLimited,
                message,
            } if !message.starts_with(RATE_GUARD) => {
                let class = rate_limit_class(message);
                let before = self.limiter.view(now);
                let quiet = match class {
                    RateLimitClass::Ip => !self.limiter.is_backing_off(now),
                    RateLimitClass::WalletQuota => before.state != "budget-exhausted",
                };
                let backoff = self.limiter.on_limit(class, now);
                if quiet {
                    let text = match class {
                        RateLimitClass::Ip => format!(
                            "Network / IP limit (HTTP 429): this IP address sent too much to Hyperliquid in the last minute - new entries and re-quotes pause for {} s (exits keep going). On a shared VPS address it can be another tenant's traffic",
                            backoff / 1000
                        ),
                        RateLimitClass::WalletQuota => "Wallet quota (userRateLimit): the address is out of requests - re-quotes and new entries stop until the budget grows (1 request per 1 USDC traded); cancels go out at once, exits one every 10 s".to_string(),
                    };
                    self.alert(AlertLevel::Critical, &done.coin, text);
                    self.state_dirty = true;
                }
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => {
                // The order may or may not be on the book: the engine clears its own doubt, and
                // the account is re-synchronized shortly as well.
                if self.exec_mode == ExecMode::Live && !done.kind.starts_with("cancel") {
                    self.resync_due_ms
                        .get_or_insert(now + RESYNC_AFTER_ERROR_MS);
                }
            }
            ExecResult::Rejected {
                kind: RejectKind::Blocked,
                ..
            } => {}
            ExecResult::Rejected { message, .. } if message.starts_with(RATE_GUARD) => {}
            // refused here, never sent: says nothing of the exchange's limits
            ExecResult::Rejected { message, .. } if message.starts_with(ORDER_CHECK) => {}
            _ => self.limiter.on_accepted(now),
        }
        let short = short_fill(&done);
        let (ok, result_text) = match &done.result {
            ExecResult::Resting { oid } => (true, format!("resting oid {oid}")),
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => (
                true,
                match &short {
                    Some(asked) => format!(
                        "filled {} of {asked} @ {}",
                        px::wire(*total_sz),
                        px::wire(*avg_px)
                    ),
                    None => format!("filled {} @ {}", px::wire(*total_sz), px::wire(*avg_px)),
                },
            ),
            ExecResult::Canceled => (true, "canceled".to_string()),
            ExecResult::Rejected { message, .. } => (false, message.clone()),
            ExecResult::Batch(items) => {
                let count = |f: fn(&ExecResult) -> bool| items.iter().filter(|r| f(r)).count();
                let resting =
                    count(|r| matches!(r, ExecResult::Resting { .. } | ExecResult::Filled { .. }));
                let canceled = count(|r| matches!(r, ExecResult::Canceled));
                let rejected: Vec<&str> = items
                    .iter()
                    .filter_map(|r| match r {
                        ExecResult::Rejected { message, .. } => Some(message.as_str()),
                        _ => None,
                    })
                    .collect();
                let mut parts = Vec::new();
                if resting > 0 {
                    parts.push(format!("{resting} resting"));
                }
                if canceled > 0 {
                    parts.push(format!("{canceled} canceled"));
                }
                if let Some(first) = rejected.first() {
                    parts.push(format!("{} rejected: {first}", rejected.len()));
                }
                (
                    rejected.len() < items.len(),
                    format!(
                        "{}/{} - {}",
                        items.len() - rejected.len(),
                        items.len(),
                        parts.join(", ")
                    ),
                )
            }
        };
        let entry = ExecLogEntry::new(
            now,
            label,
            done.kind,
            done.coin.clone(),
            done.detail.clone(),
            result_text,
            ok,
            self.exec_mode == ExecMode::Paper,
            done.timing,
        );
        self.push_log(entry);
        // An IOC the exchange refused for its price corridor goes again at once, narrower: its
        // owner hears of the answer of that one.
        if self.band_resend(&done, now) {
            return;
        }
        if done.owner == Owner::Manual {
            self.rule_close_answered(done.req_id, &done.result);
            // an entry of a person the exchange took in part: a close that did has its own words
            if let (Some(asked), ExecResult::Filled { total_sz, .. }) = (&short, &done.result) {
                if !done.detail.ends_with("reduce-only") {
                    let side = match done.detail.starts_with("BUY") {
                        true => "BUY",
                        false => "SELL",
                    };
                    let coin = done.coin.clone();
                    let name = self.display_name(&coin);
                    // each size beside its coin: Share mode hides them so
                    let text = format!(
                        "{name}: {side} filled in part, {} {name} of {asked} {name}. The rest was cancelled: the book had no more within the price limit, or the free margin was not enough for it",
                        px::wire(*total_sz)
                    );
                    self.alert(AlertLevel::Info, &coin, text);
                }
            }
        }
        match done.owner {
            Owner::Chase(id) => {
                let commands = self
                    .chases
                    .get_mut(&id)
                    .map(|c| c.on_exec_result(done.req_id, done.result, done.timing, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Chase(id), commands);
            }
            Owner::Pair(id) => {
                let commands = self
                    .pairs
                    .get_mut(&id)
                    .map(|p| p.on_exec_result(done.req_id, done.result, done.timing, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Pair(id), commands);
            }
            Owner::Ladder(id) => {
                let commands = self
                    .ladders
                    .get_mut(&id)
                    .map(|l| l.on_exec_result(done.req_id, done.result, done.timing, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Ladder(id), commands);
            }
            Owner::Iceberg(id) => self.iceberg_exec_done(id, done, now),
            Owner::Reverse(id) => self.reverse_exec_done(id, done, now),
            Owner::Bracket(id) => {
                if let ExecResult::Rejected { kind, message } = &done.result {
                    if done.kind == "trigger" && is_reduce_only_refusal(message) {
                        // Nothing open on the stop's side as the exchange sees it: the position was
                        // closed (or is being closed) before this stop learned it. An alarm only if
                        // it turns out to be open after all.
                        self.on_stop_refused_without_position(id, message.clone());
                    } else if !matches!(
                        kind,
                        RejectKind::MissingOrder | RejectKind::RateLimited | RejectKind::Transport
                    ) {
                        // A refused cancel is retried by the stop every 1.5 s: said as what it is,
                        // once a minute.
                        let text = if done.kind.starts_with("cancel") {
                            format!("exchange stop could not be canceled: {message}")
                        } else {
                            format!("exchange stop not accepted: {message}")
                        };
                        self.stop_alarm(id, &done.coin, text, now);
                    }
                }
                let commands = self
                    .brackets
                    .get_mut(&id)
                    .map(|b| b.on_exec_result(done.req_id, done.result, done.timing, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Bracket(id), commands);
                if done.kind == "trigger" {
                    self.close_past_refused_stop(id, now);
                }
                // A protector waiting for this stop learns what became of its move with the
                // answer itself, not on a later tick.
                if self.protect_pending.contains_key(&done.coin) {
                    self.settle_stop_move(&done.coin, now);
                }
            }
            Owner::Router(_) | Owner::Twap(_) => {
                let commands = self
                    .task_mut(done.owner)
                    .map(|t| t.on_exec_result(done.req_id, done.result, done.timing, now))
                    .unwrap_or_default();
                self.run_cmds(done.owner, commands);
            }
            Owner::Entry(id) => {
                self.entry_exec_done(id, done.req_id, done.result, done.timing, now)
            }
            Owner::Guard | Owner::Manual | Owner::Resync => {
                // the cancel of an order being moved on the chart: the new order goes out now
                if self.limit_moves.contains_key(&done.req_id) {
                    self.finish_limit_move(done.req_id, &done.result);
                }
                self.flatten_close_answered(done.req_id, &done.result, now);
                let sent_again = self.copy_order_answered(done.req_id, &done.result, now);
                // A protective close that filled only in part: the guard closes the rest when it
                // fires again, but the user should know the position is still partly open - if it
                // is (the close may have asked for more than was left).
                if let (Some(close), ExecResult::Filled { total_sz, .. }) =
                    (self.guard_closes.remove(&done.req_id), &done.result)
                {
                    if *total_sz < close.asked {
                        self.check_guard_close(&done.coin, close, *total_sz);
                    }
                }
                if let ExecResult::Rejected { message, kind } = &done.result {
                    // A closing IOC that found nothing left to close (closed meanwhile) did its job.
                    let nothing_to_close = done.kind == "ioc" && is_reduce_only_refusal(message);
                    // FLATTEN ALL's close refused as under $10: dust, said once by the verdict
                    let dust = done.kind == "ioc"
                        && *kind == RejectKind::MinNotional
                        && self.flatten.as_mut().is_some_and(|flatten| {
                            flatten.dust.insert(done.coin.clone());
                            true
                        });
                    if !matches!(kind, RejectKind::MissingOrder)
                        && !nothing_to_close
                        && !sent_again
                        && !dust
                        && !bots_order
                    {
                        self.alert(
                            AlertLevel::Critical,
                            &done.coin,
                            format!("{} {} failed: {message}", done.owner.label(), done.kind),
                        );
                    }
                }
            }
        }
        self.drain_notes();
    }

    /// A protective close filled less than it asked for: an alarm only if the position is still
    /// open on the side it closes. Paper positions are exact: decided now. Live: by the next
    /// account snapshot requested after it that reads the market (the last one may predate it).
    fn check_guard_close(&mut self, coin: &str, close: GuardClose, filled: Decimal) {
        match self.exec_mode {
            ExecMode::Paper => {
                self.alert_if_guard_close_left_open(coin, close.is_buy, filled, close.asked)
            }
            ExecMode::Live => {
                if self.guard_close_checks.len() >= MAX_GUARD_CLOSE_CHECKS {
                    self.guard_close_checks.remove(0);
                }
                let check = GuardCloseCheck {
                    coin: coin.to_string(),
                    is_buy: close.is_buy,
                    filled,
                    asked: close.asked,
                    after_seq: self.account_seq,
                };
                self.guard_close_checks.push(check);
                self.last_account_ms = 0;
            }
        }
    }

    fn alert_if_guard_close_left_open(
        &mut self,
        coin: &str,
        is_buy: bool,
        filled: Decimal,
        asked: Decimal,
    ) {
        let position = self.position_of(coin);
        // A buy closes a short, a sell a long.
        let left = if is_buy {
            (-position).max(Decimal::ZERO)
        } else {
            position.max(Decimal::ZERO)
        };
        if left > Decimal::ZERO {
            let text = format!(
                "protective close filled only {} of {} - {} still open until the guard fires again",
                px::wire(filled),
                px::wire(asked),
                px::wire(left)
            );
            self.alert(AlertLevel::Critical, coin, text);
        }
    }

    /// Live protective closes that left part of the position open, as the snapshot `seq` tells.
    fn settle_guard_close_checks(&mut self, seq: u64, fresh: &impl Fn(&str) -> bool) {
        let (due, waiting): (Vec<GuardCloseCheck>, Vec<GuardCloseCheck>) =
            std::mem::take(&mut self.guard_close_checks)
                .into_iter()
                .partition(|c| c.after_seq < seq && fresh(&c.coin));
        self.guard_close_checks = waiting;
        for check in due {
            self.alert_if_guard_close_left_open(
                &check.coin,
                check.is_buy,
                check.filled,
                check.asked,
            );
        }
    }

    /// A Critical alarm about an exchange stop, at most once a minute for the same stop and text.
    fn stop_alarm(&mut self, id: u32, coin: &str, text: String, now: u64) {
        if self.stop_note_due(id, &text, now) {
            self.alert(AlertLevel::Critical, coin, text);
        }
    }

    /// Whether this note about an exchange stop was not given in the last minute (and is now).
    fn stop_note_due(&mut self, id: u32, text: &str, now: u64) -> bool {
        self.stop_alarms
            .retain(|_, at| now.saturating_sub(*at) < STOP_ALARM_REPEAT_MS);
        match self.stop_alarms.entry((id, text.to_string())) {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(now);
                true
            }
            std::collections::hash_map::Entry::Occupied(_) => false,
        }
    }

    /// The order stream ended an exchange stop of this session with size left on it, and its stop
    /// had not canceled it: it fired into a gap beyond its limit, or was ended from outside. The
    /// stop places it again by itself (`Bracket::on_leg_ended`); the user hears now that the
    /// position is open without it, not at the next re-sync.
    fn on_stop_ended(&mut self, cloid: Cloid, coin: &str, status: &str, now: u64) {
        let Some((id, tpsl)) = self
            .brackets
            .iter_mut()
            .find_map(|(id, stop)| stop.on_leg_ended(cloid, now).map(|tpsl| (*id, tpsl)))
        else {
            return;
        };
        let label = if tpsl == Tpsl::Sl {
            "stop-loss"
        } else {
            "take-profit"
        };
        let secs = bracket::ENDED_RETRY_MS / 1_000;
        let text = format!(
            "exchange {label} ended without closing the position (Hyperliquid status: {status}). The position is open without it; KERF places it again in {secs} s. If the market has gapped through it, close the position by hand."
        );
        self.log_exec(
            Owner::Bracket(id).label(),
            "stop",
            coin,
            text.clone(),
            status.to_string(),
            false,
            Timing::default(),
        );
        if tpsl == Tpsl::Sl {
            self.stop_alarm(id, coin, text, now);
        }
    }

    /// A stop refused as "would increase position". Paper positions are exact: decided now. Live:
    /// decided now when the last snapshot or fill already shows no position on the stop's side, else by
    /// the next complete snapshot (asked for at once) - the last one may predate the close.
    fn on_stop_refused_without_position(&mut self, id: u32, message: String) {
        let open_as_seen = self.brackets.get(&id).is_some_and(|b| {
            let position = self.held_now(b.coin());
            if b.is_long() {
                position > Decimal::ZERO
            } else {
                position < Decimal::ZERO
            }
        });
        if self.exec_mode == ExecMode::Paper || !open_as_seen {
            self.alert_if_stop_still_needed(id, &message);
        } else {
            // Decided by a snapshot asked for after this refusal (any later than the last one).
            self.stop_checks.insert(id, (self.account_seq, message));
            self.last_account_ms = 0;
        }
    }

    /// A fill from the exchange: routed like any other, with the realized PnL Hyperliquid reports
    /// for it (`closedPnl`) on its way to the journal.
    fn route_user_fill(&mut self, fill: UserFill) {
        self.poll.touch(hip3::split_coin(&fill.coin).0, now_ms());
        self.incoming_closed_pnl = fill.closed_pnl.map(to_f64).filter(|pnl| pnl.is_finite());
        self.incoming_start_position = fill.start_position;
        self.incoming_hl = Some(bots_desk::HlIncoming {
            start_position: fill.start_position.map(to_f64),
            dir: fill.dir.clone(),
            hash: fill.hash.clone(),
            fee_token: fill.fee_token.clone(),
        });
        let newest = self
            .fill_exchange_ms
            .entry(fill.coin.clone())
            .or_insert(fill.time);
        *newest = (*newest).max(fill.time);
        let base = self
            .universe
            .get(&fill.coin)
            .filter(|m| m.is_spot())
            .map(|m| m.base.clone())
            .unwrap_or_default();
        if !base.is_empty() {
            self.spot_fill_ms.insert(fill.coin.clone(), now_ms());
            self.poll.spot_unseen_ms = Some(now_ms());
        }
        self.route_fill(convert_fill(fill, &base));
        self.incoming_closed_pnl = None;
        self.incoming_start_position = None;
        self.incoming_hl = None;
    }

    fn route_fill(&mut self, fill: Fill) {
        if self.fill_seen(fill.tid) {
            return;
        }
        self.seen_tids.insert(fill.tid);
        // The randomized tests keep the exact fills the core is given (the journal holds floats).
        #[cfg(test)]
        fuzz_tests::observe_fill(&fill);
        if self.exec_mode == ExecMode::Live {
            self.fill_window.insert(fill.tid, fill.time_ms);
        }
        let now = now_ms();
        self.last_fill_by_coin.insert(fill.coin.clone(), now);
        let notional = to_f64(fill.px) * to_f64(fill.sz);
        self.stats.fills += 1;
        self.stats.volume_usd += notional;
        // the exchange's one fee, split once: its builder share is inside it
        if let Some(fees) = fill
            .fee
            .map(|fee| hl_core::cost::Fees::reported(fee, fill.builder_fee))
        {
            self.stats.fees_usd += fees.total_usd();
            self.stats.builder_fees_usd += fees.builder_usd;
        }
        // taken by the copier below
        let start = self.incoming_start_position;
        self.record_fill(&fill);
        self.ext_fill(&fill);
        // (v1.2.2) a copied order is cut to the position after this fill, not to the last snapshot
        self.copy_note_fill(&fill);
        self.publish_copy_fill(&fill);
        self.funding_on_fill(&fill);
        if !self.limit_moves.is_empty() {
            self.limit_move_filled(&fill.coin, fill.oid, fill.sz);
        }
        // Paper: a position this fill closed reaches the market's stops before anything reacts to
        // the fill...
        self.paper_stops_see_flat(&fill.coin);
        self.deliver_fill(&fill, start, now);
        self.pair_leg_outside(&fill, start, now);
        // ...and so does the size it left (a task's stop shrinks, a stop set on a position follows).
        if self.exec_mode == ExecMode::Paper {
            let coin = fill.coin.clone();
            self.follow_account_positions(None, None, |c| c == coin);
        } else {
            self.stops_follow_fill(&fill, start, now);
        }
        self.drain_notes();
    }

    /// The engines' side of a fill: the stop it triggered, or the task that owns the order (and
    /// that task's stop).
    fn deliver_fill(&mut self, fill: &Fill, start: Option<Decimal>, now: u64) {
        let Some((engine_id, leg, _)) = fill.cloid.as_ref().and_then(parse_cloid) else {
            return; // not one of ours (placed from another client)
        };
        let stop_leg = leg == bracket::LEG_SL || leg == bracket::LEG_TP;
        // A trigger an earlier session left that a stop of this session adopted: that stop's.
        let adopter = fill
            .cloid
            .filter(|_| stop_leg)
            .and_then(|cloid| self.adopter_of(&cloid));
        // An earlier session's order: no task or stop of this session owns it, whatever its id. So
        // is a stop leg with this session's tag that no stop of this session placed: an earlier
        // session drew the same tag.
        let earlier = fill.cloid.as_ref().and_then(cloid_session)
            != Some(hl_engines::current_cloid_session())
            || (stop_leg
                && !fill.cloid.is_some_and(|cloid| {
                    self.brackets.get(&engine_id).is_some_and(|b| b.owns(cloid))
                }));
        if adopter.is_none() && earlier {
            // a stop-entry trigger an entry follows after a restart, under its old client id
            if !stop_leg && self.entry_fill_held(fill, now) {
                return;
            }
            if stop_leg {
                let what = if leg == bracket::LEG_SL {
                    "stop-loss"
                } else {
                    "take-profit"
                };
                let text = format!(
                    "exchange {what} of an earlier KERF session triggered: {} {} @ {}",
                    px::wire(fill.sz),
                    fill.coin,
                    px::wire(fill.px)
                );
                self.alert(AlertLevel::Critical, &fill.coin, text);
            }
            return;
        }
        // An exchange stop (or its take-profit) fired.
        if stop_leg {
            let stop_id = adopter.unwrap_or(engine_id);
            let left = start.map(|start| protect::position_left(start, fill));
            if let Some(stop) = self.brackets.get_mut(&stop_id) {
                let commands = stop.on_trigger_fill_leaving(fill, left, now);
                self.alert(
                    AlertLevel::Critical,
                    &fill.coin,
                    format!(
                        "exchange {} triggered: {} {} @ {}",
                        if leg == bracket::LEG_SL {
                            "stop-loss"
                        } else {
                            "take-profit"
                        },
                        px::wire(fill.sz),
                        fill.coin,
                        px::wire(fill.px)
                    ),
                );
                self.run_cmds(Owner::Bracket(stop_id), commands);
            }
            // A take-profit that fired can move the stop to breakeven (Auto-BE after TP1).
            if leg != bracket::LEG_SL {
                self.protect_take_profit(&fill.coin, now);
            }
            // A stop-loss that fired ends the task it protects: one that went on would buy back
            // what the stop just sold, and the re-armed stop would sell it again. An adopted stop
            // protects no task of this session.
            if leg == bracket::LEG_SL && adopter.is_none() {
                self.stop_task_after_stop_loss(engine_id, &fill.coin, now);
            }
            return;
        }
        // A trigger an entry follows after a restart whose session drew this session's tag: the
        // entry's, whatever engine of this session has the id in its client id.
        if fill
            .cloid
            .as_ref()
            .and_then(|c| self.entry_holding(c))
            .is_some_and(|id| id != engine_id)
            && self.entry_fill_held(fill, now)
        {
            return;
        }
        // Every fill of a task with an exchange stop resizes the stop.
        if let Some(stop) = self.brackets.get_mut(&engine_id) {
            let commands =
                stop.on_task_fill_at(fill.is_buy, fill.sz, fill.px, Some(fill.time_ms), now);
            self.run_cmds(Owner::Bracket(engine_id), commands);
        }
        if self.iceberg_fill(engine_id, fill, now) || self.reverse_fill(engine_id, fill, now) {
            return;
        }
        if self.chases.contains_key(&engine_id) {
            let commands = self
                .chases
                .get_mut(&engine_id)
                .map(|c| c.on_fill(fill, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(engine_id), commands);
        } else if self.pairs.contains_key(&engine_id) {
            let commands = self
                .pairs
                .get_mut(&engine_id)
                .map(|p| p.on_fill(fill, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(engine_id), commands);
        } else if self.ladders.contains_key(&engine_id) {
            let commands = self
                .ladders
                .get_mut(&engine_id)
                .map(|l| l.on_fill(fill, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Ladder(engine_id), commands);
        } else if let Some(owner) = self.task_of_engine(engine_id) {
            let commands = self
                .task_mut(owner)
                .map(|t| t.on_fill(fill, now))
                .unwrap_or_default();
            self.run_cmds(owner, commands);
        }
        self.entry_fill(engine_id, fill, now);
    }

    /// The exchange stop-loss of the task with this engine id fired: a Smart Maker, a split order
    /// or a Passive TWAP that is still working stops (a ladder's stop lies beyond its last level,
    /// so nothing of it is left to fill).
    fn stop_task_after_stop_loss(&mut self, engine_id: u32, coin: &str, now: u64) {
        self.stop_task_of(
            engine_id,
            coin,
            "its exchange stop-loss fired: the task stops",
            now,
        );
    }

    fn stop_task_of(&mut self, engine_id: u32, coin: &str, why: &str, now: u64) {
        if self.stop_entry_after_stop_loss(engine_id, now) {
            return;
        }
        let (owner, commands) = if self
            .chases
            .get(&engine_id)
            .is_some_and(|c| !c.is_terminal())
        {
            (
                Owner::Chase(engine_id),
                self.chases
                    .get_mut(&engine_id)
                    .map(|c| c.cancel(now))
                    .unwrap_or_default(),
            )
        } else if let Some(owner) = self
            .task_of_engine(engine_id)
            .filter(|owner| self.task_ref(*owner).is_some_and(|t| !t.is_terminal()))
        {
            (
                owner,
                self.task_mut(owner)
                    .map(|t| t.cancel(now))
                    .unwrap_or_default(),
            )
        } else {
            return;
        };
        self.run_cmds(owner, commands);
        self.log_exec(
            owner.label(),
            "stop",
            coin,
            why.into(),
            "stopped".into(),
            true,
            Timing::default(),
        );
    }

    /// Orders the paper exchange removed on its own (a reduce-only order with nothing left to
    /// reduce, a fired stop that found no liquidity): their engines learn it the way live mode
    /// learns it at a re-sync.
    fn deliver_paper_gone(&mut self) {
        let gone = self.paper.take_gone();
        if gone.is_empty() {
            return;
        }
        let now = now_ms();
        for cloid in gone {
            let Some((id, leg, _)) = parse_cloid(&cloid) else {
                continue;
            };
            let (owner, commands) = if leg == bracket::LEG_SL || leg == bracket::LEG_TP {
                // A simulated trigger is reported gone only when it fired and its market order found
                // nothing within its limit: the position is still open. Said once a minute.
                if let Some(coin) = self.brackets.get(&id).map(|b| b.coin().to_string()) {
                    let label = if leg == bracket::LEG_SL {
                        "stop-loss"
                    } else {
                        "take-profit"
                    };
                    let text = format!("exchange {label} fired but found no liquidity within its limit: the position is still open");
                    if self.stop_note_due(id, &text, now) {
                        if leg == bracket::LEG_SL {
                            self.alert(AlertLevel::Critical, &coin, text.clone());
                        }
                        let detail = format!("{text} - placing it again");
                        self.log_exec(
                            Owner::Bracket(id).label(),
                            "stop",
                            &coin,
                            detail,
                            "no liquidity (paper)".into(),
                            false,
                            Timing::default(),
                        );
                    }
                }
                (
                    Owner::Bracket(id),
                    self.brackets
                        .get_mut(&id)
                        .map(|b| b.on_order_gone(cloid, now)),
                )
            } else if let Some(chase) = self.chases.get_mut(&id) {
                (Owner::Chase(id), Some(chase.on_order_gone(cloid, now)))
            } else if let Some(pair) = self.pairs.get_mut(&id) {
                (Owner::Pair(id), Some(pair.on_order_gone(cloid, now)))
            } else if let Some(ladder) = self.ladders.get_mut(&id) {
                (Owner::Ladder(id), Some(ladder.on_order_gone(cloid, now)))
            } else if let Some(owner) = self.task_of_engine(id) {
                (
                    owner,
                    self.task_mut(owner).map(|t| t.on_order_gone(cloid, now)),
                )
            } else if self.iceberg_gone(id, cloid, now) {
                continue;
            } else {
                self.entry_order_gone(id, cloid, now);
                continue;
            };
            self.run_cmds(owner, commands.unwrap_or_default());
        }
        self.drain_notes();
    }

    /// Why the market data of `coin` cannot be trusted right now, if it cannot. A quiet book is
    /// fine; a book the connection no longer feeds, or one the market has visibly moved away
    /// from, is not.
    fn staleness(&self, coin: &str, now: u64) -> Option<String> {
        if !self.ws_connected {
            return Some("market data connection is down".into());
        }
        // A silent stall on an open socket: held until the REST re-sync after the reconnect.
        if let Some(why) = self.watchdog_refusal() {
            return Some(why);
        }
        // Live, back after a gap: until the user stream's snapshot or a re-sync has brought the
        // fills of the gap, an engine resumed on a fresh book would size its orders without them.
        if self.exec_mode == ExecMode::Live
            && self.gap_started_ms.is_some()
            && !self.fills_snapshot_seen
        {
            return Some("waiting for the account's fills of the outage".into());
        }
        let silent = now.saturating_sub(self.last_ws_rx_ms);
        if silent > STALE_SOCKET_MS {
            return Some(format!("no market data for {} s", silent / 1000));
        }
        if let Some(silent) = self.beacon_silent_ms(now) {
            return Some(format!(
                "the market stream (BTC bbo beacon) has been silent for {} s behind live pings",
                silent / 1000
            ));
        }
        let Some(book_at) = self.book_rx.get(coin) else {
            return Some("no order book yet".into());
        };
        let book_age = now.saturating_sub(*book_at);
        if book_age <= STALE_BOOK_MS {
            return None;
        }
        let ctx_age = self
            .ctx_rx
            .get(coin)
            .map(|t| now.saturating_sub(*t))
            .unwrap_or(u64::MAX);
        if ctx_age > STALE_SILENT_MS && book_age > STALE_SILENT_MS {
            return Some(format!(
                "no update for this market for {} s",
                book_age / 1000
            ));
        }
        // The context (about once a second) says where the market is; the book must agree.
        if let (Some(book), Some(ctx), Some(market)) = (
            self.books.get(coin),
            self.ctxs.get(coin),
            self.universe.get(coin),
        ) {
            if let (Some(bid), Some(ask), Some(mid)) =
                (book.best_bid(), book.best_ask(), ctx.mid_px)
            {
                let tick = to_f64(px::tick_at(bid.px, market.grid()));
                if ctx_age <= 3_000 && (mid < to_f64(bid.px) - tick || mid > to_f64(ask.px) + tick)
                {
                    return Some(format!(
                        "order book {} s old while the market moved",
                        book_age / 1000
                    ));
                }
            }
        }
        None
    }

    /// Markets that matter right now: the selected one and every market an engine works on.
    fn followed_markets(&self) -> HashSet<String> {
        let mut coins: HashSet<String> = HashSet::new();
        if !self.selected.is_empty() {
            coins.insert(self.selected.clone());
        }
        coins.extend(
            self.chases
                .values()
                .filter(|c| !c.is_terminal())
                .map(|c| c.coin().to_string()),
        );
        coins.extend(
            self.pairs
                .values()
                .filter(|p| !p.is_terminal())
                .flat_map(|p| p.coins().map(String::from)),
        );
        coins.extend(
            self.ladders
                .values()
                .filter(|l| !l.is_terminal())
                .map(|l| l.coin().to_string()),
        );
        coins.extend(self.task_coins());
        coins.extend(self.entry_coins());
        coins.extend(
            self.protectors
                .iter()
                .filter(|(_, p)| p.is_watching())
                .map(|(coin, _)| coin.clone()),
        );
        coins
    }

    /// Pauses the passive engines of every market whose data went stale, and resumes them when
    /// it is live again.
    fn refresh_stale(&mut self, now: u64) {
        let followed = self.followed_markets();
        let stale: HashSet<String> = followed
            .iter()
            .filter(|c| self.staleness(c, now).is_some())
            .cloned()
            .collect();
        if stale == self.stale {
            return;
        }
        let changed: Vec<String> = stale.symmetric_difference(&self.stale).cloned().collect();
        for coin in stale.difference(&self.stale) {
            if self.waiting_for_first_data(coin, now) {
                // a start, not a loss: the market has shown no book yet. The engines wait for it all the same.
                tracing::info!(
                    "{}: waiting for its first market data - passive engines wait",
                    self.display_name(coin)
                );
            } else {
                tracing::warn!(
                    "{}: market data stale - passive engines paused",
                    self.display_name(coin)
                );
            }
        }
        self.stale = stale;
        for coin in changed {
            self.apply_pause(&coin);
        }
    }

    /// A market that has never shown a book, in the first seconds after the core started, is a
    /// market that is still loading, not one that lost its data: its pause is said at INFO. A market
    /// that HAD a book and lost it, or one that stays silent past [`FIRST_DATA_GRACE_MS`], is the
    /// warning it always was.
    fn waiting_for_first_data(&self, coin: &str, now: u64) -> bool {
        !self.book_rx.contains_key(coin)
            && now.saturating_sub(self.started_ms) <= FIRST_DATA_GRACE_MS
    }

    fn apply_pause(&mut self, coin: &str) {
        let paused = self.market_held(coin);
        if paused == self.engines_paused.contains(coin) {
            return;
        }
        if paused {
            self.engines_paused.insert(coin.to_string());
        } else {
            self.engines_paused.remove(coin);
        }
        self.set_engines_paused(coin, paused);
    }

    /// New entries need live data; exits are always allowed.
    fn require_fresh(&self, coin: &str, now: u64) -> Result<(), String> {
        if let Some(why) = self.anti_snipe.refusal(coin, now) {
            return Err(why);
        }
        match self.staleness(coin, now) {
            Some(reason) => Err(format!(
                "{}: market data is stale ({reason}) - new orders wait until it is live again",
                self.display_name(coin)
            )),
            None => Ok(()),
        }
    }

    fn engines_resting(&self) -> Vec<(Owner, Cloid)> {
        let mut out = Vec::new();
        for (id, chase) in &self.chases {
            out.extend(
                chase
                    .resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Chase(*id), c)),
            );
        }
        for (id, pair) in &self.pairs {
            out.extend(
                pair.resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Pair(*id), c)),
            );
        }
        for (id, ladder) in &self.ladders {
            out.extend(
                ladder
                    .resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Ladder(*id), c)),
            );
        }
        for (id, stop) in &self.brackets {
            out.extend(
                stop.resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Bracket(*id), c)),
            );
        }
        for (id, iceberg) in &self.icebergs {
            out.extend(
                iceberg
                    .resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Iceberg(*id), c)),
            );
        }
        for owner in self.task_owners() {
            if let Some(task) = self.task_ref(owner) {
                out.extend(task.resting_cloids().into_iter().map(|c| (owner, c)));
            }
        }
        out.extend(self.entries_resting());
        out
    }

    /// Whether the engine with this id owns (or may own) the order.
    fn claims(&self, engine_id: u32, cloid: &Cloid) -> bool {
        self.chases
            .get(&engine_id)
            .is_some_and(|c| c.claimed_cloids().contains(cloid))
            || self
                .pairs
                .get(&engine_id)
                .is_some_and(|p| p.claimed_cloids().contains(cloid))
            || self
                .ladders
                .get(&engine_id)
                .is_some_and(|l| l.claimed_cloids().contains(cloid))
            || self
                .brackets
                .get(&engine_id)
                .is_some_and(|b| b.claims(cloid))
            || self.icebergs.get(&engine_id).is_some_and(|i| i.owns(cloid))
            || self.reverse_owns(engine_id, cloid)
            || self
                .task_of_engine(engine_id)
                .and_then(|owner| self.task_ref(owner))
                .is_some_and(|t| t.claimed_cloids().contains(cloid))
            || self.entry_claims(engine_id, cloid)
    }

    /// A cancel was answered; of a batch every order is judged by its own answer. The exchange took
    /// the order off, or had nothing to take off ("never placed, already canceled, or filled"): the
    /// order stream normally closes it within milliseconds. When the desk still lists it, the
    /// stream is watched for a moment, the order leaves the list and the account is read over REST;
    /// for an order that was gone already the desk missed a fill or a cancel, and that comes at
    /// once.
    ///
    /// Any other answer does not say that the order is gone. One the exchange turned away (HTTP
    /// 429) or the desk never sent leaves the order where it is. After a lost answer, or an error
    /// in other words, the account is read and that read tells; the order stays listed until then.
    fn cancel_answered(&mut self, asked: (Owner, u64), result: &ExecResult, now: u64) {
        let Some(oids) = self.cancel_oids.remove(&asked) else {
            return;
        };
        let (mut canceled, mut gone, mut unknown) = (Vec::new(), Vec::new(), false);
        for (at, oid) in oids.into_iter().enumerate() {
            if !self.live_orders.contains_key(&oid) {
                continue;
            }
            let one = match result {
                ExecResult::Batch(each) => each.get(at),
                whole => Some(whole),
            };
            match one {
                Some(ExecResult::Canceled) => canceled.push(oid),
                Some(ExecResult::Rejected { kind, .. }) => match kind {
                    RejectKind::MissingOrder => gone.push(oid),
                    RejectKind::RateLimited | RejectKind::Blocked => {}
                    _ => unknown = true,
                },
                _ => unknown = true,
            }
        }
        // The exchange took these orders off the book: it holds nothing for them any more,
        // whatever the order stream has said so far.
        self.cancel_acked.extend(canceled.iter().copied());
        self.cancel_acked
            .retain(|oid| self.live_orders.contains_key(oid));
        for (oids, wait) in [
            (canceled, CANCEL_STREAM_WAIT_MS),
            (gone, CANCEL_GONE_CHECK_MS),
        ] {
            if !oids.is_empty() && self.cancel_watch.len() < MAX_CANCEL_WATCH {
                self.cancel_watch.push((oids, now + wait));
            }
        }
        if unknown {
            self.resync_due_ms
                .get_or_insert(now + RESYNC_AFTER_ERROR_MS);
        }
    }

    /// Once a tick: cancels answered a while ago whose orders the stream never closed.
    fn cancel_watch_tick(&mut self, now: u64) {
        if !self.cancel_watch.iter().any(|(_, due)| *due <= now) {
            return;
        }
        let (due, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut self.cancel_watch)
            .into_iter()
            .partition(|(_, at)| *at <= now);
        self.cancel_watch = waiting;
        let ghosts: Vec<u64> = due
            .iter()
            .flat_map(|(oids, _)| oids.iter().copied())
            .filter(|oid| self.live_orders.contains_key(oid))
            .collect();
        if ghosts.is_empty() {
            return;
        }
        // The exchange itself said these orders are off the book (canceled, or gone before the
        // cancel): they leave the list now, and the read tells what filled unseen.
        for oid in ghosts {
            self.live_orders.remove(&oid);
            self.remember_closed(oid, now);
        }
        self.state_dirty = true;
        self.request_resync_working(
            "a cancel was answered and the order stream never closed the order",
        );
    }

    /// Asks the exchange for the account's open orders on every dex and its recent fills (live
    /// only): the start, a reconnect, and whatever else must know everything.
    fn request_resync(&mut self, reason: &'static str) {
        self.resync(reason, true);
    }

    /// The same on the dexes the desk works on: the periodic check and the doubts about an order
    /// of ours. Every dex again when that was last done ten minutes ago, and while a gap is open.
    ///
    /// `frontendOpenOrders` weighs 20 for each dex, and the budget it is taken from - 1200 of
    /// REST weight a minute - is the IP address's, not the account's (Hyperliquid's "Rate limits
    /// and user limits": "The following rate limits apply per IP address"). Every desk of this
    /// process, `kerf record`, a script that polls `/info` and whatever else runs behind the same
    /// address spend the same 1200; a second account does not bring a second budget. The limits
    /// that ARE the account's (one request per 1 USDC traded, the buffer of 10,000) count signed
    /// actions, not these reads.
    pub(super) fn request_resync_working(&mut self, reason: &'static str) {
        self.resync(reason, false);
    }

    fn resync(&mut self, reason: &'static str, full: bool) {
        if self.exec_mode != ExecMode::Live || self.offline {
            return;
        }
        let Some(user) = self.user else { return };
        if self.resync_inflight {
            self.resync_wanted = Some(reason);
            self.poll.resync_wanted_full |= full;
            return;
        }
        self.resync_inflight = true;
        self.last_resync_check_ms = now_ms();
        let requested_ms = now_ms();
        let expected = self.engines_resting();
        let since = self.fills_request_start();
        let (mut dexs, scope) = self.resync_scope(full, requested_ms);
        // the dexes this desk has something on are read first and in the room of its orders and fills; the others (20
        // each) there as well when everything must be known (the start, a reconnect), else with every other read
        let mut held = self.hot_dexs(requested_ms);
        for (owner, _) in &expected {
            let coins = self.owner_coins(*owner).into_iter();
            held.extend(coins.map(|coin| hip3::split_coin(&coin).0.to_string()));
        }
        dexs.sort_by_key(|dex| !held.contains(dex));
        // the first look of the session: what is read is not kept waiting for what has no room in this minute, and what was
        // read already is not read again for it
        let gap = self.gap_started_ms.is_some();
        let first = !self.poll.every_dex_read() && !gap;
        let asked = dexs.len();
        if first && (full || std::mem::take(&mut self.poll.unread_only)) {
            dexs.retain(|dex| !self.poll.orders_read_on(dex));
        }
        let mut part = dexs.len() < asked;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            use hl_core::client::ip_weight::{cap, LOOK_SHARE_PCT, READ_SHARE_PCT};
            // what the first look has read is not kept waiting for the rest of it: it is owed (`first_orders_read`)
            let too_long = |weight: u32, share: u32| {
                let wait = client.read_room(weight, cap() * share / 100);
                wait.unwrap_or(0) > v120::START_ORDERS_WAIT_MS
            };
            let mut orders = Some(Vec::new());
            let (mut read_dexs, mut told) = (HashSet::new(), false);
            for dex in dexs {
                let known = held.contains(&dex);
                let look = (first || gap) && known;
                // (after a start the fills come over the stream, and the page of them can wait; later a dex leaves room for it)
                let (weight, share) = match (look, first) {
                    (true, _) => (20, LOOK_SHARE_PCT),
                    (false, true) => (20, READ_SHARE_PCT),
                    (false, false) => (40, READ_SHARE_PCT),
                };
                let more = first && !read_dexs.is_empty();
                if more && too_long(weight, share) {
                    part = true;
                    break;
                }
                if gap && !told && !read_dexs.is_empty() && too_long(weight, share) {
                    // only the whole answer covers the gap; the dexes the desk trades on are shown before it
                    told = true;
                    let _ = tx.send(CoreMsg::ResyncPart(ResyncSnapshot {
                        reason,
                        requested_ms,
                        expected: expected.clone(),
                        orders: orders.clone(),
                        fills: None,
                        dexs: Some(read_dexs.clone()),
                    }));
                }
                let request =
                    json!({ "type": "frontendOpenOrders", "user": user.to_hex(), "dex": &dex });
                let read = async {
                    if look {
                        client.info_look::<Value>(request).await
                    } else if full || known {
                        client.info_money::<Value>(request).await
                    } else {
                        client.info::<Value>(request).await
                    }
                };
                let read = v120::in_time(more, read).await;
                match read {
                    Ok(raw) => {
                        if let Some(list) = orders.as_mut() {
                            list.extend(
                                raw.as_array()
                                    .cloned()
                                    .unwrap_or_default()
                                    .iter()
                                    .map(order_view_from_wire),
                            );
                        }
                        read_dexs.insert(dex);
                    }
                    // one dex without an answer is owed, and takes nothing from what the others said
                    Err(_) if first => part = true,
                    Err(_) => orders = None,
                }
            }
            if first && read_dexs.is_empty() {
                orders = None;
            }
            // One answer holds at most 2,000 fills: a busy stretch takes several pages.
            let mut pages = FillPages::new(since);
            // (those since a start are few and come over the stream: they are read when the minute has room to spare)
            if first && too_long(60, READ_SHARE_PCT) {
                pages.fail();
            }
            while let Some(start) = pages.next_start() {
                let request = json!({ "type": "userFillsByTime", "user": user.to_hex(), "startTime": start, "aggregateByTime": false });
                let page = client.info_money::<Vec<UserFill>>(request);
                match v120::in_time(first, page).await {
                    Ok(page) => pages.take(page),
                    Err(_) => pages.fail(),
                }
            }
            let fills = pages.finish();
            let _ = tx.send(CoreMsg::Resync(ResyncSnapshot {
                reason,
                requested_ms,
                expected,
                orders,
                fills,
                dexs: if part { Some(read_dexs) } else { scope },
            }));
        });
    }

    /// Whether this fill was routed already (or taken for history).
    fn fill_seen(&self, tid: u64) -> bool {
        self.seen_tids.contains(&tid) || self.fill_window.contains(tid)
    }

    /// Whether a fill the exchange lists was made before this session. This machine's clock against the exchange's
    /// time of the fill does not say it alone, the clock may be behind or ahead: a fill of an earlier order of a bot is
    /// told by what was read of the time KERF was closed ([`Core::bot_past_has`]), and an order of this session by the
    /// tag in its id, give or take the clock (one session in 256 draws the same tag). The start of the session is
    /// taken by the exchange's clock once the difference is measured ([`Core::session_start_there`]).
    fn fill_is_history(&mut self, fill: &UserFill) -> bool {
        const CLOCK_OFF_MS: u64 = 10_000;
        let cloid = fill.cloid.as_deref().and_then(Cloid::from_hex);
        if let Some(cloid) = &cloid {
            if let Some(had) = self.bot_past_has(cloid, fill) {
                return had;
            }
        }
        let ours = cloid.is_some_and(|c| {
            hl_engines::cloid_session(&c) == Some(hl_engines::current_cloid_session())
        });
        let slack = if ours { CLOCK_OFF_MS } else { 0 };
        fill.time < self.session_start_there().saturating_sub(slack)
    }

    /// When this session started, by the exchange's clock: the times of fills are the exchange's. With this machine's
    /// clock a minute ahead, the fills of the session's first minute are earlier than its start by this clock: read
    /// as history they were never applied when they came in a snapshot after a break, and a read of the fills that
    /// starts at the session's start did not ask for them. With the clock behind, the fills of the minute before the
    /// session were read as made in it. (Until the difference is measured, a moment after the start, this clock.)
    fn session_start_there(&self) -> u64 {
        self.exchange_clock(self.started_ms)
    }

    /// Where the next re-sync's fills start: the overlap before the cursor (the session start until
    /// a complete answer arrived), not before what the window still covers, never past the cursor.
    fn fills_request_start(&self) -> u64 {
        let cursor = self.fills_cursor_ms.max(self.session_start_there());
        cursor
            .saturating_sub(FILLS_OVERLAP_MS)
            .max(self.fill_window.floor_ms)
            .min(cursor)
    }

    /// A complete answer held every fill up to `newest`: later re-syncs start from there.
    fn advance_fills_cursor(&mut self, newest: u64) {
        self.fills_cursor_ms = self.fills_cursor_ms.max(newest);
        let floor = self
            .fills_cursor_ms
            .max(self.session_start_there())
            .saturating_sub(FILLS_OVERLAP_MS);
        self.fill_window.raise_floor(floor);
    }

    /// Applies what the exchange reported: missed fills, orders gone from the book, orphans.
    fn on_resync(&mut self, snapshot: ResyncSnapshot) {
        self.resync_inflight = false;
        let now = now_ms();
        let live = self.exec_mode == ExecMode::Live;
        let complete = snapshot.orders.is_some() && snapshot.fills.is_some();
        // only the orders of every dex cover a gap of the stream
        let whole = complete && snapshot.dexs.is_none();
        // the first whole look, after one at some of the dexes: a reconnect's, say
        let rest = snapshot.dexs.is_none() && self.poll.some_dexs_read();
        self.first_fills_read(snapshot.fills.is_some(), snapshot.orders.is_some());
        if snapshot.orders.is_some() && snapshot.dexs.is_none() {
            self.poll.orders_read_whole(snapshot.requested_ms);
            self.first_orders_paid();
        }
        if snapshot.orders.is_some() && self.startup_orders_ms == 0 {
            self.startup_orders_ms = snapshot.requested_ms.max(1);
        }
        let answered = match (&snapshot.orders, &snapshot.dexs) {
            (None, _) => Some(HashSet::new()),
            (Some(_), read) => read.clone(),
        };
        let (mut recovered, mut orphans, mut leftovers) = (0, 0, 0);
        if let Some(mut fills) = snapshot.fills {
            // Oldest first; two pages repeat the fills of the millisecond they meet at.
            fills.sort_by_key(|f| f.time);
            let newest = fills.iter().map(|f| f.time).max();
            for fill in fills {
                if live && !self.fill_seen(fill.tid) && !self.fill_is_history(&fill) {
                    recovered += 1;
                    self.route_user_fill(fill);
                }
            }
            if let Some(newest) = newest.filter(|_| live) {
                self.advance_fills_cursor(newest);
            }
            self.bot_fills_read(snapshot.requested_ms);
            // REST fills are complete up to the moment they were asked for.
            if snapshot.requested_ms > self.fills_watermark_ms {
                self.fills_watermark_ms = snapshot.requested_ms;
                let ids: Vec<u32> = self.pairs.keys().copied().collect();
                for id in ids {
                    let commands = self
                        .pairs
                        .get_mut(&id)
                        .map(|p| p.set_fills_watermark(snapshot.requested_ms, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Pair(id), commands);
                }
            }
        }
        if let Some(orders) = snapshot.orders {
            // An order the stream saw closed is gone, whatever the answer says (`listed_but_closed`).
            let orders: Vec<OrderView> = orders
                .into_iter()
                .filter(|o| !self.listed_but_closed(o.oid, snapshot.requested_ms))
                .collect();
            // The book as the exchange sees it, plus anything this desk learned of just before the
            // request or after it (by one clock, the desk's own).
            let recent: Vec<OrderView> = self
                .live_orders
                .values()
                .filter(|o| {
                    self.rested_ms
                        .get(&o.oid)
                        .is_some_and(|at| at + 2_000 >= snapshot.requested_ms)
                        && !orders.iter().any(|x| x.oid == o.oid)
                })
                .cloned()
                .collect();
            // A re-sync of some dexes says nothing of the orders on the others: they stay.
            let unread: Vec<OrderView> = match &snapshot.dexs {
                Some(read) => self
                    .live_orders
                    .values()
                    .filter(|o| !read.contains(hip3::split_coin(&o.coin).0))
                    .cloned()
                    .collect(),
                None => Vec::new(),
            };
            // An order that came to rest just before the read may be missing from it, the node that
            // answers had not caught up: it stays in the book, and nobody is asked about it.
            let open: HashSet<Cloid> = orders
                .iter()
                .chain(&recent)
                .filter_map(|o| o.cloid)
                .collect();
            // An order an engine has resting that the answer does not name: one read is no word that
            // it is gone. The exchange is asked what became of it (`core_order_fate.rs`), and until it
            // says that the order is over the order rests, for the engine and on the page. (An engine
            // on a dex this re-sync did not read: nothing is known of its order.)
            let resting: HashSet<(Owner, Cloid)> = self.engines_resting().into_iter().collect();
            let missing: Vec<(Owner, Cloid)> = snapshot
                .expected
                .into_iter()
                .filter(|(_, cloid)| !open.contains(cloid))
                .filter(|(owner, _)| {
                    snapshot
                        .dexs
                        .as_ref()
                        .is_none_or(|read| self.owner_on(*owner, read))
                })
                .filter(|asked| resting.contains(asked))
                .collect();
            for (owner, cloid) in &missing {
                self.order_missing(*owner, *cloid);
            }
            let asked: HashSet<Cloid> = missing.iter().map(|(_, cloid)| *cloid).collect();
            let waiting: Vec<OrderView> = self
                .live_orders
                .values()
                .filter(|o| o.cloid.is_some_and(|c| asked.contains(&c)))
                .cloned()
                .collect();
            let before = std::mem::take(&mut self.live_orders);
            self.live_orders = orders.iter().map(|o| (o.oid, o.clone())).collect();
            for order in recent.into_iter().chain(unread).chain(waiting) {
                self.live_orders.insert(order.oid, order);
            }
            // The same for an order no engine has resting (a person's, a bot's): it is asked about
            // by its id, and stays in the list until the exchange says that it is over.
            for (oid, order) in before {
                if !self.live_orders.contains_key(&oid) {
                    self.live_orders.insert(oid, order);
                    self.order_strayed(oid, now);
                }
            }
            let live_orders = &self.live_orders;
            self.rested_ms
                .retain(|oid, _| live_orders.contains_key(oid));
            // Orders of ours that no engine owns: orphans of this session (e.g. one that landed
            // although its answer was lost) and leftovers of an earlier one. Exchange stops of an
            // earlier session are protective: never canceled here, adopted below when they protect
            // a position (`adopt_earlier_stops`). An earlier session's stop-entry trigger would open
            // a position: it stays only while an entry follows it (or may, before the saved
            // entries are read).
            let session = hl_engines::current_cloid_session();
            let mut cancels: Vec<(String, u64, String)> = Vec::new();
            for order in &orders {
                let Some(cloid) = order.cloid else { continue };
                let Some((engine_id, _, _)) = parse_cloid(&cloid) else {
                    continue;
                };
                let requested = self.exchange_clock(snapshot.requested_ms);
                if engine_id == 0 || order.t_ms + 1_500 > requested {
                    continue; // manual orders are the user's; very new ones may still be acknowledged
                }
                let is_trigger = order.trigger_px.is_some();
                if cloid_session(&cloid) != Some(session) {
                    let kept = is_protective_trigger(order)
                        || (is_trigger && self.keeps_earlier_trigger(&cloid));
                    if !kept {
                        leftovers += 1;
                        cancels.push((
                            order.coin.clone(),
                            order.oid,
                            format!("left by an earlier KERF session (task #{engine_id})"),
                        ));
                    }
                } else if !self.claims(engine_id, &cloid) {
                    // A stop this session did not place is an earlier session's that drew the same
                    // 8-bit tag (1 start in 255): protective, like the others.
                    if is_trigger && !self.own_trigger(&cloid, order.t_ms) {
                        continue;
                    }
                    orphans += 1;
                    cancels.push((
                        order.coin.clone(),
                        order.oid,
                        format!("orphan of task #{engine_id}"),
                    ));
                }
            }
            for (coin, oid, why) in cancels {
                let Some(asset) = self.universe.get(&coin).map(|m| m.asset_id) else {
                    continue;
                };
                self.log_exec(
                    "resync",
                    "cancel",
                    &coin,
                    format!("oid {oid}: {why}"),
                    "canceling".into(),
                    true,
                    Timing::default(),
                );
                let req_id = self.next_manual_req();
                self.exec(
                    Owner::Resync,
                    ExecCmd::Cancel {
                        req_id,
                        coin,
                        asset,
                        oid,
                    },
                );
            }
            self.adopt_earlier_stops(now);
        }
        // Re-syncs run one at a time: every later answer was requested after this one, so an order
        // closed longer before this request than a node may lag needs no remembering any more.
        self.closed_oids
            .retain(|_, at| at.saturating_add(READ_LAGS_MS) >= snapshot.requested_ms);
        let closed = &self.closed_oids;
        self.went_on.retain(|oid| closed.contains_key(oid));
        if recovered + orphans + leftovers > 0 {
            self.alert(
                AlertLevel::Info,
                "",
                format!(
                    "re-sync ({}): {recovered} missed fill(s) applied, {orphans} orphan(s) and {leftovers} leftover order(s) canceled",
                    snapshot.reason
                ),
            );
        }
        // The gap is covered by a complete answer asked for after the socket came back, while it is
        // still up. One that failed is asked again (see `on_tick`); one asked for before a later
        // drop covers nothing of the new gap.
        if whole {
            self.watchdog_synced(true, snapshot.requested_ms, now);
        }
        if self.gap_started_ms.is_some()
            && whole
            && self.ws_connected
            && snapshot.requested_ms >= self.connected_ms
        {
            self.gap_started_ms = None;
            self.refresh_stale(now);
        }
        if let Some(read) = answered {
            self.first_orders_read(&read, snapshot.requested_ms);
        } else if rest {
            self.startup_check_of_the_rest();
        }
        if let Some(reason) = self.resync_wanted.take() {
            let full = std::mem::take(&mut self.poll.resync_wanted_full);
            self.resync(reason, full);
        }
    }

    /// An order of an engine is not on the book any more, in the exchange's words. Nothing for an
    /// engine that knows it already.
    fn engine_order_gone(&mut self, owner: Owner, cloid: Cloid, now: u64) {
        if !self.engines_resting().contains(&(owner, cloid)) {
            return;
        }
        let commands = match owner {
            Owner::Chase(id) => self
                .chases
                .get_mut(&id)
                .map(|c| c.on_order_gone(cloid, now)),
            Owner::Pair(id) => self.pairs.get_mut(&id).map(|p| p.on_order_gone(cloid, now)),
            Owner::Ladder(id) => self
                .ladders
                .get_mut(&id)
                .map(|l| l.on_order_gone(cloid, now)),
            Owner::Bracket(id) => self
                .brackets
                .get_mut(&id)
                .map(|b| b.on_order_gone(cloid, now)),
            Owner::Router(_) | Owner::Twap(_) => {
                self.task_mut(owner).map(|t| t.on_order_gone(cloid, now))
            }
            Owner::Entry(id) => {
                self.entry_order_gone(id, cloid, now);
                None
            }
            Owner::Iceberg(id) => {
                self.iceberg_gone(id, cloid, now);
                None
            }
            _ => None,
        }
        .unwrap_or_default();
        self.run_cmds(owner, commands);
        self.drain_notes();
    }

    /// Is the reading of the exchange's clock still on its way? It comes a moment after the start. What is told
    /// apart by that clock (a funding payment of this session from one before it) waits for it, ten seconds at most.
    fn clock_awaited(&self, now: u64) -> bool {
        const CLOCK_WAIT_MS: u64 = 10_000;
        let asked = self.clock_asked_ms;
        self.clock_skew_ms.is_none()
            && asked.is_some_and(|at| now.saturating_sub(at) < CLOCK_WAIT_MS)
    }

    /// A moment of this machine's clock by the exchange's (as measured at the start).
    fn exchange_clock(&self, ms: u64) -> u64 {
        ms.saturating_add_signed(-self.clock_skew_ms.unwrap_or(0))
    }

    /// `ApiRequest::MarketResult`. The fills are counted as they come, so nothing is compared with a clock; a funding
    /// payment carries the exchange's time, and `since_ms` is moved to that clock.
    fn market_result(&self, coin: &str, since_ms: u64) -> Value {
        let settled = self.market_results.get(coin).copied().unwrap_or_default();
        let since = self.exchange_clock(since_ms);
        let (held, held_settled) = self.copy_view(coin);
        let funding: f64 = self
            .funding
            .session
            .iter()
            .filter(|paid| paid.coin == coin && paid.t_ms >= since)
            .map(|paid| paid.usdc)
            .sum();
        json!({
            "coin": coin,
            "closed_usd": settled.closed_usd,
            "fees_usd": settled.fees_usd,
            "fills": settled.fills,
            "funding_usd": funding,
            "held": to_f64(held),
            "held_settled": held_settled,
        })
    }

    /// An order of the account rests, as an answer of the exchange says.
    fn order_rests(&mut self, oid: u64, mut order: OrderView, now: u64) {
        if self.closed_oids.contains_key(&oid) {
            return;
        }
        self.rested_ms.entry(oid).or_insert(now);
        order.oid = oid;
        if self.live_orders.contains_key(&oid) {
            return;
        }
        self.live_orders.insert(oid, order);
        self.state_dirty = true;
    }

    fn set_engines_paused(&mut self, coin: &str, paused: bool) {
        let now = now_ms();
        let why = self.pause_reason(coin);
        let ids: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| c.coin() == coin)
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            // what PAUSE BOTS holds stays held when the market's data comes back
            let hold = paused || self.ext_book.holds(id) || self.bots.works.held(id);
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| {
                    let reason = if paused { why.as_str() } else { "PAUSE BOTS" };
                    c.set_paused_because(hold, now, reason)
                })
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
        }
        // A pair is held while either leg is (see `pair_held`).
        let ids: Vec<(u32, bool)> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.coins().contains(&coin))
            .map(|(id, p)| (*id, self.pair_held(*id, p)))
            .collect();
        for (id, hold) in ids {
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.set_paused(hold, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        // A routed task pauses that venue only; its other venues take over.
        let mut bots_held = self.ext_book.held_ids();
        bots_held.extend(self.twaps.keys().filter(|id| self.bots.works.held(**id)));
        self.drive_tasks(Some(coin), |task| {
            let hold = paused || task.venues().iter().any(|(id, _)| bots_held.contains(id));
            task.set_paused(coin, hold, now)
        });
        self.entries_market_held(coin, paused);
    }

    /// The guard, the stale-data guard or an Anti-Snipe hold holds the passive engines of this market.
    fn market_held(&self, coin: &str) -> bool {
        self.paused.contains(coin) || self.stale.contains(coin) || self.anti_snipe.holds(coin)
    }

    /// Whether a pair's passive orders are held: while either leg is held by the guard or the
    /// stale-data guard (its entry works on leg A, the hedge of every fill trades leg B), and the
    /// entry of a pair the user stopped for good. A close is never held by that stop: once a pair
    /// closes, its entry is over.
    fn pair_held(&self, id: u32, pair: &PairsEngine) -> bool {
        let entry_stopped = self.pairs_stopped.contains(&id) && pair.state() == PairState::Opening;
        entry_stopped || self.ext_book.holds(id) || pair.coins().iter().any(|c| self.market_held(c))
    }

    /// Remembers an order the order stream saw closed, for the re-sync answers still in flight.
    /// Live: a limit order on its way to the book, kept until its answer (`placed_answer`).
    fn note_placing(&mut self, owner: Owner, cmd: &ExecCmd) {
        let ExecCmd::Place {
            req_id,
            coin,
            is_buy,
            px,
            sz,
            tif,
            reduce_only,
            cloid,
            ..
        } = cmd
        else {
            return;
        };
        if self.exec_mode != ExecMode::Live || *tif == Tif::Ioc {
            return;
        }
        if self.placing.len() >= MAX_PLACING {
            // answers that never came (a dropped request is re-synced anyway)
            self.placing.clear();
        }
        let hex = cloid.to_hex();
        self.placing.insert(
            (owner, *req_id),
            OrderView {
                oid: 0,
                is_buy: *is_buy,
                px: px::wire(*px),
                sz: px::wire(*sz),
                orig_sz: px::wire(*sz),
                owner: owner_of_cloid(Some(&hex)),
                reduce_only: *reduce_only,
                t_ms: now_ms(),
                trigger_px: None,
                tpsl: None,
                cloid: Some(*cloid),
                coin: coin.clone(),
            },
        );
    }

    /// The exchange's answer to an order of `note_placing`: one that rests is an open order of the
    /// account from now on, unless the order stream already said it is gone. One that CANCEL ALL
    /// caught on its way is canceled.
    fn placed_answer(&mut self, asked: (Owner, u64), result: &ExecResult) {
        let Some(view) = self.placing.remove(&asked) else {
            return;
        };
        let caught = self.cancel_on_rest.remove(&asked);
        if caught {
            self.panic_caught(std::slice::from_ref(&view), result);
        }
        let ExecResult::Resting { oid } = result else {
            return;
        };
        if self.closed_oids.contains_key(oid) {
            return;
        }
        self.order_rests(*oid, view.clone(), now_ms());
        if caught {
            self.cancel_on_arrival(*oid, &view);
        }
    }

    /// CANCEL ALL was pressed while this order was on its way, and now it rests: it is canceled.
    fn cancel_on_arrival(&mut self, oid: u64, order: &OrderView) {
        let Some(asset) = self.universe.get(&order.coin).map(|m| m.asset_id) else {
            return;
        };
        let (req_id, coin) = (self.next_manual_req(), order.coin.clone());
        let cmd = match order.cloid.filter(|_| oid == 0) {
            // a trigger the exchange took without giving its id
            Some(cloid) => ExecCmd::CancelByCloid {
                req_id,
                coin,
                asset,
                cloid,
            },
            None => ExecCmd::CancelBatch {
                req_id,
                coin,
                cancels: vec![(asset, oid)],
            },
        };
        self.exec(Owner::Manual, cmd);
        let text = format!(
            "order {oid} rested after CANCEL ALL was pressed (it was on its way): canceled on arrival"
        );
        self.log_exec(
            "manual",
            "kill",
            &order.coin,
            text,
            "sent".into(),
            true,
            Timing::default(),
        );
    }

    /// The orders of a request that is no single limit order (a move, a batch, a trigger, an entry
    /// with its stop and target), as they will rest.
    fn note_placing_more(&mut self, owner: Owner, cmd: &ExecCmd) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        let view = |coin: &str,
                    is_buy: bool,
                    px: Decimal,
                    sz: Decimal,
                    reduce_only: bool,
                    cloid: Cloid| OrderView {
            oid: 0,
            is_buy,
            px: px::wire(px),
            sz: px::wire(sz),
            orig_sz: px::wire(sz),
            owner: owner_of_cloid(Some(&cloid.to_hex())),
            reduce_only,
            t_ms: now_ms(),
            trigger_px: None,
            tpsl: None,
            cloid: Some(cloid),
            coin: coin.to_string(),
        };
        let (moved, orders) = match cmd {
            ExecCmd::Modify {
                coin,
                oid,
                is_buy,
                px,
                sz,
                reduce_only,
                cloid,
                ..
            } => (
                Some(*oid),
                vec![view(coin, *is_buy, *px, *sz, *reduce_only, *cloid)],
            ),
            ExecCmd::PlaceBatch { coin, orders, .. } => (
                None,
                orders
                    .iter()
                    .map(|o| view(coin, o.is_buy, o.px, o.sz, o.reduce_only, o.cloid))
                    .collect(),
            ),
            ExecCmd::PlaceTrigger {
                coin,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
                ..
            } => {
                let mut order = view(coin, *is_buy, *limit_px, *sz, *reduce_only, *cloid);
                order.trigger_px = Some(px::wire(*trigger_px));
                order.tpsl = Some(if *tpsl == Tpsl::Sl { "sl" } else { "tp" }.to_string());
                (None, vec![order])
            }
            ExecCmd::ModifyTrigger {
                coin,
                oid,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
                ..
            } => {
                let mut order = view(coin, *is_buy, *limit_px, *sz, *reduce_only, *cloid);
                order.trigger_px = Some(px::wire(*trigger_px));
                order.tpsl = Some(if *tpsl == Tpsl::Sl { "sl" } else { "tp" }.to_string());
                (Some(*oid), vec![order])
            }
            // the exchange holds the stop and the target until the entry fills: the order stream tells
            // when they rest
            ExecCmd::PlaceTpsl { coin, entry, .. } => (
                None,
                vec![view(
                    coin,
                    entry.is_buy,
                    entry.px,
                    entry.sz,
                    entry.reduce_only,
                    entry.cloid,
                )],
            ),
            _ => return,
        };
        if self.placing_more.len() >= MAX_PLACING {
            self.placing_more.clear();
        }
        self.placing_more
            .insert((owner, cmd.req_id()), (moved, orders));
    }

    /// The answer to a request of `note_placing_more`: its orders that rest are open orders of the
    /// account from now on, and the one that was moved is not. Those that CANCEL ALL caught on their
    /// way are canceled, but for the stops of what is held.
    fn placed_more_answer(&mut self, asked: (Owner, u64), result: &ExecResult) {
        let caught = self.cancel_on_rest.remove(&asked);
        let Some((moved, orders)) = self.placing_more.remove(&asked) else {
            return;
        };
        if caught {
            self.panic_caught(&orders, result);
        }
        let now = now_ms();
        let each = match result {
            ExecResult::Batch(each) => each.as_slice(),
            one => std::slice::from_ref(one),
        };
        for (order, answer) in orders.into_iter().zip(each) {
            let ExecResult::Resting { oid } = answer else {
                continue;
            };
            if let Some(old) = moved.filter(|old| old != oid) {
                self.live_orders.remove(&old);
                self.remember_closed(old, now);
            }
            let gone = self.closed_oids.contains_key(oid);
            self.order_rests(*oid, order.clone(), now);
            if caught && !gone && canceled_by_the_press(&order) {
                self.cancel_on_arrival(*oid, &order);
            }
        }
    }

    /// Does a read of the open orders asked for at `asked_ms` name an order this desk saw closed? One closed after
    /// the request, or up to [`READ_LAGS_MS`] before it: the node that answers may be behind the order stream, and
    /// an order closed a moment before the request came back among the open ones until the next read - on the
    /// page, in a bot's limits, and as an orphan to cancel (D.6). An order id is not used twice, so a closed one
    /// that is listed is never news; only a trigger that fired goes on under its id, and for it the request alone
    /// counts.
    pub(super) fn listed_but_closed(&self, oid: u64, asked_ms: u64) -> bool {
        listed_but_closed(&self.closed_oids, &self.went_on, oid, asked_ms)
    }

    fn remember_closed(&mut self, oid: u64, now: u64) {
        self.went_on.remove(&oid);
        self.closed_oids
            .retain(|_, at| now.saturating_sub(*at) < CLOSED_OIDS_KEEP_MS);
        while self.closed_oids.len() >= MAX_CLOSED_OIDS {
            let Some(oldest) = self
                .closed_oids
                .iter()
                .min_by_key(|(_, at)| **at)
                .map(|(oid, _)| *oid)
            else {
                break;
            };
            self.closed_oids.remove(&oldest);
        }
        self.closed_oids.insert(oid, now);
    }

    /// Paper: the final statuses of the orders the simulator ended or refused go to their engines
    /// as the live order stream's do.
    fn route_paper_finals(&mut self, finals: Vec<PaperFinal>) {
        if finals.is_empty() || self.exec_mode != ExecMode::Paper {
            return;
        }
        let now = now_ms();
        self.paper_margin_said();
        for last in finals {
            self.bot_paper_word(&last);
            // a stop-entry fired: not final, it goes on as a market order
            if last.status == "triggered" {
                self.entry_trigger_fired(&last.cloid, now);
                continue;
            }
            self.route_order_final(last.cloid, last.filled, now);
        }
    }

    /// Hands the order stream's final status of one of our orders (`filled` = original size minus
    /// remaining size) to the chase or pair that owns it.
    fn route_order_final(&mut self, cloid: Cloid, filled: Decimal, now: u64) {
        let Some((engine_id, _, _)) = parse_cloid(&cloid) else {
            return;
        };
        // An earlier session's order: no engine of this session owns it, whatever its id (a pair or
        // a routed task takes a final by id alone and steps on it) - except a stop-entry trigger an
        // entry follows after a restart.
        if cloid_session(&cloid) != Some(hl_engines::current_cloid_session()) {
            if let Some(id) = self.entry_holding(&cloid) {
                self.entry_order_final(id, &cloid, filled, now);
            }
            return;
        }
        // the same, from an earlier session that drew this session's tag
        if let Some(id) = self.entry_holding(&cloid).filter(|id| *id != engine_id) {
            self.entry_order_final(id, &cloid, filled, now);
            return;
        }
        let (owner, commands) = if let Some(chase) = self.chases.get_mut(&engine_id) {
            (
                Owner::Chase(engine_id),
                chase.on_order_final(&cloid, filled, now),
            )
        } else if let Some(pair) = self.pairs.get_mut(&engine_id) {
            (
                Owner::Pair(engine_id),
                pair.on_order_final(&cloid, filled, now),
            )
        } else if let Some(owner) = self.task_of_engine(engine_id) {
            (
                owner,
                self.task_mut(owner)
                    .map(|t| t.on_order_final(&cloid, filled, now))
                    .unwrap_or_default(),
            )
        } else if let Some(reverse) = self.reverses.get_mut(&engine_id) {
            (
                Owner::Reverse(engine_id),
                reverse.on_order_final(&cloid, filled, now),
            )
        } else if self.iceberg_final(engine_id, &cloid, filled, now) {
            return;
        } else {
            self.entry_order_final(engine_id, &cloid, filled, now);
            return;
        };
        self.run_cmds(owner, commands);
        self.drain_notes();
    }

    fn run_guard(&mut self, commands: Vec<GuardCmd>) {
        for command in commands {
            match command {
                GuardCmd::Alert {
                    coin,
                    level,
                    message,
                } => {
                    if level == AlertLevel::Critical {
                        self.ext_event("guard_trip", json!({ "coin": coin, "message": message, "drill": message.contains("DRILL") }));
                    }
                    self.alert(level, &coin, message)
                }
                GuardCmd::CancelOrders { coin } => {
                    // Our engines pull their own orders (so their bookkeeping stays right)...
                    self.paused.insert(coin.clone());
                    self.apply_pause(&coin);
                    // ...ladders pull their entries (their reduce-only take-profits stay)...
                    let now = now_ms();
                    let ids: Vec<u32> = self
                        .ladders
                        .iter()
                        .filter(|(_, l)| l.coin() == coin && !l.is_terminal())
                        .map(|(id, _)| *id)
                        .collect();
                    for id in ids {
                        let commands = self
                            .ladders
                            .get_mut(&id)
                            .map(|l| l.pull(now))
                            .unwrap_or_default();
                        self.run_cmds(Owner::Ladder(id), commands);
                    }
                    // ...and anything else resting on the market is canceled directly (an entry the
                    // rate guard still holds there is never sent).
                    self.drop_held_entries("HIP-3 Guard", Some(&coin));
                    self.cancel_foreign_orders(&coin);
                }
                GuardCmd::SetReduceOnly { coin, on } => {
                    if on {
                        self.reduce_only.insert(coin.clone());
                        self.paused.insert(coin.clone());
                        self.apply_pause(&coin);
                    } else {
                        self.reduce_only.remove(&coin);
                    }
                }
                GuardCmd::Resume { coin } => {
                    if self.paused.remove(&coin) {
                        self.apply_pause(&coin);
                    }
                }
                GuardCmd::ClosePosition {
                    coin,
                    is_buy,
                    sz,
                    reason,
                } => {
                    self.alert(
                        AlertLevel::Critical,
                        &coin,
                        format!("closing position: {reason}"),
                    );
                    if let Err(error) = self.send_ioc(Owner::Guard, &coin, is_buy, sz, true) {
                        self.alert(
                            AlertLevel::Critical,
                            &coin,
                            format!("could not send protective close: {error}"),
                        );
                    }
                }
            }
        }
    }

    fn cancel_foreign_orders(&mut self, coin: &str) {
        let Some(asset) = self.universe.get(coin).map(|m| m.asset_id) else {
            return;
        };
        // Everything but our engines' orders (paused or pulled above) and the exchange stops that
        // protect a position: other apps' orders (their entry triggers too) and the user's own
        // (1-click), in either mode.
        let foreign: Vec<u64> = self
            .orders_view()
            .into_iter()
            .filter(|o| {
                o.coin == coin
                    && !is_protective_trigger(o)
                    && !o.owner.starts_with("engine#")
                    && !o.owner.starts_with("stop#")
            })
            .map(|o| o.oid)
            .collect();
        for oid in foreign {
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Guard,
                ExecCmd::Cancel {
                    req_id,
                    coin: coin.to_string(),
                    asset,
                    oid,
                },
            );
        }
    }

    fn next_manual_req(&mut self) -> u64 {
        self.next_manual_req += 1;
        self.next_manual_req
    }

    /// Sends an aggressive IOC limit order through the current book (or, for a market without a
    /// book feed, through the last mid with the same slippage cap).
    fn send_ioc(
        &mut self,
        owner: Owner,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        reduce_only: bool,
    ) -> Result<(), String> {
        self.send_ioc_capped(
            owner,
            coin,
            is_buy,
            sz,
            reduce_only,
            FLATTEN_SLIPPAGE_BPS,
            None,
        )
    }

    /// An aggressive IOC bounded by its own slippage cap: `anchor` (a price fixed earlier, so
    /// that repeated rounds cannot walk down a thin book) or else the touch, moved by `cap_bps`.
    #[allow(clippy::too_many_arguments)] // one order's flat fields
    fn send_ioc_capped(
        &mut self,
        owner: Owner,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        reduce_only: bool,
        cap_bps: f64,
        anchor: Option<Decimal>,
    ) -> Result<(), String> {
        self.send_ioc_capped_req(owner, coin, is_buy, sz, reduce_only, cap_bps, anchor)
            .map(|_| ())
    }

    /// [`Core::send_ioc_capped`], answering with the request's id (its `ExecDone` carries it).
    #[allow(clippy::too_many_arguments)]
    fn send_ioc_capped_req(
        &mut self,
        owner: Owner,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        reduce_only: bool,
        cap_bps: f64,
        anchor: Option<Decimal>,
    ) -> Result<u64, String> {
        let asset = self.universe.get(coin).ok_or("unknown market")?.asset_id;
        let anchor = match anchor {
            Some(anchor) => anchor,
            None => self.ioc_touch(coin, is_buy)?,
        };
        let limit = self.ioc_bound(coin, is_buy, anchor, cap_bps)?;
        let req_id = self.next_manual_req();
        let cloid = make_cloid(0, 9, req_id);
        self.exec(
            owner,
            ExecCmd::Place {
                req_id,
                coin: coin.to_string(),
                asset,
                is_buy,
                px: limit,
                sz,
                tif: Tif::Ioc,
                reduce_only,
                cloid,
            },
        );
        Ok(req_id)
    }

    /// The limit of an aggressive IOC: the touch (or the last mid) moved by the flatten slippage cap.
    fn ioc_limit(&self, coin: &str, is_buy: bool) -> Result<Decimal, String> {
        self.ioc_limit_capped(coin, is_buy, FLATTEN_SLIPPAGE_BPS)
    }

    /// The limit of an aggressive IOC: the touch (or, without a book, the last mid) moved by
    /// `cap_bps`.
    fn ioc_limit_capped(&self, coin: &str, is_buy: bool, cap_bps: f64) -> Result<Decimal, String> {
        self.ioc_bound(coin, is_buy, self.ioc_touch(coin, is_buy)?, cap_bps)
    }

    /// The price an aggressive IOC would meet first: the best ask for a buy, the best bid for a
    /// sell, or the last mid of a market without a book.
    fn ioc_touch(&self, coin: &str, is_buy: bool) -> Result<Decimal, String> {
        Ok(match self.books.get(coin) {
            Some(book) if is_buy => book.best_ask().map(|l| l.px).ok_or("empty ask side")?,
            Some(book) => book.best_bid().map(|l| l.px).ok_or("empty bid side")?,
            None => px::from_f64(self.mid_of(coin).ok_or("no price for this market yet")?),
        })
    }

    /// `anchor` moved by `cap_bps` against the order, on the market's price grid.
    fn ioc_bound(
        &self,
        coin: &str,
        is_buy: bool,
        anchor: Decimal,
        cap_bps: f64,
    ) -> Result<Decimal, String> {
        let grid = self.universe.get(coin).ok_or("unknown market")?.grid();
        let slip = px::from_f64(cap_bps / 10_000.0);
        // Checked: a level beyond the decimal range is refused, never a panic of the core.
        let bound = anchor
            .checked_mul(if is_buy {
                Decimal::ONE + slip
            } else {
                Decimal::ONE - slip
            })
            .ok_or("price out of range")?;
        Ok(px::round_px(
            bound,
            grid,
            if is_buy { Round::Up } else { Round::Down },
        ))
    }

    /// How many actions the rate guard may hold when this one asks for a place: the bots take half of them at most.
    fn held_room(&self, req_id: u64) -> usize {
        if self.bots.waits_for(req_id) {
            MAX_DEFERRED / 2
        } else {
            MAX_DEFERRED
        }
    }

    fn send_deferred(&mut self, now: u64) {
        if !self.deferred.iter().any(|d| d.due_ms <= now) {
            return;
        }
        let (due, waiting): (VecDeque<Deferred>, VecDeque<Deferred>) =
            std::mem::take(&mut self.deferred)
                .into_iter()
                .partition(|d| d.due_ms <= now);
        self.deferred = waiting;
        // the person's and the desk's own go out first, what a bot asked for after them
        let (own, of_bots): (VecDeque<Deferred>, VecDeque<Deferred>) = due
            .into_iter()
            .partition(|d| !self.bots.waits_for(d.cmd.req_id()));
        self.resending_held = true;
        for item in own.into_iter().chain(of_bots) {
            if let Some(cmd) = self.refresh_deferred(item.owner, item.cmd) {
                self.exec(item.owner, cmd);
            }
        }
        self.resending_held = false;
    }

    /// A kill switch (on every market, or on `coin`): what the rate guard still holds that could add
    /// exposure (a 1-click order, an order moved from the chart) is dropped, never sent after it;
    /// exits, stops and cancels stay held.
    fn drop_held_entries(&mut self, why: &str, coin: Option<&str>) {
        let (entries, kept): (VecDeque<Deferred>, VecDeque<Deferred>) =
            std::mem::take(&mut self.deferred)
                .into_iter()
                .partition(|held| {
                    held.cmd.can_add_exposure() && coin.is_none_or(|c| held.cmd.coin() == c)
                });
        self.deferred = kept;
        for held in entries {
            // it never left this machine: no answer will come for it
            let asked = (held.owner, held.cmd.req_id());
            self.placing.remove(&asked);
            self.placing_more.remove(&asked);
            let (kind, market, detail) = (
                held.cmd.kind(),
                held.cmd.coin().to_string(),
                self.exec_detail(&held.cmd),
            );
            self.log_exec(
                held.owner.label(),
                kind,
                &market,
                detail,
                format!("dropped: {why}"),
                true,
                Timing::default(),
            );
        }
    }

    /// The actions the rate guard still holds, one line each (for the log at exit).
    fn held_actions(&self) -> Vec<String> {
        self.deferred
            .iter()
            .map(|held| {
                let what = match &held.cmd {
                    ExecCmd::Place {
                        is_buy,
                        sz,
                        reduce_only,
                        ..
                    } => {
                        format!(
                            " {} {}{}",
                            if *is_buy { "BUY" } else { "SELL" },
                            px::wire(*sz),
                            if *reduce_only { " reduce-only" } else { "" }
                        )
                    }
                    ExecCmd::Cancel { oid, .. } => format!(" oid {oid}"),
                    ExecCmd::CancelBatch { cancels, .. } => format!(" {} orders", cancels.len()),
                    _ => String::new(),
                };
                format!(
                    "{} {} {}{what}",
                    held.owner.label(),
                    held.cmd.kind(),
                    self.display_name(held.cmd.coin())
                )
            })
            .collect()
    }

    /// A held IOC is priced again from the book as it is now; a closing one is sized to what is
    /// still open, and dropped when nothing is.
    fn refresh_deferred(&mut self, owner: Owner, cmd: ExecCmd) -> Option<ExecCmd> {
        let ExecCmd::Place {
            req_id,
            coin,
            asset,
            is_buy,
            px: limit,
            sz,
            tif: Tif::Ioc,
            reduce_only,
            cloid,
        } = cmd
        else {
            return Some(cmd);
        };
        // a bot's IOC goes at the bot's own price and size, or the bot is told otherwise: the desk
        // does not choose another price for it, and the account's position is not the bot's
        if self.bot_owner(&cloid).is_some() {
            return Some(ExecCmd::Place {
                req_id,
                coin,
                asset,
                is_buy,
                px: limit,
                sz,
                tif: Tif::Ioc,
                reduce_only,
                cloid,
            });
        }
        let mut sz = sz;
        if reduce_only {
            // The read of a node that is behind may show nothing yet, and the newest fill may miss a
            // lost one: the close goes for the larger of the two. It is reduce-only, so the exchange
            // closes no more than there is.
            let open = |position: Decimal| {
                let side = if is_buy { -position } else { position };
                side.max(Decimal::ZERO)
            };
            let left = open(self.held_now(&coin)).max(open(self.copy_view(&coin).0));
            if left.is_zero() {
                let detail = format!(
                    "{} {} reduce-only, held by the rate guard",
                    if is_buy { "BUY" } else { "SELL" },
                    px::wire(sz)
                );
                self.log_exec(
                    owner.label(),
                    "ioc",
                    &coin,
                    detail,
                    "dropped: nothing left to close".into(),
                    true,
                    Timing::default(),
                );
                return None;
            }
            sz = sz.min(left);
        }
        let limit = self.ioc_limit(&coin, is_buy).unwrap_or(limit);
        Some(ExecCmd::Place {
            req_id,
            coin,
            asset,
            is_buy,
            px: limit,
            sz,
            tif: Tif::Ioc,
            reduce_only,
            cloid,
        })
    }

    fn position_of(&self, coin: &str) -> Decimal {
        match self.exec_mode {
            ExecMode::Paper => self.paper.position(coin),
            ExecMode::Live => self
                .live_positions
                .iter()
                .find(|p| p.coin == coin)
                .and_then(|p| Decimal::from_str(&p.szi).ok())
                .unwrap_or(Decimal::ZERO),
        }
    }

    /// The signed position a close works with. LIVE, the read of the account comes seconds after a fill, and the fill
    /// itself says where it left the position: a close of 100 % pressed five seconds after an entry sold the size of
    /// the position before it (25.12: 0.0075 of 0.0088). It is the read's as soon as a read taken after the fill is in:
    /// from then on a read that shows an earlier size tells of a fill that was lost on the way, and a close or a stop
    /// covers what the account shows. A copied order waits longer ([`Core::copy_view`]).
    pub(super) fn held_now(&self, coin: &str) -> Decimal {
        let by_fill = match self.exec_mode {
            ExecMode::Paper => None,
            ExecMode::Live => self.position_by_fill(coin),
        };
        let known = by_fill.and_then(|(position, _)| position);
        known.unwrap_or_else(|| self.position_of(coin))
    }

    fn sync_guard_positions(&mut self) {
        for coin in self.guard.watched() {
            let position = self.held_now(&coin);
            self.guard.on_position(&coin, position);
        }
    }

    fn alert(&mut self, level: AlertLevel, coin: &str, message: String) {
        self.alert_with_sound(level, coin, message, None);
    }

    fn alert_with_sound(
        &mut self,
        level: AlertLevel,
        coin: &str,
        message: String,
        sound: Option<&'static str>,
    ) {
        self.alert_seq += 1;
        if self.alerts.len() >= 50 {
            self.alerts.pop_front();
        }
        let message = self.shown(message);
        tracing::warn!("ALERT [{level:?}] {} {message}", self.display_name(coin));
        self.ext_event(
            "alert",
            json!({ "level": level, "coin": coin, "name": self.display_name(coin), "message": &message }),
        );
        self.alerts.push_back(AlertView {
            id: self.alert_seq,
            t_ms: now_ms(),
            level,
            coin: coin.to_string(),
            message,
            sound,
        });
    }

    fn resync_subscriptions(&mut self) {
        let mut wanted: HashSet<String> = HashSet::new();
        if !self.selected.is_empty() {
            wanted.insert(self.selected.clone());
        }
        for chase in self.chases.values().filter(|c| !c.is_terminal()) {
            wanted.insert(chase.coin().to_string());
        }
        for pair in self.pairs.values().filter(|p| !p.is_terminal()) {
            wanted.extend(pair.coins().iter().map(|c| c.to_string()));
        }
        for ladder in self.ladders.values().filter(|l| !l.is_terminal()) {
            wanted.insert(ladder.coin().to_string());
        }
        wanted.extend(self.iceberg_coins());
        wanted.extend(self.task_coins());
        wanted.extend(self.entry_coins());
        wanted.extend(self.protectors.keys().cloned());
        wanted.extend(self.alert_coins());
        wanted.extend(self.rule_coins());
        wanted.extend(self.mcp_follow_coins());
        // The other deployers of the selected contract: the venue advisor and a split order
        // need their full books, not just the top.
        wanted.extend(
            self.universe
                .alternatives(&self.selected)
                .into_iter()
                .map(|m| m.coin.clone()),
        );
        // A managed stop needs the live book (the paper simulator fires triggers from it).
        for stop in self.brackets.values().filter(|b| b.is_active()) {
            wanted.insert(stop.coin().to_string());
        }
        if let Some(watch) = &self.pair_watch {
            wanted.insert(watch.params.leg_a.clone());
            wanted.insert(watch.params.leg_b.clone());
        }
        wanted.extend(self.guard.watched());
        // Markets an extension is about to trade.
        wanted.extend(self.warm.keys().cloned());
        // Positions need a live book so they can be flattened at any time.
        match self.exec_mode {
            ExecMode::Paper => wanted.extend(
                self.paper
                    .positions()
                    .iter()
                    .filter(|(_, p)| !p.szi.is_zero())
                    .map(|(c, _)| c.clone()),
            ),
            ExecMode::Live => wanted.extend(
                self.live_positions
                    .iter()
                    .filter(|p| {
                        p.szi.parse::<f64>().is_ok_and(|s| s != 0.0)
                            && self.universe.get(&p.coin).is_some()
                    })
                    .take(12)
                    .map(|p| p.coin.clone()),
            ),
        }

        // Full book + context + trades for followed markets (the trades feed the paper simulator,
        // and in live mode tell a passive chase when a fill of its order may be in transit); BBO
        // for those and for the cross-deployer alternatives of the selected market. Each set is
        // diffed on its own, so a market moving between the two never loses a shared feed.
        let mut bbo_wanted = wanted.clone();
        bbo_wanted.extend(
            self.universe
                .alternatives(&self.selected)
                .into_iter()
                .map(|m| m.coin.clone()),
        );
        // the two legs of the most traded carry pairs: their top of book prices the carry costs
        bbo_wanted.extend(self.carry_bbo_coins());

        for coin in wanted.difference(&self.fine_subs) {
            self.ws.subscribe(Subscription::L2 {
                coin: coin.clone(),
                n_sig_figs: None,
            });
            self.ws
                .subscribe(Subscription::ActiveAssetCtx { coin: coin.clone() });
        }
        for coin in self.fine_subs.difference(&wanted) {
            self.ws.unsubscribe(Subscription::L2 {
                coin: coin.clone(),
                n_sig_figs: None,
            });
            self.ws
                .unsubscribe(Subscription::ActiveAssetCtx { coin: coin.clone() });
            self.pulse.remove(coin);
        }
        // Prints of the followed markets and of X-Ray's scan markets: a set of its own, so a
        // market moving between the two keeps its prints.
        let mut trades_wanted = wanted.clone();
        trades_wanted.extend(self.xray_scan_markets());
        for coin in trades_wanted.difference(&self.trade_subs) {
            self.ws
                .subscribe(Subscription::Trades { coin: coin.clone() });
        }
        for coin in self.trade_subs.difference(&trades_wanted) {
            self.ws
                .unsubscribe(Subscription::Trades { coin: coin.clone() });
        }
        self.xray
            .xray
            .follow(trades_wanted.iter().cloned(), now_ms());
        self.xray.xray.focus(&self.selected);
        self.trade_subs = trades_wanted;
        for coin in bbo_wanted.difference(&self.bbo_subs) {
            self.ws.subscribe(Subscription::Bbo { coin: coin.clone() });
        }
        // (the beacon's own stream stays whatever the desk follows)
        for coin in panic_desk::bbo_to_drop(&self.bbo_subs, &bbo_wanted) {
            self.ws.unsubscribe(Subscription::Bbo { coin });
        }
        // A market that dropped to BBO-only keeps a one-level book; one with no feed at all goes.
        let dropped: Vec<String> = self
            .books
            .keys()
            .filter(|c| !bbo_wanted.contains(*c) && !wanted.contains(*c))
            .cloned()
            .collect();
        for coin in dropped {
            self.books.remove(&coin);
        }
        self.fine_subs = wanted;
        self.bbo_subs = bbo_wanted;
        self.micro_follow();
        self.recorder.follow(&self.fine_subs, now_ms());
        self.reference_follow();
        self.pulse_follow();

        let watched: HashSet<String> = self.guard.watched().into_iter().collect();
        let stale: Vec<String> = self
            .coarse_subs
            .keys()
            .filter(|c| !watched.contains(*c))
            .cloned()
            .collect();
        for coin in stale {
            if let Some(n) = self.coarse_subs.remove(&coin) {
                self.ws_coarse.unsubscribe(Subscription::L2 {
                    coin,
                    n_sig_figs: Some(n),
                });
            }
        }
        for coin in watched {
            self.ensure_coarse_sub(&coin);
        }
    }

    fn ensure_coarse_sub(&mut self, coin: &str) {
        if !self.guard.is_watching(coin) || self.coarse_subs.contains_key(coin) {
            return;
        }
        let Some(mid) = self.mid_of(coin) else { return };
        let n = depth_sig_figs(mid, self.guard.config().depth_window_pct);
        self.coarse_subs.insert(coin.to_string(), n);
        self.ws_coarse.subscribe(Subscription::L2 {
            coin: coin.to_string(),
            n_sig_figs: Some(n),
        });
    }

    /// A new depth window: every aggregated book whose aggregation no longer covers it is
    /// subscribed again with one that does.
    fn resubscribe_coarse(&mut self) {
        let window = self.guard.config().depth_window_pct;
        let stale: Vec<(String, u8)> = self
            .coarse_subs
            .iter()
            .filter(|(coin, n)| {
                self.mid_of(coin)
                    .is_some_and(|mid| depth_sig_figs(mid, window) != **n)
            })
            .map(|(coin, n)| (coin.clone(), *n))
            .collect();
        for (coin, n) in stale {
            self.coarse_subs.remove(&coin);
            self.ws_coarse.unsubscribe(Subscription::L2 {
                coin: coin.clone(),
                n_sig_figs: Some(n),
            });
            self.ensure_coarse_sub(&coin);
        }
    }

    fn refresh_ctxs(&self) {
        if self.offline {
            return;
        }
        let dexs: Vec<String> = self.universe.live_dexs().into_iter().take(12).collect();
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let mut out = Vec::new();
            for dex in dexs {
                // a copy of the last few seconds (the start's discovery) is as fresh as this once-a-minute read needs
                let Ok(raw) = client
                    .info_kept::<Value>(json!({ "type": "metaAndAssetCtxs", "dex": dex }), 5_000)
                    .await
                else {
                    continue;
                };
                let names = raw[0]["universe"].as_array().cloned().unwrap_or_default();
                let ctxs = raw[1].as_array().cloned().unwrap_or_default();
                for (meta, ctx) in names.iter().zip(ctxs.iter()) {
                    if let (Some(name), Some(ctx)) =
                        (meta["name"].as_str(), AssetCtx::from_wire(ctx))
                    {
                        out.push((name.to_string(), ctx));
                    }
                }
            }
            let _ = tx.send(CoreMsg::Ctxs(out));
        });
    }

    /// Reads the metadata of every loaded dex again (one `metaAndAssetCtxs` each, weight 20).
    fn refresh_meta(&self) {
        if self.offline {
            return;
        }
        let dexs: Vec<(String, u32)> = self
            .universe
            .dexs
            .iter()
            .filter(|d| d.loaded)
            .map(|d| (d.name.clone(), d.index))
            .collect();
        let user_fees = self.universe.user_fees;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let mut markets = Vec::new();
            for (name, index) in dexs {
                // the lists of markets read within half a minute (the start's discovery) are not read again
                let Ok(raw) = client
                    .info_kept::<Value>(json!({ "type": "metaAndAssetCtxs", "dex": name }), 30_000)
                    .await
                else {
                    continue;
                };
                // A dex whose metadata cannot be read keeps what it had.
                if let Ok(parsed) = hip3::parse_dex_markets(&name, index, &raw, &user_fees) {
                    markets.extend(parsed);
                }
            }
            if !markets.is_empty() {
                let _ = tx.send(CoreMsg::MetaRefreshed(markets));
            }
        });
    }

    fn refresh_user_fees(&self) {
        let Some(user) = self.user.filter(|_| !self.offline) else {
            return;
        };
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let fees = hip3::fetch_user_fees(&client, &user).await.ok();
            let _ = tx.send(CoreMsg::UserFees(fees));
        });
    }

    /// The account's fee rates, read again: every market is priced at them (the radar's net
    /// edges, sizing by risk, the maker savings, the carry forecast and the paper exchange all
    /// take a market's fees). Tasks already running keep the rates they started with. A failed
    /// read keeps what the desk has.
    fn on_user_fees(&mut self, fees: Option<hip3::UserFeeRates>) {
        let Some(fees) = fees else {
            return;
        };
        self.fees_read_ms = Some(now_ms());
        if fees == self.universe.user_fees && self.universe.user_fees_known {
            return;
        }
        let first = !self.universe.user_fees_known;
        self.universe.reprice(fees, true);
        for market in self.universe.markets.iter().filter(|m| !m.is_spot()) {
            self.radar.update_market(RadarMarket {
                coin: market.coin.clone(),
                dex: market.dex.clone(),
                hip3: market.is_hip3,
                growth_mode: market.growth_mode,
                taker_fee: market.fees.taker,
                collateral: market.collateral_token,
                isolated_only: market.is_hip3 && market.isolated_only(),
                oi_cap_usd: market.oi_cap_usd,
            });
        }
        let bps = |rate: f64| referred_bps(rate, fees.referral_discount);
        let text = format!(
            "{} fee rates: taker {:.2} bps, maker {:.2} bps on validator perps (referral discount {:.0}%, staking discount {:.0}%)",
            if first { "the account's" } else { "new" },
            bps(fees.taker),
            bps(fees.maker),
            fees.referral_discount * 100.0,
            fees.staking_discount * 100.0
        );
        tracing::info!("{text}");
        self.log_exec(
            "meta",
            "meta",
            "",
            text,
            "fees".into(),
            true,
            Timing::default(),
        );
        self.markets_dirty = true;
        self.push_hello();
    }

    /// The fee rates the desk prices with, for the UI: the account's, or the base tier assumed.
    fn fees_view(&self) -> Value {
        let fees = self.universe.user_fees;
        let bps = |rate: f64| referred_bps(rate, fees.referral_discount);
        json!({
            "source": if self.universe.user_fees_known { "account" } else { "base" },
            "taker_bps": bps(fees.taker),
            "maker_bps": bps(fees.maker),
            "spot_taker_bps": bps(fees.spot_taker),
            "spot_maker_bps": bps(fees.spot_maker),
            "referral_discount": fees.referral_discount,
            "staking_discount": fees.staking_discount,
            "volume_14d": fees.volume_14d,
            "read_ms": self.fees_read_ms,
        })
    }

    /// Fresh metadata of the markets already known (a new listing waits for the next start):
    /// growth mode, fees, deployer fee scale, margin flags, delisting, maximum leverage. A change
    /// of builder fee tier is announced - new orders carry the new rate at once; engines already
    /// running keep accounting with the rate they started with.
    fn on_meta_refreshed(&mut self, fresh: Vec<hip3::Market>) {
        let mut tier_changes = Vec::new();
        let mut lot_changes: Vec<(String, u32, u32)> = Vec::new();
        // The radar is rebuilt only when its set of markets changes (a delisting): a rebuild loses
        // its history and makes the radar rules fire again. A new fee tier, margin mode or OI cap
        // is applied to it in place, so its net edges are at the new fees from the next snapshot.
        let mut set_changed = false;
        for market in fresh {
            let Some(known) = self.universe.get_mut(&market.coin) else {
                continue;
            };
            if known.asset_id != market.asset_id {
                continue; // listed under another id now: left for a restart
            }
            let (before, after) = (
                FeeTier::of(known.growth_mode),
                FeeTier::of(market.growth_mode),
            );
            set_changed |= known.is_delisted != market.is_delisted;
            if known.sz_decimals != market.sz_decimals {
                // a size on the old lot would be refused (or rounded by the exchange's rules, not
                // ours): new orders use the new lot at once, running engines keep their spec
                lot_changes.push((market.coin.clone(), known.sz_decimals, market.sz_decimals));
                known.sz_decimals = market.sz_decimals;
            }
            known.growth_mode = market.growth_mode;
            known.deployer_fee_scale = market.deployer_fee_scale;
            known.fees = market.fees;
            known.only_isolated = market.only_isolated;
            known.margin_mode = market.margin_mode;
            known.is_delisted = market.is_delisted;
            known.max_leverage = market.max_leverage;
            // This read has the whole context, the premium and the impact prices too: the one source
            // of them besides the per-market stream (the `pac` stream has none).
            if let Some(ctx) = market.ctx {
                known.ctx = Some(ctx);
                note_mark(&mut self.mark_ms, &market.coin, now_ms());
                self.ctx_extras_ms.insert(market.coin.clone(), now_ms());
                self.radar.on_ctx(&market.coin, &ctx, false, now_ms());
            }
            // false for a market the radar does not list (spot, delisted): nothing to update
            self.radar.update_market(RadarMarket {
                coin: known.coin.clone(),
                dex: known.dex.clone(),
                hip3: known.is_hip3,
                growth_mode: known.growth_mode,
                taker_fee: known.fees.taker,
                collateral: known.collateral_token,
                isolated_only: known.is_hip3 && known.isolated_only(),
                oi_cap_usd: known.oi_cap_usd,
            });
            if before != after {
                tier_changes.push((market.coin, before, after));
            }
        }
        for (coin, before, after) in lot_changes {
            let text = format!(
                "{coin}: Hyperliquid changed the lot size (szDecimals {before} -> {after}) - new orders use the new lot and price grid; stop and start again any engine working this market"
            );
            self.log_exec(
                "meta",
                "meta",
                &coin,
                text.clone(),
                "lot size changed".into(),
                true,
                Timing::default(),
            );
            self.alert(AlertLevel::Critical, &coin, text);
            self.markets_dirty = true;
        }
        for (coin, before, after) in tier_changes {
            let (from, to) = (
                self.builder.stamp_for(before, &self.fee_standing).bps(),
                self.builder.stamp_for(after, &self.fee_standing).bps(),
            );
            let text =
                format!(
                "{coin}: growth mode {} - KERF builder fee on new orders {from:.1} -> {to:.1} bps",
                if after == FeeTier::Growth { "enabled" } else { "disabled" }
            );
            self.log_exec(
                "meta",
                "meta",
                &coin,
                text.clone(),
                "fee tier changed".into(),
                true,
                Timing::default(),
            );
            self.alert(AlertLevel::Info, &coin, text);
        }
        if set_changed {
            self.rebuild_radar();
        }
        self.markets_dirty = true;
    }

    /// Dexes whose account state is read (positions, open orders): every dex with a tradable
    /// market (a position opened from another app is visible and flattened too), plus every dex
    /// the desk trades, protects or holds a position on - a position on a dex left unread would
    /// look flat, and an order there would look gone. The validator dex always: the first snapshot
    /// is taken before discovery lists any dex, and one that read no perps took them for empty.
    fn account_dexs(&self) -> Vec<String> {
        let mut dexs: Vec<String> = self.universe.live_dexs();
        if !dexs.iter().any(String::is_empty) {
            dexs.insert(0, String::new());
        }
        let traded: Vec<String> = self
            .followed_markets()
            .into_iter()
            .chain(self.brackets.values().map(|b| b.coin().to_string()))
            .chain(self.live_positions.iter().map(|p| p.coin.clone()))
            .chain(self.live_orders.values().map(|o| o.coin.clone()))
            .chain(self.guard.watched())
            // spot pairs live in the spot clearinghouse, read with every snapshot
            .filter_map(|coin| {
                self.universe
                    .get(&coin)
                    .filter(|m| !m.is_spot())
                    .map(|m| m.dex.clone())
            })
            .collect();
        for dex in traded {
            if !dexs.contains(&dex) {
                dexs.push(dex);
            }
        }
        dexs
    }

    /// The account as the exchange has it now, on every dex (see [`Core::read_account`]): what
    /// CANCEL ALL, FLATTEN ALL, the watchdog and the start ask for.
    fn refresh_account(&mut self) {
        self.read_account(true);
    }

    /// The same on the dexes this desk has something on ([`Core::hot_dexs`]). The others keep what
    /// was last read of them and are read again when their turn comes (every 30 s).
    pub(super) fn refresh_account_hot(&mut self) {
        if self.account_read_urgent() && self.urgent_read_flying(now_ms()) {
            return;
        }
        self.read_account(false);
    }

    /// In a crowded minute one read of the account is on its way at a time, and one a second goes: every fill asks for
    /// one, and those of a busy second would use up the room they have to themselves.
    pub(super) fn account_read_spared(&self, now: u64) -> bool {
        self.exec_mode == ExecMode::Live
            && self.account_asked.is_some_and(|(seq, at)| {
                let flying = self.account_answered < seq && now < at + ACCOUNT_LOST_MS;
                flying || now < at + SECOND_MS
            })
            && self.live_minute_crowded(now)
    }

    /// Reads the account: the positions and margin of each dex (`clearinghouseState`, weight 2 a
    /// dex) and the spot wallet (2); once a minute the address budget is asked for beside it.
    /// Read whole every 5 s, as up to v1.1.4, that was 44 of weight a time on mainnet's eleven
    /// dexes: 528 of the IP address's 1200 a minute before the desk had done anything.
    fn read_account(&mut self, full: bool) {
        if self.offline {
            return;
        }
        let Some(user) = self.user else { return };
        let requested_ms = now_ms();
        self.account_seq += 1;
        let seq = self.account_seq;
        let (dexs, cold, full, with_spot) = self.account_scope(full, requested_ms);
        if !self.account_read_urgent() && self.rate_read_due(requested_ms) {
            self.read_address_budget(user, requested_ms);
        }
        let mode = self.account_mode;
        // FLATTEN ALL works on these positions until it ends, not only while its cancels are
        // looked after, and a stop the exchange took off waits for them: they do not wait at the
        // door. The address budget is not theirs to wait for.
        let urgent = self.account_read_urgent();
        self.flat.urgent_read = urgent.then_some((seq, requested_ms));
        self.account_asked = Some((seq, requested_ms));
        let live = self.exec_mode == ExecMode::Live;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let user = user.to_hex();
            let mut update = AccountUpdate {
                state_ms: HashMap::new(),
                seq,
                requested_ms,
                full,
                rate_asked: false,
                states: Vec::new(),
                positions: Vec::new(),
                read_dexs: Vec::new(),
                complete: true,
                account_value: None,
                withdrawable: None,
                rate_used: None,
                rate_cap: None,
                rate_cum_vlm: None,
                balance: None,
            };
            // One request per dex, the rate limit and the spot wallet, all asked at once. Asked one
            // after another (seven round trips on mainnet) the snapshot trailed a fill by seconds:
            // positions, balances and whatever waits for them (a stop's size, FLATTEN ALL's second
            // sweep) worked on the account from before the fill for that long.
            let ask = |body: Value| {
                let client = client.clone();
                tokio::spawn(async move {
                    if urgent {
                        client.info_urgent::<Value>(body).await
                    } else if live {
                        client.info_position::<Value>(body).await
                    } else {
                        client.info::<Value>(body).await
                    }
                })
            };
            let dex_calls: Vec<_> = dexs
                .iter()
                .map(|dex| ask(json!({ "type": "clearinghouseState", "user": user, "dex": dex })))
                .collect();
            let spot_call =
                with_spot.then(|| ask(json!({ "type": "spotClearinghouseState", "user": user })));
            let mut states: Vec<(String, Value)> = Vec::new();
            let mut cum_funding = Vec::new();
            for (dex, call) in dexs.into_iter().zip(dex_calls) {
                let Ok(Ok(state)) = call.await else {
                    // Unknown is not flat: the core keeps what it last saw on this dex.
                    update.complete = false;
                    continue;
                };
                update.read_dexs.push(dex.clone());
                if let Some(time) = state["time"].as_u64() {
                    update.state_ms.insert(dex.clone(), time);
                }
                if dex.is_empty() {
                    update.account_value = state["marginSummary"]["accountValue"]
                        .as_str()
                        .and_then(|s| s.parse().ok());
                    update.withdrawable =
                        state["withdrawable"].as_str().and_then(|s| s.parse().ok());
                }
                states.push((dex.clone(), state.clone()));
                for item in state["assetPositions"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                {
                    let p = &item["position"];
                    cum_funding.extend(funding_desk::cum_funding_of(p));
                    let f = |key: &str| p[key].as_str().and_then(|s| s.parse::<f64>().ok());
                    let (Some(coin), Some(szi)) = (p["coin"].as_str(), p["szi"].as_str()) else {
                        continue;
                    };
                    let size = szi.parse::<f64>().unwrap_or(0.0);
                    let notional = f("positionValue");
                    update.positions.push(PositionView {
                        coin: coin.to_string(),
                        szi: szi.to_string(),
                        entry_px: f("entryPx").unwrap_or(0.0),
                        mark_px: notional.filter(|_| size != 0.0).map(|n| n / size.abs()),
                        notional,
                        upnl: f("unrealizedPnl"),
                        realized: None,
                        realized_open: None,
                        margin_used: f("marginUsed"),
                        liquidation_px: f("liquidationPx").filter(|px| *px > 0.0),
                        leverage: p["leverage"]["value"].as_u64().map(|v| v as u32),
                        cross: p["leverage"]["type"]
                            .as_str()
                            .map(|kind| kind != "isolated"),
                        adl_index: None,
                        adl_rank: None,
                    });
                }
            }
            // The spot wallet (tokens for spot sells and carries; the collateral itself of Unified /
            // Portfolio Margin accounts, and what decides an unset mode).
            // Unified was read on a live testnet account; Portfolio Margin has not been exercised live.
            // (a look for a fill leaves it out: it says nothing of the balance)
            let spot = match spot_call {
                Some(call) => call.await.ok().and_then(|answer| answer.ok()),
                None => None,
            };
            update.complete &= spot.is_some();
            if !states.is_empty() || spot.is_some() {
                // a dex left out this time adds what was last read of it: nothing of this account
                // moves there without the desk seeing it first (see `Core::hot_dexs`)
                let whole: Vec<(String, Value)> = states.iter().cloned().chain(cold).collect();
                update.balance = Some(hl_core::account::aggregate(mode, &whole, spot.as_ref()));
            }
            update.states = states;
            let _ = tx.send(CoreMsg::CumFunding(funding_desk::CumFundingRead {
                requested_ms,
                read_dexs: update.read_dexs.clone(),
                state_ms: update.state_ms.clone(),
                positions: cum_funding,
            }));
            let _ = tx.send(CoreMsg::Account(update));
        });
    }

    /// Asks for the address budget (`userRateLimit`, 20), one at a time. It waits with the reads that are not about money,
    /// and the snapshot it was due with does not wait for it: in a full minute the positions would.
    fn read_address_budget(&mut self, user: Address, requested_ms: u64) {
        self.poll.rate_flying_ms = Some(requested_ms);
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let body = json!({ "type": "userRateLimit", "user": user.to_hex() });
            let rate = client.info::<Value>(body).await.unwrap_or_default();
            let _ = tx.send(CoreMsg::AddressBudget(AddressBudget {
                requested_ms,
                used: rate["nRequestsUsed"].as_u64(),
                cap: rate["nRequestsCap"].as_u64(),
                cum_vlm: rate["cumVlm"]
                    .as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .or_else(|| rate["cumVlm"].as_f64())
                    .filter(|v| v.is_finite()),
            }));
        });
    }

    fn on_address_budget(&mut self, budget: AddressBudget) {
        self.poll.rate_flying_ms = None;
        self.rate_used = budget.used;
        self.rate_cap = budget.cap;
        if let (Some(used), Some(cap)) = (budget.used, budget.cap) {
            // what went out after this was asked for is not in the answer yet
            self.limiter.set_budget_at(used, cap, budget.requested_ms);
            self.limiter.set_cum_vlm(budget.cum_vlm);
        }
    }

    /// Who waits for a check a person asked for: on a LIVE desk nobody, whatever it holds. Its account may not be read
    /// yet, or trade from another application too, and the room above the reads' share is what an exit goes through.
    pub(super) fn person_asks(&self) -> accounts_desk::Asks {
        match self.exec_mode {
            ExecMode::Paper => accounts_desk::Asks::Person,
            ExecMode::Live => accounts_desk::Asks::Desk,
        }
    }

    /// Whether an approval was signed in the wallet a moment ago: a person looks at the page until it is seen.
    fn approval_watched(&self, now: u64) -> bool {
        now.saturating_sub(self.approval_sent_ms) < APPROVAL_WATCHED_MS
    }

    /// How long after one look at the role and the approvals the next one comes.
    fn onboarding_every(&self, now: u64) -> u64 {
        // Live orders wait for the account role, and the wallet step shows "Checking" until it
        // is known: ask again soon while it is unknown, in PAPER (every 10 s) as well.
        let role_pending = self.user.is_some() && self.account_role == AccountRole::Unknown;
        // the approval could not be read (a minute with no room for it): not known, and not a "no"
        let approval_unread =
            self.user.is_some() && self.agent.is_some() && self.agent_approved.is_none();
        match (role_pending || approval_unread, self.exec_mode) {
            _ if self.approval_watched(now) && !self.onboarding_settled() => 5_000,
            (true, ExecMode::Live) if role_pending => 5_000,
            // a look costs 100: every five seconds it would take the reads of the account their room
            (true, ExecMode::Live) => 15_000,
            (true, _) => 10_000,
            // the agent was refused: look for its new approval four times a minute
            _ if self.agent_gone_ms.is_some() => 15_000,
            // nothing left that changes on its own: two `userRole` reads cost 120 of the IP
            // address's 1200 a minute
            _ if self.onboarding_settled() => v120::ONBOARDING_SETTLED_EVERY_MS,
            _ => ONBOARDING_EVERY_MS,
        }
    }

    /// Asks Hyperliquid what the active account is (master or sub-account), whether the agent
    /// is approved by the account's master, and how much builder fee the master authorized.
    fn refresh_onboarding(&mut self) {
        self.last_onboarding_ms = now_ms();
        let asks = if self.approval_watched(self.last_onboarding_ms) {
            self.person_asks()
        } else {
            accounts_desk::Asks::Desk
        };
        if self.offline {
            return;
        }
        let Some(user) = self.user else { return };
        let agent = self.agent.as_ref().map(|a| a.address());
        let builder = self.builder.address.filter(|_| self.builder.is_active());
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            // all reads at once and none longer than the deadline: the wallet's "Checking" ends
            // within seconds even when a connection stalls
            let read = accounts_desk::read_onboarding(
                &client,
                user,
                agent,
                builder,
                accounts_desk::CHECK_DEADLINE,
                asks,
            )
            .await;
            let _ = tx.send(CoreMsg::Onboarding {
                agent_approved: read.agent_approved,
                approved_tenths: read.approved_tenths,
                role: read.role,
                mode: read.mode,
            });
        });
    }

    /// An account snapshot. Only what was actually read counts: the positions of a dex whose
    /// request failed (or that was not asked) are kept as last seen - "unknown" is not "flat", and
    /// a stop that took its position for closed would cancel itself.
    fn on_account(&mut self, mut update: AccountUpdate) {
        // Refreshes overlap (every fill asks for one at once): an answer overtaken by a newer one
        // could show a position from before a fill and take that fill's stop for closed. Per dex,
        // only an answer newer than the one its positions come from counts - so an overtaken but
        // complete answer still updates the dexes a newer partial one could not read.
        let (seq, requested) = (update.seq, update.requested_ms);
        self.account_answered = self.account_answered.max(seq);
        if self.flat.urgent_read.is_some_and(|(asked, _)| seq >= asked) {
            self.flat.urgent_read = None;
        }
        // only a read of every dex tells the watchdog that the account is known again
        if update.complete && update.full {
            self.watchdog_synced(false, requested, now_ms());
        }
        self.account_read_noted(&mut update);
        let fresh: HashSet<String> = update
            .read_dexs
            .into_iter()
            .filter(|dex| self.dex_seq.get(dex).is_none_or(|applied| *applied < seq))
            .collect();
        let newest = seq > self.account_applied_seq;
        if fresh.is_empty() && !newest {
            return;
        }
        // (v1.2.2) a dex FLATTEN ALL has waited for since its press: the run looks at once
        self.flatten_note_read(&fresh, requested);
        for dex in &fresh {
            self.dex_seq.insert(dex.clone(), seq);
            self.dex_requested_ms.insert(dex.clone(), requested);
        }
        let dex_read = |coin: &str| fresh.contains(hip3::split_coin(coin).0);
        let mut positions: Vec<PositionView> = update
            .positions
            .into_iter()
            .filter(|p| dex_read(&p.coin))
            .collect();
        positions.extend(
            self.live_positions
                .iter()
                .filter(|p| !dex_read(&p.coin))
                .cloned(),
        );
        self.live_positions = positions;
        self.copy_note_state(&fresh, &update.state_ms, requested);
        self.removed_stops_read(&fresh, &update.state_ms, requested);
        self.residual_read(&fresh, requested);
        // Balances add up every dex (and spot): a partial snapshot would understate them.
        if update.complete && seq > self.balance_seq {
            self.balance_seq = seq;
            // Unified / Portfolio Margin accounts keep their collateral in spot: the balance
            // aggregated for the account's mode is what the desk shows.
            match &update.balance {
                Some(balance) => {
                    self.account_value = balance.collateral_usd.or(update.account_value);
                    self.withdrawable = balance.available_usd.or(update.withdrawable);
                }
                None => {
                    self.account_value = update.account_value;
                    self.withdrawable = update.withdrawable;
                }
            }
            if update.balance.is_some() {
                self.balance = update.balance;
                self.balance_requested_ms = requested;
            }
        }
        if newest {
            self.account_applied_seq = seq;
        }
        // the address budget is asked for once a minute: a snapshot without it changes none of it
        if newest && update.rate_asked {
            self.on_address_budget(AddressBudget {
                requested_ms: requested,
                used: update.rate_used,
                cap: update.rate_cap,
                cum_vlm: update.rate_cum_vlm,
            });
        }
        self.sync_guard_positions();
        // Asked for after a fill is not answered from after it: the state can lag the fill stream.
        // The exchange stamps both with its own clock, so a market whose last fill is not older
        // than the state of its dex is left out below - that state may not hold the fill, and a
        // stop sized on it (or taken down as flat) would leave part of the position unprotected
        // until the next snapshot.
        // Nor is a stop sized on a state that is stamped after the fill and still shows the
        // position from before it: the fill is what it goes by until the two agree.
        let mut behind: HashSet<String> = self
            .fill_exchange_ms
            .iter()
            .filter(|(coin, fill)| {
                update
                    .state_ms
                    .get(hip3::split_coin(coin).0)
                    .is_some_and(|state| state <= *fill)
            })
            .map(|(coin, _)| coin.clone())
            .collect();
        behind.extend(self.coins_by_fill());
        let current = |coin: &str| dex_read(coin) && !behind.contains(coin);
        // A snapshot requested after a stop's last fill that shows no position proves the
        // position closed (by the stop, a take-profit, or by hand) - on a dex that was read.
        let skew = self.clock_skew_ms.unwrap_or(0);
        self.check_flat_brackets(|bracket| {
            let state = update.state_ms.get(hip3::split_coin(bracket.coin()).0);
            knows_stop(bracket, requested, state.copied(), skew) && current(bracket.coin())
        });
        self.follow_account_positions(Some(requested), Some(&update.state_ms), current);
        self.settle_stop_checks(seq, &dex_read);
        self.settle_guard_close_checks(seq, &dex_read);
        // the positions an earlier session's stops protect may be known only now
        self.adopt_earlier_stops(now_ms());
        self.position_waits_tick(now_ms());
    }

    /// Stops refused as "would increase position" while the snapshot still showed the position
    /// open: a snapshot requested after the refusal tells a position closed meanwhile (no alarm)
    /// from an open one left without its stop (alarm).
    fn settle_stop_checks(&mut self, seq: u64, dex_read: &impl Fn(&str) -> bool) {
        let due: Vec<u32> = self
            .stop_checks
            .iter()
            .filter(|(id, (after_seq, _))| {
                *after_seq < seq && self.brackets.get(id).is_none_or(|b| dex_read(b.coin()))
            })
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            if let Some((_, message)) = self.stop_checks.remove(&id) {
                self.alert_if_stop_still_needed(id, &message);
            }
        }
    }

    /// A stop refused as "would increase position": an alarm only if the position it protects is
    /// still open on its side and nothing protects it; otherwise a note in the execution log.
    fn alert_if_stop_still_needed(&mut self, id: u32, message: &str) {
        let Some(bracket) = self.brackets.get(&id) else {
            return;
        };
        let coin = bracket.coin().to_string();
        let position = self.held_now(&coin);
        let open = if bracket.is_long() {
            position > Decimal::ZERO
        } else {
            position < Decimal::ZERO
        };
        if open && !bracket.sl_armed() {
            self.stop_alarm(
                id,
                &coin,
                format!("exchange stop not accepted: {message}"),
                now_ms(),
            );
        } else {
            let note =
                "no position on its side any more (closed meanwhile): no stop needed".to_string();
            self.log_exec(
                Owner::Bracket(id).label(),
                "stop",
                &coin,
                note,
                message.to_string(),
                true,
                Timing::default(),
            );
        }
    }

    /// Paper positions are exact: a fill that closed the position of a market tells its stops at
    /// once, before anything reacts to the fill (a stop resized or re-armed for a position that
    /// is already closed would be refused as "would increase position").
    fn paper_stops_see_flat(&mut self, coin: &str) {
        if self.exec_mode == ExecMode::Paper {
            self.check_flat_brackets(|bracket| bracket.coin() == coin);
        }
    }

    /// Tells every stop whose position is gone from the account (per `trust`) to cancel itself.
    fn check_flat_brackets(&mut self, trust: impl Fn(&Bracket) -> bool) {
        let now = now_ms();
        let ids: Vec<u32> = self
            .brackets
            .iter()
            .filter(|(_, b)| {
                b.position() > Decimal::ZERO && trust(b) && self.position_of(b.coin()).is_zero()
            })
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            let commands = self
                .brackets
                .get_mut(&id)
                .map(|b| b.on_account_flat(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(id), commands);
        }
    }

    /// Exchange stops follow the account: a stop set on a position (Set SL) takes its size and
    /// entry, a task's stop shrinks when part of the position is closed elsewhere. A live
    /// snapshot counts only if it was requested after the market's last fill, and only for the
    /// markets `read` (whose position it actually read). `state_ms` is the exchange's time of
    /// each dex's state: a stop told it does not count a fill twice when the snapshot holding
    /// the fill arrives before the fill itself.
    fn follow_account_positions(
        &mut self,
        snapshot_requested_ms: Option<u64>,
        state_ms: Option<&HashMap<String, u64>>,
        read: impl Fn(&str) -> bool,
    ) {
        let now = now_ms();
        let skew = self.clock_skew_ms.unwrap_or(0);
        let ids: Vec<u32> = self
            .brackets
            .iter()
            .filter(|(_, b)| b.is_active() && read(b.coin()))
            .filter(|(_, b)| {
                snapshot_requested_ms.is_none_or(|req| {
                    let held = self.position_of(b.coin());
                    let its_side = !held.is_zero() && (held > Decimal::ZERO) == b.is_long();
                    let state = state_ms
                        .and_then(|states| states.get(hip3::split_coin(b.coin()).0).copied());
                    // a first read of the position may have a part of its fills only
                    let of_it = (its_side && b.account_seen()) || knows_stop(b, req, state, skew);
                    of_it
                        && self
                            .last_fill_by_coin
                            .get(b.coin())
                            .is_none_or(|t| *t < req)
                })
            })
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            let Some(coin) = self.brackets.get(&id).map(|b| b.coin().to_string()) else {
                continue;
            };
            let signed = self.position_of(&coin);
            let entry = self.entry_of(&coin).unwrap_or(0.0);
            let taken_ms =
                state_ms.and_then(|states| states.get(hip3::split_coin(&coin).0).copied());
            let commands = self
                .brackets
                .get_mut(&id)
                .map(|b| b.on_account_position_at(signed, entry, taken_ms, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(id), commands);
        }
    }

    /// Positions net on Hyperliquid: one market, one position. A pair leg opened against a
    /// position the account already holds there only makes that position smaller - the leg never
    /// exists as a position of its own, and when the pair unwinds its reduce-only close is refused
    /// ("Reduce only order would increase position") until the pair fails. So such a pair is not
    /// started. A held position worth less than an order (under $10) is dust and stops nothing.
    fn pair_leg_nets(&self, coin: &str, leg_long: bool, mid: f64) -> Result<(), String> {
        let held = self.position_of(coin);
        let opposite = if leg_long {
            held < Decimal::ZERO
        } else {
            held > Decimal::ZERO
        };
        if !opposite || to_f64(held.abs()) * mid < MIN_PAIR_NETTING_USD {
            return Ok(());
        }
        let name = self.display_name(coin);
        let (side, leg) = if leg_long {
            ("short", "long")
        } else {
            ("long", "short")
        };
        Err(format!(
            "the account already holds a {side} of {} {name}: positions net on Hyperliquid, so this pair's {leg} leg would only reduce it and could not be closed as the pair's own - close that position first",
            px::wire(held.abs())
        ))
    }

    fn entry_of(&self, coin: &str) -> Option<f64> {
        self.entry_by_fill(coin).or_else(|| self.entry_read(coin))
    }

    /// The same, as the last read of the account shows it.
    fn entry_read(&self, coin: &str) -> Option<f64> {
        self.positions_view()
            .into_iter()
            .find(|p| p.coin == coin)
            .map(|p| p.entry_px)
            .filter(|e| *e > 0.0)
    }

    /// Picks up what engines learned at runtime (builder code dropped by `batchModify`).
    fn learn_from_engines(&mut self) {
        let lost = self.chases.values().any(|c| c.builder_lost_on_modify())
            || self.pairs.values().any(|p| p.builder_lost_on_modify())
            || self.routers.values().any(|r| r.builder_lost_on_modify())
            || self.twaps.values().any(|t| t.builder_lost_on_modify());
        // (an account whose orders go without a builder code has fills without one: no sign)
        if lost && !self.modify_strips_builder && !self.fee_waived_now() {
            self.modify_strips_builder = true;
            // the ones that work now as well: none waits for a fill of its own to find out
            for chase in self.chases.values_mut() {
                chase.use_cancel_replace();
            }
            for pair in self.pairs.values_mut() {
                pair.use_cancel_replace();
            }
            for router in self.routers.values_mut() {
                router.use_cancel_replace();
            }
            for twap in self.twaps.values_mut() {
                twap.use_cancel_replace();
            }
            self.log_exec(
                "desk",
                "builder",
                "",
                "a fill of an order moved by batchModify carried no builder fee".into(),
                "every Smart Maker moves its order by cancel + a new post-only order from now on"
                    .into(),
                true,
                Timing::default(),
            );
            self.alert(
                AlertLevel::Info,
                "",
                "a fill after batchModify carried no builder fee: orders are moved by cancel + replace from now on".into(),
            );
        }
    }

    fn reprice_mode(&self) -> RepriceMode {
        if self.modify_strips_builder && self.builder.is_active() {
            RepriceMode::CancelReplace
        } else {
            RepriceMode::Modify
        }
    }

    /// A finished pair can still catch a late entry fill and reopen to close it: it may leave the
    /// list only once the fill stream is known complete a few seconds past its close.
    fn pair_settled(&self, id: u32) -> bool {
        self.pairs.get(&id).is_some_and(|p| {
            p.is_terminal()
                && p.finished_ms()
                    .is_some_and(|t| t.saturating_add(PAIR_SETTLE_MS) <= self.fills_watermark_ms)
        })
    }

    fn prune_finished(&mut self) {
        // more than a tick's worth of tasks may finish at once: none leaves unjournaled
        self.journal_finished_tasks(now_ms());
        let finished: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| c.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                if let Some(chase) = self.chases.remove(id) {
                    self.archive_chase(&chase);
                }
            }
        }
        let finished: Vec<u32> = self
            .pairs
            .keys()
            .copied()
            .filter(|id| self.pair_settled(*id))
            .collect();
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                if let Some(pair) = self.pairs.remove(id) {
                    self.archive_pair(&pair);
                }
            }
        }
        // While the fill stream stalls nothing settles, and finished pairs would pile up for the
        // whole outage (each one rides along in every state push). Past the cap the ones that
        // finished first go anyway; a late fill of theirs still shows in the account.
        let mut finished: Vec<(u64, u32)> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.is_terminal())
            .map(|(id, p)| (p.finished_ms().unwrap_or(0), *id))
            .collect();
        if finished.len() > MAX_FINISHED_PAIRS {
            finished.sort_unstable();
            for (_, id) in &finished[..finished.len() - MAX_FINISHED_PAIRS] {
                let settled = self.pair_settled(*id);
                if let Some(pair) = self.pairs.remove(id) {
                    self.archive_pair(&pair);
                    if !settled {
                        let detail = "dropped before the fill stream confirmed its close (too many finished pairs): a late fill would sit in the account unhedged".to_string();
                        self.log_exec(
                            Owner::Pair(*id).label(),
                            "pair",
                            pair.coins()[0],
                            detail,
                            "dropped".into(),
                            false,
                            Timing::default(),
                        );
                    }
                }
            }
        }
        let finished: Vec<u32> = self
            .ladders
            .iter()
            .filter(|(_, l)| l.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                self.ladders.remove(id);
            }
        }
        self.prune_ladder_links();
        self.pairs_stopped.retain(|id| self.pairs.contains_key(id));
        self.prune_tasks();
        self.prune_entries();
        let now = now_ms();
        // A stop goes once it has nothing left to do and its task is gone from the list.
        let done: Vec<u32> = self
            .brackets
            .iter()
            .filter(|(id, b)| {
                !b.is_active()
                    && !self.stop_awaits_fill(**id, now)
                    && !self.chases.contains_key(id)
                    && !self.ladders.contains_key(id)
                    && !self.entries.map.contains_key(id)
                    && self.task_of_engine(**id).is_none()
            })
            .map(|(id, _)| *id)
            .collect();
        for id in done {
            self.brackets.remove(&id);
        }
    }

    fn ladder_config(&self, params: &LadderParams) -> Result<(LadderConfig, MarketSpec), String> {
        let spec = self
            .market_spec(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        // 0 has always meant "no take-profit" on the API.
        let tp_bps = params.tp_bps.filter(|tp| *tp != 0.0);
        if let Some(tp) = tp_bps {
            // A sell ladder's take-profit buys back below the fill: 10,000 bps (100 %) is no price.
            if !(tp.is_finite() && tp > 0.0) || (!params.is_buy && tp >= 10_000.0) {
                let range = if params.is_buy {
                    "above 0"
                } else {
                    "between 0 and 10,000"
                };
                return Err(format!(
                    "take-profit distance must be {range} bps (leave it empty for none)"
                ));
            }
        }
        let config = LadderConfig {
            coin: params.coin.clone(),
            is_buy: params.is_buy,
            total_usd: params.total_usd,
            orders: params.orders,
            start_bps: params.start_bps,
            end_bps: params.end_bps,
            start_px: params.start_px.filter(|p| *p > 0.0),
            end_px: params.end_px.filter(|p| *p > 0.0),
            profile: params.profile,
            skew: params.skew,
            tp_bps,
            tif: if params.limit { Tif::Gtc } else { Tif::Alo },
            fee: self.free_stamp(&params.coin),
        };
        Ok((config, spec))
    }

    /// The ladder to place for `params`: its config - with the total sized from the dollar risk in
    /// `Max Risk ($)` mode - and, in that mode, the risk plan.
    fn ladder_plan(
        &self,
        params: &LadderParams,
    ) -> Result<(LadderConfig, MarketSpec, Option<RiskPlan>), String> {
        let (mut config, spec) = self.ladder_config(params)?;
        let Some(risk) = params.risk_usd else {
            return Ok((config, spec, None));
        };
        let stop = params.exchange_stop.as_ref().ok_or("Max Risk sizes the grid from the exchange stop: attach Exchange SL (a distance or a price)")?;
        let book = self
            .books
            .get(&params.coin)
            .ok_or("no order book for this market yet - select it first")?;
        let market = self
            .universe
            .get(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        let builder = config.fee.rate();
        // Maker entry (a rebate is not counted, keeping the bound conservative), taker exit at the stop.
        let entry_fee = market.fees.maker.max(0.0) + builder;
        let exit_fee = market.fees.taker + builder;
        let (bid, ask) = (book.best_bid().map(|l| l.px), book.best_ask().map(|l| l.px));
        let (_, mut plan) = hl_engines::ladder::plan_for_risk(
            &config,
            bid,
            ask,
            spec.grid(),
            stop,
            risk,
            entry_fee,
            exit_fee,
        )?;
        // The grid follows the best price, a stop at a price does not: a small move changes the size that carries the same risk
        // by much. It may come out smaller than the person was shown, never larger.
        if let Some(most) = params.max_total_usd {
            if !(most.is_finite() && most > 0.0) {
                return Err("max_total_usd must be above 0 (leave it out for none)".into());
            }
            // a grid that fits is left as it is: with the market where it was, exactly the one shown
            let mut total = most;
            for _ in 0..12 {
                if plan.total_usd <= most + 1e-9 {
                    break;
                }
                config.total_usd = total;
                let grid = hl_engines::ladder::build_grid(&config, bid, ask, spec.grid())?;
                let at_stop = hl_engines::ladder::grid_loss_at_stop(
                    &grid,
                    params.is_buy,
                    stop,
                    entry_fee,
                    exit_fee,
                )
                .ok_or("could not size the ladder from this stop")?;
                plan = RiskPlan {
                    risk_usd: risk,
                    total_usd: grid.iter().map(|l| l.usd).sum(),
                    target_usd: total,
                    avg_entry_px: at_stop.avg_entry_px,
                    stop_px: at_stop.stop_px,
                    loss_usd: at_stop.loss_usd,
                    fees_usd: at_stop.fees_usd,
                };
                // an order lifted to the $10 minimum took it over
                total *= 0.998;
            }
            if plan.total_usd > most + 1e-9 {
                return Err(format!(
                    "the orders do not fit within ${most:.2} at $10 each - use fewer orders or more risk"
                ));
            }
        }
        config.total_usd = plan.target_usd;
        Ok((config, spec, Some(plan)))
    }

    /// The notional an extension request would put on, for the extension order cap: what is
    /// placed, after the lot rounding (`size_for_usd` may add a lot to reach the $10 minimum).
    fn ext_notional(&self, request: &ApiRequest) -> Result<Option<f64>, String> {
        // Without a price or a market the request itself is refused, with its own reason.
        Ok(match request {
            ApiRequest::ChaseStart(ChaseParams {
                coin,
                is_buy,
                size,
                usd,
                ..
            })
            | ApiRequest::TwapStart(TwapParams {
                coin,
                is_buy,
                size,
                usd,
                ..
            }) => match (*size, *usd) {
                (Some(size), _) if size > 0.0 => {
                    let mid = self.mid_of(coin).ok_or("no price for this market yet")?;
                    // a size that is no number is above every cap
                    let order = Written::market(*is_buy, Some(mid));
                    Some(self.market_usd(coin, size, order).unwrap_or(f64::INFINITY))
                }
                (_, Some(usd)) => Some(self.placed_usd(coin, *is_buy, usd)),
                _ => None,
            },
            ApiRequest::LadderStart(p) => {
                let (config, spec, _) = self.ladder_plan(p)?;
                Some(self.ladder_usd(&config, &spec)?)
            }
            ApiRequest::PairStart(p) => Some(self.pair_usd(p)),
            _ => None,
        })
    }

    /// What all orders of a planned grid come to: the total of a grid sized from its risk is known only here.
    fn ladder_usd(&self, config: &LadderConfig, spec: &MarketSpec) -> Result<f64, String> {
        let book = self
            .books
            .get(&config.coin)
            .ok_or("no order book for this market yet - select it first")?;
        let grid = hl_engines::ladder::build_grid(
            config,
            book.best_bid().map(|l| l.px),
            book.best_ask().map(|l| l.px),
            spec.grid(),
        )?;
        Ok(grid
            .iter()
            .map(|l| l.usd)
            .sum::<f64>()
            .max(config.total_usd))
    }

    /// What `usd` on `coin` comes to once it is a size on the market's lots.
    fn placed_usd(&self, coin: &str, is_buy: bool, usd: f64) -> f64 {
        match (self.mid_of(coin), self.universe.get(coin)) {
            (Some(mid), Some(market)) if usd > 0.0 => {
                let size = to_f64(hl_engines::size_for_usd(usd, mid, market.sz_decimals));
                let order = Written::market(is_buy, Some(mid));
                self.market_usd(coin, size, order).unwrap_or(usd).max(usd)
            }
            _ => usd,
        }
    }

    /// Both legs of a pair, each as its engine sizes it.
    fn pair_usd(&self, p: &PairParams) -> f64 {
        let (long_spread, beta) = p.works_with();
        if p.usd_per_leg > 0.0 && beta > 0.0 {
            self.placed_usd(&p.leg_a, long_spread, p.usd_per_leg)
                + self.placed_usd(&p.leg_b, !long_spread, p.usd_per_leg * beta)
        } else {
            p.both_legs_usd()
        }
    }

    /// `$ Risk Sizing`: the position (or pair leg) size whose loss at the stop, fees included,
    /// equals the dollar risk.
    fn risk_size(&self, params: &RiskParams) -> Result<Value, String> {
        let market = self
            .universe
            .get(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        // Without an explicit leverage, the market's own setting (the account's as the exchange
        // named it, or this paper session's after a change in the asset header). LIVE, before the
        // exchange has named it, the margin is not estimated (`core_margin.rs`): the size does not
        // depend on it. Answers the leverage to count at, and why there is none yet.
        let now = now_ms();
        let unread: std::cell::RefCell<Vec<String>> = Default::default();
        let source = std::cell::Cell::new(if params.leverage.is_some_and(|l| l > 0.0) {
            "typed"
        } else if self.exec_mode == ExecMode::Paper {
            "paper"
        } else {
            "account"
        });
        let leverage_for = |coin: &str, max: u32| -> f64 {
            let ceiling = max.max(1) as f64;
            if let Some(typed) = params.leverage.filter(|l| *l > 0.0) {
                return typed.min(ceiling);
            }
            match self.account_leverage(coin, now) {
                Ok((setting, _)) => f64::from(setting.value).min(ceiling),
                Err(why) => {
                    unread.borrow_mut().push(why);
                    source.set("unread");
                    ceiling
                }
            }
        };
        // the answer, with the margin taken out when it was counted at a guess
        let answer = |result: Result<Value, String>| -> Result<Value, String> {
            let mut value = result?;
            value["leverage_source"] = json!(source.get());
            if let Some(why) = unread.borrow().first() {
                value["margin_usd"] = Value::Null;
                if value.get("leverage").is_some() {
                    value["leverage"] = Value::Null;
                }
                value["leverage_unread"] = json!(why);
            }
            Ok(value)
        };
        // a stop's way out takes: the taker fee, and no builder code on it
        if let Some(leg_b) = params.leg_b.as_deref().filter(|b| !b.is_empty()) {
            let market_b = self
                .universe
                .get(leg_b)
                .ok_or_else(|| format!("unknown market {leg_b}"))?;
            let result = pair_size_from_risk(&PairRiskInput {
                risk_usd: params.risk_usd,
                stop_pct: params.stop_pct,
                beta: params.beta.unwrap_or(1.0),
                exit_fee_a: market.fees.taker,
                exit_fee_b: market_b.fees.taker,
                leverage_a: leverage_for(&params.coin, market.max_leverage),
                leverage_b: leverage_for(leg_b, market_b.max_leverage),
            })?;
            return answer(serde_json::to_value(result).map_err(|e| e.to_string()));
        }
        let price = self
            .mid_of(&params.coin)
            .ok_or("no price for this market yet")?;
        // a resting entry is the person's Smart Maker or limit: the maker fee alone; one that
        // takes pays the taker fee alone
        let entry = if params.maker {
            market.fees.maker.max(0.0)
        } else {
            market.fees.taker
        };
        let result = size_from_risk(&RiskInput {
            is_buy: params.is_buy,
            risk_usd: params.risk_usd,
            stop_pct: params.stop_pct,
            price,
            sz_decimals: market.sz_decimals,
            leverage: leverage_for(&params.coin, market.max_leverage),
            entry_fee: entry,
            exit_fee: market.fees.taker,
        })?;
        answer(serde_json::to_value(result).map_err(|e| e.to_string()))
    }

    /// CANCEL ALL: every engine stops quoting and pulls its own orders (so its bookkeeping stays
    /// right), then whatever still rests on the account is canceled in one request. Positions
    /// stay, and so do the exchange stops protecting them. Pairs keep hedging what has already
    /// filled.
    fn cancel_everything(&mut self, now: u64) -> Value {
        // a move from the chart must not place its order again after the kill switch, nor may an
        // entry the rate guard held back go out after it
        self.drop_limit_moves("CANCEL ALL");
        self.drop_held_entries("CANCEL ALL", None);
        self.bot_parked_drop("canceled: a person took every order off before this action was sent");
        let mut engines = 0;
        let ids: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| !c.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| c.cancel(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
        }
        let ids: Vec<u32> = self
            .ladders
            .iter()
            .filter(|(_, l)| !l.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            let commands = self
                .ladders
                .get_mut(&id)
                .map(|l| l.cancel_all(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Ladder(id), commands);
        }
        let ids: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| !p.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            // Stopped for good: a market coming back from stale data does not resume it.
            self.pairs_stopped.insert(id);
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.set_paused(true, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        // Orders no working engine owns: placed from another client, or left over. (The routed
        // tasks are still "working" here: they end once their cancels are answered.)
        let active = self.active_engine_ids();
        let ownerless = |o: &OrderView| {
            o.owner
                .strip_prefix("engine#")
                .and_then(|id| id.parse::<u32>().ok())
                .is_none_or(|id| !active.contains(&id))
        };
        engines += self.cancel_icebergs(now);
        engines += self.abort_reverses("stopped by CANCEL ALL / FLATTEN ALL", now);
        self.drop_escalations();
        self.ladder_moves.clear();
        engines += self.cancel_tasks(None, now);
        engines += self.cancel_entries(None, "stopped by CANCEL ALL / FLATTEN ALL", now);
        let orphans: Vec<(String, u64)> = match self.exec_mode {
            ExecMode::Live => self
                .live_orders
                .values()
                // Exchange stops stay (ours, an earlier session's, another app's reduce-only
                // triggers): they protect the positions, and the positions stay. A trigger that is
                // not reduce-only is an entry: it would open a position, so it goes.
                .filter(|o| canceled_by_the_press(o) && ownerless(o))
                .map(|o| (o.coin.clone(), o.oid))
                .collect(),
            // In paper mode the engines' cancels above have already been applied (and the
            // simulated exchange stops are not in this list either).
            ExecMode::Paper => self.paper.order_ids(),
        };
        // Orders on their way to the book (no answer yet) that no working engine owns: each is
        // canceled the moment the exchange says it rests (`cancel_on_arrival`).
        if self.exec_mode == ExecMode::Live {
            let single = self.placing.iter().filter(|(_, o)| ownerless(o));
            let more = self.placing_more.iter().filter(|(_, (_, orders))| {
                orders
                    .iter()
                    .any(|o| canceled_by_the_press(o) && ownerless(o))
            });
            let caught = single.map(|(asked, _)| *asked);
            self.cancel_on_rest
                .extend(caught.chain(more.map(|(asked, _)| *asked)));
        }
        let cancels: Vec<(u32, u64)> = orphans
            .iter()
            .filter_map(|(coin, oid)| self.universe.get(coin).map(|m| (m.asset_id, *oid)))
            .collect();
        let orders = cancels.len();
        // the resting orders in one cancel that carries the fast flag, the triggers (a stop-entry:
        // the protective stops stay) in an ordinary one - a trigger takes no fast cancel
        for cancels in self.split_triggers(cancels) {
            if cancels.is_empty() {
                continue;
            }
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Manual,
                ExecCmd::CancelBatch {
                    req_id,
                    coin: "*".into(),
                    cancels,
                },
            );
        }
        self.log_exec("manual", "kill", "", format!("CANCEL ALL: {engines} engines stopped, {orders} other orders (exchange stops kept)"), "sent".into(), true, Timing::default());
        json!({ "engines": engines, "orders": orders })
    }

    /// Cancels one resting order. An order of a running engine is taken out through that engine
    /// so its bookkeeping stays right: a chase stops, a ladder drops that level, a pair pauses
    /// its entry, an exchange stop is disarmed. Anything else is canceled directly.
    fn cancel_order(&mut self, coin: &str, oid: u64, now: u64) -> Result<Value, String> {
        let (owner, cloid) = self
            .orders_view()
            .into_iter()
            .find(|o| o.oid == oid)
            .map(|o| (o.owner, o.cloid))
            .unwrap_or_default();
        // an earlier session's stop removed by hand is never adopted afterwards
        if let Some(cloid) = cloid.filter(|_| owner.starts_with("earlier#")) {
            self.earlier_taken.insert(cloid);
        }
        let id = |prefix: &str| {
            owner
                .strip_prefix(prefix)
                .and_then(|id| id.parse::<u32>().ok())
        };
        if let Some(id) = id("stop#") {
            // a rung of a take-profit ladder goes alone: the stop and the other rungs stay
            if let Some(done) = self.drop_rung_order(coin, oid, now) {
                return Ok(done);
            }
            if let Some(stop) = self.brackets.get_mut(&id) {
                let commands = stop.disarm(now);
                self.run_cmds(Owner::Bracket(id), commands);
                return Ok(json!({ "routed": format!("exchange stop of task #{id} disarmed") }));
            }
        }
        if let Some(id) = id("engine#") {
            if self.cancel_entry_order(id, now) {
                return Ok(json!({ "routed": format!("{} stopped", Owner::Entry(id).label()) }));
            }
            if let Some(owner) = self
                .task_of_engine(id)
                .filter(|owner| self.task_ref(*owner).is_some_and(|t| !t.is_terminal()))
            {
                let commands = self
                    .task_mut(owner)
                    .map(|t| t.cancel(now))
                    .unwrap_or_default();
                self.run_cmds(owner, commands);
                return Ok(json!({ "routed": format!("{} stopped", owner.label()) }));
            }
            if self.chases.get(&id).is_some_and(|c| !c.is_terminal()) {
                let commands = self
                    .chases
                    .get_mut(&id)
                    .map(|c| c.cancel(now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Chase(id), commands);
                return Ok(json!({ "routed": format!("Smart Maker #{id} stopped") }));
            }
            if let Some(ladder) = self.ladders.get_mut(&id) {
                let commands = ladder.cancel_order(oid, cloid, now);
                // The ladder cancels what it knows as resting; an order it no longer counts (a
                // re-sync took it for gone) or has no answer about yet is on the book all the
                // same and is canceled directly below.
                if !commands.is_empty() {
                    self.run_cmds(Owner::Ladder(id), commands);
                    return Ok(json!({ "routed": format!("ladder #{id}: level canceled") }));
                }
            }
            if self.pairs.get(&id).is_some_and(|p| !p.is_terminal()) {
                self.pairs_stopped.insert(id);
                let commands = self
                    .pairs
                    .get_mut(&id)
                    .map(|p| p.set_paused(true, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Pair(id), commands);
                return Ok(json!({ "routed": format!("pair #{id}: entry paused") }));
            }
        }
        let asset = self
            .universe
            .get(coin)
            .map(|m| m.asset_id)
            .ok_or("unknown market")?;
        let req_id = self.next_manual_req();
        self.exec(
            Owner::Manual,
            ExecCmd::Cancel {
                req_id,
                coin: coin.to_string(),
                asset,
                oid,
            },
        );
        Ok(json!({ "ok": true }))
    }

    /// FLATTEN ALL after the press: the sweeps when they are due, and once a second a look at the
    /// markets left to pairs still closing.
    fn flatten_tick(&mut self, now: u64) {
        self.flatten_watch(now);
        self.flatten_reask_unread(now);
        // the first closing round does not wait out a fixed delay: it goes as soon as the
        // exchange has answered the cancels of the press (at once, when there were none)
        let cancels_pending = self.panic_cancels_pending();
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        if !flatten.first_done && !cancels_pending {
            flatten.first_done = true;
            // the round that was scheduled for the fixed delay is this one
            if let Some(first) = flatten.sweeps.iter().copied().min() {
                flatten.sweeps.retain(|t| *t != first);
            }
            self.flatten_sweep(now);
        } else if flatten.sweeps.iter().any(|t| *t <= now) {
            flatten.first_done = true;
            flatten.sweeps.retain(|t| *t > now);
            self.flatten_sweep(now);
        } else if !flatten.held.is_empty() && now.saturating_sub(flatten.looked_ms) >= SECOND_MS {
            flatten.looked_ms = now;
            self.flatten_follow(now);
        }
        // (v1.2.1) "no position is left" is said of an account that was read: a run that would
        // end clean stays open while a dex has not been read since the press (`core_v121.rs`)
        if self
            .flatten
            .as_ref()
            .is_some_and(|f| f.sweeps.is_empty() && f.held.is_empty())
            && !self.flatten_awaits_dexs(now)
        {
            if let Some(done) = self.flatten.take() {
                self.flatten_finished(done, now);
            }
        }
    }

    /// Markets a pair still works on (entering, hedging or closing its legs).
    fn working_pair_markets(&self) -> HashSet<String> {
        self.pairs
            .values()
            .filter(|p| !p.is_terminal())
            .flat_map(|p| p.coins().map(String::from))
            .collect()
    }

    /// FLATTEN ALL, second part: closes the position left on every market with a reduce-only IOC.
    /// A market a pair is still closing is left to that pair - closing it here as well would close
    /// the pair's leg twice - and swept once the pair is done (`flatten_follow`). Spot tokens are no
    /// position: a carry sells its own spot when FLATTEN ALL asked for that.
    fn flatten_sweep(&mut self, now: u64) {
        let busy = self.working_pair_markets();
        let positions = self.open_positions();
        let sizes: HashMap<String, Decimal> = positions.iter().cloned().collect();
        // this round's slippage cap; with every round spent, the sweep is the verdict
        let (cap_bps, verdict) = match self.flatten.as_ref() {
            Some(f) => (
                f.caps_bps[f.step.min(f.caps_bps.len().saturating_sub(1))],
                f.step >= f.caps_bps.len(),
            ),
            // a sweep outside a run (a guard's own): one round at the policy's first cap
            None => (
                self.flat
                    .caps_bps()
                    .first()
                    .copied()
                    .unwrap_or(FLATTEN_SLIPPAGE_BPS),
                false,
            ),
        };
        let mut left: Vec<(String, Decimal, bool)> = Vec::new();
        let live = self.exec_mode == ExecMode::Live;
        // (v1.2.2) the exchange is pushing back (HTTP 429): see `FLATTEN_REFUSED_WAIT_MS`
        let refusing = self.flatten_refusing(now);
        let may_wait = live
            && self
                .flatten
                .as_ref()
                .is_some_and(|f| now < f.stale_from_ms + FLATTEN_STALE_MS);
        let mut held = HashSet::new();
        let mut closed: Vec<(String, u64)> = Vec::new();
        let mut waiting = false;
        for (coin, szi) in positions {
            if szi.is_zero() {
                continue;
            }
            // The exchange refused this market's close as under its $10 minimum: the same order
            // again would get the same answer. It is reported as dust, not asked for in a loop.
            if !verdict
                && self
                    .flatten
                    .as_ref()
                    .is_some_and(|f| f.dust.contains(&coin))
            {
                left.push((coin, szi, true));
                continue;
            }
            // (v1.2.2) The exchange is pushing back (HTTP 429) and a close of this market is on
            // its way already - held by the rate guard until the push-back lets it through, or
            // not answered yet. One at a time: a second one would spend a round on an order that
            // has not been tried, and a queue of closes of one position would build up. This
            // look is no verdict either.
            if refusing
                && self
                    .flatten
                    .as_ref()
                    .is_some_and(|f| f.unanswered.values().any(|(market, _, _)| *market == coin))
            {
                waiting = true;
                if busy.contains(&coin) {
                    held.insert(coin);
                }
                continue;
            }
            // Closed by an earlier sweep and not read since: the position shown is the one from
            // before that close. A second close of it would be refused ("would increase
            // position") or, after a partial fill, sized on the old position.
            if may_wait && self.flatten_position_stale(&coin, now) {
                waiting = true;
                if busy.contains(&coin) {
                    held.insert(coin);
                }
                continue;
            }
            if busy.contains(&coin) {
                // The pairs close their own legs here; the rest of the position (bought by hand,
                // another task) goes at once, on its side only and never more than the position.
                let pairs_part: Decimal = self
                    .pairs
                    .values()
                    .filter(|p| !p.is_terminal())
                    .map(|p| p.position_on(&coin))
                    .sum();
                let rest = szi - pairs_part;
                if verdict {
                    // the pairs' own legs are theirs to report (`flatten_follow`)
                } else if !rest.is_zero() && rest.is_sign_negative() == szi.is_sign_negative() {
                    let anchor = self.flatten_anchor(&coin, szi < Decimal::ZERO);
                    match self.send_ioc_capped_req(
                        Owner::Manual,
                        &coin,
                        szi < Decimal::ZERO,
                        rest.abs().min(szi.abs()),
                        true,
                        cap_bps,
                        anchor,
                    ) {
                        Ok(req_id) => closed.push((coin.clone(), req_id)),
                        Err(error) => self.alert(
                            AlertLevel::Critical,
                            &coin,
                            format!("FLATTEN ALL could not close {coin}: {error}"),
                        ),
                    }
                }
                held.insert(coin);
                continue;
            }
            if verdict {
                // read after the last round, or (the reads kept failing) as last seen
                let confirmed = !live || !self.flatten_position_stale(&coin, now);
                left.push((coin, szi, confirmed));
                continue;
            }
            let anchor = self.flatten_anchor(&coin, szi < Decimal::ZERO);
            match self.send_ioc_capped_req(
                Owner::Manual,
                &coin,
                szi < Decimal::ZERO,
                szi.abs(),
                true,
                cap_bps,
                anchor,
            ) {
                Ok(req_id) => closed.push((coin, req_id)),
                Err(error) => self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!("FLATTEN ALL could not close {coin}: {error}"),
                ),
            }
        }
        let sent = !closed.is_empty();
        if waiting {
            // every fill asks for a snapshot already; this one covers a request that failed (the
            // markets being closed hold positions: their dexes are read by the cheap snapshot)
            self.refresh_account_hot();
        }
        if let Some(flatten) = self.flatten.as_mut() {
            flatten.held = held;
            flatten.looked_ms = now;
            if sent {
                flatten.sends += 1;
            }
            let round = flatten.sends;
            for (coin, req_id) in closed {
                if !flatten.found.iter().any(|(c, _)| *c == coin) {
                    let szi = sizes.get(&coin).copied().unwrap_or_default();
                    flatten.found.push((coin.clone(), szi));
                }
                flatten.closing.insert(coin.clone(), now);
                flatten.unanswered.insert(req_id, (coin, now, round));
            }
            if waiting
                && !flatten
                    .sweeps
                    .iter()
                    .any(|t| *t <= now + FLATTEN_RECHECK_MS)
            {
                flatten.sweeps.push(now + FLATTEN_RECHECK_MS);
            }
            if sent {
                flatten.step += 1;
                // a round is always followed by a look a second later: the next round, or the
                // verdict (the later, scheduled sweep stays as the pass for stragglers)
                if !flatten
                    .sweeps
                    .iter()
                    .any(|t| *t <= now + FLATTEN_RECHECK_MS)
                {
                    flatten.sweeps.push(now + FLATTEN_RECHECK_MS);
                }
            }
        }
        // the verdict of a spent run - or, earlier, of a round that had only dust left to close
        if (verdict || (!sent && !left.is_empty())) && !waiting {
            self.flatten_verdict(left, now);
        }
    }

    /// Whether the position the account shows on `coin` is older than the close a sweep of this
    /// FLATTEN ALL sent for it: no snapshot of its dex was asked for after that close and after
    /// the market's last fill - or the exchange has not answered that close yet (a snapshot asked
    /// for after the close was sent may still be from before the exchange took it; see
    /// `FLATTEN_ANSWER_WAIT_MS`). A market no sweep has closed yet is never stale: the first
    /// close goes out on what the desk knows.
    fn flatten_position_stale(&self, coin: &str, now: u64) -> bool {
        let Some(flatten) = self.flatten.as_ref() else {
            return false;
        };
        if flatten
            .unanswered
            .values()
            .any(|(market, sent, _)| market == coin && now < sent + FLATTEN_ANSWER_WAIT_MS)
        {
            return true;
        }
        let Some(sent) = flatten.closing.get(coin).copied() else {
            return false;
        };
        let read = self
            .dex_requested_ms
            .get(hip3::split_coin(coin).0)
            .copied()
            .unwrap_or(0);
        read <= sent.max(self.last_fill_by_coin.get(coin).copied().unwrap_or(0))
    }

    /// The exchange answered a close of FLATTEN ALL. One that filled moved the position by the
    /// time of its answer: only a snapshot asked for from then on shows what is left.
    fn flatten_close_answered(&mut self, req_id: u64, result: &ExecResult, now: u64) {
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        let Some((coin, sent_ms, round)) = flatten.unanswered.remove(&req_id) else {
            return;
        };
        // (v1.2.2) HTTP 429, or the rate guard's own refusal while the exchange pushes back: the
        // order never reached the book.
        let (refused, by_exchange) = match result {
            ExecResult::Rejected {
                kind: RejectKind::RateLimited,
                message,
            } => (true, !message.starts_with(RATE_GUARD)),
            _ => (false, false),
        };
        if !refused {
            if matches!(result, ExecResult::Filled { .. }) {
                let at = now.saturating_sub(1);
                let sent = flatten.closing.entry(coin).or_insert(at);
                *sent = (*sent).max(at);
            }
            return;
        }
        if by_exchange {
            flatten.refused_429 += 1;
        }
        if now >= flatten.started_ms + FLATTEN_REFUSED_WAIT_MS {
            return;
        }
        // The position the desk shows is not "from before a close": nothing waits for a fresh
        // snapshot on this close's account. And its round is given back - once, however many of
        // its closes were refused: the next look sends it again at the same cap.
        if flatten.closing.get(&coin) == Some(&sent_ms) {
            flatten.closing.remove(&coin);
        }
        if round > flatten.refunded {
            flatten.refunded = round;
            flatten.step = flatten.step.saturating_sub(1);
        }
        let (first, reason) = (by_exchange && flatten.refused_429 == 1, flatten.reason);
        if first {
            let text = format!(
                "{reason}: the exchange answered HTTP 429 to the close of {} - the request limit of this IP address (1200 of weight a minute, shared by every program behind the address) is spent. Nothing has reached the book yet: the close is sent again as the rate guard lets it through (1 to 10 s apart), for up to {} s after the press",
                self.display_name(&coin),
                FLATTEN_REFUSED_WAIT_MS / 1_000
            );
            self.log_exec(
                "panic",
                "flatten",
                &coin,
                text.clone(),
                "429".into(),
                false,
                Timing::default(),
            );
            self.alert(AlertLevel::Critical, &coin, text);
        }
        self.state_dirty = true;
    }

    /// (v1.2.2) Whether the exchange is pushing back with HTTP 429 while a FLATTEN ALL runs, and
    /// the time to ride that out has not passed (`FLATTEN_REFUSED_WAIT_MS`): its closes are held
    /// and spaced by the rate guard, or come back refused.
    fn flatten_refusing(&self, now: u64) -> bool {
        self.limiter.is_backing_off(now)
            && self
                .flatten
                .as_ref()
                .is_some_and(|f| now < f.started_ms + FLATTEN_REFUSED_WAIT_MS)
    }

    /// The markets a pair was still closing at the last sweep: once that pair is done they get the
    /// two sweeps every market got. What pairs still hold `FLATTEN_FOLLOW_MS` after the press is
    /// raised, and no longer followed.
    fn flatten_follow(&mut self, now: u64) {
        let busy = self.working_pair_markets();
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        if flatten.held.iter().any(|coin| !busy.contains(coin)) {
            flatten.held.retain(|coin| busy.contains(coin));
            flatten
                .sweeps
                .extend([now, now + FLATTEN_SWEEPS_MS[1] - FLATTEN_SWEEPS_MS[0]]);
            return;
        }
        if now < flatten.started_ms + FLATTEN_FOLLOW_MS {
            return;
        }
        let held = std::mem::take(&mut flatten.held);
        let pairs: Vec<String> = self
            .pairs
            .iter()
            .filter(|(_, p)| !p.is_terminal() && p.coins().iter().any(|coin| held.contains(*coin)))
            .map(|(id, _)| Owner::Pair(*id).label())
            .collect();
        let mut markets: Vec<String> = held.iter().map(|coin| self.display_name(coin)).collect();
        markets.sort();
        let text = format!(
            "FLATTEN ALL: {} still closing after {} s - {} still open: flatten what is left from the pair's card or FLATTEN ALL again",
            pairs.join(", "),
            FLATTEN_FOLLOW_MS / 1_000,
            markets.join(", ")
        );
        self.alert(AlertLevel::Critical, "", text);
    }

    fn sample_pair(&mut self, now: u64) {
        let Some(watch) = &self.pair_watch else {
            return;
        };
        let (a, b) = (watch.params.leg_a.clone(), watch.params.leg_b.clone());
        let (Some(mid_a), Some(mid_b)) = (self.mid_of(&a), self.mid_of(&b)) else {
            return;
        };
        let funding = |coin: &str| {
            self.ctxs
                .get(coin)
                .copied()
                .or_else(|| self.universe.get(coin).and_then(|m| m.ctx))
                .map(|c| c.funding)
        };
        let (fa, fb) = (funding(&a), funding(&b));
        let Some(watch) = self.pair_watch.as_mut() else {
            return;
        };
        let beta = watch.params.beta;
        let (ref_a, ref_b) = *watch.reference.get_or_insert((mid_a, mid_b));
        let spread_bps = if watch.same_asset {
            (mid_a / mid_b - 1.0) * 10_000.0
        } else {
            ((mid_a / ref_a - 1.0) - beta * (mid_b / ref_b - 1.0)) * 10_000.0
        };
        let z = {
            let values: Vec<f64> = watch
                .series
                .iter()
                .map(|p| p.spread_bps)
                .chain(std::iter::once(spread_bps))
                .collect();
            (values.len() >= 40).then(|| {
                let n = values.len() as f64;
                let mean = values.iter().sum::<f64>() / n;
                let std = (values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / n).sqrt();
                if std > 1e-9 {
                    (spread_bps - mean) / std
                } else {
                    0.0
                }
            })
        };
        // Long A / short B collects B's funding (when positive) and pays A's, and the reverse.
        let funding_apr = match (fa, fb) {
            (Some(fa), Some(fb)) => {
                let hourly = if watch.params.long_spread {
                    beta * fb - fa
                } else {
                    fa - beta * fb
                };
                Some(funding_apr_pct(hourly))
            }
            _ => None,
        };
        let point = PairPoint {
            t: now,
            mid_a,
            mid_b,
            spread_bps,
            z,
            funding_apr_pct: funding_apr,
        };
        if watch.series.len() >= PULSE_KEEP {
            watch.series.pop_front();
        }
        watch.series.push_back(point.clone());
        self.push(json!({ "t": "pair_pulse", "leg_a": a, "leg_b": b, "p": point }));
    }

    fn push_pair_pulse_init(&self) {
        match &self.pair_watch {
            Some(watch) => self.push(json!({
                "t": "pair_pulse_init",
                "leg_a": watch.params.leg_a,
                "leg_b": watch.params.leg_b,
                "long_spread": watch.params.long_spread,
                "beta": watch.params.beta,
                "same_asset": watch.same_asset,
                "points": watch.series.iter().collect::<Vec<_>>(),
            })),
            None => {
                self.push(json!({ "t": "pair_pulse_init", "leg_a": "", "leg_b": "", "points": [] }))
            }
        }
    }

    /// Brings the feeds and the page to `self.selected`, which was just set.
    fn apply_selection(&mut self, now: u64) {
        self.resync_subscriptions();
        if let Some(book) = self.books.get(&self.selected).cloned() {
            self.push_book(&book);
        }
        self.tape.follow(&self.selected);
        let tape = self.tape.init_message(now);
        self.push(tape);
        self.xray_push(now, true);
        self.top_push(now, true);
        // Live: the account's leverage on this market, as the exchange has it.
        self.read_leverage(&self.selected.clone());
        self.push_pulse_init();
        self.state_dirty = true;
    }

    fn on_api(&mut self, request: ApiRequest) -> Result<Value, String> {
        let now = now_ms();
        match request {
            // answered after a round trip, by `handle` (`core_bots.rs`)
            ApiRequest::BotInfo { .. } | ApiRequest::BotAction { .. } => {
                Err("a bot asks through its own door".into())
            }
            ApiRequest::BotResume { bot } => self.bot_resume(bot),
            // a name that is no market is an answer, not a failure of the core
            ApiRequest::BotListed { coin } => Ok(json!(self.universe.get(&coin).is_some())),
            ApiRequest::BotCoins { coins } => Ok(
                match crate::bots::exact_coins(coins, &self.universe) {
                    Ok(coins) => json!({ "coins": coins }),
                    Err(why) => json!({ "refused": why }),
                },
            ),
            ApiRequest::Select { coin } => {
                if self.universe.get(&coin).is_none() {
                    return Err(format!("unknown market {coin}"));
                }
                // a market picked by hand is never traded away for the start market's sake
                self.end_start_watch();
                self.selected = coin;
                self.apply_selection(now);
                Ok(json!({ "selected": self.selected }))
            }
            ApiRequest::ChaseStart(params) if params.split => self.router_start(&params, now),
            ApiRequest::ChaseStart(params) => {
                let spec = self
                    .market_spec(&params.coin)
                    .ok_or_else(|| format!("unknown market {}", params.coin))?;
                // Spot has no short and no reduce-only orders (the engine drops the flag: a sell
                // there is bounded by the tokens held). A BUY marked reduce-only would therefore
                // be a plain buy - one that skipped the gates of an entry below (fresh data, the
                // Tilt Guard). It is refused instead of being taken for a close.
                if spec.spot && params.reduce_only && params.is_buy {
                    return Err("a spot buy cannot be reduce-only: there is no short on spot to reduce - send it as a plain order".into());
                }
                if !params.reduce_only {
                    self.require_fresh(&params.coin, now)?;
                }
                let mid = self
                    .mid_of(&params.coin)
                    .ok_or("no price for this market yet - select it and retry")?;
                let total = match (params.size, params.usd) {
                    (Some(size), _) if size > 0.0 => {
                        px::round_sz(px::from_f64(size), spec.sz_decimals)
                    }
                    // A $10 order is not lost to rounding down to the lot.
                    (_, Some(usd)) if usd > 0.0 => {
                        hl_engines::size_for_usd(usd, mid, spec.sz_decimals)
                    }
                    _ => return Err("enter a size".into()),
                };
                if to_f64(total) * mid < hl_engines::MIN_ORDER_NOTIONAL {
                    return Err("order must be worth at least $10".into());
                }
                if self.reduce_only.contains(&params.coin) && !params.reduce_only {
                    return Err("HIP-3 Guard has this market in reduce-only mode".into());
                }
                let closes = if params.reduce_only {
                    false
                } else {
                    let size = to_f64(total);
                    let order = Written::market(params.is_buy, Some(mid));
                    let usd = self.market_usd(&params.coin, size, order);
                    self.tilt_gate(&params.coin, params.is_buy, Some(size), usd, now)?
                };
                let reduce_only = params.reduce_only || closes;
                let mut config = ChaseConfig::new(params.coin.clone(), params.is_buy, total);
                // Re-post only once the order stream confirmed what a gone order filled (the
                // paper exchange reports final statuses too, so paper runs the live path).
                config.await_order_final = true;
                // the exchange's book shows the desk's orders; the market data a paper desk
                // reads never does
                config.own_in_book = self.exec_mode == ExecMode::Live;
                config.zero_overfill = params.zero_overfill;
                config.price_limit = params.limit_px;
                config.offset_ticks = params.offset_ticks.clamp(-5, 20);
                config.max_chase_bps = params.max_chase_bps.clamp(0.0, 10_000.0);
                config.reduce_only = reduce_only;
                config.fee = if params.from_bot {
                    self.fee_stamp(&params.coin)
                } else {
                    self.free_stamp(&params.coin)
                };
                config.reprice_mode = self.reprice_mode();
                if let Some(on) = params.shield_enabled {
                    config.shield.enabled = on;
                }
                if let Some(toxicity) = params.toxicity.clone() {
                    config.toxicity = toxicity.checked()?;
                }
                if let Some(ms) = params.min_requote_ms {
                    config.min_requote_ms = ms.clamp(50, 10_000);
                }
                config.slice_sz = params
                    .slice_usd
                    .filter(|usd| *usd > 0.0)
                    .map(|usd| px::round_sz(px::from_f64(usd / mid), spec.sz_decimals))
                    .filter(|sz| *sz > Decimal::ZERO && *sz < total);
                // Stealth Randomization varies iceberg slices; without a slice there is nothing to vary.
                config.stealth = params.stealth && config.slice_sz.is_some();
                config.seed = now ^ (u64::from(self.next_engine_id) << 40) ^ 0xA5A5_5A5A_C3C3_3C3C;
                config.urgency = params.urgency.unwrap_or_default().plan();
                if params.join_best {
                    config.urgency = config.urgency.joining();
                }
                let stop = match params.exchange_stop.clone() {
                    Some(_) if params.reduce_only => return Err("an exchange stop protects a position being built; this order only reduces one".into()),
                    // the guard let it through to close: there is nothing to protect
                    Some(_) if closes => None,
                    Some(cfg) => {
                        cfg.validate(params.is_buy, mid)?;
                        self.ladder_fits(&params.coin, &cfg, params.is_buy, mid, None, total)?;
                        Some(cfg)
                    }
                    None => None,
                };
                let id = self.next_engine_id;
                self.next_engine_id += 1;
                if let Some(cfg) = stop {
                    self.brackets
                        .insert(id, Bracket::new(id, spec.clone(), params.is_buy, cfg));
                }
                let mut chase = MakerChase::new(id, config, spec, now);
                chase.set_queue_model(self.queue_model());
                if let Some(flow) = self.flows.get(&params.coin) {
                    chase = chase.with_flow(flow.clone());
                }
                let mut commands = Vec::new();
                if self.paused.contains(&params.coin) {
                    commands.extend(chase.set_paused(true, now));
                }
                if let Some(book) = self.books.get(&params.coin) {
                    commands.extend(chase.on_book(book, now));
                }
                self.chases.insert(id, chase);
                if params.from_bot {
                    self.bot_chases.insert(id);
                }
                // The randomized tests tell an exit on a spot market (which has no reduce-only
                // order) from an entry by how it was started.
                #[cfg(test)]
                fuzz_tests::observe_chase_start(id, reduce_only, params.from_bot);
                self.resync_subscriptions();
                self.run_cmds(Owner::Chase(id), commands);
                self.note_estimate(
                    estimate_desk::EstimateFor::Task(vec![id]),
                    &params.coin,
                    params.is_buy,
                    total,
                    hl_engines::estimate::WayKind::SmartMaker,
                    Some(params.urgency.unwrap_or_default()),
                    estimate_desk::TWAP_DEFAULT_S,
                    now,
                );
                Ok(json!({ "id": id }))
            }
            ApiRequest::ChaseCancel { id } if self.routers.contains_key(&id) => {
                let commands = self
                    .routers
                    .get_mut(&id)
                    .map(|r| r.cancel(now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Router(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::ChaseCancel { id } => {
                let commands = self.chases.get_mut(&id).ok_or("no such chase")?.cancel(now);
                self.run_cmds(Owner::Chase(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::ChaseTake { id } if self.routers.contains_key(&id) => Err(
                "a split order works on several venues: cancel it and send a taker order instead"
                    .into(),
            ),
            ApiRequest::ChaseTake { id } => {
                let (coin, reduce_only, over) = {
                    let chase = self.chases.get(&id).ok_or("no such Smart Maker order")?;
                    (
                        chase.config().coin.clone(),
                        chase.config().reduce_only,
                        chase.outcome().is_some(),
                    )
                };
                if over {
                    return Err("this order has already ended".into());
                }
                if self.paused.contains(&coin) {
                    return Err(format!("{coin} is paused: resume it first"));
                }
                // what it takes is a new marketable order: the same fresh data an entry needs
                if !reduce_only {
                    self.require_fresh(&coin, now)?;
                }
                let commands = self
                    .chases
                    .get_mut(&id)
                    .map(|chase| chase.take_now(now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Chase(id), commands);
                Ok(json!({ "id": id, "taking": true }))
            }
            ApiRequest::LadderPreview(params) => {
                let (config, spec, risk) = self.ladder_plan(&params)?;
                let book = self
                    .books
                    .get(&params.coin)
                    .ok_or("no order book for this market yet - select it first")?;
                let grid = hl_engines::ladder::build_grid(
                    &config,
                    book.best_bid().map(|l| l.px),
                    book.best_ask().map(|l| l.px),
                    spec.grid(),
                )?;
                if let Some(stop) = &params.exchange_stop {
                    stop_beyond_grid(&grid, params.is_buy, stop)?;
                }
                let total: f64 = grid.iter().map(|l| l.usd).sum();
                let fee_bps = (spec.maker_fee + config.fee.rate()) * 10_000.0;
                Ok(json!({
                    "levels": grid.iter().map(|l| json!({
                        "px": format!("{:.*}", px::px_decimals_at(l.px, spec.grid()) as usize, l.px),
                        "sz": px::wire(l.sz),
                        "usd": l.usd,
                        "dist_bps": l.dist_bps,
                    })).collect::<Vec<_>>(),
                    "total_usd": total,
                    "maker_fee_bps": fee_bps,
                    "fees_if_filled_usd": total * fee_bps / 10_000.0,
                    "reference": if params.is_buy { book.best_bid().map(|l| px::wire(l.px)) } else { book.best_ask().map(|l| px::wire(l.px)) },
                    "risk": risk,
                }))
            }
            ApiRequest::LadderStart(params) => {
                if self.reduce_only.contains(&params.coin) {
                    return Err("HIP-3 Guard has this market in reduce-only mode".into());
                }
                // A grid rests passively: nothing new rests on a market the guard has paused.
                if self.paused.contains(&params.coin) {
                    return Err(
                        "HIP-3 Guard has paused this market - start the ladder once it recovers"
                            .into(),
                    );
                }
                self.require_fresh(&params.coin, now)?;
                let (config, spec, _) = self.ladder_plan(&params)?;
                let usd = self.ladder_usd(&config, &spec)?;
                self.tilt_entry(&params.coin, Some(usd), now)?;
                let book = self
                    .books
                    .get(&params.coin)
                    .ok_or("no order book for this market yet - select it first")?;
                if let Some(cfg) = &params.exchange_stop {
                    let reference = if params.is_buy {
                        book.best_bid()
                    } else {
                        book.best_ask()
                    };
                    cfg.validate(
                        params.is_buy,
                        reference.map(|l| to_f64(l.px)).unwrap_or(0.0),
                    )?;
                    let grid = hl_engines::ladder::build_grid(
                        &config,
                        book.best_bid().map(|l| l.px),
                        book.best_ask().map(|l| l.px),
                        spec.grid(),
                    )?;
                    stop_beyond_grid(&grid, params.is_buy, cfg)?;
                    // the rungs are sized on what the whole grid would build
                    let (size, cost) = grid.iter().fold((Decimal::ZERO, 0.0), |(sz, usd), l| {
                        (sz + l.sz, usd + l.usd)
                    });
                    if size > Decimal::ZERO {
                        let entry = cost / to_f64(size);
                        self.ladder_fits(&params.coin, cfg, params.is_buy, entry, None, size)?;
                    }
                }
                let id = self.next_engine_id;
                let (ladder, commands) = Ladder::new(id, config, spec.clone(), book, now)?;
                self.next_engine_id += 1;
                if let Some(cfg) = params.exchange_stop.clone() {
                    self.brackets
                        .insert(id, Bracket::new(id, spec, params.is_buy, cfg));
                }
                self.ladders.insert(id, ladder);
                self.resync_subscriptions();
                self.run_cmds(Owner::Ladder(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::LadderPull { id } => self.ladder_pull(id, now),
            ApiRequest::LadderCancel { id } => self.ladder_cancel(id, now),
            ApiRequest::IcebergStart(params) => self.iceberg_start(&params, now),
            ApiRequest::IcebergCancel { id } => self.iceberg_cancel(id, now),
            ApiRequest::Reverse(params) => self.reverse_start(&params, now),
            ApiRequest::ChaseClose(params) => self.chase_close_start(&params),
            ApiRequest::OrderPlan(params) => {
                // the margin of the plan is counted at the account's leverage on that market
                if params.leverage.is_none() {
                    self.leverage_wanted(&params.coin, now);
                }
                self.order_plan(&params)
            }
            ApiRequest::PositionsBulk(params) => self.bulk_positions(&params),
            ApiRequest::Stress { shocks_pct } => self.stress_test(shocks_pct.as_deref()),
            ApiRequest::RecordInfo => {
                let mut status = json!(self.recorder.status());
                status["network"] = json!(self.network.to_string());
                Ok(status)
            }
            ApiRequest::RecordSize { bytes } => {
                self.cfg.recording.set(self.network, bytes);
                self.recorder.set_ring_bytes(bytes);
                self.state_dirty = true;
                let mut status = json!(self.recorder.status());
                status["network"] = json!(self.network.to_string());
                Ok(status)
            }
            ApiRequest::L2(op) => self.l2_request(op, now),
            ApiRequest::XrayView => Ok(self.xray_view(now)),
            ApiRequest::XrayConfig(config) => self.xray_configure(config),
            ApiRequest::XrayWatch(params) => self.xray_watch(params),
            ApiRequest::XrayDossier(params) => self.dossier_ask(&params),
            ApiRequest::FillsHistory { coin } => self.fill_history(&coin),
            ApiRequest::XrayAlertNext(params) => self.xray_alert_next(&params),
            ApiRequest::TopTradersView => Ok(self.top_view(now)),
            ApiRequest::TopTradersConfig(params) => self.top_configure(params),
            ApiRequest::ChaseExit(params) => self.chase_exit_start(&params),
            ApiRequest::MarketOrder(params) => self.market_order(&params, now),
            ApiRequest::LimitOrder(params) => self.limit_order(&params, now),
            ApiRequest::CancelLast { coin } => self.cancel_last(coin.as_deref(), now),
            ApiRequest::TiltView => Ok(self.tilt_view(now)),
            ApiRequest::TiltConfig(config) => self.tilt_configure(config),
            ApiRequest::RulesView => Ok(self.rules_view(now)),
            ApiRequest::RulesSave(rule) => self.rules_save(*rule),
            ApiRequest::RulesRemove { id } => self.rules_remove(&id),
            ApiRequest::RulesEnable { id, enabled } => self.rules_enable(&id, enabled),
            ApiRequest::RulesPause { paused } => self.rules_pause(paused),
            ApiRequest::CrashMode(mode) => self.crash_api(mode),
            ApiRequest::FlattenConfig(change) => self.flatten_api(change),
            ApiRequest::FlattenForce => self.flatten_force(now),
            ApiRequest::NewsAdd { params, test } => self.news_add(params, test),
            ApiRequest::McpMarket { coin, levels } => self.mcp_market(&coin, levels),
            ApiRequest::McpWhales {
                coin,
                limit,
                min_usd,
            } => self.mcp_whales(coin, limit, min_usd),
            ApiRequest::McpRisk => self.mcp_risk(),
            ApiRequest::McpProposal(op) => self.proposals_mcp(op, now),
            ApiRequest::ScriptProposal(op) => self.proposals_script(op, now),
            ApiRequest::Proposal(op) => self.proposals_desk_op(op, now),
            ApiRequest::Theme(op) => self.theme_op(op),
            ApiRequest::KeepAwake { on, display } => {
                self.cfg.keep_awake = crate::config::KeepAwakeSection { on, display };
                let view = self.keep_awake.set(on && !self.ui_muted, display);
                self.state_dirty = true;
                serde_json::to_value(view).map_err(|e| e.to_string())
            }
            ApiRequest::AlertAdd(params) => self.alert_add(&params, now),
            ApiRequest::AlertRemove { id } => self.alert_remove(id),
            ApiRequest::Basket(params) => self.basket(&params, now),
            ApiRequest::Listen { coins } => {
                let waiting = self.listen_for_order(coins.iter().map(String::as_str), now);
                Ok(json!({ "waiting": waiting }))
            }
            ApiRequest::PairQuote { leg_a, leg_b } => self.pair_quote(&leg_a, &leg_b),
            ApiRequest::PairStatsKeep { leg_a, leg_b, kept } => {
                self.keep_pair_stats(leg_a, leg_b, *kept);
                Ok(json!({}))
            }
            ApiRequest::LadderMove(params) => self.ladder_move(&params, now),
            ApiRequest::EntryStart(params) => self.entry_start(&params, now),
            ApiRequest::EntryPreview(params) => self.entry_preview(&params, now),
            ApiRequest::EntryCancel { id } => self.entry_cancel(id, now),
            ApiRequest::EntryMove { id, level } => self.entry_move(id, level, now),
            ApiRequest::RadarView(filter) => {
                self.radar_view = filter;
                self.push_radar(now);
                Ok(json!({ "ok": true }))
            }
            ApiRequest::PairWatch(params) => {
                match params {
                    Some(params) => {
                        for coin in [&params.leg_a, &params.leg_b] {
                            if self.universe.get(coin).is_none() {
                                return Err(format!("unknown market {coin}"));
                            }
                        }
                        if params.leg_a == params.leg_b {
                            return Err("the two legs must be different markets".into());
                        }
                        let unchanged = self.pair_watch.as_ref().is_some_and(|w| {
                            w.params.leg_a == params.leg_a
                                && w.params.leg_b == params.leg_b
                                && w.params.long_spread == params.long_spread
                                && (w.params.beta - params.beta).abs() < 1e-12
                        });
                        if !unchanged {
                            let same_asset = underlying_key(&self.universe, &params.leg_a)
                                == underlying_key(&self.universe, &params.leg_b);
                            self.pair_watch = Some(PairWatch {
                                params,
                                same_asset,
                                reference: None,
                                series: VecDeque::new(),
                            });
                            self.resync_subscriptions();
                        }
                    }
                    None => {
                        self.pair_watch = None;
                        self.resync_subscriptions();
                    }
                }
                self.push_pair_pulse_init();
                Ok(json!({ "ok": true }))
            }
            ApiRequest::Risk(params) => {
                if params.leverage.is_none() {
                    self.leverage_wanted(&params.coin, now);
                    if let Some(leg_b) = params.leg_b.clone().filter(|b| !b.is_empty()) {
                        self.leverage_wanted(&leg_b, now);
                    }
                }
                self.risk_size(&params)
            }
            ApiRequest::CancelAll => {
                // the epoch first: whatever was decided before this instant opens nothing
                let epoch = self.panic_begin("CANCEL ALL", true, now);
                self.proposals_clear("CANCEL ALL", now);
                self.pause_rules_for("CANCEL ALL");
                let mut summary = self.cancel_everything(now);
                summary["epoch"] = json!(epoch);
                Ok(summary)
            }
            ApiRequest::FlattenAll { sell_spot } => {
                // not said: the person's saved choice (Setup -> Risk & Execution)
                let sell_spot = sell_spot.unwrap_or(self.flat.unwind_spot);
                let epoch = self.panic_begin("FLATTEN ALL", true, now);
                self.proposals_clear("FLATTEN ALL", now);
                self.pause_rules_for("FLATTEN ALL");
                let mut summary = self.cancel_everything(now);
                summary["epoch"] = json!(epoch);
                self.end_protection("FLATTEN ALL", now);
                // The run exists from here on: every close sent from now - the pairs' own below,
                // the rounds later - is an emergency close and carries no builder code.
                let sweeps = FLATTEN_SWEEPS_MS.iter().map(|delay| now + delay).collect();
                self.flat.residual.clear();
                self.flat.residual_ms = None;
                self.flat.unread_dexs.clear();
                self.flat.unread_ms = None;
                self.flatten = Some(Flatten {
                    started_ms: now,
                    sweeps,
                    held: HashSet::new(),
                    looked_ms: now,
                    closing: HashMap::new(),
                    unanswered: HashMap::new(),
                    sends: 0,
                    refunded: 0,
                    refused_429: 0,
                    caps_bps: self.flat.caps_bps(),
                    anchors: HashMap::new(),
                    step: 0,
                    reason: "FLATTEN ALL",
                    first_done: false,
                    flat_ms: None,
                    dust: HashSet::new(),
                    unread_asked_ms: 0,
                    stale_from_ms: now,
                    found: Vec::new(),
                });
                // Spot outside any pair that happens to hedge a perp short (an investment beside
                // a scalped short, a carry built by hand, one from before a restart). It is not a
                // leg of a pair opened here, so it is NEVER sold: the short is closed and the
                // person is told this spot is left without a hedge. Measured now, before anything
                // closes.
                let unhedged = self.carry_spot_outside_pairs();
                // Pairs close themselves as takers: they own the bookkeeping of both legs. A carry
                // keeps its spot when asked to and closes only the perp short. A failed pair that
                // still holds a leg closes it too (the sweep below would buy back a failed carry's
                // short and leave its spot).
                let ids: Vec<u32> = self
                    .pairs
                    .iter()
                    .filter(|(_, p)| {
                        !p.is_terminal() || (p.state() == PairState::Failed && p.holds_position())
                    })
                    .map(|(id, _)| *id)
                    .collect();
                let mut spot_kept = 0;
                for id in &ids {
                    let keep = !sell_spot
                        && self
                            .pairs
                            .get(id)
                            .is_some_and(|p| p.config().kind == PairKind::Carry);
                    spot_kept += usize::from(keep);
                    let commands = self
                        .pairs
                        .get_mut(id)
                        .map(|p| {
                            if keep {
                                p.close_perp_only("flatten all", now)
                            } else {
                                p.close("flatten all", Some(CloseMode::Taker), now)
                            }
                        })
                        .unwrap_or_default();
                    self.run_cmds(Owner::Pair(*id), commands);
                }
                summary["spot_kept"] = json!(spot_kept);
                // Tokens are no position: what no closing carry sells stays in the wallet (a kept
                // carry spot, spot held outside a pair, tokens bought by hand), and the user is
                // told instead of believing the account flat. The only spot sold is the leg of a
                // Cash & Carry pair opened here, by that pair's own close above.
                let selling: HashSet<String> = ids
                    .iter()
                    .filter_map(|id| self.pairs.get(id))
                    .filter(|p| sell_spot && p.config().kind == PairKind::Carry)
                    .map(|p| p.config().leg_a.clone())
                    .collect();
                summary["spot_unwinding"] = json!(selling.len());
                // the hedge this press takes off while its spot stays: said in so many words
                let unhedged_text: Vec<String> = unhedged
                    .iter()
                    .map(|(coin, sz)| format!("{} {}", self.display_name(coin), px::wire(*sz)))
                    .collect();
                summary["spot_unhedged"] = json!(unhedged.len());
                let left = self.spot_left(&selling);
                // said once: the unhedged spot has its own sentence below
                let beside: HashSet<String> = selling
                    .iter()
                    .cloned()
                    .chain(unhedged.iter().map(|(coin, _)| coin.clone()))
                    .collect();
                let left_text: Vec<String> = self
                    .spot_left(&beside)
                    .iter()
                    .map(|t| {
                        format!(
                            "{} {} (${:.2})",
                            t["token"].as_str().unwrap_or("?"),
                            t["total"],
                            t["value_usd"].as_f64().unwrap_or(0.0)
                        )
                    })
                    .collect();
                summary["spot_left"] = json!(left);
                // Everything else is closed by reduce-only IOC orders once the cancels and the
                // pair closes have landed (and once more for stragglers).
                if self.exec_mode == ExecMode::Live {
                    self.refresh_account();
                }
                let mut tail = String::new();
                if !selling.is_empty() {
                    tail.push_str("; the spot legs of the Cash & Carry pairs are sold with them");
                }
                if !left_text.is_empty() {
                    tail.push_str(&format!(
                        "; spot tokens are not positions and stay in the wallet: {}",
                        left_text.join(", ")
                    ));
                }
                if spot_kept > 0 {
                    tail.push_str(&format!(
                        ". ACTIVE SPOT / CARRY: the perp hedge is closed and its spot is kept ({spot_kept} carry pair{}) - the account is now long that spot without a hedge; \"Unwind spot carry legs\" sells it with the perps",
                        if spot_kept == 1 { "" } else { "s" }
                    ));
                }
                if !unhedged_text.is_empty() {
                    let one = unhedged_text.len() == 1;
                    tail.push_str(&format!(
                        ". Spot not in a KERF pair is never sold: {} {}; closing {} perp short{} leaves {} unhedged",
                        unhedged_text.join(", "),
                        if one { "stays" } else { "stay" },
                        if one { "its" } else { "their" },
                        if one { "" } else { "s" },
                        if one { "it" } else { "them" },
                    ));
                }
                self.alert(AlertLevel::Critical, "", format!("FLATTEN ALL: orders canceled, closing every position with reduce-only orders{tail}"));
                summary["pairs_closing"] = json!(ids.len());
                // (v1.2.2) `engines` and `orders` count what was cancelled: they say nothing of
                // the positions. What the desk knows of those is said beside them.
                self.flatten_press_note(&mut summary);
                Ok(summary)
            }
            ApiRequest::FlattenProgress => Ok(self.flatten_progress(now)),
            ApiRequest::PairStart(params) => {
                let spec_a = self
                    .market_spec(&params.leg_a)
                    .ok_or_else(|| format!("unknown market {}", params.leg_a))?;
                let spec_b = self
                    .market_spec(&params.leg_b)
                    .ok_or_else(|| format!("unknown market {}", params.leg_b))?;
                // A carry always buys the spot and shorts the same base quantity of the perp.
                let carry = params.kind == PairKind::Carry;
                if carry {
                    self.carry_legs_check(&params.leg_a, &params.leg_b)?;
                } else if spec_a.spot || spec_b.spot {
                    return Err("a spread pairs two perps: for a spot leg against its perp, start a Cash & Carry".into());
                }
                self.pair_beside_unread_bot([&params.leg_a, &params.leg_b])?;
                let (long_spread, beta) = params.works_with();
                let mid_a = self.mid_of(&params.leg_a).ok_or("no price for leg A yet")?;
                let mid_b = self.mid_of(&params.leg_b).ok_or("no price for leg B yet")?;
                // Leg A is long in a long spread (and the spot of a carry, which nets with nothing);
                // leg B is the other way round.
                for (coin, leg_long, mid, spot) in [
                    (&params.leg_a, long_spread, mid_a, spec_a.spot),
                    (&params.leg_b, !long_spread, mid_b, spec_b.spot),
                ] {
                    if !spot {
                        self.pair_leg_nets(coin, leg_long, mid)?;
                    }
                }
                for coin in [&params.leg_a, &params.leg_b] {
                    if self.reduce_only.contains(coin) {
                        return Err(format!("HIP-3 Guard has {coin} in reduce-only mode"));
                    }
                    self.require_fresh(coin, now)?;
                }
                // both legs are new exposure, whichever way each one faces, and each leg on a market where nothing
                // is held is a trade of the day
                let usd = self.pair_usd(&params);
                self.tilt_entries(
                    &[params.leg_a.as_str(), params.leg_b.as_str()],
                    Some(usd),
                    now,
                )?;
                if let Some(guard) = &params.funding_guard {
                    if !guard.min_net_apr_pct.is_finite()
                        || !(60_000..=86_400_000).contains(&guard.sustain_ms)
                    {
                        return Err("Funding Guard: a threshold in % APR and a sustain time between 1 and 1,440 minutes".into());
                    }
                }
                if carry {
                    // the margin of the perp leg is counted at the account's leverage by Hyperliquid;
                    // START is a person asking now, so the reads that backed off start over
                    self.leverage_retry.remove(&params.leg_b);
                    self.carry_leverage_wanted(&params.leg_b, now_ms());
                    let plan = self.carry_plan(&params.leg_a, &params.leg_b, params.usd_per_leg)?;
                    if let Some(reason) = plan.reason {
                        return Err(reason);
                    }
                }
                let config = PairConfig {
                    leg_a: params.leg_a.clone(),
                    leg_b: params.leg_b.clone(),
                    long_spread,
                    usd_per_leg: params.usd_per_leg,
                    beta,
                    tp_pct: params.tp_pct.filter(|v| *v > 0.0),
                    sl_pct: params.sl_pct.filter(|v| *v > 0.0),
                    trigger_confirm_ms: 750,
                    hedge_slippage_bps: params.hedge_slippage_bps.clamp(0.0, 500.0),
                    offset_ticks: params.offset_ticks.clamp(-5, 20),
                    max_chase_bps: params.max_chase_bps.clamp(0.0, 10_000.0),
                    slice_usd: params.slice_usd,
                    fee_a: self.free_stamp(&params.leg_a),
                    fee_b: self.free_stamp(&params.leg_b),
                    reprice_mode: self.reprice_mode(),
                    close_mode: params.close_mode.unwrap_or(CloseMode::Taker),
                    maker_close_timeout_ms: 20_000,
                    shield_enabled: params.shield_enabled.unwrap_or(true),
                    funding_guard: params.funding_guard,
                    kind: params.kind,
                    entry: params.entry,
                };
                let id = self.next_engine_id;
                self.next_engine_id += 1;
                // live and paper alike: both report final order statuses
                let mut pair = PairsEngine::new(id, config, spec_a, spec_b, mid_a, mid_b, now)?
                    .with_await_order_final(true)
                    .with_own_in_book(self.exec_mode == ExecMode::Live);
                let mut commands = Vec::new();
                // The guard (or the stale-data guard) may hold either leg already: start paused.
                if self.market_held(&params.leg_a) || self.market_held(&params.leg_b) {
                    commands.extend(pair.set_paused(true, now));
                }
                for coin in [&params.leg_b, &params.leg_a] {
                    if let Some(book) = self.books.get(coin) {
                        commands.extend(pair.on_book(book, now));
                    }
                }
                self.pairs.insert(id, pair);
                self.resync_subscriptions();
                self.run_cmds(Owner::Pair(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::CarryPreview { spot, perp, usd } => {
                // the preview shows the carry's average funding: not waited for behind the round
                self.funding_history_wanted(&perp);
                // ...and the margin of its perp leg at the account's leverage, as Hyperliquid has it
                self.carry_leverage_wanted(&perp, now_ms());
                self.carry_preview(&spot, &perp, usd)
            }
            ApiRequest::PairClose { id, mode } => {
                let commands = self.pairs.get_mut(&id).ok_or("no such pair")?.close(
                    "closed by user",
                    mode,
                    now,
                );
                self.run_cmds(Owner::Pair(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::Impact { coin, is_buy, usd } => {
                if self.universe.markets.is_empty() {
                    return Err(IMPACT_NO_MARKETS_YET.into());
                }
                let market = self
                    .universe
                    .get(&coin)
                    .ok_or_else(|| format!("unknown market {coin}"))?;
                let book = self.books.get(&coin).ok_or(IMPACT_NO_BOOK_YET)?;
                let mid = book.mid().ok_or("one-sided book")?;
                if usd.is_nan() || usd <= 0.0 {
                    return Err("enter a size".into());
                }
                let impact = book_impact(
                    book,
                    is_buy,
                    px::from_f64(usd / mid),
                    market.sz_decimals,
                    market.fees.taker,
                    market.fees.maker,
                    self.free_stamp(&coin),
                )
                .ok_or("order is below one lot")?;
                let mut answer = serde_json::to_value(impact).map_err(|e| e.to_string())?;
                // what the ticket's estimate is made from, with the book walk above
                answer["flow"] = json!(self.flow_reading(&coin, is_buy, now));
                answer["model"] = json!(self.queue_model());
                Ok(answer)
            }
            ApiRequest::EstimateCost {
                coin,
                is_buy,
                usd,
                method,
                limit_px,
                urgency,
                twap_s,
            } => self.estimate_cost(&coin, is_buy, usd, method, limit_px, urgency, twap_s, now),
            ApiRequest::TicketOpened { coin } => {
                if self.universe.get(&coin).is_none() {
                    return Err(format!("unknown market {coin}"));
                }
                self.ticket_opened(&coin)
            }
            ApiRequest::GuardOracleStop { coin, stop_px } => {
                if self.universe.get(&coin).is_none() {
                    return Err(format!("unknown market {coin}"));
                }
                match stop_px {
                    Some(stop_px) => {
                        let position = self.held_now(&coin);
                        if position.is_zero() {
                            return Err(self.no_position(&coin));
                        }
                        // The stop is judged against the oracle: one on the wrong side would fire on
                        // the next context and close the position. A live context goes to the guard
                        // (which checks the side itself); an older one, the market list's, only
                        // checks the side - fed to the guard, an old dislocation could trip it.
                        let live = self.ctxs.get(&coin).copied().filter(|c| {
                            c.oracle_px > 0.0
                                && self
                                    .ctx_rx
                                    .get(&coin)
                                    .is_some_and(|at| now.saturating_sub(*at) <= FRESH_CTX_MS)
                        });
                        let oracle = live
                            .map(|c| c.oracle_px)
                            .or_else(|| {
                                self.universe
                                    .get(&coin)
                                    .and_then(|m| m.ctx)
                                    .map(|c| c.oracle_px)
                            })
                            .filter(|px| *px > 0.0)
                            .ok_or("no oracle price for this market yet - select it and retry")?;
                        // Watched from now on, like the guard's own `set_manual_stop`, even if refused.
                        self.guard.watch(&coin);
                        if let Some(ctx) = live {
                            let commands =
                                self.guard.on_ctx(&coin, ctx.mark_px, ctx.oracle_px, now);
                            self.run_guard(commands);
                        }
                        let armed = if position > Decimal::ZERO && stop_px >= oracle {
                            Err(format!(
                                "a stop for a long must be below the oracle price ({oracle})"
                            ))
                        } else if position < Decimal::ZERO && stop_px <= oracle {
                            Err(format!(
                                "a stop for a short must be above the oracle price ({oracle})"
                            ))
                        } else {
                            self.guard.set_manual_stop(&coin, stop_px, position, now)
                        };
                        self.resync_subscriptions();
                        armed?;
                    }
                    None => self.guard.clear_manual_stop(&coin, now),
                }
                Ok(json!({ "ok": true }))
            }
            ApiRequest::GuardConfig(config) => self.set_guard_settings(config),
            ApiRequest::GuardEdit(sent) => self.edit_guard_settings(sent),
            ApiRequest::GuardWatch { coin, on } => {
                if on {
                    if self.universe.get(&coin).is_none() {
                        return Err(format!("unknown market {coin}"));
                    }
                    self.guard.watch(&coin);
                    if let Some(ctx) = self.ctxs.get(&coin).copied() {
                        let commands = self.guard.on_ctx(&coin, ctx.mark_px, ctx.oracle_px, now);
                        self.run_guard(commands);
                    }
                } else {
                    let commands = self.guard.unwatch(&coin);
                    self.run_guard(commands);
                    // The guard lets go; the stale-data guard may still hold the market.
                    if self.paused.remove(&coin) {
                        self.apply_pause(&coin);
                    }
                }
                self.sync_guard_positions();
                self.resync_subscriptions();
                Ok(json!({ "watched": self.guard.watched() }))
            }
            ApiRequest::GuardDrill { coin } => {
                let commands = self.guard.drill(&coin, now);
                self.run_guard(commands);
                Ok(json!({ "ok": true }))
            }
            ApiRequest::CancelOrder { coin, oid } => self.cancel_order(&coin, oid, now),
            ApiRequest::Flatten { coin } => {
                let position = self.held_now(&coin);
                if position.is_zero() {
                    return Err(self.no_position(&coin));
                }
                self.send_ioc(
                    Owner::Manual,
                    &coin,
                    position < Decimal::ZERO,
                    position.abs(),
                    true,
                )?;
                Ok(json!({ "ok": true }))
            }
            ApiRequest::ClosePosition {
                coin,
                fraction,
                maker,
            } => {
                let position = self.held_now(&coin);
                if position.is_zero() {
                    return Err(self.no_position(&coin));
                }
                let sz_decimals = self
                    .universe
                    .get(&coin)
                    .map(|m| m.sz_decimals)
                    .ok_or("unknown market")?;
                let size = close_size(position.abs(), fraction, sz_decimals)?;
                let is_buy = position < Decimal::ZERO;
                // Valued where the order will be priced at worst: a taker's limit sits below the
                // mid for a sell, a maker's buy rests on the bid.
                let mid = self.mid_of(&coin).ok_or("no price for this market yet")?;
                let priced = if maker {
                    self.books
                        .get(&coin)
                        .and_then(|b| if is_buy { b.best_bid() } else { b.best_ask() })
                        .map(|l| to_f64(l.px))
                } else {
                    self.ioc_limit(&coin, is_buy).ok().map(to_f64)
                };
                let px = priced.map_or(mid, |px| px.min(mid));
                partial_close_allowed(fraction, size, position.abs(), px)?;
                // a maker close rests like any order, and nothing under $10 may rest
                let notional = to_f64(size) * px;
                if maker && notional < hl_engines::MIN_ORDER_NOTIONAL {
                    return Err(format!("this close is ${notional:.2}: a maker order under $10 cannot rest on Hyperliquid - close 100% at market (allowed below $10)"));
                }
                if maker {
                    let params = ChaseParams {
                        coin,
                        is_buy,
                        usd: None,
                        size: Some(to_f64(size)),
                        offset_ticks: 0,
                        max_chase_bps: default_max_chase(),
                        slice_usd: None,
                        reduce_only: true,
                        min_requote_ms: None,
                        shield_enabled: None,
                        exchange_stop: None,
                        stealth: false,
                        split: false,
                        zero_overfill: false,
                        toxicity: None,
                        urgency: None,
                        join_best: false,
                        from_bot: false,
                        limit_px: None,
                    };
                    return self.on_api(ApiRequest::ChaseStart(params));
                }
                // the whole position at market: a passive close still working on it (a CHASE
                // EXIT, a Chase + IOC cut short by a stall) would only fight this order
                if fraction >= 1.0 {
                    self.stop_passive_exits(&coin, now);
                }
                self.send_ioc(Owner::Manual, &coin, is_buy, size, true)?;
                Ok(json!({ "size": px::wire(size) }))
            }
            ApiRequest::ExecLog { limit } => Ok(self.exec_log_view(limit)),
            ApiRequest::PositionStop { coin, cfg } => {
                self.first_stop_can_be_set(&coin, now)?;
                let position = self.held_now(&coin);
                if position.is_zero() {
                    return Err(self.no_position(&coin));
                }
                let is_long = position > Decimal::ZERO;
                let mid = self.mid_of(&coin).ok_or("no price for this market yet")?;
                let entry = self.entry_of(&coin).unwrap_or(mid);
                // Set SL again on a protected position moves the stop(s) already there, a task's
                // included (each keeps the size it protects). Not a stop the person has just removed, whose
                // cancel the exchange has not confirmed yet: moving a stop arms it, and the removed stop came
                // back beside the one that was set.
                let mut existing: Vec<u32> = self
                    .brackets
                    .iter()
                    .filter(|(_, b)| b.coin() == coin && b.is_active() && b.is_long() == is_long)
                    .filter(|(_, b)| !b.is_removed())
                    .map(|(id, _)| *id)
                    .collect();
                existing.sort_unstable();
                self.stop_is_named(&existing, &cfg, is_long, entry)?;
                // each stop against its own levels and the size it protects (see check_stop_levels)
                let targets: Vec<(Option<u32>, Decimal)> = if existing.is_empty() {
                    vec![(None, position.abs())]
                } else {
                    existing
                        .iter()
                        .map(|id| {
                            (
                                Some(*id),
                                self.brackets
                                    .get(id)
                                    .map_or(Decimal::ZERO, |b| b.position()),
                            )
                        })
                        .collect()
                };
                for (id, size) in targets {
                    self.check_stop_levels(&coin, id, &cfg, is_long, entry, mid, size)?;
                }
                if let Some(&first) = existing.first() {
                    let level = cfg.stop_for(is_long, entry);
                    if let Some(level) = level {
                        self.hand_over_from_protector(&coin, is_long, level, now);
                    }
                    for id in &existing {
                        let commands = self
                            .brackets
                            .get_mut(id)
                            .map(|b| b.set_config(cfg.clone(), now))
                            .unwrap_or_default();
                        self.run_cmds(Owner::Bracket(*id), commands);
                    }
                    let shown = level
                        .map(|l| format!("{}", (l * 1e8).round() / 1e8))
                        .unwrap_or_else(|| "the new level".into());
                    self.log_exec(
                        "manual",
                        "stop",
                        &coin,
                        format!("exchange stop moved by user -> {shown}"),
                        "sent".into(),
                        true,
                        Timing::default(),
                    );
                    return Ok(json!({ "id": first, "moved": true }));
                }
                let spec = self
                    .market_spec(&coin)
                    .ok_or_else(|| format!("unknown market {coin}"))?;
                let id = self.next_engine_id;
                self.next_engine_id += 1;
                let (mut bracket, commands) =
                    Bracket::for_position(id, spec, is_long, cfg, position.abs(), entry, now);
                bracket.set_by_read(self.state_stamp(&coin));
                self.brackets.insert(id, bracket);
                self.run_cmds(Owner::Bracket(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::Dismiss { id } => {
                // a task that just finished is written to the journal before it leaves the list
                self.journal_finished_tasks(now);
                if self.chases.get(&id).is_some_and(|c| c.is_terminal()) {
                    if let Some(chase) = self.chases.remove(&id) {
                        self.archive_chase(&chase);
                    }
                } else if self.pairs.get(&id).is_some_and(|p| p.is_terminal()) {
                    if !self.pair_settled(id) {
                        return Err(format!("pair #{id} just closed: a late fill could still reopen it - dismiss it in a few seconds"));
                    }
                    if let Some(pair) = self.pairs.remove(&id) {
                        self.archive_pair(&pair);
                    }
                } else if self.ladders.get(&id).is_some_and(|l| l.is_terminal()) {
                    self.ladders.remove(&id);
                } else if self.drop_task(Owner::Router(id)) || self.drop_task(Owner::Twap(id)) {
                    // gone from the list; its savings stay in the session totals
                } else if self.dismiss_entry(id) {
                    // gone from the list; what it filled is in the journal
                } else {
                    return Err("only finished engines can be dismissed".into());
                }
                Ok(json!({ "ok": true }))
            }
            ApiRequest::Resync => {
                self.push_hello();
                // a page that starts here is themed from its first frame
                self.push_theme();
                self.push_extensions();
                self.push_markets();
                if let Some(book) = self.books.get(&self.selected).cloned() {
                    self.push_book(&book);
                }
                self.push_mids();
                self.push_pulse_init();
                self.push_pair_pulse_init();
                let tape = self.tape.init_message(now);
                self.push(tape);
                self.top_push(now, true);
                self.push_radar(now);
                let rules = self.rules_view(now);
                self.push(rules);
                self.ext_bots_push(true);
                self.state_dirty = true;
                Ok(json!({ "ok": true }))
            }
            ApiRequest::DeskSummary => Ok(self.desk_summary()),
            ApiRequest::MarketResult { coin, since_ms } => Ok(self.market_result(&coin, since_ms)),
            ApiRequest::StrategyEntry { order, stop } => self.strategy_entry(&order, stop, now),
            ApiRequest::StrategyStop { id } => Ok(self.strategy_stop_view(id, now)),
            ApiRequest::FeeTier => Ok(self.fee_tier_view(now_ms())),
            ApiRequest::TcaMarkets { coins } => Ok(self.tca_markets(&coins)),
            // answered where it is received (it waits for the exchange): never reaches here
            ApiRequest::ReferralApply { .. } => Err("the referral code is applied from the desk's page".into()),
            ApiRequest::CopyLead { on } => Ok(self.set_copy_lead(on)),
            ApiRequest::CopyOrder(params) => self.copy_order(&params, now, false),
            ApiRequest::CopyFollow(params) => self.copy_follow(&params, now, false),
            // unwrapped where it is received; one nested in another request runs as it is
            ApiRequest::Stamped { inner, .. } => self.on_api(*inner),
            ApiRequest::CopyPreview(params) => self.copy_preview(&params, now),
            ApiRequest::CopyFollowPreview(params) => self.copy_follow_preview(&params, now),
            ApiRequest::CopyLastFill => self.last_burst(),
            // answered where it is received (the first one reads the journal): a nested call
            ApiRequest::DayPnl => Ok(self.day_pnl_view(now)),
            ApiRequest::DayPnlBackfilled { rows } => Ok(self.day_pnl_backfilled(rows)),
            ApiRequest::Priority => Ok(self.priority_view(now)),
            ApiRequest::QueueFit => Ok(self.queue_fit_view()),
            ApiRequest::PriorityAllow => Ok(self.allow_non_trading(now)),
            ApiRequest::NonTradingCheck { kind } => match self.non_trading_hold(&kind, now) {
                Some(hold) => Err(hold),
                None => Ok(json!({ "ok": true })),
            },
            ApiRequest::CostToday { start_h } => Ok(self.cost_today_view(start_h, now)),
            ApiRequest::CostTodayBackfilled { rows, start_h } => {
                Ok(self.cost_today_backfilled(rows, start_h))
            }
            ApiRequest::GroupNote { text, critical } => Ok(self.group_note(text, critical)),
            ApiRequest::MuteUi(muted) => {
                self.ui_muted = muted;
                // a switch tells this core so before the new one opens the standing file
                if muted {
                    self.copied_flush();
                }
                // Keep Awake belongs to the desk on screen
                let (on, display) = (self.cfg.keep_awake.on, self.cfg.keep_awake.display);
                self.keep_awake.set(on && !muted, display);
                // a desk coming to the front reads the theme file again and says what it shows
                if !muted {
                    self.theme.wake();
                }
                // The desk on screen records the network's market data, one desk at a time:
                // one that goes off screen (a switch, or another account's desk in front) hands
                // the folder over before the next one starts writing it.
                let now = now_ms();
                if muted {
                    drop(std::mem::replace(
                        &mut self.recorder,
                        crate::recorder::Recorder::off(),
                    ));
                } else if let Some(dir) = self.recording_dir.clone() {
                    if !self.recorder.is_on() {
                        self.recorder = crate::recorder::Recorder::start_with(
                            dir,
                            crate::recorder::Limits::for_ring(
                                self.cfg.recording.ring_bytes(self.network),
                            ),
                            now,
                        );
                        self.recorder.connection(self.ws_connected, now);
                        self.recorder.follow(&self.fine_subs, now);
                    }
                }
                Ok(json!({ "muted": muted }))
            }
            ApiRequest::ActiveCount => {
                let mut blockers = switch_blockers(
                    self.chases.values().filter(|c| !c.is_terminal()).count()
                        + self.routers.values().filter(|r| !r.is_terminal()).count(),
                    self.pairs.values().filter(|p| !p.is_terminal()).count(),
                    self.ladders.values().filter(|l| !l.is_terminal()).count(),
                    self.guard.watched().len(),
                    // a stop adopted from an earlier session rests on as before, and the next
                    // session on this account adopts it again: no reason to hold a switch up
                    self.brackets
                        .values()
                        .filter(|b| b.is_active() && !b.adopted())
                        .count(),
                );
                match self.twaps.values().filter(|t| !t.is_terminal()).count() {
                    0 => {}
                    1 => blockers.push("1 Passive TWAP".into()),
                    n => blockers.push(format!("{n} Passive TWAPs")),
                }
                // A switch stops this desk: a waiting entry would no longer be watched.
                match self.entries_open() {
                    0 => {}
                    1 => blockers.push("1 conditional entry".into()),
                    n => blockers.push(format!("{n} conditional entries")),
                }
                match self.protectors.values().filter(|p| p.is_watching()).count() {
                    0 => {}
                    1 => blockers.push("1 position with Auto-BE / trailing protection".into()),
                    n => blockers.push(format!("{n} positions with Auto-BE / trailing protection")),
                }
                match self.limit_moves.len() {
                    0 => {}
                    1 => blockers
                        .push("1 order being moved from the chart (done within seconds)".into()),
                    n => blockers.push(format!(
                        "{n} orders being moved from the chart (done within seconds)"
                    )),
                }
                // A LIVE token works only while the desk is LIVE: once it leaves, neither the bot
                // nor its Stop could take off what it has on the exchange
                if self.exec_mode == ExecMode::Live {
                    for (n, one, many) in self.bot_switch_blockers() {
                        match n {
                            0 => {}
                            1 => blockers.push(one.into()),
                            n => blockers.push(format!("{n} {many}")),
                        }
                    }
                }
                blockers.extend(self.copy_switch_blocker());
                blockers.extend(self.panic_blockers());
                // A restart drops the actions the rate guard still holds (a click, a protective
                // close): they go out within seconds.
                match self.deferred.len() {
                    0 => {}
                    1 => blockers
                        .push("1 order action held by the rate guard (sent within seconds)".into()),
                    n => blockers.push(format!(
                        "{n} order actions held by the rate guard (sent within seconds)"
                    )),
                }
                Ok(json!({
                    "active": self.active_engine_count(),
                    // bots whose orders are still being taken off for the quit
                    "bots_leaving": self.bots_leaving(),
                    "dms_armed": self.dms.armed_until.is_some() && !self.dms.simulated,
                    "blockers": blockers,
                }))
            }
            ApiRequest::DmsEnable { on } => {
                if on != self.dms.enabled {
                    self.dms.enabled = on;
                    let text = if on {
                        "dead man's switch on: scheduleCancel is armed while an engine works and renewed every 10 s; if it fires, Hyperliquid cancels every open order of the account, exchange stops included"
                    } else {
                        "dead man's switch off"
                    };
                    self.log_exec(
                        "manual",
                        "dms",
                        "",
                        text.into(),
                        "ok".into(),
                        true,
                        Timing::default(),
                    );
                    self.state_dirty = true;
                }
                Ok(json!({ "enabled": self.dms.enabled, "unavailable": self.dms.unavailable }))
            }
            ApiRequest::OneClickArm { on } => {
                self.one_click = on;
                self.log_exec(
                    "manual",
                    "dom",
                    "",
                    format!("1-click trading {}", if on { "UNLOCKED" } else { "locked" }),
                    "ok".into(),
                    true,
                    Timing::default(),
                );
                Ok(json!({ "one_click": on }))
            }
            ApiRequest::OneClickOrder {
                coin,
                is_buy,
                px,
                usd,
                reduce_only: only_closes,
            } => {
                let most = only_closes
                    .then(|| self.to_reduce(&coin, is_buy))
                    .transpose()?;
                // an order that only takes exposure off is not held back by a guard
                if !only_closes && self.reduce_only.contains(&coin) {
                    return Err("HIP-3 Guard has this market in reduce-only mode".into());
                }
                // Never a 1-click order on a frozen price.
                self.require_fresh(&coin, now)?;
                let size = (px > 0.0).then(|| usd / px);
                let worth = size.and_then(|size| self.market_usd(&coin, size, Written::limit(is_buy, px)));
                let closes = only_closes || self.tilt_gate(&coin, is_buy, size, worth, now)?;
                let spec = self
                    .market_spec(&coin)
                    .ok_or_else(|| format!("unknown market {coin}"))?;
                let req_id = self.next_manual_req();
                let book = self
                    .books
                    .get(&coin)
                    .ok_or("no order book for this market yet")?;
                let cloid = make_cloid(0, ONE_CLICK_LEG, req_id);
                let mut command = hl_engines::dom::one_click_order(
                    self.one_click,
                    &spec,
                    book,
                    is_buy,
                    px,
                    usd,
                    req_id,
                    cloid,
                )?;
                if let ExecCmd::Place {
                    reduce_only, sz, ..
                } = &mut command
                {
                    *reduce_only |= closes;
                    *sz = most.map_or(*sz, |most| most.min(*sz));
                }
                self.exec(Owner::Manual, command);
                Ok(json!({ "ok": true, "reduce_only": closes }))
            }
            ApiRequest::OneClickCancelLevel { coin, px } => {
                let level: Vec<u64> = self
                    .orders_view()
                    .into_iter()
                    .filter(|o| {
                        o.coin == coin
                            && o.trigger_px.is_none()
                            && o.px
                                .parse::<f64>()
                                .is_ok_and(|p| (p - px).abs() <= px.abs() * 1e-9)
                    })
                    .map(|o| o.oid)
                    .collect();
                if level.is_empty() {
                    return Err("no order of yours at this price".into());
                }
                // an engine's order at this price ends its task: the answer names it, so the page can say so
                let mut stopped = Vec::new();
                for oid in &level {
                    let done = self.cancel_order(&coin, *oid, now)?;
                    if let Some(routed) = done["routed"].as_str() {
                        stopped.push(routed.to_string());
                    }
                }
                let mut done = json!({ "canceled": level.len() });
                if !stopped.is_empty() {
                    done["stopped"] = json!(stopped);
                }
                Ok(done)
            }
            ApiRequest::SetAccounts(accounts) => {
                self.accounts = accounts;
                self.push_hello();
                Ok(json!({ "ok": true }))
            }
            ApiRequest::JournalInfo => self.journal_info(),
            ApiRequest::MoveOrder {
                coin,
                kind,
                px,
                oid,
            } => self.move_order(&coin, kind, px, oid, now),
            ApiRequest::NetworkSaved(network) => {
                self.cfg.last_network = network;
                self.push_hello();
                Ok(json!({ "network_saved": network }))
            }
            ApiRequest::DrillReconnect { hold_ms } => {
                let hold = hold_ms.clamp(500, 15_000);
                self.log_exec(
                    "manual",
                    "drill",
                    "",
                    format!(
                        "reconnect drill: market data off for {:.1} s",
                        hold as f64 / 1000.0
                    ),
                    "ok".into(),
                    true,
                    Timing::default(),
                );
                self.ws.reconnect(Duration::from_millis(hold));
                Ok(json!({ "hold_ms": hold }))
            }
            ApiRequest::Diagnostics => Ok(json!({ "text": self.diagnostics(now) })),
            ApiRequest::StopAll => {
                self.drop_limit_moves("KERF is shutting down");
                let ids: Vec<u32> = self.chases.keys().copied().collect();
                for id in ids {
                    let commands = self
                        .chases
                        .get_mut(&id)
                        .map(|c| c.cancel(now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Chase(id), commands);
                }
                let ids: Vec<u32> = self.pairs.keys().copied().collect();
                for id in ids {
                    self.pairs_stopped.insert(id);
                    let commands = self
                        .pairs
                        .get_mut(&id)
                        .map(|p| p.set_paused(true, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Pair(id), commands);
                }
                // Nothing of a ladder keeps working after exit, take-profits included.
                let ids: Vec<u32> = self.ladders.keys().copied().collect();
                for id in ids {
                    let commands = self
                        .ladders
                        .get_mut(&id)
                        .map(|l| l.cancel_all(now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Ladder(id), commands);
                }
                self.cancel_tasks(None, now);
                self.cancel_icebergs(now);
                self.abort_reverses("stopped by Stop All", now);
                self.drop_escalations();
                self.entries_shutdown(now);
                self.bots_quit(now);
                // Actions the rate guard still holds go out if it allows before the exit; say which.
                for line in self.held_actions() {
                    tracing::warn!("stop all: still held by the rate guard (dropped if KERF exits first): {line}");
                    self.log_exec(
                        "manual",
                        "kill",
                        "",
                        line,
                        "held by the rate guard: dropped if KERF exits first".into(),
                        false,
                        Timing::default(),
                    );
                }
                Ok(json!({ "ok": true }))
            }
            ApiRequest::RefreshOnboarding => {
                self.approval_sent_ms = now_ms();
                self.refresh_onboarding();
                Ok(json!({ "ok": true }))
            }
            ApiRequest::SessionCsv => {
                let stamp = utc_iso(now).replace([':', '-'], "");
                Ok(json!({
                    "filename": format!("kerf-session-{}-{}.csv", self.network, &stamp[..15]),
                    "csv": fills_csv(&self.fill_journal, &self.funding.session),
                    "fills": self.fill_journal.len(),
                }))
            }
            ApiRequest::ExtRadar(filter) => Ok(json!({
                "now": now,
                "connected": self.radar_connected,
                "radar": self.radar.snapshot(&filter, now),
                "rule_hits": self.rules.hits(),
            })),
            ApiRequest::ExtState => Ok(json!({
                "network": self.network,
                "exec_mode": self.exec_mode,
                "positions": self.positions_view(),
                "orders": self.orders_view(),
                "scorecard": self.scorecard(),
                "tasks": {
                    "smart_maker": self.chases.values().filter(|c| !c.is_terminal()).map(|c| json!({ "id": c.id(), "coin": c.coin() })).collect::<Vec<_>>(),
                    "pairs": self.pairs.iter().filter(|(_, p)| !p.is_terminal()).map(|(id, p)| json!({ "id": id, "legs": p.coins() })).collect::<Vec<_>>(),
                    "ladders": self.ladders.iter().filter(|(_, l)| !l.is_terminal()).map(|(id, l)| json!({ "id": id, "coin": l.coin() })).collect::<Vec<_>>(),
                    "split": self.routers.iter().filter(|(_, r)| !r.is_terminal()).map(|(id, r)| json!({ "id": id, "venues": r.coins() })).collect::<Vec<_>>(),
                    "passive_twap": self.twaps.iter().filter(|(_, t)| !t.is_terminal()).map(|(id, t)| json!({ "id": id, "coin": t.coin(), "venues": t.coins() })).collect::<Vec<_>>(),
                    "guarded": self.guard.watched(),
                },
                "guard": self.guard_ext_view(),
                "ws": { "connected": self.ws_connected, "rtt_ms": self.ws_rtt_ms, "reconnects": self.ws_reconnects },
                "stale": self.followed_markets().into_iter().filter_map(|c| self.staleness(&c, now).map(|r| (c, r))).collect::<HashMap<_, _>>(),
                "rate_guard": self.rate_guard_view(now),
                "orders_certified": self.stats.certified,
                "bots": self.ext_bots_view(),
                "startup": self.startup,
                "flatten": self.flatten_view(now),
                "account": {
                    "mode": self.account_mode,
                    "effective_mode": self.balance.as_ref().map(|b| b.effective),
                    "collateral_usd": self.account_value,
                    "available_usd": self.withdrawable,
                },
            })),
            ApiRequest::Ext {
                label,
                cap_usd,
                inner,
                source,
            } => {
                // The extension cap first (a script's bug cannot open more than this), then the very
                // same path as the desk: stale-data guard, rate guard, certified fee path.
                let owner = match &source {
                    Some(tag) => format!("ext:{tag}"),
                    None => "ext".to_string(),
                };
                // an extension never decides a proposal: only the desk page does
                if matches!(
                    inner.as_ref(),
                    ApiRequest::Proposal(_)
                        | ApiRequest::McpProposal(_)
                        | ApiRequest::ScriptProposal(_)
                ) {
                    return Err("an extension cannot confirm or reject a proposal: a person does, at the desk".into());
                }
                if matches!(inner.as_ref(), ApiRequest::Theme(_)) {
                    return Err("the theme is the desk page's: an extension cannot read or change it".into());
                }
                // (v1.2.2) before the start-up check nothing new starts: the desk does not know
                // yet what the account holds
                if let Some(message) = self.ext_startup_refusal(&inner) {
                    return Err(message);
                }
                // PAUSE BOTS: what opens or adds is refused; what closes or cancels is not
                if let Some(message) = self.ext_pause_refusal(&inner) {
                    return Err(message);
                }
                let coin = match inner.as_ref() {
                    ApiRequest::ChaseStart(p) => p.coin.clone(),
                    ApiRequest::TwapStart(p) => p.coin.clone(),
                    ApiRequest::LadderStart(p) => p.coin.clone(),
                    ApiRequest::PairStart(p) => p.leg_a.clone(),
                    ApiRequest::ChaseExit(p) => p.coin.clone(),
                    ApiRequest::ClosePosition { coin, .. }
                    | ApiRequest::GuardWatch { coin, .. } => coin.clone(),
                    _ => String::new(),
                };
                if let Some(notional) = self.ext_notional(&inner)? {
                    // Fail closed: a limit that is not a number allows nothing, and a notional
                    // that is not one is never within the limit. No cap ("none") is infinity.
                    let cap = if cap_usd.is_nan() || cap_usd < 0.0 { 0.0 } else { cap_usd };
                    let within = notional <= cap + 1e-9;
                    if !within {
                        let message = format!(
                            "{EXT_CAP}: this task is worth ${notional:.2}, above the ${cap:.2} limit for extensions (Setup -> Extensions & API)"
                        );
                        self.log_exec(
                            owner,
                            "ext",
                            &coin,
                            format!("extension API: {label}"),
                            message.clone(),
                            false,
                            Timing::default(),
                        );
                        return Err(message);
                    }
                }
                let exit = matches!(
                    inner.as_ref(),
                    ApiRequest::ChaseExit(_) | ApiRequest::ClosePosition { .. }
                );
                let mut inner = *inner;
                // the Smart Maker of a bot is a task of KERF's for it, not the person's order
                if let ApiRequest::ChaseStart(params) = &mut inner {
                    params.from_bot = true;
                }
                let result = self.on_api(inner);
                if let Ok(value) = &result {
                    self.ext_started(exit, &label, &source, value, now);
                }
                let outcome = match &result {
                    Ok(value) => value
                        .get("id")
                        .map(|id| format!("started #{id}"))
                        .unwrap_or_else(|| "done".into()),
                    Err(error) => error.clone(),
                };
                self.log_exec(
                    owner,
                    "ext",
                    &coin,
                    format!("extension API: {label}"),
                    outcome,
                    result.is_ok(),
                    Timing::default(),
                );
                result
            }
            ApiRequest::SetExtensions(set) => {
                self.rules = RuleEngine::new(set.rules());
                self.ext_set = set;
                self.push_extensions();
                Ok(json!({ "rules": self.rules.rule_count() }))
            }
            ApiRequest::ExtIntent {
                tag,
                label,
                cap_usd,
                inner,
                source,
            } => self.ext_intent(tag, label, cap_usd, inner, source),
            ApiRequest::ExtTasks { intents_only } => Ok(self.ext_list(intents_only)),
            ApiRequest::ExtTask { target } => self.ext_one(&target),
            ApiRequest::ExtCancel { target } => self.ext_cancel(&target),
            ApiRequest::ExtPause { paused } => Ok(self.ext_pause(paused, now)),
            ApiRequest::ExtResumeByToken => self.ext_resume_by_token(now),
            ApiRequest::ExtPosition { coin } => self.ext_position(&coin),
            ApiRequest::Warm { coins } => {
                let known: Vec<String> = coins
                    .into_iter()
                    .filter(|c| self.universe.get(c).is_some())
                    .take(4)
                    .collect();
                let mut added = 0;
                for coin in &known {
                    // At most 16 markets warmed at once: a script cannot subscribe the whole universe.
                    if !self.warm.contains_key(coin) {
                        if self.warm.len() >= tasks::MAX_WARM {
                            continue;
                        }
                        added += 1;
                    }
                    self.warm.insert(coin.clone(), now + 60_000);
                }
                if added > 0 {
                    self.resync_subscriptions();
                }
                let fresh = known.iter().all(|c| self.staleness(c, now).is_none());
                // a copier prices its order against the book itself: it has to be held, not only recent
                let book = known.iter().all(|c| self.books.contains_key(c));
                Ok(json!({ "fresh": fresh, "book": book, "coins": known }))
            }
            ApiRequest::CandleWatch { session, watch } => self.candle_watch(session, watch),
            ApiRequest::CandleSessionEnd(session) => {
                self.keep_charts(now_ms());
                let change = self.candles.end(session);
                self.follow_candles(change);
                Ok(json!({ "ok": true }))
            }
            // Answered asynchronously (see `handle`); reaching here means a nested call.
            ApiRequest::Candles { .. } => {
                Err("candles are served by the automation API's /candles".into())
            }
            ApiRequest::ScriptData { .. } => Err("script history is served by /api/script".into()),
            ApiRequest::OnboardingCheck | ApiRequest::RefreshMarkets => Err(
                "answered by /api/onboarding/check and /api/markets/refresh once Hyperliquid has been read"
                    .into(),
            ),
            ApiRequest::LiveReadiness => Ok(self.live_readiness_view(self.live_blockers_now())),
            ApiRequest::AccountsOverview
            | ApiRequest::SubAccounts { .. }
            | ApiRequest::AccountPreview { .. } => Err(
                "accounts are read by /api/accounts/overview, /api/accounts/discover and /api/accounts/preview"
                    .into(),
            ),
            ApiRequest::MainnetLatch { open, changed } => Ok(self.set_mainnet_latch(open, changed)),
            ApiRequest::SetLeverage {
                coin,
                leverage,
                cross,
            } => {
                // Paper: simulated locally, applied at once (live goes to the exchange, see `handle`).
                let setting = self.validate_leverage(&coin, leverage, cross)?;
                self.leverage.insert(coin.clone(), setting);
                let label = format!(
                    "{}x {}",
                    setting.value,
                    if setting.cross { "cross" } else { "isolated" }
                );
                self.log_exec(
                    "manual",
                    "leverage",
                    &coin,
                    format!("updateLeverage {label}"),
                    "simulated (paper)".into(),
                    true,
                    Timing::default(),
                );
                self.state_dirty = true;
                Ok(
                    json!({ "coin": coin, "leverage": setting.value, "cross": setting.cross, "simulated": true }),
                )
            }
            ApiRequest::BreakevenStop { coin } => self.breakeven(&coin, now),
            ApiRequest::PositionStopCover { coin, cfg } => self.cover_position_stop(&coin, cfg, now),
            ApiRequest::BreakevenPreview { coin } => self.breakeven_preview(&coin),
            ApiRequest::PaperDemo { coin } => {
                if self.exec_mode != ExecMode::Paper {
                    return Err(
                        "the demo runs in PAPER mode only - nothing is ever sent from it".into(),
                    );
                }
                let coin = coin
                    .filter(|c| !c.is_empty())
                    .unwrap_or_else(|| self.selected.clone());
                if coin.is_empty() {
                    return Err("pick a market first".into());
                }
                let params = ChaseParams {
                    coin: coin.clone(),
                    is_buy: true,
                    usd: Some(PAPER_DEMO_USD),
                    size: None,
                    // one tick inside the spread: first in the queue, so the demo fills in seconds
                    offset_ticks: -1,
                    max_chase_bps: default_max_chase(),
                    slice_usd: None,
                    reduce_only: false,
                    min_requote_ms: None,
                    shield_enabled: Some(true),
                    exchange_stop: None,
                    stealth: false,
                    split: false,
                    zero_overfill: false,
                    toxicity: None,
                    urgency: None,
                    join_best: false,
                    from_bot: false,
                    limit_px: None,
                };
                let started = self.on_api(ApiRequest::ChaseStart(params))?;
                self.log_exec("demo", "demo", &coin, format!("Paper Demo: Smart Maker BUY ${PAPER_DEMO_USD:.0} {coin}, one tick inside the spread"), "started".into(), true, Timing::default());
                Ok(json!({ "id": started["id"], "coin": coin, "usd": PAPER_DEMO_USD }))
            }
            ApiRequest::ExtMarkets { coin, class, kind } => {
                Ok(json!({ "markets": self.markets_view(coin.as_deref(), class, kind) }))
            }
            ApiRequest::TwapStart(params) => self.twap_start(&params, now),
            ApiRequest::TwapPreview(params) => self.twap_preview(&params, now),
            ApiRequest::TwapCancel { id } => {
                let commands = self.twaps.get_mut(&id).ok_or("no such TWAP")?.cancel(now);
                self.run_cmds(Owner::Twap(id), commands);
                Ok(json!({ "id": id }))
            }
            ApiRequest::Venues {
                coin,
                is_buy,
                usd,
                taker,
            } => self.venues_view(&coin, is_buy, usd, taker, now),
            ApiRequest::Protect { coin, cfg } => self.set_protection(&coin, cfg, now),
            ApiRequest::SizePct {
                coin,
                pct,
                leg_b,
                beta,
            } => {
                self.leverage_wanted(&coin, now);
                if let Some(leg_b) = leg_b.as_deref().filter(|b| !b.is_empty()) {
                    self.leverage_wanted(leg_b, now);
                }
                self.size_pct(&coin, pct, leg_b.as_deref(), beta)
            }
            ApiRequest::CancelMarket { coin } => self.cancel_market(&coin, now),
            ApiRequest::ExtScorecard => {
                let scorecard = self.scorecard();
                Ok(
                    json!({ "network": self.network, "exec_mode": self.exec_mode, "uptime_ms": now.saturating_sub(self.started_ms), "scorecard": scorecard, "fills_journal": self.fill_journal.len(), "agents": self.agent_scorecards_for_ext(now) }),
                )
            }
        }
    }

    /// The leverage in force on a market: the account's (live, once read), the one set in this
    /// paper session, or the default (10x or the market maximum, cross unless the market is
    /// isolated-only).
    fn leverage_of(&self, coin: &str) -> (LeverageSetting, &'static str) {
        if let Some(setting) = self.leverage.get(coin) {
            return (
                *setting,
                if self.exec_mode == ExecMode::Paper {
                    "paper"
                } else {
                    "account"
                },
            );
        }
        let market = self.universe.get(coin);
        let max = market.map(|m| m.max_leverage.max(1)).unwrap_or(10);
        (
            LeverageSetting {
                value: max.min(10),
                cross: !market.is_some_and(|m| m.isolated_only()),
            },
            "default",
        )
    }

    /// Checks a leverage change against the market: 1x up to its maximum, and no cross margin on
    /// a market that only allows isolated margin (`onlyIsolated`, `strictIsolated`, `noCross`).
    fn validate_leverage(
        &self,
        coin: &str,
        leverage: u32,
        cross: bool,
    ) -> Result<LeverageSetting, String> {
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let max = market.max_leverage.max(1);
        if leverage == 0 || leverage > max {
            return Err(format!("{coin}: leverage must be between 1x and {max}x"));
        }
        if cross && market.isolated_only() {
            return Err(format!("{coin} allows isolated margin only (onlyIsolated): Cross is not available on this market"));
        }
        Ok(LeverageSetting {
            value: leverage,
            cross,
        })
    }

    /// Live: signs `updateLeverage` with the agent wallet and answers once Hyperliquid has.
    fn set_leverage_live(&mut self, coin: String, leverage: u32, cross: bool, reply: Reply) {
        let setting = match self.validate_leverage(&coin, leverage, cross) {
            Ok(setting) => setting,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let Some(agent) = self.agent.clone() else {
            let _ = reply.send(Err("no agent wallet loaded".into()));
            return;
        };
        match self.account_role {
            AccountRole::Unknown => {
                let _ = reply.send(Err(
                    "verifying the account with Hyperliquid - retry in a moment".into(),
                ));
                return;
            }
            AccountRole::Unsupported(reason) => {
                let _ = reply.send(Err(reason.into()));
                return;
            }
            AccountRole::Master | AccountRole::SubAccount { .. } => {}
        }
        // not while an algorithm works: it would put its orders and cancels behind (`core_priority.rs`)
        if let Some(hold) = self.non_trading_hold("updateLeverage", now_ms()) {
            let _ = reply.send(Err(hold));
            return;
        }
        // A click is essential (never dropped), but it still counts against the budget.
        if let Verdict::Deny { retry_in_ms, .. } =
            self.limiter.check(ActionClass::Essential, now_ms())
        {
            let _ = reply.send(Err(format!("{RATE_GUARD}: retry in {retry_in_ms} ms")));
            return;
        }
        let asset = self
            .universe
            .get(&coin)
            .map(|m| m.asset_id)
            .unwrap_or_default();
        let action = Action::UpdateLeverage {
            asset,
            is_cross: setting.cross,
            leverage: setting.value,
        };
        let (client, tx, vault) = (self.client.clone(), self.tx.clone(), self.vault);
        tokio::spawn(async move {
            let (result, sign_us) = match client.exchange_for(&agent, &action, vault.as_ref()).await
            {
                Ok((_, timing)) => (Ok(timing.ack_ms), Some(timing.sign_us)),
                Err(error) => (Err(error.to_string()), None),
            };
            let _ = tx.send(CoreMsg::LeverageDone {
                coin,
                requested: setting,
                result,
                sign_us,
                reply,
            });
        });
    }

    /// Live: reads the account's leverage on a market (`activeAssetData`). `false`: nothing was
    /// asked (not live, no account). A read that fails says so (`LeverageUnread`).
    fn read_leverage(&self, coin: &str) -> bool {
        if self.offline || self.exec_mode != ExecMode::Live || coin.is_empty() {
            return false;
        }
        let Some(user) = self.user else { return false };
        let (client, tx, coin) = (self.client.clone(), self.tx.clone(), coin.to_string());
        let requested_ms = now_ms();
        tokio::spawn(async move {
            let request = json!({ "type": "activeAssetData", "user": user.to_hex(), "coin": coin });
            let read = match client.info::<Value>(request).await {
                Ok(value) => match value["leverage"]["value"]
                    .as_u64()
                    .filter(|level| *level > 0)
                {
                    Some(level) => Ok(LeverageSetting {
                        value: level as u32,
                        cross: value["leverage"]["type"] != "isolated",
                    }),
                    None => Err(("the answer names no leverage".to_string(), false)),
                },
                Err(error) => Err((
                    error.to_string(),
                    matches!(error, hl_core::Error::RateLimited),
                )),
            };
            let _ = tx.send(match read {
                Ok(setting) => CoreMsg::LeverageRead {
                    coin,
                    setting,
                    requested_ms,
                },
                // one line of it: the text goes into the sentence that keeps START closed
                Err((error, rate_limited)) => CoreMsg::LeverageUnread {
                    coin,
                    error: error
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .chars()
                        .take(120)
                        .collect(),
                    rate_limited,
                },
            });
        });
        true
    }

    /// BE: an exchange stop at the entry plus the round-trip fees, for a position in profit. A
    /// stop already protecting the position moves there (its take-profit stays).
    fn breakeven(&mut self, coin: &str, now: u64) -> Result<Value, String> {
        // the way out is the stop's taker order at the account's own rate and tier; the way in is
        // what the opening fills paid, a taker fill when that is not known (see `core_breakeven.rs`)
        let inputs = self.breakeven_inputs(coin)?;
        let (is_long, entry) = (inputs.is_long, inputs.entry);
        let be = bracket::breakeven_stop(
            is_long,
            entry,
            inputs.mark,
            inputs.carried_cost(),
            inputs.exit_fee,
            inputs.grid,
        )?;
        // the take-profit stays as it is: a percentage, or a level dragged on the chart
        let (tp_pct, tp_px, tp_ladder) = self
            .brackets
            .values()
            .filter(|b| b.coin() == coin && b.is_active() && b.is_long() == is_long)
            .filter(|b| !b.is_removed())
            .map(|b| b.config())
            .find(|c| c.tp_pct.is_some() || c.tp_px.is_some() || !c.tp_ladder.is_empty())
            .map_or((None, None, Vec::new()), |c| {
                (c.tp_pct, c.tp_px, c.tp_ladder)
            });
        let cfg = BracketConfig {
            stop_pct: None,
            stop_px: Some(be.stop_px),
            tp_pct,
            tp_px,
            tp_ladder,
        };
        let mut moved = self.on_api(ApiRequest::PositionStop {
            coin: coin.to_string(),
            cfg,
        })?;
        let side = if is_long { "long" } else { "short" };
        self.log_exec(
            "manual",
            "stop",
            coin,
            format!(
                "BE: exchange stop of the {side} -> {} (entry {} + {:.1} bps round-trip fees)",
                be.stop_px, entry, be.buffer_bps
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        moved["stop_px"] = json!(be.stop_px);
        moved["buffer_bps"] = json!(be.buffer_bps);
        moved["entry_px"] = json!(entry);
        moved["round_trip_bps"] = json!(inputs.round_trip_bps());
        moved["fee_tier"] = json!(self.fee_standing.tier());
        let _ = now;
        Ok(moved)
    }

    /// Market Pulse -> CANDLES of one desk connection: follow one market and interval (history +
    /// the live candle). Another tab's chart is left as it is.
    fn candle_watch(
        &mut self,
        session: u64,
        watch: Option<(String, Interval)>,
    ) -> Result<Value, String> {
        if let Some((coin, _)) = &watch {
            if self.universe.get(coin).is_none() {
                return Err(format!("unknown market {coin}"));
            }
        }
        self.keep_charts(now_ms());
        let change = self.candles.watch(session, watch.clone());
        let fresh = change.subscribe.is_some();
        self.follow_candles(change);
        let Some(key) = watch else {
            return Ok(json!({ "ok": true }));
        };
        // a chart no tab showed yet starts from the recent history when there is one
        if fresh {
            let now = now_ms();
            if !self.offline {
                self.open_chart(&key, now);
                self.push_candles_init(&key);
                return Ok(json!({ "ok": true }));
            }
            let cached = self
                .candle_cache
                .get(&key)
                .filter(|(at, _)| now.saturating_sub(*at) <= CANDLE_CACHE_TTL_MS)
                .map(|(_, c)| c.clone());
            if let Some(history) = cached {
                if let Some(series) = self.candles.series_mut(&key) {
                    series.load(history.as_ref().clone());
                }
            }
        } else if self.candles.take_failed(&key) && !self.offline {
            // the same watch asked for again after a failed download (Retry on the chart)
            self.fetch_chart(&key);
        }
        self.push_candles_init(&key);
        Ok(json!({ "ok": true }))
    }

    /// The exchange's candle streams follow what the desk connections show.
    fn follow_candles(&mut self, change: StreamChange) {
        if let Some((coin, interval)) = change.unsubscribe {
            self.drop_unsent_chart(&(coin.clone(), interval));
            self.ws
                .unsubscribe(hl_core::ws::Subscription::Candle { coin, interval });
        }
        if let Some((coin, interval)) = change.subscribe {
            if !self.offline {
                self.ws
                    .subscribe(hl_core::ws::Subscription::Candle { coin, interval });
            }
        }
    }

    fn push_candles_init(&self, key: &CandleKey) {
        if let Some(series) = self.candles.series(key) {
            let (history, error) = self.candle_history(key);
            self.push(json!({ "t": "candles_init", "coin": series.coin, "interval": series.interval, "candles": series.iter().collect::<Vec<_>>(), "history": history, "error": error, "wait_ms": self.chart_wait_ms(key) }));
        }
    }

    /// Where the history of a shown chart stands, for the chart's three states: `loading` (asked,
    /// no answer yet), `ready` (answered: `candles` may be empty, a market with no trades in the
    /// window) or `failed` (with why). An empty `candles` alone is all three.
    fn candle_history(&self, key: &CandleKey) -> (&'static str, Option<String>) {
        if let Some(why) = self.candles.failed(key) {
            ("failed", Some(why.to_string()))
        } else if self.offline {
            (
                "failed",
                Some("no market data connection (offline core)".into()),
            )
        } else if self.candle_waiters.contains_key(key) {
            ("loading", None)
        } else {
            ("ready", None)
        }
    }

    /// One `candleSnapshot` request for a script (at most one in flight per market and interval). It has 8 s, the
    /// wait for room in the minute included: a script asked, and is told.
    fn fetch_candles(&mut self, coin: &str, interval: Interval) {
        let key = (coin.to_string(), interval);
        if self.offline || self.candle_waiters.contains_key(&key) {
            return;
        }
        self.candle_waiters.insert(key, Vec::new());
        let (client, tx, coin) = (self.client.clone(), self.tx.clone(), coin.to_string());
        tokio::spawn(async move {
            let request = candles::snapshot_request(&coin, interval, now_ms(), CANDLE_HISTORY);
            let read = tokio::time::timeout(Duration::from_secs(8), client.info::<Value>(request));
            let result = match hl_core::client::ip_weight::or_queued(read).await {
                (Ok(Ok(value)), _) => Ok(candles::parse_snapshot(&value)),
                (Ok(Err(error)), _) => Err(error.to_string()),
                (Err(_), true) => Err("KERF's own share of this minute's requests is spent, and Hyperliquid was not asked yet; try again in a few seconds".into()),
                (Err(_), false) => Err("Hyperliquid did not answer candleSnapshot within 8 s".into()),
            };
            let _ = tx.send(CoreMsg::CandlesFetched {
                coin,
                interval,
                result,
            });
        });
    }

    fn on_candles_fetched(
        &mut self,
        coin: String,
        interval: Interval,
        result: Result<Vec<Candle>, String>,
    ) {
        let key = (coin.clone(), interval);
        let waiters = self.candle_waiters.remove(&key).unwrap_or_default();
        match result {
            Ok(history) => {
                self.start_watch_candles(&coin, history.is_empty(), now_ms());
                let history = Arc::new(history);
                if self.candle_cache.len() >= CANDLE_CACHE_MAX
                    && !self.candle_cache.contains_key(&key)
                {
                    if let Some(oldest) = self
                        .candle_cache
                        .iter()
                        .min_by_key(|(_, (at, _))| *at)
                        .map(|(k, _)| k.clone())
                    {
                        self.candle_cache.remove(&oldest);
                    }
                }
                self.candle_cache
                    .insert(key.clone(), (now_ms(), history.clone()));
                self.candles.set_failed(&key, None);
                if let Some(series) = self.candles.series_mut(&key) {
                    series.merge(history.as_ref().clone());
                    self.push_candles_init(&key);
                }
                for (limit, reply) in waiters {
                    let _ = reply.send(Ok(candles_answer(
                        &coin,
                        interval,
                        history.iter(),
                        limit,
                        "candleSnapshot",
                    )));
                }
            }
            Err(error) => {
                let name = self.display_name(&coin);
                tracing::warn!("candleSnapshot {name} {interval}: {error}");
                let why =
                    format!("candles for {name} {interval} are not available right now: {error}");
                for (_, reply) in waiters {
                    let _ = reply.send(Err(why.clone()));
                }
                // the chart that waits for this history is told, and offers a retry
                self.candles.set_failed(&key, Some(why));
                self.push_candles_init(&key);
            }
        }
    }

    /// Automation API `/candles`: the chart's own candles when it shows this market and holds all of them, a fetch from
    /// the last 15 s, or one `candleSnapshot` request (shared by everyone asking meanwhile).
    fn candles_request(&mut self, coin: String, interval: Interval, limit: usize, reply: Reply) {
        if self.universe.get(&coin).is_none() {
            let _ = reply.send(Err(format!("unknown market {coin}")));
            return;
        }
        let limit = limit.clamp(1, candles::DEFAULT_CANDLE_CAP);
        let key = (coin.clone(), interval);
        // (a chart whose end is still to be read has a hole in it, and one whose history is on its way or was not read
        // holds no more than the stream has brought since: the exchange is asked)
        let whole = !self.candles.is_behind(&key)
            && !self.candle_waiters.contains_key(&key)
            && self.candles.failed(&key).is_none();
        let shown = self.candles.series(&key).filter(|s| !s.is_empty());
        if let Some(series) = shown.filter(|_| whole) {
            let _ = reply.send(Ok(candles_answer(
                &coin,
                interval,
                series.iter(),
                limit,
                "live chart",
            )));
            return;
        }
        if let Some((at, history)) = self.candle_cache.get(&key) {
            if now_ms().saturating_sub(*at) <= CANDLE_CACHE_TTL_MS {
                let _ = reply.send(Ok(candles_answer(
                    &coin,
                    interval,
                    history.iter(),
                    limit,
                    "cache",
                )));
                return;
            }
        }
        if self.offline {
            let _ = reply.send(Err("no market data connection (offline core)".into()));
            return;
        }
        if !self.candle_waiters.contains_key(&key) {
            if let Err(wait_ms) = self.take_candle_fetch(now_ms()) {
                // a stale copy beats nothing
                match self.candle_cache.get(&key) {
                    Some((_, history)) => {
                        let _ = reply.send(Ok(candles_answer(
                            &coin,
                            interval,
                            history.iter(),
                            limit,
                            "cache (stale)",
                        )));
                    }
                    None => {
                        let _ = reply.send(Err(format!(
                            "KERF rate guard: scripts get at most {CANDLE_FETCHES_PER_MINUTE} candle downloads a minute from Hyperliquid; retry in {} s",
                            wait_ms.div_ceil(1000)
                        )));
                    }
                }
                return;
            }
        }
        self.fetch_candles(&coin, interval);
        if let Some(waiters) = self.candle_waiters.get_mut(&key) {
            waiters.push((limit, reply));
        }
    }

    /// One token from the scripts' candle download budget, or how long until the next one.
    fn take_candle_fetch(&mut self, now: u64) -> Result<(), u64> {
        let (tokens, at) = self.candle_tokens;
        let tokens =
            (tokens + now.saturating_sub(at) as f64 * CANDLE_FETCH_PER_MS).min(CANDLE_FETCH_BURST);
        if tokens >= 1.0 {
            self.candle_tokens = (tokens - 1.0, now);
            Ok(())
        } else {
            self.candle_tokens = (tokens, now);
            Err(((1.0 - tokens) / CANDLE_FETCH_PER_MS).ceil() as u64)
        }
    }

    /// Every market with what a bot needs to place orders correctly, from the local cache.
    fn markets_view(&self, coin: Option<&str>, class: RadarClass, kind: MarketsKind) -> Vec<Value> {
        self.universe
            .markets
            .iter()
            .filter(|m| !m.is_delisted)
            .filter(|m| match kind {
                MarketsKind::Perp => !m.is_spot(),
                MarketsKind::Spot => m.is_spot(),
                MarketsKind::All => true,
            })
            .filter(|m| coin.is_none_or(|c| m.coin == c))
            .filter(|m| match class {
                RadarClass::All => true,
                RadarClass::Hip3 => m.is_hip3,
                RadarClass::Crypto => !m.is_hip3,
            })
            .map(|m| {
                let ctx = self.ctxs.get(&m.coin).copied().or(m.ctx).unwrap_or_default();
                let price = self.mid_of(&m.coin).unwrap_or(ctx.mark_px);
                let tick = (price > 0.0).then(|| px::tick_at(px::from_f64(price), m.grid()));
                let (leverage, source) = self.leverage_of(&m.coin);
                let spot = m.is_spot();
                let token = |name: &str| if spot { json!(name) } else { Value::Null };
                json!({
                    "coin": m.coin,
                    "kind": m.kind,
                    "name": self.display_name(&m.coin),
                    "base": token(&m.base),
                    "quote": token(&m.quote),
                    "carry_perp": m.carry_perp,
                    "px_max_decimals": m.grid().max_decimals,
                    "dex": m.dex,
                    "hip3": m.is_hip3,
                    "asset_id": m.asset_id,
                    "sz_decimals": m.sz_decimals,
                    "lot_size": px::wire(px::lot(m.sz_decimals)),
                    "tick_size": tick.map(px::wire),
                    "min_order_usd": hl_engines::MIN_ORDER_NOTIONAL,
                    "max_leverage": m.max_leverage,
                    "leverage": { "value": leverage.value, "cross": leverage.cross, "source": source },
                    "growth_mode": m.growth_mode,
                    "only_isolated": m.isolated_only(),
                    "iso_adl": m.is_hip3 && m.isolated_only(),
                    "margin_mode": m.margin_mode,
                    "oi_cap_usd": m.oi_cap_usd,
                    "open_interest": ctx.open_interest,
                    "fees_bps": {
                        "taker": m.fees.taker * 10_000.0,
                        "maker": m.fees.maker * 10_000.0,
                        "builder": self.fee_stamp_for_tier(FeeTier::of(m.growth_mode)).bps(),
                    },
                    "mark": ctx.mark_px,
                    "oracle": ctx.oracle_px,
                    "mid": self.mid_of(&m.coin),
                    "funding_hourly": ctx.funding,
                    "funding_apr_pct": funding_apr_pct(ctx.funding),
                    "volume_24h_usd": ctx.day_ntl_vlm,
                    // the desk follows this market's full book right now (and whether it is fresh)
                    "live_book": self.fine_subs.contains(&m.coin),
                    "stale": self.fine_subs.contains(&m.coin).then(|| self.staleness(&m.coin, now_ms())).flatten(),
                })
            })
            .collect()
    }

    /// The rate guard as the page, the automation API and a bug report read it: the limiter's own
    /// view, plus the two limits of the exchange side by side. `wallet_quota` is the address
    /// budget (`userRateLimit`); `ip_429` is every HTTP 429 this process met, reads included,
    /// which on a shared address can be a neighbour's traffic.
    fn rate_guard_view(&self, now: u64) -> Value {
        let view = self.limiter.view(now);
        let (info_429, exchange_429) = self.client.ip_429_counts();
        let last_429 = self.client.last_rate_limited_ms();
        let recent = |at: Option<u64>| at.is_some_and(|at| now.saturating_sub(at) < 60_000);
        let quota_level = if view.state == "budget-exhausted" || view.state == "budget-reserve" {
            "paused"
        } else if view.slowed {
            "slowed"
        } else if recent(view.last_wallet_quota_ms) {
            "warned"
        } else {
            "ok"
        };
        let ip_level = if view.state == "backoff" {
            "paused"
        } else if last_429 != 0 && now.saturating_sub(last_429) < 60_000 {
            "warned"
        } else {
            "ok"
        };
        let mut out = serde_json::to_value(&view).unwrap_or_else(|_| json!({}));
        out["wallet_quota"] = json!({
            "level": quota_level,
            "left": view.budget_left,
            "used": view.budget_used,
            "cap": view.budget_cap,
            "cum_vlm": view.cum_vlm,
            "reserve": view.reserve,
            "hits": view.wallet_quota_hits,
            "last_ms": view.last_wallet_quota_ms,
        });
        out["ip_429"] = json!({
            "level": ip_level,
            "on_orders": exchange_429,
            "on_reads": info_429,
            "hits": exchange_429 + info_429,
            "last_ms": (last_429 != 0).then_some(last_429),
            "backoff_ms_left": view.backoff_ms_left,
            // the REST weight of every desk of this process on the exchange's host in the last
            // minute, against the IP address's allowance: every desk of a Multi-Account Desk
            // is behind the one IP address
            "weight_60s": self.client.ip_weight().0,
            "weight_cap": self.client.ip_weight().1,
            // reads of this desk that wait for room in the minute, and when the next of them goes (`null`: none waits)
            "waiting": self.client.reads_waiting().map(|(reads, next_ms)| json!({ "reads": reads, "next_ms": next_ms })),
            // what that weight went to: the heaviest kinds of request of the minute
            "by_kind": self
                .client
                .ip_weight_by_kind()
                .into_iter()
                .take(IP_WEIGHT_KINDS_SHOWN)
                .map(|(kind, weight, requests)| json!({ "kind": kind, "weight": weight, "requests": requests }))
                .collect::<Vec<_>>(),
            // (RC7 «B») each read endpoint's own budget of the minute, a row each
            "endpoints": crate::read_endpoints::views(now),
            // the part of that weight the bots' own reads spent (owner 20.12: bot and desk apart)
            "bots_by_kind": self
                .bots
                .asks
                .bot_weight_by_kind(now)
                .into_iter()
                .map(|(kind, weight, requests)| json!({ "kind": kind, "weight": weight, "requests": requests }))
                .collect::<Vec<_>>(),
        });
        out
    }

    /// A plain-text block for a bug report: versions, connection state and the last engine
    /// errors - never keys, addresses or balances.
    fn diagnostics(&self, now: u64) -> String {
        let guard = self.limiter.view(now);
        let mut lines = vec![
            format!("KERF {} ({})", env!("CARGO_PKG_VERSION"), crate::config::build_kind()),
            format!("os: {} {}", std::env::consts::OS, std::env::consts::ARCH),
            format!("network: {} · mode: {:?}", self.network, self.exec_mode),
            format!(
                "market data: {} · ping {} · reconnects {} · radar {}",
                if self.ws_connected { "connected" } else { "down" },
                self.ws_rtt_ms.map(|r| format!("{r:.0} ms")).unwrap_or_else(|| "-".into()),
                self.ws_reconnects,
                if self.radar_connected { "connected" } else { "down" }
            ),
            format!("api round trip: {}", self.api_rtt_ms.map(|r| format!("{r:.0} ms")).unwrap_or_else(|| "-".into())),
            format!(
                "dead man's switch: {} · rate guard: {} (sent {} requests / {} actions, refused {}, exchange rate limits {})",
                if self.dms.unavailable.is_some() {
                    DMS_REQUIREMENT
                } else if self.dms.armed_until.is_some() {
                    "armed"
                } else if self.dms.enabled {
                    "on (armed while an engine works live)"
                } else {
                    "off"
                },
                guard.state,
                guard.sent,
                guard.actions,
                guard.denied,
                guard.rate_limited
            ),
            {
                let (info_429, exchange_429) = self.client.ip_429_counts();
                format!(
                    "wallet quota (userRateLimit): {} left of cap {} (used {}), reserve {}, refusals {} · network / IP HTTP 429: {} on orders, {} on reads",
                    guard.budget_left.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
                    guard.budget_cap.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
                    guard.budget_used.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
                    guard.reserve,
                    guard.wallet_quota_hits,
                    exchange_429,
                    info_429
                )
            },
            format!(
                "kill switch: epoch {}, dropped by the barrier {} · feed watchdog: {} silent stall(s){}",
                self.panic.epoch(),
                self.panic.view()["dropped"],
                self.watchdog.trips,
                if self.watchdog.hold.is_some() { ", holding (STALE_FEED)" } else { "" }
            ),
            format!(
                "account: {} · agent: {} · builder fee: {}",
                match self.account_role {
                    AccountRole::Unknown => if self.user.is_some() { "set (role unknown)" } else { "not set" },
                    AccountRole::Master => "master",
                    AccountRole::SubAccount { .. } => "sub-account",
                    AccountRole::Unsupported(_) => "not tradable (vault or agent address)",
                },
                if self.agent.is_some() { if self.agent_approved == Some(true) { "approved" } else { "not approved" } } else { "none" },
                if self.builder.is_active() { "configured" } else { "none (developer build)" }
            ),
            format!(
                "tasks: {} smart maker, {} pairs, {} ladders, {} exchange stops, {} guarded markets",
                self.chases.values().filter(|c| !c.is_terminal()).count(),
                self.pairs.values().filter(|p| !p.is_terminal()).count(),
                self.ladders.values().filter(|l| !l.is_terminal()).count(),
                self.brackets.values().filter(|b| b.is_active()).count(),
                self.guard.watched().len()
            ),
            format!("markets loaded: {} · stale now: {}", self.universe.markets.len(), self.stale.len()),
            format!(
                "account mode: {} · extension modules: {} active, {} radar rules",
                self.balance.as_ref().map(|b| b.effective).unwrap_or(self.account_mode).label(),
                self.ext_set.active_ids().len(),
                self.rules.rule_count()
            ),
            self.top_diagnostic_line(),
            "last engine errors:".to_string(),
        ];
        let errors: Vec<String> = self
            .exec_log
            .iter()
            .rev()
            .filter(|e| !e.ok)
            .take(10)
            .map(|e| {
                format!(
                    "  {} {} {} {}: {}",
                    e.t_ms,
                    e.owner,
                    e.kind,
                    e.coin,
                    sanitize_error(&e.result)
                )
            })
            .collect();
        if errors.is_empty() {
            lines.push("  none".into());
        } else {
            lines.extend(errors);
        }
        lines.join("\n")
    }

    /// Whether a page listens. A desk that shows something always counts as attached; a headless
    /// run (`quiet`) builds the page's pushes only while a page is connected, and a page that
    /// connects later gets the static payloads again (`ApiRequest::Resync`).
    fn page_attached(&self) -> bool {
        !self.quiet || self.ui.receiver_count() > 0
    }

    fn push(&self, value: Value) {
        // a core being replaced by a switch must not overwrite what the new one shows
        if self.ui_muted || !self.page_attached() {
            return;
        }
        let _ = self.ui.send(Arc::from(value.to_string()));
    }

    /// The mainnet lock as it is on file now (see `ApiRequest::MainnetLatch`): the page is told,
    /// the log keeps who changed it, and the answer says what stands in LIVE's way afterwards.
    fn set_mainnet_latch(&mut self, open: bool, changed: bool) -> Value {
        self.cfg.allow_mainnet_live = open;
        self.live_blockers =
            with_mainnet_latch(std::mem::take(&mut self.live_blockers), self.network, open);
        if changed {
            self.log_exec(
                "manual",
                "mode",
                "",
                format!(
                    "mainnet LIVE {} from the desk (allow_mainnet_live = {open} written to kerf.toml)",
                    if open { "unlocked" } else { "locked" }
                ),
                "saved".into(),
                true,
                Timing::default(),
            );
        }
        self.push_hello();
        let blockers = self.live_blockers_now();
        let mut answer = json!({
            "allow_mainnet_live": open,
            "network": self.network,
            "exec_mode": self.exec_mode,
            "live_blockers": blockers,
        });
        add_mode(
            &mut answer,
            mode_view(self.network, self.exec_mode, &blockers),
        );
        answer
    }

    fn push_hello(&self) {
        // with what Hyperliquid has said of the agent since the start (`core_v122.rs`)
        let live_blockers = self.live_blockers_now();
        let mode = mode_view(self.network, self.exec_mode, &live_blockers);
        self.push(json!({
            "t": "hello",
            // the mode in force, in words, and whether LIVE is one click away
            "mode": mode["mode"],
            "mode_reason": mode["mode_reason"],
            "live_ready": mode["live_ready"],
            // When this core started (ms): a core restarted with identical settings is still a
            // new session to the browser (an exact JS number, unlike a random u64).
            "session": self.started_ms,
            "version": env!("CARGO_PKG_VERSION"),
            "network": self.network,
            // the header's last choice on file: what a LIVE start without --network is checked
            // against (a PAPER start is on mainnet whatever it is)
            "network_saved": self.cfg.last_network,
            "exec_mode": self.exec_mode,
            "requested_mode": self.requested_mode,
            "live_blockers": live_blockers,
            "allow_mainnet_live": self.cfg.allow_mainnet_live,
            "config_path": self.cfg.path.display().to_string(),
            "account": self.user.map(|u| u.to_hex()),
            "account_role": match self.account_role {
                AccountRole::Unknown => json!({ "kind": "unknown" }),
                AccountRole::Master => json!({ "kind": "master" }),
                AccountRole::SubAccount { master } => json!({ "kind": "sub", "master": master.to_hex() }),
                AccountRole::Unsupported(reason) => json!({ "kind": "unsupported", "reason": reason }),
            },
            "accounts": self.accounts,
            "agent": self.agent.as_ref().map(|a| a.address().to_hex()),
            "agent_approved": self.agent_approved,
            // where the agent's private key is kept (a store's name, or a plain key file)
            "agent_key_store": self.agent.as_ref().map(|_| self.cfg.agent_key_location(self.network)),
            "agent_key_encrypted": self.cfg.agent_key_ref(self.network).ok().flatten().is_some(),
            // the fee rates every estimate is priced with
            "fees": self.fees_view(),
            // the desk's own window, the browser, or nothing (--headless)
            "window": crate::window::hello_view(),
            "zero_trust": {
                "allowed_hosts": hl_core::endpoints::ALLOWED_HOSTS,
                // opt-in, read-only, a gate of its own: empty unless started with the option
                "reference_feeds": hl_core::endpoints::reference_feeds_allowed(),
                "reference_hosts": if hl_core::endpoints::reference_feeds_allowed() {
                    hl_core::endpoints::REFERENCE_HOSTS.to_vec()
                } else {
                    Vec::new()
                },
                // opt-in, read-only, a gate of its own (one public file of Hyperliquid's)
                "top_traders": hl_core::endpoints::leaderboard_allowed(),
                "top_traders_hosts": if hl_core::endpoints::leaderboard_allowed() {
                    vec![hl_core::endpoints::LEADERBOARD_HOST]
                } else {
                    Vec::new()
                },
                // (RC7 «B») the person's own read endpoints: a bot's reads of the market only, never an order
                "read_endpoint_hosts": crate::read_endpoints::hosts(),
                // checked now, in this process: foreign and look-alike hosts are refused
                "lock_holds": hl_core::endpoints::lock_holds(),
                "telemetry": 0,
                "key_scope": "trade-only agent: can place and cancel orders, cannot withdraw or transfer",
                "master_key_held": false,
                "repo_url": crate::config::REPO_URL,
            },
            "builder": {
                "active": self.builder.is_active(),
                // paper mode charges the configured rate whether or not an address is set up
                "simulated": self.exec_mode == ExecMode::Paper,
                "address": self.builder.address.map(|a| a.to_hex()),
                // a release build carries its publisher's address; a dev build has none
                "default_compiled": !crate::config::DEFAULT_BUILDER_ADDRESS.trim().is_empty(),
                "overridden": crate::config::BUILDER_OVERRIDE_ALLOWED && self.cfg.builder_overridden(),
                "fee_bps_growth": self.fee_stamp_for_tier(FeeTier::Growth).bps(),
                "fee_bps_standard": self.fee_stamp_for_tier(FeeTier::Standard).bps(),
                // the builder address can be changed only in developer builds
                "override_allowed": cfg!(any(debug_assertions, feature = "dev-custom-builder")),
                "nominal_bps_growth": self.builder.nominal_fee_rate_for(FeeTier::Growth, &self.fee_standing) * 10_000.0,
                "nominal_bps_standard": self.builder.nominal_fee_rate_for(FeeTier::Standard, &self.fee_standing) * 10_000.0,
                // the account's Volume-Tiered VIP tier: the numbers are `GET /api/fee-tier`'s
                "vip_tier": self.fee_standing.tier(),
                "max_fee_bps": self.builder.max_tenths_bps() as f64 / 10.0,
                "max_fee_rate": self.builder.max_fee_rate_string(),
                "approved_tenths": self.approved_tenths,
            },
            "guard_profiles": hl_engines::hip3_guard::GuardProfile::ALL
                .iter()
                .map(|p| json!({ "key": p, "label": p.label(), "hint": p.hint() }))
                .collect::<Vec<_>>(),
            "dexs": self.universe.dexs.iter().filter(|d| d.loaded).collect::<Vec<_>>(),
            "dex_count": self.universe.dexs.len(),
            "universe_error": self.universe_error,
            // the HIP-3 dexes not in the list yet (still read, or failed) and what to tell the page
            "dexs_missing": self.dexs_missing(),
            "markets_note": self.markets_note(),
        }));
    }

    /// Mids of the markets in the universe (the fast stream also carries spot and other
    /// instruments the terminal does not trade).
    fn push_mids(&self) {
        if !self.page_attached() {
            return;
        }
        let mids: HashMap<&str, f64> = self
            .mids
            .iter()
            .filter(|(coin, _)| self.universe.get(coin).is_some())
            .map(|(coin, mid)| (coin.as_str(), *mid))
            .collect();
        self.push(json!({ "t": "mids", "mids": mids }));
    }

    fn push_markets(&mut self) {
        self.markets_dirty = false;
        self.discovery.push_soon = false;
        self.last_markets_ms = now_ms();
        if !self.page_attached() {
            return;
        }
        let markets: Vec<Value> = self
            .universe
            .markets
            .iter()
            .filter(|m| !m.is_delisted)
            .map(|m| {
                let ctx = m.ctx.unwrap_or_default();
                let spot = m.is_spot();
                // spot pairs are shown by their token names; a perp's coin is its name
                let token = |name: &str| if spot { json!(name) } else { Value::Null };
                json!({
                    "coin": m.coin,
                    "kind": m.kind,
                    "name": if spot { &m.name } else { &m.coin },
                    "base": token(&m.base),
                    "quote": token(&m.quote),
                    // a price carries at most this many decimals less the size decimals
                    "px_max_decimals": m.grid().max_decimals,
                    "carry_perp": m.carry_perp,
                    "dex": m.dex,
                    "hip3": m.is_hip3,
                    "asset_id": m.asset_id,
                    "sz_decimals": m.sz_decimals,
                    "max_leverage": m.max_leverage,
                    "growth_mode": m.growth_mode,
                    "only_isolated": m.only_isolated,
                    "margin_mode": m.margin_mode,
                    "isolated_only": m.is_hip3 && m.isolated_only(),
                    "oi_cap_usd": m.oi_cap_usd,
                    "taker_bps": m.fees.taker * 10_000.0,
                    "maker_bps": m.fees.maker * 10_000.0,
                    "builder_bps": self.fee_stamp_for_tier(FeeTier::of(m.growth_mode)).bps(),
                    "mark": ctx.mark_px,
                    "oracle": ctx.oracle_px,
                    "prev_day": ctx.prev_day_px,
                    "volume": ctx.day_ntl_vlm,
                    "funding": ctx.funding,
                })
            })
            .collect();
        self.push(json!({ "t": "markets", "markets": markets }));
    }

    /// Median spread of a market over the last minute; `None` until 5 s of samples exist.
    fn median_spread(&self, coin: &str) -> Option<f64> {
        let samples = self.spread_samples.get(coin)?;
        if samples.len() < 20 {
            return None;
        }
        let mut sorted: Vec<f64> = samples.iter().copied().collect();
        sorted.sort_by(f64::total_cmp);
        Some(sorted[sorted.len() / 2])
    }

    /// Samples spread, mark - oracle and the depth within +-10 bps for every followed market.
    fn sample_pulse(&mut self, now: u64) {
        let bbo_coins: Vec<String> = self.bbo_subs.iter().cloned().collect();
        for coin in bbo_coins {
            if let Some(spread) = self.books.get(&coin).and_then(|b| b.spread_bps()) {
                let series = self.spread_samples.entry(coin).or_default();
                if series.len() >= 240 {
                    series.pop_front();
                }
                series.push_back(spread);
            }
        }
        self.spread_samples
            .retain(|coin, _| self.bbo_subs.contains(coin));
        let coins: Vec<String> = self.fine_subs.iter().cloned().collect();
        for coin in coins {
            let Some(book) = self.books.get(&coin) else {
                continue;
            };
            let (Some(mid), Some(spread_bps)) = (book.mid(), book.spread_bps()) else {
                continue;
            };
            let (bid_usd, ask_usd) = book.depth_usd_within(0.1).unwrap_or((0.0, 0.0));
            let ctx = self
                .ctxs
                .get(&coin)
                .copied()
                .or_else(|| self.universe.get(&coin).and_then(|m| m.ctx));
            let div_bps = ctx
                .filter(|c| c.oracle_px > 0.0)
                .map(|c| (c.mark_px - c.oracle_px) / c.oracle_px * 10_000.0);
            let point = PulsePoint {
                t: now,
                mid,
                spread_bps,
                div_bps,
                bid_usd,
                ask_usd,
            };
            if coin == self.selected && self.crash.pulse_due() {
                self.push(json!({ "t": "pulse", "coin": coin, "p": point }));
            }
            let series = self.pulse.entry(coin).or_default();
            if series.len() >= PULSE_KEEP {
                series.pop_front();
            }
            series.push_back(point);
        }
    }

    /// The selected market's recent history, for a browser that just connected or switched.
    fn push_pulse_init(&self) {
        let points: Vec<&PulsePoint> = self
            .pulse
            .get(&self.selected)
            .map(|s| s.iter().collect())
            .unwrap_or_default();
        self.push(json!({ "t": "pulse_init", "coin": self.selected, "points": points }));
    }

    fn push_book(&self, book: &L2Book) {
        if !self.page_attached() {
            return;
        }
        let side = |levels: &[hl_core::book::Level]| -> Vec<Value> {
            levels
                .iter()
                .map(|l| json!([px::wire(l.px), px::wire(l.sz), l.n]))
                .collect()
        };
        self.push(json!({
            "t": "book",
            "coin": book.coin,
            "time": book.time_ms,
            "bids": side(&book.bids),
            "asks": side(&book.asks),
        }));
    }

    fn positions_view(&self) -> Vec<PositionView> {
        let mut positions = match self.exec_mode {
            ExecMode::Live => self.live_positions.clone(),
            ExecMode::Paper => {
                let mut positions: Vec<PositionView> = self
                    .paper
                    .positions()
                    .iter()
                    .filter(|(_, p)| !p.szi.is_zero() || p.realized_pnl != 0.0)
                    .map(|(coin, p)| {
                        let mark = self.paper_mark(coin);
                        let size = to_f64(p.szi);
                        let (leverage, _) = self.leverage_of(coin);
                        let notional = mark.map(|m| m * size.abs());
                        PositionView {
                            coin: coin.clone(),
                            szi: px::wire(p.szi),
                            entry_px: p.entry_px,
                            mark_px: mark,
                            notional,
                            upnl: mark
                                .filter(|_| size != 0.0)
                                .map(|m| (m - p.entry_px) * size),
                            realized: Some(p.total()),
                            realized_open: (!p.szi.is_zero()).then(|| p.total() - p.before),
                            margin_used: notional
                                .filter(|_| size != 0.0)
                                .map(|n| n / f64::from(leverage.value.max(1))),
                            liquidation_px: None,
                            leverage: Some(leverage.value),
                            cross: Some(leverage.cross),
                            adl_index: None,
                            adl_rank: None,
                        }
                    })
                    .collect();
                positions.sort_by(|a, b| a.coin.cmp(&b.coin));
                positions
            }
        };
        self.rank_for_adl(&mut positions);
        positions
    }

    fn orders_view(&self) -> Vec<OrderView> {
        let mut orders: Vec<OrderView> = match self.exec_mode {
            ExecMode::Live => self.live_orders.values().cloned().collect(),
            ExecMode::Paper => self
                .paper
                .orders()
                .map(|o| OrderView {
                    oid: o.oid,
                    coin: o.coin.clone(),
                    is_buy: o.is_buy,
                    px: px::wire(o.px),
                    sz: px::wire(o.sz),
                    orig_sz: px::wire(o.orig_sz),
                    owner: owner_of_cloid(Some(&o.cloid.to_hex())),
                    reduce_only: o.reduce_only,
                    t_ms: o.placed_ms,
                    trigger_px: None,
                    tpsl: None,
                    cloid: Some(o.cloid),
                })
                .chain(self.paper.triggers().map(|t| OrderView {
                    oid: t.oid,
                    coin: t.coin.clone(),
                    is_buy: t.is_buy,
                    px: px::wire(t.limit_px),
                    sz: px::wire(t.sz),
                    orig_sz: px::wire(t.sz),
                    owner: owner_of_cloid(Some(&t.cloid.to_hex())),
                    reduce_only: t.reduce_only,
                    t_ms: t.placed_ms,
                    trigger_px: Some(px::wire(t.trigger_px)),
                    tpsl: Some(if t.tpsl == Tpsl::Sl {
                        "sl".into()
                    } else {
                        "tp".into()
                    }),
                    cloid: Some(t.cloid),
                }))
                .collect(),
        };
        // a stop's owner by claim: an adopted one is its adopter's, an unclaimed one is not ours
        self.show_owners(&mut orders);
        orders
    }

    /// Other deployers listing the same underlying, with the reasons one of them may be the
    /// better venue right now.
    fn alternatives_view(&self) -> Vec<Value> {
        let Some(current) = self.universe.get(&self.selected) else {
            return Vec::new();
        };
        let current_spread = self.median_spread(&self.selected);
        self.universe
            .alternatives(&self.selected)
            .into_iter()
            .map(|m| {
                let spread = self.median_spread(&m.coin);
                let ctx = m.ctx.unwrap_or_default();
                let mut better: Vec<String> = Vec::new();
                if m.growth_mode && !current.growth_mode {
                    better.push("growth mode: ~10x lower fees".into());
                }
                if let (Some(s), Some(c)) = (spread, current_spread) {
                    if s < c * 0.8 && c - s >= 0.2 {
                        better.push(format!("median spread {s:.2} vs {c:.2} bps (60 s)"));
                    }
                }
                // Funding is shown, but never called "better": whether a rate helps depends on the
                // side of the position (a long receives negative funding, a short pays it).
                json!({
                    "coin": m.coin, "dex": m.dex, "growth_mode": m.growth_mode,
                    "spread_bps": spread, "funding": ctx.funding, "volume": ctx.day_ntl_vlm, "mark": ctx.mark_px,
                    "taker_bps": m.fees.taker * 10_000.0, "maker_bps": m.fees.maker * 10_000.0,
                    "same_collateral": m.collateral_token == current.collateral_token,
                    "better": better,
                })
            })
            .collect()
    }

    fn push_state(&self, now: u64) {
        if !self.page_attached() {
            return;
        }
        // a task on a spot pair: its events name the pair as the desk does
        let spot = |coin: &str| self.universe.get(coin).is_some_and(|m| m.is_spot());
        let chases: Vec<_> = self
            .chases
            .values()
            .rev()
            .map(|c| {
                let mut snapshot = c.snapshot();
                if spot(c.coin()) {
                    self.show_events(&mut snapshot.events, &mut snapshot.reason);
                }
                snapshot
            })
            .collect();
        let pairs: Vec<Value> = self
            .pairs
            .values()
            .rev()
            .map(|p| self.pair_view(p, p.snapshot()))
            .collect();
        let ladders = self.ladders_view();
        let positions = self.positions_view();
        let (mut long_usd, mut short_usd, mut open) = (0.0, 0.0, 0);
        for position in &positions {
            let size = position.szi.parse::<f64>().unwrap_or(0.0);
            let notional = position.notional.unwrap_or(0.0).abs();
            if size > 0.0 {
                long_usd += notional;
                open += 1;
            } else if size < 0.0 {
                short_usd += notional;
                open += 1;
            }
        }
        let (totals, shield) = self.savings_totals();
        let scorecard = Scorecard::build(
            &totals,
            &shield,
            &self.markout.stats(),
            self.stats.builder_fees_usd,
            self.stats.fills,
            self.stats.volume_usd,
        )
        .with_twap(&self.twap_totals())
        .with_makers(&self.maker_tally);
        let (savings, retreats, confirmed) = (totals.saved_usd, shield.retreats, shield.confirmed);
        let selected = self.universe.get(&self.selected);
        let ctx = self
            .ctxs
            .get(&self.selected)
            .copied()
            .or_else(|| selected.and_then(|m| m.ctx));
        let (leverage, leverage_source) = self.leverage_of(&self.selected);
        let leverage_source = self.leverage_source_shown(leverage_source);
        let (shown_equity, shown_free) = self.shown_money();
        let mut message = json!({
            "t": "state",
            "now": now,
            "uptime_ms": now.saturating_sub(self.started_ms),
            "ws": { "connected": self.ws_connected, "rtt_ms": self.ws_rtt_ms, "reconnects": self.ws_reconnects },
            "api_rtt_ms": self.api_rtt_ms,
            "selected": {
                "coin": self.selected,
                "ctx": ctx.map(|c| json!({
                    "mark": c.mark_px, "oracle": c.oracle_px, "mid": c.mid_px, "funding": c.funding,
                    "div_pct": c.oracle_divergence_pct(), "open_interest": c.open_interest,
                })),
                "reduce_only": self.reduce_only.contains(&self.selected),
                "alternatives": self.alternatives_view(),
                "isolated_only": selected.is_some_and(|m| m.is_hip3 && m.isolated_only()),
                "oi_cap_usd": selected.and_then(|m| m.oi_cap_usd),
                // who lists it, whether its base market looks closed, the spread against the usual
                "hip3": self.hip3_view(&self.selected, now),
                // leverage and margin mode: the account's (live), this session's (paper) or the default
                "leverage": {
                    "value": leverage.value,
                    "cross": leverage.cross,
                    "source": leverage_source,
                    "max": selected.map(|m| m.max_leverage.max(1)),
                    "cross_allowed": !selected.is_some_and(|m| m.isolated_only()),
                },
            },
            "dms": {
                "enabled": self.dms.enabled,
                "armed": self.dms.armed_until.is_some(),
                "until_ms": self.dms.armed_until,
                "simulated": self.dms.simulated,
                "renewals": self.dms.renewals,
                "error": self.dms.error,
                "unavailable": self.dms.unavailable,
                // true of every account, whatever the switch's state right now
                "requirement": DMS_REQUIREMENT,
                // an exchange stop is managed: the switch stays off so it cannot cancel it
                "held_for_stop": (self.stops_active() && self.active_engine_count() > 0)
                    || (self.dms.enabled && self.bot_stop_rests().is_some()),
            },
            "exposure": {
                "long_usd": long_usd,
                "short_usd": short_usd,
                "net_usd": long_usd - short_usd,
                "gross_usd": long_usd + short_usd,
                "positions": open,
            },
            "session": {
                "savings_usd": savings,
                "fills": self.stats.fills,
                "volume_usd": self.stats.volume_usd,
                "fees_usd": self.stats.fees_usd,
                "builder_fees_usd": self.stats.builder_fees_usd,
                "orders_sent": self.stats.orders_sent,
                "account_value": shown_equity,
                "withdrawable": shown_free,
                "rate_used": self.rate_used,
                "rate_cap": self.rate_cap,
                "modify_strips_builder": self.modify_strips_builder,
                "toxic_retreats": retreats,
                "retreats_confirmed": confirmed,
                "scorecard": scorecard,
                "fills_journal": self.fill_journal.len(),
            },
            "account": {
                "mode": self.account_mode,
                "mode_label": self.balance.as_ref().map(|b| b.effective).unwrap_or(self.account_mode).label(),
                "balance": self.balance,
            },
            "chases": chases,
            "pairs": pairs,
            "ladders": ladders,
            "icebergs": self.icebergs_view(),
            "recording": self.recorder.status(),
            "price_alerts": self.price_alerts,
            "reference": self.reference_view(now),
            "micro": self.micro_view(now),
            "tilt": self.tilt_view(now),
            // the Smart Makers that are a CHASE EXIT (reduce-only, passive to the end)
            "chase_exits": self.chase_exits_view(),
            "news": self.news_view(),
            "keep_awake": self.keep_awake.view(),
            "pulse": self.pulse_view(now),
            "reference_contacted": hl_core::endpoints::reference_hosts_contacted(),
            "reverses": self.reverses_view(),
            "routers": self.routers.values().rev().map(|r| r.snapshot()).collect::<Vec<_>>(),
            "twaps": self.twaps.values().rev().map(|t| t.snapshot()).collect::<Vec<_>>(),
            "entries": self.entries_view(),
            "protectors": self.protectors.values().map(|p| p.snapshot()).collect::<Vec<_>>(),
            "stops": self.brackets.values().map(|b| b.snapshot()).collect::<Vec<_>>(),
            "stale": self.followed_markets().into_iter().filter_map(|c| self.staleness(&c, now).map(|r| (c, r))).collect::<HashMap<_, _>>(),
            "feed": { "connected": self.ws_connected, "silent_ms": now.saturating_sub(self.last_ws_rx_ms), "reconnects": self.ws_reconnects },
            "rate_guard": self.rate_guard_view(now),
            "one_click": self.one_click,
            "contacted_hosts": hl_core::endpoints::contacted_hosts(),
            "guard": self.guard.snapshot(),
            "orders": self.orders_for_ui(),
            "positions": positions,
            "spot": self.spot_wallet(),
            "exec_log": self.exec_log.iter().rev().take(STATE_EXEC_LOG).collect::<Vec<_>>(),
            "alerts": self.alerts.iter().rev().take(20).collect::<Vec<_>>(),
        });
        // (added here: the macro above is at its recursion limit)
        message["session"]["fee_savings_usd"] = json!(self.stats.fee_savings.value());
        message["crash_mode"] = self.crash.view();
        message["anti_snipe"] = self.anti_snipe.view(now);
        message["panic"] = self.panic.view();
        message["flatten"] = self.flatten_view(now);
        message["feed_watchdog"] = self.watchdog.view(now, &self.beacon);
        message["clock_skew_ms"] = json!(self.clock_skew_ms);
        message["expires_after"] = self.expiry_view(now);
        message["startup"] = json!(self.startup);
        message["agent_invalid"] = json!(self.agent_gone_ms.is_some());
        // the leaderboard host Top traders opened, if it did (outside the macro above: it is at the
        // limit of what `json!` expands)
        message["leaderboard_contacted"] = json!(hl_core::endpoints::leaderboard_hosts_contacted());
        message["proposals"] = self.proposals_view(now);
        self.state_v120(&mut message, now);
        self.push(message);
    }
}

#[path = "core_v120.rs"]
mod v120;

#[path = "core_v121.rs"]
mod v121;

#[path = "core_v122.rs"]
mod v122;
pub(crate) use v122::{AGENT_NOT_APPROVED, FLATTEN_REPLY_WAIT_MS, STARTING_UP};

#[path = "core_feed.rs"]
mod ctx_feed;

#[path = "core_start_market.rs"]
mod start_market;
use start_market::{START_BOOK_GRACE_MS, START_MARKETS};

#[path = "core_discovery.rs"]
mod discovery_desk;

#[path = "core_candles.rs"]
mod candle_watches;
use candle_watches::{CandleWatches, StreamChange};

#[path = "core_tasks.rs"]
mod tasks;

#[path = "core_savings.rs"]
mod fee_savings;

#[path = "core_protect.rs"]
mod protect;

#[path = "core_entry.rs"]
mod entries;
pub use entries::EntryParams;

#[path = "core_iceberg.rs"]
mod icebergs;
pub use icebergs::IcebergParams;

#[path = "core_reverse.rs"]
mod reverses;
pub use reverses::ReverseParams;

#[path = "core_close.rs"]
mod closes;
pub use closes::{ChaseCloseParams, ChaseExitParams};

#[path = "core_ladder.rs"]
mod ladder_moves;
pub use ladder_moves::LadderMoveParams;

#[path = "core_plan.rs"]
mod plans;
pub use plans::OrderPlanParams;

#[path = "core_pair_stats.rs"]
mod pair_desk;
pub use pair_desk::KeptStats;

#[path = "core_stress.rs"]
mod stress_desk;

#[path = "core_reference.rs"]
mod reference_desk;

#[path = "core_pulse.rs"]
mod pulse_desk;

#[path = "core_hip3.rs"]
mod hip3_desk;

#[path = "core_disk.rs"]
mod disk_desk;
#[path = "core_tilt.rs"]
mod tilt_desk;

#[path = "core_market.rs"]
mod market_orders;
pub use market_orders::{LimitOrderParams, MarketOrderParams};

#[path = "core_dossier.rs"]
mod dossier_desk;
pub use dossier_desk::{AlertNextParams, DossierParams, DossierPart};

#[path = "core_breakeven.rs"]
mod breakeven_desk;
#[path = "core_fill_history.rs"]
mod fill_history_desk;
pub use fill_history_desk::HistoryRead;

#[path = "core_xray.rs"]
mod xray_desk;
pub use xray_desk::XrayWatchParams;

#[path = "core_toptraders.rs"]
mod top_desk;
pub use top_desk::TopTradersParams;

#[path = "core_toplive.rs"]
mod top_live_desk;

#[path = "core_micro.rs"]
mod micro_desk;

#[path = "core_rules.rs"]
mod rules_desk;

#[path = "core_crash.rs"]
mod crash_desk;
pub use crash_desk::CrashOverride;

#[path = "core_flatten.rs"]
mod flatten_desk;
pub use flatten_desk::{FlattenConfig, FlattenMode};

#[path = "core_snipe.rs"]
mod snipe_desk;

#[path = "core_panic.rs"]
mod panic_desk;
pub use panic_desk::PanicSnapshot;
#[cfg(test)]
pub(crate) use panic_desk::BEACON_COIN;
pub(crate) use panic_desk::PANIC_BARRIER;

tokio::task_local! {
    /// The panic epoch a request of the automation API was admitted in (set by its gate): what
    /// the request then asks of the desk carries it, however long its handler takes.
    pub(crate) static ADMITTED_EPOCH: u64;
}

#[path = "core_news.rs"]
mod news_desk;
pub use news_desk::NewsParams;

#[path = "core_mcp.rs"]
mod mcp_desk;

#[path = "core_theme.rs"]
mod theme_desk;
pub use theme_desk::ThemeOp;

#[path = "core_proposals.rs"]
mod proposals_desk;
pub use proposals_desk::{
    clean_text, LookKind, LookParams, McpProposalOp, Origin, ProposalMethod, ProposalOp,
    ProposalSource, ProposeParams, ScriptAsk, ScriptProposalOp, ScriptSize, CLIENT_MAX_CHARS,
    EXPIRED as PROPOSAL_EXPIRED, MAX_TTL_S as MAX_PROPOSAL_TTL_S, NO_SUCH_PROPOSAL,
};

#[path = "core_accounts.rs"]
mod accounts_desk;
#[path = "core_cost.rs"]
mod cost_desk;
#[path = "core_decision.rs"]
mod decision_desk;
#[path = "core_estimate.rs"]
mod estimate_desk;
#[path = "core_journal_gap.rs"]
mod journal_gap_desk;
#[path = "core_priority.rs"]
mod priority_desk;
#[path = "core_queue_fit.rs"]
mod queue_fit_desk;
#[path = "core_today.rs"]
mod today_desk;
pub use today_desk::{day_start_ms, TodayRow};
#[path = "core_bot_asks.rs"]
mod bot_asks_desk;
#[path = "core_bot_cost_table.rs"]
mod bot_cost_table_desk;
#[path = "core_bot_costs.rs"]
mod bot_costs_desk;
#[path = "core_bot_doubt.rs"]
mod bot_doubt_desk;
#[path = "core_bot_excess.rs"]
mod bot_excess_desk;
#[path = "core_bot_ledger.rs"]
mod bot_ledger_desk;
#[path = "core_bot_leftovers.rs"]
mod bot_leftovers_desk;
#[path = "core_bot_memory.rs"]
mod bot_memory_desk;
#[path = "core_bot_oversize.rs"]
mod bot_oversize_desk;
#[path = "core_bot_quit.rs"]
mod bot_quit_desk;
#[path = "core_bot_rests.rs"]
mod bot_rests_desk;
#[path = "core_bot_safety.rs"]
mod bot_safety_desk;
#[path = "core_bot_wall.rs"]
mod bot_wall_desk;
#[path = "core_bot_works.rs"]
mod bot_works_desk;
#[path = "core_order_fate.rs"]
mod order_fate_desk;
#[path = "core_pair_legs.rs"]
mod pair_legs_desk;
pub(crate) use bot_asks_desk::NOT_SERVED;
#[path = "core_fee_tier.rs"]
mod fee_desk;
#[path = "core_l2.rs"]
mod l2_desk;
pub use accounts_desk::{AccountGlance, SubAccount};
#[path = "core_bot_candles.rs"]
mod bot_candles;
#[path = "core_bot_funding.rs"]
mod bot_funding;
#[path = "core_bots.rs"]
mod bots_desk;
pub(crate) use bots_desk::{BUDGET_MARK, KERF_EVENTS};
#[path = "core_intents.rs"]
mod intents_desk;
#[cfg(test)]
pub use intents_desk::PAUSE_FILE;
pub use intents_desk::{ExtFlags, ExtRef, IntentTag};
pub(crate) use intents_desk::{
    BOTS_PAUSED, CLIENT_ID_CONFLICT, NOT_SENT, NO_SUCH_INTENT, PERSON_ONLY,
};

#[path = "core_alerts.rs"]
mod alerts;
pub use alerts::{AlertParams, AlertWay, PriceAlert};

#[path = "core_bulk.rs"]
mod bulk;
pub use bulk::{BasketLeg, BasketParams, BulkAction, BulkParams};

#[path = "core_weekend.rs"]
mod weekend;

#[path = "core_spot.rs"]
mod spot_desk;

#[path = "core_levels.rs"]
mod levels;

// What a core read at its start, for the core started after it in this process.
#[path = "core_handover.rs"]
mod handover;

#[path = "core_funding.rs"]
mod funding_desk;

// A desk among several, and its part in copy trading.
#[path = "core_copy.rs"]
mod copy_desk;
#[path = "core_strategy_stop.rs"]
mod strategy_stop_desk;

// `expiresAfter` on ordinary placements only, and the clock it is measured in.
#[path = "core_expiry.rs"]
mod expiry_desk;

// The order check at the door of `exec`: no price or size that is not above zero is sent.
#[path = "core_numbers.rs"]
mod numbers;
use numbers::ORDER_CHECK;

// The leverage a margin estimate counts at: the account's, or "unread" (never a flat 10x).
#[path = "core_margin.rs"]
mod margin_desk;
#[path = "core_paper_rules.rs"]
mod paper_rules;
#[cfg(test)]
#[path = "core_paper_rules_tests.rs"]
mod paper_rules_tests;

#[path = "core_script.rs"]
pub(crate) mod script_data;
pub use copy_desk::{
    CopyFill, CopyOrderParams, FollowOrder, COPIED_CLOSE_OWED, MAX_COPY_SLIPPAGE_BPS,
    OPEN_UNDER_MIN,
};
pub use tasks::{chart_level_check, usd_from_margin, MoveKind, TwapParams};

/// Synthetic markets for offline runs: half validator perps, half HIP-3 growth-mode markets.
pub(crate) fn synthetic_markets(count: usize) -> Vec<hip3::Market> {
    (0..count)
        .map(|i| {
            let hip3 = i % 2 == 1;
            let coin = if hip3 {
                format!("xyz:SOAK{i}")
            } else {
                format!("SOAK{i}")
            };
            let px = 10.0 + i as f64 * 7.3;
            hip3::Market {
                kind: hip3::MarketKind::Perp,
                name: coin.clone(),
                base: String::new(),
                quote: String::new(),
                base_full_name: None,
                carry_perp: None,
                coin,
                dex: if hip3 { "xyz".into() } else { String::new() },
                dex_index: u32::from(hip3),
                index_in_meta: i as u32,
                asset_id: if hip3 { 110_000 + i as u32 } else { i as u32 },
                sz_decimals: 2,
                max_leverage: 20,
                is_hip3: hip3,
                only_isolated: false,
                margin_mode: None,
                is_delisted: false,
                growth_mode: hip3,
                deployer_fee_scale: 1.0,
                collateral_token: 0,
                fees: hip3::FeeRates {
                    taker: if hip3 { 0.00009 } else { 0.00045 },
                    maker: if hip3 { 0.00003 } else { 0.00015 },
                },
                ctx: Some(AssetCtx {
                    mark_px: px,
                    oracle_px: px,
                    mid_px: Some(px),
                    day_ntl_vlm: 5_000_000.0,
                    prev_day_px: px,
                    ..AssetCtx::default()
                }),
                oi_cap_usd: None,
            }
        })
        .collect()
}

/// A paper-mode core with no network behind it, its message queue, and a UI receiver.
fn offline_core(
    markets: usize,
) -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (tx, rx) = mpsc::unbounded_channel();
    let (ui, ui_rx) = broadcast::channel(4_096);
    let client =
        Arc::new(HlClient::new(Network::Mainnet).expect("an HTTP client can be built offline"));
    let links = Links {
        tx,
        ui,
        client,
        ws: WsClient::detached(),
        ws_coarse: WsClient::detached(),
        ws_radar: WsClient::detached(),
        ext: ExtLink::detached(),
    };
    let mut core = new_core(
        Config::default(),
        Network::Mainnet,
        ExecMode::Paper,
        ExecMode::Paper,
        Vec::new(),
        None,
        None,
        Vec::new(),
        links,
    );
    core.offline = true;
    core.ws_connected = true;
    core.radar_connected = true;
    core.universe = Universe::from_markets(synthetic_markets(markets));
    core.rebuild_radar();
    core.selected = core.universe.markets[1].coin.clone();
    core.tape.follow(&core.selected.clone());
    (core, rx, ui_rx)
}

/// A paper-mode core with no network behind it, running as a task on the current runtime, with
/// live-looking books on its first markets (tests of the local APIs).
#[cfg(test)]
pub(crate) fn spawn_offline(ext: ExtLink) -> CoreHandle {
    let (core, rx, _ui) = offline_core(8);
    run_offline(core, rx, ext)
}

/// What `spawn` makes for a config, network and mode, with no network behind it: the config's
/// active account on that network, its saved accounts, the browser channel given. Live is never
/// available offline, so it runs in paper mode whatever was asked (tests of what a switch of
/// account, network or mode leaves behind).
#[cfg(test)]
pub(crate) fn spawn_offline_as(
    cfg: Config,
    network: Network,
    requested_mode: ExecMode,
    ui: UiTx,
    ext: ExtLink,
) -> Result<CoreHandle, String> {
    let (tx, rx) = mpsc::unbounded_channel();
    let client = Arc::new(HlClient::new(network).map_err(|e| e.to_string())?);
    let links = Links {
        tx,
        ui,
        client,
        ws: WsClient::detached(),
        ws_coarse: WsClient::detached(),
        ws_radar: WsClient::detached(),
        ext: ExtLink::detached(),
    };
    let (user, accounts) = (cfg.account_address(network), cfg.accounts(network));
    let blockers = vec!["offline test core".to_string()];
    // A test config without a folder of its own writes no journal into the working directory.
    let journal = cfg
        .path
        .is_absolute()
        .then(|| journal_path(&cfg, network, ExecMode::Paper, user));
    let mut core = new_core(
        cfg,
        network,
        ExecMode::Paper,
        requested_mode,
        blockers,
        user,
        None,
        accounts,
        links,
    );
    core.journal =
        journal.map(|path| crate::journal::Journal::open(path, crate::journal::JOURNAL_LIMIT));
    core.offline = true;
    core.ws_connected = true;
    core.radar_connected = true;
    core.universe = Universe::from_markets(synthetic_markets(8));
    core.rebuild_radar();
    core.selected = core.universe.markets[1].coin.clone();
    core.tape.follow(&core.selected.clone());
    let mut handle = run_offline(core, rx, ext);
    handle.network = network;
    handle.requested_mode = requested_mode;
    Ok(handle)
}

#[cfg(test)]
fn run_offline(mut core: Core, rx: mpsc::UnboundedReceiver<CoreMsg>, ext: ExtLink) -> CoreHandle {
    core.rules = RuleEngine::new(ext.set.rules());
    core.ext = ext.tx;
    core.ext_set = ext.set;
    core.ext_flags = ext.flags;
    let coins: Vec<(String, f64)> = core
        .universe
        .markets
        .iter()
        .take(4)
        .map(|m| (m.coin.clone(), m.ctx.map(|c| c.mark_px).unwrap_or(100.0)))
        .collect();
    for (step, (coin, mid)) in coins.iter().enumerate() {
        core.on_ws(WsEvent::Book(synthetic_book(coin, *mid, step as u64)));
    }
    let tx = core.tx.clone();
    let copy = core.copy_tx.clone();
    let epoch = core.panic.epoch.clone();
    // the handle says what the core says: a switch answers why this desk cannot go LIVE
    let live_blockers = core.live_blockers.clone();
    let task = tokio::spawn(core.run(rx));
    // Keep the market data fresh (the stale-data guard would otherwise hold the engines).
    let feed = tx.clone();
    tokio::spawn(async move {
        for step in 1u64.. {
            tokio::time::sleep(Duration::from_millis(400)).await;
            for (coin, mid) in &coins {
                let message = WsMessage {
                    event: WsEvent::Book(synthetic_book(coin, *mid, step)),
                    recv_at: Instant::now(),
                };
                if feed.send(CoreMsg::Ws(message)).is_err() {
                    return;
                }
            }
        }
    });
    CoreHandle {
        tx,
        network: Network::Mainnet,
        exec_mode: ExecMode::Paper,
        requested_mode: ExecMode::Paper,
        live_blockers,
        copy,
        epoch,
        task: Some(task),
    }
}

/// Delivers everything the core queued for itself (order acknowledgements, paper fills).
/// A fee rate after the referral discount, in bps: the discount takes off fees, never rebates.
fn referred_bps(rate: f64, referral_discount: f64) -> f64 {
    let rate = if rate > 0.0 {
        rate * (1.0 - referral_discount)
    } else {
        rate
    };
    rate * 10_000.0
}

/// `map[key] = value` without allocating the key again when it is already there (the maps keyed
/// by market are written on every book update).
fn upsert<V>(map: &mut HashMap<String, V>, key: &str, value: V) {
    match map.get_mut(key) {
        Some(slot) => *slot = value,
        None => {
            map.insert(key.to_string(), value);
        }
    }
}

fn pump(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
}

fn synthetic_book(coin: &str, mid: f64, step: u64) -> L2Book {
    let tick = 0.01;
    let wobble = ((step % 7) as f64 - 3.0) * tick;
    let levels = |side: f64| -> Vec<Value> {
        (0..20)
            .map(|k| {
                let px = mid + wobble + side * (tick * (k as f64 + 1.0));
                json!({ "px": format!("{px:.2}"), "sz": format!("{:.2}", 5.0 + ((step + k) % 11) as f64), "n": 1 + (k % 3) })
            })
            .collect()
    };
    L2Book::from_wire(json!({ "coin": coin, "time": step, "levels": [levels(-1.0), levels(1.0)] }))
        .expect("synthetic book")
}

#[cfg(test)]
#[path = "core_start_market_tests.rs"]
mod start_market_tests;

#[cfg(test)]
#[path = "core_bots_tests.rs"]
mod core_bots_tests;
#[cfg(test)]
#[path = "core_urgency_tests.rs"]
mod core_urgency_tests;

#[cfg(test)]
#[path = "core_feed_tests.rs"]
mod feed_tests;

#[cfg(test)]
#[path = "mock_carry_leverage_tests.rs"]
mod mock_carry_leverage_tests;

#[cfg(test)]
#[path = "mock_expiry_tests.rs"]
mod mock_expiry_tests;

#[cfg(test)]
#[path = "mock_priority_tests.rs"]
mod mock_priority_tests;

#[cfg(test)]
#[path = "mock_margin_tests.rs"]
mod mock_margin_tests;

#[cfg(test)]
#[path = "core_fuzz_tests.rs"]
mod fuzz_tests;

#[cfg(test)]
#[path = "core_fill_history_tests.rs"]
mod fill_history_tests;

#[cfg(test)]
#[path = "core_exit_tests.rs"]
mod exit_tests;

#[cfg(test)]
#[path = "core_task_tests.rs"]
mod task_tests;

#[cfg(test)]
#[path = "core_regression_tests.rs"]
mod regression_tests;

#[cfg(test)]
#[path = "mock_exchange_tests.rs"]
mod mock_exchange_tests;

#[cfg(test)]
#[path = "mock_chaos_tests.rs"]
mod mock_chaos_tests;

#[cfg(test)]
#[path = "mock_faults_tests.rs"]
mod mock_faults_tests;

#[cfg(test)]
#[path = "core_live_probe.rs"]
pub(crate) mod live_probe;

#[cfg(test)]
#[path = "mock_copy_tests.rs"]
mod mock_copy_tests;

#[cfg(all(test, target_os = "linux"))]
#[path = "mock_sockets_tests.rs"]
mod mock_sockets_tests;

#[cfg(test)]
#[path = "mock_v113_tests.rs"]
mod mock_v113_tests;

#[cfg(test)]
#[path = "core_v113_tests.rs"]
mod core_v113_tests;

#[cfg(test)]
#[path = "mock_v114_tests.rs"]
mod mock_v114_tests;

#[cfg(test)]
#[path = "core_v114_tests.rs"]
mod core_v114_tests;

#[cfg(test)]
#[path = "mock_bot_restart_tests.rs"]
mod mock_bot_restart_tests;

#[cfg(test)]
#[path = "c2_walk_tests.rs"]
mod c2_walk_tests;

#[cfg(test)]
#[path = "core_bot_asks_tests.rs"]
mod core_bot_asks_tests;
#[cfg(test)]
#[path = "core_bot_costs_tests.rs"]
mod core_bot_costs_tests;
#[cfg(test)]
#[path = "core_bot_ledger_tests.rs"]
mod core_bot_ledger_tests;
#[cfg(test)]
#[path = "core_bot_safety_tests.rs"]
mod core_bot_safety_tests;
#[cfg(test)]
#[path = "core_bot_wall_tests.rs"]
mod core_bot_wall_tests;
#[cfg(test)]
#[path = "core_bot_works_tests.rs"]
mod core_bot_works_tests;

#[cfg(test)]
#[path = "mock_v120_tests.rs"]
mod mock_v120_tests;

#[cfg(test)]
#[path = "core_v120_tests.rs"]
mod core_v120_tests;

#[cfg(test)]
#[path = "mock_v121_tests.rs"]
mod mock_v121_tests;

#[cfg(test)]
#[path = "mock_rc7_tests.rs"]
mod mock_rc7_tests;

#[cfg(test)]
#[path = "mock_v122_tests.rs"]
mod mock_v122_tests;

#[cfg(test)]
#[path = "core_v121_tests.rs"]
mod core_v121_tests;

#[cfg(test)]
#[path = "core_v122_tests.rs"]
mod core_v122_tests;

#[cfg(test)]
#[path = "core_v123_record_tests.rs"]
mod core_v123_record_tests;

#[cfg(test)]
#[path = "core_v123_start_tests.rs"]
mod core_v123_start_tests;

#[cfg(test)]
#[path = "core_discovery_tests.rs"]
mod core_discovery_tests;

#[cfg(test)]
#[path = "mock_discovery_tests.rs"]
mod mock_discovery_tests;

#[cfg(test)]
#[path = "core_flatten_read_tests.rs"]
mod core_flatten_read_tests;
#[cfg(test)]
#[path = "core_held_now_tests.rs"]
mod core_held_now_tests;
#[cfg(test)]
#[path = "mock_connect_tests.rs"]
mod mock_connect_tests;

#[cfg(test)]
#[path = "core_busy_minute_tests.rs"]
mod core_busy_minute_tests;
#[cfg(test)]
#[path = "core_look_again_tests.rs"]
mod core_look_again_tests;
#[cfg(test)]
#[path = "core_queued_tests.rs"]
mod core_queued_tests;
#[cfg(test)]
#[path = "core_stops_by_fill_tests.rs"]
mod core_stops_by_fill_tests;
#[cfg(test)]
#[path = "core_stops_review2_tests.rs"]
mod core_stops_review2_tests;
#[cfg(test)]
#[path = "core_stops_review3_tests.rs"]
mod core_stops_review3_tests;
#[cfg(test)]
#[path = "core_stops_review_tests.rs"]
mod core_stops_review_tests;

#[cfg(test)]
#[path = "core_theme_tests.rs"]
mod core_theme_tests;

#[cfg(test)]
#[path = "unified_account_tests.rs"]
mod unified_account_tests;

#[cfg(test)]
#[path = "mock_engine_tests.rs"]
mod mock_engine_tests;

#[cfg(test)]
#[path = "mock_xray_tests.rs"]
mod mock_xray_tests;

#[cfg(test)]
#[path = "mock_top_traders_tests.rs"]
mod mock_top_traders_tests;

#[cfg(test)]
#[path = "mock_top_live_tests.rs"]
mod mock_top_live_tests;

#[cfg(test)]
#[path = "mock_strategy_tests.rs"]
mod mock_strategy_tests;

#[cfg(test)]
#[path = "mock_fee_tier_tests.rs"]
mod mock_fee_tier_tests;

#[cfg(test)]
#[path = "mock_subaccount_tests.rs"]
mod mock_subaccount_tests;

#[cfg(test)]
#[path = "panics_review_tests.rs"]
mod panics_review_tests;

#[cfg(test)]
#[path = "mock_intent_tests.rs"]
mod mock_intent_tests;

#[cfg(test)]
#[path = "core_intent_tests.rs"]
mod intent_tests;

#[cfg(test)]
#[path = "core_mainnet_math_tests.rs"]
mod mainnet_math_tests;

#[cfg(test)]
#[path = "gate_numbers_tests.rs"]
mod gate_numbers_tests;

#[cfg(test)]
#[path = "audit130_tests.rs"]
mod audit130_tests;

#[cfg(test)]
#[path = "core_worth_tests.rs"]
mod core_worth_tests;

#[cfg(test)]
#[path = "audit130b_engines_tests.rs"]
mod audit130b_engines_tests;

#[cfg(test)]
#[path = "audit130b_limits_tests.rs"]
mod audit130b_limits_tests;

#[cfg(test)]
#[path = "audit130b_mock_tests.rs"]
mod audit130b_mock_tests;

#[cfg(test)]
#[path = "core_pair_by_hand_tests.rs"]
mod core_pair_by_hand_tests;

#[cfg(test)]
#[path = "audit130c_tests.rs"]
mod audit130c_tests;
#[cfg(test)]
#[path = "audit130d_tests.rs"]
mod audit130d_tests;
#[cfg(test)]
#[path = "audit130e_tests.rs"]
mod audit130e_tests;
#[cfg(test)]
#[path = "audit130f_tests.rs"]
mod audit130f_tests;
#[cfg(test)]
#[path = "core_bot_exit_tests.rs"]
mod core_bot_exit_tests;
#[cfg(test)]
#[path = "core_bot_leftovers_tests.rs"]
mod core_bot_leftovers_tests;
#[cfg(test)]
#[path = "core_bot_oversize_tests.rs"]
mod core_bot_oversize_tests;
#[cfg(test)]
#[path = "core_bot_two_tests.rs"]
mod core_bot_two_tests;
#[cfg(test)]
#[path = "core_cancel_word_tests.rs"]
mod core_cancel_word_tests;
#[cfg(test)]
#[path = "core_missing_tests.rs"]
mod core_missing_tests;
#[cfg(test)]
#[path = "core_pair_legs_tests.rs"]
mod core_pair_legs_tests;

/// What a soak run measured.
#[derive(Debug, Clone, Serialize)]
pub struct SoakReport {
    pub ticks: usize,
    /// time to process one market-data update through the whole core (engines, guard, radar,
    /// paper exchange, UI push), in nanoseconds
    pub p50_ns: u64,
    pub p99_ns: u64,
    pub max_ns: u64,
    pub first_decile_avg_ns: u64,
    pub last_decile_avg_ns: u64,
    /// average per tenth of the run, first to last
    pub decile_avg_ns: Vec<u64>,
    /// the reference job's average time in the same tenths
    pub decile_ref_ns: Vec<u64>,
    pub requotes: u64,
    pub fills: u64,
    /// sizes of the core's buffers at the end (all bounded)
    pub exec_log: usize,
    pub alerts: usize,
    pub seen_tids: usize,
    pub books: usize,
    pub pulse_points: usize,
    /// the routed run: fills of the Passive TWAP and of the split order, exchange stop moves by
    /// the position protector, routed tasks left in the list
    pub twap_fills: u64,
    pub split_fills: u64,
    pub stop_moves: u64,
    pub routed_tasks: usize,
    /// the tape of the selected market: prints, delta buckets, remembered trade ids (all bounded)
    pub tape: (usize, usize, usize),
    /// the journal written during the run: both files' bytes, the limit of one file, records
    /// dropped, and the records a read finds
    pub journal_bytes: u64,
    pub journal_limit: u64,
    pub journal_dropped: u64,
    pub journal_records: u64,
}

/// Runs `ticks` synthetic market-data updates through an offline core with live engines: a
/// The soak's yardstick: a small hash-map and JSON job, the same kind of work as a tick.
fn reference_job_ns() -> u64 {
    let started = Instant::now();
    let mut map: HashMap<u64, u64> = HashMap::with_capacity(256);
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    for i in 0..200u64 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        *map.entry(x % 512).or_default() += i;
    }
    let text = json!({ "n": map.len(), "x": x, "px": "141.65", "sz": "7.059" }).to_string();
    std::hint::black_box(text);
    started.elapsed().as_nanos() as u64
}

/// Smart Maker per followed market re-quoting on every move, paper fills, the radar on 80
/// markets. `checkpoint` is called every tenth of the run (for memory sampling).
pub fn soak(ticks: usize, checkpoint: impl FnMut(usize)) -> SoakReport {
    soak_with(ticks, false, checkpoint)
}

/// The soak with the routed engines on top: a Passive TWAP in catch-up mode, a Smart Maker split
/// across two deployers (each restarted when it finishes) and a trailing stop on a position.
pub fn soak_routed(ticks: usize, checkpoint: impl FnMut(usize)) -> SoakReport {
    soak_with(ticks, true, checkpoint)
}

/// Starts (or restarts) the routed part of the soak: tasks that finished are replaced, so the
/// run keeps placing, splitting and pruning for its whole length.
fn soak_routed_tasks(core: &mut Core, twap_coin: &str, split_coin: &str) {
    if !core.twaps.values().any(|t| !t.is_terminal()) {
        let params = TwapParams {
            far_px: None,
            leave_rest: false,
            coin: twap_coin.to_string(),
            is_buy: true,
            usd: Some(2_000.0),
            size: None,
            duration_min: 1.0,
            slice_interval_s: Some(5.0),
            randomize: true,
            price_guard: None,
            mode: hl_engines::passive_twap::SliceMode::CatchUp,
            max_spread_bps: None,
            split: false,
            offset_ticks: 0,
            max_chase_bps: 10_000.0,
            shield_enabled: Some(true),
            exchange_stop: None,
            adaptive: None,
        };
        let _ = core.on_api(ApiRequest::TwapStart(params));
    }
    if !core.routers.values().any(|r| !r.is_terminal()) {
        let params = ChaseParams {
            coin: split_coin.to_string(),
            is_buy: true,
            usd: Some(600.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: 10_000.0,
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: Some(50),
            shield_enabled: Some(true),
            exchange_stop: None,
            stealth: false,
            split: true,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        let _ = core.on_api(ApiRequest::ChaseStart(params));
    }
}

/// The soak's journal file rotates at this size: many times over a run.
const SOAK_JOURNAL_LIMIT: u64 = 256 * 1024;

/// The routed soak stands still this long after every tenth of its updates. Its engines share the
/// desk's rate guard, which refills on the wall clock (4 requests a second), while the run itself
/// goes as fast as the machine and asks for far more: the bucket is empty for the whole run, every
/// engine backs off (up to 10 s between tries), and whether the split order ever gets a request
/// through is luck - never in most runs of an optimized build (under ten seconds in all), and not
/// in some of a debug build either. In the pause the bucket fills, so each tenth starts with a
/// request for every engine that is due, whatever the machine. No tick's time includes a pause.
const SOAK_ROUTED_PAUSE_MS: u64 = 2_500;

/// The desk of a soak starts as one that has worked for hours: the execution log and the pulse of the markets it follows
/// are at their caps. Both fill by the wall clock and by what the engines do, for longer than the run: a run that began
/// with them empty grew by a megabyte of rows it is meant to keep, more on a slow machine, and that hid what the heap is
/// watched for.
fn soak_fill_logs(core: &mut Core) {
    let coin = core.selected.clone();
    while core.exec_log.len() < MAX_EXEC_LOG {
        core.log_exec(
            "engine#1",
            "requote",
            &coin,
            "a row as long as the ones the engines write while they work".into(),
            "resting, order 123456789".into(),
            true,
            Timing::default(),
        );
    }
    let now = now_ms();
    for coin in core.fine_subs.clone() {
        let series = core.pulse.entry(coin).or_default();
        for back in (1..=PULSE_KEEP as u64).rev() {
            series.push_back(PulsePoint {
                t: now.saturating_sub(back * PULSE_EVERY_MS),
                mid: 100.0,
                spread_bps: 1.0,
                div_bps: None,
                bid_usd: 0.0,
                ask_usd: 0.0,
            });
        }
        while series.len() > PULSE_KEEP {
            series.pop_front();
        }
    }
}

fn soak_with(ticks: usize, routed: bool, mut checkpoint: impl FnMut(usize)) -> SoakReport {
    let (mut core, mut rx, mut ui_rx) = offline_core(80);
    // Every fill, markout and finished task goes to a real journal file.
    let journal_dir = std::env::temp_dir().join(format!(
        "kerf-soak-journal-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    let _ = std::fs::create_dir_all(&journal_dir);
    let journal_path = journal_dir.join("kerf-journal-mainnet-paper.jsonl");
    core.journal = Some(crate::journal::Journal::open(
        journal_path.clone(),
        SOAK_JOURNAL_LIMIT,
    ));
    // The routed run: a second deployer of the first HIP-3 contract, so a split has two venues.
    let split_coin = core.universe.markets[1].coin.clone();
    let other_venue = format!("io:{}", hip3::split_coin(&split_coin).1);
    if routed {
        let mut markets = core.universe.markets.clone();
        let listing = hip3::Market {
            coin: other_venue.clone(),
            dex: "io".into(),
            dex_index: 2,
            asset_id: 120_001,
            growth_mode: false,
            ..markets[1].clone()
        };
        markets.push(listing);
        core.universe = Universe::from_markets(markets);
        core.rebuild_radar();
    }
    let followed: Vec<String> = core
        .universe
        .markets
        .iter()
        .take(6)
        .map(|m| m.coin.clone())
        .collect();
    let mids: HashMap<String, f64> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.ctx.map(|c| c.mark_px).unwrap_or(100.0)))
        .collect();
    // The desk shows the first followed market: its prints run through the tape for the whole run.
    let _ = core.on_api(ApiRequest::Select {
        coin: followed[0].clone(),
    });
    // Warm the books, then start a long Smart Maker on each followed market.
    for (step, coin) in followed.iter().enumerate() {
        core.on_ws(WsEvent::Book(synthetic_book(coin, mids[coin], step as u64)));
    }
    for (i, coin) in followed.iter().enumerate() {
        let params = ChaseParams {
            coin: coin.clone(),
            is_buy: i % 2 == 0,
            usd: Some(1_000_000.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: 10_000.0,
            slice_usd: Some(200.0),
            reduce_only: false,
            min_requote_ms: Some(50),
            shield_enabled: Some(true),
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        let _ = core.on_api(ApiRequest::ChaseStart(params));
    }
    pump(&mut core, &mut rx);
    soak_fill_logs(&mut core);
    let (mut twap_fills, mut split_fills) = (0u64, 0u64);

    let radar_coins: Vec<String> = core
        .universe
        .markets
        .iter()
        .skip(6)
        .take(74)
        .map(|m| m.coin.clone())
        .collect();
    let mut samples: Vec<u32> = Vec::with_capacity(ticks);
    let decile = (ticks / 10).max(1);
    // A fixed job timed next to the ticks, 50 times per tenth: a busy machine slows it about as
    // much as the ticks, so tick time over job time tells a real drift from outside load.
    let probe_every = (decile / 50).max(1);
    let mut probes: Vec<(u64, u64)> = vec![(0, 0); 10];
    // A live book arrives parsed (the socket task builds it), so building the synthetic one is
    // not core time: it is timed apart and taken out of each sample.
    fn book_for(coin: &str, mid: f64, step: u64, harness: &mut Duration) -> L2Book {
        let built = Instant::now();
        let book = synthetic_book(coin, mid, step);
        *harness += built.elapsed();
        book
    }
    for step in 0..ticks as u64 {
        let mut harness = Duration::ZERO;
        let started = Instant::now();
        if step % 5 == 4 {
            // The radar socket: a top of book or a burst of marks.
            let coin = &radar_coins[(step as usize / 5) % radar_coins.len()];
            if step % 50 == 49 {
                let entries = radar_coins
                    .iter()
                    .take(40)
                    .map(|c| {
                        (
                            c.clone(),
                            hl_core::ws::FastCtx {
                                mark: Some(mids[c]),
                                mid: Some(mids[c]),
                            },
                        )
                    })
                    .collect();
                core.on_ws_radar(WsEvent::FastCtxs(entries));
            } else {
                let book = book_for(coin, mids[coin], step, &mut harness);
                core.on_ws_radar(WsEvent::Book(book));
            }
        } else {
            let coin = &followed[(step as usize) % followed.len()];
            let book = book_for(coin, mids[coin], step, &mut harness);
            core.on_ws(WsEvent::Book(book));
            if step % 23 == 0 {
                // A trade through our side: paper fills for the resting orders.
                let book = &core.books[coin];
                let (px, side) = match step % 2 {
                    0 => (book.best_bid().map(|l| l.px), "A"),
                    _ => (book.best_ask().map(|l| l.px), "B"),
                };
                if let Some(px) = px {
                    let trade = hl_core::ws::Trade {
                        coin: coin.clone(),
                        side: side.into(),
                        px,
                        sz: Decimal::from(500),
                        time: now_ms(),
                        tid: step,
                        users: None,
                    };
                    core.on_ws(WsEvent::Trades(vec![trade]));
                }
            }
        }
        if routed {
            let mid = mids[&split_coin];
            if step % 7 == 3 {
                let book = book_for(&other_venue, mid, step, &mut harness);
                core.on_ws(WsEvent::Book(book));
            }
            if step % 41 == 0 {
                // a seller trades through the split's bids on the second deployer
                let px = core
                    .books
                    .get(&other_venue)
                    .and_then(|b| b.best_bid())
                    .map(|l| l.px);
                if let Some(px) = px {
                    core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
                        coin: other_venue.clone(),
                        side: "A".into(),
                        px,
                        sz: Decimal::from(500),
                        time: now_ms(),
                        tid: step + (1 << 40),
                        users: None,
                    }]));
                }
            }
            if step % 37 == 0 {
                // marks that climb a little: the trailing stop of the long has something to follow
                let coin = &followed[0];
                let mark = mids[coin] * (1.0 + (step % 4_000) as f64 * 5e-6);
                core.on_ws(WsEvent::AssetCtx {
                    coin: coin.clone(),
                    ctx: AssetCtx {
                        mark_px: mark,
                        oracle_px: mark,
                        mid_px: Some(mark),
                        ..AssetCtx::default()
                    },
                });
            }
            if step % 500 == 0 {
                // finished tasks leave the list here and count in the totals; new ones start
                for id in core
                    .twaps
                    .iter()
                    .filter(|(_, t)| t.is_terminal())
                    .map(|(id, _)| *id)
                    .collect::<Vec<_>>()
                {
                    twap_fills += u64::from(core.twaps[&id].snapshot().router.stats.fills);
                    core.drop_task(Owner::Twap(id));
                }
                for id in core
                    .routers
                    .iter()
                    .filter(|(_, r)| r.is_terminal())
                    .map(|(id, _)| *id)
                    .collect::<Vec<_>>()
                {
                    split_fills += u64::from(core.routers[&id].fills());
                    core.drop_task(Owner::Router(id));
                }
                soak_routed_tasks(&mut core, &followed[2], &split_coin);
                if !core.protectors.contains_key(&followed[0])
                    && core.position_of(&followed[0]) > Decimal::ZERO
                {
                    let mode = hl_engines::position_protector::ProtectMode::Trail {
                        activate_pct: 0.05,
                        trail_pct: 0.5,
                        min_step_bps: 5.0,
                        trail_bps: None,
                        trail_usd: None,
                        activate_px: None,
                    };
                    let _ = core.on_api(ApiRequest::Protect {
                        coin: followed[0].clone(),
                        cfg: Some(ProtectConfig {
                            mode,
                            cooldown_ms: 3_000,
                        }),
                    });
                }
            }
        }
        if step % 20 == 0 {
            core.on_tick();
        }
        pump(&mut core, &mut rx);
        while ui_rx.try_recv().is_ok() {}
        let core_time = started.elapsed().saturating_sub(harness);
        samples.push(core_time.as_nanos().min(u32::MAX as u128) as u32);
        if (step as usize + 1).is_multiple_of(probe_every) {
            let tenth = (step as usize / decile).min(9);
            probes[tenth].0 += reference_job_ns();
            probes[tenth].1 += 1;
        }
        if (step as usize + 1).is_multiple_of(decile) {
            checkpoint(step as usize + 1);
            if routed && (step as usize + 1) < ticks {
                std::thread::sleep(Duration::from_millis(SOAK_ROUTED_PAUSE_MS));
            }
        }
    }
    // What is still working when the run ends traded too: counting finished tasks alone says "no
    // split fill" of a split that filled part of its $600 and was still working at the last update.
    twap_fills += core
        .twaps
        .values()
        .map(|t| u64::from(t.snapshot().router.stats.fills))
        .sum::<u64>();
    split_fills += core
        .routers
        .values()
        .map(|r| u64::from(r.fills()))
        .sum::<u64>();
    let journal = crate::journal::read(&journal_path, SOAK_JOURNAL_LIMIT);
    let _ = std::fs::remove_dir_all(&journal_dir);
    let avg = |s: &[u32]| {
        if s.is_empty() {
            0
        } else {
            s.iter().map(|v| *v as u64).sum::<u64>() / s.len() as u64
        }
    };
    let first = avg(&samples[..decile.min(samples.len())]);
    let last = avg(&samples[samples.len().saturating_sub(decile)..]);
    let mut sorted = samples.clone();
    sorted.sort_unstable();
    let pick = |q: f64| {
        sorted
            .get(((sorted.len() as f64 - 1.0) * q) as usize)
            .copied()
            .unwrap_or(0) as u64
    };
    SoakReport {
        ticks,
        p50_ns: pick(0.50),
        p99_ns: pick(0.99),
        max_ns: sorted.last().copied().unwrap_or(0) as u64,
        first_decile_avg_ns: first,
        last_decile_avg_ns: last,
        decile_avg_ns: samples.chunks(decile.max(1)).map(avg).collect(),
        decile_ref_ns: probes
            .iter()
            .map(|(sum, n)| if *n > 0 { sum / n } else { 0 })
            .collect(),
        requotes: core
            .chases
            .values()
            .map(|c| c.snapshot().stats.requotes as u64)
            .sum(),
        fills: core.stats.fills,
        exec_log: core.exec_log.len(),
        alerts: core.alerts.len(),
        seen_tids: core.seen_tids.len(),
        books: core.books.len(),
        pulse_points: core.pulse.values().map(|p| p.len()).sum(),
        twap_fills: twap_fills
            + core
                .twaps
                .values()
                .map(|t| u64::from(t.snapshot().router.stats.fills))
                .sum::<u64>(),
        split_fills: split_fills
            + core
                .routers
                .values()
                .map(|r| u64::from(r.fills()))
                .sum::<u64>(),
        stop_moves: core
            .protectors
            .values()
            .map(|p| u64::from(p.snapshot().moves))
            .sum(),
        tape: core.tape.footprint(),
        routed_tasks: core.routers.len() + core.twaps.len(),
        journal_bytes: journal.file.bytes,
        journal_limit: SOAK_JOURNAL_LIMIT,
        journal_dropped: core.journal.as_ref().map_or(0, |j| j.dropped()),
        journal_records: journal.file.records,
    }
}

/// The client order id of an action's first order and the builder code it carries (an action that
/// places nothing has neither).
fn line_ids_of(
    action: &Action,
    kerf: Option<&str>,
) -> (
    Option<hl_core::actions::Cloid>,
    Option<hl_engines::BuilderMark>,
) {
    match action {
        Action::Order {
            orders, builder, ..
        } => (
            orders
                .first()
                .and_then(|o| o.c.as_deref())
                .and_then(hl_core::actions::Cloid::from_hex),
            Some(hl_engines::BuilderMark::of(builder.as_ref(), kerf)),
        ),
        _ => (None, None),
    }
}

/// One entry of `frontendOpenOrders`.
/// How far the live fill stream is complete: 1.5 s behind the clock, and never past the last
/// message of the trading socket. A socket that went silent while it still counts as connected (a
/// half-open connection, the machine back from sleep) delivers no fills, whatever the clock says:
/// an IOC whose answer was lost must not be settled as unfilled, and sent again, on its word.
fn live_fills_watermark(now: u64, last_rx_ms: u64) -> u64 {
    now.saturating_sub(1_500).min(last_rx_ms)
}

fn order_view_from_wire(order: &Value) -> OrderView {
    let text = |key: &str| order[key].as_str().unwrap_or_default().to_string();
    let is_trigger = order["isTrigger"].as_bool().unwrap_or(false);
    OrderView {
        oid: order["oid"].as_u64().unwrap_or(0),
        coin: text("coin"),
        is_buy: order["side"] == "B",
        px: text("limitPx"),
        sz: text("sz"),
        orig_sz: text("origSz"),
        owner: owner_of_cloid(order["cloid"].as_str()),
        reduce_only: order["reduceOnly"].as_bool().unwrap_or(false),
        t_ms: order["timestamp"].as_u64().unwrap_or(0),
        trigger_px: is_trigger.then(|| text("triggerPx")),
        tpsl: is_trigger.then(|| {
            let kind = text("orderType").to_ascii_lowercase();
            if kind.contains("take profit") {
                "tp".to_string()
            } else {
                "sl".to_string()
            }
        }),
        cloid: order["cloid"].as_str().and_then(Cloid::from_hex),
    }
}

/// Size of a partial close: `fraction` of the position rounded down to the market's lot; 100%
/// closes exactly the position.
fn close_size(position: Decimal, fraction: f64, sz_decimals: u32) -> Result<Decimal, String> {
    if !(fraction > 0.0 && fraction <= 1.0) {
        return Err("close between 1% and 100% of the position".into());
    }
    if fraction >= 1.0 {
        return Ok(position);
    }
    let size = px::round_sz(position * px::from_f64(fraction), sz_decimals);
    if size.is_zero() {
        return Err("the position is too small to split - close 100%".into());
    }
    Ok(size)
}

/// Hyperliquid takes a reduce-only order below $10 only when it closes the whole position. A
/// smaller share is refused here, with what to do instead, rather than sent and answered with
/// "Order must have minimum value of $10".
fn partial_close_allowed(
    fraction: f64,
    size: Decimal,
    position: Decimal,
    px: f64,
) -> Result<(), String> {
    if size >= position {
        return Ok(());
    }
    if !px.is_finite() || px <= 0.0 {
        return Err("no price for this market yet".into());
    }
    let notional = to_f64(size) * px;
    if notional >= hl_engines::MIN_ORDER_NOTIONAL {
        return Ok(());
    }
    Err(format!(
        "{:.0}% of this position is ${notional:.2}: Hyperliquid refuses a partial close under $10 - close 100% at market (allowed below $10) or a larger share",
        fraction * 100.0
    ))
}

/// An exchange stop protecting a position: a trigger order that can only reduce it. A trigger that
/// is not reduce-only (a stop-entry) opens a position when it fires.
fn is_protective_trigger(order: &OrderView) -> bool {
    order.trigger_px.is_some() && order.reduce_only
}

/// CANCEL ALL takes every order but the stops: they protect the positions, and the positions stay.
fn canceled_by_the_press(order: &OrderView) -> bool {
    !is_protective_trigger(order) && !order.owner.starts_with("stop#")
}

/// A ladder's exchange stop must lie beyond its deepest level, or every fill past the stop would be
/// stopped out at once (the same rule as Max Risk mode, on the grid's average entry).
fn stop_beyond_grid(
    grid: &[hl_engines::ladder::GridLevel],
    is_long: bool,
    stop: &BracketConfig,
) -> Result<(), String> {
    let Some(at) = hl_engines::ladder::grid_loss_at_stop(grid, is_long, stop, 0.0, 0.0) else {
        return Ok(());
    };
    let prices = grid.iter().map(|l| to_f64(l.px));
    let deepest = if is_long {
        prices.fold(f64::INFINITY, f64::min)
    } else {
        prices.fold(0.0, f64::max)
    };
    if (is_long && at.stop_px < deepest) || (!is_long && at.stop_px > deepest) {
        return Ok(());
    }
    let shown = |v: f64| (v * 1e6).round() / 1e6;
    Err(format!(
        "the stop ({}) must be {} the deepest level ({}) - it would fire before the ladder is filled",
        shown(at.stop_px),
        if is_long { "below" } else { "above" },
        shown(deepest)
    ))
}

/// Key under which two listings count as the same underlying (a cross-deployer pair): HIP-3
/// names are normalized, validator perps keep their ticker (same rule as the radar).
fn underlying_key(universe: &Universe, coin: &str) -> String {
    match universe.get(coin) {
        Some(market) if market.is_hip3 => hip3::base_symbol(coin),
        _ => hip3::split_coin(coin).1.to_ascii_uppercase(),
    }
}

/// Notes when the mark of a market came. (The bulk stream says it of every market several times a second: a name is
/// copied the first time only.)
fn note_mark(marks: &mut HashMap<String, u64>, coin: &str, now: u64) {
    match marks.get_mut(coin) {
        Some(at) => *at = now,
        None => {
            marks.insert(coin.to_string(), now);
        }
    }
}

/// `base` is the base token of a spot pair (empty for perps). A spot buy pays its fee in that
/// token: the engines get it as is in `fee_base` and in dollars in `fee`.
fn convert_fill(fill: UserFill, base: &str) -> Fill {
    let fee_base = fill.fee_in_base(base);
    Fill {
        is_buy: fill.is_buy(),
        cloid: fill.cloid(),
        oid: fill.oid,
        tid: fill.tid,
        px: fill.px,
        sz: fill.sz,
        fee: Some(match fee_base {
            Some(in_base) => to_f64(in_base * fill.px),
            None => to_f64(fill.fee),
        }),
        fee_base,
        builder_fee: fill.builder_fee.map(to_f64),
        crossed: fill.crossed,
        time_ms: fill.time,
        coin: fill.coin,
    }
}

/// Chooses the book aggregation (`nSigFigs`) for the guard's depth sensor: the finest one whose
/// 20 levels per side still span the depth window with some margin.
pub fn depth_sig_figs(px: f64, window_pct: f64) -> u8 {
    if px <= 0.0 {
        return 3;
    }
    let magnitude = px.log10().floor();
    for n in [5u8, 4, 3] {
        let tick = 10f64.powf(magnitude - (n as f64 - 1.0));
        let coverage_pct = 20.0 * tick / px * 100.0;
        if coverage_pct >= window_pct * 1.5 {
            return n;
        }
    }
    2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depth_aggregation_covers_the_window() {
        // 141.6: 5 sig figs -> 0.01 tick -> 20 levels = 0.14% (too shallow); 4 -> 1.4%.
        assert_eq!(depth_sig_figs(141.6, 0.5), 4);
        // 9500: 4 sig figs -> tick 1 -> 0.21% (too shallow); 3 -> 2.1%.
        assert_eq!(depth_sig_figs(9_500.0, 0.5), 3);
        // 26357: 4 sig figs -> tick 10 -> 0.76%.
        assert_eq!(depth_sig_figs(26_357.0, 0.5), 4);
        // A very tight window can use the full-precision book.
        assert_eq!(depth_sig_figs(141.6, 0.05), 5);
        assert_eq!(depth_sig_figs(0.0, 0.5), 3);
    }

    #[test]
    fn dead_mans_switch_volume_threshold() {
        let message = "Cannot set scheduled cancel time until enough volume traded. Required: $1000000. Traded: $1234.56.";
        assert!(is_volume_gate(message));
        assert!(is_volume_gate(&format!("exchange error: {message}")));
        assert!(!is_volume_gate("User or API Wallet 0xabc does not exist."));
        assert!(!is_volume_gate("Too many cumulative requests sent"));

        let t = 1_795_000_000_000u64; // wall-clock milliseconds
        let mut dms = DmsState::default();
        // An engine starts: arm now + 35 s.
        assert_eq!(dms.due(t, true), Some(Some(t + DMS_WINDOW_MS)));
        dms.inflight = true;
        dms.last_sent_ms = t;
        assert_eq!(
            dms.due(t + 20_000, true),
            None,
            "never two requests in flight"
        );
        // The exchange refuses for lack of volume: not an error, and never asked again.
        assert_eq!(
            dms.on_ack(None, Some(message.into())),
            DmsAckEffect::VolumeGate
        );
        assert!(dms.unavailable.is_some() && dms.error.is_none() && dms.armed_until.is_none());
        for later in [10_000, 60_000, 3_600_000, 86_400_000] {
            assert_eq!(dms.due(t + later, true), None, "no retry after {later} ms");
            assert_eq!(dms.due(t + later, false), None);
        }
    }

    /// A core being replaced by a switch says nothing more to the browser (a state it pushed after
    /// the new core's first one would show the old account again and replay its alerts), and talks
    /// again when the switch failed.
    #[test]
    fn muted_core_pushes_nothing() {
        let (mut core, _rx, _ui) = offline_core(4);
        let mut listener = core.ui.subscribe();
        core.on_api(ApiRequest::MuteUi(true)).unwrap();
        core.push_state(now_ms());
        core.push_hello();
        assert!(
            listener.try_recv().is_err(),
            "a muted core pushed something"
        );
        core.on_api(ApiRequest::MuteUi(false)).unwrap();
        core.push_hello();
        assert!(listener.try_recv().is_ok());
    }

    /// The switch is off at start: a working engine arms nothing until the user turns it on, and
    /// turning it off disarms at once.
    #[test]
    fn dead_mans_switch_off_until_turned_on() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let params = ChaseParams {
            coin: coin.clone(),
            is_buy: true,
            usd: Some(50.0),
            size: None,
            offset_ticks: 2,
            max_chase_bps: default_max_chase(),
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: None,
            shield_enabled: Some(false),
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        core.on_api(ApiRequest::ChaseStart(params)).unwrap();
        pump(&mut core, &mut rx);
        assert!(core.active_engine_count() > 0);
        core.dms_tick(now_ms());
        assert!(
            core.dms.armed_until.is_none(),
            "off by default: nothing armed while the engine works"
        );
        let on = core.on_api(ApiRequest::DmsEnable { on: true }).unwrap();
        assert_eq!(on["enabled"], true);
        assert!(core
            .exec_log
            .iter()
            .any(|e| e.kind == "dms" && e.detail.contains("exchange stops included")));
        core.dms_tick(now_ms());
        assert!(core.dms.armed_until.is_some(), "armed once turned on");
        core.on_api(ApiRequest::DmsEnable { on: false }).unwrap();
        core.dms.last_sent_ms = 0;
        core.dms_tick(now_ms());
        assert!(core.dms.armed_until.is_none(), "turned off: disarmed");
    }

    #[test]
    fn dead_mans_switch_heartbeat_and_real_refusals() {
        let mut dms = DmsState::default();
        assert_eq!(dms.due(0, false), None, "nothing to do while idle");
        dms.last_sent_ms = 0;
        assert_eq!(
            dms.on_ack(Some(35_000), None),
            DmsAckEffect::Accepted { announce: true }
        );
        assert_eq!(dms.due(9_999, true), None);
        assert_eq!(
            dms.due(10_000, true),
            Some(Some(45_000)),
            "renewed every 10 s"
        );
        dms.last_sent_ms = 10_000;
        assert_eq!(
            dms.on_ack(Some(45_000), None),
            DmsAckEffect::Accepted { announce: false }
        );
        assert_eq!(
            dms.due(10_500, false),
            Some(None),
            "disarmed when the engines stop"
        );
        // A genuine refusal is an error. While a deadline is armed (45 s here) it is retried within
        // seconds: one failed renewal must not let the switch fire...
        assert_eq!(
            dms.on_ack(None, Some("rate limited".into())),
            DmsAckEffect::Refused { repeated: false }
        );
        assert_eq!(
            dms.on_ack(None, Some("rate limited".into())),
            DmsAckEffect::Refused { repeated: true }
        );
        dms.last_sent_ms = 20_000;
        assert_eq!(dms.due(22_000, true), None);
        assert_eq!(
            dms.due(20_000 + DMS_RETRY_WHILE_ARMED_MS, true),
            Some(Some(20_000 + DMS_RETRY_WHILE_ARMED_MS + DMS_WINDOW_MS))
        );
        // ...and once nothing is armed any more, only once a minute (requests are rate-limited).
        dms.armed_until = None;
        assert_eq!(dms.due(30_000, true), None);
        assert_eq!(
            dms.due(20_000 + DMS_RETRY_AFTER_ERROR_MS, true),
            Some(Some(20_000 + DMS_RETRY_AFTER_ERROR_MS + DMS_WINDOW_MS))
        );
    }

    #[test]
    fn foreign_and_own_client_order_ids() {
        assert_eq!(owner_of_cloid(None), "external");
        assert_eq!(
            owner_of_cloid(Some("0x143bc1b5bed6576a78a423cb813511ec")),
            "external"
        );
        let ours = make_cloid(7, 0, 1).to_hex();
        assert_eq!(owner_of_cloid(Some(&ours)), "engine#7");
        assert_eq!(
            owner_of_cloid(Some(&make_cloid(0, ONE_CLICK_LEG, 3).to_hex())),
            "manual",
            "1-click and manual orders"
        );
        assert_eq!(
            owner_of_cloid(Some(
                &make_cloid(0, bots_desk::BOT_LEG, (3u64 << 48) | 12).to_hex()
            )),
            "bot#3",
            "an order of bot 3 is the bot's, not the person's"
        );
        assert_eq!(
            owner_of_cloid(Some(&make_cloid(7, bracket::LEG_SL, 2).to_hex())),
            "stop#7",
            "the exchange stop of task 7"
        );
        assert_eq!(
            owner_of_cloid(Some(&make_cloid(7, bracket::LEG_TP, 3).to_hex())),
            "stop#7"
        );
    }

    #[test]
    fn no_account_switch_while_anything_is_running() {
        assert!(
            switch_blockers(0, 0, 0, 0, 0).is_empty(),
            "idle: switching is allowed"
        );
        assert_eq!(switch_blockers(1, 0, 0, 0, 0), ["1 Smart Maker task"]);
        let all = switch_blockers(2, 1, 1, 3, 1);
        assert_eq!(
            all,
            [
                "2 Smart Maker tasks",
                "1 pair",
                "1 ladder",
                "3 markets watched by the HIP-3 Guard",
                "1 exchange stop being managed"
            ]
        );
        // A guarded market alone is enough: its protective actions would land on the other account.
        assert_eq!(switch_blockers(0, 0, 0, 1, 0).len(), 1);
    }

    fn user_fill(tid: u64, time: u64, coin: &str) -> UserFill {
        UserFill {
            coin: coin.into(),
            px: Decimal::from(100),
            sz: Decimal::from(1),
            side: "B".into(),
            time,
            oid: tid,
            tid,
            crossed: false,
            fee: Decimal::ZERO,
            fee_token: None,
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: None,
            dir: None,
            hash: None,
        }
    }

    #[test]
    fn outage_fills_applied_once_after_reconnect() {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let coin = core.universe.markets[0].coin.clone();
        let before = core.started_ms - 60_000;
        // Session start: the snapshot is history, nothing is replayed.
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![user_fill(1, before, &coin)],
        });
        assert_eq!(core.stats.fills, 0);
        core.on_ws(WsEvent::UserFills {
            is_snapshot: false,
            fills: vec![user_fill(2, core.started_ms + 10, &coin)],
        });
        assert_eq!(core.stats.fills, 1);
        // The connection drops; a fill happens meanwhile; the reconnect snapshot carries it.
        core.on_ws(WsEvent::Disconnected("drill".into()));
        core.on_ws(WsEvent::Connected);
        let gap_fill = user_fill(3, core.started_ms + 20, &coin);
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![
                user_fill(1, before, &coin),
                user_fill(2, core.started_ms + 10, &coin),
                gap_fill,
            ],
        });
        pump(&mut core, &mut rx);
        assert_eq!(core.stats.fills, 2, "only the fill from the gap is new");
        assert!(core
            .alerts
            .iter()
            .any(|a| a.message.contains("while the connection was down")));
        // The same snapshot again changes nothing.
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![user_fill(3, core.started_ms + 20, &coin)],
        });
        assert_eq!(core.stats.fills, 2);
    }

    /// This machine's clock is five minutes ahead of the exchange's, and the desk has measured it. A fill made two
    /// minutes into the session, while the connection was down, carries the exchange's time: three minutes before the
    /// session's start by this clock. It is a fill of this session, and the read of the fills asks for it.
    #[test]
    fn a_clock_that_is_ahead_does_not_make_this_sessions_fills_history() {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        core.clock_skew_ms = Some(300_000);
        let coin = core.universe.markets[0].coin.clone();
        let started_there = core.started_ms - 300_000;
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![user_fill(1, started_there - 5_000, &coin)],
        });
        assert_eq!(core.stats.fills, 0, "made before the session: history");
        core.on_ws(WsEvent::Disconnected("drill".into()));
        core.on_ws(WsEvent::Connected);
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![
                user_fill(1, started_there - 5_000, &coin),
                user_fill(2, started_there + 120_000, &coin),
            ],
        });
        pump(&mut core, &mut rx);
        assert_eq!(core.stats.fills, 1, "the fill of the break is applied");
        assert!(
            core.fills_request_start() <= started_there,
            "the read of the fills starts no later than the session did: {} against {started_there}",
            core.fills_request_start()
        );
    }

    /// The clock five minutes behind: a fill made two minutes before KERF started is later than the session's start
    /// by this clock, and is still history.
    #[test]
    fn a_clock_that_is_behind_does_not_make_earlier_fills_this_sessions() {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        core.clock_skew_ms = Some(-300_000);
        let coin = core.universe.markets[0].coin.clone();
        let started_there = core.started_ms + 300_000;
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: vec![user_fill(1, started_there - 120_000, &coin)],
        });
        pump(&mut core, &mut rx);
        assert_eq!(core.stats.fills, 0, "made before the session: history");
        assert!(!core
            .alerts
            .iter()
            .any(|a| a.message.contains("were applied")));
    }

    #[test]
    fn stale_data_pauses_entries_then_resumes() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 1)));
        let params = ChaseParams {
            coin: coin.clone(),
            is_buy: true,
            usd: Some(500.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: 50.0,
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: None,
            shield_enabled: None,
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        core.on_api(ApiRequest::ChaseStart(params.clone())).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(
            core.chases.values().next().unwrap().snapshot().phase,
            "resting"
        );
        // The market-data connection drops: the engine pulls its order and waits.
        core.on_ws(WsEvent::Disconnected("drill".into()));
        pump(&mut core, &mut rx);
        assert!(core.stale.contains(&coin));
        let phase = core.chases.values().next().unwrap().snapshot().phase;
        assert!(phase == "paused" || phase == "settling", "{phase}");
        assert!(
            core.orders_view().is_empty(),
            "nothing rests on a frozen price"
        );
        let one_click = core.on_api(ApiRequest::OneClickOrder {
            coin: coin.clone(),
            is_buy: true,
            px: 9.9,
            usd: 50.0,
            reduce_only: false,
        });
        assert!(one_click.unwrap_err().contains("stale"));
        assert!(core
            .on_api(ApiRequest::ChaseStart(params))
            .unwrap_err()
            .contains("stale"));
        // Back: fresh book, engines resume.
        core.on_ws(WsEvent::Connected);
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 2)));
        pump(&mut core, &mut rx);
        assert!(!core.stale.contains(&coin));
        assert_ne!(
            core.chases.values().next().unwrap().snapshot().phase,
            "paused"
        );
        // The state the browser gets says so too.
        assert!(core.staleness(&coin, now_ms()).is_none());
    }

    #[test]
    fn moved_market_is_stale_quiet_one_is_not() {
        let (mut core, _rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        let now = now_ms();
        // step 3 means no wobble: bid 9.99 / ask 10.01 around the mid of 10
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        core.book_rx.insert(coin.clone(), now - 9_000);
        // Quiet: the context agrees with the old book.
        let ctx = AssetCtx {
            mark_px: 10.0,
            oracle_px: 10.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        };
        core.ctxs.insert(coin.clone(), ctx);
        core.ctx_rx.insert(coin.clone(), now);
        core.last_ws_rx_ms = now;
        assert_eq!(core.staleness(&coin, now), None);
        // The market moved 2% while the book stayed put.
        core.ctxs.insert(
            coin.clone(),
            AssetCtx {
                mid_px: Some(10.2),
                ..ctx
            },
        );
        assert!(core.staleness(&coin, now).unwrap().contains("moved"));
        // A silent socket is stale whatever the book says.
        core.ctxs.insert(coin.clone(), ctx);
        core.last_ws_rx_ms = now - 6_000;
        assert!(core
            .staleness(&coin, now)
            .unwrap()
            .contains("no market data"));
    }

    #[test]
    fn resync_orphans_keep_stops_and_manual_orders() {
        let (mut core, mut rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let coin = core.universe.markets[0].coin.clone();
        let session = hl_engines::current_cloid_session();
        let other = session.wrapping_add(77).max(1);
        let order = |oid: u64, cloid: Option<Cloid>, trigger: bool| OrderView {
            oid,
            coin: coin.clone(),
            is_buy: true,
            px: "9.9".into(),
            sz: "1".into(),
            orig_sz: "1".into(),
            owner: owner_of_cloid(cloid.map(|c| c.to_hex()).as_deref()),
            reduce_only: trigger,
            t_ms: 1,
            trigger_px: trigger.then(|| "9.5".to_string()),
            tpsl: trigger.then(|| "sl".to_string()),
            cloid,
        };
        let orders = vec![
            order(
                11,
                Some(hl_engines::make_cloid_tagged(999, 0, 1, session)),
                false,
            ), // orphan of this session
            order(
                12,
                Some(hl_engines::make_cloid_tagged(5, 0, 1, other)),
                false,
            ), // leftover of an earlier session
            order(
                13,
                Some(hl_engines::make_cloid_tagged(5, bracket::LEG_SL, 2, other)),
                true,
            ), // its exchange stop: kept
            order(
                14,
                Some(hl_engines::make_cloid_tagged(0, 5, 3, session)),
                false,
            ), // a manual 1-click order: kept
            order(15, None, false), // another app's order: kept
        ];
        core.on_resync(ResyncSnapshot {
            dexs: None,
            reason: "test",
            requested_ms: now_ms(),
            expected: Vec::new(),
            orders: Some(orders),
            fills: Some(Vec::new()),
        });
        pump(&mut core, &mut rx);
        assert!(
            !core
                .alerts
                .iter()
                .any(|a| a.message.contains("earlier KERF session")),
            "said before the positions are known"
        );
        // the account read: no position for the old stop to protect, so it is kept as it is
        let read = AccountUpdate {
            full: true,
            rate_asked: true,
            states: Vec::new(),
            seq: 1,
            requested_ms: now_ms(),
            positions: Vec::new(),
            read_dexs: vec![String::new()],
            complete: true,
            account_value: None,
            withdrawable: None,
            rate_used: None,
            rate_cap: None,
            rate_cum_vlm: None,
            balance: None,
            state_ms: HashMap::new(),
        };
        core.handle(CoreMsg::Account(read));
        pump(&mut core, &mut rx);
        let resync: Vec<&ExecLogEntry> = core
            .exec_log
            .iter()
            .filter(|e| e.owner == "resync")
            .collect();
        let details: Vec<&str> = resync.iter().map(|e| e.detail.as_str()).collect();
        assert!(
            details.iter().any(|d| d.starts_with("oid 11: orphan")),
            "{details:?}"
        );
        assert!(
            details
                .iter()
                .any(|d| d.starts_with("oid 12: left by an earlier KERF session")),
            "{details:?}"
        );
        assert!(
            !details.iter().any(|d| d.starts_with("oid 13")
                || d.starts_with("oid 14")
                || d.starts_with("oid 15")),
            "{details:?}"
        );
        assert!(core.alerts.iter().any(|a| a
            .message
            .contains("exchange stop(s) from an earlier KERF session")));
        assert_eq!(
            core.live_orders.len(),
            5,
            "the book as the exchange sees it"
        );
    }

    #[test]
    fn wire_orders_carry_market_tier_fee() {
        let (mut core, _rx, _ui) = offline_core(8);
        core.builder = BuilderConfig::new(
            Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap(),
        );
        core.exec_mode = ExecMode::Live;
        let crypto = core.universe.markets[0].clone();
        let growth = core.universe.markets[1].clone();
        assert!(!crypto.growth_mode && growth.growth_mode);
        let place = |m: &hip3::Market| ExecCmd::Place {
            req_id: 1,
            coin: m.coin.clone(),
            asset: m.asset_id,
            is_buy: true,
            px: Decimal::from(10),
            sz: Decimal::from(2),
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(1, 0, 1),
        };
        let field = |action: Action| match action {
            Action::Order { builder, .. } => builder.map(|b| b.f),
            other => panic!("{other:?}"),
        };
        for (market, f) in [(&crypto, 5), (&growth, 2)] {
            // a post-only order of a Passive TWAP carries the code at the market's tier
            assert_eq!(
                field(core.build_action(Owner::Twap(1), &place(market)).unwrap()),
                Some(f),
                "{}",
                market.coin
            );
            // the same order from the ticket, the DOM or the API, a person's Smart Maker, a
            // Ladder, an Iceberg, a pair, a conditional entry, a reverse, a guard's: none
            for owner in [
                Owner::Manual,
                Owner::Chase(1),
                Owner::Router(1),
                Owner::Ladder(1),
                Owner::Iceberg(1),
                Owner::Pair(1),
                Owner::Entry(1),
                Owner::Reverse(1),
                Owner::Guard,
                Owner::Bracket(1),
                Owner::Resync,
            ] {
                assert_eq!(
                    field(core.build_action(owner, &place(market)).unwrap()),
                    None,
                    "{} {owner:?}",
                    market.coin
                );
            }
            // an algorithm's order that takes (the crossing of a chase, a taker top-up) or may
            // take (a plain resting limit): none
            for tif in [Tif::Ioc, Tif::Gtc] {
                let mut taking = place(market);
                if let ExecCmd::Place { tif: t, .. } = &mut taking {
                    *t = tif;
                }
                assert_eq!(
                    field(core.build_action(Owner::Twap(1), &taking).unwrap()),
                    None,
                    "{} {tif:?}",
                    market.coin
                );
            }
            let trigger = ExecCmd::PlaceTrigger {
                req_id: 2,
                coin: market.coin.clone(),
                asset: market.asset_id,
                is_buy: false,
                trigger_px: Decimal::from(9),
                limit_px: Decimal::from(8),
                sz: Decimal::from(2),
                tpsl: Tpsl::Sl,
                reduce_only: true,
                cloid: make_cloid(1, bracket::LEG_SL, 1),
            };
            // a stop or a take-profit is a trigger order: never the code, whoever owns it
            for owner in [Owner::Bracket(1), Owner::Entry(1), Owner::Chase(1)] {
                assert_eq!(
                    field(core.build_action(owner, &trigger).unwrap()),
                    None,
                    "{owner:?}"
                );
            }
            assert_eq!(core.fee_stamp(&market.coin).tenths_bps(), f);
        }
        // The engines account with the same stamp the wire carries.
        assert_eq!(core.fee_stamp(&growth.coin).rate(), 0.00002);
        assert_eq!(core.paper_fees(&crypto.coin).builder, 0.00005);
    }

    #[test]
    fn rate_guard_holds_requotes_not_exits() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let market = core.universe.markets[0].clone();
        core.on_ws(WsEvent::Book(synthetic_book(&market.coin, 10.0, 1)));
        for i in 0..100u64 {
            let cmd = ExecCmd::Place {
                req_id: i,
                coin: market.coin.clone(),
                asset: market.asset_id,
                is_buy: true,
                px: Decimal::from(9),
                sz: Decimal::from(2),
                tif: Tif::Alo,
                reduce_only: false,
                cloid: make_cloid(1, 0, i),
            };
            core.exec(Owner::Chase(1), cmd);
        }
        pump(&mut core, &mut rx);
        let refused = core
            .exec_log
            .iter()
            .filter(|e| e.result.starts_with(RATE_GUARD))
            .count();
        assert!(refused >= 65, "{refused}");
        core.exec(
            Owner::Chase(1),
            ExecCmd::Cancel {
                req_id: 500,
                coin: market.coin.clone(),
                asset: market.asset_id,
                oid: 1,
            },
        );
        pump(&mut core, &mut rx);
        let last = core.exec_log.back().unwrap();
        assert!(
            !last.result.starts_with(RATE_GUARD),
            "an exit is never refused: {}",
            last.result
        );
        assert!(core.limiter.view(now_ms()).denied >= 65);
    }

    #[test]
    fn diagnostics_carry_no_secrets() {
        let (mut core, _rx, _ui) = offline_core(4);
        let address = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
        core.user = Some(Address::from_hex(address).unwrap());
        core.account_value = Some(123_456.78);
        core.log_exec(
            "chase#1",
            "place",
            "BTC",
            "x".into(),
            format!("User or API Wallet {address} does not exist"),
            false,
            Timing::default(),
        );
        let text = core.diagnostics(now_ms());
        assert!(!text.to_lowercase().contains("8c967e73"), "{text}");
        assert!(
            !text.contains("123456") && !text.contains("123,456"),
            "{text}"
        );
        assert!(
            text.contains("User or API Wallet 0x... does not exist"),
            "{text}"
        );
        assert!(text.starts_with("KERF "));
        assert_eq!(sanitize("key 0xABCDEF0123 and 0x12"), "key 0x... and 0x12");
    }

    #[test]
    fn a_short_soak_runs_flat() {
        let report = soak(4_000, |_| {});
        assert_eq!(report.ticks, 4_000);
        assert!(report.requotes > 0 && report.fills > 0, "{report:?}");
        assert!(report.exec_log <= MAX_EXEC_LOG && report.alerts <= 50);
    }

    #[test]
    fn position_buttons_close_whole_lots() {
        let d = |s: &str| Decimal::from_str(s).unwrap();
        assert_eq!(
            close_size(d("1.37"), 0.25, 2).unwrap(),
            d("0.34"),
            "rounded down to the lot"
        );
        assert_eq!(close_size(d("1.37"), 0.5, 2).unwrap(), d("0.68"));
        assert_eq!(
            close_size(d("1.37"), 1.0, 2).unwrap(),
            d("1.37"),
            "100% closes the exact size"
        );
        assert_eq!(close_size(d("7"), 0.25, 0).unwrap(), d("1"));
        assert!(close_size(d("0.01"), 0.25, 2)
            .unwrap_err()
            .contains("too small"));
        assert!(close_size(d("1"), 0.0, 2).is_err());
        assert!(close_size(d("1"), 1.5, 2).is_err());
    }

    /// The exchange takes a reduce-only order under $10 only when it closes the whole position:
    /// a smaller share is refused before anything is sent, and the answer says what works.
    #[test]
    fn partial_close_under_ten_dollars_refused() {
        let d = |s: &str| Decimal::from_str(s).unwrap();
        // 0.00018 BTC at 82,400 is $14.83: half of it is $7.42
        let half = partial_close_allowed(0.5, d("0.00009"), d("0.00018"), 82_400.0).unwrap_err();
        assert!(
            half.starts_with(
                "50% of this position is $7.42: Hyperliquid refuses a partial close under $10"
            ),
            "{half}"
        );
        assert!(half.contains("close 100%"), "{half}");
        let quarter =
            partial_close_allowed(0.25, d("0.00004"), d("0.00018"), 82_400.0).unwrap_err();
        assert!(
            quarter.starts_with("25% of this position is $3.30"),
            "{quarter}"
        );
        // the whole position goes through whatever it is worth
        assert!(partial_close_allowed(1.0, d("0.00018"), d("0.00018"), 82_400.0).is_ok());
        assert!(partial_close_allowed(1.0, d("0.00001"), d("0.00001"), 82_400.0).is_ok());
        // a share that rounds up to all of it is a full close
        assert!(partial_close_allowed(0.99, d("0.00018"), d("0.00018"), 82_400.0).is_ok());
        // $10 and above is the exchange's to judge
        assert!(partial_close_allowed(0.5, d("0.00013"), d("0.00026"), 82_400.0).is_ok());
        assert!(
            partial_close_allowed(0.5, d("0.5"), d("1"), 20.0).is_ok(),
            "exactly $10"
        );
        assert!(partial_close_allowed(0.5, d("0.5"), d("1"), 19.99).is_err());
        for px in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(
                partial_close_allowed(0.5, d("0.5"), d("1"), px)
                    .unwrap_err()
                    .contains("no price"),
                "{px}"
            );
        }
        assert!(half.contains("close 100% at market"), "{half}");
    }

    /// What the $10 refusal advises works: a whole position under $10 closes at market. A maker
    /// close of it would have to rest, which nothing under $10 may: refused with that advice.
    #[test]
    fn whole_position_under_ten_dollars_closes_at_market() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        // $20 bought, $11 of it sold: $9 left
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(2), false)
            .unwrap();
        core.send_ioc(
            Owner::Manual,
            &coin,
            false,
            Decimal::from_str("1.1").unwrap(),
            true,
        )
        .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(core.position_of(&coin), Decimal::from_str("0.9").unwrap());
        let maker = core
            .on_api(ApiRequest::ClosePosition {
                coin: coin.clone(),
                fraction: 1.0,
                maker: true,
            })
            .unwrap_err();
        assert!(
            maker.contains("cannot rest") && maker.contains("close 100% at market"),
            "{maker}"
        );
        core.on_api(ApiRequest::ClosePosition {
            coin: coin.clone(),
            fraction: 1.0,
            maker: false,
        })
        .unwrap();
        pump(&mut core, &mut rx);
        assert!(core.position_of(&coin).is_zero());
    }

    /// The asset header's leverage: 1x up to the market maximum, never Cross on a market that only
    /// allows isolated margin, simulated at once in paper mode - and $ Risk Sizing follows it.
    #[test]
    fn update_leverage_isolated_only_and_paper() {
        let (mut core, _rx, _ui) = offline_core(8);
        let iso = core.universe.markets[1].coin.clone(); // xyz:SOAK1, max 20x
        if let Some(market) = core.universe.get_mut(&iso) {
            market.only_isolated = true;
        }
        // An isolated-only market starts isolated.
        assert_eq!(
            core.leverage_of(&iso),
            (
                LeverageSetting {
                    value: 10,
                    cross: false
                },
                "default"
            )
        );
        let err = core
            .on_api(ApiRequest::SetLeverage {
                coin: iso.clone(),
                leverage: 5,
                cross: true,
            })
            .unwrap_err();
        assert!(
            err.contains("isolated margin only") && err.contains("Cross"),
            "{err}"
        );
        assert!(core
            .on_api(ApiRequest::SetLeverage {
                coin: iso.clone(),
                leverage: 0,
                cross: false
            })
            .is_err());
        assert!(core
            .on_api(ApiRequest::SetLeverage {
                coin: iso.clone(),
                leverage: 21,
                cross: false
            })
            .unwrap_err()
            .contains("20x"));
        assert!(core
            .on_api(ApiRequest::SetLeverage {
                coin: "NOPE".into(),
                leverage: 2,
                cross: false
            })
            .unwrap_err()
            .contains("unknown market"));
        let done = core
            .on_api(ApiRequest::SetLeverage {
                coin: iso.clone(),
                leverage: 5,
                cross: false,
            })
            .unwrap();
        assert_eq!(done["simulated"], true);
        assert_eq!(
            core.leverage_of(&iso),
            (
                LeverageSetting {
                    value: 5,
                    cross: false
                },
                "paper"
            )
        );
        // A normal market takes Cross.
        let cross = core.universe.markets[0].coin.clone();
        assert_eq!(
            core.leverage_of(&cross).0,
            LeverageSetting {
                value: 10,
                cross: true
            }
        );
        core.on_api(ApiRequest::SetLeverage {
            coin: cross.clone(),
            leverage: 3,
            cross: true,
        })
        .unwrap();
        assert_eq!(
            core.leverage_of(&cross).0,
            LeverageSetting {
                value: 3,
                cross: true
            }
        );
        // $ Risk Sizing takes the market's leverage when none is given: the margin follows at once.
        core.on_ws(WsEvent::Book(synthetic_book(&cross, 10.0, 1)));
        let sized = core
            .risk_size(&RiskParams {
                coin: cross.clone(),
                is_buy: true,
                risk_usd: 50.0,
                stop_pct: 2.0,
                leverage: None,
                maker: true,
                leg_b: None,
                beta: None,
            })
            .unwrap();
        assert_eq!(sized["leverage"], 3.0);
        let notional = sized["notional_usd"].as_f64().unwrap();
        assert!(
            (sized["margin_usd"].as_f64().unwrap() - notional / 3.0).abs() < 0.01,
            "{sized}"
        );
        // The action live mode signs for it.
        assert_eq!(
            serde_json::to_value(Action::UpdateLeverage {
                asset: 110_001,
                is_cross: false,
                leverage: 5
            })
            .unwrap(),
            json!({ "type": "updateLeverage", "asset": 110_001, "isCross": false, "leverage": 5 })
        );
    }

    /// BE: a long in profit gets its exchange stop at the entry plus the round-trip fees; a
    /// position not far enough in profit is refused (the stop would close it at once).
    #[test]
    fn breakeven_sl_entry_plus_fees() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone(); // SOAK0
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        assert!(core
            .on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
            .unwrap_err()
            .contains("no position"));
        // A paper long bought at the ask.
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(20), false)
            .unwrap();
        pump(&mut core, &mut rx);
        let entry = core.entry_of(&coin).expect("a long");
        assert!(entry > 10.0);
        let err = core
            .on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
            .unwrap_err();
        assert!(err.contains("not far enough in profit"), "{err}");
        // The market rallies 2%: the stop goes just above the entry, below the mark.
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.2, 3)));
        pump(&mut core, &mut rx);
        let moved = core
            .on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
            .unwrap();
        pump(&mut core, &mut rx);
        let stop = moved["stop_px"].as_f64().unwrap();
        // both ways take: the taker fee, and no builder code on either
        let fee = 0.000_45;
        assert!(
            stop >= entry * (1.0 + fee) / (1.0 - fee) - 1e-9 && stop < 10.2,
            "stop {stop}, entry {entry}"
        );
        let resting: Vec<OrderView> = core
            .orders_view()
            .into_iter()
            .filter(|o| o.coin == coin && o.tpsl.as_deref() == Some("sl"))
            .collect();
        assert_eq!(resting.len(), 1, "one exchange stop rests");
        let trigger = resting[0]
            .trigger_px
            .as_deref()
            .and_then(|p| p.parse::<f64>().ok())
            .unwrap();
        assert!((trigger - stop).abs() < 1e-9, "{trigger} vs {stop}");
        // Again: the same stop moves, never a second one.
        core.on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(
            core.orders_view()
                .iter()
                .filter(|o| o.coin == coin && o.tpsl.as_deref() == Some("sl"))
                .count(),
            1
        );
    }

    #[test]
    fn utc_timestamps_without_a_date_library() {
        assert_eq!(utc_iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(utc_iso(1_795_269_787_123), "2026-11-21T14:03:07.123Z");
        assert_eq!(
            utc_iso(1_709_164_800_000),
            "2024-02-29T00:00:00.000Z",
            "leap day"
        );
        assert_eq!(utc_iso(1_704_067_199_999), "2023-12-31T23:59:59.999Z");
    }

    /// Every fill gets a row in the execution log whose +5 s / +30 s markouts arrive later, and the
    /// same numbers end up in Export Session CSV.
    #[test]
    fn fill_markouts_in_log_and_csv() {
        let (mut core, _rx, _ui) = offline_core(8);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 1))); // mid 9.98
        let t = now_ms();
        let fill = Fill {
            coin: coin.clone(),
            oid: 1,
            cloid: None,
            tid: 77,
            px: Decimal::from_str("9.95").unwrap(),
            sz: Decimal::from(2),
            is_buy: true,
            fee: Some(0.006),
            builder_fee: Some(0.001),
            fee_base: None,
            crossed: false,
            time_ms: t,
        };
        core.route_fill(fill.clone());
        core.route_fill(fill); // a replay after a reconnect is ignored
        let rows: Vec<&ExecLogEntry> = core.exec_log.iter().filter(|e| e.fill).collect();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].kind, rows[0].result.as_str()), ("fill", "maker"));
        assert!(
            rows[0].detail.starts_with("BUY 2 @ 9.95"),
            "{}",
            rows[0].detail
        );
        assert_eq!(
            rows[0].m5_bps, None,
            "the markout is pending (... in the table)"
        );

        // The clock is simulated: the market keeps streaming (a quiet, unchanged book) meanwhile.
        let streaming = |core: &mut Core, at: u64| {
            core.last_ws_rx_ms = at;
            core.book_rx.insert(coin.clone(), at);
        };
        core.poll_markouts(t + 4_999);
        assert_eq!(core.exec_log.iter().find(|e| e.fill).unwrap().m5_bps, None);
        streaming(&mut core, t + 5_000);
        core.poll_markouts(t + 5_000);
        let row = core.exec_log.iter().find(|e| e.fill).unwrap();
        let expected = (9.98 - 9.95) / 9.95 * 10_000.0;
        assert!(
            (row.m5_bps.unwrap() - expected).abs() < 1e-6,
            "{:?}",
            row.m5_bps
        );
        assert!((row.m5_usd.unwrap() - 0.06).abs() < 1e-9, "2 x $0.03");
        assert_eq!(row.m30_bps, None);
        streaming(&mut core, t + 30_000);
        core.poll_markouts(t + 30_000);
        assert!(core
            .exec_log
            .iter()
            .find(|e| e.fill)
            .unwrap()
            .m30_bps
            .is_some());

        let csv = fills_csv(&core.fill_journal, &core.funding.session);
        let lines: Vec<&str> = csv.lines().collect();
        assert_eq!(lines.len(), 2, "{csv}");
        assert!(lines[0].starts_with("time_utc,trade_id,market,name,owner,side"));
        assert!(lines[1].contains(&format!(",77,{coin},{coin},external,BUY,9.95,2,19.90,maker,0.006000,0.001000,{expected:.2},0.0600,")), "{}", lines[1]);
        let card = core.scorecard();
        assert_eq!((card.markouts_5s, card.markouts_30s), (1, 1));
        assert!(
            (card.kerf_fee_usd - 0.001).abs() < 1e-12,
            "the builder fee of the fill"
        );
        // The journal is bounded.
        for tid in 1_000..1_000 + MAX_FILL_JOURNAL as u64 + 10 {
            let f = Fill {
                tid,
                time_ms: t,
                ..fill_template(&coin)
            };
            core.route_fill(f);
        }
        assert_eq!(core.fill_journal.len(), MAX_FILL_JOURNAL);
        assert!(core.exec_log.len() <= MAX_EXEC_LOG);
    }

    fn temp_journal(tag: &str) -> (std::path::PathBuf, crate::journal::Journal) {
        let dir = std::env::temp_dir().join(format!(
            "kerf-core-journal-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-journal-mainnet-paper.jsonl");
        (
            path.clone(),
            crate::journal::Journal::open(path, crate::journal::JOURNAL_LIMIT),
        )
    }

    /// Every fill reaches the journal once, with its markouts and what it realized: in paper from
    /// the session's own position, live from the exchange's `closedPnl`.
    #[test]
    fn journal_keeps_fills_markouts_and_realized_pnl() {
        let (mut core, _rx, _ui) = offline_core(8);
        let (path, journal) = temp_journal("fills");
        core.journal = Some(journal);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 1)));
        let t = now_ms();
        let buy = Fill {
            tid: 1,
            is_buy: true,
            px: Decimal::from_str("9.95").unwrap(),
            sz: Decimal::from(2),
            fee: Some(0.006),
            builder_fee: Some(0.001),
            crossed: false,
            time_ms: t,
            ..fill_template(&coin)
        };
        core.route_fill(buy.clone());
        core.route_fill(buy); // replayed after a reconnect: once in the journal too
        let sell = Fill {
            tid: 2,
            is_buy: false,
            px: Decimal::from_str("10.05").unwrap(),
            sz: Decimal::from(1),
            fee: Some(0.0045),
            time_ms: t + 1,
            ..fill_template(&coin)
        };
        core.route_fill(sell);
        core.last_ws_rx_ms = t + 5_000;
        core.book_rx.insert(coin.clone(), t + 5_000);
        core.poll_markouts(t + 5_000);

        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        assert_eq!(data.fills.len(), 2);
        let (first, second) = (&data.fills[0], &data.fills[1]);
        assert_eq!(
            (first.fill.tid, first.fill.is_buy, first.fill.maker),
            (1, true, true)
        );
        assert_eq!(
            first.fill.realized_pnl_usd,
            Some(0.0),
            "opening a position realizes nothing"
        );
        assert!(first.m5.is_some(), "the +5 s markout is joined to its fill");
        assert!(
            (second.fill.realized_pnl_usd.unwrap() - 0.10).abs() < 1e-9,
            "1 of 2 sold 0.10 above the entry: {:?}",
            second.fill.realized_pnl_usd
        );
        assert_eq!(second.fill.fee_usd, Some(0.0045));
        let summary = data.summary(crate::journal::Range::All, 0, 0);
        assert_eq!(summary.total.trades, 2);
        assert!(
            (summary.total.net_pnl_usd - (0.10 - 0.006 - 0.0045)).abs() < 1e-9,
            "{:?}",
            summary.total
        );

        // Live: the exchange's closedPnl is what counts, not the desk's own arithmetic.
        core.exec_mode = ExecMode::Live;
        let user_fill: UserFill = serde_json::from_value(json!({
            "coin": coin, "px": "10.1", "sz": "1", "side": "A", "time": t + 2, "oid": 5, "tid": 3,
            "crossed": true, "fee": "0.0045", "closedPnl": "1.25"
        }))
        .unwrap();
        core.route_user_fill(user_fill);
        assert_eq!(
            core.incoming_closed_pnl, None,
            "nothing is left over for the next fill"
        );
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        assert_eq!(data.fills.len(), 3);
        assert_eq!(data.fills[2].fill.realized_pnl_usd, Some(1.25));
        assert!(!data.fills[2].fill.maker);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// A finished task is written once with what it saved; one that filled nothing is not written.
    #[test]
    fn finished_tasks_journaled_once() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let (path, journal) = temp_journal("tasks");
        core.journal = Some(journal);
        let coin = core.universe.markets[1].coin.clone();
        let mid = core.universe.markets[1].ctx.unwrap().mark_px;
        core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 1)));
        let start = |core: &mut Core| {
            let params = ChaseParams {
                coin: coin.clone(),
                is_buy: true,
                usd: Some(50.0),
                size: None,
                offset_ticks: 0,
                max_chase_bps: default_max_chase(),
                slice_usd: None,
                reduce_only: false,
                min_requote_ms: None,
                shield_enabled: Some(false),
                exchange_stop: None,
                stealth: false,
                split: false,
                zero_overfill: false,
                toxicity: None,
                urgency: None,
                join_best: false,
                from_bot: false,
                limit_px: None,
            };
            core.on_api(ApiRequest::ChaseStart(params)).unwrap()["id"]
                .as_u64()
                .unwrap() as u32
        };
        // one canceled before any fill: nothing to write
        let idle = start(&mut core);
        pump(&mut core, &mut rx);
        let _ = core.on_api(ApiRequest::ChaseCancel { id: idle });
        pump(&mut core, &mut rx);
        // it ends once the settle window for late fills is over
        let commands = core
            .chases
            .get_mut(&idle)
            .map(|c| c.on_tick(now_ms() + 10_000))
            .unwrap_or_default();
        core.run_cmds(Owner::Chase(idle), commands);
        pump(&mut core, &mut rx);
        assert!(
            core.chases[&idle].is_terminal(),
            "{:?}",
            core.chases[&idle].outcome()
        );
        // one filled by a seller trading through its bid
        let filled = start(&mut core);
        pump(&mut core, &mut rx);
        let bid = core.books[&coin].best_bid().unwrap().px;
        core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
            coin: coin.clone(),
            side: "A".into(),
            px: bid - Decimal::new(1, 2),
            sz: Decimal::from(1_000),
            time: now_ms(),
            tid: 99,
            users: None,
        }]));
        pump(&mut core, &mut rx);
        assert!(
            core.chases[&filled].is_terminal(),
            "{:?}",
            core.chases[&filled].outcome()
        );
        for _ in 0..3 {
            core.journal_finished_tasks(now_ms());
        }
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        assert_eq!(data.tasks.len(), 1, "{:?}", data.tasks);
        let task = &data.tasks[0];
        assert_eq!(
            (task.id, task.kind, task.coin.as_str()),
            (
                u64::from(filled),
                crate::journal::TaskKind::Maker,
                coin.as_str()
            )
        );
        assert!(task.volume_usd >= 49.0, "{task:?}");
        assert_eq!(task.saved_vs_twap_usd, None);
        assert!((task.saved_vs_taker_usd - core.chases[&filled].savings().saved_usd).abs() < 1e-12);
        assert_eq!(data.fills.len(), 1);
        // the owner is the number of the task whatever the tool: the tool is written beside it
        let fill = &data.fills[0].fill;
        assert_eq!(
            (fill.owner.clone(), fill.tool.as_str()),
            (format!("engine#{filled}"), "chase")
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// A market order with a stop is worked as a task of urgency Now. The person pressed Market: its fill is by hand in
    /// Results, as a market order without a stop is, and not a Smart Maker's.
    #[test]
    fn a_market_order_with_a_stop_is_not_the_smart_makers() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let (path, journal) = temp_journal("at-once");
        core.journal = Some(journal);
        let coin = core.universe.markets[1].coin.clone();
        let mid = core.universe.markets[1].ctx.unwrap().mark_px;
        core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 1)));
        let params = ChaseParams {
            coin,
            is_buy: true,
            usd: Some(50.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: default_max_chase(),
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: None,
            shield_enabled: Some(false),
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: Some(hl_engines::urgency::Urgency::Now),
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        // the same from a bot (the automation API) is no order of the person's
        let of_bot = ChaseParams {
            from_bot: true,
            ..params.clone()
        };
        let mut seen = 0;
        for (params, tool) in [(params, "manual"), (of_bot, "chase")] {
            core.on_api(ApiRequest::ChaseStart(params)).unwrap();
            pump(&mut core, &mut rx);
            let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
            assert!(data.fills.len() > seen, "it takes at once");
            for entry in &data.fills[seen..] {
                assert_eq!(
                    (entry.fill.maker, entry.fill.tool.as_str()),
                    (false, tool),
                    "{:?}",
                    entry.fill
                );
            }
            seen = data.fills.len();
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// A task dismissed (or pruned) right after it finished, before the once-a-second pass, still
    /// gets its line in the journal - once.
    #[test]
    fn dismissed_task_still_journaled() {
        let (mut core, mut rx, _ui) = offline_core(8);
        let (path, journal) = temp_journal("dismissed");
        core.journal = Some(journal);
        let coin = core.universe.markets[1].coin.clone();
        let mid = core.universe.markets[1].ctx.unwrap().mark_px;
        core.on_ws(WsEvent::Book(synthetic_book(&coin, mid, 1)));
        let params = ChaseParams {
            coin: coin.clone(),
            is_buy: true,
            usd: Some(50.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: default_max_chase(),
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: None,
            shield_enabled: Some(false),
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        let id = core.on_api(ApiRequest::ChaseStart(params)).unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        pump(&mut core, &mut rx);
        let bid = core.books[&coin].best_bid().unwrap().px;
        core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
            coin: coin.clone(),
            side: "A".into(),
            px: bid - Decimal::new(1, 2),
            sz: Decimal::from(1_000),
            time: now_ms(),
            tid: 98,
            users: None,
        }]));
        pump(&mut core, &mut rx);
        assert!(core.chases[&id].is_terminal());
        core.on_api(ApiRequest::Dismiss { id }).unwrap();
        assert!(!core.chases.contains_key(&id));
        core.journal_finished_tasks(now_ms());
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        assert_eq!(
            data.tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
            [u64::from(id)]
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    fn fill_template(coin: &str) -> Fill {
        Fill {
            coin: coin.to_string(),
            oid: 1,
            cloid: None,
            tid: 0,
            px: Decimal::from(10),
            sz: Decimal::from(1),
            is_buy: false,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms: 0,
        }
    }
}
