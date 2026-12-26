// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized test of an exchange stop with a take-profit ladder and a trailing stop on top of it.
//!
//! One position, one [`Bracket`], one [`PositionProtector`], a host that applies the protector's
//! moves the way the desk does, and a small exchange: triggers rest, fire when the mark crosses
//! them (in full or in part), and go away with the position. Between the two a network that
//! delays, reorders and loses answers. The episode mixes price walks and gaps, the position
//! growing or being cut by hand, the user dragging the stop or a rung, removing a rung or
//! setting a new ladder, stale data, reconnects with a re-sync, and restarts of the desk (the
//! legs are adopted from the exchange, the trail is put back from what it remembered).
//!
//! Checked all the way:
//! * a take-profit is only sent while the take-profits that rest or are on their way, plus the
//!   new one, fit the position; a stop is never sent larger than the position;
//! * with a position open, a stop rests, is on its way, is due for a retry, or the stop says it
//!   was rejected (the desk raises that);
//! * the stop the trail works with never loosens: every proposal is at or beyond the stop armed
//!   and beyond every stop the trail had confirmed, also after a restart;
//! * on a still market with a healthy network everything settles: one stop of the position's
//!   size (or the old one, when the exchange refused the resized stop), rungs that match the
//!   ladder (or the old single take-profit, when the exchange refused its resized replacement:
//!   a rung of a ladder is replaced cancel first, so a refusal leaves none above the position),
//!   nothing left once the position is closed, and then no command at all;
//! * a fill is counted once: in half of the episodes account snapshots also arrive while fills
//!   are under way, and late, some fills arrive twice, and still the stop never protects less
//!   than the exchange holds (unless size was added by hand since the last snapshot, which the
//!   desk cannot know yet, or the stop was adopted after a restart).
//!
//! `FUZZ_SCALE` multiplies the 300 episodes; `FUZZ_FIRST_EPISODE=<n>` starts at the n-th episode (the
//! seeds are a bijection of the episode number, so another start is a set of seeds not seen before);
//! `FUZZ_REPLAY=<hex seed>` runs one with a trace.

use crate::bracket::{AdoptedLeg, Bracket, BracketConfig};
use crate::fuzz_tests::{scale, trace_seed, Rng};
use crate::position_protector::{
    PositionProtector, ProtectConfig, ProtectFees, ProtectMode, ANSWER_TIMEOUT_MS,
};
use crate::tp_ladder::{self, TpRung};
use crate::*;
use hl_core::px::{self, to_f64};
use std::collections::VecDeque;

const SZD: u32 = 3;
const STEPS: u64 = 400;
const EPISODES: u64 = 300;

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "xyz:FUZZ".into(),
        asset_id: 110_009,
        sz_decimals: SZD,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn cents(px: f64) -> Decimal {
    px::from_f64(px).round_dp(2)
}

#[derive(Debug, Clone)]
struct Resting {
    cloid: Cloid,
    tpsl: Tpsl,
    px: Decimal,
    sz: Decimal,
}

/// What travels to the desk.
#[derive(Debug, Clone)]
enum Event {
    Answer(u64, ExecResult),
    /// a trigger's fill: the exchange's time of it and its trade id
    Fill {
        cloid: Cloid,
        sz: Decimal,
        px: Decimal,
        at: u64,
        tid: u64,
    },
    /// the account as the exchange had it at `taken`
    Account {
        signed: Decimal,
        entry: f64,
        taken: u64,
    },
    /// the exchange took a trigger off the book: nothing left for it to reduce
    Removed(Cloid),
    /// a fired trigger ended with size left
    Ended(Cloid),
}

struct Pending {
    stop_px: f64,
    sent_ms: u64,
    before: Option<BracketConfig>,
}

struct World {
    seed: u64,
    step: u64,
    trace: bool,
    rng: Rng,
    now: u64,
    is_long: bool,
    mark: f64,
    // the exchange
    position: Decimal,
    entry: f64,
    resting: Vec<Resting>,
    to_exchange: VecDeque<(u64, ExecCmd, bool)>,
    to_desk: Vec<(u64, Event)>,
    /// the network loses and the exchange refuses at random (off while settling)
    rough: bool,
    // the desk
    engine_id: u32,
    bracket: Bracket,
    protector: Option<PositionProtector>,
    protect_cfg: Option<ProtectConfig>,
    pending: Option<Pending>,
    paused: bool,
    /// tightest stop the trail has had confirmed
    trail_floor: Option<f64>,
    commands: u64,
    proposals: u64,
    rung_fills: u64,
    restarts: u64,
    /// the newest stop-loss the desk sent, the newest single take-profit (no ladder set when it
    /// was sent), and every trigger the exchange refused
    last_stop: Option<Cloid>,
    last_single_tp: Option<Cloid>,
    refused: std::collections::HashSet<Cloid>,
    /// the exchange's order ids: one for every order it takes, never the same twice
    next_oid: u64,
    /// times the settle accepted an old single take-profit above the position (see
    /// `single_tp_resize_refused`)
    tolerated: std::cell::Cell<u64>,
    /// account snapshots also while fills are under way, and late
    racy: bool,
    next_tid: u64,
    /// when size was last added by hand, until a snapshot taken after it arrives
    grown_at: Option<u64>,
    /// the newest snapshot the desk has had
    last_taken: u64,
    racy_snapshots: u64,
    duplicate_fills: u64,
    /// a take-profit rung has fired and the desk heard of it (Auto-BE after TP1 may move)
    tp1_seen: bool,
    /// Auto-BE moves proposed after a take-profit fired
    be_after_tp1: u64,
    /// Auto-BE moves proposed in all
    be_moves: u64,
}

