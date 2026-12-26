// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What guards money and reads the exchange, in a minute the other reads have filled (after FLATTEN ALL of 25.12 waited
//! 28 s in KERF's own queue): the desk's positions come from a read of the account alone, a fill does not move them.

use super::mock_chaos_tests::{desk_on, long_position, maker, stop_at};
use super::*;
use crate::mock_exchange::MockExchange;
use hl_core::client::ip_weight;

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// Charts, funding and the like fill the minute as they do: reads go out until they have to wait.
async fn others_fill_the_minute(mock: &MockExchange) {
    fill_the_minute(mock, Fill::Others).await;
}

/// How far the minute is filled.
#[derive(Clone, Copy)]
enum Fill {
    /// to what a LIVE desk leaves the reads that are not about money
    Others,
    /// to the share of all reads, as the start of a desk does
    Start,
    /// to the share of the looks at the positions, above which only an exit goes
    Whole,
}

async fn fill_the_minute(mock: &MockExchange, fill: Fill) {
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    ip_weight::pace_host(&mock.api_url);
    let client = Arc::new(HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap());
    let ask = |body: Value| {
        let client = client.clone();
        async move {
            let read = async {
                match fill {
                    Fill::Others => client.info::<Value>(body).await,
                    Fill::Start => client.info_money::<Value>(body).await,
                    Fill::Whole => client.info_position::<Value>(body).await,
                }
            };
            tokio::time::timeout(Duration::from_secs(1), read).await
        }
    };
    let large = (0..60).map(|_| {
        let user = Wallet::random().address().to_hex();
        ask(json!({ "type": "userFees", "user": user }))
    });
    futures_util::future::join_all(large).await;
    // and the small ones, books and the like, what those of 20 have left
    let small = (0..30).map(|_| {
        let user = Wallet::random().address().to_hex();
        ask(json!({ "type": "spotClearinghouseState", "user": user }))
    });
    let went = futures_util::future::join_all(small).await;
    let kept = went.iter().filter(|read| read.is_err()).count();
    println!(
        "MEASURE the minute: {}, {kept} reads wait",
        ip_weight::used(&mock.api_url, now_ms())
    );
    assert!(kept > 0, "the minute is full");
}

async fn buy(desk: &mock_exchange_tests::LiveDesk, size: f64) {
    let order = json!({ "coin": "ETH", "is_buy": true, "size": size });
    desk.handle
        .request(ApiRequest::MarketOrder(
            serde_json::from_value(order).unwrap(),
        ))
        .await
        .unwrap();
}

/// The size of the stop that rests on the exchange.
fn stopped(mock: &MockExchange) -> Decimal {
    mock.orders()
        .iter()
        .filter(|o| o.trigger_px.is_some())
        .map(|o| o.sz)
        .sum()
}

async fn long_with_stop() -> (MockExchange, mock_exchange_tests::LiveDesk) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg: stop_at(3.0).unwrap(),
        })
        .await
        .unwrap();
    mock_exchange_tests::wait_for("the stop on the exchange", || async {
        (stopped(&mock) == dec("0.05")).then_some(())
    })
    .await;
    (mock, desk)
}

/// The stop of a position covers what is added to it within seconds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_follows_an_added_size_in_a_full_minute() {
    let (mock, mut desk) = long_with_stop().await;
    others_fill_the_minute(&mock).await;
    let began = Instant::now();
    buy(&desk, 0.05).await;
    while stopped(&mock) != dec("0.1") && began.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    println!(
        "MEASURE the added size is covered after {:?}",
        began.elapsed()
    );
    assert!(
        began.elapsed() < Duration::from_secs(4),
        "{:?}",
        stopped(&mock)
    );
    desk.handle.shutdown().await;
}

/// A position just opened takes its stop: it was refused, "no position on this market".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_just_opened_takes_a_stop_in_a_full_minute() {
    let (mock, mut desk) = desk_on(&["ETH"]).await;
    others_fill_the_minute(&mock).await;
    buy(&desk, 0.05).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg: stop_at(3.0).unwrap(),
        })
        .await
        .expect("the position is known");
    desk.handle.shutdown().await;
}

