// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test of the breakout entry against a simulated host and exchange.
//!
//! An episode arms one entry (any side, direction, order style, cap, expiry, stop, Max Risk) and
//! walks a price around its level for a few hundred steps: drifts, single-tick spikes through the
//! level, stale stretches (the host holds the entry while the price moves unseen), stretches
//! where the host would refuse new exposure, level moves, user cancels and kill switches, and
//! restarts (the entry is rebuilt from what was saved, under a new id). The exchange answers late,
//! fills before or after its answer, repeats fills, fills in part, refuses (margin, rate limit),
//! loses requests on the network (the order may or may not have landed), refuses cancels, and
//! takes resting orders off the book by itself.
//!
//! Checked after every engine call:
//! * at most one order per entry, ever, across restarts; never one from an entry that had fired
//!   before a restart;
//! * the order is priced from the level: never beyond the cap, whatever the price of the moment;
//! * an order goes out only on a reading that confirms the cross by the documented rule (counted
//!   independently here), never while held, refused, canceled, expired or unchecked after a
//!   restart, and never from a clock tick;
//! * a confirmed cross with nothing against it does fire (or ends the entry with a reason);
//! * an entry restored with the price through its level ends as missed without an order;
//! * what would be saved changes only together with the dirty flag, and the fired state is
//!   flagged for saving in the very call that returns the order;
//! * the only other command is a cancel of the entry's own order; a finished entry sends nothing;
//! * every fill the exchange made is within the cap; the entry's filled size never exceeds its
//!   order;
//! * every episode ends: after a final cancel the entry reaches a final state, with nothing left
//!   resting unless it said its cancel could not be done.
//!
//! `FUZZ_SCALE` multiplies the episodes; `FUZZ_REPLAY=<hex seed> FUZZ_MODE=breakout` replays one
//! with a trace.

use super::*;
use crate::fuzz_tests::{first_episode, scale, trace_seed, Rng};
use std::collections::HashMap;

const EPISODES: u64 = 600;
const STEPS: u64 = 260;

struct BookOrder {
    is_buy: bool,
    px: Decimal,
    left: Decimal,
    filled: Decimal,
    resting: bool,
}

enum Late {
    Answer(u64, ExecResult),
    Fill(Fill),
    Final(Cloid, Decimal),
    Gone(Cloid),
}

struct Sim {
    seed: u64,
    rng: Rng,
    trace: bool,
    now: u64,
    spec: MarketSpec,
    entry: BreakoutEntry,
    /// the true market price (the readings are this, or a spike)
    price: f64,
    drift: f64,
    held_until: Option<u64>,
    refused_until: Option<u64>,
    book: HashMap<Cloid, BookOrder>,
    late: Vec<(u64, Late)>,
    next_tid: u64,
    next_id: u32,
    /// what the host has on disk
    stored: Option<String>,
    /// orders sent over the whole life of the entry, restarts included
    orders: u32,
    fired_before_restart: bool,
    stopped: bool,
    /// the confirmation rule, counted here from the readings the entry was given
    run: Option<(u64, u64, u32)>,
    /// restored and not yet shown a live price
    unchecked: bool,
    cap_violations: u32,
    steps: u64,
}

fn spec_for(rng: &mut Rng) -> (MarketSpec, f64) {
    let (coin, sz_decimals, price) = rng.pick(&[
        ("BTC", 5u32, 64_250.0),
        ("ETH", 4, 3_120.5),
        ("xyz:NVDA", 3, 128.44),
        ("HYPE", 2, 38.215),
        ("DOGE", 0, 0.16234),
    ]);
    (
        MarketSpec {
            coin: coin.into(),
            asset_id: 3,
            sz_decimals,
            taker_fee: 0.00045,
            maker_fee: 0.00015,
            spot: false,
        },
        price,
    )
}