impl World {
    fn fail(&self, what: String) -> ! {
        panic!(
            "protect fuzz, seed {:#x} step {} (FUZZ_REPLAY={:x}): {what}",
            self.seed, self.step, self.seed
        );
    }

    fn say(&self, what: impl FnOnce() -> String) {
        if self.trace {
            println!(
                "[{:>4} t={:>7} mark={:.2} pos={}] {}",
                self.step,
                self.now,
                self.mark,
                self.position,
                what()
            );
        }
    }

    fn signed(&self) -> Decimal {
        if self.is_long {
            self.position
        } else {
            -self.position
        }
    }

    fn tighter(&self, a: f64, b: f64) -> bool {
        if self.is_long {
            a > b
        } else {
            a < b
        }
    }

    fn desk_position(&self) -> Decimal {
        self.bracket.snapshot().position.parse().unwrap_or_default()
    }

    /// Sends the desk's commands, checking each against what may already rest.
    fn run(&mut self, cmds: Vec<ExecCmd>) {
        for cmd in cmds {
            self.commands += 1;
            if let ExecCmd::PlaceTrigger {
                sz,
                tpsl,
                is_buy,
                cloid,
                ..
            } = &cmd
            {
                if *tpsl == Tpsl::Sl {
                    self.last_stop = Some(*cloid);
                }
                if *tpsl == Tpsl::Tp && self.bracket.config().tp_ladder.is_empty() {
                    self.last_single_tp = Some(*cloid);
                }
                let known = self.desk_position();
                if *is_buy == self.is_long {
                    self.fail(format!("a leg on the opening side: {cmd:?}"));
                }
                if *sz > known {
                    self.fail(format!("{tpsl:?} of {sz} for a position of {known}"));
                }
                // A single take-profit closes the whole position and is replaced new first, as
                // it always was; the rungs of a ladder must fit the position together.
                if *tpsl == Tpsl::Tp && !self.bracket.config().tp_ladder.is_empty() {
                    let resting: Decimal = self
                        .resting
                        .iter()
                        .filter(|r| r.tpsl == Tpsl::Tp)
                        .map(|r| r.sz)
                        .sum();
                    let coming: Decimal = self
                        .to_exchange
                        .iter()
                        .filter_map(|(_, c, _)| match c {
                            ExecCmd::PlaceTrigger {
                                sz, tpsl: Tpsl::Tp, ..
                            } => Some(*sz),
                            _ => None,
                        })
                        .sum();
                    if resting + coming + *sz > known {
                        self.fail(format!(
                            "take-profits {resting} resting + {coming} on the way + {sz} new exceed the position {known}"
                        ));
                    }
                }
            }
            self.say(|| format!("desk -> {cmd:?}"));
            let lost = self.rough && self.rng.chance(0.03);
            let due = self.now + self.rng.below(600);
            self.to_exchange.push_back((due, cmd, lost));
        }
    }

    fn tell(&mut self, event: Event) {
        let due = self.now + self.rng.below(700);
        self.to_desk.push((due, event));
    }

    fn crossed(&self, r: &Resting) -> bool {
        let mark = cents(self.mark);
        match (r.tpsl, self.is_long) {
            (Tpsl::Sl, true) | (Tpsl::Tp, false) => mark <= r.px,
            (Tpsl::Sl, false) | (Tpsl::Tp, true) => mark >= r.px,
        }
    }

    /// Fires every trigger the mark has crossed; a closed position takes the rest with it.
    fn fire(&mut self) {
        while let Some(at) = self.resting.iter().position(|r| self.crossed(r)) {
            let r = self.resting.remove(at);
            if self.position.is_zero() {
                self.tell(Event::Removed(r.cloid));
                continue;
            }
            let whole = r.sz.min(self.position);
            let lots = (whole / px::lot(SZD)).trunc();
            let partial = self.rough && self.rng.chance(0.12) && lots > Decimal::ONE;
            let filled = if partial {
                let part = 1 + self.rng.below(to_f64(lots) as u64 - 1);
                Decimal::from(part) * px::lot(SZD)
            } else {
                whole
            };
            self.position -= filled;
            if r.tpsl == Tpsl::Tp {
                self.rung_fills += 1;
            }
            self.say(|| {
                format!(
                    "exchange: {:?} @ {} fired, filled {filled} of {}",
                    r.tpsl, r.px, r.sz
                )
            });
            // the order update and the fill travel on their own
            if filled < r.sz {
                self.tell(Event::Ended(r.cloid));
            }
            self.next_tid += 1;
            let fill = Event::Fill {
                cloid: r.cloid,
                sz: filled,
                px: cents(self.mark),
                at: self.now,
                tid: self.next_tid,
            };
            if self.racy && self.rough && self.rng.chance(0.05) {
                self.duplicate_fills += 1;
                self.tell(fill.clone());
            }
            self.tell(fill);
        }
        if self.position.is_zero() {
            for r in std::mem::take(&mut self.resting) {
                self.tell(Event::Removed(r.cloid));
            }
        }
    }

