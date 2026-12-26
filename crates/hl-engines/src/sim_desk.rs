// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A desk of several simulated markets for the router and TWAP tests: one exchange of the fuzz
//! harness per market, and the delivery of answers, fills and final statuses to the engine under
//! test - at once, or late and out of step like on a real network (`racy`).

use crate::fuzz_tests::{Exchange, Faults, MarketDef, Rng, NO_FAULTS};
use crate::venue::{Route, VenueQuote, VenueSet, VenueTerms};
use crate::{Cloid, ExecCmd, ExecResult, Fill, RoutedTask, Timing};
use hl_core::book::{L2Book, Level};
use hl_core::px;
use rust_decimal::Decimal;
use std::str::FromStr;

pub(crate) const XYZ: MarketDef = MarketDef {
    coin: "xyz:NVDA",
    szd: 3,
    start: "141.64",
};
pub(crate) const IO: MarketDef = MarketDef {
    coin: "io:NVDA",
    szd: 3,
    start: "141.64",
};
/// a coarser lot than the other two
pub(crate) const KM: MarketDef = MarketDef {
    coin: "km:NVDA",
    szd: 2,
    start: "141.64",
};

pub(crate) fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// A route over `coins` with the given relative weights, built the way the host builds one:
/// from books of equal prices whose depth is the weight.
pub(crate) fn route(shares: &[(&str, u32)]) -> Route {
    let terms = VenueTerms {
        maker_fee: 0.00015,
        taker_fee: 0.00045,
        builder_fee: 0.00005,
        funding: 0.0,
        growth_mode: false,
        isolated_only: false,
    };
    let mut quotes: Vec<VenueQuote> = shares
        .iter()
        .map(|(coin, weight)| {
            let level = |p: &str| Level {
                px: d(p),
                sz: Decimal::from(*weight) * d("10"),
                n: 1,
            };
            let book = L2Book {
                coin: coin.to_string(),
                time_ms: 0,
                bids: vec![level("141.64")],
                asks: vec![level("141.66")],
            };
            VenueQuote::from_book(&book, true, 1_000.0, terms).unwrap()
        })
        .collect();
    let primary = quotes.remove(0);
    let route = VenueSet::new(true, 1_000.0, primary, quotes).route();
    assert_eq!(
        route.legs().len(),
        shares.len(),
        "every venue made it into the route"
    );
    route
}

enum Ev {
    Process(ExecCmd),
    Result(u64, ExecResult),
    Fill(Fill),
    Final(Cloid, Decimal),
}

pub(crate) struct Desk {
    pub rng: Rng,
    pub markets: Vec<Exchange>,
    pub now: u64,
    pub faults: Faults,
    /// commands are applied late; answers, fills and final statuses arrive late
    pub racy: bool,
    /// the order stream's final statuses reach the engine (live)
    pub finals: bool,
    queue: Vec<(u64, u64, Ev)>,
    qseq: u64,
    last_fill_due: u64,
    /// every fill the exchange made, delivered yet or not
    pub truth: Vec<Fill>,
    /// every command the engine sent
    pub sent: Vec<ExecCmd>,
    /// commands since the last tick, and whether there were more than any engine should send
    burst: usize,
    pub runaway: bool,
}

/// More commands than this between two ticks is a loop, not trading.
const MAX_BURST: usize = 300;

impl Desk {
    pub fn new(seed: u64, defs: &[MarketDef]) -> Self {
        let mut rng = Rng(seed);
        let markets = defs
            .iter()
            .map(|def| Exchange::new(*def, &mut rng))
            .collect();
        Desk {
            rng,
            markets,
            now: 1_000,
            faults: NO_FAULTS,
            racy: false,
            finals: false,
            queue: Vec::new(),
            qseq: 0,
            last_fill_due: 0,
            truth: Vec::new(),
            sent: Vec::new(),
            burst: 0,
            runaway: false,
        }
    }

    pub fn market(&mut self, coin: &str) -> &mut Exchange {
        self.markets
            .iter_mut()
            .find(|m| m.def.coin == coin)
            .expect("a market of this desk")
    }

    pub fn book(&mut self, coin: &str) -> L2Book {
        self.market(coin).l2(true)
    }

    pub fn filled_total(&self) -> Decimal {
        self.truth.iter().map(|f| f.sz).sum()
    }

