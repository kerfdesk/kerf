// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Position protector: decides when and where the exchange stop-loss of one open position moves.
//! Auto-BE moves it to breakeven once the position is far enough in profit (a percent or bps of
//! the entry), or as soon as the first take-profit of its ladder filled, or whichever comes first;
//! breakeven is the entry beyond the round-trip fees at the account's rates, plus an optional
//! offset. Step trailing follows the best mark at a fixed distance, in steps. A stop that would
//! sit on the wrong side of the mark (the market gapped back through breakeven) is never
//! proposed: the protector waits for the mark to clear it. It places nothing itself: [`PositionProtector::on_mark`]
//! returns a [`StopMove`], the host applies it (new trigger first, then the old one canceled) and
//! answers with [`PositionProtector::on_move_result`].
//!
//! A proposed stop only ever tightens: it is beyond the stop armed on the exchange, beyond every
//! stop set here before, and at least one tick short of the mark.

use crate::{EngineEvent, Timing};
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// Shortest pause between two proposals: every move is a place and a cancel on the exchange.
pub const MIN_COOLDOWN_MS: u64 = 3_000;
pub const DEFAULT_MIN_STEP_BPS: f64 = 20.0;
/// A proposal the host has not answered for this long counts as failed.
pub const ANSWER_TIMEOUT_MS: u64 = 30_000;
/// Longest wait after refused moves.
pub const MAX_BACKOFF_MS: u64 = 60_000;
const MAX_EVENTS: usize = 50;
/// Prices outside this range are bad data, and far enough out they would overflow the decimals.
const PX_RANGE: std::ops::RangeInclusive<f64> = 1e-9..=1e12;

fn default_min_step() -> f64 {
    DEFAULT_MIN_STEP_BPS
}

fn default_cooldown() -> u64 {
    MIN_COOLDOWN_MS
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ProtectMode {
    AutoBe {
        /// profit, in percent of the entry, at which the stop goes to breakeven (0: set by
        /// `trigger_bps`, or only after the first take-profit)
        #[serde(default)]
        trigger_pct: f64,
        /// or that profit in bps of the entry
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trigger_bps: Option<f64>,
        /// how far beyond the fee breakeven (the entry and the round-trip fees) the stop goes,
        /// in bps; `None` = exactly the fee breakeven
        #[serde(default)]
        offset_bps: Option<f64>,
        /// as soon as the first take-profit of the position's ladder fills (with a profit
        /// trigger too: whichever comes first)
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        after_tp1: bool,
    },
    Trail {
        /// Profit, in percent of the entry, at which trailing starts. 0 with no `activate_px`:
        /// it trails at once.
        #[serde(default)]
        activate_pct: f64,
        /// Distance of the stop from the best mark, in percent. 0: `trail_bps` or `trail_usd`
        /// sets the distance.
        #[serde(default)]
        trail_pct: f64,
        /// smallest improvement worth a move, in bps of the stop price
        #[serde(default = "default_min_step")]
        min_step_bps: f64,
        /// or the distance in bps of the best mark
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trail_bps: Option<f64>,
        /// or the distance in price units (USD)
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trail_usd: Option<f64>,
        /// or the mark price at which trailing starts
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activate_px: Option<f64>,
    },
}

/// How far behind the best mark a trailing stop follows.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TrailDistance {
    /// percent of the best mark
    Pct(f64),
    /// price units
    Usd(f64),
}

impl ProtectMode {
    /// Auto-BE's profit trigger in percent of the entry (`trigger_pct`, or `trigger_bps` / 100);
    /// `None` for one that fires only after the first take-profit, and for a trail.
    pub fn breakeven_trigger_pct(&self) -> Option<f64> {
        match *self {
            ProtectMode::AutoBe {
                trigger_pct,
                trigger_bps,
                ..
            } => {
                if trigger_pct != 0.0 {
                    Some(trigger_pct)
                } else {
                    trigger_bps.map(|bps| bps / 100.0)
                }
            }
            ProtectMode::Trail { .. } => None,
        }
    }

    /// Auto-BE that fires once the first take-profit of the position filled.
    pub fn after_tp1(&self) -> bool {
        matches!(
            *self,
            ProtectMode::AutoBe {
                after_tp1: true,
                ..
            }
        )
    }

    /// The one distance a trail is set with (`None`: none or several are set, or this is no
    /// trail). Bps are hundredths of a percent.
    pub fn trail_distance(&self) -> Option<TrailDistance> {
        let ProtectMode::Trail {
            trail_pct,
            trail_bps,
            trail_usd,
            ..
        } = *self
        else {
            return None;
        };
        match (trail_pct != 0.0, trail_bps, trail_usd) {
            (true, None, None) => Some(TrailDistance::Pct(trail_pct)),
            (false, Some(bps), None) => Some(TrailDistance::Pct(bps / 100.0)),
            (false, None, Some(usd)) => Some(TrailDistance::Usd(usd)),
            _ => None,
        }
    }
}

