// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The queue model on tapes made by hand: every number below can be checked on paper.

use super::*;
use crate::make_cloid;

fn cloid(n: u64) -> Cloid {
    make_cloid(9, 0, n)
}

/// A book with `bid` x `bid_sz` over `ask` x `ask_sz` and a second level on each side.
fn book(bid: i64, bid_sz: i64, ask: i64, ask_sz: i64) -> Book {
    Book {
        bids: vec![(bid, bid_sz), (bid - 1, 50)],
        asks: vec![(ask, ask_sz), (ask + 1, 50)],
    }
}

fn exchange(model: CancelModel) -> Exchange {
    let mut ex = Exchange::new(model, 20);
    ex.on_book(book(100, 10, 102, 10), 1_000);
    ex
}

#[test]
fn an_order_stands_behind_what_is_shown_when_it_arrives() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 4, cloid(1), 1_100).unwrap();
    let order = ex.order(oid).unwrap();
    assert_eq!((order.ahead, order.behind, order.left), (10, 0, 4));
    assert_eq!(order.ahead_at_arrival, 10);
    // a level that is not shown yet has nothing ahead of us; one above the best bid is ours alone
    let empty = ex.place(true, 98, 1, cloid(2), 1_100).unwrap();
    assert_eq!(ex.order(empty).unwrap().ahead, 0);
    let top = ex.place(true, 101, 1, cloid(3), 1_100).unwrap();
    assert_eq!(ex.order(top).unwrap().ahead, 0);
    // a second order of ours at the same price stands behind the first as well
    let second = ex.place(true, 100, 2, cloid(4), 1_100).unwrap();
    assert_eq!(ex.order(second).unwrap().ahead, 14);
}

#[test]
fn prints_at_the_price_eat_the_queue_before_they_reach_us() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
    // a seller of 4 at our price: 6 of the 10 ahead are left, nothing for us
    assert!(ex.on_trade(100, 4, false, 1_200).is_empty());
    assert_eq!(ex.order(oid).unwrap().ahead, 6);
    // 6 more empty the queue exactly: still nothing
    assert!(ex.on_trade(100, 6, false, 1_300).is_empty());
    assert_eq!(ex.order(oid).unwrap().ahead, 0);
    // the next print is ours: 1 of 3
    let fills = ex.on_trade(100, 1, false, 1_400);
    assert_eq!(fills.len(), 1);
    assert_eq!((fills[0].px, fills[0].sz, fills[0].done), (100, 1, false));
    assert_eq!(fills[0].kind, FillKind::Queue);
    assert_eq!(fills[0].arrived_ms, 1_100);
    // a print that clears the rest: 2 of 5, the order is done and gone
    let fills = ex.on_trade(100, 5, false, 1_500);
    assert_eq!((fills[0].sz, fills[0].done), (2, true));
    assert!(ex.order(oid).is_none());
}

#[test]
fn a_print_that_spills_over_fills_only_what_is_left_after_the_queue() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 5, cloid(1), 1_100).unwrap();
    let fills = ex.on_trade(100, 12, false, 1_200);
    // 10 ahead, 2 for us
    assert_eq!((fills[0].sz, fills[0].done), (2, false));
    assert_eq!(ex.order(oid).unwrap().left, 3);
    // the same side of the tape the other way round does nothing: a buyer takes asks
    assert!(ex.on_trade(100, 50, true, 1_300).is_empty());
}

#[test]
fn a_print_through_the_price_fills_what_is_left() {
    let mut ex = exchange(CancelModel::Proportional);
    let buy = ex.place(true, 100, 7, cloid(1), 1_100).unwrap();
    let sell = ex.place(false, 103, 6, cloid(2), 1_100).unwrap();
    // a seller down at 99: everything above it was taken first, ours included, at our price
    let fills = ex.on_trade(99, 1, false, 1_200);
    assert_eq!(fills.len(), 1);
    assert_eq!((fills[0].oid, fills[0].px, fills[0].sz), (buy, 100, 7));
    assert_eq!(fills[0].kind, FillKind::Through);
    assert!(ex.order(buy).is_none());
    // a buyer up at 104 takes our ask the same way
    let fills = ex.on_trade(104, 1, true, 1_300);
    assert_eq!((fills[0].oid, fills[0].px, fills[0].sz), (sell, 103, 6));
}

