// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Spot (HIP-1) markets: discovery, asset ids, and the spot-perp link behind Cash & Carry.
//!
//! What this module relies on (checked against the live API and the docs):
//!
//! - `{"type": "spotMetaAndAssetCtxs"}` returns `[meta, ctxs]`. `meta.tokens[]` lists the tokens
//!   (`name`, `szDecimals`, `index`, `fullName`, ...) and `meta.universe[]` the pairs: `tokens` is
//!   `[base token index, quote token index]`, `name` is `PURR/USDC` for pair 0 and `@<index>` for
//!   every other pair (HYPE/USDC is `@107` on mainnet and `@1035` on testnet).
//! - That `name` is the pair's coin everywhere else: books, subscriptions, fills.
//! - The contexts are not positional (there are more of them than pairs): a context belongs to
//!   the pair whose name equals its `coin`.
//! - Asset id for orders: `10000 + universe index`. A pair trades in lots of its base token's
//!   `szDecimals` and prices on the spot grid ([`crate::px::Grid::spot`]).
//! - USDC is token 0. Only USDC-quoted pairs are loaded; pairs quoted in USDT0 or USDH are not.
//! - A spot market has no oracle, no funding, no leverage and no reduce-only orders, and nothing
//!   can be sold short: a sell is bounded by the free balance of the token.
//! - Fees: a buy pays its fee in the base token (the account receives `sz - fee`), a sell pays
//!   it in USDC. Builder fees are not charged on the buying side.
//!
//! Cash & Carry holds a token on spot against a short of its perp and collects the funding. A
//! ticker alone does not say which perp that is (see [`link_perp`]).

use crate::account::USDC_TOKEN;
use crate::client::HlClient;
use crate::hip3::{
    opt_f64, AssetCtx, FeeRates, Market, MarketKind, Universe, UserFeeRates, HIP3_ASSET_BASE,
};
use crate::Result;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const SPOT_ASSET_BASE: u32 = 10_000;
/// `Market::dex` of every spot pair.
pub const SPOT_DEX: &str = "spot";
/// A spot pair and a perp whose prices differ by more than this are not the same asset.
pub const CARRY_LINK_BAND: f64 = 0.05;
/// `fullName` of the tokens bridged by Unit starts with this (`UBTC` is "Unit Bitcoin").
const UNIT_FULL_NAME: &str = "Unit ";

/// Asset id of a spot pair in order / cancel / modify actions.
pub fn spot_asset_id(index: u32) -> u32 {
    SPOT_ASSET_BASE + index
}

/// All-in spot fee rates of a user. The referral discount applies to positive fees, as on perps.
pub fn spot_fee_rates(user: &UserFeeRates) -> FeeRates {
    let discount = 1.0 - user.referral_discount;
    let maker = if user.spot_maker > 0.0 {
        user.spot_maker * discount
    } else {
        user.spot_maker
    };
    FeeRates {
        taker: user.spot_taker * discount,
        maker,
    }
}

/// Parses a spot context (`spotMetaAndAssetCtxs`, `activeSpotAssetCtx`).
pub fn spot_ctx_from_wire(value: &Value) -> Option<AssetCtx> {
    Some(AssetCtx::spot(
        opt_f64(&value["markPx"])?,
        opt_f64(&value["midPx"]),
        opt_f64(&value["dayNtlVlm"]).unwrap_or(0.0),
        opt_f64(&value["prevDayPx"]).unwrap_or(0.0),
    ))
}