impl Sim {
    fn new(seed: u64, trace: bool) -> Option<Sim> {
        let mut rng = Rng(seed);
        let (spec, price) = spec_for(&mut rng);
        let is_buy = rng.chance(0.5);
        let cross = if rng.chance(0.7) {
            Cross::natural(is_buy)
        } else if rng.chance(0.5) {
            Cross::Up
        } else {
            Cross::Down
        };
        let away = 0.0005 + rng.unit() * 0.004;
        let raw = match cross {
            Cross::Up => price * (1.0 + away),
            Cross::Down => price * (1.0 - away),
        };
        let level = px::round_px(px::from_f64(raw), spec.grid(), Round::Nearest);
        let usd = 15.0 + rng.unit() * 5_000.0;
        let total = px::round_sz(px::from_f64(usd / price), spec.sz_decimals);
        let mut cfg = EntryConfig::new(spec.coin.clone(), is_buy, cross, level, total);
        cfg.style = if rng.chance(0.5) {
            EntryStyle::Ioc
        } else {
            EntryStyle::Limit
        };
        cfg.cap_bps = rng.pick(&[1.0, 5.0, 20.0, 20.0, 75.0, 500.0]);
        cfg.rest_ms = rng.pick(&[1_000, 5_000, 20_000, 60_000]);
        cfg.confirm_readings = rng.pick(&[1, 2, 2, 2, 3]);
        cfg.confirm_ms = rng.pick(&[0, 300, 300, 1_000]);
        let now = 1_000_000;
        if rng.chance(0.25) {
            let within = rng.pick(&[8_000, 90_000]);
            cfg.expires_ms = Some(now + 1_000 + rng.below(within));
        }
        if rng.chance(0.5) {
            let pct = 0.3 + rng.unit() * 3.0;
            cfg.bracket = Some(if rng.chance(0.5) {
                BracketConfig {
                    stop_pct: Some(pct),
                    ..BracketConfig::default()
                }
            } else {
                let stop = to_f64(level)
                    * if is_buy {
                        1.0 - pct / 100.0
                    } else {
                        1.0 + pct / 100.0
                    };
                BracketConfig {
                    stop_px: Some(stop),
                    ..BracketConfig::default()
                }
            });
            cfg.fee_entry = 0.0005;
            cfg.fee_exit = 0.0005;
            if rng.chance(0.4) {
                let risk = 5.0 + rng.unit() * 200.0;
                match cfg.size_for_risk(&spec, risk, Some(price)) {
                    Ok(size) => {
                        cfg.total_sz = size;
                        cfg.risk_usd = Some(risk);
                    }
                    Err(_) => cfg.risk_usd = None,
                }
            }
        }
        // a configuration the entry refuses is not an episode
        let entry = BreakoutEntry::new(1, cfg, spec.clone(), price, now).ok()?;
        let drift = if rng.chance(0.75) {
            match cross {
                Cross::Up => 1.0,
                Cross::Down => -1.0,
            }
        } else {
            0.0
        };
        Some(Sim {
            seed,
            rng,
            trace,
            now,
            spec,
            entry,
            price,
            drift,
            held_until: None,
            refused_until: None,
            book: HashMap::new(),
            late: Vec::new(),
            next_tid: 1,
            next_id: 2,
            stored: None,
            orders: 0,
            fired_before_restart: false,
            stopped: false,
            run: None,
            unchecked: false,
            cap_violations: 0,
            steps: 0,
        })
    }

    fn fail(&self, what: &str) -> ! {
        panic!(
            "breakout fuzz, seed {:#x} step {} t={}: {what}\n  state {:?} ({})\n  replay: FUZZ_REPLAY={:x} FUZZ_MODE=breakout",
            self.seed,
            self.steps,
            self.now,
            self.entry.state(),
            self.entry.reason(),
            self.seed
        );
    }

    fn say(&self, text: impl FnOnce() -> String) {
        if self.trace {
            println!("[{} {:?}] {}", self.now, self.entry.state(), text());
        }
    }

    fn held(&self) -> bool {
        self.held_until.is_some()
    }

