// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The laws every engine that works a person's order keeps, whatever it is shown: Smart Maker,
//! Ladder, Passive TWAP and the breakout entry against one simulated exchange that behaves, seen
//! through a feed that does not. The book an engine gets may have an empty side, be crossed or be
//! minutes old; answers and fills come late; requests are refused for minutes on end; the clock is
//! set back.
//!
//! 1. No order is sent, and none is left resting, at a price worse than the price limit.
//! 2. No more is bought than was asked for.
//! 3. Once an engine has ended, none of its orders is on the exchange (unless it said that its
//!    cancel was refused for good).
//! 4. A refused request is repeated after a pause that grows.
//! 5. A clock set back does not let an order live past its time, and an order that is called off
//!    ends.
//! 6. An order the person takes off alone leaves the exchange, and a take-profit taken off so is
//!    not sent again.
//! 7. A breakout entry that is told to cancel a second time does not wait out the pause of a
//!    refused cancel. (A Smart Maker does wait it out: the law is not asked of it.)
//!
//! `LAWS_EPISODES=200000 cargo test -p hl-engines laws_ -- --nocapture` runs that many episodes of
//! each engine (best with `--release`), from episode `FUZZ_FIRST_EPISODE` on; `LAWS_SEED=<n>` runs
//! one and prints what was sent.

use crate::breakout::{BreakoutEntry, Cross, EntryConfig, EntryState, EntryStyle};
use crate::fuzz_tests::{d, Exchange, Faults, MarketDef, Rng, Violations, MARKETS, NO_FAULTS};
use crate::ladder::{Ladder, LadderConfig, Profile};
use crate::maker_chase::{ChaseConfig, MakerChase, RepriceMode};
use crate::passive_twap::{AdaptiveSlice, PassiveTwap, SliceMode, TwapConfig};
use crate::smart_router::{RouterConfig, RouterVenue};
use crate::urgency::Urgency;
use crate::venue::Route;
use crate::{Cloid, ExecCmd, ExecResult, Fill, RejectKind, Tif, Timing};
use hl_core::book::L2Book;
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::px::{self, to_f64};
use rust_decimal::Decimal;
use std::collections::{BTreeMap, HashMap};

/// Where the engine's clock starts: far enough from zero to be set back for hours.
const EPOCH: u64 = 100_000_000;
const HOUR: u64 = 3_600_000;

enum Engine {
    Chase(Box<MakerChase>),
    Ladder(Box<Ladder>),
    Twap(Box<PassiveTwap>),
    Entry(Box<BreakoutEntry>),
}

macro_rules! each {
    ($engine:expr, $e:ident => $call:expr) => {
        match $engine {
            Engine::Chase($e) => $call,
            Engine::Ladder($e) => $call,
            Engine::Twap($e) => $call,
            Engine::Entry($e) => $call,
        }
    };
}

impl Engine {
    fn on_book(&mut self, book: &L2Book, now: u64) -> Vec<ExecCmd> {
        match self {
            Engine::Chase(e) => e.on_book(book, now),
            Engine::Ladder(e) => e.on_book(book, now),
            Engine::Twap(e) => e.on_book(book, now),
            Engine::Entry(e) => match (book.bids.first(), book.asks.first()) {
                (Some(b), Some(a)) => e.on_price(to_f64((b.px + a.px) / Decimal::TWO), now),
                _ => Vec::new(),
            },
        }
    }

    fn on_final(&mut self, cloid: &Cloid, filled: Decimal, now: u64) -> Vec<ExecCmd> {
        match self {
            Engine::Chase(e) => e.on_order_final(cloid, filled, now),
            Engine::Ladder(_) => Vec::new(),
            Engine::Twap(e) => e.on_order_final(cloid, filled, now),
            Engine::Entry(e) => e.on_order_final(cloid, filled, now),
        }
    }

    fn on_open(&mut self, cloid: &Cloid, now: u64) -> Vec<ExecCmd> {
        match self {
            Engine::Chase(e) => e.on_order_open(cloid, now),
            Engine::Ladder(_) => Vec::new(),
            Engine::Twap(e) => e.on_order_open(cloid, now),
            Engine::Entry(e) => e.on_order_open(cloid, now),
        }
    }

    fn unknown(&self) -> Vec<Cloid> {
        match self {
            Engine::Chase(e) => e.unknown_orders(),
            Engine::Ladder(_) => Vec::new(),
            Engine::Twap(e) => e.unknown_orders(),
            Engine::Entry(e) => e.unknown_orders(),
        }
    }

