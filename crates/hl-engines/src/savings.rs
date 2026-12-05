//! "Saved vs. market taker" accounting for passive executions.
//!
//! When a passive execution starts, a benchmark is frozen: what it would have cost to execute the
//! whole size immediately by crossing the spread (the volume-weighted price of sweeping the
//! visible book at that instant, plus the taker fee). Fills are then compared with it:
//!
//! ```text
//! price_saved = (benchmark_px - fill_vwap) * filled        (buy; mirrored for a sell)
//! fee_saved   = taker_fee * benchmark_px * filled - fees_actually_paid
//! saved       = price_saved + fee_saved
//! ```
//!
//! `fees_actually_paid` includes the builder fee, so the headline number is already net of what
//! KERF charges. It can go negative: if the market runs away while we rest, a taker would have
//! done better.

use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::px::to_f64;
use rust_decimal::Decimal;
use serde::Serialize;

#[derive(Debug, Clone, PartialEq)]
pub struct SavingsTracker {
    is_buy: bool,
    /// VWAP an immediate taker execution of the full size would have achieved.
    benchmark_px: f64,
    /// false when the visible book was thinner than the order (benchmark is then optimistic).
    benchmark_complete: bool,
    arrival_mid: f64,
    taker_fee: f64,
    maker_fee: f64,
    /// KERF's fee on this market (the order's stamp)
    fee: FeeStamp,
    filled: f64,
    fill_notional: f64,
    fees_paid: f64,
    builder_fees_paid: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct SavingsSnapshot {
    /// Net USD saved versus the taker benchmark, after all fees including the builder fee.
    pub saved_usd: f64,
    /// Same, in basis points of the benchmark notional of the filled size.
    pub saved_bps: f64,
    /// Part of `saved_usd` that comes from a better price (spread capture / slippage avoided).
    pub price_saved_usd: f64,
    /// Part that comes from paying maker + builder fees instead of the taker fee.
    pub fee_saved_usd: f64,
    pub benchmark_px: f64,
    pub benchmark_complete: bool,
    pub arrival_mid: f64,
    pub fill_vwap: Option<f64>,
    pub filled_sz: f64,
    pub filled_usd: f64,
    /// What the taker would have paid in fees for the filled size.
    pub taker_fee_usd: f64,
    /// Fees actually paid (exchange + builder).
    pub fees_paid_usd: f64,
    pub builder_fee_usd: f64,
    pub taker_fee_bps: f64,
    pub maker_fee_bps: f64,
    pub builder_fee_bps: f64,
    pub headline: String,
}

impl SavingsTracker {
    /// Freezes the taker benchmark for `total_sz` from the current book; `None` if the relevant
    /// side is empty.
    pub fn new(
        is_buy: bool,
        total_sz: Decimal,
        book: &L2Book,
        taker_fee: f64,
        maker_fee: f64,
        fee: FeeStamp,
    ) -> Option<Self> {
        let sweep = book.sweep(is_buy, total_sz, None);
        let vwap = to_f64(sweep.vwap()?);
        // If the visible book cannot absorb the size, price the remainder at the last visible
        // level. A real sweep would be worse, so the benchmark (and the savings) stay conservative.
        let total = to_f64(total_sz);
        let filled = to_f64(sweep.filled);
        let benchmark_px = if sweep.complete || total <= 0.0 {
            vwap
        } else {
            (vwap * filled + to_f64(sweep.worst_px) * (total - filled)) / total
        };
        Some(SavingsTracker {
            is_buy,
            benchmark_px,
            benchmark_complete: sweep.complete,
            arrival_mid: book.mid().unwrap_or(benchmark_px),
            taker_fee,
            maker_fee,
            fee,
            filled: 0.0,
            fill_notional: 0.0,
            fees_paid: 0.0,
            builder_fees_paid: 0.0,
        })
    }

    /// Records a fill. `fee` is the total fee reported by the exchange (builder fee included);
    /// when it is unknown the maker and builder rates are used.
    pub fn on_fill(&mut self, px: f64, sz: f64, fee: Option<f64>, builder_fee: Option<f64>) {
        let notional = px * sz;
        self.filled += sz;
        self.fill_notional += notional;
        match fee {
            Some(fee) => {
                self.fees_paid += fee;
                self.builder_fees_paid += builder_fee.unwrap_or(0.0);
            }
            None => {
                let builder = notional * self.fee.rate();
                self.fees_paid += notional * self.maker_fee + builder;
                self.builder_fees_paid += builder;
            }
        }
    }

