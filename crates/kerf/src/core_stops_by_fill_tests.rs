// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The stop takes its size from the fills. The account is read again seconds later, in a full minute up to a minute
//! later, and until then an added part stood without a stop (seen on the test account and on the mock exchange in a
//! minute at 75 %: 54 to 59 s). Here every read of the account after the first one fails, so nothing but the fill can
//! tell the desk what is held. The other half: a desk that has not read the account yet says so, and reads it at once.

use super::mock_chaos_tests::{
    d, desk_on, long_position, maker, ready, shown_position, stop_at, thin_eth_book, until,
};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::MockExchange;
use hl_core::client::ip_weight;
use std::path::PathBuf;

async fn ask(desk: &LiveDesk, request: ApiRequest) -> Value {
    let asked = format!("{request:?}");
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| panic!("{asked} refused: {e}"))
}

fn market(is_buy: bool, size: f64) -> ApiRequest {
    let body = json!({ "coin": "ETH", "is_buy": is_buy, "size": size });
    ApiRequest::MarketOrder(serde_json::from_value(body).unwrap())
}

fn set_stop(pct: f64) -> ApiRequest {
    ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_at(pct).unwrap(),
    }
}

fn cover() -> ApiRequest {
    ApiRequest::PositionStopCover {
        coin: "ETH".into(),
        cfg: None,
    }
}

fn close(fraction: f64) -> ApiRequest {
    ApiRequest::ClosePosition {
        coin: "ETH".into(),
        fraction,
        maker: false,
    }
}

/// The sizes of the stops of ETH that rest on the exchange.
fn stops(mock: &MockExchange) -> Vec<Decimal> {
    let mut all: Vec<Decimal> = mock
        .orders()
        .iter()
        .filter(|o| o.coin == "ETH" && o.trigger_px.is_some())
        .map(|o| o.sz)
        .collect();
    all.sort();
    all
}

/// Within `secs` exactly these stops rest on the exchange; what rests instead is said.
async fn stops_become(mock: &MockExchange, what: &str, sizes: &[&str], secs: u64) {
    let wanted: Vec<Decimal> = sizes.iter().map(|s| d(s)).collect();
    let deadline = Instant::now() + Duration::from_secs(secs);
    while stops(mock) != wanted {
        assert!(
            Instant::now() < deadline,
            "{what}: the position is {}, the stops are {:?} and not {wanted:?} after {secs} s",
            mock.position("ETH"),
            stops(mock)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// No read of the account is answered from here on.
async fn blind(mock: &MockExchange) {
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    // a read that was on its way when they stopped
    tokio::time::sleep(Duration::from_millis(500)).await;
}

/// A desk that held a long of 0.05 ETH with a stop on all of it was closed; the account it was closed with.
struct Closed {
    mock: MockExchange,
    user: Address,
    key: String,
    dir: PathBuf,
}

impl Closed {
    async fn with_a_stop(pct: Option<f64>) -> Closed {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let mut first = LiveDesk::start(&mock, user, agent);
        ready(&mock, &first, &["ETH"]).await;
        // no order of KERF's: every desk of this process has one session tag, and the next one would take the fill of
        // such an order for its own and know the position from it
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        first
            .state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        if let Some(pct) = pct {
            ask(&first, set_stop(pct)).await;
            stops_become(&mock, "the stop of the first session", &["0.05"], 5).await;
        }
        let dir = first.dir.clone();
        first.handle.shutdown().await;
        Closed {
            mock,
            user,
            key,
            dir,
        }
    }

    fn again(&self) -> LiveDesk {
        let agent = Wallet::from_hex(&self.key).unwrap();
        LiveDesk::start_in(&self.mock, self.user, agent, self.dir.clone())
    }
}

/// The book of ETH is followed and fresh; the account is not waited for.
async fn book(desk: &LiveDesk) {
    wait_for("a fresh book", || async {
        let coins = vec!["ETH".to_string()];
        desk.handle.request(ApiRequest::Warm { coins }).await.ok()?;
        let impact = ApiRequest::Impact {
            coin: "ETH".into(),
            is_buy: true,
            usd: 20.0,
        };
        desk.handle.request(impact).await.ok()
    })
    .await;
}

/// T-017, a stop set in this session.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_stop_of_a_position_follows_the_fill_without_a_read() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    thin_eth_book(&mock, "5");
    ask(&desk, set_stop(3.0)).await;
    stops_become(&mock, "the stop", &["0.05"], 5).await;
    blind(&mock).await;
    mock.duplicate_fills(true);
    ask(&desk, market(true, 0.03)).await;
    stops_become(&mock, "after an add", &["0.08"], 4).await;
    // an order from the exchange's own site counts as well: a fill is a fill
    mock.order_from_elsewhere("ETH", true, "2100", "0.02");
    stops_become(&mock, "after an add from elsewhere", &["0.1"], 4).await;
    ask(&desk, close(0.4)).await;
    stops_become(&mock, "after a part was closed", &["0.06"], 4).await;
    // turned over: a stop of a long has nothing to close any more
    ask(&desk, market(false, 0.09)).await;
    stops_become(&mock, "after the position turned", &[], 4).await;
    assert_eq!(mock.position("ETH"), d("-0.03"));
}

/// A stop in percent counts from the entry the fills tell, not from the price of the moment, while the account is unread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_in_percent_counts_from_the_entry_the_fills_tell() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    blind(&mock).await;
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    mock.set_book("ETH", &[("2059", "5")], &[("2061", "5")]);
    tokio::time::sleep(Duration::from_secs(2)).await;
    ask(&desk, set_stop(3.0)).await;
    stops_become(&mock, "the stop", &["0.05"], 5).await;
    let average = || {
        let fills = mock.fills();
        let sz: Decimal = fills.iter().map(|f| f.sz).sum();
        fills.iter().map(|f| f.sz * f.px).sum::<Decimal>() / sz
    };
    let level = || mock.orders().iter().find_map(|o| o.trigger_px).unwrap();
    let off = |entry: Decimal| (level() - entry * d("0.97")).abs();
    assert!(average() < d("2010"), "{}", average());
    assert!(off(average()) <= d("0.1"), "{} {}", level(), average());
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    stops_become(&mock, "after an add", &["0.1"], 4).await;
    assert!(off(average()) <= d("0.1"), "{} {}", level(), average());
}

/// T-017, a stop placed before KERF was started again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_from_before_the_restart_follows_the_fill() {
    let closed = Closed::with_a_stop(Some(3.0)).await;
    let mock = &closed.mock;
    let desk = closed.again();
    ready(mock, &desk, &["ETH"]).await;
    thin_eth_book(mock, "5");
    desk.state_where("the stop taken over", |s| {
        s["stops"].as_array().is_some_and(|b| !b.is_empty())
    })
    .await;
    blind(mock).await;
    ask(&desk, market(true, 0.03)).await;
    stops_become(mock, "after an add", &["0.08"], 4).await;
}

