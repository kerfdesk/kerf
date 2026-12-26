// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A wallet is connected (the owner's first LIVE of 1.3.0, 25.12): the desk came up without an account, the account was
//! saved and the key made, and each time a new core read every market again. The minute's weight was spent, the list came
//! after 34 s instead of one, and the approval was seen a minute after it was given. Here on eleven dexes in a full minute.

use super::*;
use crate::mock_exchange::MockExchange;
use hl_core::client::ip_weight;

/// A PAPER desk whose clients talk to the mock, started as `spawn` starts one.
fn desk(
    mock: &MockExchange,
    user: Option<Address>,
    agent: Option<Wallet>,
) -> (CoreHandle, impl Fn() -> Value) {
    let dir = std::env::temp_dir().join(format!("kerf-mock-connect-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let (ui, mut ui_rx) = broadcast::channel(4_096);
    let socket = |wrap: fn(WsMessage) -> CoreMsg| {
        let tx = tx.clone();
        WsClient::spawn_test_endpoint(mock.ws_url.clone(), move |message| {
            let _ = tx.send(wrap(message));
        })
        .expect("a socket to the mock")
    };
    let links = Links {
        tx: tx.clone(),
        ui,
        client: Arc::new(HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap()),
        ws: socket(CoreMsg::Ws),
        ws_coarse: socket(CoreMsg::WsCoarse),
        ws_radar: socket(CoreMsg::WsRadar),
        ext: ExtLink::detached(),
    };
    let paper = ExecMode::Paper;
    let core = new_core(
        cfg,
        Network::Testnet,
        paper,
        paper,
        Vec::new(),
        user,
        agent,
        Vec::new(),
        links,
    );
    let (copy, epoch) = (core.copy_tx.clone(), core.panic.epoch.clone());
    let handle = CoreHandle {
        tx,
        network: Network::Testnet,
        exec_mode: paper,
        requested_mode: paper,
        live_blockers: Vec::new(),
        copy,
        epoch,
        task: Some(tokio::spawn(core.run(rx))),
    };
    // the last message of each kind the page got
    let last = Arc::new(std::sync::Mutex::new(json!({})));
    let keep = last.clone();
    tokio::spawn(async move {
        loop {
            match ui_rx.recv().await {
                Ok(text) => {
                    if let Ok(message) = serde_json::from_str::<Value>(&text) {
                        if let Some(kind) = message["t"].as_str().map(str::to_string) {
                            keep.lock().unwrap()[kind] = message;
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(_) => return,
            }
        }
    });
    (handle, move || last.lock().unwrap().clone())
}

/// Milliseconds until `check` holds; `None` after `most`.
async fn within(most: u64, check: impl Fn() -> bool) -> Option<u64> {
    let began = Instant::now();
    while began.elapsed() < Duration::from_millis(most) {
        if check() {
            return Some(began.elapsed().as_millis() as u64);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    None
}

fn listed(page: &Value) -> bool {
    page["hello"]["markets"].as_u64().unwrap_or(0) > 0
        || page["markets"].to_string().contains("ETH")
}

/// The minute has `upto` of weight in it from now on.
fn spend(mock: &MockExchange, upto: u32) {
    let now = now_ms();
    let used = ip_weight::used(&mock.api_url, now);
    ip_weight::note(&mock.api_url, upto.saturating_sub(used), now);
}

/// The reads have filled their share of the minute: a check a person waits for is answered all the same, and the last
/// tenth of the minute stays for orders.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_check_a_person_waits_for_is_answered_in_a_minute_the_reads_have_filled() {
    let (user, agent) = (Wallet::random().address(), Wallet::random().address());
    let mock = MockExchange::start(&user.to_hex(), &agent.to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    spend(&mock, ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100);
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let look_as = |asks| {
        accounts_desk::read_onboarding(
            &client,
            user,
            Some(agent),
            None,
            Duration::from_millis(1_500),
            asks,
        )
    };
    // the timer's look has no part in it
    let read = look_as(accounts_desk::Asks::Desk).await;
    assert_eq!((read.agent_approved, read.role), (None, None));
    let share = ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100;
    assert_eq!(ip_weight::used(&mock.api_url, now_ms()), share);
    let look = || look_as(accounts_desk::Asks::Person);
    let read = look().await;
    assert_eq!(read.agent_approved, Some(true));
    assert_eq!(read.role, Some(AccountRole::Master));
    // looked at again and again: never past its share, and the account's own role is not asked for a second time
    for _ in 0..2 {
        look().await;
    }
    let used = ip_weight::used(&mock.api_url, now_ms());
    assert!(
        used <= ip_weight::cap() * ip_weight::AWAITED_SHARE_PCT / 100,
        "{used}"
    );
    let roles = |of: Address| {
        mock.info_requests()
            .iter()
            .filter(|r| r.kind() == "userRole" && r.request["user"] == of.to_hex())
            .count()
    };
    assert_eq!(roles(user), 1);
}

/// The approval could not be read for want of room: it is asked for again in ten seconds, not in a minute.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_that_could_not_be_read_is_asked_for_again_soon() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    let (mut first, page) = desk(&mock, Some(user), None);
    within(10_000, || {
        page()["hello"]["account_role"]["kind"] == "master"
    })
    .await
    .expect("the role is read");
    // no room at all for the next eight seconds
    ip_weight::note(&mock.api_url, ip_weight::cap(), now_ms() - 52_000);
    let (mut second, page) = desk(&mock, Some(user), Some(agent));
    first.shutdown().await;
    let seen = within(20_000, || page()["hello"]["agent_approved"] == true).await;
    println!("MEASURE the approval after {seen:?} ms");
    let seen = seen.expect("the approval is seen");
    assert!(seen >= 5_000, "there was no room before: {seen} ms");
    second.shutdown().await;
}

/// How soon the approvals are looked at again: at once while a person waits for one just signed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_approval_just_signed_is_looked_for_every_five_seconds() {
    let (mut core, _rx, _ui) = offline_core(4);
    let now = 1_000_000;
    core.user = Some(Address([7; 20]));
    core.agent = Some(Arc::new(Wallet::random()));
    core.account_role = AccountRole::Master;
    core.agent_approved = Some(false);
    assert_eq!(core.onboarding_every(now), ONBOARDING_EVERY_MS);
    core.approval_sent_ms = now;
    assert_eq!(core.onboarding_every(now + 29_000), 5_000);
    assert_eq!(core.onboarding_every(now + 31_000), ONBOARDING_EVERY_MS);
    core.agent_approved = None;
    assert_eq!(core.onboarding_every(now + 31_000), 10_000);
    // LIVE: a look costs 100, and the reads of the account need the room
    core.exec_mode = ExecMode::Live;
    assert_eq!(core.onboarding_every(now + 29_000), 5_000);
    assert_eq!(core.onboarding_every(now + 31_000), 15_000);
    core.account_role = AccountRole::Unknown;
    assert_eq!(core.onboarding_every(now + 31_000), 5_000);
}

/// The second auditor's stop (25.12): FLATTEN ALL looks at the orders of eleven dexes, 220, and does not wait. The reads
/// have filled their share, and everything that checks an account is asked of a LIVE desk at once: the room stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_checks_of_a_live_desk_leave_flatten_all_its_room() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    ip_weight::pace_host(&mock.api_url);
    let mut desk = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
    desk.state_where("the account is read", |s| {
        s["rest_polls"]["onboarding_settled"] == true && s["session"]["account_value"].is_number()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let share = ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100;
    spend(&mock, share);
    let before = ip_weight::used(&mock.api_url, now_ms());
    // an approval just signed (its look and those of the timer after it), "Check status", an address looked at
    desk.handle
        .request(ApiRequest::RefreshOnboarding)
        .await
        .unwrap();
    let (check, preview) = tokio::join!(
        desk.handle.request(ApiRequest::OnboardingCheck),
        desk.handle.request(ApiRequest::AccountPreview {
            address: Wallet::random().address()
        }),
    );
    println!("MEASURE check {check:?}, preview {preview:?}");
    let used = ip_weight::used(&mock.api_url, now_ms());
    println!("MEASURE a LIVE desk: {before} before the checks, {used} after");
    assert!(used + 11 * 20 <= ip_weight::cap(), "{used}");
    // and the exit's own look goes at once
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    for _ in 0..11 {
        let look = json!({ "type": "frontendOpenOrders", "user": user.to_hex() });
        // (at the door it would wait for most of a minute: what fills this one was spent a moment ago)
        let look = client.info_urgent::<Value>(look);
        let answer = tokio::time::timeout(Duration::from_secs(10), look).await;
        answer.expect("it does not wait").expect("answered");
    }
    let used = ip_weight::used(&mock.api_url, now_ms());
    assert!(used <= ip_weight::cap(), "{used}");
    desk.handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wallet_connected_in_a_full_minute_does_not_wait_for_the_markets_again() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    ip_weight::pace_host(&mock.api_url);

    let (mut first, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the first list");
    let lists = || {
        mock.info_requests()
            .iter()
            .filter(|r| {
                matches!(
                    r.kind(),
                    "metaAndAssetCtxs" | "spotMetaAndAssetCtxs" | "perpDexs"
                )
            })
            .count()
    };
    within(20_000, || lists() >= 13)
        .await
        .expect("all of the lists");
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    println!(
        "MEASURE a start without an account: {:?}",
        ip_weight::by_kind(&mock.api_url, now_ms())
    );
    let read = lists();
    // what the page read meanwhile (its candles, the look at the wallet's account): the minute is not full yet, and the
    // lists of markets, read twice more, filled it
    spend(&mock, 620);

    // the account is saved: a new core, as `swap_core` does it
    let (mut second, page) = desk(&mock, Some(user), None);
    let took = within(5_000, || listed(&page())).await;
    first.shutdown().await;
    let took = took.expect("the markets stand on the page of a connected account at once");
    // the key is made: another one. The reads have filled their share by now, the wallet has signed, and the approval is
    // seen all the same
    spend(&mock, ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100);
    let agent = Wallet::from_hex(&key).unwrap();
    let (mut third, page) = desk(&mock, Some(user), Some(agent));
    second.shutdown().await;
    third.request(ApiRequest::RefreshOnboarding).await.unwrap();
    let seen = within(5_000, || page()["hello"]["agent_approved"] == true).await;
    println!("MEASURE markets after {took} ms, the approval after {seen:?} ms");
    seen.expect("the approval is seen");
    assert!(listed(&page()));
    assert_eq!(lists(), read, "no list of markets is read again");
    let used = ip_weight::used(&mock.api_url, now_ms());
    assert!(
        used <= ip_weight::cap() * ip_weight::AWAITED_SHARE_PCT / 100 + 20,
        "{used}"
    );
    third.shutdown().await;
}

/// Two checks of the same address behind one another in a minute with no room at all: both end within the deadline.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_check_behind_another_one_ends_within_its_deadline() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    ip_weight::note(&mock.api_url, ip_weight::cap(), now_ms());
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let deadline = Duration::from_millis(1_000);
    let check = || {
        let asks = accounts_desk::Asks::Person;
        accounts_desk::read_onboarding(&client, user, None, None, deadline, asks)
    };
    let began = Instant::now();
    let waits = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        client.reads_waiting()
    };
    let (one, two, waiting) = tokio::join!(check(), check(), waits);
    let took = began.elapsed().as_millis();
    assert_eq!((one.role, two.role), (None, None));
    assert!(took < 1_700, "{took} ms");
    let (reads, next_ms) = waiting.expect("they are told to wait");
    assert!(
        reads >= 2 && (50_000..=60_000).contains(&next_ms),
        "{reads} {next_ms}"
    );
    assert_eq!(client.reads_waiting(), None, "given up: nothing waits");
}

/// The second auditor's other hole: the account was switched, the LIVE desk trades on in the background and a PAPER one is
/// on the screen. The meter is one for both: the checks asked of the PAPER desk leave the LIVE one its exit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_paper_desk_on_the_screen_leaves_the_room_of_a_live_one_in_the_background() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    ip_weight::pace_host(&mock.api_url);
    let mut live = mock_exchange_tests::LiveDesk::start(&mock, user, agent);
    live.state_where("the account is read", |s| {
        s["rest_polls"]["onboarding_settled"] == true && s["session"]["account_value"].is_number()
    })
    .await;
    let (mut paper, page) = desk(&mock, Some(Wallet::random().address()), None);
    // (its role is read after the open orders the LIVE start left for later: once they have left the minute, at one of
    // the looks that come every few seconds)
    within(130_000, || {
        page()["hello"]["account_role"]["kind"] == "master"
    })
    .await
    .expect("the second account is read");
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let share = ip_weight::cap() * ip_weight::POSITIONS_SHARE_PCT / 100;
    spend(&mock, share);
    let look = || {
        paper.request(ApiRequest::AccountPreview {
            address: Wallet::random().address(),
        })
    };
    let (check, preview) = tokio::join!(paper.request(ApiRequest::OnboardingCheck), look());
    assert!(check.is_ok() && preview.is_err(), "{check:?} {preview:?}");
    // and Hyperliquid's silence is not told of a read that was never sent
    assert_eq!(preview.unwrap_err(), accounts_desk::CHECK_QUEUED);
    let used = ip_weight::used(&mock.api_url, now_ms());
    println!("MEASURE a LIVE desk in the background: {used} after the checks");
    assert!(used <= share, "{used}");
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    for _ in 0..11 {
        let orders = json!({ "type": "frontendOpenOrders", "user": user.to_hex() });
        client.info_urgent::<Value>(orders).await.expect("answered");
    }
    let used = ip_weight::used(&mock.api_url, now_ms());
    assert!(used <= ip_weight::cap(), "{used}");
    live.handle.shutdown().await;
    paper.shutdown().await;
}

/// A desk goes LIVE while a read of the larger share waits: the read keeps to the smaller one from then on, and has the
/// larger one back when the LIVE desk is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_that_waits_leaves_the_room_when_a_desk_goes_live() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let cap = ip_weight::cap();
    let (share, awaited) = (
        cap * ip_weight::READ_SHARE_PCT / 100,
        cap * ip_weight::AWAITED_SHARE_PCT / 100,
    );
    // the larger share is full, and in a second and a half only the smaller one is
    ip_weight::note(&mock.api_url, awaited - share, now_ms() - 58_500);
    ip_weight::note(&mock.api_url, share, now_ms());
    let read = || {
        client.info_awaited::<Value>(json!({ "type": "userAbstraction", "user": user.to_hex() }))
    };
    let live = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        ip_weight::ExitRoom::keep(&client.host_key())
    };
    let (waited, room) = tokio::join!(tokio::time::timeout(Duration::from_secs(3), read()), live);
    assert!(waited.is_err(), "the read went into the room of an exit");
    assert_eq!(ip_weight::used(&mock.api_url, now_ms()), share);
    drop(room);
    tokio::time::timeout(Duration::from_secs(3), read())
        .await
        .expect("no LIVE desk is left")
        .unwrap();
}

/// The checks of an account have filled the minute to nine tenths: an order, a stop, a cancel and a FLATTEN ALL wait for
/// nothing, and the last tenth has room for all four.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_a_stop_a_cancel_and_an_exit_go_at_once_in_a_minute_filled_to_nine_tenths() {
    use mock_chaos_tests::{desk_on, long_position, maker, stop_at};
    let (mock, mut desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    // the reads that are on their way are answered before the door is there
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    ip_weight::pace_host(&mock.api_url);
    spend(&mock, ip_weight::cap() * ip_weight::AWAITED_SHARE_PCT / 100);
    let orders = |trigger: bool| -> Vec<u64> {
        mock.orders()
            .iter()
            .filter(|o| o.trigger_px.is_some() == trigger)
            .map(|o| o.oid)
            .collect()
    };
    let limit: LimitOrderParams = serde_json::from_value(
        json!({ "coin": "ETH", "is_buy": true, "px": 1950.0, "size": 0.01, "post_only": true }),
    )
    .unwrap();
    let ask = |what: ApiRequest| desk.handle.request(what);
    let mut took = Vec::new();

    let began = Instant::now();
    ask(ApiRequest::LimitOrder(limit)).await.expect("the order");
    within(1_000, || orders(false).len() == 1)
        .await
        .expect("the order rests");
    took.push(began.elapsed());

    let began = Instant::now();
    ask(ApiRequest::PositionStop {
        coin: "ETH".into(),
        cfg: stop_at(3.0).unwrap(),
    })
    .await
    .expect("the stop");
    within(1_000, || orders(true).len() == 1)
        .await
        .expect("the stop stands");
    took.push(began.elapsed());

    let began = Instant::now();
    let oid = orders(false)[0];
    ask(ApiRequest::CancelOrder {
        coin: "ETH".into(),
        oid,
    })
    .await
    .expect("the cancel");
    within(1_000, || orders(false).is_empty())
        .await
        .expect("the order is off the book");
    took.push(began.elapsed());

    let began = Instant::now();
    ask(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .await
    .expect("the exit");
    within(3_000, || mock.perp_positions().is_empty())
        .await
        .expect("the position is closed");
    took.push(began.elapsed());
    let used = ip_weight::used(&mock.api_url, now_ms());
    println!("MEASURE order, stop, cancel, exit: {took:?}; {used} of the minute");
    assert!(used <= ip_weight::cap(), "{used}");
    desk.handle.shutdown().await;
}

/// (Live, 25.12) A minute without a link: the reads that could not leave this machine filled the minute's weight, and
/// with the link back the look at the account waited 46 s for room, the stop still at the size before the outage. What
/// never left costs nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reads_without_a_link_leave_the_minute_free_for_the_look_at_the_account() {
    // an address nobody listens at: a connection to it is refused
    let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", gone.local_addr().unwrap());
    drop(gone);
    ip_weight::pace_host(&base);
    let client = HlClient::with_test_endpoint(Network::Testnet, &base).unwrap();
    // (of another address each: the same question asked twice is one request)
    let ask = || json!({ "type": "userRole", "user": Wallet::random().address().to_hex() });
    let weight = ip_weight::weight_of("/info", &ask());
    let share = ip_weight::cap() * ip_weight::read_share(&base) / 100;
    let at_once = (share / weight) as usize;
    // three times the reads' part of a minute, and none of them waits at the door
    let began = Instant::now();
    for _ in 0..3 {
        let reads = (0..at_once).map(|_| client.info::<Value>(ask()));
        for answer in futures_util::future::join_all(reads).await {
            assert!(answer.is_err(), "nobody listens there");
        }
        assert_eq!(ip_weight::used(&base, now_ms()), 0);
    }
    assert!(began.elapsed() < Duration::from_secs(30), "{began:?}");
}

/// The chart a tab shows, as the page has it: `None` until the desk said anything of it.
fn chart(page: &Value, coin: &str, interval: &str) -> Option<(String, Vec<(u64, u64)>)> {
    let init = &page["candles_init"];
    if init["coin"] != coin || init["interval"] != interval {
        return None;
    }
    let of = |c: &Value| (c["t"].as_u64().unwrap(), c["n"].as_u64().unwrap());
    let candles = init["candles"].as_array().unwrap().iter().map(of);
    let history = init["history"].as_str().unwrap().to_string();
    Some((history, candles.collect()))
}

/// Whether the chart is the one of a calm start: all of its candles, none missing between them, every closed one whole.
fn whole(page: &Value, coin: &str, interval: Interval) -> bool {
    let Some((history, candles)) = chart(page, coin, interval.as_str()) else {
        return false;
    };
    let now = now_ms();
    history == "ready"
        && candles.len() >= 359
        && candles.last().is_some_and(|c| c.0 + interval.ms() > now)
        && candles.windows(2).all(|w| w[1].0 - w[0].0 == interval.ms())
        && candles[..candles.len() - 1]
            .iter()
            .all(|c| c.1 == interval.ms() / 1_000)
}

async fn show(desk: &CoreHandle, coin: &str, interval: Interval) {
    let watch = Some((coin.to_string(), interval));
    desk.request(ApiRequest::CandleWatch { session: 1, watch })
        .await
        .unwrap();
}

/// The owner's first minute with RC16 (26.12): the wallet was connected and LIVE turned on, four cores started one after
/// another, each asked for the candles anew, and there was no room for them: one candle on the chart for a minute.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_candles_stay_on_the_chart_through_three_restarts_in_a_full_minute() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    mock.trade_every_second("ETH");
    ip_weight::pace_host(&mock.api_url);
    let (mut before, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the markets");
    for interval in [Interval::M5, Interval::M1] {
        show(&before, "ETH", interval).await;
        within(5_000, || whole(&page(), "ETH", interval))
            .await
            .expect("a calm start");
    }
    for start in 1..=3 {
        spend(&mock, ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100);
        let (next, page) = desk(&mock, Some(user), None);
        // the page asks for its chart as soon as the new core speaks, the old one may still be stopping
        show(&next, "ETH", Interval::M1).await;
        let took = within(3_000, || whole(&page(), "ETH", Interval::M1)).await;
        println!("MEASURE start {start}: the history after {took:?} ms");
        before.shutdown().await;
        before = next;
        let (history, candles) = chart(&page(), "ETH", "1m").unwrap_or_default();
        assert!(
            took.is_some(),
            "start {start}: {history}, {} candles",
            candles.len()
        );
        // and the other interval, and back
        for interval in [Interval::M5, Interval::M1] {
            show(&before, "ETH", interval).await;
            let took = within(3_000, || whole(&page(), "ETH", interval)).await;
            assert!(took.is_some(), "start {start}, {interval}");
        }
    }
    before.shutdown().await;
}

/// The minutes nobody followed the market, between two cores, are read: no hole, and the candle the first of them left
/// half built is finished.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_minutes_between_two_cores_are_read_and_leave_no_hole() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    mock.trade_every_second("ETH");
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    for interval in [Interval::M1, Interval::M5] {
        // as the core before left it, two candles ago
        let request = candles::snapshot_request("ETH", interval, now_ms(), CANDLE_HISTORY);
        let mut held = candles::parse_snapshot(&client.info::<Value>(request).await.unwrap());
        held.truncate(held.len() - 2);
        let last = held.last_mut().unwrap();
        (last.n, last.c) = (7, last.o);
        let key = ("ETH".to_string(), interval);
        handover::keep_candles(&client.host(), &key, held, now_ms());
    }
    let (mut desk, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the markets");
    for interval in [Interval::M1, Interval::M5] {
        show(&desk, "ETH", interval).await;
        let shown = within(1_000, || {
            chart(&page(), "ETH", interval.as_str())
                .is_some_and(|c| c.0 == "ready" && c.1.len() > 350)
        });
        shown.await.expect("what is held is shown at once");
        let took = within(5_000, || whole(&page(), "ETH", interval)).await;
        println!("MEASURE {interval}: whole after {took:?} ms");
        took.expect("the missing candles are read");
        let asked = mock.info_requests();
        let asked: Vec<_> = asked
            .iter()
            .filter(|r| {
                r.kind() == "candleSnapshot" && r.request["req"]["interval"] == interval.as_str()
            })
            .map(|r| r.request["req"]["startTime"].as_u64().unwrap())
            .collect();
        assert_eq!(
            asked.len(),
            2,
            "one read for the test's own candles, one for the end"
        );
        assert!(now_ms() - asked[1] < 5 * interval.ms(), "the end only");
    }
    desk.shutdown().await;
}

/// The connection to the exchange was lost for longer than a candle: what the stream did not bring is read when it is back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_candles_missed_while_the_connection_was_lost_are_read_when_it_is_back() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    let minute = Interval::M1.ms();
    let last = (now_ms() / minute - 4) * minute;
    let old: Vec<_> = (0..350)
        .rev()
        .map(|i| (last - i * minute, 100.0, 102.0, 99.0, 101.0, 5.0))
        .collect();
    mock.set_candles("ETH", &old);
    let (mut desk, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the markets");
    // (the stream of the desk's own socket has begun: nothing of this chart is owed)
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    show(&desk, "ETH", Interval::M1).await;
    let candles = || chart(&page(), "ETH", "1m").map_or_else(Vec::new, |c| c.1);
    within(3_000, || candles().len() == 350)
        .await
        .expect("as it stood when the connection was lost");
    mock.trade_every_second("ETH");
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(candles().len(), 350, "nothing says a candle is missing");
    for event in [WsEvent::Disconnected("lost".into()), WsEvent::Connected] {
        let message = WsMessage {
            event,
            recv_at: std::time::Instant::now(),
        };
        let _ = desk.tx.send(CoreMsg::Ws(message));
    }
    let took = within(5_000, || {
        let held = candles();
        held.last().is_some_and(|c| c.0 + minute > now_ms())
            && held.windows(2).all(|w| w[1].0 - w[0].0 == minute)
    });
    let took = took.await;
    println!("MEASURE the gap is closed {took:?} ms after the connection is back");
    took.expect("no hole is left");
    desk.shutdown().await;
}

/// Nothing is held of the chart and the minute is full: the history waits for room without a failure on the page, the page
/// is told how long, and it goes before the reads that waited longer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_history_of_a_new_chart_waits_first_in_line_and_does_not_fail_meanwhile() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    mock.trade_every_second("ETH");
    ip_weight::pace_host(&mock.api_url);
    let (mut desk, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the markets");
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    // room for one read in ten seconds, and no more for long
    ip_weight::note(&mock.api_url, 40, now_ms() - 50_000);
    spend(&mock, ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100);
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    for _ in 0..4 {
        let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
        let (done, ask) = (
            done.clone(),
            json!({ "type": "userRateLimit", "user": user.to_hex() }),
        );
        tokio::spawn(async move {
            let _ = client.info::<Value>(ask).await;
            done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        });
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    show(&desk, "ETH", Interval::M1).await;
    within(1_000, || page()["candles_init"]["history"] == "loading")
        .await
        .expect("it is on its way");
    let wait = page()["candles_init"]["wait_ms"].clone();
    println!("MEASURE the page is told {wait}");
    assert!(
        (5_000..=10_000).contains(&wait.as_u64().unwrap_or(0)),
        "{wait}"
    );
    let began = Instant::now();
    while !whole(&page(), "ETH", Interval::M1) {
        let init = page()["candles_init"].clone();
        assert_ne!(init["history"], "failed", "{}", init["error"]);
        assert!(
            began.elapsed() < Duration::from_secs(14),
            "{}",
            init["history"]
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let others = done.load(std::sync::atomic::Ordering::Relaxed);
    println!(
        "MEASURE after {} ms, {others} other reads before it",
        began.elapsed().as_millis()
    );
    assert_eq!(others, 0);
    desk.shutdown().await;
}

/// The exchange was asked and is silent: that is said, eight seconds after it was asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_silence_of_the_exchange_is_told_eight_seconds_after_it_was_asked() {
    let user = Wallet::random().address();
    let mock = MockExchange::start(&user.to_hex(), &user.to_hex()).await;
    mock.trade_every_second("ETH");
    let (mut desk, page) = desk(&mock, None, None);
    within(20_000, || listed(&page()))
        .await
        .expect("the markets");
    mock.delay_candles(12_000);
    show(&desk, "ETH", Interval::M1).await;
    let took = within(11_000, || page()["candles_init"]["history"] == "failed").await;
    let why = page()["candles_init"]["error"].to_string();
    assert!(took.is_some_and(|ms| ms >= 7_500), "{took:?}");
    assert!(
        why.contains("Hyperliquid did not answer candleSnapshot within 8 s"),
        "{why}"
    );
    // the page asks again, and it is there
    mock.delay_candles(0);
    show(&desk, "ETH", Interval::M1).await;
    within(3_000, || whole(&page(), "ETH", Interval::M1))
        .await
        .expect("read again");
    desk.shutdown().await;
}
