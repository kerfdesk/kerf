// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The sample bot on a desk with no network. Its door is served on a real local port (the task asks it over HTTP, as
//! in the desk), and the test plays Hyperliquid's two public reads the desk would pass on: the list of markets and
//! the book. Everything of the bot itself (its orders, its reads of the account, the stop) is the desk's own code.

use super::*;

const MARKET: &str = "SOAK0";
/// A run that does not end during a test.
const LONG_MS: u64 = 10 * 60_000;

async fn market_or_info(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let asked: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    match asked["type"].as_str() {
        Some("meta") => {
            Json(json!({ "universe": [{ "name": MARKET, "szDecimals": 2, "maxLeverage": 20 }] }))
                .into_response()
        }
        // the offline book of SOAK0 moves around 10.00 (20 levels a side, 0.01 apart): a post-only quote at this
        // touch crosses nothing and is reached by nothing, so the bot's quotes rest and never fill by themselves
        Some("l2Book") => Json(json!({ "coin": MARKET, "time": hl_core::now_ms(),
            "levels": [[{ "px": "9.5", "sz": "50", "n": 1 }], [{ "px": "10.5", "sz": "50", "n": 1 }]] }))
        .into_response(),
        _ => info(State(state), Path(token), headers, body).await,
    }
}

async fn desk_with(api_on: bool) -> Shared {
    let dir = std::env::temp_dir().join(format!("kerf-sample-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = crate::config::Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = api_on;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = crate::api::offline_state_in(cfg, addr);
    let app = Router::new()
        .route("/hl/:token/info", post(market_or_info))
        .route("/hl/:token/exchange", post(exchange))
        .with_state(state.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    state
}

async fn desk() -> Shared {
    desk_with(true).await
}

fn id_of(started: &Value) -> u32 {
    started["bot"]["id"].as_u64().expect("the bot's number") as u32
}

/// The token of the running sample: only a test reads it.
fn token_of(state: &Shared) -> String {
    let dir = dir_of(state).unwrap();
    with_desk(&dir, |d| d.run.as_ref().map(|r| r.token.clone()))
        .flatten()
        .expect("a run")
}

fn has_run(state: &Shared) -> bool {
    let dir = dir_of(state).unwrap();
    with_desk(&dir, |d| d.run.is_some()).unwrap_or(false)
}

fn run_is_done(state: &Shared) -> bool {
    let dir = dir_of(state).unwrap();
    with_desk(&dir, |d| {
        d.run
            .as_ref()
            .is_some_and(|r| r.done.load(Ordering::SeqCst))
    })
    .unwrap_or(false)
}

async fn body_of(answer: Response) -> Value {
    let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

async fn bot_read(state: &Shared, id: u32, body: Value) -> Value {
    let grant = state
        .bots
        .list()
        .into_iter()
        .find(|g| g.id == id)
        .expect("the bot");
    asked(state, ApiRequest::BotInfo { grant, body })
        .await
        .unwrap_or(Value::Null)
}

/// The order numbers the bot has resting.
async fn bot_orders(state: &Shared, id: u32) -> Vec<u64> {
    let open = bot_read(
        state,
        id,
        json!({ "type": "openOrders", "user": ZERO_USER }),
    )
    .await;
    let mut oids: Vec<u64> = open
        .as_array()
        .map(|all| all.iter().filter_map(|o| o["oid"].as_u64()).collect())
        .unwrap_or_default();
    oids.sort_unstable();
    oids
}

async fn bot_position(state: &Shared, id: u32) -> f64 {
    let account = bot_read(
        state,
        id,
        json!({ "type": "clearinghouseState", "user": ZERO_USER }),
    )
    .await;
    account["assetPositions"]
        .as_array()
        .and_then(|all| all.iter().find(|p| p["position"]["coin"] == MARKET))
        .and_then(|p| p["position"]["szi"].as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0)
}

/// The whole account on the market: its position (the person's and the bot's together) and every resting order.
async fn account(state: &Shared) -> (f64, u64) {
    let risk = asked(state, ApiRequest::McpRisk)
        .await
        .expect("the account");
    let size = risk["positions"]
        .as_array()
        .and_then(|all| all.iter().find(|p| p["coin"] == MARKET))
        .and_then(|p| p["size"].as_f64())
        .unwrap_or(0.0);
    (size, risk["open_orders"].as_u64().unwrap_or(0))
}

/// Polls until `$now` (an async expression) equals `$want`, for `$ms` at most; gives what it was at the end.
macro_rules! within {
    ($ms:expr, $want:expr, $now:expr) => {{
        let until = Instant::now() + Duration::from_millis($ms);
        loop {
            let now = $now;
            if now == $want || Instant::now() > until {
                break now;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }};
}

/// A person trades the market at market, from the desk.
async fn person_market(state: &Shared, buy: bool, size: f64) {
    let mut last = String::new();
    for _ in 0..100 {
        let order = serde_json::from_value(json!({ "coin": MARKET, "is_buy": buy, "size": size }))
            .expect("a market order");
        match asked(state, ApiRequest::MarketOrder(order)).await {
            Ok(_) => return,
            Err(e) => last = e,
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the person's market order was not taken: {last}");
}

/// The bot buys at market with its own token, through the door, as its program would.
async fn bot_buys(state: &Shared, size: &str) {
    let door = Door::new(state.addr.port(), &token_of(state));
    let order = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": 0, "b": true, "p": "10.15", "s": size, "r": false, "t": { "limit": { "tif": "Ioc" } } } ] });
    let answer = door
        .exchange(order)
        .await
        .unwrap_or_else(|_| panic!("the door did not take the bot's order"));
    assert!(
        answer["response"]["data"]["statuses"][0]["filled"].is_object(),
        "the bot's buy filled: {answer}"
    );
}

/// What the desk wrote about the bot: its journal and the last events of its state.
async fn story(state: &Shared, id: u32) -> String {
    let read = bot_read(
        state,
        id,
        json!({ "type": "kerfState", "kerfGateway": true }),
    )
    .await;
    let events: Vec<String> = read["events"]
        .as_array()
        .map(|all| all.iter().rev().take(14).map(Value::to_string).collect())
        .unwrap_or_default();
    format!(
        "journal {}\nevents {}\nrun done {} has {}",
        serde_json::to_string(&refusals_of(id)).unwrap(),
        events.join("\n  "),
        run_is_done(state),
        has_run(state)
    )
}

/// A person trades the market from the desk: a position at market and a 1-click order resting far from the book.
async fn person_trades(state: &Shared, long: bool) {
    person_market(state, long, 2.0).await;
    asked(state, ApiRequest::OneClickArm { on: true })
        .await
        .expect("1-click unlocked");
    let rests = asked(
        state,
        ApiRequest::OneClickOrder {
            coin: MARKET.into(),
            is_buy: true,
            px: 9.0,
            usd: 18.0,
            reduce_only: false,
        },
    )
    .await;
    assert!(rests.is_ok(), "the person's order rests: {rests:?}");
}

/// The lead's test (23.12): a person on the sample's own market. The sample quotes and holds a position of its own
/// (long 3); a person takes a position there (`person_long`: on the bot's side, or against it) and rests an order.
/// The run ends by itself: the sample's orders are off and the sample's position is closed, and the person's position
/// and the person's order are as the person left them (against the bot, the person's sale took from the bot's long:
/// the account is flat at the end, and nothing is opened against the person). Asked again, the sample does not
/// start beside the person.
///
/// (In this desk of the tests the core does not know the book's bots: `bots::roster` gives each a list of its own
/// under `cfg(test)`. So the core does not see here that a person traded on the bot's market, and the run ends by
/// its time. In a desk that runs, the core keeps the bot off its market from that trade on, the sample reads that in
/// the answers and ends early: `said_beside`, below.)
async fn the_end_leaves_a_person_alone(person_long: bool) {
    let state = desk().await;
    let mine = if person_long { 2.0 } else { -2.0 };
    let started = begin(&state, MARKET, 40_000)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "the sample quotes both sides:\n{}",
        story(&state, id).await
    );
    bot_buys(&state, "3").await;
    assert_eq!(
        within!(5_000, 3.0, bot_position(&state, id).await),
        3.0,
        "the sample is long 3"
    );

    person_trades(&state, person_long).await;
    assert_eq!(
        within!(5_000, mine + 3.0, account(&state).await.0),
        mine + 3.0,
        "the account: the person's and the sample's together"
    );
    assert_eq!(bot_position(&state, id).await, 3.0, "the sample's own is 3");

    if !within!(120_000, true, run_is_done(&state)) {
        panic!("the run ends by itself:\n{}", story(&state, id).await);
    }
    assert_eq!(
        within!(10_000, 0, bot_orders(&state, id).await.len()),
        0,
        "the sample's orders are off"
    );
    let said = serde_json::to_string(&refusals_of(id)).unwrap();
    assert!(said.contains("the sample bot ran its time"), "{said}");
    assert_eq!(mark(&state, id)["running"], false);

    if !person_long {
        // One account has one position on a market: the person's sale of 2 beside the sample's long 3 left the
        // account long 1, and that 1 was the sample's. (A desk that runs books such a sale against the bot's
        // position at once, `core_bot_ledger.rs`; this desk of the tests does not know the bot, so its ledger of
        // the bot is not looked at here.) The end sold what the account held and no more: nothing was opened
        // against the person, and the person's order rests.
        assert_eq!(
            within!(10_000, (0.0, 1), account(&state).await),
            (0.0, 1),
            "the account is flat and the person's order rests:\n{}",
            story(&state, id).await
        );
        return;
    }
    assert_eq!(
        within!(10_000, 0.0, bot_position(&state, id).await),
        0.0,
        "the sample's position is closed"
    );
    assert_eq!(
        within!(5_000, (mine, 1), account(&state).await),
        (mine, 1),
        "the person's position and the person's resting order are as they were:\n{}",
        story(&state, id).await
    );
    assert!(
        said.contains("the sample bot ran its time: its orders are off and its position is closed"),
        "{said}"
    );

    // asked again while the person holds the market: no start, and the reason at once
    let refused = begin(&state, MARKET, LONG_MS).await.expect_err("no start");
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    let refused = body_of(refused).await;
    assert_eq!(refused["code"], "account_holds");
    assert_eq!(
        refused["msg"],
        format!("the PAPER account is long 2 {MARKET}, and that is not the sample bot's: a bot opens nothing beside it. Close that position, then start the sample")
    );
    tokio::time::sleep(TICK + Duration::from_millis(500)).await;
    assert_eq!(account(&state).await, (mine, 1), "and nothing was sent");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn its_end_closes_only_its_own_beside_a_person_long_on_the_same_market() {
    the_end_leaves_a_person_alone(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn its_end_closes_only_its_own_beside_a_person_short_on_the_same_market() {
    the_end_leaves_a_person_alone(false).await;
}

/// A person holds the market before the sample is asked for: it does not start, no bot is made, nothing is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn it_does_not_start_beside_a_persons_position() {
    let state = desk().await;
    person_trades(&state, false).await;
    assert_eq!(within!(5_000, (-2.0, 1), account(&state).await), (-2.0, 1));
    let refused = begin(&state, MARKET, LONG_MS).await.expect_err("no start");
    assert_eq!(body_of(refused).await["code"], "account_holds");
    assert!(state.bots.list().is_empty(), "no bot was made");
    tokio::time::sleep(TICK + Duration::from_millis(500)).await;
    assert_eq!(account(&state).await, (-2.0, 1));
}

/// Its time is over: the run ends by itself with its orders off and its position closed, and asked again the same
/// bot runs (the stop of its end is taken off).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn its_run_ends_by_itself_and_the_same_bot_runs_again() {
    let state = desk().await;
    let started = begin(&state, MARKET, 15_000)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(
        within!(12_000, 2, bot_orders(&state, id).await.len()),
        2,
        "the sample quotes both sides"
    );
    bot_buys(&state, "3").await;
    assert_eq!(within!(5_000, 3.0, bot_position(&state, id).await), 3.0);
    assert!(
        within!(60_000, true, run_is_done(&state)),
        "the run ends by itself"
    );
    assert_eq!(
        within!(
            10_000,
            (0, 0.0),
            (
                bot_orders(&state, id).await.len(),
                bot_position(&state, id).await
            )
        ),
        (0, 0.0),
        "its orders are off and its position is closed"
    );
    assert_eq!(account(&state).await, (0.0, 0));
    let said = serde_json::to_string(&refusals_of(id)).unwrap();
    assert!(
        said.contains("the sample bot ran its time: its orders are off and its position is closed"),
        "{said}"
    );
    // the bot's own events call that stop KERF's, not a person's
    let read = bot_read(
        &state,
        id,
        json!({ "type": "kerfState", "kerfGateway": true }),
    )
    .await;
    let stops: Vec<&Value> = read["events"]
        .as_array()
        .map(|all| all.iter().filter(|e| e["event"] == "stopped").collect())
        .unwrap_or_default();
    assert_eq!(stops.len(), 1, "{read}");
    assert_eq!(stops[0]["by"], "KERF: the sample's run is over", "{read}");
    let again = begin(&state, MARKET, LONG_MS)
        .await
        .expect("it starts again");
    assert_eq!(id_of(&again), id, "the same bot");
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes again"
    );
}

/// PAPER only, and the token nowhere: not in the answer, not in the page's rows, not in the journal, not in a file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn it_stays_in_paper_and_its_token_is_in_no_answer_no_journal_and_no_file() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    let token = token_of(&state);
    assert!(token.len() >= 32);
    assert!(started.get("token").is_none() && started.get("base_url").is_none());
    assert!(!started.to_string().contains(&token), "{started}");
    assert_eq!(started["bot"]["name"], NAME);
    assert_eq!(started["bot"]["mode"], "paper");
    assert_eq!(started["coin"], MARKET);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );

    // LIVE, REPLAY, Chaos, other markets and a new token are refused for it, in words
    for to in [BotMode::Live, BotMode::Replay] {
        let to = WorldMove {
            world: Some(to),
            latency: None,
            tape: None,
            start: None,
            run_in: None,
        };
        let moved = world_route(State(state.clone()), Path(id), Strict(to)).await;
        assert_eq!(moved.status(), StatusCode::CONFLICT);
        let said = body_of(moved).await;
        assert_eq!(said["code"], "sample");
        assert!(
            said["msg"]
                .as_str()
                .unwrap()
                .starts_with("the sample bot stays in PAPER"),
            "{said}"
        );
    }
    for change in [json!({ "chaos": true }), json!({ "coins": ["SOAK2"] })] {
        let new: BotOptions = serde_json::from_value(change.clone()).unwrap();
        let answer = options(State(state.clone()), Path(id), Strict(new)).await;
        assert_eq!(answer.status(), StatusCode::CONFLICT, "{change}");
        assert_eq!(body_of(answer).await["code"], "sample", "{change}");
    }
    let renewed = token_route(State(state.clone()), Path(id)).await;
    assert_eq!(renewed.status(), StatusCode::CONFLICT);
    let renewed = body_of(renewed).await;
    assert!(renewed.get("token").is_none(), "{renewed}");
    let now = state.bots.list().into_iter().find(|g| g.id == id).unwrap();
    assert_eq!(now.mode, BotMode::Paper);
    assert!(!now.chaos);
    assert_eq!(now.coins, vec![MARKET.to_string()]);
    assert_eq!(
        now.token_sha256,
        crate::bots::hash_token(&token),
        "its token is the one its task holds"
    );
    // its limits are a person's to change, as any bot's
    let limits: BotOptions = serde_json::from_value(json!({ "max_order_usd": 80.0 })).unwrap();
    let answer = options(State(state.clone()), Path(id), Strict(limits)).await;
    assert_eq!(answer.status(), StatusCode::OK);

    // a bot of the person's own is not held by these rules
    let (other, _) = state
        .bots
        .create("mine", BotMode::Paper, vec!["SOAK2".into()], 0.0, 1)
        .unwrap();
    for what in ["world", "options", "token"] {
        assert!(keeps(&state, other.id, true, what).is_none());
    }
    assert_eq!(mark(&state, other.id), Value::Null);

    // the page's rows: the mark on the sample alone, and no token in them
    let rows = body_of(state_route(State(state.clone())).await).await;
    let row = rows["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .unwrap();
    assert_eq!(row["sample"]["coin"], MARKET);
    assert_eq!(row["sample"]["running"], true);
    assert_eq!(row["sample"]["ends_ms"], started["ends_ms"]);
    assert!(!rows.to_string().contains(&token));
    let said = serde_json::to_string(&refusals_of(id)).unwrap();
    assert!(
        said.contains("the sample bot starts: it quotes SOAK0 on both sides in PAPER"),
        "{said}"
    );
    assert!(!said.contains(&token));
    // no file of the desk's folder has it
    let dir = dir_of(&state).unwrap();
    let mut files = 0;
    for entry in std::fs::read_dir(&dir).unwrap().flatten() {
        if let Ok(text) = std::fs::read(entry.path()) {
            files += 1;
            let text = String::from_utf8_lossy(&text);
            assert!(!text.contains(&token), "{}", entry.path().display());
        }
    }
    assert!(
        files >= 2,
        "the bots' file and the sample's note were looked at"
    );
    let note: Value = serde_json::from_slice(&std::fs::read(dir.join(FILE)).unwrap()).unwrap();
    // the note names the bot by its number and the moment it was made, and its market: nothing else
    let made_ms = state.bots.list()[0].created_ms;
    assert!(made_ms > 0);
    assert_eq!(
        note,
        json!({ "id": id, "made_ms": made_ms, "coin": MARKET })
    );
}

/// One on a desk; a restart of the desk starts nothing; asked again, the same bot runs with a new token and what
/// the run before left resting comes off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_on_a_desk_and_a_restart_starts_nothing() {
    let state = desk().await;
    let first = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&first);
    let again = begin(&state, MARKET, LONG_MS)
        .await
        .expect("a second press");
    assert_eq!(id_of(&again), id);
    assert_eq!(again["ends_ms"], first["ends_ms"], "the same run");
    assert_eq!(
        state.bots.list().iter().filter(|g| g.name == NAME).count(),
        1
    );
    let old_token = token_of(&state);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );

    // the desk is started again: the process has no task and no run, the bot and the note are in the folder
    let dir = dir_of(&state).unwrap();
    if let Some(run) = desks().lock().unwrap().remove(&dir).and_then(|d| d.run) {
        run.task.abort();
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let left = bot_orders(&state, id).await;
    let heard = |state: Shared| async move {
        bot_read(
            &state,
            id,
            json!({ "type": "kerfState", "kerfGateway": true }),
        )
        .await["heard_ms"]
            .clone()
    };
    let before = heard(state.clone()).await;
    assert_eq!(
        mark(&state, id),
        json!({ "coin": MARKET, "ends_ms": 0, "running": false }),
        "the bot is marked and does not run"
    );
    tokio::time::sleep(TICK * 2 + Duration::from_millis(500)).await;
    assert_eq!(
        heard(state.clone()).await,
        before,
        "nothing asked the door for it"
    );
    assert_eq!(
        bot_orders(&state, id).await,
        left,
        "what it left resting is as it was"
    );

    // a person asks again: the same bot, a new token, the old quotes off and new ones in
    let third = begin(&state, MARKET, LONG_MS).await.expect("asked again");
    assert_eq!(id_of(&third), id, "the same bot");
    assert_eq!(
        state.bots.list().iter().filter(|g| g.name == NAME).count(),
        1
    );
    let new_token = token_of(&state);
    assert_ne!(new_token, old_token);
    let old_door = Door::new(state.addr.port(), &old_token);
    assert!(
        matches!(
            old_door
                .info(json!({ "type": "openOrders", "user": ZERO_USER }))
                .await,
            Err(Lost::Gone)
        ),
        "the old token opens nothing"
    );
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        let now = bot_orders(&state, id).await;
        if now.len() == 2 && now.iter().all(|oid| !left.contains(oid)) {
            break;
        }
        assert!(
            Instant::now() < until,
            "two new quotes and none of the old ones: {now:?}, the old ones were {left:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// A person's own bot comes first: made on every market while the sample runs, it is made, and the sample is gone
/// with its orders. And the sample takes nobody's market: with a PAPER bot of the person's on it, it does not start.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn it_gives_way_to_a_persons_bot_and_takes_nobodys_market() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );
    // a bot on another market leaves it alone
    let other: NewBot =
        serde_json::from_value(json!({ "name": "elsewhere", "coins": ["SOAK2"] })).unwrap();
    let made = create(State(state.clone()), Strict(other)).await;
    assert_eq!(made.status(), StatusCode::OK);
    assert!(
        state.bots.list().iter().any(|g| g.id == id),
        "the sample is still there"
    );
    assert_eq!(mark(&state, id)["running"], true);
    // one press of Connect a bot: a PAPER bot with no list of markets. It is made beside the bot that names SOAK2
    // (no list is every market that is not named for another bot), and the sample gives way to it
    let mine: NewBot = serde_json::from_value(json!({ "name": "bot-1" })).unwrap();
    let made = create(State(state.clone()), Strict(mine)).await;
    let status = made.status();
    let made = body_of(made).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["bot"]["name"], "bot-1");
    let names: Vec<String> = state.bots.list().into_iter().map(|g| g.name).collect();
    assert_eq!(
        names,
        vec!["elsewhere".to_string(), "bot-1".to_string()],
        "the sample left the list"
    );
    assert_eq!(account(&state).await, (0.0, 0), "and nothing of it rests");
    assert!(!dir_of(&state).unwrap().join(FILE).exists());
    assert!(
        within!(20_000, true, run_is_done(&state) || !has_run(&state)),
        "its task is over"
    );

    // (LEDGER 161) The person's bot has no list of markets. While it is on the sample's market the sample does not
    // start, and says whose the market is; when it has left, the market is free and the sample starts: the rule the
    // bots themselves are held to. It did not start beside any PAPER bot with no list, wherever that bot traded.
    let door = Door::new(
        state.addr.port(),
        made["token"].as_str().expect("its token"),
    );
    let rest = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": 0, "b": true, "p": "9.5", "s": "2", "r": false, "t": { "limit": { "tif": "Alo" } } } ] });
    let rested = door.exchange(rest).await;
    let rested = rested.unwrap_or_else(|_| panic!("the door did not take the order"));
    let oid = rested["response"]["data"]["statuses"][0]["resting"]["oid"].as_u64();
    let oid = oid.unwrap_or_else(|| panic!("bot-1 rests an order on {MARKET}: {rested}"));
    let refused = begin(&state, MARKET, LONG_MS).await.expect_err("no sample");
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    let said = body_of(refused).await;
    assert_eq!(said["code"], "market_taken");
    assert_eq!(
        said["msg"],
        "bot-1 is on SOAK0 in PAPER now, with a position, an order or a task of its own, and a market is one bot's: the sample bot runs when bot-1 has left SOAK0"
    );
    assert_eq!(state.bots.list().len(), 2);
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": 0, "o": oid }] });
    let canceled = door.exchange(cancel).await;
    let canceled = canceled.unwrap_or_else(|_| panic!("the door did not take the cancel"));
    assert_eq!(
        canceled["response"]["data"]["statuses"][0], "success",
        "{canceled}"
    );
    let free = begin(&state, MARKET, LONG_MS).await;
    let told = match &free {
        Ok(started) => format!("started: {}", started["bot"]["name"]),
        Err(refused) => format!("refused: {}", refused.status()),
    };
    println!("PPV_REACHED the sample beside a bot with no list that is not on its market: {told}");
    let started =
        free.unwrap_or_else(|_| panic!("the market is free: bot-1 is not on it ({told})"));
    let id = id_of(&started);
    assert_eq!(state.bots.list().len(), 3);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );
    // and now the market is named: the list of the sample is ahead of a bot with no list
    let again = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": 0, "b": true, "p": "9.5", "s": "2", "r": false, "t": { "limit": { "tif": "Alo" } } } ] });
    let held = door.exchange(again).await;
    let held = held.unwrap_or_else(|_| panic!("the door did not take the order"));
    let said = held["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap_or("");
    assert!(said.starts_with("limit markets: "), "{held}");
}

/// (owner 23.12) Two bots, each made with one press and no list of markets, on a running desk: the second one is
/// made (it was refused: no list was every market), both trade through the bots' address with their own tokens, and
/// a market is the one's that is on it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_bots_made_with_one_press_each_trade_through_the_door() {
    let state = desk().await;
    let mut doors = Vec::new();
    for name in ["bot-1", "bot-2"] {
        let new: NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
        let made = create(State(state.clone()), Strict(new)).await;
        let status = made.status();
        let made = body_of(made).await;
        println!("PPV_REACHED {name} is made: {status}");
        assert_eq!(status, StatusCode::OK, "{name}: {}", made["msg"]);
        assert_eq!(made["bot"]["coins"], json!([]), "no list");
        doors.push(Door::new(
            state.addr.port(),
            made["token"].as_str().expect("its token"),
        ));
    }
    let buy = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": 0, "b": true, "p": "10.15", "s": "1", "r": false, "t": { "limit": { "tif": "Ioc" } } } ] });
    let sent = |at: usize| {
        let (door, buy) = (&doors[at], buy.clone());
        async move {
            let answer = door.exchange(buy).await;
            answer.unwrap_or_else(|_| panic!("the door did not take the order"))
        }
    };
    // (sent once: an order that comes before the first book of a desk that has just started waits for it inside the
    // desk, `BOOK_WAIT_MS`)
    let first = sent(0).await;
    let status = &first["response"]["data"]["statuses"][0];
    assert!(status["filled"].is_object(), "bot-1 bought: {first}");
    let second = sent(1).await;
    let said = second["response"]["data"]["statuses"][0]["error"]
        .as_str()
        .unwrap_or("");
    println!("PPV_REACHED bot-2 on bot-1's market: {said:?}");
    assert!(
        said.starts_with("limit markets: SOAK0 is bot-1's right now"),
        "{second}"
    );
    assert_eq!(account(&state).await.0, 1.0, "one bot bought, not two");
}

/// A person's Stop in the desk ends the run: the task asks nothing more, and the run is over. Started again by the
/// person, the same bot trades.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_persons_stop_ends_the_run_and_the_next_start_trades() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );
    let stop = json!({ "flatten": true });
    let stopped = stop_route(State(state.clone()), Path(id), Some(Json(stop))).await;
    assert_eq!(stopped.status(), StatusCode::OK);
    assert!(
        within!(20_000, true, run_is_done(&state)),
        "the run is over"
    );
    assert_eq!(bot_orders(&state, id).await.len(), 0);
    assert_eq!(mark(&state, id)["running"], false);
    // the stop is in the bots' file too, and a start that leaves it there is refused at its first order
    let again = begin(&state, MARKET, LONG_MS)
        .await
        .expect("it starts again");
    assert_eq!(id_of(&again), id, "the same bot");
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes again after a person's Stop"
    );
    assert_eq!(mark(&state, id)["running"], true);
}

/// Resume on the sample's card starts it again: its program ended with the Stop, and a Resume that only took the stop
/// off left a bot that said "resumed" and sent nothing. While its run trades, Resume is the one of any bot.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resume_of_its_card_trades_again_and_leaves_a_run_that_trades_alone() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(within!(15_000, 2, bot_orders(&state, id).await.len()), 2);
    // it trades: the resume of any bot, and the same run
    let token = token_of(&state);
    let resumed = resume(State(state.clone()), Path(id)).await;
    assert_eq!(resumed.status(), StatusCode::OK);
    let resumed = body_of(resumed).await;
    assert!(resumed["still_outside"].is_array(), "{resumed}");
    assert_eq!(token_of(&state), token, "the same run");
    // stopped, and its run over
    let stop = json!({ "flatten": true });
    let stopped = stop_route(State(state.clone()), Path(id), Some(Json(stop))).await;
    assert_eq!(stopped.status(), StatusCode::OK);
    assert!(within!(20_000, true, run_is_done(&state)));
    let resumed = resume(State(state.clone()), Path(id)).await;
    assert_eq!(resumed.status(), StatusCode::OK);
    let resumed = body_of(resumed).await;
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert!(!resumed.to_string().contains(&token_of(&state)));
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes again"
    );
    assert_eq!(mark(&state, id)["running"], true);
}

