// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Venue choice across HIP-3 deployers. The same underlying is often listed by several deployers,
//! each with its own book, fees and funding. For one order this module compares the listings
//! ([`VenueSet::advise`]) and splits the size between the best of them ([`VenueSet::route`]).
//!
//! Costs are in basis points of the mid of the market the user is on, lower is better, for a
//! passive entry:
//!
//! ```text
//! price   = how much dearer the venue's quote is than this market's, on its better side
//! fee     = maker fee + builder fee
//! funding = the next hourly payment (a long pays a positive rate, a short receives it)
//! ```
//!
//! For a market order ([`VenueSet::for_taker`]) the price is the average the whole size pays in the
//! venue's book now, against this market's mid, and the fee is the taker's: half the spread, the
//! depth and the fee are all in it. A venue whose visible book does not hold the size is not
//! suggested.
//!
//! The passive price compares both sides of the quote and takes the one that favors the venue less. A
//! bid that is lower only because the venue's spread is wider is no saving: an order resting
//! there is just further from the market. A venue is cheaper by what its whole quote is lower.
//!
//! Only listings of the same contract are compared. Two listings that share a ticker but trade
//! more than [`SAME_UNIT_BAND`] apart are different instruments (an ETF against its index, a
//! pre-IPO contract quoted in another unit): they never reach an [`Advice`] or a [`Route`], and
//! since a `Route` can only be built here, the router cannot be handed one by mistake.

use hl_core::book::L2Book;
use hl_core::px::{self, to_f64};
use serde::Serialize;

/// Listings further apart than this (2 %) are not the same contract.
pub const SAME_UNIT_BAND: f64 = 0.02;
/// An alternative is suggested only if it saves at least this much.
pub const MIN_ADVICE_BPS: f64 = 1.5;
/// Depth is measured within this many percent of the mid (10 bps).
pub const DEPTH_BAND_PCT: f64 = 0.10;
pub const MAX_SPLIT_VENUES: usize = 3;
/// A leg of a split gets at least this much (the exchange minimum is $10; the margin covers lot
/// rounding and a price move before the first order goes out).
pub const MIN_LEG_USD: f64 = 12.0;
/// Each bp a venue costs more than the cheapest takes this share off its weight.
const COST_WEIGHT_PER_BP: f64 = 0.1;
const MIN_COST_WEIGHT: f64 = 0.1;
/// An alternative with less than this resting near the mid is not suggested.
const MIN_ALT_DEPTH_USD: f64 = 250.0;

/// One listing as seen right now, for an order of a given side and size.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VenueQuote {
    pub coin: String,
    pub bid: f64,
    pub ask: f64,
    /// USD resting within 10 bps of the mid, both sides
    pub depth_usd: f64,
    /// VWAP of taking the whole size now (`None`: nothing to take)
    pub sweep_px: Option<f64>,
    /// the visible book covers the whole size
    pub sweep_complete: bool,
    pub maker_fee: f64,
    pub taker_fee: f64,
    pub builder_fee: f64,
    /// hourly funding rate, as a fraction
    pub funding: f64,
    pub growth_mode: bool,
    pub isolated_only: bool,
}

/// Fees and flags of a listing (what the book does not say).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VenueTerms {
    pub maker_fee: f64,
    pub taker_fee: f64,
    pub builder_fee: f64,
    pub funding: f64,
    pub growth_mode: bool,
    pub isolated_only: bool,
}

impl VenueQuote {
    /// `None` for a book that cannot be traded on: one side missing, crossed, or not a number.
    /// The host passes only books its stale-data guard trusts.
    pub fn from_book(book: &L2Book, is_buy: bool, usd: f64, terms: VenueTerms) -> Option<Self> {
        let (bid, ask) = (to_f64(book.best_bid()?.px), to_f64(book.best_ask()?.px));
        if !(bid > 0.0 && ask > bid && ask.is_finite()) || !(usd > 0.0 && usd.is_finite()) {
            return None;
        }
        let (bids, asks) = book.depth_usd_within(DEPTH_BAND_PCT)?;
        let mid = (bid + ask) / 2.0;
        let sweep = book.sweep(is_buy, px::from_f64(usd / mid), None);
        let finite = |v: f64| if v.is_finite() { v } else { 0.0 };
        Some(VenueQuote {
            coin: book.coin.clone(),
            bid,
            ask,
            depth_usd: finite(bids + asks),
            sweep_px: sweep.vwap().map(to_f64),
            sweep_complete: sweep.complete,
            maker_fee: finite(terms.maker_fee),
            taker_fee: finite(terms.taker_fee),
            builder_fee: finite(terms.builder_fee).max(0.0),
            funding: finite(terms.funding),
            growth_mode: terms.growth_mode,
            isolated_only: terms.isolated_only,
        })
    }

