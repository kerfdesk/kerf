// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! One table for one cause: a read that matters stands behind reads that do not in the minute of the exchange's
//! allowance (25.12: connecting 90 s, FLATTEN ALL 28 s, a lost feed 46 s, the orders after a LIVE start 55 s). A LIVE desk
//! on eleven dexes with a position, its stop and an order at rest; then something happens, and in the same moment that
//! order fills, an order is placed from elsewhere and the answer to an order of the desk is lost. The table says after
//! how many seconds the desk knows each.

use super::mock_chaos_tests::{long_position, maker, ready, shown_position, stop_at, until};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_STANDARD_COIN, PERP_COIN};
use hl_core::client::ip_weight;

/// The desk has this long to know everything; what it does not know by then is `-`.
const LOOK: Duration = Duration::from_secs(75);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Case {
    LiveStart,
    Reconnect,
    WalletConnected,
    FlattenAll,
    CancelAll,
    TenCoins,
    SecondWindow,
    /// two LIVE desks start at the same time
    TwoStarts,
    TenAccounts,
    /// nothing is left of the allowance, KERF's reads or not
    Spent,
}

const CASES: [Case; 10] = [
    Case::LiveStart,
    Case::Reconnect,
    Case::WalletConnected,
    Case::FlattenAll,
    Case::CancelAll,
    Case::TenCoins,
    Case::SecondWindow,
    Case::TwoStarts,
    Case::TenAccounts,
    Case::Spent,
];

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// What the minute holds is brought up to this.
fn spend_up_to(mock: &MockExchange, share_pct: u32) {
    let goal = ip_weight::cap() * share_pct / 100;
    let used = ip_weight::used(&mock.api_url, now_ms());
    ip_weight::note(&mock.api_url, goal.saturating_sub(used), now_ms());
}

/// Whether one stop covers all of it (two desks of one account have a stop each: their sum says nothing).
fn covered_by_one(mock: &MockExchange, size: Decimal) -> bool {
    let mut stops = mock.orders().into_iter().filter(|o| o.trigger_px.is_some());
    stops.any(|o| o.sz == size)
}

fn stopped(mock: &MockExchange) -> Decimal {
    let orders = mock.orders();
    let stops = orders.iter().filter(|o| o.trigger_px.is_some());
    stops.map(|o| o.sz).sum()
}

fn asked(mock: &MockExchange) -> u64 {
    let info = mock.coverage().info;
    info.get("orderStatus").copied().unwrap_or_default()
}

fn order(coin: &str, px: f64, size: f64) -> ApiRequest {
    let order = json!({ "coin": coin, "is_buy": true, "px": px, "size": size, "post_only": true });
    ApiRequest::LimitOrder(serde_json::from_value(order).unwrap())
}

/// The seconds after which the desk knew: positions, orders, fills, the fate of the order without an answer, the stop.
type Row = [Option<f64>; 5];