    fn cfg(&self) -> EntryConfig {
        self.entry.config().clone()
    }

    /// The best price an order of this side can take right now.
    fn touch(&self, is_buy: bool) -> f64 {
        if is_buy {
            self.price * 1.0001
        } else {
            self.price * 0.9999
        }
    }

    fn within_cap(&self, is_buy: bool, px: Decimal, level: Decimal, cap_bps: f64) -> bool {
        let bound = to_f64(level) * (1.0 + if is_buy { cap_bps } else { -cap_bps } / 10_000.0);
        if is_buy {
            to_f64(px) <= bound * (1.0 + 1e-12)
        } else {
            to_f64(px) >= bound * (1.0 - 1e-12)
        }
    }

    /// Whether the readings the entry was given confirm the cross at `now`.
    fn model_confirmed(&self, cfg: &EntryConfig) -> bool {
        self.run.is_some_and(|(first, _, count)| {
            count >= cfg.confirm_readings
                && (count == 1 && cfg.confirm_ms == 0
                    || count > 1 && self.now.saturating_sub(first) >= cfg.confirm_ms)
        })
    }

    /// The host's part after every engine call: what must be saved is saved before any command
    /// leaves, and the commands go to the exchange.
    fn after(&mut self, commands: Vec<ExecCmd>, from_price: bool, was: EntryState) {
        let dirty = self.entry.take_dirty();
        let saved = self
            .entry
            .saved()
            .map(|s| serde_json::to_string(&s).unwrap());
        if saved != self.stored && !dirty {
            self.fail("what would be saved changed without the dirty flag");
        }
        if dirty {
            self.stored = saved;
        }
        if was.is_terminal() && !commands.is_empty() {
            self.fail(&format!("a finished entry sent {commands:?}"));
        }
        for command in commands {
            match command {
                ExecCmd::Place {
                    req_id,
                    is_buy,
                    px,
                    sz,
                    tif,
                    reduce_only,
                    cloid,
                    ..
                } => {
                    let cfg = self.cfg();
                    self.orders += 1;
                    if self.orders > 1 {
                        self.fail("a second order for the same entry");
                    }
                    if self.fired_before_restart {
                        self.fail("an entry that fired before a restart sent an order");
                    }
                    if !from_price || was != EntryState::Waiting {
                        self.fail(
                            "an order that did not come from a price reading of a waiting entry",
                        );
                    }
                    if !dirty || self.entry.saved().is_none_or(|s| s.fired_ms.is_none()) {
                        self.fail("the order left before its fired state was flagged for saving");
                    }
                    if self.stopped {
                        self.fail("an order after the entry was canceled");
                    }
                    if self.held() {
                        self.fail("an order while the host held the entry");
                    }
                    if self.refused_until.is_some() {
                        self.fail("an order while the host refused new exposure");
                    }
                    if cfg.expires_ms.is_some_and(|at| self.now >= at) {
                        self.fail("an order after the expiry");
                    }
                    if self.unchecked {
                        self.fail("an order from an entry not yet checked after a restart");
                    }
                    if !self.model_confirmed(&cfg) {
                        self.fail(&format!(
                            "an order without a confirmed cross (run {:?})",
                            self.run
                        ));
                    }
                    if !self.within_cap(is_buy, px, cfg.level, cfg.cap_bps) {
                        self.fail(&format!("limit {px} beyond the cap from {}", cfg.level));
                    }
                    if is_buy != cfg.is_buy || sz != cfg.total_sz || reduce_only {
                        self.fail("the order is not the entry's side and size");
                    }
                    if !px::is_valid_px(px, self.spec.grid()) {
                        self.fail(&format!("limit {px} off the price grid"));
                    }
                    if (tif == Tif::Ioc) != (cfg.style == EntryStyle::Ioc) {
                        self.fail("the order's time in force is not the entry's style");
                    }
                    self.say(|| format!("ORDER {is_buy} {sz} @ {px} {tif:?}"));
                    self.place(req_id, is_buy, px, sz, tif, cloid);
                }
                ExecCmd::CancelByCloid { req_id, cloid, .. } => {
                    if !self.entry.claimed_cloids().contains(&cloid) {
                        self.fail("a cancel of an order the entry does not claim");
                    }
                    self.say(|| "CANCEL".to_string());
                    self.cancel_at_exchange(req_id, cloid);
                }
                other => self.fail(&format!("unexpected command {other:?}")),
            }
        }
        if self.entry.filled() > self.cfg().total_sz {
            self.fail("filled more than the order");
        }
    }

