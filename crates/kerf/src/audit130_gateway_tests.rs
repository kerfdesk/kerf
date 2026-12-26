// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0 (ff6826d): proofs that need the gateway's own routes. A child module of `hl_compat`.

use super::*;
use crate::bot_wall::Limits;

async fn desk() -> Shared {
    let dir = std::env::temp_dir().join(format!("kerf-a130-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = crate::config::Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap())
}

async fn within(
    ms: u64,
    state: &Shared,
    grant: &BotGrant,
    wanted: (usize, usize),
) -> (usize, usize) {
    let until = Instant::now() + Duration::from_millis(ms);
    loop {
        let now = held_now(state, grant)
            .await
            .unwrap_or((usize::MAX, usize::MAX));
        if now == wanted || Instant::now() > until {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// F-07 on the route itself. A bot in PAPER on a PAPER desk (its world is the desk's own core) starts a smart_maker.
/// While the work quotes, `POST /api/bots/:id/world` refuses the move: the bot holds a resting order. PAUSE BOTS
/// pulls the quote; now the same route moves the bot (here to LIVE: the route is the same one in every direction),
/// and the work stays at work in the world the bot left: RESUME BOTS, and its order is back there. The dangerous
/// direction is LIVE -> PAPER or REPLAY: the order that comes back is on the exchange
/// (`core::audit130_tests::f07_a_work_with_its_quote_pulled_outlives_the_move_of_its_bot_out_of_live`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f07_the_move_lets_a_bot_go_while_its_work_is_at_work_in_the_world_it_leaves() {
    let state = desk().await;
    let none = Limits {
        max_orders_min: 0,
        ..Default::default()
    };
    let (grant, _token) = state
        .bots
        .create_with("mm", BotMode::Paper, Vec::new(), 0.0, none, 1)
        .unwrap();
    let grant = state
        .bots
        .set_world(grant.id, None, Some(crate::bots::Latency::None))
        .unwrap()
        .unwrap();
    let act = |action: Value| {
        let (state, grant) = (state.clone(), grant.clone());
        async move {
            asked(
                &state,
                ApiRequest::BotAction {
                    grant,
                    action,
                    cap_usd: NO_CAP,
                    request: None,
                },
            )
            .await
        }
    };
    let go = |to: BotMode| {
        let state = state.clone();
        let id = grant.id;
        async move {
            let to = WorldMove {
                world: Some(to),
                latency: None,
                tape: None,
                start: None,
                run_in: None,
            };
            world_route(State(state), Path(id), Strict(to))
                .await
                .status()
        }
    };
    // the work, from the desk's first book on
    let mut started = Value::Null;
    for n in 0..100 {
        started = act(json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": format!("a130-{n}"), "a": 0,
            "side": "buy", "size": "5" }))
        .await
        .unwrap();
        if started["status"] == "ok" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(started["status"], "ok", "{started}");
    assert_eq!(
        within(5_000, &state, &grant, (1, 0)).await,
        (1, 0),
        "the work quotes"
    );
    assert_eq!(
        go(BotMode::Live).await,
        StatusCode::CONFLICT,
        "a bot with a resting order is not moved"
    );
    asked(&state, ApiRequest::ExtPause { paused: true })
        .await
        .expect("PAUSE BOTS");
    assert_eq!(
        within(5_000, &state, &grant, (0, 0)).await,
        (0, 0),
        "PAUSE BOTS pulls the quote"
    );
    let moved = go(BotMode::Live).await;
    let now = state
        .bots
        .list()
        .into_iter()
        .find(|g| g.id == grant.id)
        .unwrap();
    asked(&state, ApiRequest::ExtPause { paused: false })
        .await
        .expect("RESUME BOTS");
    // what the bot holds in the world it left, read as the token it had there
    let left = within(5_000, &state, &grant, (1, 0)).await;
    assert!(
        moved == StatusCode::CONFLICT || left == (0, 0),
        "the move was answered {moved} and the token is {:?} now; in the world it left the bot's work is at work: after RESUME BOTS it holds {} resting order(s) there",
        now.mode,
        left.0
    );
}

/// F-08. The same route reads what the bot holds with `openOrders` and `clearinghouseState` that name no dex, and a
/// read with no dex is the main dex alone (`core_bots.rs`, `dex_of` / `on_dex`): a position and a resting order on a
/// HIP-3 market are not seen. A bot long on xyz:SOAK1 with an order resting there is moved "with nothing left
/// behind". (LIVE -> PAPER: the position and the order stay on the exchange, and the desk no longer watches the
/// bot's daily loss, silence or hours there: `bot_watch` looks at the tokens of the desk's own world.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f08_the_move_does_not_see_what_the_bot_holds_on_a_hip3_market() {
    let state = desk().await;
    let none = Limits {
        max_orders_min: 0,
        max_price_bps: 0.0,
        ..Default::default()
    };
    let (grant, _token) = state
        .bots
        .create_with("hip3", BotMode::Paper, Vec::new(), 0.0, none, 1)
        .unwrap();
    let grant = state
        .bots
        .set_world(grant.id, None, Some(crate::bots::Latency::None))
        .unwrap()
        .unwrap();
    let act = |action: Value| {
        let (state, grant) = (state.clone(), grant.clone());
        async move {
            asked(
                &state,
                ApiRequest::BotAction {
                    grant,
                    action,
                    cap_usd: NO_CAP,
                    request: None,
                },
            )
            .await
        }
    };
    let ask = |body: Value| {
        let (state, grant) = (state.clone(), grant.clone());
        async move {
            asked(&state, ApiRequest::BotInfo { grant, body })
                .await
                .unwrap()
        }
    };
    let order = |buy: bool, px: &str, tif: &str| {
        json!({ "type": "order", "grouping": "na", "orders": [{ "a": 110_001, "b": buy, "p": px, "s": "2", "r": false,
            "t": { "limit": { "tif": tif } } }] })
    };
    // a position (an IOC through the book) and an order that rests far under it, from the desk's first book of the market on
    let mut taken = Value::Null;
    for _ in 0..100 {
        taken = act(order(true, "1000", "Ioc")).await.unwrap();
        if taken.to_string().contains("filled") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        taken.to_string().contains("filled"),
        "a position on xyz:SOAK1: {taken}"
    );
    let rests = act(order(true, "8", "Gtc")).await.unwrap(); // xyz:SOAK1 trades near 17.3
    assert!(rests.to_string().contains("resting"), "{rests}");
    let all = ask(json!({ "type": "clearinghouseState", "user": "0x0", "dex": "ALL_DEXES" })).await;
    let held: Vec<String> = all["assetPositions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            format!(
                "{} {}",
                p["position"]["coin"].as_str().unwrap_or(""),
                p["position"]["szi"].as_str().unwrap_or("")
            )
        })
        .collect();
    let orders = ask(json!({ "type": "openOrders", "user": "0x0", "dex": "ALL_DEXES" })).await;
    assert_eq!(
        (held.len(), orders.as_array().map_or(0, Vec::len)),
        (1, 1),
        "{held:?} {orders}"
    );
    let seen = held_now(&state, &grant).await.unwrap();
    let to = WorldMove {
        world: Some(BotMode::Live),
        latency: None,
        tape: None,
        start: None,
        run_in: None,
    };
    let moved = world_route(State(state.clone()), Path(grant.id), Strict(to))
        .await
        .status();
    assert!(
        moved == StatusCode::CONFLICT,
        "the bot holds {held:?} and {} resting order there; the move read (orders, positions) = {seen:?} and was answered {moved}",
        orders.as_array().map_or(0, Vec::len)
    );
    // new markets and Chaos ask the same: they are refused with the market's name and the button to press
    for change in [json!({ "coins": ["xyz:SOAK1"] }), json!({ "chaos": true })] {
        let asked_for = Strict(serde_json::from_value(change.clone()).unwrap());
        let answer = options(State(state.clone()), Path(grant.id), asked_for).await;
        assert_eq!(answer.status(), StatusCode::CONFLICT, "{change}");
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 16)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        for word in [
            "world_not_empty",
            "xyz:SOAK1",
            "1 resting order",
            "Stop and close",
        ] {
            assert!(text.contains(word), "{change}: {word} in {text}");
        }
    }
}