/// What a protector must remember across a restart of the desk: everything else it has is its
/// config, or is read again from the account and the exchange.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct ProtectMemory {
    /// the mark reached the trigger: the trail is active
    #[serde(default)]
    pub triggered: bool,
    /// best mark since activation (the high-water mark of a long, the low of a short)
    #[serde(default)]
    pub peak_px: Option<f64>,
    /// last stop set here and confirmed by the exchange
    #[serde(default)]
    pub stop_px: Option<f64>,
    /// Auto-BE after TP1: the first take-profit of the position has filled
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tp1_filled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ProtectConfig {
    #[serde(flatten)]
    pub mode: ProtectMode,
    /// shortest pause between two proposals (at least [`MIN_COOLDOWN_MS`])
    #[serde(default = "default_cooldown")]
    pub cooldown_ms: u64,
}

impl ProtectConfig {
    /// Refuses values outside the supported ranges (NaN included). A short cooldown is not an
    /// error: see [`ProtectConfig::normalized`].
    pub fn validate(&self) -> Result<(), String> {
        let within = |v: f64, lo: f64, hi: f64| v >= lo && v <= hi;
        match self.mode {
            ProtectMode::AutoBe {
                trigger_pct,
                trigger_bps,
                offset_bps,
                after_tp1,
            } => {
                match (trigger_pct != 0.0, trigger_bps) {
                    (true, Some(_)) => {
                        return Err(
                            "set the breakeven trigger in percent or in bps, not both".into()
                        )
                    }
                    (true, None) if !within(trigger_pct, 0.01, 100.0) => {
                        return Err("the breakeven trigger must be between 0.01 and 100%".into())
                    }
                    (false, Some(bps)) if !within(bps, 1.0, 10_000.0) => {
                        return Err("the breakeven trigger must be between 1 and 10000 bps".into())
                    }
                    (false, None) if !after_tp1 => {
                        return Err(
                            "set the breakeven trigger (a profit in percent or bps), or after TP1"
                                .into(),
                        )
                    }
                    _ => {}
                }
                if offset_bps.is_some_and(|bps| !within(bps, 0.0, 500.0)) {
                    return Err("the breakeven offset must be between 0 and 500 bps".into());
                }
            }
            ProtectMode::Trail {
                activate_pct,
                trail_pct,
                min_step_bps,
                trail_bps,
                trail_usd,
                activate_px,
            } => {
                match (activate_pct != 0.0, activate_px) {
                    (true, Some(_)) => {
                        return Err(
                            "set the trailing activation as a profit (%) or as a price, not both"
                                .into(),
                        )
                    }
                    (true, None) if !within(activate_pct, 0.01, 100.0) => {
                        return Err("the trailing activation must be between 0.01 and 100%".into())
                    }
                    (false, Some(px)) if !usable(px) => {
                        return Err("the trailing activation price must be above zero".into())
                    }
                    _ => {}
                }
                let set = usize::from(trail_pct != 0.0)
                    + usize::from(trail_bps.is_some())
                    + usize::from(trail_usd.is_some());
                if set != 1 {
                    return Err("set one trailing distance: in percent, in bps or in USD".into());
                }
                if trail_pct != 0.0 && !within(trail_pct, 0.05, 50.0) {
                    return Err("the trailing distance must be between 0.05 and 50%".into());
                }
                if trail_bps.is_some_and(|bps| !within(bps, 5.0, 5_000.0)) {
                    return Err("the trailing distance must be between 5 and 5000 bps".into());
                }
                if trail_usd.is_some_and(|usd| !(usd > 0.0 && usable(usd))) {
                    return Err("the trailing distance in USD must be above zero".into());
                }
                if !within(min_step_bps, 5.0, 500.0) {
                    return Err("the trailing step must be between 5 and 500 bps".into());
                }
            }
        }
        Ok(())
    }

    /// The same config with the cooldown raised to [`MIN_COOLDOWN_MS`].
    pub fn normalized(&self) -> Self {
        ProtectConfig {
            cooldown_ms: self.cooldown_ms.max(MIN_COOLDOWN_MS),
            ..*self
        }
    }
}

/// Fees as fractions of notional, for the breakeven price.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct ProtectFees {
    /// paid on the way in
    pub entry: f64,
    /// taker fee of the stop's market order, builder fee included
    pub exit: f64,
}