    pub fn mid(&self) -> f64 {
        (self.bid + self.ask) / 2.0
    }

    pub fn spread_bps(&self) -> f64 {
        (self.ask - self.bid) / self.mid() * 10_000.0
    }
}

/// Cost of a passive entry on one venue, in bps of the reference price (lower is better).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct VenueCost {
    pub price_bps: f64,
    pub fee_bps: f64,
    pub funding_bps: f64,
    pub total_bps: f64,
}

fn cost_of(quote: &VenueQuote, is_buy: bool, primary: &VenueQuote, taker: bool) -> VenueCost {
    let reference = primary.mid();
    let (bid, ask) = (
        (quote.bid - primary.bid) / reference,
        (quote.ask - primary.ask) / reference,
    );
    let price_bps = if taker {
        // without a level to take the touch stands in; `liquid` does not suggest such a venue
        let touch = if is_buy { quote.ask } else { quote.bid };
        let paid = (quote.sweep_px.unwrap_or(touch) - reference) / reference;
        if is_buy {
            paid
        } else {
            -paid
        }
    } else if is_buy {
        bid.max(ask)
    } else {
        (-bid).max(-ask)
    } * 10_000.0;
    let fee = if taker {
        quote.taker_fee
    } else {
        quote.maker_fee
    };
    let fee_bps = (fee + quote.builder_fee) * 10_000.0;
    let funding_bps = if is_buy {
        quote.funding
    } else {
        -quote.funding
    } * 10_000.0;
    VenueCost {
        price_bps,
        fee_bps,
        funding_bps,
        total_bps: price_bps + fee_bps + funding_bps,
    }
}

/// "A better venue exists": what it saves against the market the user is on.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Advice {
    pub coin: String,
    pub saves_bps: f64,
    pub saves_usd: f64,
    /// the suggested market allows isolated margin only
    pub isolated_only: bool,
    pub growth_mode: bool,
    /// where the saving comes from (positive = cheaper there)
    pub price_bps: f64,
    pub fee_bps: f64,
    pub funding_bps: f64,
    pub label: String,
}

/// One row of the comparison, for the desk.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VenueRow {
    pub coin: String,
    pub current: bool,
    pub cost: VenueCost,
    pub depth_usd: f64,
    pub spread_bps: f64,
    pub growth_mode: bool,
    pub isolated_only: bool,
}

/// One venue of a [`Route`] and its share of the order.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RouteLeg {
    coin: String,
    weight: f64,
}

impl RouteLeg {
    pub fn coin(&self) -> &str {
        &self.coin
    }

    /// Share of the order, 0..=1 (the legs of a route add up to 1).
    pub fn weight(&self) -> f64 {
        self.weight
    }
}

/// Where an order goes: one venue, or two or three listings of the same contract. Built only by
/// [`Route::solo`] and [`VenueSet::route`], which is what keeps unit-mismatched listings out of
/// the router.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Route {
    legs: Vec<RouteLeg>,
}

impl Route {
    pub fn solo(coin: impl Into<String>) -> Self {
        Route {
            legs: vec![RouteLeg {
                coin: coin.into(),
                weight: 1.0,
            }],
        }
    }

    pub fn legs(&self) -> &[RouteLeg] {
        &self.legs
    }

    pub fn is_split(&self) -> bool {
        self.legs.len() > 1
    }
}

/// The market the user is on plus the other listings of the same contract that can be traded now.
#[derive(Debug, Clone, PartialEq)]
pub struct VenueSet {
    is_buy: bool,
    usd: f64,
    primary: VenueQuote,
    others: Vec<VenueQuote>,
    /// the order takes: a market order
    taker: bool,
    /// candidates dropped as a different unit or contract
    mismatched: usize,
}

