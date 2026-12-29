// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Copy / Lead between LIVE desks, each on a mock exchange of its own over real sockets: the
//! leader's fills mirrored on the followers at their ratios (an IOC that fills across two levels
//! copied as one order), the closing part of a fill as reduce-only (never more than a follower
//! holds), and a follower whose exchange refuses, then whose desk is gone, holding up nobody.

use super::mock_chaos_tests::{desk_on, desk_on_prepared, ready, stop};
use super::mock_exchange_tests::{book_ask_is, texts_shown, wait_for, LiveDesk};
use super::*;
use crate::desks::{CopyConfig, CopyRunner, Follower, GroupLimits, Sizing};
use crate::mock_exchange::{MockExchange, PERP_COIN};

async fn account_of(desk: &LiveDesk) -> String {
    desk.handle.request(ApiRequest::DeskSummary).await.unwrap()["account"]
        .as_str()
        .unwrap()
        .to_ascii_lowercase()
}

fn follower(address: &str, ratio: f64) -> Follower {
    Follower {
        address: address.into(),
        sizing: Sizing::Fixed(ratio),
        max_order_usd: None,
        max_position_usd: None,
        kill_loss_usd: None,
        enabled: true,
    }
}

/// A leader's IOC (the leader trades like any desk; a copy order is one). A copy order cuts its
/// closing part to what the desk itself knows it holds, and the desk's snapshot of the account
/// lags the exchange by a moment: the leader's close here waits until its desk sees the position
/// it closes, so that it goes out as one order. (Before v1.2.2 a close that came earlier was
/// skipped as "nothing to reduce" - for the leader here and, unseen by these tests, for a
/// follower: the tests at the end of this file hold that case.)
async fn leader_trades(desk: &LiveDesk, is_buy: bool, open: f64, reduce: f64) {
    if reduce > 0.0 {
        let want = dec(&reduce.to_string());
        wait_for(
            "the leader's desk to know the position it closes",
            || async {
                let held = desk_position(desk).await?;
                let against = if is_buy { -held } else { held };
                (against >= want).then_some(())
            },
        )
        .await;
    }
    let order = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy,
        reduce_sz: reduce,
        open_sz: open,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "the leader's own order".into(),
    };
    let answer = desk.handle.request(ApiRequest::CopyOrder(order)).await;
    assert!(answer.is_ok(), "{answer:?}");
}

async fn position_is(mock: &MockExchange, what: &str, want: Decimal) {
    let deadline =
        std::time::Instant::now() + crate::test_timing::fuse(super::mock_exchange_tests::WAIT);
    loop {
        let now = mock.position(PERP_COIN);
        if now == want {
            return;
        }
        // what the exchange holds and was sent says which copy did not arrive
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {what}: the exchange holds {now}, not {want}; the orders it was sent (buy, size, reduce-only): {:?}",
            orders_of(mock)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn copy_mirrors_fills_and_one_failing_follower_stops_nobody() {
    let (leader_mock, leader) = desk_on(&[PERP_COIN]).await;
    let (a_mock, a) = desk_on(&[PERP_COIN]).await;
    let (b_mock, b) = desk_on(&[PERP_COIN]).await;
    let (leader_address, a_address, b_address) = (
        account_of(&leader).await,
        account_of(&a).await,
        account_of(&b).await,
    );
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader_address.clone(),
        followers: vec![follower(&a_address, 0.5), follower(&b_address, 1.0)],
        slippage_bps: 100.0,
        group: Default::default(),
    };
    let runner = CopyRunner::start(
        config,
        leader.handle.link(&leader_address),
        vec![
            (follower(&a_address, 0.5), a.handle.link(&a_address)),
            (follower(&b_address, 1.0), b.handle.link(&b_address)),
        ],
        Arc::default(),
        Default::default(),
    )
    .await
    .unwrap();
    // B's exchange refuses every order on the market for a while
    b_mock.refuse(PERP_COIN, None, "Order could not immediately match", 50);

    // the leader buys 1: A buys half, B's order is refused by its exchange
    leader_trades(&leader, true, 1.0, 0.0).await;
    position_is(&leader_mock, "the leader's long", Decimal::ONE).await;
    position_is(&a_mock, "A's half", Decimal::new(5, 1)).await;
    // the leader closes 0.6 of it: A closes 0.3, reduce-only
    leader_trades(&leader, false, 0.0, 0.6).await;
    position_is(&leader_mock, "the leader's 0.4 left", Decimal::new(4, 1)).await;
    position_is(&a_mock, "A's 0.2 left", Decimal::new(2, 1)).await;
    assert_eq!(b_mock.position(PERP_COIN), Decimal::ZERO, "B was refused");

    // B's desk is gone: the leader closes the rest, A closes its 0.2 ($8, the whole position, so
    // allowed under $10), and the copy to B fails on its own
    stop(b).await;
    leader_trades(&leader, false, 0.0, 0.4).await;
    position_is(&leader_mock, "the leader flat", Decimal::ZERO).await;
    position_is(&a_mock, "A flat", Decimal::ZERO).await;
    let status = wait_for("B's failure in the status", || {
        let status = runner.status();
        let b_failed = status
            .followers
            .iter()
            .any(|f| f.address == b_address && f.failed > 0);
        async move { b_failed.then_some(status) }
    })
    .await;
    let a_status = status
        .followers
        .iter()
        .find(|f| f.address == a_address)
        .unwrap();
    assert_eq!((a_status.copied, a_status.failed), (3, 0), "{status:?}");
    // the leader's IOCs fill across levels: more fills than copies
    assert!(status.fills >= 3, "{status:?}");
    // A bought 0.5 and sold exactly that back: its closing orders never sold more than it held
    let traded = |buy: bool| -> Decimal {
        a_mock
            .fills()
            .iter()
            .filter(|f| f.coin == PERP_COIN && f.is_buy == buy)
            .map(|f| f.sz)
            .sum()
    };
    assert_eq!(
        (traded(true), traded(false)),
        (Decimal::new(5, 1), Decimal::new(5, 1))
    );
    // the copy stops: the leader stops offering its fills
    drop(runner);
    wait_for("the leader stops offering its fills", || {
        let handle = &leader.handle;
        async move {
            let summary = handle.request(ApiRequest::DeskSummary).await.ok()?;
            (summary["copy_lead"] == false).then_some(())
        }
    })
    .await;
    stop(leader).await;
    stop(a).await;
}

/// A follower whose equity fell more than its loss limit since copying started opens nothing more,
/// and the status says why; what it holds still closes with the leader.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follower_past_its_loss_limit_leaves_the_copy() {
    let (leader_mock, leader) = desk_on(&[PERP_COIN]).await;
    let (a_mock, a) = desk_on(&[PERP_COIN]).await;
    let (leader_address, a_address) = (account_of(&leader).await, account_of(&a).await);
    let limited = Follower {
        kill_loss_usd: Some(50.0),
        ..follower(&a_address, 0.5)
    };
    let equities: crate::desks::Equities = Arc::default();
    equities.lock().unwrap().extend([
        (leader_address.clone(), 1_000.0),
        (a_address.clone(), 1_000.0),
    ]);
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader_address.clone(),
        followers: vec![limited.clone()],
        slippage_bps: 100.0,
        group: Default::default(),
    };
    let runner = CopyRunner::start(
        config,
        leader.handle.link(&leader_address),
        vec![(limited, a.handle.link(&a_address))],
        equities.clone(),
        Default::default(),
    )
    .await
    .unwrap();
    leader_trades(&leader, true, 1.0, 0.0).await;
    position_is(&a_mock, "A's half", Decimal::new(5, 1)).await;
    // A's equity falls by $60, past its $50 limit
    equities.lock().unwrap().insert(a_address.clone(), 940.0);
    leader_trades(&leader, true, 1.0, 0.0).await;
    position_is(&leader_mock, "the leader's 2", Decimal::TWO).await;
    let status = wait_for("A out of the copy", || {
        let status = runner.status();
        let out = status
            .followers
            .iter()
            .any(|f| f.address == a_address && f.stopped.is_some());
        async move { out.then_some(status) }
    })
    .await;
    let why = status.followers[0].stopped.clone().unwrap();
    assert!(
        why.contains("$60.00") && why.contains("limit $50.00"),
        "{why}"
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        a_mock.position(PERP_COIN),
        Decimal::new(5, 1),
        "no copy after the limit"
    );
    // the leader closes its 2 and turns short by 1: the follower's half is closed, not left alone,
    // and nothing is opened
    leader_trades(&leader, false, 3.0, 0.0).await;
    position_is(&a_mock, "A closed with the leader", Decimal::ZERO).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(a_mock.position(PERP_COIN), Decimal::ZERO, "nothing opened");
    drop(runner);
    stop(leader).await;
    stop(a).await;
}

