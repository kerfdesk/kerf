// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test of the funding ledger against a model exchange.
//!
//! The model holds pairs with perp legs and positions nobody owns, settles funding on the whole
//! position of every coin at each hour, and delivers what the desk would see: the pairs' fills
//! late and out of step with the payments; each payment as a push, in a snapshot after a
//! reconnect and in the pages of a re-read, in any order, some pushes lost altogether; pairs that
//! leave the desk while they still hold a leg; restarts that keep only what was journaled.
//!
//! Checked on every booking: no payment is booked twice; the shares are exactly what the model's
//! own leg sizes at the settlement time give, and with the account's part they add up to the
//! payment. At the end of an episode every payment the exchange settled is in the journal. The
//! cross-check against `cumFunding.sinceOpen` asks for a re-read when a push was lost and reports
//! a difference only when the position was closed or flipped meanwhile.
//!
//! `FUZZ_SCALE` multiplies the episodes; `FUZZ_SEED=<n>` runs one episode.

use super::*;
use crate::fuzz_tests::{scale, Rng};
use std::collections::{HashMap, HashSet, VecDeque};

const HOUR: u64 = 3_600_000;
const COINS: [&str; 3] = ["BTC", "HYPE", "xyz:NVDA"];
/// How far behind its newest complete read the desk still tells payments apart.
const OVERLAP: u64 = 2 * HOUR;
const STEPS: usize = 600;

fn lots(rng: &mut Rng) -> Decimal {
    Decimal::new(rng.range(1, 400), 2)
}

fn usdc(x: Decimal) -> Decimal {
    x.round_dp_with_strategy(6, RoundingStrategy::MidpointAwayFromZero)
}

#[derive(Default)]
struct ModelPair {
    /// (time, signed change) per coin, in exchange order
    legs: HashMap<&'static str, Vec<(u64, Decimal)>>,
    /// the desk session that runs it
    session: u32,
    released_ms: Option<u64>,
}

impl ModelPair {
    fn size_at(&self, coin: &str, time: u64) -> Decimal {
        if self.released_ms.is_some_and(|r| time >= r) {
            return Decimal::ZERO;
        }
        self.legs
            .get(coin)
            .into_iter()
            .flatten()
            .filter(|(at, _)| *at <= time)
            .map(|(_, c)| *c)
            .sum()
    }

    fn size(&self, coin: &str) -> Decimal {
        self.legs
            .get(coin)
            .into_iter()
            .flatten()
            .map(|(_, c)| *c)
            .sum()
    }
}

/// What an episode exercised.
#[derive(Default)]
struct Tally {
    booked: u64,
    shared: u64,
    rereads: u64,
    differs: u64,
}

struct Model {
    seed: u64,
    rng: Rng,
    now: u64,
    session: u32,
    pairs: HashMap<u32, ModelPair>,
    next_pair: u32,
    /// positions of the account no pair of the running session owns
    outside: HashMap<&'static str, Decimal>,
    /// every payment the exchange settled, oldest first
    settled: Vec<FundingPayment>,
    /// what the position of each coin received since it opened
    since_open: HashMap<&'static str, Decimal>,
    /// the position was flat or flipped since the last comparison
    reopened: HashSet<&'static str>,
    /// fills on their way to the desk: (pair, coin, change, exchange time)
    fills: VecDeque<(u32, &'static str, Decimal, u64)>,
    /// payments on their way: (steps left, payment)
    pushes: Vec<(u32, FundingPayment)>,
    ledger: FundingLedger,
    journal: HashMap<FundingKey, BookedFunding>,
    /// the first payment time the journal must hold
    book_from: u64,
    /// every payment up to here has been journaled
    through: u64,
    tally: Tally,
}

impl Model {
    fn new(seed: u64) -> Model {
        let start = 500 * HOUR + 17 * 60_000;
        Model {
            seed,
            rng: Rng(seed),
            now: start,
            session: 1,
            pairs: HashMap::new(),
            next_pair: 1,
            outside: HashMap::new(),
            settled: Vec::new(),
            since_open: HashMap::new(),
            reopened: HashSet::new(),
            fills: VecDeque::new(),
            pushes: Vec::new(),
            ledger: FundingLedger::new(start),
            journal: HashMap::new(),
            book_from: start,
            through: start,
            tally: Tally::default(),
        }
    }

