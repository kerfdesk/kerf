// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The estimate of an order before it is sent, and the note of it once it is: what the three
//! ways of sending the size are expected to cost, how long they are expected to take and how
//! sure that is (`hl_engines::estimate`), from the book the desk holds, the account's rates and
//! the readings of the market's flow meter.
//!
//! - The ticket's line and the three ways under it read [`Core::flow_reading`] (with the book
//!   walk of `/api/impact`) and work the figures out on the page, with the port of the same
//!   calculation; `POST /api/cost/estimate` answers them whole (`outlook`), for a script and the
//!   MCP tool.
//! - When an order starts (a Smart Maker, a Passive TWAP, a market order of the ticket), the
//!   estimate of the way it was sent is written into the journal ([`JournalEstimate`]) and the
//!   order's fills carry its id: the receipt (`GET /api/cost/receipt`) puts what happened next
//!   to what was expected.
//!
//! Nothing here is on the path of an order: the estimate is worked out after the order's
//! commands were handed to the sender, from what the core already holds.

use super::*;
use crate::journal::JournalEstimate;
use hl_core::cost::Rates;
use hl_engines::estimate::{ways, Flow, Inputs, WayKind, Ways};
use hl_engines::urgency::Urgency;

/// The Passive TWAP of the estimate when the asker names no duration: five minutes.
pub(crate) const TWAP_DEFAULT_S: f64 = 300.0;
/// Orders whose estimate is remembered until their fills come.
const ESTIMATES_KEPT: usize = 512;

/// Which estimate the fills of an order belong to.
#[derive(Default)]
pub(super) struct EstimateLog {
    last_id: u64,
    /// by engine id
    tasks: HashMap<u32, u64>,
    task_order: VecDeque<u32>,
    /// the person's own orders
    orders: HashMap<Cloid, u64>,
    order_order: VecDeque<Cloid>,
}

impl EstimateLog {
    /// An id no estimate of this journal has had: the time, moved on when two share a
    /// millisecond.
    fn next_id(&mut self, now: u64) -> u64 {
        self.last_id = now.max(self.last_id + 1);
        self.last_id
    }

    fn note_task(&mut self, engine_id: u32, est: u64) {
        if self.tasks.insert(engine_id, est).is_none() {
            self.task_order.push_back(engine_id);
            while self.task_order.len() > ESTIMATES_KEPT {
                if let Some(oldest) = self.task_order.pop_front() {
                    self.tasks.remove(&oldest);
                }
            }
        }
    }

    fn note_order(&mut self, cloid: Cloid, est: u64) {
        if self.orders.insert(cloid, est).is_none() {
            self.order_order.push_back(cloid);
            while self.order_order.len() > ESTIMATES_KEPT {
                if let Some(oldest) = self.order_order.pop_front() {
                    self.orders.remove(&oldest);
                }
            }
        }
    }

    /// The estimate the order with this client id was sent under.
    /// The estimate of a task, by its engine.
    pub(super) fn of_task(&self, engine_id: u32) -> Option<u64> {
        self.of(&make_cloid(engine_id, 0, 1))
    }

    pub(super) fn of(&self, cloid: &Cloid) -> Option<u64> {
        if let Some(est) = self.orders.get(cloid) {
            return Some(*est);
        }
        match parse_cloid(cloid) {
            // the stop of a task is not the task's order
            Some((id, leg, _)) if id != 0 && leg != bracket::LEG_SL && leg != bracket::LEG_TP => {
                self.tasks.get(&id).copied()
            }
            _ => None,
        }
    }
}

/// What an estimate is noted for.
pub(super) enum EstimateFor {
    /// a task, by the engine ids of its venues
    Task(Vec<u32>),
    /// one order of the person's
    Order(Cloid),
}

impl Core {
    /// The readings of the market's flow meter for the side an order would rest on (the bids for
    /// a buy). `None` while the meter has read too little of the tape, or without a book.
    pub(super) fn flow_reading(&self, coin: &str, is_buy: bool, now: u64) -> Option<Flow> {
        let meter = self.flows.get(coin).filter(|meter| meter.is_warm(now))?;
        let book = self.books.get(coin)?;
        let level = if is_buy {
            book.best_bid()
        } else {
            book.best_ask()
        }?;
        Some(Flow {
            ahead: to_f64(level.sz),
            trade_rate: meter.trade_rate(is_buy, now),
            cancel_rate: meter.cancel_rate(is_buy, now),
            vol_bps: meter.vol_bps(now),
            event_rate: Some(meter.event_rate(is_buy, now)),
        })
    }

    /// The rates an order of this account on `coin` is estimated at: the exchange's two, and
    /// KERF's where its order would be charged one (none on a spot buy).
    pub(super) fn cost_rates(&self, coin: &str, is_buy: bool) -> Option<Rates> {
        let market = self.universe.get(coin)?;
        Some(Rates {
            taker: market.fees.taker,
            maker: market.fees.maker,
            builder: self.fee_stamp(coin).rate_on(market.is_spot(), is_buy),
        })
    }