    /// Unfilled size of the engine's orders resting on `coin`.
    pub fn resting(&mut self, coin: &str) -> Decimal {
        self.market(coin)
            .orders
            .values()
            .map(|o| o.remaining())
            .sum()
    }

    pub fn resting_total(&self) -> Decimal {
        self.markets
            .iter()
            .flat_map(|m| m.orders.values())
            .map(|o| o.remaining())
            .sum()
    }

    fn push(&mut self, delay_steps: u64, ev: Ev) -> u64 {
        self.qseq += 1;
        let due = self.now + delay_steps * 50;
        self.queue.push((due, self.qseq, ev));
        due
    }

    fn delay(&mut self, max: u64) -> u64 {
        if self.racy {
            self.rng.below(max + 1)
        } else {
            0
        }
    }

    /// Routes the commands an engine call returned.
    pub fn handle<T: RoutedTask>(&mut self, task: &mut T, commands: Vec<ExecCmd>) {
        for cmd in commands {
            // an engine that answers every answer with a new command would never return
            self.burst += 1;
            if self.burst > MAX_BURST {
                self.runaway = true;
                return;
            }
            self.sent.push(cmd.clone());
            if self.racy {
                let delay = self.delay(3);
                self.push(delay, Ev::Process(cmd));
            } else {
                self.process(task, cmd);
            }
        }
    }

    fn process<T: RoutedTask>(&mut self, task: &mut T, cmd: ExecCmd) {
        let (now, faults) = (self.now, self.faults);
        let Some(i) = self.markets.iter().position(|m| m.def.coin == cmd.coin()) else {
            return;
        };
        let (mut result, fills) = self.markets[i].process(&cmd, &mut self.rng, &faults, now);
        // The simulated exchange rests a limit order that does not cross, whatever its time in
        // force. An IOC never rests: what it could not match is gone.
        if let (
            ExecCmd::Place {
                tif: crate::Tif::Ioc,
                ..
            },
            ExecResult::Resting { oid },
        ) = (&cmd, &result)
        {
            self.markets[i].take_order(*oid);
            result = ExecResult::rejected(
                "Order could not immediately match against any resting orders.",
            );
        }
        let delay = self.delay(4);
        if self.racy {
            self.push(delay, Ev::Result(cmd.req_id(), result));
        } else {
            let commands = task.on_exec_result(cmd.req_id(), result, Timing::default(), now);
            self.handle(task, commands);
        }
        self.route_fills(task, fills);
        self.route_finals(task, i);
    }

    /// Sends fills on their way, in the exchange's order.
    fn route_fills<T: RoutedTask>(&mut self, task: &mut T, fills: Vec<Fill>) {
        for fill in fills {
            self.truth.push(fill.clone());
            if self.racy {
                let delay = self.delay(10);
                let due = (self.now + delay * 50).max(self.last_fill_due);
                self.last_fill_due = due;
                self.qseq += 1;
                self.queue.push((due, self.qseq, Ev::Fill(fill)));
            } else {
                let commands = task.on_fill(&fill, self.now);
                self.handle(task, commands);
            }
        }
    }

    fn route_finals<T: RoutedTask>(&mut self, task: &mut T, market: usize) {
        for (cloid, filled) in std::mem::take(&mut self.markets[market].ended) {
            if !self.finals {
                continue;
            }
            if self.racy {
                let delay = self.delay(6);
                self.push(delay, Ev::Final(cloid, filled));
            } else {
                let commands = task.on_order_final(&cloid, filled, self.now);
                self.handle(task, commands);
            }
        }
    }

    /// The current book of every market (or of one) reaches the engine.
    pub fn books<T: RoutedTask>(&mut self, task: &mut T) {
        for i in 0..self.markets.len() {
            let book = self.markets[i].l2(true);
            let commands = task.on_book(&book, self.now);
            self.handle(task, commands);
        }
    }