    pub fn benchmark_px(&self) -> f64 {
        self.benchmark_px
    }

    pub fn snapshot(&self) -> SavingsSnapshot {
        let benchmark_notional = self.benchmark_px * self.filled;
        let price_saved = if self.is_buy {
            benchmark_notional - self.fill_notional
        } else {
            self.fill_notional - benchmark_notional
        };
        let taker_fee_usd = benchmark_notional * self.taker_fee;
        let fee_saved = taker_fee_usd - self.fees_paid;
        let saved = price_saved + fee_saved;
        let saved_bps = if benchmark_notional > 0.0 {
            saved / benchmark_notional * 10_000.0
        } else {
            0.0
        };
        let builder_bps = self.fee.bps();
        let headline = if self.filled > 0.0 {
            let sign = if saved >= 0.0 { "+" } else { "-" };
            let fee_note = if builder_bps > 0.0 {
                format!("net of {} bps builder fee", trim_bps(builder_bps))
            } else {
                "no builder fee".to_string()
            };
            let verdict = if saved >= 0.0 { "Saved" } else { "Cost" };
            format!(
                "{verdict} vs Market Taker: {sign}${:.2} ({sign}{:.1} bps) - {fee_note}",
                saved.abs(),
                saved_bps.abs()
            )
        } else {
            "Waiting for the first fill".to_string()
        };
        SavingsSnapshot {
            saved_usd: saved,
            saved_bps,
            price_saved_usd: price_saved,
            fee_saved_usd: fee_saved,
            benchmark_px: self.benchmark_px,
            benchmark_complete: self.benchmark_complete,
            arrival_mid: self.arrival_mid,
            fill_vwap: if self.filled > 0.0 {
                Some(self.fill_notional / self.filled)
            } else {
                None
            },
            filled_sz: self.filled,
            filled_usd: self.fill_notional,
            taker_fee_usd,
            fees_paid_usd: self.fees_paid,
            builder_fee_usd: self.builder_fees_paid,
            taker_fee_bps: self.taker_fee * 10_000.0,
            maker_fee_bps: self.maker_fee * 10_000.0,
            builder_fee_bps: builder_bps,
            headline,
        }
    }
}

fn trim_bps(bps: f64) -> String {
    let text = format!("{bps:.2}");
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Running totals of the passive engines' savings (finished engines are folded in when they leave
/// the list, so the session total never shrinks).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SavingsTotals {
    pub saved_usd: f64,
    /// net of the builder fee, like [`SavingsSnapshot::fee_saved_usd`]
    pub fee_saved_usd: f64,
    pub price_saved_usd: f64,
    /// builder fee paid on the passive fills these savings cover
    pub builder_fee_usd: f64,
    /// taker benchmark notional of the filled size
    pub benchmark_usd: f64,
    pub filled_usd: f64,
}

impl SavingsTotals {
    pub fn add(&mut self, s: &SavingsSnapshot) {
        self.saved_usd += s.saved_usd;
        self.fee_saved_usd += s.fee_saved_usd;
        self.price_saved_usd += s.price_saved_usd;
        self.builder_fee_usd += s.builder_fee_usd;
        self.benchmark_usd += s.benchmark_px * s.filled_sz;
        self.filled_usd += s.filled_usd;
    }

    pub fn merge(&mut self, other: &SavingsTotals) {
        self.saved_usd += other.saved_usd;
        self.fee_saved_usd += other.fee_saved_usd;
        self.price_saved_usd += other.price_saved_usd;
        self.builder_fee_usd += other.builder_fee_usd;
        self.benchmark_usd += other.benchmark_usd;
        self.filled_usd += other.filled_usd;
    }
}

/// Running totals of the anti-toxic shields.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ShieldTotals {
    pub retreats: u32,
    pub verdicts: u32,
    pub confirmed: u32,
    pub saved_usd_est: f64,
}

impl ShieldTotals {
    pub fn add(&mut self, s: &crate::maker_chase::ShieldStats) {
        self.retreats += s.retreats;
        self.verdicts += s.verdicts;
        self.confirmed += s.confirmed;
        self.saved_usd_est += s.saved_usd_est;
    }
}