/// Fills that come one after another in a crowded minute: the reads they ask for stay in their own room, and the exit's
/// is whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_reads_of_many_fills_leave_the_room_of_an_exit() {
    let (mock, mut desk) = long_with_stop().await;
    others_fill_the_minute(&mock).await;
    let began = Instant::now();
    for _ in 0..20 {
        buy(&desk, 0.01).await;
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let used = ip_weight::used(&mock.api_url, now_ms());
    let share = ip_weight::cap() * ip_weight::POSITIONS_SHARE_PCT / 100;
    println!("MEASURE after 20 fills in {:?}: {used}", began.elapsed());
    assert!(used <= share + 60, "orders take one each: {used}");
    desk.handle.shutdown().await;
}

/// The exchange takes both orders of a Reverse, its answers are lost and its fills do not come: the desk said "flat now"
/// after three seconds and left the new position without the stop it was to carry over.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reverse_without_answers_keeps_its_stop() {
    reversed_without_answers(false).await;
}

/// The same when only the opening order is lost and the exchange says nothing of it either: the account shows the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reverse_nobody_tells_of_takes_its_stop_from_the_account() {
    reversed_without_answers(true).await;
}

async fn reversed_without_answers(silent: bool) {
    let (mock, mut desk) = long_with_stop().await;
    others_fill_the_minute(&mock).await;
    mock.stall_streams(true);
    if silent {
        // the close is answered, and nothing after it
        mock.fail_info("orderStatus", None, 502, 10_000);
        mock.fail_exchange(200, 1, true);
        mock.fail_exchange(502, 1, true);
    } else {
        mock.fail_exchange(502, 2, true);
    }
    let params = ReverseParams {
        coin: "ETH".into(),
        slippage_bps: Some(100.0),
        keep_stop: true,
    };
    desk.handle
        .request(ApiRequest::Reverse(params))
        .await
        .unwrap();
    let began = Instant::now();
    let covered = || {
        mock.position("ETH") == dec("-0.05")
            && mock
                .orders()
                .iter()
                .any(|o| o.trigger_px.is_some() && o.is_buy && o.sz == dec("0.05"))
    };
    while !covered() && began.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let reverse = desk.state()["reverses"][0].clone();
    println!(
        "MEASURE after {:?}: {} on the exchange, {} said: {}",
        began.elapsed(),
        mock.position("ETH"),
        reverse["state"],
        reverse["reason"]
    );
    assert!(covered(), "the new position has its stop");
    assert!(!reverse["reason"].to_string().contains("flat now"));
    mock.stall_streams(false);
    desk.handle.shutdown().await;
}

/// The second auditor's case (25.12): eleven dexes, the others have filled their share at the start of the minute, the
/// feed breaks off a second later, and forty seconds into the minute the position grows. Its stop follows all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_follows_an_added_size_long_after_a_gap_in_a_full_minute() {
    let (mock, mut desk) =
        mock_chaos_tests::desk_on_prepared(&["ETH"], |mock| mock.list_more_dexes(9)).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg: stop_at(3.0).unwrap(),
        })
        .await
        .unwrap();
    // it is filled at the fortieth second: a new order would be refused while the desk reads itself up to date
    let rests =
        json!({ "coin": "ETH", "is_buy": true, "px": 1990.0, "size": 0.05, "post_only": true });
    desk.handle
        .request(ApiRequest::LimitOrder(
            serde_json::from_value(rests).unwrap(),
        ))
        .await
        .unwrap();
    // the beacon is known alive before its silence means anything
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    let minute = Instant::now();
    others_fill_the_minute(&mock).await;
    mock.stall_streams(true);
    desk.state_where("the feed is lost", |s| {
        s["feed_watchdog"]["state"] == "STALE_FEED"
    })
    .await;
    mock.stall_streams(false);
    while minute.elapsed() < Duration::from_secs(40) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!(
        "MEASURE at forty seconds: {}, the feed is {}",
        ip_weight::used(&mock.api_url, now_ms()),
        desk.state()["feed_watchdog"]["state"]
    );
    println!(
        "MEASURE by kind: {}",
        desk.state()["rate_guard"]["ip_429"]["by_kind"]
    );
    let began = Instant::now();
    mock.taker("ETH", false, "1990", "1000");
    assert_eq!(mock.position("ETH"), dec("0.1"));
    while stopped(&mock) != dec("0.1") && began.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    println!(
        "MEASURE the added size is covered after {:?}",
        began.elapsed()
    );
    assert!(
        began.elapsed() < Duration::from_secs(3),
        "{:?}",
        stopped(&mock)
    );
    desk.handle.shutdown().await;
}

