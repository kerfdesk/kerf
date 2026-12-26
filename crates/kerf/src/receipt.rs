// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The receipt of an order: what it was expected to cost and to take when it started (the
//! journal's estimate, `core_estimate`) next to what its fills cost and took, line by line, and
//! the difference. Pure: the journal's records in, the receipt out.
//!
//! - The price of every fill is measured against the mid the estimate was made at, so the two
//!   columns answer the same question.
//! - An order that filled in part is compared with its estimate scaled to the part filled; the
//!   time is given only for an order that filled whole.
//! - A fill whose fee the journal does not hold makes the actual fees a lower bound, and the
//!   receipt says so.

use crate::journal::{JournalEntry, JournalEstimate};
use hl_core::cost::{bps_of, price_cost};
use hl_engines::estimate::{Way, WayKind};
use serde::Serialize;

/// One column of the receipt.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Column {
    /// fees plus the price against the mid at the start
    pub usd: f64,
    pub bps: Option<f64>,
    pub fees_usd: f64,
    pub price_usd: f64,
    /// from the start to the last fill (an order filled whole), or the estimate's median time
    pub seconds: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Receipt {
    pub id: u64,
    pub t_ms: u64,
    pub owner: String,
    pub coin: String,
    pub name: String,
    pub side: &'static str,
    pub way: WayKind,
    pub urgency: Option<hl_engines::urgency::Urgency>,
    pub sz: f64,
    pub notional_usd: f64,
    pub mid: f64,
    pub filled_sz: f64,
    pub filled_usd: f64,
    /// 0..100
    pub filled_pct: f64,
    pub fills: u32,
    /// share of the filled volume that rested, 0..100
    pub maker_pct: Option<f64>,
    /// the estimate as it was made, for the whole size
    pub estimate: Way,
    /// the estimate for the part that filled
    pub expected: Column,
    pub actual: Option<Column>,
    /// actual less expected
    pub diff: Option<Column>,
    /// whether the actual cost is between the estimate's quartiles
    pub in_range: Option<bool>,
    /// what a taker order was estimated at, for the part that filled
    pub taker_usd: f64,
    /// that less the actual cost
    pub saved_vs_taker_usd: Option<f64>,
    /// fills whose fee is not known: the actual fees are a lower bound
    pub unpriced_fees: u32,
    /// the 30 s markout of the fills that have one (a gain is positive), and how many do
    pub markout_30s_usd: Option<f64>,
    pub markout_fills: u32,
    /// What the market did between the send and the fills, as a cost of this order: the mid of
    /// each fill's moment against the mid at the send (a plus: it moved against the order).
    /// No estimate can name it ahead; the estimate's range is its allowance. `None` when a fill
    /// carries no mid of its moment (a fill from before 1.3).
    pub wait_usd: Option<f64>,
    pub wait_bps: Option<f64>,
    /// The difference from the estimate with that move taken out: what the fees and the fills
    /// against the mid of their own moment came to, against what was expected of them.
    pub diff_less_wait_usd: Option<f64>,
    pub diff_less_wait_bps: Option<f64>,
    pub lines: Vec<String>,
}

fn money(usd: f64) -> String {
    let abs = usd.abs();
    let text = if abs >= 0.095 || abs < 0.0005 {
        format!("{abs:.2}")
    } else {
        format!("{abs:.3}")
    };
    if usd < 0.0 && !text.trim_matches(['0', '.']).is_empty() {
        format!("-${text}")
    } else {
        format!("${text}")
    }
}

fn seconds(s: f64) -> String {
    if s < 1.0 {
        "under 1 s".into()
    } else if s < 90.0 {
        format!("{s:.0} s")
    } else {
        format!("{:.1} min", s / 60.0)
    }
}

