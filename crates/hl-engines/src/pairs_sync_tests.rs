// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use serde_json::json;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec(coin: &str, asset_id: u32, sz_decimals: u32) -> MarketSpec {
    MarketSpec {
        coin: coin.into(),
        asset_id,
        sz_decimals,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn book(coin: &str, bid: &str, ask: &str) -> L2Book {
    L2Book::from_wire(json!({
        "coin": coin, "time": 1,
        "levels": [[{"px": bid, "sz": "1000", "n": 1}], [{"px": ask, "sz": "1000", "n": 1}]]
    }))
    .unwrap()
}

fn config(kind: PairKind) -> PairConfig {
    PairConfig {
        kind,
        entry: PairEntry::Synchronized,
        leg_a: "xyz:NVDA".into(),
        leg_b: "ETH".into(),
        long_spread: true,
        usd_per_leg: 1_000.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        trigger_confirm_ms: 750,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        fee_a: hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard),
        fee_b: hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard),
        reprice_mode: RepriceMode::Modify,
        close_mode: CloseMode::Taker,
        maker_close_timeout_ms: 20_000,
        shield_enabled: true,
        funding_guard: None,
    }
}

/// Long 7.059 NVDA (mid 141.65) against short 0.5 ETH (mid 2000), entered synchronized.
fn pair() -> PairsEngine {
    PairsEngine::new(
        3,
        config(PairKind::Spread),
        spec("xyz:NVDA", 110_002, 3),
        spec("ETH", 1, 4),
        141.65,
        2_000.0,
        0,
    )
    .unwrap()
}

#[derive(Debug)]
struct Ioc {
    req_id: u64,
    coin: String,
    is_buy: bool,
    px: Decimal,
    sz: Decimal,
    reduce_only: bool,
    tag: u8,
    cloid: Cloid,
}

fn iocs(cmds: &[ExecCmd]) -> Vec<Ioc> {
    cmds.iter()
        .map(|cmd| match cmd {
            ExecCmd::Place {
                req_id,
                coin,
                is_buy,
                px,
                sz,
                tif: Tif::Ioc,
                reduce_only,
                cloid,
                ..
            } => Ioc {
                req_id: *req_id,
                coin: coin.clone(),
                is_buy: *is_buy,
                px: *px,
                sz: *sz,
                reduce_only: *reduce_only,
                tag: parse_cloid(cloid).unwrap().1,
                cloid: *cloid,
            },
            other => panic!("expected an IOC, got {other:?}"),
        })
        .collect()
}

fn answer(p: &mut PairsEngine, req_id: u64, result: ExecResult, at: u64) -> Vec<ExecCmd> {
    p.on_exec_result(req_id, result, Timing::default(), at)
}

fn filled(sz: &str, px: &str) -> ExecResult {
    ExecResult::Filled {
        oid: 900,
        total_sz: d(sz),
        avg_px: d(px),
    }
}

/// Both books: the two IOCs go out together. Returns (leg A's, leg B's).
fn sent(p: &mut PairsEngine) -> (Ioc, Ioc) {
    assert!(
        p.on_book(&book("ETH", "1999.5", "2000.5"), 1_000)
            .is_empty(),
        "nothing goes before both legs have a price"
    );
    let mut both = iocs(&p.on_book(&book("xyz:NVDA", "141.64", "141.66"), 1_000));
    assert_eq!(both.len(), 2, "{both:?}");
    let b = both.pop().unwrap();
    let a = both.pop().unwrap();
    (a, b)
}

#[test]
fn both_legs_go_out_in_one_step() {
    let mut p = pair();
    assert!(p.chase.is_terminal(), "leg A's passive chase never posts");
    let (a, b) = sent(&mut p);
    assert_eq!(
        (a.coin.as_str(), a.is_buy, a.sz, a.px, a.reduce_only, a.tag),
        (
            "xyz:NVDA",
            true,
            d("7.059"),
            d("141.81"),
            false,
            LEG_A_ENTRY_TAKER
        )
    );
    assert_eq!(
        (b.coin.as_str(), b.is_buy, b.sz, b.px, b.reduce_only, b.tag),
        ("ETH", false, d("0.5"), d("1997.5"), false, LEG_B_HEDGE)
    );
    assert_eq!(p.state(), PairState::Opening);
    assert!(answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100).is_empty());
    assert_eq!(p.state(), PairState::Opening, "leg A is not settled yet");
    assert!(answer(&mut p, a.req_id, filled("7.059", "141.66"), 1_120).is_empty());
    assert_eq!(p.state(), PairState::Open);
    let snapshot = p.snapshot();
    assert_eq!(
        (
            snapshot.leg_a.position.as_str(),
            snapshot.leg_b.position.as_str()
        ),
        ("7.059", "-0.5")
    );
    assert_eq!(snapshot.config.entry, PairEntry::Synchronized);
    // the fills bring the fees
    let fill = Fill {
        coin: "xyz:NVDA".into(),
        oid: 900,
        cloid: Some(a.cloid),
        tid: 1,
        px: d("141.66"),
        sz: d("7.059"),
        is_buy: true,
        fee: Some(0.45),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 1_120,
    };
    assert!(p.on_fill(&fill, 1_130).is_empty());
    assert!(p.snapshot().leg_a.fees_usd > 0.0);
    assert_eq!(
        p.snapshot().leg_a.position,
        "7.059",
        "a fill does not count twice"
    );
}