/// LIVE, 25.12: the start had filled the minute, and "Stop and close" of a bot answered after 20 s, unconfirmed: what is
/// left of the bot is read from the exchange, and the reads stood in the queue.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_leaves_in_a_full_minute() {
    use super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
    let live = Live::start().await;
    let me = crate::bots::BotGrant {
        coins: vec!["ETH".into()],
        ..grant(191, crate::bots::BotMode::Live)
    };
    let order = |px: &str, tif: &str, n: usize| json!({ "a": ASSET, "b": true, "p": px, "s": "0.01", "r": false, "c": format!("0x{:032x}", 0xE2_0000 + n), "t": { "limit": { "tif": tif } } });
    let long = live.act(&me, place(order("2100", "Ioc", 1))).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let rests = live.act(&me, place(order("1900", "Gtc", 2))).await;
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    fill_the_minute(&live.mock, Fill::Start).await;
    let began = Instant::now();
    let left = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    println!("MEASURE the bot is out after {:?}: {left}", began.elapsed());
    assert_eq!(left["status"], "ok", "{left}");
    assert!(began.elapsed() < Duration::from_secs(3), "{left}");
    assert_eq!(live.mock.position("ETH"), Decimal::ZERO);
    assert!(live.mock.orders().is_empty(), "{:?}", live.mock.orders());
}

/// The second auditor's stop of 25.12: whatever the reads have taken, a leaving bot's too, FLATTEN ALL of eleven dexes fits in
/// what is left. Past the allowance the exchange refuses the address, the closing orders with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_fits_in_what_the_reads_leave() {
    use crate::mock_exchange::HIP3_STANDARD_COIN;
    let coins = ["ETH", HIP3_STANDARD_COIN];
    let (mock, mut desk) =
        mock_chaos_tests::desk_on_prepared(&coins, |mock| mock.list_more_dexes(9)).await;
    for coin in coins {
        let order = json!({ "coin": coin, "is_buy": true, "usd": 100.0 });
        desk.handle
            .request(ApiRequest::MarketOrder(
                serde_json::from_value(order).unwrap(),
            ))
            .await
            .unwrap();
    }
    mock_exchange_tests::wait_for("both positions", || async {
        coins
            .iter()
            .all(|coin| !mock.position(coin).is_zero())
            .then_some(())
    })
    .await;
    fill_the_minute(&mock, Fill::Whole).await;
    // with the feed lost the desk does not trust the orders it knows of: every dex is asked for them
    mock.stall_streams(true);
    desk.state_where("the feed is lost", |s| {
        s["feed_watchdog"]["state"] == "STALE_FEED"
    })
    .await;
    let by_kind = |s: Value| s["rate_guard"]["ip_429"]["by_kind"].to_string();
    println!("MEASURE before: {}", by_kind(desk.state()));
    let before = ip_weight::used(&mock.api_url, now_ms());
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    let (began, mut most) = (Instant::now(), before);
    while began.elapsed() < Duration::from_secs(12) {
        most = most.max(ip_weight::used(&mock.api_url, now_ms()));
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    println!("MEASURE FLATTEN ALL on eleven dexes: {before} -> {most}");
    println!("MEASURE after: {}", by_kind(desk.state()));
    for coin in coins {
        assert_eq!(mock.position(coin), Decimal::ZERO, "{coin}");
    }
    assert!(most <= ip_weight::cap(), "{before} -> {most}");
    desk.handle.shutdown().await;
}