    fn call_off(&mut self, now: u64) -> Vec<ExecCmd> {
        match self {
            Engine::Chase(e) => e.cancel(now),
            Engine::Ladder(e) => e.cancel_all(now),
            Engine::Twap(e) => e.cancel(now),
            Engine::Entry(e) => e.cancel("canceled by the user", true, now),
        }
    }

    /// It said that an order of it may still rest: its cancel was refused for good.
    fn gave_up(&self) -> bool {
        match self {
            Engine::Chase(e) => e
                .snapshot()
                .events
                .iter()
                .any(|e| e.text.contains("may still rest")),
            Engine::Twap(e) => {
                let events = serde_json::to_string(&e.snapshot()).unwrap();
                events.contains("may still rest")
            }
            Engine::Entry(e) => e.reason().contains("could not be canceled"),
            Engine::Ladder(_) => false,
        }
    }
}

/// What the engine was given to do.
struct Task {
    is_buy: bool,
    /// the price its entries may not be worse than
    limit: Option<Decimal>,
    asked: Decimal,
    /// the longest an order may rest, once it is on the book
    rest_ms: Option<u64>,
    /// it must have ended by itself this long after the start
    ends_by_ms: Option<u64>,
}

enum Ev {
    Result(u64, ExecResult),
    Fill(Fill),
    Final(Cloid, Decimal),
}

struct Sim {
    seed: u64,
    rng: Rng,
    ex: Exchange,
    engine: Engine,
    task: Task,
    /// time as it passes, and how far the engine's clock has been set back
    now: u64,
    back: u64,
    /// fills, final statuses and answers on their way: each stream keeps its order
    queue: Vec<(u64, u64, Ev)>,
    seq: u64,
    late: bool,
    last_due: [u64; 2],
    refusing: Option<RejectKind>,
    /// requests sent while everything is refused, by what they ask for
    refused: BTreeMap<String, Vec<u64>>,
    orders_sent: u32,
    entries: HashMap<Cloid, u64>,
    bought: Decimal,
    old_book: Option<L2Book>,
    limit_moved_ms: Option<u64>,
    called_off: bool,
    /// how often the person takes an order off, by episode
    fidgets: f64,
    /// the commands being sent answer a press: the pauses are the engine's, not the person's
    by_hand: bool,
    /// a second press of cancel that has brought no cancel yet
    pressed_ms: Option<u64>,
    /// orders the person took off one by one, and which take-profits of the ladder they were
    taken_off: BTreeMap<u64, u64>,
    tps_off: Vec<usize>,
    /// it goes round in circles: the episode is over
    stuck: bool,
    faulty: bool,
    asked_ms: u64,
    trace: bool,
    v: Violations,
}

impl Sim {
    fn clock(&self) -> u64 {
        EPOCH + self.now - self.back
    }

    fn fail(&mut self, law: &'static str, text: String) {
        if self.trace {
            println!("{:>8} VIOLATION {law}: {text}", self.now);
        }
        self.v
            .add(law, format!("seed {} at {}: {text}", self.seed, self.now));
    }

    fn push(&mut self, stream: usize, ev: Ev) {
        let wait = if self.late { self.rng.below(600) } else { 0 };
        let due = (self.now + wait).max(self.last_due[stream]);
        self.last_due[stream] = due;
        self.seq += 1;
        self.queue.push((due, self.seq, ev));
    }

    fn worse(&self, at: Decimal) -> bool {
        self.task.limit.is_some_and(|limit| {
            if self.task.is_buy {
                at > limit
            } else {
                at < limit
            }
        })
    }

    fn entry(&mut self, cloid: Cloid, at: Decimal, reduce_only: bool) {
        if reduce_only {
            return;
        }
        self.entries.insert(cloid, self.now);
        if self.worse(at) {
            let limit = self.task.limit;
            self.fail(
                "sent past the price limit",
                format!("{at}, limit {limit:?}"),
            );
        }
    }