    fn net(&self, coin: &str) -> Decimal {
        self.outside.get(coin).copied().unwrap_or_default()
            + self.pairs.values().map(|p| p.size(coin)).sum::<Decimal>()
    }

    /// A trade of the account on `coin`: the exchange's running total starts over when the
    /// position closes or flips.
    fn traded(&mut self, coin: &'static str, before: Decimal) {
        let after = self.net(coin);
        let flipped = !before.is_zero() && before.is_sign_positive() != after.is_sign_positive();
        if after.is_zero() || flipped {
            self.since_open.remove(coin);
            self.reopened.insert(coin);
        }
        self.ledger.position_changed(coin);
    }

    fn pair_fill(&mut self) {
        let alive: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.session == self.session && p.released_ms.is_none())
            .map(|(id, _)| *id)
            .collect();
        if alive.is_empty() {
            return;
        }
        let id = alive[self.rng.below(alive.len() as u64) as usize];
        let coin = self.rng.pick(&COINS);
        let held = self.pairs[&id].size(coin);
        let change = if !held.is_zero() && self.rng.chance(0.35) {
            -held // the leg closes
        } else if self.rng.chance(0.5) {
            lots(&mut self.rng)
        } else {
            -lots(&mut self.rng)
        };
        let before = self.net(coin);
        let now = self.now;
        if let Some(pair) = self.pairs.get_mut(&id) {
            pair.legs.entry(coin).or_default().push((now, change));
        }
        self.fills.push_back((id, coin, change, now));
        self.traded(coin, before);
    }

    fn outside_fill(&mut self) {
        let coin = self.rng.pick(&COINS);
        let before = self.net(coin);
        let held = self.outside.get(coin).copied().unwrap_or_default();
        let change = if !held.is_zero() && self.rng.chance(0.3) {
            -held
        } else if self.rng.chance(0.5) {
            lots(&mut self.rng)
        } else {
            -lots(&mut self.rng)
        };
        *self.outside.entry(coin).or_default() += change;
        self.traded(coin, before);
    }

    /// The pair leaves the desk with whatever it holds: the position stays on the account.
    /// `told`: the running desk hears of it (a restarted one never knew the pair).
    fn release(&mut self, id: u32, told: bool) {
        let now = self.now;
        let Some(pair) = self.pairs.get_mut(&id) else {
            return;
        };
        if pair.released_ms.is_some() {
            return;
        }
        pair.released_ms = Some(now);
        for coin in COINS {
            let size = pair.size(coin);
            if !size.is_zero() {
                *self.outside.entry(coin).or_default() += size;
                pair.legs.entry(coin).or_default().push((now, -size));
            }
        }
        if told {
            self.ledger.release_pair(id, now);
        }
    }

    /// The clock moves; every hour boundary on the way settles funding on every open position.
    fn advance(&mut self) {
        let target = self.now + self.rng.range(60_000, 25 * 60_000) as u64;
        let mut boundary = (self.now / HOUR + 1) * HOUR;
        while boundary <= target {
            let time = boundary + self.rng.range(0, 90) as u64;
            for coin in COINS {
                let szi = self.net(coin);
                if szi.is_zero() {
                    continue;
                }
                let rate = Decimal::new(self.rng.range(-400, 900), 8);
                let px = Decimal::new(self.rng.range(500, 9_000_000), 2);
                let payment = FundingPayment {
                    time,
                    coin: coin.to_string(),
                    usdc: usdc(-szi * px * rate),
                    szi,
                    funding_rate: rate,
                };
                *self.since_open.entry(coin).or_default() += payment.usdc;
                self.settled.push(payment.clone());
                // the push: sometimes twice, sometimes never
                if self.rng.chance(0.85) {
                    let delay = self.rng.below(4) as u32;
                    self.pushes.push((delay, payment.clone()));
                    if self.rng.chance(0.3) {
                        let delay = self.rng.below(6) as u32;
                        self.pushes.push((delay, payment));
                    }
                }
            }
            boundary += HOUR;
        }
        // a settlement's few milliseconds past the hour never pass the clock
        self.now = target.max(self.settled.last().map_or(0, |p| p.time + 1));
    }