/// Where the host should move the exchange stop-loss.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StopMove {
    /// on the tick grid
    pub stop_px: f64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProtectSnapshot {
    pub coin: String,
    pub is_long: bool,
    /// "auto_be" | "trail"
    pub mode: &'static str,
    /// "armed" (waiting for the trigger), "moving" (proposal in flight), "trailing" (trail
    /// active), "done" (Auto-BE stop set), "closed" (position gone), "canceled", "paused"
    pub state: &'static str,
    /// for the positions table: "BE ARMED", "BE DONE", "TRAIL ARMED", "TRAILING"
    pub badge: &'static str,
    pub entry_px: f64,
    /// mark level that fires Auto-BE / activates the trail (`None`: Auto-BE only after TP1, or a
    /// trail that follows from the start)
    pub trigger_px: Option<f64>,
    /// what fires it: "profit", "tp1", "profit_or_tp1" (Auto-BE), "activation", "at_once"
    /// (trail)
    pub trigger: &'static str,
    /// the breakeven stop as it stands (Auto-BE)
    pub breakeven_px: Option<f64>,
    /// last stop set here and confirmed by the host
    pub stop_px: Option<f64>,
    pub peak_px: Option<f64>,
    /// the last mark seen: the exchange's mark price, which its triggers fire on. It can be a
    /// few bps away from the middle of the book.
    pub mark_px: Option<f64>,
    /// confirmed moves
    pub moves: u32,
    /// refused, failed or unanswered moves
    pub refused: u32,
    pub last_move_ms: Option<u64>,
    /// last event or the reason nothing moves
    pub message: String,
    pub config: ProtectConfig,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    /// newest first
    pub events: Vec<EngineEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// the Auto-BE stop is set
    Done,
    Closed,
    Canceled,
}

#[derive(Debug, Clone, Copy)]
struct Proposal {
    stop: Decimal,
    sent_ms: u64,
}

pub struct PositionProtector {
    coin: String,
    cfg: ProtectConfig,
    is_long: bool,
    entry_px: f64,
    grid: px::Grid,
    fees: ProtectFees,
    trigger_px: Option<f64>,
    /// the mark reached `trigger_px` (or TP1 filled): Auto-BE fired / the trail is active
    triggered: bool,
    /// the first take-profit filled (Auto-BE after TP1): it stays fired across an entry change
    tp1_filled: bool,
    /// best mark since activation (trail only)
    peak: Option<f64>,
    last_mark: Option<f64>,
    /// last stop set here and confirmed
    stop_px: Option<Decimal>,
    /// last proposal, confirmed or not
    proposed: Option<Decimal>,
    in_flight: Option<Proposal>,
    /// nothing is proposed before this time (cooldown, or the back-off after a refusal)
    next_at: u64,
    /// length of the wait that set `next_at`, so a clock stepping back cannot stretch it
    wait_ms: u64,
    /// refused moves in a row
    fails: u32,
    moves: u32,
    refused: u32,
    last_move_ms: Option<u64>,
    paused: bool,
    end: Option<End>,
    message: String,
    started_ms: u64,
    finished_ms: Option<u64>,
    events: VecDeque<EngineEvent>,
}

fn usable(px: f64) -> bool {
    PX_RANGE.contains(&px)
}

fn dec(px: f64) -> Decimal {
    px::from_f64(px).round_dp(9)
}

fn shown(px: f64) -> String {
    format!("{}", (px * 1e6).round() / 1e6)
}