#[test]
fn what_leg_a_did_not_take_comes_off_leg_b() {
    for b_first in [true, false] {
        let mut p = pair();
        let (a, b) = sent(&mut p);
        let take_back = if b_first {
            assert!(answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100).is_empty());
            answer(&mut p, a.req_id, filled("3.53", "141.7"), 1_120)
        } else {
            assert!(answer(&mut p, a.req_id, filled("3.53", "141.7"), 1_100).is_empty());
            answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_120)
        };
        // 0.5 x 3.53 / 7.059 = 0.25003: leg B keeps 0.25, the other 0.25 is bought back
        let trim = iocs(&take_back);
        assert_eq!(trim.len(), 1, "{trim:?}");
        let trim = &trim[0];
        assert_eq!(
            (
                trim.coin.as_str(),
                trim.is_buy,
                trim.sz,
                trim.reduce_only,
                trim.tag
            ),
            ("ETH", true, d("0.25"), true, LEG_B_CLOSE),
            "b first {b_first}"
        );
        assert_eq!(p.state(), PairState::Opening);
        assert!(answer(&mut p, trim.req_id, filled("0.25", "2000.5"), 1_200).is_empty());
        assert_eq!(p.state(), PairState::Open);
        assert_eq!(p.snapshot().leg_b.position, "-0.25");
    }
}

/// The book of leg B has one side only when the entry's answers come: the excess is no crumb for want of a mid. With an
/// ask to buy from it is taken back at once; without one the pair is not "in place", and takes it back when there is one.
/// (It went on as an open pair, leg B far beyond leg A, and never looked at the excess again.)
#[test]
fn the_excess_of_leg_b_is_taken_back_with_one_side_of_its_book_missing() {
    let one_sided = |levels: serde_json::Value| {
        L2Book::from_wire(json!({ "coin": "ETH", "time": 2, "levels": levels })).unwrap()
    };
    let level = |px: &str| json!([{ "px": px, "sz": "1000", "n": 1 }]);
    for (levels, at_once) in [
        (json!([[], level("2000.5")]), true),
        (json!([level("1999.5"), []]), false),
    ] {
        let mut p = pair();
        let (a, b) = sent(&mut p);
        p.on_book(&one_sided(levels), 1_010);
        assert!(answer(&mut p, a.req_id, filled("3.5", "141.7"), 1_020).is_empty());
        let mut cmds = answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_030);
        if !at_once {
            assert!(cmds.is_empty(), "{cmds:?}");
            assert_eq!(p.state(), PairState::Opening);
            cmds = p.on_book(&book("ETH", "1999.5", "2000.5"), 1_500);
        }
        let back = iocs(&cmds);
        assert_eq!(back.len(), 1, "{back:?}");
        assert!(back[0].coin == "ETH" && back[0].is_buy && back[0].reduce_only);
        assert_eq!(back[0].sz, d("0.2521"), "0.5 less 3.5 / 7.059 of it");
        answer(&mut p, back[0].req_id, filled("0.2521", "2000.5"), 1_600);
        assert_eq!(p.state(), PairState::Open);
        assert_eq!(p.snapshot().leg_b.position, "-0.2479");
    }
}

#[test]
fn leg_a_takes_nothing_and_leg_b_is_taken_back() {
    let mut p = pair();
    let (a, b) = sent(&mut p);
    assert!(answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100).is_empty());
    let none = ExecResult::Rejected {
        kind: RejectKind::NoLiquidity,
        message: "Order could not immediately match against any resting orders.".into(),
    };
    let trim = iocs(&answer(&mut p, a.req_id, none, 1_120));
    assert_eq!((trim[0].sz, trim[0].reduce_only), (d("0.5"), true));
    // the take-back finds nothing at first: wider, and again
    let none = ExecResult::Rejected {
        kind: RejectKind::NoLiquidity,
        message: "no liquidity".into(),
    };
    let wider = iocs(&answer(&mut p, trim[0].req_id, none, 1_200));
    assert!(wider[0].px > trim[0].px, "{wider:?}");
    assert!(answer(&mut p, wider[0].req_id, filled("0.5", "2001"), 1_300).is_empty());
    assert_eq!(p.state(), PairState::Closed);
    assert_eq!(
        p.snapshot().reason,
        "synchronized entry: xyz:NVDA took nothing within 10 bps - leg B was taken back"
    );
}

