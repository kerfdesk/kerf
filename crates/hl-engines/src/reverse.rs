// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Reverse: closes a perp position and opens the opposite one of the size that was closed.
//!
//! Two IOC limits within a slippage cap of the touch. The opposite order goes out only once the
//! close is known: its size is what the close actually filled (the exchange's answer, or the
//! fills seen when the answer was lost), never the size asked for. A close that filled in part
//! reverses that part; one that filled nothing reverses nothing. The engine sends each order
//! once: whatever happens to it, nothing is sent a second time.

use crate::{
    make_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind,
    Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::L2Book;
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::VecDeque;

pub const LEG_CLOSE: u8 = 0;
pub const LEG_OPEN: u8 = 1;
/// An IOC whose answer was lost is settled from its fills after this long.
pub const SETTLE_MS: u64 = 3_000;
/// With no fill seen it waits this long for the exchange's own word on the order (`on_order_final`): no fill here is not
/// no fill there. A close nobody told of for ten seconds is not followed by the opposite order.
pub const CLOSE_WORD_MS: u64 = 10_000;
pub const OPEN_WORD_MS: u64 = 60_000;
const MAX_EVENTS: usize = 40;
/// The widest slippage cap a reverse accepts, in bps.
pub const MAX_SLIPPAGE_BPS: f64 = 500.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReverseState {
    Closing,
    Opening,
    Done,
    Failed,
}

#[derive(Debug, Clone)]
struct Leg {
    cloid: Cloid,
    req_id: u64,
    asked: Decimal,
    /// the IOC's answer: what it filled
    answer: Option<Decimal>,
    fills: Decimal,
    /// price x size of the fills seen, for the average price of a leg filled in pieces
    fills_ntl: Decimal,
    /// the average price the exchange reported in the IOC's answer
    avg_px: Option<Decimal>,
    /// the answer was lost at this time: settled from the fills `SETTLE_MS` later
    lost_ms: Option<u64>,
}

impl Leg {
    fn filled(&self) -> Decimal {
        self.answer
            .unwrap_or(self.fills)
            .max(self.fills)
            .min(self.asked)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ReverseSnapshot {
    pub id: u32,
    pub coin: String,
    /// the side that was closed
    pub was_long: bool,
    pub position_sz: String,
    pub closed_sz: String,
    pub opened_sz: String,
    pub state: ReverseState,
    pub reason: String,
    pub started_ms: u64,
    pub events: Vec<EngineEvent>,
}

pub struct Reverse {
    id: u32,
    spec: MarketSpec,
    was_long: bool,
    position: Decimal,
    slippage_bps: f64,
    best_bid: Option<Decimal>,
    best_ask: Option<Decimal>,
    state: ReverseState,
    close: Leg,
    open: Option<Leg>,
    seen_tids: BoundedSet<u64>,
    reason: String,
    started_ms: u64,
    events: VecDeque<EngineEvent>,
}

impl Reverse {
    /// `signed`: the position held now (negative = short).
    pub fn new(
        id: u32,
        spec: MarketSpec,
        signed: Decimal,
        book: &L2Book,
        slippage_bps: f64,
        now_ms: u64,
    ) -> Result<(Self, Vec<ExecCmd>), String> {
        crate::refuse_spot(&spec, "reversing a position")?;
        if signed.is_zero() {
            return Err("no position to reverse".into());
        }
        if !(slippage_bps.is_finite() && slippage_bps > 0.0 && slippage_bps <= MAX_SLIPPAGE_BPS) {
            return Err(format!(
                "the slippage cap must be above 0 and at most {MAX_SLIPPAGE_BPS:.0} bps"
            ));
        }
        let was_long = signed > Decimal::ZERO;
        let position = signed.abs();
        let mut reverse = Reverse {
            id,
            spec,
            was_long,
            position,
            slippage_bps,
            best_bid: book.best_bid().map(|l| l.px),
            best_ask: book.best_ask().map(|l| l.px),
            state: ReverseState::Closing,
            close: Leg {
                cloid: make_cloid(id, LEG_CLOSE, 1),
                req_id: 1,
                asked: position,
                answer: None,
                fills: Decimal::ZERO,
                fills_ntl: Decimal::ZERO,
                avg_px: None,
                lost_ms: None,
            },
            open: None,
            seen_tids: BoundedSet::new(64),
            reason: String::new(),
            started_ms: now_ms,
            events: VecDeque::new(),
        };
        // closing a long sells
        let limit = reverse.limit(!was_long)?;
        let text = format!(
            "reverse the {} {} {}: close it within {slippage_bps:.0} bps, then open the opposite of what closed",
            if was_long { "long" } else { "short" },
            px::wire(position),
            reverse.spec.coin
        );
        reverse.log(now_ms, "start", text);
        let close = ExecCmd::Place {
            req_id: reverse.close.req_id,
            coin: reverse.spec.coin.clone(),
            asset: reverse.spec.asset_id,
            is_buy: !was_long,
            px: limit,
            sz: position,
            tif: Tif::Ioc,
            reduce_only: true,
            cloid: reverse.close.cloid,
        };
        Ok((reverse, vec![close]))
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.spec.coin
    }

    pub fn state(&self) -> ReverseState {
        self.state
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self.state, ReverseState::Done | ReverseState::Failed)
    }

    /// The position the reverse opened (negative = short); zero until it has.
    pub fn opened(&self) -> Decimal {
        let size = self.open.as_ref().map_or(Decimal::ZERO, Leg::filled);
        if self.was_long {
            -size
        } else {
            size
        }
    }

    /// The average price of the position the reverse opened, however many pieces it filled in:
    /// the exchange's own average of the opening order, or the size-weighted price of its fills
    /// when the answer was lost. `None` until something opened.
    pub fn opened_px(&self) -> Option<Decimal> {
        let leg = self.open.as_ref()?;
        leg.avg_px
            .or_else(|| (leg.fills > Decimal::ZERO).then(|| leg.fills_ntl / leg.fills))
    }

    pub fn owns(&self, cloid: &Cloid) -> bool {
        self.close.cloid == *cloid || self.open.as_ref().is_some_and(|l| l.cloid == *cloid)
    }

    /// The exchange said that its orders filled, and not every one of those fills was told yet.
    pub fn awaits_fills(&self) -> bool {
        let mut legs = std::iter::once(&self.close).chain(&self.open);
        legs.any(|leg| leg.answer.is_some_and(|filled| filled > leg.fills))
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

    /// The limit of an IOC on `is_buy`: the touch moved by the slippage cap, on the grid.
    fn limit(&self, is_buy: bool) -> Result<Decimal, String> {
        let touch = if is_buy { self.best_ask } else { self.best_bid }
            .ok_or("no order book on that side right now")?;
        let factor = 1.0 + self.slippage_bps / 10_000.0 * if is_buy { 1.0 } else { -1.0 };
        let raw = px::from_f64(to_f64(touch) * factor).round_dp(9);
        let mode = if is_buy { Round::Down } else { Round::Up };
        let limit = px::round_px(raw, self.spec.grid(), mode);
        if limit <= Decimal::ZERO {
            return Err("no price to trade at".into());
        }
        Ok(limit)
    }

    pub fn on_book(&mut self, book: &L2Book) {
        self.best_bid = book.best_bid().map(|l| l.px);
        self.best_ask = book.best_ask().map(|l| l.px);
    }

    fn finish(&mut self, state: ReverseState, reason: String, now_ms: u64) {
        if self.is_terminal() {
            return;
        }
        self.state = state;
        self.reason = reason.clone();
        self.log(
            now_ms,
            if state == ReverseState::Done {
                "done"
            } else {
                "error"
            },
            reason,
        );
    }

    /// The close is known: the opposite order of what it filled.
    fn open_step(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let closed = self.close.filled();
        if closed.is_zero() {
            self.finish(
                ReverseState::Failed,
                "the close filled nothing: the position is as it was and nothing was opened".into(),
                now_ms,
            );
            return Vec::new();
        }
        // a closed long is reversed into a short (a sell), a closed short into a long
        let open_is_buy = !self.was_long;
        let limit = match self.limit(open_is_buy) {
            Ok(limit) => limit,
            Err(why) => {
                let text = format!("closed {} but nothing opened: {why}", px::wire(closed));
                self.finish(ReverseState::Failed, text, now_ms);
                return Vec::new();
            }
        };
        let notional = to_f64(closed) * to_f64(limit);
        if notional < MIN_ORDER_NOTIONAL {
            let text = format!(
                "closed {}; the opposite of it is ${notional:.2}, under the $10 minimum: not opened",
                px::wire(closed)
            );
            self.finish(ReverseState::Done, text, now_ms);
            return Vec::new();
        }
        let leg = Leg {
            cloid: make_cloid(self.id, LEG_OPEN, 1),
            req_id: 2,
            asked: closed,
            answer: None,
            fills: Decimal::ZERO,
            fills_ntl: Decimal::ZERO,
            avg_px: None,
            lost_ms: None,
        };
        let cmd = ExecCmd::Place {
            req_id: leg.req_id,
            coin: self.spec.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: open_is_buy,
            px: limit,
            sz: closed,
            tif: Tif::Ioc,
            reduce_only: false,
            cloid: leg.cloid,
        };
        let text = format!(
            "closed {}: opening the {} of the same size",
            px::wire(closed),
            if self.was_long { "short" } else { "long" }
        );
        self.log(now_ms, "open", text);
        self.open = Some(leg);
        self.state = ReverseState::Opening;
        vec![cmd]
    }

    fn opened_done(&mut self, now_ms: u64) {
        let Some(leg) = self.open.as_ref() else {
            return;
        };
        let (opened, asked) = (leg.filled(), leg.asked);
        let side = if self.was_long { "short" } else { "long" };
        let text = if opened == asked {
            format!("reversed: now {side} {}", px::wire(opened))
        } else if opened.is_zero() {
            format!(
                "closed {} but the {side} found no liquidity within {:.0} bps: flat now",
                px::wire(asked),
                self.slippage_bps
            )
        } else {
            format!(
                "closed {}, opened {side} {} of it (the rest found no liquidity within {:.0} bps)",
                px::wire(asked),
                px::wire(opened),
                self.slippage_bps
            )
        };
        let state = if opened.is_zero() {
            ReverseState::Failed
        } else {
            ReverseState::Done
        };
        self.finish(state, text, now_ms);
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        _timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        if self.is_terminal() {
            return Vec::new();
        }
        let closing = req_id == self.close.req_id && self.state == ReverseState::Closing;
        let opening = self.open.as_ref().is_some_and(|l| l.req_id == req_id)
            && self.state == ReverseState::Opening;
        if !closing && !opening {
            return Vec::new();
        }
        let leg = if closing {
            Some(&mut self.close)
        } else {
            self.open.as_mut()
        };
        let Some(leg) = leg else {
            return Vec::new();
        };
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                leg.answer = Some(total_sz);
                leg.avg_px = Some(avg_px).filter(|px| *px > Decimal::ZERO);
            }
            // an IOC that rested nothing and filled nothing
            ExecResult::Canceled
            | ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            } => leg.answer = Some(Decimal::ZERO),
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => {
                leg.lost_ms = Some(now_ms);
                self.log(
                    now_ms,
                    "warn",
                    "no answer: what filled is read from the fills before going on".into(),
                );
                return Vec::new();
            }
            ExecResult::Rejected { message, .. } => {
                let text = if closing {
                    format!("the close was refused: {message} - the position is as it was")
                } else {
                    format!(
                        "closed {} but the opposite order was refused: {message} - flat now",
                        px::wire(self.close.filled())
                    )
                };
                self.finish(ReverseState::Failed, text, now_ms);
                return Vec::new();
            }
            ExecResult::Resting { .. } | ExecResult::Batch(_) => leg.answer = Some(leg.fills),
        }
        if closing {
            self.open_step(now_ms)
        } else {
            self.opened_done(now_ms);
            Vec::new()
        }
    }

    /// CANCEL ALL / FLATTEN ALL: the opposite order is not sent any more. One already on its way
    /// cannot be called back (an IOC is over at once); what it opens is the next sweep's.
    pub fn abort(&mut self, why: &str, now_ms: u64) {
        if self.state == ReverseState::Closing {
            let text = format!("{why}: the opposite order is not sent");
            self.finish(ReverseState::Failed, text, now_ms);
        }
    }

    pub fn on_fill(&mut self, fill: &Fill, _now_ms: u64) -> Vec<ExecCmd> {
        let Some(cloid) = fill.cloid else {
            return Vec::new();
        };
        if !self.owns(&cloid) || (fill.tid != 0 && !self.seen_tids.insert(fill.tid)) {
            return Vec::new();
        }
        if cloid == self.close.cloid {
            self.close.fills += fill.sz;
            self.close.fills_ntl += fill.sz * fill.px;
        } else if let Some(leg) = self.open.as_mut() {
            leg.fills += fill.sz;
            leg.fills_ntl += fill.sz * fill.px;
        }
        Vec::new()
    }

    /// The order whose answer was lost: the exchange is asked what became of it.
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        let leg = match self.state {
            ReverseState::Closing => Some(&self.close),
            ReverseState::Opening => self.open.as_ref(),
            _ => None,
        };
        leg.filter(|leg| leg.lost_ms.is_some() && leg.answer.is_none())
            .map(|leg| leg.cloid)
            .into_iter()
            .collect()
    }

    /// The opening order whose answer was lost: its id, when, and the side it opens.
    pub fn open_unknown(&self) -> Option<(Cloid, u64, bool)> {
        let leg = self.open.as_ref()?;
        let unknown = self.state == ReverseState::Opening && leg.answer.is_none();
        Some((leg.cloid, leg.lost_ms.filter(|_| unknown)?, !self.was_long))
    }

    /// The exchange's word on that order: it is over with `filled`.
    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        if !self.unknown_orders().contains(cloid) {
            return Vec::new();
        }
        if self.state == ReverseState::Closing {
            self.close.answer = Some(filled);
            return self.open_step(now_ms);
        }
        if let Some(leg) = self.open.as_mut() {
            leg.answer = Some(filled);
        }
        self.opened_done(now_ms);
        Vec::new()
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        // no fill was seen: nothing is known yet, and nothing is made up
        let silent = match self.state {
            ReverseState::Closing => Some(&self.close),
            ReverseState::Opening => self.open.as_ref(),
            _ => None,
        }
        .filter(|leg| leg.fills.is_zero())
        .and_then(|leg| leg.lost_ms);
        if let Some(lost) = silent {
            let (most, text) = if self.state == ReverseState::Closing {
                (CLOSE_WORD_MS, "no answer to the close and no word of it from Hyperliquid: the opposite order is not sent. Look at the position on Hyperliquid".to_string())
            } else {
                let side = if self.was_long { "short" } else { "long" };
                (OPEN_WORD_MS, format!("closed {}, and no answer to the order that opens the {side}: it may have filled, and no stop was set for it. Look at the position on Hyperliquid", px::wire(self.close.filled())))
            };
            if now_ms >= lost + most {
                self.finish(ReverseState::Failed, text, now_ms);
            }
            return Vec::new();
        }
        match self.state {
            ReverseState::Closing
                if self
                    .close
                    .lost_ms
                    .is_some_and(|at| now_ms >= at + SETTLE_MS) =>
            {
                self.close.answer = Some(self.close.fills);
                self.open_step(now_ms)
            }
            ReverseState::Opening
                if self
                    .open
                    .as_ref()
                    .and_then(|l| l.lost_ms)
                    .is_some_and(|at| now_ms >= at + SETTLE_MS) =>
            {
                if let Some(leg) = self.open.as_mut() {
                    leg.answer = Some(leg.fills);
                }
                self.opened_done(now_ms);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    pub fn snapshot(&self) -> ReverseSnapshot {
        ReverseSnapshot {
            id: self.id,
            coin: self.spec.coin.clone(),
            was_long: self.was_long,
            position_sz: px::wire(self.position),
            closed_sz: px::wire(self.close.filled()),
            opened_sz: px::wire(self.open.as_ref().map_or(Decimal::ZERO, Leg::filled)),
            state: self.state,
            reason: self.reason.clone(),
            started_ms: self.started_ms,
            events: self.events.iter().cloned().collect(),
        }
    }
}

#[cfg(test)]
#[path = "reverse_tests.rs"]
mod tests;