/// Equity %: the follower's share fell between the open and the close. A close is the leader's part
/// of what the copy opened, not a share of today: all of it goes, no rest is left standing alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_is_a_part_of_what_was_opened_whatever_the_equity_is_now() {
    let (_leader_mock, leader) = desk_on(&[PERP_COIN]).await;
    let (a_mock, a) = desk_on(&[PERP_COIN]).await;
    let (leader_address, a_address) = (account_of(&leader).await, account_of(&a).await);
    let shared = Follower {
        sizing: Sizing::Equity,
        ..follower(&a_address, 1.0)
    };
    let equities: crate::desks::Equities = Arc::default();
    equities.lock().unwrap().extend([
        (leader_address.clone(), 1_000.0),
        (a_address.clone(), 500.0),
    ]);
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader_address.clone(),
        followers: vec![shared.clone()],
        slippage_bps: 100.0,
        group: Default::default(),
    };
    let runner = CopyRunner::start(
        config,
        leader.handle.link(&leader_address),
        vec![(shared, a.handle.link(&a_address))],
        equities.clone(),
        Default::default(),
    )
    .await
    .unwrap();
    leader_trades(&leader, true, 2.0, 0.0).await;
    position_is(&a_mock, "A's half", Decimal::ONE).await;
    // its equity falls by a fifth: a share of 0.4 now
    equities.lock().unwrap().insert(a_address.clone(), 400.0);
    desk_holds(&a, "1").await;
    leader_trades(&leader, false, 0.0, 1.0).await;
    position_is(&a_mock, "A's half of the half", Decimal::new(5, 1)).await;
    // and with no equity at all the rest still closes
    equities.lock().unwrap().insert(a_address.clone(), 0.0);
    desk_holds(&a, "0.5").await;
    leader_trades(&leader, false, 0.0, 1.0).await;
    position_is(&a_mock, "A flat with the leader", Decimal::ZERO).await;
    drop(runner);
    stop(leader).await;
    stop(a).await;
}

/// Waits until the desk itself shows a position of `size` on the market (its snapshot of the
/// account lags the exchange by a moment, and a close is cut to what the desk knows it holds).
async fn desk_holds(desk: &LiveDesk, size: &str) {
    let want = dec(size);
    wait_for("the desk to know its position", || async {
        let held = desk_position(desk).await?;
        (held == want).then_some(())
    })
    .await;
}

/// The position on the test market as the desk itself knows it (None: no answer).
async fn desk_position(desk: &LiveDesk) -> Option<Decimal> {
    let summary = desk.handle.request(ApiRequest::DeskSummary).await.ok()?;
    Some(
        summary["positions"]
            .as_array()?
            .iter()
            .filter(|p| p["coin"] == PERP_COIN)
            .filter_map(|p| p["szi"].as_str().and_then(|s| Decimal::from_str(s).ok()))
            .sum(),
    )
}

async fn summary_of(desk: &LiveDesk) -> Value {
    desk.handle.request(ApiRequest::DeskSummary).await.unwrap()
}

/// Waits until the desk's own book has its ask under `ask` (after a shock of the mock's market).
async fn book_below(desk: &LiveDesk, ask: f64) {
    wait_for("the desk's book after the shock", || async {
        let impact = desk
            .handle
            .request(ApiRequest::Impact {
                coin: PERP_COIN.into(),
                is_buy: true,
                usd: 20.0,
            })
            .await
            .ok()?;
        impact["touch_px"]
            .as_f64()
            .filter(|touch| *touch < ask)
            .map(|_| ())
    })
    .await;
}

// ---------------------------------------------------------------------------------------------
// the Multi-Account Desk: a leader and three followers, each on a mock exchange of its own

/// One account of the group: its mock exchange, its desk and its address.
struct Member {
    mock: MockExchange,
    desk: LiveDesk,
    address: String,
}

async fn member() -> Member {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let address = account_of(&desk).await;
    Member {
        mock,
        desk,
        address,
    }
}

impl Member {
    fn link(&self) -> crate::desks::DeskLink {
        self.desk.handle.link(&self.address)
    }

    fn held(&self) -> Decimal {
        self.mock.position(PERP_COIN)
    }

    async fn stopped(self) {
        stop(self.desk).await;
    }
}

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The copy of `leader` to `followers` (each with its settings), on equities given by the test.
async fn copy_of(
    leader: &Member,
    followers: &[(&Member, Follower)],
    group: GroupLimits,
    equities: &[(&Member, f64)],
) -> CopyRunner {
    let shared: crate::desks::Equities = Arc::default();
    shared.lock().unwrap().extend(
        equities
            .iter()
            .map(|(member, equity)| (member.address.clone(), *equity)),
    );
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader.address.clone(),
        followers: followers.iter().map(|(_, f)| f.clone()).collect(),
        slippage_bps: 100.0,
        group,
    };
    let names = std::iter::once(&leader)
        .map(|l| (l.address.clone(), "Leader".to_string()))
        .chain(
            followers
                .iter()
                .enumerate()
                .map(|(i, (m, _))| (m.address.clone(), format!("Follower {}", i + 1))),
        )
        .collect();
    CopyRunner::start(
        config,
        leader.link(),
        followers
            .iter()
            .map(|(member, f)| (f.clone(), member.link()))
            .collect(),
        shared,
        names,
    )
    .await
    .unwrap()
}

async fn status_where(
    runner: &CopyRunner,
    what: &str,
    check: impl Fn(&crate::desks::CopyStatus) -> bool,
) -> crate::desks::CopyStatus {
    wait_for(what, || {
        let status = runner.status();
        let ok = check(&status);
        async move { ok.then_some(status) }
    })
    .await
}

fn entry<'a>(
    status: &'a crate::desks::CopyStatus,
    who: &Member,
) -> &'a crate::desks::FollowerStatus {
    status
        .followers
        .iter()
        .find(|f| f.address == who.address)
        .unwrap()
}

/// How much `who` bought and sold on the market so far, from its exchange's own fills.
fn traded(who: &Member) -> (Decimal, Decimal) {
    let sum = |buy: bool| -> Decimal {
        who.mock
            .fills()
            .iter()
            .filter(|f| f.coin == PERP_COIN && f.is_buy == buy)
            .map(|f| f.sz)
            .sum()
    };
    (sum(true), sum(false))
}

/// Every order the exchange of `who` was sent, as (is_buy, size, reduce_only).
fn orders_sent(who: &Member) -> Vec<(bool, Decimal, bool)> {
    orders_of(&who.mock)
}