    /// What the model says each pair of the running session owns of a payment.
    fn expected(&self, payment: &FundingPayment) -> Vec<(u32, Decimal)> {
        if payment.usdc.is_zero() {
            return Vec::new();
        }
        let mut claims: Vec<(u32, Decimal)> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.session == self.session)
            .map(|(id, p)| (*id, p.size_at(&payment.coin, payment.time)))
            .filter(|(_, size)| !size.is_zero())
            .collect();
        claims.sort_by_key(|(id, _)| *id);
        let mut shares: Vec<(u32, Decimal, Decimal)> = claims
            .iter()
            .map(|(id, size)| (*id, *size, usdc(payment.usdc * size / payment.szi)))
            .collect();
        if claims.iter().map(|(_, s)| *s).sum::<Decimal>() == payment.szi {
            let rest = payment.usdc - shares.iter().map(|s| s.2).sum::<Decimal>();
            if let Some(largest) = shares.iter_mut().max_by_key(|s| s.1.abs()) {
                largest.2 += rest;
            }
        }
        shares.into_iter().map(|(id, _, usdc)| (id, usdc)).collect()
    }

    /// Books what the fill stream has passed, then moves the mark of what is safely journaled.
    fn journal_booked(&mut self, read_through: Option<u64>) {
        let seed = self.seed;
        // every fill up to the oldest one still on its way has been delivered
        let watermark = self
            .fills
            .front()
            .map_or(self.now, |f| f.3.saturating_sub(1));
        for booked in self.ledger.settle(watermark) {
            let key = booked.payment.key();
            assert!(
                !self.journal.contains_key(&key),
                "seed {seed}: {key:?} booked twice"
            );
            assert!(
                self.settled.contains(&booked.payment),
                "seed {seed}: booked a payment the exchange never settled: {booked:?}"
            );
            let got: Vec<(u32, Decimal)> = booked.shares.iter().map(|s| (s.pair, s.usdc)).collect();
            assert_eq!(
                got,
                self.expected(&booked.payment),
                "seed {seed}: shares of {:?}",
                booked.payment
            );
            let total: Decimal = booked.shares.iter().map(|s| s.usdc).sum();
            assert_eq!(
                total + booked.account_usdc(),
                booked.payment.usdc,
                "seed {seed}: shares do not add up"
            );
            self.tally.booked += 1;
            self.tally.shared += u64::from(!booked.shares.is_empty());
            self.journal.insert(key, booked);
        }
        if let Some(read) = read_through {
            // a payment still waiting for its fills is not journaled yet: a restart must read it again
            let safe = match self.ledger.oldest_pending_ms() {
                Some(oldest) => read.min(oldest.saturating_sub(1)),
                None => read,
            };
            self.through = self.through.max(safe);
            self.ledger
                .raise_floor(self.through.saturating_sub(OVERLAP));
        }
    }

    fn deliver(&mut self) {
        for _ in 0..self.rng.below(4) {
            let Some((pair, coin, change, time)) = self.fills.pop_front() else {
                break;
            };
            self.ledger.on_pair_fill(pair, coin, change, time);
        }
        let mut due = Vec::new();
        self.pushes.retain_mut(|(left, payment)| {
            if *left == 0 {
                due.push(payment.clone());
                false
            } else {
                *left -= 1;
                true
            }
        });
        if self.rng.chance(0.5) {
            due.reverse();
        }
        for payment in due {
            self.ledger.offer(payment);
        }
        self.journal_booked(None);
    }

    /// The pages of `userFunding` from the floor on: every payment the exchange has, again.
    fn read_history(&mut self) {
        let floor = self.ledger.floor_ms();
        let rows: Vec<FundingPayment> = self
            .settled
            .iter()
            .filter(|p| p.time >= floor)
            .cloned()
            .collect();
        for payment in rows {
            self.ledger.offer(payment);
        }
        self.journal_booked(Some(self.now));
    }

    /// The snapshot after a reconnect: the newest 100 rows.
    fn snapshot(&mut self) {
        let rows: Vec<FundingPayment> = self.settled.iter().rev().take(100).cloned().collect();
        for payment in rows {
            self.ledger.offer(payment);
        }
        self.journal_booked(None);
    }

    /// A new desk on the same journal: no pair of the old one is known to it, and what the old
    /// one had not journaled is read again.
    fn restart(&mut self) {
        let ids: Vec<u32> = self.pairs.keys().copied().collect();
        for id in ids {
            self.release(id, false);
        }
        self.fills.clear();
        self.pushes.clear();
        self.reopened.clear();
        self.session += 1;
        let floor = self.through.saturating_sub(OVERLAP).max(self.book_from);
        self.ledger = FundingLedger::new(floor);
        for (time, coin) in self.journal.keys() {
            self.ledger.remember(*time, coin);
        }
        self.read_history();
    }

    fn cross_check(&mut self) {
        let seed = self.seed;
        let coin = self.rng.pick(&COINS);
        if self.net(coin).is_zero() {
            self.ledger.retain_tracks(|c| c != coin);
            self.reopened.remove(coin);
            return;
        }
        let received = self.since_open.get(coin).copied().unwrap_or_default();
        // the host's clock runs with the exchange's here
        match self.ledger.cross_check(coin, received, self.now, self.now) {
            CrossCheck::Agrees => {
                self.reopened.remove(coin);
            }
            CrossCheck::Waiting => {}
            CrossCheck::Reread { from_ms } => {
                assert!(from_ms <= self.now, "seed {seed}");
                self.tally.rereads += 1;
                self.read_history();
                self.ledger.reread_done(true);
            }
            CrossCheck::Differs {
                position_changed, ..
            } => {
                assert!(
                    self.reopened.remove(coin) && position_changed,
                    "seed {seed}: {coin} differs from the exchange with every payment read"
                );
                self.tally.differs += 1;
            }
        }
    }
}

