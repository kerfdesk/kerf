// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Several desks in one process, one per account, and copy trading between them.
//!
//! The desk on screen is `AppState::core`. A desk whose account the user switches away from keeps
//! running in the background when it has work to finish (engines, stops, protectors) or takes part
//! in copy trading: its engines, exchange stops, dead man's switch, journal and standing store go
//! on as before, it only stops talking to the browser and hands the market data recording to the
//! desk in front. Switching back brings the same desk to the front, in the mode it ran in. All
//! desks of one agent key draw their nonces from one counter (`hl_core::client::nonces_for`), and
//! each desk tags its client order ids with a session tag of its own.
//!
//! Copy / Lead: the fills of a leading desk are mirrored on follower desks, each sized by its
//! share of the leader's equity or by a fixed ratio, and clipped to its own limits (largest order,
//! largest position) by the follower desk itself (`Core::copy_follow`). What closes is a part, not a
//! size: the follower closes the same part of what the copy opened there as the leader closed of its
//! position, whatever happened to either account's equity since. Every follower gets its
//! orders on its own: a refusal, a slow answer or a stopped follower changes nothing for the
//! others. A follower that lost more than its loss limit since copying started, by its equity or by
//! its trades, opens nothing more and still copies the leader's closes. Copying is off at every start and runs only while switched on.
//!
//! The group (Multi-Account Desk): the leader and every follower that is on share one risk contour,
//! a daily loss limit counted from the start of the UTC day over all their accounts (see
//! `crate::desks_group`). At the limit copying stops, every desk cancels and, by the setting,
//! flattens, and the reason is written to every desk's log. FLATTEN ALL ACCOUNTS does the same on
//! request. A copied order is never sent once the group has been stopped.

use crate::core::{
    ApiRequest, CopyFill, CopyOrderParams, CoreMsg, FollowOrder, MAX_COPY_SLIPPAGE_BPS,
};
use crate::desks_group::{
    cancel_all, flatten_all, group_total, judge, note_all, read_days, warm, AccountDay, Breach,
    DayAsked, GroupReport, Target, FLATTEN_SETTLE, NOTE_WAIT,
};
use futures_util::future::join_all;
use hl_core::{now_ms, Network};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, oneshot};

/// How a desk is reached from outside its core: to send it requests and to follow its fills.
#[derive(Clone)]
pub struct DeskLink {
    /// the account, lowercase hex
    pub address: String,
    pub tx: mpsc::UnboundedSender<CoreMsg>,
    pub copy: broadcast::Sender<CopyFill>,
    /// the desk's panic epoch (see `core_panic.rs`)
    pub epoch: Arc<std::sync::atomic::AtomicU64>,
}

impl DeskLink {
    /// The desk's panic epoch now: what is decided at this moment is stamped with it.
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    /// A request decided in `epoch`: if the desk's kill switch was pressed since, it opens nothing.
    pub async fn request_at(&self, epoch: u64, request: ApiRequest) -> Result<Value, String> {
        self.request(ApiRequest::Stamped {
            epoch,
            inner: Box::new(request),
        })
        .await
    }

    pub async fn request(&self, request: ApiRequest) -> Result<Value, String> {
        self.send(request)?.await
    }

    /// Puts a request into the desk's queue now, behind what is there already; its answer is what is returned to
    /// wait for.
    pub fn send(
        &self,
        request: ApiRequest,
    ) -> Result<impl Future<Output = Result<Value, String>> + Send + 'static, String> {
        let (reply, response) = oneshot::channel();
        self.tx
            .send(CoreMsg::Api(request, reply))
            .map_err(|_| "that desk is not running".to_string())?;
        Ok(async move {
            response
                .await
                .map_err(|_| "that desk dropped the request".to_string())?
        })
    }

    /// A request with a deadline. Whoever asks more desks than one asks with this: a desk that has stopped
    /// answering keeps neither the asker nor the other desks.
    pub async fn within(&self, wait: Duration, request: ApiRequest) -> Result<Value, String> {
        tokio::time::timeout(wait, self.request(request))
            .await
            .unwrap_or_else(|_| Err(format!("no answer within {} s", wait.as_secs_f64())))
    }
}

/// A desk running in the background (another account than the one on screen).
pub struct Desk {
    pub address: String,
    pub network: Network,
    pub handle: crate::core::CoreHandle,
    pub since_ms: u64,
    /// it went on here because it had work when the screen moved on, not because it was started here: it ends once the
    /// work is done
    pub leaves: bool,
    /// looks in a row at which it had nothing left to do
    pub idle_looks: u32,
}

impl Desk {
    pub fn link(&self) -> DeskLink {
        DeskLink {
            address: self.address.clone(),
            tx: self.handle.tx.clone(),
            copy: self.handle.copy.clone(),
            epoch: self.handle.epoch.clone(),
        }
    }
}

/// WebSocket connections one desk holds on Hyperliquid for as long as it runs: its own stream
/// (the account, the books and the prints it trades on), the coarse books, the radar. They are
/// opened in `core::spawn`, in PAPER as in LIVE.
pub const WS_PER_DESK: usize = 3;
/// Connections the desks of one process may hold together. Hyperliquid allows 10 WebSocket
/// connections per IP address ("Rate limits and user limits"), counted over every program on the
/// machine and every machine behind the same address; one is left for `kerf record` or another
/// tool. Past the limit the exchange refuses a connection, and a desk without one of its streams
/// is a desk that does not see its market.
pub const WS_BUDGET: usize = 9;
/// Most desks one process runs at once (the one on screen included): what [`WS_BUDGET`] holds.
/// It was 8 before 1.2.2 - up to 24 connections against the exchange's 10.
pub const MAX_DESKS: usize = WS_BUDGET / WS_PER_DESK;
// Checked when this is compiled: the desks stay under the exchange's ten connections.
const _: () = assert!(MAX_DESKS * WS_PER_DESK < 10);
/// Why there are no more, in the words every refusal and the page carry.
pub const DESKS_LIMIT_WHY: &str =
    "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address";
/// Most followers one leader's settings list. Each follower that copies needs a desk of its own,
/// so [`MAX_DESKS`] decides how many copy at once: [`MAX_COPYING_FOLLOWERS`].
pub const MAX_FOLLOWERS: usize = 7;
/// Most followers that copy at once: the desks left beside the leader's.
pub const MAX_COPYING_FOLLOWERS: usize = MAX_DESKS - 1;

/// Why a copy with `enabled` followers switched on cannot run, if it cannot: it needs a desk for
/// the leader and one for each of them.
pub fn copy_desks_refusal(enabled: usize) -> Option<String> {
    (enabled > MAX_COPYING_FOLLOWERS).then(|| {
        format!(
            "this copy has {enabled} followers switched on and needs {} desks; at most {MAX_DESKS} desks run at once ({DESKS_LIMIT_WHY}): switch followers off until {MAX_COPYING_FOLLOWERS} are on",
            enabled + 1
        )
    })
}
pub const COPY_FILE: &str = "kerf-copy.json";
/// The version of the copy settings file.
pub const COPY_SCHEMA: u32 = 1;
pub const DEFAULT_COPY_SLIPPAGE_BPS: f64 = 30.0;
/// Copy Stagger: the longest gap that can be set between the copies of one fill, in ms.
pub const MAX_COPY_STAGGER_MS: u64 = 100;
/// ...and the gap used when none is set, from [`STAGGER_FROM_FOLLOWERS`] followers on.
pub const AUTO_COPY_STAGGER_MS: u64 = 25;
/// With fewer followers than this the copies of a fill go out together unless a gap is set.
pub const STAGGER_FROM_FOLLOWERS: usize = 3;
/// Above this share of the IP address's REST allowance the copies of a fill are spread wider.
const IP_BUSY_SHARE: f64 = 0.8;
/// ...and above this one much wider: the burst must not be what earns the IP address an HTTP
/// 429.
const IP_FULL_SHARE: f64 = 0.95;
/// The smallest and the largest fixed multiplier a follower may copy with (0.5x, 1x and 2x are the
/// presets; anything in between and a little beyond is allowed, never a hundredfold).
pub const MIN_FIXED_RATIO: f64 = 0.01;
pub const MAX_FIXED_RATIO: f64 = 10.0;
/// The largest daily loss limit of a group, in USD (a typo guard, not a recommendation).
pub const MAX_GROUP_LOSS_USD: f64 = 100_000_000.0;
/// Events of the copy kept for the desk to show.
const COPY_EVENTS: usize = 100;

fn default_slippage() -> f64 {
    DEFAULT_COPY_SLIPPAGE_BPS
}

fn yes() -> bool {
    true
}

/// How a follower's orders are sized from the leader's fills.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", content = "value", rename_all = "snake_case")]
pub enum Sizing {
    /// proportional to equity: the follower's equity over the leader's, read at each fill
    Equity,
    /// a fixed multiplier: 0.5 copies half of every fill, 2 copies twice as much
    Fixed(f64),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Follower {
    pub address: String,
    pub sizing: Sizing,
    /// the hard cap on one copied trade, in USD, with either sizing (larger ones are clipped)
    #[serde(default)]
    pub max_order_usd: Option<f64>,
    /// the largest position this follower may build on one market, in USD
    #[serde(default)]
    pub max_position_usd: Option<f64>,
    /// a loss of the follower's equity since copying started, in USD, that takes it out
    #[serde(default)]
    pub kill_loss_usd: Option<f64>,
    #[serde(default = "yes")]
    pub enabled: bool,
}

/// The one risk contour of the group: the leader and every follower together.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct GroupLimits {
    /// what the whole group may lose since the UTC day began (realized after fees plus
    /// unrealized, all accounts together), in USD; `None`: no shared limit
    #[serde(default)]
    pub daily_loss_usd: Option<f64>,
    /// at the limit every account is flattened, not only cancelled (on unless switched off)
    #[serde(default = "yes")]
    pub flatten_on_breach: bool,
}

