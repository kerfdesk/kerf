// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Execution Leak Audit: where a range of the journal lost money to execution, in the five
//! places it can go - fees, adverse selection after maker fills, funding, slippage on taker fills
//! and the overrun of stops - and the largest of them.
//!
//! Sign convention: every `*_usd` and `*_bps` under `adverse`, `slippage`, `fees.paid_*` and
//! `funding.cost_bps` is a COST: positive is money lost, negative a gain. `funding.net_usd` is
//! cash flow (negative: paid). `*_saved_usd` is positive when money was saved. A number the
//! journal cannot give is `null` (never a made-up zero): no markout measured, no decision price
//! kept (a fill from before it was), a market the desk does not know. All bps are against the
//! volume of the fills the number describes (adverse: the maker fills measured at that horizon;
//! slippage: the taker fills measured; stop overrun: the stopped fills measured; the rest: the
//! range's volume).
//!
//! Every figure is the one calculation of execution cost (`hl_core::cost`) over the journal's
//! fills: the fees and their split, the saving of a maker fill, slippage against the mid at the
//! send, the overrun of a stop against its trigger. Nothing is worked out a second way here.
//!
//! The journal keeps what it is given: fills (with the fee, the builder fee and the markouts at
//! +5 s and +30 s), funding payments, and since this audit existed the price a taker order was
//! sent at (`decision_px`) and the trigger price of a stop (`trigger_px`).

use crate::journal::{JournalData, JournalEntry};
use hl_core::builder::{charged_on, FeeStamp, FeeTier};
pub use hl_core::cost::FillSaving;
use hl_core::cost::{maker_fee_saving, Cost};
use serde::{Deserialize, Serialize};

/// What the desk knows of a market the journal names.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MarketFacts {
    /// the exchange's taker rate on it, as a fraction of notional
    pub taker_rate: f64,
    /// HIP-3 growth mode (KERF's lower standard rate)
    pub growth: bool,
    pub spot: bool,
}

/// The fee savings of a set of fills: the sum of `hl_core::cost::maker_fee_saving` over its maker
/// fills - THE definition of the fee savings, the one the header's SESSION FEE SAVINGS and the
/// audit's SAVED BY MAKER FILLS both come from: what a maker fill would have paid as a taker on its
/// market (the exchange's taker rate; a taker order carries no builder code) minus every fee it
/// paid, KERF's included. It counts EVERY maker fill, whatever sent the order: Smart Maker, 1-click
/// limit, Ladder, Iceberg, a breakout entry, a TWAP slice, a pair's leg, the router, a plain resting
/// limit, another app's order on the account. The price a fill got against the mid is a different
/// number (slippage) and is not part of this one. The core
/// adds one up per fill it books (the session's figure, kept in the state), and the audit adds one
/// up over the journal's fills of a range; the same type and the same `add` for both.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct FeeSavings {
    /// the sum over the priced maker fills
    pub usd: f64,
    pub priced: u64,
    /// maker fills `maker_fee_saving` could not price
    pub unpriced: u64,
}

impl FeeSavings {
    pub fn add(&mut self, saving: FillSaving) {
        match saving {
            FillSaving::NotMaker => {}
            FillSaving::Saved(usd) => {
                self.usd += usd;
                self.priced += 1;
            }
            FillSaving::Unpriced => self.unpriced += 1,
        }
    }

