// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The take-profit ladder and the trailing stop in LIVE mode against the mock exchange over real
//! sockets. What is checked is what rests on the exchange: the size of the stop after each rung,
//! a rung its market order fills only in part, a reconnect between two rungs, a gap through the
//! trailing stop, and a long trail with its requests counted.

use super::super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockRequest, PERP_COIN, SPOT_COIN};
use hl_engines::position_protector::ProtectMode;

const COIN: &str = "ETH";

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The mock and a LIVE desk on it, up: markets discovered, the account read, the ETH book
/// followed and fresh.
async fn desk_on() -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let desk = LiveDesk::start(&mock, user, agent);
    let (handle, exchange) = (&desk.handle, &mock);
    wait_for("the account and the markets", || async move {
        let request = ApiRequest::CarryPreview {
            spot: SPOT_COIN.into(),
            perp: PERP_COIN.into(),
            usd: 100.0,
        };
        let funded = handle
            .request(request)
            .await
            .ok()
            .is_some_and(|p| p["funds_ok"] == true);
        (funded && exchange.coverage().info.contains_key("userRole")).then_some(())
    })
    .await;
    wait_for("a fresh book", || async move {
        handle
            .request(ApiRequest::Warm {
                coins: vec![COIN.into()],
            })
            .await
            .ok()?;
        handle
            .request(ApiRequest::Impact {
                coin: COIN.into(),
                is_buy: true,
                usd: 20.0,
            })
            .await
            .ok()
    })
    .await;
    (mock, desk)
}

async fn until(what: &str, check: impl Fn() -> bool) {
    wait_for(what, || {
        let done = check();
        async move { done.then_some(()) }
    })
    .await
}

