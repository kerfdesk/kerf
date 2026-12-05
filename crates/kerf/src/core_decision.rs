//! What the desk knew when it sent an order that can take liquidity, kept until its fill comes:
//! the mid of the market (the price the decision was taken at) and, for a stop, its trigger price.
//! The journal writes them on the fill (`decision_px`, `trigger_px`), and the Execution Leak Audit
//! (`crate::tca`) measures slippage and stop overrun against them.
//!
//! Nothing here is on the maker path: a post-only order and a `batchModify` are never noted. A
//! taker order is noted in a ring of fixed size made once (a write into an array, no allocation);
//! a stop, which may rest for days, in a small bounded map (stops are placed a few times a day).

use super::*;

/// Taker orders remembered: a fill follows its order within moments.
const SENT_KEPT: usize = 256;
/// Stops remembered: a stop may rest long, so more of them.
const STOPS_KEPT: usize = 1_024;

pub(super) struct DecisionLog {
    ring: Vec<Option<(Cloid, f64)>>,
    next: usize,
    stops: HashMap<Cloid, f64>,
    stop_order: VecDeque<Cloid>,
}

impl Default for DecisionLog {
    fn default() -> Self {
        DecisionLog {
            ring: vec![None; SENT_KEPT],
            next: 0,
            stops: HashMap::new(),
            stop_order: VecDeque::new(),
        }
    }
}

impl DecisionLog {
    /// A taker order was sent at this mid.
    pub(super) fn note_sent(&mut self, cloid: Cloid, mid: f64) {
        self.ring[self.next] = Some((cloid, mid));
        self.next = (self.next + 1) % SENT_KEPT;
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

    /// The mid at which the order of `cloid` was sent.
    pub(super) fn mid_for(&self, cloid: &Cloid) -> Option<f64> {
        self.ring
            .iter()
            .flatten()
            .find(|(sent, _)| sent == cloid)
            .map(|(_, mid)| *mid)
    }

    pub(super) fn trigger_for(&self, cloid: &Cloid) -> Option<f64> {
        self.stops.get(cloid).copied()
    }
}

impl Core {
    /// Notes what an order sent now is judged against, for the orders that can take liquidity
    /// (`Ioc`, `Gtc`) and for the stops; a post-only order and a modification are left alone.
    pub(super) fn note_sent(&mut self, cmd: &ExecCmd) {
        match cmd {
            ExecCmd::Place {
                coin, tif, cloid, ..
            } if *tif != Tif::Alo => {
                if let Some(mid) = self
                    .mid_of(coin)
                    .filter(|mid| mid.is_finite() && *mid > 0.0)
                {
                    self.sent.note_sent(*cloid, mid);
                }
            }
            ExecCmd::PlaceTrigger {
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

    /// What a fill's order was sent at: (the mid, the trigger price of a stop).
    pub(super) fn sent_for(&self, cloid: Option<&Cloid>) -> (Option<f64>, Option<f64>) {
        match cloid {
            Some(cloid) => (self.sent.mid_for(cloid), self.sent.trigger_for(cloid)),
            None => (None, None),
        }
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

    /// The core notes what it sends: a taker order's mid, a stop's trigger, never a post-only
    /// order; and the fill's journal line carries them.
    #[test]
    fn the_core_notes_taker_orders_and_stops_but_not_maker_orders() {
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
        core.note_sent(&place(Tif::Ioc, 1));
        core.note_sent(&place(Tif::Gtc, 2));
        core.note_sent(&place(Tif::Alo, 3));
        core.note_sent(&ExecCmd::PlaceTrigger {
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
        });
        assert_eq!(core.sent_for(Some(&Cloid([1; 16]))), (Some(mid), None));
        assert_eq!(core.sent_for(Some(&Cloid([2; 16]))), (Some(mid), None));
        assert_eq!(
            core.sent_for(Some(&Cloid([3; 16]))),
            (None, None),
            "post-only: nothing noted"
        );
        assert_eq!(core.sent_for(Some(&Cloid([4; 16]))), (None, Some(9.0)));
        assert_eq!(core.sent_for(None), (None, None));
    }
}
