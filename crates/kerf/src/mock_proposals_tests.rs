// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The proposal queue against the mock exchange over real sockets, in LIVE mode: what an agent
//! may and may not do with every switch on, the confirm that sends the same order a hand would
//! (method by method), a proposal that ran out of time, LIVE never confirming by itself, and the
//! fills that find their proposal. The desk's own page (the routes behind the browser session) and
//! the MCP endpoint run over the very core the mock is talking to. Nothing reaches a real exchange.

use super::*;
use crate::api::{AppState, Shared};
use crate::core::mock_chaos_tests::{desk_on, stop};
use crate::core::mock_exchange_tests::{book_ask_is, wait_for, LiveDesk};
use crate::mock_exchange::{MockExchange, MockRequest, PERP_COIN};
use axum::body::Body;
use axum::extract::Request;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, HOST};
use axum::http::StatusCode;
use tower::ServiceExt;

const PORT: u16 = 8972;

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The desk's page and MCP endpoint over the core of `desk` (which stays the test's, to read its
/// state and to stop it).
fn wire(desk: &LiveDesk) -> Shared {
    let cfg = Config {
        path: desk.dir.join("kerf.toml"),
        ..Config::default()
    };
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let handle = CoreHandle {
        tx: desk.handle.tx.clone(),
        network: desk.handle.network,
        exec_mode: desk.handle.exec_mode,
        requested_mode: desk.handle.requested_mode,
        live_blockers: Vec::new(),
        copy: desk.handle.copy.clone(),
        epoch: desk.handle.epoch.clone(),
        task: None,
    };
    let (ui, _) = broadcast::channel(16);
    Arc::new(AppState::new(
        cfg,
        handle,
        ui,
        ext,
        format!("127.0.0.1:{PORT}").parse().unwrap(),
    ))
}

/// The MCP session id each client holds, by its token: a client sends back the id its `initialize`
/// was answered with, and what it proposes carries the name that session gave.
fn mcp_sessions() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static HELD: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    HELD.get_or_init(Default::default)
}

async fn send(
    state: &Shared,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Value,
) -> (StatusCode, Value) {
    let (status, body, _) = send_full(state, method, path, headers, body).await;
    (status, body)
}

/// `send`, and the MCP session id the answer named.
async fn send_full(
    state: &Shared,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Value,
) -> (StatusCode, Value, Option<String>) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, format!("127.0.0.1:{PORT}"))
        .header(CONTENT_TYPE, "application/json");
    for (name, value) in headers {
        request = request.header(*name, value.as_str());
    }
    let response = crate::api::router(state.clone())
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let session = response
        .headers()
        .get(crate::mcp::SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        session,
    )
}

/// A request of the desk's own page: it carries the browser session.
async fn page(state: &Shared, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    send(
        state,
        method,
        path,
        &[(COOKIE.as_str(), state.session.cookie_header())],
        body,
    )
    .await
}