/// A run whose task is gone without a word (it was taken off, or it broke) is over: its card does not say that it runs,
/// and Resume starts a new one (LEDGER 369).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_whose_task_is_gone_is_over_and_is_started_again() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(within!(15_000, 2, bot_orders(&state, id).await.len()), 2);
    let token = token_of(&state);
    let dir = dir_of(&state).unwrap();
    let task = with_desk(&dir, |d| d.run.as_ref().unwrap().task.clone()).unwrap();
    task.abort();
    assert!(within!(5_000, true, task.is_finished()));
    assert!(!run_is_done(&state), "it could not say so");
    assert_eq!(mark(&state, id)["running"], false);
    let resumed = resume(State(state.clone()), Path(id)).await;
    assert_eq!(resumed.status(), StatusCode::OK);
    assert_ne!(token_of(&state), token, "a new run");
    assert_eq!(mark(&state, id)["running"], true);
    assert_eq!(within!(15_000, 2, bot_orders(&state, id).await.len()), 2);
}

/// Started again a moment after the Stop, by either press, while the old run has not heard of it yet: it trades and goes
/// on, and the old run neither answers for the new one nor ends it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn started_again_a_moment_after_the_stop_it_trades_and_goes_on() {
    for by_resume in [false, true] {
        let state = desk().await;
        let started = begin(&state, MARKET, LONG_MS)
            .await
            .expect("the sample starts");
        let id = id_of(&started);
        assert_eq!(within!(15_000, 2, bot_orders(&state, id).await.len()), 2);
        let token = token_of(&state);
        let stop = json!({ "flatten": true });
        let stopped = stop_route(State(state.clone()), Path(id), Some(Json(stop))).await;
        assert_eq!(stopped.status(), StatusCode::OK);
        assert!(!run_is_done(&state), "the old run has not heard of it");
        if by_resume {
            let resumed = resume(State(state.clone()), Path(id)).await;
            assert_eq!(resumed.status(), StatusCode::OK);
        } else {
            begin(&state, MARKET, LONG_MS)
                .await
                .expect("it starts again");
        }
        assert_ne!(token_of(&state), token, "a new run");
        assert_eq!(within!(15_000, 2, bot_orders(&state, id).await.len()), 2);
        let first = bot_orders(&state, id).await;
        // two rounds later it quotes still, with orders of its own newer than those
        assert!(
            within!(
                15_000,
                true,
                bot_orders(&state, id)
                    .await
                    .iter()
                    .all(|oid| *oid > first[1])
                    && bot_orders(&state, id).await.len() == 2
            ),
            "by resume: {by_resume}"
        );
        tokio::time::sleep(TICK * 2).await;
        assert!(has_running(&state), "by resume: {by_resume}");
        assert_eq!(mark(&state, id)["running"], true);
    }
}

