// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::fuzz_tests::{scale, Rng};
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn cfg(px: &str, total: &str, display: &str) -> IcebergConfig {
    IcebergConfig {
        coin: "xyz:NVDA".into(),
        is_buy: true,
        px: d(px),
        total_sz: d(total),
        display_sz: d(display),
        variance_pct: 0.0,
        tif: Tif::Alo,
        reduce_only: false,
    }
}

/// The one placement among `cmds`: (req_id, size, cloid).
fn placed(cmds: &[ExecCmd]) -> (u64, Decimal, Cloid) {
    let places: Vec<_> = cmds
        .iter()
        .filter_map(|c| match c {
            ExecCmd::Place {
                req_id, sz, cloid, ..
            } => Some((*req_id, *sz, *cloid)),
            _ => None,
        })
        .collect();
    assert_eq!(places.len(), 1, "{cmds:?}");
    places[0]
}

fn fill_of(cloid: Cloid, sz: Decimal, tid: u64) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 1,
        cloid: Some(cloid),
        tid,
        px: d("100"),
        sz,
        is_buy: true,
        fee: Some(0.0),
        builder_fee: Some(0.0),
        fee_base: None,
        crossed: false,
        time_ms: 0,
    }
}

/// Rests the slice, fills it in full, delivers its final status; returns the next commands.
fn fill_slice(
    ice: &mut Iceberg,
    req: u64,
    sz: Decimal,
    cloid: Cloid,
    tid: u64,
    now: u64,
) -> Vec<ExecCmd> {
    assert!(ice
        .on_exec_result(
            req,
            ExecResult::Resting { oid: tid },
            Timing::default(),
            now
        )
        .is_empty());
    let mut out = ice.on_fill(&fill_of(cloid, sz, tid), now + 1);
    out.extend(ice.on_order_final(&cloid, sz, now + 2));
    out
}

/// A read of the open orders asked while a slice is on its way does not have it: only a slice the
/// exchange said rests may be found missing.
#[test]
fn a_slice_on_its_way_is_not_one_that_rests() {
    let (mut ice, cmds) = Iceberg::new(1, cfg("100", "10", "3"), spec(), 0).unwrap();
    let (req, sz, cloid) = placed(&cmds);
    assert!(ice.resting_cloids().is_empty());
    ice.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 5);
    assert_eq!(ice.resting_cloids(), [cloid]);
    // filled, it is off the book; the next one is on its way
    let cmds = ice.on_fill(&fill_of(cloid, sz, 1), 10);
    let mut cmds = cmds;
    cmds.extend(ice.on_order_final(&cloid, sz, 11));
    let (_, _, next) = placed(&cmds);
    assert_ne!(next, cloid);
    assert!(ice.resting_cloids().is_empty());
}

#[test]
fn slices_refill_until_the_total() {
    let (mut ice, cmds) = Iceberg::new(1, cfg("100", "10", "3"), spec(), 0).unwrap();
    let mut sizes = Vec::new();
    let mut cmds = cmds;
    let mut tid = 1;
    while !ice.is_terminal() {
        let (req, sz, cloid) = placed(&cmds);
        sizes.push(sz);
        cmds = fill_slice(&mut ice, req, sz, cloid, tid, tid * 10);
        tid += 1;
    }
    assert_eq!(sizes, [d("3"), d("3"), d("3"), d("1")]);
    let snap = ice.snapshot();
    assert_eq!(
        (snap.state, snap.filled_sz.as_str()),
        (IcebergState::Filled, "10")
    );
    assert_eq!(snap.slices_done, 4);
}

#[test]
fn a_remainder_below_the_minimum_joins_the_slice_before() {
    // $4 a unit: a slice of 3 is $12, a last unit alone would be $4
    let (mut ice, cmds) = Iceberg::new(2, cfg("4", "7", "3"), spec(), 0).unwrap();
    let (req, sz, cloid) = placed(&cmds);
    assert_eq!(sz, d("3"));
    let next = fill_slice(&mut ice, req, sz, cloid, 1, 10);
    let (req, sz, cloid) = placed(&next);
    assert_eq!(sz, d("4"), "3 would leave $4 behind");
    assert!(fill_slice(&mut ice, req, sz, cloid, 2, 20).is_empty());
    assert_eq!(ice.snapshot().state, IcebergState::Filled);
}

