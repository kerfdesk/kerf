// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A person's own orders. A market order: an IOC priced through the touch by a slippage cap,
//! never an unbounded one, checked like any other entry (fresh data, the HIP-3 Guard, the $10
//! minimum, the Tilt Guard). A limit order at a price of the person's own (the ticket's Limit),
//! checked the same way, and once more when its price is far from the market. And "cancel the
//! last order": the newest resting order of the desk, or the task that works it.

use super::*;

/// How far through the touch a market order may fill when the caller names no cap, in bps.
const DEFAULT_SLIPPAGE_BPS: f64 = 50.0;
const MAX_SLIPPAGE_BPS: f64 = 500.0;

/// How far from the mid a limit price may be before the desk asks again, as a share.
const FAR_SHARE: f64 = 0.10;
/// How the refusal of a limit price that looks like a slip begins. The page asks the person, and
/// sends the same order with `far_ok`.
pub const FAR_PRICE: &str = "far_price";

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

#[derive(Debug, Clone, Deserialize)]
pub struct LimitOrderParams {
    pub coin: String,
    pub is_buy: bool,
    pub px: f64,
    /// the size in USD, or
    #[serde(default)]
    pub usd: Option<f64>,
    /// the size in coins
    #[serde(default)]
    pub size: Option<f64>,
    #[serde(default)]
    pub reduce_only: bool,
    /// Rests or is refused (`Alo`). Without it the order takes what the book has up to its price
    /// at once, and the rest of it rests (`Gtc`).
    #[serde(default)]
    pub post_only: bool,
    /// The person has been asked about a price that looks like a slip, and said yes.
    #[serde(default)]
    pub far_ok: bool,
}

/// The most a typed price or a typed amount of dollars may be: past it a number has no lot left.
const MAX_TYPED: f64 = 1e12;

/// Why a limit price looks like a slip (a digit too many, or the wrong side): it would take
/// through the touch by more than a market order may, or it is far from the market. While the
/// desk does not read the market's book there is no touch, and the mid stands in for it.
fn looks_like_a_slip(
    is_buy: bool,
    price: Decimal,
    mid: f64,
    touch: Option<Decimal>,
) -> Option<String> {
    let px = to_f64(price);
    let touch = touch.map(to_f64).filter(|touch| *touch > 0.0);
    let from = touch.unwrap_or(mid);
    let past = (px / from - 1.0) * if is_buy { 1e4 } else { -1e4 };
    if past > DEFAULT_SLIPPAGE_BPS {
        return Some(format!(
            "a {} at {} is {:.1} % through {} ({from}): it would fill at once, at any price up to it",
            if is_buy { "buy" } else { "sell" },
            px::wire(price),
            past / 100.0,
            match (touch, is_buy) {
                (None, _) => "the market, whose order book the desk does not read now",
                (_, true) => "the best ask",
                (_, false) => "the best bid",
            },
        ));
    }
    let away = px / mid - 1.0;
    (away.abs() > FAR_SHARE).then(|| {
        format!(
            "{} is {:.1} % {} the market ({mid})",
            px::wire(price),
            away.abs() * 100.0,
            if away > 0.0 { "above" } else { "below" }
        )
    })
}