/// A tool call of an MCP client with `token`.
async fn tool(state: &Shared, token: &str, name: &str, arguments: Value) -> Value {
    let mut headers = vec![(AUTHORIZATION.as_str(), format!("Bearer {token}"))];
    if let Some(session) = mcp_sessions().lock().unwrap().get(token) {
        headers.push((crate::mcp::SESSION_HEADER, session.clone()));
    }
    let (status, answer) = send(
        state,
        "POST",
        "/mcp",
        &headers,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": arguments } }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

fn orders_at_the_exchange(mock: &MockExchange) -> Vec<MockRequest> {
    mock.requests()
        .into_iter()
        .filter(|r| r.kind() == "order")
        .collect()
}

/// An order of the account, without the client order id that differs from one to the next.
fn shape(request: &MockRequest) -> Value {
    let mut order = request.action["orders"][0].clone();
    order.as_object_mut().unwrap().remove("c");
    json!({
        "order": order,
        "grouping": request.action["grouping"],
        "builder": request.action["builder"],
    })
}

async fn the_next_order(mock: &MockExchange, seen: usize, what: &str) -> MockRequest {
    wait_for(what, || {
        let orders = orders_at_the_exchange(mock);
        async move { (orders.len() > seen).then(|| orders[seen].clone()) }
    })
    .await
}

/// The desk's own state says the task is over (what the exchange holds says only that the
/// cancel arrived there: a new order is refused while the desk still has the task working).
async fn task_over(desk: &LiveDesk, id: u32) {
    desk.state_where("the task over in the desk's state", |s| {
        s["chases"].as_array().is_some_and(|tasks| {
            tasks.iter().any(|c| {
                c["id"] == id && matches!(c["phase"].as_str(), Some("canceled" | "done" | "failed"))
            })
        })
    })
    .await;
}

async fn desk_holds_no_order(desk: &LiveDesk) {
    desk.state_where("no open order in the desk's state", |s| {
        s["orders"]
            .as_array()
            .is_some_and(|orders| orders.iter().all(|o| o["coin"] != PERP_COIN))
    })
    .await;
}

/// The desk itself shows the order (the mock having it is not enough: the acknowledgement may still
/// be on its way, and a cancel by price would find no order of the desk's).
async fn desk_holds_an_order(desk: &LiveDesk) {
    desk.state_where("an open order in the desk's state", |s| {
        s["orders"]
            .as_array()
            .is_some_and(|orders| orders.iter().any(|o| o["coin"] == PERP_COIN))
    })
    .await;
}

async fn nothing_rests(mock: &MockExchange) {
    wait_for("no order of the account resting", || {
        let none = mock.orders().iter().all(|o| o.coin != PERP_COIN);
        async move { none.then_some(()) }
    })
    .await;
}

/// The agent's `propose_order` through MCP: the proposal's id.
async fn proposed(state: &Shared, token: &str, arguments: Value) -> String {
    let answer = tool(state, token, "propose_order", arguments).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let result = &answer["result"]["structuredContent"];
    assert_eq!(result["status"], "pending", "{answer}");
    result["proposal_id"].as_str().unwrap().to_string()
}

/// The desk's own page confirms.
async fn confirmed(state: &Shared, id: &str) -> Value {
    let (status, body) = page(
        state,
        "POST",
        &format!("/api/proposals/{id}/confirm"),
        json!({ "double": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["data"]["status"], "executed", "{body}");
    body["data"].clone()
}

fn smart_maker_form(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: default_max_chase(),
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: None,
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

/// With every switch on - MCP on, read-only off, the automation API's token, the PAPER
/// auto-confirm setting - an agent's proposal puts nothing on the exchange, and neither does any
/// token: only the desk's own page confirms, and then exactly one order goes out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn proposals_reach_the_exchange_only_through_the_desk_page() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let mcp_token = state.mcp.token().unwrap();
    let ext_token = hl_core::random_hex(32);
    *state.ext.token.write().unwrap() = Some(ext_token.clone());
    state
        .ext
        .flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let (status, set) = page(
        &state,
        "POST",
        "/api/proposals/settings",
        json!({ "auto_confirm_paper": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{set}");
    assert_eq!(set["data"]["auto_confirm_paper"], true);

    let id = proposed(
        &state,
        &mcp_token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "method": "smart_maker", "reason": "the book leans bid" }),
    )
    .await;
    let waiting = desk
        .state_where("the proposal in the desk's state", |s| {
            s["proposals"]["pending"][0]["id"] == id.as_str()
        })
        .await;
    assert_eq!(waiting["proposals"]["mode"], "live");
    assert_eq!(
        waiting["proposals"]["auto_confirm_active"], false,
        "LIVE: never"
    );
    assert_eq!(
        waiting["proposals"]["pending"][0]["reason"],
        "the book leans bid"
    );
    assert!(waiting["chases"].as_array().unwrap().is_empty());
    assert!(
        orders_at_the_exchange(&mock).is_empty(),
        "proposed, not placed"
    );

    // nothing of an agent decides it: the MCP token, the Trade token of the automation API,
    // a wrong session, no session
    let confirm = format!("/api/proposals/{id}/confirm");
    let reject = format!("/api/proposals/{id}/reject");
    let bearers = [
        vec![(AUTHORIZATION.as_str(), format!("Bearer {mcp_token}"))],
        vec![(AUTHORIZATION.as_str(), format!("Bearer {ext_token}"))],
        vec![(COOKIE.as_str(), "kerf_ui_8972=0000".to_string())],
        vec![],
    ];
    for headers in &bearers {
        for path in [
            &confirm,
            &reject,
            &"/api/proposals".to_string(),
            &"/api/proposals/settings".to_string(),
        ] {
            let method = if path == "/api/proposals" {
                "GET"
            } else {
                "POST"
            };
            let (status, body) =
                send(&state, method, path, headers, json!({ "double": true })).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{path} {headers:?}: {body}"
            );
        }
    }
    // the automation API has no way in at all
    for path in [
        format!("/api/ext/v1/proposals/{id}/confirm"),
        "/api/ext/v1/proposals".to_string(),
    ] {
        let (status, body) = send(
            &state,
            "POST",
            &path,
            &[(AUTHORIZATION.as_str(), format!("Bearer {ext_token}"))],
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}: {body}");
    }
    // MCP itself offers no tool that decides: the proposal tools only add and read
    let (_, list) = send(
        &state,
        "POST",
        "/mcp",
        &[(AUTHORIZATION.as_str(), format!("Bearer {mcp_token}"))],
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"propose_order") && names.contains(&"get_proposals"));
    assert!(!names
        .iter()
        .any(|n| n.contains("confirm") || n.contains("approve")));
    let seen = tool(&state, &mcp_token, "get_proposals", json!({ "id": id })).await;
    assert_eq!(
        seen["result"]["structuredContent"]["proposals"][0]["status"],
        "pending"
    );
    // it is still waiting and the exchange has seen nothing
    let still = desk
        .state_where("the proposal still waiting", |s| {
            s["proposals"]["pending"][0]["id"] == id.as_str()
        })
        .await;
    assert!(still["chases"].as_array().unwrap().is_empty());
    assert_eq!(still["session"]["orders_sent"], 0);
    assert!(orders_at_the_exchange(&mock).is_empty());

    // the person confirms on the page: one order, and the agent can read what became of it
    let done = confirmed(&state, &id).await;
    let task = done["execution"]["task_id"].as_u64().unwrap();
    let order = the_next_order(&mock, 0, "the confirmed proposal's order").await;
    let wire_order = &order.action["orders"][0];
    assert_eq!(wire_order["b"], true);
    assert_eq!(wire_order["r"], false);
    assert_eq!(
        wire_order["t"]["limit"]["tif"], "Alo",
        "a passive order: {wire_order}"
    );
    assert_eq!(orders_at_the_exchange(&mock).len(), 1);
    let seen = tool(&state, &mcp_token, "get_proposals", json!({ "id": id })).await;
    let row = &seen["result"]["structuredContent"]["proposals"][0];
    assert_eq!(row["status"], "executed");
    assert_eq!(row["decided_by"], "desk");
    assert_eq!(row["task_id"], task);
    // the same proposal cannot be sent twice
    let (status, again) = page(&state, "POST", &confirm, json!({ "double": true })).await;
    assert_eq!(status, StatusCode::CONFLICT, "{again}");
    assert_eq!(again["code"], "not_pending");
    assert_eq!(orders_at_the_exchange(&mock).len(), 1);
    // the audit file has the whole story, MCP's own rows and the proposal's
    let text = std::fs::read_to_string(desk.dir.join(crate::mcp::AUDIT_FILE)).unwrap();
    let rows: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    for method in [
        "proposal/created",
        "proposal/confirmed",
        "proposal/executed",
    ] {
        assert!(
            rows.iter()
                .any(|r| r["method"] == method && r["args"].as_str().unwrap().contains(&id)),
            "{method} in {text}"
        );
    }
    assert!(rows
        .iter()
        .any(|r| r["tool"] == "propose_order" && r["method"] == "tools/call"));
    assert!(!text.contains(&mcp_token) && !text.contains(&ext_token));
    stop(desk).await;
}

/// A confirmed proposal is the order the form would send, method by method: the same fields at
/// the exchange (asset, side, price, size, reduce-only, time in force, builder fee), whichever
/// route started it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_confirmed_proposal_is_the_order_a_hand_would_send() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    // limits wide enough for a position's worth
    page(
        &state,
        "POST",
        "/api/proposals/settings",
        json!({ "max_usd_per_hour": 5_000 }),
    )
    .await;

    // Smart Maker
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "method": "smart_maker" }),
    )
    .await;
    let done = confirmed(&state, &id).await;
    let by_proposal = the_next_order(&mock, 0, "the Smart Maker proposal's order").await;
    let task = done["execution"]["task_id"].as_u64().unwrap() as u32;
    desk.handle
        .request(ApiRequest::ChaseCancel { id: task })
        .await
        .unwrap();
    task_over(&desk, task).await;
    nothing_rests(&mock).await;
    desk.handle
        .request(ApiRequest::ChaseStart(smart_maker_form(PERP_COIN, 20.0)))
        .await
        .unwrap();
    let by_hand = the_next_order(&mock, 1, "the same Smart Maker by hand").await;
    assert_eq!(shape(&by_proposal), shape(&by_hand));
    assert_eq!(by_proposal.action["orders"][0]["t"]["limit"]["tif"], "Alo");
    // a manual order has no proposal; the proposal's own fills are its alone
    desk.handle
        .request(ApiRequest::ChaseCancel { id: task + 1 })
        .await
        .unwrap();
    task_over(&desk, task + 1).await;
    nothing_rests(&mock).await;

    // limit (the 1-click path: it is locked until the person unlocks it, and the page says so)
    mock.set_book(
        PERP_COIN,
        &[("40.000", "5"), ("39.990", "5")],
        &[("40.060", "1"), ("40.070", "5")],
    );
    book_ask_is(&desk, PERP_COIN, 40.06).await;
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "method": "limit", "limit_price": 39.995 }),
    )
    .await;
    let locked = desk
        .state_where("the lock named on the proposal", |s| {
            s["proposals"]["pending"][0]["warnings"][0]
                .as_str()
                .is_some_and(|w| w.contains("1-click trading is locked"))
        })
        .await;
    assert_eq!(locked["one_click"], false);
    let (status, refused) = page(
        &state,
        "POST",
        &format!("/api/proposals/{id}/confirm"),
        json!({ "double": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "refused");
    assert!(
        refused["error"].as_str().unwrap().contains("1-click"),
        "{refused}"
    );
    assert_eq!(
        orders_at_the_exchange(&mock).len(),
        2,
        "the refusal sent nothing"
    );
    desk.handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "method": "limit", "limit_price": 39.995 }),
    )
    .await;
    confirmed(&state, &id).await;
    let by_proposal = the_next_order(&mock, 2, "the limit proposal's order").await;
    desk_holds_an_order(&desk).await;
    desk.handle
        .request(ApiRequest::OneClickCancelLevel {
            coin: PERP_COIN.into(),
            px: 39.995,
        })
        .await
        .unwrap();
    desk_holds_no_order(&desk).await;
    nothing_rests(&mock).await;
    desk.handle
        .request(ApiRequest::OneClickOrder {
            coin: PERP_COIN.into(),
            is_buy: true,
            px: 39.995,
            usd: 20.0,
            reduce_only: false,
        })
        .await
        .unwrap();
    let by_hand = the_next_order(&mock, 3, "the same limit order by hand").await;
    desk_holds_an_order(&desk).await;
    assert_eq!(shape(&by_proposal), shape(&by_hand));
    desk.handle
        .request(ApiRequest::OneClickCancelLevel {
            coin: PERP_COIN.into(),
            px: 39.995,
        })
        .await
        .unwrap();
    desk_holds_no_order(&desk).await;
    nothing_rests(&mock).await;

    // CHASE EXIT of a long
    desk.handle
        .request(ApiRequest::CopyOrder(CopyOrderParams {
            coin: PERP_COIN.into(),
            is_buy: true,
            reduce_sz: 0.0,
            open_sz: 2.0,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "test order".into(),
        }))
        .await
        .unwrap();
    wait_for("the long of 2", || {
        let now = mock.position(PERP_COIN);
        async move { (now == d("2")).then_some(()) }
    })
    .await;
    desk.state_where("the desk's long", |s| {
        s["positions"]
            .as_array()
            .is_some_and(|p| p.iter().any(|p| p["coin"] == PERP_COIN && p["szi"] == "2"))
    })
    .await;
    mock.set_book(
        PERP_COIN,
        &[("40.000", "5"), ("39.990", "5")],
        &[("40.060", "1"), ("40.070", "5")],
    );
    book_ask_is(&desk, PERP_COIN, 40.06).await;
    let seen = orders_at_the_exchange(&mock).len();
    // on the wrong side there is nothing to close: refused where the agent can read it
    let wrong = tool(
        &state,
        &token,
        "propose_order",
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 80, "method": "chase_exit" }),
    )
    .await;
    assert_eq!(wrong["result"]["isError"], true);
    assert!(wrong["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .starts_with("no_position: "));
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "sell", "size_usd": 80, "method": "chase_exit" }),
    )
    .await;
    let done = confirmed(&state, &id).await;
    let by_proposal = the_next_order(&mock, seen, "the CHASE EXIT proposal's order").await;
    let exit = done["execution"]["task_id"].as_u64().unwrap() as u32;
    desk.handle
        .request(ApiRequest::ChaseCancel { id: exit })
        .await
        .unwrap();
    task_over(&desk, exit).await;
    nothing_rests(&mock).await;
    desk.handle
        .request(ApiRequest::ChaseExit(ChaseExitParams {
            coin: PERP_COIN.into(),
            fraction: 1.0,
            max_chase_bps: None,
        }))
        .await
        .unwrap();
    let by_hand = the_next_order(&mock, seen + 1, "the same CHASE EXIT by hand").await;
    assert_eq!(shape(&by_proposal), shape(&by_hand));
    assert_eq!(by_proposal.action["orders"][0]["r"], true, "reduce-only");
    assert_eq!(by_proposal.action["orders"][0]["b"], false);
    stop(desk).await;
}