#[test]
fn a_book_that_moves_through_the_order_fills_it() {
    let mut ex = exchange(CancelModel::Proportional);
    let buy = ex.place(true, 100, 4, cloid(1), 1_100).unwrap();
    // the market sold off: its best ask is under our bid
    let fills = ex.on_book(book(98, 5, 99, 5), 1_200);
    assert_eq!(fills.len(), 1);
    assert_eq!((fills[0].oid, fills[0].px, fills[0].sz), (buy, 100, 4));
    assert_eq!(fills[0].kind, FillKind::BookThrough);
    assert!(fills[0].done);
    // the same for a sell order and a book that rose through it
    let mut ex = exchange(CancelModel::Proportional);
    let sell = ex.place(false, 101, 2, cloid(2), 1_100).unwrap();
    let fills = ex.on_book(book(102, 5, 103, 5), 1_200);
    assert_eq!((fills[0].oid, fills[0].px, fills[0].sz), (sell, 101, 2));
    // a book that has merely moved away does not fill it
    let mut ex = exchange(CancelModel::Proportional);
    ex.place(true, 100, 4, cloid(3), 1_100).unwrap();
    assert!(ex.on_book(book(103, 5, 104, 5), 1_200).is_empty());
    assert_eq!(ex.orders().count(), 1);
}

#[test]
fn post_only_refuses_what_would_cross_on_arrival() {
    let mut ex = exchange(CancelModel::Proportional);
    assert_eq!(
        ex.place(true, 102, 1, cloid(1), 1_100),
        Err(PlaceError::WouldCross {
            bid: Some(100),
            ask: Some(102)
        })
    );
    assert!(ex.place(true, 103, 1, cloid(1), 1_100).is_err());
    assert!(ex.place(false, 100, 1, cloid(2), 1_100).is_err());
    assert!(ex.place(true, 101, 1, cloid(3), 1_100).is_ok());
    assert!(ex.place(false, 101, 1, cloid(4), 1_100).is_ok());
    // no book, no order; nothing is placed at zero
    let mut bare = Exchange::new(CancelModel::Proportional, 20);
    assert_eq!(
        bare.place(true, 100, 1, cloid(5), 0),
        Err(PlaceError::NoBook)
    );
    assert!(matches!(
        ex.place(true, 0, 1, cloid(6), 1_100),
        Err(PlaceError::Invalid(_))
    ));
    assert!(matches!(
        ex.place(true, 99, 0, cloid(7), 1_100),
        Err(PlaceError::Invalid(_))
    ));
}

/// 10 ahead, 4 more join behind us, then 7 leave without a trade: each model takes them from
/// somewhere else, and none of them takes more than was there.
#[test]
fn cancellations_are_split_by_the_model() {
    let cases = [
        (CancelModel::Proportional, 5, 2),
        (CancelModel::Pessimistic, 7, 0),
        (CancelModel::Optimistic, 3, 4),
    ];
    for (model, ahead, behind) in cases {
        let mut ex = exchange(model);
        let oid = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
        // 4 new orders at our price, behind us
        ex.on_book(book(100, 14, 102, 10), 1_200);
        let order = ex.order(oid).unwrap();
        assert_eq!((order.ahead, order.behind), (10, 4), "{model:?}");
        // 7 leave: the level shows 7
        ex.on_book(book(100, 7, 102, 10), 1_300);
        let order = ex.order(oid).unwrap();
        assert_eq!((order.ahead, order.behind), (ahead, behind), "{model:?}");
        assert_eq!(order.ahead + order.behind, 7, "{model:?}");
    }
}

#[test]
fn the_default_model_is_never_the_optimistic_one() {
    assert_eq!(CancelModel::default(), CancelModel::Proportional);
    for name in ["proportional", "pessimistic", "optimistic"] {
        assert_eq!(CancelModel::parse(name).unwrap().name(), name);
    }
    assert_eq!(CancelModel::parse("fast"), None);
    // 10 leave of 10 ahead and 6 behind: the optimistic model moves us to the front, the
    // pessimistic one only as far as nothing behind us is left to cancel, the default in between
    for (model, front) in [
        (CancelModel::Optimistic, 0),
        (CancelModel::Pessimistic, 6),
        (CancelModel::Proportional, 4),
    ] {
        let mut ex = exchange(model);
        let oid = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
        ex.on_book(book(100, 16, 102, 10), 1_200); // 6 behind
        ex.on_book(book(100, 6, 102, 10), 1_300); // 10 leave
        let order = ex.order(oid).unwrap();
        assert_eq!(order.ahead, front, "{model:?}");
        assert_eq!(order.ahead + order.behind, 6, "{model:?}");
    }
}