    fn later(&mut self, steps: u64, event: Late) {
        let at = self.now + steps * 150;
        self.late.push((at, event));
    }

    fn match_now(&mut self, cloid: Cloid, share: f64) -> Decimal {
        let Some((is_buy, limit, left)) = self.book.get(&cloid).map(|o| (o.is_buy, o.px, o.left))
        else {
            return Decimal::ZERO;
        };
        let touch = self.touch(is_buy);
        let takes = if is_buy {
            touch <= to_f64(limit)
        } else {
            touch >= to_f64(limit)
        };
        if !takes || left.is_zero() {
            return Decimal::ZERO;
        }
        let sz = if share >= 1.0 {
            left
        } else {
            px::round_sz(left * px::from_f64(share), self.spec.sz_decimals)
        };
        if sz.is_zero() {
            return Decimal::ZERO;
        }
        // a taker fills between the touch and its limit, never beyond the limit
        let fill_px = px::round_px(
            px::from_f64(touch),
            self.spec.grid(),
            if is_buy { Round::Down } else { Round::Up },
        );
        let fill_px = if is_buy {
            fill_px.min(limit)
        } else {
            fill_px.max(limit)
        };
        let cfg = self.cfg();
        if !self.within_cap(is_buy, fill_px, cfg.level, cfg.cap_bps) {
            self.cap_violations += 1;
        }
        if let Some(order) = self.book.get_mut(&cloid) {
            order.left -= sz;
            order.filled += sz;
        }
        let tid = self.next_tid;
        self.next_tid += 1;
        let fill = Fill {
            coin: self.spec.coin.clone(),
            oid: 1,
            cloid: Some(cloid),
            tid,
            px: fill_px,
            sz,
            is_buy,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms: self.now,
        };
        // the fill stream: usually soon, sometimes late, sometimes twice, rarely never
        if !self.rng.chance(0.06) {
            let delay = self.rng.below(5);
            if self.rng.chance(0.15) {
                self.later(delay + 1, Late::Fill(fill.clone()));
            }
            self.later(delay, Late::Fill(fill));
        }
        sz
    }

    fn place(
        &mut self,
        req_id: u64,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        tif: Tif,
        cloid: Cloid,
    ) {
        let delay = self.rng.below(4);
        let roll = self.rng.unit();
        if roll < 0.06 {
            let message = self.rng.pick(&[
                "Insufficient margin to place order.",
                "Order must have minimum value of $10.",
                "HTTP 429: rate limited",
                "blocked by HIP-3 Guard: market is reduce-only",
            ]);
            let result = if message.starts_with("blocked") {
                ExecResult::blocked(message)
            } else {
                ExecResult::rejected(message)
            };
            self.later(delay, Late::Answer(req_id, result));
            return;
        }
        let lost = roll < 0.14;
        if lost && self.rng.chance(0.5) {
            // lost on the way there: nothing landed
            self.later(
                delay,
                Late::Answer(req_id, ExecResult::transport("timed out")),
            );
            return;
        }
        self.book.insert(
            cloid,
            BookOrder {
                is_buy,
                px,
                left: sz,
                filled: Decimal::ZERO,
                resting: false,
            },
        );
        let share = if self.rng.chance(0.6) {
            1.0
        } else {
            self.rng.unit()
        };
        let filled = self.match_now(cloid, share);
        let rests = tif != Tif::Ioc && filled < sz;
        if let Some(order) = self.book.get_mut(&cloid) {
            order.resting = rests;
            if !rests {
                order.left = Decimal::ZERO;
            }
        }
        let result = if lost {
            ExecResult::transport("connection reset")
        } else if rests {
            ExecResult::Resting { oid: 1 }
        } else if filled.is_zero() {
            ExecResult::rejected("Order could not immediately match against any resting orders.")
        } else {
            ExecResult::Filled {
                oid: 1,
                total_sz: filled,
                avg_px: px,
            }
        };
        self.later(delay, Late::Answer(req_id, result));
        if !rests && self.rng.chance(0.5) {
            let delay = self.rng.below(4);
            self.later(delay, Late::Final(cloid, filled));
        }
    }