/// A close is proposed for the dollars of the position, and more is bought before the confirm and before the account is
/// read again: the confirm closes the dollars of the card, not the share they were of the position before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_proposed_close_takes_its_dollars_also_right_after_another_entry() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    let buy = |size: f64| {
        let body = json!({ "coin": PERP_COIN, "is_buy": true, "size": size });
        ApiRequest::MarketOrder(serde_json::from_value(body).unwrap())
    };
    let exchange = &mock;
    let holds = |size: &'static str| {
        wait_for("the long at the exchange", move || {
            let now = exchange.position(PERP_COIN);
            async move { (now == d(size)).then_some(()) }
        })
    };
    desk.handle.request(buy(2.0)).await.unwrap();
    holds("2").await;
    desk.state_where("the desk's long", |s| {
        s["positions"]
            .as_array()
            .is_some_and(|p| p.iter().any(|p| p["coin"] == PERP_COIN && p["szi"] == "2"))
    })
    .await;
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "sell", "size_usd": 80, "method": "chase_exit" }),
    )
    .await;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    tokio::time::sleep(Duration::from_millis(500)).await;
    desk.handle.request(buy(2.0)).await.unwrap();
    holds("4").await;
    desk.state_where("both fills heard", |s| {
        s["exec_log"].as_array().is_some_and(|all| {
            all.iter().filter(|e| e["kind"] == "fill").count() >= mock.fills().len()
        })
    })
    .await;
    let seen = orders_at_the_exchange(&mock).len();
    confirmed(&state, &id).await;
    let close = the_next_order(&mock, seen, "the close of the card").await;
    let size: f64 = close.action["orders"][0]["s"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        (1.9..2.1).contains(&size),
        "80 dollars are 2 of the 4 held, not {size}"
    );
    stop(desk).await;
}

