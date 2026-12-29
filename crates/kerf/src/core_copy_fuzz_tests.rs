// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Random histories of one follower: two leaders that open, add, take off, turn and close, a person
//! who trades the same market by hand, and an exchange that fills orders whole or in part, refuses
//! them, loses its answers, tells of fills late, shows an old state, and a KERF that is killed and
//! started again. The exchange here keeps its own book of whose each coin is.
//!
//! In every history: an order that closes takes nothing but what was copied from its leader, so the
//! person's own is never touched and no close goes twice; and once the exchange answers again, the
//! copy stands where its leader does, for its share.
//!
//! A failure prints the seed of its history and the end of it.

use super::tests::{d, desk_with_book, held, limited, main_dex, stamped, stream_fill};
use super::*;

#[path = "core_copy_fuzz_review_tests.rs"]
mod review;

const HISTORIES: u64 = 5_000;
/// Rare histories out of longer runs, each of which once went wrong.
const FOUND: [u64; 10] = [
    5_929, 11_839, 12_124, 12_326, 21_904, 37_659, 114_217, 124_892, 235_234, 238_972,
];
const STEPS: usize = 40;
const COIN: &str = "SOAK2";
const MID: f64 = 24.6;
const LEADERS: [&str; 2] = [
    "0x00000000000000000000000000000000000000aa",
    "0x00000000000000000000000000000000000000bb",
];
/// What a follower opens of what its leader does.
const SHARE: Decimal = Decimal::from_parts(5, 0, 0, false, 1);

struct Rnd(u64);

impl Rnd {
    fn of(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % n
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.of(n) == 0
    }

    fn side(&mut self, size: Decimal) -> Decimal {
        if self.one_in(2) {
            size
        } else {
            -size
        }
    }
}

/// A fill of the account.
#[derive(Clone)]
struct Trade {
    tid: u64,
    time: u64,
    start: Decimal,
    size: Decimal,
    cloid: Option<Cloid>,
}

/// What an exchange may do besides: off in the histories every run goes through.
#[derive(Clone, Copy, Default)]
struct Harsh {
    /// the first state after a start is of a node that is seconds behind
    start_behind: bool,
    /// a state comes between the two trades of one order
    between_halves: bool,
}

/// How often the histories came to what they are about.
#[derive(Debug, Default)]
struct Seen {
    closes: u64,
    refused: u64,
    in_part: u64,
    lost: u64,
    said_unfilled: u64,
    restarts: u64,
    by_hand: u64,
    flattened: u64,
    exact: u64,
}

struct World<'a> {
    seed: u64,
    harsh: Harsh,
    rnd: Rnd,
    seen: &'a mut Seen,
    story: Vec<String>,
    core: &'a mut Core,
    sessions: u8,
    now: u64,

    // the exchange
    own: Decimal,
    copies: [Decimal; 2],
    /// the leader whose copy opened last
    newest: usize,
    trades: Vec<Trade>,
    /// how many of them were made before KERF was started last
    before_start: usize,

    // the leaders, and what the follower should hold of each when every order fills
    leaders: [Decimal; 2],
    want: [Decimal; 2],
    /// whether it did: an open that did not fill leaves the copy short of its leader
    exact: [bool; 2],

    // what is on its way to the desk
    executed: HashSet<u64>,
    /// the part of an open not executed yet that its leader still holds
    held_back: HashMap<u64, Decimal>,
    answers: Vec<(u64, ExecResult)>,
    untold: VecDeque<Trade>,
    told_last: Option<Cloid>,
    words: Vec<(u64, Cloid, Decimal)>,
    over_quota: bool,
}

fn world<'a>(seed: u64, seen: &'a mut Seen, core: &'a mut Core) -> World<'a> {
    start_anew(core);
    core.copied_before_done(); // (the exchange lists no fill)
    World {
        seed,
        harsh: Harsh::default(),
        rnd: Rnd(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1),
        seen,
        story: Vec::new(),
        core,
        sessions: 1,
        now: 1_000_000,
        own: Decimal::ZERO,
        copies: [Decimal::ZERO; 2],
        newest: 0,
        trades: Vec::new(),
        before_start: 0,
        leaders: [Decimal::ZERO; 2],
        want: [Decimal::ZERO; 2],
        exact: [true; 2],
        executed: HashSet::new(),
        held_back: HashMap::new(),
        answers: Vec::new(),
        untold: VecDeque::new(),
        told_last: None,
        words: Vec::new(),
        over_quota: false,
    }
}