impl PositionProtector {
    /// `grid` is the market's price grid (a bare szDecimals is a perp's). A spot grid is refused:
    /// there is no exchange stop on spot to move.
    pub fn new(
        coin: impl Into<String>,
        cfg: ProtectConfig,
        is_long: bool,
        entry_px: f64,
        grid: impl Into<px::Grid>,
        fees: ProtectFees,
        now_ms: u64,
    ) -> Result<Self, String> {
        let grid = grid.into();
        if grid.is_spot() {
            return Err(
                "Auto-BE and trailing move an exchange stop, and a spot market has none".into(),
            );
        }
        cfg.validate()?;
        let cfg = cfg.normalized();
        if !usable(entry_px) {
            return Err("no entry price for this position yet".into());
        }
        if !(fees.entry.is_finite() && fees.exit.is_finite()) {
            return Err("no fee rates for this market yet".into());
        }
        // A short's trigger is below the entry: 100 % would be a price of zero, never reached.
        let pct = match cfg.mode {
            ProtectMode::AutoBe { .. } => cfg.mode.breakeven_trigger_pct(),
            ProtectMode::Trail { activate_pct, .. } => Some(activate_pct),
        };
        if !is_long && pct.is_some_and(|pct| pct >= 100.0) {
            return Err("a short's trigger must be below 100%".into());
        }
        // A distance in USD is judged against the entry: the same 0.05-50 % a percent distance has.
        if let Some(TrailDistance::Usd(usd)) = cfg.mode.trail_distance() {
            let pct = usd / entry_px * 100.0;
            if !(0.05..=50.0).contains(&pct) {
                return Err(format!(
                    "a trailing distance of ${} is {}% of the entry {}: it must be between 0.05 and 50%",
                    shown(usd),
                    (pct * 1e4).round() / 1e4,
                    shown(entry_px)
                ));
            }
        }
        let mut protector = PositionProtector {
            coin: coin.into(),
            cfg,
            is_long,
            entry_px,
            grid,
            // same bounds as `bracket::breakeven_stop`
            fees: ProtectFees {
                entry: fees.entry.clamp(0.0, 0.05),
                exit: fees.exit.clamp(0.0, 0.05),
            },
            trigger_px: None,
            triggered: false,
            tp1_filled: false,
            peak: None,
            last_mark: None,
            stop_px: None,
            proposed: None,
            in_flight: None,
            next_at: 0,
            wait_ms: 0,
            fails: 0,
            moves: 0,
            refused: 0,
            last_move_ms: None,
            paused: false,
            end: None,
            message: String::new(),
            started_ms: now_ms,
            finished_ms: None,
            events: VecDeque::new(),
        };
        protector.trigger_px = protector.trigger_for(entry_px);
        // no activation level: the trail follows from the first mark it sees
        protector.triggered = protector.trails_at_once();
        let side = if is_long { "long" } else { "short" };
        let level = protector.trigger_px.map(shown).unwrap_or_default();
        let text = match (cfg.mode, protector.trigger_px.is_some()) {
            (ProtectMode::AutoBe { after_tp1: true, .. }, true) => format!(
                "breakeven stop for the {side} {} once the mark reaches {level} or its first take-profit fills",
                protector.coin
            ),
            (ProtectMode::AutoBe { after_tp1: true, .. }, false) => format!(
                "breakeven stop for the {side} {} as soon as its first take-profit fills",
                protector.coin
            ),
            (ProtectMode::AutoBe { .. }, _) => format!(
                "breakeven stop for the {side} {} once the mark reaches {level}",
                protector.coin
            ),
            (ProtectMode::Trail { .. }, _) if protector.triggered => format!(
                "trailing stop for the {side} {}, {} behind the peak, from now",
                protector.coin,
                protector.distance_text()
            ),
            (ProtectMode::Trail { .. }, _) => format!(
                "trailing stop for the {side} {}, {} behind the peak once the mark reaches {level}",
                protector.coin,
                protector.distance_text()
            ),
        };
        protector.note(now_ms, "start", text);
        Ok(protector)
    }

    pub fn coin(&self) -> &str {
        &self.coin
    }

    pub fn is_long(&self) -> bool {
        self.is_long
    }

    pub fn config(&self) -> &ProtectConfig {
        &self.cfg
    }

    /// Closed (position gone), canceled, or the Auto-BE stop is set.
    pub fn is_finished(&self) -> bool {
        self.end.is_some()
    }

    /// May still propose moves (a paused protector is watching: it resumes).
    pub fn is_watching(&self) -> bool {
        self.end.is_none()
    }

    /// The account's position on this market (`signed_sz`: negative = short) and its entry. Flat
    /// or flipped ends the protector. A changed entry (the position was added to) moves the
    /// trigger and breakeven levels; a stop already set stays the floor.
    pub fn on_position(&mut self, signed_sz: Decimal, entry_px: f64, now_ms: u64) {
        self.settle_clock(now_ms);
        if self.end.is_some() {
            return;
        }
        let same_side = if self.is_long {
            signed_sz > Decimal::ZERO
        } else {
            signed_sz < Decimal::ZERO
        };
        if !same_side {
            // Also the normal end after the exchange stop fired during an outage: not an error.
            self.finish(End::Closed, "closed", "position closed".into(), now_ms);
            return;
        }
        if !usable(entry_px) || (entry_px - self.entry_px).abs() <= 1e-9 * self.entry_px {
            return;
        }
        let text = format!(
            "entry moved from {} to {}",
            shown(self.entry_px),
            shown(entry_px)
        );
        self.entry_px = entry_px;
        self.trigger_px = self.trigger_for(entry_px);
        // Breakeven is a different price now, so the profit it waits for is measured again (a
        // first take-profit that filled stays filled). A trail that is active stays active: its
        // stop follows the peak, not the entry.
        if matches!(self.cfg.mode, ProtectMode::AutoBe { .. }) {
            self.triggered = self.tp1_filled;
        }
        self.note(now_ms, "sync", text);
    }