#[test]
fn a_level_that_shrinks_by_its_trades_is_no_cancellation() {
    // the print is applied first, then the book that shows its effect: nothing more is taken
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
    ex.on_trade(100, 4, false, 1_200);
    assert_eq!(ex.order(oid).unwrap().ahead, 6);
    ex.on_book(book(100, 6, 102, 10), 1_200);
    assert_eq!(
        ex.order(oid).unwrap().ahead,
        6,
        "the 4 that traded are not canceled again"
    );
}

#[test]
fn a_cancel_races_a_fill_and_loses() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 2, cloid(1), 1_100).unwrap();
    ex.on_trade(100, 12, false, 1_200); // 10 ahead, then our 2
    assert!(ex.order(oid).is_none());
    assert_eq!(
        ex.cancel(oid),
        None,
        "the order filled before the cancel arrived"
    );
    // and a modify of it is the same lost race
    assert_eq!(
        ex.modify(oid, 99, 2, cloid(2), 1_300),
        Err(ModifyError::Missing)
    );
}

#[test]
fn a_modify_goes_to_the_back_of_the_queue_and_a_crossing_one_takes_the_old_one_along() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
    ex.on_trade(100, 8, false, 1_200);
    assert_eq!(ex.order(oid).unwrap().ahead, 2);
    // 7 orders join behind us: the level shows 9
    ex.on_book(book(100, 9, 102, 10), 1_250);
    let order = ex.order(oid).unwrap();
    assert_eq!((order.ahead, order.behind), (2, 7));
    // the same price again: the whole shown size is ahead of the new order
    let (new, old) = ex.modify(oid, 100, 3, cloid(2), 1_300).unwrap();
    assert_eq!((old.oid, old.ahead), (oid, 2));
    assert_eq!(ex.order(new).unwrap().ahead, 9);
    assert!(ex.order(oid).is_none());
    // a replacement that would cross is refused, and the order it was to replace is gone
    let Err(ModifyError::Refused { why, gone }) = ex.modify(new, 102, 3, cloid(3), 1_400) else {
        panic!("a post-only order across the book was taken");
    };
    assert_eq!(
        why,
        PlaceError::WouldCross {
            bid: Some(100),
            ask: Some(102)
        }
    );
    assert_eq!(gone.map(|o| (o.oid, o.left)), Some((new, 3)));
    assert!(ex.order(new).is_none());
    // taking an order off moves the ones of ours behind it up by what it had left
    let mut ex = exchange(CancelModel::Proportional);
    let first = ex.place(true, 100, 3, cloid(4), 1_100).unwrap();
    let second = ex.place(true, 100, 2, cloid(5), 1_100).unwrap();
    assert_eq!(ex.order(second).unwrap().ahead, 13);
    ex.cancel(first).unwrap();
    assert_eq!(ex.order(second).unwrap().ahead, 10);
}