/// The desk as KERF starts it, with the file it finds: nothing else of the session before is left.
/// (A new `Core` takes 25 ms, most of it for its HTTP client.)
fn start(core: &mut Core, position: Decimal, session: u8) {
    hl_engines::set_cloid_session(session);
    core.copy_book = CopyBook::default();
    core.copy_book.states.insert(String::new(), (Some(1), 1));
    core.day_ledger = DayLedger::default();
    core.fates = Default::default();
    core.fill_journal.clear();
    core.deferred.clear();
    core.flatten = None;
    core.limiter = ActionLimiter::new();
    let shown = (!position.is_zero()).then(|| held(COIN, &position.to_string()));
    core.live_positions = Vec::from_iter(shown);
}

/// The same with an empty file.
fn start_anew(core: &mut Core) {
    core.standing = crate::standing::StandingStore::in_memory();
    start(core, Decimal::ZERO, 1);
}

impl World<'_> {
    fn tell(&mut self, what: String) {
        let [a, b] = self.known();
        self.story.push(format!("{} {what} ({a}, {b})", self.now));
    }

    fn must(&self, holds: bool, what: &str) {
        if holds {
            return;
        }
        let from = self.story.len().saturating_sub(110);
        panic!(
            "seed {}: {what}\nown {}, copies {:?}, leaders {:?}, want {:?} ({:?})\nowed {:?}\non the way {:?}\nheld {:?}, position {:?}, waits for the list of fills {}, may send {}\n{}",
            self.seed,
            self.own,
            self.copies,
            self.leaders,
            self.want,
            self.exact,
            self.core.copy_book.owed,
            self.core.copy_book.unsettled,
            self.known(),
            self.core.copy_view(COIN),
            self.core.copied_waits(),
            self.core.copy_may_send(),
            self.story[from..].join("\n")
        );
    }

    fn position(&self) -> Decimal {
        self.own + self.copies[0] + self.copies[1]
    }

    /// What the desk takes for the copy of each leader.
    fn known(&self) -> [Decimal; 2] {
        LEADERS.map(|leader| {
            let closes = |is_buy| self.core.copied_closable(COIN, leader, is_buy);
            closes(false) - closes(true)
        })
    }

    // ----- the exchange -----

    fn trade(&mut self, size: Decimal, cloid: Option<Cloid>) {
        let start = self
            .trades
            .last()
            .map_or(Decimal::ZERO, |t| t.start + t.size);
        let trade = Trade {
            tid: self.trades.len() as u64 + 1,
            time: self.now,
            start,
            size,
            cloid,
        };
        self.trades.push(trade.clone());
        self.untold.push_back(trade);
    }

    /// The orders the desk has sent since: each is filled, refused or its answer lost, at once.
    fn execute(&mut self, faults: bool) {
        let waits: HashSet<u64> = self.core.deferred.iter().map(|o| o.cmd.req_id()).collect();
        let sent = self.core.copy_book.unsettled.iter();
        let mut sent: Vec<(u64, UnsettledCopy)> = sent
            .filter(|(id, _)| !self.executed.contains(id) && !waits.contains(id))
            .map(|(id, order)| (*id, order.clone()))
            .collect();
        sent.sort_by_key(|(id, _)| *id);
        for (id, order) in sent {
            self.executed.insert(id);
            self.fill(id, order, faults);
        }
    }

    fn fill(&mut self, id: u64, order: UnsettledCopy, faults: bool) {
        let of = order.why.leader.as_deref();
        let leader = LEADERS.iter().position(|l| Some(*l) == of).unwrap();
        let signed = |sz: Decimal| if order.is_buy { sz } else { -sz };
        let (position, copy) = (self.position(), self.copies[leader]);
        let mut size = order.sz;
        if order.reduce_only {
            // the exchange takes no more of it than the account holds
            let against = held::opposite(position, signed(size));
            size = size.min(if against {
                position.abs()
            } else {
                Decimal::ZERO
            });
            let of_copy = if held::opposite(copy, signed(order.sz)) {
                copy.abs()
            } else {
                Decimal::ZERO
            };
            self.seen.closes += 1;
            self.must(
                size <= of_copy,
                &format!("a close of {size} of {leader}: more than its copy"),
            );
        } else if held::opposite(position, signed(size)) {
            self.must(position == copy, "an open closes what is not its leader's");
        }
        let fate = if faults { self.rnd.of(14) } else { 0 };
        let part = (size * Decimal::from(self.rnd.of(4)) / Decimal::from(4)).round_dp(2);
        let filled = match fate {
            0..=6 | 11 => size,
            7 | 12 => part,
            _ => Decimal::ZERO,
        };
        self.tell(format!(
            "order {id} of {leader}: {} reduce {}, filled {filled}, fate {fate}",
            signed(order.sz),
            order.reduce_only
        ));
        if !filled.is_zero() {
            // one order may fill in two trades of one millisecond
            let first = if self.rnd.one_in(3) {
                (filled / Decimal::from(2)).round_dp(2)
            } else {
                Decimal::ZERO
            };
            for sz in [first, filled - first] {
                if !sz.is_zero() {
                    self.trade(signed(sz), Some(order.cloid));
                }
            }
            if !order.reduce_only && held::opposite(copy, signed(filled)) {
                self.exact[leader] = false; // (it closed what a debt was to close: less is opened)
            }
            self.copies[leader] += signed(filled);
            if !order.reduce_only {
                let left = self.held_back.remove(&id).unwrap_or(Decimal::ONE);
                self.want[leader] += signed(filled) * left;
                self.newest = leader;
            }
        }
        // (a turn whose close did not go through opens against what is left of the copy)
        let turned = held::opposite(self.leaders[leader], self.copies[leader]);
        if filled < order.sz && (!order.reduce_only || turned) {
            self.exact[leader] = false;
        }
        let reject = |kind, message: &str| ExecResult::Rejected {
            kind,
            message: message.into(),
        };
        let answer = match fate {
            0..=7 if filled.is_zero() => reject(RejectKind::NoLiquidity, "could not match"),
            0..=7 => ExecResult::Filled {
                oid: id,
                total_sz: filled,
                avg_px: d("24.6"),
            },
            8 => limited("HTTP 429"),
            9 => reject(RejectKind::NoLiquidity, "could not match"),
            10 => reject(RejectKind::Other, "something else"),
            _ => {
                self.seen.lost += 1;
                self.words.push((self.now, order.cloid, filled));
                reject(RejectKind::Transport, "no answer")
            }
        };
        match fate {
            7 => self.seen.in_part += 1,
            8..=10 => self.seen.refused += 1,
            _ => {}
        }
        self.answers.push((id, answer));
    }

    // ----- what reaches the desk -----

    fn next_fill(&mut self) {
        let Some(trade) = self.untold.pop_front() else {
            return;
        };
        let is_buy = trade.size.is_sign_positive();
        let sz = trade.size.abs().to_string();
        let mut fill = stream_fill(COIN, is_buy, &sz, trade.time, trade.cloid);
        fill.tid = trade.tid;
        self.core.incoming_start_position = Some(trade.start);
        self.core.copy_note_fill(&fill);
        self.told_last = trade.cloid;
        self.core.incoming_start_position = None;
        self.tell(format!("told of {} from {}", trade.size, trade.start));
    }

    fn next_answer(&mut self) {
        if self.answers.is_empty() {
            return;
        }
        let at = self.rnd.of(self.answers.len() as u64) as usize;
        let (id, answer) = self.answers.remove(at);
        self.core.copy_order_answered(id, &answer, self.now);
        self.tell(format!("answer to {id}"));
    }

    /// The exchange says what became of an order without an answer. A node that is behind may say
    /// that it does not know the order, and its fills come right after.
    fn next_word(&mut self) {
        let due = self.words.first().is_some_and(|w| self.now >= w.0 + 2_000);
        if !due || !self.answers.is_empty() {
            return;
        }
        let (_, cloid, filled) = self.words.remove(0);
        let coming = self.untold.iter().any(|t| t.cloid == Some(cloid));
        let behind = coming && self.rnd.one_in(2);
        let word = if behind { Decimal::ZERO } else { filled };
        self.tell(format!("the word on an order: {word} of {filled}"));
        self.core.copy_word(&cloid, word);
        if behind {
            self.seen.said_unfilled += 1;
            self.tell_all_fills();
        }
        // (the word is counted by the machine's clock, the rest of the history by its own)
        for owed in self.core.copy_book.owed.values_mut() {
            owed.not_before_ms = owed.not_before_ms.min(self.now + 500);
        }
    }

    fn tell_all_fills(&mut self) {
        while !self.untold.is_empty() {
            self.next_fill();
        }
    }

    /// A state of the account; now and then of a node that is seconds behind. (Not behind the
    /// start of KERF: a desk that has seen no fill has nothing to tell it by. The trades of one order
    /// are of one block: a state has all of them or none, and comes after both or before both.)
    fn state(&mut self, up_to_date: bool) {
        let next = self.untold.front();
        let half = next.is_some_and(|t| t.cloid.is_some() && t.cloid == self.told_last);
        if half && !self.harsh.between_halves {
            self.next_fill();
        }
        let mut szi = self.position();
        let recent = self.trades[self.before_start..].iter().rev().take(3);
        let recent: Vec<&Trade> = recent.filter(|t| t.time + 20_000 > self.now).collect();
        if !up_to_date && !recent.is_empty() && self.rnd.one_in(3) {
            let last = recent[self.rnd.of(recent.len() as u64) as usize];
            let mut block = self.trades.iter().filter(|t| t.cloid == last.cloid);
            szi = match last.cloid {
                Some(_) => block.next().unwrap().start,
                None => last.start,
            };
        }
        self.core.live_positions = vec![held(COIN, &szi.to_string())];
        let at = self.now;
        self.core.copy_note_state(&main_dex(), &stamped(at), at);
        self.tell(format!("state {szi}"));
    }

    fn tick(&mut self, faults: bool) {
        if !self.over_quota {
            self.core.limiter = ActionLimiter::new();
        }
        self.core.copy_tick(self.now);
        self.execute(faults);
    }

    // ----- what people do -----

    fn leader_trades(&mut self) {
        let leader = self.rnd.of(2) as usize;
        let held = self.leaders[leader];
        let size = if !held.is_zero() && self.rnd.one_in(3) {
            -held
        } else {
            let size = Decimal::from(1 + self.rnd.of(8));
            self.rnd.side(size)
        };
        let closed = if held::opposite(held, size) {
            held.abs().min(size.abs())
        } else {
            Decimal::ZERO
        };
        let part = if closed.is_zero() {
            0.0
        } else {
            to_f64(closed) / to_f64(held.abs())
        };
        let order = FollowOrder {
            order: CopyOrderParams {
                coin: COIN.into(),
                is_buy: size.is_sign_positive(),
                reduce_sz: part,
                open_sz: to_f64((size.abs() - closed) * SHARE),
                slippage_bps: 30.0,
                max_order_usd: None,
                max_position_usd: None,
                source: "test".into(),
            },
            leader: LEADERS[leader].into(),
            part,
        };
        self.leaders[leader] += size;
        if !closed.is_zero() {
            let left = Decimal::ONE - closed / held.abs();
            self.want[leader] *= left;
            // an open the rate guard still holds fills after this close
            for (id, order) in &self.core.copy_book.unsettled {
                let of = order.why.leader.as_deref() == Some(LEADERS[leader]);
                if of && !order.reduce_only && !self.executed.contains(id) {
                    *self.held_back.entry(*id).or_insert(Decimal::ONE) *= left;
                }
            }
        }
        self.tell(format!("leader {leader} trades {size} from {held}"));
        if !self.over_quota {
            self.core.limiter = ActionLimiter::new();
        }
        let answer = self.core.copy_follow(&order, self.now, false);
        self.tell(format!("{answer:?}"));
        self.execute(true);
    }

    /// The person trades: their own part goes first, then the copies, the one opened last at the end.
    fn person_trades(&mut self, size: Decimal) {
        // KERF hears of it in the order it was made, and none of its own orders waits for the guard
        self.tell_all_fills();
        self.seen.by_hand += 1;
        self.tell(format!("the person trades {size}"));
        self.trade(size, None);
        let mut left = size;
        let (first, last) = self.copies.split_at_mut(1);
        let (older, newer) = if self.newest == 0 {
            (&mut last[0], &mut first[0])
        } else {
            (&mut first[0], &mut last[0])
        };
        for part in [&mut self.own, older, newer] {
            if held::opposite(*part, left) {
                let taken = held::toward(left, part.abs().min(left.abs()));
                *part += taken;
                left -= taken;
            }
        }
        self.own += left;
        for leader in 0..2 {
            let copy = self.copies[leader];
            if held::within(self.want[leader], copy) != self.want[leader] {
                self.want[leader] = held::within(self.want[leader], copy);
            }
            // (a close owed meanwhile is made of what the person left)
            self.exact[leader] = false;
        }
        self.tell_all_fills();
    }

    /// FLATTEN ALL runs for a while; it closes everything, or cannot.
    fn flatten(&mut self) {
        if self.core.flatten.take().is_none() {
            let all = ApiRequest::FlattenAll { sell_spot: None };
            self.core.on_api(all).unwrap();
            self.core.deferred.clear();
            self.must(self.core.flatten.is_some(), "FLATTEN ALL runs");
            self.tell("FLATTEN ALL".into());
        } else if self.rnd.one_in(2) && !self.position().is_zero() {
            self.seen.flattened += 1;
            self.person_trades(-self.position());
        }
    }

    /// KERF is killed and started again with the file as it is. Its first moments know nothing of
    /// what was filled meanwhile.
    fn restart(&mut self) {
        self.seen.restarts += 1;
        self.sessions = self.sessions.wrapping_add(1).max(1);
        self.tell("a restart".into());
        self.before_start = self.trades.len();
        // (what waited for the rate guard is never sent)
        for (id, order) in &self.core.copy_book.unsettled {
            for (leader, name) in LEADERS.iter().enumerate() {
                if order.is_of(name) && !self.executed.contains(id) {
                    self.exact[leader] = false;
                }
            }
        }
        let mut position = self.position();
        if self.harsh.start_behind && self.rnd.one_in(2) {
            // (of before the last block, or the one before it)
            let back = 1 + self.rnd.of(2) as usize;
            let recent = self.trades.get(self.trades.len().saturating_sub(back));
            if let Some(last) = recent.filter(|t| t.time + 20_000 > self.now) {
                let same =
                    |t: &&Trade| t.tid == last.tid || t.cloid.is_some() && t.cloid == last.cloid;
                position = self.trades.iter().find(same).unwrap().start;
                self.tell(format!("the first state is behind: {position}"));
            }
        }
        start(self.core, position, self.sessions);
        self.executed.clear();
        self.held_back.clear();
        self.answers.clear();
        self.words.clear();
        self.untold.clear();
        self.over_quota = false;
        self.core.copied_restore();
        self.tick(true);
        self.must(
            self.core.copy_book.unsettled.is_empty(),
            "a close is sent before the fills of the time between are read",
        );
        let away = self.trades.iter().map(|trade| AwayFill {
            tid: trade.tid,
            time: trade.time,
            coin: COIN.into(),
            start: Some(trade.start),
            size: trade.size,
            cloid: trade.cloid.map(|cloid| cloid.to_hex()),
        });
        self.core.copied_while_away(away.collect());
        self.core.copied_before_done();
    }

    fn step(&mut self) {
        self.now += 50 + self.rnd.of(1_500);
        if self.answers.is_empty() && self.words.is_empty() && self.rnd.one_in(8) {
            self.now += self.rnd.of(40_000);
        }
        match self.rnd.of(20) {
            0..=4 => self.leader_trades(),
            5..=7 => self.next_fill(),
            8..=10 => self.next_answer(),
            11 | 12 => self.next_word(),
            13 | 14 => self.state(false),
            15 | 16 => self.tick(true),
            17 if self.core.deferred.is_empty() && self.core.flatten.is_none() => {
                let size = Decimal::from(1 + self.rnd.of(4));
                let size = match self.rnd.of(4) {
                    0 => -self.position(),
                    _ => self.rnd.side(size),
                };
                if !size.is_zero() {
                    self.person_trades(size);
                }
            }
            18 if self.rnd.one_in(2) => self.restart(),
            18 if self.core.deferred.is_empty() => self.flatten(),
            _ => {
                self.over_quota = !self.over_quota && self.rnd.one_in(2);
                if self.over_quota {
                    self.core.limiter.on_wallet_quota(now_ms());
                } else {
                    // what the guard held goes now
                    self.core.deferred.clear();
                    self.execute(true);
                }
                self.tell(format!("over the quota: {}", self.over_quota));
            }
        }
    }

    /// The exchange answers and the leaders are quiet: every close still owed is made.
    fn settle(&mut self) {
        self.tell("quiet".into());
        self.core.flatten = None;
        self.over_quota = false;
        self.core.deferred.clear();
        self.execute(false);
        for _ in 0..12 {
            if self.core.copy_book.owed.is_empty() && self.core.copy_book.unsettled.is_empty() {
                break;
            }
            self.now += 31_000;
            while !self.answers.is_empty() {
                self.next_answer();
            }
            while !self.words.is_empty() {
                self.next_word();
            }
            self.tell_all_fills();
            self.state(true);
            self.tick(false);
        }
        let book = &self.core.copy_book;
        self.must(
            book.owed.is_empty() && book.unsettled.is_empty(),
            "nothing is owed any more",
        );
        // under $10 the exchange takes no close but of the whole position
        let small = Decimal::from_f64_retain(10.0 / MID).unwrap();
        let tolerance = small + d("0.2");
        for leader in 0..2 {
            let copy = self.copies[leader];
            self.must(self.known()[leader] == copy, "the desk knows what is whose");
            let want = self.want[leader];
            self.must(
                !held::opposite(copy, self.leaders[leader]) || copy.abs() < small,
                "the copy stands against its leader",
            );
            if self.leaders[leader].is_zero() {
                self.must(copy.abs() < small, "the leader is flat, the copy is not");
            }
            self.must(
                copy.abs() <= want.abs() + tolerance,
                "the copy holds more than its leader's share",
            );
            if self.exact[leader] {
                self.seen.exact += 1;
                self.must(
                    copy.abs() >= want.abs() - tolerance,
                    "the copy holds less than its leader's share",
                );
            }
        }
    }
}

