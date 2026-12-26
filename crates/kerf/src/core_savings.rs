// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The session's fee savings, the header's SESSION FEE SAVINGS: the core adds up what each fill it
//! books saved by being a maker fill instead of a taker fill, with THE one function that says so
//! (`hl_core::cost::maker_fee_saving`: the taker fee the same notional would have paid, minus
//! every fee the fill paid, KERF's included), over EVERY fill of the session whatever sent the order.
//!
//! The same running figure goes into the state (`session.fee_savings_usd`, the header) and into the
//! answer of the audit for the session range (`Tca::with_session_fee_savings`, the card's SAVED BY
//! MAKER FILLS), so the two are one number, not two sums that agree while the data does. The
//! engines' own scorecard (`savings.rs`, a better price plus the fee edge of Smart Maker, pairs,
//! router and TWAP, net of KERF's fee) is a different saving and keeps its own name.

use super::*;
use hl_core::cost::{maker_fee_saving, Fees};

impl Core {
    /// Books what one fill saved. Called once per fill the desk books (a fill seen again after a
    /// reconnect never reaches it), with the time the journal writes the fill at. A fill from before
    /// the session began (a stop-entry of an earlier session that fired while KERF was closed) is
    /// not in the session's journal range, so it is not in this figure either.
    pub(super) fn book_fee_savings(&mut self, fill: &Fill, notional: f64, at: u64) {
        if at < self.started_ms {
            return;
        }
        // the taker rate of the market now, as the audit asks the desk for it (`tca_markets`)
        let taker_rate = self.universe.get(&fill.coin).map(|m| m.fees.taker);
        self.stats.fee_savings.add(maker_fee_saving(
            !fill.crossed,
            notional,
            taker_rate,
            fill.fee.map(|fee| Fees::reported(fee, fill.builder_fee)),
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{read, Journal, JOURNAL_LIMIT};
    use crate::tca::{tca, FeeSavings, MarketFacts};
    use hl_core::cost::FillSaving;

    fn fill_of(coin: &str, tid: u64, cloid: Option<Cloid>, maker: bool, sz: u32) -> Fill {
        Fill {
            coin: coin.to_string(),
            oid: 1_000 + tid,
            cloid,
            tid,
            px: Decimal::from(100),
            sz: Decimal::from(sz),
            is_buy: tid.is_multiple_of(2),
            fee: Some(f64::from(sz) * 100.0 * if maker { 0.00015 } else { 0.00045 } + 0.05),
            builder_fee: Some(0.05),
            fee_base: None,
            crossed: !maker,
            time_ms: now_ms() + tid,
        }
    }

    /// The header's figure and the audit's figure for the session are one number: the core adds
    /// one up per booked fill, whatever order made the fill (each kind of task, a 1-click limit,
    /// an order of another app), the audit's session range carries it and the journal's own sum
    /// over the same fills gives the same dollars. A taker fill adds nothing.
    #[test]
    fn the_header_and_the_audit_are_one_figure_over_every_maker_fill() {
        let (mut core, _rx, mut ui) = offline_core(6);
        let dir = std::env::temp_dir().join(format!(
            "kerf-fee-savings-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-journal-test.jsonl");
        core.journal = Some(Journal::open(path.clone(), JOURNAL_LIMIT));
        let coin = core.universe.markets[0].coin.clone();
        let rate = core.universe.get(&coin).unwrap().fees.taker;
        // one fill from each kind of order: a Smart Maker, a pair's leg, a ladder rung, an iceberg
        // slice, a breakout entry, a TWAP slice, the router, a 1-click limit (engine id 0 is the
        // desk's own manual order), a plain resting limit, and an order of another app (no cloid)
        let makers: Vec<Option<Cloid>> = vec![
            Some(make_cloid(1, 0, 1)),
            Some(make_cloid(2, 1, 1)),
            Some(make_cloid(3, 0, 2)),
            Some(make_cloid(4, 0, 3)),
            Some(make_cloid(5, 0, 4)),
            Some(make_cloid(6, 0, 5)),
            Some(make_cloid(7, 2, 1)),
            Some(make_cloid(0, 0, 1)),
            Some(make_cloid(0, 0, 2)),
            None,
        ];
        let mut expected = 0.0;
        for (i, cloid) in makers.into_iter().enumerate() {
            let fill = fill_of(&coin, 10 + i as u64, cloid, true, 1 + i as u32);
            let notional = f64::from(1 + i as u32) * 100.0;
            let fees = fill.fee.map(|fee| Fees::reported(fee, fill.builder_fee));
            match maker_fee_saving(true, notional, Some(rate), fees) {
                FillSaving::Saved(usd) => expected += usd,
                other => panic!("a priced maker fill: {other:?}"),
            }
            core.route_fill(fill);
        }
        // takers add nothing
        core.route_fill(fill_of(&coin, 40, Some(make_cloid(1, 0, 9)), false, 3));
        core.route_fill(fill_of(&coin, 42, None, false, 2));
        // the same fill again (a reconnect) is booked once
        core.route_fill(fill_of(&coin, 10, Some(make_cloid(1, 0, 1)), true, 1));

        let session = core.stats.fee_savings;
        assert_eq!((session.priced, session.unpriced), (10, 0));
        assert!(
            (session.usd - expected).abs() < 1e-9,
            "{session:?} {expected}"
        );

        // the header: the state the page receives
        core.push_state(now_ms());
        let state = loop {
            let text = ui.try_recv().expect("a state message");
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["t"] == "state" {
                break value;
            }
        };
        // (the state message is assembled by `push_state`; the field is set beside the others)
        let header = state["session"]["fee_savings_usd"].as_f64().unwrap();
        // (serde_json's reader here may land an ulp away from the writer's number; the page's
        // JSON.parse reads it back exactly)
        assert!(
            (header - session.usd).abs() < 1e-12,
            "{header} {}",
            session.usd
        );

        // the card: the audit of the session, from the journal's fills, with the core's figure
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(data.fills.len(), 12);
        let facts = |c: &str| {
            core.universe.get(c).map(|m| MarketFacts {
                taker_rate: m.fees.taker,
                growth: m.growth_mode,
                spot: m.is_spot(),
            })
        };
        let from = core.started_ms;
        let report = tca(&data, "session", from, u64::MAX, &facts);
        // the journal's own sum over the same fills is the same dollars
        assert!(
            (report.fees.maker_saved_usd.unwrap() - session.usd).abs() < 1e-9,
            "{:?} {}",
            report.fees.maker_saved_usd,
            session.usd
        );
        let card = report.with_session_fee_savings(&session);
        // the very same number the state carries: the core's own running sum
        assert_eq!(card.fees.maker_saved_usd, session.value());
        assert_eq!(card.fees.maker_saved_usd, Some(session.usd));
        assert_eq!(card.fees.maker_unpriced_fills, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A taker-only session saved exactly nothing: 0 in the header and in the card. A maker fill on
    /// a market the desk does not know cannot be priced: the header and the card are both unknown
    /// (never one a number and the other a dash), and a mix gives the priced sum with the count of
    /// the unpriced.
    #[test]
    fn nothing_saved_and_nothing_known_read_the_same_in_the_header_and_the_card() {
        let (mut core, _rx, _ui) = offline_core(6);
        let coin = core.universe.markets[0].coin.clone();
        assert_eq!(core.stats.fee_savings.value(), Some(0.0), "no fill yet");
        core.route_fill(fill_of(&coin, 2, None, false, 4));
        core.route_fill(fill_of(&coin, 4, Some(make_cloid(1, 0, 1)), false, 1));
        assert_eq!(
            core.stats.fee_savings.value(),
            Some(0.0),
            "taker fills only: exactly zero"
        );
        let card = tca_of(FeeSavings::default());
        assert_eq!(card.fees.maker_saved_usd, Some(0.0));

        // a maker fill on a market nobody knows
        core.route_fill(fill_of("GHOST", 6, None, true, 2));
        assert_eq!(core.stats.fee_savings.value(), None, "unknown, not zero");
        assert_eq!(core.stats.fee_savings.unpriced, 1);
        let card = tca_of(core.stats.fee_savings);
        assert_eq!(card.fees.maker_saved_usd, None);
        assert_eq!(card.fees.maker_unpriced_fills, 1);

        // one that can be priced next to it
        core.route_fill(fill_of(&coin, 8, None, true, 3));
        let session = core.stats.fee_savings;
        assert_eq!((session.priced, session.unpriced), (1, 1));
        let card = tca_of(session);
        assert_eq!(card.fees.maker_saved_usd, session.value());
        assert!(card.fees.maker_saved_usd.is_some());
        assert_eq!(card.fees.maker_unpriced_fills, 1);
    }

    /// The audit of an empty journal with the core's figure laid over it.
    fn tca_of(session: FeeSavings) -> crate::tca::Tca {
        tca(
            &crate::journal::JournalData::default(),
            "session",
            0,
            1,
            &|_| None,
        )
        .with_session_fee_savings(&session)
    }

    /// A fill from before the session began is not in the session's journal range: not in the
    /// figure either.
    #[test]
    fn a_fill_from_before_the_session_is_not_in_it() {
        let (mut core, _rx, _ui) = offline_core(6);
        let coin = core.universe.markets[0].coin.clone();
        let mut old = fill_of(&coin, 2, None, true, 2);
        old.time_ms = core.started_ms - 60_000;
        core.route_fill(old);
        assert_eq!(core.stats.fee_savings, FeeSavings::default());
        core.route_fill(fill_of(&coin, 4, None, true, 2));
        assert_eq!(core.stats.fee_savings.priced, 1);
    }
}