/// The door's rule on web pages holds for the sample's token as for any other, and a LIVE desk with the automation
/// API off gets no sample: the API is never switched on by itself there.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_with_its_token_is_refused_and_a_live_desk_with_the_api_off_gets_no_sample() {
    let state = desk().await;
    begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let token = token_of(&state);
    let read = Bytes::from(json!({ "type": "openOrders", "user": ZERO_USER }).to_string());
    for (name, value) in [
        ("origin", "http://127.0.0.1:8787"),
        ("sec-fetch-site", "same-origin"),
        ("sec-fetch-dest", "empty"),
    ] {
        let mut page = HeaderMap::new();
        page.insert(name, value.parse().unwrap());
        let answer = info(
            State(state.clone()),
            Path(token.clone()),
            page.clone(),
            read.clone(),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::FORBIDDEN, "{name}");
        let order = Bytes::from(
            json!({ "action": { "type": "cancel", "cancels": [] }, "nonce": 1, "signature": {} })
                .to_string(),
        );
        let answer = exchange(State(state.clone()), Path(token.clone()), page, order).await;
        assert_eq!(answer.status(), StatusCode::FORBIDDEN, "{name}");
    }

    let off = desk_with(false).await;
    off.core.write().await.exec_mode = crate::config::ExecMode::Live;
    let refused = begin(&off, MARKET, LONG_MS).await.expect_err("no sample");
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(body_of(refused).await["code"], "api_off");
    assert!(off.bots.list().is_empty(), "and no bot was made");
    // a PAPER desk switches the API on for the run, as it does for a bot of the person's
    let paper = desk_with(false).await;
    let started = begin(&paper, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    assert_eq!(
        within!(15_000, 2, bot_orders(&paper, id_of(&started)).await.len()),
        2,
        "it quotes"
    );
}