    fn send(&mut self, cmds: Vec<ExecCmd>) {
        for cmd in cmds {
            if self.trace {
                println!("{:>8} -> {cmd:?}", self.now);
            }
            match &cmd {
                ExecCmd::Place {
                    px,
                    cloid,
                    reduce_only,
                    ..
                }
                | ExecCmd::Modify {
                    px,
                    cloid,
                    reduce_only,
                    ..
                } => self.entry(*cloid, *px, *reduce_only),
                ExecCmd::PlaceBatch { orders, .. } => {
                    for o in orders {
                        self.entry(o.cloid, o.px, o.reduce_only);
                    }
                }
                _ => {}
            }
            if let ExecCmd::Place { cloid, sz, .. } = &cmd {
                if self.tp_of(cloid).is_some_and(|i| self.tps_off.contains(&i)) {
                    self.fail(
                        "a take-profit the person took off is sent again",
                        format!("{sz}"),
                    );
                }
            }
            if cmd.is_cancel() {
                self.pressed_ms = None;
            }
            if let Some(kind) = self.refusing {
                let what = match &cmd {
                    // a ladder has many at once, each with its own pauses
                    ExecCmd::Place {
                        reduce_only: true,
                        cloid,
                        ..
                    } => format!("take-profit {cloid:?}"),
                    ExecCmd::Place { tif: Tif::Ioc, .. } => "take".into(),
                    ExecCmd::CancelByCloid { cloid, .. } => format!("cancel of {cloid:?}"),
                    c if c.is_cancel() => "cancel".into(),
                    ExecCmd::Modify { .. } => "modify".into(),
                    _ => "place".into(),
                };
                if !self.by_hand {
                    self.refused.entry(what).or_default().push(self.now);
                }
                let one = ExecResult::Rejected {
                    kind,
                    message: "refused".into(),
                };
                let answer = match &cmd {
                    ExecCmd::PlaceBatch { orders, .. } if self.rng.chance(0.5) => {
                        ExecResult::Batch(vec![one; orders.len()])
                    }
                    _ => one,
                };
                self.push(0, Ev::Result(cmd.req_id(), answer));
                continue;
            }
            self.orders_sent += 1;
            let faults = if self.faulty {
                Faults {
                    transport: 0.05,
                    rate: 0.05,
                    ..NO_FAULTS
                }
            } else {
                NO_FAULTS
            };
            let (answer, fills) = self.ex.process(&cmd, &mut self.rng, &faults, self.now);
            if self.trace {
                println!("{:>8} <- {answer:?} {} fills", self.now, fills.len());
            }
            self.publish(fills);
            self.push(0, Ev::Result(cmd.req_id(), answer));
        }
    }

    /// Which take-profit of the ladder an order is.
    fn tp_of(&self, cloid: &Cloid) -> Option<usize> {
        match &self.engine {
            Engine::Ladder(ladder) => ladder.tp_index(cloid),
            _ => None,
        }
    }

    fn send_by_hand(&mut self, cmds: Vec<ExecCmd>) {
        self.by_hand = true;
        self.send(cmds);
        self.by_hand = false;
    }

    /// What the person does besides: cancels the whole thing, presses cancel again, takes one
    /// order off.
    fn person(&mut self) {
        if self.done() {
            return;
        }
        if self.rng.chance(if self.called_off { 0.1 } else { 0.002 }) {
            self.press_cancel();
        }
        if matches!(self.engine, Engine::Ladder(_)) && self.rng.chance(self.fidgets) {
            self.take_off();
        }
    }

    fn press_cancel(&mut self) {
        if self.trace {
            println!("{:>8} cancel is pressed", self.now);
        }
        let answers_due = self
            .queue
            .iter()
            .any(|(_, _, ev)| matches!(ev, Ev::Result(..)));
        let again = std::mem::replace(&mut self.called_off, true);
        let at = self.clock();
        let cmds = self.engine.call_off(at);
        if again && !answers_due && matches!(self.engine, Engine::Entry(_)) {
            self.pressed_ms.get_or_insert(self.now);
        }
        self.send_by_hand(cmds);
    }