/// A proposal that ran out of time is not sent, by a confirm or by anything else.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_proposal_sends_nothing_when_confirmed() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "ttl_seconds": 5 }),
    )
    .await;
    desk.state_where("the proposal waiting", |s| {
        s["proposals"]["pending"][0]["id"] == id.as_str()
    })
    .await;
    // the queue's clock runs on past its time
    desk.handle
        .request(ApiRequest::Proposal(ProposalOp::Clock(6_000)))
        .await
        .unwrap();
    let (status, answer) = page(
        &state,
        "POST",
        &format!("/api/proposals/{id}/confirm"),
        json!({ "double": true }),
    )
    .await;
    assert_eq!(status, StatusCode::GONE, "{answer}");
    assert_eq!(answer["code"], "expired");
    let after = desk
        .state_where("the proposal expired in the desk's state", |s| {
            s["proposals"]["finished"][0]["status"] == "expired"
        })
        .await;
    assert_eq!(after["proposals"]["pending"], json!([]));
    assert!(after["chases"].as_array().unwrap().is_empty());
    assert!(orders_at_the_exchange(&mock).is_empty(), "nothing was sent");
    let seen = tool(&state, &token, "get_proposals", json!({})).await;
    assert_eq!(
        seen["result"]["structuredContent"]["proposals"][0]["status"],
        "expired"
    );
    // the audit file says it expired
    let text = std::fs::read_to_string(desk.dir.join(crate::mcp::AUDIT_FILE)).unwrap();
    assert!(text.contains("proposal/expired"), "{text}");
    stop(desk).await;
}