    fn cancel_at_exchange(&mut self, req_id: u64, cloid: Cloid) {
        let delay = self.rng.below(3);
        let roll = self.rng.unit();
        if roll < 0.12 {
            self.later(
                delay,
                Late::Answer(req_id, ExecResult::rejected("HTTP 429: rate limited")),
            );
            return;
        }
        let lost = roll < 0.2;
        if lost && self.rng.chance(0.5) {
            self.later(
                delay,
                Late::Answer(req_id, ExecResult::transport("timed out")),
            );
            return;
        }
        let was_resting = self.book.get(&cloid).is_some_and(|o| o.resting);
        if let Some(order) = self.book.get_mut(&cloid) {
            order.resting = false;
            order.left = Decimal::ZERO;
        }
        let result = if lost {
            ExecResult::transport("connection reset")
        } else if was_resting {
            ExecResult::Canceled
        } else {
            ExecResult::rejected("Order was never placed, already canceled, or filled.")
        };
        self.later(delay, Late::Answer(req_id, result));
    }

    /// The host asks the exchange about an order nobody answered for, and has its word sooner or
    /// later.
    fn answer_doubts(&mut self) {
        for cloid in self.entry.unknown_orders() {
            if !self.rng.chance(0.2) {
                continue;
            }
            let (rests, filled) = self
                .book
                .get(&cloid)
                .map_or((false, Decimal::ZERO), |o| (o.resting, o.filled));
            self.say(|| format!("the exchange's word: rests {rests}, filled {filled}"));
            let was = self.entry.state();
            let commands = if rests {
                self.entry.on_order_open(&cloid, self.now)
            } else {
                self.entry.on_order_final(&cloid, filled, self.now)
            };
            self.after(commands, false, was);
        }
    }

    fn deliver_late(&mut self) {
        self.answer_doubts();
        let now = self.now;
        let mut due = Vec::new();
        let mut index = 0;
        while index < self.late.len() {
            if self.late[index].0 <= now {
                due.push(self.late.remove(index).1);
            } else {
                index += 1;
            }
        }
        for event in due {
            let was = self.entry.state();
            let commands = match event {
                Late::Answer(req_id, result) => {
                    self.say(|| format!("answer {req_id}: {result:?}"));
                    self.entry
                        .on_exec_result(req_id, result, Timing::default(), now)
                }
                Late::Fill(fill) => {
                    self.say(|| format!("fill {} @ {}", fill.sz, fill.px));
                    self.entry.on_fill(&fill, now)
                }
                Late::Final(cloid, filled) => self.entry.on_order_final(&cloid, filled, now),
                Late::Gone(cloid) => self.entry.on_order_gone(cloid, now),
            };
            self.after(commands, false, was);
        }
    }