/// What a person made for a part stays on that part: a stop that closed 0.05 of 0.08 when KERF started, and one set on
/// the exchange's own site, which KERF never touches. Cover all is still there for the first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_on_a_part_and_a_stop_of_the_site_stay_as_they_are() {
    let closed = Closed::with_a_stop(Some(3.0)).await;
    let mock = &closed.mock;
    mock.order_from_elsewhere("ETH", true, "2100", "0.03");
    mock.stop_from_elsewhere("ETH", false, "1900", "0.01");
    let desk = closed.again();
    ready(mock, &desk, &["ETH"]).await;
    thin_eth_book(mock, "5");
    desk.state_where("the stop taken over", |s| {
        s["stops"].as_array().is_some_and(|b| b.len() == 1)
    })
    .await;
    blind(mock).await;
    ask(&desk, market(true, 0.02)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(mock.position("ETH"), d("0.1"), "{:?}", mock.fills());
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    assert_eq!(stops(mock), [d("0.01"), d("0.05")]);
    assert_eq!(ask(&desk, cover()).await["covered"], true);
    stops_become(mock, "after Cover all", &["0.01", "0.1"], 4).await;
}

/// KERF was closed while a stop was being replaced: the new one rested, the old one was not taken off yet. The next
/// start keeps the new one alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_stops_of_an_unfinished_replacement_become_one() {
    let mut closed = Closed::with_a_stop(Some(3.0)).await;
    {
        let mut desk = closed.again();
        let mock = &closed.mock;
        ready(mock, &desk, &["ETH"]).await;
        thin_eth_book(mock, "5");
        desk.state_where("the stop taken over", |s| {
            s["stops"].as_array().is_some_and(|b| !b.is_empty())
        })
        .await;
        // the buy and the new stop go through, the cancel of the old one never does
        mock.fail_exchange(200, 2, true);
        mock.fail_exchange(502, 100_000, false);
        ask(&desk, market(true, 0.03)).await;
        stops_become(mock, "in the middle of it", &["0.05", "0.08"], 5).await;
        desk.handle.shutdown().await;
        closed.dir = desk.dir.clone();
        mock.heal();
    }
    let mock = &closed.mock;
    let desk = closed.again();
    ready(mock, &desk, &["ETH"]).await;
    stops_become(mock, "after the start", &["0.08"], 8).await;
    ask(&desk, market(true, 0.02)).await;
    stops_become(mock, "after an add", &["0.1"], 4).await;
}