    /// The `x` of one order that rests on the exchange, as the desk does it: through the ladder,
    /// and directly if the ladder has nothing to send.
    fn take_off(&mut self) {
        let at = self.clock();
        // a take-profit half of the time, if there is one
        let tps_only = self.rng.chance(0.5) && self.ex.orders.values().any(|o| o.reduce_only);
        let shown: Vec<_> = self
            .ex
            .orders
            .values()
            .filter(|o| o.reduce_only || !tps_only)
            .map(|o| (o.oid, o.cloid))
            .collect();
        if shown.is_empty() {
            return;
        }
        let (oid, cloid) = self.rng.pick(&shown);
        if self.trace {
            println!("{:>8} x on order {oid}", self.now);
        }
        let tp = self.tp_of(&cloid);
        let Engine::Ladder(ladder) = &mut self.engine else {
            return;
        };
        let cmds = ladder.cancel_order(oid, Some(cloid), at);
        self.tps_off.extend(tp);
        // a take-profit the ladder still counts leaves the book by the ladder's own cancels, also
        // when the direct one is refused or lost
        let counted = ladder.claimed_cloids().contains(&cloid) && tp.is_some();
        if !cmds.is_empty() || counted {
            self.taken_off.insert(oid, self.now);
        }
        if !cmds.is_empty() {
            self.send_by_hand(cmds);
        } else if self.refusing.is_none() && !(counted && self.rng.chance(0.5)) {
            let cancel = ExecCmd::Cancel {
                req_id: 0,
                coin: self.ex.def.coin.into(),
                asset: self.ex.spec.asset_id,
                oid,
            };
            let (_, fills) = self
                .ex
                .process(&cancel, &mut self.rng, &NO_FAULTS, self.now);
            self.publish(fills);
        }
    }

    /// The fills the exchange made and the orders that left its book.
    fn publish(&mut self, fills: Vec<Fill>) {
        for fill in fills {
            if fill.is_buy == self.task.is_buy {
                self.bought += fill.sz;
            }
            self.push(1, Ev::Fill(fill));
        }
        for (cloid, filled) in std::mem::take(&mut self.ex.ended) {
            self.push(1, Ev::Final(cloid, filled));
        }
    }

    fn deliver(&mut self) {
        for round in 0.. {
            if round == 500 {
                self.fail("answers a refusal at once, without end", String::new());
                self.stuck = true;
            }
            if self.stuck {
                return;
            }
            let next = self
                .queue
                .iter()
                .enumerate()
                .filter(|(_, (due, _, _))| *due <= self.now)
                .min_by_key(|(_, (due, seq, _))| (*due, *seq))
                .map(|(i, _)| i);
            let Some(i) = next else { return };
            let (_, _, ev) = self.queue.remove(i);
            let at = self.clock();
            let cmds = match ev {
                Ev::Result(req_id, answer) => {
                    each!(&mut self.engine, e => e.on_exec_result(req_id, answer, Timing::default(), at))
                }
                Ev::Fill(fill) => {
                    if self.trace {
                        println!("{:>8} fill {} @ {}", self.now, fill.sz, fill.px);
                    }
                    each!(&mut self.engine, e => e.on_fill(&fill, at))
                }
                Ev::Final(cloid, filled) => self.engine.on_final(&cloid, filled, at),
            };
            self.send(cmds);
        }
    }

    /// The book as the feed shows it.
    fn seen_book(&mut self, calm: bool) -> L2Book {
        let mut book = self.ex.l2(true);
        // the band of an order that must end by itself lies around the first book: a true one
        if calm || (self.orders_sent == 0 && self.task.ends_by_ms.is_some()) {
            return book;
        }
        match self.rng.below(12) {
            0 => book.bids.clear(),
            1 => book.asks.clear(),
            2 => {
                book.bids.clear();
                book.asks.clear();
            }
            3 => std::mem::swap(&mut book.bids, &mut book.asks),
            4 => {
                // one side far away: nobody is left near the price
                let far = self.rng.pick(&["0.5", "2"]);
                let side = if self.rng.chance(0.5) {
                    &mut book.bids
                } else {
                    &mut book.asks
                };
                for level in side.iter_mut() {
                    level.px = px::round_px(level.px * d(far), self.ex.def.szd, px::Round::Nearest);
                }
            }
            5 | 6 => {
                if let Some(old) = &self.old_book {
                    book = old.clone();
                }
            }
            _ => {
                if self.rng.chance(0.05) {
                    self.old_book = Some(book.clone());
                }
            }
        }
        book
    }

    /// What the desk does besides: it asks about orders whose fate is not known, and tells the
    /// engine about orders that a look at the open orders did not find.
    fn host(&mut self) {
        if self.now < self.asked_ms + 2_000 {
            return;
        }
        self.asked_ms = self.now;
        if !self.queue.is_empty() || self.refusing.is_some() {
            return;
        }
        let at = self.clock();
        for cloid in self.engine.unknown() {
            let cmds = match self.ex.status_of(&cloid) {
                None => self.engine.on_open(&cloid, at),
                Some(filled) => self.engine.on_final(&cloid, filled, at),
            };
            self.send(cmds);
        }
        for cloid in each!(&self.engine, e => e.resting_cloids()) {
            if self.queue.is_empty() && self.ex.status_of(&cloid).is_some() {
                let cmds = each!(&mut self.engine, e => e.on_order_gone(cloid, at));
                self.send(cmds);
            }
        }
    }