    fn apply(&mut self, cmd: &ExecCmd) -> ExecResult {
        match cmd {
            ExecCmd::PlaceTrigger {
                trigger_px,
                sz,
                tpsl,
                cloid,
                ..
            } => {
                if self.position.is_zero() {
                    self.refused.insert(*cloid);
                    return ExecResult::rejected("Reduce only order would increase position.");
                }
                if self.rough && self.rng.chance(0.02) {
                    self.refused.insert(*cloid);
                    return ExecResult::rejected("Invalid TP/SL price.");
                }
                self.resting.push(Resting {
                    cloid: *cloid,
                    tpsl: *tpsl,
                    px: *trigger_px,
                    sz: *sz,
                });
                self.next_oid += 1;
                ExecResult::Resting { oid: self.next_oid }
            }
            ExecCmd::CancelByCloid { cloid, .. } => {
                match self.resting.iter().position(|r| r.cloid == *cloid) {
                    Some(at) => {
                        self.resting.remove(at);
                        ExecResult::Canceled
                    }
                    None => {
                        ExecResult::rejected("Order was never placed, already canceled, or filled.")
                    }
                }
            }
            other => self.fail(format!("a stop sends triggers and cancels only: {other:?}")),
        }
    }

    /// The network: requests due reach the exchange, answers and events due reach the desk.
    /// A lost answer comes back as a transport error, with the request applied or not.
    fn deliver(&mut self) {
        loop {
            let reorder = self.rough && self.rng.chance(0.2) && self.to_exchange.len() > 1;
            let at = if reorder { 1 } else { 0 };
            let Some((due, _, _)) = self.to_exchange.get(at) else {
                break;
            };
            if *due > self.now {
                break;
            }
            let (_, cmd, lost) = self.to_exchange.remove(at).unwrap();
            let req_id = cmd.req_id();
            let answer = if lost && self.rng.chance(0.5) {
                None
            } else {
                Some(self.apply(&cmd))
            };
            self.fire();
            let event = match answer {
                Some(result) if !lost => Event::Answer(req_id, result),
                _ => Event::Answer(
                    req_id,
                    ExecResult::Rejected {
                        kind: RejectKind::Transport,
                        message: "no answer from the exchange".into(),
                    },
                ),
            };
            let late = if lost {
                2_000 + self.rng.below(3_000)
            } else {
                0
            };
            let due = self.now + late + self.rng.below(500);
            self.to_desk.push((due, event));
        }
        let mut due: Vec<(u64, Event)> = Vec::new();
        let mut later = Vec::new();
        for item in std::mem::take(&mut self.to_desk) {
            if item.0 <= self.now {
                due.push(item);
            } else {
                later.push(item);
            }
        }
        self.to_desk = later;
        if !(self.rough && self.rng.chance(0.2)) {
            due.sort_by_key(|(at, _)| *at);
        }
        for (_, event) in due {
            self.on_event(event);
            self.check_not_short();
        }
    }

    fn on_event(&mut self, event: Event) {
        if let Event::Account {
            signed,
            entry,
            taken,
        } = event
        {
            self.apply_account(signed, entry, taken);
            return;
        }
        self.say(|| format!("desk <- {event:?}"));
        let now = self.now;
        let cmds = match event {
            Event::Answer(req_id, result) => {
                self.bracket
                    .on_exec_result(req_id, result, Timing::default(), now)
            }
            Event::Fill {
                cloid,
                sz,
                px,
                at,
                tid,
            } => {
                let fill = Fill {
                    coin: "xyz:FUZZ".into(),
                    oid: 1,
                    cloid: Some(cloid),
                    tid,
                    px,
                    sz,
                    is_buy: !self.is_long,
                    fee: None,
                    builder_fee: None,
                    fee_base: None,
                    crossed: true,
                    time_ms: at,
                };
                self.bracket.on_trigger_fill(&fill, now)
            }
            Event::Account { .. } => Vec::new(),
            Event::Removed(cloid) => {
                self.bracket.on_leg_removed(cloid, now);
                Vec::new()
            }
            Event::Ended(cloid) => {
                self.bracket.on_leg_ended(cloid, now);
                Vec::new()
            }
        };
        self.run(cmds);
        self.settle_move();
        // the first take-profit that fires tells Auto-BE, and the desk answers with the last mark
        if !self.tp1_seen && self.bracket.config().tp_ladder.iter().any(|r| r.done) {
            self.tp1_seen = true;
            self.say(|| "desk: first take-profit filled".to_string());
            if let Some(protector) = self.protector.as_mut() {
                protector.on_take_profit(now);
            }
            self.on_mark();
        }
    }

    /// The account as the exchange has it now. In a calm episode it is only sent once every fill
    /// under way has arrived; in a racy one it races the fills, and half of the time it arrives
    /// late (after fills and snapshots newer than it).
    fn account(&mut self) {
        let fills_under_way = self
            .to_desk
            .iter()
            .any(|(_, e)| matches!(e, Event::Fill { .. }));
        if fills_under_way && !self.racy {
            return;
        }
        if fills_under_way {
            self.racy_snapshots += 1;
        }
        let (signed, entry, taken) = (self.signed(), self.entry, self.now);
        if self.racy && self.rough && self.rng.chance(0.5) {
            self.tell(Event::Account {
                signed,
                entry,
                taken,
            });
        } else {
            self.apply_account(signed, entry, taken);
        }
    }

    fn apply_account(&mut self, signed: Decimal, entry: f64, taken: u64) {
        let now = self.now;
        let cmds = if signed.is_zero() {
            self.bracket.on_account_flat(now)
        } else {
            self.bracket
                .on_account_position_at(signed, entry, Some(taken), now)
        };
        self.say(|| format!("desk <- account {signed} taken at {taken}"));
        self.run(cmds);
        // the desk keeps the newest snapshot: an older one that arrives late is not news
        if taken < self.last_taken {
            return;
        }
        self.last_taken = taken;
        if self.grown_at.is_some_and(|at| taken >= at) {
            self.grown_at = None;
        }
        if let Some(protector) = self.protector.as_mut() {
            protector.on_position(signed, entry, now);
            if protector.is_finished() {
                self.protector = None;
                self.pending = None;
            }
        }
    }

