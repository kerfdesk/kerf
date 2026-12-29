// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What an order would cost a bot before it sends it: `/info {"type":"kerfCost","coin","side","usd"}`.
//! One row a way, always in the same order: `take` (worked out exactly by walking the live book),
//! `smart_maker` and `slice` (the queue model over recorded tapes, corrected by the desk's own
//! orders). There is no "best" row: the level of each way is told, the choice is the bot's. Each
//! row says what it rests on (`basis`) and how its estimates have done against this bot's own
//! orders (`calib`).

use super::*;
use crate::bots::BotGrant;
use hl_engines::estimate::Way as Estimate;
use hl_engines::urgency::Urgency;

/// How long a `slice` works when the bot does not say.
const SLICE_S: f64 = 600.0;
/// Past this many of a bot's orders a bias of more than [`DEGRADED_BPS`] marks a way degraded.
const DEGRADED_N: u64 = 500;
const DEGRADED_BPS: f64 = 0.5;

const NOTE: &str = "an estimate: usd is the middle outcome (half of such orders cost less), p25_usd and p75_usd its quartiles, median_s the time within which half are done, chance the chance of a complete fill the way it was meant within within_s; take is the live book walked, the maker rows the queue model of December 2025 tapes corrected by this desk's orders; calib is how this bot's own orders came out against their estimates";

fn row(way: Way, e: &Estimate, basis: Value, calib: Value) -> Value {
    json!({
        "way": way.name(),
        "usd": e.usd,
        "bps": e.bps,
        "fees_usd": e.fees_usd,
        "price_usd": e.price_usd,
        "p25_usd": e.p25_usd,
        "p75_usd": e.p75_usd,
        "median_s": e.median_s,
        "chance": e.chance,
        "within_s": e.within_s,
        "basis": basis,
        "calib": calib,
    })
}

use super::bot_costs_desk::Way;

impl Core {
    /// The estimate of `way` for `sz` of `coin` now, in bps of the notional: what the order is
    /// expected to cost, written beside it so what it did cost can be put against it.
    pub(super) fn bot_estimate_bps(
        &self,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        way: Way,
        now: u64,
    ) -> Option<f64> {
        let (ways, _) = self.ways_for(coin, is_buy, sz, Urgency::Passive, true, SLICE_S, now)?;
        match way {
            Way::RawTaker => ways.taker.bps,
            Way::RawMaker | Way::SmartMaker => ways.smart_maker.bps,
            Way::Slice => ways.twap.bps,
        }
    }

    pub(super) fn bot_cost_table(
        &self,
        grant: &BotGrant,
        body: &Value,
        now: u64,
    ) -> Result<Value, String> {
        let market = match (body["a"].as_u64(), body["coin"].as_str()) {
            (Some(a), None) => self
                .universe
                .markets
                .iter()
                .find(|m| u64::from(m.asset_id) == a),
            (None, Some(coin)) => self.universe.get(coin),
            _ => return Err("name the market once: `coin` or its asset number `a`".into()),
        }
        .ok_or("no such market")?;
        let coin = market.coin.clone();
        let is_buy = match body["side"].as_str() {
            Some("buy" | "B") => true,
            Some("sell" | "A") => false,
            _ => return Err("side is buy or sell".into()),
        };
        let book = self
            .books
            .get(&coin)
            .ok_or("no book of this market yet: KERF reads it now, ask again in a second")?;
        let mid = book.mid().ok_or("the book has one side only")?;
        let sz = match (body["size"].as_f64(), body["usd"].as_f64()) {
            (Some(size), None) if size > 0.0 => size,
            (None, Some(usd)) if usd > 0.0 => usd / mid,
            _ => return Err("give the amount once: `size` (coins) or `usd`".into()),
        };
        let sz = Decimal::from_f64_retain(sz)
            .filter(|sz| px::possible(*sz))
            .ok_or("the size is not a number a market can have")?;
        let slice_s = match body["deadline_s"].as_f64() {
            None => SLICE_S,
            Some(s) if (60.0..=86_400.0).contains(&s) => s,
            Some(_) => return Err("deadline_s is from 60 to 86400".into()),
        };
        let (ways, mid) = self
            .ways_for(&coin, is_buy, sz, Urgency::Passive, true, slice_s, now)
            .ok_or("the size is below one lot, or the book is not two-sided")?;
        let walk = book_impact(
            book,
            is_buy,
            sz,
            market.sz_decimals,
            market.fees.taker,
            market.fees.maker,
            self.free_stamp(&coin),
        )
        .ok_or("the size is below one lot")?;
        let fit = self.queue_fit();
        let model = json!({
            "source": if fit.own_share > 0.0 { "tapes+desk" } else { "tapes" },
            "n": fit.orders,
        });
        let calib = |way: Way| {
            let (n, bias) = self.bots.costs.calib(grant.id, way);
            json!({
                "n": n,
                "bias_bps": bias,
                "degraded": n >= DEGRADED_N && bias.is_some_and(|b| b.abs() > DEGRADED_BPS),
            })
        };
        let take_basis = json!({
            "source": "book",
            "n": walk.sweep_levels,
            "complete": walk.book_complete,
            "worst_px": walk.sweep_worst_px,
        });
        let side = |want_bids: bool| -> f64 {
            let levels = if want_bids { &book.bids } else { &book.asks };
            levels.iter().map(|l| to_f64(l.px) * to_f64(l.sz)).sum()
        };
        Ok(json!({
            "coin": coin,
            "side": if is_buy { "buy" } else { "sell" },
            "size": walk.size,
            "usd": walk.notional_usd,
            "mid": mid,
            "slice_s": slice_s,
            "rows": [
                row(Way::RawTaker, &ways.taker, take_basis, calib(Way::RawTaker)).as_object().map(|r| {
                    let mut r = r.clone();
                    r.insert("way".into(), json!("take"));
                    Value::Object(r)
                }),
                row(Way::SmartMaker, &ways.smart_maker, model.clone(), calib(Way::SmartMaker)),
                row(Way::Slice, &ways.twap, model, calib(Way::Slice)),
            ],
            "state": {
                "spread_bps": walk.half_spread_bps * 2.0,
                "vol_bps_1s": self.flow_reading(&coin, is_buy, now).and_then(|f| f.vol_bps),
                "depth_usd": side(!is_buy),
                "book_age_ms": self.book_rx.get(&coin).map(|t| now.saturating_sub(*t)),
            },
            "note": NOTE,
        }))
    }
}