    /// The first take-profit of the position's ladder filled. Auto-BE set to follow it fires: the
    /// next mark that leaves room for the breakeven stop moves it (the host may call
    /// [`Self::on_mark`] at once with the last mark). Anything else ignores it.
    pub fn on_take_profit(&mut self, now_ms: u64) {
        self.settle_clock(now_ms);
        if self.end.is_some() || !self.cfg.mode.after_tp1() || self.tp1_filled {
            return;
        }
        self.tp1_filled = true;
        if !self.triggered {
            self.triggered = true;
            self.note(
                now_ms,
                "start",
                "breakeven triggered: the first take-profit filled".into(),
            );
        }
    }

    /// The last mark price seen (for a host that answers [`Self::on_take_profit`] at once).
    pub fn last_mark(&self) -> Option<f64> {
        self.last_mark
    }

    /// A fresh mark price. `current_stop` is the stop-loss trigger armed on the exchange right
    /// now (`None` = none). Returns the move to make, if any; the host answers it with
    /// [`PositionProtector::on_move_result`].
    pub fn on_mark(
        &mut self,
        mark: f64,
        current_stop: Option<f64>,
        now_ms: u64,
    ) -> Option<StopMove> {
        self.settle_clock(now_ms);
        if self.end.is_some() || self.paused || !usable(mark) {
            return None;
        }
        self.last_mark = Some(mark);
        self.track(mark, now_ms);
        if !self.triggered || self.in_flight.is_some() {
            return None;
        }
        // An unreadable stop price is not "no stop": the floor is unknown, so nothing moves.
        let armed = match current_stop {
            None => None,
            Some(px) if usable(px) => Some(dec(px)),
            Some(_) => return None,
        };
        let floor = match (self.stop_px, armed) {
            (Some(own), Some(armed)) => Some(self.tighter(own, armed)),
            (own, armed) => own.or(armed),
        };
        match self.cfg.mode {
            ProtectMode::AutoBe { offset_bps, .. } => {
                self.breakeven_move(dec(mark), floor, offset_bps, now_ms)
            }
            ProtectMode::Trail { min_step_bps, .. } => {
                self.trail_move(dec(mark), floor, min_step_bps, now_ms)
            }
        }
    }

    /// What must survive a restart (see [`ProtectMemory`]).
    pub fn memory(&self) -> ProtectMemory {
        ProtectMemory {
            triggered: self.triggered,
            peak_px: self.peak,
            stop_px: self.stop_px.map(to_f64),
            tp1_filled: self.tp1_filled,
        }
    }

    /// Puts back what an earlier session of the desk remembered about this position's
    /// protection. The stop it set then stays the floor, next to the stop that rests on the
    /// exchange now (`current_stop` of [`PositionProtector::on_mark`]): nothing restored can
    /// loosen either.
    pub fn restore(&mut self, memory: ProtectMemory, now_ms: u64) {
        if self.end.is_some() {
            return;
        }
        self.triggered |= memory.triggered;
        if self.cfg.mode.after_tp1() && memory.tp1_filled {
            self.tp1_filled = true;
            self.triggered = true;
        }
        if matches!(self.cfg.mode, ProtectMode::Trail { .. }) && self.triggered {
            self.peak = memory.peak_px.filter(|px| usable(*px));
        }
        if let Some(stop) = memory.stop_px.filter(|px| usable(*px)).map(dec) {
            self.stop_px = Some(stop);
            self.proposed = Some(stop);
        }
        let peak = self
            .peak
            .map_or(String::new(), |peak| format!(", peak {}", shown(peak)));
        let stop = self
            .stop_px
            .map_or(String::new(), |stop| format!(", stop {}", px::wire(stop)));
        self.note(
            now_ms,
            "sync",
            format!("restored after a restart{peak}{stop}"),
        );
    }

    /// The host applied (`Ok`) or could not apply (the error text) the last proposal. An answer
    /// that comes after the proposal timed out is ignored: if the move did go through, the host
    /// reports it as `current_stop` and the floor follows.
    pub fn on_move_result(&mut self, result: Result<(), String>, now_ms: u64) {
        let Some(proposal) = self.in_flight.take() else {
            return;
        };
        match result {
            Ok(()) => {
                self.stop_px = Some(
                    self.stop_px
                        .map_or(proposal.stop, |own| self.tighter(own, proposal.stop)),
                );
                self.moves += 1;
                self.fails = 0;
                self.last_move_ms = Some(now_ms);
                self.note(
                    now_ms,
                    "place",
                    format!("stop moved to {}", px::wire(proposal.stop)),
                );
                // After the entry changed mid-flight the stop just set may be short of the new
                // breakeven: then it is only the floor and the protector keeps watching.
                if let (None, ProtectMode::AutoBe { offset_bps, .. }) = (self.end, self.cfg.mode) {
                    if self.at_or_beyond(proposal.stop, self.breakeven(offset_bps)) {
                        self.finish(
                            End::Done,
                            "done",
                            format!("breakeven stop set at {}", px::wire(proposal.stop)),
                            now_ms,
                        );
                    }
                }
            }
            Err(why) => self.move_failed(proposal.stop, &why, now_ms),
        }
    }