    /// A fill counted twice shrinks the stop below the position: unless size was added by hand
    /// since the last snapshot or the stop was adopted, it never protects less than the exchange
    /// holds.
    fn check_not_short(&self) {
        if self.restarts > 0 || self.grown_at.is_some() || self.position.is_zero() {
            return;
        }
        let protected = self.desk_position();
        if protected < self.position {
            self.fail(format!(
                "the stop protects {protected} of a position of {} (a fill counted twice?)",
                self.position
            ));
        }
    }

    /// The protector's side of a new mark, as the desk applies it.
    fn on_mark(&mut self) {
        let now = self.now;
        if self.paused || self.pending.is_some() {
            return;
        }
        let armed = self.bracket.armed_trigger(Tpsl::Sl).map(to_f64);
        let Some(protector) = self.protector.as_mut() else {
            return;
        };
        let Some(proposal) = protector.on_mark(self.mark, armed, now) else {
            return;
        };
        let snapshot = protector.snapshot();
        self.proposals += 1;
        let stop = proposal.stop_px;
        // a stop on or past the mark would fire at once (the mark gapped through it)
        if (self.is_long && stop >= self.mark) || (!self.is_long && stop <= self.mark) {
            self.fail(format!(
                "proposes the stop {stop} on or past the mark {} ({})",
                self.mark, proposal.reason
            ));
        }
        if let Some(mode @ ProtectMode::AutoBe { .. }) = self.protect_cfg.map(|cfg| cfg.mode) {
            self.be_moves += 1;
            if snapshot.breakeven_px != Some(stop) {
                self.fail(format!(
                    "Auto-BE proposes {stop}, not its breakeven {:?}",
                    snapshot.breakeven_px
                ));
            }
            // breakeven is beyond the entry by the fees: never a stop at a loss
            let at_loss = if self.is_long {
                stop <= snapshot.entry_px
            } else {
                stop >= snapshot.entry_px
            };
            if at_loss {
                self.fail(format!(
                    "Auto-BE proposes {stop}, at a loss against the entry {}",
                    snapshot.entry_px
                ));
            }
            if mode.after_tp1() && mode.breakeven_trigger_pct().is_none() && !self.tp1_seen {
                self.fail(format!(
                    "Auto-BE after TP1 proposes {stop} before any take-profit filled"
                ));
            }
            if self.tp1_seen {
                self.be_after_tp1 += 1;
            }
        }
        for floor in [armed, self.trail_floor].into_iter().flatten() {
            if self.tighter(floor, stop) {
                self.fail(format!(
                    "the trail proposes {stop}, looser than {floor} ({})",
                    proposal.reason
                ));
            }
        }
        let kept = self.bracket.config();
        let cfg = BracketConfig {
            stop_pct: None,
            stop_px: Some(stop),
            ..kept.clone()
        };
        if let Err(why) = cfg.validate_for_position(self.is_long, self.entry, self.mark) {
            if let Some(protector) = self.protector.as_mut() {
                protector.on_move_result_for(stop, Err(why), now);
            }
            return;
        }
        let before = (!self.bracket.stop_in_flight()).then_some(kept);
        let cmds = self.bracket.move_levels(cfg, "protector: Trailing", now);
        self.pending = Some(Pending {
            stop_px: stop,
            sent_ms: now,
            before,
        });
        self.run(cmds);
    }

    /// What became of the stop move in flight (the desk's `stop_move_outcome`).
    fn settle_move(&mut self) {
        let now = self.now;
        let Some(sent) = &self.pending else {
            return;
        };
        if now.saturating_sub(sent.sent_ms) >= ANSWER_TIMEOUT_MS {
            self.pending = None;
            return;
        }
        let stop = sent.stop_px;
        let reached = self
            .bracket
            .armed_trigger(Tpsl::Sl)
            .map(to_f64)
            .is_some_and(|px| {
                if self.is_long {
                    px >= stop - 1e-9
                } else {
                    px <= stop + 1e-9
                }
            });
        let outcome = if reached {
            Ok(())
        } else if let Some(reason) = self.bracket.refused_stop(stop) {
            Err(reason)
        } else if !self.bracket.stop_in_flight() {
            Err("the stop this move waited for was not placed".to_string())
        } else {
            return;
        };
        let sent = self.pending.take().unwrap();
        if outcome.is_err() && self.bracket.refused_stop(stop).is_some() {
            if let Some(before) = sent.before {
                let restored = BracketConfig {
                    stop_pct: before.stop_pct,
                    stop_px: before.stop_px,
                    ..self.bracket.config()
                };
                let cmds = self.bracket.restore_config(restored, now);
                self.run(cmds);
            }
        }
        if outcome.is_ok() {
            self.trail_floor = Some(match self.trail_floor {
                Some(floor) if self.tighter(floor, stop) => floor,
                _ => stop,
            });
        }
        if let Some(protector) = self.protector.as_mut() {
            protector.on_move_result_for(stop, outcome, now);
        }
    }

    fn tick(&mut self) {
        let cmds = self.bracket.on_tick(self.now);
        self.run(cmds);
        self.settle_move();
        if let Some(protector) = self.protector.as_mut() {
            protector.set_paused(self.paused, self.now);
        }
    }