#[test]
fn no_history_takes_the_persons_own_or_leaves_a_copy_behind() {
    let mut seen = Seen::default();
    let mut core = desk_with_book(&[]);
    for seed in (1..=HISTORIES).chain(FOUND) {
        let mut world = world(seed, &mut seen, &mut core);
        for _ in 0..STEPS {
            world.step();
        }
        world.settle();
    }
    println!("{seen:?}");
    let often = [
        seen.closes,
        seen.refused,
        seen.in_part,
        seen.lost,
        seen.said_unfilled,
        seen.restarts,
        seen.by_hand,
        seen.flattened,
        seen.exact,
    ];
    assert!(often.iter().all(|n| *n >= 100), "{seen:?}");
}

/// The number `name` of the environment, or `usual`.
fn number(name: &str, usual: u64) -> u64 {
    let set = std::env::var(name).ok();
    set.map_or(usual, |n| n.parse().expect("a number"))
}

/// A long run, by hand: `KERF_COPY_HISTORIES` of them from `KERF_COPY_FROM` on, with
/// `KERF_COPY_HARSH` 1 (the first state after a start is behind), 2 (a state between the halves of
/// one order) or 3 (both). It counts the histories that go wrong, by what is wrong.
#[test]
#[ignore = "a long run, by hand"]
fn many_histories() {
    let from = number("KERF_COPY_FROM", 1);
    let histories = number("KERF_COPY_HISTORIES", 100_000);
    let harsh = number("KERF_COPY_HARSH", 0);
    let harsh = Harsh {
        start_behind: harsh & 1 > 0,
        between_halves: harsh & 2 > 0,
    };
    let mut seen = Seen::default();
    let mut core = desk_with_book(&[]);
    let mut wrong: std::collections::BTreeMap<String, Vec<u64>> = Default::default();
    for seed in from..from + histories {
        let run = std::panic::AssertUnwindSafe(|| {
            let mut world = world(seed, &mut seen, &mut core);
            world.harsh = harsh;
            for _ in 0..STEPS {
                world.step();
            }
            world.settle();
        });
        if let Err(why) = std::panic::catch_unwind(run) {
            let why = why.downcast_ref::<String>().cloned().unwrap_or_default();
            let line = why.lines().next().unwrap_or_default();
            let what = line.split_once(": ").map_or(line, |(_, what)| what);
            let what = what.replace(|c: char| c.is_ascii_digit(), "");
            wrong.entry(what).or_default().push(seed);
        }
    }
    eprintln!("RUN {histories} from {from}: {seen:?}");
    for (what, seeds) in &wrong {
        let first = &seeds[..seeds.len().min(8)];
        eprintln!("RUN {} x {what}: {first:?}", seeds.len());
    }
    assert!(wrong.is_empty());
}

