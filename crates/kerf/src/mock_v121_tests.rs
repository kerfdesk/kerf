// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.1 tests: the desk in LIVE mode against the mock exchange.
//!
//! * FLATTEN ALL and a HIP-3 dex it cannot read. The account holds a position on a second dex
//!   whose requests fail: the run does not end "flat" on what it knows, it waits for that dex,
//!   closes what the answer shows and says flat only then; a dex that stays silent ends the run
//!   as UNVERIFIED, by name, and the position found there later is said at once.
//! * FLATTEN ALL and the open orders of a dex the session has not read yet: its REST check reads
//!   every dex and takes down an order that was resting there from before the desk started.
//! * Refresh Markets: a listing that appeared after the start is there after one request, long
//!   before the ten-minute clocks.

use super::mock_chaos_tests::{
    critical_alerts, d, desk_on, flatten_state, ready, shown_position, stop, until,
};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_DEX, HIP3_STANDARD_COIN, MORE_DEXES};

fn run_over(state: &Value) -> bool {
    flatten_state(state)["running"].is_null() && !flatten_state(state)["last"].is_null()
}

/// The account's requests about the HIP-3 dex stop being answered, and then a long of 0.5 opens
/// there from another client: the exchange holds it, the desk cannot read it.
async fn long_on_a_dex_that_does_not_answer(mock: &MockExchange, desk: &LiveDesk) {
    mock.fail_dex(HIP3_DEX, true);
    mock.order_from_elsewhere(HIP3_STANDARD_COIN, true, "100.02", "0.5");
    assert_eq!(mock.position(HIP3_STANDARD_COIN), d("0.5"));
    // long enough for the fill's own snapshot to have failed
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(
        shown_position(&desk.state(), HIP3_STANDARD_COIN),
        Decimal::ZERO,
        "the desk cannot know of the position"
    );
}

/// The fault this release closes: FLATTEN ALL found nothing on the dexes it could read and ended
/// "flat" five seconds after the press, with a position open on the dex it could not read. Now
/// the run is still open seven seconds in, and when the dex answers it closes the position -
/// reduce-only, inside the cap - and ends flat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_waits_for_a_dex_it_could_not_read_and_closes_what_is_there() {
    let (mock, desk) = desk_on(&["ETH", HIP3_STANDARD_COIN]).await;
    long_on_a_dex_that_does_not_answer(&mock, &desk).await;

    let pressed = std::time::Instant::now();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(7_000)).await;
    let waiting = desk.state();
    assert!(
        !flatten_state(&waiting)["running"].is_null() && flatten_state(&waiting)["last"].is_null(),
        "the run ended with a dex unread: {}",
        flatten_state(&waiting)
    );
    assert_eq!(mock.position(HIP3_STANDARD_COIN), d("0.5"));

    mock.fail_dex(HIP3_DEX, false);
    until("the long closed on the exchange", || {
        mock.position(HIP3_STANDARD_COIN).is_zero()
    })
    .await;
    let over = desk.state_where("the run over", run_over).await;
    let last = &flatten_state(&over)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1, "{last}");
    assert_eq!(last["unread_dexs"], json!([]));
    assert!(
        pressed.elapsed() < Duration::from_secs(20),
        "closed as soon as the dex answered, not at the end of the wait"
    );
    let alerts = critical_alerts(&over);
    assert!(
        !alerts
            .iter()
            .any(|a| a.contains("UNVERIFIED") || a.contains("POSITION FOUND")),
        "{alerts:?}"
    );
    // the close was a reduce-only IOC of the whole position, and nothing else was sent there
    let asset = mock.asset(HIP3_STANDARD_COIN);
    let closes: Vec<Value> = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| o["a"].as_u64() == Some(asset))
        .collect();
    assert!(
        matches!(closes.as_slice(), [o] if o["b"] == false && o["r"] == true && o["s"] == "0.5"),
        "{closes:?}"
    );
    stop(desk).await;
}

