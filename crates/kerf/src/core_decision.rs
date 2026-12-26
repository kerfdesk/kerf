// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the desk knew when it sent an order, kept until its fills come: the mid of the market
//! then (the price the decision was taken at), the mid when the ticket of the order was opened
//! (when the page said so), and, for a stop, its trigger price. The journal writes them on the
//! fill (`decision_px`, `open_px`, `trigger_px`), and the one calculation of execution cost
//! (`hl_core::cost`) measures slippage, the cost of the wait and the overrun of stops against them.
//!
//! Whose mid a fill is measured against:
//! - a task that works one order of the person's until it is done (Smart Maker, a split, a Passive
//!   TWAP, an Iceberg): the mid when the task sent its FIRST order, for every fill of the task,
//!   whatever re-quotes and crossings followed. What the algorithm did after the decision is its
//!   cost;
//! - any other order (the person's own from the ticket or the DOM, a rung of a ladder, a pair's
//!   leg, a conditional entry, a guard's or FLATTEN ALL's close): the mid when that order was sent.
//!
//! Nothing here is on the re-quote path: a `batchModify` is never noted. A task's first order is
//! one insert into a small map and its later orders one lookup in it; an order that takes at once
//! (`Ioc`) is a write into a ring of fixed size made once (no allocation); an order that may rest
//! (`Alo`, `Gtc`) and a stop, which may rest for days, go into small bounded maps.

use super::*;

/// Taker orders remembered: a fill follows its order within moments.
const SENT_KEPT: usize = 256;
/// Stops remembered: a stop may rest long, so more of them.
const STOPS_KEPT: usize = 1_024;
/// Resting orders of the person's remembered, and tasks.
const RESTING_KEPT: usize = 1_024;
const TASKS_KEPT: usize = 512;
/// A ticket touched longer ago than this was abandoned: its mid is not the order's.
const TICKET_OPEN_MS: u64 = 30 * 60_000;

/// The mids an order was sent with.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Sent {
    /// the mid when the order (or its task's first order) was sent
    pub mid: f64,
    /// the mid when its ticket was opened, when the page said so
    pub open: Option<f64>,
    /// half the spread of the market then, in bps
    pub spread_bps: Option<f64>,
}

pub(super) struct DecisionLog {
    ring: Vec<Option<(Cloid, Sent)>>,
    next: usize,
    resting: HashMap<Cloid, Sent>,
    resting_order: VecDeque<Cloid>,
    /// by engine id
    tasks: HashMap<u32, Sent>,
    task_order: VecDeque<u32>,
    stops: HashMap<Cloid, f64>,
    stop_order: VecDeque<Cloid>,
    /// a ticket the page said was opened: the market, the mid then, when
    opened: HashMap<String, (f64, u64)>,
}

impl Default for DecisionLog {
    fn default() -> Self {
        DecisionLog {
            ring: vec![None; SENT_KEPT],
            next: 0,
            resting: HashMap::new(),
            resting_order: VecDeque::new(),
            tasks: HashMap::new(),
            task_order: VecDeque::new(),
            stops: HashMap::new(),
            stop_order: VecDeque::new(),
            opened: HashMap::new(),
        }
    }
}

impl DecisionLog {
    /// A taker order was sent at this mid.
    #[cfg(test)]
    pub(super) fn note_sent(&mut self, cloid: Cloid, mid: f64) {
        self.note_taker(
            cloid,
            Sent {
                mid,
                open: None,
                spread_bps: None,
            },
        );
    }

    fn note_taker(&mut self, cloid: Cloid, sent: Sent) {
        self.ring[self.next] = Some((cloid, sent));
        self.next = (self.next + 1) % SENT_KEPT;
    }

    /// An order that may rest was sent.
    fn note_resting(&mut self, cloid: Cloid, sent: Sent) {
        if self.resting.insert(cloid, sent).is_none() {
            self.resting_order.push_back(cloid);
            while self.resting_order.len() > RESTING_KEPT {
                if let Some(oldest) = self.resting_order.pop_front() {
                    self.resting.remove(&oldest);
                }
            }
        }
    }