#[test]
fn the_next_slice_waits_for_the_one_before() {
    let (mut ice, cmds) = Iceberg::new(3, cfg("100", "6", "3"), spec(), 0).unwrap();
    let (req, sz, cloid) = placed(&cmds);
    // a fill before the answer: nothing else goes out yet
    assert!(ice.on_fill(&fill_of(cloid, d("1"), 1), 5).is_empty());
    assert!(ice
        .on_exec_result(req, ExecResult::Resting { oid: 7 }, Timing::default(), 6)
        .is_empty());
    assert!(
        ice.on_fill(&fill_of(cloid, d("1"), 1), 7).is_empty(),
        "the same trade twice counts once"
    );
    assert_eq!(ice.filled(), d("1"));
    // the rest of the slice: off the book, the next one follows
    let next = ice.on_fill(&fill_of(cloid, sz - d("1"), 2), 8);
    let (_, sz2, cloid2) = placed(&next);
    assert_eq!(sz2, d("3"));
    assert_ne!(cloid, cloid2);
}

#[test]
fn a_lost_answer_is_canceled_and_settled_before_anything_else() {
    let (mut ice, cmds) = Iceberg::new(4, cfg("100", "6", "3"), spec(), 0).unwrap();
    let (req, _, cloid) = placed(&cmds);
    let cancel = ice.on_exec_result(req, ExecResult::transport("timeout"), Timing::default(), 10);
    let cancel_req = match cancel.as_slice() {
        [ExecCmd::CancelByCloid {
            req_id, cloid: c, ..
        }] => {
            assert_eq!(*c, cloid);
            *req_id
        }
        other => panic!("{other:?}"),
    };
    // the order was on the book after all, and 2 of it filled
    ice.on_fill(&fill_of(cloid, d("2"), 1), 20);
    assert!(
        ice.on_exec_result(cancel_req, ExecResult::Canceled, Timing::default(), 30)
            .is_empty(),
        "waits for the final status"
    );
    let next = ice.on_order_final(&cloid, d("2"), 40);
    let (_, sz, _) = placed(&next);
    assert_eq!(sz, d("3"), "4 left: one more slice of 3");
    assert_eq!(ice.filled(), d("2"));
}

#[test]
fn without_a_final_status_the_fills_settle_the_slice_and_late_ones_still_count() {
    let (mut ice, cmds) = Iceberg::new(5, cfg("100", "9", "3"), spec(), 0).unwrap();
    let (req, _, cloid) = placed(&cmds);
    ice.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 1);
    ice.on_fill(&fill_of(cloid, d("1"), 1), 2);
    let cancel = ice.cancel(3);
    let cancel_req = cancel[0].req_id();
    ice.on_exec_result(cancel_req, ExecResult::Canceled, Timing::default(), 4);
    assert!(!ice.is_terminal(), "the fill stream gets its time");
    ice.on_tick(4 + FINAL_WAIT_MS);
    assert_eq!(ice.snapshot().state, IcebergState::Canceled);
    assert_eq!(ice.filled(), d("1"));
    // a fill of that slice that comes later still counts
    ice.on_fill(&fill_of(cloid, d("1"), 2), 5_000);
    assert_eq!(ice.filled(), d("2"));
    ice.on_order_final(&cloid, d("3"), 6_000);
    assert_eq!(
        ice.filled(),
        d("3"),
        "the final status tells the whole of it"
    );
}

#[test]
fn a_crossed_post_only_slice_waits_and_tries_again() {
    let (mut ice, cmds) = Iceberg::new(6, cfg("100", "6", "3"), spec(), 0).unwrap();
    let (req, _, _) = placed(&cmds);
    let crossed = ExecResult::rejected("Post only order would have immediately matched");
    assert!(ice
        .on_exec_result(req, crossed, Timing::default(), 10)
        .is_empty());
    assert_eq!(ice.snapshot().state, IcebergState::Crossed);
    assert!(ice.on_tick(500).is_empty());
    let (_, sz, _) = placed(&ice.on_tick(10 + CROSSED_RETRY_MS));
    assert_eq!(sz, d("3"));
    assert_eq!(ice.snapshot().state, IcebergState::Working);
}

