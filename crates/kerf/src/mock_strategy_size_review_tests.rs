// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of `mock_strategy_size_tests.rs`: a bar that waits for its position never waits for good, and what
//! happens to the market meanwhile (a stuck order, a lost answer, a person, the stop, STOP and FLATTEN ALL) does not
//! leave the strategy with an order it should not have sent or a position it was asked to close.

use super::*;

/// No answer of the exchange to the next order, and none to the question what became of it.
fn lose_the_answer(s: &Stage, applied: bool) {
    s.mock.fail_exchange(502, 1, applied);
    s.mock.fail_info("orderStatus", None, 502, 100_000);
}

async fn said(s: &Stage) -> Vec<String> {
    let actions = s.view().await.actions;
    actions.into_iter().map(|a| a.action).collect()
}

/// Looks until `done`, at most `most` of them.
async fn looks_until(s: &Stage, most: usize, done: impl Fn(&Stage) -> bool) -> usize {
    for n in 0..most {
        if done(s) {
            return n;
        }
        s.look().await;
    }
    assert!(
        done(s),
        "not after {most} looks: {:?}",
        s.view().await.actions
    );
    most
}

fn asked(s: &Stage, kind: &str) -> usize {
    let requests = s.mock.info_requests();
    requests.iter().filter(|r| r.kind() == kind).count()
}

/// The entry is on its way for twelve seconds and the next bar is an exit: the exit waits for it, look after look, and
/// closes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_waits_for_an_entry_that_is_stuck_for_several_looks() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    s.mock.delay_arrival(12_000);
    s.bar(0, 42.0).await;
    s.look().await;
    s.mock.delay_arrival(0);
    s.bar(1, 38.0).await;
    s.look().await;
    assert_eq!(s.opened().len(), 0, "the entry is on its way");
    assert_eq!(s.view().await.evaluations, 1, "the exit bar waits");
    looks_until(&s, 12, |s| s.opened().len() == 1).await;
    s.looks(3).await;
    assert_eq!(s.held(), Decimal::ZERO, "{:?}", s.view().await.actions);
    assert_eq!(said(&s).await, ["enter_long", "exit_long"]);
    assert_eq!(s.view().await.evaluations, 2);
    s.end().await;
}

/// Nobody ever says what became of the entry. The exit bar waits until the next one closes and no longer, the history
/// says so, and once the exchange answers again the strategy trades on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_nobody_answers_for_holds_a_bar_until_the_next_one_and_not_for_good() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    lose_the_answer(&s, false);
    s.bar(0, 42.0).await;
    s.look().await;
    s.bar(1, 38.0).await;
    s.looks(3).await;
    assert_eq!(s.view().await.evaluations, 1, "the exit bar waits");
    s.bar(2, 40.0).await;
    s.look().await;
    let said_now = said(&s).await;
    assert_eq!(said_now.last().unwrap(), "skipped", "{said_now:?}");
    assert_eq!(s.view().await.evaluations, 2, "the bar after it is decided");
    s.mock.heal_info();
    s.bar(3, 42.0).await;
    looks_until(&s, 30, |s| s.held() > Decimal::ZERO).await;
    s.summary_shows("the long", |size| size > 0.0).await;
    s.bar(4, 38.0).await;
    s.looks(2).await;
    s.the_exchange_holds("the exit", |held| held.is_zero())
        .await;
    s.end().await;
}

/// The entry filled, its answer is lost, the fill stream says nothing and the exchange does not say what became of the
/// order: the account's own state shows the position, and the exit goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_goes_for_an_entry_only_the_account_shows() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    lose_the_answer(&s, true);
    s.mock.stall_streams(true);
    s.bar(0, 42.0).await;
    s.look().await;
    s.the_exchange_holds("the entry", |held| held > Decimal::ZERO)
        .await;
    s.bar(1, 38.0).await;
    s.look().await;
    s.mock.stall_streams(false);
    looks_until(&s, 25, |s| s.held().is_zero()).await;
    let said = said(&s).await;
    assert_eq!(said.iter().filter(|a| *a == "exit_long").count(), 1);
    assert_eq!(s.view().await.evaluations, 2, "{said:?}");
    s.end().await;
}

