// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The pre-trade estimate of an order's cost, from the one calculation (`hl_core::cost`) over the
//! book the desk holds now: what the order pays in fees (the exchange's, and KERF's where the
//! builder code rides on it: a post-only order of an algorithm, `hl_core::builder`) and what its
//! price is against the mid, in dollars, in basis points and per $1M traded. The ticket's line,
//! the palette's confirmation and the MCP tool `estimate_cost` read this one answer.
//!
//! Three ways to send the same size are priced side by side:
//! - `taker`: crosses now and sweeps the visible book (taker fee, no KERF fee);
//! - `limit`: the person's own resting limit, at the price given or at the best price of its side
//!   (maker fee, no KERF fee); a limit that crosses the book takes and is priced as a taker;
//! - `algo`: a post-only order of one of KERF's algorithms at the best price of its side (maker
//!   fee + KERF's fee at the account's tier; a spot buy pays none).
//!
//! A resting order may never fill: the estimate of `limit` and `algo` is what the fill costs when
//! it comes, not the chance of it. Funding is not in an estimate (it depends on the hold).

use super::*;
use hl_core::cost::{estimate, Cost, Method, Rates};

/// One way of sending the order, priced.
fn line(method: Method, fills_as: Method, fill_px: f64, cost: &Cost, note: Option<&str>) -> Value {
    json!({
        "method": method,
        "fills_as": fills_as,
        "fill_px": fill_px,
        "cost": cost,
        "fees_usd": cost.fees_usd(),
        "kerf_fee_usd": cost.builder_fee_usd,
        "slippage_usd": cost.slippage_usd,
        "total_usd": cost.total_usd(),
        "total_bps": cost.total_bps(),
        "usd_per_million": cost.usd_per_million(),
        "note": note,
    })
}