/// F-12. "The token is in this answer and nowhere else, and only once" (`create`), "the token never leaves the desk"
/// (`bots::mask_path`, which nothing calls). A PAPER bot of a LIVE desk is passed on to the sandbox at
/// `http://<sandbox>/hl/<token>/exchange`; when the sandbox does not answer (it is starting, it timed out, it ended:
/// finding 3 ends it with one request), the refusal carries the HTTP client's error, and reqwest writes the
/// address it asked into its errors. `journal_answer` keeps the refusal in the bot's journal, which the Bots page
/// shows and copies ("Copies the journal as the desk wrote it"): the whole token is in it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f12_the_token_of_a_bot_is_written_into_its_journal_when_the_sandbox_does_not_answer() {
    // a port nobody listens on: the sandbox that does not answer
    let port = {
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        held.local_addr().unwrap().port()
    };
    let mut state = desk().await;
    std::sync::Arc::get_mut(&mut state)
        .expect("only this test holds it")
        .sandbox = crate::sandbox::Sandbox::at(
        format!("127.0.0.1:{port}"),
        "0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        None,
    );
    state.core.write().await.exec_mode = crate::config::ExecMode::Live;
    let (grant, token) = state
        .bots
        .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
        .unwrap();
    let request = json!({ "nonce": 1, "signature": {}, "action": { "type": "order", "grouping": "na",
        "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
    let answer = exchange(
        State(state.clone()),
        Path(token.clone()),
        HeaderMap::new(),
        Bytes::from(request.to_string()),
    )
    .await;
    assert_eq!(
        answer.status(),
        StatusCode::BAD_GATEWAY,
        "the sandbox does not answer"
    );
    let journal = serde_json::to_string(&refusals_of(grant.id)).unwrap();
    assert!(
        !journal.contains(&token),
        "the bot's journal, as the Bots page shows and copies it, holds the whole token: {}",
        journal.replace(&token, "<THE WHOLE TOKEN>")
    );
    // nor is it, or the hash it is known by, in the answer or in anything the Bots page reads
    let body = |r: Response| async {
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 22).await.unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    };
    let said = body(answer).await;
    let page = body(super::state_route(State(state.clone())).await).await;
    for (what, text) in [("the answer", &said), ("the Bots page", &page)] {
        for secret in [&token, &grant.token_sha256] {
            assert!(
                !text.contains(secret.as_str()),
                "{what} holds the token or its hash"
            );
        }
    }
    assert!(
        page.contains("sandbox"),
        "the refusal is in the page's journal: {page}"
    );
    // an address of the gateway in any words is masked, a transaction's hash is not
    let hash = format!("0x{}", "ab".repeat(32));
    let line = format!("asked http://127.0.0.1:1/hl/{token}/info, {token}; {hash}");
    let shown = crate::bots::mask_tokens(&line);
    assert!(
        !shown.contains(&token) && shown.contains(&hash) && shown.contains("/info"),
        "{shown}"
    );
}

/// F-03 at the gateway's own doors: the numbers of the envelope (`nonce`, `expiresAfter`, `vaultAddress`), of a new
/// bot and of its options. None of them ends the desk: after each the bot is answered as before, and an order goes
/// through or is refused in words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f03_no_number_at_the_gateways_doors_ends_the_desk() {
    let state = desk().await;
    let none = Limits {
        max_orders_min: 0,
        ..Default::default()
    };
    let (grant, token) = state
        .bots
        .create_with("mm", BotMode::Paper, Vec::new(), 0.0, none, 1)
        .unwrap();
    state
        .bots
        .set_world(grant.id, None, Some(crate::bots::Latency::None))
        .unwrap();
    let send = |body: Value| {
        let (state, token) = (state.clone(), token.clone());
        async move {
            loop {
                let bytes = Bytes::from(body.to_string());
                let (state, token) = (State(state.clone()), Path(token.clone()));
                let answer = exchange(state, token, HeaderMap::new(), bytes).await;
                let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20)
                    .await
                    .unwrap();
                let answer = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                // the bots' request rate is one for the process: another test's bot of this number
                if answer["code"] != "rate_limited" {
                    return answer;
                }
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
        }
    };
    let alive = || async {
        let ask = json!({ "type": "clearinghouseState", "user": format!("0x{}", "a".repeat(40)) });
        asked(
            &state,
            ApiRequest::BotInfo {
                grant: grant.clone(),
                body: ask,
            },
        )
        .await
        .is_ok_and(|v| v["marginSummary"].is_object())
    };
    assert!(alive().await, "the desk answers to begin with");
    let numbers = [
        json!(0),
        json!(-1),
        json!(1),
        json!(u64::MAX),
        json!(i64::MIN),
        json!(4_294_967_296u64),
        json!(1e300),
        json!(-1e300),
        json!(1e28),
        json!(1e-30),
        json!("79228162514264337593543950335"),
    ];
    let order = json!({ "a": 0, "b": true, "p": "9.5", "s": "2", "r": false, "t": { "limit": { "tif": "Gtc" } } });
    let action = json!({ "type": "order", "grouping": "na", "orders": [order] });
    for (n, value) in numbers.iter().enumerate() {
        for field in ["nonce", "expiresAfter", "vaultAddress"] {
            let mut body = json!({ "action": action, "nonce": 1_000 + n, "signature": { "r": "0x0", "s": "0x0", "v": 27 } });
            body[field] = value.clone();
            let answer = send(body).await;
            assert!(answer["status"].is_string(), "{field} = {value}: {answer}");
            assert!(alive().await, "{field} = {value}");
        }
    }
    // a bot's limits: what the page may write, then an order and a look under them
    let fields = [
        "max_position_usd",
        "max_total_usd",
        "max_day_loss_usd",
        "capital_usd",
        "max_price_bps",
        "max_orders_min",
        "silence_s",
        "max_order_usd",
    ];
    for (n, value) in numbers.iter().enumerate() {
        for field in fields {
            let mut limits = serde_json::Map::new();
            limits.insert(field.to_string(), value.clone());
            let change = BotOptions {
                max_leverage: None,
                strip_builder: None,
                max_order_usd: None,
                limits: Some(limits),
                chaos: None,
                ack_host_risk: None,
                coins: None,
            };
            let answer = options(State(state.clone()), Path(grant.id), Strict(change)).await;
            let taken = answer.status().is_success();
            let answer = send(json!({ "action": action, "nonce": 1_000_000 + n * 100 + field.len(), "signature": {} })).await;
            assert!(answer["status"].is_string(), "{field} = {value}: {answer}");
            tokio::time::sleep(Duration::from_millis(15)).await;
            assert!(alive().await, "{field} = {value} (taken: {taken})");
            let new: Result<NewBot, _> =
                serde_json::from_value(json!({ "name": "x", "limits": { field: value } }));
            if let Ok(new) = new {
                let made = create(State(state.clone()), Strict(new)).await;
                assert!(!made.status().is_server_error(), "{field} = {value}");
            }
        }
    }
    // the desk's second passes with the last of them in force
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    assert!(alive().await);
}
