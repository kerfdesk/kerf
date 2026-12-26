// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Leak Audit of REVIEW: where a day, a week or a month of the journal lost money to
//! execution, line by line - fees, the spread, slippage, the markout of maker fills, funding,
//! the overrun of stops, priority fees - for the whole range, by market and by hour of the day.
//!
//! Every `*_usd` is a COST: positive is money lost, negative a gain (a rebate, half a spread a
//! resting order was paid, a markout that went the fill's way). A line no fill of the group can
//! give is `null`, never a made-up zero; `*_fills` says how many fills a line was measured on.
//!
//! - **fees**: what the fills paid, KERF's part named beside it.
//! - **spread**: half the spread of the market when the order was sent - paid by a fill that
//!   took, earned by one that rested. Fills from 1.3.0 on carry it.
//! - **slippage**: the fill against the mid when its order (or its task's first order) was
//!   sent, less the spread line: the depth a taker walked and the move it met on the way; for
//!   a resting order the move it followed before it was filled.
//! - **markout**: where the mid was 30 s after a maker fill, against the fill: what resting
//!   lost to those who knew more.
//! - **funding**: paid less received.
//! - **stop overrun**: an exchange stop's fill against its trigger price.
//! - **priority**: the fees paid for priority in the block (none before 1.3.0).
//!
//! The total is the lines added up. The figures of one fill are the one calculation of
//! execution cost (`hl_core::cost`) over the journal's record of it.

use crate::journal::{JournalData, JournalEntry, JournalFunding};
use serde::Serialize;
use std::collections::BTreeMap;

const HOUR_MS: u64 = 3_600_000;

/// The names of the lines, in the order the page shows them.
pub const LINES: [&str; 7] = [
    "fees",
    "spread",
    "slippage",
    "markout",
    "funding",
    "stop_overrun",
    "priority",
];

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct LeakLine {
    pub fills: u64,
    pub volume_usd: f64,
    pub fees_usd: f64,
    /// KERF's part of `fees_usd`
    pub kerf_fee_usd: f64,
    /// fills whose fee is not known (missing from `fees_usd`)
    pub unpriced_fees: u64,
    pub spread_usd: Option<f64>,
    pub spread_fills: u64,
    pub slippage_usd: Option<f64>,
    pub slippage_fills: u64,
    pub markout_usd: Option<f64>,
    pub markout_fills: u64,
    pub funding_usd: f64,
    pub stop_overrun_usd: Option<f64>,
    pub stop_fills: u64,
    pub priority_usd: f64,
    /// the lines added up
    pub total_usd: f64,
    /// over the volume of the fills
    pub total_bps: Option<f64>,
}

impl LeakLine {
    fn fill(&mut self, entry: &JournalEntry) {
        let fill = &entry.fill;
        self.fills += 1;
        self.volume_usd += fill.notional_usd;
        match fill.fee_usd.filter(|fee| fee.is_finite()) {
            Some(fee) => self.fees_usd += fee,
            None => self.unpriced_fees += 1,
        }
        self.kerf_fee_usd += fill
            .builder_fee_usd
            .filter(|f| f.is_finite())
            .unwrap_or(0.0);
        let cost = fill.cost();
        if cost.slippage_notional_usd > 0.0 {
            // the spread's part of the price against the mid at the send, where it is known
            let spread = fill.spread_bps.filter(|bps| bps.is_finite()).map(|bps| {
                bps / 10_000.0 * fill.notional_usd * if fill.maker { -1.0 } else { 1.0 }
            });
            if let Some(spread) = spread {
                *self.spread_usd.get_or_insert(0.0) += spread;
                self.spread_fills += 1;
            }
            *self.slippage_usd.get_or_insert(0.0) += cost.slippage_usd - spread.unwrap_or(0.0);
            self.slippage_fills += 1;
        }
        if let (true, Some(m30)) = (fill.maker, entry.m30) {
            // a markout is a gain when positive
            *self.markout_usd.get_or_insert(0.0) -= m30.usd;
            self.markout_fills += 1;
        }
        if let Some(overrun) = fill.stop_overrun_usd() {
            *self.stop_overrun_usd.get_or_insert(0.0) += overrun;
            self.stop_fills += 1;
        }
        self.priority_usd += cost.priority_fee_usd;
    }

