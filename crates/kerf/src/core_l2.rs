// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's side of the L2 recording (`l2rec`): the Record L2 button starts a recording of the
//! market the desk follows, the feeds the core already reads fill it, and it ends by itself at its
//! caps. Everything it does on the core's thread is a few comparisons while nothing is recorded,
//! and delta-encoding into a reused buffer while something is; the compressing and the writing are
//! another thread's.

use super::*;
use crate::l2rec::{self, L2Op, Limits};

impl Core {
    pub(super) fn l2_request(&mut self, op: L2Op, now: u64) -> Result<Value, String> {
        match op {
            L2Op::Status => Ok(json!(self.l2.status(now))),
            L2Op::Start { coin, minutes } => {
                if self.offline {
                    return Err("this desk has no market data to record".into());
                }
                let coin = coin.unwrap_or_else(|| self.selected.clone());
                let market = self
                    .universe
                    .get(&coin)
                    .ok_or_else(|| format!("unknown market {coin}"))?;
                // what the desk receives is what is recorded: a market it does not follow sends nothing
                if !self.fine_subs.contains(&coin) {
                    return Err(format!(
                        "the desk is not following {coin}: select it on the chart first"
                    ));
                }
                let header = l2rec::header_of(&l2rec::Market {
                    coin: &market.coin,
                    network: &self.network.to_string(),
                    source: "desk",
                    asset_id: market.asset_id,
                    sz_decimals: market.sz_decimals,
                    spot: market.is_spot(),
                    growth_mode: market.growth_mode,
                    maker_fee: market.fees.maker,
                    taker_fee: market.fees.taker,
                    reference: hl_core::endpoints::reference_feeds_allowed(),
                });
                let dir = self.cfg.dir().join(l2rec::SUBDIR);
                self.l2
                    .start(&dir, header, minutes, Limits::default(), now)?;
                // the file begins with the book the desk holds now
                if let Some(book) = self.books.get(&coin) {
                    self.l2.on_book(book, now);
                }
                if !self.ws_connected {
                    self.l2.on_connection(false, now);
                }
                // the quotes of Binance for the same asset, when the reference feeds are on
                if let Some(symbol) = hl_core::reference::symbols_for(&coin)
                    .into_iter()
                    .find(|s| s.source == hl_core::reference::Source::Binance)
                {
                    self.l2.follow_reference(symbol.symbol, symbol.scale);
                }
                tracing::info!("L2 recording of {coin} started ({minutes} min)");
                Ok(json!(self.l2.status(now)))
            }
            L2Op::Stop => {
                self.l2.stop("stopped", now);
                Ok(json!(self.l2.status(now)))
            }
        }
    }

    /// Every tick: frames close on their age, and a recording at its cap ends (the page is told).
    pub(super) fn l2_tick(&mut self, now: u64) {
        if !self.l2.is_on() {
            return;
        }
        let coin = self.l2.coin().unwrap_or_default().to_string();
        if let Some(why) = self.l2.tick(now) {
            self.alert(
                AlertLevel::Info,
                &coin,
                format!("the L2 recording of {coin} ended: {why}"),
            );
        }
    }
}