fn orders_of(mock: &MockExchange) -> Vec<(bool, Decimal, bool)> {
    mock.requests()
        .into_iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| {
            r.action["orders"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|o| {
                    (
                        o["b"].as_bool().unwrap(),
                        dec(o["s"].as_str().unwrap()),
                        o["r"].as_bool().unwrap_or(false),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Every sizing mode on three followers at once: 0.5x, 2x under a hard cap per trade, and the
/// share of equity. A close is reduce-only and never more than the follower holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_follower_copies_by_its_own_sizing_and_cap() {
    let (leader, half, double, share) = (
        member().await,
        member().await,
        member().await,
        member().await,
    );
    let runner = copy_of(
        &leader,
        &[
            (&half, follower(&half.address, 0.5)),
            (
                &double,
                Follower {
                    max_order_usd: Some(60.0),
                    ..follower(&double.address, 2.0)
                },
            ),
            (
                &share,
                Follower {
                    sizing: Sizing::Equity,
                    ..follower(&share.address, 1.0)
                },
            ),
        ],
        GroupLimits::default(),
        // the leader's account is four times the third follower's
        &[(&leader, 1_000.0), (&share, 250.0)],
    )
    .await;

    // the leader buys 2: 0.5x is 1.0; 2x is 4.0 but $60 buys 1.48; a quarter is 0.5. (It was 1.49, sized at the mid of
    // 40.02; the copy is an IOC with a limit 1 % beyond the best ask of 40.03, where 1.49 can cost $60.24. The
    // largest order is what the order can cost: 1.48 at 40.431 is $59.84.)
    leader_trades(&leader.desk, true, 2.0, 0.0).await;
    position_is(&leader.mock, "the leader's 2", dec("2")).await;
    position_is(&half.mock, "the 0.5x follower's 1", dec("1")).await;
    position_is(&double.mock, "the 2x follower's $60 worth", dec("1.48")).await;
    position_is(&share.mock, "the equity share's 0.5", dec("0.5")).await;
    let status = status_where(&runner, "three copies", |s| {
        s.followers.iter().all(|f| f.copied == 1)
    })
    .await;
    // the cap is said where the follower's line is
    let cut = entry(&status, &double).last.clone().unwrap();
    assert!(
        cut.contains("clipped by the largest order of $60.00: 1.48 instead of 4"),
        "{cut}"
    );
    assert!(!entry(&status, &half)
        .last
        .clone()
        .unwrap()
        .contains("clipped"));

    // the leader closes the whole of it: each follower closes what it holds, no more
    leader_trades(&leader.desk, false, 0.0, 2.0).await;
    for who in [&leader, &half, &double, &share] {
        position_is(&who.mock, "flat again", Decimal::ZERO).await;
    }
    let (bought, sold) = traded(&double);
    assert_eq!(
        (bought, sold),
        (dec("1.48"), dec("1.48")),
        "it sold what it held, not 4"
    );
    // every order that closed was reduce-only, and no follower sold more than it bought
    for who in [&half, &double, &share] {
        let sells: Vec<_> = orders_sent(who)
            .into_iter()
            .filter(|(buy, _, _)| !buy)
            .collect();
        assert!(!sells.is_empty() && sells.iter().all(|(_, _, reduce_only)| *reduce_only));
        let (bought, sold) = traded(who);
        assert_eq!(bought, sold);
    }
    drop(runner);
    for who in [leader, half, double, share] {
        who.stopped().await;
    }
}

/// The leader's IOC filled only part of what it asked: the followers copy the fill, not the ask.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_partial_fill_of_the_leader_is_copied_as_the_fill() {
    let (leader, a, b, c) = (
        member().await,
        member().await,
        member().await,
        member().await,
    );
    let runner = copy_of(
        &leader,
        &[
            (&a, follower(&a.address, 1.0)),
            (&b, follower(&b.address, 0.5)),
            (&c, follower(&c.address, 2.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    // only 1.2 rests within the cap of the leader's order; the rest is far beyond it
    leader.mock.set_book(
        PERP_COIN,
        &[("40.00", "5")],
        &[("40.031", "0.7"), ("40.04", "0.5"), ("45.00", "50")],
    );
    book_ask_is(&leader.desk, PERP_COIN, 40.031).await;
    leader_trades(&leader.desk, true, 3.0, 0.0).await;
    position_is(
        &leader.mock,
        "the leader's 1.2 of the 3 it asked",
        dec("1.2"),
    )
    .await;
    position_is(&a.mock, "A's 1.2", dec("1.2")).await;
    position_is(&b.mock, "B's 0.6", dec("0.6")).await;
    position_is(&c.mock, "C's 2.4", dec("2.4")).await;
    drop(runner);
    for who in [leader, a, b, c] {
        who.stopped().await;
    }
}

/// The leader reduces while a follower holds less than its ratio says (it was cut by its position
/// cap): each closes the part the leader closed of what its copy opened, so no follower is ever
/// sold short by a close, and all are flat with the leader.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_leader_reducing_never_makes_a_follower_sell_what_it_does_not_hold() {
    let (leader, capped, plain) = (member().await, member().await, member().await);
    let runner = copy_of(
        &leader,
        &[
            (
                &capped,
                Follower {
                    max_position_usd: Some(50.0),
                    ..follower(&capped.address, 2.0)
                },
            ),
            (&plain, follower(&plain.address, 1.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    // the leader goes long 4: the capped follower wants 8 but $50 allows 1.24
    leader_trades(&leader.desk, true, 4.0, 0.0).await;
    position_is(&leader.mock, "the leader's 4", dec("4")).await;
    position_is(&capped.mock, "the capped follower's 1.24", dec("1.24")).await;
    position_is(&plain.mock, "the plain follower's 4", dec("4")).await;
    // the leader sells 3 of its 4 (a pure close): the capped follower sells three quarters of its
    // 1.24, the plain one 3
    leader_trades(&leader.desk, false, 0.0, 3.0).await;
    position_is(&leader.mock, "the leader's 1 left", dec("1")).await;
    position_is(&capped.mock, "a quarter of the capped 1.24", dec("0.31")).await;
    position_is(&plain.mock, "the plain follower's 1", dec("1")).await;
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&capped.mock, "the capped follower flat", Decimal::ZERO).await;
    position_is(&plain.mock, "the plain follower flat", Decimal::ZERO).await;
    let (bought, sold) = traded(&capped);
    assert_eq!(
        (bought, sold),
        (dec("1.24"), dec("1.24")),
        "never short, never more than held"
    );
    drop(runner);
    for who in [leader, capped, plain] {
        who.stopped().await;
    }
}

/// A close of the leader's long, with a follower that is short: a reduce-only order against the
/// wrong side is a no-op and opens nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_of_the_leaders_long_never_opens_a_short_for_a_follower_that_holds_none() {
    let (leader, flat, short) = (member().await, member().await, member().await);
    // the leader holds a long of 1 from before the copy
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    let own = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy: false,
        reduce_sz: 0.0,
        open_sz: 0.5,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "its own order".into(),
    };
    short
        .desk
        .handle
        .request(ApiRequest::CopyOrder(own))
        .await
        .unwrap();
    position_is(&short.mock, "short 0.5", dec("-0.5")).await;
    let runner = copy_of(
        &leader,
        &[
            (&flat, follower(&flat.address, 1.0)),
            (&short, follower(&short.address, 1.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    // the leader closes its long: a pure close, nothing opens on the leader's side
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    let status = status_where(&runner, "both copies answered", |s| {
        s.followers
            .iter()
            .all(|f| f.copied + f.skipped + f.failed == 1)
    })
    .await;
    assert_eq!(entry(&status, &flat).skipped, 1, "nothing to reduce");
    assert_eq!(entry(&status, &short).skipped, 1);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(flat.held(), Decimal::ZERO, "no short was opened");
    assert_eq!(
        short.held(),
        dec("-0.5"),
        "and the short was not covered or doubled"
    );
    assert!(orders_sent(&flat).is_empty());
    drop(runner);
    for who in [leader, flat, short] {
        who.stopped().await;
    }
}

/// One follower whose exchange refuses, one whose desk is gone, one that works: the leader
/// trades on and the one that works copies every fill.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_offline_and_a_refused_follower_hold_up_nobody() {
    let (leader, refused, gone, working) = (
        member().await,
        member().await,
        member().await,
        member().await,
    );
    let runner = copy_of(
        &leader,
        &[
            (&refused, follower(&refused.address, 1.0)),
            (&gone, follower(&gone.address, 1.0)),
            (&working, follower(&working.address, 1.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    refused
        .mock
        .refuse(PERP_COIN, None, "Order could not immediately match", 50);
    let gone_address = gone.address.clone();
    gone.stopped().await;
    for (is_buy, open, reduce) in [(true, 1.0, 0.0), (true, 1.0, 0.0), (false, 0.0, 2.0)] {
        leader_trades(&leader.desk, is_buy, open, reduce).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    position_is(
        &working.mock,
        "the working follower flat after its two opens and a close",
        Decimal::ZERO,
    )
    .await;
    let (bought, sold) = traded(&working);
    assert_eq!((bought, sold), (dec("2"), dec("2")));
    let status = runner.status();
    let failed = status
        .followers
        .iter()
        .find(|f| f.address == gone_address)
        .unwrap();
    assert!(failed.failed >= 2, "{status:?}");
    assert_eq!(entry(&status, &working).copied, 3, "{status:?}");
    assert_eq!(refused.held(), Decimal::ZERO, "its exchange took nothing");
    // the refusal is in the refused desk's own log, the way every refused order is
    let log = wait_for("the refusal in its log", || async {
        let state = refused.desk.state();
        let texts = crate::core::mock_exchange_tests::texts_shown(&state);
        texts
            .iter()
            .any(|t| t.contains("could not immediately match"))
            .then_some(texts)
    })
    .await;
    assert!(!log.is_empty());
    assert!(status.running, "the copy goes on");
    drop(runner);
    for who in [leader, refused, working] {
        who.stopped().await;
    }
}

// ---------------------------------------------------------------------------------------------
// the group's limit, the emergency button, the fee of each account, the verified agent

/// The leader's sells, copied: a burst of fills in which the leader's loss crosses the group's
/// limit. Copying stops at that fill, nothing of what follows is copied, every account cancels and
/// flattens, and the reason is in every desk's log and in the status.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_group_limit_crossing_in_a_burst_stops_the_copy_and_flattens_every_account() {
    let (leader, a, b, c) = (
        member().await,
        member().await,
        member().await,
        member().await,
    );
    let runner = copy_of(
        &leader,
        &[
            (&a, follower(&a.address, 1.0)),
            (&b, follower(&b.address, 0.5)),
            (&c, follower(&c.address, 2.0)),
        ],
        GroupLimits {
            daily_loss_usd: Some(3.0),
            flatten_on_breach: true,
        },
        &[],
    )
    .await;
    // inside the limit everything is copied
    leader_trades(&leader.desk, true, 2.0, 0.0).await;
    position_is(&a.mock, "A's 2", dec("2")).await;
    position_is(&b.mock, "B's 1", dec("1")).await;
    position_is(&c.mock, "C's 4", dec("4")).await;
    assert!(runner.status().running);

    // the market falls 5 %: the leader sells at the new price (a loss of about $4, past the $3
    // limit), then buys twice in a row
    leader.mock.shock(PERP_COIN, "-5");
    book_below(&leader.desk, 39.0).await;
    leader_trades(&leader.desk, false, 0.0, 2.0).await;
    position_is(&leader.mock, "the leader sold", Decimal::ZERO).await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;

    let status = status_where(&runner, "the copy ended by the limit", |s| {
        s.ended.is_some()
    })
    .await;
    assert!(!status.running);
    let breach = status
        .group
        .breach
        .clone()
        .expect("the breach is in the status");
    assert!(
        breach.loss_usd >= 3.0 && breach.limit_usd == 3.0,
        "{breach:?}"
    );
    assert!(
        breach.reason.contains("the group lost $") && breach.reason.contains("(limit $3.00)"),
        "{}",
        breach.reason
    );
    // everything is flat, and the report says so account by account
    let report = status_where(&runner, "the report of the flatten", |s| s.report.is_some())
        .await
        .report
        .unwrap();
    assert!(report.flattened);
    assert_eq!(report.accounts.len(), 4, "the leader and three followers");
    assert!(report.accounts.iter().all(|o| o.ok), "{report:?}");
    for who in [&leader, &a, &b, &c] {
        position_is(&who.mock, "flat", Decimal::ZERO).await;
        assert_eq!(who.mock.open_orders(), 0);
    }
    // nothing after the breach was copied: no follower bought the leader's two buys, and none
    // followed its sell (the flatten closed their positions)
    assert_eq!(
        traded(&a).0,
        dec("2"),
        "{:#?}",
        leader
            .mock
            .fills()
            .iter()
            .map(|f| (
                f.is_buy,
                f.sz.to_string(),
                f.px.to_string(),
                f.closed_pnl.to_string()
            ))
            .collect::<Vec<_>>()
    );
    assert_eq!(traded(&b).0, dec("1"));
    assert_eq!(traded(&c).0, dec("4"));
    // the reason is written in every desk's log
    for who in [&leader, &a, &b, &c] {
        let texts = wait_for("the reason in the log", || async {
            let texts = texts_shown(&who.desk.state());
            texts
                .iter()
                .any(|t| t.contains("copy trading stopped") && t.contains("the group lost $"))
                .then_some(texts)
        })
        .await;
        assert!(!texts.is_empty());
    }
    // stopping the copy afterwards changes nothing: the page's Stop only clears the status
    drop(runner);
    for who in [leader, a, b, c] {
        who.stopped().await;
    }
}

/// With flattening switched off the limit still stops the copy and cancels, and leaves positions
/// where they are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_flattening_off_the_limit_stops_and_cancels_but_leaves_the_positions() {
    let (leader, a) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&a, follower(&a.address, 1.0))],
        GroupLimits {
            daily_loss_usd: Some(2.0),
            flatten_on_breach: false,
        },
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&a.mock, "A's 1", dec("1")).await;
    leader.mock.shock(PERP_COIN, "-8");
    book_below(&leader.desk, 39.0).await;
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    let status = status_where(&runner, "the report", |s| s.report.is_some()).await;
    let report = status.report.unwrap();
    assert!(!report.flattened);
    assert!(report
        .accounts
        .iter()
        .all(|o| o.ok && o.text.contains("cancelled")));
    assert!(!status.running && status.ended.is_some());
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        a.held(),
        Decimal::ONE,
        "its position stays: only a flatten closes it"
    );
    drop(runner);
    for who in [leader, a] {
        who.stopped().await;
    }
}

/// The group limit counts the accounts together: one that gains offsets one that loses, and
/// the unrealized part counts (an open position that falls trips the limit with no fill at all).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_loss_alone_trips_the_limit_without_any_new_fill() {
    let (leader, a) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&a, follower(&a.address, 1.0))],
        GroupLimits {
            daily_loss_usd: Some(5.0),
            flatten_on_breach: true,
        },
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 3.0, 0.0).await;
    position_is(&a.mock, "A's 3", dec("3")).await;
    // the mark falls 8 %: both hold 3 at about $40, an open loss of about $9.60 each
    leader.mock.shock(PERP_COIN, "-8");
    a.mock.shock(PERP_COIN, "-8");
    let status = status_where(&runner, "the limit tripped by open positions", |s| {
        s.ended.is_some()
    })
    .await;
    assert!(
        status
            .group
            .breach
            .as_ref()
            .unwrap()
            .reason
            .contains("since the UTC day began"),
        "{status:?}"
    );
    for who in [&leader, &a] {
        position_is(&who.mock, "flat", Decimal::ZERO).await;
    }
    drop(runner);
    for who in [leader, a] {
        who.stopped().await;
    }
}

/// A desk that never answers: nothing of the other desks waits for it.
fn silent_desk(address: &str) -> crate::desks::DeskLink {
    let (tx, rx) = mpsc::unbounded_channel();
    // the receiver is kept alive and never read: a desk that hangs
    std::mem::forget(rx);
    crate::desks::DeskLink {
        address: address.into(),
        tx,
        copy: broadcast::channel(4).0,
        epoch: Default::default(),
    }
}

/// FLATTEN ALL ACCOUNTS with copies in flight, one account that refuses every order, one that
/// is gone and one that never answers: the others are flat at once, the report says what each
/// account did, and no order opens anything after the press.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_accounts_with_copies_in_flight_and_accounts_that_fail() {
    let (leader, a, refusing, gone) = (
        member().await,
        member().await,
        member().await,
        member().await,
    );
    let silent = "0x00000000000000000000000000000000000000d9";
    let runner = copy_of(
        &leader,
        &[
            (&a, follower(&a.address, 1.0)),
            (&refusing, follower(&refusing.address, 1.0)),
            (&gone, follower(&gone.address, 1.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 2.0, 0.0).await;
    for who in [&leader, &a, &refusing, &gone] {
        position_is(&who.mock, "holding 2", dec("2")).await;
    }
    // from now on the exchange of one account refuses everything (its closes too), and one
    // account's desk is gone
    refusing
        .mock
        .refuse(PERP_COIN, None, "Order could not immediately match", 200);
    let (gone_address, gone_link) = (gone.address.clone(), gone.link());
    gone.stopped().await;

    // the leader keeps trading while the button is pressed
    let leader_handle = leader.link();
    let burst = tokio::spawn(async move {
        for _ in 0..3 {
            let order = CopyOrderParams {
                coin: PERP_COIN.into(),
                is_buy: true,
                reduce_sz: 0.0,
                open_sz: 1.0,
                slippage_bps: 100.0,
                max_order_usd: None,
                max_position_usd: None,
                source: "the leader's burst".into(),
            };
            let _ = leader_handle.request(ApiRequest::CopyOrder(order)).await;
        }
    });
    runner.halt("copying stopped: FLATTEN ALL ACCOUNTS was pressed");
    let mut targets = runner.targets();
    targets.push(crate::desks_group::Target {
        name: "Silent".into(),
        link: silent_desk(silent),
    });
    let started = Instant::now();
    let report = crate::desks_group::flatten_all(&targets, Duration::from_secs(8)).await;
    let took = started.elapsed();
    let _ = burst.await;
    // the accounts were handled together: the one that never answers costs its own 3 s, not
    // the sum of the others
    assert!(took < crate::test_timing::fuse_secs(9), "{took:?}");
    let of = |address: &str| {
        report
            .iter()
            .find(|o| o.address == address)
            .unwrap()
            .clone()
    };
    let (lead, good, refused, away, mute) = (
        of(&leader.address),
        of(&a.address),
        of(&refusing.address),
        of(&gone_address),
        of(silent),
    );
    assert!(good.ok && good.settled, "{good:?}");
    assert!(lead.ok, "{lead:?}");
    assert!(
        refused.ok && !refused.settled,
        "it took the order, its exchange refused the closes: {refused:?}"
    );
    assert_eq!(refused.positions_left, Some(1));
    assert!(!away.ok && away.text.contains("not running"), "{away:?}");
    assert!(
        !mute.ok && mute.text.contains("did not answer in 3 s"),
        "{mute:?}"
    );
    assert!(gone_link.tx.is_closed());
    // the status says why the copy ended
    let status = runner.status();
    assert!(!status.running);
    assert!(
        status
            .ended
            .as_deref()
            .is_some_and(|why| why.contains("FLATTEN ALL ACCOUNTS")),
        "{status:?}"
    );
    // flat where it can be, and nothing opened after the flatten: the last order each exchange
    // got from its desk is a reduce-only close
    position_is(&a.mock, "A flat", Decimal::ZERO).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    for who in [&a, &leader] {
        assert_eq!(who.held(), Decimal::ZERO, "still flat after a pause");
        let last = orders_sent(who).pop().unwrap();
        assert!(last.2, "the last order is a close: {last:?}");
    }
    // a copied order reaches a desk that is flattening and is refused by it
    let late = a
        .desk
        .handle
        .request(ApiRequest::CopyOrder(CopyOrderParams {
            coin: PERP_COIN.into(),
            is_buy: true,
            reduce_sz: 0.0,
            open_sz: 1.0,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "a late copy".into(),
        }))
        .await;
    assert!(
        late.as_ref().is_err_and(|why| why.contains("flattening")) || a.held() == Decimal::ZERO,
        "{late:?}"
    );
    drop(runner);
    for who in [leader, a, refusing] {
        who.stopped().await;
    }
}

/// Every account's order carries the fee of its own VIP tier: a Standard account the published
/// rate, an account in Pro under the code KERF none at all; the preview says the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_followers_order_carries_the_fee_of_its_own_tier() {
    let leader = member().await;
    let standard = member().await;
    let (pro_mock, pro_desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        mock.set_daily_volume(14, "2000000.0", "1000000.0");
        mock.set_referral(Some("KERF"), "130000000.0");
    })
    .await;
    let pro_address = account_of(&pro_desk).await;
    let pro = Member {
        mock: pro_mock,
        desk: pro_desk,
        address: pro_address,
    };
    // both read their tier from their own exchange before anything is sent
    for (who, tier) in [(&standard, "standard"), (&pro, "pro")] {
        wait_for("the tier read", || async {
            let summary = who
                .desk
                .handle
                .request(ApiRequest::DeskSummary)
                .await
                .ok()?;
            (summary["fee_tier"] == tier).then_some(())
        })
        .await;
    }
    assert_eq!(summary_of(&standard.desk).await["fee_bps"], 0.5);
    assert_eq!(summary_of(&pro.desk).await["fee_bps"], 0.0);
    let runner = copy_of(
        &leader,
        &[
            (&standard, follower(&standard.address, 1.0)),
            (&pro, follower(&pro.address, 1.0)),
        ],
        GroupLimits::default(),
        &[],
    )
    .await;
    // the preview of each follower's desk tells the rate before anything is sent
    // (a copied order takes: no builder code on it at any tier, so no KERF fee)
    for (who, bps) in [(&standard, 0.0), (&pro, 0.0)] {
        let preview = who
            .desk
            .handle
            .request(ApiRequest::CopyPreview(CopyOrderParams {
                coin: PERP_COIN.into(),
                is_buy: true,
                reduce_sz: 0.0,
                open_sz: 1.0,
                slippage_bps: 100.0,
                max_order_usd: None,
                max_position_usd: None,
                source: "a preview".into(),
            }))
            .await
            .unwrap();
        assert_eq!(preview["fee_bps"], bps, "{preview}");
        assert_eq!(preview["orders"][0]["size"], "1");
    }
    assert_eq!(standard.held(), Decimal::ZERO, "a preview sends nothing");
    assert!(orders_sent(&standard).is_empty());
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&standard.mock, "the Standard account's 1", Decimal::ONE).await;
    position_is(&pro.mock, "the Pro account's 1", Decimal::ONE).await;
    let builder = |who: &Member| -> Option<u64> {
        let order = who
            .mock
            .requests()
            .into_iter()
            .find(|r| r.kind() == "order")
            .unwrap()
            .action;
        order
            .get("builder")
            .filter(|b| !b.is_null())
            .map(|b| b["f"].as_u64().unwrap())
    };
    assert_eq!(
        builder(&standard),
        Some(0),
        "a copied order takes: KERF's code at a fee of 0 on the Standard account"
    );
    assert_eq!(
        builder(&pro),
        None,
        "no builder field on the Pro account under KERF"
    );
    drop(runner);
    for who in [leader, standard, pro] {
        who.stopped().await;
    }
}

/// The leader's last burst, as the preview takes it: the fills of one burst summed, with the
/// position they started from.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_leaders_last_burst_knows_where_the_position_started() {
    let leader = member().await;
    let nothing = leader.desk.handle.request(ApiRequest::CopyLastFill).await;
    assert!(nothing.unwrap_err().contains("no fill yet"));
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the 1", dec("1")).await;
    // a burst is what comes within 150 ms: the second order is a burst of its own
    tokio::time::sleep(Duration::from_millis(400)).await;
    leader_trades(&leader.desk, true, 2.0, 0.0).await;
    position_is(&leader.mock, "the 3", dec("3")).await;
    desk_holds(&leader.desk, "3").await;
    let handle = &leader.desk.handle;
    let wait_burst = |sz: f64| async move {
        let mut last = Value::Null;
        for _ in 0..100 {
            last = handle.request(ApiRequest::CopyLastFill).await.unwrap();
            if (last["sz"].as_f64().unwrap() - sz).abs() < 1e-9 {
                return last;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("no burst of {sz}: the last one was {last}");
    };
    // the second order took two levels (0.6 then 1.4): one burst of 2, from a long of 1
    let burst = wait_burst(2.0).await;
    assert_eq!(burst["coin"], PERP_COIN);
    assert_eq!(burst["is_buy"], true);
    assert!(
        (burst["start_position"].as_f64().unwrap() - 1.0).abs() < 1e-9,
        "{burst}"
    );
    assert!(burst["fills"].as_u64().unwrap() >= 2, "{burst}");
    // a sell of the whole long of 3: one burst, from a position of 3
    tokio::time::sleep(Duration::from_millis(400)).await;
    leader_trades(&leader.desk, false, 0.0, 3.0).await;
    let burst = wait_burst(3.0).await;
    assert_eq!(burst["is_buy"], false);
    assert!(
        (burst["start_position"].as_f64().unwrap() - 3.0).abs() < 1e-9,
        "{burst}"
    );
    stop(leader.desk).await;
}

/// An account whose agent the exchange does not know is not ready to be armed, and the words say
/// which account lacks what and where to fix it; an approved one is ready.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_without_an_approved_agent_is_not_ready_and_says_why() {
    let ready = member().await;
    // a desk whose agent key is not the one the exchange approved for the account
    let user = Wallet::random().address();
    let approved = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &approved.address().to_hex()).await;
    let desk = LiveDesk::start(&mock, user, Wallet::random());
    let unapproved = wait_for("the exchange's word on the agent", || async {
        let summary = summary_of(&desk).await;
        (summary["agent_approved"] == false).then_some(summary)
    })
    .await;
    let lacks = crate::desks_group::lacks(&user.to_hex(), "Hedge", &unapproved);
    assert_eq!(lacks.len(), 1, "{lacks:?}");
    assert_eq!(lacks[0].what, "agent_not_approved");
    assert!(
        lacks[0].text.starts_with("Hedge (")
            && lacks[0]
                .text
                .contains("its agent is not approved for this account")
            && lacks[0].text.contains("Setup, Account & Mode, step 2"),
        "{}",
        lacks[0].text
    );
    // the approved account has none
    let ok = wait_for("the approval read", || async {
        let summary = summary_of(&ready.desk).await;
        (summary["agent_approved"] == true).then_some(summary)
    })
    .await;
    assert!(crate::desks_group::lacks(&ready.address, "Main", &ok).is_empty());
    assert_eq!(ok["role"]["kind"], "master");
    stop(desk).await;
    ready.stopped().await;
}

/// What an account made today survives a restart: the journal's rows of the day are read back, and
/// the figure is realized after fees plus the open position's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_days_figure_includes_what_the_journal_held_before_the_restart() {
    let (mock, mut desk) = desk_on(&[PERP_COIN]).await;
    let user = Address::from_hex(&account_of(&desk).await).unwrap();
    leader_trades(&desk, true, 2.0, 0.0).await;
    position_is(&mock, "the 2 bought", dec("2")).await;
    desk_holds(&desk, "2").await;
    mock.shock(PERP_COIN, "-5");
    book_below(&desk, 39.0).await;
    leader_trades(&desk, false, 0.0, 2.0).await;
    position_is(&mock, "the 2 sold", Decimal::ZERO).await;
    let first = wait_for("the loss in the figure", || async {
        let day = desk.handle.request(ApiRequest::DayPnl).await.ok()?;
        (day["realized_usd"].as_f64()? < -3.0).then_some(day)
    })
    .await;
    assert!(
        first["complete"] == true,
        "no journal rows were missing: {first}"
    );
    let realized = first["realized_usd"].as_f64().unwrap();
    // it is the exchange's closed pnl less the fees, to the cent
    let fills = mock.fills();
    let want: Decimal = fills.iter().map(|f| f.closed_pnl - f.fee_usd()).sum();
    assert!(
        (realized - want.to_string().parse::<f64>().unwrap()).abs() < 0.01,
        "{realized} vs {want}"
    );
    let dir = desk.dir.clone();
    // the journal is on disk before the desk goes
    tokio::time::sleep(Duration::from_millis(300)).await;
    desk.handle.shutdown().await;

    // the same account on the same folder, with an agent of its own (the figure needs none)
    let mut again = LiveDesk::start_in(&mock, user, Wallet::random(), dir.clone());
    let day = wait_for("the figure with the earlier rows", || async {
        let day = again.handle.request(ApiRequest::DayPnl).await.ok()?;
        (day["complete"] == true).then_some(day)
    })
    .await;
    let kept = day["realized_usd"].as_f64().unwrap();
    assert!(
        (kept - realized).abs() < 0.005,
        "{kept} vs {realized}: {day}"
    );
    // the exchange replays the account's recent fills when the desk connects and the journal has
    // them too: the figure above is what each was counted as, once
    assert_eq!(day["fills"].as_u64().unwrap(), 3, "{day}");
    assert_eq!(day["day_start_ms"].as_u64().unwrap() % 86_400_000, 0);
    again.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Copy Stagger on the wire: one fill of the leader, four followers, a gap of 60 ms. Each
/// follower's order reaches its exchange about 60 ms after the one before it - a burst from one
/// address arrives as a short queue, not as one packet - and every follower still gets its copy.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_copies_of_one_fill_leave_a_stagger_apart() {
    const GAP_MS: u64 = 60;
    let (leader_mock, leader) = desk_on(&[PERP_COIN]).await;
    let mut desks = Vec::new();
    for _ in 0..4 {
        desks.push(desk_on(&[PERP_COIN]).await);
    }
    let leader_address = account_of(&leader).await;
    let mut addresses = Vec::new();
    for (_, desk) in &desks {
        addresses.push(account_of(desk).await);
    }
    let followers: Vec<Follower> = addresses.iter().map(|a| follower(a, 0.5)).collect();
    let config = CopyConfig {
        stagger_ms: Some(GAP_MS),
        leader: leader_address.clone(),
        followers: followers.clone(),
        slippage_bps: 100.0,
        group: Default::default(),
    };
    assert_eq!(config.stagger(), GAP_MS);
    let runner = CopyRunner::start(
        config,
        leader.handle.link(&leader_address),
        followers
            .iter()
            .cloned()
            .zip(
                desks
                    .iter()
                    .zip(&addresses)
                    .map(|((_, desk), a)| desk.handle.link(a)),
            )
            .collect(),
        Arc::default(),
        Default::default(),
    )
    .await
    .unwrap();
    // the first fill warms every follower's book; its timing is not measured
    leader_trades(&leader, true, 1.0, 0.0).await;
    position_is(&leader_mock, "the leader's long", Decimal::ONE).await;
    for (mock, _) in &desks {
        position_is(mock, "a follower's half", Decimal::new(5, 1)).await;
    }
    let seen: Vec<usize> = desks
        .iter()
        .map(|(mock, _)| mock.requests().len())
        .collect();
    // the measured one
    leader_trades(&leader, true, 1.0, 0.0).await;
    for (mock, _) in &desks {
        position_is(mock, "a follower's whole", Decimal::ONE).await;
    }
    let arrived: Vec<u64> = desks
        .iter()
        .zip(&seen)
        .map(|((mock, _), from)| {
            mock.requests()[*from..]
                .iter()
                .find(|r| r.kind() == "order")
                .expect("the copy reached the follower's exchange")
                .time
        })
        .collect();
    let gaps: Vec<i64> = arrived
        .windows(2)
        .map(|w| w[1] as i64 - w[0] as i64)
        .collect();
    println!(
        "copies arrived at +{:?} ms of the first; gaps {gaps:?} (set: {GAP_MS} ms)",
        arrived.iter().map(|t| t - arrived[0]).collect::<Vec<_>>()
    );
    // Copy k is due k gaps after the first. The schedule is checked from the first copy and not gap
    // by gap: a follower that a loaded machine delays by 40 ms makes its own gap 40 ms long and the
    // next one 40 ms short, and gaps of 12 and 24 ms were seen with the machine at load 30 (head and
    // this tree alike, one run in 40). A stagger that did not work puts every copy at about 0, one
    // that doubled puts the last at about 360: both are far outside.
    for (k, at) in arrived.iter().enumerate() {
        let late = (*at - arrived[0]) as i64 - k as i64 * GAP_MS as i64;
        assert!(
            (-40..=90).contains(&late),
            "the followers leave about {GAP_MS} ms apart, in their order: copy {k} came {late} ms off its time, gaps {gaps:?}"
        );
    }
    assert!(
        arrived[3] - arrived[0] >= 3 * GAP_MS - 40,
        "the burst is spread over three gaps: {arrived:?}"
    );
    drop(runner);
    stop(leader).await;
    for (_, desk) in desks {
        stop(desk).await;
    }
}

// ----- (v1.2.2) a follower's close no longer depends on its account snapshot ------------------
//
// Before v1.2.2 a follower desk cut a copied close to the position of its last account snapshot.
// The snapshot is behind the account for a moment after each of the desk's own fills, and for as
// long as the read fails; a close of the leader that came then was skipped or cut short, was not
// tried again, and the follower kept a position its leader had left. Found on the Windows runner
// of CI, where two tests above timed out waiting for a follower to be flat.

/// The leader and one follower at 1x, the leader long 1 and the follower with it.
async fn pair_long_one(ratio: f64, held: &str) -> (Member, Member, CopyRunner) {
    let (leader, late) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&late, follower(&late.address, ratio))],
        GroupLimits::default(),
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    position_is(&late.mock, "the follower's share", dec(held)).await;
    (leader, late, runner)
}