impl Default for GroupLimits {
    fn default() -> Self {
        GroupLimits {
            daily_loss_usd: None,
            flatten_on_breach: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CopyConfig {
    pub leader: String,
    pub followers: Vec<Follower>,
    /// how far beyond the touch a copied IOC may fill, in bps
    #[serde(default = "default_slippage")]
    pub slippage_bps: f64,
    #[serde(default)]
    pub group: GroupLimits,
    /// Copy Stagger: the gap between the copies of one fill, in ms (0-100). The followers of a
    /// group trade from one IP address and, on a thin book, against each other's orders: sending
    /// them a few milliseconds apart keeps a burst of seven from arriving as one. `None`: 25 ms
    /// from three followers on, none below.
    #[serde(default)]
    pub stagger_ms: Option<u64>,
}

/// When the copy of follower number `slot` (0 = first) goes out, in ms after the fill was
/// decided: `stagger_ms` apart, wider when this process has already spent most of the address's
/// REST allowance (every desk of the group draws on the same one).
pub fn copy_pace_ms(slot: usize, stagger_ms: u64, ip_used: u32, ip_cap: u32) -> u64 {
    let share = if ip_cap == 0 {
        0.0
    } else {
        f64::from(ip_used) / f64::from(ip_cap)
    };
    let gap = if share >= IP_FULL_SHARE {
        stagger_ms.max(1_000)
    } else if share >= IP_BUSY_SHARE {
        (stagger_ms * 4).max(100)
    } else {
        stagger_ms
    };
    gap * slot as u64
}

fn address_of(text: &str) -> Result<String, String> {
    hl_core::signing::Address::from_hex(text.trim())
        .map(|a| a.to_hex().to_ascii_lowercase())
        .map_err(|_| {
            format!(
                "{:?} is not an account address",
                text.chars().take(64).collect::<String>()
            )
        })
}

impl CopyConfig {
    /// The gap between the copies of one fill, in ms: the one set, or the default for the number
    /// of followers that take part.
    pub fn stagger(&self) -> u64 {
        match self.stagger_ms {
            Some(ms) => ms.min(MAX_COPY_STAGGER_MS),
            None if self.followers.iter().filter(|f| f.enabled).count()
                >= STAGGER_FROM_FOLLOWERS =>
            {
                AUTO_COPY_STAGGER_MS
            }
            None => 0,
        }
    }

    /// The settings with addresses in one form, or why they cannot be used. `saved`: the accounts
    /// saved on this network (lowercase hex); every one named here must be among them.
    pub fn checked(&self, saved: &[String]) -> Result<CopyConfig, String> {
        let leader = address_of(&self.leader)?;
        if self.followers.is_empty() || self.followers.len() > MAX_FOLLOWERS {
            return Err(format!(
                "a leader has 1 to {MAX_FOLLOWERS} followers, these settings {}",
                self.followers.len()
            ));
        }
        if !(1.0..=MAX_COPY_SLIPPAGE_BPS).contains(&self.slippage_bps) {
            return Err(format!(
                "the slippage cap is 1 to {MAX_COPY_SLIPPAGE_BPS:.0} bps"
            ));
        }
        if self.stagger_ms.is_some_and(|ms| ms > MAX_COPY_STAGGER_MS) {
            return Err(format!("the Copy Stagger is 0 to {MAX_COPY_STAGGER_MS} ms"));
        }
        if let Some(limit) = self.group.daily_loss_usd {
            if !(limit.is_finite() && limit > 0.0 && limit <= MAX_GROUP_LOSS_USD) {
                return Err(
                    "the group's daily loss limit is a positive amount in USD, or empty".into(),
                );
            }
        }
        let known = |address: &str| saved.iter().any(|s| s.eq_ignore_ascii_case(address));
        if !known(&leader) {
            return Err(format!(
                "the leader {} is not a saved account of this network",
                short(&leader)
            ));
        }
        let mut followers = Vec::new();
        for follower in &self.followers {
            let address = address_of(&follower.address)?;
            if address == leader {
                return Err("the leader cannot follow itself".into());
            }
            if followers.iter().any(|f: &Follower| f.address == address) {
                return Err(format!("{} follows twice", short(&address)));
            }
            if !known(&address) {
                return Err(format!(
                    "the follower {} is not a saved account of this network",
                    short(&address)
                ));
            }
            if let Sizing::Fixed(ratio) = follower.sizing {
                if !(ratio.is_finite() && (MIN_FIXED_RATIO..=MAX_FIXED_RATIO).contains(&ratio)) {
                    return Err(format!(
                        "{}: a fixed multiplier is from {MIN_FIXED_RATIO} to {MAX_FIXED_RATIO}",
                        short(&address)
                    ));
                }
            }
            for (value, what) in [
                (follower.max_order_usd, "largest order"),
                (follower.max_position_usd, "largest position"),
                (follower.kill_loss_usd, "loss limit"),
            ] {
                if value.is_some_and(|v| !(v.is_finite() && v > 0.0)) {
                    return Err(format!(
                        "{}: the {what} is a positive amount in USD, or empty",
                        short(&address)
                    ));
                }
            }
            followers.push(Follower {
                address,
                ..follower.clone()
            });
        }
        Ok(CopyConfig {
            leader,
            followers,
            slippage_bps: self.slippage_bps,
            group: self.group,
            stagger_ms: self.stagger_ms,
        })
    }
}

pub fn short(address: &str) -> String {
    if address.len() > 12 {
        format!("{}..{}", &address[..6], &address[address.len() - 4..])
    } else {
        address.to_string()
    }
}

/// An account as the person is told of it: its name, and its address beside it unless that is the name.
pub fn who(name: &str, address: &str) -> String {
    let address = short(address);
    if name == address {
        address
    } else {
        format!("{name} ({address})")
    }
}

pub fn copy_file(dir: &Path) -> PathBuf {
    dir.join(COPY_FILE)
}

/// The saved copy settings of each network (`None`: none saved, or the file was set aside, which
/// `note` says).
pub fn load_copy(dir: &Path) -> (HashMap<String, CopyConfig>, Option<String>) {
    use crate::schema::{read_json, Loaded};
    match read_json::<HashMap<String, CopyConfig>>(&copy_file(dir), COPY_SCHEMA, |_, data| Ok(data))
    {
        Loaded::Missing => (HashMap::new(), None),
        Loaded::Read(all) => (all, None),
        Loaded::SetAside(why) => (HashMap::new(), Some(why)),
    }
}

pub fn save_copy(dir: &Path, network: Network, config: &CopyConfig) -> Result<(), String> {
    let (mut all, _) = load_copy(dir);
    all.insert(network.to_string(), config.clone());
    crate::schema::write_json(&copy_file(dir), COPY_SCHEMA, &all).map_err(|e| e.to_string())
}

/// One thing the copy did.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CopyEvent {
    pub t_ms: u64,
    /// the follower it is about, empty for the leader
    pub follower: String,
    /// "copied", "skipped", "failed", "stopped", "missed"
    pub kind: &'static str,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct FollowerStatus {
    pub address: String,
    pub copied: u64,
    pub skipped: u64,
    pub failed: u64,
    pub last: Option<String>,
    /// equity when copying started, and now
    pub equity_start: Option<f64>,
    pub equity_now: Option<f64>,
    /// why this follower is out of the copy
    pub stopped: Option<String>,
    /// what this account made or lost since the UTC day began (realized after fees plus unrealized)
    pub day_pnl_usd: Option<f64>,
    /// what its trades made since copying started: in PAPER the account's equity does not move
    #[serde(skip)]
    pub result: crate::desks_group::ResultSince,
}

impl FollowerStatus {
    /// Past its loss limit: the reason, the first time it is seen. The larger of the two losses
    /// counts, the equity's and its trades' own.
    pub(crate) fn over_loss_limit(&mut self, limit: Option<f64>) -> Option<String> {
        let limit = limit.filter(|_| self.stopped.is_none())?;
        let fell = self.equity_start.zip(self.equity_now).map(|(a, b)| a - b);
        let lost = self.result.lost();
        let why = if fell.is_some_and(|f| f > limit && f >= lost.unwrap_or(f)) {
            format!("equity fell ${:.2}", fell?)
        } else if lost.is_some_and(|l| l > limit) {
            format!("its trades lost ${:.2}", lost?)
        } else {
            return None;
        };
        let why = format!("{why} since copying started (limit ${limit:.2})");
        self.stopped = Some(why.clone());
        Some(why)
    }
}

/// The group's limit as it stands: what the accounts made or lost today, and the breach if there
/// was one.
#[derive(Debug, Clone, Default, Serialize)]
pub struct GroupStatus {
    pub limit_usd: Option<f64>,
    pub flatten_on_breach: bool,
    /// all accounts together; `None` until the first read
    pub total_usd: Option<f64>,
    pub accounts: Vec<AccountDay>,
    pub breach: Option<GroupBreach>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GroupBreach {
    pub t_ms: u64,
    pub reason: String,
    pub loss_usd: f64,
    pub limit_usd: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CopyStatus {
    pub running: bool,
    pub leader: String,
    pub started_ms: u64,
    pub fills: u64,
    pub missed: u64,
    pub followers: Vec<FollowerStatus>,
    pub group: GroupStatus,
    /// why copying ended before anyone stopped it (a breached limit, FLATTEN ALL ACCOUNTS)
    pub ended: Option<String>,
    /// what the last cancel / flatten of the whole group did, account by account
    pub report: Option<GroupReport>,
    /// `GROUP DIRECTION DESYNC`: followers on the other side of the market from the leader
    pub desync: Vec<DirectionDesync>,
    /// newest first
    pub events: VecDeque<CopyEvent>,
}

impl CopyStatus {
    fn note(&mut self, follower: &str, kind: &'static str, text: String) {
        if self.events.len() >= COPY_EVENTS {
            self.events.pop_back();
        }
        self.events.push_front(CopyEvent {
            t_ms: now_ms(),
            follower: follower.to_string(),
            kind,
            text,
        });
    }

    fn follower(&mut self, address: &str) -> Option<&mut FollowerStatus> {
        self.followers.iter_mut().find(|f| f.address == address)
    }

    /// `order` has waited and leaves now: a follower past its loss limit by this time opens nothing,
    /// though the copy was decided before. `false`: nothing of it is left to send.
    fn still_goes(&mut self, address: &str, order: &mut CopyOrderParams, part: f64) -> bool {
        let Some(entry) = self.follower(address) else {
            return true;
        };
        if entry.stopped.is_none() || order.open_sz <= 0.0 {
            return true;
        }
        order.open_sz = 0.0;
        order.source = format!("{}, closes only", order.source);
        if part > 0.0 {
            return true;
        }
        let why = "past its loss limit before this copy left: nothing opens".to_string();
        entry.skipped += 1;
        entry.last = Some(why.clone());
        self.note(address, "skipped", why);
        false
    }
}

pub type Equities = Arc<Mutex<HashMap<String, f64>>>;

/// Fills of the leader that arrive within this long of each other, on one market and side, are
/// copied as one order: an IOC that takes two levels fills twice, and each follower's share of a
/// part could fall under the exchange's $10 minimum on its own.
pub const COPY_BATCH_MS: u64 = 150;

/// The leader's fills copied together: what they closed and what they opened, summed.
#[derive(Debug, Clone, PartialEq)]
pub struct CopyBatch {
    pub coin: String,
    pub is_buy: bool,
    pub spot: bool,
    pub sz: f64,
    pub reduce: f64,
    pub open: f64,
    /// the size of the position its closing part started from
    pub from: f64,
    pub tids: Vec<u64>,
}

impl CopyBatch {
    pub fn of(fill: &CopyFill) -> CopyBatch {
        let (reduce, open) = fill.split();
        CopyBatch {
            coin: fill.coin.clone(),
            is_buy: fill.is_buy,
            spot: fill.spot,
            sz: fill.sz,
            reduce,
            open,
            from: if reduce > 0.0 {
                fill.start_position.abs()
            } else {
                0.0
            },
            tids: vec![fill.tid],
        }
    }

    /// Takes `fill` in when it is of the same market and side.
    pub fn take(&mut self, fill: &CopyFill) -> bool {
        if fill.coin != self.coin || fill.is_buy != self.is_buy {
            return false;
        }
        let (reduce, open) = fill.split();
        self.sz += fill.sz;
        self.reduce += reduce;
        self.open += open;
        if reduce > 0.0 {
            // the fills of one millisecond may come in any order: the first one saw the most
            self.from = self.from.max(fill.start_position.abs());
        }
        self.tids.push(fill.tid);
        true
    }

    /// The part of its position the leader closed, 0 to 1.
    pub fn part(&self) -> f64 {
        if self.reduce <= 0.0 {
            0.0
        } else if self.from <= 0.0 {
            1.0
        } else {
            (self.reduce / self.from).min(1.0)
        }
    }
}

/// How much of the leader's fill a follower copies, and in what words.
#[derive(Debug, Clone, PartialEq)]
pub struct Ratio {
    pub value: f64,
    /// "0.5x of every fill" or "equity share 25.0% (its $250.00 over the leader's $1,000.00)"
    pub words: String,
}

/// The follower's share of the leader's size: its fixed multiplier, or its equity over the leader's.
pub fn ratio_of(
    follower: &Follower,
    leader_equity: Option<f64>,
    follower_equity: Option<f64>,
) -> Result<Ratio, String> {
    match follower.sizing {
        Sizing::Fixed(value) => Ok(Ratio {
            value,
            words: format!("{}x of every fill", trim_number(value)),
        }),
        Sizing::Equity => match (leader_equity, follower_equity) {
            (Some(leader), Some(own)) if leader > 0.0 && own > 0.0 => Ok(Ratio {
                value: own / leader,
                words: format!(
                    "equity share {:.1}% (its ${own:.2} over the leader's ${leader:.2})",
                    own / leader * 100.0
                ),
            }),
            _ => Err("the equity of the leader or of this follower is not known yet".to_string()),
        },
    }
}

/// `2` for 2.0, `0.5` for 0.5: no trailing zeros.
fn trim_number(value: f64) -> String {
    let text = format!("{value:.4}");
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Copies too small to send. A partial fill of the leader, scaled to a small follower, is often
/// worth less than the exchange's $10 minimum: on its own it cannot be sent, and dropped silently
/// the follower ends up with less than its share for good. So the opening size that was not sent
/// is owed: it is added to the follower's next copy on the same market and side, until the sum
/// clears the minimum. When the leader trades the other way on that market before it does, what
/// was owed is dropped - the leader took that exposure off again. So is what a copy decided before
/// that turn is still to be answered: its answer may come after the turn.
#[derive(Debug, Default)]
pub struct OwedOpens {
    /// (follower, market) -> (side, coins owed)
    owed: HashMap<(String, String), (bool, f64)>,
    /// (follower, market) -> the side last copied there, and how often what was owed was dropped
    turns: HashMap<(String, String), (bool, u64)>,
}

impl OwedOpens {
    /// Before a copy goes out: what the follower is owed on this market and side is added to the
    /// order's opening size (and answered); what it was owed on the other side is forgotten.
    pub fn apply(&mut self, follower: &str, order: &mut CopyOrderParams) -> f64 {
        let key = (follower.to_string(), order.coin.clone());
        let (side, turn) = self.turns.entry(key.clone()).or_insert((order.is_buy, 0));
        if *side != order.is_buy {
            (*side, *turn) = (order.is_buy, *turn + 1);
        }
        match self.owed.remove(&key) {
            Some((is_buy, owed)) if is_buy == order.is_buy && owed.is_finite() && owed > 0.0 => {
                order.open_sz += owed;
                owed
            }
            _ => 0.0,
        }
    }

    /// The turn a copy just made ready ([`Self::apply`]) belongs to: its answer is settled with it.
    pub fn turn(&self, follower: &str, coin: &str) -> u64 {
        let key = (follower.to_string(), coin.to_string());
        self.turns.get(&key).map_or(0, |(_, turn)| *turn)
    }

    /// After the follower's answer: an opening size it could not send for being under the
    /// minimum is owed from now on, beside what is owed already (two copies may be on their way at
    /// once). Nothing of it is when the market turned since (`turn`).
    pub fn settle(&mut self, follower: &str, order: &CopyOrderParams, turn: u64, answer: &Value) {
        let under_min = answer["skipped"].as_array().is_some_and(|all| {
            all.iter()
                .filter_map(Value::as_str)
                .any(|text| text.contains(crate::core::OPEN_UNDER_MIN))
        });
        if under_min && order.open_sz > 0.0 && turn == self.turn(follower, &order.coin) {
            let key = (follower.to_string(), order.coin.clone());
            self.owed.entry(key).or_insert((order.is_buy, 0.0)).1 += order.open_sz;
        }
    }

    /// Nothing opens for `follower` any more: nothing is owed to it either, nor will be for what is on its way.
    pub fn forget(&mut self, follower: &str) {
        self.owed.retain(|(address, _), _| address != follower);
        for ((address, _), (_, turn)) in &mut self.turns {
            *turn += u64::from(address == follower);
        }
    }

    /// What `follower` is owed on `coin`: (side, coins).
    pub fn owed(&self, follower: &str, coin: &str) -> Option<(bool, f64)> {
        self.owed
            .get(&(follower.to_string(), coin.to_string()))
            .copied()
    }
}

/// A follower that holds the opposite side of the leader's position on a market.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DirectionDesync {
    pub follower: String,
    pub coin: String,
    pub leader_szi: f64,
    pub follower_szi: f64,
    pub since_ms: u64,
}

/// Whether a follower stands on the other side of the market from its leader: both hold a
/// position, in opposite directions. (A follower that is flat, or merely smaller, is not: that is
/// a cap or a skipped copy, shown in its own row.)
pub fn opposite_sides(leader_szi: f64, follower_szi: f64) -> bool {
    leader_szi != 0.0 && follower_szi != 0.0 && (leader_szi > 0.0) != (follower_szi > 0.0)
}

/// Whether a follower still holds a position on a market its leader has left: the leader is flat
/// there and the follower is not. A copied close that did not go through leaves this behind (so
/// does a position the follower held before the copy began, and a close skipped under $10).
pub fn left_behind(leader_szi: f64, follower_szi: f64) -> bool {
    leader_szi == 0.0 && follower_szi != 0.0
}

/// The opposite sides have to last this long before they are an alarm: a reverse reaches the
/// followers one after the other (Copy Stagger) and each closes before it opens.
pub const DESYNC_AFTER_MS: u64 = 3_000;
/// A follower that holds while its leader is flat is an alarm after this long: the close reaches
/// the followers a stagger apart (seconds each when the IP address's allowance is nearly spent),
/// and a follower desk that had not seen its own position yet sends its close as soon as it has.
pub const LEFT_BEHIND_AFTER_MS: u64 = 15_000;
// a close in its stagger is never taken for a follower left behind sooner than a reverse is
const _: () = assert!(LEFT_BEHIND_AFTER_MS > DESYNC_AFTER_MS);
/// The markets the direction watch looks at: the last ones the leader traded.
const DESYNC_COINS: usize = 8;

/// The order a follower gets for the leader's fills, or why it gets none. The closing part is sized
/// by the follower's desk (`CopyBatch::part` of what the copy holds there); `reduce_sz` is only what
/// it would be at the share of now.
pub fn plan_order(
    config: &CopyConfig,
    follower: &Follower,
    fill: &CopyBatch,
    leader_equity: Option<f64>,
    follower_equity: Option<f64>,
) -> Result<CopyOrderParams, String> {
    let ratio = match ratio_of(follower, leader_equity, follower_equity) {
        Ok(ratio) => ratio.value,
        // a close needs no share of now; nothing opens until it is known
        Err(_) if fill.reduce > 0.0 => 0.0,
        Err(why) => return Err(why),
    };
    let side = if fill.is_buy { "BUY" } else { "SELL" };
    let tids: Vec<String> = fill.tids.iter().map(u64::to_string).collect();
    Ok(CopyOrderParams {
        coin: fill.coin.clone(),
        is_buy: fill.is_buy,
        reduce_sz: fill.reduce * ratio,
        open_sz: fill.open * ratio,
        slippage_bps: config.slippage_bps,
        max_order_usd: follower.max_order_usd,
        max_position_usd: follower.max_position_usd,
        source: format!(
            "copy of {} {side} {} {} x {:.4} (fill {})",
            short(&config.leader),
            (fill.sz * 1e8).round() / 1e8,
            fill.coin,
            ratio,
            tids.join(", ")
        ),
    })
}

/// The words of a direction desync, the same in the copier's log and on the desks.
pub fn desync_text(d: &DirectionDesync) -> String {
    let side = |szi: f64| if szi > 0.0 { "LONG" } else { "SHORT" };
    if left_behind(d.leader_szi, d.follower_szi) {
        return format!(
            "GROUP DIRECTION DESYNC: follower {} is still {} {} {} while the leader is flat - a copied close did not go through (or the follower held this before the copy). Align it (closes the follower's position on {}), or close it by hand",
            short(&d.follower),
            side(d.follower_szi),
            d.follower_szi.abs(),
            d.coin,
            d.coin
        );
    }
    format!(
        "GROUP DIRECTION DESYNC: follower {} is {} {} {} while the leader is {} {} - a copy did not fill (slippage cap) and the follower is left on the old side. Align it (closes the follower's position on {}), or close it by hand",
        short(&d.follower),
        side(d.follower_szi),
        d.follower_szi.abs(),
        d.coin,
        side(d.leader_szi),
        d.leader_szi.abs(),
        d.coin
    )
}

/// Something is at work on every desk (an emergency button, the close at the group's limit): while there is any, no
/// desk is ended. Counted from `new` until it is dropped.
pub struct AtWork(Arc<AtomicUsize>);

impl AtWork {
    pub fn new(count: &Arc<AtomicUsize>) -> AtWork {
        count.fetch_add(1, Ordering::SeqCst);
        AtWork(count.clone())
    }
}

impl Drop for AtWork {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What the runner's tasks share.
struct Shared {
    /// what is at work on the desks (see [`AtWork`])
    at_work: Arc<AtomicUsize>,
    status: Arc<Mutex<CopyStatus>>,
    /// copied orders stop being sent: the group's limit, FLATTEN ALL ACCOUNTS or the runner's end
    halted: AtomicBool,
    group: GroupLimits,
    /// the leader and every follower that is on, to read, cancel and flatten
    targets: Vec<Target>,
    /// the question for its day that is with each of them now
    days: Vec<DayAsked>,
    watch: Mutex<Watch>,
}

/// How long one desk has to answer the watch over the directions.
const WATCH_WAIT: Duration = Duration::from_millis(600);
/// How long the leader's desk has to say that it leads.
const LEAD_WAIT: Duration = Duration::from_secs(3);
/// How many reads in a row (one a second) a desk leaves unanswered before the person is told.
const SILENT_READS: u32 = 3;
/// How many it leaves unanswered before a gain it reported last stops covering the losses of the others. A desk at the
/// top of its load answers late for some seconds, and to stop for that would close every account of the group at the
/// market; the person has been told by then, and a loss that waits behind such a gain waits ten seconds at most.
const TRUSTED_READS: u32 = 10;

/// What the group's reads of the accounts' day have seen.
#[derive(Default)]
struct Watch {
    /// the last figure of each account that answered
    last: HashMap<String, AccountDay>,
    /// accounts that did not answer the last read in time: the reads in the middle of a burst of
    /// fills leave them out, so one stalled desk does not slow the copy to the others
    stalled: HashSet<String>,
    /// how many of the watch's reads in a row each account left unanswered
    unanswered: HashMap<String, u32>,
    /// the accounts the person was told of, until they answer in time again
    named: HashSet<String>,
    /// the markets the leader traded last (the direction watch reads these)
    coins: VecDeque<String>,
    /// (follower, market) seen on the other side from the leader, and since when
    opposite: HashMap<(String, String), u64>,
}

impl Shared {
    /// The leader traded `coin`: the direction watch follows it.
    fn note_coin(&self, coin: &str) {
        let mut watch = lock(&self.watch);
        watch.coins.retain(|known| known != coin);
        watch.coins.push_front(coin.to_string());
        watch.coins.truncate(DESYNC_COINS);
    }

    /// Once a second: on every market the leader traded lately, each follower's position against
    /// the leader's. A follower that has stood on the other side for `DESYNC_AFTER_MS` - a
    /// reverse whose close filled and whose open did not, a copy refused by its slippage cap - is
    /// raised as `GROUP DIRECTION DESYNC`, once, on the leader's desk and its own, and listed in
    /// the status until it is gone (aligned, closed, or the leader came round to its side). So is
    /// (v1.2.2) a follower that still holds a position `LEFT_BEHIND_AFTER_MS` after its leader
    /// went flat on the market: the target there is no position, whatever the follower's ratio
    /// and limits.
    async fn watch_direction(&self) {
        let coins: Vec<String> = lock(&self.watch).coins.iter().cloned().collect();
        let Some((leader, followers)) = self.targets.split_first() else {
            return;
        };
        let mut found: Vec<DirectionDesync> = Vec::new();
        let mut looked: HashSet<(String, String)> = HashSet::new();
        let now = now_ms();
        // every desk is asked at once and for a moment: a silent one costs the others nothing
        let sizes = join_all(coins.iter().map(|coin| {
            join_all(self.targets.iter().map(move |target| async move {
                let position = ApiRequest::ExtPosition { coin: coin.clone() };
                let answer = target.link.within(WATCH_WAIT, position).await;
                answer.ok().and_then(|v| v["size"].as_f64())
            }))
        }))
        .await;
        for (coin, sizes) in coins.iter().zip(sizes) {
            let Some(leader_szi) = sizes[0] else {
                continue;
            };
            for (follower, follower_szi) in followers.iter().zip(&sizes[1..]) {
                let Some(follower_szi) = *follower_szi else {
                    continue;
                };
                let key = (follower.link.address.clone(), coin.clone());
                looked.insert(key.clone());
                let mut watch = lock(&self.watch);
                let behind = left_behind(leader_szi, follower_szi);
                if !opposite_sides(leader_szi, follower_szi) && !behind {
                    watch.opposite.remove(&key);
                    continue;
                }
                let since = *watch.opposite.entry(key).or_insert(now);
                let patience = if behind {
                    LEFT_BEHIND_AFTER_MS
                } else {
                    DESYNC_AFTER_MS
                };
                if now.saturating_sub(since) >= patience {
                    found.push(DirectionDesync {
                        follower: follower.link.address.clone(),
                        coin: coin.clone(),
                        leader_szi,
                        follower_szi,
                        since_ms: since,
                    });
                }
            }
        }
        // what could not be read this time keeps its place; everything else is as found
        let fresh: Vec<DirectionDesync> = {
            let mut status = lock(&self.status);
            let known: Vec<DirectionDesync> = status
                .desync
                .iter()
                .filter(|d| !looked.contains(&(d.follower.clone(), d.coin.clone())))
                .cloned()
                .collect();
            let fresh: Vec<DirectionDesync> = found
                .iter()
                .filter(|d| {
                    !status
                        .desync
                        .iter()
                        .any(|k| k.follower == d.follower && k.coin == d.coin)
                })
                .cloned()
                .collect();
            status.desync = known.into_iter().chain(found).collect();
            for d in &fresh {
                status.note(&d.follower, "failed", desync_text(d));
            }
            fresh
        };
        for d in fresh {
            let follower = followers.iter().filter(|f| f.link.address == d.follower);
            let told: Vec<Target> = std::iter::once(leader).chain(follower).cloned().collect();
            note_all(&told, &desync_text(&d), true).await;
        }
    }

    /// After the watch's read of every account's day: a desk that has left `SILENT_READS` of them unanswered is named
    /// to the person, once, in the status and on the desks that do answer, and so is its return: an answer in time (one
    /// that comes late counts in the limit, but a desk that takes seconds for each is not back). The limit goes on being
    /// judged every second, by the others and by the last figure of this one (a gain in it: `TRUSTED_READS`).
    fn name_the_silent(&self, days: &[AccountDay]) {
        for (target, day) in self.targets.iter().zip(days) {
            let address = &target.link.address;
            let (silent, back) = {
                let mut watch = lock(&self.watch);
                let missed = watch.unanswered.entry(address.clone()).or_default();
                *missed = day.error.as_ref().map_or(0, |_| missed.saturating_add(1));
                let silent = *missed >= SILENT_READS && watch.named.insert(address.clone());
                let in_time = day.error.is_none() && !watch.stalled.contains(address);
                (silent, in_time && watch.named.remove(address))
            };
            let who = who(&target.name, address);
            let text = match &day.error {
                Some(error) if silent => format!(
                    "{who} does not answer ({error}): the group's loss limit goes by the other accounts and by what this one said last (a gain counts for ten seconds only), look at its positions"
                ),
                None if back => format!("{who} answers again"),
                _ => continue,
            };
            lock(&self.status).note(address, "missed", text.clone());
            let others = self.targets.iter().filter(|t| t.link.address != *address);
            let others: Vec<Target> = others.cloned().collect();
            tokio::spawn(async move { note_all(&others, &text, silent).await });
        }
    }

    /// Once, as copying starts: what the followers still hold from the copy before (a restart, a
    /// stop) is watched from now on, and what the copy did not open is said, because a close of the
    /// leader leaves it.
    async fn note_held(&self) {
        let summaries = join_all(self.targets.iter().skip(1).map(|follower| async move {
            let summary = follower.link.within(NOTE_WAIT, ApiRequest::DeskSummary);
            (follower, summary.await)
        }));
        for (follower, summary) in summaries.await {
            let Ok(summary) = summary else {
                continue;
            };
            for row in summary["positions"].as_array().into_iter().flatten() {
                let size = |key: &str| row[key].as_str().and_then(|s| s.parse::<f64>().ok());
                let (Some(coin), Some(szi)) = (row["coin"].as_str(), size("szi")) else {
                    continue;
                };
                let mut copied = size("copied").unwrap_or(0.0);
                if copied != 0.0 {
                    self.note_coin(coin);
                }
                // what is left from another leader does not close with this one
                let leader = self.targets.first().map(|t| t.link.address.as_str());
                let from = row["copied_from"].as_str();
                if !from
                    .zip(leader)
                    .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
                {
                    copied = 0.0;
                }
                let own = ((szi - copied) * 1e8).round() / 1e8;
                if own != 0.0 {
                    lock(&self.status).note(
                        &follower.link.address,
                        "skipped",
                        format!("{coin}: {own} of its position was not opened by the copy and stays when the leader closes"),
                    );
                }
            }
        }
    }

    /// The accounts' day now. `all`: also the desks that did not answer the last time (the
    /// background read), otherwise only the ones that did, the others by their last figure.
    async fn read_group(&self, all: bool) -> Vec<AccountDay> {
        let asked: Vec<(&DeskLink, &DayAsked)> = {
            let watch = lock(&self.watch);
            let desks = self.targets.iter().map(|t| &t.link).zip(&self.days);
            desks
                .filter(|(link, _)| all || !watch.stalled.contains(&link.address))
                .collect()
        };
        let fresh = read_days(&asked).await;
        let mut watch = lock(&self.watch);
        for (day, late) in fresh {
            if day.figure.is_some() {
                match late {
                    true => watch.stalled.insert(day.address.clone()),
                    false => watch.stalled.remove(&day.address),
                };
                watch.last.insert(day.address.clone(), day);
            } else {
                watch.stalled.insert(day.address.clone());
                // the figure last read stays, with the error of this read beside it
                let kept = watch.last.get(&day.address).and_then(|d| d.figure.clone());
                let missed = watch.unanswered.get(&day.address).copied();
                watch.last.insert(
                    day.address.clone(),
                    AccountDay {
                        figure: kept,
                        lapsed: missed.unwrap_or(0) >= TRUSTED_READS,
                        ..day
                    },
                );
            }
        }
        self.targets
            .iter()
            .map(|t| {
                watch
                    .last
                    .get(&t.link.address)
                    .cloned()
                    .unwrap_or_else(|| AccountDay {
                        address: t.link.address.clone(),
                        figure: None,
                        error: Some("not read yet".into()),
                        lapsed: false,
                    })
            })
            .collect()
    }

    /// Puts what was read into the status the page shows.
    fn publish(&self, days: &[AccountDay]) {
        let mut status = lock(&self.status);
        status.group.total_usd = Some(group_total(days));
        status.group.accounts = days.to_vec();
        for day in days {
            let figure = day.figure.as_ref().map(|f| f.total_usd);
            if let Some(entry) = status.follower(&day.address) {
                entry.day_pnl_usd = figure;
                if let Some(figure) = day.figure.as_ref().filter(|_| day.error.is_none()) {
                    entry.result.read(figure);
                }
            }
        }
    }
}

/// The group's limit was reached: copying stops at once (what the loops see), then every desk
/// cancels and, by the setting, flattens, and each desk's log gets the reason. This runs as a task
/// of its own: stopping the copy from the page does not cut it short, and no desk is ended before it is over.
fn trip(shared: &Arc<Shared>, breach: Breach) {
    if shared.halted.swap(true, Ordering::SeqCst) {
        return;
    }
    // before the copy is seen to be over: from there on it is this that keeps the desks
    let at_work = AtWork::new(&shared.at_work);
    {
        let mut status = lock(&shared.status);
        status.running = false;
        status.ended = Some(breach.reason.clone());
        status.group.breach = Some(GroupBreach {
            t_ms: now_ms(),
            reason: breach.reason.clone(),
            loss_usd: breach.loss_usd,
            limit_usd: breach.limit_usd,
        });
        status.note("", "stopped", format!("group limit: {}", breach.reason));
    }
    let shared = shared.clone();
    tokio::spawn(async move {
        let _at_work = at_work;
        let flatten = shared.group.flatten_on_breach;
        let accounts = if flatten {
            flatten_all(&shared.targets, FLATTEN_SETTLE).await
        } else {
            cancel_all(&shared.targets).await
        };
        let report = GroupReport {
            t_ms: now_ms(),
            reason: format!("group daily loss limit: {}", breach.reason),
            flattened: flatten,
            accounts,
        };
        let line = report.line();
        {
            let mut status = lock(&shared.status);
            status.note("", "stopped", line.clone());
            status.report = Some(report);
        }
        let text = format!("copy trading stopped, {} ({line})", breach.reason);
        note_all(&shared.targets, &text, true).await;
    });
}

/// A running copy; dropping it stops it.
pub struct CopyRunner {
    pub status: Arc<Mutex<CopyStatus>>,
    pub config: CopyConfig,
    /// the network its accounts are on (the desk on screen may have moved to the other one since)
    pub network: Option<Network>,
    shared: Arc<Shared>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    leader: DeskLink,
}

impl Drop for CopyRunner {
    fn drop(&mut self) {
        self.shared.halted.store(true, Ordering::SeqCst);
        for task in &self.tasks {
            task.abort();
        }
        // the leader stops offering its fills: said now, or it would be heard after the start of the next copy
        let _ = self.leader.send(ApiRequest::CopyLead { on: false });
    }
}

impl CopyRunner {
    /// A copy whose desks nobody ends.
    #[cfg(test)]
    pub async fn start(
        config: CopyConfig,
        leader: DeskLink,
        followers: Vec<(Follower, DeskLink)>,
        equities: Equities,
        names: HashMap<String, String>,
    ) -> Result<CopyRunner, String> {
        Self::start_with(Arc::default(), config, leader, followers, equities, names).await
    }

    /// Starts copying `leader`'s fills to `followers` (each with its desk). `equities`: the
    /// accounts' equity as last read (kept up to date by the desks monitor). `names`: what the
    /// accounts are called, for the reports (an address without a name is shown short). `at_work`: counts what no desk
    /// is ended under, the close at the group's limit among it.
    pub async fn start_with(
        at_work: Arc<AtomicUsize>,
        config: CopyConfig,
        leader: DeskLink,
        followers: Vec<(Follower, DeskLink)>,
        equities: Equities,
        names: HashMap<String, String>,
    ) -> Result<CopyRunner, String> {
        let started = now_ms();
        let mut fills = leader.copy.subscribe();
        let lead = ApiRequest::CopyLead { on: true };
        if let Err(error) = leader.within(LEAD_WAIT, lead).await {
            let _ = leader.send(ApiRequest::CopyLead { on: false });
            return Err(error);
        }
        let read = |address: &str| {
            equities
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(address)
                .copied()
        };
        let status = Arc::new(Mutex::new(CopyStatus {
            running: true,
            leader: config.leader.clone(),
            started_ms: started,
            followers: followers
                .iter()
                .map(|(f, _)| FollowerStatus {
                    address: f.address.clone(),
                    equity_start: read(&f.address),
                    stopped: (!f.enabled).then(|| "switched off in the settings".to_string()),
                    ..FollowerStatus::default()
                })
                .collect(),
            group: GroupStatus {
                limit_usd: config.group.daily_loss_usd,
                flatten_on_breach: config.group.flatten_on_breach,
                ..GroupStatus::default()
            },
            ..CopyStatus::default()
        }));
        lock(&status).note(
            "",
            "copied",
            format!(
                "copying {} to {} follower(s)",
                short(&config.leader),
                followers.iter().filter(|(f, _)| f.enabled).count()
            ),
        );
        let name_of = |address: &str| {
            names
                .get(address)
                .cloned()
                .unwrap_or_else(|| short(address))
        };
        let mut targets = vec![Target {
            name: name_of(&leader.address),
            link: leader.clone(),
        }];
        targets.extend(
            followers
                .iter()
                .filter(|(f, _)| f.enabled)
                .map(|(f, link)| Target {
                    name: name_of(&f.address),
                    link: link.clone(),
                }),
        );
        let shared = Arc::new(Shared {
            at_work,
            days: targets.iter().map(|_| DayAsked::default()).collect(),
            status: status.clone(),
            halted: AtomicBool::new(false),
            group: config.group,
            targets,
            watch: Mutex::new(Watch::default()),
        });
        let task_config = config.clone();
        let task_shared = shared.clone();
        let task_leader = leader.clone();
        let loss_limits: Vec<(String, Option<f64>)> = config
            .followers
            .iter()
            .filter(|f| f.enabled)
            .map(|f| (f.address.clone(), f.kill_loss_usd))
            .collect();
        let watch_equities = equities.clone();
        let equities = equities.clone();
        let fills_task = tokio::spawn(async move {
            let shared = task_shared;
            let task_status = shared.status.clone();
            let mut seen: VecDeque<u64> = VecDeque::new();
            // opening sizes too small to send, owed to the followers' next copies
            let owed: Arc<Mutex<OwedOpens>> = Arc::default();
            // (follower, market) -> when its last copy there is with its desk: the next one goes behind it
            let mut leaving: HashMap<(String, String), oneshot::Receiver<()>> = HashMap::new();
            // a fill of another market or side that ended the last batch
            let mut held: Option<CopyFill> = None;
            // the fills worth copying: not of the account's history, not copied already
            let mut fresh = |fill: &CopyFill| {
                if fill.time_ms + 2_000 < started || seen.contains(&fill.tid) {
                    return false;
                }
                if seen.len() >= 1_024 {
                    seen.pop_front();
                }
                seen.push_back(fill.tid);
                true
            };
            loop {
                // the fill that ended the last batch was found fresh there: it is among the seen by now
                let waited = held.is_some();
                let first = match held.take() {
                    Some(fill) => fill,
                    None => match next_fill(&mut fills, &task_leader, &task_status).await {
                        Some(fill) => fill,
                        None => return,
                    },
                };
                if shared.halted.load(Ordering::SeqCst) {
                    return;
                }
                if !waited && !fresh(&first) {
                    continue;
                }
                let mut fill = CopyBatch::of(&first);
                // every follower starts following the market now, so its book is there by the time
                // the burst is over and the order is made
                if !first.spot {
                    for (follower, link) in &followers {
                        if follower.enabled {
                            let (link, coin) = (link.clone(), first.coin.clone());
                            tokio::spawn(async move {
                                let _ = warm(&link, &coin, Duration::from_millis(100)).await;
                            });
                        }
                    }
                }
                // the rest of the same burst on the same market and side
                loop {
                    let wait = std::time::Duration::from_millis(COPY_BATCH_MS);
                    match tokio::time::timeout(wait, fills.recv()).await {
                        Ok(Ok(next)) => {
                            if !fresh(&next) {
                                continue;
                            }
                            if !fill.take(&next) {
                                held = Some(next);
                                break;
                            }
                        }
                        Ok(Err(broadcast::error::RecvError::Lagged(missed))) => {
                            note_missed(&task_status, missed);
                        }
                        Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => break,
                    }
                }
                lock(&task_status).fills += fill.tids.len() as u64;
                shared.note_coin(&fill.coin);
                if fill.spot {
                    lock(&task_status).note(
                        "",
                        "skipped",
                        format!("{}: spot fills are not copied", fill.coin),
                    );
                    continue;
                }
                // the group's limit, checked before every copy: a loss that came in the middle of
                // a burst of fills is seen by the next one. A follower's own limit needs the same
                // figures before anything opens (the last ones may be from before a long sleep)
                let own_limit = fill.open > 0.0
                    && followers
                        .iter()
                        .any(|(f, _)| f.enabled && f.kill_loss_usd.is_some());
                if shared.group.daily_loss_usd.is_some() || own_limit {
                    let days = shared.read_group(false).await;
                    shared.publish(&days);
                    if let Some(breach) = judge(shared.group.daily_loss_usd, &days) {
                        trip(&shared, breach);
                        return;
                    }
                }
                if shared.halted.load(Ordering::SeqCst) {
                    return;
                }
                let leader_equity = read_equity(&equities, &task_config.leader);
                // Copy Stagger: the copies of this fill leave one after the other, measured from
                // now, and wider apart when the IP address's REST allowance is nearly spent
                let decided_at = tokio::time::Instant::now();
                let stagger = task_config.stagger();
                let ip_used = hl_core::client::ip_weight::busiest(hl_core::now_ms());
                let mut slot = 0usize;
                for (follower, link) in &followers {
                    if !follower.enabled {
                        continue;
                    }
                    let own = read_equity(&equities, &follower.address);
                    // the loss limit, checked before every copy: past it the follower opens nothing
                    // more, and still closes what it holds when the leader closes
                    let out = {
                        let mut status = lock(&task_status);
                        let Some(entry) = status.follower(&follower.address) else {
                            continue;
                        };
                        entry.equity_now = own;
                        if entry.equity_start.is_none() {
                            entry.equity_start = own;
                        }
                        let why = entry.over_loss_limit(follower.kill_loss_usd);
                        let out = entry.stopped.is_some();
                        if let Some(why) = why {
                            status.note(&follower.address, "stopped", why);
                        }
                        out
                    };
                    if out {
                        lock(&owed).forget(&follower.address);
                    }
                    if out && fill.reduce <= 0.0 {
                        continue;
                    }
                    let order = match plan_order(&task_config, follower, &fill, leader_equity, own)
                    {
                        Ok(mut order) if out => {
                            order.open_sz = 0.0;
                            order.source = format!("{}, closes only", order.source);
                            order
                        }
                        Ok(mut order) => {
                            // what earlier copies on this side were too small to send goes with it
                            let carried = lock(&owed).apply(&follower.address, &mut order);
                            if carried > 0.0 {
                                order.source = format!(
                                    "{} + {} owed from copies under $10",
                                    order.source,
                                    (carried * 1e8).round() / 1e8
                                );
                            }
                            order
                        }
                        Err(why) => {
                            let mut status = lock(&task_status);
                            if let Some(entry) = status.follower(&follower.address) {
                                entry.skipped += 1;
                                entry.last = Some(why.clone());
                            }
                            status.note(&follower.address, "skipped", why);
                            continue;
                        }
                    };
                    // the follower's epoch at the moment the copy is decided: a CANCEL ALL of that
                    // desk pressed while the order is on its way drops the part that opens
                    let decided_in = link.epoch();
                    let (leader, part) = (task_config.leader.clone(), fill.part());
                    let leaves_at = decided_at
                        + Duration::from_millis(copy_pace_ms(
                            slot,
                            stagger,
                            ip_used,
                            hl_core::client::ip_weight::CAP_PER_MIN,
                        ));
                    slot += 1;
                    // a close never overtakes the open it closes: what is copied to one follower on one market leaves
                    // in the order the leader traded, however long the market takes to be ready for the first
                    let (left, after) = oneshot::channel::<()>();
                    let place = (follower.address.clone(), order.coin.clone());
                    let before = leaving.insert(place, after);
                    let turn = lock(&owed).turn(&follower.address, &order.coin);
                    // each follower on its own: a slow or refusing desk holds up nobody
                    let (link, status, address, shared, owed) = (
                        link.clone(),
                        task_status.clone(),
                        follower.address.clone(),
                        shared.clone(),
                        owed.clone(),
                    );
                    tokio::spawn(async move {
                        // the follower's desk follows the market first (its book is what the order is
                        // priced against), then nothing goes out once the group has been stopped
                        let _ = warm(&link, &order.coin, Duration::from_millis(2_500)).await;
                        // its turn in the stagger (already past when the desk had to warm up)
                        tokio::time::sleep_until(leaves_at).await;
                        if let Some(before) = before {
                            let _ = before.await;
                        }
                        if shared.halted.load(Ordering::SeqCst) {
                            return;
                        }
                        let mut order = order;
                        if !lock(&status).still_goes(&address, &mut order, part) {
                            return;
                        }
                        let follow = ApiRequest::CopyFollow(FollowOrder {
                            order: order.clone(),
                            leader,
                            part,
                        });
                        let asked = link.send(ApiRequest::Stamped {
                            epoch: decided_in,
                            inner: Box::new(follow),
                        });
                        drop(left);
                        let answer = match asked {
                            Ok(answer) => tokio::time::timeout(Duration::from_secs(10), answer)
                                .await
                                .unwrap_or_else(|_| {
                                    Err("the follower desk did not answer in 10 s".into())
                                }),
                            Err(error) => Err(error),
                        };
                        // an opening size under the minimum is owed to the next copy on this side
                        let held = match &answer {
                            Ok(sent) => {
                                let mut owed = lock(&owed);
                                owed.settle(&address, &order, turn, sent);
                                owed.owed(&address, &order.coin)
                            }
                            Err(_) => None,
                        };
                        let mut status = lock(&status);
                        let (kind, text) = match &answer {
                            Ok(sent) if sent["sent"].as_array().is_some_and(|s| !s.is_empty()) => {
                                // what was cut from the order is said beside what went out
                                let cut: Vec<&str> = sent["skipped"]
                                    .as_array()
                                    .map(|all| all.iter().filter_map(Value::as_str).collect())
                                    .unwrap_or_default();
                                let text = if cut.is_empty() {
                                    format!("sent {}", sent["sent"])
                                } else {
                                    format!("sent {} (cut: {})", sent["sent"], cut.join("; "))
                                };
                                ("copied", text)
                            }
                            Ok(sent) => ("skipped", format!("nothing sent: {}", sent["skipped"])),
                            Err(why) => ("failed", why.clone()),
                        };
                        let text = match held {
                            Some((_, owed)) => format!(
                                "{text} - ACCUMULATING: {} {} owed, added to the next copy on this side until it clears $10",
                                (owed * 1e8).round() / 1e8,
                                order.coin
                            ),
                            None => text,
                        };
                        if let Some(entry) = status.follower(&address) {
                            match kind {
                                "copied" => entry.copied += 1,
                                "skipped" => entry.skipped += 1,
                                _ => entry.failed += 1,
                            }
                            entry.last = Some(text.clone());
                        }
                        status.note(&address, kind, text);
                    });
                }
            }
        });
        // the group's day, read once a second for the page, and the limit watched while the
        // leader makes no fill at all (an open position can lose without one)
        let watch_shared = shared.clone();
        let watch_task = tokio::spawn(async move {
            let shared = watch_shared;
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                if shared.halted.load(Ordering::SeqCst) {
                    return;
                }
                let days = shared.read_group(true).await;
                if shared.halted.load(Ordering::SeqCst) {
                    return;
                }
                shared.publish(&days);
                if let Some(breach) = judge(shared.group.daily_loss_usd, &days) {
                    trip(&shared, breach);
                    return;
                }
                shared.name_the_silent(&days);
                // a follower's own limit too: a position can lose past it with no fill to copy
                for (address, limit) in &loss_limits {
                    let own = read_equity(&watch_equities, address);
                    let mut status = lock(&shared.status);
                    let Some(entry) = status.follower(address) else {
                        continue;
                    };
                    entry.equity_now = own.or(entry.equity_now);
                    if let Some(why) = entry.over_loss_limit(*limit) {
                        status.note(address, "stopped", why);
                    }
                }
            }
        });
        // what the followers hold and which way they stand is a watch of its own: the limit does not wait for it
        let direction_shared = shared.clone();
        let direction_task = tokio::spawn(async move {
            let shared = direction_shared;
            shared.note_held().await;
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            while !shared.halted.load(Ordering::SeqCst) {
                tick.tick().await;
                shared.watch_direction().await;
            }
        });
        Ok(CopyRunner {
            status,
            config,
            network: None,
            shared,
            tasks: vec![fills_task, watch_task, direction_task],
            leader,
        })
    }

    pub fn status(&self) -> CopyStatus {
        lock(&self.status).clone()
    }

    /// Copying stops for good: no copied order goes out from now on, the tasks end, and the status
    /// says why. The desks, their positions and their orders are untouched (the caller flattens).
    pub fn halt(&self, why: &str) {
        if self.shared.halted.swap(true, Ordering::SeqCst) {
            return;
        }
        for task in &self.tasks {
            task.abort();
        }
        let mut status = lock(&self.status);
        status.running = false;
        status.ended = Some(why.to_string());
        status.note("", "stopped", why.to_string());
    }

    /// The desks of the group: the leader and every follower that is on.
    pub fn targets(&self) -> Vec<Target> {
        self.shared.targets.clone()
    }

    /// Records what a cancel / flatten of the whole group did.
    pub fn record_report(&self, report: GroupReport) {
        let mut status = lock(&self.status);
        status.note("", "stopped", report.line());
        status.report = Some(report);
    }
}

/// The leader's next fill; `None` once its desk is gone (said in the status).
async fn next_fill(
    fills: &mut broadcast::Receiver<CopyFill>,
    leader: &DeskLink,
    status: &Arc<Mutex<CopyStatus>>,
) -> Option<CopyFill> {
    loop {
        // the copy holds the channel of the fills open itself: a desk that is gone is told by its queue
        let next = tokio::select! {
            biased;
            next = fills.recv() => next,
            () = leader.tx.closed() => fills.try_recv().map_err(|error| match error {
                broadcast::error::TryRecvError::Lagged(missed) => broadcast::error::RecvError::Lagged(missed),
                _ => broadcast::error::RecvError::Closed,
            }),
        };
        match next {
            Ok(fill) => return Some(fill),
            Err(broadcast::error::RecvError::Lagged(missed)) => note_missed(status, missed),
            Err(broadcast::error::RecvError::Closed) => {
                let mut status = lock(status);
                status.running = false;
                status.note("", "stopped", "the leader's desk stopped".into());
                return None;
            }
        }
    }
}

fn note_missed(status: &Arc<Mutex<CopyStatus>>, missed: u64) {
    let mut status = lock(status);
    status.missed += missed;
    status.note(
        "",
        "missed",
        format!("{missed} fill(s) of the leader came faster than the copy and were not copied"),
    );
}

fn read_equity(equities: &Equities, address: &str) -> Option<f64> {
    equities
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(address)
        .copied()
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the desks list shows for one desk, from its summary.
pub fn desk_row(address: &str, name: &str, shown: bool, summary: Result<Value, String>) -> Value {
    match summary {
        Ok(mut row) => {
            row["address"] = json!(address);
            row["name"] = json!(name);
            row["shown"] = json!(shown);
            row
        }
        Err(error) => json!({ "address": address, "name": name, "shown": shown, "error": error }),
    }
}

#[cfg(test)]
#[path = "desks_runner_tests.rs"]
mod runner_tests;

#[cfg(test)]
mod v113_tests {
    use super::*;

    fn order(coin: &str, is_buy: bool, open_sz: f64) -> CopyOrderParams {
        CopyOrderParams {
            coin: coin.into(),
            is_buy,
            reduce_sz: 0.0,
            open_sz,
            slippage_bps: 50.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "test".into(),
        }
    }

    fn under_min(size: f64) -> Value {
        json!({ "sent": [], "skipped": [format!("an open of {size} ($4.00) {}", crate::core::OPEN_UNDER_MIN)] })
    }

    /// A leader's partial fills that are worth $4 each for a small follower: none can be sent
    /// alone. They are owed and added up, and the third copy goes out with all three in it. The
    /// other follower and the other market are not touched, and a trade of the leader the other
    /// way drops what was owed.
    #[test]
    fn copies_under_the_minimum_are_owed_and_sent_together() {
        let mut owed = OwedOpens::default();
        let (small, other) = ("0xaa", "0xbb");
        // first partial: $4, refused by the follower desk as under the minimum
        let mut first = order("ETH", true, 0.002);
        assert_eq!(owed.apply(small, &mut first), 0.0);
        owed.settle(small, &first, owed.turn(small, "ETH"), &under_min(0.002));
        assert_eq!(owed.owed(small, "ETH"), Some((true, 0.002)));
        assert_eq!(owed.owed(other, "ETH"), None);
        assert_eq!(owed.owed(small, "BTC"), None);
        // second partial: carried, still $8
        let mut second = order("ETH", true, 0.002);
        assert_eq!(owed.apply(small, &mut second), 0.002);
        assert!((second.open_sz - 0.004).abs() < 1e-12);
        owed.settle(small, &second, owed.turn(small, "ETH"), &under_min(0.004));
        assert_eq!(owed.owed(small, "ETH"), Some((true, 0.004)));
        // third: $12 together, sent - nothing is owed any more
        let mut third = order("ETH", true, 0.002);
        assert_eq!(owed.apply(small, &mut third), 0.004);
        assert!((third.open_sz - 0.006).abs() < 1e-12, "{}", third.open_sz);
        owed.settle(
            small,
            &third,
            owed.turn(small, "ETH"),
            &json!({ "sent": [{"sz": "0.006"}], "skipped": [] }),
        );
        assert_eq!(owed.owed(small, "ETH"), None);

        // owed on the buy side, then the leader sells: the debt is dropped, not sold short
        let mut buy = order("SOL", true, 0.01);
        owed.apply(small, &mut buy);
        owed.settle(small, &buy, owed.turn(small, "SOL"), &under_min(0.01));
        let mut sell = order("SOL", false, 0.01);
        assert_eq!(owed.apply(small, &mut sell), 0.0);
        assert!(
            (sell.open_sz - 0.01).abs() < 1e-12,
            "the sell is its own size"
        );
        assert_eq!(owed.owed(small, "SOL"), None);
        // a refusal for another reason owes nothing
        let mut capped = order("SOL", true, 0.01);
        owed.apply(small, &mut capped);
        owed.settle(
            small,
            &capped,
            owed.turn(small, "SOL"),
            &json!({ "sent": [], "skipped": ["the position cap leaves no room"] }),
        );
        assert_eq!(owed.owed(small, "SOL"), None);
    }

    /// Opposite sides are a desync; flat, smaller or the same side are not.
    #[test]
    fn a_follower_on_the_other_side_is_a_direction_desync() {
        assert!(opposite_sides(1.5, -0.2));
        assert!(opposite_sides(-3.0, 0.01));
        for (leader, follower) in [
            (1.0, 0.5),
            (-1.0, -2.0),
            (1.0, 0.0),
            (0.0, -1.0),
            (0.0, 0.0),
        ] {
            assert!(!opposite_sides(leader, follower), "{leader} / {follower}");
        }
        let text = desync_text(&DirectionDesync {
            follower: "0x00000000000000000000000000000000000000f1".into(),
            coin: "ETH".into(),
            leader_szi: -0.5,
            follower_szi: 0.25,
            since_ms: 1,
        });
        assert!(text.starts_with("GROUP DIRECTION DESYNC"), "{text}");
        assert!(
            text.contains("LONG 0.25 ETH") && text.contains("leader is SHORT 0.5"),
            "{text}"
        );
    }

    /// (v1.2.2) A follower that holds while its leader is flat is left behind; a flat follower,
    /// or a leader that still holds, is not.
    #[test]
    fn a_follower_that_holds_what_its_leader_closed_is_left_behind() {
        assert!(left_behind(0.0, 1.0));
        assert!(left_behind(0.0, -0.01));
        for (leader, follower) in [(0.0, 0.0), (1.0, 1.0), (1.0, 0.0), (-1.0, 0.5)] {
            assert!(!left_behind(leader, follower), "{leader} / {follower}");
        }
        let text = desync_text(&DirectionDesync {
            follower: "0x00000000000000000000000000000000000000f1".into(),
            coin: "ETH".into(),
            leader_szi: 0.0,
            follower_szi: -0.25,
            since_ms: 1,
        });
        assert!(text.starts_with("GROUP DIRECTION DESYNC"), "{text}");
        assert!(
            text.contains("still SHORT 0.25 ETH while the leader is flat"),
            "{text}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEADER: &str = "0x00000000000000000000000000000000000000a1";
    const ONE: &str = "0x00000000000000000000000000000000000000b1";
    const TWO: &str = "0x00000000000000000000000000000000000000b2";

    fn follower(address: &str, sizing: Sizing) -> Follower {
        Follower {
            address: address.into(),
            sizing,
            max_order_usd: None,
            max_position_usd: None,
            kill_loss_usd: None,
            enabled: true,
        }
    }

    /// A copy decided before its follower passed the loss limit, and sent after it: nothing opens,
    /// what closes goes.
    #[test]
    fn a_copy_that_waited_past_the_loss_limit_only_closes() {
        let mut status = CopyStatus {
            followers: vec![FollowerStatus {
                address: ONE.into(),
                equity_start: Some(100.0),
                equity_now: Some(100.0),
                ..FollowerStatus::default()
            }],
            ..CopyStatus::default()
        };
        let decided = CopyOrderParams {
            coin: "BTC".into(),
            is_buy: true,
            reduce_sz: 0.5,
            open_sz: 1.0,
            slippage_bps: 30.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "copy".into(),
        };
        let mut order = decided.clone();
        assert!(status.still_goes(ONE, &mut order, 0.0));
        assert_eq!(order, decided, "within the limit it goes as it was decided");
        let entry = status.follower(ONE).unwrap();
        entry.equity_now = Some(90.0);
        assert!(entry.over_loss_limit(Some(5.0)).is_some());
        // a turn of the leader: the close goes, the new side does not
        assert!(status.still_goes(ONE, &mut order, 1.0));
        assert_eq!((order.open_sz, order.reduce_sz), (0.0, 0.5));
        assert!(order.source.ends_with("closes only"), "{}", order.source);
        // an open alone does not go, and the page says why
        let mut order = decided.clone();
        assert!(!status.still_goes(ONE, &mut order, 0.0));
        assert_eq!(status.followers[0].skipped, 1);
        assert_eq!(status.events[0].kind, "skipped");
        assert!(status.events[0].text.contains("past its loss limit"));
    }

    fn config(followers: Vec<Follower>) -> CopyConfig {
        CopyConfig {
            stagger_ms: None,
            leader: LEADER.into(),
            followers,
            slippage_bps: 30.0,
            group: GroupLimits::default(),
        }
    }

    fn fill(is_buy: bool, sz: f64, start: f64) -> CopyFill {
        CopyFill {
            tid: 7,
            coin: "ETH".into(),
            is_buy,
            sz,
            px: 1_600.0,
            start_position: start,
            time_ms: 1,
            spot: false,
        }
    }

    /// The desks of one process stay inside the WebSocket connections Hyperliquid allows an IP
    /// address (10), with one to spare; a copy is told how many followers that leaves.
    #[test]
    fn the_desks_fit_the_exchanges_connection_limit() {
        const EXCHANGE_LIMIT: usize = 10;
        assert_eq!((WS_PER_DESK, MAX_DESKS), (3, 3));
        const { assert!(MAX_DESKS * WS_PER_DESK < EXCHANGE_LIMIT) };
        assert_eq!(MAX_COPYING_FOLLOWERS, 2);
        assert!(DESKS_LIMIT_WHY.contains(&format!(
            "{WS_PER_DESK} of the {EXCHANGE_LIMIT} WebSocket connections"
        )));
        assert_eq!(copy_desks_refusal(0), None);
        assert_eq!(copy_desks_refusal(2), None);
        assert_eq!(
            copy_desks_refusal(3).unwrap(),
            "this copy has 3 followers switched on and needs 4 desks; at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): switch followers off until 2 are on"
        );
    }

    #[test]
    fn settings_are_checked_against_the_saved_accounts() {
        let saved: Vec<String> = [LEADER, ONE, TWO].iter().map(|s| s.to_string()).collect();
        let ok = config(vec![
            follower(ONE, Sizing::Equity),
            follower(
                &TWO.to_ascii_uppercase().replacen("0X", "0x", 1),
                Sizing::Fixed(0.5),
            ),
        ])
        .checked(&saved)
        .unwrap();
        assert_eq!(ok.followers[1].address, TWO, "addresses in one form");
        for (bad, why) in [
            (config(vec![]), "1 to 7 followers"),
            (
                config(vec![follower(LEADER, Sizing::Equity)]),
                "cannot follow itself",
            ),
            (
                config(vec![
                    follower(ONE, Sizing::Equity),
                    follower(ONE, Sizing::Equity),
                ]),
                "follows twice",
            ),
            (
                config(vec![follower(
                    "0x00000000000000000000000000000000000000c3",
                    Sizing::Equity,
                )]),
                "not a saved account",
            ),
            (
                config(vec![follower(ONE, Sizing::Fixed(0.0))]),
                "fixed multiplier",
            ),
            (
                config(vec![follower(ONE, Sizing::Fixed(f64::NAN))]),
                "fixed multiplier",
            ),
            (
                config(vec![follower(ONE, Sizing::Fixed(10.5))]),
                "fixed multiplier",
            ),
            (
                config(vec![follower(ONE, Sizing::Fixed(0.005))]),
                "fixed multiplier",
            ),
            (
                CopyConfig {
                    stagger_ms: None,
                    group: GroupLimits {
                        daily_loss_usd: Some(0.0),
                        ..GroupLimits::default()
                    },
                    ..config(vec![follower(ONE, Sizing::Equity)])
                },
                "daily loss limit",
            ),
            (
                CopyConfig {
                    stagger_ms: None,
                    group: GroupLimits {
                        daily_loss_usd: Some(f64::NAN),
                        ..GroupLimits::default()
                    },
                    ..config(vec![follower(ONE, Sizing::Equity)])
                },
                "daily loss limit",
            ),
            (
                config(vec![follower("nope", Sizing::Equity)]),
                "not an account address",
            ),
            (
                config(vec![Follower {
                    max_order_usd: Some(-5.0),
                    ..follower(ONE, Sizing::Equity)
                }]),
                "largest order",
            ),
            (
                CopyConfig {
                    stagger_ms: None,
                    slippage_bps: 0.5,
                    ..config(vec![follower(ONE, Sizing::Equity)])
                },
                "slippage cap",
            ),
        ] {
            let refused = bad.checked(&saved).unwrap_err();
            assert!(refused.contains(why), "{refused}");
        }
        let json = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["followers"][0]["sizing"], json!({ "mode": "equity" }));
        assert_eq!(
            json["followers"][1]["sizing"],
            json!({ "mode": "fixed", "value": 0.5 })
        );
        let back: CopyConfig = serde_json::from_value(json).unwrap();
        assert_eq!(back, ok);
    }

    /// The order of a follower: the fill's closing and opening parts, times its ratio (fixed, or
    /// its equity over the leader's); no order while an equity is unknown.
    #[test]
    fn orders_are_sized_by_equity_share_or_ratio() {
        let cfg = config(vec![]);
        let half = follower(ONE, Sizing::Fixed(0.5));
        let one = |is_buy, sz, start| CopyBatch::of(&fill(is_buy, sz, start));
        let order = plan_order(&cfg, &half, &one(false, 3.0, 1.0), None, None).unwrap();
        assert_eq!((order.reduce_sz, order.open_sz), (0.5, 1.0));
        assert!(!order.is_buy && order.source.contains("fill 7"));
        let by_equity = follower(TWO, Sizing::Equity);
        let order = plan_order(
            &cfg,
            &by_equity,
            &one(true, 2.0, 0.0),
            Some(1_000.0),
            Some(250.0),
        )
        .unwrap();
        assert_eq!((order.reduce_sz, order.open_sz), (0.0, 0.5));
        assert!(
            plan_order(&cfg, &by_equity, &one(true, 2.0, 0.0), None, Some(250.0))
                .unwrap_err()
                .contains("not known")
        );
        assert!(plan_order(
            &cfg,
            &by_equity,
            &one(true, 2.0, 0.0),
            Some(0.0),
            Some(250.0)
        )
        .is_err());
    }

    /// An IOC that took two levels fills twice: copied as one order, so a follower's share is the
    /// share of the whole (not two parts that could each fall under $10); a fill of another side
    /// or market starts the next batch.
    #[test]
    fn fills_of_one_burst_are_copied_together() {
        let mut batch = CopyBatch::of(&fill(true, 0.6, -0.5));
        assert!(batch.take(&CopyFill {
            tid: 8,
            ..fill(true, 0.4, 0.1)
        }));
        assert_eq!((batch.reduce, batch.open, batch.sz), (0.5, 0.5, 1.0));
        assert_eq!(batch.tids, [7, 8]);
        assert!(!batch.take(&fill(false, 0.1, 0.5)), "the other side");
        assert!(!batch.take(&CopyFill {
            coin: "BTC".into(),
            ..fill(true, 0.1, 0.0)
        }));
        let order = plan_order(
            &config(vec![]),
            &follower(ONE, Sizing::Fixed(0.5)),
            &batch,
            None,
            None,
        )
        .unwrap();
        assert_eq!((order.reduce_sz, order.open_sz), (0.25, 0.25));
        assert!(order.source.contains("fill 7, 8"), "{}", order.source);
    }

    #[test]
    fn settings_are_kept_per_network_in_a_versioned_file() {
        let dir = std::env::temp_dir().join(format!("kerf-copy-{}", hl_core::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = config(vec![follower(ONE, Sizing::Fixed(2.0))]);
        save_copy(&dir, Network::Testnet, &cfg).unwrap();
        let (all, note) = load_copy(&dir);
        assert!(note.is_none());
        assert_eq!(all["testnet"], cfg);
        let file: Value =
            serde_json::from_str(&std::fs::read_to_string(copy_file(&dir)).unwrap()).unwrap();
        assert_eq!(file["schema_version"], COPY_SCHEMA);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Every sizing mode: the presets 0.5x / 1x / 2x, a custom multiplier, the equity share. Each
    /// has its ratio and the words the preview shows for it.
    #[test]
    fn every_sizing_mode_has_its_ratio_and_its_words() {
        let words = |sizing, leader, own| ratio_of(&follower(ONE, sizing), leader, own);
        for (value, said) in [
            (0.5, "0.5x of every fill"),
            (1.0, "1x of every fill"),
            (2.0, "2x of every fill"),
            (1.25, "1.25x of every fill"),
            (0.01, "0.01x of every fill"),
        ] {
            let ratio = words(Sizing::Fixed(value), None, None).unwrap();
            assert_eq!((ratio.value, ratio.words.as_str()), (value, said));
        }
        let share = words(Sizing::Equity, Some(1_000.0), Some(250.0)).unwrap();
        assert_eq!(share.value, 0.25);
        assert_eq!(
            share.words,
            "equity share 25.0% (its $250.00 over the leader's $1000.00)"
        );
        let bigger = words(Sizing::Equity, Some(500.0), Some(1_500.0)).unwrap();
        assert_eq!(
            bigger.value, 3.0,
            "a larger account copies more than the leader"
        );
        for (leader, own) in [
            (None, Some(1.0)),
            (Some(1.0), None),
            (Some(0.0), Some(1.0)),
            (Some(1.0), Some(0.0)),
            (Some(-5.0), Some(1.0)),
        ] {
            assert!(words(Sizing::Equity, leader, own)
                .unwrap_err()
                .contains("not known yet"));
        }
        // a fixed multiplier needs no equity at all
        assert!(words(Sizing::Fixed(2.0), None, None).is_ok());
    }

    /// The hard cap per trade goes with either sizing: it is on the order the follower's desk gets.
    #[test]
    fn the_cap_per_trade_travels_with_either_sizing() {
        let batch = CopyBatch::of(&fill(true, 2.0, 0.0));
        for (sizing, own, expect) in [
            (Sizing::Fixed(0.5), None, 1.0),
            (Sizing::Fixed(2.0), None, 4.0),
            (Sizing::Equity, Some(250.0), 0.5),
        ] {
            let capped = Follower {
                max_order_usd: Some(75.0),
                max_position_usd: Some(300.0),
                ..follower(ONE, sizing)
            };
            let order = plan_order(&config(vec![]), &capped, &batch, Some(1_000.0), own).unwrap();
            assert_eq!(order.open_sz, expect, "{sizing:?}");
            assert_eq!(
                (order.max_order_usd, order.max_position_usd),
                (Some(75.0), Some(300.0))
            );
        }
    }

    #[test]
    fn the_group_limit_is_kept_with_the_settings_and_an_older_file_has_none() {
        let dir = std::env::temp_dir().join(format!("kerf-copy-{}", hl_core::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        // a settings file of KERF 1.0: no `group` at all
        let old = r#"{"schema_version":1,"data":{"testnet":{"leader":"0x00000000000000000000000000000000000000a1","followers":[{"address":"0x00000000000000000000000000000000000000b1","sizing":{"mode":"equity"}}],"slippage_bps":30.0}}}"#;
        std::fs::write(copy_file(&dir), old).unwrap();
        let (all, note) = load_copy(&dir);
        assert!(note.is_none(), "{note:?}");
        assert_eq!(all["testnet"].group, GroupLimits::default());
        assert_eq!(all["testnet"].group.daily_loss_usd, None);
        assert!(
            all["testnet"].group.flatten_on_breach,
            "flattening is on unless switched off"
        );
        // a limit and the switch, saved and read back
        let mut cfg = config(vec![follower(ONE, Sizing::Fixed(2.0))]);
        cfg.group = GroupLimits {
            daily_loss_usd: Some(150.0),
            flatten_on_breach: false,
        };
        save_copy(&dir, Network::Testnet, &cfg).unwrap();
        let (all, _) = load_copy(&dir);
        assert_eq!(all["testnet"], cfg);
        let _ = std::fs::remove_dir_all(dir);
        // the check keeps the group as it is, and refuses what is not an amount
        let saved: Vec<String> = [LEADER, ONE].iter().map(|s| s.to_string()).collect();
        assert_eq!(cfg.checked(&saved).unwrap().group, cfg.group);
        for bad in [-1.0, 0.0, f64::INFINITY, MAX_GROUP_LOSS_USD + 1.0] {
            let mut refused = cfg.clone();
            refused.group.daily_loss_usd = Some(bad);
            assert!(
                refused
                    .checked(&saved)
                    .unwrap_err()
                    .contains("daily loss limit"),
                "{bad}"
            );
        }
    }

    /// The presets are inside the bounds; the bounds are not a hundredfold.
    /// Copy Stagger: nothing for one or two followers, 25 ms from three on, the person's own
    /// value when set (0 switches it off), and never more than 100 ms.
    #[test]
    fn the_copy_stagger_follows_the_number_of_followers_unless_it_is_set() {
        let many = |n: usize| {
            config(
                (0..n)
                    .map(|i| follower(&format!("0x{:040x}", 0xb0 + i), Sizing::Equity))
                    .collect(),
            )
        };
        assert_eq!(many(1).stagger(), 0);
        assert_eq!(many(2).stagger(), 0);
        assert_eq!(many(3).stagger(), AUTO_COPY_STAGGER_MS);
        assert_eq!(many(7).stagger(), 25);
        // a follower switched off does not count
        let mut three = many(3);
        three.followers[0].enabled = false;
        assert_eq!(three.stagger(), 0);
        let set = |ms: u64| CopyConfig {
            stagger_ms: Some(ms),
            ..many(7)
        };
        assert_eq!(
            set(0).stagger(),
            0,
            "set to zero: the copies go out together"
        );
        assert_eq!(set(60).stagger(), 60);
        // the settings refuse more than 100 ms; an older file has no field at all
        let saved: Vec<String> = std::iter::once(LEADER.to_string())
            .chain((0..7).map(|i| format!("0x{:040x}", 0xb0 + i)))
            .collect();
        assert!(set(100).checked(&saved).is_ok());
        assert!(set(101)
            .checked(&saved)
            .unwrap_err()
            .contains("0 to 100 ms"));
        assert_eq!(set(40).checked(&saved).unwrap().stagger_ms, Some(40));
        let old: CopyConfig = serde_json::from_str(
            r#"{"leader":"0x00000000000000000000000000000000000000a1","followers":[],"slippage_bps":30.0}"#,
        )
        .unwrap();
        assert_eq!(old.stagger_ms, None);
    }

    /// The pace of a burst: follower k leaves k gaps after the first; with most of the address's
    /// REST allowance spent the gaps widen, and near the limit they are a second.
    #[test]
    fn the_copies_of_a_fill_are_paced_and_slow_down_near_the_ip_limit() {
        let cap = hl_core::client::ip_weight::CAP_PER_MIN;
        assert_eq!(cap, 1_200);
        let burst = |stagger: u64, used: u32| -> Vec<u64> {
            (0..7)
                .map(|slot| copy_pace_ms(slot, stagger, used, cap))
                .collect()
        };
        assert_eq!(burst(25, 0), [0, 25, 50, 75, 100, 125, 150]);
        assert_eq!(burst(0, 0), [0; 7], "no stagger, a quiet address: together");
        // 80 % spent: four times the gap, at least 100 ms, even when no stagger was set
        assert_eq!(burst(25, 960), [0, 100, 200, 300, 400, 500, 600]);
        assert_eq!(burst(0, 960), [0, 100, 200, 300, 400, 500, 600]);
        assert_eq!(burst(50, 1_000)[1], 200);
        // 95 % spent: a second apart, the seven copies take six seconds and not one more request
        // lands in the minute that would have tripped the limit
        assert_eq!(
            burst(25, 1_140),
            [0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000]
        );
        assert_eq!(
            copy_pace_ms(3, 25, 500, 0),
            75,
            "no allowance known: the plain stagger"
        );
    }

    /// The address's allowance is counted in one place for every client of the process: what a
    /// request weighs, and that a minute later it is forgotten.
    #[test]
    fn the_ip_weight_of_all_desks_is_counted_together() {
        use hl_core::client::ip_weight::{note, used, weight_of};
        let order =
            |n: usize| json!({ "action": { "type": "order", "orders": vec![json!({}); n] } });
        assert_eq!(weight_of("/exchange", &order(1)), 1);
        assert_eq!(weight_of("/exchange", &order(39)), 1);
        assert_eq!(weight_of("/exchange", &order(40)), 2);
        assert_eq!(
            weight_of(
                "/exchange",
                &json!({ "action": { "type": "cancel", "cancels": vec![json!({}); 80] } })
            ),
            3
        );
        assert_eq!(weight_of("/info", &json!({ "type": "l2Book" })), 2);
        assert_eq!(
            weight_of("/info", &json!({ "type": "clearinghouseState" })),
            2
        );
        assert_eq!(
            weight_of("/info", &json!({ "type": "frontendOpenOrders" })),
            20
        );
        assert_eq!(weight_of("/info", &json!({ "type": "userRole" })), 60);
        // two "desks" on one host, a third on another
        let host = format!("test-host-{}", hl_core::random_hex(4));
        let t0 = 1_000_000;
        note(&host, 20, t0);
        note(&host, 1, t0 + 10);
        note("another-host", 500, t0);
        assert_eq!(used(&host, t0 + 20), 21);
        assert_eq!(used(&host, t0 + 59_999), 21);
        assert_eq!(
            used(&host, t0 + 60_005),
            1,
            "the first request left the minute"
        );
        assert_eq!(used(&host, t0 + 60_011), 0);
    }

    #[test]
    fn the_multiplier_presets_are_inside_the_bounds() {
        for preset in [0.5, 1.0, 2.0] {
            assert!((MIN_FIXED_RATIO..=MAX_FIXED_RATIO).contains(&preset));
        }
        const { assert!(MAX_FIXED_RATIO <= 10.0 && MIN_FIXED_RATIO >= 0.01) };
    }
}