    /// The figure on screen: exactly 0 while there are no maker fills (a taker-only session saved
    /// nothing, and that is known), `None` when there are maker fills and none can be priced. When
    /// some can and some cannot it is the sum of the priced ones; `unpriced` says how many are
    /// missing from it.
    pub fn value(&self) -> Option<f64> {
        (self.priced > 0 || self.unpriced == 0).then_some(self.usd)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Fees {
    /// every fee paid, KERF's included
    pub paid_usd: f64,
    pub paid_bps: Option<f64>,
    pub maker_volume_usd: f64,
    pub taker_volume_usd: f64,
    pub maker_pct: Option<f64>,
    /// what the maker fills would have paid as takers, minus every fee they paid (KERF's
    /// included): `hl_core::cost::maker_fee_saving` summed over
    /// every maker fill of the range. For the session it is the core's own running sum, the figure
    /// of the header's SESSION FEE SAVINGS (see `Tca::with_session_fee_savings`). `Some(0)` while
    /// the range has no maker fill; `None` when it has some and none can be priced.
    pub maker_saved_usd: Option<f64>,
    /// maker fills missing from `maker_saved_usd` because they could not be priced
    pub maker_unpriced_fills: u64,
    /// what KERF's fee would have been at the Standard tier, minus what was charged
    pub vip_saved_usd: Option<f64>,
    pub builder_paid_usd: f64,
    /// the fees if every fill had been a taker fill (the exchange's taker rate; a taker order
    /// carries no builder code)
    pub taker_only_usd: Option<f64>,
    /// the range's whole cost, from the one calculation: fees in their three parts, slippage
    /// against the mid at the send over the fills that have one, the cost of the wait
    pub cost: Cost,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Adverse {
    pub maker_fills: u64,
    pub measured_5s: u64,
    pub measured_30s: u64,
    pub cost_5s_usd: Option<f64>,
    pub cost_5s_bps: Option<f64>,
    pub cost_30s_usd: Option<f64>,
    pub cost_30s_bps: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Funding {
    /// cash flow: negative is paid
    pub net_usd: f64,
    pub paid_usd: f64,
    pub received_usd: f64,
    pub cost_bps: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Slippage {
    pub taker_fills: u64,
    /// taker fills with a decision price (the others are older, or came from another app)
    pub measured: u64,
    pub slippage_usd: Option<f64>,
    pub slippage_bps: Option<f64>,
    pub stops: u64,
    /// stop fills with a trigger price
    pub stops_measured: u64,
    pub stop_overrun_usd: Option<f64>,
    pub stop_overrun_bps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MainLeak {
    /// `fees`, `adverse`, `funding`, `slippage`, `stop_overrun` or `none`
    pub key: &'static str,
    pub usd: Option<f64>,
    pub bps: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Tca {
    pub range: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub fills: u64,
    pub volume_usd: f64,
    pub fees: Fees,
    pub adverse: Adverse,
    pub funding: Funding,
    pub slippage: Slippage,
    pub main_leak: MainLeak,
}

impl Tca {
    /// The audit of this desk's session carries the core's own running figure of the fee savings
    /// (one `FeeSavings` the core adds to as it books each fill), so SAVED BY MAKER FILLS is the
    /// header's SESSION FEE SAVINGS to the cent whatever the journal holds or the markets are
    /// known as now. Any other range keeps what the journal's fills add up to.
    pub fn with_session_fee_savings(mut self, session: &FeeSavings) -> Self {
        self.fees.maker_saved_usd = session.value();
        self.fees.maker_unpriced_fills = session.unpriced;
        self
    }
}

/// bps of `usd` against `volume` (`None` without volume).
fn bps(usd: f64, volume: f64) -> Option<f64> {
    (volume > 0.0).then(|| usd / volume * 10_000.0)
}

/// Whether the fill came from a KERF order (the account's other apps carry no builder code).
fn ours(entry: &JournalEntry) -> bool {
    entry.fill.owner != "external"
}

/// The audit of the journal's records from `from_ms` to `to_ms`. `market` gives what the desk
/// knows of a market by its wire name.
pub fn tca(
    data: &JournalData,
    range: &str,
    from_ms: u64,
    to_ms: u64,
    market: &dyn Fn(&str) -> Option<MarketFacts>,
) -> Tca {
    let in_range = |t: u64| t >= from_ms && t <= to_ms;
    let fills: Vec<&JournalEntry> = data
        .fills
        .iter()
        .filter(|entry| in_range(entry.fill.t_ms))
        .collect();
    let volume: f64 = fills.iter().map(|e| e.fill.notional_usd).sum();

    // fees
    let mut fees = Fees::default();
    let mut maker_saved = FeeSavings::default();
    let (mut vip_saved, mut vip_known) = (0.0, false);
    let (mut taker_only, mut taker_only_known) = (0.0, false);
    for entry in &fills {
        let fill = &entry.fill;
        fees.cost.add(&fill.cost());
        if fill.maker {
            fees.maker_volume_usd += fill.notional_usd;
        } else {
            fees.taker_volume_usd += fill.notional_usd;
        }
        let facts = market(&fill.coin);
        maker_saved.add(maker_fee_saving(
            fill.maker,
            fill.notional_usd,
            facts.map(|facts| facts.taker_rate),
            fill.fees(),
        ));
        let Some(facts) = facts else {
            continue;
        };
        let tier = FeeTier::of(facts.growth);
        // KERF's fee at the Standard tier on this fill, where its order carried the code: a
        // post-only order of an algorithm (a spot buy pays none, an algorithm KERF takes nothing
        // for carries no code), and any fill of an earlier
        // version's order that was charged one
        let paid_builder = fill.fees().map(|fees| fees.builder_usd).unwrap_or(0.0);
        let stamped = ours(entry)
            && (paid_builder > 0.0
                || (fill.maker && fill.owner.starts_with("engine#") && !fill.kerf_free));
        taker_only += fill.notional_usd * facts.taker_rate;
        taker_only_known = true;
        if stamped {
            let standard_builder = if charged_on(facts.spot, fill.is_buy) {
                fill.notional_usd * FeeStamp::published(tier).rate()
            } else {
                0.0
            };
            vip_saved += standard_builder - paid_builder;
            vip_known = true;
        }
    }
    fees.paid_usd = fees.cost.fees_usd();
    fees.builder_paid_usd = fees.cost.builder_fee_usd;
    fees.paid_bps = bps(fees.paid_usd, volume);
    fees.maker_pct = (volume > 0.0).then(|| fees.maker_volume_usd / volume * 100.0);
    fees.maker_saved_usd = maker_saved.value();
    fees.maker_unpriced_fills = maker_saved.unpriced;
    fees.vip_saved_usd = vip_known.then_some(vip_saved);
    fees.taker_only_usd = taker_only_known.then_some(taker_only);

    // adverse selection: the markouts of the maker fills, as a cost
    let mut adverse = Adverse::default();
    let (mut usd5, mut vol5, mut usd30, mut vol30) = (0.0, 0.0, 0.0, 0.0);
    for entry in fills.iter().filter(|e| e.fill.maker) {
        adverse.maker_fills += 1;
        if let Some(m) = entry.m5 {
            adverse.measured_5s += 1;
            usd5 += -m.usd;
            vol5 += entry.fill.notional_usd;
        }
        if let Some(m) = entry.m30 {
            adverse.measured_30s += 1;
            usd30 += -m.usd;
            vol30 += entry.fill.notional_usd;
        }
    }
    if adverse.measured_5s > 0 {
        adverse.cost_5s_usd = Some(usd5);
        adverse.cost_5s_bps = bps(usd5, vol5);
    }
    if adverse.measured_30s > 0 {
        adverse.cost_30s_usd = Some(usd30);
        adverse.cost_30s_bps = bps(usd30, vol30);
    }

    // funding
    let mut funding = Funding::default();
    for payment in data.funding.iter().filter(|f| in_range(f.t_ms)) {
        funding.net_usd += payment.usdc;
        if payment.usdc < 0.0 {
            funding.paid_usd += -payment.usdc;
        } else {
            funding.received_usd += payment.usdc;
        }
    }
    funding.cost_bps = bps(-funding.net_usd, volume);

    // slippage of the taker fills against the price their order was sent at, and the overrun of
    // stops against their trigger: a cost is a fill worse than the reference
    let mut slippage = Slippage::default();
    let (mut slip_usd, mut slip_volume) = (0.0, 0.0);
    let (mut overrun_usd, mut overrun_volume) = (0.0, 0.0);
    for entry in &fills {
        let fill = &entry.fill;
        let stop = fill.owner.starts_with("stop#");
        if stop {
            slippage.stops += 1;
            if let Some(overrun) = fill.stop_overrun_usd() {
                slippage.stops_measured += 1;
                overrun_usd += overrun;
                overrun_volume += fill.notional_usd;
            }
        }
        // a stop is not judged twice: against its trigger, not against a mid
        if !fill.maker && !stop {
            slippage.taker_fills += 1;
            let cost = fill.cost();
            if cost.slippage_notional_usd > 0.0 {
                slippage.measured += 1;
                slip_usd += cost.slippage_usd;
                slip_volume += fill.notional_usd;
            }
        }
    }
    if slippage.measured > 0 {
        slippage.slippage_usd = Some(slip_usd);
        slippage.slippage_bps = bps(slip_usd, slip_volume);
    }
    if slippage.stops_measured > 0 {
        slippage.stop_overrun_usd = Some(overrun_usd);
        slippage.stop_overrun_bps = bps(overrun_usd, overrun_volume);
    }

    let main_leak = main_leak(&fees, &adverse, &funding, &slippage);
    Tca {
        range: range.to_string(),
        from_ms,
        to_ms,
        fills: fills.len() as u64,
        volume_usd: volume,
        fees,
        adverse,
        funding,
        slippage,
        main_leak,
    }
}

/// The largest positive cost of the range (adverse by its +30 s number); the first of the five
/// wins a tie; `none` when nothing is positive or there are no fills.
fn main_leak(fees: &Fees, adverse: &Adverse, funding: &Funding, slippage: &Slippage) -> MainLeak {
    let candidates = [
        ("fees", Some(fees.paid_usd), fees.paid_bps),
        ("adverse", adverse.cost_30s_usd, adverse.cost_30s_bps),
        ("funding", Some(-funding.net_usd), funding.cost_bps),
        ("slippage", slippage.slippage_usd, slippage.slippage_bps),
        (
            "stop_overrun",
            slippage.stop_overrun_usd,
            slippage.stop_overrun_bps,
        ),
    ];
    let mut best: Option<(&'static str, f64, Option<f64>)> = None;
    for (key, usd, bps) in candidates {
        let Some(usd) = usd.filter(|usd| usd.is_finite() && *usd > 0.0) else {
            continue;
        };
        if best.is_none_or(|(_, top, _)| usd > top) {
            best = Some((key, usd, bps));
        }
    }
    match best {
        Some((key, usd, bps)) => MainLeak {
            key,
            usd: Some(usd),
            bps,
        },
        None => MainLeak {
            key: "none",
            usd: None,
            bps: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalEntry, JournalFill, JournalFunding, Markout};

    fn market(coin: &str) -> Option<MarketFacts> {
        match coin {
            "BTC" => Some(MarketFacts {
                taker_rate: 0.00045,
                growth: false,
                spot: false,
            }),
            "xyz:NVDA" => Some(MarketFacts {
                taker_rate: 0.00009,
                growth: true,
                spot: false,
            }),
            "@107" => Some(MarketFacts {
                taker_rate: 0.00070,
                growth: false,
                spot: true,
            }),
            _ => None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn fill(
        t_ms: u64,
        coin: &str,
        owner: &str,
        is_buy: bool,
        px: f64,
        sz: f64,
        maker: bool,
        fee: Option<f64>,
        builder: Option<f64>,
    ) -> JournalEntry {
        JournalEntry {
            fill: JournalFill {
                t_ms,
                tid: t_ms,
                coin: coin.into(),
                name: coin.into(),
                owner: owner.into(),
                is_buy,
                px,
                sz,
                notional_usd: px * sz,
                maker,
                fee_usd: fee,
                builder_fee_usd: builder,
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

    fn markouts(mut entry: JournalEntry, m5: Option<f64>, m30: Option<f64>) -> JournalEntry {
        let notional = entry.fill.notional_usd;
        let of = |usd: f64| Markout {
            usd,
            bps: usd / notional * 10_000.0,
        };
        entry.m5 = m5.map(of);
        entry.m30 = m30.map(of);
        entry
    }

    fn funding(t_ms: u64, usdc: f64) -> JournalFunding {
        JournalFunding {
            t_ms,
            coin: "BTC".into(),
            name: "BTC".into(),
            usdc,
            szi: 1.0,
            rate: 0.0001,
            shares: Vec::new(),
        }
    }

    fn near(a: Option<f64>, b: f64) -> bool {
        a.is_some_and(|a| (a - b).abs() < 1e-9)
    }

    /// A maker fill of a person's own Smart Maker pays KERF nothing at any tier, so no tier saved
    /// it anything; the same fill of an algorithm whose fee was waived did save the Standard fee.
    #[test]
    fn a_persons_smart_maker_is_no_saving_of_a_tier() {
        let free = |own: bool| {
            let mut one = fill(
                1,
                "BTC",
                "engine#1",
                true,
                100.0,
                100.0,
                true,
                Some(1.5),
                None,
            );
            one.fill.kerf_free = own;
            let mut data = JournalData::default();
            data.fills.push(one);
            tca(&data, "all", 0, 10, &market).fees.vip_saved_usd
        };
        assert!(near(free(false), 0.5));
        assert_eq!(free(true), None);
    }

    /// A journal by hand, every block worked out on paper.
    fn desk_journal() -> JournalData {
        let mut data = JournalData::default();
        // 1. maker buy of BTC, $10,000: fee 1.5 of which KERF 0.5 (the standard 0.5 bps); the
        //    market went against it by $2 at +5 s and by $4 at +30 s
        data.fills.push(markouts(
            fill(
                1_000,
                "BTC",
                "engine#1",
                true,
                100.0,
                100.0,
                true,
                Some(1.5),
                Some(0.5),
            ),
            Some(-2.0),
            Some(-4.0),
        ));
        // 2. maker sell of NVDA (growth), $5,000: fee 1.0 of which KERF 0.1; it went its way
        data.fills.push(markouts(
            fill(
                2_000,
                "xyz:NVDA",
                "engine#2",
                false,
                50.0,
                100.0,
                true,
                Some(1.0),
                Some(0.1),
            ),
            Some(0.5),
            None,
        ));
        // 3. taker buy of BTC, $8,000 at 80.04, sent at a mid of 80.00: fee 3.6 + 0.4 builder
        let mut taker = fill(
            3_000,
            "BTC",
            "manual",
            true,
            80.04,
            100.0,
            false,
            Some(4.0),
            Some(0.4),
        );
        taker.fill.notional_usd = 8_004.0;
        taker.fill.decision_px = Some(80.00);
        data.fills.push(taker);
        // 4. the stop of a long: sell of BTC, $3,950 at 39.5, trigger 40.0
        let mut stop = fill(
            4_000,
            "BTC",
            "stop#3",
            false,
            39.5,
            100.0,
            false,
            Some(2.0),
            Some(0.2),
        );
        stop.fill.trigger_px = Some(40.0);
        data.fills.push(stop);
        // 5. a Desk account's taker sell, no builder field: $2,000, sent at 20.02, filled 20.00
        let mut vip = fill(
            5_000,
            "BTC",
            "manual",
            false,
            20.0,
            100.0,
            false,
            Some(0.9),
            None,
        );
        vip.fill.decision_px = Some(20.02);
        data.fills.push(vip);
        // 6. a fill of another app: no builder code, nothing of KERF's
        data.fills.push(fill(
            6_000,
            "BTC",
            "external",
            true,
            10.0,
            100.0,
            false,
            Some(0.45),
            None,
        ));
        // 7. a spot buy, $600: its fee is in tokens and carries no builder fee
        data.fills.push(fill(
            7_000,
            "@107",
            "manual",
            true,
            6.0,
            100.0,
            false,
            Some(0.42),
            None,
        ));
        // 8. a market the desk does not know
        data.fills.push(fill(
            8_000,
            "OLD",
            "manual",
            true,
            1.0,
            100.0,
            true,
            Some(0.1),
            None,
        ));
        // outside the range
        data.fills.push(fill(
            99_000,
            "BTC",
            "manual",
            true,
            100.0,
            100.0,
            false,
            Some(9.0),
            Some(1.0),
        ));
        data.funding.push(funding(1_500, -3.0));
        data.funding.push(funding(2_500, 0.7));
        data.funding.push(funding(99_000, -50.0));
        data
    }

    #[test]
    fn every_block_is_worked_out_from_the_journal() {
        let data = desk_journal();
        let t = tca(&data, "session", 0, 50_000, &market);
        // volume: 10000 + 5000 + 8004 + 3950 + 2000 + 1000 + 600 + 100
        assert_eq!(t.fills, 8);
        assert!(near(Some(t.volume_usd), 30_654.0), "{}", t.volume_usd);
        assert_eq!(
            (t.range.as_str(), t.from_ms, t.to_ms),
            ("session", 0, 50_000)
        );

        // fees: 1.5 + 1.0 + 4.0 + 2.0 + 0.9 + 0.45 + 0.42 + 0.1 = 10.37, KERF's 0.5 + 0.1 + 0.4 + 0.2
        let f = &t.fees;
        assert!(near(Some(f.paid_usd), 10.37), "{}", f.paid_usd);
        assert!(near(f.paid_bps, 10.37 / 30_654.0 * 10_000.0));
        assert!(near(Some(f.builder_paid_usd), 1.2));
        // maker volume: BTC 10000 + NVDA 5000 + OLD 100
        assert!(near(Some(f.maker_volume_usd), 15_100.0));
        assert!(near(Some(f.taker_volume_usd), 15_554.0));
        assert!(near(f.maker_pct, 15_100.0 / 30_654.0 * 100.0));
        // maker saved (against a taker, who pays no KERF fee; the known markets): BTC 10000 x 4.5
        // bps - 1.5 = 3.0 ; NVDA 5000 x 0.9 bps - 1.0 = -0.55 ; OLD unknown
        assert!(
            near(f.maker_saved_usd, 3.0 - 0.55),
            "{:?}",
            f.maker_saved_usd
        );
        assert_eq!(
            f.maker_unpriced_fills, 1,
            "the maker fill of the unknown market"
        );
        // VIP saved: KERF's fee at the Standard tier minus what was charged, on the fills whose
        // order carried the code: an algorithm's maker fills, and the two fills an earlier version
        // charged (not the taker fill without a code: since 1.3 no taker order carries one)
        let standard =
            |notional: f64, growth: bool| notional * if growth { 0.00002 } else { 0.00005 };
        let expected_vip = (standard(10_000.0, false) - 0.5)
            + (standard(5_000.0, true) - 0.1)
            + (standard(8_004.0, false) - 0.4)
            + (standard(3_950.0, false) - 0.2);
        assert!(
            near(f.vip_saved_usd, expected_vip),
            "{:?} {expected_vip}",
            f.vip_saved_usd
        );
        // the standard rate against what was charged: fractions of a cent
        assert!(expected_vip.abs() < 0.01, "{expected_vip}");
        // taker only: every known fill at its taker rate (a taker order carries no KERF fee)
        let expected_taker_only = 10_000.0 * 0.00045
            + 5_000.0 * 0.00009
            + 8_004.0 * 0.00045
            + 3_950.0 * 0.00045
            + 2_000.0 * 0.00045
            + 1_000.0 * 0.00045
            + 600.0 * 0.00070;
        assert!(
            near(f.taker_only_usd, expected_taker_only),
            "{:?}",
            f.taker_only_usd
        );

        // adverse selection: only the maker fills; the cost is minus the markout
        let a = &t.adverse;
        assert_eq!((a.maker_fills, a.measured_5s, a.measured_30s), (3, 2, 1));
        // +5 s: BTC -2.0 and NVDA +0.5 -> cost 1.5 over $15,000 ; +30 s: BTC -4.0 over $10,000
        assert!(near(a.cost_5s_usd, 1.5) && near(a.cost_5s_bps, 1.5 / 15_000.0 * 10_000.0));
        assert!(near(a.cost_30s_usd, 4.0) && near(a.cost_30s_bps, 4.0 / 10_000.0 * 10_000.0));

        // funding: -3.0 paid, 0.7 received, in the range only; a cost of 2.3 over the volume
        let fu = &t.funding;
        assert!(
            near(Some(fu.net_usd), -2.3)
                && near(Some(fu.paid_usd), 3.0)
                && near(Some(fu.received_usd), 0.7)
        );
        assert!(near(fu.cost_bps, 2.3 / 30_654.0 * 10_000.0));

        // slippage: the taker buy paid 0.04 x 100 = 4.0 over a mid of 80.00 ($8,004);
        // the Desk sell got 0.02 x 100 = 2.0 less than the mid ($2,000); the external fill and the
        // spot buy have no decision price (not measured), the stop is judged on its own
        let s = &t.slippage;
        assert_eq!((s.taker_fills, s.measured), (4, 2));
        assert!(near(s.slippage_usd, 6.0), "{:?}", s.slippage_usd);
        assert!(near(s.slippage_bps, 6.0 / 10_004.0 * 10_000.0));
        // the stop: sold at 39.5 under a trigger of 40.0 = 0.5 x 100 = 50 over $3,950
        assert_eq!((s.stops, s.stops_measured), (1, 1));
        assert!(near(s.stop_overrun_usd, 50.0));
        assert!(near(s.stop_overrun_bps, 50.0 / 3_950.0 * 10_000.0));

        // the largest positive cost: the stop's overrun, 50 dollars
        assert_eq!(t.main_leak.key, "stop_overrun");
        assert!(near(t.main_leak.usd, 50.0) && near(t.main_leak.bps, 50.0 / 3_950.0 * 10_000.0));
    }

    /// A buy that fills better than its decision price, a stop that fills better than its
    /// trigger, markouts in our favour and funding received are negative costs, never clipped.
    #[test]
    fn a_gain_is_a_negative_cost() {
        let mut data = JournalData::default();
        let mut buy = fill(
            1_000,
            "BTC",
            "manual",
            true,
            79.9,
            100.0,
            false,
            Some(0.0),
            None,
        );
        buy.fill.decision_px = Some(80.0);
        data.fills.push(buy);
        let mut stop = fill(
            2_000,
            "BTC",
            "stop#1",
            false,
            40.5,
            10.0,
            false,
            Some(0.0),
            None,
        );
        stop.fill.trigger_px = Some(40.0);
        data.fills.push(stop);
        data.fills.push(markouts(
            fill(
                3_000,
                "BTC",
                "engine#1",
                true,
                100.0,
                10.0,
                true,
                Some(0.0),
                None,
            ),
            Some(0.4),
            Some(0.6),
        ));
        data.funding.push(funding(4_000, 1.0));
        let t = tca(&data, "all", 0, 10_000, &market);
        assert!(
            near(t.slippage.slippage_usd, -10.0),
            "{:?}",
            t.slippage.slippage_usd
        );
        assert!(near(t.slippage.stop_overrun_usd, -5.0));
        assert!(near(t.adverse.cost_5s_usd, -0.4) && near(t.adverse.cost_30s_usd, -0.6));
        assert!(near(Some(t.funding.net_usd), 1.0));
        assert!(t.funding.cost_bps.is_some_and(|b| b < 0.0));
        // nothing is positive: no leak (fees are zero too)
        assert_eq!(
            t.main_leak,
            MainLeak {
                key: "none",
                usd: None,
                bps: None
            }
        );
    }

    /// Whichever of the five is largest is named, adverse by its +30 s number.
    #[test]
    fn the_main_leak_is_the_largest_positive_cost() {
        let base = |build: &dyn Fn(&mut JournalData)| {
            let mut data = JournalData::default();
            build(&mut data);
            tca(&data, "all", 0, 100_000, &market).main_leak
        };
        // fees alone
        let leak = base(&|d| {
            d.fills.push(fill(
                1,
                "BTC",
                "manual",
                true,
                100.0,
                10.0,
                false,
                Some(5.0),
                None,
            ))
        });
        assert_eq!((leak.key, leak.usd), ("fees", Some(5.0)));
        // adverse beats fees (+30 s counts, +5 s does not)
        let leak = base(&|d| {
            d.fills.push(markouts(
                fill(
                    1,
                    "BTC",
                    "engine#1",
                    true,
                    100.0,
                    10.0,
                    true,
                    Some(1.0),
                    None,
                ),
                Some(-9.0),
                Some(-3.0),
            ))
        });
        assert_eq!(leak.key, "adverse");
        assert!(near(leak.usd, 3.0) && near(leak.bps, 3.0 / 1_000.0 * 10_000.0));
        // +30 s unmeasured: adverse does not take part, fees win
        let leak = base(&|d| {
            d.fills.push(markouts(
                fill(
                    1,
                    "BTC",
                    "engine#1",
                    true,
                    100.0,
                    10.0,
                    true,
                    Some(1.0),
                    None,
                ),
                Some(-9.0),
                None,
            ))
        });
        assert_eq!(leak.key, "fees");
        // funding paid
        let leak = base(&|d| {
            d.fills.push(fill(
                1,
                "BTC",
                "manual",
                true,
                100.0,
                10.0,
                false,
                Some(0.5),
                None,
            ));
            d.funding.push(funding(2, -2.0));
        });
        assert_eq!((leak.key, leak.usd), ("funding", Some(2.0)));
        // slippage
        let leak = base(&|d| {
            let mut f = fill(
                1,
                "BTC",
                "manual",
                true,
                101.0,
                10.0,
                false,
                Some(0.5),
                None,
            );
            f.fill.decision_px = Some(100.0);
            d.fills.push(f);
        });
        assert_eq!((leak.key, leak.usd), ("slippage", Some(10.0)));
        // a tie goes to the first of the five
        let leak = base(&|d| {
            d.fills.push(fill(
                1,
                "BTC",
                "manual",
                true,
                100.0,
                10.0,
                false,
                Some(2.0),
                None,
            ));
            d.funding.push(funding(2, -2.0));
        });
        assert_eq!(leak.key, "fees");
    }

    #[test]
    fn nothing_made_up_for_what_the_journal_cannot_say() {
        // an empty journal
        let t = tca(&JournalData::default(), "7d", 5, 10, &market);
        assert_eq!((t.fills, t.volume_usd), (0, 0.0));
        assert_eq!(t.range, "7d");
        let f = &t.fees;
        assert_eq!(
            (
                f.paid_usd,
                f.paid_bps,
                f.maker_pct,
                f.maker_saved_usd,
                f.vip_saved_usd,
                f.taker_only_usd
            ),
            // no maker fill: the fee savings are exactly zero, a known number (the header says
            // +$0.00 too); the rest cannot be told without a fill
            (0.0, None, None, Some(0.0), None, None)
        );
        assert_eq!(f.maker_unpriced_fills, 0);
        assert_eq!(f.builder_paid_usd, 0.0);
        assert_eq!(t.adverse, Adverse::default());
        assert_eq!(t.funding, Funding::default());
        assert_eq!(t.slippage, Slippage::default());
        assert_eq!(t.main_leak.key, "none");
        let json = serde_json::to_value(&t).unwrap();
        assert!(json["adverse"]["cost_30s_usd"].is_null());
        assert!(json["main_leak"]["usd"].is_null());

        // fills from before the journal kept decision prices: counted, not measured
        let mut data = JournalData::default();
        data.fills.push(fill(
            1,
            "BTC",
            "manual",
            true,
            100.0,
            10.0,
            false,
            Some(0.5),
            None,
        ));
        data.fills.push(fill(
            2,
            "BTC",
            "stop#1",
            false,
            100.0,
            10.0,
            false,
            Some(0.5),
            None,
        ));
        data.fills.push(fill(
            3,
            "BTC",
            "engine#1",
            true,
            100.0,
            10.0,
            true,
            Some(0.1),
            None,
        ));
        let t = tca(&data, "all", 0, 10, &market);
        assert_eq!((t.slippage.taker_fills, t.slippage.measured), (1, 0));
        assert_eq!((t.slippage.stops, t.slippage.stops_measured), (1, 0));
        assert!(t.slippage.slippage_usd.is_none() && t.slippage.slippage_bps.is_none());
        assert!(t.slippage.stop_overrun_usd.is_none() && t.slippage.stop_overrun_bps.is_none());
        // maker fills without a markout: counted, no cost
        assert_eq!((t.adverse.maker_fills, t.adverse.measured_5s), (1, 0));
        assert!(t.adverse.cost_5s_usd.is_none() && t.adverse.cost_30s_bps.is_none());
        // only unknown markets: nothing to price the reference with
        let t = tca(&data, "all", 0, 10, &|_| None);
        assert!(
            t.fees.taker_only_usd.is_none()
                && t.fees.maker_saved_usd.is_none()
                && t.fees.vip_saved_usd.is_none()
        );
        assert_eq!(
            t.fees.maker_unpriced_fills, 1,
            "the one maker fill is counted as unpriced"
        );
        assert!(
            t.fees.paid_usd > 0.0,
            "what was paid is known without a market"
        );
    }

    /// The two fields the audit added to a fill's line are written when there is something to
    /// write, read back as they were, and a line from before them reads as `null` (not zero).
    #[test]
    fn the_new_journal_fields_round_trip_and_old_lines_read_as_none() {
        use crate::journal::{read, Journal, JOURNAL_LIMIT};
        let dir = std::env::temp_dir().join(format!(
            "kerf-tca-journal-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-journal-test.jsonl");
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        let mut both = fill(
            1_000,
            "BTC",
            "stop#2",
            false,
            39.5,
            10.0,
            false,
            Some(0.1),
            None,
        )
        .fill;
        both.decision_px = Some(40.1);
        both.trigger_px = Some(40.0);
        journal.append_fill(both.clone());
        let plain = fill(
            2_000,
            "BTC",
            "manual",
            true,
            40.0,
            10.0,
            false,
            Some(0.1),
            None,
        )
        .fill;
        journal.append_fill(plain);
        drop(journal);
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text
            .lines()
            .filter(|l| l.contains("\"k\":\"fill\""))
            .collect();
        assert!(
            lines[0].contains("\"decision_px\":40.1") && lines[0].contains("\"trigger_px\":40.0"),
            "{}",
            lines[0]
        );
        assert!(
            !lines[1].contains("decision_px") && !lines[1].contains("trigger_px"),
            "{}",
            lines[1]
        );
        // a line written before the fields existed
        let old = r#"{"k":"fill","t_ms":3000,"tid":3,"coin":"BTC","name":"BTC","owner":"manual","side":"B","px":40.0,"sz":1.0,"notional_usd":40.0,"maker":false,"fee_usd":0.02,"builder_fee_usd":null,"realized_pnl_usd":null}"#;
        // and one whose decision price cannot be ours
        let absurd = r#"{"k":"fill","t_ms":4000,"tid":4,"coin":"BTC","name":"BTC","owner":"manual","side":"B","px":40.0,"sz":1.0,"notional_usd":40.0,"maker":false,"fee_usd":0.02,"builder_fee_usd":null,"realized_pnl_usd":null,"decision_px":-5.0}"#;
        std::fs::write(
            &path,
            format!(
                "{text}{old}
{absurd}
"
            ),
        )
        .unwrap();
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(data.fills.len(), 3);
        assert_eq!(data.skipped_lines, 1, "the absurd line is not a record");
        assert_eq!(
            (
                data.fills[0].fill.decision_px,
                data.fills[0].fill.trigger_px
            ),
            (Some(40.1), Some(40.0))
        );
        assert_eq!(
            (
                data.fills[2].fill.decision_px,
                data.fills[2].fill.trigger_px
            ),
            (None, None)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
#[path = "tca_v114_tests.rs"]
mod v114_tests;