/// A position that loses $10 a coin is closed bit by bit. The fills of one millisecond come in any
/// order, now and then one is lost and read much later; the states of the account come before the
/// fills or after them. The day's figure never has more than the loss; and while no fill is lost, it
/// has all of it at every moment.
#[test]
fn a_loss_is_counted_once_in_whatever_order_it_is_told() {
    struct Close {
        tid: u64,
        ms: u64,
        start: i64,
        size: i64,
    }
    let (mut early, mut late, mut lost) = (0, 0, 0);
    let mut core = desk_with_book(&[]);
    for seed in (1..=HISTORIES).chain(FOUND) {
        let mut rnd = Rnd(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
        let size = 4 + rnd.of(8) as i64;
        let long = rnd.one_in(2);
        let signed = |size: i64| Decimal::from(if long { size } else { -size });
        let loss = size as f64 * -10.0;
        start_anew(&mut core);
        let mut now = 1_000_000;
        let mut open = size;
        let mut closes = 0;
        let mut untold: Vec<Close> = Vec::new();
        let mut missed: Vec<Close> = Vec::new();
        let mut story = Vec::new();
        let mut gap = false;
        let state = |core: &mut Core, open: i64, now: u64| {
            let position = PositionView {
                upnl: Some(open as f64 * -10.0),
                ..held(COIN, &signed(open).to_string())
            };
            core.live_positions = Vec::from_iter((open > 0).then_some(position));
            core.copy_note_state(&main_dex(), &stamped(now), now);
        };
        state(&mut core, open, now);
        for step in 0..60 {
            if !rnd.one_in(3) {
                now += rnd.of(900);
            }
            // in the end every fill is read
            let end = step >= 30;
            let mut told = Vec::new();
            match if end { 2 } else { rnd.of(6) } {
                0 | 1 if open > 0 => {
                    // one order, its fills of one millisecond
                    now += 1;
                    for _ in 0..1 + rnd.of(3) {
                        let close = (1 + rnd.of(3) as i64).min(open);
                        if close > 0 {
                            closes += 1;
                            story.push(format!("{now} closed {close} of {open}"));
                            untold.push(Close {
                                tid: closes,
                                ms: now,
                                start: open,
                                size: close,
                            });
                            open -= close;
                        }
                    }
                }
                2 | 3 if !untold.is_empty() => {
                    let ms = untold[0].ms;
                    let together = untold.iter().filter(|t| t.ms == ms).count();
                    told = untold.drain(..together).collect();
                    for at in (1..told.len()).rev() {
                        told.swap(at, rnd.of(at as u64 + 1) as usize);
                    }
                    if !end && rnd.one_in(12) {
                        lost += 1;
                        gap = true;
                        story.push(format!("{now} a fill of {ms} is lost"));
                        missed.extend(told.pop());
                    }
                }
                2 | 3 if !missed.is_empty() => told = std::mem::take(&mut missed),
                _ => {
                    early += u64::from(!untold.is_empty());
                    // (a state of the fills' own millisecond has them all)
                    state(&mut core, open, now);
                    story.push(format!("{now} a state: {open}"));
                }
            }
            late += told.len() as u64;
            for Close {
                tid,
                ms,
                start,
                size,
            } in told
            {
                let mut fill = stream_fill(COIN, !long, &size.to_string(), ms, None);
                fill.tid = tid;
                core.incoming_start_position = Some(signed(start));
                core.day_ledger_fill(&fill, Some(size as f64 * -10.0), ms);
                core.copy_note_fill(&fill);
                core.incoming_start_position = None;
                story.push(format!("{now} told of {size} from {start} at {ms}"));
            }
            let total = core.day_pnl_view(now)["total_usd"].as_f64().unwrap();
            let all_told = untold.is_empty() && missed.is_empty();
            let holds = if !gap || all_told && end {
                (total - loss).abs() < 1e-6
            } else {
                total >= loss - 1e-6
            };
            assert!(
                holds,
                "seed {seed}: the day has {total}, not {loss}\n{:?}\n{}",
                core.copy_book.day_open,
                story.join("\n")
            );
        }
    }
    assert!(
        early >= 1_000 && late >= 1_000 && lost >= 100,
        "{early} {late} {lost}"
    );
}