    fn step(&mut self, dt: u64, calm: bool) {
        self.now += dt;
        if self.stuck {
            return;
        }
        self.ex.move_market_p(&mut self.rng, 60.0, 0.03);
        let fills = self.ex.market_fills(&mut self.rng, self.now, 0.05);
        self.publish(fills);
        self.deliver();
        if !calm {
            self.person();
        }
        if self.rng.chance(0.7) {
            let book = self.seen_book(calm);
            let at = self.clock();
            let cmds = self.engine.on_book(&book, at);
            self.send(cmds);
        }
        let at = self.clock();
        let cmds = each!(&mut self.engine, e => e.on_tick(at));
        self.send(cmds);
        self.deliver();
        self.host();
        self.check();
    }

    fn check(&mut self) {
        if self.bought > self.task.asked {
            let text = format!("{} of {}", self.bought, self.task.asked);
            self.fail("bought more than was asked for", text);
            self.task.asked = Decimal::MAX;
        }
        if let (Some(rest_ms), false) = (self.task.rest_ms, self.faulty) {
            let old = self
                .ex
                .orders
                .values()
                .filter_map(|o| self.entries.get(&o.cloid))
                .any(|since| self.now > since + rest_ms + 5_000);
            if old {
                self.fail("rests past its time", format!("{rest_ms} ms"));
                self.task.rest_ms = None;
            }
        }
        let (now, orders) = (self.now, &self.ex.orders);
        self.taken_off.retain(|oid, _| orders.contains_key(oid));
        let rests = self
            .taken_off
            .iter()
            .find(|(_, since)| self.refusing.is_none() && now > **since + 60_000)
            .map(|(oid, _)| *oid);
        if let Some(oid) = rests {
            self.fail("an order the person took off still rests", oid.to_string());
            self.taken_off.clear();
        }
        if self.ex.orders.is_empty() || self.done() {
            self.pressed_ms = None;
        } else if self.pressed_ms.is_some_and(|at| self.now > at + 1_500) {
            self.fail(
                "a second press of cancel waits out the pause",
                String::new(),
            );
            self.pressed_ms = None;
        }
        // a limit that was drawn in: the order that rests past it is moved
        if let Some(moved) = self.limit_moved_ms {
            let past = self
                .ex
                .orders
                .values()
                .find(|o| !o.reduce_only && self.worse(o.px))
                .map(|o| o.px);
            match past {
                None => self.limit_moved_ms = None,
                Some(at) if self.refusing.is_none() && self.now > moved + 60_000 => {
                    let limit = self.task.limit;
                    self.fail(
                        "rests past the price limit",
                        format!("{at}, limit {limit:?}"),
                    );
                    self.limit_moved_ms = None;
                }
                Some(_) => {}
            }
        }
    }

    /// Two minutes in which the exchange refuses everything.
    fn refusals(&mut self) {
        let kind = self.rng.pick(&[
            RejectKind::RateLimited,
            RejectKind::Blocked,
            RejectKind::Other,
        ]);
        self.refusing = Some(kind);
        // a cancel is refused too: nothing can be taken off the book in time
        self.task.rest_ms = None;
        self.refused.clear();
        let until = self.now + 120_000;
        while self.now < until {
            self.step(200, false);
        }
        self.refusing = None;
        // the order could not be moved while its cancels were refused
        if let Some(moved) = self.limit_moved_ms.as_mut() {
            *moved = self.now;
        }
        for since in self.taken_off.values_mut() {
            *since = self.now;
        }
        for (what, at) in std::mem::take(&mut self.refused) {
            // 1.5 s, 3 s, 6 s and then every 8 s at the soonest is 17 in two minutes; a TWAP
            // tries to take each of its slices three times, and there is one every 10 s
            let twap = matches!(self.engine, Engine::Twap(_));
            let most = if twap && what == "take" { 46 } else { 25 };
            if at.len() > most {
                let text = format!("{what} x{} ({kind:?}), first {:?}", at.len(), &at[..8]);
                self.fail(
                    "a refused request is repeated without a growing pause",
                    text,
                );
            }
        }
    }