/// The receipt of the order `estimate` was made for, from the fills that carry its id.
pub fn receipt(estimate: &JournalEstimate, fills: &[&JournalEntry]) -> Receipt {
    let est = estimate.est;
    let (mut filled_sz, mut filled_usd, mut maker_usd) = (0.0, 0.0, 0.0);
    let (mut fees, mut price, mut unpriced) = (0.0, 0.0, 0u32);
    let (mut markout, mut markout_fills) = (0.0, 0u32);
    let (mut wait, mut wait_known) = (0.0, !fills.is_empty());
    let mut last_ms = 0u64;
    for entry in fills {
        let fill = &entry.fill;
        filled_sz += fill.sz;
        filled_usd += fill.notional_usd;
        if fill.maker {
            maker_usd += fill.notional_usd;
        }
        match fill.fee_usd {
            Some(fee) => fees += fee,
            None => unpriced += 1,
        }
        price += price_cost(fill.is_buy, fill.px, estimate.mid, fill.sz);
        match fill.fill_mid.filter(|mid| *mid > 0.0) {
            // this size at the mid of the fill's moment, against the mid at the send
            Some(mid) => wait += price_cost(fill.is_buy, mid, estimate.mid, fill.sz),
            None => wait_known = false,
        }
        if let Some(m30) = entry.m30 {
            markout += m30.usd;
            markout_fills += 1;
        }
        last_ms = last_ms.max(fill.t_ms);
    }
    let share = if estimate.sz > 0.0 {
        (filled_sz / estimate.sz).clamp(0.0, 1.0)
    } else {
        0.0
    };
    // a size that differs from the whole by less than a tenth of a percent is the lot's rounding
    let whole = share >= 0.999;
    let scale = if whole { 1.0 } else { share };
    let expected = Column {
        usd: est.usd * scale,
        bps: est.bps,
        fees_usd: est.fees_usd * scale,
        price_usd: est.price_usd * scale,
        seconds: est.median_s,
    };
    let actual = (!fills.is_empty()).then(|| Column {
        usd: fees + price,
        bps: bps_of(fees + price, filled_usd),
        fees_usd: fees,
        price_usd: price,
        seconds: whole.then(|| last_ms.saturating_sub(estimate.t_ms) as f64 / 1_000.0),
    });
    let diff = actual.map(|a| Column {
        usd: a.usd - expected.usd,
        bps: a.bps.zip(expected.bps).map(|(a, e)| a - e),
        fees_usd: a.fees_usd - expected.fees_usd,
        price_usd: a.price_usd - expected.price_usd,
        seconds: a.seconds.zip(expected.seconds).map(|(a, e)| a - e),
    });
    let in_range = actual.and_then(|a| {
        let (low, high) = (est.p25_usd? * scale, est.p75_usd? * scale);
        Some(a.usd >= low - 1e-9 && a.usd <= high + 1e-9)
    });
    let taker_usd = estimate.taker_usd * scale;
    let saved = actual.map(|a| taker_usd - a.usd);
    let wait_usd = wait_known.then_some(wait);
    let less_wait = diff.zip(wait_usd).map(|(d, w)| d.usd - w);
    let maker_pct = (filled_usd > 0.0).then(|| maker_usd / filled_usd * 100.0);

    let way = match estimate.way() {
        WayKind::Taker => "a market order".to_string(),
        WayKind::SmartMaker => match estimate.urgency {
            // takes at once: the market order of the ticket, sent with its stop
            Some(hl_engines::urgency::Urgency::Now) => "a market order".to_string(),
            Some(urgency) => format!("a Smart Maker, urgency {}", urgency.name()),
            None => "a Smart Maker".to_string(),
        },
        WayKind::Twap => "a Passive TWAP".to_string(),
    };
    let mut lines = vec![format!(
        "{} {} {} (${:.2}) as {way}, at a mid of {}",
        if estimate.is_buy { "Buy" } else { "Sell" },
        estimate.sz,
        estimate.name,
        estimate.notional_usd,
        estimate.mid
    )];
    match (actual, diff) {
        (Some(actual), Some(diff)) => {
            if !whole {
                lines.push(format!(
                    "{:.0}% of the size filled; the estimate is scaled to that part",
                    share * 100.0
                ));
            }
            lines.push(format!(
                "Cost {}, estimated {}: {} {}",
                money(actual.usd),
                money(expected.usd),
                money(diff.usd.abs()),
                if diff.usd > 0.0 { "more" } else { "less" }
            ));
            lines.push(format!(
                "Fees {} (estimated {}), price against the mid {} (estimated {})",
                money(actual.fees_usd),
                money(expected.fees_usd),
                money(actual.price_usd),
                money(expected.price_usd)
            ));
            if let (Some(wait), Some(rest)) = (wait_usd, less_wait) {
                lines.push(format!(
                    "The market moved {} {} between the send and the fills; apart from that the order cost {} {} than estimated",
                    money(wait.abs()),
                    if wait > 0.0 { "against the order" } else { "the order's way" },
                    money(rest.abs()),
                    if rest > 0.0 { "more" } else { "less" }
                ));
            }
            match (actual.seconds, expected.seconds) {
                (Some(took), Some(est)) => lines.push(format!(
                    "Done in {}, estimated about {}",
                    seconds(took),
                    seconds(est)
                )),
                (Some(took), None) => lines.push(format!("Done in {}", seconds(took))),
                _ => {}
            }
            if let Some(inside) = in_range {
                lines.push(
                    if inside {
                        "Inside the range half of such orders were expected to land in"
                    } else {
                        "Outside the range half of such orders were expected to land in"
                    }
                    .to_string(),
                );
            }
            if estimate.way() != WayKind::Taker {
                if let Some(saved) = saved {
                    lines.push(format!(
                        "A market order was estimated at {}: {} {}",
                        money(taker_usd),
                        money(saved.abs()),
                        if saved >= 0.0 { "saved" } else { "more paid" }
                    ));
                }
            }
            if unpriced > 0 {
                lines.push(format!(
                    "{unpriced} fill(s) without a known fee: the fees above are a lower bound"
                ));
            }
        }
        _ => lines.push("No fill of this order is in the journal".to_string()),
    }
    Receipt {
        id: estimate.id,
        t_ms: estimate.t_ms,
        owner: estimate.owner.clone(),
        coin: estimate.coin.clone(),
        name: estimate.name.clone(),
        side: if estimate.is_buy { "buy" } else { "sell" },
        way: estimate.way(),
        urgency: estimate.urgency,
        sz: estimate.sz,
        notional_usd: estimate.notional_usd,
        mid: estimate.mid,
        filled_sz,
        filled_usd,
        filled_pct: share * 100.0,
        fills: fills.len() as u32,
        maker_pct,
        estimate: est,
        expected,
        actual,
        diff,
        in_range,
        taker_usd,
        saved_vs_taker_usd: saved,
        unpriced_fees: unpriced,
        wait_usd,
        wait_bps: wait_usd.and_then(|w| bps_of(w, filled_usd)),
        diff_less_wait_usd: less_wait,
        diff_less_wait_bps: less_wait.and_then(|d| bps_of(d, filled_usd)),
        markout_30s_usd: (markout_fills > 0).then_some(markout),
        markout_fills,
        lines,
    }
}