/// The follower's account reads fail (HTTP 429: every desk is behind one IP address) from before
/// the leader's entry until after its exit, so the follower's desk never reads the position it
/// took. Its own fill on the stream told it: the close is copied all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follower_whose_account_reads_fail_still_closes_with_its_leader() {
    let (leader, late) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&late, follower(&late.address, 1.0))],
        GroupLimits::default(),
        &[],
    )
    .await;
    late.mock
        .fail_info("clearinghouseState", None, 429, 100_000);
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    position_is(&late.mock, "the follower's 1", Decimal::ONE).await;
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    position_is(
        &late.mock,
        "the follower flat though its account reads fail",
        Decimal::ZERO,
    )
    .await;
    assert_eq!(
        orders_sent(&late),
        vec![(true, Decimal::ONE, false), (false, Decimal::ONE, true)],
        "one entry, one reduce-only close of exactly what it held"
    );
    late.mock.heal_info();
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// The follower's snapshot is late: for 20 s `clearinghouseState` answers the account as it was
/// before the entry (flat). The leader goes in and out meanwhile, and so does the follower.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_that_comes_before_the_followers_snapshot_shows_the_entry_is_copied() {
    let (leader, late) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&late, follower(&late.address, 1.0))],
        GroupLimits::default(),
        &[],
    )
    .await;
    late.mock.freeze_account(20_000);
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    position_is(&late.mock, "the follower's 1", Decimal::ONE).await;
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    position_is(
        &late.mock,
        "the follower flat though its snapshot never showed the entry",
        Decimal::ZERO,
    )
    .await;
    assert_eq!(
        orders_sent(&late),
        vec![(true, Decimal::ONE, false), (false, Decimal::ONE, true)]
    );
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// The second failure on CI: the follower at 0.5x holds 0.5, the leader closes 0.6 and then the
/// rest. The follower's last close is 0.2 - under $10, allowed because it is all the follower
/// holds. With a snapshot that still showed 0.5 it was "not the whole position" and was dropped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_last_small_close_goes_out_though_the_snapshot_is_one_close_behind() {
    let (leader, half, runner) = pair_long_one(0.5, "0.5").await;
    desk_holds(&half.desk, "0.5").await;
    // from here on the snapshot keeps saying 0.5
    half.mock.freeze_account(20_000);
    leader_trades(&leader.desk, false, 0.0, 0.6).await;
    position_is(&leader.mock, "the leader's 0.4 left", dec("0.4")).await;
    position_is(&half.mock, "the follower's 0.2 left", dec("0.2")).await;
    leader_trades(&leader.desk, false, 0.0, 0.4).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    position_is(
        &half.mock,
        "the follower flat: its last 0.2 is the whole position",
        Decimal::ZERO,
    )
    .await;
    let (bought, sold) = traded(&half);
    assert_eq!((bought, sold), (dec("0.5"), dec("0.5")));
    drop(runner);
    for who in [leader, half] {
        who.stopped().await;
    }
}