    /// The first order of a task was sent (a later one changes nothing). Whether this was it.
    fn note_task(&mut self, engine_id: u32, sent: Sent) -> bool {
        if self.tasks.contains_key(&engine_id) {
            return false;
        }
        self.tasks.insert(engine_id, sent);
        self.task_order.push_back(engine_id);
        while self.task_order.len() > TASKS_KEPT {
            if let Some(oldest) = self.task_order.pop_front() {
                self.tasks.remove(&oldest);
            }
        }
        true
    }

    /// A stop (or take-profit) trigger order was sent with this trigger price.
    pub(super) fn note_stop(&mut self, cloid: Cloid, trigger_px: f64) {
        if self.stops.insert(cloid, trigger_px).is_none() {
            self.stop_order.push_back(cloid);
            while self.stop_order.len() > STOPS_KEPT {
                if let Some(oldest) = self.stop_order.pop_front() {
                    self.stops.remove(&oldest);
                }
            }
        }
    }

    /// The page says the ticket of `coin` was opened (the person's first touch of it since the
    /// last order). The first word stands until an order takes it or it grows old.
    pub(super) fn note_open(&mut self, coin: &str, mid: f64, now: u64) {
        match self.opened.get(coin) {
            Some((_, at)) if now.saturating_sub(*at) <= TICKET_OPEN_MS => {}
            _ => {
                // a handful of markets at most: the page has one ticket
                if self.opened.len() >= 64 {
                    self.opened.clear();
                }
                self.opened.insert(coin.to_string(), (mid, now));
            }
        }
    }

    /// The mid the ticket of `coin` was opened at, taken by the order sent now.
    fn take_open(&mut self, coin: &str, now: u64) -> Option<f64> {
        self.opened
            .remove(coin)
            .filter(|(_, at)| now.saturating_sub(*at) <= TICKET_OPEN_MS)
            .map(|(mid, _)| mid)
    }

    /// What the order of `cloid` was sent with: its task's, or its own.
    pub(super) fn sent(&self, cloid: &Cloid) -> Option<Sent> {
        if let Some(task) = parse_cloid(cloid).and_then(|(id, _, _)| self.tasks.get(&id)) {
            return Some(*task);
        }
        self.ring
            .iter()
            .flatten()
            .find(|(sent, _)| sent == cloid)
            .map(|(_, sent)| *sent)
            .or_else(|| self.resting.get(cloid).copied())
    }

    /// The mid at which the order of `cloid` was sent.
    pub(super) fn mid_for(&self, cloid: &Cloid) -> Option<f64> {
        self.sent(cloid).map(|sent| sent.mid)
    }

    pub(super) fn trigger_for(&self, cloid: &Cloid) -> Option<f64> {
        self.stops.get(cloid).copied()
    }
}

/// Whether every fill of the owner's task is measured against the mid of the task's first order.
fn task_scoped(owner: Owner) -> bool {
    matches!(
        owner,
        Owner::Chase(_) | Owner::Router(_) | Owner::Twap(_) | Owner::Iceberg(_)
    )
}

impl Core {
    /// Notes what an order sent now is judged against: the mid of its market (and the mid its
    /// ticket was opened at), and for a stop its trigger. A modification is left alone; a changed
    /// stop is a new order under a new number, and its trigger is noted for that one.
    pub(super) fn note_sent(&mut self, owner: Owner, cmd: &ExecCmd) {
        match cmd {
            ExecCmd::Place {
                coin, tif, cloid, ..
            } => self.note_order(owner, coin, *tif, *cloid),
            ExecCmd::PlaceBatch { coin, orders, .. } => {
                for order in orders {
                    self.note_order(owner, coin, order.tif, order.cloid);
                }
            }
            ExecCmd::PlaceTpsl {
                coin,
                entry,
                children,
                ..
            } => {
                self.note_order(owner, coin, entry.tif, entry.cloid);
                for child in children {
                    let trigger = to_f64(child.trigger_px);
                    if trigger.is_finite() && trigger > 0.0 {
                        self.sent.note_stop(child.cloid, trigger);
                    }
                }
            }
            ExecCmd::PlaceTrigger {
                trigger_px, cloid, ..
            }
            | ExecCmd::ModifyTrigger {
                trigger_px, cloid, ..
            } => {
                let trigger = to_f64(*trigger_px);
                if trigger.is_finite() && trigger > 0.0 {
                    self.sent.note_stop(*cloid, trigger);
                }
            }
            _ => {}
        }
    }

