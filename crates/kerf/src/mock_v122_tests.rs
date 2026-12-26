// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.2 tests: the desk in LIVE mode against the mock exchange - what the live run of
//! 2026-12-09 found.
//!
//! * FLATTEN ALL pressed while the account cannot be read (HTTP 429 on the day): a position the
//!   desk does not know of is open on the exchange. The press does not say "nothing to do": the
//!   run says the account is unread, asks again two seconds in, and closes the position when the
//!   answer shows it - it used to look again only five seconds after the press.
//! * The start-up check is made when the account and its open orders have been read, reports
//!   what was there before the desk, and waits (and asks again) while the open orders cannot be
//!   read.

use super::mock_chaos_tests::{
    d, desk_on, desk_on_prepared, flatten_state, shown_position, stop, until,
};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

async fn progress(desk: &LiveDesk) -> Value {
    desk.handle
        .request(ApiRequest::FlattenProgress)
        .await
        .expect("the run's progress")
}

/// The drill of 2026-12-09 as it went: a long is open on the exchange and the desk cannot read
/// the account when FLATTEN ALL is pressed. The press answers at once with what it cancelled -
/// and says the positions it knows (none) beside it; the progress says the account is unread.
/// The exchange answers again 300 ms later: the run asks two seconds after the press and closes
/// the long then. Before 1.2.2 nothing looked again until five seconds after the press.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_closes_a_position_it_could_not_read_at_the_press() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    mock.fail_dex("", true);
    mock.order_from_elsewhere("ETH", true, "2001", "0.05");
    assert_eq!(mock.position("ETH"), d("0.05"));
    // long enough for the fill's own snapshot to have failed
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    assert_eq!(shown_position(&desk.state(), "ETH"), Decimal::ZERO);

    let pressed_at = std::time::Instant::now();
    let pressed = desk
        .handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    assert_eq!(pressed["positions_at_press"], json!([]), "{pressed}");
    let early = progress(&desk).await;
    assert_eq!(early["running"], true, "{early}");
    assert_eq!(early["account_read"], false, "{early}");
    assert_eq!(early["settled"], false);
    // (the HIP-3 dex answers within milliseconds: it may or may not be read by now)
    assert!(
        early["unread_dexs"]
            .as_array()
            .unwrap()
            .contains(&json!("")),
        "{early}"
    );
    let mut answer = pressed.clone();
    crate::api::flatten_words(&mut answer, &early, 50);
    assert_eq!(answer["state"], "unverified", "{answer}");

    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.fail_dex("", false);
    until("the long closed on the exchange", || {
        mock.position("ETH").is_zero()
    })
    .await;
    let took = pressed_at.elapsed();
    assert!(
        took < Duration::from_millis(4_000),
        "closed {took:?} after the press: the run did not ask again before its five-second look"
    );
    let settled = super::mock_exchange_tests::wait_for("the run settled", || async {
        let now = progress(&desk).await;
        (now["settled"] == true).then_some(now)
    })
    .await;
    assert_eq!(settled["account_read"], true, "{settled}");
    assert_eq!(settled["closes"], json!([{ "coin": "ETH", "szi": "0.05" }]));
    let mut answer = pressed.clone();
    crate::api::flatten_words(&mut answer, &settled, 2_200);
    assert_eq!(answer["state"], "closing", "{answer}");

    let over = desk
        .state_where("the run over", |s| {
            flatten_state(s)["running"].is_null() && !flatten_state(s)["last"].is_null()
        })
        .await;
    let last = &flatten_state(&over)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1, "{last}");
    // one reduce-only close of the whole position, nothing else
    let asset = mock.asset("ETH");
    let closes: Vec<Value> = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| o["a"].as_u64() == Some(asset))
        .collect();
    assert!(
        matches!(closes.as_slice(), [o] if o["b"] == false && o["r"] == true && o["s"] == "0.05"),
        "{closes:?}"
    );
    stop(desk).await;
}

/// What the account held before the desk came up is what the start-up check reports - made once
/// the account and its open orders were read, with how long that took.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_start_up_check_reports_what_was_there_before_the_desk() {
    let (mock, desk) = desk_on_prepared(&["ETH"], |mock| {
        mock.order_from_elsewhere("ETH", true, "2001", "0.05");
        mock.resting_from_elsewhere(PERP_COIN, true, "39.5", "1");
    })
    .await;
    assert_eq!(mock.position("ETH"), d("0.05"));
    let state = desk
        .state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
        .await;
    let check = &state["startup"];
    assert_eq!(
        (
            check["positions"].clone(),
            check["orders"].clone(),
            check["stops"].clone(),
            check["clean"].clone()
        ),
        (json!(1), json!(1), json!(0), json!(false)),
        "{check}"
    );
    assert!(check["waited_ms"].is_u64(), "{check}");
    assert!(check.get("pending").is_none());
    stop(desk).await;
}