/// The follower's desk sees nothing of its entry when the leader's close arrives: its exchange
/// pushes no fills (a quiet socket) and the snapshot is two seconds behind. The close cannot be
/// sent then - there is nothing to close as far as the desk knows - and is owed, not dropped:
/// the desk sends it as soon as the snapshot shows the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_the_follower_could_not_send_yet_is_sent_when_it_sees_its_position() {
    let (leader, blind) = (member().await, member().await);
    let runner = copy_of(
        &leader,
        &[(&blind, follower(&blind.address, 1.0))],
        GroupLimits::default(),
        &[],
    )
    .await;
    blind.mock.quiet_market(true);
    blind.mock.freeze_account(2_000);
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    position_is(&blind.mock, "the follower's 1", Decimal::ONE).await;
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    let status = status_where(&runner, "both copies answered", |s| {
        s.followers
            .iter()
            .all(|f| f.copied + f.skipped + f.failed == 2)
    })
    .await;
    // on a machine fast enough for the close to arrive inside those two seconds, the copier is
    // told that the close waits (on a slower one the snapshot was in and the close went at once)
    let row = entry(&status, &blind);
    if row.skipped == 1 {
        let last = row.last.clone().unwrap_or_default();
        assert!(
            last.contains("waits until this desk has seen its own position"),
            "{last}"
        );
    }
    position_is(
        &blind.mock,
        "the follower flat once its desk saw the position",
        Decimal::ZERO,
    )
    .await;
    assert_eq!(
        orders_sent(&blind),
        vec![(true, Decimal::ONE, false), (false, Decimal::ONE, true)]
    );
    blind.mock.quiet_market(false);
    drop(runner);
    for who in [leader, blind] {
        who.stopped().await;
    }
}