    /// The three ways of sending `size` of `coin` now, a Smart Maker of `urgency` and a Passive
    /// TWAP over `twap_s` among them; `bot`: the Smart Maker is a bot's task. `None` without a two-sided book or below one lot.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn ways_for(
        &self,
        coin: &str,
        is_buy: bool,
        size: Decimal,
        urgency: Urgency,
        bot: bool,
        twap_s: f64,
        now: u64,
    ) -> Option<(Ways, f64)> {
        let market = self.universe.get(coin)?;
        let book = self.books.get(coin)?;
        let impact = book_impact(
            book,
            is_buy,
            size,
            market.sz_decimals,
            market.fees.taker,
            market.fees.maker,
            self.free_stamp(coin),
        )?;
        let inputs = Inputs {
            is_buy,
            size: impact.size,
            mid: impact.mid,
            maker_px: impact.maker_px,
            sweep_px: impact.sweep_vwap,
            rates: self.cost_rates(coin, is_buy)?,
            flow: self.flow_reading(coin, is_buy, now),
            plan: urgency.plan(),
            bot,
            twap_s,
        };
        ways(&inputs, &self.queue_model()).map(|ways| (ways, impact.mid))
    }

    /// An order of `size` starts, sent the `way` given: its estimate goes into the journal and
    /// its fills will carry the estimate's id. Without a journal, a book or a size worth
    /// estimating nothing is noted, and the order is none the worse for it.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn note_estimate(
        &mut self,
        what: EstimateFor,
        coin: &str,
        is_buy: bool,
        size: Decimal,
        way: WayKind,
        urgency: Option<Urgency>,
        twap_s: f64,
        now: u64,
    ) {
        if self.journal.is_none() {
            return;
        }
        let bot = match &what {
            EstimateFor::Task(engines) => engines
                .first()
                .is_some_and(|id| self.source_of(Owner::Chase(*id)) == OrderSource::Algorithm),
            EstimateFor::Order(_) => false,
        };
        let Some((ways, mid)) = self.ways_for(
            coin,
            is_buy,
            size,
            urgency.unwrap_or(Urgency::Passive),
            bot,
            twap_s,
            now,
        ) else {
            return;
        };
        let est = match way {
            WayKind::Taker => ways.taker,
            WayKind::SmartMaker => ways.smart_maker,
            WayKind::Twap => ways.twap,
        };
        let id = self.estimates.next_id(now);
        let owner = match what {
            // the label the order's fills carry in the journal (`engine#12`, `manual`)
            EstimateFor::Task(engines) => {
                for engine in &engines {
                    self.estimates.note_task(*engine, id);
                }
                let first = engines.first().copied().unwrap_or_default();
                self.owner_of(Some(&make_cloid(first, 0, 1)))
            }
            EstimateFor::Order(cloid) => {
                self.estimates.note_order(cloid, id);
                self.owner_of(Some(&cloid))
            }
        };
        let name = self.display_name(coin);
        let size = to_f64(size);
        if let Some(journal) = self.journal.as_mut() {
            journal.append_estimate(JournalEstimate {
                t_ms: now,
                id,
                owner,
                coin: coin.to_string(),
                name,
                is_buy,
                sz: size,
                notional_usd: size * mid,
                mid,
                urgency: urgency.filter(|_| way == WayKind::SmartMaker),
                est,
                taker_usd: ways.taker.usd,
            });
        }
    }

    /// What `/api/cost/estimate` adds to its three priced ways: the same three as an outlook,
    /// with the time, the chance and the spread of each.
    pub(super) fn outlook(
        &self,
        coin: &str,
        is_buy: bool,
        size: Decimal,
        urgency: Urgency,
        twap_s: f64,
        now: u64,
    ) -> Value {
        match self.ways_for(coin, is_buy, size, urgency, false, twap_s, now) {
            Some((ways, _)) => json!({
                "urgency": urgency,
                "twap_s": twap_s,
                "taker": ways.taker,
                "smart_maker": ways.smart_maker,
                "twap": ways.twap,
                "cheapest": ways.cheapest,
                "flow": self.flow_reading(coin, is_buy, now),
                "note": "an estimate: usd is the middle outcome (half of such orders cost less), p25_usd and p75_usd its quartiles, median_s the time within which half are done, chance the chance of a complete fill the way it was meant within within_s",
            }),
            None => Value::Null,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cloid(engine: u32, leg: u8, seq: u64) -> Cloid {
        make_cloid(engine, leg, seq)
    }

    #[test]
    fn an_estimate_is_found_by_the_order_and_by_the_task_but_not_by_the_tasks_stop() {
        let mut log = EstimateLog::default();
        let a = log.next_id(1_000);
        let b = log.next_id(1_000);
        let c = log.next_id(900);
        assert_eq!((a, b, c), (1_000, 1_001, 1_002), "ids never repeat");
        log.note_task(7, a);
        log.note_order(cloid(0, 9, 41), b);
        // every order of the task, whatever its sequence
        assert_eq!(log.of(&cloid(7, 0, 1)), Some(a));
        assert_eq!(log.of(&cloid(7, 0, 250)), Some(a));
        // the task's exchange stop and take-profit are judged by their triggers
        assert_eq!(log.of(&cloid(7, bracket::LEG_SL, 1)), None);
        assert_eq!(log.of(&cloid(7, bracket::LEG_TP, 1)), None);
        // the person's own order by its id, another of theirs not at all
        assert_eq!(log.of(&cloid(0, 9, 41)), Some(b));
        assert_eq!(log.of(&cloid(0, 9, 42)), None);
        assert_eq!(log.of(&cloid(8, 0, 1)), None);
    }

    #[test]
    fn the_log_stays_bounded() {
        let mut log = EstimateLog::default();
        for n in 0..(ESTIMATES_KEPT as u32 + 50) {
            log.note_task(n + 1, u64::from(n));
            log.note_order(cloid(0, 9, u64::from(n)), u64::from(n));
        }
        assert_eq!(log.tasks.len(), ESTIMATES_KEPT);
        assert_eq!(log.orders.len(), ESTIMATES_KEPT);
        assert_eq!(log.of(&cloid(1, 0, 1)), None, "the oldest went first");
        assert!(log.of(&cloid(ESTIMATES_KEPT as u32 + 50, 0, 1)).is_some());
    }
}