/// The dex stays silent: twenty seconds after the press the run ends UNVERIFIED and names it -
/// never "flat". When the dex answers again, the desk finds the position, says so as a critical
/// alert, and a second FLATTEN ALL closes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dex_that_stays_silent_ends_flatten_all_as_unverified() {
    let (mock, desk) = desk_on(&["ETH", HIP3_STANDARD_COIN]).await;
    long_on_a_dex_that_does_not_answer(&mock, &desk).await;

    let pressed = std::time::Instant::now();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    let over = desk
        .state_within("the run over", Duration::from_secs(40), run_over)
        .await;
    assert!(
        pressed.elapsed() >= Duration::from_millis(v121::FLATTEN_READ_WAIT_MS - 500),
        "gave up after {:?}",
        pressed.elapsed()
    );
    let flatten = flatten_state(&over);
    assert_eq!(flatten["last"]["state"], "unverified", "{flatten}");
    assert_eq!(flatten["last"]["unread_dexs"], json!([HIP3_DEX]));
    assert_eq!(flatten["unread_dexs"], json!([HIP3_DEX]));
    assert_eq!(flatten["last"]["rounds_sent"], 0);
    let said = critical_alerts(&over);
    assert!(
        said.iter().any(|a| a.starts_with("FLATTEN ALL UNVERIFIED")
            && a.contains("the xyz dex")
            && a.contains("UNKNOWN, not closed")),
        "{said:?}"
    );
    assert_eq!(mock.position(HIP3_STANDARD_COIN), d("0.5"));

    // the dex answers again: the position is found and said, and the list of unread dexes empties
    mock.fail_dex(HIP3_DEX, false);
    let found = desk
        .state_within("the position found", Duration::from_secs(45), |s| {
            critical_alerts(s)
                .iter()
                .any(|a| a.starts_with("POSITION FOUND after FLATTEN ALL"))
        })
        .await;
    assert_eq!(flatten_state(&found)["unread_dexs"], json!([]));
    assert_eq!(shown_position(&found, HIP3_STANDARD_COIN), d("0.5"));
    assert!(
        critical_alerts(&found)
            .iter()
            .any(|a| a.contains(&format!("{HIP3_STANDARD_COIN} 0.5"))
                && a.contains("press FLATTEN ALL again")),
        "{:?}",
        critical_alerts(&found)
    );

    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    until("the long closed by the second press", || {
        mock.position(HIP3_STANDARD_COIN).is_zero()
    })
    .await;
    let done = desk
        .state_where("the second run over", |s| {
            run_over(s) && flatten_state(s)["last"]["state"] == "flat"
        })
        .await;
    assert_eq!(flatten_state(&done)["last"]["rounds_sent"], 1);
    stop(desk).await;
}