impl Core {
    /// `usd` of `coin` bought or sold now, priced the three ways; `method` picks the one the
    /// answer leads with (`estimate`), `limit_px` the price of a limit. `outlook` is the same
    /// size as a taker order, a Smart Maker of `urgency` and a Passive TWAP over `twap_s`, each
    /// with its time, its chance and its spread (`core_estimate`).
    #[allow(clippy::too_many_arguments)]
    pub(super) fn estimate_cost(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        method: Option<Method>,
        limit_px: Option<f64>,
        urgency: Option<hl_engines::urgency::Urgency>,
        twap_s: Option<f64>,
        now: u64,
    ) -> Result<Value, String> {
        if self.universe.markets.is_empty() {
            return Err(IMPACT_NO_MARKETS_YET.into());
        }
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let book = self.books.get(coin).ok_or(IMPACT_NO_BOOK_YET)?;
        let mid = book.mid().ok_or("one-sided book")?;
        if !usd.is_finite() || usd <= 0.0 {
            return Err("enter a size".into());
        }
        if limit_px.is_some_and(|px| !px.is_finite() || px <= 0.0) {
            return Err("the limit price is a positive number".into());
        }
        if twap_s.is_some_and(|s| !s.is_finite() || s <= 0.0 || s > 86_400.0) {
            return Err("twap_s is the TWAP's duration in seconds, up to a day".into());
        }
        let stamp = self.fee_stamp(coin);
        let impact = book_impact(
            book,
            is_buy,
            px::from_f64(usd / mid),
            market.sz_decimals,
            market.fees.taker,
            market.fees.maker,
            stamp,
        )
        .ok_or("order is below one lot")?;
        // KERF's fee where its order would be charged one (the exchange charges no builder fee
        // on a spot buy)
        let rates = Rates {
            taker: market.fees.taker,
            maker: market.fees.maker,
            builder: stamp.rate_on(market.is_spot(), is_buy),
        };
        let priced = |method: Method, fill_px: f64| {
            estimate(is_buy, impact.size, mid, fill_px, method, &rates)
        };
        let thin = (!impact.book_complete)
            .then_some("the visible book does not hold the size: the real cost is higher");
        let taker = line(
            Method::Taker,
            Method::Taker,
            impact.sweep_vwap,
            &priced(Method::Taker, impact.sweep_vwap),
            thin,
        );
        let crosses = limit_px.is_some_and(|px| {
            if is_buy {
                px >= impact.touch_px
            } else {
                px <= impact.touch_px
            }
        });
        let limit = if crosses {
            line(
                Method::Limit,
                Method::Taker,
                impact.sweep_vwap,
                &priced(Method::Taker, impact.sweep_vwap),
                Some("the limit crosses the book: it takes, and pays the taker fee"),
            )
        } else {
            let rest_px = limit_px.unwrap_or(impact.maker_px);
            line(
                Method::Limit,
                Method::Limit,
                rest_px,
                &priced(Method::Limit, rest_px),
                Some("manual order - no KERF fee; the cost of the fill when it comes"),
            )
        };
        let algo = line(
            Method::Algo,
            Method::Algo,
            impact.maker_px,
            &priced(Method::Algo, impact.maker_px),
            Some(if rates.builder > 0.0 {
                "a post-only order of a KERF algorithm: the maker fee and KERF's fee"
            } else {
                "a post-only order of a KERF algorithm: no KERF fee on this fill"
            }),
        );
        let asked = method.unwrap_or(Method::Taker);
        let estimate = match asked {
            Method::Taker => &taker,
            Method::Limit => &limit,
            Method::Algo => &algo,
        }
        .clone();
        Ok(json!({
            "coin": coin,
            "name": self.display_name(coin),
            "is_buy": is_buy,
            "size": impact.size,
            "notional_usd": impact.notional_usd,
            "mid": mid,
            "book_complete": impact.book_complete,
            "rates": {
                "taker_bps": rates.taker * 10_000.0,
                "maker_bps": rates.maker * 10_000.0,
                "kerf_bps": rates.builder * 10_000.0,
                "kerf_tier": self.builder_tier(coin),
            },
            "estimate": estimate,
            "ways": [taker, limit, algo],
            "outlook": self.outlook(
                coin,
                is_buy,
                px::from_f64(impact.size),
                urgency.unwrap_or_default(),
                twap_s.unwrap_or(estimate_desk::TWAP_DEFAULT_S),
                now,
            ),
            "t_ms": now_ms(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    /// The three ways by hand on a book of 9.99 / 10.01: the taker pays half the spread and the
    /// taker fee and no KERF fee; the person's limit earns half the spread and pays the maker fee
    /// and no KERF fee; an algorithm's post-only order pays KERF's fee on top - and on a growth
    /// market at the growth tier.
    #[test]
    fn the_three_ways_are_priced_by_the_rule() {
        let (mut core, _rx, _ui) = offline_core(8);
        let crypto = core.universe.markets[0].clone();
        let growth = core.universe.markets[1].clone();
        assert!(!crypto.growth_mode && growth.growth_mode);
        for market in [&crypto, &growth] {
            core.on_ws(WsEvent::Book(synthetic_book(&market.coin, 10.0, 1)));
            let book = core.books.get(&market.coin).unwrap();
            let (bid, ask) = (
                to_f64(book.best_bid().unwrap().px),
                to_f64(book.best_ask().unwrap().px),
            );
            let mid = (bid + ask) / 2.0;
            let builder = core.fee_stamp(&market.coin).rate();
            assert!(builder > 0.0);
            let answer = core
                .estimate_cost(&market.coin, true, 100.0, None, None, None, None, now_ms())
                .unwrap();
            let size = answer["size"].as_f64().unwrap();
            let ways = answer["ways"].as_array().unwrap();
            let (taker, limit, algo) = (&ways[0], &ways[1], &ways[2]);
            assert_eq!(answer["estimate"], *taker, "the taker leads by default");
            // taker: the touch holds the size on this book
            let fill = taker["fill_px"].as_f64().unwrap();
            assert!(fill >= ask);
            assert!(near(
                taker["fees_usd"].as_f64().unwrap(),
                fill * size * market.fees.taker
            ));
            assert_eq!(taker["kerf_fee_usd"], 0.0);
            assert!(near(
                taker["slippage_usd"].as_f64().unwrap(),
                (fill - mid) * size
            ));
            // the person's limit at the bid: maker fee, no KERF fee, half a spread earned
            assert_eq!(limit["fill_px"], bid);
            assert!(near(
                limit["fees_usd"].as_f64().unwrap(),
                bid * size * market.fees.maker
            ));
            assert_eq!(limit["kerf_fee_usd"], 0.0);
            assert!(near(
                limit["slippage_usd"].as_f64().unwrap(),
                (bid - mid) * size
            ));
            // an algorithm's post-only order: the same fill and KERF's fee
            assert!(near(
                algo["kerf_fee_usd"].as_f64().unwrap(),
                bid * size * builder
            ));
            assert!(near(
                algo["total_usd"].as_f64().unwrap() - limit["total_usd"].as_f64().unwrap(),
                bid * size * builder
            ));
            assert!(near(
                answer["rates"]["kerf_bps"].as_f64().unwrap(),
                builder * 10_000.0
            ));
            // per $1M is the basis points times a hundred
            assert!(near(
                taker["usd_per_million"].as_f64().unwrap(),
                taker["total_bps"].as_f64().unwrap() * 100.0
            ));
            // the way asked for leads
            let asked = core
                .estimate_cost(
                    &market.coin,
                    true,
                    100.0,
                    Some(Method::Algo),
                    None,
                    None,
                    None,
                    now_ms(),
                )
                .unwrap();
            assert_eq!(asked["estimate"], *algo);
            // a limit through the book takes
            let crossing = core
                .estimate_cost(
                    &market.coin,
                    true,
                    100.0,
                    Some(Method::Limit),
                    Some(ask + 1.0),
                    None,
                    None,
                    now_ms(),
                )
                .unwrap();
            assert_eq!(crossing["estimate"]["fills_as"], "taker");
            assert_eq!(crossing["estimate"]["total_usd"], taker["total_usd"]);
            // a sell mirrors: the limit rests at the ask
            let sell = core
                .estimate_cost(
                    &market.coin,
                    false,
                    100.0,
                    Some(Method::Limit),
                    None,
                    None,
                    None,
                    now_ms(),
                )
                .unwrap();
            assert_eq!(sell["estimate"]["fill_px"], ask);
            assert!(sell["estimate"]["slippage_usd"].as_f64().unwrap() < 0.0);
        }
        assert_eq!(
            core.fee_stamp(&growth.coin).rate(),
            0.00002,
            "the growth tier"
        );
        // the outlook: the same size as a taker order, a Smart Maker and a Passive TWAP
        use hl_engines::urgency::Urgency;
        let coin = crypto.coin.clone();
        let quote = |core: &Core, urgency: Option<Urgency>, now: u64| {
            core.estimate_cost(&coin, true, 100.0, None, None, urgency, Some(600.0), now)
                .unwrap()
        };
        // a desk that has just started has read too little of the tape: the costs, no chances
        let young = quote(&core, None, now_ms());
        let (ways, outlook) = (young["ways"].as_array().unwrap(), &young["outlook"]);
        assert_eq!(outlook["urgency"], "passive");
        assert_eq!(outlook["twap_s"], 600.0);
        assert_eq!(outlook["flow"], Value::Null);
        assert!(near(
            outlook["taker"]["usd"].as_f64().unwrap(),
            ways[0]["total_usd"].as_f64().unwrap()
        ));
        assert!(near(
            outlook["smart_maker"]["usd"].as_f64().unwrap(),
            ways[1]["total_usd"].as_f64().unwrap()
        ));
        // a person's Smart Maker costs what their limit does; the parts of a TWAP pay KERF's fee,
        // and its estimate counts the price's drift while it waits
        let drift = hl_engines::estimate::passive_drift_bps(None) / 10_000.0
            * young["notional_usd"].as_f64().unwrap();
        assert!(drift > 0.0);
        assert!(near(
            outlook["twap"]["usd"].as_f64().unwrap(),
            ways[2]["total_usd"].as_f64().unwrap() + drift
        ));
        assert_eq!(outlook["smart_maker"]["chance"], Value::Null);
        assert_eq!(outlook["twap"]["median_s"], 600.0);
        assert_eq!(outlook["cheapest"], "smart_maker");
        // two minutes on, with a tape on which nothing traded: no fill is expected
        let later = quote(&core, Some(Urgency::Normal), now_ms() + 120_000);
        let flow = &later["outlook"]["flow"];
        assert!(flow["ahead"].as_f64().unwrap() > 0.0, "{flow}");
        assert_eq!(flow["trade_rate"], 0.0);
        assert_eq!(later["outlook"]["smart_maker"]["chance"], 0.0);
        assert_eq!(later["outlook"]["smart_maker"]["within_s"], 60.0);
        // an order sent to take at once is the taker
        let at_once = quote(&core, Some(Urgency::Now), now_ms());
        assert_eq!(
            at_once["outlook"]["smart_maker"]["usd"],
            at_once["outlook"]["taker"]["usd"]
        );
        assert_eq!(at_once["outlook"]["cheapest"], "taker");
        assert!(core
            .estimate_cost(&coin, true, 100.0, None, None, None, Some(0.0), now_ms())
            .is_err());
        // refusals
        assert!(core
            .estimate_cost("NOPE", true, 100.0, None, None, None, None, now_ms())
            .is_err());
        assert!(core
            .estimate_cost(&crypto.coin, true, 0.0, None, None, None, None, now_ms())
            .is_err());
        assert!(core
            .estimate_cost(
                &crypto.coin,
                true,
                100.0,
                None,
                Some(-1.0),
                None,
                None,
                now_ms()
            )
            .is_err());
    }
}
