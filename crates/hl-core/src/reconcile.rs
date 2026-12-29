// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Fee reconciliation: the fills of an account as Hyperliquid reports them (`userFills`,
//! `userFillsByTime`) against what the fee formula says each of them should have paid. The
//! expected fee is the one calculation of execution cost ([`crate::cost::fee_at_rate`]: the fill's
//! notional at the rate, cut to the sixth decimal the way the exchange cuts it) at the rate of the
//! fill's market ([`crate::hip3::fee_rates`], [`crate::spot::spot_fee_rates`]) for the account's
//! fee tier. A fill's `fee` carries its `builderFee` inside it: the exchange's own part is the
//! difference, and that part is what is reconciled.
//!
//! The tier is assessed by the exchange once a UTC day from the 14-day volume, so an account's
//! rates today are not always its rates on the day of an older fill, and the exchange does not
//! publish the tier a past day was charged at. A day that does not agree with today's rates is
//! therefore priced at every tier the published schedule allows (`userFees.feeSchedule`: the VIP
//! tiers, the maker rebate tiers, the staking discounts, the referral discount), and the day takes
//! the one that explains its fills. A day no tier of today's schedule explains (the schedule
//! itself was another one before 5 May 2025, and the exchange publishes only today's) is priced at
//! the flat rates its own fills show, and the report marks the day as fitted: its fills then agree
//! with one another, which is less than agreeing with a published tier, and the report says which
//! of the two a day is. What neither explains stays in the report as a discrepancy.
//!
//! Three things the formula does not say and the fills show (public mainnet fills, December
//! 2026). A fill the protocol settles itself, off the book, pays no fee: the account's position
//! taken over by the backstop liquidator (`liquidation.method: "backstop"`) and spot dust
//! converted (`dir: "Spot Dust Conversion"`); nothing is due on them. A fee paid in the token
//! bought is cut to that token's decimals (five for PURR), never more than eight. And about one
//! fill in a thousand, where the fee falls exactly on its smallest unit, is reported one unit
//! lower (the exchange's own arithmetic at the boundary): left as it is, counted apart, never
//! more than a millionth of a dollar on a fee in USDC.
//!
//! Nothing here reads the network: the caller hands in the answers of the public `info` requests.
//!
//! How far back the exchange answers. Its docs ("Info endpoint"): `userFills` returns at most the
//! 2000 most recent fills; `userFillsByTime` returns at most 2000 fills a response, "and only the
//! 10000 most recent fills are available". Read page after page from `startTime: 0`, the second
//! request in fact answers older fills than that (measured on three public accounts, see the
//! notes of 1.3): the caller pages until a page comes back short.

use crate::cost::{fee_at_rate, rate_decimal, USDC_DECIMALS};
use crate::hip3::{fee_rates, opt_f64, user_fees_from_wire, UserFeeRates};
use crate::spot::spot_fee_rates;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::str::FromStr;

/// The most fills one response carries.
pub const FILLS_PER_PAGE: usize = 2_000;
/// The most recent fills of an account the exchange's docs promise.
pub const FILLS_PROMISED: usize = 10_000;
/// A day whose fills miss every tier by more than this a fill (on average) is fitted.
const FIT_ABOVE_PER_FILL: f64 = 0.000_001;
/// A fitted rate is read off fills of at least this notional (a small fill says little of it).
const FIT_MIN_NOTIONAL: f64 = 100.0;
/// A fitted rate needs this many such fills of its kind: one fill at an odd rate is a
/// discrepancy, not a schedule.
const FIT_MIN_FILLS: usize = 2;
/// Decimals a fee paid in a spot token is cut to at most (fewer for a token of fewer decimals).
pub const TOKEN_FEE_DECIMALS: u32 = 8;
const DAY_MS: u64 = 86_400_000;

/// What the fee of a fill on a market depends on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MarketFacts {
    pub spot: bool,
    pub is_hip3: bool,
    pub deployer_fee_scale: f64,
    pub growth_mode: bool,
    /// decimals a fee paid in this market's own token is cut to (a spot buy): the token's wei
    /// decimals, never more than eight. Eight where it is not known or does not apply.
    pub token_fee_decimals: u32,
}

/// A fee tier an account may have been charged at.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub label: String,
    pub rates: UserFeeRates,
}