    /// [`Self::on_move_result`] from a host that knows which price its answer is for. An answer
    /// for another price than the one in flight (the answer to a move that timed out, arriving
    /// after the next one went out) is ignored: it would confirm a stop that was never set.
    pub fn on_move_result_for(&mut self, stop_px: f64, result: Result<(), String>, now_ms: u64) {
        if self
            .in_flight
            .as_ref()
            .is_some_and(|p| (to_f64(p.stop) - stop_px).abs() <= 1e-9 * stop_px.abs().max(1.0))
        {
            self.on_move_result(result, now_ms);
        }
    }

    /// The host dropped the move in flight because the user moved the stop by hand meanwhile: no
    /// answer will come for it, and it is no refusal (no back-off).
    pub fn forget_move(&mut self, now_ms: u64) {
        if let Some(proposal) = self.in_flight.take() {
            self.note(
                now_ms,
                "sync",
                format!(
                    "move to {} replaced by a stop moved by hand",
                    px::wire(proposal.stop)
                ),
            );
        }
    }

    /// Market data is stale or the connection is down: nothing is proposed while paused and the
    /// peak does not follow stale marks. Resuming keeps all state.
    pub fn set_paused(&mut self, paused: bool, now_ms: u64) {
        self.settle_clock(now_ms);
        if self.end.is_some() || self.paused == paused {
            return;
        }
        self.paused = paused;
        self.note(
            now_ms,
            "sync",
            if paused {
                "paused: no fresh market data".into()
            } else {
                "resumed".into()
            },
        );
    }

    /// The user removed the protector.
    pub fn cancel(&mut self, now_ms: u64) {
        if self.end.is_none() {
            self.finish(
                End::Canceled,
                "cancel",
                "removed by the user".into(),
                now_ms,
            );
        }
    }

    pub fn snapshot(&self) -> ProtectSnapshot {
        let trail = matches!(self.cfg.mode, ProtectMode::Trail { .. });
        let state = match self.end {
            Some(End::Done) => "done",
            Some(End::Closed) => "closed",
            Some(End::Canceled) => "canceled",
            None if self.paused => "paused",
            None if self.in_flight.is_some() => "moving",
            None if trail && self.triggered => "trailing",
            None => "armed",
        };
        let badge = match (trail, self.triggered, self.end) {
            (true, true, _) => "TRAILING",
            (true, false, _) => "TRAIL ARMED",
            (false, _, Some(End::Done)) => "BE DONE",
            (false, _, _) => "BE ARMED",
        };
        let trigger = match (self.cfg.mode, self.trigger_px.is_some()) {
            (
                ProtectMode::AutoBe {
                    after_tp1: true, ..
                },
                true,
            ) => "profit_or_tp1",
            (
                ProtectMode::AutoBe {
                    after_tp1: true, ..
                },
                false,
            ) => "tp1",
            (ProtectMode::AutoBe { .. }, _) => "profit",
            (ProtectMode::Trail { .. }, true) => "activation",
            (ProtectMode::Trail { .. }, false) => "at_once",
        };
        let breakeven_px = match self.cfg.mode {
            ProtectMode::AutoBe { offset_bps, .. } => Some(to_f64(self.breakeven(offset_bps))),
            ProtectMode::Trail { .. } => None,
        };
        ProtectSnapshot {
            coin: self.coin.clone(),
            is_long: self.is_long,
            mode: if trail { "trail" } else { "auto_be" },
            state,
            badge,
            entry_px: self.entry_px,
            trigger_px: self.trigger_px,
            trigger,
            breakeven_px,
            stop_px: self.stop_px.map(to_f64),
            peak_px: self.peak,
            mark_px: self.last_mark,
            moves: self.moves,
            refused: self.refused,
            last_move_ms: self.last_move_ms,
            message: self.message.clone(),
            config: self.cfg,
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().cloned().collect(),
        }
    }