#[test]
fn a_size_is_cut_to_the_markets_decimals_and_the_desks_stop_is_read_in_its_answers() {
    assert_eq!(size_for(50.0, 10.0, 2), Some((5.0, "5.00".to_string())));
    assert_eq!(
        size_for(50.0, 3_017.4, 4),
        Some((0.0165, "0.0165".to_string()))
    );
    assert_eq!(size_for(50.0, 97_000.0, 5).unwrap().1, "0.00051");
    assert_eq!(size_for(50.0, 97_000.0, 2), None, "nothing is no order");
    assert_eq!(size_for(50.0, 0.0, 2), None);
    // a refusal is told by the rule it names, whatever its words are
    use crate::bot_wall::{Refusal, RULE_OUTSIDE, RULE_STOPPED};
    let stopped = Refusal::new(RULE_STOPPED, "any words: of any day").to_string();
    let stopped = stopped.as_str();
    let one = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [{ "error": stopped }, { "error": stopped }] } } });
    assert!(said_stopped(&one));
    assert!(said_stopped(
        &json!({ "status": "err", "response": stopped })
    ));
    let rests = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [{ "resting": { "oid": 7 } }, { "error": "limit max_position: ..." }, { "resting": { "oid": 9 } }] } } });
    assert!(!said_stopped(&rests));
    assert!(!said_beside(&rests) && !said_beside(&one));
    assert_eq!(resting_in(&rests), vec![7, 9]);
    let beside = Refusal::new(RULE_OUTSIDE, "other words").to_string();
    assert!(said_beside(
        &json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [{ "error": beside }] } } })
    ));
    assert!(said_beside(&json!({ "status": "err", "response": beside })));
    assert!(!said_stopped(
        &json!({ "status": "err", "response": beside })
    ));
    // words alone are no sign: a refusal of another rule that speaks of a person's stop ends nothing
    let talk = "limit max_position: not stopped by a person, and nothing that is not this bot's";
    assert!(!said_stopped(&json!({ "status": "err", "response": talk })));
    assert!(!said_beside(&json!({ "status": "err", "response": talk })));
}

