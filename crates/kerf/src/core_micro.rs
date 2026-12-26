// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Order flow signals of the followed markets ([`hl_engines::microstructure`]): weighted book
//! imbalance, VPIN and absorption at the touch, fed from the books and prints the core already
//! receives, handed to the Smart Maker tasks of the market before each book (their Toxicity
//! Guard), and shown for the selected market (`state.micro`).

use super::*;
use hl_engines::microstructure::{FlowSignals, Microstructure};

#[derive(Default)]
pub(super) struct MicroDesk {
    markets: HashMap<String, Microstructure>,
}

impl Core {
    /// A book of a followed market: its signals move on.
    pub(super) fn micro_book(&mut self, book: &L2Book, now: u64) {
        if !self.fine_subs.contains(&book.coin) {
            return;
        }
        let Some(market) = self.universe.get(&book.coin) else {
            return;
        };
        let Some(mid) = book.mid() else {
            return;
        };
        let tick = px::to_f64(px::tick_at(px::from_f64(mid), market.grid()));
        let day_volume = self
            .ctxs
            .get(&book.coin)
            .map(|c| c.day_ntl_vlm)
            .or_else(|| market.ctx.map(|c| c.day_ntl_vlm))
            .unwrap_or(0.0);
        self.micro
            .markets
            .entry(book.coin.clone())
            .or_insert_with(|| Microstructure::new(day_volume))
            .on_book(book, tick, now);
    }

    /// Prints of the followed markets.
    pub(super) fn micro_trades(&mut self, trades: &[hl_core::ws::Trade], now: u64) {
        for trade in trades {
            if let Some(market) = self.micro.markets.get_mut(&trade.coin) {
                market.on_trade(trade, now);
            }
        }
    }

    /// What a market's Smart Maker tasks read of its flow now.
    pub(super) fn micro_signals(&self, coin: &str, now: u64) -> Option<FlowSignals> {
        self.micro.markets.get(coin).map(|m| m.signals(now))
    }

    /// The markets no longer followed lose their signals.
    pub(super) fn micro_follow(&mut self) {
        let followed = &self.fine_subs;
        self.micro.markets.retain(|coin, _| followed.contains(coin));
    }

    /// The absorptions seen on a market, newest first.
    pub(super) fn micro_absorptions(
        &self,
        coin: &str,
    ) -> Vec<hl_engines::microstructure::AbsorptionEvent> {
        self.micro
            .markets
            .get(coin)
            .map(|m| m.absorptions().copied().collect())
            .unwrap_or_default()
    }

    /// The selected market's signals as the desk shows them.
    pub(super) fn micro_view(&self, now: u64) -> Value {
        self.micro_view_of(&self.selected.clone(), now)
    }

    /// A followed market's signals (`null` before its first book).
    pub(super) fn micro_view_of(&self, coin: &str, now: u64) -> Value {
        let Some(market) = self.micro.markets.get(coin) else {
            return Value::Null;
        };
        let vpin = market.vpin();
        json!({
            "coin": coin,
            "obi": market.obi(),
            "vpin": vpin.value(),
            "vpin_buckets": vpin.buckets(),
            "vpin_window": hl_engines::microstructure::VPIN_DEFAULT_BUCKETS,
            "vpin_filling": vpin.filling(),
            "bucket_usd": vpin.bucket_usd(),
            "absorbing": market.absorbing(now),
            "absorptions": market.absorptions().collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::ws::Trade;

    /// The desk's signals follow the selected market's book and prints, and a Smart Maker of the
    /// market with the guard on reads them before the book: off the book on toxic flow.
    #[test]
    fn signals_reach_the_view_and_the_smart_maker() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.on_api(ApiRequest::Select { coin: coin.clone() })
            .unwrap();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 5)));
        let view = core.micro_view(now_ms());
        assert_eq!(view["coin"], json!(coin));
        let obi = view["obi"].as_f64().unwrap();
        assert!((-1.0..=1.0).contains(&obi));
        assert!(view["vpin"].is_null(), "no full bucket yet");
        // one-sided selling: VPIN rises
        for tid in 1..=40 {
            core.on_ws(WsEvent::Trades(vec![Trade {
                coin: coin.clone(),
                side: "A".into(),
                px: "99.9".parse().unwrap(),
                sz: "100".parse().unwrap(),
                time: now_ms(),
                tid,
                users: None,
            }]));
        }
        let view = core.micro_view(now_ms());
        assert!(view["vpin"].as_f64().unwrap() > 0.9, "{view}");
        assert!(core.micro_signals(&coin, now_ms()).unwrap().vpin.is_some());
        // another market selected: nothing to show for it before its first book
        let other = core.universe.markets[1].coin.clone();
        core.on_api(ApiRequest::Select { coin: other }).unwrap();
        assert!(core.micro_view(now_ms()).is_null());
    }
}
