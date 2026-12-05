//! Two requests behind the trading hotkeys. A market order: an IOC priced through the touch by
//! a slippage cap, never an unbounded one, checked like any other entry (fresh data, the HIP-3
//! Guard, the $10 minimum, the Tilt Guard). And "cancel the last order": the newest resting
//! order of the desk, or the task that works it.

use super::*;

/// How far through the touch a market order may fill when the caller names no cap, in bps.
const DEFAULT_SLIPPAGE_BPS: f64 = 50.0;
const MAX_SLIPPAGE_BPS: f64 = 500.0;

#[derive(Debug, Clone, Deserialize)]
pub struct MarketOrderParams {
    pub coin: String,
    pub is_buy: bool,
    /// the size in USD, or
    #[serde(default)]
    pub usd: Option<f64>,
    /// the size in coins
    #[serde(default)]
    pub size: Option<f64>,
    /// how far through the touch it may fill (default 50, at most 500 bps)
    #[serde(default)]
    pub slippage_bps: Option<f64>,
    #[serde(default)]
    pub reduce_only: bool,
}

impl Core {
    pub(super) fn market_order(
        &mut self,
        params: &MarketOrderParams,
        now: u64,
    ) -> Result<Value, String> {
        let coin = params.coin.as_str();
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let (spot, sz_decimals) = (market.is_spot(), market.sz_decimals);
        let bps = params.slippage_bps.unwrap_or(DEFAULT_SLIPPAGE_BPS);
        if !(bps.is_finite() && (1.0..=MAX_SLIPPAGE_BPS).contains(&bps)) {
            return Err(format!(
                "the slippage cap is 1 to {MAX_SLIPPAGE_BPS:.0} bps"
            ));
        }
        if spot && params.reduce_only {
            return Err("a spot order cannot be reduce-only: sell the tokens you hold".into());
        }
        // an order that only takes exposure off is never held back by stale data or a guard
        let reduces = params.reduce_only || (spot && !params.is_buy);
        if !reduces {
            if self.reduce_only.contains(coin) {
                return Err("HIP-3 Guard has this market in reduce-only mode".into());
            }
            if self.paused.contains(coin) {
                return Err("HIP-3 Guard has paused this market".into());
            }
            self.require_fresh(coin, now)?;
        }
        let mid = self
            .mid_of(coin)
            .ok_or("no price for this market yet - select it and retry")?;
        let size = match (params.size, params.usd) {
            (Some(size), _) if size > 0.0 && size.is_finite() => {
                px::round_sz(px::from_f64(size), sz_decimals)
            }
            (_, Some(usd)) if usd > 0.0 && usd.is_finite() => {
                hl_engines::size_for_usd(usd, mid, sz_decimals)
            }
            _ => return Err("enter a size".into()),
        };
        if size <= Decimal::ZERO {
            return Err("the size rounds to zero on this market's lot".into());
        }
        let position = self.position_of(coin);
        let size = if params.reduce_only {
            let against = !position.is_zero() && (position > Decimal::ZERO) != params.is_buy;
            if !against {
                return Err("no position on this market to reduce on that side".into());
            }
            size.min(position.abs())
        } else {
            size
        };
        let notional = to_f64(size) * mid;
        // Hyperliquid takes an order under $10 only when it closes the whole position
        let closes_all = params.reduce_only && size == position.abs();
        if notional < hl_engines::MIN_ORDER_NOTIONAL && !closes_all {
            return Err("order must be worth at least $10".into());
        }
        if !reduces {
            self.tilt_gate(coin, params.is_buy, Some(to_f64(size)), Some(notional), now)?;
        }
        let limit = self.ioc_limit_at(coin, params.is_buy, bps)?;
        let asset = self.universe.get(coin).ok_or("unknown market")?.asset_id;
        let req_id = self.next_manual_req();
        self.exec(
            Owner::Manual,
            ExecCmd::Place {
                req_id,
                coin: coin.to_string(),
                asset,
                is_buy: params.is_buy,
                px: limit,
                sz: size,
                tif: Tif::Ioc,
                reduce_only: params.reduce_only,
                cloid: make_cloid(0, 9, req_id),
            },
        );
        Ok(json!({
            "coin": coin,
            "side": if params.is_buy { "buy" } else { "sell" },
            "size": px::wire(size),
            "limit_px": px::wire(limit),
            "slippage_bps": bps,
            "notional_usd": notional,
            "reduce_only": params.reduce_only,
        }))
    }