/// T-018: Cover all pressed right after the add, before any read: the stop grows with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cover_all_right_after_an_add_covers_the_add() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    // the stop of a task: made for what the task bought
    let mut params = maker("ETH", true, 0.05);
    params.exchange_stop = stop_at(3.0);
    long_position(&mock, &desk, params, "1999.9").await;
    stops_become(&mock, "the task's stop", &["0.05"], 5).await;
    thin_eth_book(&mock, "5");
    blind(&mock).await;
    ask(&desk, market(true, 0.03)).await;
    let fills = mock.fills().len();
    desk.state_where("every fill heard", |s| {
        let log = s["exec_log"].as_array().cloned().unwrap_or_default();
        log.iter().filter(|e| e["kind"] == "fill").count() >= fills
    })
    .await;
    // made for a part, it stays that size until a person says otherwise
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(stops(&mock), [d("0.05")]);
    let answer = ask(&desk, cover()).await;
    assert_eq!(answer["covered"], true, "{answer}");
    stops_become(&mock, "after Cover all", &["0.08"], 4).await;
    // and from then on it follows
    ask(&desk, market(true, 0.02)).await;
    stops_become(&mock, "after one more add", &["0.1"], 4).await;
}

/// T-019: the position was not read yet when Close and Set stop came. The desk reads it at once and does what was
/// asked, in a minute that is full for everything else.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn close_and_set_stop_before_the_first_read_wait_for_it() {
    let closed = Closed::with_a_stop(None).await;
    let mock = &closed.mock;
    let goal = ip_weight::cap() * 75 / 100;
    ip_weight::pace_host(&mock.api_url);
    let used = ip_weight::used(&mock.api_url, now_ms());
    ip_weight::note(&mock.api_url, goal.saturating_sub(used), now_ms());
    // the reads the desk makes of itself at its start bring nothing
    mock.fail_info("clearinghouseState", None, 503, 2);
    let desk = closed.again();
    book(&desk).await;
    ask(&desk, set_stop(3.0)).await;
    stops_become(mock, "the stop asked for at the start", &["0.05"], 5).await;
    assert_eq!(ask(&desk, close(1.0)).await["size"], "0.05");
    until("the position closed", || mock.position("ETH").is_zero()).await;
}

/// T-019: Close pressed twice while the position is being read closes once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn close_pressed_twice_before_the_first_read_closes_once() {
    let closed = Closed::with_a_stop(None).await;
    let mock = &closed.mock;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    let desk = closed.again();
    book(&desk).await;
    let before = mock.requests().len();
    let (first, second) = tokio::join!(desk.handle.request(close(0.5)), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let second = desk.handle.request(close(0.5)).await;
        mock.heal_info();
        second
    });
    assert_eq!(first.unwrap()["size"], "0.025");
    let refused = second.unwrap_err();
    assert!(refused.contains("still being read"), "{refused}");
    until("half of it closed", || mock.position("ETH") == d("0.025")).await;
    let sent = mock.requests()[before..]
        .iter()
        .filter(|r| r.kind() == "order")
        .count();
    assert_eq!(sent, 1, "one closing order");
}

/// T-019: the exchange does not answer at all. The desk says that it does not know, and sends nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_that_cannot_be_read_is_not_called_no_position() {
    let closed = Closed::with_a_stop(None).await;
    let mock = &closed.mock;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    let desk = closed.again();
    book(&desk).await;
    let sent = mock.requests().len();
    for request in [close(1.0), set_stop(3.0), cover()] {
        let asked = format!("{request:?}");
        let refused = desk.handle.request(request).await.unwrap_err();
        assert!(refused.contains("still being read"), "{asked}: {refused}");
    }
    assert_eq!(mock.requests().len(), sent, "nothing was sent");
    assert_eq!(mock.position("ETH"), d("0.05"));
    // read at last: the same press works
    mock.heal_info();
    assert_eq!(ask(&desk, close(1.0)).await["size"], "0.05");
    until("the position closed", || mock.position("ETH").is_zero()).await;
}

/// T-020: the answer to the placing of a stop is lost while the stop rests. It is found by its client id and kept: at
/// no moment is the position without it, and no second one stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_whose_answer_was_lost_is_never_taken_off_first() {
    for applied in [true, false] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
        thin_eth_book(&mock, "5");
        ask(&desk, set_stop(3.0)).await;
        stops_become(&mock, "the stop", &["0.05"], 5).await;
        mock.drop_order_updates(true);
        mock.fail_exchange(200, 1, true);
        mock.fail_exchange(502, 1, applied);
        ask(&desk, market(true, 0.03)).await;
        // the stop of 0.05 is there until the one of 0.08 rests, and from then on that one is
        let began = Instant::now();
        let mut whole = false;
        while began.elapsed() < Duration::from_secs(8) {
            let now = stops(&mock);
            let most = now.iter().max().copied().unwrap_or_default();
            assert!(
                most >= d(if whole { "0.08" } else { "0.05" }),
                "applied {applied}: after {} ms the stops are {now:?}",
                began.elapsed().as_millis()
            );
            whole = whole || most == d("0.08");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(stops(&mock), [d("0.08")], "applied {applied}");
    }
}