/// The receipt of estimate `id` in a journal: its record and the fills that carry it.
pub fn receipt_of(data: &crate::journal::JournalData, id: u64) -> Option<Receipt> {
    let estimate = data.estimates.iter().rev().find(|e| e.id == id)?;
    let fills: Vec<&JournalEntry> = data
        .fills
        .iter()
        .filter(|entry| entry.fill.est == Some(id))
        .collect();
    Some(receipt(estimate, &fills))
}

/// One order in the list the accuracy is counted over: its receipt in one line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReceiptLine {
    pub id: u64,
    pub t_ms: u64,
    pub coin: String,
    pub name: String,
    pub side: &'static str,
    pub way: WayKind,
    pub urgency: Option<hl_engines::urgency::Urgency>,
    pub notional_usd: f64,
    pub filled_pct: f64,
    pub fills: u32,
    pub expected_usd: f64,
    pub actual_usd: Option<f64>,
    pub diff_usd: Option<f64>,
    pub diff_bps: Option<f64>,
    /// the market's move while the order waited, and the difference with it taken out
    pub wait_bps: Option<f64>,
    pub diff_less_wait_bps: Option<f64>,
    pub in_range: Option<bool>,
}

/// How close the estimates of a set of orders came to what the orders cost.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
pub struct Accuracy {
    /// orders that were sent with an estimate
    pub orders: u32,
    /// those with a fill: an estimate can be held against them
    pub compared: u32,
    /// the middle distance between the cost and the estimate, in bps of the filled volume
    pub median_abs_diff_bps: Option<f64>,
    /// the middle difference with its sign: a plus says the orders cost more than estimated
    pub median_diff_bps: Option<f64>,
    /// the middle size of the market's move between the send and the fills, in bps: the part of
    /// the distance no estimate can name ahead
    pub median_abs_wait_bps: Option<f64>,
    /// the middle distance with that move taken out: fees and the fills against the mid of
    /// their own moment, against what was expected of them
    pub median_abs_diff_less_wait_bps: Option<f64>,
    /// share of the compared orders whose cost landed between the estimate's quartiles, 0..100;
    /// a fair range holds half of them
    pub in_range_pct: Option<f64>,
}

