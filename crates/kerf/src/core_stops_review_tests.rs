// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of the stops that go by the fills: what a person asked for against what rests on the exchange, in
//! the moments between two answers.

use super::mock_chaos_tests::{
    d, desk_on, long_position, maker, ready, shown_position, start_maker, stop_at, thin_eth_book,
    until,
};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockOrder, HIP3_GROWTH_COIN};
use hl_core::client::ip_weight;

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

fn close(coin: &str, fraction: f64) -> ApiRequest {
    ApiRequest::ClosePosition {
        coin: coin.into(),
        fraction,
        maker: false,
    }
}

/// The stops of ETH that rest on the exchange: (trigger, size), lowest first.
fn stops(mock: &MockExchange) -> Vec<(Decimal, Decimal)> {
    let mut all: Vec<(Decimal, Decimal)> = mock
        .orders()
        .iter()
        .filter(|o| o.coin == "ETH")
        .filter_map(|o| Some((o.trigger_px?, o.sz)))
        .collect();
    all.sort();
    all
}

fn sizes(mock: &MockExchange) -> Vec<Decimal> {
    let mut all: Vec<Decimal> = stops(mock).iter().map(|s| s.1).collect();
    all.sort();
    all
}

/// How long it takes until exactly these stops rest; what rests instead is said after `secs`.
async fn stops_become(mock: &MockExchange, what: &str, wanted: &[&str], secs: u64) -> Duration {
    let wanted: Vec<Decimal> = wanted.iter().map(|s| d(s)).collect();
    let began = Instant::now();
    while sizes(mock) != wanted {
        assert!(
            began.elapsed() < Duration::from_secs(secs),
            "{what}: the position is {}, the stops (price, size) are {:?} and not of {wanted:?} after {secs} s",
            mock.position("ETH"),
            stops(mock)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    began.elapsed()
}

/// An account with a long of 0.05 ETH that no order of KERF's opened, and its desks one after another.
struct Account {
    mock: MockExchange,
    user: Address,
    key: String,
    dir: std::path::PathBuf,
}

impl Account {
    async fn empty() -> Account {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let dir = std::env::temp_dir().join(format!(
            "kerf-stops-review-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Account {
            mock,
            user,
            key,
            dir,
        }
    }

    async fn with_a_long() -> Account {
        let account = Self::empty().await;
        account
            .mock
            .order_from_elsewhere("ETH", true, "2100", "0.05");
        account
    }

    fn desk(&self) -> LiveDesk {
        let agent = Wallet::from_hex(&self.key).unwrap();
        LiveDesk::start_in(&self.mock, self.user, agent, self.dir.clone())
    }

    /// A desk that knows the account and the long.
    async fn ready_desk(&self) -> LiveDesk {
        let desk = self.desk();
        ready(&self.mock, &desk, &["ETH"]).await;
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        desk
    }
}

async fn taken_over(desk: &LiveDesk, count: usize) {
    desk.state_where("the stops taken over", |s| {
        s["stops"].as_array().is_some_and(|b| b.len() == count)
    })
    .await;
}

/// A book whose best bid can be sold out with no price moved by it.
fn deep_eth_book(mock: &MockExchange) {
    mock.set_book(
        "ETH",
        &[("1999.9", "5"), ("1990", "5000")],
        &[("2000.1", "5")],
    );
}

/// The desk sees the book of [`deep_eth_book`] again, after a sale took its best bid.
async fn book_is_back(mock: &MockExchange, desk: &LiveDesk) {
    deep_eth_book(mock);
    wait_for("the book is back", || async {
        let impact = ApiRequest::Impact {
            coin: "ETH".into(),
            is_buy: true,
            usd: 20.0,
        };
        let view = desk.handle.request(impact).await.ok()?;
        (view["mid"] == 2000.0).then_some(())
    })
    .await;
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

/// The stop of the last session rests, the position is read, the open orders are not: Set stop moves the stop or says
/// that it cannot tell yet. It does not leave two stops at two prices.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn set_stop_before_the_open_orders_are_read_leaves_one_stop() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    let mut first = account.ready_desk().await;
    ask(&first, set_stop(3.0)).await;
    stops_become(mock, "the stop of the first session", &["0.05"], 5).await;
    first.handle.shutdown().await;
    mock.fail_info("frontendOpenOrders", None, 503, 100_000);
    let desk = account.desk();
    book(&desk).await;
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    let answer = desk.handle.request(set_stop(6.0)).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    mock.heal_info();
    tokio::time::sleep(Duration::from_secs(20)).await;
    let left = stops(mock);
    assert!(left.len() == 1, "answer {answer:?}, the stops are {left:?}");
}

/// The same when neither was read at the press: the position comes in within the five seconds, the orders do not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn set_stop_that_waited_out_the_open_orders_leaves_one_stop() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    let mut first = account.ready_desk().await;
    ask(&first, set_stop(3.0)).await;
    stops_become(mock, "the stop of the first session", &["0.05"], 5).await;
    first.handle.shutdown().await;
    mock.fail_info("frontendOpenOrders", None, 503, 100_000);
    mock.fail_info("clearinghouseState", None, 503, 2);
    let desk = account.desk();
    book(&desk).await;
    let answer = desk.handle.request(set_stop(6.0)).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    mock.heal_info();
    tokio::time::sleep(Duration::from_secs(20)).await;
    let left = stops(mock);
    assert!(left.len() == 1, "answer {answer:?}, the stops are {left:?}");
}

/// A person moved the stop of the last session farther away; the new one rests, the cancel of the old one never went
/// through, KERF was closed. The old one has another id and another session tag than the new one, as it always has.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unfinished_move_of_a_stop_taken_over_becomes_one_stop() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    let mut first = account.ready_desk().await;
    // every desk of this process has one session tag: other ids stand for what another tag does
    for _ in 0..2 {
        let id = start_maker(&first, maker("ETH", true, 0.01)).await;
        ask(&first, ApiRequest::ChaseCancel { id: id as u32 }).await;
    }
    until("no order", || mock.open_orders() == 0).await;
    ask(&first, set_stop(3.0)).await;
    stops_become(mock, "the stop of the first session", &["0.05"], 5).await;
    first.handle.shutdown().await;
    let old = stops(mock)[0].0;
    let mut second = account.ready_desk().await;
    taken_over(&second, 1).await;
    mock.fail_exchange(200, 1, true);
    mock.fail_exchange(502, 100_000, false);
    ask(&second, set_stop(6.0)).await;
    stops_become(mock, "in the middle of it", &["0.05", "0.05"], 5).await;
    second.handle.shutdown().await;
    mock.heal();
    let desk = account.ready_desk().await;
    tokio::time::sleep(Duration::from_secs(10)).await;
    let left = stops(mock);
    assert!(
        left.len() == 1 && left[0].0 < old,
        "moved away from {old}, and after the start the stops are {left:?}"
    );
    drop(desk);
}

/// A stop made for what a task bought stays that size when a person adds by hand. After a restart nothing tells what it
/// was made for: one that closed all of the position goes on covering all of it, what is added too (too much covered is
/// safer than too little, and `docs/safety-and-recovery.md` says so).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_of_a_task_that_closed_all_of_the_position_covers_all_of_it_after_a_restart() {
    for restart in [false, true] {
        let account = Account::empty().await;
        let mock = &account.mock;
        let mut desk = account.desk();
        ready(mock, &desk, &["ETH"]).await;
        let mut params = maker("ETH", true, 0.05);
        params.exchange_stop = stop_at(3.0);
        long_position(mock, &desk, params, "1999.9").await;
        stops_become(mock, "the task's stop", &["0.05"], 5).await;
        if restart {
            desk.handle.shutdown().await;
            desk = account.ready_desk().await;
            taken_over(&desk, 1).await;
        }
        thin_eth_book(mock, "5");
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        if restart {
            stops_become(mock, "after the restart", &["0.1"], 6).await;
            continue;
        }
        tokio::time::sleep(Duration::from_secs(6)).await;
        assert_eq!(
            sizes(mock),
            [d("0.05")],
            "not restarted, the position is {}",
            mock.position("ETH")
        );
    }
}