    fn funding(&mut self, payment: &JournalFunding) {
        // the journal writes the cash flow: positive received
        self.funding_usd -= payment.usdc;
    }

    fn finish(mut self) -> LeakLine {
        self.total_usd = self.fees_usd
            + self.spread_usd.unwrap_or(0.0)
            + self.slippage_usd.unwrap_or(0.0)
            + self.markout_usd.unwrap_or(0.0)
            + self.funding_usd
            + self.stop_overrun_usd.unwrap_or(0.0)
            + self.priority_usd;
        self.total_bps =
            (self.volume_usd > 0.0).then(|| self.total_usd / self.volume_usd * 10_000.0);
        self
    }

    /// What was paid: the total without the price's move after the fills, which is a hint about the moment and no payment.
    /// The Costs page counts so (ui/src/leaks.ts `paidLeaks`), and so does the file it saves.
    fn paid(&self) -> (f64, Option<f64>) {
        let usd = self.total_usd - self.markout_usd.unwrap_or(0.0);
        let bps = (self.volume_usd > 0.0).then(|| usd / self.volume_usd * 10_000.0);
        (usd, bps)
    }

    /// A line by its name in [`LINES`] (`None`: not measured in this group).
    pub fn line(&self, key: &str) -> Option<f64> {
        match key {
            "fees" => Some(self.fees_usd),
            "spread" => self.spread_usd,
            "slippage" => self.slippage_usd,
            "markout" => self.markout_usd,
            "funding" => Some(self.funding_usd),
            "stop_overrun" => self.stop_overrun_usd,
            "priority" => Some(self.priority_usd),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LeakRow {
    /// the market's wire name, or the hour of the UTC day (`"00"` to `"23"`)
    pub key: String,
    /// what a person reads
    pub name: String,
    #[serde(flatten)]
    pub line: LeakLine,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Leaks {
    pub range: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub total: LeakLine,
    /// the largest line that is a cost (`None`: nothing lost, or nothing measured)
    pub main: Option<&'static str>,
    /// the largest total first
    pub by_market: Vec<LeakRow>,
    /// the 24 hours of the UTC day, the fills by their time and the funding by its settlement
    pub by_hour: Vec<LeakRow>,
}

/// The audit of the journal's records from `from_ms` to `to_ms`.
pub fn leaks(data: &JournalData, range: &str, from_ms: u64, to_ms: u64) -> Leaks {
    let in_range = |t: u64| t >= from_ms && t <= to_ms;
    let mut total = LeakLine::default();
    let mut markets: BTreeMap<String, (String, LeakLine)> = BTreeMap::new();
    let mut hours: Vec<LeakLine> = vec![LeakLine::default(); 24];
    for entry in data.fills.iter().filter(|e| in_range(e.fill.t_ms)) {
        total.fill(entry);
        markets
            .entry(entry.fill.coin.clone())
            .or_insert_with(|| (entry.fill.name.clone(), LeakLine::default()))
            .1
            .fill(entry);
        hours[(entry.fill.t_ms / HOUR_MS % 24) as usize].fill(entry);
    }
    for payment in data.funding.iter().filter(|f| in_range(f.t_ms)) {
        total.funding(payment);
        markets
            .entry(payment.coin.clone())
            .or_insert_with(|| (payment.name.clone(), LeakLine::default()))
            .1
            .funding(payment);
        hours[(payment.t_ms / HOUR_MS % 24) as usize].funding(payment);
    }
    let total = total.finish();
    let main = LINES
        .iter()
        .filter_map(|key| total.line(key).map(|usd| (*key, usd)))
        .filter(|(_, usd)| *usd > 0.0)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(key, _)| key);
    let mut by_market: Vec<LeakRow> = markets
        .into_iter()
        .map(|(coin, (name, line))| LeakRow {
            name: if name.is_empty() { coin.clone() } else { name },
            key: coin,
            line: line.finish(),
        })
        .collect();
    by_market.sort_by(|a, b| {
        b.line
            .total_usd
            .total_cmp(&a.line.total_usd)
            .then_with(|| a.key.cmp(&b.key))
    });
    let by_hour = hours
        .into_iter()
        .enumerate()
        .map(|(hour, line)| LeakRow {
            key: format!("{hour:02}"),
            name: format!("{hour:02}:00 UTC"),
            line: line.finish(),
        })
        .collect();
    Leaks {
        range: range.to_string(),
        from_ms,
        to_ms,
        total,
        main,
        by_market,
        by_hour,
    }
}

pub const CSV_HEADER: &str = "scope,key,name,fills,volume_usd,fees_usd,kerf_fee_usd,spread_usd,slippage_usd,markout_30s_usd,funding_usd,stop_overrun_usd,priority_usd,total_usd,total_bps";

/// The audit as CSV: the total, then a row per market, then a row per hour that has anything.
/// An empty cell is a line that was not measured. `total_usd` is what was paid, as on the Costs page: `markout_30s_usd`
/// stands in its own column and in no sum.
pub fn leaks_csv(leaks: &Leaks) -> String {
    let quoted = |text: &str| {
        if text.contains([',', '"', '\n', '\r']) {
            format!("\"{}\"", text.replace('"', "\"\""))
        } else {
            text.to_string()
        }
    };
    let cell = |v: Option<f64>| v.map(|x| format!("{x:.6}")).unwrap_or_default();
    let row = |scope: &str, key: &str, name: &str, line: &LeakLine| {
        let (paid_usd, paid_bps) = line.paid();
        format!(
            "{scope},{},{},{},{:.2},{:.6},{:.6},{},{},{},{:.6},{},{:.6},{:.6},{}\r\n",
            quoted(key),
            quoted(name),
            line.fills,
            line.volume_usd,
            line.fees_usd,
            line.kerf_fee_usd,
            cell(line.spread_usd),
            cell(line.slippage_usd),
            cell(line.markout_usd),
            line.funding_usd,
            cell(line.stop_overrun_usd),
            line.priority_usd,
            paid_usd,
            paid_bps.map(|x| format!("{x:.4}")).unwrap_or_default(),
        )
    };
    let mut out = format!("{CSV_HEADER}\r\n");
    out.push_str(&row("total", &leaks.range, "", &leaks.total));
    for market in &leaks.by_market {
        out.push_str(&row("market", &market.key, &market.name, &market.line));
    }
    for hour in &leaks.by_hour {
        if hour.line.fills > 0 || hour.line.funding_usd != 0.0 {
            out.push_str(&row("hour_utc", &hour.key, &hour.name, &hour.line));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalFill, Markout};

    const DAY: u64 = 24 * HOUR_MS;

    #[allow(clippy::too_many_arguments)]
    fn fill(
        tid: u64,
        t_ms: u64,
        coin: &str,
        is_buy: bool,
        px: f64,
        sz: f64,
        maker: bool,
        fee: Option<f64>,
    ) -> JournalEntry {
        JournalEntry {
            fill: JournalFill {
                t_ms,
                tid,
                coin: coin.into(),
                name: coin.into(),
                owner: "manual".into(),
                is_buy,
                px,
                sz,
                notional_usd: px * sz,
                maker,
                fee_usd: fee,
                builder_fee_usd: None,
                realized_pnl_usd: None,
                decision_px: None,
                trigger_px: None,
                open_px: None,
                spread_bps: None,
                est: None,
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            },
            m1: None,
            m5: None,
            m30: None,
        }
    }

    fn near(a: Option<f64>, b: f64) -> bool {
        a.is_some_and(|a| (a - b).abs() < 1e-9)
    }

    fn journal() -> JournalData {
        let t0 = 100 * DAY;
        // a taker buy of 1 at 100.06 sent at a mid of 100.00 with half a spread of 2 bps:
        // 0.02 of spread, 0.04 beyond it
        let mut taker = fill(
            1,
            t0 + 3 * HOUR_MS,
            "BTC",
            true,
            100.06,
            1.0,
            false,
            Some(0.045),
        );
        taker.fill.decision_px = Some(100.0);
        taker.fill.spread_bps = Some(2.0);
        // a maker sell of 2 at 100.02 sent at 100.00 (half a spread of 2 bps, earned), with
        // KERF's fee; the mid was 100.07 thirty seconds later: 0.10 lost
        let mut maker = fill(
            2,
            t0 + 3 * HOUR_MS + 60_000,
            "BTC",
            false,
            100.02,
            2.0,
            true,
            Some(0.04),
        );
        maker.fill.builder_fee_usd = Some(0.01);
        maker.fill.decision_px = Some(100.0);
        maker.fill.spread_bps = Some(2.0);
        maker.m30 = Some(Markout {
            bps: -5.0,
            usd: -0.10,
        });
        // a stop on another market, filled 0.3 through its trigger, the fee unknown; and an
        // older fill that kept nothing but its price
        let mut stop = fill(3, t0 + 14 * HOUR_MS, "ETH", false, 49.7, 1.0, false, None);
        stop.fill.trigger_px = Some(50.0);
        let old = fill(
            4,
            t0 + 14 * HOUR_MS + 1,
            "ETH",
            true,
            50.0,
            1.0,
            false,
            Some(0.0225),
        );
        // outside the range
        let before = fill(5, t0 - 1, "BTC", true, 100.0, 9.0, false, Some(9.0));
        let funding = |t_ms: u64, coin: &str, usdc: f64| JournalFunding {
            t_ms,
            coin: coin.into(),
            name: coin.into(),
            usdc,
            szi: 1.0,
            rate: 0.0000125,
            shares: Vec::new(),
        };
        JournalData {
            fills: vec![before, taker, maker, stop, old],
            funding: vec![
                funding(t0 + 4 * HOUR_MS, "BTC", -0.03),
                funding(t0 + 5 * HOUR_MS, "BTC", 0.01),
                funding(t0 - HOUR_MS, "BTC", -5.0),
            ],
            ..JournalData::default()
        }
    }

    #[test]
    fn every_line_is_the_sum_of_what_the_fills_give() {
        let t0 = 100 * DAY;
        let audit = leaks(&journal(), "today", t0, t0 + DAY);
        let total = &audit.total;
        assert_eq!(total.fills, 4);
        assert!((total.volume_usd - (100.06 + 200.04 + 49.7 + 50.0)).abs() < 1e-9);
        assert!((total.fees_usd - 0.1075).abs() < 1e-9);
        assert_eq!((total.unpriced_fees, total.kerf_fee_usd), (1, 0.01));
        // the taker paid 2 bps of 100.06, the maker earned 2 bps of 200.04
        assert!(near(total.spread_usd, 0.020012 - 0.040008), "{total:?}");
        assert_eq!(total.spread_fills, 2);
        // the taker: 0.06 against the mid less its spread; the maker sold 0.02 above the mid
        // (a gain of 0.04 on 2) less the spread it earned
        assert!(
            near(total.slippage_usd, (0.06 - 0.020012) + (-0.04 + 0.040008)),
            "{total:?}"
        );
        assert_eq!(total.slippage_fills, 2);
        assert!(near(total.markout_usd, 0.10));
        assert_eq!(total.markout_fills, 1);
        assert!((total.funding_usd - 0.02).abs() < 1e-9);
        assert!(near(total.stop_overrun_usd, 0.3));
        assert_eq!((total.stop_fills, total.priority_usd), (1, 0.0));
        let lines: f64 = LINES.iter().filter_map(|key| total.line(key)).sum();
        assert!((total.total_usd - lines).abs() < 1e-9);
        assert!((total.total_usd - (0.1075 + 0.06 - 0.04 + 0.10 + 0.02 + 0.3)).abs() < 1e-9);
        assert!(near(
            total.total_bps,
            total.total_usd / total.volume_usd * 10_000.0
        ));
        assert_eq!(audit.main, Some("stop_overrun"));
    }

    #[test]
    fn the_markets_and_the_hours_add_up_to_the_total() {
        let t0 = 100 * DAY;
        let audit = leaks(&journal(), "today", t0, t0 + DAY);
        assert_eq!(audit.by_market.len(), 2);
        // the largest leak first: the stop's market
        assert_eq!(
            (
                audit.by_market[0].key.as_str(),
                audit.by_market[1].key.as_str()
            ),
            ("ETH", "BTC")
        );
        let eth = &audit.by_market[0].line;
        assert_eq!(
            (eth.fills, eth.spread_usd, eth.slippage_usd, eth.markout_usd),
            (2, None, None, None)
        );
        assert!(near(eth.stop_overrun_usd, 0.3));
        assert_eq!(audit.by_hour.len(), 24);
        assert_eq!(audit.by_hour[3].line.fills, 2);
        assert_eq!(audit.by_hour[14].line.fills, 2);
        // funding sits in the hours it was settled at
        assert!((audit.by_hour[4].line.funding_usd - 0.03).abs() < 1e-9);
        assert!((audit.by_hour[5].line.funding_usd + 0.01).abs() < 1e-9);
        assert_eq!(audit.by_hour[0].line, LeakLine::default().finish());
        for rows in [&audit.by_market, &audit.by_hour] {
            let (fills, usd): (u64, f64) = rows.iter().fold((0, 0.0), |(n, usd), row| {
                (n + row.line.fills, usd + row.line.total_usd)
            });
            assert_eq!(fills, audit.total.fills);
            assert!((usd - audit.total.total_usd).abs() < 1e-9);
        }
    }

    #[test]
    fn an_empty_range_and_the_csv() {
        let empty = leaks(&JournalData::default(), "7d", 5, 10);
        assert_eq!((empty.total.fills, empty.main), (0, None));
        assert_eq!(
            (empty.total.spread_usd, empty.total.total_bps),
            (None, None)
        );
        assert!(empty.by_market.is_empty());
        assert_eq!(
            leaks_csv(&empty).lines().count(),
            2,
            "the header and the total"
        );

        let t0 = 100 * DAY;
        let csv = leaks_csv(&leaks(&journal(), "today", t0, t0 + DAY));
        let rows: Vec<&str> = csv.lines().collect();
        assert_eq!(rows[0], CSV_HEADER);
        // the total, two markets, four hours with something in them
        assert_eq!(rows.len(), 1 + 1 + 2 + 4, "{csv}");
        assert!(rows[1].starts_with("total,today,,4,399.80,0.107500,0.010000,-0.019996,"));
        // a line that was not measured is an empty cell
        assert!(
            rows[2].starts_with("market,ETH,ETH,2,99.70,0.022500,0.000000,,,,0.000000,0.300000,")
        );
        assert!(rows
            .iter()
            .any(|row| row.starts_with("hour_utc,04,04:00 UTC,0,0.00,")));
        assert!(rows.iter().all(|row| row.split(',').count() == 15), "{csv}");
        // the sum is what was paid, as on the page: every column of money but the markout's, which is not empty here
        let names: Vec<&str> = CSV_HEADER.split(',').collect();
        let at = |row: &str, name: &str| -> f64 {
            let cell = names.iter().position(|n| *n == name).unwrap();
            row.split(',').nth(cell).unwrap().parse().unwrap_or(0.0)
        };
        assert!(at(rows[1], "markout_30s_usd") > 0.09, "{csv}");
        for row in &rows[1..] {
            let paid: f64 = [
                "fees_usd",
                "spread_usd",
                "slippage_usd",
                "funding_usd",
                "stop_overrun_usd",
                "priority_usd",
            ]
            .iter()
            .map(|name| at(row, name))
            .sum();
            assert!((at(row, "total_usd") - paid).abs() < 1e-5, "{row}");
            let volume = at(row, "volume_usd");
            if volume > 0.0 {
                let bps = paid / volume * 10_000.0;
                assert!((at(row, "total_bps") - bps).abs() < 1e-2, "{row}");
            }
        }
    }
}