async fn stop(desk: LiveDesk) {
    let mut desk = desk;
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// A trigger order on the exchange: (trigger price, size).
type Leg = (Decimal, Decimal);

/// The account's triggers on ETH as the exchange holds them, (trigger price, size), lowest
/// first: the stop-losses of the long rest below `pivot`, its take-profits above.
fn legs(mock: &MockExchange, pivot: &str) -> (Vec<Leg>, Vec<Leg>) {
    let mut all: Vec<Leg> = mock
        .orders()
        .into_iter()
        .filter(|o| o.coin == COIN)
        .filter_map(|o| o.trigger_px.map(|px| (px, o.sz)))
        .collect();
    all.sort();
    all.into_iter().partition(|(px, _)| *px < d(pivot))
}

/// On the exchange, at any moment: what the take-profits can close fits in the position, and
/// at most two stops rest (the second only while it replaces the first).
fn covered(mock: &MockExchange, pivot: &str) -> bool {
    let position = mock.position(COIN);
    let (stops, rungs) = legs(mock, pivot);
    let rung_sz: Decimal = rungs.iter().map(|r| r.1).sum();
    rung_sz <= position && stops.len() <= 2
}

/// The exchange holds exactly one stop of the whole position and these take-profits.
async fn resting(mock: &MockExchange, pivot: &str, stop: &str, rungs: &[(&str, &str)]) {
    let rungs: Vec<Leg> = rungs.iter().map(|(px, sz)| (d(px), d(sz))).collect();
    let deadline =
        Instant::now() + crate::test_timing::fuse(super::super::mock_exchange_tests::WAIT);
    loop {
        let position = mock.position(COIN);
        let (stops, resting) = legs(mock, pivot);
        assert!(covered(mock, pivot), "{stops:?} {resting:?} for {position}");
        if stops.len() == 1 && stops[0].1 == d(stop) && position == d(stop) && resting == rungs {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for a stop of {stop} and the take-profits {rungs:?}: the exchange holds {stops:?} {resting:?} for {position}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A long of `sz` ETH bought passively at the best bid 1999.9 (another trader sells into it),
/// with the exchange stop `cfg`.
async fn long_with(mock: &MockExchange, desk: &LiveDesk, sz: f64, cfg: BracketConfig) {
    let params = ChaseParams {
        coin: COIN.into(),
        is_buy: true,
        usd: None,
        size: Some(sz),
        offset_ticks: 0,
        max_chase_bps: 300.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: Some(50),
        shield_enabled: Some(false),
        exchange_stop: Some(cfg),
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    };
    desk.handle
        .request(ApiRequest::ChaseStart(params))
        .await
        .expect("the Smart Maker starts");
    until("the buy at the best bid", || {
        mock.orders()
            .iter()
            .any(|o| o.coin == COIN && o.trigger_px.is_none() && o.px == d("1999.9"))
    })
    .await;
    mock.taker(COIN, false, "1999.9", "1000");
    let want = Decimal::from_str(&sz.to_string()).unwrap();
    until("the long", || mock.position(COIN) == want).await;
    desk.state_where("the long on the desk", |s| {
        s["positions"].as_array().into_iter().flatten().any(|p| {
            p["coin"] == COIN
                && p["szi"].as_str().and_then(|v| Decimal::from_str(v).ok()) == Some(want)
        })
    })
    .await;
}

/// A 2 % stop and three rungs at 1, 2 and 3 % over the entry: 30 / 30 / 40 %.
fn laddered() -> BracketConfig {
    BracketConfig {
        stop_pct: Some(2.0),
        tp_ladder: vec![
            TpRung::at_pct(1.0, 30.0),
            TpRung::at_pct(2.0, 30.0),
            TpRung::at_pct(3.0, 40.0),
        ],
        ..BracketConfig::default()
    }
}

fn trail(bps: f64, min_step_bps: f64) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 0.0,
            trail_pct: 0.0,
            min_step_bps,
            trail_bps: Some(bps),
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    }
}

/// Sells of the account on ETH since fill `from`: (size, price).
fn sells(mock: &MockExchange, from: usize) -> Vec<(Decimal, Decimal)> {
    mock.fills()[from..]
        .iter()
        .filter(|f| f.coin == COIN && !f.is_buy)
        .map(|f| (f.sz, f.px))
        .collect()
}

/// Requests that place or cancel a trigger order.
fn stop_requests(requests: &[MockRequest]) -> usize {
    requests
        .iter()
        .filter(|r| match r.kind() {
            "order" => r.action["orders"]
                .as_array()
                .is_some_and(|orders| orders.iter().any(|o| o["t"].get("trigger").is_some())),
            "cancelByCloid" | "cancel" => true,
            _ => false,
        })
        .count()
}

fn critical_alerts(state: &Value) -> Vec<String> {
    state["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["level"] == "critical")
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rungs_fire_one_by_one_on_the_exchange() {
    let (mock, desk) = desk_on().await;
    long_with(&mock, &desk, 0.3, laddered()).await;
    let pivot = "1999.9";
    resting(
        &mock,
        pivot,
        "0.3",
        &[("2019.9", "0.09"), ("2039.9", "0.09"), ("2059.9", "0.12")],
    )
    .await;
    let fills = mock.fills().len();
    mock.shock(COIN, "1.2");
    resting(
        &mock,
        pivot,
        "0.21",
        &[("2039.9", "0.09"), ("2059.9", "0.12")],
    )
    .await;
    mock.shock(COIN, "1");
    resting(&mock, pivot, "0.12", &[("2059.9", "0.12")]).await;
    mock.shock(COIN, "1");
    until("every leg gone with the position", || {
        mock.position(COIN).is_zero() && mock.open_triggers() == 0
    })
    .await;
    let sold: Vec<Decimal> = sells(&mock, fills).into_iter().map(|s| s.0).collect();
    assert_eq!(sold, [d("0.09"), d("0.09"), d("0.12")], "each rung once");
    let state = desk
        .state_where("the stop flat", |s| {
            s["stops"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|b| b["status"] == "flat")
        })
        .await;
    let ladder: Vec<&str> = state["stops"][0]["tp_ladder"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["state"].as_str())
        .collect();
    assert_eq!(ladder, ["done", "done", "done"]);
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn partial_rung_fill_shrinks_the_stop() {
    let (mock, desk) = desk_on().await;
    long_with(&mock, &desk, 0.3, laddered()).await;
    let pivot = "1999.9";
    resting(
        &mock,
        pivot,
        "0.3",
        &[("2019.9", "0.09"), ("2039.9", "0.09"), ("2059.9", "0.12")],
    )
    .await;
    // Over the first rung with only 0.03 bid: its market order fills 0.03 and the rest is
    // canceled (the mark falls back to the oracle, 2000, short of every other trigger). The rung
    // is done; the stop and the other rungs share the 0.27 left.
    mock.set_book(COIN, &[("2025", "0.03")], &[("2027", "5")]);
    until("the partial fill", || mock.position(COIN) == d("0.27")).await;
    resting(
        &mock,
        pivot,
        "0.27",
        &[("2039.9", "0.1157"), ("2059.9", "0.1543")],
    )
    .await;
    let state = desk.state();
    let rung = &state["stops"][0]["tp_ladder"][0];
    assert_eq!(rung["state"], "done", "{rung}");
    let sent = mock.requests().len();
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(
        stop_requests(&mock.requests()[sent..]),
        0,
        "nothing more is sent on a still market"
    );
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_between_two_rungs() {
    let (mock, desk) = desk_on().await;
    long_with(&mock, &desk, 0.3, laddered()).await;
    let pivot = "1999.9";
    resting(
        &mock,
        pivot,
        "0.3",
        &[("2019.9", "0.09"), ("2039.9", "0.09"), ("2059.9", "0.12")],
    )
    .await;
    let fills = mock.fills().len();
    mock.shock(COIN, "1.2");
    resting(
        &mock,
        pivot,
        "0.21",
        &[("2039.9", "0.09"), ("2059.9", "0.12")],
    )
    .await;
    // the socket drops; the second rung fires while the desk hears nothing
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 2_000 })
        .await
        .unwrap();
    desk.state_where("the socket down", |s| s["ws"]["connected"] == false)
        .await;
    mock.shock(COIN, "1");
    assert_eq!(mock.position(COIN), d("0.12"));
    desk.state_where("back", |s| s["ws"]["connected"] == true)
        .await;
    resting(&mock, pivot, "0.12", &[("2059.9", "0.12")]).await;
    tokio::time::sleep(Duration::from_millis(6_000)).await;
    resting(&mock, pivot, "0.12", &[("2059.9", "0.12")]).await;
    let sold: Vec<Decimal> = sells(&mock, fills).into_iter().map(|s| s.0).collect();
    assert_eq!(
        sold,
        [d("0.09"), d("0.09")],
        "the second rung is not sold twice"
    );
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gap_through_the_trailing_stop() {
    let (mock, desk) = desk_on().await;
    let cfg = BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    };
    long_with(&mock, &desk, 0.3, cfg).await;
    let pivot = "3000";
    resting(&mock, pivot, "0.3", &[]).await;
    desk.handle
        .request(ApiRequest::Protect {
            coin: COIN.into(),
            cfg: Some(trail(50.0, 20.0)),
        })
        .await
        .unwrap();
    // the first fresh mark pulls the stop to 0.5 % under it
    until("the stop trailed", || {
        let (stops, _) = legs(&mock, pivot);
        stops.len() == 1 && stops[0].0 > d("1980")
    })
    .await;
    let trailed = legs(&mock, pivot).0[0].0;
    mock.shock(COIN, "-20");
    let raised = desk
        .state_where("the alarm", |s| {
            critical_alerts(s)
                .iter()
                .any(|a| a.contains("ended without closing the position"))
        })
        .await;
    assert!(critical_alerts(&raised)
        .iter()
        .any(|a| a.contains("close the position by hand")));
    assert_eq!(
        (mock.open_triggers(), mock.position(COIN)),
        (0, d("0.3")),
        "fired into the gap, nothing filled"
    );
    // The mark is far through any stop the trail could set: it sends none. The stop itself is
    // placed again once, after its own wait, at the level it had.
    let sent = mock.requests().len();
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    assert_eq!(
        stop_requests(&mock.requests()[sent..]),
        0,
        "no stop in a loop"
    );
    let state = desk.state();
    let protector = state["protectors"]
        .as_array()
        .and_then(|p| p.iter().find(|p| p["coin"] == COIN))
        .cloned()
        .unwrap_or(Value::Null);
    assert_eq!(protector["stop_px"], json!(to_f64(trailed)), "{protector}");
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    until("flat, nothing resting", || {
        mock.position(COIN).is_zero() && mock.open_triggers() == 0 && mock.open_orders() == 0
    })
    .await;
    desk.state_where("the trail ended", |s| {
        s["protectors"].as_array().is_none_or(|p| {
            p.iter()
                .all(|p| p["coin"] != COIN || p["finished_ms"].is_u64())
        })
    })
    .await;
    stop(desk).await;
}

/// The price climbs 0.1 % every 150 ms for 12 s. The trail follows with one move per cooldown at
/// most (each a placement and a cancel), and ends close behind the peak.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn long_trail_keeps_its_request_budget() {
    let (mock, desk) = desk_on().await;
    let cfg = BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    };
    long_with(&mock, &desk, 0.3, cfg).await;
    let pivot = "3000";
    resting(&mock, pivot, "0.3", &[]).await;
    desk.handle
        .request(ApiRequest::Protect {
            coin: COIN.into(),
            cfg: Some(trail(30.0, 5.0)),
        })
        .await
        .unwrap();
    let sent = mock.requests().len();
    let started = Instant::now();
    for _ in 0..80 {
        mock.shock(COIN, "0.1");
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(covered(&mock, pivot));
    }
    let elapsed = started.elapsed().as_millis() as usize;
    let (bid, ask) = mock.bbo(COIN);
    let peak = (bid.unwrap() + ask.unwrap()) / Decimal::TWO;
    // the last move the cooldown allows, then nothing on a still market
    tokio::time::sleep(Duration::from_millis(4_000)).await;
    let requests = stop_requests(&mock.requests()[sent..]);
    let moves = elapsed / 3_000 + 2;
    assert!(
        requests <= 2 * moves,
        "{requests} stop requests in {elapsed} ms, at most {moves} moves of two"
    );
    assert!(requests >= 6, "the trail followed: {requests}");
    let (stops, _) = legs(&mock, pivot);
    assert_eq!(stops.len(), 1);
    let behind = (peak - stops[0].0) / peak * Decimal::from(10_000);
    assert!(
        behind >= d("29") && behind <= d("60"),
        "{} under a peak of {peak}: {behind} bps",
        stops[0].0
    );
    stop(desk).await;
}