    fn note_order(&mut self, owner: Owner, coin: &str, tif: Tif, cloid: Cloid) {
        let scoped = task_scoped(owner);
        // a task already noted: nothing to read, nothing to write (the re-post of a chase)
        if scoped {
            if let Some((id, _, _)) = parse_cloid(&cloid) {
                if self.sent.tasks.contains_key(&id) {
                    return;
                }
            }
        }
        // a protective order that rests (a take-profit limit of a guard) is judged by nothing
        let person = owner.source() != OrderSource::Protective;
        if !person && tif == Tif::Alo {
            return;
        }
        let Some(mid) = self
            .mid_of(coin)
            .filter(|mid| mid.is_finite() && *mid > 0.0)
        else {
            return;
        };
        let open = if person {
            self.sent.take_open(coin, now_ms())
        } else {
            None
        };
        let spread_bps = self
            .books
            .get(coin)
            .and_then(|book| Some((book.best_bid()?, book.best_ask()?)))
            .map(|(bid, ask)| (to_f64(ask.px) - to_f64(bid.px)) / 2.0 / mid * 10_000.0)
            .filter(|bps| bps.is_finite() && *bps >= 0.0);
        let sent = Sent {
            mid,
            open,
            spread_bps,
        };
        match parse_cloid(&cloid) {
            Some((id, _, _)) if scoped => {
                self.sent.note_task(id, sent);
            }
            _ if tif == Tif::Ioc => self.sent.note_taker(cloid, sent),
            _ => self.sent.note_resting(cloid, sent),
        }
    }

    /// The page opened the ticket of `coin`: the mid now is kept for the order that follows.
    pub(super) fn ticket_opened(&mut self, coin: &str) -> Result<Value, String> {
        let mid = self
            .mid_of(coin)
            .filter(|mid| mid.is_finite() && *mid > 0.0)
            .ok_or_else(|| format!("no price for {coin} yet"))?;
        let now = now_ms();
        self.sent.note_open(coin, mid, now);
        Ok(json!({ "coin": coin, "mid": mid, "t_ms": now }))
    }

    /// What a fill's order was sent at: (the mid, the trigger price of a stop).
    pub(super) fn sent_for(&self, cloid: Option<&Cloid>) -> (Option<f64>, Option<f64>) {
        match cloid {
            Some(cloid) => (self.sent.mid_for(cloid), self.sent.trigger_for(cloid)),
            None => (None, None),
        }
    }

    /// Half the spread of the market when a fill's order was sent, in bps.
    pub(super) fn spread_for(&self, cloid: Option<&Cloid>) -> Option<f64> {
        cloid
            .and_then(|cloid| self.sent.sent(cloid))
            .and_then(|sent| sent.spread_bps)
    }

