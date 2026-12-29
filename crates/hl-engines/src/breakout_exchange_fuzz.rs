// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test of the breakout entry in exchange trigger mode against a simulated
//! host and exchange.
//!
//! An episode arms one entry whose level Hyperliquid watches and walks the mark around the level:
//! drifts, gaps, stale stretches (the host holds the entry), stretches where the host would refuse
//! new exposure, user cancels, expiries and restarts (the entry is rebuilt from what was saved,
//! under a new id, and follows the trigger it had placed). The exchange answers late, refuses,
//! loses requests (the trigger may or may not have landed), fires the trigger on its own mark and
//! fills it within its limit in part, in full or not at all, sends the fire and the final status
//! late or never, repeats fills, refuses cancels, and its re-sync reports a trigger that is gone.
//!
//! Checked after every engine call:
//! * at most one trigger per entry, ever, across restarts; never one after a restart that found a
//!   trigger id saved;
//! * the trigger is a stop-entry (not reduce-only) of the entry's side and size at the level, its
//!   limit within the cap, its kind firing in the entry's direction;
//! * it goes out only from a reading of a waiting entry on the starting side of the level, never
//!   while held, refused, expired or unchecked after a restart, and only once its client id is
//!   flagged for saving;
//! * the only other command is a cancel of the entry's own trigger; a finished entry sends
//!   nothing; the entry never counts more than its size;
//! * every episode ends: after a final cancel the entry reaches a final state, nothing of it rests
//!   on the exchange unless it said its cancel could not be done, the fills it saw are the
//!   exchange's, and a trigger that fired and filled in this session ends as filled.
//!
//! `FUZZ_SCALE` multiplies the episodes; `FUZZ_REPLAY=<hex seed> FUZZ_MODE=breakout-exchange`
//! replays one with a trace.

use super::*;
use crate::fuzz_tests::{first_episode, scale, trace_seed, Rng};
use std::collections::HashMap;

const EPISODES: u64 = 500;
const STEPS: u64 = 240;

#[derive(Debug, Clone, Copy)]
struct Resting {
    cloid: Cloid,
    is_buy: bool,
    tpsl: Tpsl,
    trigger_px: Decimal,
    limit_px: Decimal,
    sz: Decimal,
}

impl Resting {
    /// The exchange's rule: a buy "sl" and a sell "tp" fire on the way up.
    fn fires_at(&self, mark: f64) -> bool {
        let rises = (self.tpsl == Tpsl::Sl) == self.is_buy;
        if rises {
            mark >= to_f64(self.trigger_px)
        } else {
            mark <= to_f64(self.trigger_px)
        }
    }
}

enum Late {
    Answer(u64, ExecResult),
    Fill(Fill),
    Final(Cloid, Decimal),
    Fired(Cloid),
}