/// Every tier the schedule in a `userFees` answer allows. The first is the account's own, as the
/// answer states it now.
pub fn candidates(user_fees: &Value) -> Vec<Candidate> {
    let now = user_fees_from_wire(user_fees);
    let mut all = vec![Candidate {
        label: "the account's rates now".into(),
        rates: now,
    }];
    let schedule = &user_fees["feeSchedule"];
    let rate = |value: &Value| opt_f64(value).filter(|r| (-0.01..=0.01).contains(r));
    // (cross, add, spotCross, spotAdd): the base tier, then the VIP tiers
    let mut vip: Vec<(f64, f64, f64, f64)> = Vec::new();
    let tier = |from: &Value| {
        Some((
            rate(&from["cross"])?,
            rate(&from["add"])?,
            rate(&from["spotCross"])?,
            rate(&from["spotAdd"])?,
        ))
    };
    vip.extend(tier(schedule));
    if let Some(tiers) = schedule["tiers"]["vip"].as_array() {
        vip.extend(tiers.iter().filter_map(tier));
    }
    // a maker rebate tier replaces the tier's maker rate (None: the tier's own)
    let mut rebates: Vec<Option<f64>> = vec![None];
    if let Some(tiers) = schedule["tiers"]["mm"].as_array() {
        rebates.extend(tiers.iter().filter_map(|t| rate(&t["add"])).map(Some));
    }
    let mut staking: Vec<f64> = schedule["stakingDiscountTiers"]
        .as_array()
        .map(|tiers| {
            tiers
                .iter()
                .filter_map(|t| opt_f64(&t["discount"]))
                .filter(|d| (0.0..1.0).contains(d))
                .collect()
        })
        .unwrap_or_default();
    if !staking.contains(&0.0) {
        staking.insert(0, 0.0);
    }
    let mut referrals = vec![0.0];
    for share in [
        opt_f64(&schedule["referralDiscount"]),
        Some(now.referral_discount),
    ]
    .into_iter()
    .flatten()
    {
        if (0.0..1.0).contains(&share) && !referrals.contains(&share) {
            referrals.push(share);
        }
    }
    for (level, (cross, add, spot_cross, spot_add)) in vip.iter().enumerate() {
        for discount in &staking {
            // the staking discount takes its share off a positive fee, never off a rebate
            let off = |fee: f64| {
                if fee > 0.0 {
                    fee * (1.0 - discount)
                } else {
                    fee
                }
            };
            for rebate in &rebates {
                for referral in &referrals {
                    let mut label = format!("VIP {level}");
                    if *discount > 0.0 {
                        label.push_str(&format!(", staking -{:.0}%", discount * 100.0));
                    }
                    if let Some(rebate) = rebate {
                        label.push_str(&format!(", maker rebate {:.1} bps", -rebate * 10_000.0));
                    }
                    if *referral > 0.0 {
                        label.push_str(&format!(", referral -{:.0}%", referral * 100.0));
                    }
                    all.push(Candidate {
                        label,
                        rates: UserFeeRates {
                            taker: off(*cross),
                            maker: rebate.unwrap_or_else(|| off(*add)),
                            referral_discount: *referral,
                            spot_taker: off(*spot_cross),
                            spot_maker: rebate.unwrap_or_else(|| off(*spot_add)),
                            staking_discount: *discount,
                            volume_14d: now.volume_14d,
                        },
                    });
                }
            }
        }
    }
    all
}

/// One fill as the exchange reported it.
#[derive(Debug, Clone, PartialEq)]
struct Reported {
    tid: u64,
    time_ms: u64,
    coin: String,
    px: Decimal,
    sz: Decimal,
    crossed: bool,
    /// the whole fee, the builder's share inside
    fee: Decimal,
    builder: Decimal,
    /// the fee was charged in the token bought (a spot buy), not in USDC
    in_kind: bool,
    /// a fill the protocol settled itself, off the book, and charges nothing for: the account's
    /// position taken over by the backstop liquidator, spot dust converted
    no_fee: bool,
}

fn reported(fill: &Value) -> Option<Reported> {
    let dec = |value: &Value| {
        let number = value.as_str().and_then(|s| Decimal::from_str(s).ok());
        number.filter(|number| crate::px::possible(*number))
    };
    let builder = match &fill["builderFee"] {
        Value::Null => Decimal::ZERO,
        value => dec(value)?,
    };
    Some(Reported {
        tid: fill["tid"].as_u64()?,
        time_ms: fill["time"].as_u64()?,
        coin: fill["coin"].as_str()?.to_string(),
        px: dec(&fill["px"]).filter(|px| *px > Decimal::ZERO)?,
        sz: dec(&fill["sz"]).filter(|sz| *sz > Decimal::ZERO)?,
        crossed: fill["crossed"].as_bool()?,
        fee: dec(&fill["fee"])?,
        builder,
        in_kind: fill["feeToken"]
            .as_str()
            .is_some_and(|token| token != "USDC"),
        no_fee: fill["liquidation"]["method"].as_str() == Some("backstop")
            || fill["dir"].as_str() == Some("Spot Dust Conversion"),
    })
}

/// The rate a fill pays on its market at a tier.
pub fn rate_at(rates: &UserFeeRates, market: &MarketFacts, crossed: bool) -> f64 {
    let all_in = if market.spot {
        spot_fee_rates(rates)
    } else {
        fee_rates(
            rates,
            market.is_hip3,
            market.deployer_fee_scale,
            market.growth_mode,
            false,
        )
    };
    if crossed {
        all_in.taker
    } else {
        all_in.maker
    }
}

/// Decimals of the fee of a fill, in the fee's own unit.
fn fee_decimals(fill: &Reported, market: &MarketFacts) -> u32 {
    if fill.in_kind {
        market.token_fee_decimals.min(TOKEN_FEE_DECIMALS)
    } else {
        USDC_DECIMALS
    }
}

/// What the exchange's part of the fee should be, in the fee's own unit (USDC, or the token of a
/// spot buy).
fn expected(fill: &Reported, market: &MarketFacts, rate: f64) -> Decimal {
    if fill.no_fee {
        Decimal::ZERO
    } else if fill.in_kind {
        (fill.sz * rate_decimal(rate))
            .round_dp_with_strategy(fee_decimals(fill, market), RoundingStrategy::ToZero)
    } else {
        fee_at_rate(fill.px, fill.sz, rate_decimal(rate))
    }
}