/// `EXECUTION SCORECARD`: what KERF's execution did for the session, in dollars and bps, next to
/// what KERF charged for it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Scorecard {
    /// maker instead of taker fees on the passive fills, net of the builder fee
    pub fee_saved_usd: f64,
    pub fee_saved_bps: Option<f64>,
    /// a better price than sweeping the book at the start (spread and impact avoided)
    pub impact_saved_usd: f64,
    /// taker benchmark notional of the passive fills
    pub passive_usd: f64,
    pub retreats: u32,
    pub verdicts: u32,
    pub confirmed: u32,
    /// share of judged retreats the market then confirmed, in percent
    pub confirmed_pct: Option<f64>,
    /// adverse selection the shield is estimated to have avoided
    pub shield_saved_usd: f64,
    pub markout_5s_bps: Option<f64>,
    pub markout_30s_bps: Option<f64>,
    pub markout_5s_usd: f64,
    pub markout_30s_usd: f64,
    pub markouts_5s: u32,
    pub markouts_30s: u32,
    /// builder fee paid to KERF this session, on every fill
    pub kerf_fee_usd: f64,
    /// fee savings before KERF's fee + impact saved + shield estimate
    pub value_usd: f64,
    /// `value_usd - kerf_fee_usd`
    pub net_usd: f64,
    pub fills: u64,
    pub volume_usd: f64,
    /// Passive TWAPs against taking every slice at its start (the exchange's own TWAP takes):
    /// net of all fees, and the taker cost of the size they filled. Part of the totals above.
    pub twap_saved_usd: f64,
    pub twap_saved_bps: Option<f64>,
    pub twap_usd: f64,
}

impl Scorecard {
    /// Adds the Passive TWAP line.
    pub fn with_twap(mut self, twap: &SavingsTotals) -> Self {
        self.twap_saved_usd = twap.saved_usd;
        self.twap_saved_bps =
            (twap.benchmark_usd > 0.0).then(|| twap.saved_usd / twap.benchmark_usd * 10_000.0);
        self.twap_usd = twap.benchmark_usd;
        self
    }

    pub fn build(
        savings: &SavingsTotals,
        shield: &ShieldTotals,
        markout: &crate::markout::MarkoutStats,
        kerf_fee_usd: f64,
        fills: u64,
        volume_usd: f64,
    ) -> Self {
        // The fee saving before KERF's own fee, so KERF's fee is counted exactly once below.
        let gross_fee_saved = savings.fee_saved_usd + savings.builder_fee_usd;
        let value_usd = gross_fee_saved + savings.price_saved_usd + shield.saved_usd_est;
        Scorecard {
            fee_saved_usd: savings.fee_saved_usd,
            fee_saved_bps: (savings.benchmark_usd > 0.0)
                .then(|| savings.fee_saved_usd / savings.benchmark_usd * 10_000.0),
            impact_saved_usd: savings.price_saved_usd,
            passive_usd: savings.benchmark_usd,
            retreats: shield.retreats,
            verdicts: shield.verdicts,
            confirmed: shield.confirmed,
            confirmed_pct: (shield.verdicts > 0)
                .then(|| shield.confirmed as f64 / shield.verdicts as f64 * 100.0),
            shield_saved_usd: shield.saved_usd_est,
            markout_5s_bps: markout.avg_bps_5s(),
            markout_30s_bps: markout.avg_bps_30s(),
            markout_5s_usd: markout.usd_5s,
            markout_30s_usd: markout.usd_30s,
            markouts_5s: markout.measured_5s,
            markouts_30s: markout.measured_30s,
            kerf_fee_usd,
            value_usd,
            net_usd: value_usd - kerf_fee_usd,
            fills,
            volume_usd,
            twap_saved_usd: 0.0,
            twap_saved_bps: None,
            twap_usd: 0.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scorecard_counts_the_fee_once() {
        let mut savings = SavingsTotals::default();
        // A passive fill of $10,000: taker fee $4.50, paid $1.50 maker + $0.50 builder -> $2.50
        // net fee saving; $3.00 better than sweeping the book.
        savings.add(&SavingsSnapshot {
            saved_usd: 5.5,
            fee_saved_usd: 2.5,
            price_saved_usd: 3.0,
            benchmark_px: 100.0,
            filled_sz: 100.0,
            filled_usd: 9_997.0,
            builder_fee_usd: 0.5,
            ..SavingsSnapshot::default()
        });
        let mut shield = ShieldTotals::default();
        shield.add(&crate::maker_chase::ShieldStats {
            retreats: 4,
            verdicts: 4,
            confirmed: 3,
            saved_usd_est: 1.25,
            ..Default::default()
        });
        let markout = crate::markout::MarkoutStats {
            measured_5s: 2,
            notional_5s: 20_000.0,
            usd_5s: -2.0,
            ..Default::default()
        };
        // KERF's fee on every fill of the session (passive fills, hedges, 1-click): $0.80.
        let card = Scorecard::build(&savings, &shield, &markout, 0.8, 3, 20_000.0);
        assert!(
            (card.fee_saved_bps.unwrap() - 2.5).abs() < 1e-9,
            "$2.50 of $10,000"
        );
        assert_eq!(card.confirmed_pct, Some(75.0));
        assert!((card.markout_5s_bps.unwrap() + 1.0).abs() < 1e-9);
        assert_eq!(card.markout_30s_bps, None, "nothing measured at 30 s yet");
        // Value before KERF's fee: $3.00 fee saving ($2.50 + the $0.50 builder fee) + $3.00 + $1.25.
        assert!((card.value_usd - 7.25).abs() < 1e-9);
        assert!((card.net_usd - 6.45).abs() < 1e-9);
        // An empty session: no ratios, no division by zero.
        let empty = Scorecard::build(
            &SavingsTotals::default(),
            &ShieldTotals::default(),
            &Default::default(),
            0.0,
            0,
            0.0,
        );
        assert_eq!(
            (
                empty.fee_saved_bps,
                empty.confirmed_pct,
                empty.markout_5s_bps
            ),
            (None, None, None)
        );
        assert_eq!(empty.net_usd, 0.0);
    }
}

#[cfg(test)]
mod tracker_tests {
    use super::*;
    #[cfg(debug_assertions)]
    use hl_core::builder::FeeSchedule;
    use hl_core::builder::FeeTier;
    use serde_json::json;

    /// A stamp of `tenths` tenths of a bp (developer schedule, for round numbers in tests; the
    /// tests that use it run in debug builds, where custom schedules exist).
    #[cfg(debug_assertions)]
    fn stamp(tenths: u32) -> FeeStamp {
        FeeStamp::new(
            &FeeSchedule::custom(tenths, tenths).unwrap(),
            FeeTier::Standard,
        )
    }

    fn book() -> L2Book {
        L2Book::from_wire(json!({
            "coin": "BTC", "time": 1,
            "levels": [
                [{"px":"99990","sz":"1","n":1},{"px":"99980","sz":"5","n":1}],
                [{"px":"100010","sz":"0.5","n":1},{"px":"100030","sz":"5","n":1}]
            ]
        }))
        .unwrap()
    }

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-6, "{a} vs {b}");
    }

