// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "ETH".into(),
        asset_id: 1,
        sz_decimals: 3,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn book() -> L2Book {
    L2Book {
        coin: "ETH".into(),
        time_ms: 1,
        bids: vec![hl_core::book::Level {
            px: d("3000.0"),
            sz: d("10"),
            n: 1,
        }],
        asks: vec![hl_core::book::Level {
            px: d("3000.5"),
            sz: d("10"),
            n: 1,
        }],
    }
}

/// (req_id, is_buy, px, sz, reduce_only, cloid) of the one placement.
fn order(cmds: &[ExecCmd]) -> (u64, bool, Decimal, Decimal, bool, Cloid) {
    match cmds {
        [ExecCmd::Place {
            req_id,
            is_buy,
            px,
            sz,
            tif: Tif::Ioc,
            reduce_only,
            cloid,
            ..
        }] => (*req_id, *is_buy, *px, *sz, *reduce_only, *cloid),
        other => panic!("{other:?}"),
    }
}

fn filled(sz: &str) -> ExecResult {
    ExecResult::Filled {
        oid: 1,
        total_sz: d(sz),
        avg_px: d("3000"),
    }
}

fn fill_of(cloid: Cloid, sz: &str, tid: u64) -> Fill {
    Fill {
        coin: "ETH".into(),
        oid: 1,
        cloid: Some(cloid),
        tid,
        px: d("3000"),
        sz: d(sz),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

#[test]
fn a_long_becomes_a_short_of_the_same_size() {
    let (mut rev, cmds) = Reverse::new(1, spec(), d("0.5"), &book(), 50.0, 0).unwrap();
    let (req, is_buy, px, sz, reduce_only, _) = order(&cmds);
    assert!(!is_buy && reduce_only, "the close sells reduce-only");
    assert_eq!((px, sz), (d("2985.0"), d("0.5")), "50 bps under the bid");
    let open = rev.on_exec_result(req, filled("0.5"), Timing::default(), 10);
    let (req, is_buy, px, sz, reduce_only, _) = order(&open);
    assert!(!is_buy && !reduce_only, "the open sells, not reduce-only");
    assert_eq!((px, sz), (d("2985.0"), d("0.5")));
    assert!(rev
        .on_exec_result(req, filled("0.5"), Timing::default(), 20)
        .is_empty());
    assert_eq!(rev.state(), ReverseState::Done);
    assert_eq!(rev.opened(), d("-0.5"));
    assert!(rev.snapshot().reason.contains("now short 0.5"));
}

#[test]
fn a_short_becomes_a_long_buying_above_the_ask() {
    let (mut rev, cmds) = Reverse::new(2, spec(), d("-0.2"), &book(), 20.0, 0).unwrap();
    let (req, is_buy, px, _, reduce_only, _) = order(&cmds);
    assert!(is_buy && reduce_only);
    assert_eq!(
        px,
        d("3006.5"),
        "20 bps over the ask, rounded down to the grid"
    );
    let (_, is_buy, _, sz, reduce_only, _) =
        order(&rev.on_exec_result(req, filled("0.2"), Timing::default(), 1));
    assert!(is_buy && !reduce_only);
    assert_eq!(sz, d("0.2"));
}

#[test]
fn only_what_closed_is_reversed() {
    let (mut rev, cmds) = Reverse::new(3, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    let (req, _, _, sz, _, _) =
        order(&rev.on_exec_result(req, filled("0.4"), Timing::default(), 1));
    assert_eq!(sz, d("0.4"), "a partial close reverses its part");
    rev.on_exec_result(req, filled("0.1"), Timing::default(), 2);
    assert_eq!((rev.state(), rev.opened()), (ReverseState::Done, d("-0.1")));
    assert!(rev.snapshot().reason.contains("opened short 0.1 of it"));
}

#[test]
fn a_close_that_found_nothing_opens_nothing() {
    let (mut rev, cmds) = Reverse::new(4, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    let none =
        ExecResult::rejected("Order could not immediately match against any resting orders.");
    assert!(rev
        .on_exec_result(req, none, Timing::default(), 1)
        .is_empty());
    assert_eq!(rev.state(), ReverseState::Failed);
    assert!(rev.snapshot().reason.contains("as it was"));
    assert!(rev.on_tick(10_000).is_empty());
}

#[test]
fn a_lost_close_answer_is_settled_from_its_fills() {
    let (mut rev, cmds) = Reverse::new(5, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, _, _, _, _, cloid) = order(&cmds);
    assert!(rev
        .on_exec_result(
            req,
            ExecResult::transport("timeout"),
            Timing::default(),
            100
        )
        .is_empty());
    rev.on_fill(&fill_of(cloid, "0.6", 1), 200);
    rev.on_fill(&fill_of(cloid, "0.6", 1), 210);
    assert!(
        rev.on_tick(100 + SETTLE_MS - 1).is_empty(),
        "the fills get their time"
    );
    let (_, _, _, sz, _, _) = order(&rev.on_tick(100 + SETTLE_MS));
    assert_eq!(sz, d("0.6"), "the fills seen, each trade once");
    // the answer arriving after the settling changes nothing
    assert!(rev
        .on_exec_result(req, filled("1"), Timing::default(), 5_000)
        .is_empty());
}

#[test]
fn a_lost_open_answer_is_settled_from_its_fills() {
    let (mut rev, cmds) = Reverse::new(6, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    let (req, _, _, _, _, cloid) =
        order(&rev.on_exec_result(req, filled("1"), Timing::default(), 1));
    rev.on_exec_result(req, ExecResult::transport("timeout"), Timing::default(), 2);
    rev.on_fill(&fill_of(cloid, "1", 7), 3);
    rev.on_tick(2 + SETTLE_MS);
    assert_eq!((rev.state(), rev.opened()), (ReverseState::Done, d("-1")));
}

/// No answer and no fill seen: the exchange is asked, and nothing is said to be flat before it told.
#[test]
fn an_open_nobody_told_of_is_not_called_flat() {
    let opening = || {
        let (mut rev, cmds) = Reverse::new(8, spec(), d("1"), &book(), 50.0, 0).unwrap();
        let (req, ..) = order(&cmds);
        let (req, _, _, _, _, cloid) =
            order(&rev.on_exec_result(req, filled("1"), Timing::default(), 1));
        rev.on_exec_result(req, ExecResult::transport("timeout"), Timing::default(), 2);
        rev.on_tick(2 + SETTLE_MS);
        assert_eq!(rev.state(), ReverseState::Opening, "nothing is known yet");
        assert_eq!(rev.unknown_orders(), vec![cloid]);
        (rev, cloid)
    };
    let (mut rev, cloid) = opening();
    rev.on_order_final(&cloid, d("1"), 6_000);
    assert_eq!((rev.state(), rev.opened()), (ReverseState::Done, d("-1")));
    assert!(rev.unknown_orders().is_empty());
    let (mut rev, _) = opening();
    rev.on_tick(2 + OPEN_WORD_MS);
    let snap = rev.snapshot();
    assert_eq!(snap.state, ReverseState::Failed);
    assert!(snap.reason.contains("may have filled") && !snap.reason.contains("flat now"));
}

/// The same for the close: the opposite order follows the exchange's word, and none follows silence.
#[test]
fn a_close_nobody_told_of_waits_for_the_word_of_the_exchange() {
    let closing = || {
        let (mut rev, cmds) = Reverse::new(9, spec(), d("1"), &book(), 50.0, 0).unwrap();
        let (req, _, _, _, _, cloid) = order(&cmds);
        rev.on_exec_result(req, ExecResult::transport("timeout"), Timing::default(), 1);
        assert!(rev.on_tick(1 + SETTLE_MS).is_empty());
        assert_eq!(rev.state(), ReverseState::Closing);
        (rev, cloid)
    };
    let (mut rev, cloid) = closing();
    let (_, _, _, sz, _, _) = order(&rev.on_order_final(&cloid, d("1"), 4_000));
    assert_eq!(sz, d("1"));
    let (mut rev, _) = closing();
    assert!(rev.on_tick(1 + CLOSE_WORD_MS).is_empty());
    assert_eq!(rev.state(), ReverseState::Failed);
}

#[test]
fn a_refused_open_leaves_the_account_flat_and_says_so() {
    let (mut rev, cmds) = Reverse::new(7, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    let (req, ..) = order(&rev.on_exec_result(req, filled("1"), Timing::default(), 1));
    let refused = ExecResult::rejected("Insufficient margin to place order.");
    rev.on_exec_result(req, refused, Timing::default(), 2);
    let snap = rev.snapshot();
    assert_eq!(snap.state, ReverseState::Failed);
    assert!(snap.reason.contains("flat now") && snap.reason.contains("Insufficient margin"));
    assert_eq!(rev.opened(), Decimal::ZERO);
}

#[test]
fn an_abort_while_closing_sends_no_opposite_order() {
    let (mut rev, cmds) = Reverse::new(10, spec(), d("1"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    rev.abort("FLATTEN ALL", 1);
    assert!(rev
        .on_exec_result(req, filled("1"), Timing::default(), 2)
        .is_empty());
    assert_eq!(rev.state(), ReverseState::Failed);
    assert!(rev.snapshot().reason.contains("FLATTEN ALL"));
}

#[test]
fn dust_is_closed_but_not_reopened() {
    // 0.003 at 3000 is $9: closable (reduce-only), not openable
    let (mut rev, cmds) = Reverse::new(8, spec(), d("0.003"), &book(), 50.0, 0).unwrap();
    let (req, ..) = order(&cmds);
    assert!(rev
        .on_exec_result(req, filled("0.003"), Timing::default(), 1)
        .is_empty());
    let snap = rev.snapshot();
    assert_eq!(snap.state, ReverseState::Done);
    assert!(snap.reason.contains("under the $10 minimum"));
}

#[test]
fn what_cannot_be_reversed_is_refused() {
    assert!(Reverse::new(9, spec(), Decimal::ZERO, &book(), 50.0, 0).is_err());
    assert!(Reverse::new(9, spec(), d("1"), &book(), 0.0, 0).is_err());
    assert!(Reverse::new(9, spec(), d("1"), &book(), 900.0, 0).is_err());
    let spot = MarketSpec {
        spot: true,
        ..spec()
    };
    assert!(Reverse::new(9, spot, d("1"), &book(), 50.0, 0).is_err());
    let empty = L2Book {
        bids: Vec::new(),
        ..book()
    };
    assert!(
        Reverse::new(9, spec(), d("1"), &empty, 50.0, 0).is_err(),
        "a long needs bids"
    );
}