    /// The newest resting order of the desk (on `coin`, or on any market) is canceled; an order
    /// a task works stops that task, as a cancel from the orders table does. Exchange stops and
    /// take-profits are protection, not "the last order": they are left alone.
    pub(super) fn cancel_last(&mut self, coin: Option<&str>, now: u64) -> Result<Value, String> {
        let last = self
            .orders_view()
            .into_iter()
            .filter(|o| o.tpsl.is_none() && o.trigger_px.is_none())
            .filter(|o| coin.is_none_or(|coin| o.coin == coin))
            .max_by_key(|o| (o.t_ms, o.oid));
        let Some(order) = last else {
            return Err(match coin {
                Some(coin) => format!("no resting order on {} to cancel", self.display_name(coin)),
                None => "no resting order to cancel".into(),
            });
        };
        let mut done = self.cancel_order(&order.coin, order.oid, now)?;
        done["oid"] = json!(order.oid);
        done["coin"] = json!(order.coin);
        done["name"] = json!(self.display_name(&order.coin));
        done["side"] = json!(if order.is_buy { "buy" } else { "sell" });
        done["px"] = json!(order.px);
        done["owner"] = json!(order.owner);
        Ok(done)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_engines::tilt::{TiltConfig, TiltMode};

    fn quote(core: &mut Core, coin: &str, px: f64) {
        core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    }

    fn order(coin: &str, is_buy: bool, usd: f64) -> MarketOrderParams {
        MarketOrderParams {
            coin: coin.into(),
            is_buy,
            usd: Some(usd),
            size: None,
            slippage_bps: None,
            reduce_only: false,
        }
    }

    #[test]
    fn a_market_order_is_a_capped_ioc_checked_like_any_entry() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let now = now_ms();
        let done = core.market_order(&order(&coin, true, 300.0), now).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(done["side"], "buy");
        assert_eq!(done["slippage_bps"], 50.0);
        let limit: f64 = done["limit_px"].as_str().unwrap().parse().unwrap();
        let ask = to_f64(core.books[&coin].best_ask().unwrap().px);
        assert!(limit > ask && limit <= ask * 1.0051, "{limit} vs {ask}");
        assert_eq!(core.paper.position(&coin), Decimal::from(3));
        // refusals in words
        for (params, word) in [
            (order(&coin, true, 5.0), "at least $10"),
            (order(&coin, true, 0.0), "enter a size"),
            (order("NOPE", true, 100.0), "unknown market"),
            (
                MarketOrderParams {
                    slippage_bps: Some(900.0),
                    ..order(&coin, true, 100.0)
                },
                "slippage cap",
            ),
            (
                MarketOrderParams {
                    reduce_only: true,
                    ..order(&coin, true, 100.0)
                },
                "no position on this market to reduce on that side",
            ),
        ] {
            let refused = core.market_order(&params, now).unwrap_err();
            assert!(refused.contains(word), "{params:?}: {refused}");
        }
        // reduce-only never sells more than the position, and may close a remainder under $10
        let all = MarketOrderParams {
            reduce_only: true,
            ..order(&coin, false, 10_000.0)
        };
        let done = core.market_order(&all, now).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(done["size"], "3");
        assert!(core.paper.position(&coin).is_zero());
        // the Tilt Guard stands before an entry at market too, and not before the way out
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(2), false)
            .unwrap();
        pump(&mut core, &mut rx);
        core.on_api(ApiRequest::TiltConfig(TiltConfig {
            mode: TiltMode::Hard,
            daily_max_loss_usd: Some(1.0),
            ..TiltConfig::default()
        }))
        .unwrap();
        quote(&mut core, &coin, 90.0);
        let other = core.universe.markets[1].coin.clone();
        quote(&mut core, &other, 50.0);
        core.send_ioc(Owner::Manual, &coin, false, Decimal::from(1), true)
            .unwrap();
        pump(&mut core, &mut rx);
        let refused = core
            .market_order(&order(&other, true, 100.0), now_ms())
            .unwrap_err();
        assert!(refused.starts_with("Tilt Guard:"), "{refused}");
        let out = MarketOrderParams {
            reduce_only: true,
            ..order(&coin, false, 10_000.0)
        };
        core.market_order(&out, now_ms())
            .expect("the way out is open");
        pump(&mut core, &mut rx);
        assert!(core.paper.position(&coin).is_zero());
    }

    #[test]
    fn cancel_last_takes_the_newest_resting_order_and_leaves_the_stops() {
        let (mut core, mut rx, _ui) = offline_core(4);
        core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
        let coin = core.universe.markets[0].coin.clone();
        let other = core.universe.markets[1].coin.clone();
        quote(&mut core, &coin, 100.0);
        quote(&mut core, &other, 50.0);
        assert_eq!(
            core.cancel_last(None, now_ms()).unwrap_err(),
            "no resting order to cancel"
        );
        let place = |core: &mut Core, coin: &str, px: f64| {
            core.on_api(ApiRequest::OneClickOrder {
                coin: coin.into(),
                is_buy: true,
                px,
                usd: 100.0,
            })
            .unwrap();
        };
        place(&mut core, &coin, 99.0);
        pump(&mut core, &mut rx);
        std::thread::sleep(Duration::from_millis(5));
        place(&mut core, &other, 49.0);
        pump(&mut core, &mut rx);
        std::thread::sleep(Duration::from_millis(5));
        place(&mut core, &coin, 98.0);
        pump(&mut core, &mut rx);
        assert_eq!(core.orders_view().len(), 3);
        // on one market: its newest
        let done = core.cancel_last(Some(&other), now_ms()).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(done["coin"], other);
        assert_eq!(done["side"], "buy");
        // on any market: the newest of all
        let done = core.cancel_last(None, now_ms()).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(done["coin"], coin);
        assert!(done["px"].as_str().unwrap().starts_with("98"), "{done}");
        let left = core.orders_view();
        assert_eq!(left.len(), 1);
        assert!(left[0].px.starts_with("99"));
        assert!(core
            .cancel_last(Some(&other), now_ms())
            .unwrap_err()
            .contains("no resting order on"));
    }
}