    #[test]
    #[cfg(debug_assertions)]
    fn bid_fill_saves_spread_and_fees() {
        // Buy 1 BTC. Taker benchmark: 0.5 @ 100010 + 0.5 @ 100030 = 100020.
        let mut t = SavingsTracker::new(
            true,
            "1".parse().unwrap(),
            &book(),
            0.00045,
            0.00015,
            stamp(10),
        )
        .unwrap();
        close(t.benchmark_px(), 100_020.0);
        assert!(t.snapshot().headline.starts_with("Waiting"));

        // Filled passively at the bid; the exchange reports the fee, builder fee included.
        let notional = 99_990.0;
        let maker = notional * 0.00015;
        let builder = notional * 0.0001;
        t.on_fill(99_990.0, 1.0, Some(maker + builder), Some(builder));
        let s = t.snapshot();
        close(s.price_saved_usd, 30.0);
        close(s.taker_fee_usd, 100_020.0 * 0.00045);
        close(s.fee_saved_usd, 100_020.0 * 0.00045 - (maker + builder));
        close(s.saved_usd, 30.0 + 45.009 - 24.9975);
        close(s.saved_bps, s.saved_usd / 100_020.0 * 10_000.0);
        close(s.builder_fee_usd, builder);
        assert_eq!(
            s.headline,
            "Saved vs Market Taker: +$50.01 (+5.0 bps) - net of 1 bps builder fee"
        );
    }

    #[test]
    #[cfg(debug_assertions)]
    fn sell_mirrors_and_estimates_an_unknown_fee() {
        // Sell 1 BTC. Taker benchmark: 1 @ 99990.
        let mut t = SavingsTracker::new(
            false,
            "1".parse().unwrap(),
            &book(),
            0.00045,
            0.00015,
            stamp(10),
        )
        .unwrap();
        close(t.benchmark_px(), 99_990.0);
        t.on_fill(100_010.0, 0.4, None, None);
        t.on_fill(100_000.0, 0.6, None, None);
        let s = t.snapshot();
        let vwap = (100_010.0 * 0.4 + 100_000.0 * 0.6) / 1.0;
        close(s.fill_vwap.unwrap(), vwap);
        close(s.price_saved_usd, vwap - 99_990.0);
        close(s.fees_paid_usd, vwap * (0.00015 + 0.0001));
        close(s.builder_fee_usd, vwap * 0.0001);
        assert!(s.saved_usd > 0.0);
    }