/// An order nobody answers for does not hold the exit of a position that is there: whatever is known is closed at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_of_a_known_position_does_not_wait_for_an_order_that_is_stuck() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    lose_the_answer(&s, false);
    s.bar(0, 42.0).await;
    s.look().await;
    s.mock.order_from_elsewhere(PERP_COIN, true, "41", "1");
    s.summary_shows("the position", |size| size > 0.0).await;
    s.bar(1, 38.0).await;
    s.looks(2).await;
    s.the_exchange_holds("the exit", |held| held.is_zero())
        .await;
    assert_eq!(s.view().await.evaluations, 2);
    s.end().await;
}

/// A bar that waits reads the desk, and the exchange no more than the desk's own limit of bars downloads allows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bar_that_waits_does_not_flood_the_exchange() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    lose_the_answer(&s, false);
    s.bar(0, 42.0).await;
    s.look().await;
    s.bar(1, 38.0).await;
    let (bars, all) = (asked(&s, "candleSnapshot"), s.mock.info_requests().len());
    let orders = s.mock.requests().len();
    let from = std::time::Instant::now();
    s.looks(30).await;
    let bars = asked(&s, "candleSnapshot") - bars;
    let all = s.mock.info_requests().len() - all;
    println!(
        "30 looks in {:?}: {bars} candles, {all} in all",
        from.elapsed()
    );
    assert_eq!(s.view().await.evaluations, 1, "the bar still waits");
    assert!(bars <= 14, "{bars} downloads of the bars");
    assert_eq!(s.mock.requests().len(), orders, "nothing sent for it");
    s.end().await;
}

/// Part of a resting entry has filled and is known, the exit goes, and the rest fills while the cancel is on its way:
/// the exit closes all of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: what fills while the cancel travels stays open after the exit, as in 1.3.0"]
async fn an_exit_closes_the_rest_of_a_scaled_entry_that_fills_before_its_cancel() {
    rest_fills_before_the_cancel(EntryMode::Scaled).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: what fills while the cancel travels stays open after the exit, as in 1.3.0"]
async fn an_exit_closes_the_rest_of_a_smart_maker_that_fills_before_its_cancel() {
    rest_fills_before_the_cancel(EntryMode::SmartMaker).await;
}

async fn rest_fills_before_the_cancel(entry: EntryMode) {
    let s = Stage::new(EXITS, sixty_dollars(entry)).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.taken_of(true, "0.4").await;
    s.summary_shows("the part", |size| size > 0.0).await;
    s.bar(1, 38.0).await;
    let part = s.held();
    s.mock.delay_arrival(3_000);
    let nth = s.look_starts().await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    s.taken(true).await;
    let whole = s.held();
    s.mock.delay_arrival(0);
    s.at_the_door(nth + 1).await;
    s.looks(3).await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    let view = s.view().await;
    println!("{entry:?}: {part}, then {whole}, left {}", s.held());
    assert_eq!(
        (s.held(), s.resting(true)),
        (Decimal::ZERO, 0),
        "{entry:?}: {part} of {whole} closed: {:?}",
        view.actions
    );
    assert_eq!(view.evaluations, 2);
    s.end().await;
}

/// The close of a reverse has not filled when the next bar closes, and that bar asks nothing: the reverse is dropped, the
/// person is told, the close goes on working, and no entry goes out when it fills at last.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reverse_that_is_dropped_says_so_and_its_close_still_works() {
    let s = Stage::new("enter_long(close > 41)\nenter_short(close < 39)", |_| {}).await;
    s.reversing().await;
    s.bar(2, 40.0).await;
    s.look().await;
    let view = s.view().await;
    let last = view.actions.iter().find(|a| a.action == "skipped");
    assert!(
        last.is_some_and(|a| a.detail.contains("reverse")),
        "{:?}",
        view.actions
    );
    assert!(s.held() > Decimal::ZERO);
    assert_eq!(s.resting(false), 1, "the close still works");
    s.taken(false).await;
    s.summary_shows("the close", |size| size == 0.0).await;
    s.looks(2).await;
    assert_eq!((s.held(), s.opened().len()), (Decimal::ZERO, 1));
    s.end().await;
}