/// The check against the leader: a follower whose exchange refuses its close still holds the
/// position after the leader is flat. `LEFT_BEHIND_AFTER_MS` later the copier lists it (the page
/// shows the row with its Align button) and says so on both desks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follower_still_holding_after_its_leader_closed_is_raised_by_the_copier() {
    let (leader, stuck, runner) = pair_long_one(1.0, "1").await;
    stuck
        .mock
        .refuse(PERP_COIN, None, "Order could not immediately match", 1_000);
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    let status = status_where(&runner, "the follower left behind in the status", |s| {
        !s.desync.is_empty()
    })
    .await;
    assert_eq!(status.desync.len(), 1, "{:?}", status.desync);
    let row = &status.desync[0];
    assert_eq!(
        (row.follower.as_str(), row.leader_szi, row.follower_szi),
        (stuck.address.as_str(), 0.0, 1.0)
    );
    assert!(
        status
            .events
            .iter()
            .any(|e| e.text.contains("is still LONG 1") && e.text.contains("the leader is flat")),
        "{:?}",
        status.events
    );
    assert_eq!(stuck.held(), Decimal::ONE, "nothing closes it by itself");
    stuck.mock.heal();
    drop(runner);
    for who in [leader, stuck] {
        who.stopped().await;
    }
}

