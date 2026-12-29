// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Iceberg: a large limit order of which the book only ever sees a slice.
//!
//! The order rests at one price, `display_sz` at a time (each slice varied by up to
//! `variance_pct`, so the refills do not repeat the same size). The next slice goes out only once
//! the one before is settled: filled in full, or ended with a final status the exchange reported.
//! What is still to do is the total less what was filled, so the iceberg never fills more than
//! its total, whatever the order of answers and fills. A remainder that would be worth less than
//! the $10 minimum is folded into the slice before it.
//!
//! A post-only slice the market has crossed is refused by the exchange; the iceberg waits and
//! tries the same price again. Any other refusal ends it. An answer lost on the network leaves
//! the slice in doubt: it is canceled by its client id and settled from what the exchange says of
//! it (the host asks for its status) before anything else is sent.

use crate::{
    make_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind,
    Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::px::{self, to_f64};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

/// Client-order-id tag of the slices (the engine id is the iceberg's).
pub const LEG_SLICE: u8 = 0;
/// A post-only slice refused because the market crossed it is tried again this much later.
const CROSSED_RETRY_MS: u64 = 1_000;
/// A slice canceled (or lost) without a final status is settled from the fills seen this much
/// later: the fill stream has had its time.
const FINAL_WAIT_MS: u64 = 3_000;
/// A cancel that got no answer is sent again after this long.
const CANCEL_RETRY_MS: u64 = 1_500;
const MAX_EVENTS: usize = 100;
const SEEN_TIDS: usize = 512;
/// Settled slices remembered for their late fills.
const MAX_SETTLED: usize = 32;
pub const MAX_VARIANCE_PCT: f64 = 50.0;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IcebergConfig {
    pub coin: String,
    pub is_buy: bool,
    /// the one price every slice rests at
    #[serde(deserialize_with = "px::bounded")]
    pub px: Decimal,
    #[serde(deserialize_with = "px::bounded")]
    pub total_sz: Decimal,
    /// what the book shows at a time
    #[serde(deserialize_with = "px::bounded")]
    pub display_sz: Decimal,
    /// each slice is `display_sz` give or take this share, in percent (0 = always the same)
    #[serde(default)]
    pub variance_pct: f64,
    /// `Alo` (post-only, the default) or `Gtc`
    pub tif: Tif,
    #[serde(default)]
    pub reduce_only: bool,
}

impl IcebergConfig {
    /// Refuses what the exchange would refuse, or what could not be worked as asked.
    pub fn check(&self, spec: &MarketSpec) -> Result<(), String> {
        if spec.spot && self.reduce_only {
            return Err("a spot pair has no reduce-only orders".into());
        }
        if self.tif == Tif::Ioc {
            return Err("an iceberg rests on the book: post-only or limit, not IOC".into());
        }
        if self.px <= Decimal::ZERO || !px::is_valid_px(self.px, spec.grid()) {
            return Err(format!(
                "{} is not a price on this market's tick grid",
                px::wire(self.px)
            ));
        }
        let lot = px::lot(spec.sz_decimals);
        for (name, sz) in [("total", self.total_sz), ("visible", self.display_sz)] {
            if sz <= Decimal::ZERO || px::round_sz(sz, spec.sz_decimals) != sz {
                return Err(format!(
                    "the {name} size must be a positive multiple of {}",
                    px::wire(lot)
                ));
            }
        }
        if self.display_sz > self.total_sz {
            return Err("the visible size cannot be larger than the total".into());
        }
        if !(0.0..=MAX_VARIANCE_PCT).contains(&self.variance_pct) {
            return Err(format!(
                "the size variation must be between 0 and {MAX_VARIANCE_PCT:.0}%"
            ));
        }
        let smallest = to_f64(self.display_sz) * (1.0 - self.variance_pct / 100.0);
        if smallest * to_f64(self.px) < MIN_ORDER_NOTIONAL {
            return Err(format!(
                "a slice could be worth ${:.2}: every order needs at least $10, so raise the visible size or lower the variation",
                smallest * to_f64(self.px)
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IcebergState {
    /// a slice rests or is on its way
    Working,
    /// the market crossed the price of a post-only slice: tried again shortly
    Crossed,
    /// the user asked to stop: the slice is being canceled
    Stopping,
    Filled,
    Canceled,
    Failed,
}

impl IcebergState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            IcebergState::Filled | IcebergState::Canceled | IcebergState::Failed
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum SliceState {
    /// sent, no answer yet
    Placing,
    Resting,
    /// a cancel is on its way
    Canceling,
    /// off the book (canceled, refused, filled by the answer): waiting for the final status
    Ending,
}

#[derive(Debug, Clone)]
struct Slice {
    cloid: Cloid,
    sz: Decimal,
    /// what the fills seen so far add up to
    filled: Decimal,
    /// the total the exchange's final status (or an IOC-like answer) reported
    final_filled: Option<Decimal>,
    state: SliceState,
    /// since when the slice has been ending without a final status
    ending_since: Option<u64>,
    cancel_sent_ms: Option<u64>,
    /// a request of it got no answer: what it filled is the exchange's word only, or fills that cover it
    lost: bool,
}

impl Slice {
    fn done_filling(&self) -> bool {
        self.filled >= self.sz || self.final_filled.is_some_and(|f| f >= self.sz)
    }

    fn settled_fill(&self) -> Decimal {
        self.final_filled.unwrap_or(self.filled).max(self.filled)
    }
}

#[derive(Debug, Clone)]
struct Settled {
    cloid: Cloid,
    sz: Decimal,
    /// what was counted for it
    counted: Decimal,
    /// the exchange's final status was known when it was counted, or came since
    final_known: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct IcebergSnapshot {
    pub id: u32,
    pub coin: String,
    pub is_buy: bool,
    pub px: String,
    pub total_sz: String,
    pub display_sz: String,
    pub variance_pct: f64,
    pub tif: &'static str,
    pub reduce_only: bool,
    pub filled_sz: String,
    /// filled / total, 0..1
    pub progress: f64,
    pub visible_sz: Option<String>,
    pub slices_done: u32,
    pub state: IcebergState,
    pub reason: String,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
}

pub struct Iceberg {
    id: u32,
    spec: MarketSpec,
    cfg: IcebergConfig,
    state: IcebergState,
    reason: String,
    /// settled fills of the slices that are done
    done_filled: Decimal,
    slice: Option<Slice>,
    slices_done: u32,
    seq: u64,
    next_req: u64,
    /// request id -> client id of the slice it is about (a placement or a cancel)
    requests: HashMap<u64, (Cloid, bool)>,
    seen_tids: BoundedSet<u64>,
    /// Slices already settled. A fill that comes in after its slice was settled without a final
    /// status still counts, so what is left is never overstated; once the final status is known
    /// it alone decides (it holds every fill of the order).
    settled: VecDeque<Settled>,
    /// the post-only slice is tried again at this time (the market crossed it)
    retry_at: Option<u64>,
    rng: u64,
    started_ms: u64,
    finished_ms: Option<u64>,
    events: VecDeque<EngineEvent>,
}

impl Iceberg {
    /// The iceberg and its first slice.
    pub fn new(
        id: u32,
        cfg: IcebergConfig,
        spec: MarketSpec,
        now_ms: u64,
    ) -> Result<(Self, Vec<ExecCmd>), String> {
        cfg.check(&spec)?;
        let mut iceberg = Iceberg {
            id,
            spec,
            cfg,
            state: IcebergState::Working,
            reason: String::new(),
            done_filled: Decimal::ZERO,
            slice: None,
            slices_done: 0,
            seq: 0,
            next_req: 1,
            requests: HashMap::new(),
            seen_tids: BoundedSet::new(SEEN_TIDS),
            settled: VecDeque::new(),
            retry_at: None,
            // any odd seed; the variation only needs to look unplanned
            rng: (u64::from(id) << 32 ^ now_ms) | 1,
            started_ms: now_ms,
            finished_ms: None,
            events: VecDeque::new(),
        };
        let text = format!(
            "{} {} {} @ {}, {} visible at a time{}",
            if iceberg.cfg.is_buy { "buy" } else { "sell" },
            px::wire(iceberg.cfg.total_sz),
            iceberg.cfg.coin,
            px::wire(iceberg.cfg.px),
            px::wire(iceberg.cfg.display_sz),
            if iceberg.cfg.variance_pct > 0.0 {
                format!(" (±{:.0}%)", iceberg.cfg.variance_pct)
            } else {
                String::new()
            }
        );
        iceberg.log(now_ms, "start", text);
        let first = iceberg.place_next(now_ms);
        Ok((iceberg, first))
    }

    /// An iceberg of an earlier session, brought back stopped: what it had filled when that
    /// session last wrote it down. Its last slice may have filled while the desk was down, so it
    /// is never resumed on its own.
    pub fn interrupted(
        id: u32,
        cfg: IcebergConfig,
        spec: MarketSpec,
        filled: Decimal,
        started_ms: u64,
        now_ms: u64,
    ) -> Self {
        // (not `clamp`: it panics on a total below zero, and the file may say one)
        let filled = filled.min(cfg.total_sz).max(Decimal::ZERO);
        let reason = format!(
            "stopped by a restart with {} of {} filled (what its last slice filled while KERF was closed is in the position, not here) - start a new iceberg for the rest",
            px::wire(filled),
            px::wire(cfg.total_sz)
        );
        let mut iceberg = Iceberg {
            id,
            spec,
            cfg,
            state: IcebergState::Canceled,
            reason: reason.clone(),
            done_filled: filled,
            slice: None,
            slices_done: 0,
            seq: 0,
            next_req: 1,
            requests: HashMap::new(),
            seen_tids: BoundedSet::new(SEEN_TIDS),
            settled: VecDeque::new(),
            retry_at: None,
            rng: 1,
            started_ms,
            finished_ms: Some(now_ms),
            events: VecDeque::new(),
        };
        iceberg.log(now_ms, "done", reason);
        iceberg
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn started_ms(&self) -> u64 {
        self.started_ms
    }

    pub fn coin(&self) -> &str {
        &self.cfg.coin
    }

    pub fn config(&self) -> &IcebergConfig {
        &self.cfg
    }

    pub fn is_terminal(&self) -> bool {
        self.state.is_terminal()
    }

    /// Everything filled so far, settled slices and the current one.
    pub fn filled(&self) -> Decimal {
        self.done_filled
            + self
                .slice
                .as_ref()
                .map_or(Decimal::ZERO, Slice::settled_fill)
    }

    /// The client id of the slice the exchange said rests. One on its way is not listed: a read of
    /// the open orders asked before it landed lacks it, and it would be taken for gone while the
    /// next slice goes out beside it.
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        self.slice
            .iter()
            .filter(|s| s.state == SliceState::Resting)
            .map(|s| s.cloid)
            .collect()
    }

    /// A slice of this iceberg, current or settled, carries this client id.
    pub fn owns(&self, cloid: &Cloid) -> bool {
        self.slice.as_ref().is_some_and(|s| s.cloid == *cloid)
            || self.settled.iter().any(|done| done.cloid == *cloid)
    }

    fn new_req(&mut self, cloid: Cloid, cancel: bool) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        self.requests.insert(id, (cloid, cancel));
        id
    }

    fn log(&mut self, now_ms: u64, kind: &'static str, text: String) {
        self.events.push_front(EngineEvent {
            t_ms: now_ms,
            kind,
            text,
            timing: Timing::default(),
        });
        self.events.truncate(MAX_EVENTS);
    }

    /// xorshift64: a spread of slice sizes, the same for the same seed
    fn unit(&mut self) -> f64 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng = x;
        (x >> 11) as f64 / (1u64 << 53) as f64
    }

    /// The size of the next slice: the visible size varied, on the lot, never more than what is
    /// left, and the whole rest when what would remain after it is below the minimum order.
    fn next_size(&mut self, left: Decimal) -> Decimal {
        let szd = self.spec.sz_decimals;
        let spread = self.cfg.variance_pct / 100.0;
        let factor = 1.0 + spread * (2.0 * self.unit() - 1.0);
        let lowest = to_f64(self.cfg.display_sz) * (1.0 - spread);
        let mut sz = px::round_sz(px::from_f64(to_f64(self.cfg.display_sz) * factor), szd);
        // never below the smallest slice the check allowed (rounding down to the lot can)
        let floor = px::round_sz(px::from_f64(lowest), szd).max(px::lot(szd));
        if sz < floor {
            sz = floor;
        }
        if sz >= left || to_f64(left - sz) * to_f64(self.cfg.px) < MIN_ORDER_NOTIONAL {
            left
        } else {
            sz
        }
    }

    fn left(&self) -> Decimal {
        (self.cfg.total_sz - self.filled()).max(Decimal::ZERO)
    }

    fn place_next(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.state.is_terminal() || self.state == IcebergState::Stopping {
            return Vec::new();
        }
        let left = self.left();
        if left.is_zero() {
            self.finish(IcebergState::Filled, "filled".into(), now_ms);
            return Vec::new();
        }
        if to_f64(left) * to_f64(self.cfg.px) < MIN_ORDER_NOTIONAL {
            self.finish(
                IcebergState::Filled,
                format!(
                    "filled but {} worth less than the $10 minimum",
                    px::wire(left)
                ),
                now_ms,
            );
            return Vec::new();
        }
        let sz = self.next_size(left);
        self.seq += 1;
        let cloid = make_cloid(self.id, LEG_SLICE, self.seq);
        self.slice = Some(Slice {
            cloid,
            sz,
            filled: Decimal::ZERO,
            final_filled: None,
            state: SliceState::Placing,
            ending_since: None,
            cancel_sent_ms: None,
            lost: false,
        });
        self.state = IcebergState::Working;
        let req_id = self.new_req(cloid, false);
        vec![ExecCmd::Place {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: self.cfg.is_buy,
            px: self.cfg.px,
            sz,
            tif: self.cfg.tif,
            reduce_only: self.cfg.reduce_only,
            cloid,
        }]
    }

    fn cancel_slice(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let Some(slice) = self.slice.as_mut() else {
            return Vec::new();
        };
        if slice.state == SliceState::Ending {
            return Vec::new();
        }
        slice.state = SliceState::Canceling;
        slice.cancel_sent_ms = Some(now_ms);
        let cloid = slice.cloid;
        let req_id = self.new_req(cloid, true);
        vec![ExecCmd::CancelByCloid {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            cloid,
        }]
    }

    /// The slice is off the book: waits for its final status, or settles at once when it is
    /// known to be done.
    fn ending(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if let Some(slice) = self.slice.as_mut() {
            slice.state = SliceState::Ending;
            slice.ending_since.get_or_insert(now_ms);
        }
        self.try_settle(now_ms)
    }

    /// Whether what this slice did is asked of the exchange: an iceberg that is stopping sends nothing more and does
    /// not wait for it.
    fn waits_for_word(&self, slice: &Slice) -> bool {
        slice.lost && slice.final_filled.is_none() && self.state != IcebergState::Stopping
    }

    /// The slice whose answer was lost, once it is off the book: the host asks the exchange what it filled and answers
    /// with [`Self::on_order_final`] or [`Self::on_order_open`].
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        self.slice
            .iter()
            .filter(|s| s.state == SliceState::Ending && self.waits_for_word(s))
            .map(|s| s.cloid)
            .collect()
    }

    /// The slice in doubt rests on the book after all: it is canceled again.
    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        if !self.unknown_orders().contains(cloid) {
            return Vec::new();
        }
        if let Some(slice) = self.slice.as_mut() {
            slice.state = SliceState::Resting;
            slice.ending_since = None;
        }
        self.cancel_slice(now_ms)
    }

    /// Settles the slice once its fill total is known, then sends the next one (or ends).
    fn try_settle(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let Some(slice) = self.slice.as_ref() else {
            return self.after_slice(now_ms);
        };
        let known = slice.final_filled.is_some()
            || slice.done_filling()
            || (!self.waits_for_word(slice)
                && slice
                    .ending_since
                    .is_some_and(|since| now_ms >= since + FINAL_WAIT_MS));
        if slice.state != SliceState::Ending || !known {
            return Vec::new();
        }
        let settled = slice.settled_fill().min(slice.sz);
        self.done_filled += settled;
        self.slices_done += 1;
        self.settled.push_back(Settled {
            cloid: slice.cloid,
            sz: slice.sz,
            counted: settled,
            final_known: slice.final_filled.is_some(),
        });
        if self.settled.len() > MAX_SETTLED {
            self.settled.pop_front();
        }
        let text = format!(
            "slice {} done: {} of {} filled, {} of {} in total",
            self.slices_done,
            px::wire(settled),
            px::wire(slice.sz),
            px::wire(self.done_filled),
            px::wire(self.cfg.total_sz)
        );
        self.slice = None;
        self.log(now_ms, "slice", text);
        self.after_slice(now_ms)
    }

    fn after_slice(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        match self.state {
            IcebergState::Stopping => {
                let text = format!(
                    "stopped: {} of {} filled",
                    px::wire(self.done_filled),
                    px::wire(self.cfg.total_sz)
                );
                self.finish(IcebergState::Canceled, text, now_ms);
                Vec::new()
            }
            IcebergState::Crossed => Vec::new(),
            _ if self.state.is_terminal() => Vec::new(),
            _ => self.place_next(now_ms),
        }
    }

    fn finish(&mut self, state: IcebergState, reason: String, now_ms: u64) {
        if self.state.is_terminal() {
            return;
        }
        self.state = state;
        self.reason = reason.clone();
        self.finished_ms = Some(now_ms);
        self.retry_at = None;
        self.log(now_ms, "done", reason);
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        _timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let Some((cloid, cancel)) = self.requests.remove(&req_id) else {
            return Vec::new();
        };
        if self.slice.as_ref().is_none_or(|s| s.cloid != cloid) {
            return Vec::new();
        }
        if cancel {
            return match result {
                // off the book, or it was not there any more: either way it is ending
                ExecResult::Canceled
                | ExecResult::Rejected {
                    kind: RejectKind::MissingOrder,
                    ..
                } => self.ending(now_ms),
                // unanswered or refused: asked again on the next tick
                other => {
                    if let Some(slice) = self.slice.as_mut() {
                        slice.cancel_sent_ms = Some(now_ms);
                        slice.lost |= other.is_transport();
                    }
                    Vec::new()
                }
            };
        }
        match result {
            ExecResult::Resting { .. } => {
                let stopping = self.state == IcebergState::Stopping;
                if let Some(slice) = self.slice.as_mut() {
                    if slice.state == SliceState::Placing {
                        slice.state = SliceState::Resting;
                    }
                }
                if stopping {
                    return self.cancel_slice(now_ms);
                }
                if self.slice.as_ref().is_some_and(Slice::done_filling) {
                    return self.ending(now_ms);
                }
                Vec::new()
            }
            // ended by the exchange as it was placed: settled from its final status or the fills
            ExecResult::Canceled => self.ending(now_ms),
            // a limit that took everything at once: settled from the answer and the fills
            ExecResult::Filled { total_sz, .. } => {
                if let Some(slice) = self.slice.as_mut() {
                    slice.final_filled = Some(total_sz);
                }
                self.ending(now_ms)
            }
            ExecResult::Rejected {
                kind: RejectKind::WouldCross,
                ..
            } => {
                self.slice = None;
                if self.state == IcebergState::Stopping {
                    return self.after_slice(now_ms);
                }
                self.state = IcebergState::Crossed;
                self.retry_at = Some(now_ms + CROSSED_RETRY_MS);
                self.log(
                    now_ms,
                    "wait",
                    format!(
                        "the market is through {}: the post-only slice waits",
                        px::wire(self.cfg.px)
                    ),
                );
                Vec::new()
            }
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                message,
            } => {
                self.slice = None;
                if self.state == IcebergState::Stopping {
                    return self.after_slice(now_ms);
                }
                self.state = IcebergState::Crossed;
                self.retry_at = Some(now_ms + CROSSED_RETRY_MS);
                self.log(
                    now_ms,
                    "wait",
                    format!("not sent: {message} - trying again"),
                );
                Vec::new()
            }
            // in doubt: canceled by its id, then settled from what the exchange says
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => {
                self.log(
                    now_ms,
                    "warn",
                    "no answer for the slice: canceling it by its id before anything else".into(),
                );
                if let Some(slice) = self.slice.as_mut() {
                    slice.lost = true;
                }
                self.cancel_slice(now_ms)
            }
            ExecResult::Rejected { message, .. } => {
                self.slice = None;
                let text = format!(
                    "refused: {message} ({} of {} filled)",
                    px::wire(self.done_filled),
                    px::wire(self.cfg.total_sz)
                );
                self.finish(IcebergState::Failed, text, now_ms);
                Vec::new()
            }
            ExecResult::Batch(_) => Vec::new(),
        }
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        let Some(cloid) = fill.cloid else {
            return Vec::new();
        };
        if !self.owns(&cloid) || (fill.tid != 0 && !self.seen_tids.insert(fill.tid)) {
            return Vec::new();
        }
        if let Some(done) = self.settled.iter_mut().find(|done| done.cloid == cloid) {
            // later than its slice's settling: counted on top, up to the slice's size, unless the
            // final status (which holds it) already decided
            let extra = if done.final_known {
                Decimal::ZERO
            } else {
                fill.sz.min(done.sz - done.counted).max(Decimal::ZERO)
            };
            done.counted += extra;
            self.done_filled += extra;
            let text = format!(
                "late fill {} @ {} of a settled slice",
                px::wire(fill.sz),
                px::wire(fill.px)
            );
            self.log(now_ms, "fill", text);
            return Vec::new();
        }
        let Some(slice) = self.slice.as_mut() else {
            return Vec::new();
        };
        slice.filled += fill.sz;
        let full = slice.done_filling();
        let state = slice.state;
        let text = format!("fill {} @ {}", px::wire(fill.sz), px::wire(fill.px));
        self.log(now_ms, "fill", text);
        match (full, state) {
            // a slice filled in full is off the book: the next one follows
            (true, SliceState::Resting | SliceState::Canceling) => self.ending(now_ms),
            (true, SliceState::Ending) => self.try_settle(now_ms),
            _ => Vec::new(),
        }
    }

    /// The exchange's final status of a slice (the order stream): `filled` is its total fill.
    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        if let Some(done) = self.settled.iter_mut().find(|done| done.cloid == *cloid) {
            // a slice settled from its fills before this status came: it may tell of more
            let extra = (filled.min(done.sz) - done.counted).max(Decimal::ZERO);
            done.counted += extra;
            done.final_known = true;
            self.done_filled += extra;
            return Vec::new();
        }
        let Some(slice) = self.slice.as_mut().filter(|s| s.cloid == *cloid) else {
            return Vec::new();
        };
        slice.final_filled = Some(filled);
        if slice.state == SliceState::Placing {
            // the final status overtook the answer: nothing more comes for this order
            slice.state = SliceState::Ending;
        }
        self.ending(now_ms)
    }

    /// The order is not on the exchange any more (a re-sync looked and did not find it).
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        if self.slice.as_ref().is_none_or(|s| s.cloid != cloid) {
            return Vec::new();
        }
        self.ending(now_ms)
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.state.is_terminal() {
            return Vec::new();
        }
        if self.state == IcebergState::Crossed && self.retry_at.is_some_and(|at| at <= now_ms) {
            self.retry_at = None;
            self.state = IcebergState::Working;
            return self.place_next(now_ms);
        }
        let retry_cancel = self.slice.as_ref().is_some_and(|s| {
            s.state == SliceState::Canceling
                && s.cancel_sent_ms
                    .is_some_and(|at| now_ms >= at + CANCEL_RETRY_MS)
        });
        if retry_cancel {
            return self.cancel_slice(now_ms);
        }
        self.try_settle(now_ms)
    }

    /// Stops the iceberg: the resting slice is canceled, what it filled until then counts.
    pub fn cancel(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.state.is_terminal() || self.state == IcebergState::Stopping {
            return Vec::new();
        }
        self.state = IcebergState::Stopping;
        self.retry_at = None;
        self.log(now_ms, "cancel", "stop asked".into());
        match self.slice.as_ref().map(|s| s.state) {
            None => self.after_slice(now_ms),
            // the answer to the placement decides: canceled once it rests
            Some(SliceState::Placing) => Vec::new(),
            Some(SliceState::Resting) => self.cancel_slice(now_ms),
            Some(SliceState::Canceling | SliceState::Ending) => Vec::new(),
        }
    }

    pub fn snapshot(&self) -> IcebergSnapshot {
        let filled = self.filled();
        IcebergSnapshot {
            id: self.id,
            coin: self.cfg.coin.clone(),
            is_buy: self.cfg.is_buy,
            px: px::wire(self.cfg.px),
            total_sz: px::wire(self.cfg.total_sz),
            display_sz: px::wire(self.cfg.display_sz),
            variance_pct: self.cfg.variance_pct,
            tif: if self.cfg.tif == Tif::Gtc {
                "limit"
            } else {
                "post-only"
            },
            reduce_only: self.cfg.reduce_only,
            filled_sz: px::wire(filled),
            progress: if self.cfg.total_sz.is_zero() {
                0.0
            } else {
                (to_f64(filled) / to_f64(self.cfg.total_sz)).clamp(0.0, 1.0)
            },
            visible_sz: self
                .slice
                .as_ref()
                .filter(|s| matches!(s.state, SliceState::Resting | SliceState::Placing))
                .map(|s| px::wire(s.sz - s.filled.min(s.sz))),
            slices_done: self.slices_done,
            state: self.state,
            reason: self.reason.clone(),
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().cloned().collect(),
        }
    }
}

#[cfg(test)]
#[path = "iceberg_tests.rs"]
mod tests;