    fn away(&self, pct: f64) -> f64 {
        if self.is_long {
            self.mark * (1.0 + pct / 100.0)
        } else {
            self.mark * (1.0 - pct / 100.0)
        }
    }

    fn random_ladder(&mut self) -> Vec<TpRung> {
        let count = self.rng.below(5) as usize;
        let mut left = 100.0_f64;
        let mut far = 0.3;
        (0..count)
            .filter_map(|i| {
                far += 0.2 + self.rng.unit() * 1.2;
                let share = if i + 1 == count && self.rng.chance(0.5) {
                    left
                } else {
                    (5.0 + self.rng.below(60) as f64).min(left)
                };
                left -= share;
                let level = to_f64(cents(self.away(far)));
                (share > 0.0).then(|| TpRung::at_px(level, share))
            })
            .collect()
    }

    /// Something the user does to the stop from the desk.
    fn user_edit(&mut self) {
        let now = self.now;
        if self.position.is_zero() || self.desk_position().is_zero() {
            return;
        }
        let mut cfg = self.bracket.config();
        let open: Vec<usize> = (0..cfg.tp_ladder.len())
            .filter(|i| !cfg.tp_ladder[*i].done)
            .collect();
        let mut stop_moved = None;
        match self.rng.below(5) {
            0 | 1 => {
                // the stop dragged, tighter or looser
                let off = 0.3 + self.rng.unit() * 3.0;
                let level = to_f64(cents(self.away(-off)));
                cfg.stop_px = Some(level);
                cfg.stop_pct = None;
                stop_moved = Some(level);
            }
            2 if !open.is_empty() => {
                let i = open[self.rng.below(open.len() as u64) as usize];
                let off = 0.3 + self.rng.unit() * 5.0;
                cfg.tp_ladder[i].px = Some(to_f64(cents(self.away(off))));
            }
            3 if !open.is_empty() => {
                let i = open[self.rng.below(open.len() as u64) as usize];
                self.say(|| format!("user removes rung {i}"));
                let cmds = self.bracket.drop_rung(i, now);
                self.run(cmds);
                return;
            }
            _ => {
                cfg.tp_px = None;
                cfg.tp_pct = None;
                cfg.tp_ladder = self.random_ladder();
            }
        }
        let size = self.desk_position();
        if cfg
            .validate_for_position(self.is_long, self.entry, self.mark)
            .is_err()
            || tp_ladder::check_sizes(
                &cfg.tp_ladder,
                self.is_long,
                self.entry,
                Some(self.mark),
                size,
                SZD,
            )
            .is_err()
        {
            return;
        }
        if let Some(level) = stop_moved {
            // the desk's hand-over: a move in flight is dropped, a looser stop ends the trail
            if self.pending.take().is_some() {
                if let Some(protector) = self.protector.as_mut() {
                    protector.forget_move(now);
                }
            }
            let own = self.protector.as_ref().and_then(|p| p.snapshot().stop_px);
            if own.is_some_and(|own| self.tighter(own, level)) {
                self.protector = None;
            }
            self.trail_floor = None;
        }
        self.say(|| format!("user sets {cfg:?}"));
        let cmds = self.bracket.set_config(cfg, now);
        self.run(cmds);
    }

    fn by_hand(&mut self) {
        if self.position.is_zero() {
            return;
        }
        let lots = Decimal::from(1 + self.rng.below(800)) * px::lot(SZD);
        if self.rng.chance(0.5) {
            let cost = self.entry * to_f64(self.position) + self.mark * to_f64(lots);
            self.position += lots;
            self.entry = cost / to_f64(self.position);
            self.grown_at = Some(self.now);
        } else {
            self.position = (self.position - lots).max(Decimal::ZERO);
        }
        self.say(|| format!("by hand: position {}", self.position));
        self.fire();
    }

    /// The socket dropped: every answer under way is lost, then the desk reads the open orders.
    fn reconnect(&mut self) {
        self.say(|| "reconnect".to_string());
        for item in &mut self.to_exchange {
            item.2 = true;
        }
        for (_, event) in &mut self.to_desk {
            if let Event::Answer(_, result) = event {
                *result = ExecResult::Rejected {
                    kind: RejectKind::Transport,
                    message: "connection lost".into(),
                };
            }
        }
        self.settle(10_000, false);
        // fills first (the desk recovers them before it compares the books), then what is gone
        for cloid in self.bracket.resting_cloids() {
            if !self.resting.iter().any(|r| r.cloid == cloid) {
                let cmds = self.bracket.on_order_gone(cloid, self.now);
                self.run(cmds);
            }
        }
        self.account();
    }