#[test]
fn lost_answer_of_leg_a_is_settled_by_the_fill_that_covers_it() {
    let mut p = pair();
    let (a, b) = sent(&mut p);
    assert!(answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100).is_empty());
    assert!(answer(&mut p, a.req_id, ExecResult::transport("timed out"), 1_200).is_empty());
    assert_eq!(p.state(), PairState::Opening);
    let fill = Fill {
        coin: "xyz:NVDA".into(),
        oid: 900,
        cloid: Some(a.cloid),
        tid: 7,
        px: d("141.66"),
        sz: d("7.059"),
        is_buy: true,
        fee: Some(0.45),
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 1_050,
    };
    // nothing is taken back while leg A is unsettled, however fresh the fill stream says it is
    assert!(p.set_fills_watermark(9_000, 9_000).is_empty() && p.on_tick(9_100).is_empty());
    assert_eq!(p.state(), PairState::Opening);
    assert_eq!(p.unknown_orders(), [a.cloid]);
    assert!(p.on_fill(&fill, 9_200).is_empty());
    assert!(p.on_tick(9_300).is_empty());
    assert_eq!(p.state(), PairState::Open);
    assert_eq!(p.snapshot().leg_a.position, "7.059");
}

#[test]
fn close_during_the_entry_waits_for_both_answers() {
    let mut p = pair();
    let (a, b) = sent(&mut p);
    assert!(p.close("closed by user", None, 1_050).is_empty());
    assert_eq!(p.state(), PairState::Closing);
    assert!(answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100).is_empty());
    let closes = iocs(&answer(&mut p, a.req_id, filled("7.059", "141.66"), 1_120));
    assert_eq!(closes.len(), 2, "{closes:?}");
    assert!(closes.iter().all(|c| c.reduce_only));
    let sizes: Vec<(&str, Decimal)> = closes.iter().map(|c| (c.coin.as_str(), c.sz)).collect();
    assert_eq!(sizes, vec![("xyz:NVDA", d("7.059")), ("ETH", d("0.5"))]);
}

/// A pair that is over keeps the chart of its own life: it was drawn on for as long as it stayed in the list.
#[test]
fn a_pair_that_is_over_is_not_drawn_on() {
    let mut p = pair();
    let (a, b) = sent(&mut p);
    answer(&mut p, b.req_id, filled("0.5", "1999.5"), 1_100);
    answer(&mut p, a.req_id, filled("7.059", "141.66"), 1_120);
    for second in 2..=60 {
        p.on_tick(second * 1_000);
    }
    for order in iocs(&p.close("closed by user", None, 60_500)) {
        let (size, px) = if order.coin == "ETH" {
            ("0.5", "2000.5")
        } else {
            ("7.059", "141.60")
        };
        answer(&mut p, order.req_id, filled(size, px), 60_600);
    }
    assert!(p.is_terminal() && !p.holds_position(), "{}", p.reason);
    for second in 61..=2_000 {
        p.on_tick(second * 1_000);
    }
    let first = p.series.front().map(|s| s.t_ms).unwrap();
    let last = p.series.back().map(|s| s.t_ms).unwrap();
    assert!(first <= 2_000, "its beginning is gone: from {first}");
    assert!(last > 60_000 && last <= 62_000, "drawn on until {last}");
    assert!(p.series.back().unwrap().pnl_pct.is_some());
}

#[test]
fn nothing_goes_out_without_both_prices() {
    let mut p = pair();
    assert!(p
        .on_book(&book("ETH", "1999.5", "2000.5"), 1_000)
        .is_empty());
    assert!(p.on_tick(1_000 + HEDGE_BLOCKED_MAX_MS - 1).is_empty());
    assert!(p.on_tick(1_000 + HEDGE_BLOCKED_MAX_MS).is_empty());
    assert_eq!(p.state(), PairState::Failed);
    assert_eq!(
        p.snapshot().reason,
        "no price on xyz:NVDA for 10 s: the synchronized entry was not sent"
    );
}

#[test]
fn carry_is_entered_passively_only() {
    let mut cfg = config(PairKind::Carry);
    cfg.leg_a = "@107".into();
    cfg.leg_b = "HYPE".into();
    let mut spot = spec("@107", 10_107, 2);
    spot.spot = true;
    let error = PairsEngine::new(1, cfg, spot, spec("HYPE", 159, 2), 40.0, 40.0, 0)
        .err()
        .unwrap();
    assert!(
        error.contains("synchronized entry is for two perps"),
        "{error}"
    );
}