/// LIVE never confirms by itself: with the PAPER auto-confirm switched on, a proposal in a LIVE
/// desk waits for a person, the page says the auto-confirm is not active, and the exchange sees
/// nothing however long it waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_live_desk_never_confirms_by_itself() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    page(
        &state,
        "POST",
        "/api/proposals/settings",
        json!({ "auto_confirm_paper": true }),
    )
    .await;
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20 }),
    )
    .await;
    // several of the core's ticks later it is where it was
    let waiting = desk
        .state_where("the proposal waiting in a LIVE desk", |s| {
            s["proposals"]["pending"][0]["id"] == id.as_str()
                && s["proposals"]["seq"].as_u64().is_some()
        })
        .await;
    assert_eq!(waiting["proposals"]["auto_confirm_active"], false);
    assert_eq!(waiting["proposals"]["settings"]["auto_confirm_paper"], true);
    let seq = waiting["proposals"]["seq"].as_u64().unwrap();
    desk.state_where("a later push of the same queue", |s| {
        s["now"].as_u64().unwrap_or(0) > waiting["now"].as_u64().unwrap_or(0) + 600
    })
    .await;
    let later = desk.state();
    assert_eq!(later["proposals"]["pending"][0]["status"], "pending");
    assert_eq!(later["proposals"]["seq"].as_u64().unwrap(), seq);
    assert!(orders_at_the_exchange(&mock).is_empty());
    assert!(later["chases"].as_array().unwrap().is_empty());
    stop(desk).await;
}