fn episode(seed: u64) -> Tally {
    let mut model = Model::new(seed);
    for _ in 0..STEPS {
        match model.rng.below(100) {
            0..=24 => model.advance(),
            25..=44 => model.pair_fill(),
            45..=52 => model.outside_fill(),
            53..=58 => {
                let id = model.next_pair;
                model.next_pair += 1;
                model.pairs.insert(
                    id,
                    ModelPair {
                        session: model.session,
                        ..ModelPair::default()
                    },
                );
            }
            59..=61 => {
                let mut ids: Vec<u32> = model
                    .pairs
                    .iter()
                    .filter(|(_, p)| p.session == model.session)
                    .map(|(id, _)| *id)
                    .collect();
                ids.sort_unstable();
                if !ids.is_empty() {
                    let id = ids[model.rng.below(ids.len() as u64) as usize];
                    model.release(id, true);
                }
            }
            62..=66 => model.read_history(),
            67..=70 => model.snapshot(),
            71..=72 => model.restart(),
            73..=84 => model.cross_check(),
            _ => {}
        }
        model.deliver();
    }
    // the stream catches up, then one last read: nothing the exchange settled is missing
    while !model.fills.is_empty() || !model.pushes.is_empty() {
        model.deliver();
    }
    model.advance();
    model.read_history();
    assert_eq!(model.ledger.pending(), 0, "seed {seed}");
    let due: Vec<&FundingPayment> = model
        .settled
        .iter()
        .filter(|p| p.time >= model.book_from)
        .collect();
    for payment in &due {
        assert!(
            model.journal.contains_key(&payment.key()),
            "seed {seed}: {payment:?} was never booked"
        );
    }
    assert_eq!(model.journal.len(), due.len(), "seed {seed}");
    model.tally
}

#[test]
fn funding_ledger_fuzz() {
    let one = std::env::var("FUZZ_SEED")
        .ok()
        .and_then(|s| s.parse::<u64>().ok());
    let seeds: Vec<u64> = match one {
        Some(seed) => vec![seed],
        None => (1..=60 * scale()).collect(),
    };
    let mut total = Tally::default();
    for seed in &seeds {
        let tally = episode(*seed);
        total.booked += tally.booked;
        total.shared += tally.shared;
        total.rereads += tally.rereads;
        total.differs += tally.differs;
    }
    eprintln!(
        "funding ledger fuzz: {} episodes, {} steps, {} payments booked ({} split between pairs), {} re-reads asked by the cross-check, {} differences after a position reopened",
        seeds.len(),
        seeds.len() * STEPS,
        total.booked,
        total.shared,
        total.rereads,
        total.differs
    );
    if one.is_none() {
        assert!(
            total.booked > 2_000 && total.shared > 500 && total.rereads > 10,
            "the run exercised too little"
        );
    }
}