struct Sim {
    seed: u64,
    rng: Rng,
    trace: bool,
    now: u64,
    spec: MarketSpec,
    entry: BreakoutEntry,
    price: f64,
    drift: f64,
    held_until: Option<u64>,
    refused_until: Option<u64>,
    resting: Option<Resting>,
    /// what the exchange filled of each trigger
    exchange_filled: HashMap<Cloid, Decimal>,
    /// the entry (by id) that was live when the trigger fired
    fired_under: Option<u32>,
    late: Vec<(u64, Late)>,
    next_tid: u64,
    next_id: u32,
    stored: Option<String>,
    placed: u32,
    /// a restart found a trigger id saved: nothing may be placed again
    followed_after_restart: bool,
    fired_before_restart: bool,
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
        cfg.trigger = TriggerMode::Exchange;
        cfg.cap_bps = rng.pick(&[1.0, 5.0, 20.0, 20.0, 75.0, 500.0]);
        let now = 1_000_000;
        if rng.chance(0.25) {
            let within = rng.pick(&[8_000, 90_000]);
            cfg.expires_ms = Some(now + 1_000 + rng.below(within));
        }
        if rng.chance(0.4) {
            cfg.bracket = Some(BracketConfig {
                stop_pct: Some(0.3 + rng.unit() * 3.0),
                ..BracketConfig::default()
            });
        }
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
            resting: None,
            exchange_filled: HashMap::new(),
            fired_under: None,
            late: Vec::new(),
            next_tid: 1,
            next_id: 2,
            stored: None,
            placed: 0,
            followed_after_restart: false,
            fired_before_restart: false,
            unchecked: false,
            cap_violations: 0,
            steps: 0,
        })
    }

    fn fail(&self, what: &str) -> ! {
        panic!(
            "breakout exchange fuzz, seed {:#x} step {} t={}: {what}\n  state {:?} ({})\n  replay: FUZZ_REPLAY={:x} FUZZ_MODE=breakout-exchange",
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

    fn cfg(&self) -> EntryConfig {
        self.entry.config().clone()
    }

    fn within_cap(&self, is_buy: bool, px: Decimal, level: Decimal, cap_bps: f64) -> bool {
        let bound = to_f64(level) * (1.0 + if is_buy { cap_bps } else { -cap_bps } / 10_000.0);
        if is_buy {
            to_f64(px) <= bound * (1.0 + 1e-12)
        } else {
            to_f64(px) >= bound * (1.0 - 1e-12)
        }
    }

    fn later(&mut self, steps: u64, event: Late) {
        let at = self.now + steps * 150;
        self.late.push((at, event));
    }

    /// The host's part after every engine call. `reading`: the price the call was given.
    fn after(&mut self, commands: Vec<ExecCmd>, reading: Option<f64>, was: EntryState) {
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
                ExecCmd::PlaceTrigger {
                    req_id,
                    is_buy,
                    trigger_px,
                    limit_px,
                    sz,
                    tpsl,
                    reduce_only,
                    cloid,
                    ..
                } => {
                    let cfg = self.cfg();
                    self.placed += 1;
                    if self.placed > 1 {
                        self.fail("a second trigger for the same entry");
                    }
                    if self.followed_after_restart {
                        self.fail("a trigger placed after a restart that found one saved");
                    }
                    if reduce_only {
                        self.fail("the stop-entry went out reduce-only");
                    }
                    let Some(price) = reading else {
                        self.fail("a trigger that did not come from a price reading");
                    };
                    if was != EntryState::Waiting {
                        self.fail("a trigger from an entry that was not waiting");
                    }
                    if cfg.crossed_by(price) {
                        self.fail("a trigger placed into a market already through the level");
                    }
                    let saved_id = self.entry.saved().and_then(|s| s.trigger_cloid);
                    if !dirty || saved_id != Some(cloid.to_hex()) {
                        self.fail("the trigger left before its id was flagged for saving");
                    }
                    if self.held_until.is_some() {
                        self.fail("a trigger placed while the host held the entry");
                    }
                    if self.refused_until.is_some() {
                        self.fail("a trigger placed while the host refused new exposure");
                    }
                    if cfg.expires_ms.is_some_and(|at| self.now >= at) {
                        self.fail("a trigger placed after the expiry");
                    }
                    if self.unchecked {
                        self.fail("a trigger from an entry not yet checked after a restart");
                    }
                    if is_buy != cfg.is_buy || sz != cfg.total_sz || trigger_px != cfg.level {
                        self.fail("the trigger is not the entry's side, size and level");
                    }
                    if !self.within_cap(is_buy, limit_px, cfg.level, cfg.cap_bps) {
                        self.fail(&format!(
                            "limit {limit_px} beyond the cap from {}",
                            cfg.level
                        ));
                    }
                    if !px::is_valid_px(limit_px, self.spec.grid()) {
                        self.fail(&format!("limit {limit_px} off the price grid"));
                    }
                    let rises = (tpsl == Tpsl::Sl) == is_buy;
                    if rises != (cfg.cross == Cross::Up) {
                        self.fail("the trigger fires in the other direction than the entry's");
                    }
                    self.say(|| format!("TRIGGER {is_buy} {sz} @ {trigger_px} limit {limit_px}"));
                    self.place(
                        req_id,
                        Resting {
                            cloid,
                            is_buy,
                            tpsl,
                            trigger_px,
                            limit_px,
                            sz,
                        },
                    );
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
            self.fail("counted more than the entry's size");
        }
    }

    fn place(&mut self, req_id: u64, trigger: Resting) {
        let delay = self.rng.below(4);
        let roll = self.rng.unit();
        if roll < 0.06 {
            let message = self.rng.pick(&[
                "Insufficient margin to place order.",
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
            self.later(
                delay,
                Late::Answer(req_id, ExecResult::transport("timed out")),
            );
            return;
        }
        self.resting = Some(trigger);
        let result = if lost {
            ExecResult::transport("connection reset")
        } else {
            ExecResult::Resting { oid: 1 }
        };
        self.later(delay, Late::Answer(req_id, result));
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
        let was_resting = self.resting.is_some_and(|t| t.cloid == cloid);
        if was_resting {
            self.resting = None;
            if self.rng.chance(0.5) {
                let delay = self.rng.below(3);
                self.later(delay, Late::Final(cloid, Decimal::ZERO));
            }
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

    /// The exchange fires the trigger on its own mark: a market order within its limit.
    fn exchange_fires(&mut self) {
        let Some(trigger) = self.resting.filter(|t| t.fires_at(self.price)) else {
            return;
        };
        self.resting = None;
        self.fired_under = Some(self.entry.id());
        let touch = if trigger.is_buy {
            self.price * 1.0001
        } else {
            self.price * 0.9999
        };
        let fill_px = px::round_px(
            px::from_f64(touch),
            self.spec.grid(),
            if trigger.is_buy {
                Round::Down
            } else {
                Round::Up
            },
        );
        let reachable = if trigger.is_buy {
            fill_px <= trigger.limit_px
        } else {
            fill_px >= trigger.limit_px
        };
        let share = self.rng.pick(&[0.0, 0.3, 0.6, 1.0, 1.0, 1.0, 1.0]);
        let sz = if !reachable || share == 0.0 {
            Decimal::ZERO
        } else if share >= 1.0 {
            trigger.sz
        } else {
            px::round_sz(trigger.sz * px::from_f64(share), self.spec.sz_decimals)
        };
        let cfg = self.cfg();
        if !sz.is_zero() && !self.within_cap(trigger.is_buy, fill_px, cfg.level, cfg.cap_bps) {
            self.cap_violations += 1;
        }
        self.say(|| format!("FIRED at {} : {sz} @ {fill_px}", self.price));
        self.exchange_filled.insert(trigger.cloid, sz);
        if !self.rng.chance(0.3) {
            let delay = self.rng.below(3);
            self.later(delay, Late::Fired(trigger.cloid));
        }
        // the fills: one to three pieces, sometimes repeated, never lost while the session lasts
        let pieces = if sz.is_zero() {
            0
        } else {
            self.rng.pick(&[1u32, 1, 2, 3])
        };
        let mut left = sz;
        for piece in 0..pieces {
            let part = if piece + 1 == pieces {
                left
            } else {
                px::round_sz(left * px::from_f64(0.5), self.spec.sz_decimals)
            };
            if part.is_zero() {
                continue;
            }
            left -= part;
            let tid = self.next_tid;
            self.next_tid += 1;
            let fill = Fill {
                coin: self.spec.coin.clone(),
                oid: 1,
                cloid: Some(trigger.cloid),
                tid,
                px: fill_px,
                sz: part,
                is_buy: trigger.is_buy,
                fee: None,
                builder_fee: None,
                fee_base: None,
                crossed: true,
                time_ms: self.now,
            };
            let delay = self.rng.below(5);
            if self.rng.chance(0.15) {
                self.later(delay + 1, Late::Fill(fill.clone()));
            }
            self.later(delay, Late::Fill(fill));
        }
        if !self.rng.chance(0.4) {
            let delay = self.rng.below(6);
            self.later(delay, Late::Final(trigger.cloid, sz));
        }
    }

    fn deliver(&mut self, event: Late) {
        let now = self.now;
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
            Late::Final(cloid, filled) => {
                self.say(|| format!("final {filled}"));
                self.entry.on_order_final(&cloid, filled, now)
            }
            Late::Fired(cloid) => {
                self.say(|| "triggered".to_string());
                self.entry.on_trigger_fired(&cloid, now)
            }
        };
        self.after(commands, None, was);
    }

    fn deliver_late(&mut self) {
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
            self.deliver(event);
        }
    }

    /// The host's re-sync: the fills it recovers first, then the orders the entry expects to rest
    /// that are not on the book.
    fn resync(&mut self) {
        let expected = self.entry.resting_cloids();
        if expected.is_empty() {
            return;
        }
        let mut index = 0;
        let mut recovered = Vec::new();
        while index < self.late.len() {
            if matches!(&self.late[index].1, Late::Fill(f) if f.cloid.is_some_and(|c| expected.contains(&c)))
            {
                recovered.push(self.late.remove(index).1);
            } else {
                index += 1;
            }
        }
        for event in recovered {
            self.deliver(event);
        }
        for cloid in self.entry.resting_cloids() {
            if self.resting.is_none_or(|t| t.cloid != cloid) {
                let was = self.entry.state();
                self.say(|| "re-sync: gone".to_string());
                let commands = self.entry.on_order_gone(cloid, self.now);
                self.after(commands, None, was);
            }
        }
    }

    fn reading(&mut self, price: f64) {
        let cfg = self.cfg();
        let was = self.entry.state();
        let counted = was == EntryState::Waiting
            && self.held_until.is_none()
            && !cfg.expires_ms.is_some_and(|at| self.now >= at);
        let must_miss = counted && self.unchecked && cfg.crossed_by(price);
        if counted {
            self.unchecked = false;
        }
        let commands = self.entry.on_price(price, self.now);
        self.say(|| format!("price {price} -> {}", commands.len()));
        if must_miss && (!commands.is_empty() || self.entry.state() != EntryState::Missed) {
            self.fail("restored with the price through its level, and not ended as missed");
        }
        self.after(commands, Some(price), was);
    }

    fn stop(&mut self, why: &str, user: bool) {
        let was = self.entry.state();
        let commands = self.entry.cancel(why, user, self.now);
        self.say(|| why.to_string());
        if was == EntryState::Armed
            && !matches!(commands.as_slice(), [ExecCmd::CancelByCloid { .. }])
        {
            self.fail("an armed trigger was not canceled when the entry was stopped");
        }
        self.after(commands, None, was);
    }

    fn restart(&mut self) {
        let Some(text) = self.stored.clone() else {
            return;
        };
        let saved: SavedEntry = serde_json::from_str(&text).unwrap();
        self.say(|| format!("RESTART from {text}"));
        if saved.fired_ms.is_some() {
            self.fired_before_restart = true;
        }
        if saved.trigger_cloid.is_some() {
            self.followed_after_restart = true;
        }
        // what was on its way to the old session never reaches the new one; the trigger stays
        self.late.clear();
        let id = self.next_id;
        self.next_id += 1;
        self.entry = BreakoutEntry::restore(id, saved, self.spec.clone(), self.now);
        self.unchecked = self.entry.state() == EntryState::Waiting;
        if self.fired_before_restart && self.entry.state() != EntryState::Interrupted {
            self.fail("an entry that had fired came back in another state than interrupted");
        }
        if self.followed_after_restart
            && !self.fired_before_restart
            && !matches!(self.entry.state(), EntryState::Armed)
        {
            self.fail("a saved trigger id was not followed after the restart");
        }
        if self.held_until.is_some() {
            self.entry.set_hold(Some("stale".into()));
        }
        if self.refused_until.is_some() {
            self.entry.set_refusal(Some("guard".into()));
        }
        let was = self.entry.state();
        self.after(Vec::new(), None, was);
    }

    fn step(&mut self) {
        self.steps += 1;
        self.now += 50 + self.rng.below(550);
        let noise = (self.rng.unit() - 0.5) * 0.0012;
        let pull = self.drift * 0.00025;
        self.price *= 1.0 + noise + pull;
        if self.rng.chance(0.01) {
            self.drift = self.rng.pick(&[-1.0, 0.0, 1.0]);
        }
        if self.rng.chance(0.01) {
            self.price *= 1.0 + (self.rng.unit() - 0.5) * 0.06;
        }
        self.exchange_fires();
        if self.held_until.is_some_and(|until| self.now >= until) {
            self.held_until = None;
            self.entry.set_hold(None);
        } else if self.held_until.is_none() && self.rng.chance(0.02) {
            self.held_until = Some(self.now + 500 + self.rng.below(20_000));
            self.entry.set_hold(Some("no market data for 6 s".into()));
        }
        if self.refused_until.is_some_and(|until| self.now >= until) {
            self.refused_until = None;
            self.entry.set_refusal(None);
        } else if self.refused_until.is_none() && self.rng.chance(0.01) {
            self.refused_until = Some(self.now + 500 + self.rng.below(15_000));
            self.entry.set_refusal(Some("HIP-3 Guard paused it".into()));
        }
        self.deliver_late();
        if self.rng.chance(0.03) {
            self.resync();
        }
        for _ in 0..self.rng.pick(&[0, 1, 1, 1, 2]) {
            let price = self.price;
            self.reading(price);
            self.now += self.rng.below(30);
        }
        if self.rng.chance(0.7) {
            let was = self.entry.state();
            let commands = self.entry.on_tick(self.now);
            self.after(commands, None, was);
        }
        if self.rng.chance(0.006) {
            let why = self
                .rng
                .pick(&["canceled by the user", "CANCEL ALL", "FLATTEN ALL"]);
            self.stop(why, true);
        }
        if self.rng.chance(0.006) {
            self.restart();
        }
    }

    fn wind_down(&mut self) {
        self.stop("canceled by the user", true);
        for round in 0..400 {
            if self.entry.is_terminal() && self.late.is_empty() {
                break;
            }
            self.now += 250;
            self.exchange_fires();
            self.deliver_late();
            if round % 8 == 7 {
                self.resync();
            }
            let was = self.entry.state();
            let commands = self.entry.on_tick(self.now);
            self.after(commands, None, was);
        }
        if !self.entry.is_terminal() {
            self.fail("the entry never came to rest");
        }
        let stuck = self.entry.reason().contains("could not be canceled");
        let own = self.entry.order.map(|o| o.cloid);
        if !stuck && own.is_some() && self.resting.is_some_and(|t| Some(t.cloid) == own) {
            self.fail("the entry finished with its trigger still on the exchange");
        }
        if let Some(cloid) = own.filter(|_| self.fired_under == Some(self.entry.id())) {
            let filled = self
                .exchange_filled
                .get(&cloid)
                .copied()
                .unwrap_or_default();
            if self.entry.filled() != filled {
                self.fail(&format!(
                    "the entry counted {} of the {filled} the exchange filled",
                    self.entry.filled()
                ));
            }
            if !filled.is_zero() && self.entry.state() != EntryState::Filled {
                self.fail("a trigger that fired and filled in this session did not end filled");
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
    placed: u64,
    by_state: HashMap<&'static str, u64>,
}

fn episode(seed: u64, trace: bool, tally: &mut Tally) {
    let Some(mut sim) = Sim::new(seed, trace) else {
        return;
    };
    let was = sim.entry.state();
    sim.after(Vec::new(), None, was);
    for _ in 0..STEPS {
        sim.step();
    }
    sim.wind_down();
    tally.episodes += 1;
    tally.placed += u64::from(sim.placed);
    *tally.by_state.entry(sim.entry.state().name()).or_default() += 1;
}

#[test]
fn fuzz_breakout_exchange_trigger() {
    if let Some(seed) = trace_seed() {
        if std::env::var("FUZZ_MODE").as_deref() == Ok("breakout-exchange") {
            episode(seed, true, &mut Tally::default());
        }
        return;
    }
    let mut tally = Tally::default();
    for e in first_episode()..first_episode() + EPISODES * scale() {
        episode(
            0x7A16_6E55 ^ e.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            false,
            &mut tally,
        );
    }
    let mut states: Vec<_> = tally.by_state.iter().collect();
    states.sort();
    println!(
        "breakout exchange fuzz: {} episodes, {} triggers placed, final states {states:?}",
        tally.episodes, tally.placed
    );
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
    assert!(
        tally.placed * 2 >= tally.episodes,
        "too few triggers placed"
    );
}