/// Builds the USDC-quoted spot markets from a `spotMetaAndAssetCtxs` response. Read leniently: a
/// pair that cannot be understood (unknown token, missing field) is skipped, never fatal.
pub fn parse_spot_markets(meta_and_ctxs: &Value, fees: &UserFeeRates) -> Vec<Market> {
    let meta = &meta_and_ctxs[0];
    let tokens: HashMap<u64, &Value> = meta["tokens"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|token| Some((token["index"].as_u64()?, token)))
                .collect()
        })
        .unwrap_or_default();
    let ctxs: HashMap<&str, &Value> = meta_and_ctxs[1]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|ctx| Some((ctx["coin"].as_str()?, ctx)))
                .collect()
        })
        .unwrap_or_default();
    let quote = tokens
        .get(&USDC_TOKEN)
        .and_then(|token| token["name"].as_str())
        .unwrap_or("USDC");
    let fees = spot_fee_rates(fees);
    let mut seen = HashSet::new();
    let pairs = meta["universe"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    pairs
        .iter()
        .filter_map(|pair| {
            let coin = pair["name"].as_str().filter(|name| !name.is_empty())?;
            // 10000 + index must stay below the HIP-3 range
            let index = u32::try_from(pair["index"].as_u64()?)
                .ok()
                .filter(|i| *i < HIP3_ASSET_BASE - SPOT_ASSET_BASE)?;
            if pair["tokens"][1].as_u64()? != USDC_TOKEN {
                return None;
            }
            let token = tokens.get(&pair["tokens"][0].as_u64()?)?;
            let base = token["name"].as_str().filter(|name| !name.is_empty())?;
            let sz_decimals = u32::try_from(token["szDecimals"].as_u64()?).ok()?;
            if !seen.insert(coin) {
                return None;
            }
            Some(Market {
                coin: coin.to_string(),
                kind: MarketKind::Spot,
                name: format!("{base}/{quote}"),
                base: base.to_string(),
                quote: quote.to_string(),
                base_full_name: token["fullName"]
                    .as_str()
                    .filter(|name| !name.is_empty())
                    .map(String::from),
                carry_perp: None,
                dex: SPOT_DEX.to_string(),
                dex_index: 0,
                index_in_meta: index,
                asset_id: spot_asset_id(index),
                sz_decimals,
                max_leverage: 1,
                is_hip3: false,
                only_isolated: false,
                margin_mode: None,
                is_delisted: false,
                growth_mode: false,
                deployer_fee_scale: 0.0,
                collateral_token: USDC_TOKEN as u32,
                fees,
                ctx: ctxs.get(coin).and_then(|ctx| spot_ctx_from_wire(ctx)),
                oi_cap_usd: None,
            })
        })
        .collect()
}

/// The USDC-quoted spot pairs, with the user's spot fees. One `spotMetaAndAssetCtxs` request
/// (weight 20). Add them to the universe with [`Universe::add_spot`].
pub async fn discover_spot(client: &HlClient, fees: &UserFeeRates) -> Result<Vec<Market>> {
    let raw: Value = client
        .info(json!({ "type": "spotMetaAndAssetCtxs" }))
        .await?;
    Ok(parse_spot_markets(&raw, fees))
}

/// Applies the context array of a `spotMetaAndAssetCtxs` response to the loaded spot pairs (by
/// coin; contexts of pairs that are not loaded are ignored) and re-links them.
pub fn apply_spot_ctxs(universe: &mut Universe, ctxs: &Value) {
    for ctx in ctxs.as_array().map(Vec::as_slice).unwrap_or_default() {
        let Some(coin) = ctx["coin"].as_str() else {
            continue;
        };
        let Some(parsed) = spot_ctx_from_wire(ctx) else {
            continue;
        };
        if let Some(market) = universe.get_mut(coin).filter(|market| market.is_spot()) {
            market.ctx = Some(parsed);
        }
    }
    universe.link_carry();
}

/// A price that is being made right now: the mid of a two-sided book, or the mark of a market
/// that traded today. A dead pair (no book, no volume) has none, whatever its last mark says.
fn live_px(market: &Market) -> Option<f64> {
    let ctx = market.ctx.as_ref()?;
    let usable = |px: &f64| px.is_finite() && *px > 0.0;
    ctx.mid_px
        .filter(usable)
        .or_else(|| Some(ctx.mark_px).filter(|px| usable(px) && ctx.day_ntl_vlm > 0.0))
}