fn to_world(world: BotMode) -> WorldMove {
    WorldMove {
        world: Some(world),
        latency: None,
        tape: None,
        start: None,
        run_in: None,
    }
}

/// The sample keeps its name, and the desk does not know it by its name: with another name in the bots' file it is
/// the sample still, marked on the page and refused a move to LIVE.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn it_keeps_its_name_and_is_known_by_its_number_not_by_its_name() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    let new: bot_name::NewName = serde_json::from_value(json!({ "name": "mine now" })).unwrap();
    let renamed = bot_name::rename(State(state.clone()), Path(id), Json(new)).await;
    assert_eq!(renamed.status(), StatusCode::CONFLICT);
    let said = body_of(renamed).await;
    assert_eq!(said["code"], "sample", "{said}");
    assert_eq!(state.bots.list()[0].name, NAME);

    // the name is changed where no route looks (the bots' file, by hand)
    state
        .bots
        .update(id, |g| g.name = "mine now".into())
        .unwrap();
    assert_eq!(state.bots.list()[0].name, "mine now");
    assert_eq!(mark(&state, id)["coin"], MARKET, "the page still marks it");
    for to in [BotMode::Live, BotMode::Replay] {
        let moved = world_route(State(state.clone()), Path(id), Strict(to_world(to))).await;
        assert_eq!(moved.status(), StatusCode::CONFLICT);
        assert_eq!(body_of(moved).await["code"], "sample");
    }
    assert_eq!(state.bots.list()[0].mode, BotMode::Paper);
    assert!(keeps(&state, id, true, "token").is_some());
    assert!(keeps(&state, id, true, "options").is_some());
}