/// [`Accuracy`] of the orders sent one way, or of one market.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AccuracyOf<K: Serialize> {
    pub key: K,
    pub name: String,
    #[serde(flatten)]
    pub accuracy: Accuracy,
}

/// The estimates of a range against their orders.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Receipts {
    pub total: Accuracy,
    pub by_way: Vec<AccuracyOf<WayKind>>,
    /// the markets with the most orders first
    pub by_market: Vec<AccuracyOf<String>>,
    /// the newest orders first, at most the number asked for
    pub rows: Vec<ReceiptLine>,
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    Some(if values.len() % 2 == 1 {
        values[mid]
    } else {
        (values[mid - 1] + values[mid]) / 2.0
    })
}

fn accuracy<'a>(lines: impl Iterator<Item = &'a ReceiptLine>) -> Accuracy {
    let (mut orders, mut ranged, mut inside) = (0u32, 0u32, 0u32);
    let (mut diffs, mut waits, mut rests) = (Vec::new(), Vec::new(), Vec::new());
    for line in lines {
        orders += 1;
        if let Some(diff) = line.diff_bps {
            diffs.push(diff);
        }
        if let Some(wait) = line.wait_bps {
            waits.push(wait.abs());
        }
        if let Some(rest) = line.diff_less_wait_bps {
            rests.push(rest.abs());
        }
        if let Some(yes) = line.in_range {
            ranged += 1;
            inside += u32::from(yes);
        }
    }
    Accuracy {
        orders,
        compared: diffs.len() as u32,
        median_abs_diff_bps: median(diffs.iter().map(|d| d.abs()).collect()),
        median_diff_bps: median(diffs),
        median_abs_wait_bps: median(waits),
        median_abs_diff_less_wait_bps: median(rests),
        in_range_pct: (ranged > 0).then(|| f64::from(inside) / f64::from(ranged) * 100.0),
    }
}