    fn note(&mut self, t_ms: u64, kind: &'static str, text: String) {
        // A finished protector keeps saying why it ended; a late answer is only logged.
        if self.end.is_none() {
            self.message.clone_from(&text);
        }
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_back();
        }
        self.events.push_front(EngineEvent {
            t_ms,
            kind,
            text,
            timing: Timing::default(),
        });
    }

    fn finish(&mut self, end: End, kind: &'static str, text: String, now_ms: u64) {
        self.note(now_ms, kind, text);
        self.end = Some(end);
        self.finished_ms = Some(now_ms);
    }

    /// A trail with neither an activation profit nor an activation price.
    fn trails_at_once(&self) -> bool {
        matches!(
            self.cfg.mode,
            ProtectMode::Trail {
                activate_pct,
                activate_px: None,
                ..
            } if activate_pct == 0.0
        )
    }

    fn distance_text(&self) -> String {
        match self.cfg.mode {
            ProtectMode::Trail {
                trail_bps: Some(bps),
                ..
            } => format!("{bps} bps"),
            ProtectMode::Trail {
                trail_usd: Some(usd),
                ..
            } => format!("${}", shown(usd)),
            ProtectMode::Trail { trail_pct, .. } => format!("{trail_pct}%"),
            ProtectMode::AutoBe { .. } => String::new(),
        }
    }

    /// The mark level that fires Auto-BE / activates the trail; `None` for Auto-BE only after TP1
    /// and for a trail that follows from the start.
    fn trigger_for(&self, entry: f64) -> Option<f64> {
        let pct = match self.cfg.mode {
            ProtectMode::Trail {
                activate_px: Some(px),
                ..
            } => return Some(px),
            ProtectMode::Trail {
                activate_pct: 0.0, ..
            } => return None,
            ProtectMode::Trail { activate_pct, .. } => activate_pct,
            ProtectMode::AutoBe { .. } => self.cfg.mode.breakeven_trigger_pct()?,
        };
        Some(if self.is_long {
            entry * (1.0 + pct / 100.0)
        } else {
            entry * (1.0 - pct / 100.0)
        })
    }

    fn round(&self, raw: f64, mode: Round) -> Decimal {
        px::round_px(dec(raw), self.grid, mode)
    }

    /// The breakeven stop: the entry beyond the round-trip fees at the account's rates (as in
    /// `bracket::breakeven_stop`), then `offset_bps` further. Rounded toward profit.
    fn breakeven(&self, offset_bps: Option<f64>) -> Decimal {
        let (entry, fee_in, fee_out) = (self.entry_px, self.fees.entry, self.fees.exit);
        let offset = offset_bps.unwrap_or(0.0) / 1e4;
        let raw = if self.is_long {
            entry * (1.0 + fee_in) / (1.0 - fee_out) * (1.0 + offset)
        } else {
            entry * (1.0 - fee_in) / (1.0 + fee_out) * (1.0 - offset)
        };
        self.round(raw, if self.is_long { Round::Up } else { Round::Down })
    }

    fn tighter(&self, a: Decimal, b: Decimal) -> Decimal {
        if self.is_long {
            a.max(b)
        } else {
            a.min(b)
        }
    }

    /// `stop` protects at least as much as `other`.
    fn at_or_beyond(&self, stop: Decimal, other: Decimal) -> bool {
        if self.is_long {
            stop >= other
        } else {
            stop <= other
        }
    }

    /// `stop` improves on `floor` by at least `bps` of `floor`.
    fn steps_beyond(&self, stop: Decimal, floor: Decimal, bps: f64) -> bool {
        let gain = if self.is_long {
            stop - floor
        } else {
            floor - stop
        };
        gain > Decimal::ZERO
            && gain * Decimal::from(10_000) >= floor * px::from_f64(bps).round_dp(4)
    }

    /// A stop less than a tick from the mark, or past it, would fire at once.
    fn clear_of_mark(&self, stop: Decimal, mark: Decimal) -> bool {
        let tick = px::tick_at(stop, self.grid);
        usable(to_f64(stop))
            && if self.is_long {
                stop + tick <= mark
            } else {
                stop - tick >= mark
            }
    }

    /// Latches the trigger and, for a trail, follows the peak.
    fn track(&mut self, mark: f64, now_ms: u64) {
        let trail = matches!(self.cfg.mode, ProtectMode::Trail { .. });
        if !self.triggered {
            // Auto-BE only after TP1 has no level: the take-profit fires it
            let Some(level) = self.trigger_px else {
                return;
            };
            let reached = if self.is_long {
                mark >= level
            } else {
                mark <= level
            };
            if !reached {
                return;
            }
            self.triggered = true;
            let what = if trail {
                "trailing started"
            } else {
                "breakeven triggered"
            };
            self.note(
                now_ms,
                "start",
                format!("{what}: mark {} reached {}", shown(mark), shown(level)),
            );
        }
        if trail {
            self.peak = Some(match self.peak {
                Some(peak) if self.is_long => peak.max(mark),
                Some(peak) => peak.min(mark),
                None => mark,
            });
        }
    }

    fn breakeven_move(
        &mut self,
        mark: Decimal,
        floor: Option<Decimal>,
        offset_bps: Option<f64>,
        now_ms: u64,
    ) -> Option<StopMove> {
        let stop = self.breakeven(offset_bps);
        if let Some(floor) = floor.filter(|floor| self.at_or_beyond(*floor, stop)) {
            let text = format!(
                "the stop at {} is already at or beyond breakeven ({}): nothing to move",
                px::wire(floor),
                px::wire(stop)
            );
            self.finish(End::Done, "done", text, now_ms);
            return None;
        }
        if now_ms < self.next_at {
            return None;
        }
        if !self.clear_of_mark(stop, mark) {
            self.message = format!(
                "waiting for the mark to clear breakeven at {}",
                px::wire(stop)
            );
            return None;
        }
        let basis = match offset_bps {
            Some(bps) if bps > 0.0 => format!(
                "the entry {}, the round-trip fees and {bps} bps",
                shown(self.entry_px)
            ),
            _ => format!("the entry {} and the round-trip fees", shown(self.entry_px)),
        };
        self.propose(
            stop,
            format!("breakeven: stop to {} ({basis})", px::wire(stop)),
            now_ms,
        )
    }

    fn trail_move(
        &mut self,
        mark: Decimal,
        floor: Option<Decimal>,
        min_step_bps: f64,
        now_ms: u64,
    ) -> Option<StopMove> {
        if now_ms < self.next_at {
            return None;
        }
        let peak = self.peak?;
        let (below, above) = match self.cfg.mode.trail_distance()? {
            TrailDistance::Pct(pct) => (peak * (1.0 - pct / 100.0), peak * (1.0 + pct / 100.0)),
            TrailDistance::Usd(usd) => (peak - usd, peak + usd),
        };
        // Rounded away from the peak: the distance is never smaller than asked.
        let stop = if self.is_long {
            self.round(below, Round::Down)
        } else {
            self.round(above, Round::Up)
        };
        if !self.clear_of_mark(stop, mark) {
            // said only when no stop is known to rest: a stop that does is simply kept
            if floor.is_none() {
                self.message = format!(
                    "waiting for the mark to clear the trailing stop at {}",
                    px::wire(stop)
                );
            }
            return None;
        }
        if floor.is_some_and(|floor| !self.steps_beyond(stop, floor, min_step_bps)) {
            return None;
        }
        // Holds by construction (the peak never retreats); a refused move may be proposed again
        // at the same price, which is why this floor is not strict.
        if self
            .proposed
            .is_some_and(|last| !self.at_or_beyond(stop, last))
        {
            return None;
        }
        self.propose(
            stop,
            format!(
                "trail: stop to {} ({} behind the peak {})",
                px::wire(stop),
                self.distance_text(),
                shown(peak)
            ),
            now_ms,
        )
    }

    fn propose(&mut self, stop: Decimal, reason: String, now_ms: u64) -> Option<StopMove> {
        self.in_flight = Some(Proposal {
            stop,
            sent_ms: now_ms,
        });
        self.proposed = Some(stop);
        self.wait_ms = self.cfg.cooldown_ms;
        self.next_at = now_ms.saturating_add(self.wait_ms);
        self.note(now_ms, "requote", reason.clone());
        Some(StopMove {
            stop_px: to_f64(stop),
            reason,
        })
    }

    fn move_failed(&mut self, stop: Decimal, why: &str, now_ms: u64) {
        self.refused += 1;
        self.fails = self.fails.saturating_add(1);
        // cooldown, 2x, 4x ... up to the cap, but never shorter than the cooldown itself
        let doubled = self
            .cfg
            .cooldown_ms
            .saturating_mul(1 << (self.fails - 1).min(16));
        self.wait_ms = doubled.min(MAX_BACKOFF_MS).max(self.cfg.cooldown_ms);
        self.next_at = now_ms.saturating_add(self.wait_ms);
        let why = if why.trim().is_empty() {
            "no reason given"
        } else {
            why
        };
        let retry = if self.end.is_none() {
            format!(" - next try in {} s", self.wait_ms / 1000)
        } else {
            String::new()
        };
        self.note(
            now_ms,
            "retry",
            format!("stop not moved to {} ({why}){retry}", px::wire(stop)),
        );
    }

    /// A wall clock that stepped back must not stretch a wait beyond its own length, and a lost
    /// answer must not hold the protector forever.
    fn settle_clock(&mut self, now_ms: u64) {
        self.next_at = self.next_at.min(now_ms.saturating_add(self.wait_ms));
        let Some(proposal) = &mut self.in_flight else {
            return;
        };
        proposal.sent_ms = proposal.sent_ms.min(now_ms);
        if now_ms - proposal.sent_ms >= ANSWER_TIMEOUT_MS {
            let stop = proposal.stop;
            self.in_flight = None;
            self.move_failed(stop, "no answer from the exchange", now_ms);
        }
    }
}

#[cfg(test)]
#[path = "position_protector_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "position_protector_trail_tests.rs"]
mod trail_tests;