/// The second auditor's stop of 25.12: with its budget low the desk asks for it beside every look at the account. That read
/// waits its turn in a full minute, and the positions do not wait for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_follows_an_added_size_while_the_address_budget_waits() {
    let (mock, mut desk) = long_with_stop().await;
    let rests =
        json!({ "coin": "ETH", "is_buy": true, "px": 1990.0, "size": 0.05, "post_only": true });
    desk.handle
        .request(ApiRequest::LimitOrder(
            serde_json::from_value(rests).unwrap(),
        ))
        .await
        .unwrap();
    mock.requests_left(Some(100));
    desk.state_within("the budget is low", Duration::from_secs(90), |s| {
        s["rate_guard"]["state"] == "budget-exhausted"
    })
    .await;
    others_fill_the_minute(&mock).await;
    // a look at the account that finds the budget low asks for it again
    tokio::time::sleep(Duration::from_millis(5_500)).await;
    let began = Instant::now();
    mock.taker("ETH", false, "1990", "1000");
    assert_eq!(mock.position("ETH"), dec("0.1"));
    while stopped(&mock) != dec("0.1") && began.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    println!(
        "MEASURE the added size is covered after {:?} with a low budget, {} of the minute",
        began.elapsed(),
        ip_weight::used(&mock.api_url, now_ms())
    );
    assert!(
        began.elapsed() < Duration::from_secs(3),
        "{:?}",
        stopped(&mock)
    );
    desk.handle.shutdown().await;
}

/// A start on eleven dexes crowds the minute by itself. The look at the account that makes the desk ready is not put off
/// for it: ten desks in a row took 81 s to start (25.12).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_on_many_dexes_is_not_slowed_by_the_minute_it_fills() {
    let mut took = Vec::new();
    for _ in 0..3 {
        let began = Instant::now();
        let (_mock, mut desk) =
            mock_chaos_tests::desk_on_prepared(&["ETH"], |mock| mock.list_more_dexes(9)).await;
        took.push(began.elapsed());
        desk.handle.shutdown().await;
    }
    println!("MEASURE ready after {took:?}");
    assert!(took.iter().all(|t| *t < Duration::from_secs(7)), "{took:?}");
}

/// (LIVE, 25.12) KERF is started and goes LIVE within seconds, after a crash say: the minute is half full already, and
/// the open orders of eleven dexes do not fit in it. The whole read waited for its last dexes, and for 55 s the page
/// showed not one order of an account that had three.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_open_orders_are_there_right_after_a_start_in_a_filled_minute() {
    let mut took = Vec::new();
    for spent in [0_u32, 100, 200] {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        mock.list_more_dexes(9);
        mock.resting_from_elsewhere("ETH", true, "1500", "0.02");
        ip_weight::pace_host(&mock.api_url);
        ip_weight::note(&mock.api_url, spent, now_ms());
        let began = Instant::now();
        let mut desk = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
        desk.state_where("the order of before", |s| {
            s["orders"]
                .as_array()
                .is_some_and(|orders| orders.len() == 1)
        })
        .await;
        let order = began.elapsed();
        desk.state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
            .await;
        let used = ip_weight::used(&mock.api_url, now_ms());
        took.push((spent, order.as_millis(), began.elapsed().as_millis(), used));
        desk.handle.shutdown().await;
    }
    println!("MEASURE (spent before, order shown ms, check made ms, weight) {took:?}");
    assert!(took.iter().all(|t| t.1 < 8_000 && t.2 < 10_000), "{took:?}");
    assert!(took.iter().all(|t| t.3 <= 900), "{took:?}");
}