/// The difference of a fill (reported minus expected): in the fee's own unit, and in USDC.
fn difference(fill: &Reported, market: &MarketFacts, rate: f64) -> (Decimal, Decimal) {
    let diff = (fill.fee - fill.builder) - expected(fill, market, rate);
    if fill.in_kind {
        (diff, (diff * fill.px).round_dp(USDC_DECIMALS + 2))
    } else {
        (diff, diff)
    }
}

fn f(value: Decimal) -> f64 {
    crate::px::to_f64(value)
}

/// A fill whose fee does not agree.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FillLine {
    pub tid: u64,
    pub time_ms: u64,
    pub coin: String,
    pub notional_usd: f64,
    pub maker: bool,
    /// the exchange's part of the reported fee, in USDC (a fee in kind at the fill's price)
    pub reported_usd: f64,
    pub expected_usd: f64,
    /// reported minus expected
    pub diff_usd: f64,
    pub rate_bps: f64,
    pub in_kind: bool,
}

/// One UTC day of the account.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DayLine {
    /// `YYYY-MM-DD` (UTC)
    pub date: String,
    pub fills: usize,
    pub notional_usd: f64,
    pub reported_usd: f64,
    pub expected_usd: f64,
    /// the sum of the fills' differences, signed
    pub diff_usd: f64,
    /// the sum of their sizes: nothing cancels out in it
    pub abs_diff_usd: f64,
    /// the tier the day was priced at
    pub tier: String,
    /// no tier of today's schedule explains the day: it is priced at flat rates read off the
    /// fills themselves (`tier` names them)
    pub fitted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Report {
    pub fills: usize,
    pub from_ms: u64,
    pub to_ms: u64,
    pub days: usize,
    pub notional_usd: f64,
    /// the exchange's part of the fees reported, and the builders' part
    pub reported_usd: f64,
    pub builder_usd: f64,
    pub expected_usd: f64,
    pub diff_usd: f64,
    pub abs_diff_usd: f64,
    /// the largest difference of one fill
    pub max_fill_diff_usd: f64,
    /// fills whose fee is off by more than one smallest unit of the fee (a millionth of a dollar;
    /// the last decimal of a token for a fee in kind)
    pub fills_off: usize,
    /// fills off by one smallest unit of the fee (the exchange's arithmetic at an exact boundary)
    pub fills_off_a_unit: usize,
    /// fills the protocol settled itself and charges nothing for (a backstop liquidation of the
    /// account, spot dust converted): nothing is due on them
    pub fills_no_fee: usize,
    /// days priced at rates fitted to the fills themselves, and the fills on them
    pub fitted_days: usize,
    pub fitted_fills: usize,
    /// fills charged in the token they bought (their fee is compared at the fill's price)
    pub fills_in_kind: usize,
    /// fills the report could not price: a line that is not a fill, a market it was not told of
    pub skipped: usize,
    pub unknown_markets: Vec<String>,
    /// the reader stopped before the account's newest fill (its own limit of fills): the window
    /// is not all the exchange has. Set by whoever read the fills.
    pub truncated: bool,
    pub by_day: Vec<DayLine>,
    /// the fills that disagree most, largest first (at most 20)
    pub worst: Vec<FillLine>,
}

type DayFills = [(Reported, MarketFacts)];

/// The flat rates fills show: for each kind of fill (perp or spot, taker or maker) the median of
/// what its fills paid over their notional, taken back through the market's multiplier (a HIP-3
/// deployer's share, growth mode) to the account's base rate. A kind with fewer than
/// [`FIT_MIN_FILLS`] fills to read keeps what `fallback` charges it. The label names the kinds
/// that were read. `None` when no kind has enough.
fn fitted<'a>(
    fills: impl Iterator<Item = &'a (Reported, MarketFacts)>,
    fallback: &UserFeeRates,
    whose: &str,
) -> Option<Candidate> {
    let unit = UserFeeRates {
        taker: 1.0,
        maker: 1.0,
        referral_discount: 0.0,
        spot_taker: 1.0,
        spot_maker: 1.0,
        staking_discount: 0.0,
        volume_14d: 0.0,
    };
    // [perp taker, perp maker, spot taker, spot maker]
    let mut seen: [Vec<f64>; 4] = Default::default();
    for (fill, facts) in fills {
        let notional = f(fill.px * fill.sz);
        let multiplier = rate_at(&unit, facts, fill.crossed);
        if fill.no_fee || notional < FIT_MIN_NOTIONAL || multiplier <= 0.0 {
            continue;
        }
        let paid = if fill.in_kind {
            f(fill.fee - fill.builder) / f(fill.sz)
        } else {
            f(fill.fee - fill.builder) / notional
        };
        let kind = usize::from(facts.spot) * 2 + usize::from(!fill.crossed);
        seen[kind].push(paid / multiplier);
    }
    if seen.iter().all(|rates| rates.len() < FIT_MIN_FILLS) {
        return None;
    }
    // a kind that cannot be read keeps what the tier charges it on a plain market, all discounts in
    let plain = |spot: bool, crossed: bool| {
        let facts = MarketFacts {
            spot,
            is_hip3: false,
            deployer_fee_scale: 0.0,
            growth_mode: false,
            token_fee_decimals: TOKEN_FEE_DECIMALS,
        };
        rate_at(fallback, &facts, crossed)
    };
    let names = ["taker", "maker", "spot taker", "spot maker"];
    let mut read: Vec<String> = Vec::new();
    let mut rates = [0.0f64; 4];
    for (kind, seen) in seen.iter_mut().enumerate() {
        rates[kind] = if seen.len() < FIT_MIN_FILLS {
            plain(kind >= 2, kind % 2 == 0)
        } else {
            seen.sort_by(f64::total_cmp);
            // to a thousandth of a basis point: a rate of the exchange is rounder than that
            let rate = (seen[seen.len() / 2] * 1e7).round() / 1e7;
            read.push(format!("{} {:.3} bps", names[kind], rate * 10_000.0));
            rate
        };
    }
    Some(Candidate {
        label: format!(
            "fitted to {whose}: {} (not a tier of today's schedule)",
            read.join(", ")
        ),
        rates: UserFeeRates {
            taker: rates[0],
            maker: rates[1],
            referral_discount: 0.0,
            spot_taker: rates[2],
            spot_maker: rates[3],
            staking_discount: 0.0,
            volume_14d: fallback.volume_14d,
        },
    })
}