/// Levels deeper than the recording shows are not observable: nothing is read into their absence.
#[test]
fn a_level_beyond_the_window_is_not_read_as_empty() {
    let bids: Vec<(i64, i64)> = (0..3).map(|i| (100 - i, 10)).collect();
    let asks: Vec<(i64, i64)> = (0..3).map(|i| (103 + i, 10)).collect();
    let mut ex = Exchange::new(CancelModel::Proportional, 3);
    ex.on_book(
        Book {
            bids: bids.clone(),
            asks: asks.clone(),
        },
        1_000,
    );
    // 95 is under the third level: its queue is unknown, the last level shown stands in for it
    let deep = ex.place(true, 95, 1, cloid(1), 1_100).unwrap();
    assert_eq!(ex.order(deep).unwrap().ahead, 10);
    // the book keeps showing three levels: nothing about 95 changes
    ex.on_book(Book { bids, asks }, 1_200);
    let order = ex.order(deep).unwrap();
    assert_eq!((order.ahead, order.behind), (10, 0));
    // a thin book that shows fewer levels than the window shows all of them: an absent level
    // is an empty one
    let mut thin = Exchange::new(CancelModel::Proportional, 20);
    thin.on_book(book(100, 10, 102, 10), 1_000);
    let oid = thin.place(true, 99, 1, cloid(2), 1_100).unwrap();
    assert_eq!(thin.order(oid).unwrap().ahead, 50);
    thin.on_book(
        Book {
            bids: vec![(100, 10)],
            asks: vec![(102, 10)],
        },
        1_200,
    );
    assert_eq!(
        thin.order(oid).unwrap().ahead,
        0,
        "the level emptied: nobody is ahead"
    );
}

/// The fill model the report's `SIZE FILLED` note states: partial at the order's price (only what
/// reaches the order past the queue ahead), whole through it (what is left, whatever the print).
#[test]
fn fills_are_partial_at_the_price_and_whole_through_it() {
    let mut ex = exchange(CancelModel::Proportional);
    let oid = ex.place(true, 100, 5, cloid(1), 1_100).unwrap();
    // 10 ahead: a print of 11 at the price gives the order 1 of its 5, not the whole of it
    let fills = ex.on_trade(100, 11, false, 1_200);
    assert_eq!(
        (fills[0].sz, fills[0].done, fills[0].kind),
        (1, false, FillKind::Queue)
    );
    assert_eq!(ex.order(oid).unwrap().left, 4);
    // a print of size 1 down through the price fills all that is left at once
    let fills = ex.on_trade(99, 1, false, 1_300);
    assert_eq!(
        (fills[0].sz, fills[0].done, fills[0].kind),
        (4, true, FillKind::Through)
    );
    assert_eq!(fills[0].filled_total, 5);
    assert!(ex.order(oid).is_none());
}

/// The unseen size: only trades use it up, a book that thins does not, and it is off by default.
#[test]
fn the_unseen_size_must_trade_before_our_order() {
    let mut ex = exchange(CancelModel::Proportional).with_unseen(0.5, 0.2);
    let join = ex.place(true, 100, 3, cloid(1), 1_100).unwrap();
    let shown = ex.order(join).unwrap().ahead;
    assert_eq!(ex.order(join).unwrap().unseen, shown / 2);
    // the level thins to nothing shown: the unseen part stays
    ex.on_book(book(100, 1, 102, 10), 1_200);
    let order = ex.order(join).unwrap();
    assert_eq!((order.ahead, order.unseen), (1, shown / 2));
    assert!(ex.on_trade(100, 1 + shown / 2, false, 1_300).is_empty());
    let fills = ex.on_trade(100, 2, false, 1_400);
    assert_eq!((fills.len(), fills[0].sz), (1, 2));
    // inside the spread: a part of the best level
    let inside = ex.place(true, 101, 3, cloid(2), 1_500).unwrap();
    assert_eq!(ex.order(inside).unwrap().unseen, 0); // 0.2 of 1 lot
    ex.on_book(book(100, 10, 102, 10), 1_600);
    let (inside, _) = ex.modify(inside, 101, 3, cloid(3), 1_700).unwrap();
    assert_eq!(ex.order(inside).unwrap().unseen, 2);
    // a print through the price fills at once, as before
    assert_eq!(ex.on_trade(99, 1, false, 1_800).last().unwrap().sz, 3);
}

/// Fills by size: a large order takes what came through its price and no more, and the size that
/// stays across it is counted once.
#[test]
fn a_large_order_fills_by_the_size_that_came_through() {
    let mut whole = exchange(CancelModel::Proportional);
    whole.place(true, 101, 40, cloid(1), 1_100).unwrap();
    assert_eq!(whole.on_trade(100, 3, false, 1_200)[0].sz, 40);

    let mut ex = exchange(CancelModel::Proportional).with_fills_by_size(true);
    let oid = ex.place(true, 101, 40, cloid(1), 1_100).unwrap();
    assert_eq!(ex.on_trade(100, 3, false, 1_200)[0].sz, 3);
    // asks of 10 at our price: 10, then nothing while they stay, then only what is added
    assert_eq!(ex.on_book(book(99, 10, 101, 10), 1_300)[0].sz, 10);
    assert!(ex.on_book(book(99, 10, 101, 10), 1_400).is_empty());
    assert_eq!(ex.on_book(book(99, 10, 101, 12), 1_500)[0].sz, 2);
    // the book leaves and comes back: new size
    assert!(ex.on_book(book(99, 10, 102, 10), 1_600).is_empty());
    assert_eq!(ex.on_book(book(99, 10, 101, 5), 1_700)[0].sz, 5);
    assert_eq!(ex.order(oid).unwrap().left, 20);
}