/// A part is closed and bought back, and the fill of the buy is lost on the way. The account is read every few
/// seconds and shows it: the stop is on all of it again soon, and Close 100 % closes all of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_fill_back_to_an_earlier_size_is_taken_from_the_read() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    thin_eth_book(&mock, "5");
    mock.order_from_elsewhere("ETH", true, "2100", "0.08");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.08"))
        .await;
    ask(&desk, set_stop(3.0)).await;
    stops_become(&mock, "the stop", &["0.08"], 5).await;
    mock.order_from_elsewhere("ETH", false, "1800", "0.03");
    stops_become(&mock, "after a part was closed", &["0.05"], 5).await;
    mock.drop_fills(true);
    mock.order_from_elsewhere("ETH", true, "2100", "0.03");
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.drop_fills(false);
    desk.state_where("the read shows all of it", |s| {
        shown_position(s, "ETH") == d("0.08")
    })
    .await;
    let took = stops_become(&mock, "the fill was lost", &["0.08"], 25).await;
    println!("the stop followed the read in {} ms", took.as_millis());
    let answer = ask(&desk, close("ETH", 1.0)).await;
    assert_eq!(answer["size"], "0.08", "{answer}");
}

/// The same with a position that was closed and opened again: it is there, and nobody says that it is not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_opened_again_with_a_lost_fill_can_be_closed_and_protected() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    thin_eth_book(&mock, "5");
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    mock.order_from_elsewhere("ETH", false, "1800", "0.05");
    desk.state_where("flat", |s| shown_position(s, "ETH").is_zero())
        .await;
    mock.drop_fills(true);
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.drop_fills(false);
    desk.state_where("the read shows it", |s| {
        shown_position(s, "ETH") == d("0.05")
    })
    .await;
    // a person looks at it on the page and presses, once more every second
    let began = Instant::now();
    loop {
        match desk.handle.request(set_stop(3.0)).await {
            Ok(_) => break,
            Err(e) => assert!(
                began.elapsed() < Duration::from_secs(15),
                "the page shows a long of 0.05, and Set stop says after {} s: {e}",
                began.elapsed().as_secs()
            ),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    println!("Set stop worked after {} ms", began.elapsed().as_millis());
    stops_become(&mock, "the stop", &["0.05"], 5).await;
}

/// `POST /intents` with an exit of 0.05 right after an add, before the account is read again: 0.05 is closed. The share
/// is worked out as `ext_intents::exit_share` does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_of_a_size_right_after_an_add_closes_that_size() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    thin_eth_book(&mock, "5");
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    tokio::time::sleep(Duration::from_millis(500)).await;
    ask(&desk, market(true, 0.05)).await;
    until("the add filled", || mock.position("ETH") == d("0.1")).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let position = ask(&desk, ApiRequest::ExtPosition { coin: "ETH".into() }).await;
    let held = position["size"].as_f64().unwrap();
    let share = (0.05 / held.abs()).min(1.0);
    let params = json!({ "coin": "ETH", "fraction": share });
    ask(
        &desk,
        ApiRequest::ChaseExit(serde_json::from_value(params).unwrap()),
    )
    .await;
    let exit = wait_for("the exit's order", || async {
        mock.orders()
            .into_iter()
            .find(|o| o.coin == "ETH" && !o.is_buy && o.trigger_px.is_none())
    })
    .await;
    assert_eq!(
        exit.sz,
        d("0.05"),
        "asked to close 0.05 of 0.1; the desk told the size of the position as {held}"
    );
}