    /// Someone trades `sz` against the engine's resting order on `coin` (less if less rests).
    pub fn hit<T: RoutedTask>(&mut self, task: &mut T, coin: &str, sz: Decimal) -> Decimal {
        let now = self.now;
        let i = self
            .markets
            .iter()
            .position(|m| m.def.coin == coin)
            .expect("a market of this desk");
        let Some((oid, order_px, take)) = self.markets[i]
            .orders
            .values()
            .filter(|o| o.trigger.is_none())
            .map(|o| (o.oid, o.px, o.remaining().min(sz)))
            .next()
        else {
            return Decimal::ZERO;
        };
        if take <= Decimal::ZERO {
            return Decimal::ZERO;
        }
        let fill = self.markets[i].fill_of(oid, take, order_px, now, false);
        self.route_fills(task, vec![fill]);
        self.route_finals(task, i);
        self.books(task);
        take
    }

    /// Like `hit`, without feeding the books afterwards (the caller's step does).
    pub fn hit_quietly<T: RoutedTask>(&mut self, task: &mut T, coin: &str, sz: Decimal) {
        let now = self.now;
        let i = self
            .markets
            .iter()
            .position(|m| m.def.coin == coin)
            .expect("a market of this desk");
        let Some((oid, order_px, take)) = self.markets[i]
            .orders
            .values()
            .filter(|o| o.trigger.is_none())
            .map(|o| (o.oid, o.px, o.remaining().min(sz)))
            .next()
        else {
            return;
        };
        if take > Decimal::ZERO {
            let fill = self.markets[i].fill_of(oid, take, order_px, now, false);
            self.route_fills(task, vec![fill]);
            self.route_finals(task, i);
        }
    }

    /// Random passive fills on every market, as the fuzz harness makes them.
    pub fn market_fills<T: RoutedTask>(&mut self, task: &mut T, p_hit: f64) {
        for i in 0..self.markets.len() {
            let fills = self.markets[i].market_fills(&mut self.rng, self.now, p_hit);
            self.route_fills(task, fills);
            self.route_finals(task, i);
        }
    }

    /// Delivers what is due, then ticks the engine.
    pub fn tick<T: RoutedTask>(&mut self, task: &mut T) {
        self.burst = 0;
        self.queue.sort_by_key(|(due, seq, _)| (*due, *seq));
        while self
            .queue
            .first()
            .is_some_and(|(due, _, _)| *due <= self.now)
        {
            let (_, _, ev) = self.queue.remove(0);
            let now = self.now;
            match ev {
                Ev::Process(cmd) => self.process(task, cmd),
                Ev::Result(req_id, result) => {
                    let commands = task.on_exec_result(req_id, result, Timing::default(), now);
                    self.handle(task, commands);
                }
                Ev::Fill(fill) => {
                    let commands = task.on_fill(&fill, now);
                    self.handle(task, commands);
                }
                Ev::Final(cloid, filled) => {
                    let commands = task.on_order_final(&cloid, filled, now);
                    self.handle(task, commands);
                }
            }
            self.queue.sort_by_key(|(due, seq, _)| (*due, *seq));
        }
        self.answer_unknown(task);
        let commands = task.on_tick(self.now);
        self.handle(task, commands);
    }

    /// The host asks what became of the orders whose answer was lost, and gets a word now and then.
    fn answer_unknown<T: RoutedTask>(&mut self, task: &mut T) {
        for cloid in task.unknown_orders() {
            if !self.rng.chance(0.2) {
                continue;
            }
            // one market has it, the others never heard of it
            let told: Option<Vec<Decimal>> =
                self.markets.iter().map(|m| m.status_of(&cloid)).collect();
            let commands = match told {
                Some(filled) => task.on_order_final(&cloid, filled.iter().sum(), self.now),
                None => task.on_order_open(&cloid, self.now),
            };
            self.handle(task, commands);
        }
    }

    /// Lets `ms` pass in 50 ms ticks, books first on each.
    pub fn run<T: RoutedTask>(&mut self, task: &mut T, ms: u64) {
        for _ in 0..ms.div_ceil(50) {
            self.now += 50;
            self.books(task);
            self.tick(task);
        }
    }

    /// Nothing is on its way to the engine.
    pub fn idle(&self) -> bool {
        self.queue.is_empty()
    }

    /// Moves a market's best bid by `ticks` and rebuilds its depth.
    pub fn shift(&mut self, coin: &str, ticks: i32) {
        let szd = self.market(coin).def.szd;
        let bid = px::step_px(self.market(coin).bid, ticks, szd);
        let mut rng = Rng(self.rng.next());
        let market = self.market(coin);
        market.bid = bid;
        market.regen_depth(&mut rng);
    }
}