/// The dexes the reads of `kind` asked for, from the `from`-th read on.
fn dexes_asked(mock: &MockExchange, kind: &str, from: usize) -> HashSet<String> {
    mock.info_requests()[from..]
        .iter()
        .filter(|read| read.kind() == kind)
        .map(|read| read.request["dex"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// A start in a heavy minute reads the open orders of the dexes the desk works on only; those of
/// the other dexes follow up to a minute later. FLATTEN ALL pressed in that minute does not take
/// the unread dexes for empty: its REST check reads the open orders of every dex at once,
/// whatever the meter says, finds the order that was resting on the HIP-3 dex since before the
/// start, cancels it, and only then calls the book clean.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_reads_the_open_orders_of_a_dex_the_session_has_not_read() {
    use hl_core::client::ip_weight;
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    // resting on the HIP-3 dex from another client, before this desk existed
    mock.resting_from_elsewhere(HIP3_STANDARD_COIN, true, "99.5", "0.3");
    assert_eq!(mock.open_orders(), 1);
    let heavy_at = hl_core::now_ms() - 30_000;
    ip_weight::note(&mock.api_url, 650, heavy_at);

    let desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    until("the open orders of the dex the desk works on", || {
        dexes_asked(&mock, "frontendOpenOrders", 0).contains("")
    })
    .await;
    let early = dexes_asked(&mock, "frontendOpenOrders", 0);
    assert!(
        !early.contains(HIP3_DEX),
        "the order's dex has not been read this session: {early:?}"
    );
    assert_eq!(mock.open_orders(), 1, "and the desk has not touched it");

    let reads_before = mock.info_requests().len();
    let since = hl_core::now_ms();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    until("the order canceled on the exchange", || {
        mock.open_orders() == 0
    })
    .await;
    let verified = desk
        .state_where("the REST check of the press", |s| {
            s["panic"]["verify"]["started_ms"]
                .as_u64()
                .is_some_and(|at| at >= since)
                && s["panic"]["verify"]["state"] == "clean"
        })
        .await["panic"]["verify"]
        .clone();
    assert_eq!(verified["canceled"], 1, "{verified}");
    assert!(
        hl_core::now_ms() < heavy_at + 60_000,
        "inside the heavy minute: the check did not wait for the meter"
    );
    let asked = dexes_asked(&mock, "frontendOpenOrders", reads_before);
    assert_eq!(asked.len(), 11, "every dex was asked: {asked:?}");
    assert!(asked.contains(HIP3_DEX) && asked.contains(MORE_DEXES[8]));
    let positions = dexes_asked(&mock, "clearinghouseState", reads_before);
    assert_eq!(positions.len(), 11, "and its positions: {positions:?}");
    let over = desk.state_where("the run over", run_over).await;
    assert_eq!(flatten_state(&over)["last"]["state"], "flat");
    stop(desk).await;
}

/// How many `/info` requests of `kind` the mock has answered.
fn reads_of(mock: &MockExchange, kind: &str) -> usize {
    mock.info_requests()
        .iter()
        .filter(|read| read.kind() == kind)
        .count()
}

fn listed(markets: &Value, coin: &str) -> bool {
    markets
        .as_array()
        .is_some_and(|rows| rows.iter().any(|m| m["coin"] == coin))
}

/// Two dexes are listed after the desk started. Nothing reads them for ten minutes - until
/// Refresh Markets: one request, the discovery runs again past both ten-minute clocks, the new
/// markets are in the universe (the account is read on their dexes, an order can name them), the
/// answer names them, and a second request finds nothing new.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refresh_markets_finds_a_listing_made_after_the_start() {
    let all_markets = || ApiRequest::ExtMarkets {
        coin: None,
        class: hl_engines::radar::RadarClass::All,
        kind: MarketsKind::All,
    };
    // Not [`desk_on`]: its readiness probe is a carry preview, and since 1.2.3 a carry preview
    // reads the account's leverage on the perp (`activeAssetData`, 20 of weight a read). This
    // test sends two discoveries (100 and 140) inside the start's own minute, and both have to
    // fit under the soft ceiling of the request meter (800): with the preview's reads the second
    // stood at 797 to 801, one account poll deciding it. Without them it stands 40 lower.
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let desk = LiveDesk::start(&mock, user, agent);
    {
        let (handle, exchange) = (&desk.handle, &mock);
        wait_for("the markets and the account's role", || async move {
            let markets = handle.request(all_markets()).await.ok()?;
            let known = markets["markets"].as_array().map_or(0, Vec::len);
            (known > 0 && exchange.coverage().info.contains_key("userRole")).then_some(())
        })
        .await;
    }
    desk.state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
        .await;
    let before = desk.handle.request(all_markets()).await.unwrap();
    let known = before["markets"].as_array().map_or(0, Vec::len);
    assert!(
        known > 0
            && !before
                .to_string()
                .contains(&format!("\"{}:", MORE_DEXES[0]))
    );
    let (dex_lists, metas) = (
        reads_of(&mock, "perpDexs"),
        reads_of(&mock, "metaAndAssetCtxs"),
    );

    mock.list_more_dexes(2);
    let answer = desk
        .handle
        .request(ApiRequest::RefreshMarkets)
        .await
        .unwrap();
    let added: Vec<String> = answer["added_coins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|coin| coin.as_str().unwrap().to_string())
        .collect();
    assert_eq!(added.len(), 2, "{answer}");
    assert!(
        added
            .iter()
            .all(|coin| coin.starts_with(MORE_DEXES[0]) || coin.starts_with(MORE_DEXES[1])),
        "{answer}"
    );
    assert_eq!(answer["removed"], json!([]));
    assert_eq!(
        answer["markets"].as_u64(),
        Some(known as u64 + 2),
        "{answer}"
    );
    assert_eq!(reads_of(&mock, "perpDexs"), dex_lists + 1, "one discovery");
    assert_eq!(
        reads_of(&mock, "metaAndAssetCtxs"),
        metas + 4,
        "the metadata of every dex, the two new ones included"
    );
    let after = desk.handle.request(all_markets()).await.unwrap();
    for coin in &added {
        assert!(listed(&after["markets"], coin), "{coin} is not listed");
    }
    // the account is read on the new dexes from now on
    let reads = mock.info_requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    until("the account read on the new dexes", || {
        let asked = dexes_asked(&mock, "clearinghouseState", reads);
        asked.contains(MORE_DEXES[0]) && asked.contains(MORE_DEXES[1])
    })
    .await;
    desk.state_where("the run over", run_over).await;

    // nothing new the second time; the request is not held back by the read a moment ago
    let again = desk
        .handle
        .request(ApiRequest::RefreshMarkets)
        .await
        .unwrap();
    assert_eq!(again["added_coins"], json!([]), "{again}");
    assert_eq!(again["markets"], answer["markets"]);
    assert_eq!(reads_of(&mock, "perpDexs"), dex_lists + 2);
    stop(desk).await;
}

/// `Already approved? Check status`: the approvals are read from the exchange at the moment of
/// the request and answered - a revoked builder fee shows at once, not at the next periodic read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_status_check_reads_the_approvals_now() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    let roles = reads_of(&mock, "userRole");
    let answer = desk
        .handle
        .request(ApiRequest::OnboardingCheck)
        .await
        .unwrap();
    assert_eq!(answer["account"], mock.user(), "{answer}");
    assert!(answer["agent"]
        .as_str()
        .is_some_and(|a| a.starts_with("0x")));
    assert_eq!(answer["agent_approved"], true, "{answer}");
    assert!(
        reads_of(&mock, "userRole") > roles,
        "the exchange was asked for this answer"
    );
    // whatever the fee's state, the answer is the hello's: both come from the one read
    let hello_fee = desk
        .handle
        .request(ApiRequest::OnboardingCheck)
        .await
        .unwrap()["fee_approved"]
        .clone();
    assert_eq!(answer["fee_approved"], hello_fee);
    stop(desk).await;
}