/// FLATTEN ALL while Set stop and Close wait for the first read: it is not kept waiting, and in the end nothing is held
/// and no stop rests, in either order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_over_waiting_requests_ends_with_nothing() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    let desk = account.desk();
    book(&desk).await;
    let handle = &desk.handle;
    let (stop, half, flat) = tokio::join!(
        handle.request(set_stop(3.0)),
        handle.request(close("ETH", 0.5)),
        async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let began = Instant::now();
            let flat = handle
                .request(ApiRequest::FlattenAll { sell_spot: None })
                .await;
            let took = began.elapsed();
            assert!(took < Duration::from_secs(4), "{took:?}");
            tokio::time::sleep(Duration::from_millis(1_000)).await;
            mock.heal_info();
            flat
        }
    );
    println!("stop {stop:?}, half {half:?}, flatten {flat:?}");
    until("the position closed", || mock.position("ETH").is_zero()).await;
    stops_become(mock, "after FLATTEN ALL", &[], 10).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(mock.position("ETH").is_zero() && stops(mock).is_empty());
}

/// FLATTEN ALL while a stop is being replaced and its answer is lost: no stop stays on the closed position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_in_the_middle_of_a_replacement_leaves_no_stop() {
    for applied in [true, false] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        thin_eth_book(&mock, "5");
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        ask(&desk, set_stop(3.0)).await;
        stops_become(&mock, "the stop", &["0.05"], 5).await;
        mock.drop_order_updates(true);
        mock.fail_exchange(502, 1, applied);
        let sent = mock.requests().len();
        mock.order_from_elsewhere("ETH", true, "2100", "0.03");
        until("the new stop sent", || mock.requests().len() > sent).await;
        ask(&desk, ApiRequest::FlattenAll { sell_spot: None }).await;
        until("the position closed", || mock.position("ETH").is_zero()).await;
        stops_become(&mock, "after FLATTEN ALL", &[], 10).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(stops(&mock).is_empty(), "{applied}: {:?}", stops(&mock));
    }
}