    fn set_back(&mut self) {
        let by = self.rng.pick(&[1_500, 30_000, HOUR]);
        self.back = (self.back + by).min(20 * HOUR);
        if self.trace {
            println!("{:>8} clock set back {by} ms", self.now);
        }
    }

    fn done(&self) -> bool {
        self.stuck || each!(&self.engine, e => e.is_terminal())
    }

    fn run(&mut self, first: Vec<ExecCmd>) {
        self.send(first);
        let steps = 40 + self.rng.below(160);
        let refusals_at = self.rng.chance(0.3).then(|| self.rng.below(steps));
        for i in 0..steps {
            if self.done() && self.queue.is_empty() {
                break;
            }
            let dt = self.rng.pick(&[50, 100, 250, 1_000, 1_000]);
            self.step(dt, false);
            if self.rng.chance(0.01) {
                self.set_back();
            }
            if self.rng.chance(0.02) {
                self.move_limit();
            }
            if refusals_at == Some(i) {
                self.refusals();
            }
        }
        // from here on the exchange answers and the feed shows its book
        self.faulty = false;
        if let Some(moved) = self.limit_moved_ms.as_mut() {
            *moved = self.now;
        }
        // orders of the bad stretch had their reasons to stay longer
        self.task.rest_ms = None;
        let own_end = self.task.ends_by_ms.filter(|_| self.rng.chance(0.5));
        if let Some(by) = own_end {
            let until = self.now + by;
            while !self.done() && self.now < until {
                self.step(500, true);
            }
            if !self.done() {
                self.fail("did not end when its time was over", format!("{by} ms"));
            }
        }
        for _ in 0..40 {
            self.step(500, true);
        }
        if self.rng.chance(0.3) {
            self.set_back();
        }
        self.press_cancel();
        if self.rng.chance(0.2) {
            self.refusals();
        }
        let until = self.now + 180_000;
        while !(self.done() && self.queue.is_empty()) && self.now < until {
            self.step(250, true);
        }
        if self.stuck {
            return;
        }
        if !self.done() {
            let text = each!(&self.engine, e => serde_json::to_string(&e.snapshot())).unwrap();
            self.fail(
                "does not end after it was called off",
                text[..400.min(text.len())].into(),
            );
        } else if !self.ex.orders.is_empty() && !self.engine.gave_up() {
            let left: Vec<_> = self.ex.orders.values().map(|o| (o.px, o.sz)).collect();
            self.fail("left an order on the exchange", format!("{left:?}"));
        }
        if let Engine::Entry(e) = &self.engine {
            if e.filled() != self.bought {
                let text = format!("{} of {}: {}", e.filled(), self.bought, e.reason());
                self.fail("the entry's word on what it filled is wrong", text);
            } else if !self.bought.is_zero() && !matches!(e.state(), EntryState::Filled) {
                let text = format!("{:?} {} of {}", e.state(), e.reason(), self.bought);
                if !self.engine.gave_up() {
                    self.fail("the entry says it did not fill, and it did", text);
                }
            }
        }
    }