    /// The desk is closed and started again: the legs are adopted from the exchange, the trail
    /// is restored from what it remembered - onto the same side with a stop resting, or not at all.
    fn restart(&mut self) {
        self.settle(60_000, false);
        let stops = self.resting.iter().filter(|r| r.tpsl == Tpsl::Sl).count();
        if self.position.is_zero() || stops != 1 {
            return;
        }
        self.restarts += 1;
        self.say(|| "restart".to_string());
        let before = self.bracket.armed_trigger(Tpsl::Sl);
        let legs: Vec<AdoptedLeg> = self
            .resting
            .iter()
            .map(|r| AdoptedLeg {
                tpsl: r.tpsl,
                cloid: r.cloid,
                trigger_px: r.px,
                sz: r.sz,
            })
            .collect();
        self.engine_id += 1;
        let (bracket, cmds) = Bracket::adopt(
            self.engine_id,
            spec(),
            self.is_long,
            &legs,
            self.position,
            self.entry,
            self.now,
        );
        self.bracket = bracket;
        // A stop left at another size (its resized replacement was refused) is resized: down to
        // the position, or up to what the rungs next to it cover.
        let rungs: Decimal = legs
            .iter()
            .filter(|l| l.tpsl == Tpsl::Tp)
            .map(|l| l.sz)
            .sum();
        let fits = legs
            .iter()
            .all(|l| l.sz <= self.position && (l.tpsl == Tpsl::Tp || l.sz >= rungs));
        // (a take-profit left at the size it had, its resized replacement refused, is a rung of the larger stop now: one
        // under the exchange's minimum cannot rest as that, and is taken off)
        let size = legs.iter().map(|l| l.sz).max().unwrap_or_default();
        let rest = legs.iter().filter(|l| l.tpsl == Tpsl::Tp).all(|l| {
            let limit = match self.is_long {
                true => l.trigger_px * Decimal::new(9, 1),
                false => l.trigger_px,
            };
            tp_ladder::can_rest(l.trigger_px, limit, l.sz, size)
        });
        if fits && rest && !cmds.is_empty() {
            self.fail(format!("adoption of settled legs sent {cmds:?}"));
        }
        self.run(cmds);
        if self.bracket.armed_trigger(Tpsl::Sl) != before {
            self.fail("the adopted stop is not the one that rested".into());
        }
        self.pending = None;
        let memory = self.protector.take().map(|p| p.memory());
        if let (Some(cfg), Some(memory)) = (self.protect_cfg, memory) {
            let fees = ProtectFees {
                entry: 0.0005,
                exit: 0.0005,
            };
            if let Ok(mut protector) = PositionProtector::new(
                "xyz:FUZZ",
                cfg,
                self.is_long,
                self.entry,
                SZD,
                fees,
                self.now,
            ) {
                protector.restore(memory, self.now);
                self.protector = Some(protector);
            }
        }
    }

    /// A still market and a healthy network for `ms`; `strict`: then check what is left.
    fn settle(&mut self, ms: u64, strict: bool) {
        let rough = std::mem::replace(&mut self.rough, false);
        let end = self.now + ms;
        let mut quiet_from = self.commands;
        let mut quiet_at = self.now;
        while self.now < end {
            self.now += 250;
            self.deliver();
            if self.now % 1_000 < 250 {
                // the same mark keeps arriving: a move the trail still owes goes out, then none
                self.account();
                self.on_mark();
            }
            self.tick();
            if self.commands != quiet_from {
                quiet_from = self.commands;
                quiet_at = self.now;
            }
        }
        self.rough = rough;
        if !strict {
            return;
        }
        if end - quiet_at < 20_000 {
            self.fail(format!(
                "still sending commands on a still market: the last one {} ms before the end of a {ms} ms wait",
                end - quiet_at
            ));
        }
        if !self.to_exchange.is_empty() || !self.to_desk.is_empty() {
            self.fail("messages left on a quiet network".into());
        }
        let snapshot = self.bracket.snapshot();
        let (stops, rungs): (Vec<&Resting>, Vec<&Resting>) =
            self.resting.iter().partition(|r| r.tpsl == Tpsl::Sl);
        // an adopted stop is done once the part of the position it had is closed
        let done = self.restarts > 0 && self.desk_position().is_zero();
        if self.position.is_zero() || done {
            if !self.resting.is_empty() || self.bracket.is_active() {
                self.fail(format!(
                    "position closed, yet {:?} rests and the stop is {}",
                    self.resting, snapshot.status
                ));
            }
            return;
        }
        // A stop set on a position follows it. One adopted after a restart keeps the size it
        // had and only shrinks with the position: size added by hand later is not its to protect.
        let protected = self.desk_position();
        if protected > self.position || (self.restarts == 0 && protected != self.position) {
            self.fail(format!(
                "the stop protects {} of a position of {}",
                snapshot.position, self.position
            ));
        }
        match stops.as_slice() {
            [stop] if stop.sz == protected => {}
            // The exchange refused the resized stop that was to replace it: the old one keeps
            // resting (reduce-only, it never closes more than what is left) and the desk raises
            // the refusal. It is sent again with the next change of the position or the levels.
            [stop] if stop.sz != protected && self.last_stop_refused() => {}
            [] if snapshot.status == "rejected" => {}
            other => self.fail(format!(
                "stops {other:?} for a position of {} (status {})",
                self.position, snapshot.status
            )),
        }
        let total: Decimal = rungs.iter().map(|r| r.sz).sum();
        if total > protected && !self.single_tp_resize_refused(&rungs) {
            self.fail(format!("rungs {rungs:?} above the position"));
        }
        let ladder = self.bracket.config().tp_ladder;
        if !ladder.is_empty() {
            let planned = tp_ladder::sizes(&ladder, protected, SZD);
            for (i, (view, planned)) in snapshot.tp_ladder.iter().zip(planned).enumerate() {
                let rests = rungs
                    .iter()
                    .filter(|r| self.bracket.rung_of(r.cloid) == Some(i))
                    .count();
                let ok = match view.state {
                    "armed" => rests == 1 && view.sz == px::wire(planned),
                    "done" | "small" | "rejected" | "waiting" => rests == 0,
                    _ => false,
                };
                if !ok {
                    self.fail(format!(
                        "rung {i} is {} with {rests} order(s), size {} (planned {planned}): {snapshot:?}",
                        view.state, view.sz
                    ));
                }
            }
            if rungs
                .iter()
                .any(|r| self.bracket.rung_of(r.cloid).is_none())
            {
                self.fail(format!("a take-profit no rung owns rests: {rungs:?}"));
            }
        }
    }