/// Order-by-order data: our place in the queue is known, so only a print that reaches an order
/// behind us (or goes through our price) fills, and by its own size.
#[test]
fn an_alo_priority_stands_in_front_of_the_orders_younger_than_its_window() {
    let place = |outbid| {
        let mut ex = Exchange::new(CancelModel::Proportional, 20)
            .with_exact(ExactQueue::Prints)
            .with_alo_priority(outbid);
        for (oid, sz, t) in [(1, 10, 1_000), (2, 5, 1_500), (3, 3, 1_800)] {
            ex.on_rest(oid, true, 100, sz, t);
        }
        ex.on_rest(4, false, 103, 9, 1_850);
        ex.on_book(book(100, 18, 103, 9), 1_850);
        let ours = ex.place(true, 100, 4, cloid(1), 1_900).unwrap();
        let ahead = ex.order(ours).unwrap().ahead_at_arrival;
        // the order that came 100 ms before ours is hit: only an outbid one is behind us
        (ahead, !ex.on_print(100, 3, false, 3, 1_950).is_empty())
    };
    assert_eq!(place(0), (18, false));
    // order 2 is exactly 400 ms old: its place is locked
    assert_eq!(place(400), (15, true));
    assert_eq!(place(401), (10, true));
}

#[test]
fn the_exact_queue_fills_behind_the_orders_ahead() {
    let at = |crossing| {
        let mut ex = Exchange::new(CancelModel::Proportional, 20).with_exact(crossing);
        for (oid, buy, px, sz) in [(1, true, 100, 10), (2, true, 100, 5), (3, false, 103, 9)] {
            assert!(ex.on_rest(oid, buy, px, sz, 1_000).is_empty());
        }
        ex.on_book(book(100, 15, 103, 9), 1_000);
        ex
    };
    let mut ex = at(ExactQueue::Prints);
    let ours = ex.place(true, 100, 4, cloid(1), 1_100).unwrap();
    assert_eq!(ex.order(ours).unwrap().ahead_at_arrival, 15);
    ex.on_rest(4, true, 100, 7, 1_200);
    // the order in front is canceled, the next one is hit: still ahead of us
    ex.on_rest(1, true, 100, 0, 1_300);
    assert!(ex.on_print(100, 5, false, 2, 1_400).is_empty());
    ex.on_rest(2, true, 100, 0, 1_400);
    // a print that filled the one behind us would have met us first
    let fills = ex.on_print(100, 3, false, 4, 1_500);
    assert_eq!(
        (fills[0].sz, fills[0].kind, fills[0].done),
        (3, FillKind::Queue, false)
    );
    // through our price: no more than the print
    let fills = ex.on_print(99, 1, false, 77, 1_600);
    assert_eq!(
        (fills[0].sz, fills[0].kind, fills[0].px),
        (1, FillKind::Through, 100)
    );
    assert!(ex.order(ours).is_none());
    // an order that comes to rest across ours
    for (queue, filled) in [(ExactQueue::Prints, 0), (ExactQueue::Crossing, 2)] {
        let mut ex = at(queue);
        ex.place(true, 102, 4, cloid(2), 1_100).unwrap();
        let fills = ex.on_rest(9, false, 101, 2, 1_200);
        assert_eq!(fills.iter().map(|f| f.sz).sum::<i64>(), filled, "{queue:?}");
        // post-only is judged by every order, not by the last book shown
        assert!(matches!(
            ex.place(true, 101, 1, cloid(3), 1_300),
            Err(PlaceError::WouldCross { ask: Some(101), .. })
        ));
    }
}