/// The read of the open orders fails at the start (HTTP 429): the check is not made on nothing.
/// It says what it waits for, asks again when five seconds have passed, and is made then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_start_up_check_waits_while_the_open_orders_cannot_be_read() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    // every dex the start asks about, and a few to spare: the first read fails whole
    mock.fail_info("frontendOpenOrders", None, 429, 4);
    let desk = LiveDesk::start(&mock, user, agent);
    let waiting = desk
        .state_where("the check pending", |s| {
            s["startup"]["pending"] == true
                && s["startup"]["waiting_for"] == json!(["the open orders"])
        })
        .await;
    assert!(waiting["startup"].get("clean").is_none());
    mock.heal_info();
    let done = desk
        .state_where("the check made", |s| s["startup"]["clean"].is_boolean())
        .await;
    assert_eq!(done["startup"]["clean"], true, "{}", done["startup"]);
    assert!(
        done["startup"]["waited_ms"].as_u64().unwrap() >= 3_000,
        "{}",
        done["startup"]
    );
    stop(desk).await;
}

/// The drill of 2026-12-09 with the refusal it met. A desk that has only just come up, a long
/// already open on the exchange, and every read of the positions answered with HTTP 429: the
/// budget of 1200 weight a minute is the IP address's, and another process on the machine had
/// spent it. FLATTEN ALL is pressed before a single read has got through. Its answer is "the
/// positions are unknown", never a clean one; the run keeps asking and stays open while it is
/// refused; when the exchange answers again the long is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_closes_a_position_when_the_first_reads_of_the_account_get_429() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.order_from_elsewhere("ETH", true, "2001", "0.05");
    assert_eq!(mock.position("ETH"), d("0.05"));
    // more refusals than the desk asks for in the time of the test: no read of the positions
    // gets through until the mock is healed
    mock.fail_info("clearinghouseState", None, 429, 10_000);
    let desk = LiveDesk::start(&mock, user, agent);
    // market data is not the account's and is not refused: the book of the market is there
    let handle = &desk.handle;
    super::mock_exchange_tests::wait_for("the book of ETH", || async move {
        handle
            .request(ApiRequest::Warm {
                coins: vec!["ETH".to_string()],
            })
            .await
            .ok()?;
        handle
            .request(ApiRequest::Impact {
                coin: "ETH".to_string(),
                is_buy: false,
                usd: 20.0,
            })
            .await
            .ok()
    })
    .await;
    assert_eq!(shown_position(&desk.state(), "ETH"), Decimal::ZERO);

    let pressed_at = std::time::Instant::now();
    let pressed = desk
        .handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    assert_eq!(pressed["positions_at_press"], json!([]), "{pressed}");
    assert_eq!(pressed["account_known"], false, "{pressed}");
    let early = progress(&desk).await;
    assert_eq!(early["running"], true, "{early}");
    assert_eq!(early["account_read"], false, "{early}");
    let mut answer = pressed.clone();
    crate::api::flatten_words(&mut answer, &early, 4_000);
    assert_eq!(answer["state"], "unverified", "{answer}");
    assert!(
        answer["message"].as_str().unwrap().contains("UNKNOWN"),
        "{answer}"
    );

    // the run asks again two seconds after the press and is refused again: it stays open, the
    // account stays unread, and nothing has closed the long
    tokio::time::sleep(Duration::from_millis(2_600)).await;
    let refused = progress(&desk).await;
    assert_eq!(refused["running"], true, "{refused}");
    assert_eq!(refused["account_read"], false, "{refused}");
    assert_eq!(refused["settled"], false, "{refused}");
    assert_eq!(mock.position("ETH"), d("0.05"));
    // (before 1.2.2 nothing asked again until the run's last look, five seconds after the press)
    let log = desk
        .handle
        .request(ApiRequest::ExecLog { limit: 200 })
        .await
        .unwrap();
    assert!(
        log["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["detail"]
                .as_str()
                .is_some_and(|d| d.contains("has not been read since the press - asking again"))),
        "the run did not ask for the account again within 2.6 s of the press: {log}"
    );

    mock.heal_info();
    until("the long closed on the exchange", || {
        mock.position("ETH").is_zero()
    })
    .await;
    let took = pressed_at.elapsed();
    assert!(
        took < Duration::from_millis(8_000),
        "closed {took:?} after the press"
    );
    let over = desk
        .state_where("the run over", |s| {
            flatten_state(s)["running"].is_null() && !flatten_state(s)["last"].is_null()
        })
        .await;
    let last = &flatten_state(&over)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    let asset = mock.asset("ETH");
    let closes: Vec<Value> = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| o["a"].as_u64() == Some(asset))
        .collect();
    assert!(
        matches!(closes.as_slice(), [o] if o["b"] == false && o["r"] == true && o["s"] == "0.05"),
        "{closes:?}"
    );
    stop(desk).await;
}