    /// The newest stop-loss the desk sent was refused by the exchange.
    fn last_stop_refused(&self) -> bool {
        self.last_stop
            .is_some_and(|cloid| self.refused.contains(&cloid))
    }

    /// The one take-profit that rests is larger than the position because the exchange refused
    /// the resized one that was to replace it. Like the stop, a single take-profit is replaced
    /// new first, so the old one keeps resting (reduce-only: it closes at most what is left, and
    /// it closes the whole position, which is what a single take-profit is for) until the next
    /// change of the position or the levels sends the resize again. Only that case: a ladder's
    /// rung is replaced cancel first and a refusal leaves nothing of it on the book.
    fn single_tp_resize_refused(&self, rungs: &[&Resting]) -> bool {
        let refused = self.bracket.config().tp_ladder.is_empty()
            && rungs.len() == 1
            && self
                .last_single_tp
                .is_some_and(|cloid| cloid != rungs[0].cloid && self.refused.contains(&cloid));
        if refused {
            self.tolerated.set(self.tolerated.get() + 1);
        }
        refused
    }

    /// The stop a position needs is never silently missing.
    fn check_covered(&self) {
        if self.position.is_zero()
            || !self.to_desk.is_empty()
            || !self.to_exchange.is_empty()
            || self.desk_position().is_zero()
        {
            return;
        }
        let rests = self.resting.iter().any(|r| r.tpsl == Tpsl::Sl);
        let status = self.bracket.snapshot().status;
        if !rests && !self.bracket.stop_in_flight() && status != "rejected" {
            self.fail(format!(
                "a position of {} with no stop, status {status}",
                self.position
            ));
        }
    }
}

/// Auto-BE on a profit in percent or bps, after the first take-profit, or both; with or without
/// an offset beyond the fee breakeven.
fn breakeven_config(rng: &mut Rng) -> ProtectConfig {
    let offset_bps = rng.chance(0.5).then(|| rng.below(40) as f64);
    let (trigger_pct, trigger_bps, after_tp1) = match rng.below(4) {
        0 => (0.2 + rng.unit(), None, false),
        1 => (0.0, Some(20.0 + rng.below(150) as f64), false),
        2 => (0.0, None, true),
        _ => (0.0, Some(30.0 + rng.below(150) as f64), true),
    };
    ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct,
            trigger_bps,
            offset_bps,
            after_tp1,
        },
        cooldown_ms: 3_000,
    }
}

fn protect_config(rng: &mut Rng, mark: f64, is_long: bool) -> ProtectConfig {
    if rng.chance(0.4) {
        return breakeven_config(rng);
    }
    let (mut trail_pct, mut trail_bps, mut trail_usd) = (0.0, None, None);
    match rng.below(3) {
        0 => trail_pct = 0.3 + rng.unit() * 1.5,
        1 => trail_bps = Some(30.0 + rng.below(150) as f64),
        _ => trail_usd = Some(0.3 + rng.unit() * 1.5),
    }
    let (mut activate_pct, mut activate_px) = (0.0, None);
    match rng.below(3) {
        0 => {}
        1 => activate_pct = 0.2 + rng.unit(),
        _ => {
            let off = 1.0 + (0.2 + rng.unit()) / 100.0 * if is_long { 1.0 } else { -1.0 };
            activate_px = Some(mark * off)
        }
    }
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct,
            trail_pct,
            min_step_bps: 5.0 + rng.below(30) as f64,
            trail_bps,
            trail_usd,
            activate_px,
        },
        cooldown_ms: 3_000,
    }
}