/// A market of another dex on which nothing is held: Close says that, and does not send the person away to wait for a
/// read that does not come.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn close_on_a_market_of_another_dex_without_a_position_says_so() {
    let (_mock, desk) = desk_on(&["ETH"]).await;
    let refused = desk
        .handle
        .request(close(HIP3_GROWTH_COIN, 1.0))
        .await
        .unwrap_err();
    assert!(refused.contains("no position"), "{refused}");
}

/// What one add a second for 40 s costs, and how long the stop is smaller than the position. Printed, not judged.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement: run it by name with --nocapture"]
async fn the_cost_of_a_stop_under_an_add_every_second() {
    for with_stop in [false, true] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        thin_eth_book(&mock, "50");
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        if with_stop {
            ask(&desk, set_stop(3.0)).await;
            stops_become(&mock, "the stop", &["0.05"], 5).await;
        }
        let (sent, asked) = (mock.requests().len(), mock.info_requests().len());
        let used = ip_weight::used(&mock.api_url, now_ms());
        let (began, mut short, mut most) = (Instant::now(), 0_u32, 0_u32);
        let (mut run, mut looks, mut adds) = (0_u32, 0_u32, 0_u64);
        while began.elapsed() < Duration::from_secs(40) {
            if began.elapsed() >= Duration::from_secs(adds) {
                mock.order_from_elsewhere("ETH", true, "2100", "0.01");
                adds += 1;
            }
            looks += 1;
            let covered = sizes(&mock).last().copied().unwrap_or_default();
            if covered < mock.position("ETH") {
                (short, run) = (short + 1, run + 1);
                most = most.max(run);
            } else {
                run = 0;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let kinds = |kind: &str| {
            let all = mock.requests();
            all[sent..].iter().filter(|r| r.kind() == kind).count()
        };
        println!(
            "stop {with_stop}: {adds} adds, orders {}, cancels {} + {}, moves {}, reads {}, weight in the last minute {} (before {used}), short of the position {}% of the time, {} ms in a row",
            kinds("order"),
            kinds("cancel"),
            kinds("cancelByCloid"),
            kinds("batchModify"),
            mock.info_requests().len() - asked,
            ip_weight::used(&mock.api_url, now_ms()),
            short * 100 / looks,
            u128::from(most) * began.elapsed().as_millis() / u128::from(looks),
        );
    }
}

/// A task's stop is for the 0.05 it bought; another 0.05 is held for longer, without a stop. The answer to that stop is
/// lost, and nothing says whether it rests. Another one is placed before the first is taken off, as for every stop: a
/// moment without a stop is worse. As soon as a cancel gets through one is left, and it closes its part. Only while
/// `orderStatus` is silent, the cancels fail and the price is at the stop, all at once, the two close two parts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_answer_leaves_two_stops_on_a_part_only_until_a_cancel_gets_through() {
    for cancels_work in [true, false] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        // the entry and the second placing are answered, the first placing rests unheard
        mock.drop_order_updates(true);
        mock.fail_info("orderStatus", None, 503, 100_000);
        mock.fail_exchange(200, 1, true);
        mock.fail_exchange(502, 1, true);
        mock.fail_exchange(200, 1, true);
        mock.fail_exchange(502, if cancels_work { 1 } else { 100_000 }, false);
        let mut params = maker("ETH", true, 0.05);
        params.exchange_stop = stop_at(3.0);
        start_maker(&desk, params).await;
        until("the entry rests", || mock.open_orders() == 1).await;
        mock.taker("ETH", false, "1999.9", "1000");
        until("the entry filled", || mock.position("ETH") == d("0.1")).await;
        stops_become(&mock, "no answer came", &["0.05", "0.05"], 5).await;
        if cancels_work {
            stops_become(&mock, "a cancel got through", &["0.05"], 5).await;
        }
        mock.shock("ETH", "-5");
        until("the stop fired", || stops(&mock).is_empty()).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let left = if cancels_work { "0.05" } else { "0" };
        assert_eq!(mock.position("ETH"), d(left), "cancels: {cancels_work}");
    }
}