/// A person sells the market while the strategy's own long still rests. The strategy's exit ends its order, and the
/// person's short is not its to close.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_of_the_other_side_leaves_a_person_s_position_alone() {
    let s = Stage::new(EXITS, sixty_dollars(EntryMode::SmartMaker)).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.bar(1, 38.0).await;
    s.look_while(async {
        s.mock
            .set_book(PERP_COIN, &[("40.05", "50")], &[("40.10", "50")]);
        s.mock.order_from_elsewhere(PERP_COIN, false, "40", "3");
        assert_eq!(s.held(), Decimal::from(-3));
        tokio::time::sleep(Duration::from_millis(1_000)).await;
    })
    .await;
    s.looks(2).await;
    assert_eq!(s.held(), Decimal::from(-3), "{:?}", s.view().await.actions);
    assert_eq!(s.resting(true), 0, "the entry is cancelled");
    assert_eq!(s.view().await.evaluations, 2);
    s.end().await;
}

/// A person closes the position while the exit's bars are read: nothing is left to close, and nothing is said to have
/// failed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_of_what_a_person_closed_meanwhile_sends_nothing() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.summary_shows("the long", |size| size > 0.0).await;
    s.bar(1, 38.0).await;
    let sent = s.mock.requests().len();
    s.look_while(async {
        let (known, held) = (s.fills_known().await, s.held().to_string());
        s.mock.order_from_elsewhere(PERP_COIN, false, "39", &held);
        assert_eq!(s.held(), Decimal::ZERO);
        s.knows_more_fills_than(known).await;
    })
    .await;
    s.looks(2).await;
    assert_eq!(said(&s).await, ["enter_long"]);
    assert_eq!((s.held(), s.mock.requests().len()), (Decimal::ZERO, sent));
    s.end().await;
}

/// FLATTEN ALL while a bar waits for an entry on its way: the entry is closed when it comes, and the short the bar asked
/// for before the press is not sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_flatten_all_while_a_bar_waits_drops_its_entry() {
    let s = Stage::new(REVERSES, |spec| spec.exit = ExitMode::Flatten).await;
    s.mock.delay_arrival(9_000);
    s.bar(0, 42.0).await;
    s.look().await;
    s.mock.delay_arrival(0);
    s.bar(1, 38.0).await;
    s.look().await;
    assert_eq!(s.view().await.evaluations, 1, "the bar waits");
    let press = ApiRequest::FlattenAll { sell_spot: None };
    let _ = s.desk.handle.request(press).await;
    looks_until(&s, 10, |s| s.opened().len() == 1).await;
    s.looks(4).await;
    let opened = s.opened();
    assert!(opened.iter().all(|o| o.is_buy), "{opened:?}");
    assert_eq!(s.held(), Decimal::ZERO, "{:?}", s.view().await.actions);
    s.end().await;
}