    #[test]
    #[cfg(debug_assertions)]
    fn adverse_move_shows_a_cost_not_a_saving() {
        let mut t = SavingsTracker::new(
            true,
            "1".parse().unwrap(),
            &book(),
            0.00045,
            0.00015,
            stamp(10),
        )
        .unwrap();
        // Market ran away; we chased and bought 100 USD above the taker benchmark.
        t.on_fill(100_120.0, 1.0, None, None);
        let s = t.snapshot();
        assert!(s.saved_usd < 0.0);
        assert!(
            s.headline.starts_with("Cost vs Market Taker: -$"),
            "{}",
            s.headline
        );
    }

    #[test]
    fn thin_book_benchmark_is_flagged_and_conservative() {
        // Buy 10 BTC against 5.5 visible: remainder priced at the last visible ask.
        let t = SavingsTracker::new(
            true,
            "10".parse().unwrap(),
            &book(),
            0.00045,
            0.00015,
            FeeStamp::published(FeeTier::Standard),
        )
        .unwrap();
        let s = t.snapshot();
        assert!(!s.benchmark_complete);
        close(
            s.benchmark_px,
            (0.5 * 100_010.0 + 5.0 * 100_030.0 + 4.5 * 100_030.0) / 10.0,
        );
    }

    /// On HIP-3 growth-mode markets the taker fee (0.9 bps) is so low that a 1 bps builder fee
    /// eats the whole fee advantage: the saving then comes from the spread, and the tracker
    /// reports it that way.
    #[test]
    #[cfg(debug_assertions)]
    fn growth_mode_fee_edge_turns_negative() {
        let book = L2Book::from_wire(json!({
            "coin": "xyz:NVDA", "time": 1,
            "levels": [[{"px":"141.64","sz":"1000","n":1}], [{"px":"141.65","sz":"1000","n":1}]]
        }))
        .unwrap();
        let mut t = SavingsTracker::new(
            true,
            "100".parse().unwrap(),
            &book,
            0.00009,
            0.00003,
            stamp(10),
        )
        .unwrap();
        t.on_fill(141.64, 100.0, None, None);
        let s = t.snapshot();
        close(s.price_saved_usd, 1.0); // one cent on 100 shares
        assert!(
            s.fee_saved_usd < 0.0,
            "0.9 bps taker < 0.3 bps maker + 1 bps builder"
        );
        close(
            s.fee_saved_usd,
            141.65 * 100.0 * 0.00009 - 141.64 * 100.0 * 0.00013,
        );
        assert!(
            s.saved_usd > 0.0,
            "still positive thanks to the captured spread"
        );
    }

    /// KERF's published stamps keep a maker fill cheaper than a taker fill on both tiers, and the
    /// savings are always reported net of the stamp's fee.
    #[test]
    fn published_stamps_keep_fee_edge_positive() {
        for (tier, taker, maker, px) in [
            (FeeTier::Growth, 0.00009, 0.00003, 141.64),
            (FeeTier::Standard, 0.00045, 0.00015, 99_990.0),
        ] {
            let book = L2Book::from_wire(json!({
                "coin": "X", "time": 1,
                "levels": [[{"px": px.to_string(), "sz":"1000","n":1}], [{"px": (px * 1.0001).to_string(), "sz":"1000","n":1}]]
            }))
            .unwrap();
            let fee = FeeStamp::published(tier);
            let mut t =
                SavingsTracker::new(true, "1".parse().unwrap(), &book, taker, maker, fee).unwrap();
            t.on_fill(px, 1.0, None, None);
            let s = t.snapshot();
            assert!(
                s.fee_saved_usd > 0.0,
                "{tier:?}: maker + KERF must stay below taker"
            );
            close(s.builder_fee_usd, px * fee.rate());
            close(s.builder_fee_bps, fee.bps());
            assert!(
                s.headline.contains(&format!(
                    "net of {} bps builder fee",
                    if tier == FeeTier::Growth {
                        "0.2"
                    } else {
                        "0.5"
                    }
                )),
                "{}",
                s.headline
            );
        }
    }
}