impl Core {
    /// The most a reduce-only order on this side may take off, or why there is nothing for it to do.
    pub(super) fn to_reduce(&self, coin: &str, is_buy: bool) -> Result<Decimal, String> {
        if self.universe.get(coin).is_some_and(|m| m.is_spot()) {
            return Err("a spot order cannot be reduce-only: sell the tokens you hold".into());
        }
        let position = self.held_now(coin);
        if position.is_zero() && self.position_unread(coin) {
            return Err(self.no_position(coin));
        }
        if position.is_zero() || (position > Decimal::ZERO) == is_buy {
            return Err("no position on this market to reduce on that side".into());
        }
        Ok(position.abs())
    }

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
        let most = params
            .reduce_only
            .then(|| self.to_reduce(coin, params.is_buy))
            .transpose()?;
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
        let position = self.held_now(coin);
        let size = most.map_or(size, |most| size.min(most));
        let notional = to_f64(size) * mid;
        // Hyperliquid takes an order under $10 only when it closes the whole position
        let closes_all = params.reduce_only && size == position.abs();
        if notional < hl_engines::MIN_ORDER_NOTIONAL && !closes_all {
            return Err("order must be worth at least $10".into());
        }
        let mut reduce_only = params.reduce_only;
        if !reduces {
            let usd = self.market_usd(
                coin,
                to_f64(size),
                Written::market(params.is_buy, Some(mid)),
            );
            reduce_only = self.tilt_gate(coin, params.is_buy, Some(to_f64(size)), usd, now)?;
        }
        let limit = self.ioc_limit_at(coin, params.is_buy, bps)?;
        let asset = self.universe.get(coin).ok_or("unknown market")?.asset_id;
        let req_id = self.next_manual_req();
        let cloid = make_cloid(0, 9, req_id);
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
                reduce_only,
                cloid,
            },
        );
        self.note_estimate(
            estimate_desk::EstimateFor::Order(cloid),
            coin,
            params.is_buy,
            size,
            hl_engines::estimate::WayKind::Taker,
            None,
            estimate_desk::TWAP_DEFAULT_S,
            now,
        );
        Ok(json!({
            "coin": coin,
            "side": if params.is_buy { "buy" } else { "sell" },
            "size": px::wire(size),
            "limit_px": px::wire(limit),
            "slippage_bps": bps,
            "notional_usd": notional,
            "reduce_only": reduce_only,
        }))
    }

    /// A limit order at a person's own price (`POST /api/order/limit`, the ticket's Limit). The
    /// checks are those of a market order: an order that only takes exposure off is not held back
    /// by stale data or a guard, every other one is. It needs no 1-click lock: that one is for a
    /// click on a price, and this order has a button of its own.
    pub(super) fn limit_order(
        &mut self,
        params: &LimitOrderParams,
        now: u64,
    ) -> Result<Value, String> {
        let coin = params.coin.as_str();
        let is_buy = params.is_buy;
        let spec = self
            .market_spec(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        if !(params.px > 0.0 && params.px.is_finite()) {
            return Err("enter a price above zero".into());
        }
        let typed = |figure: &f64| *figure > 0.0 && figure.is_finite();
        let coins = params.size.filter(typed);
        let Some(figure) = coins.or(params.usd.filter(typed)) else {
            return Err("enter a size".into());
        };
        if params.px > MAX_TYPED || figure > MAX_TYPED {
            return Err("the price or the size is too large a number".into());
        }
        let most = params
            .reduce_only
            .then(|| self.to_reduce(coin, is_buy))
            .transpose()?;
        let reduces = params.reduce_only || (spec.spot && !is_buy);
        if !reduces {
            if self.reduce_only.contains(coin) {
                return Err("HIP-3 Guard has this market in reduce-only mode".into());
            }
            if self.paused.contains(coin) {
                return Err("HIP-3 Guard has paused this market".into());
            }
            self.require_fresh(coin, now)?;
        }
        // on the grid, never at a worse price than the one typed
        let price = px::round_px(
            px::from_f64(params.px).round_dp(9),
            spec.grid(),
            if is_buy { Round::Down } else { Round::Up },
        );
        if price <= Decimal::ZERO {
            return Err("the price is below one tick of this market".into());
        }
        let mid = self
            .mid_of(coin)
            .filter(|mid| *mid > 0.0)
            .ok_or("no price for this market yet - select it and retry")?;
        // the side of the book it would take from
        let touch = self.books.get(coin).and_then(|book| {
            if is_buy {
                book.best_ask()
            } else {
                book.best_bid()
            }
            .map(|level| level.px)
        });
        // with no book read, the mid says it: an order through the mid is taken for one that fills
        let market = touch.map_or(mid, to_f64);
        let crosses = if is_buy {
            to_f64(price) >= market
        } else {
            to_f64(price) <= market
        };
        if let Some(touch) = touch.filter(|_| params.post_only && crosses) {
            return Err(format!(
                "a post-only {} at {} would fill at once: the best {} is {}. Set a {} price, or switch Post only off",
                if is_buy { "buy" } else { "sell" },
                px::wire(price),
                if is_buy { "ask" } else { "bid" },
                px::wire(touch),
                if is_buy { "lower" } else { "higher" },
            ));
        }
        if let Some(why) = looks_like_a_slip(is_buy, price, mid, touch).filter(|_| !params.far_ok) {
            return Err(format!("{FAR_PRICE}: {why}"));
        }
        // the dollars typed are the most the order trades for: a sell priced under the market fills at
        // the market, so it is sized there and not at its own price
        let worth_at = if is_buy {
            to_f64(price)
        } else {
            to_f64(price).max(market)
        };
        // coins are the order as they were typed
        let size = match coins {
            Some(coins) => px::round_sz(px::from_f64(coins), spec.sz_decimals),
            None => hl_engines::size_for_usd(figure, worth_at, spec.sz_decimals),
        };
        if size <= Decimal::ZERO {
            return Err("the size rounds to zero on this market's lot".into());
        }
        let position = self.held_now(coin);
        let size = most.map_or(size, |most| size.min(most));
        // the exchange counts its minimum at the order's own price
        let notional = to_f64(size) * to_f64(price);
        // Hyperliquid takes an order under $10 only when it closes the whole position
        let closes_all = params.reduce_only && size == position.abs();
        if notional < hl_engines::MIN_ORDER_NOTIONAL && !closes_all {
            return Err("order must be worth at least $10".into());
        }
        let mut reduce_only = params.reduce_only;
        if !reduces {
            let coins = to_f64(size);
            let usd = self.market_usd(coin, coins, Written::limit(is_buy, to_f64(price)));
            reduce_only = self.tilt_gate(coin, is_buy, Some(coins), usd, now)?;
        }
        let req_id = self.next_manual_req();
        self.exec(
            Owner::Manual,
            ExecCmd::Place {
                req_id,
                coin: coin.to_string(),
                asset: spec.asset_id,
                is_buy,
                px: price,
                sz: size,
                tif: if params.post_only { Tif::Alo } else { Tif::Gtc },
                reduce_only,
                cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
            },
        );
        Ok(json!({
            "coin": coin,
            "side": if is_buy { "buy" } else { "sell" },
            "size": px::wire(size),
            "px": px::wire(price),
            "notional_usd": to_f64(size) * worth_at,
            "post_only": params.post_only,
            "crosses": crosses,
            "reduce_only": reduce_only,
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

    fn limit(coin: &str, is_buy: bool, px: f64, usd: f64) -> LimitOrderParams {
        LimitOrderParams {
            coin: coin.into(),
            is_buy,
            px,
            usd: Some(usd),
            size: None,
            reduce_only: false,
            post_only: false,
            far_ok: false,
        }
    }

    /// The ticket's Limit rests at its price without the 1-click lock, on the market's grid and
    /// never at a worse price than the one typed; Post only is an `Alo` that does not cross.
    #[test]
    fn a_limit_order_rests_at_its_own_price() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let now = now_ms();
        assert!(!core.one_click, "the lock of the book's clicks is on");
        let done = core
            .limit_order(&limit(&coin, true, 99.000_04, 500.0), now)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(
            (&done["side"], &done["crosses"]),
            (&json!("buy"), &json!(false))
        );
        let resting = core.orders_view();
        assert_eq!(resting.len(), 1);
        let px: f64 = resting[0].px.parse().unwrap();
        assert!(px <= 99.000_04 && px > 98.9, "{px}");
        assert!(resting[0].sz.parse::<f64>().unwrap() * px <= 500.0);
        // a sell is rounded up
        let done = core
            .limit_order(&limit(&coin, false, 101.000_04, 500.0), now)
            .unwrap();
        assert!(done["px"].as_str().unwrap().parse::<f64>().unwrap() >= 101.000_04);
        pump(&mut core, &mut rx);
        assert_eq!(core.orders_view().len(), 2);
        // post-only through the touch is refused in words, whatever the person says about the price
        let ask = to_f64(core.books[&coin].best_ask().unwrap().px);
        let through = LimitOrderParams {
            post_only: true,
            far_ok: true,
            ..limit(&coin, true, ask, 500.0)
        };
        let refused = core.limit_order(&through, now).unwrap_err();
        assert!(refused.contains("would fill at once"), "{refused}");
        // refusals in words, and nothing of them is sent
        for (params, word) in [
            (limit(&coin, true, 0.0, 500.0), "enter a price above zero"),
            (
                limit(&coin, true, f64::NAN, 500.0),
                "enter a price above zero",
            ),
            (limit(&coin, true, 99.0, 0.0), "enter a size"),
            (limit(&coin, true, 99.0, 5.0), "at least $10"),
            (limit("NOPE", true, 99.0, 500.0), "unknown market"),
        ] {
            let refused = core.limit_order(&params, now).unwrap_err();
            assert!(refused.contains(word), "{params:?}: {refused}");
        }
        pump(&mut core, &mut rx);
        assert_eq!(core.orders_view().len(), 2);
    }

    /// A digit too many: the desk itself asks again, whoever sends the order.
    #[test]
    fn a_limit_price_that_looks_like_a_slip_is_asked_about() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let now = now_ms();
        for (is_buy, px, word) in [
            (true, 101.0, "through the best ask"),
            (false, 99.0, "through the best bid"),
            (true, 1000.0, "through the best ask"),
            (true, 10.0, "90.0 % below the market"),
            (false, 150.0, "50.0 % above the market"),
        ] {
            let refused = core
                .limit_order(&limit(&coin, is_buy, px, 500.0), now)
                .unwrap_err();
            assert!(refused.starts_with("far_price: "), "{px}: {refused}");
            assert!(refused.contains(word), "{px}: {refused}");
        }
        pump(&mut core, &mut rx);
        assert!(core.orders_view().is_empty() && core.paper.position(&coin).is_zero());
        // within them nothing is asked; asked and confirmed, it goes
        core.limit_order(&limit(&coin, true, 91.0, 500.0), now)
            .unwrap();
        let sure = LimitOrderParams {
            far_ok: true,
            ..limit(&coin, true, 10.0, 500.0)
        };
        core.limit_order(&sure, now).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(core.orders_view().len(), 2);
    }

    /// Coins are sent as they were typed, whatever they are worth at the price: 0.005 of a market at
    /// 100,000 is not the 0.00499 its dollars come to a little higher. They win over dollars, go
    /// down to the lot, and the checks are the same.
    #[test]
    fn a_limit_order_in_coins_is_those_coins() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let now = now_ms();
        let coins = |px: f64, size: f64, usd: Option<f64>| LimitOrderParams {
            size: Some(size),
            usd,
            ..limit(&coin, true, px, 0.0)
        };
        for (px, size, usd, sent) in [
            (99.0, 3.0, None, "3"),
            (97.3, 3.0, Some(300.0), "3"),
            (99.0, 2.999_999, None, "2.99"),
        ] {
            let done = core.limit_order(&coins(px, size, usd), now).unwrap();
            pump(&mut core, &mut rx);
            let lot = core.universe.markets[0].sz_decimals;
            let want = px::round_sz(px::from_f64(size), lot);
            assert_eq!(done["size"], px::wire(want), "{sent}");
        }
        for (params, word) in [
            (coins(99.0, 0.05, Some(500.0)), "at least $10"),
            (coins(99.0, f64::NAN, None), "enter a size"),
            (coins(99.0, 0.0, None), "enter a size"),
            (coins(99.0, 1e13, None), "too large"),
        ] {
            let refused = core.limit_order(&params, now).unwrap_err();
            assert!(refused.contains(word), "{refused}");
        }
    }

    /// While the desk does not read the market's book (an exit on a market that is not on the screen,
    /// an entry on one that has just left it) the mid is the measure, with the same cap.
    #[test]
    fn a_limit_price_through_the_market_is_asked_about_without_a_book_too() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let now = now_ms();
        core.limit_order(
            &LimitOrderParams {
                far_ok: true,
                ..limit(&coin, true, 100.2, 300.0)
            },
            now,
        )
        .unwrap();
        pump(&mut core, &mut rx);
        assert!(core.paper.position(&coin) > Decimal::ZERO);
        core.books.remove(&coin);
        let mid = core.mid_of(&coin).unwrap();
        for (is_buy, reduce_only, px) in [(false, true, 0.92), (true, false, 1.08)] {
            let order = LimitOrderParams {
                reduce_only,
                ..limit(&coin, is_buy, mid * px, 200.0)
            };
            let refused = core.limit_order(&order, now).unwrap_err();
            assert!(
                refused.starts_with("far_price: ") && refused.contains("does not read now"),
                "{refused}"
            );
        }
        pump(&mut core, &mut rx);
        assert!(core.orders_view().is_empty(), "nothing was sent");
        // an exit that waits on its own side is not asked about; confirmed, the other one goes and says that it takes
        let rests = LimitOrderParams {
            reduce_only: true,
            ..limit(&coin, false, mid * 1.02, 100.0)
        };
        assert_eq!(core.limit_order(&rests, now).unwrap()["crosses"], false);
        let sure = LimitOrderParams {
            reduce_only: true,
            far_ok: true,
            ..limit(&coin, false, mid * 0.92, 100.0)
        };
        assert_eq!(core.limit_order(&sure, now).unwrap()["crosses"], true);
    }

    /// The dollars typed are the most that is traded: a sell priced far under the market fills at
    /// the market, and is sized there. A buy is sized at its own price, the worst it pays.
    #[test]
    fn a_sell_under_the_market_sells_the_dollars_typed_and_no_more() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let bid = to_f64(core.books[&coin].best_bid().unwrap().px);
        let now = now_ms();
        for (is_buy, px, at) in [
            (false, 50.0, bid),
            (false, 101.0, 101.0),
            (true, 150.0, 150.0),
        ] {
            let sure = LimitOrderParams {
                far_ok: true,
                ..limit(&coin, is_buy, px, 300.0)
            };
            let done = core.limit_order(&sure, now).unwrap();
            let size: f64 = done["size"].as_str().unwrap().parse().unwrap();
            assert!(size * at <= 300.0 && size * at > 290.0, "{px}: {size}");
            assert!((done["notional_usd"].as_f64().unwrap() - size * at).abs() < 1e-6);
        }
        for (px, usd) in [(1e30, 300.0), (100.0, 1e300), (100.0, 7.9e28)] {
            let order = LimitOrderParams {
                far_ok: true,
                ..limit(&coin, true, px, usd)
            };
            let refused = core.limit_order(&order, now).unwrap_err();
            assert!(refused.contains("too large a number"), "{refused}");
        }
    }

    /// A plain limit through the touch takes what the book has up to its price, and no further:
    /// what is left of it rests there.
    #[test]
    fn a_limit_order_through_the_touch_fills_up_to_its_price_and_rests() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let ask = core.books[&coin].best_ask().unwrap().clone();
        let usd = to_f64(ask.px) * to_f64(ask.sz) * 3.0;
        let done = core
            .limit_order(&limit(&coin, true, to_f64(ask.px), usd), now_ms())
            .unwrap();
        assert_eq!(done["crosses"], true);
        pump(&mut core, &mut rx);
        let held = core.paper.position(&coin);
        assert!(held > Decimal::ZERO, "it takes at once");
        let resting = core.orders_view();
        assert_eq!(resting.len(), 1, "the rest of it waits");
        assert_eq!(resting[0].px.parse::<f64>().unwrap(), to_f64(ask.px));
        let sent: Decimal = done["size"].as_str().unwrap().parse().unwrap();
        let left: Decimal = resting[0].sz.parse().unwrap();
        assert_eq!(held + left, sent, "nothing more than was asked for");
    }

    /// Reduce only: at most the position, past the guards that hold back entries; without a
    /// position on that side nothing is placed. The guards hold every other limit order.
    #[test]
    fn a_limit_order_answers_to_the_guards_of_every_entry() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let out = |usd: f64| LimitOrderParams {
            reduce_only: true,
            ..limit(&coin, false, 101.0, usd)
        };
        assert_eq!(
            core.limit_order(&out(500.0), now_ms()).unwrap_err(),
            "no position on this market to reduce on that side"
        );
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(3), false)
            .unwrap();
        pump(&mut core, &mut rx);
        for guard in ["reduce-only mode", "paused"] {
            if guard == "paused" {
                core.reduce_only.remove(&coin);
                core.paused.insert(coin.clone());
            } else {
                core.reduce_only.insert(coin.clone());
            }
            let refused = core
                .limit_order(&limit(&coin, true, 99.0, 500.0), now_ms())
                .unwrap_err();
            assert!(refused.contains(guard), "{refused}");
        }
        let done = core.limit_order(&out(5000.0), now_ms()).unwrap();
        assert_eq!(
            (&done["size"], &done["reduce_only"]),
            (&json!("3"), &json!(true))
        );
        pump(&mut core, &mut rx);
        assert!(core.orders_view().iter().all(|o| o.reduce_only));
        core.paused.remove(&coin);
        // the Tilt Guard
        core.on_api(ApiRequest::TiltConfig(TiltConfig {
            mode: TiltMode::Hard,
            daily_max_loss_usd: Some(1.0),
            ..TiltConfig::default()
        }))
        .unwrap();
        quote(&mut core, &coin, 90.0);
        core.send_ioc(Owner::Manual, &coin, false, Decimal::from(1), true)
            .unwrap();
        pump(&mut core, &mut rx);
        let other = core.universe.markets[1].coin.clone();
        quote(&mut core, &other, 50.0);
        let refused = core
            .limit_order(&limit(&other, true, 49.5, 100.0), now_ms())
            .unwrap_err();
        assert!(refused.starts_with("Tilt Guard:"), "{refused}");
    }

    /// Join Best Bid and a click in the book with Reduce only on in the order entry: the order rests
    /// reduce-only, no larger than the position, and without one to reduce nothing is placed.
    #[test]
    fn a_one_click_order_that_only_reduces_never_opens() {
        let (mut core, mut rx, _ui) = offline_core(4);
        core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        let click = |core: &mut Core, is_buy: bool, px: f64, usd: f64| {
            core.on_api(ApiRequest::OneClickOrder {
                coin: coin.clone(),
                is_buy,
                px,
                usd,
                reduce_only: true,
            })
        };
        let nothing = "no position on this market to reduce on that side";
        assert_eq!(click(&mut core, true, 99.0, 500.0).unwrap_err(), nothing);
        core.send_ioc(Owner::Manual, &coin, true, Decimal::from(3), false)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(click(&mut core, true, 99.0, 500.0).unwrap_err(), nothing);
        assert!(core.orders_view().is_empty());
        // the guards that hold back entries do not hold it
        core.reduce_only.insert(coin.clone());
        let done = click(&mut core, false, 101.0, 500.0).unwrap();
        assert_eq!(done["reduce_only"], true);
        pump(&mut core, &mut rx);
        let resting = core.orders_view();
        assert_eq!(resting.len(), 1);
        assert!(resting[0].reduce_only);
        assert_eq!(resting[0].sz.parse::<f64>().unwrap(), 3.0);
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
                reduce_only: false,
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
