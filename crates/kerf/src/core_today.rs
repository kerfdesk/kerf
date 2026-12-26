// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Today's fees, and what resting saved against taking: the figure in the header of the desk
//! ("Today: fees $X, saved $Y vs taker").
//!
//! The core keeps the fills of the last two days by the hour (fees paid, the fee a maker fill
//! saved against the market's taker rate - the same figure as the session's SAVED BY MAKER
//! FILLS, `hl_core::cost::maker_fee_saving` - and how many), so a day can begin at any hour:
//! the page asks with the hour its day starts at (00:00 UTC unless the person chose another),
//! and the answer is a sum over at most 24 buckets, with no file read.
//!
//! The first ask reads the journal's rows of the two days from before this session, away from
//! the trading thread (a desk restarted in the afternoon still shows the morning); until they
//! are in, the answer says it is not complete.

use super::*;
use crate::tca::FeeSavings;
use hl_core::cost::{maker_fee_saving, Fees};
use std::collections::BTreeMap;

const HOUR_MS: u64 = 3_600_000;
/// Hours kept: two days, so that a day starting at any hour is whole.
const HOURS_KEPT: u64 = 48;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Hour {
    fees_usd: f64,
    /// fills whose fee is not known (missing from `fees_usd`)
    unpriced_fees: u64,
    fills: u64,
    saved: FeeSavings,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Backfill {
    #[default]
    None,
    Asked,
    Done,
}

/// A journal row for the ledger: (trade id, time, market, maker, notional, fee, builder fee).
pub type TodayRow = (u64, u64, String, bool, f64, Option<f64>, Option<f64>);

#[derive(Debug, Default)]
pub(super) struct TodayLedger {
    /// by hour since the epoch
    hours: BTreeMap<u64, Hour>,
    /// the fills counted, by (trade id, time): one that reaches the desk twice (the journal and
    /// the exchange's replay) is counted once
    seen: HashSet<(u64, u64)>,
    backfill: Backfill,
}

/// The start of the day `now_ms` is in, for a day that begins at `start_h` o'clock UTC.
pub fn day_start_ms(now_ms: u64, start_h: u8) -> u64 {
    let hour = now_ms / HOUR_MS;
    let into_day = (hour + 24 - u64::from(start_h % 24)) % 24;
    (hour - into_day.min(hour)) * HOUR_MS
}

impl TodayLedger {
    fn add(&mut self, tid: u64, t_ms: u64, fee: Option<f64>, saving: hl_core::cost::FillSaving) {
        if !self.seen.insert((tid, t_ms)) {
            return;
        }
        let hour = self.hours.entry(t_ms / HOUR_MS).or_default();
        hour.fills += 1;
        match fee.filter(|fee| fee.is_finite()) {
            Some(fee) => hour.fees_usd += fee,
            None => hour.unpriced_fees += 1,
        }
        hour.saved.add(saving);
    }

    fn prune(&mut self, now_ms: u64) {
        let oldest = (now_ms / HOUR_MS).saturating_sub(HOURS_KEPT);
        if self
            .hours
            .first_key_value()
            .is_some_and(|(h, _)| *h < oldest)
        {
            self.hours.retain(|hour, _| *hour >= oldest);
            self.seen.retain(|(_, t_ms)| t_ms / HOUR_MS >= oldest);
        }
    }

    fn view(&self, now_ms: u64, start_h: u8) -> Value {
        let start = day_start_ms(now_ms, start_h);
        let mut day = Hour::default();
        for (_, hour) in self.hours.range(start / HOUR_MS..) {
            day.fees_usd += hour.fees_usd;
            day.unpriced_fees += hour.unpriced_fees;
            day.fills += hour.fills;
            day.saved.usd += hour.saved.usd;
            day.saved.priced += hour.saved.priced;
            day.saved.unpriced += hour.saved.unpriced;
        }
        json!({
            "start_ms": start,
            "start_h": start_h % 24,
            "fees_usd": day.fees_usd,
            "unpriced_fees": day.unpriced_fees,
            "fills": day.fills,
            // None: there are maker fills and none of them can be priced
            "saved_vs_taker_usd": day.saved.value(),
            "saved_unpriced": day.saved.unpriced,
            "complete": self.backfill == Backfill::Done,
        })
    }
}

impl Core {
    /// A fill the desk books, counted towards the day it belongs to.
    pub(super) fn today_fill(&mut self, fill: &Fill, notional: f64, at: u64) {
        let taker_rate = self.universe.get(&fill.coin).map(|m| m.fees.taker);
        let saving = maker_fee_saving(
            !fill.crossed,
            notional,
            taker_rate,
            fill.fee.map(|fee| Fees::reported(fee, fill.builder_fee)),
        );
        self.today.add(fill.tid, at, fill.fee, saving);
        self.today.prune(at);
    }

    pub(super) fn cost_today_view(&self, start_h: u8, now: u64) -> Value {
        self.today.view(now, start_h)
    }

    /// The first ask reads the journal's rows of the last two days, away from the trading
    /// thread; the answer comes back through `CostTodayBackfilled`.
    pub(super) fn cost_today_request(
        &mut self,
        start_h: u8,
        reply: oneshot::Sender<Result<Value, String>>,
    ) {
        if start_h > 23 {
            let _ = reply.send(Err("start_h is an hour of the UTC day, 0 to 23".into()));
            return;
        }
        let now = now_ms();
        let path = match (self.today.backfill, self.journal.as_ref()) {
            (Backfill::None, Some(journal)) => journal.path().to_path_buf(),
            (Backfill::None, None) => {
                self.today.backfill = Backfill::Done;
                let _ = reply.send(Ok(self.cost_today_view(start_h, now)));
                return;
            }
            _ => {
                let _ = reply.send(Ok(self.cost_today_view(start_h, now)));
                return;
            }
        };
        self.today.backfill = Backfill::Asked;
        let tx = self.tx.clone();
        let from_ms = now.saturating_sub(HOURS_KEPT * HOUR_MS);
        tokio::task::spawn_blocking(move || {
            let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
            let rows: Vec<TodayRow> = data
                .fills
                .iter()
                .filter(|entry| entry.fill.t_ms >= from_ms)
                .map(|entry| {
                    let fill = &entry.fill;
                    (
                        fill.tid,
                        fill.t_ms,
                        fill.coin.clone(),
                        fill.maker,
                        fill.notional_usd,
                        fill.fee_usd,
                        fill.builder_fee_usd,
                    )
                })
                .collect();
            let _ = tx.send(CoreMsg::Api(
                ApiRequest::CostTodayBackfilled { rows, start_h },
                reply,
            ));
        });
    }

    /// A fill of the journal, counted towards the day it belongs to.
    pub(super) fn today_row(
        &mut self,
        (tid, t_ms, coin, maker, notional, fee, builder_fee): TodayRow,
    ) {
        let taker_rate = self.universe.get(&coin).map(|m| m.fees.taker);
        let saving = maker_fee_saving(
            maker,
            notional,
            taker_rate,
            fee.map(|fee| Fees::reported(fee, builder_fee)),
        );
        self.today.add(tid, t_ms, fee, saving);
    }

    /// The journal's rows are in.
    pub(super) fn cost_today_backfilled(&mut self, rows: Vec<TodayRow>, start_h: u8) -> Value {
        for row in rows {
            self.today_row(row);
        }
        self.today.backfill = Backfill::Done;
        let now = now_ms();
        self.today.prune(now);
        self.cost_today_view(start_h, now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::cost::FillSaving;

    const DAY: u64 = 24 * HOUR_MS;

    #[test]
    fn a_day_begins_at_the_hour_asked_for() {
        // 2026-12-14 19:26 UTC
        let now = 20_801 * DAY + 19 * HOUR_MS + 26 * 60_000;
        assert_eq!(day_start_ms(now, 0), 20_801 * DAY);
        assert_eq!(day_start_ms(now, 19), 20_801 * DAY + 19 * HOUR_MS);
        // a day that begins at 21:00 UTC (local midnight three hours east) began yesterday
        assert_eq!(day_start_ms(now, 21), 20_800 * DAY + 21 * HOUR_MS);
        assert_eq!(day_start_ms(now, 24), day_start_ms(now, 0));
        assert_eq!(day_start_ms(30 * 60_000, 5), 0, "the epoch's first hour");
    }

    #[test]
    fn the_ledger_sums_the_day_counts_a_fill_once_and_forgets_after_two_days() {
        let now = 20_801 * DAY + 19 * HOUR_MS;
        let mut ledger = TodayLedger::default();
        // yesterday 23:10, today 01:00 (a maker fill that saved 0.25), today 18:59 without a fee
        ledger.add(
            1,
            now - 19 * HOUR_MS - 50 * 60_000,
            Some(0.45),
            FillSaving::NotMaker,
        );
        ledger.add(2, now - 18 * HOUR_MS, Some(0.20), FillSaving::Saved(0.25));
        ledger.add(3, now - 60_000, None, FillSaving::Unpriced);
        // the second again (the exchange replays the account's fills at a reconnect)
        ledger.add(2, now - 18 * HOUR_MS, Some(0.20), FillSaving::Saved(0.25));
        let day = ledger.view(now, 0);
        assert_eq!(day["fills"], 2);
        assert_eq!(day["fees_usd"], 0.20);
        assert_eq!(day["unpriced_fees"], 1);
        assert_eq!(day["saved_vs_taker_usd"], 0.25);
        assert_eq!(day["saved_unpriced"], 1);
        assert_eq!(day["complete"], false);
        // a day that began at 23:00 UTC holds all three
        let shifted = ledger.view(now, 23);
        assert_eq!(shifted["fills"], 3);
        assert!((shifted["fees_usd"].as_f64().unwrap() - 0.65).abs() < 1e-12);
        // a day with nothing in it is a zero that is known
        let empty = ledger.view(now + DAY, 0);
        assert_eq!(
            (empty["fills"].as_u64(), empty["fees_usd"].as_f64()),
            (Some(0), Some(0.0))
        );
        assert_eq!(empty["saved_vs_taker_usd"], 0.0);
        // two days on, the old hours and their trade ids are gone
        ledger.prune(now + 3 * DAY);
        assert!(ledger.hours.is_empty() && ledger.seen.is_empty());
    }

    #[test]
    fn the_core_counts_its_fills_and_the_journals_earlier_rows() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        let rate = core.universe.get(&coin).unwrap().fees.taker;
        let now = now_ms();
        let fill = Fill {
            coin: coin.clone(),
            oid: 1,
            cloid: None,
            tid: 5,
            px: Decimal::from(100),
            sz: Decimal::from(2),
            is_buy: true,
            fee: Some(0.03),
            builder_fee: Some(0.01),
            fee_base: None,
            crossed: false,
            time_ms: now,
        };
        core.today_fill(&fill, 200.0, now);
        // the journal's rows from before the session: one of them is the fill above
        let rows: Vec<TodayRow> = vec![
            (5, now, coin.clone(), false, 200.0, Some(0.03), Some(0.01)),
            (
                4,
                now - 1_000,
                coin.clone(),
                false,
                100.0,
                Some(0.045),
                None,
            ),
            (
                3,
                now - 2_000,
                "GONE".into(),
                true,
                100.0,
                Some(0.015),
                None,
            ),
        ];
        let day = core.cost_today_backfilled(rows, 0);
        let start = day_start_ms(now, 0);
        let today = [now, now - 1_000, now - 2_000]
            .iter()
            .filter(|t| **t >= start)
            .count() as u64;
        assert_eq!(day["fills"], today);
        assert_eq!(day["complete"], true);
        if today == 3 {
            assert!((day["fees_usd"].as_f64().unwrap() - 0.09).abs() < 1e-12);
            // the maker fill on a market the desk knows saved the taker fee less what it paid;
            // the one on a market it does not know is not priced
            let saved = day["saved_vs_taker_usd"].as_f64().unwrap();
            assert!((saved - (200.0 * rate - 0.03)).abs() < 1e-12, "{day}");
            assert_eq!(day["saved_unpriced"], 1);
        }
    }
}