/// Every estimate of a journal made at or after `from_ms`, against the fills that carry it.
pub fn receipts(data: &crate::journal::JournalData, from_ms: u64, limit: usize) -> Receipts {
    let mut fills: std::collections::HashMap<u64, Vec<&JournalEntry>> = Default::default();
    for entry in &data.fills {
        if let Some(id) = entry.fill.est {
            fills.entry(id).or_default().push(entry);
        }
    }
    let mut lines: Vec<ReceiptLine> = data
        .estimates
        .iter()
        .filter(|estimate| estimate.t_ms >= from_ms)
        .map(|estimate| {
            let none = Vec::new();
            let r = receipt(estimate, fills.get(&estimate.id).unwrap_or(&none));
            ReceiptLine {
                id: r.id,
                t_ms: r.t_ms,
                coin: r.coin,
                name: r.name,
                side: r.side,
                way: r.way,
                urgency: r.urgency,
                notional_usd: r.notional_usd,
                filled_pct: r.filled_pct,
                fills: r.fills,
                expected_usd: r.expected.usd,
                actual_usd: r.actual.map(|a| a.usd),
                diff_usd: r.diff.map(|d| d.usd),
                diff_bps: r.diff.and_then(|d| d.bps),
                wait_bps: r.wait_bps,
                diff_less_wait_bps: r.diff_less_wait_bps,
                in_range: r.in_range,
            }
        })
        .collect();
    lines.sort_by_key(|line| std::cmp::Reverse((line.t_ms, line.id)));
    let by_way = [
        (WayKind::Taker, "Taker"),
        (WayKind::SmartMaker, "Smart Maker"),
        (WayKind::Twap, "Passive TWAP"),
    ]
    .into_iter()
    .filter(|(way, _)| lines.iter().any(|line| line.way == *way))
    .map(|(way, name)| AccuracyOf {
        key: way,
        name: name.to_string(),
        accuracy: accuracy(lines.iter().filter(|line| line.way == way)),
    })
    .collect();
    let mut markets: Vec<(String, String)> = Vec::new();
    for line in &lines {
        if !markets.iter().any(|(coin, _)| *coin == line.coin) {
            markets.push((line.coin.clone(), line.name.clone()));
        }
    }
    let mut by_market: Vec<AccuracyOf<String>> = markets
        .into_iter()
        .map(|(coin, name)| AccuracyOf {
            accuracy: accuracy(lines.iter().filter(|line| line.coin == coin)),
            key: coin,
            name,
        })
        .collect();
    by_market.sort_by_key(|row| std::cmp::Reverse(row.accuracy.orders));
    let total = accuracy(lines.iter());
    lines.truncate(limit);
    Receipts {
        total,
        by_way,
        by_market,
        rows: lines,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalData, JournalFill, Markout};
    use hl_engines::urgency::Urgency;

    fn estimate(way: WayKind) -> JournalEstimate {
        JournalEstimate {
            t_ms: 1_000_000,
            id: 77,
            owner: "engine#3".into(),
            coin: "BTC".into(),
            name: "BTC".into(),
            is_buy: true,
            sz: 0.01,
            notional_usd: 1_000.0,
            mid: 100_000.0,
            urgency: (way == WayKind::SmartMaker).then_some(Urgency::Normal),
            est: Way {
                way,
                usd: 0.195,
                bps: Some(1.95),
                fees_usd: 0.2,
                price_usd: -0.005,
                p25_usd: Some(0.17),
                p75_usd: Some(0.38),
                median_s: Some(5.0),
                chance: Some(0.9),
                within_s: Some(60.0),
            },
            taker_usd: 0.455,
        }
    }

    /// The market order of the ticket goes with its stop as a task of urgency Now: its receipt says what was pressed.
    #[test]
    fn a_task_that_takes_at_once_is_a_market_order() {
        let mut now = estimate(WayKind::SmartMaker);
        now.urgency = Some(Urgency::Now);
        let line = receipt(&now, &[]).lines[0].clone();
        assert!(
            line.starts_with("Buy 0.01 BTC ($1000.00) as a market order, at a mid of"),
            "{line}"
        );
    }

    fn fill(tid: u64, t_ms: u64, px: f64, sz: f64, maker: bool, fee: Option<f64>) -> JournalEntry {
        JournalEntry {
            fill: JournalFill {
                t_ms,
                tid,
                coin: "BTC".into(),
                name: "BTC".into(),
                owner: "engine#3".into(),
                is_buy: true,
                px,
                sz,
                notional_usd: px * sz,
                maker,
                fee_usd: fee,
                builder_fee_usd: None,
                realized_pnl_usd: None,
                decision_px: Some(100_000.0),
                trigger_px: None,
                open_px: None,
                spread_bps: Some(0.05),
                est: Some(77),
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            },
            m1: None,
            m5: None,
            m30: None,
        }
    }

    #[test]
    fn a_whole_fill_is_put_next_to_its_estimate() {
        let est = estimate(WayKind::SmartMaker);
        // two maker fills, the second after following the market up 30 dollars: 9 s in all
        let a = fill(1, 1_004_000, 99_999.5, 0.006, true, Some(0.12));
        let mut b = fill(2, 1_009_000, 100_029.5, 0.004, true, Some(0.08));
        b.m30 = Some(Markout {
            bps: 1.0,
            usd: 0.04,
        });
        let r = receipt(&est, &[&a, &b]);
        assert_eq!(
            (r.fills, r.filled_pct, r.maker_pct),
            (2, 100.0, Some(100.0))
        );
        let actual = r.actual.unwrap();
        // price: -0.5 * 0.006 + 29.5 * 0.004 = 0.115; fees 0.20
        assert!((actual.price_usd - 0.115).abs() < 1e-9, "{actual:?}");
        assert!((actual.fees_usd - 0.2).abs() < 1e-9);
        assert!((actual.usd - 0.315).abs() < 1e-9);
        assert_eq!(actual.seconds, Some(9.0));
        let diff = r.diff.unwrap();
        assert!((diff.usd - 0.12).abs() < 1e-9 && (diff.price_usd - 0.12).abs() < 1e-9);
        assert_eq!(diff.seconds, Some(4.0));
        assert!((diff.bps.unwrap() - (actual.bps.unwrap() - 1.95)).abs() < 1e-9);
        assert_eq!(r.in_range, Some(true));
        assert!((r.saved_vs_taker_usd.unwrap() - 0.14).abs() < 1e-9);
        assert_eq!((r.markout_30s_usd, r.markout_fills), (Some(0.04), 1));
        assert!(r.lines[0].starts_with("Buy 0.01 BTC ($1000.00) as a Smart Maker, urgency normal"));
        assert!(r
            .lines
            .iter()
            .any(|l| l == "Cost $0.32, estimated $0.20: $0.12 more"));
        assert!(r
            .lines
            .iter()
            .any(|l| l == "Done in 9 s, estimated about 5 s"));
        assert!(r
            .lines
            .iter()
            .any(|l| l == "A market order was estimated at $0.46: $0.14 saved"));
    }

    #[test]
    fn a_part_fill_is_compared_with_its_part_of_the_estimate() {
        let est = estimate(WayKind::SmartMaker);
        let a = fill(1, 1_004_000, 99_999.5, 0.004, true, None);
        let r = receipt(&est, &[&a]);
        assert!((r.filled_pct - 40.0).abs() < 1e-9);
        assert!((r.expected.usd - 0.078).abs() < 1e-9, "{:?}", r.expected);
        assert!((r.taker_usd - 0.182).abs() < 1e-9);
        let actual = r.actual.unwrap();
        assert_eq!(actual.seconds, None, "not done: no time");
        assert_eq!(r.unpriced_fees, 1);
        assert!((actual.usd - (-0.002)).abs() < 1e-9, "{actual:?}");
        // below the lower quartile of 0.17 * 0.4
        assert_eq!(r.in_range, Some(false));
        assert!(r
            .lines
            .iter()
            .any(|l| l.starts_with("40% of the size filled")));
        assert!(r.lines.iter().any(|l| l.contains("a lower bound")));
    }

    #[test]
    fn an_order_without_fills_has_only_its_estimate() {
        let est = estimate(WayKind::Taker);
        let r = receipt(&est, &[]);
        assert_eq!((r.actual, r.diff, r.in_range), (None, None, None));
        assert_eq!(r.saved_vs_taker_usd, None);
        assert_eq!(r.urgency, None);
        assert!(r
            .lines
            .iter()
            .any(|l| l == "No fill of this order is in the journal"));
        // found in a journal by its id, with the fills that carry it and no others
        let mut other = fill(9, 1_002_000, 100_000.5, 0.01, false, Some(0.45));
        other.fill.est = Some(78);
        let mine = fill(8, 1_001_000, 100_000.5, 0.01, false, Some(0.45));
        let data = JournalData {
            fills: vec![other, mine],
            estimates: vec![est],
            ..JournalData::default()
        };
        let r = receipt_of(&data, 77).unwrap();
        assert_eq!(r.fills, 1);
        assert!(r.actual.unwrap().seconds == Some(1.0));
        // a market order's receipt does not compare it with itself
        assert!(!r.lines.iter().any(|l| l.starts_with("A market order was")));
        assert!(receipt_of(&data, 1).is_none());
    }

    #[test]
    fn the_markets_move_while_the_order_waited_is_told_apart_from_its_own_cost() {
        let est = estimate(WayKind::SmartMaker);
        // a maker buy that followed the market up 25 dollars and was filled half a dollar under
        // the mid of that moment: +$0.25 of move, -$0.005 of its own
        let mut f = fill(1, 1_020_000, 100_024.5, 0.01, true, Some(0.2));
        f.fill.fill_mid = Some(100_025.0);
        let r = receipt(&est, &[&f]);
        let near = |got: Option<f64>, want: f64| (got.unwrap() - want).abs() < 1e-9;
        assert!(near(r.wait_usd, 0.25), "{:?}", r.wait_usd);
        assert!(near(r.diff.map(|d| d.usd), 0.2 + 0.245 - 0.195));
        // fees 0.2 and -0.005 of price against an estimate of 0.2 and -0.005: nothing apart from the move
        assert!(
            near(r.diff_less_wait_usd, 0.0),
            "{:?}",
            r.diff_less_wait_usd
        );
        assert!(near(r.diff_less_wait_bps, 0.0));
        assert!(
            r.lines.iter().any(|l| l.starts_with(
                "The market moved $0.25 against the order between the send and the fills"
            )),
            "{:?}",
            r.lines
        );
        // a fill without the mid of its moment: the move is not known, and nothing is made up
        let old = fill(2, 1_020_000, 100_024.5, 0.01, true, Some(0.2));
        let r = receipt(&est, &[&old]);
        assert_eq!((r.wait_usd, r.diff_less_wait_usd), (None, None));
        assert_eq!(receipt(&est, &[]).wait_usd, None);
    }

    #[test]
    fn the_accuracy_of_a_range_is_the_middle_miss_of_its_orders() {
        // three Smart Makers that cost 0.5 bps more, 0.1 bps less and 2 bps more than estimated,
        // a taker without a fill, and an order from before the range
        let mut data = JournalData::default();
        let fee_for = |miss_bps: f64| 0.2 + miss_bps * 0.1;
        for (i, miss) in [0.5, -0.1, 2.0].into_iter().enumerate() {
            let id = 10 + i as u64;
            let mut e = estimate(WayKind::SmartMaker);
            e.id = id;
            e.t_ms = 2_000_000 + i as u64;
            // an estimate of fees alone, so the miss is the fee's
            e.est.usd = 0.2;
            e.est.bps = Some(2.0);
            e.est.price_usd = 0.0;
            data.estimates.push(e);
            let mut f = fill(id, 2_000_500, 100_000.0, 0.01, true, Some(fee_for(miss)));
            f.fill.est = Some(id);
            data.fills.push(f);
        }
        let mut idle = estimate(WayKind::Taker);
        idle.id = 20;
        idle.t_ms = 2_000_100;
        idle.coin = "ETH".into();
        idle.name = "ETH".into();
        data.estimates.push(idle);
        let mut old = estimate(WayKind::SmartMaker);
        old.id = 5;
        old.t_ms = 1_000;
        data.estimates.push(old);

        let all = receipts(&data, 1_500_000, 2);
        assert_eq!(all.total.orders, 4);
        assert_eq!(all.total.compared, 3);
        let near = |got: Option<f64>, want: f64| (got.unwrap() - want).abs() < 1e-6;
        assert!(near(all.total.median_abs_diff_bps, 0.5), "{:?}", all.total);
        assert!(near(all.total.median_diff_bps, 0.5));
        // 0.17..0.38 around 0.2: the misses of +0.5 bps ($0.05) and -0.1 bps are inside, +2 bps is not
        assert!(near(all.total.in_range_pct, 200.0 / 3.0));
        assert_eq!(all.by_way.len(), 2);
        assert_eq!(all.by_way[0].key, WayKind::Taker);
        assert_eq!(all.by_way[0].accuracy.compared, 0);
        assert_eq!(all.by_way[0].accuracy.median_abs_diff_bps, None);
        assert_eq!(all.by_way[1].accuracy.orders, 3);
        assert_eq!(
            all.by_market
                .iter()
                .map(|m| m.key.as_str())
                .collect::<Vec<_>>(),
            ["BTC", "ETH"]
        );
        // the newest first, cut to the number asked for; the totals count every order
        assert_eq!(all.rows.iter().map(|r| r.id).collect::<Vec<_>>(), [20, 12]);
        assert_eq!(receipts(&data, 0, 10).total.orders, 5);
        let json = serde_json::to_value(&all).unwrap();
        assert_eq!(json["by_way"][1]["key"], "smart_maker");
        assert_eq!(json["by_way"][1]["orders"], 3);
    }

    #[test]
    fn money_and_seconds_read_as_on_the_ticket() {
        assert_eq!(money(0.3149), "$0.31");
        assert_eq!(money(0.0449), "$0.045");
        assert_eq!(money(-0.02), "-$0.020");
        assert_eq!(money(-0.0001), "$0.00");
        assert_eq!(money(12.0), "$12.00");
        assert_eq!(seconds(0.4), "under 1 s");
        assert_eq!(seconds(25.4), "25 s");
        assert_eq!(seconds(150.0), "2.5 min");
    }
}