/// The task looks at its bot before each round. A bot that is not the PAPER bot it made (the world changed where no
/// route looks) gets nothing more of the task: no order and no exit; the journal says so, and it is not started again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn its_task_sends_nothing_once_its_bot_is_not_the_paper_bot_it_made() {
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    assert_eq!(
        within!(15_000, 2, bot_orders(&state, id).await.len()),
        2,
        "it quotes"
    );
    state.bots.update(id, |g| g.mode = BotMode::Live).unwrap();
    assert!(
        within!(20_000, true, run_is_done(&state)),
        "the run is over"
    );
    let told = serde_json::to_string(&refusals_of(id)).unwrap();
    assert!(
        told.contains("sends nothing more, no order and no exit"),
        "{told}"
    );
    assert_eq!(mark(&state, id)["running"], false);
    // it is the sample still (the routes go on guarding it), and it is not started as it is
    let again = begin(&state, MARKET, LONG_MS)
        .await
        .expect_err("not started");
    assert_eq!(again.status(), StatusCode::CONFLICT);
    assert_eq!(body_of(again).await["code"], "sample");
    assert!(!has_running(&state));
    // no exit was asked: an exit is a "stopped" of the bot's own events, read in its world again. Not looked for in the journal
    // above: that one is the whole process's by the bot's number, and the sample of every test here is number 1
    state.bots.update(id, |g| g.mode = BotMode::Paper).unwrap();
    let read = bot_read(
        &state,
        id,
        json!({ "type": "kerfState", "kerfGateway": true }),
    )
    .await;
    let orders = read["flow"]
        .as_array()
        .map_or(0, |all| all.iter().filter(|p| p["kind"] == "order").count());
    assert!(orders >= 2, "the read is of this bot: {read}");
    let events = read["events"].as_array().expect("the bot's events");
    assert!(
        events.iter().all(|e| e["event"] != "stopped"),
        "no exit was asked: {read}"
    );
    // another market ends a run the same way
    let state = desk().await;
    let started = begin(&state, MARKET, LONG_MS)
        .await
        .expect("the sample starts");
    let id = id_of(&started);
    state
        .bots
        .update(id, |g| g.coins = vec!["SOAK2".into()])
        .unwrap();
    assert!(
        within!(20_000, true, run_is_done(&state)),
        "the run is over"
    );
    // what "the PAPER bot it made" is: PAPER, no Chaos, its one market
    let made = state.bots.list()[0].clone();
    let with = |change: fn(&mut BotGrant)| {
        let mut grant = BotGrant {
            coins: vec![MARKET.to_string()],
            ..made.clone()
        };
        change(&mut grant);
        as_made(&grant, MARKET)
    };
    assert!(with(|_| ()));
    assert!(
        with(|g| g.name = "another name".into()),
        "a name is no part of it"
    );
    assert!(!with(|g| g.mode = BotMode::Live));
    assert!(!with(|g| g.mode = BotMode::Replay));
    assert!(!with(|g| g.chaos = true));
    assert!(
        !with(|g| g.coins.clear()),
        "every market is not its one market"
    );
    assert!(!with(|g| g.coins.push("SOAK2".into())));
    assert!(!with(|g| g.coins = vec!["SOAK2".into()]));
}