/// The fills of a confirmed proposal's order are counted on it, and the log file keeps them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fills_of_a_confirmed_proposal_find_it() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "reason": "fills" }),
    )
    .await;
    let done = confirmed(&state, &id).await;
    let task = done["execution"]["task_id"].as_u64().unwrap();
    assert_eq!(done["execution"]["fill_owner"], format!("engine#{task}"));
    assert!(
        done["mid_at_proposal"].as_f64().is_some() && done["mid_at_decision"].as_f64().is_some()
    );
    the_next_order(&mock, 0, "the order of the proposal").await;
    // another trader sells into the resting bid: the mock fills it
    mock.taker(PERP_COIN, false, "39.9", "5");
    let counted = desk
        .state_where("the fill on the proposal", |s| {
            s["proposals"]["finished"][0]["fills"]["count"]
                .as_u64()
                .is_some_and(|n| n > 0)
        })
        .await;
    let fills = &counted["proposals"]["finished"][0]["fills"];
    assert!(fills["usd"].as_f64().unwrap() > 0.0);
    assert!(fills["avg_px"].as_f64().is_some());
    // the state carries the totals; the fill-by-fill list is on the route
    assert_eq!(fills["list"], json!([]));
    let (status, listed) = page(&state, "GET", "/api/proposals?finished=5", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let list = &listed["data"]["finished"][0]["fills"]["list"];
    assert_eq!(list[0]["owner"], format!("engine#{task}"));
    assert_eq!(list[0]["maker"], true);
    // what the exchange says it charged is what the proposal says
    let charged: f64 = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN)
        .map(|f| f.fee_usd().to_string().parse::<f64>().unwrap())
        .sum();
    assert!(
        (fills["fee_usd"].as_f64().unwrap() - charged).abs() < 1e-6,
        "{fills} against {charged}"
    );
    stop(desk).await;
}

#[path = "mock_scorecard_tests.rs"]
mod scorecard_tests;