impl VenueSet {
    /// Candidates are kept only if they are the same contract as `primary` (see
    /// [`SAME_UNIT_BAND`]); the same coin twice counts once.
    pub fn new(is_buy: bool, usd: f64, primary: VenueQuote, candidates: Vec<VenueQuote>) -> Self {
        let reference = primary.mid();
        let mut others: Vec<VenueQuote> = Vec::new();
        let mut mismatched = 0;
        for quote in candidates {
            if quote.coin == primary.coin || others.iter().any(|o| o.coin == quote.coin) {
                continue;
            }
            if same_unit(reference, quote.mid()) {
                others.push(quote);
            } else {
                mismatched += 1;
            }
        }
        VenueSet {
            is_buy,
            usd,
            primary,
            others,
            taker: false,
            mismatched,
        }
    }

    /// The same comparison for a market order of the size.
    pub fn for_taker(mut self) -> Self {
        self.taker = true;
        self
    }

    pub fn mismatched(&self) -> usize {
        self.mismatched
    }

    /// Venues a split could use, the current one included.
    pub fn valid_venues(&self) -> usize {
        1 + self.others.iter().filter(|q| self.liquid(q)).count()
    }

    /// Enough near the mid to matter next to the current venue, and a spread that is not a gap.
    fn liquid(&self, quote: &VenueQuote) -> bool {
        let need = (self.usd.min(self.primary.depth_usd) * 0.5).max(MIN_ALT_DEPTH_USD);
        (!self.taker || quote.sweep_complete)
            && quote.depth_usd >= need
            && quote.spread_bps() <= (self.primary.spread_bps() * 2.0).max(5.0)
    }

    fn cost(&self, quote: &VenueQuote) -> VenueCost {
        cost_of(quote, self.is_buy, &self.primary, self.taker)
    }

    pub fn rows(&self) -> Vec<VenueRow> {
        std::iter::once(&self.primary)
            .chain(&self.others)
            .map(|q| VenueRow {
                coin: q.coin.clone(),
                current: q.coin == self.primary.coin,
                cost: self.cost(q),
                depth_usd: q.depth_usd,
                spread_bps: q.spread_bps(),
                growth_mode: q.growth_mode,
                isolated_only: q.isolated_only,
            })
            .collect()
    }

    /// The cheapest liquid alternative, if it beats the current venue by [`MIN_ADVICE_BPS`].
    pub fn advise(&self) -> Option<Advice> {
        let here = self.cost(&self.primary);
        let (best, cost) = self
            .others
            .iter()
            .filter(|q| self.liquid(q))
            .map(|q| (q, self.cost(q)))
            .min_by(|a, b| a.1.total_bps.total_cmp(&b.1.total_bps))?;
        let saves_bps = here.total_bps - cost.total_bps;
        if !(saves_bps >= MIN_ADVICE_BPS) {
            return None;
        }
        let saves_usd = saves_bps / 10_000.0 * self.usd;
        Some(Advice {
            coin: best.coin.clone(),
            saves_bps,
            saves_usd,
            isolated_only: best.isolated_only,
            growth_mode: best.growth_mode,
            price_bps: here.price_bps - cost.price_bps,
            fee_bps: here.fee_bps - cost.fee_bps,
            funding_bps: here.funding_bps - cost.funding_bps,
            label: format!(
                "Better venue: {} saves +{saves_bps:.1} bps ({} on {})",
                best.coin,
                short_usd(saves_usd),
                short_usd(self.usd)
            ),
        })
    }