fn episode(seed: u64, trace: bool) -> World {
    let mut rng = Rng(seed);
    let is_long = rng.chance(0.5);
    let position = Decimal::from(400 + rng.below(4_600)) * px::lot(SZD);
    let stop_pct = 0.8 + rng.unit() * 2.5;
    let mark = 100.0;
    let protect_cfg = rng
        .chance(0.75)
        .then(|| protect_config(&mut rng, mark, is_long));
    let mut world = World {
        seed,
        step: 0,
        trace,
        rng,
        now: 1_000,
        is_long,
        mark,
        position,
        entry: mark,
        resting: Vec::new(),
        to_exchange: VecDeque::new(),
        to_desk: Vec::new(),
        rough: true,
        engine_id: 7,
        bracket: Bracket::new(7, spec(), is_long, BracketConfig::default()),
        protector: None,
        protect_cfg,
        pending: None,
        paused: false,
        trail_floor: None,
        commands: 0,
        proposals: 0,
        rung_fills: 0,
        restarts: 0,
        last_stop: None,
        last_single_tp: None,
        refused: std::collections::HashSet::new(),
        next_oid: 1_000,
        tolerated: std::cell::Cell::new(0),
        racy: false,
        next_tid: 0,
        grown_at: None,
        last_taken: 0,
        racy_snapshots: 0,
        duplicate_fills: 0,
        tp1_seen: false,
        be_after_tp1: 0,
        be_moves: 0,
    };
    world.racy = world.rng.chance(0.5);
    let mut cfg = BracketConfig {
        stop_pct: Some(stop_pct),
        ..BracketConfig::default()
    };
    match world.rng.below(4) {
        0 => {}
        1 => cfg.tp_pct = Some(1.0 + world.rng.unit() * 3.0),
        _ => cfg.tp_ladder = world.random_ladder(),
    }
    if tp_ladder::check_sizes(&cfg.tp_ladder, is_long, mark, Some(mark), position, SZD).is_err() {
        cfg.tp_ladder.clear();
    }
    world.say(|| {
        format!(
            "start: {} {position}, {cfg:?}, {protect_cfg:?}",
            if is_long { "long" } else { "short" }
        )
    });
    let (bracket, cmds) = Bracket::for_position(7, spec(), is_long, cfg, position, mark, world.now);
    world.bracket = bracket;
    world.run(cmds);
    world.protector = protect_cfg.and_then(|cfg| {
        let fees = ProtectFees {
            entry: 0.0005,
            exit: 0.0005,
        };
        PositionProtector::new("xyz:FUZZ", cfg, is_long, mark, SZD, fees, world.now).ok()
    });
    // a drift toward profit in most episodes, so rungs fire and the trail has something to follow
    let drift = match world.rng.below(4) {
        0 => -0.004,
        1 => 0.0,
        _ => 0.012,
    } * if is_long { 1.0 } else { -1.0 };
    for step in 1..=STEPS {
        world.step = step;
        world.now += 100 + world.rng.below(700);
        match world.rng.below(100) {
            0..=54 => {
                let gap = if world.rng.chance(0.02) {
                    (world.rng.unit() - 0.5) * 4.0
                } else {
                    0.0
                };
                let shake = (world.rng.unit() - 0.5) * 0.12;
                world.mark = to_f64(cents((world.mark + drift + shake + gap).max(1.0)));
                world.fire();
                world.on_mark();
            }
            55..=69 => {}
            70..=77 => world.account(),
            78..=82 => world.by_hand(),
            83..=88 => world.user_edit(),
            89..=91 => world.reconnect(),
            92..=93 => world.restart(),
            94..=96 => world.paused = !world.paused,
            _ => {
                if step % 3 == 0 {
                    // (longer than the trail waits after refused moves, `MAX_BACKOFF_MS`, and the quiet that is asked for)
                    world.settle(90_000, true);
                }
            }
        }
        world.deliver();
        world.tick();
        world.check_covered();
        if world.rng.chance(0.15) {
            world.account();
        }
        world.check_not_short();
    }
    world.paused = false;
    world.settle(90_000, true);
    world
}

/// The episode that found it (seed 0x43079a2cbde8e46c, step 36, `FUZZ_SCALE=100`), as a plain test.
/// A short of 2.738 has a stop and one take-profit; the user moves the stop, 0.302 is closed by
/// hand, the desk resizes both legs and the exchange refuses the take-profit's replacement
/// ("Invalid TP/SL price."): the old take-profit of 2.738 rests above the position of 2.436, the
/// only one, with the refusal raised. That is how the desk is built (a single take-profit is
/// replaced new first, like the stop, and a refused replacement leaves the old order), and the
/// settle accepts exactly that. The same sequence without the other noise is
/// `a_refused_take_profit_resize_leaves_the_old_one_alone_until_the_next_change` in the bracket's tests.
#[test]
fn seed_43079a2c_old_single_take_profit_rests_above_the_position_after_a_refused_resize() {
    let world = episode(0x4307_9a2c_bde8_e46c, false);
    assert!(
        world.tolerated.get() > 0,
        "this seed no longer reaches a refused resize of the single take-profit: the desk's \
         commands changed the course of the episode; find another seed that does (a long run \
         prints how many episodes do) or retire this test"
    );
}

#[test]
fn fuzz_ladder_and_trail_invariants() {
    if let Some(seed) = trace_seed() {
        episode(seed, true);
        return;
    }
    let episodes = EPISODES * scale();
    let first: u64 = std::env::var("FUZZ_FIRST_EPISODE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut tolerated_episodes = 0;
    let (mut commands, mut proposals, mut rung_fills, mut restarts, mut closed) = (0, 0, 0, 0, 0);
    let (mut racy_snapshots, mut duplicate_fills) = (0, 0);
    let (mut be_moves, mut be_after_tp1) = (0, 0);
    for i in first..first + episodes {
        let world = episode(0x7A11_5EED ^ (i.wrapping_mul(0x9E37_79B9_7F4A_7C15)), false);
        tolerated_episodes += u64::from(world.tolerated.get() > 0);
        commands += world.commands;
        proposals += world.proposals;
        rung_fills += world.rung_fills;
        restarts += world.restarts;
        closed += u64::from(world.position.is_zero());
        racy_snapshots += world.racy_snapshots;
        duplicate_fills += world.duplicate_fills;
        be_moves += world.be_moves;
        be_after_tp1 += world.be_after_tp1;
    }
    println!(
        "protect fuzz: {episodes} episodes x {STEPS} steps, {commands} commands, {proposals} stop moves ({be_moves} Auto-BE, {be_after_tp1} of them after a take-profit), {rung_fills} take-profit fills, {restarts} restarts, {closed} positions closed, {racy_snapshots} snapshots with fills under way, {duplicate_fills} fills delivered twice, {tolerated_episodes} with an old take-profit left above the position by a refused resize"
    );
    // the episodes must actually exercise what they claim to
    // (an Auto-BE episode moves its stop once, a trailing one many times)
    assert!(proposals > episodes / 2 && rung_fills > episodes / 2 && restarts > episodes / 4);
    assert!(racy_snapshots > episodes / 10 && duplicate_fills > 0);
    assert!(be_moves > episodes / 10 && be_after_tp1 > 0);
}
