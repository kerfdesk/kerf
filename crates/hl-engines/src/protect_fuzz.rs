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
//!   desk cannot know yet);
//! * a stop on a part of the position (it closed less than all of it when the desk was started
//!   again) keeps to that part: the exchange closes no more of the position by it, except while two
//!   stops rest for the sake of never having none, or while the exchange has not told of a fill or
//!   not taken a change yet;
//! * two stops of one stop rest no longer than the exchange needs to answer and to cancel, also when
//!   the older one lands after the exchange said that it had no such order, and also when the desk
//!   was closed between placing the one and canceling the other: the one asked for last is kept.
//!
//! Every other episode also reads the open orders at any moment, as the desk does every minute and
//! after a reconnect: an order of the stop that it does not claim is taken off as nobody's, and one
//! whose fate it did not know is named to it by that read, not by the order stream. The connection goes down
//! for seconds in them, and orders sent one after another are lost. After a restart in the middle of a move the
//! first read then names only one of the orders, and a later one names the others.
//!
//! `FUZZ_SCALE` multiplies the 300 episodes; `FUZZ_FIRST_EPISODE=<n>` starts at the n-th episode (the
//! seeds are a bijection of the episode number, so another start is a set of seeds not seen before);
//! `FUZZ_REPLAY=<hex seed>` runs one with a trace, without those reads and with them.

use crate::bracket::{self, AdoptedLeg, Bracket, BracketConfig};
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
    /// the exchange's time of the order
    placed: u64,
}

/// What is left of the part of the position a stop is on. It shrinks with every fill of the stop's
/// orders and with a position smaller than it, and never grows back.
#[derive(Debug, Clone, Copy)]
struct Part {
    /// when the desk saw every size the position had meanwhile
    least: Decimal,
    /// when it saw none of them
    most: Decimal,
}

/// What the desk has been told of the stop the last session left.
struct Left {
    /// the newest of its stop-loss orders named so far, and the exchange's time of it
    newest: (Cloid, u64),
    /// the position at the restart, and the size of the take-profits
    held: Decimal,
    rungs: Decimal,
    /// the size the orders named so far gave it
    size: Decimal,
}