fn has_running(state: &Shared) -> bool {
    has_run(state) && !run_is_done(state)
}

/// The note of a sample names one bot for ever: its number and the moment it was made. Another bot with that number
/// (a number is given again after a restart) is nobody's sample, and a note without the moment names no bot.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_note_of_a_sample_that_is_gone_names_no_other_bot() {
    for note in 0..2 {
        let state = desk().await;
        let coins = vec![MARKET.to_string()];
        let (theirs, _) = state
            .bots
            .create(NAME, BotMode::Paper, coins, 100.0, 7_000)
            .unwrap();
        let dir = dir_of(&state).unwrap();
        let text = match note {
            0 => json!({ "id": theirs.id, "made_ms": 6_000, "coin": MARKET }),
            _ => json!({ "id": theirs.id, "coin": MARKET }),
        };
        std::fs::write(dir.join(FILE), text.to_string()).unwrap();
        assert_eq!(mark(&state, theirs.id), Value::Null, "{note}");
        assert!(keeps(&state, theirs.id, true, "world").is_none(), "{note}");
        assert!(keeps(&state, theirs.id, true, "name").is_none(), "{note}");
        // and the sample does not take that bot over: its market is the person's bot's
        let refused = begin(&state, MARKET, LONG_MS).await.expect_err("no sample");
        assert_eq!(body_of(refused).await["code"], "market_taken", "{note}");
        assert_eq!(state.bots.list().len(), 1);
    }
}