/// Stop with "flatten" while a bar waits for an entry on its way: "stopped and flattened" is said of no position that
/// is still there a moment later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: \"stopped and flattened\" is said while an entry is on its way, as in 1.3.0"]
async fn a_stop_that_flattens_does_not_leave_an_entry_that_was_on_its_way() {
    let s = Stage::new(EXITS, |spec| spec.exit = ExitMode::Flatten).await;
    s.mock.delay_arrival(14_000);
    s.bar(0, 42.0).await;
    s.look().await;
    s.mock.delay_arrival(0);
    s.bar(1, 38.0).await;
    s.look().await;
    s.door.let_in.store(u64::MAX, Ordering::SeqCst);
    let _ = script_runner::stop(&s.strategies, s.id, true).await;
    let view = status_is(&s.strategies, s.id, "stopped").await;
    let reason = view.reason.clone().unwrap_or_default();
    wait_for("the entry", || async {
        (s.opened().len() == 1).then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(4_000)).await;
    let held = s.held();
    assert!(
        held.is_zero() || !reason.contains("flattened"),
        "\"{reason}\", and {held} is held"
    );
    s.end().await;
}

/// The stop closed what a Smart Maker opened, and the strategy still counts it as working: the next entry of the other
/// side is one look later, and goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_after_a_stop_of_a_finished_smart_maker_goes_on_the_next_look() {
    let source = format!("{REVERSES}\nstop_loss_pct(1)");
    let s = Stage::new(&source, |spec| spec.entry = EntryMode::SmartMaker).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.taken(true).await;
    s.summary_shows("the long", |size| size > 0.0).await;
    s.look().await;
    if s.held() > Decimal::ZERO {
        let held = s.held().to_string();
        s.mock.order_from_elsewhere(PERP_COIN, false, "39", &held);
    }
    s.summary_shows("flat", |size| size == 0.0).await;
    s.bar(1, 38.0).await;
    s.looks(2).await;
    s.rests(false).await;
    let view = s.view().await;
    assert_eq!(view.evaluations, 2, "{:?}", view.actions);
    s.end().await;
}

/// The position is closed elsewhere and its fill never reaches the desk: the account shows flat, the fills say long, and
/// the desk believes the fills for up to a minute. The entry of the other side still goes within its bar.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_goes_within_its_bar_after_a_close_whose_fill_was_lost() {
    let s = Stage::new(REVERSES, |spec| spec.exit = ExitMode::Flatten).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.summary_shows("the long", |size| size > 0.0).await;
    s.mock.stall_streams(true);
    let held = s.held().to_string();
    s.mock.order_from_elsewhere(PERP_COIN, false, "39", &held);
    s.mock.stall_streams(false);
    s.summary_shows("flat", |size| size == 0.0).await;
    s.bar(1, 38.0).await;
    let looks = looks_until(&s, 32, |s| s.held() < Decimal::ZERO).await;
    println!(
        "the short after {looks} looks: {:?}",
        s.view().await.actions
    );
    s.end().await;
}

// ---- another dex, and Paper ----

/// A long on one bar and its exit on the next, on `coin` of the desk behind `handle`: what each bar left.
async fn in_and_out(mock: &MockExchange, handle: &CoreHandle, coin: &str, at: f64) {
    let open = now_ms() / MINUTE * MINUTE;
    let time = Arc::new(AtomicU64::new(open + 30_000));
    let clock: Clock = {
        let time = time.clone();
        Arc::new(move || time.load(Ordering::SeqCst))
    };
    let bars = |closes: &[f64]| {
        let flat = (1..=40).rev().map(|n| (open - n * MINUTE, at));
        let last = closes.iter().enumerate();
        let last = last.map(|(n, k)| (open + n as u64 * MINUTE, at * k));
        let rows: Vec<_> = flat
            .chain(last)
            .chain([(open + closes.len() as u64 * MINUTE, at)])
            .map(|(t, close)| (t, at, close.max(at), close.min(at), close, 10.0))
            .collect();
        mock.set_candles(coin, &rows);
    };
    bars(&[]);
    let source = format!(
        "enter_long(close > {})\nexit_long(close < {})",
        at * 1.02,
        at * 0.98
    );
    let mut spec = body(&source, 50.0);
    spec.coin = coin.into();
    let strategies: Strategies = Arc::default();
    let started =
        script_runner::start_with_clock_as(&strategies, handle.link(""), spec, Mode::Trade, clock)
            .await
            .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    let size = || async {
        let summary = handle.request(ApiRequest::DeskSummary).await.unwrap();
        let rows = summary["positions"].as_array().unwrap().clone();
        let row = rows.into_iter().find(|p| p["coin"] == coin);
        row.map_or(0.0, |p| p["szi"].as_str().unwrap().parse::<f64>().unwrap())
    };
    for (n, closes) in [vec![1.05], vec![1.05, 0.95]].iter().enumerate() {
        tokio::time::sleep(Duration::from_millis(5_200)).await;
        bars(closes);
        time.store(open + (n as u64 + 1) * MINUTE + 3_000, Ordering::SeqCst);
        wait_for(&format!("the bar {n} on {coin}"), || async {
            ((size().await > 0.0) == (n == 0)).then_some(())
        })
        .await;
    }
    let views = script_runner::views(&strategies).await;
    let view = views.into_iter().find(|v| v.id == id).unwrap();
    let said: Vec<&str> = view.actions.iter().map(|a| a.action.as_str()).collect();
    assert_eq!(said, ["enter_long", "exit_long"], "{:?}", view.actions);
    assert!(view.actions.iter().all(|a| a.ok), "{:?}", view.actions);
    let _ = script_runner::stop(&strategies, id, false).await;
}