// ---------------------------------------------------------------------------------------------
// (v1.2.3) a copied close that the exchange answers with HTTP 429. Before, the answer ended it:
// the follower kept a position its leader had closed, and the close that was owed while it
// waited asked for the account every second whatever the exchange said.

/// A member whose desk gives up an owed close after `deadline_ms` instead of a minute.
async fn member_with_deadline(deadline_ms: u64) -> Member {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let dir = std::env::temp_dir().join(format!(
        "kerf-mock-exchange-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, move |core| {
        core.copy_owed_deadline_for_tests(deadline_ms)
    });
    ready(&mock, &desk, &[PERP_COIN]).await;
    let address = account_of(&desk).await;
    Member {
        mock,
        desk,
        address,
    }
}

/// The reduce-only orders of `mock`'s `/exchange` requests, as (HTTP status, time): the closes
/// that reached it, the refused ones and the accepted one.
fn close_requests(mock: &MockExchange) -> Vec<(u16, u64)> {
    mock.requests()
        .into_iter()
        .filter(|r| r.kind() == "order" && r.action["orders"][0]["r"] == true)
        .map(|r| (r.status, r.time))
        .collect()
}

/// The follower's close is answered with HTTP 429 twice. It goes back into the debt each time and
/// is sent again through the rate guard - which spaces the tries while it pushes back - until it
/// fills: one close filled, nothing more than the follower held, and the log says what happened.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copied_close_refused_with_429_is_sent_again_through_the_guard_until_it_fills() {
    let (leader, late, runner) = pair_long_one(1.0, "1").await;
    desk_holds(&late.desk, "1").await;
    late.mock.fail_exchange(429, 2, false);
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    position_is(
        &late.mock,
        "the follower flat after the 429s",
        Decimal::ZERO,
    )
    .await;
    let closes = close_requests(&late.mock);
    let statuses: Vec<u16> = closes.iter().map(|(status, _)| *status).collect();
    assert_eq!(
        statuses.iter().filter(|s| **s == 200).count(),
        1,
        "exactly one close was accepted: {statuses:?}"
    );
    assert_eq!(statuses.last(), Some(&200), "{statuses:?}");
    assert!(
        statuses.contains(&429),
        "the close was refused at least once and sent again: {statuses:?}"
    );
    // the rate guard spaces the tries while it pushes back: never closer than a second
    for pair in closes.windows(2) {
        assert!(
            pair[1].1 - pair[0].1 >= 900,
            "tries a second apart at least: {closes:?}"
        );
    }
    // it sold exactly what it held, once
    assert_eq!(traded(&late), (Decimal::ONE, Decimal::ONE));
    late.desk
        .state_where("the log says the close went back into the debt", |s| {
            texts_shown(s)
                .iter()
                .any(|t| t.contains("refused for the rate limit") && t.contains("back in the debt"))
        })
        .await;
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// The exchange answers every close with HTTP 429 long past its deadline. The person is told that
/// the follower holds more than its leader does; the close stays owed, is tried at a slower pace
/// and goes when the exchange takes it: once, and nothing is oversold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copied_close_refused_with_429_past_its_deadline_is_said_and_made_later() {
    let (leader, late) = (member().await, member_with_deadline(5_000).await);
    let runner = copy_of(
        &leader,
        &[(&late, follower(&late.address, 1.0))],
        GroupLimits::default(),
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    position_is(&leader.mock, "the leader's 1", Decimal::ONE).await;
    position_is(&late.mock, "the follower's 1", Decimal::ONE).await;
    desk_holds(&late.desk, "1").await;
    late.mock.fail_exchange(429, 10_000, false);
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&leader.mock, "the leader flat", Decimal::ZERO).await;
    late.desk
        .state_where("the desk says the close could not be sent", |s| {
            texts_shown(s).iter().any(|t| {
                t.starts_with("COPY: a close of 1 ")
                    && t.contains("could not be sent in 5 s")
                    && t.contains("refused it for its rate limit")
                    && t.contains("may hold a position its leader has closed")
            })
        })
        .await;
    let closes = close_requests(&late.mock);
    assert!(closes.len() >= 2, "it was tried more than once: {closes:?}");
    assert!(
        closes.iter().all(|(status, _)| *status == 429),
        "every try was refused: {closes:?}"
    );
    for pair in closes.windows(2) {
        assert!(
            pair[1].1 - pair[0].1 >= 900,
            "spaced by the guard: {closes:?}"
        );
    }
    // nothing oversold: it still holds what it held and sold nothing
    assert_eq!(late.held(), Decimal::ONE);
    assert_eq!(traded(&late), (Decimal::ONE, Decimal::ZERO));
    // the exchange answers again: the close is made, whole and once
    late.mock.heal();
    position_is(&late.mock, "the follower flat at last", Decimal::ZERO).await;
    assert_eq!(traded(&late), (Decimal::ONE, Decimal::ONE));
    let taken = close_requests(&late.mock);
    assert_eq!(taken.iter().filter(|(status, _)| *status == 200).count(), 1);
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// Ten accounts that copy one another - the leader and nine followers, each a desk on a mock of its
/// own that lists eleven dexes as mainnet does, so each start reads as much at once as a real one -
/// keep the sockets of their mocks (both ends of every connection, all in this process) under a
/// stated number from the first start to the last stop. The suite runs a dozen such desks at once
/// on a runner whose limit is 1,024 descriptors; with the HTTP client keeping every connection a
/// start had needed, ten desks held about twice this bound and the copy tests ran out of
/// descriptors now and then ("a free local port").
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ten_accounts_copying_hold_a_bounded_number_of_sockets() {
    use super::mock_sockets_tests::{SocketPeak, TEN_ACCOUNTS_SOCKET_BOUND};
    let peak = SocketPeak::start();
    let mut group = Vec::new();
    for _ in 0..10 {
        // watched before the desk starts: its start is the largest burst of connections it makes
        let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
            mock.list_more_dexes(9);
            peak.watch(mock);
        })
        .await;
        let address = account_of(&desk).await;
        group.push(Member {
            mock,
            desk,
            address,
        });
    }
    let (leader, followers) = group.split_first().unwrap();
    let runner = copy_of(
        leader,
        &followers
            .iter()
            .map(|who| (who, follower(&who.address, 1.0)))
            .collect::<Vec<_>>(),
        GroupLimits::default(),
        &[],
    )
    .await;
    leader_trades(&leader.desk, true, 1.0, 0.0).await;
    for who in &group {
        position_is(&who.mock, "everyone long 1", Decimal::ONE).await;
    }
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    for who in &group {
        position_is(&who.mock, "everyone flat again", Decimal::ZERO).await;
    }
    drop(runner);
    for who in group {
        who.stopped().await;
    }
    let most = peak.finish();
    assert!(
        most <= TEN_ACCOUNTS_SOCKET_BOUND,
        "ten accounts held {most} sockets of their mocks at one moment, more than the {TEN_ACCOUNTS_SOCKET_BOUND} they may"
    );
}