#[test]
fn a_stop_asked_while_placing_cancels_once_it_rests() {
    let (mut ice, cmds) = Iceberg::new(7, cfg("100", "6", "3"), spec(), 0).unwrap();
    let (req, _, cloid) = placed(&cmds);
    assert!(
        ice.cancel(1).is_empty(),
        "nothing to cancel before the answer"
    );
    let cancel = ice.on_exec_result(req, ExecResult::Resting { oid: 9 }, Timing::default(), 2);
    assert!(matches!(cancel.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid));
    ice.on_exec_result(
        cancel[0].req_id(),
        ExecResult::Canceled,
        Timing::default(),
        3,
    );
    ice.on_order_final(&cloid, Decimal::ZERO, 4);
    let snap = ice.snapshot();
    assert_eq!(
        (snap.state, snap.filled_sz.as_str()),
        (IcebergState::Canceled, "0")
    );
    assert!(ice.cancel(5).is_empty() && ice.on_tick(10_000).is_empty());
}

/// A slice whose answer was lost and which is not on the book may have filled whole, its fills late. Nothing is sent
/// until the exchange says what it did, however long that takes; found resting after all, it is canceled again.
#[test]
fn a_slice_whose_answer_was_lost_waits_for_the_exchanges_word() {
    for (word, next) in [("3", "3"), ("1", "3"), ("0", "3")] {
        let (mut ice, cmds) = Iceberg::new(7, cfg("100", "6", "3"), spec(), 0).unwrap();
        let (req, _, cloid) = placed(&cmds);
        let lost = ExecResult::transport("timeout");
        let cancel = ice.on_exec_result(req, lost, Timing::default(), 10);
        let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
        let gone = |ice: &mut Iceberg, cancel: &[ExecCmd], now: u64| {
            let out =
                ice.on_exec_result(cancel[0].req_id(), missing.clone(), Timing::default(), now);
            assert!(out.is_empty(), "{out:?}");
        };
        gone(&mut ice, &cancel, 20);
        for now in [1_000, 5_000, 60_000] {
            assert!(ice.on_tick(now).is_empty(), "no word yet: nothing is sent");
        }
        assert_eq!(ice.unknown_orders(), [cloid]);
        let again = ice.on_order_open(&cloid, 60_100);
        assert!(
            matches!(again.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid),
            "{again:?}"
        );
        gone(&mut ice, &again, 60_200);
        let (_, sz, fresh) = placed(&ice.on_order_final(&cloid, d(word), 60_300));
        assert_eq!((sz, fresh != cloid), (d(next), true), "{word}");
        assert_eq!(ice.filled(), d(word));
        // its fills come at last: counted once
        if word != "0" {
            assert!(ice.on_fill(&fill_of(cloid, d(word), 77), 61_000).is_empty());
            assert_eq!(ice.filled(), d(word));
        }
    }
}

#[test]
fn a_hard_refusal_ends_it() {
    let (mut ice, cmds) = Iceberg::new(8, cfg("100", "6", "3"), spec(), 0).unwrap();
    let (req, _, _) = placed(&cmds);
    let refused = ExecResult::rejected("Insufficient margin to place order.");
    assert!(ice
        .on_exec_result(req, refused, Timing::default(), 1)
        .is_empty());
    let snap = ice.snapshot();
    assert_eq!(snap.state, IcebergState::Failed);
    assert!(snap.reason.contains("Insufficient margin"));
}

#[test]
fn what_cannot_be_worked_is_refused() {
    let cases = [
        (cfg("100", "6", "0.05"), "$10"),
        (cfg("100", "2", "3"), "larger than the total"),
        (cfg("100.0001", "6", "3"), "tick grid"),
        (cfg("100", "6.0001", "3"), "multiple"),
        (
            IcebergConfig {
                tif: Tif::Ioc,
                ..cfg("100", "6", "3")
            },
            "not IOC",
        ),
        (
            IcebergConfig {
                variance_pct: 60.0,
                ..cfg("100", "6", "3")
            },
            "variation",
        ),
        (
            IcebergConfig {
                variance_pct: 50.0,
                ..cfg("100", "6", "0.15")
            },
            "$10",
        ),
    ];
    for (config, needle) in cases {
        let error = Iceberg::new(9, config.clone(), spec(), 0).err().unwrap();
        assert!(error.contains(needle), "{config:?}: {error}");
    }
    let spot = MarketSpec {
        spot: true,
        ..spec()
    };
    let error = Iceberg::new(
        9,
        IcebergConfig {
            reduce_only: true,
            ..cfg("100", "6", "3")
        },
        spot,
        0,
    )
    .err()
    .unwrap();
    assert!(error.contains("reduce-only"));
}