    fn reading(&mut self, price: f64) {
        let cfg = self.cfg();
        let was = self.entry.state();
        let counted = was == EntryState::Waiting
            && !self.held()
            && !cfg.expires_ms.is_some_and(|at| self.now >= at);
        let beyond = cfg.crossed_by(price);
        let mut must_miss = false;
        if counted {
            if self.unchecked {
                self.unchecked = false;
                must_miss = beyond;
            }
            self.run = match (beyond, self.run) {
                (false, _) => None,
                (true, Some((first, last, count)))
                    if self.now >= last && self.now - last <= MAX_READING_GAP_MS =>
                {
                    Some((first, self.now, count + 1))
                }
                (true, _) => Some((self.now, self.now, 1)),
            };
        }
        let commands = self.entry.on_price(price, self.now);
        self.say(|| format!("price {price} beyond {beyond} -> {}", commands.len()));
        let fired = !commands.is_empty();
        if must_miss && (fired || self.entry.state() != EntryState::Missed) {
            self.fail("restored with the price through its level, and not ended as missed");
        }
        if counted
            && !must_miss
            && self.model_confirmed(&cfg)
            && self.entry.state() == EntryState::Waiting
        {
            self.fail("a confirmed cross did nothing");
        }
        if counted && !must_miss && self.model_confirmed(&cfg) && !fired {
            // ended with a reason instead of an order: the host's refusal, the stop, Max Risk
            if self.entry.state() != EntryState::Failed {
                self.fail("a confirmed cross ended in an unexpected state");
            }
            let allowed = self.refused_until.is_some()
                || self.entry.reason().contains("already at its stop")
                || self.entry.reason().contains("Max Risk");
            if !allowed {
                self.fail("a confirmed cross was refused without a reason of that moment");
            }
        }
        self.after(commands, true, was);
    }

    /// A cancel by the user or a kill switch (`user`), or a pull by the host. A waiting entry is
    /// over at once; a resting order's cancel leaves in the same call.
    fn stop(&mut self, why: &str, user: bool) {
        let was = self.entry.state();
        let commands = self.entry.cancel(why, user, self.now);
        self.say(|| why.to_string());
        match was {
            EntryState::Waiting => {
                self.stopped = true;
                if self.entry.state() != EntryState::Canceled || !commands.is_empty() {
                    self.fail("a canceled waiting entry is not over");
                }
            }
            EntryState::Resting
                if !matches!(commands.as_slice(), [ExecCmd::CancelByCloid { .. }]) =>
            {
                self.fail("a resting order was not canceled when the entry was stopped");
            }
            _ => {}
        }
        self.after(commands, false, was);
    }