// ----- a close whose answer was lost ----------------------------------------------------------

/// Waits until the desk owes no close and has none on its way.
async fn nothing_owed(desk: &LiveDesk) {
    wait_for("the desk to owe nothing", || async {
        let active = desk.handle.request(ApiRequest::ActiveCount).await.ok()?;
        let blockers = active["blockers"].as_array()?;
        let owed = |b: &Value| b.as_str().unwrap().starts_with(COPIED_CLOSE_OWED);
        (!blockers.iter().any(owed)).then_some(())
    })
    .await;
}

/// The client order ids of the closes that the exchange of `who` was sent.
fn closes_sent(who: &Member) -> Vec<String> {
    let requests = who.mock.requests().into_iter();
    requests
        .filter(|r| r.kind() == "order")
        .map(|r| r.action["orders"][0].clone())
        .filter(|order| order["r"] == true)
        .map(|order| order["c"].as_str().unwrap().to_string())
        .collect()
}

/// The exchange makes the follower's close and its answer is lost. The desk asks what became of the
/// order before it does anything else: nothing is sent a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copied_close_made_without_an_answer_is_not_sent_again() {
    let (leader, late, runner) = pair_long_one(1.0, "1").await;
    desk_holds(&late.desk, "1").await;
    late.mock.fail_exchange(502, 1, true);
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&late.mock, "the follower flat", Decimal::ZERO).await;
    nothing_owed(&late.desk).await;
    assert_eq!(closes_sent(&late).len(), 1);
    assert_eq!(traded(&late), (Decimal::ONE, Decimal::ONE));
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// The follower's close never reached the exchange. It is sent again once the exchange has said that
/// it knows no such order, and as an order of its own: "duplicate" cannot be the answer to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copied_close_that_never_arrived_is_sent_again_as_a_new_order() {
    let (leader, late, runner) = pair_long_one(1.0, "1").await;
    desk_holds(&late.desk, "1").await;
    late.mock.fail_exchange(502, 1, false);
    leader_trades(&leader.desk, false, 0.0, 1.0).await;
    position_is(&late.mock, "the follower flat", Decimal::ZERO).await;
    nothing_owed(&late.desk).await;
    let sent = closes_sent(&late);
    assert_eq!(sent.len(), 2);
    assert_ne!(sent[0], sent[1]);
    assert_eq!(traded(&late), (Decimal::ONE, Decimal::ONE));
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

// ---------------------------------------------------------------------------------------------
// fills of the leader that follow each other within `COPY_BATCH_MS`, on another market or side

/// The copy of a leader whose fills the test itself hands to the copier, one right after the
/// other: how far apart they come does not hang on the speed of the machine.
async fn told_copy(
    leader: &Member,
    late: &Member,
) -> (broadcast::Sender<copy_desk::CopyFill>, CopyRunner) {
    let (told, _) = broadcast::channel(64);
    let link = crate::desks::DeskLink {
        copy: told.clone(),
        ..leader.link()
    };
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader.address.clone(),
        followers: vec![follower(&late.address, 1.0)],
        slippage_bps: 100.0,
        group: GroupLimits::default(),
    };
    let followers = vec![(follower(&late.address, 1.0), late.link())];
    let runner = CopyRunner::start(config, link, followers, Arc::default(), HashMap::new())
        .await
        .unwrap();
    (told, runner)
}

fn told_fill(tid: u64, coin: &str, is_buy: bool, sz: f64, start: f64) -> copy_desk::CopyFill {
    copy_desk::CopyFill {
        tid,
        coin: coin.into(),
        is_buy,
        sz,
        px: 40.0,
        start_position: start,
        time_ms: now_ms(),
        spot: false,
    }
}

/// What `who` holds of each market once it holds nothing, or after ten seconds.
async fn left_of(who: &Member, coins: &[&str]) -> Vec<Decimal> {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let left: Vec<Decimal> = coins.iter().map(|c| who.mock.position(c)).collect();
        if left.iter().all(|szi| szi.is_zero()) || std::time::Instant::now() >= end {
            return left;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The leader closes two markets one right after the other (a FLATTEN ALL does): both copies close.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_leader_that_closes_two_markets_at_once_closes_both_copies() {
    let coins = [PERP_COIN, "ETH"];
    let leader = member().await;
    let (mock, desk) = desk_on(&coins).await;
    let address = account_of(&desk).await;
    let late = Member {
        mock,
        desk,
        address,
    };
    let (told, runner) = told_copy(&leader, &late).await;
    let sizes = [(1, PERP_COIN, 1.0), (2, "ETH", 0.05)];
    for (tid, coin, size) in sizes {
        told.send(told_fill(tid, coin, true, size, 0.0)).unwrap();
        wait_for("the open to be copied", || async {
            (late.mock.position(coin) == dec(&size.to_string())).then_some(())
        })
        .await;
    }
    for (tid, coin, size) in sizes {
        let close = told_fill(tid + 2, coin, false, size, size);
        told.send(close).unwrap();
    }
    let left = left_of(&late, &coins).await;
    let status = runner.status();
    assert_eq!(
        left,
        [Decimal::ZERO; 2],
        "the leader is flat, the copy is not: {} of 4 fills copied, {} said to be missed",
        status.fills,
        status.missed
    );
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}

/// The leader closes right after it opened: the copy closes too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_leader_that_closes_right_after_its_open_closes_the_copy() {
    let (leader, late) = (member().await, member().await);
    let (told, runner) = told_copy(&leader, &late).await;
    told.send(told_fill(1, PERP_COIN, true, 1.0, 0.0)).unwrap();
    told.send(told_fill(2, PERP_COIN, false, 1.0, 1.0)).unwrap();
    wait_for("the open to be copied", || async {
        (!orders_of(&late.mock).is_empty()).then_some(())
    })
    .await;
    // (an order is heard before it fills)
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    let left = left_of(&late, &[PERP_COIN]).await;
    let status = runner.status();
    assert_eq!(
        left,
        [Decimal::ZERO],
        "the leader is flat, the copy is not: {} of 2 fills copied, {} said to be missed",
        status.fills,
        status.missed
    );
    drop(runner);
    for who in [leader, late] {
        who.stopped().await;
    }
}