/// The perp a spot pair can be carried against, if there is one. No false matches:
///
/// - the pair is quoted in USDC;
/// - the perp is a validator perp (never HIP-3, never delisted) named exactly like the base
///   token, or the base token is `U<PERP>` and its full name starts with "Unit " (the tokens
///   Unit bridges: `UBTC`, `UETH`, `USOL`, ...);
/// - both sides have a live price and the two are within [`CARRY_LINK_BAND`] of each other. That
///   is what rejects an unrelated token that took a perp's ticker (spot `PUMP`), or a perp quoted
///   per thousand (`kPEPE`) against the token itself. On testnet
///   ([`Universe::carry_link_by_ticker`]) the band is not applied: there spot and perp prices are
///   unrelated (HYPE spot at 158 against a perp at 54), and the link only lets the order flow be
///   tried.
///
/// Two tokens may link to the same perp when both pass (`PUMP` and `UPUMP` against perp `PUMP`):
/// the price decides for each on its own.
pub fn link_perp(spot: &Market, perps: &Universe) -> Option<String> {
    if !spot.is_spot()
        || spot.is_delisted
        || spot.collateral_token != USDC_TOKEN as u32
        || spot.base.is_empty()
    {
        return None;
    }
    let spot_px = live_px(spot)?;
    let unit = spot
        .base_full_name
        .as_deref()
        .is_some_and(|name| name.starts_with(UNIT_FULL_NAME));
    let bridged = spot
        .base
        .strip_prefix('U')
        .filter(|rest| unit && !rest.is_empty());
    [Some(spot.base.as_str()), bridged]
        .into_iter()
        .flatten()
        .find_map(|name| {
            let perp = perps.get(name).filter(|m| {
                m.kind == MarketKind::Perp && !m.is_hip3 && m.dex.is_empty() && !m.is_delisted
            })?;
            let perp_px = live_px(perp)?;
            (perps.carry_link_by_ticker || (spot_px / perp_px - 1.0).abs() <= CARRY_LINK_BAND)
                .then(|| perp.coin.clone())
        })
}

impl Universe {
    /// Adds the spot pairs (replacing those loaded before) and links them to their perps. A pair
    /// whose coin is already taken is dropped: a spot market never shadows a perp. Spot coins are
    /// `@N` / `PURR/USDC`, so that does not happen with real data.
    pub fn add_spot(&mut self, spot: Vec<Market>) {
        self.markets.retain(|market| !market.is_spot());
        let mut taken: HashSet<String> = self
            .markets
            .iter()
            .map(|market| market.coin.clone())
            .collect();
        self.markets.extend(
            spot.into_iter()
                .filter(|market| market.is_spot() && taken.insert(market.coin.clone())),
        );
        self.reindex();
        self.link_carry();
    }

    /// Recomputes `carry_perp` of every spot pair from the current prices; returns whether any
    /// link changed. Two lookups per spot pair, so the host can call it every few seconds.
    pub fn link_carry(&mut self) -> bool {
        let links: Vec<(usize, Option<String>)> = self
            .markets
            .iter()
            .enumerate()
            .filter(|(_, market)| market.is_spot())
            .map(|(i, market)| (i, link_perp(market, self)))
            .filter(|(i, link)| self.markets[*i].carry_perp != *link)
            .collect();
        let changed = !links.is_empty();
        for (i, link) in links {
            self.markets[i].carry_perp = link;
        }
        changed
    }

    pub fn spot_markets(&self) -> impl Iterator<Item = &Market> {
        self.markets.iter().filter(|market| market.is_spot())
    }