/// How long two stops of one stop may rest on a network that answers: the word on the newer one, the
/// cancel of the older one, and the look for orders that landed late.
const TWO_STOPS_MS: u64 = 4_000;
/// After the network has recovered: what was lost before is found out first.
const RECOVERS_MS: u64 = 15_000;
/// How long the desk may not know yet that a stop has fired.
const STOP_FIRED_MS: u64 = 3_000;
/// An order younger than this is not taken off as nobody's: the desk may not have heard of it yet.
const ORPHAN_AFTER_MS: u64 = 1_500;
/// How long the connection stays down when it goes: whatever is sent in that time is lost, or its answer is.
const OUTAGE_MS: u64 = 6_000;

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
        /// the account's position the fill left, signed
        after: Decimal,
    },
    /// a fill of an order placed by hand
    Hand {
        px: Decimal,
        at: u64,
        tid: u64,
        after: Decimal,
    },
    /// what the exchange knows of an order whose answer was lost
    Word {
        cloid: Cloid,
        word: Word,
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

#[derive(Debug, Clone, Copy, PartialEq)]
enum Word {
    Rests,
    Over,
    NeverArrived,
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
    /// orders whose answer was lost and that land after the exchange has denied them
    stragglers: Vec<(u64, ExecCmd)>,
    landed_late: std::collections::HashSet<Cloid>,
    lates: u64,
    /// since when two stop-losses rest, and since when the network has been healthy
    two_stops: Option<u64>,
    calm_from: u64,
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
    /// when size was last added by hand, until a fill or a snapshot that holds it arrives
    grown_at: Option<u64>,
    /// the newest snapshot the desk has had
    last_taken: u64,
    /// the newest fill the desk has had: its time, its trade id, the position it left
    newest_fill: Option<(u64, u64, Decimal)>,
    /// a crowded minute: the account is not read, the fills are all the desk has
    crowded: bool,
    /// growths covered by the fill alone, and answers lost whose order the exchange told of
    covered_by_fill: u64,
    words: u64,
    /// every trigger the exchange took
    taken: std::collections::HashSet<Cloid>,
    /// when a stop-loss last fired, in part or whole
    stop_fired: Option<u64>,
    /// the stop is on a part of the position (since the last restart)
    part: Option<Part>,
    /// stops on a part; those of them that closed more than the part, two of them resting
    parts: u64,
    closed_twice: u64,
    /// the desk was closed with two stops of one stop resting
    cut_moves: u64,
    asked_at: u64,
    /// when the open orders are read (a source of its own: the rest of the episode keeps its course),
    /// and how many orders such a read took off as nobody's
    reads: Option<Rng>,
    /// the connection is down until then (in the episodes with reads)
    down_until: u64,
    orphans: u64,
    /// Stop-losses the last read at a start did not name, and the exchange's times of them: a later one does.
    unnamed: Vec<(AdoptedLeg, u64)>,
    left: Option<Left>,
    /// the levels were set since the restart
    levels_set: bool,
    named_later: u64,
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
                        .filter(|r| r.tpsl == Tpsl::Tp && !self.landed_late.contains(&r.cloid))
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
            let lost = self.rough && (self.rng.chance(0.03) || self.now < self.down_until);
            if lost && self.reads.as_mut().is_some_and(|rng| rng.chance(0.3)) {
                self.down_until = self.now + OUTAGE_MS;
            }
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
            let beside = self.resting.iter().any(|r| r.tpsl == Tpsl::Sl);
            let whole = r.sz.min(self.position);
            let lots = (whole / px::lot(SZD)).trunc();
            let partial = self.rough && self.rng.chance(0.12) && lots > Decimal::ONE;
            let filled = if partial {
                let part = 1 + self.rng.below(to_f64(lots) as u64 - 1);
                Decimal::from(part) * px::lot(SZD)
            } else {
                whole
            };
            if let (Some(part), Tpsl::Sl) = (self.part, r.tpsl) {
                if filled > part.most {
                    self.closed_twice += 1;
                    // Decided: never without a stop, so for a moment two may rest, and close twice the part. So may
                    // one that lands after the exchange denied it, before the desk hears of it.
                    if !beside && self.at_rest() && !self.landed_late.contains(&r.cloid) {
                        self.fail(format!(
                            "a stop closed {filled} of a part of {}: {r:?}",
                            part.most
                        ));
                    }
                }
            }
            self.position -= filled;
            // (of an order no read has named yet the desk knows nothing: its stop may go on covering what that one closed)
            let named = !self.unnamed.iter().any(|(leg, _)| leg.cloid == r.cloid);
            if let Some(part) = self.part.as_mut() {
                part.least = (part.least - filled).max(Decimal::ZERO);
                if named {
                    part.most = (part.most - filled).max(Decimal::ZERO);
                }
            }
            self.shrink_part();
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
                after: self.signed(),
            };
            if r.tpsl == Tpsl::Sl {
                self.stop_fired = Some(self.now);
            }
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
                self.taken.insert(*cloid);
                self.resting.push(Resting {
                    cloid: *cloid,
                    tpsl: *tpsl,
                    px: *trigger_px,
                    sz: *sz,
                    placed: self.now,
                });
                self.next_oid += 1;
                ExecResult::Resting { oid: self.next_oid }
            }
            ExecCmd::CancelByCloid { cloid, .. } => {
                match self.resting.iter().position(|r| r.cloid == *cloid) {
                    Some(at) => {
                        let gone = self.resting.remove(at);
                        // New first, old after: the last stop of a position, or of a part of it, is
                        // never taken off (unless the newer one has just fired in part).
                        let fired = |at: u64| self.now < at + STOP_FIRED_MS;
                        if gone.tpsl == Tpsl::Sl
                            && !self.to_protect().0.is_zero()
                            && !self.stop_fired.is_some_and(fired)
                            && !self.resting.iter().any(|r| r.tpsl == Tpsl::Sl)
                        {
                            self.fail(format!("the only stop was taken off: {gone:?}"));
                        }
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
                if matches!(cmd, ExecCmd::PlaceTrigger { .. }) && self.rng.chance(0.5) {
                    let due = self.now + 3_000 + self.rng.below(9_000);
                    self.stragglers.push((due, cmd));
                }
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
        self.land_stragglers(self.now);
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

    /// The orders nobody waits for any more that reach the exchange by `until`.
    fn land_stragglers(&mut self, until: u64) {
        while let Some(at) = self.stragglers.iter().position(|(due, _)| *due <= until) {
            let (_, cmd) = self.stragglers.remove(at);
            self.say(|| format!("exchange: lands late: {cmd:?}"));
            let ExecCmd::PlaceTrigger { cloid, .. } = &cmd else {
                continue;
            };
            if matches!(self.apply(&cmd), ExecResult::Resting { .. }) {
                self.landed_late.insert(*cloid);
                self.lates += 1;
            }
            self.fire();
        }
    }

    /// Nothing is under way in either direction, no answer is missing and nothing the desk sent was
    /// refused: what rests is what the desk wants.
    fn at_rest(&self) -> bool {
        self.to_exchange.is_empty()
            && self.to_desk.is_empty()
            && self.bracket.unknown_orders().is_empty()
            && !self.bracket.stop_in_flight()
            && !self.last_stop_refused()
    }

    /// The least and the most the stop has to protect now.
    fn to_protect(&self) -> (Decimal, Decimal) {
        match self.part {
            Some(part) => (part.least, part.most.min(self.position)),
            None => (self.position, self.position),
        }
    }

    /// The position changed: a part is never larger than it.
    fn shrink_part(&mut self) {
        if let Some(part) = self.part.as_mut() {
            part.least = part.least.min(self.position);
        }
    }

    /// Two stops of one stop rest only for a moment while the exchange answers.
    fn check_two_stops(&mut self) {
        let stops = self.resting.iter().filter(|r| r.tpsl == Tpsl::Sl);
        if stops.count() < 2 {
            self.two_stops = None;
            return;
        }
        let since = *self.two_stops.get_or_insert(self.now);
        let recovered = self.calm_from + RECOVERS_MS;
        if !self.rough && self.now > recovered.max(since + TWO_STOPS_MS) {
            self.fail(format!(
                "two stops rest for {} ms: {:?}",
                self.now - since,
                self.resting
            ));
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
                after,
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
                let cmds = self
                    .bracket
                    .on_trigger_fill_leaving(&fill, Some(after), now);
                self.run(cmds);
                self.position_by_fill(px, at, tid, after)
            }
            Event::Hand { px, at, tid, after } => self.position_by_fill(px, at, tid, after),
            Event::Word { cloid, word } => match word {
                Word::Rests => self.bracket.on_order_open(cloid, now),
                word => self.bracket.on_order_final(cloid, word == Word::Over, now),
            },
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

    /// The position the newest fill left, as the desk hands it to the stop: an older one that
    /// arrives late is not news, and neither is one a snapshot already holds.
    fn position_by_fill(&mut self, px: Decimal, at: u64, tid: u64, after: Decimal) -> Vec<ExecCmd> {
        if self
            .newest_fill
            .is_none_or(|(t, id, _)| (at, tid) > (t, id))
        {
            self.newest_fill = Some((at, tid, after));
        }
        let Some((at, _, after)) = self.newest_fill else {
            return Vec::new();
        };
        if at <= self.last_taken {
            return Vec::new();
        }
        if self.grown_at.is_some_and(|grown| at >= grown) {
            self.grown_at = None;
        }
        self.bracket.on_position_by_fill(after, px, at, self.now)
    }

    /// The desk asks the exchange about the stops whose answer was lost.
    fn ask_unknown(&mut self) {
        if self.now < self.asked_at + 700 {
            return;
        }
        self.asked_at = self.now;
        for cloid in self.bracket.unknown_orders() {
            let under_way = self.to_exchange.iter().any(
                |(_, c, _)| matches!(c, ExecCmd::PlaceTrigger { cloid: id, .. } if *id == cloid),
            );
            if under_way || (self.rough && self.rng.chance(0.3)) {
                continue;
            }
            let word = if self.resting.iter().any(|r| r.cloid == cloid) {
                Word::Rests
            } else if self.taken.contains(&cloid) {
                Word::Over
            } else {
                Word::NeverArrived
            };
            self.words += 1;
            self.tell(Event::Word { cloid, word });
        }
        // An order the exchange denied is looked for among the open ones. (With reads on the order stream was deaf
        // when it landed: a read is the first to name it.)
        if self.reads.is_some() {
            return;
        }
        for cloid in self.bracket.late_orders() {
            if self.resting.iter().any(|r| r.cloid == cloid) {
                let word = Word::Rests;
                self.tell(Event::Word { cloid, word });
            }
        }
    }

    /// One more order of the stop the last session left is named: the newest says how large the part is, less what was
    /// closed of it since the restart. One for all of the position there was then makes it a stop on all of it.
    fn size_by(&mut self, order: (Cloid, u64), size: Decimal) {
        let (Some(left), Some(part)) = (self.left.as_mut(), self.part) else {
            return;
        };
        let newest = bracket::unfinished_moves(&[left.newest, order]);
        if newest.first().map(|(cloid, _)| *cloid) != Some(order.0) {
            return;
        }
        let size = size.max(left.rungs);
        let now = |was: Decimal| (was + size - left.size).max(Decimal::ZERO);
        self.part = (size < left.held).then_some(Part {
            least: now(part.least).min(self.position),
            most: now(part.most),
        });
        left.newest = order;
        left.size = size;
    }

    /// A read names the orders of the stop that the one at the start did not.
    fn name_the_rest(&mut self) {
        // the desk's position and the stop's are of one moment: no fill is between the two
        let told = |(_, e): &(u64, Event)| {
            matches!(
                e,
                Event::Fill { .. } | Event::Hand { .. } | Event::Account { .. }
            )
        };
        if self.unnamed.is_empty() || self.to_desk.iter().any(told) {
            return;
        }
        for (leg, placed) in std::mem::take(&mut self.unnamed) {
            if !self.resting.iter().any(|r| r.cloid == leg.cloid) {
                continue;
            }
            self.say(|| format!("desk: a read of the open orders names one more: {leg:?}"));
            let (position, entry, now) = (self.position, self.entry, self.now);
            let taken = self
                .bracket
                .adopt_another(&leg, placed, position, entry, false, now);
            let Some(cmds) = taken else {
                if self.bracket.is_active() {
                    self.fail(format!("the stop does not know its own order {leg:?}"));
                }
                continue;
            };
            self.named_later += 1;
            self.size_by((leg.cloid, placed), leg.sz);
            self.run(cmds);
        }
        // the levels as they were at the restart: the stop is where the last session asked for it
        let session = |r: &Resting| crate::parse_cloid(&r.cloid).map(|(engine, _, _)| engine);
        let asked_last = self
            .resting
            .iter()
            .find(|r| Some(r.cloid) == self.last_stop && session(r) != Some(self.engine_id));
        if let (Some(stop), false) = (asked_last.cloned(), self.levels_set) {
            if self.bracket.is_active() && self.bracket.config().stop_px != Some(to_f64(stop.px)) {
                self.fail(format!(
                    "the stop is not at the price asked for last: {stop:?}"
                ));
            }
        }
    }

    /// The desk reads the open orders: one of this stop that it does not claim is nobody's and is taken
    /// off, one whose fate it did not know is named to it.
    fn read_orders(&mut self) {
        let now = self.now;
        let read = self.reads.as_mut().is_some_and(|rng| rng.chance(0.2));
        // (on a healthy network an order is not left unnamed for longer than two stops may rest)
        let late = self.bracket.late_orders();
        let waits =
            !self.unnamed.is_empty() || self.resting.iter().any(|r| late.contains(&r.cloid));
        if self.reads.is_none() || !(read || (waits && !self.rough)) {
            return;
        }
        self.name_the_rest();
        let nobodys = |r: &&Resting| {
            now >= r.placed + ORPHAN_AFTER_MS
                && !self.bracket.claims(&r.cloid)
                && !self.unnamed.iter().any(|(leg, _)| leg.cloid == r.cloid)
        };
        let orphans: Vec<Cloid> = self
            .resting
            .iter()
            .filter(nobodys)
            .map(|r| r.cloid)
            .collect();
        for cloid in orphans {
            self.orphans += 1;
            self.say(|| {
                format!("desk: a read of the open orders names {cloid:?}, which is nobody's")
            });
            self.run(vec![ExecCmd::CancelByCloid {
                req_id: u64::MAX - self.orphans,
                coin: "xyz:FUZZ".into(),
                asset: 110_009,
                cloid,
            }]);
        }
        let mut doubted = self.bracket.unknown_orders();
        doubted.extend(self.bracket.late_orders());
        doubted.retain(|cloid| self.resting.iter().any(|r| r.cloid == *cloid));
        for cloid in doubted {
            self.say(|| format!("desk: a read of the open orders names {cloid:?}"));
            let cmds = self.bracket.on_order_open(cloid, now);
            self.run(cmds);
        }
    }

    /// A crowded minute: nothing is read of the account for 20 seconds, the network works. What
    /// rests then covers the position, from the fills alone.
    fn crowded_minute(&mut self) {
        let grown = self.grown_at.is_some();
        self.crowded = true;
        self.settle(20_000, false);
        self.crowded = false;
        let least = self.to_protect().0;
        if least.is_zero()
            || self.last_stop_refused()
            || self.bracket.snapshot().status == "rejected"
        {
            return;
        }
        let stops: Decimal = self
            .resting
            .iter()
            .filter(|r| r.tpsl == Tpsl::Sl)
            .map(|r| r.sz)
            .sum();
        if stops < least {
            self.fail(format!(
                "stops of {stops} for {least} of a position of {} with no read of the account",
                self.position
            ));
        }
        self.covered_by_fill += u64::from(grown && self.part.is_none());
    }

    /// The account as the exchange has it now. In a calm episode it is only sent once every fill
    /// under way has arrived; in a racy one it races the fills, and half of the time it arrives
    /// late (after fills and snapshots newer than it).
    fn account(&mut self) {
        if self.crowded {
            return;
        }
        let fills_under_way = self
            .to_desk
            .iter()
            .any(|(_, e)| matches!(e, Event::Fill { .. } | Event::Hand { .. }));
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

    /// The stop never means to protect less than the exchange holds (a fill counted twice, a read
    /// older than a fill), unless size was added and no fill or read has told of it yet. One on a
    /// part: never less than what is left of that part.
    fn check_not_short(&self) {
        if self.part.is_none() && self.grown_at.is_some() {
            return;
        }
        let (protected, least) = (self.desk_position(), self.to_protect().0);
        if protected < least {
            self.fail(format!(
                "the stop protects {protected} of {least}, the position is {} (a fill counted twice?)",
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
        self.levels_set = true;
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
        self.ask_unknown();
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
        self.levels_set = true;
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
            self.shrink_part();
        }
        self.say(|| format!("by hand: position {}", self.position));
        self.next_tid += 1;
        self.tell(Event::Hand {
            px: cents(self.mark),
            at: self.now,
            tid: self.next_tid,
            after: self.signed(),
        });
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

    /// The desk ends in the middle of what it was doing: a request under way still arrives or is
    /// lost, and nobody hears the answer.
    fn cut_off(&mut self) {
        self.say(|| "cut off".to_string());
        for (_, cmd, _) in std::mem::take(&mut self.to_exchange) {
            if self.rng.chance(0.7) {
                self.apply(&cmd);
                self.fire();
            }
            let lost = ExecResult::Rejected {
                kind: RejectKind::Transport,
                message: "connection lost".into(),
            };
            self.tell(Event::Answer(cmd.req_id(), lost));
        }
        if self.rng.chance(0.5) {
            self.stragglers.clear();
        }
        self.land_stragglers(u64::MAX);
    }

    /// Of several stop-losses that rest the desk keeps the one asked for last, as the exchange's
    /// orders tell it (`unfinished_moves`): the others are given back, to be taken off.
    fn one_stop_of(&mut self) -> Vec<Resting> {
        let stops: Vec<(Cloid, u64)> = self
            .resting
            .iter()
            .filter(|r| r.tpsl == Tpsl::Sl)
            .map(|r| (r.cloid, r.placed))
            .collect();
        let replaced: Vec<Cloid> = bracket::unfinished_moves(&stops)
            .into_iter()
            .flat_map(|(_, replaced)| replaced)
            .collect();
        let kept: Vec<Cloid> = stops
            .iter()
            .map(|(cloid, _)| *cloid)
            .filter(|cloid| !replaced.contains(cloid))
            .collect();
        if kept.len() != 1 {
            self.fail(format!(
                "a restart in the middle of a move leaves {} stops of one: {:?}",
                kept.len(),
                self.resting
            ));
        }
        let asked_last = self.last_stop.filter(|l| stops.iter().any(|s| s.0 == *l));
        if asked_last.is_some_and(|last| last != kept[0]) {
            self.fail(format!(
                "a restart keeps a stop that was moved: {:?}",
                self.resting
            ));
        }
        self.cut_moves += u64::from(!replaced.is_empty());
        self.last_stop = Some(kept[0]);
        let of = |r: &&Resting| replaced.contains(&r.cloid);
        self.resting.iter().filter(of).cloned().collect()
    }

    /// The desk is closed and started again, also in the middle of a move: the legs are adopted from
    /// the exchange, the trail is restored from what it remembered - onto the same side with a stop
    /// resting, or not at all.
    fn restart(&mut self) {
        if self.rng.chance(0.3) {
            self.cut_off();
        } else {
            self.settle(60_000, false);
        }
        if self.position.is_zero() || !self.resting.iter().any(|r| r.tpsl == Tpsl::Sl) {
            return;
        }
        self.restarts += 1;
        self.say(|| "restart".to_string());
        // what the old desk had not heard, the new one reads from the account
        self.to_desk.clear();
        self.grown_at = None;
        self.newest_fill = None;
        self.last_taken = self.now;
        if self.rng.chance(0.08) {
            // size added on the site while the desk is closed: the stop is on a part from now on
            let lots = Decimal::from(1 + self.rng.below(2_000)) * px::lot(SZD);
            let cost = self.entry * to_f64(self.position) + self.mark * to_f64(lots);
            self.position += lots;
            self.entry = cost / to_f64(self.position);
            self.say(|| format!("added while the desk is closed: {lots}"));
        }
        // A take-profit does not say whose place it took: only the newest of a single one, and none that
        // landed late, is what this test goes on with.
        let single = self.bracket.config().tp_ladder.is_empty();
        let newest = self.resting.iter().rposition(|r| r.tpsl == Tpsl::Tp);
        let newest = newest.map(|at| self.resting[at].cloid);
        let late = std::mem::take(&mut self.landed_late);
        self.resting.retain(|r| {
            r.tpsl == Tpsl::Sl || (!late.contains(&r.cloid) && (!single || Some(r.cloid) == newest))
        });
        let leg = |r: &Resting| AdoptedLeg {
            tpsl: r.tpsl,
            cloid: r.cloid,
            trigger_px: r.px,
            sz: r.sz,
        };
        let mut replaced: Vec<AdoptedLeg> = self.one_stop_of().iter().map(leg).collect();
        self.unnamed.clear();
        self.levels_set = false;
        if !replaced.is_empty() && self.reads.as_mut().is_some_and(|rng| rng.chance(0.5)) {
            // the first read names one of the orders of the move only, any one of them
            let stops = self.resting.iter().filter(|r| r.tpsl == Tpsl::Sl);
            let mut stops: Vec<(AdoptedLeg, u64)> = stops.map(|r| (leg(r), r.placed)).collect();
            let named = self
                .reads
                .as_mut()
                .map_or(0, |rng| rng.below(stops.len() as u64));
            stops.remove(named as usize);
            replaced = stops.iter().map(|(leg, _)| *leg).collect();
            self.unnamed = stops;
        }
        let kept = |l: &AdoptedLeg| !replaced.iter().any(|r| r.cloid == l.cloid);
        let legs: Vec<AdoptedLeg> = self.resting.iter().map(leg).filter(kept).collect();
        let before = legs
            .iter()
            .find(|l| l.tpsl == Tpsl::Sl)
            .map(|l| l.trigger_px);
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
        for order in self.resting.iter().filter(|r| r.tpsl == Tpsl::Sl) {
            if legs.iter().any(|l| l.cloid == order.cloid) {
                self.bracket.set_adopted_from(leg(order), order.placed);
            }
        }
        // (a stop smaller than the take-profits next to it is one whose resize was refused)
        let sum =
            |tpsl: Tpsl| -> Decimal { legs.iter().filter(|l| l.tpsl == tpsl).map(|l| l.sz).sum() };
        let whole = sum(Tpsl::Sl).max(sum(Tpsl::Tp)) >= self.position;
        if self.bracket.follows_account() != whole {
            self.fail(format!(
                "a stop on {} of the position does not say so after a restart",
                if whole { "all" } else { "a part" }
            ));
        }
        self.part = (!whole).then(|| {
            let size = self.desk_position();
            Part {
                least: size,
                most: size,
            }
        });
        self.parts += u64::from(!whole);
        let named = |r: &&Resting| r.tpsl == Tpsl::Sl && legs.iter().any(|l| l.cloid == r.cloid);
        self.left = self.resting.iter().find(named).map(|r| Left {
            newest: (r.cloid, r.placed),
            held: self.position,
            rungs: sum(Tpsl::Tp),
            size: sum(Tpsl::Sl).max(sum(Tpsl::Tp)),
        });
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
        if self.unnamed.is_empty() {
            let cmds = self.bracket.take_off_replaced(&replaced);
            self.run(cmds);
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
        self.calm_from = self.now;
        let end = self.now + ms;
        let mut quiet_from = self.commands;
        let mut quiet_at = self.now;
        while self.now < end {
            self.now += 250;
            self.deliver();
            self.read_orders();
            self.check_two_stops();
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
        // A stop on all of a position follows it, before a restart and after it. One on a part keeps
        // to what is left of the part, and is done with it: size added by hand is not its to protect.
        let protected = self.desk_position();
        let (least, most) = self.to_protect();
        if protected < least || protected > most {
            self.fail(format!(
                "the stop protects {protected}, not {least} to {most}, of a position of {}",
                self.position
            ));
        }
        if protected.is_zero() {
            if !self.resting.is_empty() || self.bracket.is_active() {
                self.fail(format!(
                    "position closed, yet {:?} rests and the stop is {}",
                    self.resting, snapshot.status
                ));
            }
            return;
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

fn episode(seed: u64, trace: bool, reads: bool) -> World {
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
        stragglers: Vec::new(),
        landed_late: std::collections::HashSet::new(),
        lates: 0,
        two_stops: None,
        calm_from: 0,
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
        newest_fill: None,
        crowded: false,
        covered_by_fill: 0,
        words: 0,
        taken: std::collections::HashSet::new(),
        stop_fired: None,
        part: None,
        parts: 0,
        closed_twice: 0,
        cut_moves: 0,
        asked_at: 0,
        reads: reads.then_some(Rng(!seed)),
        down_until: 0,
        orphans: 0,
        unnamed: Vec::new(),
        left: None,
        levels_set: false,
        named_later: 0,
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
            78..=82 => {
                world.by_hand();
                if step % 4 == 0 {
                    world.crowded_minute();
                }
            }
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
        world.read_orders();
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

/// An episode of the long run (`FUZZ_SCALE=100`) that reaches it, as a plain test. What the first one
/// found showed: a short of 2.738 has a stop and one take-profit; the user moves the stop, 0.302 is closed by
/// hand, the desk resizes both legs and the exchange refuses the take-profit's replacement
/// ("Invalid TP/SL price."): the old take-profit of 2.738 rests above the position of 2.436, the
/// only one, with the refusal raised. That is how the desk is built (a single take-profit is
/// replaced new first, like the stop, and a refused replacement leaves the old order), and the
/// settle accepts exactly that. The same sequence without the other noise is
/// `a_refused_take_profit_resize_leaves_the_old_one_alone_until_the_next_change` in the bracket's tests.
#[test]
fn seed_c84c72e3_old_single_take_profit_rests_above_the_position_after_a_refused_resize() {
    let world = episode(0xc84c_72e3_77a4_906f, false, false);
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
        episode(seed, true, false);
        episode(seed, true, true);
        return;
    }
    let episodes = EPISODES * scale();
    let first: u64 = std::env::var("FUZZ_FIRST_EPISODE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut tolerated_episodes = 0;
    let mut tolerated_seed = None;
    let (mut commands, mut proposals, mut rung_fills, mut restarts, mut closed) = (0, 0, 0, 0, 0);
    let (mut racy_snapshots, mut duplicate_fills) = (0, 0);
    let (mut be_moves, mut be_after_tp1) = (0, 0);
    let (mut covered_by_fill, mut words) = (0, 0);
    let (mut landed_late, mut parts, mut closed_twice, mut cut_moves) = (0, 0, 0, 0);
    let (mut named_later, mut orphans) = (0, 0);
    for i in first..first + episodes {
        let seed = 0x7A11_5EED ^ (i.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let world = episode(seed, false, i % 2 == 1);
        if world.tolerated.get() > 0 {
            tolerated_episodes += 1;
            tolerated_seed.get_or_insert(world.seed);
        }
        commands += world.commands;
        proposals += world.proposals;
        rung_fills += world.rung_fills;
        restarts += world.restarts;
        closed += u64::from(world.position.is_zero());
        racy_snapshots += world.racy_snapshots;
        duplicate_fills += world.duplicate_fills;
        be_moves += world.be_moves;
        be_after_tp1 += world.be_after_tp1;
        covered_by_fill += world.covered_by_fill;
        words += world.words;
        landed_late += world.lates;
        parts += world.parts;
        closed_twice += world.closed_twice;
        cut_moves += world.cut_moves;
        named_later += world.named_later;
        orphans += world.orphans;
    }
    println!(
        "protect fuzz: {episodes} episodes x {STEPS} steps, {commands} commands, {proposals} stop moves ({be_moves} Auto-BE, {be_after_tp1} of them after a take-profit), {rung_fills} take-profit fills, {restarts} restarts, {closed} positions closed, {racy_snapshots} snapshots with fills under way, {duplicate_fills} fills delivered twice, {covered_by_fill} additions covered with no read of the account, {words} lost answers asked about, {landed_late} orders landed after that, {cut_moves} restarts in the middle of a move of the stop ({named_later} orders of it named by a later read), {orphans} orders taken off as nobody's, {parts} stops on a part ({closed_twice} fills beyond it while two rested or a fill was not heard of), {tolerated_episodes} with an old take-profit left above the position by a refused resize (the first: {tolerated_seed:x?})"
    );
    // the episodes must actually exercise what they claim to
    // (an Auto-BE episode moves its stop once, a trailing one many times)
    assert!(proposals > episodes / 2 && rung_fills > episodes / 2 && restarts > episodes / 4);
    assert!(racy_snapshots > episodes / 10 && duplicate_fills > 0);
    assert!(be_moves > episodes / 10 && be_after_tp1 > 0);
    assert!(covered_by_fill > episodes / 10 && words > episodes / 10);
    assert!(named_later > episodes / 50);
    assert!(landed_late > episodes / 20 && cut_moves > episodes / 20 && parts > episodes / 10);
}