/// The stops of ETH are looked at until `done`: there is never a moment without one of at least `least`.
async fn never_without_a_stop<T>(
    mock: &MockExchange,
    least: &str,
    done: impl std::future::Future<Output = T>,
) -> T {
    let watch = async {
        loop {
            let most = sizes(mock).last().copied().unwrap_or_default();
            assert!(most >= d(least), "the stops are {:?}", stops(mock));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        done = done => done,
        () = watch => unreachable!(),
    }
}

/// Set stop asked before the open orders are read, and they come in a moment: the stop of the last session is moved.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn set_stop_waits_for_the_open_orders_and_moves_the_earlier_stop() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    let mut first = account.ready_desk().await;
    ask(&first, set_stop(3.0)).await;
    stops_become(mock, "the stop of the first session", &["0.05"], 5).await;
    let old = stops(mock)[0].0;
    first.handle.shutdown().await;
    mock.fail_info("frontendOpenOrders", None, 503, 100_000);
    let desk = account.desk();
    book(&desk).await;
    desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    let heal = async {
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        mock.heal_info();
    };
    let began = Instant::now();
    let asked = async { tokio::join!(ask(&desk, set_stop(6.0)), heal).0 };
    let answer = never_without_a_stop(mock, "0.05", asked).await;
    println!("answered in {} ms", began.elapsed().as_millis());
    assert!(began.elapsed() < Duration::from_secs(5));
    assert_eq!(answer["moved"], json!(true), "{answer}");
    let moved = until(
        "one stop, moved",
        || matches!(stops(mock).as_slice(), [one] if one.0 < old),
    );
    never_without_a_stop(mock, "0.05", moved).await;
}

/// A long without any stop, and the open orders cannot be read: Set stop says what was not read and what is left to do,
/// and sends nothing. Close and FLATTEN ALL do not need that read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_without_a_stop_is_told_that_the_open_orders_are_unread() {
    for flatten in [false, true] {
        let account = Account::with_a_long().await;
        let mock = &account.mock;
        mock.fail_info("frontendOpenOrders", None, 503, 100_000);
        let desk = account.desk();
        book(&desk).await;
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        // far enough in profit for a stop at breakeven
        mock.shock("ETH", "3");
        desk.state_where("the profit", |s| s.to_string().contains("2060"))
            .await;
        let sent = mock.requests().len();
        for request in [
            set_stop(3.0),
            ApiRequest::BreakevenStop { coin: "ETH".into() },
        ] {
            let began = Instant::now();
            let refused = desk.handle.request(request).await.unwrap_err();
            assert!(began.elapsed() < Duration::from_secs(8), "{refused}");
            for word in ["the open orders", "Hyperliquid site", "FLATTEN ALL"] {
                assert!(refused.contains(word), "{refused}");
            }
        }
        assert_eq!((mock.requests().len(), stops(mock).len()), (sent, 0));
        let began = Instant::now();
        let request = if flatten {
            ApiRequest::FlattenAll { sell_spot: None }
        } else {
            close("ETH", 1.0)
        };
        ask(&desk, request).await;
        until("the position closed", || mock.position("ETH").is_zero()).await;
        assert!(began.elapsed() < Duration::from_secs(4));
    }
}