/// A grid of four orders the exchange refuses at pre-validation: its answer carries ONE error for
/// the whole payload (Hyperliquid's "Error responses"). Every level says the exchange's reason.
/// Before 1.2.2 the first level did and the other three said "unexpected status: None".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_batch_refused_whole_tells_every_order_the_exchanges_reason() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.refuse_batch("Order price too far from oracle", 1);
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 200.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 40.0,
        start_px: None,
        end_px: None,
        profile: hl_engines::ladder::Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    desk.handle
        .request(ApiRequest::LadderStart(params))
        .await
        .expect("the ladder starts");
    let state = desk
        .state_where("the batch answered", |s| {
            s["exec_log"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|r| r["kind"] == "batch"))
        })
        .await;
    let sent: Vec<usize> = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .map(|r| r.action["orders"].as_array().map_or(0, Vec::len))
        .collect();
    assert_eq!(sent, [4], "one request with the four orders");
    assert_eq!(mock.open_orders(), 0, "nothing of a refused payload rests");
    let row = state["exec_log"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "batch")
        .cloned()
        .unwrap();
    assert_eq!(
        row["result"], "0/4 - 4 rejected: Order price too far from oracle",
        "{row}"
    );
    let levels = desk
        .state_where("the grid answered", |s| {
            s["ladders"][0]["levels"].as_array().is_some_and(|levels| {
                levels.len() == 4 && levels.iter().all(|l| l["state"] != "pending")
            })
        })
        .await["ladders"][0]["levels"]
        .clone();
    let messages: Vec<&str> = levels
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["message"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(
        messages, ["Order price too far from oracle"; 4],
        "every level carries the exchange's reason: {levels}"
    );
    assert!(mock.fills().is_empty());
    stop(desk).await;
}

/// FLATTEN ALL while the request budget of the IP address is spent (1200 of REST weight a minute,
/// shared by every program behind the address - the drill of 2026-12-09 ran into it): for five
/// seconds every `/exchange` request is answered with HTTP 429. A close refused that way never
/// reached the book and does not spend a round: the run stays open, says what stops it, keeps one
/// close on its way (the rate guard spaces them while the exchange pushes back) and closes the
/// long once the exchange takes requests. Before
/// 1.2.2 its two rounds were spent on the refusals in about two seconds and the run ended with
/// "RESIDUAL POSITION REMAINS ... the book did not take it", not one order having been sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_keeps_closing_while_its_closes_get_429() {
    let (mock, desk) = desk_on_prepared(&["ETH"], |mock| {
        mock.order_from_elsewhere("ETH", true, "2001", "0.05");
    })
    .await;
    desk.state_where("the long shown", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    let before = mock.requests().len();
    mock.fail_exchange(429, 100_000, false);
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5_000)).await;

    // five seconds of refusals: the run is still open and has not given the position up
    let held = progress(&desk).await;
    assert_eq!(held["running"], true, "{held}");
    assert!(held["refused_429"].as_u64().unwrap() >= 3, "{held}");
    // (the one that is on its way at this instant counts until its refusal comes back)
    assert!(
        held["rounds_sent"].as_u64().unwrap() <= 1,
        "a round refused with HTTP 429 is not a spent round: {held}"
    );
    assert_eq!(mock.position("ETH"), d("0.05"));
    let state = desk.state();
    let alerts = super::mock_chaos_tests::critical_alerts(&state);
    assert!(alerts.iter().all(|a| !a.contains("RESIDUAL")), "{alerts:?}");
    assert!(
        alerts.iter().any(|a| a.starts_with(
            "FLATTEN ALL: the exchange answered HTTP 429 to the close of ETH - the request limit of this IP address"
        ) && a.contains("sent again as the rate guard lets it through (1 to 10 s apart), for up to 60 s after the press")),
        "{alerts:?}"
    );
    let asset = mock.asset("ETH");
    let closes = |from: usize| -> Vec<(u16, Value)> {
        mock.requests()[from..]
            .iter()
            .filter(|r| r.kind() == "order")
            .flat_map(|r| {
                let status = r.status;
                r.action["orders"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(move |o| (status, o))
            })
            .filter(|(_, o)| o["a"].as_u64() == Some(asset))
            .collect()
    };
    let refused = closes(before);
    assert!(
        (3..=6).contains(&refused.len()),
        "closes spaced by the rate guard, not a storm and not a single try: {} in 5 s",
        refused.len()
    );
    assert!(
        refused.iter().all(|(status, o)| *status == 429
            && o["b"] == false
            && o["r"] == true
            && o["s"] == "0.05"),
        "{refused:?}"
    );

    // the exchange takes requests again: the next close lands
    let healed = mock.requests().len();
    mock.heal();
    until("the long closed on the exchange", || {
        mock.position("ETH").is_zero()
    })
    .await;
    let landed = closes(healed);
    assert!(
        matches!(landed.as_slice(), [(200, o)] if o["r"] == true && o["s"] == "0.05"),
        "one close, taken: {landed:?}"
    );
    let over = desk
        .state_where("the run over", |s| {
            flatten_state(s)["running"].is_null() && !flatten_state(s)["last"].is_null()
        })
        .await;
    let last = &flatten_state(&over)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(
        last["rounds_sent"], 1,
        "the one round that reached the book: {last}"
    );
    assert_eq!(
        last["refused_429"].as_u64().unwrap() as usize,
        refused.len(),
        "{last}"
    );
    stop(desk).await;
}