    /// The pair that trades `token` against USDC, if one is loaded.
    pub fn spot_market_of(&self, token: &str) -> Option<&Market> {
        self.spot_markets().find(|market| market.base == token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hip3::{parse_dex_markets, user_fees_from_wire};
    use crate::px::{self, Grid};
    use rust_decimal::Decimal;
    use std::str::FromStr;

    fn token(name: &str, sz_decimals: u32, index: u64, full_name: Option<&str>) -> Value {
        json!({ "name": name, "szDecimals": sz_decimals, "weiDecimals": 8, "index": index,
                "tokenId": format!("0x{index:032x}"), "isCanonical": index < 2, "evmContract": null,
                "fullName": full_name, "deployerTradingFeeShare": "0.0" })
    }

    fn pair(base: u64, quote: u64, index: u64) -> Value {
        let name = if index == 0 {
            "PURR/USDC".to_string()
        } else {
            format!("@{index}")
        };
        json!({ "tokens": [base, quote], "name": name, "index": index, "isCanonical": index == 0 })
    }

    fn ctx(coin: &str, mark: &str, mid: Option<&str>, volume: &str) -> Value {
        json!({ "prevDayPx": mark, "dayNtlVlm": volume, "markPx": mark, "midPx": mid, "circulatingSupply": "1000000.0",
                "coin": coin, "totalSupply": "1000000.0", "dayBaseVlm": "1.0" })
    }

    /// Shaped like the mainnet answer: pair names, indexes, szDecimals and prices are the real
    /// ones; token indexes (apart from USDC = 0, PURR = 1) are arbitrary.
    fn spot_meta() -> Value {
        json!([
            { "tokens": [
                token("USDC", 8, 0, None),
                token("PURR", 0, 1, None),
                token("PUMP", 0, 9, None),
                token("HYPE", 2, 150, Some("Hyperliquid")),
                token("UBTC", 5, 197, Some("Unit Bitcoin")),
                token("UETH", 4, 221, Some("Unit Ethereum")),
                token("USOL", 3, 254, Some("Unit Solana")),
                token("USDT0", 2, 268, Some("USDT0")),
                token("UPUMP", 0, 299, Some("Unit Pump Fun")),
                { "name": "BROKEN", "index": 400 }
              ],
              "universe": [
                pair(1, 0, 0),
                pair(9, 0, 20),
                pair(150, 0, 107),
                pair(197, 0, 142),
                pair(221, 0, 151),
                pair(254, 0, 156),
                pair(150, 268, 166),
                pair(299, 0, 188),
                pair(777, 0, 300),
                pair(400, 0, 301),
                { "name": "@302", "index": 302 },
                { "tokens": [150, 0], "name": "@107", "index": 107 },
                "garbage"
              ] },
            // not in universe order, and longer than the universe
            [ ctx("@999", "1.0", Some("1.0"), "5.0"),
              ctx("@188", "0.0026373", Some("0.00263735"), "2412345.5"),
              ctx("@142", "60550.0", Some("60550.5"), "41234567.8"),
              ctx("PURR/USDC", "0.070469", Some("0.0704695"), "812345.6"),
              ctx("@107", "60.54", Some("60.5395"), "98765432.1"),
              ctx("@151", "2025.4", Some("2025.45"), "9876543.2"),
              ctx("@20", "0.0", None, "0.0"),
              ctx("@166", "60.51", Some("60.52"), "1234.5"),
              { "coin": "@156" } ]
        ])
    }

    fn perp_meta() -> Value {
        let perp = |name: &str, sz_decimals: u32| json!({ "szDecimals": sz_decimals, "name": name, "maxLeverage": 20 });
        let live = |px: &str| json!({ "funding": "0.0000125", "openInterest": "1000.0", "prevDayPx": px, "dayNtlVlm": "5000000.0", "oraclePx": px, "markPx": px, "midPx": px });
        json!([
            { "universe": [perp("BTC", 5), perp("ETH", 4), perp("HYPE", 2), perp("PUMP", 0), perp("PURR", 0), perp("kPEPE", 0),
                           { "szDecimals": 2, "name": "SOL", "maxLeverage": 20, "isDelisted": true }] },
            [live("60540.0"), live("2026.1"), live("60.6"), live("0.002641"), live("0.0802"), live("0.0105"), live("151.3")]
        ])
    }

    fn universe() -> Universe {
        let fees = UserFeeRates::default();
        let mut universe =
            Universe::from_markets(parse_dex_markets("", 0, &perp_meta(), &fees).unwrap());
        universe.add_spot(parse_spot_markets(&spot_meta(), &fees));
        universe
    }

    #[test]
    fn spot_asset_ids_are_offset_by_ten_thousand() {
        assert_eq!(spot_asset_id(0), 10_000, "PURR/USDC");
        assert_eq!(spot_asset_id(107), 10_107, "HYPE/USDC on mainnet");
        assert_eq!(spot_asset_id(1035), 11_035, "HYPE/USDC on testnet");
    }

    #[test]
    fn parses_usdc_pairs_from_spot_meta() {
        let markets = parse_spot_markets(&spot_meta(), &UserFeeRates::default());
        let coins: Vec<&str> = markets.iter().map(|m| m.coin.as_str()).collect();
        assert_eq!(
            coins,
            ["PURR/USDC", "@20", "@107", "@142", "@151", "@156", "@188"],
            "USDT0 pairs and broken entries are skipped"
        );
        let hype = &markets[2];
        assert_eq!(
            (hype.name.as_str(), hype.base.as_str(), hype.quote.as_str()),
            ("HYPE/USDC", "HYPE", "USDC")
        );
        assert_eq!(
            (hype.asset_id, hype.index_in_meta, hype.sz_decimals),
            (10_107, 107, 2)
        );
        assert_eq!(
            (
                hype.dex.as_str(),
                hype.is_hip3,
                hype.max_leverage,
                hype.kind
            ),
            ("spot", false, 1, MarketKind::Spot)
        );
        assert_eq!((hype.fees.taker, hype.fees.maker), (0.0007, 0.0004));
        assert_eq!(hype.grid(), Grid::spot(2));
        assert_eq!(hype.base_full_name.as_deref(), Some("Hyperliquid"));
        // The context is found by coin: the array is neither positional nor of the same length.
        let ctx = hype.ctx.unwrap();
        assert_eq!(
            (ctx.mark_px, ctx.mid_px, ctx.day_ntl_vlm, ctx.prev_day_px),
            (60.54, Some(60.5395), 98_765_432.1, 60.54)
        );
        assert_eq!(
            (ctx.oracle_px, ctx.funding, ctx.open_interest),
            (0.0, 0.0, 0.0),
            "spot has no oracle and no funding"
        );

        let purr = &markets[0];
        assert_eq!(
            (
                purr.coin.as_str(),
                purr.name.as_str(),
                purr.asset_id,
                purr.sz_decimals
            ),
            ("PURR/USDC", "PURR/USDC", 10_000, 0)
        );
        assert_eq!(purr.base_full_name, None);
        let ubtc = &markets[3];
        assert_eq!(
            (ubtc.name.as_str(), ubtc.asset_id, ubtc.sz_decimals),
            ("UBTC/USDC", 10_142, 5)
        );
        assert_eq!(
            px::tick_at(Decimal::from_str("60550").unwrap(), ubtc.grid()),
            Decimal::ONE
        );
        assert_eq!(
            markets[1].ctx.unwrap().mid_px,
            None,
            "a pair without a book"
        );
        assert!(
            markets[5].ctx.is_none(),
            "a context that cannot be read is no context"
        );
        assert!(
            markets.iter().all(|m| m.carry_perp.is_none()),
            "links need the perps"
        );

        for broken in [
            json!(null),
            json!([]),
            json!([{}, []]),
            json!([{ "tokens": 5, "universe": "x" }, {}]),
            json!("nope"),
        ] {
            assert!(
                parse_spot_markets(&broken, &UserFeeRates::default()).is_empty(),
                "{broken}"
            );
        }
    }

    #[test]
    fn spot_fees_follow_the_user_tier() {
        let fees = user_fees_from_wire(&json!({
            "userCrossRate": "0.00045", "userAddRate": "0.00015", "userSpotCrossRate": "0.0006", "userSpotAddRate": "0.0003",
            "activeReferralDiscount": "0.04"
        }));
        assert_eq!(
            (fees.spot_taker, fees.spot_maker, fees.referral_discount),
            (0.0006, 0.0003, 0.04)
        );
        let rates = spot_fee_rates(&fees);
        assert!(
            (rates.taker - 0.000576).abs() < 1e-12 && (rates.maker - 0.000288).abs() < 1e-12,
            "{rates:?}"
        );
        let markets = parse_spot_markets(&spot_meta(), &fees);
        assert_eq!(markets[2].fees, rates);
        // An old answer without the spot rates keeps the base tier: 7 / 4 bps.
        let base =
            user_fees_from_wire(&json!({ "userCrossRate": "0.0004", "userAddRate": "0.0001" }));
        assert_eq!(
            (base.taker, base.spot_taker, base.spot_maker),
            (0.0004, 0.0007, 0.0004)
        );
        // A rebate is not scaled by the referral discount.
        let rebate = spot_fee_rates(&UserFeeRates {
            spot_maker: -0.00002,
            referral_discount: 0.04,
            ..UserFeeRates::default()
        });
        assert_eq!(rebate.maker, -0.00002);
    }

    fn link(universe: &Universe, coin: &str) -> Option<String> {
        link_perp(universe.get(coin).unwrap(), universe)
    }

    #[test]
    fn links_spot_pairs_to_their_perps() {
        let universe = universe();
        assert_eq!(
            link(&universe, "@107").as_deref(),
            Some("HYPE"),
            "the same ticker, the same price"
        );
        assert_eq!(
            link(&universe, "@142").as_deref(),
            Some("BTC"),
            "Unit Bitcoin"
        );
        assert_eq!(
            link(&universe, "@151").as_deref(),
            Some("ETH"),
            "Unit Ethereum"
        );
        assert_eq!(
            link(&universe, "@188").as_deref(),
            Some("PUMP"),
            "Unit Pump Fun"
        );
        // `add_spot` stored them on the markets for the UI.
        assert_eq!(
            universe.get("@142").unwrap().carry_perp.as_deref(),
            Some("BTC")
        );
        assert_eq!(
            universe.get("BTC").unwrap().carry_perp,
            None,
            "the link lives on the spot side"
        );
        let linked = universe
            .spot_markets()
            .filter(|m| m.carry_perp.is_some())
            .count();
        assert_eq!(linked, 4);
    }

    #[test]
    fn look_alike_tickers_are_not_linked() {
        let mut universe = universe();
        // Spot PUMP (@20) carries the perp's ticker but has no book and no volume.
        assert_eq!(link(&universe, "@20"), None);
        // PURR trades at 0.0705 on spot and 0.0802 on the perp here: 12% apart is another asset.
        assert_eq!(link(&universe, "PURR/USDC"), None);
        // USOL is Unit Solana, but the SOL perp is delisted; without a context there is no price.
        assert_eq!(link(&universe, "@156"), None);
        universe.get_mut("@156").unwrap().ctx =
            Some(AssetCtx::spot(151.2, Some(151.25), 1_000_000.0, 150.0));
        assert_eq!(
            link(&universe, "@156"),
            None,
            "a delisted perp is never a hedge"
        );
        universe.get_mut("SOL").unwrap().is_delisted = false;
        assert_eq!(link(&universe, "@156").as_deref(), Some("SOL"));
        // The same perp deployed under HIP-3 is not a validator perp.
        let sol = universe.get_mut("SOL").unwrap();
        (sol.is_hip3, sol.dex) = (true, "xyz".into());
        assert_eq!(link(&universe, "@156"), None);

        // A `U` ticker without Unit's full name is just a token whose name starts with U.
        let plain = Market {
            base_full_name: Some("Unicorn Bitcoin".into()),
            ..universe.get("@142").unwrap().clone()
        };
        assert_eq!(link_perp(&plain, &universe), None);
        let unnamed = Market {
            base_full_name: None,
            ..plain.clone()
        };
        assert_eq!(link_perp(&unnamed, &universe), None);
        // kPEPE is quoted per thousand: a PEPE token matches neither its name nor its price.
        let pepe = Market {
            base: "PEPE".into(),
            name: "PEPE/USDC".into(),
            ctx: Some(AssetCtx::spot(0.0000105, Some(0.0000105), 1e6, 0.00001)),
            ..plain.clone()
        };
        assert_eq!(link_perp(&pepe, &universe), None);
        let kpepe = Market {
            base: "kPEPE".into(),
            ..pepe.clone()
        };
        assert_eq!(
            link_perp(&kpepe, &universe),
            None,
            "the name matches, the price is a thousand times off"
        );
        // Not quoted in USDC, not a spot market, or the perp's own entry: never linked.
        let hype = universe.get("@107").unwrap().clone();
        assert_eq!(
            link_perp(
                &Market {
                    collateral_token: 268,
                    quote: "USDT0".into(),
                    ..hype.clone()
                },
                &universe
            ),
            None
        );
        assert_eq!(
            link_perp(
                &Market {
                    kind: MarketKind::Perp,
                    ..hype.clone()
                },
                &universe
            ),
            None
        );
        assert_eq!(link_perp(universe.get("HYPE").unwrap(), &universe), None);
    }

    #[test]
    fn price_band_decides_each_link() {
        let mut universe = universe();
        let set_mid = |universe: &mut Universe, coin: &str, px: f64| {
            let market = universe.get_mut(coin).unwrap();
            market.ctx = Some(AssetCtx {
                mark_px: px,
                mid_px: Some(px),
                day_ntl_vlm: 1_000_000.0,
                ..market.ctx.unwrap_or_default()
            });
        };
        // Perp HYPE at 60.6: 5% either way is still the same asset, beyond it is not.
        for (px, linked) in [
            (57.6, true),
            (63.6, true),
            (57.5, false),
            (63.7, false),
            (0.0606, false),
        ] {
            set_mid(&mut universe, "@107", px);
            assert_eq!(link(&universe, "@107").is_some(), linked, "{px}");
        }
        // Two tokens against one perp: PUMP (@20) and UPUMP (@188) both name perp PUMP. Each is
        // judged on its own price, so both link only when both trade where the perp does.
        assert_eq!(
            (link(&universe, "@20"), link(&universe, "@188").as_deref()),
            (None, Some("PUMP"))
        );
        set_mid(&mut universe, "@20", 0.00264);
        assert_eq!(
            (
                link(&universe, "@20").as_deref(),
                link(&universe, "@188").as_deref()
            ),
            (Some("PUMP"), Some("PUMP"))
        );
        set_mid(&mut universe, "@20", 0.0000412);
        assert_eq!(link(&universe, "@20"), None);
        // No book: the mark of a pair that traded today still counts, a stale one does not.
        let pump = universe.get_mut("@20").unwrap();
        pump.ctx = Some(AssetCtx::spot(0.00264, None, 25_000.0, 0.0026));
        assert_eq!(link(&universe, "@20").as_deref(), Some("PUMP"));
        universe.get_mut("@20").unwrap().ctx = Some(AssetCtx::spot(0.00264, None, 0.0, 0.0026));
        assert_eq!(link(&universe, "@20"), None);
        // The perp needs a live price too.
        universe.get_mut("PUMP").unwrap().ctx = None;
        assert_eq!(link(&universe, "@188"), None);
    }

    /// Testnet links by ticker alone (its spot and perp prices are unrelated); the default, and
    /// mainnet, keep the price band. A pair still needs live prices on both sides.
    #[test]
    fn testnet_links_by_ticker_only() {
        let mut universe = universe();
        // spot HYPE at 3x the perp: another asset on mainnet, the same ticker on testnet
        universe.get_mut("@107").unwrap().ctx =
            Some(AssetCtx::spot(181.8, Some(181.8), 1e6, 180.0));
        assert!(!universe.carry_link_by_ticker, "off by default");
        assert_eq!(link(&universe, "@107"), None);
        universe.carry_link_by_ticker = true;
        assert_eq!(link(&universe, "@107").as_deref(), Some("HYPE"));
        assert!(universe.link_carry());
        assert_eq!(
            universe.get("@107").unwrap().carry_perp.as_deref(),
            Some("HYPE")
        );
        // still no link without a live price, nor to a delisted or HIP-3 perp
        universe.get_mut("@107").unwrap().ctx = Some(AssetCtx::spot(181.8, None, 0.0, 180.0));
        assert_eq!(link(&universe, "@107"), None);
        universe.get_mut("@156").unwrap().ctx =
            Some(AssetCtx::spot(151.2, Some(151.25), 1e6, 150.0));
        assert_eq!(link(&universe, "@156"), None, "SOL is delisted");
    }

    #[test]
    fn relinking_follows_prices() {
        let mut universe = universe();
        assert!(!universe.link_carry(), "nothing moved: nothing changes");
        universe.get_mut("@107").unwrap().ctx = Some(AssetCtx::spot(30.0, Some(30.0), 1e6, 30.0));
        assert!(universe.link_carry());
        assert_eq!(universe.get("@107").unwrap().carry_perp, None);
        // Fresh contexts (by coin, unknown coins ignored) bring the link back.
        apply_spot_ctxs(
            &mut universe,
            &json!([
                ctx("@107", "60.58", Some("60.585"), "1000.0"),
                ctx("@4242", "1.0", None, "0.0"),
                7
            ]),
        );
        assert_eq!(
            universe.get("@107").unwrap().carry_perp.as_deref(),
            Some("HYPE")
        );
        assert_eq!(
            universe.get("@107").unwrap().ctx.unwrap().mid_px,
            Some(60.585)
        );
        assert!(!universe.link_carry());
    }

    #[test]
    fn spot_never_shadows_a_perp() {
        let mut universe = universe();
        let perps = universe.markets.iter().filter(|m| !m.is_spot()).count();
        assert_eq!((perps, universe.spot_markets().count()), (7, 7));
        assert_eq!(universe.get("BTC").unwrap().kind, MarketKind::Perp);
        assert_eq!(
            universe.get("BTC").unwrap().grid(),
            Grid::perp(5),
            "the same szDecimals as UBTC, the perp grid"
        );
        assert_eq!(universe.get("@142").unwrap().kind, MarketKind::Spot);
        assert_eq!(
            universe.get("PURR").unwrap().kind,
            MarketKind::Perp,
            "perp PURR and spot PURR/USDC are two coins"
        );
        assert_eq!(universe.get("PURR/USDC").unwrap().asset_id, 10_000);
        assert_eq!(
            universe.spot_market_of("HYPE").map(|m| m.coin.as_str()),
            Some("@107")
        );
        assert_eq!(universe.spot_market_of("USDC"), None);
        // The validator dex keeps its layout: spot pairs are not part of any perp dex.
        assert_eq!(
            universe.dex_layout(""),
            ["BTC", "ETH", "HYPE", "PUMP", "PURR", "kPEPE", "SOL"]
        );
        assert!(universe.alternatives("@107").is_empty());

        // A spot entry that claims a perp's coin is dropped, and so is anything that is not spot.
        let mut spot = parse_spot_markets(&spot_meta(), &UserFeeRates::default());
        spot.push(Market {
            coin: "BTC".into(),
            ..spot[3].clone()
        });
        spot.push(Market {
            coin: "@142".into(),
            ..spot[3].clone()
        });
        spot.push(universe.get("ETH").unwrap().clone());
        universe.add_spot(spot);
        assert_eq!(universe.get("BTC").unwrap().kind, MarketKind::Perp);
        assert_eq!(universe.markets.len(), 14, "loading spot again replaces it");
        assert_eq!(
            universe.get("@142").unwrap().carry_perp.as_deref(),
            Some("BTC")
        );
    }
}