/// A crowded minute: the reads that Close and Set stop wait for are answered 429 at first, and then they are answered.
/// Or they are never answered: both say so, nothing is sent, the stop that rests stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn close_and_set_stop_wait_through_a_crowded_minute() {
    for (kind, forever) in [
        ("clearinghouseState", false),
        ("frontendOpenOrders", false),
        ("clearinghouseState", true),
    ] {
        let account = Account::with_a_long().await;
        let mock = &account.mock;
        let mut first = account.ready_desk().await;
        ask(&first, set_stop(3.0)).await;
        stops_become(mock, "the stop of the first session", &["0.05"], 5).await;
        first.handle.shutdown().await;
        mock.fail_info(kind, None, 429, if forever { 100_000 } else { 3 });
        let desk = account.desk();
        book(&desk).await;
        let sent = mock.requests().len();
        let (stop, half) = tokio::join!(
            desk.handle.request(set_stop(6.0)),
            desk.handle.request(close("ETH", 0.5)),
        );
        println!("{kind}, forever {forever}: stop {stop:?}, half {half:?}");
        if forever {
            for refused in [stop.unwrap_err(), half.unwrap_err()] {
                assert!(refused.contains("still being read"), "{refused}");
            }
            assert_eq!(
                (mock.requests().len(), sizes(mock)),
                (sent, vec![d("0.05")])
            );
            continue;
        }
        assert!(half.is_ok());
        until("half is closed", || mock.position("ETH") == d("0.025")).await;
        tokio::time::sleep(Duration::from_secs(12)).await;
        let left = stops(mock);
        assert!(
            left.len() == 1 && left[0].1 >= d("0.025"),
            "{kind}: {stop:?}, the stops are {left:?}"
        );
    }
}

/// The exchange refuses the larger stop after an add: the price is past it for a moment, there are too many orders, the
/// minute is crowded. The old stop stays all the while and no flood of orders goes out. After a crowded minute the larger
/// one goes out by itself; one refused outright is shown as refused and goes out with the next change of the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_old_stop_stays_while_the_exchange_refuses_the_new_one() {
    for (text, status) in [
        ("Invalid TP/SL price. asset=1", 200),
        ("Order rejected: too many open orders", 200),
        ("", 429),
    ] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        thin_eth_book(&mock, "5");
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        ask(&desk, set_stop(3.0)).await;
        stops_become(&mock, "the stop", &["0.05"], 5).await;
        if status == 200 {
            mock.refuse("ETH", None, text, 100_000);
        } else {
            mock.fail_exchange(status, 100_000, false);
        }
        let sent = mock.requests().len();
        let took = never_without_a_stop(&mock, "0.05", async {
            mock.order_from_elsewhere("ETH", true, "2100", "0.03");
            tokio::time::sleep(Duration::from_secs(8)).await;
            assert_eq!(sizes(&mock), [d("0.05")]);
            let tries = mock.requests().len() - sent;
            assert!((1..=12).contains(&tries), "{text} {status}: {tries} in 8 s");
            println!("{text} {status}: {tries} requests in 8 s");
            if status == 200 {
                desk.state_where("the refusal", |s| s["stops"].to_string().contains(text))
                    .await;
            }
            mock.heal();
            if status == 200 {
                mock.order_from_elsewhere("ETH", true, "2100", "0.01");
            }
            let all = [if status == 200 { "0.09" } else { "0.08" }];
            stops_become(&mock, "refused no more", &all, 25).await
        })
        .await;
        println!("{text} {status}: covered {} ms later", took.as_millis());
    }
}