    /// The person moves the limit of a Smart Maker.
    fn move_limit(&mut self) {
        let ticks = self.rng.range(-6, 12) as i32;
        let (bid, ask) = (self.ex.bid, self.ex.ask());
        let limit = if self.task.is_buy {
            self.ex.tick(ticks, bid)
        } else {
            self.ex.tick(-ticks, ask)
        };
        let Engine::Chase(chase) = &mut self.engine else {
            return;
        };
        if limit <= Decimal::ZERO {
            return;
        }
        chase.set_price_limit(Some(limit));
        self.task.limit = Some(limit);
        self.task.ends_by_ms = None;
        self.limit_moved_ms = Some(self.now);
        if self.trace {
            println!("{:>8} limit {limit}", self.now);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Chase,
    Ladder,
    Twap,
    Entry,
}

fn engine(
    kind: Kind,
    def: MarketDef,
    ex: &Exchange,
    rng: &mut Rng,
    late: bool,
) -> Option<(Engine, Task, Vec<ExecCmd>)> {
    let is_buy = rng.chance(0.5);
    let start = to_f64(ex.bid);
    let usd = rng.pick(&[15.0, 60.0, 400.0, 5_000.0]);
    let asked = px::round_sz(px::from_f64(usd / start), def.szd);
    let ticks = rng.range(-3, 40) as i32;
    let limit = if is_buy {
        ex.tick(ticks, ex.bid)
    } else {
        ex.tick(-ticks, ex.ask())
    };
    let mode = rng.pick(&[RepriceMode::Modify, RepriceMode::CancelReplace]);
    let bps = rng.pick(&[5.0, 50.0, 500.0]);
    Some(match kind {
        Kind::Chase => {
            let mut cfg = ChaseConfig::new(def.coin, is_buy, asked);
            cfg.price_limit = rng.chance(0.8).then_some(limit);
            cfg.max_chase_bps = bps;
            cfg.offset_ticks = rng.range(-1, 2) as i32;
            cfg.slice_sz = rng.chance(0.3).then(|| asked / Decimal::from(4));
            cfg.reprice_mode = mode;
            cfg.stealth = rng.chance(0.3);
            cfg.seed = rng.next();
            cfg.await_order_final = true;
            cfg.zero_overfill = late;
            cfg.urgency = rng
                .pick(&[Urgency::Passive, Urgency::Normal, Urgency::Urgent])
                .plan();
            if rng.chance(0.4) {
                cfg.urgency.take_after_ms = Some(rng.pick(&[5_000, 30_000]));
            }
            // at a limit, its own or the end of its band, it may wait for good
            let ends = cfg
                .urgency
                .take_after_ms
                .filter(|_| cfg.price_limit.is_none() && bps > 100.0)
                .map(|t| t + 120_000);
            let task = Task {
                is_buy,
                limit: cfg.price_limit,
                asked,
                rest_ms: None,
                ends_by_ms: ends,
            };
            let chase = MakerChase::new(42, cfg, ex.spec.clone(), EPOCH);
            (Engine::Chase(Box::new(chase)), task, Vec::new())
        }
        Kind::Ladder => {
            let sign = if is_buy { -1.0 } else { 1.0 };
            let near = start * (1.0 + sign * rng.pick(&[2.0, 10.0]) / 10_000.0);
            let far = start * (1.0 + sign * rng.pick(&[30.0, 120.0]) / 10_000.0);
            let cfg = LadderConfig {
                tif: Tif::Alo,
                coin: def.coin.into(),
                is_buy,
                total_usd: rng.pick(&[60.0, 500.0, 20_000.0]),
                orders: rng.range(2, 12) as u32,
                start_bps: 0.0,
                end_bps: 0.0,
                start_px: Some(near),
                end_px: Some(far),
                profile: rng.pick(&[Profile::Flat, Profile::Exponential, Profile::FrontLoaded]),
                skew: 2.0,
                tp_bps: rng.chance(0.8).then(|| rng.pick(&[3.0, 10.0, 30.0])),
                fee: FeeStamp::published(FeeTier::Growth),
            };
            let (ladder, cmds) = Ladder::new(42, cfg, ex.spec.clone(), &ex.l2(true), EPOCH).ok()?;
            let asked = cmds
                .iter()
                .filter_map(|c| match c {
                    ExecCmd::PlaceBatch { orders, .. } => Some(orders),
                    _ => None,
                })
                .flatten()
                .map(|o| o.sz)
                .sum();
            let round = if is_buy {
                px::Round::Up
            } else {
                px::Round::Down
            };
            let task = Task {
                is_buy,
                limit: Some(px::round_px(px::from_f64(near).round_dp(9), def.szd, round)),
                asked,
                rest_ms: None,
                ends_by_ms: None,
            };
            (Engine::Ladder(Box::new(ladder)), task, cmds)
        }
        Kind::Twap => {
            let mut quoting = RouterConfig::new(is_buy, asked);
            quoting.price_limit = rng.chance(0.7).then_some(limit);
            quoting.max_chase_bps = bps;
            quoting.reprice_mode = mode;
            quoting.await_order_final = true;
            quoting.zero_overfill = late;
            quoting.seed = rng.next();
            let duration_ms = rng.pick(&[60_000, 120_000, 300_000]);
            let cfg = TwapConfig {
                leave_rest: false,
                total_sz: asked,
                duration_ms,
                slice_interval_ms: rng.chance(0.5).then_some(10_000),
                randomize: rng.chance(0.5),
                mode: rng.pick(&[
                    SliceMode::Carry,
                    SliceMode::CatchUp,
                    SliceMode::StrictPassive,
                ]),
                seed: rng.next(),
                taker_fee: 0.00045,
                maker_fee: 0.00015,
                fee: FeeStamp::published(FeeTier::Standard),
                adaptive: rng.chance(0.5).then(AdaptiveSlice::default),
            };
            let route = Route::solo(def.coin);
            let venue = RouterVenue::new(
                &route.legs()[0],
                70,
                ex.spec.clone(),
                FeeStamp::published(FeeTier::Standard),
            )
            .unwrap();
            // its time stands still while the market is beyond the limit
            let ends = quoting
                .price_limit
                .is_none()
                .then_some(duration_ms + 300_000);
            let task = Task {
                is_buy,
                limit: quoting.price_limit,
                asked,
                rest_ms: None,
                ends_by_ms: ends,
            };
            let twap =
                PassiveTwap::new(7, cfg, quoting, vec![venue], def.szd, start, EPOCH).ok()?;
            (Engine::Twap(Box::new(twap)), task, Vec::new())
        }
        Kind::Entry => {
            let away = rng.pick(&[2, 5, 15]);
            let (level, cross) = if rng.chance(0.5) {
                (ex.tick(away, ex.bid), Cross::Up)
            } else {
                (ex.tick(-away, ex.bid), Cross::Down)
            };
            let mut cfg = EntryConfig::new(def.coin, is_buy, cross, level, asked);
            if rng.chance(0.8) {
                cfg.style = EntryStyle::Limit;
            }
            cfg.cap_bps = rng.pick(&[1.0, 5.0, 20.0]);
            cfg.rest_ms = rng.pick(&[2_000, 10_000, 30_000]);
            let rest_ms = Some(cfg.rest_ms);
            let entry = BreakoutEntry::new(9, cfg, ex.spec.clone(), start, EPOCH).ok()?;
            let task = Task {
                is_buy,
                limit: Some(entry.limit_px()),
                asked,
                rest_ms,
                ends_by_ms: None,
            };
            (Engine::Entry(Box::new(entry)), task, Vec::new())
        }
    })
}

fn episode(kind: Kind, seed: u64, trace: bool) -> Option<Violations> {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ kind as u64);
    let def = MARKETS[rng.below(MARKETS.len() as u64) as usize];
    let ex = Exchange::new(def, &mut rng);
    let late = rng.chance(0.5);
    let faulty = rng.chance(0.5);
    let fidgets = rng.pick(&[0.0, 0.02, 0.2]);
    let (engine, task, first) = engine(kind, def, &ex, &mut rng, late)?;
    let mut sim = Sim {
        seed,
        rng,
        ex,
        engine,
        task,
        now: 0,
        back: 0,
        queue: Vec::new(),
        seq: 0,
        late,
        last_due: [0; 2],
        refusing: None,
        refused: BTreeMap::new(),
        orders_sent: 0,
        entries: HashMap::new(),
        bought: Decimal::ZERO,
        old_book: None,
        limit_moved_ms: None,
        called_off: false,
        fidgets,
        by_hand: false,
        pressed_ms: None,
        taken_off: BTreeMap::new(),
        tps_off: Vec::new(),
        stuck: false,
        faulty,
        asked_ms: 0,
        trace,
        v: Violations::default(),
    };
    sim.run(first);
    (sim.orders_sent > 0).then_some(sim.v)
}

/// Runs the laws over one engine. Episodes in which it sent nothing prove nothing and are not
/// counted.
fn laws(kind: Kind) {
    if let Some(seed) = std::env::var("LAWS_SEED").ok().and_then(|s| s.parse().ok()) {
        episode(kind, seed, true);
        return;
    }
    let wanted: u64 = std::env::var("LAWS_EPISODES")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(150);
    let mut all = Violations::default();
    let first = crate::fuzz_tests::first_episode();
    let (mut counted, mut seed) = (0, first);
    while counted < wanted {
        assert!(
            seed - first < wanted * 20 + 1_000,
            "{kind:?} hardly ever sends an order"
        );
        if let Some(v) = episode(kind, seed, false) {
            counted += 1;
            all.merge(v);
        }
        seed += 1;
    }
    let report = all.report(&format!("laws / {kind:?}"), seed - first, counted, "tried");
    println!("{report}");
    assert!(all.by_kind.is_empty(), "{report}");
}

#[test]
fn laws_of_a_smart_maker() {
    laws(Kind::Chase);
}

#[test]
fn laws_of_a_ladder() {
    laws(Kind::Ladder);
}

#[test]
fn laws_of_a_passive_twap() {
    laws(Kind::Twap);
}

#[test]
fn laws_of_a_breakout_entry() {
    laws(Kind::Entry);
}