/// How far a day's fills are from a tier: the sum of the sizes of their differences, in USDC.
fn miss(fills: &DayFills, tier: &Candidate) -> Decimal {
    fills
        .iter()
        .map(|(fill, facts)| {
            difference(fill, facts, rate_at(&tier.rates, facts, fill.crossed))
                .1
                .abs()
        })
        .sum()
}

/// `YYYY-MM-DD` of a UTC day number (days since 1970-01-01).
fn date_of(day: u64) -> String {
    let z = day as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// The fills of an account against the fee formula. `fills`: the answers of `userFills` /
/// `userFillsByTime`, in any order (a fill listed twice counts once); `user_fees`: the answer of
/// `userFees` for the account; `market`: what the fee of a market depends on, by its wire name.
pub fn reconcile(
    fills: &[Value],
    user_fees: &Value,
    market: &dyn Fn(&str) -> Option<MarketFacts>,
) -> Report {
    let tiers = candidates(user_fees);
    let mut skipped = 0usize;
    let mut unknown: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    // by UTC day: the fills with their market
    let mut days: BTreeMap<u64, Vec<(Reported, MarketFacts)>> = BTreeMap::new();
    for raw in fills {
        let Some(fill) = reported(raw) else {
            skipped += 1;
            continue;
        };
        if !seen.insert((fill.tid, fill.time_ms, fill.coin.clone(), fill.sz)) {
            continue;
        }
        let Some(facts) = market(&fill.coin) else {
            skipped += 1;
            if !unknown.contains(&fill.coin) {
                unknown.push(fill.coin.clone());
            }
            continue;
        };
        days.entry(fill.time_ms / DAY_MS)
            .or_default()
            .push((fill, facts));
    }
    unknown.sort();
    let mut report = Report {
        fills: 0,
        from_ms: u64::MAX,
        to_ms: 0,
        days: days.len(),
        notional_usd: 0.0,
        reported_usd: 0.0,
        builder_usd: 0.0,
        expected_usd: 0.0,
        diff_usd: 0.0,
        abs_diff_usd: 0.0,
        max_fill_diff_usd: 0.0,
        fills_off: 0,
        fills_off_a_unit: 0,
        fills_no_fee: 0,
        fitted_days: 0,
        fitted_fills: 0,
        fills_in_kind: 0,
        skipped,
        unknown_markets: unknown,
        truncated: false,
        by_day: Vec::new(),
        worst: Vec::new(),
    };
    // Today's rates first; a day they do not explain takes the tier that explains it best.
    let mut picks: Vec<(Candidate, Decimal, bool)> = days
        .values()
        .map(|fills| {
            let mut best = (&tiers[0], miss(fills, &tiers[0]));
            if best.1 > Decimal::ZERO {
                for tier in &tiers[1..] {
                    let off = miss(fills, tier);
                    if off < best.1 {
                        best = (tier, off);
                        if off.is_zero() {
                            break;
                        }
                    }
                }
            }
            (best.0.clone(), best.1, false)
        })
        .collect();
    // A day no tier explains: the flat rates its own fills show, or the ones the fills of all
    // such days show together (a day of one fill cannot be read on its own), whichever explains
    // it better - and only if better than the best tier.
    let unexplained: Vec<usize> = days
        .values()
        .zip(&picks)
        .enumerate()
        .filter(|(_, (fills, pick))| f(pick.1) > FIT_ABOVE_PER_FILL * fills.len() as f64)
        .map(|(index, _)| index)
        .collect();
    if !unexplained.is_empty() {
        let all: Vec<&Vec<(Reported, MarketFacts)>> = days.values().collect();
        let together = fitted(
            unexplained.iter().flat_map(|index| all[*index].iter()),
            &tiers[0].rates,
            "the fills of the days no tier explains",
        );
        for index in unexplained {
            let fills = all[index];
            let own = fitted(fills.iter(), &picks[index].0.rates, "the day's fills");
            for fit in [own, together.clone()].into_iter().flatten() {
                let off = miss(fills, &fit);
                if off < picks[index].1 {
                    picks[index] = (fit, off, true);
                }
            }
        }
    }
    for ((day, fills), (tier, _, is_fitted)) in days.iter().zip(&picks) {
        if *is_fitted {
            report.fitted_days += 1;
            report.fitted_fills += fills.len();
        }
        let mut line = DayLine {
            date: date_of(*day),
            fills: fills.len(),
            notional_usd: 0.0,
            reported_usd: 0.0,
            expected_usd: 0.0,
            diff_usd: 0.0,
            abs_diff_usd: 0.0,
            tier: tier.label.clone(),
            fitted: *is_fitted,
        };
        for (fill, facts) in fills {
            let rate = rate_at(&tier.rates, facts, fill.crossed);
            let (diff, diff_usdc) = difference(fill, facts, rate);
            let unit = if fill.in_kind { fill.px } else { Decimal::ONE };
            let (notional, paid, builder) = (
                f(fill.px * fill.sz),
                f((fill.fee - fill.builder) * unit),
                f(fill.builder * unit),
            );
            let diff_usd = f(diff_usdc);
            line.notional_usd += notional;
            line.reported_usd += paid;
            line.expected_usd += paid - diff_usd;
            line.diff_usd += diff_usd;
            line.abs_diff_usd += diff_usd.abs();
            report.builder_usd += builder;
            report.fills_in_kind += usize::from(fill.in_kind);
            report.fills_no_fee += usize::from(fill.no_fee);
            report.from_ms = report.from_ms.min(fill.time_ms);
            report.to_ms = report.to_ms.max(fill.time_ms);
            report.max_fill_diff_usd = report.max_fill_diff_usd.max(diff_usd.abs());
            if diff.abs() > Decimal::new(1, fee_decimals(fill, facts)) {
                report.fills_off += 1;
            } else if !diff.is_zero() {
                report.fills_off_a_unit += 1;
            }
            if !diff.is_zero() {
                report.worst.push(FillLine {
                    tid: fill.tid,
                    time_ms: fill.time_ms,
                    coin: fill.coin.clone(),
                    notional_usd: notional,
                    maker: !fill.crossed,
                    reported_usd: paid,
                    expected_usd: paid - diff_usd,
                    diff_usd,
                    rate_bps: rate * 10_000.0,
                    in_kind: fill.in_kind,
                });
            }
        }
        report.fills += line.fills;
        report.notional_usd += line.notional_usd;
        report.reported_usd += line.reported_usd;
        report.expected_usd += line.expected_usd;
        report.diff_usd += line.diff_usd;
        report.abs_diff_usd += line.abs_diff_usd;
        report.by_day.push(line);
    }
    if report.fills == 0 {
        report.from_ms = 0;
    }
    report
        .worst
        .sort_by(|a, b| b.diff_usd.abs().total_cmp(&a.diff_usd.abs()));
    report.worst.truncate(20);
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PERP: MarketFacts = MarketFacts {
        spot: false,
        is_hip3: false,
        deployer_fee_scale: 0.0,
        growth_mode: false,
        token_fee_decimals: 8,
    };
    /// a HIP-3 market whose deployer takes as much again, in growth mode and out of it
    const GROWTH: MarketFacts = MarketFacts {
        spot: false,
        is_hip3: true,
        deployer_fee_scale: 1.0,
        growth_mode: true,
        token_fee_decimals: 8,
    };
    const HIP3: MarketFacts = MarketFacts {
        growth_mode: false,
        ..GROWTH
    };
    const SPOT: MarketFacts = MarketFacts { spot: true, ..PERP };

    fn market(coin: &str) -> Option<MarketFacts> {
        match coin {
            "BTC" | "ETH" | "SOL" => Some(PERP),
            "xyz:META" => Some(GROWTH),
            "xyz:GOLD" => Some(HIP3),
            "@107" | "@162" => Some(SPOT),
            // a token of five decimals: a fee paid in it has five
            "PURR/USDC" => Some(MarketFacts {
                token_fee_decimals: 5,
                ..SPOT
            }),
            _ => None,
        }
    }

    /// `userFees` as the exchange answers it: the schedule, and the account's rates.
    fn user_fees(cross: &str, add: &str, referral: &str, staking: &str) -> Value {
        json!({
            "dailyUserVlm": [],
            "feeSchedule": {
                "cross": "0.00045", "add": "0.00015", "spotCross": "0.0007", "spotAdd": "0.0004",
                "tiers": {
                    "vip": [
                        { "ntlCutoff": "5000000.0", "cross": "0.0004", "add": "0.00012", "spotCross": "0.0006", "spotAdd": "0.0003" },
                        { "ntlCutoff": "25000000.0", "cross": "0.00035", "add": "0.00008", "spotCross": "0.0005", "spotAdd": "0.0002" },
                        { "ntlCutoff": "100000000.0", "cross": "0.0003", "add": "0.00004", "spotCross": "0.0004", "spotAdd": "0.0001" }
                    ],
                    "mm": [ { "makerFractionCutoff": "0.005", "add": "-0.00001" } ]
                },
                "referralDiscount": "0.04",
                "stakingDiscountTiers": [
                    { "bpsOfMaxSupply": "0.0", "discount": "0.0" },
                    { "bpsOfMaxSupply": "0.01", "discount": "0.15" }
                ]
            },
            "userCrossRate": cross,
            "userAddRate": add,
            "userSpotCrossRate": "0.0007",
            "userSpotAddRate": "0.0004",
            "activeReferralDiscount": referral,
            "activeStakingDiscount": { "bpsOfMaxSupply": "0.0", "discount": staking }
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn fill(
        tid: u64,
        time: u64,
        coin: &str,
        px: &str,
        sz: &str,
        crossed: bool,
        fee: &str,
        builder: Option<&str>,
    ) -> Value {
        let mut fill = json!({
            "coin": coin, "px": px, "sz": sz, "side": "B", "time": time, "crossed": crossed,
            "fee": fee, "tid": tid, "feeToken": "USDC", "oid": 1, "hash": "0x0",
        });
        if let Some(builder) = builder {
            fill["builderFee"] = json!(builder);
        }
        fill
    }

    const DAY: u64 = DAY_MS;
    /// 2026-12-11 00:00 UTC
    const T0: u64 = 20_798 * DAY;

    /// Fills the exchange really reported (public data, mainnet, December 2026), at the three
    /// kinds of rate: a taker on a growth-mode HIP-3 market at the base tier, a maker on one at a
    /// staked VIP tier, and a taker with a builder fee inside its fee. Each agrees to the last
    /// decimal: the fee is the notional at the rate, cut (not rounded) to six decimals.
    #[test]
    fn real_fills_agree_to_the_last_decimal() {
        // 440.75 x 1.952 x 0.9 bps = 0.07743096 -> 0.07743
        let base = user_fees("0.00045", "0.00015", "0.0", "0.0");
        let report = reconcile(
            &[fill(
                1, T0, "xyz:META", "440.75", "1.952", true, "0.07743", None,
            )],
            &base,
            &market,
        );
        assert_eq!((report.fills, report.fills_off), (1, 0));
        assert_eq!(report.abs_diff_usd, 0.0);
        assert_eq!(report.by_day[0].tier, "the account's rates now");
        assert_eq!(report.by_day[0].date, "2026-12-11");
        // 686.06 x 0.829 x 0.068 bps = 0.0038674... -> 0.003867 (VIP 3 maker 0.4 bps, staking -15%)
        let staked = user_fees("0.000255", "0.000034", "0.0", "0.15");
        let report = reconcile(
            &[fill(
                2, T0, "xyz:META", "686.06", "0.829", false, "0.003867", None,
            )],
            &staked,
            &market,
        );
        assert_eq!((report.fills_off, report.abs_diff_usd), (0, 0.0));
        // a builder's 5 bps inside the fee: 127.88 x 899.388 x 5 bps = 57.506868..., and the
        // exchange's own part at 3.84 bps (VIP 1 with the referral discount)
        let referred = user_fees("0.0004", "0.00012", "0.04", "0.0");
        let notional = Decimal::from_str("127.88").unwrap() * Decimal::from_str("899.388").unwrap();
        let own = fee_at_rate(
            Decimal::from_str("127.88").unwrap(),
            Decimal::from_str("899.388").unwrap(),
            rate_decimal(0.000384),
        );
        let builder = Decimal::from_str("57.506868").unwrap();
        assert_eq!(
            builder,
            (notional * rate_decimal(0.0005)).round_dp_with_strategy(6, RoundingStrategy::ToZero)
        );
        let report = reconcile(
            &[fill(
                3,
                T0,
                "SOL",
                "127.88",
                "899.388",
                true,
                &(own + builder).to_string(),
                Some("57.506868"),
            )],
            &referred,
            &market,
        );
        assert_eq!((report.fills_off, report.abs_diff_usd), (0, 0.0));
        assert!((report.builder_usd - 57.506868).abs() < 1e-9);
        assert!((report.reported_usd - f(own)).abs() < 1e-9);
    }

    /// A fee rounded up where the exchange cuts, a fee at another rate, a fee that double counts
    /// the builder: each shows, by its size, in the day and in the list.
    #[test]
    fn a_fee_that_does_not_follow_the_formula_shows() {
        let base = user_fees("0.00045", "0.00015", "0.0", "0.0");
        let fills = [
            // right: 100 x 1 x 4.5 bps = 0.045
            fill(1, T0, "BTC", "100", "1", true, "0.045", None),
            // 0.07743096 rounded up
            fill(
                2,
                T0 + 1,
                "xyz:META",
                "440.75",
                "1.952",
                true,
                "0.077431",
                None,
            ),
            // a maker charged the taker rate: 0.045 where 0.015 is due
            fill(3, T0 + 2, "BTC", "100", "1", false, "0.045", None),
        ];
        let report = reconcile(&fills, &base, &market);
        assert_eq!(report.fills, 3);
        assert_eq!(report.fills_off, 1, "a millionth is not a discrepancy");
        assert!((report.diff_usd - 0.030001).abs() < 1e-9, "{report:?}");
        assert!((report.max_fill_diff_usd - 0.03).abs() < 1e-9);
        assert_eq!(
            report.worst.iter().map(|w| w.tid).collect::<Vec<_>>(),
            [3, 2],
            "largest first"
        );
        assert!(report.worst[0].maker && (report.worst[0].rate_bps - 1.5).abs() < 1e-9);
        // a fill listed twice (two pages that overlap) counts once
        let twice = [fills[0].clone(), fills[0].clone()];
        assert_eq!(reconcile(&twice, &base, &market).fills, 1);
    }

    /// The account moved up a tier since: yesterday's fills were charged yesterday's rates, and
    /// the day is priced at the tier of the schedule that explains them.
    #[test]
    fn a_day_at_another_tier_is_priced_at_that_tier() {
        // today: VIP 2 with staking 15 % (3.5 bps x 0.85 = 2.975 ; 0.8 x 0.85 = 0.68)
        let now = user_fees("0.0002975", "0.000068", "0.0", "0.15");
        let fills = [
            // two days ago, at the base tier without staking: 4.5 and 1.5 bps
            fill(1, T0 - 2 * DAY, "BTC", "50000", "0.2", true, "4.5", None),
            fill(
                2,
                T0 - 2 * DAY + 5,
                "BTC",
                "50000",
                "0.2",
                false,
                "1.5",
                None,
            ),
            // yesterday at VIP 1 with staking: 4.0 x 0.85 = 3.4 and 1.2 x 0.85 = 1.02 bps,
            // GOLD (HIP-3, the deployer's share doubles it): 6.8 bps
            fill(3, T0 - DAY, "BTC", "50000", "0.2", true, "3.4", None),
            fill(4, T0 - DAY + 5, "BTC", "50000", "0.2", false, "1.02", None),
            fill(5, T0 - DAY + 9, "xyz:GOLD", "4000", "1", true, "2.72", None),
            // today
            fill(6, T0, "BTC", "50000", "0.2", true, "2.975", None),
            fill(7, T0 + 5, "xyz:META", "500", "2", true, "0.0595", None),
        ];
        let report = reconcile(&fills, &now, &market);
        assert_eq!((report.fills, report.days, report.fills_off), (7, 3, 0));
        assert_eq!(report.abs_diff_usd, 0.0, "{report:?}");
        let tiers: Vec<&str> = report.by_day.iter().map(|d| d.tier.as_str()).collect();
        assert_eq!(
            tiers,
            ["VIP 0", "VIP 1, staking -15%", "the account's rates now"]
        );
        assert_eq!(report.by_day[0].date, "2026-12-09");
        assert!(
            (report.reported_usd - (4.5 + 1.5 + 3.4 + 1.02 + 2.72 + 2.975 + 0.0595)).abs() < 1e-9
        );
        // a maker rebate tier: the exchange pays 0.1 bps, and the fee is negative
        let rebate = [fill(8, T0, "BTC", "50000", "0.2", false, "-0.1", None)];
        let report = reconcile(&rebate, &now, &market);
        assert_eq!(report.abs_diff_usd, 0.0, "{report:?}");
        assert!(report.by_day[0].tier.contains("maker rebate 0.1 bps"));
    }

    /// A spot buy pays its fee in the token bought; a market the report was not told of and a
    /// line that is no fill are counted and named, never priced as zero.
    #[test]
    fn fees_in_kind_and_unknown_markets() {
        let base = user_fees("0.00045", "0.00015", "0.0", "0.0");
        // bought 10 HYPE at 40: 7 bps of 10 tokens = 0.007 HYPE
        let mut buy = fill(1, T0, "@107", "40", "10", true, "0.007", None);
        buy["feeToken"] = json!("HYPE");
        // the same a hundredth of a token dearer
        let mut dear = fill(2, T0 + 1, "@107", "40", "10", true, "0.017", None);
        dear["feeToken"] = json!("HYPE");
        let unknown = fill(3, T0 + 2, "abc:XYZ", "1", "1", true, "0.1", None);
        let report = reconcile(
            &[buy, dear, unknown, json!({ "not": "a fill" })],
            &base,
            &market,
        );
        assert_eq!(
            (report.fills, report.fills_in_kind, report.skipped),
            (2, 2, 2)
        );
        assert_eq!(report.unknown_markets, ["abc:XYZ"]);
        // 0.01 HYPE at 40 = 0.40 dollars
        assert!((report.diff_usd - 0.4).abs() < 1e-9, "{report:?}");
        assert!(report.worst[0].in_kind && report.worst[0].tid == 2);
        assert!(!report.truncated);
        // nothing at all
        let empty = reconcile(&[], &base, &market);
        assert_eq!((empty.fills, empty.from_ms, empty.to_ms), (0, 0, 0));
    }

    /// A fee paid in the token bought has that token's decimals (five for PURR), and a fee one
    /// smallest unit under an exact boundary is counted apart, in its own unit.
    #[test]
    fn a_fee_in_kind_is_cut_to_the_tokens_decimals() {
        let base = user_fees("0.00045", "0.00015", "0.0", "0.0");
        let in_purr = |tid: u64, sz: &str, fee: &str| {
            let mut buy = fill(tid, T0 + tid, "PURR/USDC", "0.18028", sz, false, fee, None);
            buy["feeToken"] = json!("PURR");
            buy
        };
        let report = reconcile(
            &[
                // 1234.5678 x 4 bps = 0.49382712, cut to five decimals
                in_purr(1, "1234.5678", "0.49382"),
                // 15131 x 4 bps = 6.0524 exactly, reported one unit of the fifth decimal lower
                in_purr(2, "15131.0", "6.05239"),
                // two units lower is a discrepancy
                in_purr(3, "15131.0", "6.05238"),
            ],
            &base,
            &market,
        );
        assert_eq!((report.fills, report.fills_in_kind), (3, 3));
        assert_eq!((report.fills_off, report.fills_off_a_unit), (1, 1));
        // 0.00003 PURR at 0.18028
        assert!(
            (report.abs_diff_usd - 0.00003 * 0.18028).abs() < 1e-8,
            "{report:?}"
        );
    }

    /// Before 5 May 2025 the schedule was another one (3.5 / 1.0 bps at its base tier), and the
    /// exchange publishes only today's: such a day is priced at the rates its own fills show, and
    /// marked; a day of one fill, which cannot be read on its own, at the rates all such days
    /// show together. A fill the protocol settles itself pays nothing and nothing is due on it.
    /// A fill one millionth under an exact boundary is counted apart.
    #[test]
    fn an_older_schedule_is_fitted_and_protocol_fills_pay_nothing() {
        let base = user_fees("0.00045", "0.00015", "0.0", "0.0");
        let old = 20_200 * DAY; // 2025-04-22
        let mut fills = vec![
            // the old base tier: 3.5 bps taker, 1.0 bps maker
            fill(1, old, "BTC", "90000", "1", true, "31.5", None),
            fill(2, old + 1, "BTC", "90000", "0.5", true, "15.75", None),
            fill(3, old + 2, "ETH", "1600", "10", false, "1.6", None),
            fill(4, old + 3, "ETH", "1600.5", "3", false, "0.48015", None),
            // too small to read a rate off, priced at the fitted rate like the others
            fill(5, old + 4, "ETH", "1600", "0.01", false, "0.0016", None),
        ];
        // the next day, one fill at the old maker rate
        fills.push(fill(8, old + DAY, "ETH", "1700", "5", false, "0.85", None));
        // today: the position taken over by the backstop liquidator and two conversions of spot
        // dust (no trade id, the same millisecond), all without a fee; and a fill a millionth
        // under an exact boundary (714 x 0.5 x 4.5 bps = 0.16065 exactly)
        let mut backstop = fill(6, T0, "SOL", "130", "100", false, "0.0", None);
        backstop["dir"] = json!("Liquidated Cross Long");
        backstop["liquidation"] = json!({ "markPx": "129.1", "method": "backstop" });
        fills.push(backstop);
        for (coin, sz) in [("@107", "0.0508"), ("@162", "0.8538")] {
            let mut dust = fill(0, T0 + 5, coin, "0.46", sz, true, "0.0", None);
            dust["dir"] = json!("Spot Dust Conversion");
            fills.push(dust);
        }
        fills.push(fill(7, T0 + 1, "BTC", "714", "0.5", true, "0.160649", None));
        let report = reconcile(&fills, &base, &market);
        assert_eq!((report.fills, report.days), (10, 3));
        assert_eq!(
            (report.fitted_days, report.fitted_fills, report.fills_no_fee),
            (2, 6, 3)
        );
        assert_eq!((report.fills_off, report.fills_off_a_unit), (0, 1));
        assert!((report.abs_diff_usd - 0.000001).abs() < 1e-12, "{report:?}");
        let day = &report.by_day[0];
        assert!(day.fitted && day.date == "2025-04-22");
        assert_eq!(
            day.tier,
            "fitted to the day's fills: taker 3.500 bps, maker 1.000 bps (not a tier of today's schedule)"
        );
        assert_eq!(
            (report.by_day[1].fitted, report.by_day[1].tier.as_str()),
            (
                true,
                "fitted to the fills of the days no tier explains: taker 3.500 bps, maker 1.000 bps (not a tier of today's schedule)"
            )
        );
        assert!(!report.by_day[2].fitted);
        // a liquidation the book took (not the backstop) pays its fee like any fill
        let mut market_liq = fill(9, T0, "SOL", "130", "100", true, "0.0", None);
        market_liq["liquidation"] = json!({ "markPx": "129.1", "method": "market" });
        let report = reconcile(&[market_liq], &base, &market);
        assert_eq!((report.fills_no_fee, report.fills_off), (0, 1));
        // a day that follows no rate at all is not rescued by a fit: its fills still disagree
        let noise = [
            fill(1, old, "BTC", "90000", "1", true, "31.5", None),
            fill(2, old + 1, "BTC", "90000", "1", true, "40.0", None),
            fill(3, old + 2, "BTC", "90000", "1", true, "20.0", None),
        ];
        let report = reconcile(&noise, &base, &market);
        assert_eq!(report.fills_off, 2, "{report:?}");
        assert!(report.abs_diff_usd > 19.0);
    }

    #[test]
    fn the_schedule_is_read_into_tiers() {
        let all = candidates(&user_fees("0.0004", "0.00012", "0.04", "0.0"));
        // the account's own, then 4 VIP levels x 2 staking x 2 maker x 2 referral
        assert_eq!(all.len(), 1 + 4 * 2 * 2 * 2);
        assert_eq!(all[0].rates.taker, 0.0004);
        assert_eq!(all[0].rates.referral_discount, 0.04);
        let labels: Vec<&str> = all.iter().map(|c| c.label.as_str()).collect();
        assert!(labels.contains(&"VIP 0"));
        assert!(labels.contains(&"VIP 3, staking -15%, maker rebate 0.1 bps, referral -4%"));
        // an answer without a schedule: the account's own rates alone
        assert_eq!(candidates(&json!({ "userCrossRate": "0.0004" })).len(), 1);
        assert_eq!(date_of(0), "1970-01-01");
        assert_eq!(date_of(20_798), "2026-12-11");
    }
}