/// CANCEL ALL while a stop is being replaced and its answer is lost: it keeps the stops of positions, so one stop of the
/// whole position is left, and there is never none.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_in_the_middle_of_a_replacement_leaves_one_stop() {
    for applied in [true, false] {
        let (mock, desk) = desk_on(&["ETH"]).await;
        thin_eth_book(&mock, "5");
        mock.order_from_elsewhere("ETH", true, "2100", "0.05");
        desk.state_where("the long", |s| shown_position(s, "ETH") == d("0.05"))
            .await;
        ask(&desk, set_stop(3.0)).await;
        stops_become(&mock, "the stop", &["0.05"], 5).await;
        mock.drop_order_updates(true);
        mock.fail_exchange(502, 1, applied);
        let sent = mock.requests().len();
        never_without_a_stop(&mock, "0.05", async {
            mock.order_from_elsewhere("ETH", true, "2100", "0.03");
            until("the new stop sent", || mock.requests().len() > sent).await;
            ask(&desk, ApiRequest::CancelAll).await;
            stops_become(&mock, "after CANCEL ALL", &["0.08"], 10).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        })
        .await;
        assert_eq!(sizes(&mock), [d("0.08")], "{applied}: {:?}", stops(&mock));
    }
}

/// Stops that are not one another's: of two tasks and of a grid on their parts, one set on the site for all of it. A
/// restart leaves each as it was, and what is added later makes none of the parts larger.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_keeps_the_stops_of_parts_apart() {
    let account = Account::with_a_long().await;
    let mock = &account.mock;
    let mut first = account.ready_desk().await;
    for pct in [3.0, 5.0] {
        book_is_back(mock, &first).await;
        let held = mock.position("ETH");
        let mut params = maker("ETH", true, 0.05);
        params.exchange_stop = stop_at(pct);
        let id = start_maker(&first, params).await;
        // (the book is sold out only when the entry rests in it: it may be on its way to another price)
        until("the entry filled", || {
            deep_eth_book(mock);
            let near = |o: &MockOrder| o.trigger_px.is_none() && o.px > d("1999");
            if mock.orders().iter().any(near) {
                mock.taker("ETH", false, "1999", "1000");
            }
            mock.position("ETH") == held + d("0.05")
        })
        .await;
        first
            .state_where("the task done", |s| {
                let tasks = s["chases"].as_array().unwrap();
                tasks
                    .iter()
                    .any(|t| t["id"] == id && t["outcome"] == "done")
            })
            .await;
    }
    stops_become(mock, "the stops of the tasks", &["0.05", "0.05"], 5).await;
    book_is_back(mock, &first).await;
    let grid = LadderParams {
        coin: "ETH".into(),
        is_buy: true,
        total_usd: 100.0,
        orders: 2,
        start_bps: 10.0,
        end_bps: 20.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: stop_at(7.0),
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    ask(&first, ApiRequest::LadderStart(grid)).await;
    until("the grid filled", || {
        deep_eth_book(mock);
        if mock.orders().iter().any(|o| o.trigger_px.is_none()) {
            mock.taker("ETH", false, "1991", "1000");
        }
        mock.position("ETH") > d("0.19")
    })
    .await;
    let parts = mock.position("ETH") - d("0.05");
    until("the stop of the grid", || {
        sizes(mock).len() == 3 && sizes(mock).iter().sum::<Decimal>() == parts
    })
    .await;
    mock.stop_from_elsewhere("ETH", false, "1700", "0.15");
    let before = stops(mock);
    first.handle.shutdown().await;
    let desk = account.desk();
    ready(mock, &desk, &["ETH"]).await;
    taken_over(&desk, 3).await;
    deep_eth_book(mock);
    mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert_eq!(stops(mock), before, "of {}", mock.position("ETH"));
}