/// A market of a HIP-3 dex the account never traded: its state is read, so the position there is known.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_on_a_hip3_market_enters_and_exits() {
    let coin = crate::mock_exchange::HIP3_GROWTH_COIN;
    let (mock, desk) = desk_on(&[PERP_COIN, coin]).await;
    in_and_out(&mock, &desk.handle, coin, 250.0).await;
    assert_eq!(mock.position(coin), Decimal::ZERO);
    stop(desk).await;
}

/// The same on Paper: the paper position is what the strategy decides on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_on_paper_enters_and_exits() {
    let user = Wallet::random().address().to_hex();
    let mock = MockExchange::start(&user, &user).await;
    let dir = std::env::temp_dir().join(format!(
        "kerf-size-review-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let (ui, _ui_rx) = broadcast::channel(4_096);
    let socket = |wrap: fn(WsMessage) -> CoreMsg| {
        let tx = tx.clone();
        WsClient::spawn_test_endpoint(mock.ws_url.clone(), move |message| {
            let _ = tx.send(wrap(message));
        })
        .expect("a socket to the mock")
    };
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let links = Links {
        tx: tx.clone(),
        ui,
        client: Arc::new(client),
        ws: socket(CoreMsg::Ws),
        ws_coarse: socket(CoreMsg::WsCoarse),
        ws_radar: socket(CoreMsg::WsRadar),
        ext: ExtLink::detached(),
    };
    let core = new_core(
        cfg,
        Network::Testnet,
        ExecMode::Paper,
        ExecMode::Paper,
        Vec::new(),
        None,
        None,
        Vec::new(),
        links,
    );
    let copy = core.copy_tx.clone();
    let epoch = core.panic.epoch.clone();
    let task = tokio::spawn(core.run(rx));
    let mut handle = CoreHandle {
        tx,
        network: Network::Testnet,
        exec_mode: ExecMode::Paper,
        requested_mode: ExecMode::Paper,
        live_blockers: Vec::new(),
        copy,
        epoch,
        task: Some(task),
    };
    let desk = &handle;
    wait_for("a fresh book", || async move {
        let coins = vec![PERP_COIN.to_string()];
        desk.request(ApiRequest::Warm { coins }).await.ok()?;
        let impact = ApiRequest::Impact {
            coin: PERP_COIN.into(),
            is_buy: true,
            usd: 20.0,
        };
        desk.request(impact).await.ok()
    })
    .await;
    in_and_out(&mock, &handle, PERP_COIN, 40.0).await;
    assert!(mock.requests().is_empty(), "Paper sends nothing");
    handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