#[test]
fn varied_slices_stay_on_the_lot_within_bounds_and_add_up() {
    let config = IcebergConfig {
        variance_pct: 30.0,
        ..cfg("100", "50", "2")
    };
    let (mut ice, mut cmds) = Iceberg::new(10, config, spec(), 12_345).unwrap();
    let mut sizes = Vec::new();
    let mut tid = 1;
    while !ice.is_terminal() {
        let (req, sz, cloid) = placed(&cmds);
        sizes.push(sz);
        cmds = fill_slice(&mut ice, req, sz, cloid, tid, tid * 10);
        tid += 1;
    }
    assert_eq!(sizes.iter().copied().sum::<Decimal>(), d("50"));
    let distinct: std::collections::HashSet<_> = sizes.iter().collect();
    assert!(distinct.len() > 3, "the sizes vary: {sizes:?}");
    for sz in &sizes[..sizes.len() - 1] {
        assert!(*sz >= d("1.4") && *sz <= d("2.6"), "{sizes:?}");
        assert_eq!(px::round_sz(*sz, 3), *sz);
    }
}

/// What the exchange holds of the iceberg's one order.
struct Resting {
    cloid: Cloid,
    sz: Decimal,
    filled: Decimal,
}

/// Random interleavings against a small exchange: answers and fills arrive late and out of
/// order, some twice, some answers are lost (the order may or may not have rested), the market
/// crosses post-only slices, takers fill slices in part or in full, final statuses come late or
/// not at all, and the user may stop it. Checked throughout: never more than one order on the
/// book, never more filled than the total; at the end the iceberg is done and its count is the
/// exchange's.
#[test]
fn fuzz_iceberg_never_overfills() {
    let episodes = 400 * scale();
    let mut filled_out = 0u64;
    for episode in 0..episodes {
        let mut rng = Rng(0x1CEB_E4C0 ^ episode.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let total = Decimal::from(5 + rng.below(40));
        let display = Decimal::from(1 + rng.below(4)).min(total);
        let config = IcebergConfig {
            variance_pct: rng.pick(&[0.0, 10.0, 30.0]),
            tif: if rng.chance(0.5) { Tif::Alo } else { Tif::Gtc },
            ..cfg("100", &total.to_string(), &display.to_string())
        };
        let (mut ice, first) = Iceberg::new(11, config, spec(), 0).unwrap();
        let mut now = 0u64;
        // (due, event)
        enum Ev {
            Answer(u64, ExecResult),
            Fill(Fill),
            Final(Cloid, Decimal),
        }
        let mut queue: Vec<(u64, Ev)> = Vec::new();
        let mut book: Option<Resting> = None;
        let mut exchange_filled = Decimal::ZERO;
        let mut filled_by: std::collections::HashMap<Cloid, Decimal> = Default::default();
        let mut tid = 0u64;
        let mut stopped = false;
        let handle = |cmds: Vec<ExecCmd>,
                      now: u64,
                      rng: &mut Rng,
                      book: &mut Option<Resting>,
                      queue: &mut Vec<(u64, Ev)>| {
            for cmd in cmds {
                match cmd {
                    ExecCmd::Place {
                        req_id,
                        sz,
                        cloid,
                        tif,
                        ..
                    } => {
                        assert!(
                            book.is_none(),
                            "episode {episode}: a second order on the book"
                        );
                        let result = if tif == Tif::Alo && rng.chance(0.1) {
                            ExecResult::rejected("Post only order would have immediately matched")
                        } else {
                            *book = Some(Resting {
                                cloid,
                                sz,
                                filled: Decimal::ZERO,
                            });
                            ExecResult::Resting { oid: req_id }
                        };
                        let result = if rng.chance(0.08) {
                            ExecResult::transport("timeout")
                        } else {
                            result
                        };
                        queue.push((now + rng.below(400), Ev::Answer(req_id, result)));
                    }
                    ExecCmd::CancelByCloid { req_id, cloid, .. } => {
                        let result = match book.take() {
                            Some(order) if order.cloid == cloid => {
                                queue.push((now + rng.below(600), Ev::Final(cloid, order.filled)));
                                ExecResult::Canceled
                            }
                            other => {
                                *book = other;
                                ExecResult::rejected(
                                    "Order was never placed, already canceled, or filled.",
                                )
                            }
                        };
                        let result = if rng.chance(0.05) {
                            ExecResult::transport("timeout")
                        } else {
                            result
                        };
                        queue.push((now + rng.below(400), Ev::Answer(req_id, result)));
                    }
                    other => panic!("unexpected {other:?}"),
                }
            }
        };
        handle(first, now, &mut rng, &mut book, &mut queue);
        for _ in 0..600 {
            now += 50 + rng.below(200);
            // a taker on our side
            if let Some(order) = book.as_mut() {
                if rng.chance(0.25) {
                    let left = order.sz - order.filled;
                    let take = if rng.chance(0.5) {
                        left
                    } else {
                        Decimal::from(1 + rng.below(3)).min(left)
                    };
                    order.filled += take;
                    exchange_filled += take;
                    *filled_by.entry(order.cloid).or_default() += take;
                    tid += 1;
                    let fill = fill_of(order.cloid, take, tid);
                    queue.push((now + rng.below(500), Ev::Fill(fill.clone())));
                    if rng.chance(0.1) {
                        queue.push((now + rng.below(900), Ev::Fill(fill)));
                    }
                    if order.filled == order.sz {
                        let done = book.take().unwrap();
                        if rng.chance(0.8) {
                            queue.push((now + rng.below(700), Ev::Final(done.cloid, done.filled)));
                        }
                    }
                }
            }
            if !stopped && rng.chance(0.003) {
                stopped = true;
                let cmds = ice.cancel(now);
                handle(cmds, now, &mut rng, &mut book, &mut queue);
            }
            queue.sort_by_key(|(due, _)| *due);
            while queue.first().is_some_and(|(due, _)| *due <= now) {
                let (_, ev) = queue.remove(0);
                let cmds = match ev {
                    Ev::Answer(req, result) => {
                        ice.on_exec_result(req, result, Timing::default(), now)
                    }
                    Ev::Fill(fill) => ice.on_fill(&fill, now),
                    Ev::Final(cloid, filled) => ice.on_order_final(&cloid, filled, now),
                };
                handle(cmds, now, &mut rng, &mut book, &mut queue);
            }
            for cloid in ice.unknown_orders() {
                if rng.chance(0.3) {
                    let cmds = match &book {
                        Some(order) if order.cloid == cloid => ice.on_order_open(&cloid, now),
                        _ => {
                            let filled = filled_by.get(&cloid).copied().unwrap_or_default();
                            ice.on_order_final(&cloid, filled, now)
                        }
                    };
                    handle(cmds, now, &mut rng, &mut book, &mut queue);
                }
            }
            let cmds = ice.on_tick(now);
            handle(cmds, now, &mut rng, &mut book, &mut queue);
            assert!(
                exchange_filled <= total,
                "episode {episode}: the exchange filled {exchange_filled} of {total}"
            );
            assert!(ice.filled() <= total, "episode {episode}");
            if ice.is_terminal() && queue.is_empty() {
                break;
            }
        }
        // quiet: everything due arrives, the iceberg finishes what it was doing
        if !ice.is_terminal() {
            if book.is_some() {
                let cmds = ice.cancel(now);
                handle(cmds, now, &mut rng, &mut book, &mut queue);
            }
            for _ in 0..200 {
                now += 500;
                queue.sort_by_key(|(due, _)| *due);
                while queue.first().is_some_and(|(due, _)| *due <= now) {
                    let (_, ev) = queue.remove(0);
                    let cmds = match ev {
                        Ev::Answer(req, result) => {
                            ice.on_exec_result(req, result, Timing::default(), now)
                        }
                        Ev::Fill(fill) => ice.on_fill(&fill, now),
                        Ev::Final(cloid, filled) => ice.on_order_final(&cloid, filled, now),
                    };
                    handle(cmds, now, &mut rng, &mut book, &mut queue);
                }
                let cmds = ice.on_tick(now);
                handle(cmds, now, &mut rng, &mut book, &mut queue);
                if ice.is_terminal() && queue.is_empty() && book.is_none() {
                    break;
                }
                if !ice.is_terminal() && book.is_some() && rng.chance(0.2) {
                    let cmds = ice.cancel(now);
                    handle(cmds, now, &mut rng, &mut book, &mut queue);
                }
            }
        }
        assert!(
            ice.is_terminal(),
            "episode {episode}: {:?}",
            ice.snapshot().state
        );
        assert!(
            book.is_none(),
            "episode {episode}: an order left on the book"
        );
        assert_eq!(
            ice.filled(),
            exchange_filled,
            "episode {episode}: the iceberg counts what the exchange filled"
        );
        filled_out += u64::from(ice.snapshot().state == IcebergState::Filled);
    }
    println!("iceberg fuzz: {episodes} episodes, {filled_out} filled in full");
    assert!(filled_out > episodes / 4);
}