    /// The mid the ticket of a fill's order was opened at.
    pub(super) fn opened_for(&self, cloid: Option<&Cloid>) -> Option<f64> {
        cloid
            .and_then(|cloid| self.sent.sent(cloid))
            .and_then(|sent| sent.open)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cloid(n: u8) -> Cloid {
        Cloid([n; 16])
    }

    #[test]
    fn a_taker_order_and_a_stop_are_remembered_until_their_fill() {
        let mut log = DecisionLog::default();
        log.note_sent(cloid(1), 100.5);
        log.note_stop(cloid(2), 95.0);
        assert_eq!(log.mid_for(&cloid(1)), Some(100.5));
        assert_eq!(log.trigger_for(&cloid(2)), Some(95.0));
        assert_eq!(
            (log.mid_for(&cloid(2)), log.trigger_for(&cloid(1))),
            (None, None)
        );
        assert_eq!(log.mid_for(&cloid(9)), None);
    }

    #[test]
    fn the_ring_and_the_stop_map_stay_bounded() {
        let mut log = DecisionLog::default();
        for n in 0..=SENT_KEPT {
            let mut id = [0u8; 16];
            id[..8].copy_from_slice(&(n as u64).to_be_bytes());
            log.note_sent(Cloid(id), n as f64 + 1.0);
        }
        assert_eq!(log.ring.len(), SENT_KEPT, "the ring never grows");
        let first = Cloid([0; 16]);
        assert_eq!(log.mid_for(&first), None, "the oldest was overwritten");
        let mut newest = [0u8; 16];
        newest[..8].copy_from_slice(&(SENT_KEPT as u64).to_be_bytes());
        assert_eq!(log.mid_for(&Cloid(newest)), Some(SENT_KEPT as f64 + 1.0));
        for n in 0..(STOPS_KEPT + 10) {
            let mut id = [7u8; 16];
            id[..8].copy_from_slice(&(n as u64).to_be_bytes());
            log.note_stop(Cloid(id), n as f64 + 1.0);
        }
        assert_eq!(log.stops.len(), STOPS_KEPT);
        assert_eq!(log.stop_order.len(), STOPS_KEPT);
        // noting a stop again (a replaced trigger) updates it and does not use up a place
        let mut again = [7u8; 16];
        again[..8].copy_from_slice(&((STOPS_KEPT + 9) as u64).to_be_bytes());
        log.note_stop(Cloid(again), 42.0);
        assert_eq!(log.trigger_for(&Cloid(again)), Some(42.0));
        assert_eq!(log.stops.len(), STOPS_KEPT);
    }

    /// The core notes what it sends: the mid of an order of the person's (taker or resting), a
    /// stop's trigger, never a protective order that rests.
    #[test]
    fn the_core_notes_the_persons_orders_and_stops() {
        let (mut core, _rx, _ui) = super::super::offline_core(8);
        let market = core.universe.markets[0].clone();
        core.on_ws(WsEvent::Book(super::super::synthetic_book(
            &market.coin,
            10.0,
            1,
        )));
        let mid = core.mid_of(&market.coin).expect("a book");
        let place = |tif, n: u8| ExecCmd::Place {
            req_id: 1,
            coin: market.coin.clone(),
            asset: market.asset_id,
            is_buy: true,
            px: Decimal::from(10),
            sz: Decimal::from(2),
            tif,
            reduce_only: false,
            cloid: Cloid([n; 16]),
        };
        core.note_sent(Owner::Manual, &place(Tif::Ioc, 1));
        core.note_sent(Owner::Manual, &place(Tif::Gtc, 2));
        core.note_sent(Owner::Guard, &place(Tif::Alo, 3));
        core.note_sent(
            Owner::Bracket(1),
            &ExecCmd::PlaceTrigger {
                req_id: 2,
                coin: market.coin.clone(),
                asset: market.asset_id,
                is_buy: false,
                trigger_px: Decimal::from(9),
                limit_px: Decimal::from(8),
                sz: Decimal::from(2),
                tpsl: hl_engines::Tpsl::Sl,
                reduce_only: true,
                cloid: Cloid([4; 16]),
            },
        );
        assert_eq!(core.sent_for(Some(&Cloid([1; 16]))), (Some(mid), None));
        assert_eq!(core.sent_for(Some(&Cloid([2; 16]))), (Some(mid), None));
        assert_eq!(
            core.sent_for(Some(&Cloid([3; 16]))),
            (None, None),
            "a protective order that rests: nothing noted"
        );
        assert_eq!(core.sent_for(Some(&Cloid([4; 16]))), (None, Some(9.0)));
        assert_eq!(core.sent_for(None), (None, None));
    }

    /// A task that works one order is measured from its first order: every later order of it, and
    /// every fill, carries that mid. A rung of a ladder is its own order. The ticket's mid goes to
    /// the order sent after it and to no other.
    #[test]
    fn a_task_is_measured_from_its_first_order_and_the_ticket_mid_is_taken_once() {
        let (mut core, _rx, _ui) = super::super::offline_core(8);
        let market = core.universe.markets[0].clone();
        let book = |px: f64, n: u64| super::super::synthetic_book(&market.coin, px, n);
        core.on_ws(WsEvent::Book(book(10.0, 1)));
        let first_mid = core.mid_of(&market.coin).unwrap();
        let place = |tif, cloid: Cloid| ExecCmd::Place {
            req_id: 1,
            coin: market.coin.clone(),
            asset: market.asset_id,
            is_buy: true,
            px: Decimal::from(10),
            sz: Decimal::from(2),
            tif,
            reduce_only: false,
            cloid,
        };
        // the page opened the ticket; the market moves; the Smart Maker starts
        core.ticket_opened(&market.coin).unwrap();
        core.on_ws(WsEvent::Book(book(11.0, 2)));
        let sent_mid = core.mid_of(&market.coin).unwrap();
        assert!(sent_mid > first_mid);
        let chase = Owner::Chase(7);
        core.note_sent(chase, &place(Tif::Alo, make_cloid(7, 0, 1)));
        // the market moves on; the chase re-posts and at last crosses
        core.on_ws(WsEvent::Book(book(12.0, 3)));
        core.note_sent(chase, &place(Tif::Alo, make_cloid(7, 0, 2)));
        core.note_sent(chase, &place(Tif::Ioc, make_cloid(7, 0, 3)));
        for seq in 1..=3 {
            let cloid = make_cloid(7, 0, seq);
            assert_eq!(core.sent_for(Some(&cloid)), (Some(sent_mid), None), "{seq}");
            assert_eq!(core.opened_for(Some(&cloid)), Some(first_mid), "{seq}");
        }
        // a fill of the task whose order was never noted (a re-quote by batchModify) too
        assert_eq!(
            core.sent_for(Some(&make_cloid(7, 0, 99))),
            (Some(sent_mid), None)
        );
        // the ticket's mid was taken: the next order has none
        let now_mid = core.mid_of(&market.coin).unwrap();
        core.note_sent(Owner::Manual, &place(Tif::Gtc, make_cloid(0, 0, 50)));
        assert_eq!(
            core.sent_for(Some(&make_cloid(0, 0, 50))),
            (Some(now_mid), None)
        );
        assert_eq!(core.opened_for(Some(&make_cloid(0, 0, 50))), None);
        // a ladder's rungs are orders of their own, each at the mid it was sent at
        core.note_sent(Owner::Ladder(9), &place(Tif::Alo, make_cloid(9, 0, 1)));
        core.on_ws(WsEvent::Book(book(13.0, 4)));
        core.note_sent(Owner::Ladder(9), &place(Tif::Alo, make_cloid(9, 0, 2)));
        assert_eq!(core.sent_for(Some(&make_cloid(9, 0, 1))).0, Some(now_mid));
        assert_eq!(
            core.sent_for(Some(&make_cloid(9, 0, 2))).0,
            core.mid_of(&market.coin)
        );
        // a ticket opened long ago was abandoned
        let mut log = DecisionLog::default();
        log.note_open("BTC", 100.0, 1_000);
        log.note_open("BTC", 105.0, 2_000);
        assert_eq!(
            log.take_open("BTC", 3_000),
            Some(100.0),
            "the first touch stands"
        );
        log.note_open("BTC", 100.0, 1_000);
        assert_eq!(log.take_open("BTC", 1_000 + TICKET_OPEN_MS + 1), None);
        // the maps stay bounded
        for n in 0..(RESTING_KEPT as u64 + 10) {
            log.note_resting(
                make_cloid(0, 0, n),
                Sent {
                    mid: 1.0,
                    open: None,
                    spread_bps: None,
                },
            );
        }
        assert_eq!(log.resting.len(), RESTING_KEPT);
        for id in 0..(TASKS_KEPT as u32 + 10) {
            log.note_task(
                id,
                Sent {
                    mid: 1.0,
                    open: None,
                    spread_bps: None,
                },
            );
        }
        assert_eq!(log.tasks.len(), TASKS_KEPT);
    }
}