async fn measured(case: Case, full: bool) -> (Case, bool, Row, u32) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    let mut desk = LiveDesk::start(&mock, user, agent);
    let coins = ["ETH", PERP_COIN, HIP3_STANDARD_COIN];
    let followed = if case == Case::SecondWindow { 3 } else { 2 };
    ready(&mock, &desk, &coins[..followed]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    if case == Case::SecondWindow {
        // (a look at the positions is one read a dex)
        let order = json!({ "coin": HIP3_STANDARD_COIN, "is_buy": true, "usd": 100.0 });
        let order = ApiRequest::MarketOrder(serde_json::from_value(order).unwrap());
        desk.handle.request(order).await.unwrap();
        until("the other position", || {
            !mock.position(HIP3_STANDARD_COIN).is_zero()
        })
        .await;
    }
    let stop = ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_at(3.0).unwrap(),
    };
    desk.handle.request(stop).await.unwrap();
    until("the stop", || stopped(&mock) == dec("0.05")).await;
    let rests = order("ETH", 1990.0, 0.05);
    desk.handle.request(rests).await.unwrap();
    until("the order", || mock.orders().len() == 2).await;
    // (a silence of the feed means something once the feed was heard for a while)
    tokio::time::sleep(Duration::from_millis(3_500)).await;

    ip_weight::pace_host(&mock.api_url);
    let start = matches!(case, Case::LiveStart | Case::TwoStarts);
    if start {
        desk.handle.shutdown().await;
    }
    if !full {
        // (the start of this very desk leaves the minute)
        tokio::time::sleep(Duration::from_secs(62)).await;
    }
    let sent_before = mock.requests().len();
    match (case, full) {
        (Case::Spent, _) => spend_up_to(&mock, 100),
        (_, true) => spend_up_to(&mock, ip_weight::READ_SHARE_PCT),
        // KERF was started and went LIVE within seconds
        (Case::LiveStart | Case::TwoStarts, false) => ip_weight::note(&mock.api_url, 200, now_ms()),
        _ => {}
    }
    // what happens on the exchange in that moment
    let moved = || {
        // (the others step back under it and return: an empty book would fire the stop)
        mock.set_book("ETH", &[("1989.9", "50")], &[("2000.1", "50")]);
        mock.taker("ETH", false, "1990", "0.05");
        mock.set_book("ETH", &[("1999.9", "50")], &[("2000.1", "50")]);
        mock.resting_from_elsewhere("ETH", true, "1500", "0.02");
    };
    if case == Case::Reconnect {
        mock.stall_streams(true);
        desk.state_where("the feed is lost", |s| {
            s["feed_watchdog"]["state"] == "STALE_FEED"
        })
        .await;
        moved();
        mock.stall_streams(false);
    }
    let mut second = None;
    let mut others = Vec::new();
    let exits = matches!(case, Case::FlattenAll | Case::CancelAll);
    let began = Instant::now();
    match case {
        Case::LiveStart | Case::TwoStarts => {
            moved();
            let dir = desk.dir.clone();
            if case == Case::TwoStarts {
                let dir = desk.dir.join("second");
                std::fs::create_dir_all(&dir).unwrap();
                let agent = Wallet::from_hex(&key).unwrap();
                second = Some(LiveDesk::start_tweaked(&mock, user, agent, dir, |core| {
                    core.cloid_tag = 9
                }));
            }
            let agent = Wallet::from_hex(&key).unwrap();
            desk = LiveDesk::start_tweaked(&mock, user, agent, dir, |core| core.cloid_tag = 7);
        }
        Case::WalletConnected => {
            let refresh = desk.handle.request(ApiRequest::RefreshOnboarding);
            let check = desk.handle.request(ApiRequest::OnboardingCheck);
            let address = Wallet::random().address();
            let look = desk.handle.request(ApiRequest::AccountPreview { address });
            let asked = async { tokio::join!(refresh, check, look) };
            let _ = tokio::time::timeout(Duration::from_millis(200), asked).await;
        }
        Case::FlattenAll => {
            let sell_spot = Some(false);
            let flat = desk.handle.request(ApiRequest::FlattenAll { sell_spot });
            flat.await.unwrap();
        }
        Case::CancelAll => {
            mock.resting_from_elsewhere("ETH", true, "1500", "0.02");
            desk.handle.request(ApiRequest::CancelAll).await.unwrap();
        }
        Case::TenCoins => {
            for n in 0..10 {
                let coin = if n % 2 == 0 { PERP_COIN } else { "ETH" };
                let coin = coin.to_string();
                let _ = desk.handle.request(ApiRequest::Select { coin }).await;
            }
        }
        Case::SecondWindow => {
            let dir = desk.dir.join("second");
            std::fs::create_dir_all(&dir).unwrap();
            let agent = Wallet::from_hex(&key).unwrap();
            second = Some(LiveDesk::start_tweaked(&mock, user, agent, dir, |core| {
                core.cloid_tag = 9
            }));
        }
        Case::TenAccounts => {
            // nine other accounts of this address look at their positions after each copied order
            let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
            others.push(tokio::spawn(async move {
                loop {
                    let looks = (0..9).map(|_| {
                        let who = Wallet::random().address().to_hex();
                        client.info_position::<Value>(
                            json!({ "type": "clearinghouseState", "user": who }),
                        )
                    });
                    futures_util::future::join_all(looks).await;
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }));
        }
        Case::Reconnect | Case::Spent => {}
    }
    if !exits && !start && case != Case::Reconnect {
        moved();
    }
    let (mut row, mut lost_at): (Row, Option<(Instant, u64)>) = ([None; 5], None);
    let (mut most, mut by_kind) = (0, String::new());
    let mut refused: Vec<(f64, f64, String)> = Vec::new();
    let mut tried = None;
    let looks = |mock: &MockExchange| {
        let info = mock.coverage().info;
        let n = |kind: &str| info.get(kind).copied().unwrap_or_default();
        (
            n("clearinghouseState"),
            n("spotClearinghouseState"),
            n("frontendOpenOrders"),
            n("userFillsByTime"),
        )
    };
    let first_looks = looks(&mock);
    let mut told = 0;
    while began.elapsed() < LOOK && row.iter().any(Option::is_none) {
        let state = desk.state();
        // (once the stop is in place, or its request would be the one without an answer; after a start at once)
        let covered = start || row[4].is_some() || began.elapsed() > Duration::from_secs(20);
        let again = tried.is_none_or(|at: Instant| at.elapsed() > Duration::from_millis(500));
        if lost_at.is_none() && covered && again && !exits {
            tried = Some(Instant::now());
            let coins = vec!["ETH".to_string(), PERP_COIN.to_string()];
            let _ = desk.handle.request(ApiRequest::Warm { coins }).await;
            let before = asked(&mock);
            mock.fail_exchange(502, 1, true);
            match desk.handle.request(order(PERP_COIN, 39.0, 0.5)).await {
                Ok(_) => lost_at = Some((Instant::now(), before)),
                Err(why) => {
                    // the desk refuses an order while it does not know enough: that is a part of the wait
                    mock.heal();
                    let at = began.elapsed().as_secs_f64();
                    let bare = |text: &str| text.replace(|c: char| c.is_ascii_digit(), "");
                    match refused.last_mut() {
                        Some((_, last, said)) if bare(said) == bare(&why) => *last = at,
                        _ => refused.push((at, at, why)),
                    }
                }
            }
        }
        let orders = state["orders"].as_array().cloned().unwrap_or_default();
        let position = mock.position("ETH");
        let elsewhere = |o: &Value| mock_exchange_tests::number(&o["px"]) == 1500.0;
        // (of two desks that start together both are asked)
        let beside = second.as_ref().filter(|_| case == Case::TwoStarts);
        let beside = beside.map(|desk| desk.state());
        let both = |known: &dyn Fn(&Value) -> bool| known(&state) && beside.iter().all(known);
        let kept = crate::journal::read(&desk.journal, crate::journal::JOURNAL_LIMIT);
        let known = [
            both(&|s| s["positions"].is_array() && shown_position(s, "ETH") == position),
            if exits {
                mock.orders().iter().all(|o| o.trigger_px.is_some())
                    && orders.iter().all(|o| !elsewhere(o))
            } else {
                both(&|s| {
                    s["orders"]
                        .as_array()
                        .is_some_and(|o| o.iter().any(elsewhere))
                })
            },
            kept.fills.len() == mock.fills().len(),
            exits
                || lost_at.is_some_and(|(_, before)| {
                    asked(&mock) > before
                        || orders
                            .iter()
                            .any(|o| mock_exchange_tests::number(&o["px"]) == 39.0)
                }),
            if start {
                // (the stop of the session before is taken over as it is)
                state["stops"][0]["status"] == "armed"
            } else {
                position.is_zero() && stopped(&mock).is_zero() || covered_by_one(&mock, position)
            },
        ];
        for (n, known) in known.into_iter().enumerate() {
            if known && row[n].is_none() {
                let since = lost_at.filter(|_| n == 3).map_or(began, |(at, _)| at);
                row[n] = Some(since.elapsed().as_secs_f64());
            }
        }
        // (a flat account: the position is closed before the desk is asked whether it knows)
        if case == Case::FlattenAll && !position.is_zero() {
            row = [None; 5];
        }
        let used = ip_weight::used(&mock.api_url, now_ms());
        let second_now = began.elapsed().as_secs();
        if case == Case::SecondWindow && full && second_now >= told && std::env::var("RUNS").is_ok()
        {
            told = if second_now < 8 {
                second_now + 1
            } else {
                second_now + 5
            };
            let l = looks(&mock);
            println!(
                "MEASURE at {second_now} s: {used}; asked since: perp {}, spot {}, orders {}, fills {}; {:?}",
                l.0 - first_looks.0, l.1 - first_looks.1, l.2 - first_looks.2, l.3 - first_looks.3,
                ip_weight::by_kind(&mock.api_url, now_ms()).iter().filter(|(k, _, _)| k.contains("learing") || k.contains("Orders")).collect::<Vec<_>>()
            );
        }
        if used > most {
            most = used;
            by_kind = desk.state()["rate_guard"]["ip_429"]["by_kind"].to_string();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if most > ip_weight::cap() * 80 / 100 && case != Case::Spent {
        println!("MEASURE {case:?} {full}: {most} of the minute: {by_kind}");
    }
    for (from, to, why) in refused.iter().filter(|(_, to, _)| *to > 3.0) {
        println!("MEASURE {case:?} {full}: a new order refused {from:.1}-{to:.1} s: {why}");
    }
    // two desks share the minute, and in the middle and at the end of it the position grows again
    let mut later: Option<f64> = None;
    if case == Case::SecondWindow {
        for (at, held) in [(20, "0.15"), (40, "0.2")] {
            while began.elapsed() < Duration::from_secs(at) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let used = ip_weight::used(&mock.api_url, now_ms());
            let buy = json!({ "coin": "ETH", "is_buy": true, "size": 0.05 });
            let buy = ApiRequest::MarketOrder(serde_json::from_value(buy).unwrap());
            desk.handle.request(buy).await.unwrap();
            let again = Instant::now();
            until("the bought size", || mock.position("ETH") == dec(held)).await;
            while !covered_by_one(&mock, dec(held)) && again.elapsed() < Duration::from_secs(50) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let took = again.elapsed().as_secs_f64();
            println!("MEASURE {case:?} {full}: a fill at {at} s, {used} of the minute: the stop follows after {took:.1} s");
            if at == 20 {
                later = Some(took);
            }
            // (the third fill of the fullest minute can meet its last weight: then it waits for the first desk's start to
            // leave the minute, no longer)
            assert!(took < 30.0, "a fill at {at} s: no stop for {took:.1} s");
        }
    }
    for others in others {
        others.abort();
    }
    if row[4].is_none() {
        let state = desk.state();
        let requests = mock.requests();
        let sent: Vec<_> = requests[sent_before..]
            .iter()
            .map(|r| r.action.to_string().chars().take(260).collect::<String>())
            .collect();
        println!(
            "MEASURE no stop, {case:?} {full}: position {}, on the exchange {:?}; stops {}; alerts {}; sent {sent:#?}",
            mock.position("ETH"),
            mock.orders()
                .iter()
                .map(|o| (o.px, o.sz, o.trigger_px))
                .collect::<Vec<_>>(),
            state["stops"],
            state["alerts"]
        );
    }
    if let Some(mut second) = second {
        second.handle.shutdown().await;
    }
    desk.handle.shutdown().await;
    if later.is_some_and(|took| row[4].is_none_or(|first| took > first)) {
        row[4] = later;
    }
    (case, full, row, most)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn what_matters_is_known_within_seconds_whatever_fills_the_minute() {
    use futures_util::StreamExt;
    let runs = CASES.into_iter().flat_map(|case| {
        let both: &[bool] = if case == Case::Spent {
            &[true]
        } else {
            &[false, true]
        };
        both.iter().map(move |full| measured(case, *full))
    });
    let rows: Vec<_> = futures_util::stream::iter(runs).buffered(9).collect().await;
    println!(
        "MEASURE case, minute | positions | orders | fills | fate | stop | most of the minute"
    );
    let mut late = Vec::new();
    for (case, full, row, most) in rows {
        let minute = if full { "full" } else { "own" };
        let cells = row.map(|t| t.map_or("-".into(), |t| format!("{t:.1}")));
        println!(
            "MEASURE {case:?}, {minute} | {} | {most}",
            cells.join(" | ")
        );
        let limits = match case {
            // the open orders of eleven dexes (220) do not fit in a filled minute: those of the dexes the desk trades on
            // come at once, the others as it ends, and until then a new order is refused
            Case::LiveStart | Case::TwoStarts if full => [3.0, 10.0, 10.0, 75.0, 10.0],
            Case::Reconnect if full => [3.0, 10.0, 10.0, 75.0, 10.0],
            _ => [3.0, 3.0, 10.0, 10.0, 10.0],
        };
        let over = row
            .iter()
            .zip(limits)
            .any(|(t, limit)| t.is_none_or(|t| t > limit));
        // (nobody can read past the exchange's allowance: that row is for the eye)
        if over && case != Case::Spent {
            late.push(format!("{case:?}, {minute}: {}", cells.join(" | ")));
        }
    }
    assert!(late.is_empty(), "{late:#?}");
}

/// A look for a fill that fails, or whose answer is from before that fill, is asked again within seconds however full the
/// minute is: the stop has the size from before the fill until then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_look_that_does_not_show_the_fill_is_asked_again_in_a_full_minute() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let stop = ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_at(3.0).unwrap(),
    };
    desk.handle.request(stop).await.unwrap();
    until("the stop", || stopped(&mock) == dec("0.05")).await;
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    ip_weight::pace_host(&mock.api_url);
    spend_up_to(&mock, 74);
    for (what, held) in [("the look fails", "0.1"), ("an old answer", "0.15")] {
        match held {
            "0.1" => mock.fail_info("clearinghouseState", None, 503, 1),
            _ => mock.freeze_account(1_200),
        }
        let buy = json!({ "coin": "ETH", "is_buy": true, "size": 0.05 });
        let buy = ApiRequest::MarketOrder(serde_json::from_value(buy).unwrap());
        desk.handle.request(buy).await.unwrap();
        let bought = Instant::now();
        while !covered_by_one(&mock, dec(held)) {
            assert!(
                bought.elapsed() < Duration::from_secs(5),
                "{what}: no stop for {held}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let used = ip_weight::used(&mock.api_url, now_ms());
        println!(
            "MEASURE {what}: the stop follows after {:.1} s, {used} of the minute",
            bought.elapsed().as_secs_f64()
        );
    }
    desk.handle.shutdown().await;
}

/// The cases that fail by chance, eight times each: what waits only now and then shows. `CASE=SecondWindow` runs one.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "by hand: how often"]
async fn how_often_something_that_matters_waits_in_a_full_minute() {
    use futures_util::StreamExt;
    let one = std::env::var("CASE").ok();
    let mut cases = vec![
        Case::SecondWindow,
        Case::LiveStart,
        Case::Reconnect,
        Case::TwoStarts,
    ];
    cases.retain(|case| one.as_ref().is_none_or(|name| format!("{case:?}") == *name));
    let runs = (0..8 * cases.len()).map(|n| measured(cases[n % cases.len()], true));
    let rows: Vec<_> = futures_util::stream::iter(runs).buffered(8).collect().await;
    let mut late = 0;
    for (case, _, row, most) in rows {
        let cells = row.map(|t| t.map_or("-".into(), |t| format!("{t:.1}")));
        println!("MEASURE {case:?} | {} | {most}", cells.join(" | "));
        late += usize::from(
            [0, 1, 2, 4]
                .iter()
                .any(|n| row[*n].is_none_or(|t| t > 10.0)),
        );
    }
    assert_eq!(late, 0);
}