/// Dexes of the start's look at the open orders are not answered, the one with a position among them: what the others
/// said is shown, and that dex is asked again until its order is there; the start-up check waits for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dex_whose_open_orders_were_refused_at_the_start_is_asked_again() {
    for refused in [1, 4] {
        let (mock, mut desk) = {
            let user = Wallet::random().address();
            let agent = Wallet::random();
            let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
            mock.list_more_dexes(9);
            mock.resting_from_elsewhere("ETH", true, "1500", "0.02");
            mock.resting_from_elsewhere(crate::mock_exchange::HIP3_GROWTH_COIN, true, "50", "1");
            mock.order_from_elsewhere(crate::mock_exchange::HIP3_GROWTH_COIN, true, "300", "0.1");
            assert!(!mock
                .position(crate::mock_exchange::HIP3_GROWTH_COIN)
                .is_zero());
            mock.fail_info("frontendOpenOrders", None, 503, refused);
            let desk = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
            (mock, desk)
        };
        let began = Instant::now();
        let state = desk
            .state_where("both orders and the start-up check", |s| {
                s["orders"].as_array().is_some_and(|o| o.len() == 2)
                    && s["startup"]["clean"].is_boolean()
            })
            .await;
        println!("MEASURE refused {refused}: {:?}", began.elapsed());
        assert!(began.elapsed() < Duration::from_secs(15));
        assert_eq!(state["startup"]["clean"], false, "{}", state["startup"]);
        assert_eq!(state["startup"]["orders"], 2, "{}", state["startup"]);
        assert_eq!(mock.open_orders(), 2, "left as they are");
        desk.handle.shutdown().await;
    }
}

/// An order of before on a dex that was left for later: the start-up check has said by then that the account is clean,
/// and it is made again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_start_up_check_is_made_again_for_an_order_on_a_dex_left_for_later() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    mock.resting_from_elsewhere(crate::mock_exchange::HIP3_GROWTH_COIN, true, "50", "1");
    // a minute that is full for ten seconds more
    ip_weight::note(&mock.api_url, 650, now_ms() - 50_000);
    let mut desk = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
    desk.state_where("a check without that dex", |s| {
        s["startup"]["clean"] == true
    })
    .await;
    let state = desk
        .state_where("the check made again", |s| s["startup"]["clean"] == false)
        .await;
    assert_eq!(state["startup"]["orders"], 1, "{}", state["startup"]);
    assert_eq!(state["orders"].as_array().map(Vec::len), Some(1));
    desk.handle.shutdown().await;
}

/// The same when it is a reconnect that reads the dexes left for later: the check that said "clean" is made again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_start_up_check_is_made_again_when_a_reconnect_reads_the_dexes_left_for_later() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    mock.resting_from_elsewhere(crate::mock_exchange::HIP3_GROWTH_COIN, true, "50", "1");
    ip_weight::note(&mock.api_url, 650, now_ms() - 50_000);
    let mut desk = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
    desk.state_where("a check without that dex", |s| {
        s["startup"]["clean"] == true
    })
    .await;
    assert_eq!(desk.state()["orders"].as_array().map(Vec::len), Some(0));
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 300 })
        .await
        .unwrap();
    desk.state_where("the order of before", |s| {
        s["orders"].as_array().map(Vec::len) == Some(1)
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let state = desk.state();
    assert_eq!(state["startup"]["clean"], false, "{}", state["startup"]);
    desk.handle.shutdown().await;
}

/// The exchange's clock is read once, at the start, and everything told apart by it for the whole session (which fill is
/// of this session, which order of ours is an orphan, what a copy filled) leans on that reading. When the read waited at
/// the desk's own door, half of that wait went into the clock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_wait_at_the_desks_own_door_is_not_a_difference_of_the_clocks() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    // no room for forty seconds more
    ip_weight::note(&mock.api_url, ip_weight::cap(), now_ms() - 20_000);
    let began = Instant::now();
    // the core that stops and the one after it ask at the same time
    let (clock, beside, ping) =
        tokio::join!(client.clock_skew(), client.clock_skew(), client.ping());
    let waited = began.elapsed().as_millis();
    let ping_ms = ping.unwrap();
    println!("MEASURE waited {waited} ms: {clock:?}, {beside:?}, ping {ping_ms:.0} ms");
    assert!(waited >= 35_000, "it did not wait: {waited} ms");
    for (skew_ms, rtt_ms) in [clock.unwrap(), beside.unwrap()] {
        assert!(
            skew_ms.abs() < 1_000,
            "{skew_ms} ms after a wait of {waited}"
        );
        assert!(rtt_ms < 2_000.0, "{rtt_ms}");
    }
    assert!(ping_ms < 2_000.0, "{ping_ms}");
}