    /// Splits the order between up to three liquid venues, by depth near the mid and cost. A
    /// share below [`MIN_LEG_USD`] goes to the larger legs; an order too small to split, or
    /// with no liquid alternative, stays on one venue.
    pub fn route(&self) -> Route {
        let cheapest = std::iter::once(&self.primary)
            .chain(self.others.iter().filter(|q| self.liquid(q)))
            .map(|q| self.cost(q).total_bps)
            .fold(f64::INFINITY, f64::min);
        let mut weighted: Vec<(&VenueQuote, f64)> = std::iter::once(&self.primary)
            .chain(self.others.iter().filter(|q| self.liquid(q)))
            .map(|q| {
                let dearer = (self.cost(q).total_bps - cheapest).max(0.0);
                (
                    q,
                    q.depth_usd.max(0.0) * (1.0 - dearer * COST_WEIGHT_PER_BP).max(MIN_COST_WEIGHT),
                )
            })
            .filter(|(_, w)| *w > 0.0 && w.is_finite())
            .collect();
        weighted.sort_by(|a, b| b.1.total_cmp(&a.1));
        weighted.truncate(MAX_SPLIT_VENUES);
        // the smallest share goes while it is below the minimum
        while weighted.len() > 1 {
            let sum: f64 = weighted.iter().map(|(_, w)| w).sum();
            let smallest = weighted.last().map_or(0.0, |(_, w)| *w);
            if self.usd * smallest / sum >= MIN_LEG_USD {
                break;
            }
            weighted.pop();
        }
        if weighted.len() < 2 {
            let coin = weighted
                .first()
                .map_or(&self.primary.coin, |(q, _)| &q.coin);
            return Route::solo(coin.clone());
        }
        // the market the user is on comes first when it is part of the split
        weighted.sort_by_key(|(q, _)| q.coin != self.primary.coin);
        let sum: f64 = weighted.iter().map(|(_, w)| w).sum();
        Route {
            legs: weighted
                .into_iter()
                .map(|(q, w)| RouteLeg {
                    coin: q.coin.clone(),
                    weight: w / sum,
                })
                .collect(),
        }
    }
}

/// Whether two prices can be the same contract.
pub fn same_unit(a: f64, b: f64) -> bool {
    if !(a > 0.0 && b > 0.0 && a.is_finite() && b.is_finite()) {
        return false;
    }
    let ratio = a / b;
    ratio.max(1.0 / ratio) - 1.0 <= SAME_UNIT_BAND
}