    fn restart(&mut self) {
        // the host saved on every flagged change; nothing else survives
        let Some(text) = self.stored.clone() else {
            return;
        };
        let saved: SavedEntry = serde_json::from_str(&text).unwrap();
        self.say(|| format!("RESTART from {text}"));
        if saved.fired_ms.is_some() {
            self.fired_before_restart = true;
        }
        // answers and fills of the old session never reach the new one; what it left resting is
        // canceled by the new session's re-sync
        self.late.clear();
        for order in self.book.values_mut() {
            order.resting = false;
            order.left = Decimal::ZERO;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.entry = BreakoutEntry::restore(id, saved, self.spec.clone(), self.now);
        self.run = None;
        self.unchecked = self.entry.state() == EntryState::Waiting;
        if self.fired_before_restart && self.entry.state() != EntryState::Interrupted {
            self.fail("an entry that had fired came back in another state than interrupted");
        }
        if self.held() {
            self.entry.set_hold(Some("stale".into()));
        }
        if self.refused_until.is_some() {
            self.entry.set_refusal(Some("guard".into()));
        }
        let was = self.entry.state();
        self.after(Vec::new(), false, was);
    }

    fn step(&mut self) {
        self.steps += 1;
        self.now += 50 + self.rng.below(550);
        // the market
        let noise = (self.rng.unit() - 0.5) * 0.0012;
        let pull = self.drift * 0.00025;
        self.price *= 1.0 + noise + pull;
        if self.rng.chance(0.01) {
            self.drift = self.rng.pick(&[-1.0, 0.0, 1.0]);
        }
        if self.rng.chance(0.01) {
            // a gap, possibly far through the level
            self.price *= 1.0 + (self.rng.unit() - 0.5) * 0.06;
        }
        // resting orders trade when the market comes to them
        let resting: Vec<Cloid> = self
            .book
            .iter()
            .filter(|(_, o)| o.resting)
            .map(|(c, _)| *c)
            .collect();
        for cloid in resting {
            let share = if self.rng.chance(0.5) {
                1.0
            } else {
                self.rng.unit()
            };
            self.match_now(cloid, share);
            let done = self.book.get(&cloid).is_some_and(|o| o.left.is_zero());
            if done {
                let filled = self.book[&cloid].filled;
                if let Some(order) = self.book.get_mut(&cloid) {
                    order.resting = false;
                }
                let delay = self.rng.below(3);
                self.later(delay, Late::Final(cloid, filled));
            } else if self.rng.chance(0.01) {
                // taken off the book by other hands
                let filled = self.book[&cloid].filled;
                if let Some(order) = self.book.get_mut(&cloid) {
                    order.resting = false;
                    order.left = Decimal::ZERO;
                }
                let event = if self.rng.chance(0.5) {
                    Late::Final(cloid, filled)
                } else {
                    Late::Gone(cloid)
                };
                self.later(1, event);
            }
        }
        // the host's holds
        if self.held_until.is_some_and(|until| self.now >= until) {
            self.held_until = None;
            self.entry.set_hold(None);
            self.say(|| "data live again".to_string());
        } else if self.held_until.is_none() && self.rng.chance(0.02) {
            self.held_until = Some(self.now + 500 + self.rng.below(20_000));
            self.entry.set_hold(Some("no market data for 6 s".into()));
            self.run = None;
            self.say(|| "data stale".to_string());
            // the host pulls a resting remainder when its market goes stale
            if self.entry.state() == EntryState::Resting && self.rng.chance(0.5) {
                self.stop("market data went stale", false);
            }
        }
        // The machine sleeps (minutes to hours, the price wanders far meanwhile) and the host holds
        // the entry while it settles; or, while nothing is on the exchange, the clock is set back.
        if self.rng.chance(0.003) {
            self.now += 60_000 + self.rng.below(7_200_000);
            self.price *= 1.0 + (self.rng.unit() - 0.5) * 0.08;
            self.held_until = Some(self.now + 2_000);
            self.entry.set_hold(Some("the desk was not running".into()));
            self.run = None;
            self.say(|| "slept".to_string());
        } else if self.entry.is_waiting() && self.rng.chance(0.003) {
            self.now = self.now.saturating_sub(1_000 + self.rng.below(3_600_000));
            self.say(|| "clock set back".to_string());
        }
        if self.refused_until.is_some_and(|until| self.now >= until) {
            self.refused_until = None;
            self.entry.set_refusal(None);
        } else if self.refused_until.is_none() && self.rng.chance(0.01) {
            self.refused_until = Some(self.now + 500 + self.rng.below(15_000));
            self.entry.set_refusal(Some("HIP-3 Guard paused it".into()));
        }
        self.deliver_late();
        // readings: most steps one, sometimes a burst, sometimes none; now and then a single
        // spike through the level that the next reading takes back
        let readings = self.rng.pick(&[0, 1, 1, 1, 1, 2, 3]);
        for _ in 0..readings {
            let cfg = self.cfg();
            let shown = if self.rng.chance(0.05) {
                let through = to_f64(cfg.level)
                    * match cfg.cross {
                        Cross::Up => 1.0 + self.rng.unit() * 0.02,
                        Cross::Down => 1.0 - self.rng.unit() * 0.02,
                    };
                self.reading(through);
                self.now += 1 + self.rng.below(40);
                self.price
            } else {
                self.price
            };
            self.reading(shown);
            self.now += self.rng.below(30);
        }
        // the clock ticks far more often than prices arrive, but not after every one of them
        if self.rng.chance(0.7) {
            let was = self.entry.state();
            let commands = self.entry.on_tick(self.now);
            self.after(commands, false, was);
        }
        // the user
        if self.rng.chance(0.006) {
            let why = self
                .rng
                .pick(&["canceled by the user", "CANCEL ALL", "FLATTEN ALL"]);
            self.stop(why, true);
        }
        if self.entry.is_waiting() && !self.unchecked && self.rng.chance(0.01) {
            let cfg = self.cfg();
            let away = 0.0005 + self.rng.unit() * 0.003;
            let raw = match cfg.cross {
                Cross::Up => self.price * (1.0 + away),
                Cross::Down => self.price * (1.0 - away),
            };
            let level = px::round_px(px::from_f64(raw), self.spec.grid(), Round::Nearest);
            let was = self.entry.state();
            if self
                .entry
                .relevel(level, cfg.total_sz, self.price, self.now)
                .is_ok()
            {
                self.run = None;
            }
            self.after(Vec::new(), false, was);
        }
        if self.rng.chance(0.006) {
            self.restart();
        }
    }

    /// Ends the episode: the user cancels, the exchange answers everything, and the entry must
    /// come to rest.
    fn wind_down(&mut self) {
        self.stop("canceled by the user", true);
        for _ in 0..400 {
            if self.entry.is_terminal() && self.late.is_empty() {
                break;
            }
            self.now += 250;
            self.deliver_late();
            let was = self.entry.state();
            let commands = self.entry.on_tick(self.now);
            self.after(commands, false, was);
        }
        if !self.entry.is_terminal() {
            self.fail("the entry never came to rest");
        }
        let stuck = self.entry.reason().contains("could not be canceled");
        if !stuck && self.orders > 0 && !self.fired_before_restart {
            let cloid = make_cloid(self.entry.id(), LEG_ORDER, 1);
            if self.book.get(&cloid).is_some_and(|o| o.resting) {
                self.fail("the entry finished with its order still resting");
            }
        }
        if self.cap_violations > 0 {
            self.fail("the exchange filled beyond the cap");
        }
        if self.entry.saved().is_some() || self.stored.is_some() {
            self.fail("a finished entry is still saved");
        }
    }
}

#[derive(Default)]
struct Tally {
    episodes: u64,
    steps: u64,
    fired: u64,
    by_state: HashMap<&'static str, u64>,
}

fn episode(seed: u64, trace: bool, tally: &mut Tally) {
    let Some(mut sim) = Sim::new(seed, trace) else {
        return;
    };
    let was = sim.entry.state();
    sim.after(Vec::new(), false, was);
    for _ in 0..STEPS {
        sim.step();
    }
    sim.wind_down();
    tally.episodes += 1;
    tally.steps += sim.steps;
    tally.fired += u64::from(sim.orders);
    *tally.by_state.entry(sim.entry.state().name()).or_default() += 1;
}

#[test]
fn fuzz_breakout_entry() {
    if let Some(seed) = trace_seed() {
        if std::env::var("FUZZ_MODE").as_deref() == Ok("breakout") {
            episode(seed, true, &mut Tally::default());
        }
        return;
    }
    let mut tally = Tally::default();
    let episodes = EPISODES * scale();
    for e in first_episode()..first_episode() + episodes {
        episode(
            0xB4EA_C0DE ^ e.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            false,
            &mut tally,
        );
    }
    let mut states: Vec<_> = tally.by_state.iter().collect();
    states.sort();
    println!(
        "breakout fuzz: {} episodes, {} steps, {} orders, final states {states:?}",
        tally.episodes, tally.steps, tally.fired
    );
    // the run means something only if every kind of ending was reached
    for state in [
        "filled",
        "unfilled",
        "canceled",
        "expired",
        "missed",
        "failed",
        "interrupted",
    ] {
        assert!(
            tally.by_state.get(state).copied().unwrap_or(0) > 0,
            "no episode ended as {state}: {states:?}"
        );
    }
    assert!(tally.fired * 3 >= tally.episodes, "too few episodes fired");
}