/// "$48", "$1.2k", "$100k", "$2.5M".
fn short_usd(usd: f64) -> String {
    let trim = |v: f64, unit: &str| {
        let text = format!("{v:.1}");
        format!(
            "${}{unit}",
            text.trim_end_matches('0').trim_end_matches('.')
        )
    };
    match usd.abs() {
        v if v >= 1e6 => trim(usd / 1e6, "M"),
        v if v >= 1e3 => trim(usd / 1e3, "k"),
        v if v >= 100.0 => format!("${usd:.0}"),
        _ => trim(usd, ""),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::book::Level;
    use rust_decimal::Decimal;
    use std::str::FromStr;

    fn book(coin: &str, bid: &str, ask: &str, depth: &str) -> L2Book {
        let level = |px: &str| Level {
            px: Decimal::from_str(px).unwrap(),
            sz: Decimal::from_str(depth).unwrap(),
            n: 1,
        };
        L2Book {
            coin: coin.into(),
            time_ms: 0,
            bids: vec![level(bid)],
            asks: vec![level(ask)],
        }
    }

    fn terms(maker: f64, taker: f64, funding: f64) -> VenueTerms {
        VenueTerms {
            maker_fee: maker,
            taker_fee: taker,
            builder_fee: 0.00005,
            funding,
            growth_mode: false,
            isolated_only: false,
        }
    }

    fn quote(coin: &str, bid: &str, ask: &str, depth: &str, t: VenueTerms) -> VenueQuote {
        VenueQuote::from_book(&book(coin, bid, ask, depth), true, 100_000.0, t).unwrap()
    }

    #[test]
    fn growth_fees_make_the_better_venue() {
        // Same prices; io is in growth mode: 0.15 bps maker instead of 1.5, 0.2 bps builder
        // fee instead of 0.5.
        let here = quote(
            "xyz:NVDA",
            "141.60",
            "141.62",
            "500",
            terms(0.00015, 0.00045, 0.0),
        );
        let growth = VenueTerms {
            growth_mode: true,
            isolated_only: true,
            builder_fee: 0.00002,
            ..terms(0.000015, 0.000045, 0.0)
        };
        let there = quote("io:NVDA", "141.60", "141.62", "500", growth);
        let advice = VenueSet::new(true, 100_000.0, here, vec![there])
            .advise()
            .unwrap();
        assert_eq!(advice.coin, "io:NVDA");
        assert!(
            (advice.saves_bps - 1.65).abs() < 1e-9 && (advice.fee_bps - 1.65).abs() < 1e-9,
            "{}",
            advice.saves_bps
        );
        assert!((advice.saves_usd - 16.5).abs() < 1e-6);
        assert!(advice.isolated_only && advice.growth_mode);
    }

    #[test]
    fn a_market_order_is_compared_by_the_whole_fill_and_the_taker_fee() {
        let free = |t: VenueTerms| VenueTerms {
            builder_fee: 0.0,
            ..t
        };
        let fees = free(terms(0.00015, 0.00045, 0.0));
        let here = quote("xyz:NVDA", "141.60", "141.62", "1000", fees);
        // a cent dearer at the ask, a tenth of the taker fee
        let cheap = VenueTerms {
            growth_mode: true,
            ..free(terms(0.000015, 0.000045, 0.0))
        };
        let there = quote("io:NVDA", "141.61", "141.63", "1000", cheap);
        let set = VenueSet::new(true, 100_000.0, here.clone(), vec![there.clone()]).for_taker();
        let rows = set.rows();
        // half of a 1.41 bps spread and 4.5 bps of fee
        assert!((rows[0].cost.price_bps - 0.706).abs() < 0.01, "{rows:?}");
        assert!((rows[0].cost.total_bps - 5.206).abs() < 0.01, "{rows:?}");
        let advice = set.advise().unwrap();
        assert!((advice.fee_bps - 4.05).abs() < 1e-9);
        assert!((advice.saves_bps - 3.34).abs() < 0.01, "{advice:?}");
        // a book that does not hold the size is not suggested
        let thin = VenueQuote {
            sweep_complete: false,
            ..there
        };
        let set = VenueSet::new(true, 100_000.0, here, vec![thin]).for_taker();
        assert_eq!(set.advise(), None);
    }

    #[test]
    fn advice_counts_price_fee_and_funding() {
        let here = quote(
            "xyz:NVDA",
            "141.60",
            "141.62",
            "500",
            terms(0.00015, 0.00045, 0.0001),
        );
        // 3 ticks lower bid (2.1 bps), same fees, no funding (1 bp/h less for a long)
        let there = quote(
            "io:NVDA",
            "141.57",
            "141.59",
            "500",
            terms(0.00015, 0.00045, 0.0),
        );
        let set = VenueSet::new(true, 100_000.0, here.clone(), vec![there.clone()]);
        let advice = set.advise().unwrap();
        assert!(
            (advice.price_bps - 2.1186).abs() < 0.01,
            "{}",
            advice.price_bps
        );
        assert!((advice.funding_bps - 1.0).abs() < 1e-9 && advice.fee_bps.abs() < 1e-9);
        assert!((advice.saves_usd - advice.saves_bps * 10.0).abs() < 1e-6);
        assert_eq!(
            advice.label,
            "Better venue: io:NVDA saves +3.1 bps ($31.2 on $100k)"
        );
        // A seller wants the higher ask and receives the funding: the current venue wins.
        assert_eq!(
            VenueSet::new(false, 100_000.0, here, vec![there]).advise(),
            None
        );
    }

    #[test]
    fn a_wider_spread_is_not_a_saving() {
        let here = quote(
            "xyz:NVDA",
            "141.60",
            "141.62",
            "500",
            terms(0.00015, 0.00045, 0.0),
        );
        // the same mid with a 4 bps spread, and no maker fee (1.5 bps cheaper): its bid is 1.4 bps
        // lower only because it is further from the market
        let wide = quote(
            "io:NVDA",
            "141.58",
            "141.64",
            "500",
            terms(0.0, 0.00045, 0.0),
        );
        for is_buy in [true, false] {
            let set = VenueSet::new(is_buy, 100_000.0, here.clone(), vec![wide.clone()]);
            assert_eq!(set.valid_venues(), 2);
            assert_eq!(set.advise(), None, "buy {is_buy}");
            let row = set.rows().into_iter().find(|r| !r.current).unwrap();
            assert!(
                (row.cost.price_bps - 1.4123).abs() < 0.01,
                "dearer on the side that counts: {}",
                row.cost.price_bps
            );
        }
        // the whole quote one tick lower is a real saving for a buyer, a loss for a seller
        let lower = quote(
            "io:NVDA",
            "141.57",
            "141.59",
            "500",
            terms(0.0, 0.00045, 0.0),
        );
        assert!(
            VenueSet::new(true, 100_000.0, here.clone(), vec![lower.clone()])
                .advise()
                .is_some()
        );
        assert_eq!(
            VenueSet::new(false, 100_000.0, here, vec![lower]).advise(),
            None
        );
    }

    #[test]
    fn small_savings_and_thin_books_give_no_advice() {
        let here = quote(
            "xyz:NVDA",
            "141.60",
            "141.62",
            "500",
            terms(0.00015, 0.00045, 0.0),
        );
        // 1 bp cheaper in fees only: below the 1.5 bps bar
        let close = quote(
            "io:NVDA",
            "141.60",
            "141.62",
            "500",
            terms(0.00005, 0.00045, 0.0),
        );
        assert_eq!(
            VenueSet::new(true, 100_000.0, here.clone(), vec![close]).advise(),
            None
        );
        // much cheaper, but $140 on each side against a $100k order
        let thin = quote("io:NVDA", "141.40", "141.42", "1", terms(0.0, 0.0, 0.0));
        assert_eq!(
            VenueSet::new(true, 100_000.0, here.clone(), vec![thin]).advise(),
            None
        );
        // much cheaper, but a 70 bps spread
        let wide = quote("io:NVDA", "141.00", "142.00", "500", terms(0.0, 0.0, 0.0));
        assert_eq!(
            VenueSet::new(true, 100_000.0, here, vec![wide]).advise(),
            None
        );
    }

    #[test]
    fn unit_mismatch_never_advised_or_routed() {
        let here = quote(
            "xyz:SPACEX",
            "200.00",
            "200.10",
            "500",
            terms(0.00015, 0.00045, 0.0),
        );
        // the "same" ticker quoted in another unit: 10x cheaper, free, deep
        let other_unit = quote(
            "vntl:SPACEX",
            "20.00",
            "20.01",
            "50000",
            terms(0.0, 0.0, 0.0),
        );
        // 3 % away: still another contract
        let near = quote(
            "km:SPACEX",
            "194.00",
            "194.10",
            "5000",
            terms(0.0, 0.0, 0.0),
        );
        let set = VenueSet::new(true, 50_000.0, here, vec![other_unit, near]);
        assert_eq!(set.mismatched(), 2);
        assert_eq!(set.advise(), None);
        assert_eq!(set.valid_venues(), 1);
        let route = set.route();
        assert!(!route.is_split());
        assert_eq!(route.legs()[0].coin(), "xyz:SPACEX");
        assert!(same_unit(100.0, 101.9) && !same_unit(100.0, 102.1) && !same_unit(102.1, 100.0));
        for bad in [
            (0.0, 1.0),
            (1.0, f64::NAN),
            (f64::INFINITY, 1.0),
            (-1.0, 1.0),
        ] {
            assert!(!same_unit(bad.0, bad.1), "{bad:?}");
        }
    }

    #[test]
    fn split_follows_depth_and_cost() {
        let t = terms(0.00015, 0.00045, 0.0);
        let here = quote("xyz:NVDA", "141.60", "141.62", "600", t);
        let deep = quote("io:NVDA", "141.60", "141.62", "300", t);
        let small = quote("km:NVDA", "141.60", "141.62", "100", t);
        let route = VenueSet::new(
            true,
            20_000.0,
            here.clone(),
            vec![deep.clone(), small.clone()],
        )
        .route();
        let shares: Vec<(&str, f64)> = route
            .legs()
            .iter()
            .map(|l| (l.coin(), l.weight()))
            .collect();
        assert_eq!(
            shares.iter().map(|s| s.0).collect::<Vec<_>>(),
            ["xyz:NVDA", "io:NVDA", "km:NVDA"]
        );
        assert!(
            (shares[0].1 - 0.6).abs() < 1e-9
                && (shares[1].1 - 0.3).abs() < 1e-9
                && (shares[2].1 - 0.1).abs() < 1e-9
        );
        assert!((shares.iter().map(|s| s.1).sum::<f64>() - 1.0).abs() < 1e-12);

        // 5 bps dearer in fees halves a venue's weight: 600 : 150 : 100
        let dear = quote(
            "io:NVDA",
            "141.60",
            "141.62",
            "300",
            terms(0.00065, 0.00045, 0.0),
        );
        let route = VenueSet::new(true, 20_000.0, here.clone(), vec![dear, small.clone()]).route();
        let io = route.legs().iter().find(|l| l.coin() == "io:NVDA").unwrap();
        assert!(
            (io.weight() - 150.0 / 850.0).abs() < 1e-9,
            "{}",
            io.weight()
        );

        // never more than three venues
        let fourth = quote("para:NVDA", "141.60", "141.62", "50", t);
        let route = VenueSet::new(true, 20_000.0, here, vec![deep, small, fourth]).route();
        assert_eq!(route.legs().len(), MAX_SPLIT_VENUES);
    }

    #[test]
    fn leg_below_minimum_is_not_split() {
        let t = terms(0.00015, 0.00045, 0.0);
        let here = quote("xyz:NVDA", "141.60", "141.62", "900", t);
        let small = quote("io:NVDA", "141.60", "141.62", "100", t);
        // 10 % of $100 is $10, under the $12 leg minimum: one venue
        let set = VenueSet::new(true, 100.0, here.clone(), vec![small.clone()]);
        assert_eq!(set.valid_venues(), 2);
        assert!(!set.route().is_split());
        // 10 % of $1,000 is fine
        let set = VenueSet::new(true, 1_000.0, here, vec![small]);
        let route = set.route();
        assert!(route.is_split());
        assert!(route
            .legs()
            .iter()
            .all(|l| l.weight() * 1_000.0 >= MIN_LEG_USD));
    }

    #[test]
    fn broken_books_are_no_quote() {
        let t = terms(0.00015, 0.00045, 0.0);
        let mut one_sided = book("xyz:NVDA", "141.60", "141.62", "5");
        one_sided.asks.clear();
        assert!(VenueQuote::from_book(&one_sided, true, 1_000.0, t).is_none());
        assert!(
            VenueQuote::from_book(&book("xyz:NVDA", "141.62", "141.60", "5"), true, 1_000.0, t)
                .is_none(),
            "crossed"
        );
        for usd in [0.0, -5.0, f64::NAN, f64::INFINITY] {
            assert!(
                VenueQuote::from_book(&book("xyz:NVDA", "141.60", "141.62", "5"), true, usd, t)
                    .is_none(),
                "{usd}"
            );
        }
        // NaN fees and funding count as zero, never as a cost of NaN
        let odd = VenueTerms {
            maker_fee: f64::NAN,
            funding: f64::INFINITY,
            ..t
        };
        let q = VenueQuote::from_book(
            &book("xyz:NVDA", "141.60", "141.62", "5"),
            true,
            1_000.0,
            odd,
        )
        .unwrap();
        assert!(cost_of(&q, true, &q, false).total_bps.is_finite());
    }

    #[test]
    fn short_usd_labels() {
        assert_eq!(short_usd(48.0), "$48");
        assert_eq!(short_usd(4.75), "$4.8");
        assert_eq!(short_usd(100_000.0), "$100k");
        assert_eq!(short_usd(1_250.0), "$1.2k");
        assert_eq!(short_usd(2_500_000.0), "$2.5M");
    }

    /// A listing that cannot take the order (a few dollars on its book) must not change how
    /// the order is split between the venues that can.
    #[test]
    fn untradable_listing_keeps_cost_weights() {
        let t = terms(0.00015, 0.00045, 0.0);
        let here = quote("xyz:NVDA", "141.60", "141.62", "600", t);
        // 5 bps dearer in fees: half the weight, 600 : 150
        let dear = quote(
            "io:NVDA",
            "141.60",
            "141.62",
            "300",
            terms(0.00065, 0.00045, 0.0),
        );
        let io = |r: &Route| {
            r.legs()
                .iter()
                .find(|l| l.coin() == "io:NVDA")
                .unwrap()
                .weight()
        };
        let base = VenueSet::new(true, 20_000.0, here.clone(), vec![dear.clone()]).route();
        assert!((io(&base) - 150.0 / 750.0).abs() < 1e-9, "{}", io(&base));
        // a third listing quoted 35 bps lower with one contract on each side: not liquid
        let thin = quote("km:NVDA", "141.10", "141.12", "1", t);
        let set = VenueSet::new(true, 20_000.0, here, vec![dear, thin]);
        assert_eq!(
            (set.valid_venues(), set.mismatched()),
            (2, 0),
            "km is the same contract, and not liquid"
        );
        let route = set.route();
        assert_eq!(route.legs().len(), 2);
        assert!(
            (io(&route) - 150.0 / 750.0).abs() < 1e-9,
            "io's share went from 20 % to {:.1} %",
            io(&route) * 100.0
        );
    }
}
