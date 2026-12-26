// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::api::{offline_state, router};
use crate::config::Config;
use axum::body::Body;
use axum::extract::Request;
use axum::http::header::{CONTENT_TYPE, COOKIE, HOST, ORIGIN};
use tower::ServiceExt;

fn desk(port: u16) -> (Shared, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("kerf-mcp-{port}-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join("kerf.toml"),
        ..Config::default()
    };
    let state = offline_state(cfg, format!("127.0.0.1:{port}").parse().unwrap());
    (state, dir)
}

/// The session id each test client holds, by its token: a client that was told a session by
/// `initialize` sends it back with everything it asks afterwards (what `rpc` does for the tests
/// that are not about sessions). `rpc_in` names the session itself.
fn held_sessions() -> &'static Mutex<HashMap<String, String>> {
    static HELD: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    HELD.get_or_init(Default::default)
}

async fn rpc(
    state: &Shared,
    token: Option<&str>,
    body: Value,
    origin: Option<&str>,
) -> (StatusCode, Value) {
    let held = token.and_then(|t| held_sessions().lock().unwrap().get(t).cloned());
    let opens = body["method"] == "initialize";
    let (status, answer, given) = rpc_full(state, token, held.as_deref(), body, origin).await;
    if let (true, StatusCode::OK, Some(token), Some(given)) = (opens, status, token, given) {
        held_sessions()
            .lock()
            .unwrap()
            .insert(token.to_string(), given);
    }
    (status, answer)
}

/// One call in the session `session` (none: the client sends no session id at all); the answer's
/// status and body, and the session id the answer named.
async fn rpc_in(
    state: &Shared,
    token: &str,
    session: Option<&str>,
    body: Value,
) -> (StatusCode, Value, Option<String>) {
    rpc_full(state, Some(token), session, body, None).await
}

async fn rpc_full(
    state: &Shared,
    token: Option<&str>,
    session: Option<&str>,
    body: Value,
    origin: Option<&str>,
) -> (StatusCode, Value, Option<String>) {
    let mut request = Request::builder()
        .method("POST")
        .uri(MCP_PATH)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
        .header(CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(origin) = origin {
        request = request.header(ORIGIN, origin);
    }
    if let Some(session) = session {
        request = request.header(SESSION_HEADER, session);
    }
    let response = router(state.clone())
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let given = response
        .headers()
        .get(SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        given,
    )
}

async fn setup(state: &Shared, path: &str, body: Value) -> Value {
    let request = Request::builder()
        .method("POST")
        .uri(path)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
        .header(CONTENT_TYPE, "application/json")
        .header(COOKIE, state.session.cookie_header())
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn call(id: u64, name: &str, arguments: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": arguments } })
}

/// Off by default; on, it takes only its own token, speaks MCP (initialize, tools/list,
/// tools/call), offers the backtest only with the start flag and read-only off, and keeps an
/// audit of every call.
#[tokio::test]
async fn the_mcp_server_takes_its_token_and_reads_the_desk() {
    let (state, dir) = desk(8861);
    let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "test-client", "version": "1.0" } } });
    // off: refused before anything is read
    let (status, body) = rpc(&state, Some("x"), init.clone(), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("MCP is off"));
    // switched on from Setup: a token is made, read-only stays on
    let view = setup(&state, "/api/mcp/config", json!({ "enabled": true })).await;
    assert_eq!(view["data"]["enabled"], true);
    assert_eq!(view["data"]["read_only"], true);
    assert!(view["data"]["token_hint"].as_str().unwrap().ends_with('…'));
    assert_eq!(
        view["data"]["client_config"]["mcpServers"]["kerf"]["args"][0],
        "--mcp"
    );
    // the block names the address this desk listens on, when its config names another one
    let listens = state.addr.to_string();
    let args = &view["data"]["client_config"]["mcpServers"]["kerf"]["args"];
    let named = state.cfg.read().unwrap().bind == listens;
    let said = args
        .as_array()
        .unwrap()
        .iter()
        .any(|a| *a == json!(listens));
    assert_eq!(said, !named, "{args}");
    let token = setup(&state, "/api/mcp/token", json!({})).await["data"]["token"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(token.len(), 64);
    assert!(dir.join(crate::config::MCP_TOKEN_FILE).exists());
    // no token, a wrong token, a web page: refused
    assert_eq!(
        rpc(&state, None, init.clone(), None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        rpc(&state, Some("0".repeat(64).as_str()), init.clone(), None)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        rpc(
            &state,
            Some(&token),
            init.clone(),
            Some("https://evil.example")
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    // initialize answers the client's version and says what this is
    let (status, body) = rpc(&state, Some(&token), init.clone(), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["id"], 1);
    assert_eq!(body["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(body["result"]["serverInfo"]["name"], "kerf");
    let instructions = body["result"]["instructions"].as_str().unwrap();
    assert!(instructions.contains("You can only propose"));
    assert!(instructions.contains("no tool places, changes or cancels an order"));
    // a notification gets no answer
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    assert_eq!(
        rpc(&state, Some(&token), note, None).await.0,
        StatusCode::ACCEPTED
    );
    // seven tools, all read-only; the backtest is not offered
    let list = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" });
    let (_, body) = rpc(&state, Some(&token), list.clone(), None).await;
    let tools = body["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 7);
    assert!(tools
        .iter()
        .all(|t| t["annotations"]["readOnlyHint"] == true));
    assert!(tools.iter().all(|t| t["name"] != "run_script_backtest"));
    // a tool answers the desk's data
    let (_, body) = rpc(
        &state,
        Some(&token),
        call(3, "get_portfolio_risk", json!({})),
        None,
    )
    .await;
    assert_eq!(body["result"]["isError"], false);
    assert_eq!(body["result"]["structuredContent"]["positions"], json!([]));
    assert!(body["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("positions"));
    // a bad argument is the tool's error, readable by the model
    let (_, body) = rpc(
        &state,
        Some(&token),
        call(4, "get_whale_activity", json!({ "limit": 0 })),
        None,
    )
    .await;
    assert_eq!(body["result"]["isError"], true);
    assert!(body["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("limit"));
    // the backtest needs the start flag, then read-only off
    let (_, body) = rpc(
        &state,
        Some(&token),
        call(
            5,
            "run_script_backtest",
            json!({ "source": "x", "coin": "BTC" }),
        ),
        None,
    )
    .await;
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("--mcp-allow-backtest"));
    state.mcp.allow_backtest(true);
    let (_, body) = rpc(
        &state,
        Some(&token),
        call(
            6,
            "run_script_backtest",
            json!({ "source": "x", "coin": "BTC" }),
        ),
        None,
    )
    .await;
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("read-only"));
    setup(&state, "/api/mcp/config", json!({ "read_only": false })).await;
    let (_, body) = rpc(&state, Some(&token), list, None).await;
    // the seven reads, the backtest, the three proposal tools (propose, status, scorecard) and the two
    // that propose a theme or a layout
    assert_eq!(body["result"]["tools"].as_array().unwrap().len(), 13);
    // batches and unknown methods are refused in JSON-RPC's words
    let (status, _) = rpc(&state, Some(&token), json!([init.clone()]), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, body) = rpc(
        &state,
        Some(&token),
        json!({ "jsonrpc": "2.0", "id": 9, "method": "sampling/createMessage" }),
        None,
    )
    .await;
    assert_eq!(body["error"]["code"], -32601);
    // the audit keeps every call but pings and notifications, newest first, with the client
    let view = setup(&state, "/api/mcp/config", json!({})).await;
    let audit = view["data"]["audit"].as_array().unwrap();
    assert!(audit.len() >= 7, "{audit:?}");
    assert_eq!(audit.last().unwrap()["method"], "initialize");
    assert!(audit
        .iter()
        .any(|row| row["tool"] == "get_portfolio_risk" && row["ok"] == true));
    assert!(audit
        .iter()
        .any(|row| row["tool"] == "get_whale_activity" && row["ok"] == false));
    assert!(audit.iter().all(|row| row["client"] == "test-client"));
    assert_eq!(view["data"]["clients"][0]["name"], "test-client");
    assert!(
        std::fs::read_to_string(dir.join(AUDIT_FILE))
            .unwrap()
            .lines()
            .count()
            >= 7
    );
    // a rotated token: the old one is refused at once
    setup(&state, "/api/mcp/rotate-token", json!({})).await;
    assert_eq!(
        rpc(&state, Some(&token), init, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Read-only turns the proposal tools off (not listed, a call answers why); with it off an agent
/// can propose, and the proposal waits: nothing of the MCP endpoint decides it. A refusal names
/// its limit, and every call is in the audit file.
#[tokio::test]
async fn read_only_turns_the_proposal_tools_off_and_a_proposal_only_waits() {
    let (state, dir) = desk(8864);
    state.mcp.configure(Some(true), None).unwrap();
    let token = state.mcp.token().unwrap();
    let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "agent-under-test", "version": "1" } } });
    rpc(&state, Some(&token), init, None).await;
    let list = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" });
    let names = |body: &Value| -> Vec<String> {
        body["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect()
    };
    // read-only: not listed, and a call answers the reason
    let (_, body) = rpc(&state, Some(&token), list.clone(), None).await;
    assert!(!names(&body).iter().any(|n| n.contains("propos")));
    let args = json!({ "coin": "SOAK0", "side": "buy", "size_usd": 20, "reason": "test" });
    let (_, refused) = rpc(
        &state,
        Some(&token),
        call(3, "propose_order", args.clone()),
        None,
    )
    .await;
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("read-only"),
        "{refused}"
    );
    let (_, refused) = rpc(
        &state,
        Some(&token),
        call(4, "get_proposals", json!({})),
        None,
    )
    .await;
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("read-only"),
        "{refused}"
    );
    assert_eq!(
        state
            .core
            .read()
            .await
            .request(crate::core::ApiRequest::Proposal(
                crate::core::ProposalOp::View { finished: 5 }
            ))
            .await
            .unwrap()["pending"],
        json!([])
    );

    // read-only off: listed, the proposal tool is not a read, the other one is
    state.mcp.configure(None, Some(false)).unwrap();
    let (_, body) = rpc(&state, Some(&token), list.clone(), None).await;
    assert!(
        names(&body).iter().any(|n| n == "propose_order")
            && names(&body).iter().any(|n| n == "get_proposals")
    );
    let tools = body["result"]["tools"].as_array().unwrap();
    let hint = |name: &str| {
        tools.iter().find(|t| t["name"] == name).unwrap()["annotations"]["readOnlyHint"].clone()
    };
    assert_eq!(hint("propose_order"), false);
    assert_eq!(hint("get_proposals"), true);
    // the scorecard is a read, closed like the others, and says it does not trade
    assert_eq!(hint("get_agent_scorecard"), true);
    let card = tools
        .iter()
        .find(|t| t["name"] == "get_agent_scorecard")
        .unwrap();
    assert_eq!(card["inputSchema"]["additionalProperties"], false);
    assert!(card["description"]
        .as_str()
        .unwrap()
        .contains("does not trade"));
    assert!(
        card["inputSchema"]["properties"].get("agent").is_none(),
        "no way to ask for another agent's row"
    );
    assert_eq!(hint("get_portfolio_risk"), true);
    let schema = &tools.iter().find(|t| t["name"] == "propose_order").unwrap()["inputSchema"];
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["required"], json!(["coin", "side", "size_usd"]));
    // it proposes: pending, nothing started, and the answer says so
    let (_, answer) = rpc(
        &state,
        Some(&token),
        call(5, "propose_order", args.clone()),
        None,
    )
    .await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let made = &answer["result"]["structuredContent"];
    assert_eq!(made["status"], "pending");
    assert!(made["proposal_id"].as_str().unwrap().starts_with("pr-"));
    assert!(made["note"].as_str().unwrap().contains("not placed"));
    let queue = state
        .core
        .read()
        .await
        .request(crate::core::ApiRequest::Proposal(
            crate::core::ProposalOp::View { finished: 5 },
        ))
        .await
        .unwrap();
    assert_eq!(queue["pending"][0]["id"], made["proposal_id"]);
    assert_eq!(queue["pending"][0]["client"], "agent-under-test");
    assert_eq!(queue["pending"][0]["source"], "mcp");
    // a bad argument and an unknown one are the tool's error; a limit names itself
    for (n, bad, word) in [
        (
            6,
            json!({ "coin": "SOAK0", "side": "long", "size_usd": 20 }),
            "side",
        ),
        (7, json!({ "coin": "SOAK0", "side": "buy" }), "size_usd"),
        (
            8,
            json!({ "coin": "SOAK0", "side": "buy", "size_usd": 20, "leverage": 5 }),
            "unknown argument",
        ),
        (
            9,
            json!({ "coin": "SOAK0", "side": "buy", "size_usd": 20, "ttl_seconds": 2 }),
            "ttl_seconds",
        ),
        (
            10,
            json!({ "coin": "SOAK2", "side": "buy", "size_usd": 400 }),
            "limit_per_proposal",
        ),
        (
            11,
            json!({ "coin": "SOAK0", "side": "buy", "size_usd": 20 }),
            "limit_one_per_market",
        ),
    ] {
        let (_, answer) = rpc(&state, Some(&token), call(n, "propose_order", bad), None).await;
        assert_eq!(answer["result"]["isError"], true, "{answer}");
        assert!(
            answer["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(word),
            "{answer}"
        );
    }
    // what the agent reads of its own proposals is status only
    let (_, mine) = rpc(
        &state,
        Some(&token),
        call(12, "get_proposals", json!({})),
        None,
    )
    .await;
    let rows = mine["result"]["structuredContent"]["proposals"]
        .as_array()
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "pending");
    // read-only back on: the tools go, the queue stays as it was
    state.mcp.configure(None, Some(true)).unwrap();
    let (_, body) = rpc(&state, Some(&token), list, None).await;
    assert!(!names(&body).iter().any(|n| n.contains("propos")));
    let (_, refused) = rpc(&state, Some(&token), call(13, "propose_order", args), None).await;
    assert!(refused["error"]["message"]
        .as_str()
        .unwrap()
        .contains("read-only"));
    // the audit file has every call, the refusals with their reasons
    let text = std::fs::read_to_string(dir.join(AUDIT_FILE)).unwrap();
    let rows: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let proposes: Vec<&Value> = rows
        .iter()
        .filter(|r| r["tool"] == "propose_order")
        .collect();
    assert!(proposes.len() >= 8, "{text}");
    assert!(proposes
        .iter()
        .any(|r| r["ok"] == true && r["client"] == "agent-under-test"));
    assert!(proposes.iter().any(|r| r["ok"] == false
        && r["error"]
            .as_str()
            .is_some_and(|e| e.contains("limit_per_proposal"))));
    assert!(proposes
        .iter()
        .any(|r| r["ok"] == false && r["error"].as_str().is_some_and(|e| e.contains("read-only"))));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The stdio bridge against a desk listening on a real socket: each line in, one line out, the
/// token from the file.
#[tokio::test]
async fn the_stdio_bridge_reaches_a_listening_desk() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (state, dir) = desk(addr.port());
    state.mcp.configure(Some(true), None).unwrap();
    let token = crate::config::load_mcp_token(&dir).unwrap();
    let app = router(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });
    let line = r#"{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"bridge-test","version":"0"}}}"#;
    let mut bridge = crate::mcp_stdio::Bridge::default();
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some(&token), line, &mut bridge)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(answer["id"], "a");
    assert!(
        bridge.session().is_some(),
        "the desk named the bridge's session"
    );
    assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
    let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some(&token), list, &mut bridge)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(answer["result"]["tools"].as_array().unwrap().len(), 7);
    // the call came by stdio, under the name the bridge's client gave in its own initialize
    assert!(state
        .mcp
        .audit_rows()
        .iter()
        .all(|r| r.transport == "stdio" && r.client == "bridge-test"));
    // a wrong token: the desk's refusal, in the request's name
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some("bad"), list, &mut bridge)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(answer["id"], 2);
    assert!(answer["error"]["message"]
        .as_str()
        .unwrap()
        .contains("unauthorized"));
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Hostile requests to `/mcp`: random JSON, wrong types, unknown methods and tools, odd ids,
/// oversized and missing arguments. Every one is answered - JSON-RPC shaped, or 202 / 4xx - and
/// none crashes the desk or leaves it unable to answer the next.
#[tokio::test]
async fn fuzz_mcp_requests_are_always_answered() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    let (state, dir) = desk(8863);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    state.mcp.allow_backtest(true);
    let token = state.mcp.token().unwrap();
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let methods = [
        "initialize",
        "ping",
        "tools/list",
        "tools/call",
        "resources/list",
        "completion/complete",
        "notifications/initialized",
        "logging/setLevel",
        "",
        "tools/call/x",
    ];
    let tools: Vec<&str> = crate::mcp_tools::TOOLS
        .iter()
        .map(|t| t.name)
        .chain(["nope", ""])
        .collect();
    let values = [
        json!(null),
        json!(true),
        json!(-1),
        json!(1e308),
        json!("BTC"),
        json!("NOPE"),
        json!(""),
        json!([]),
        json!({}),
        json!("x".repeat(5_000)),
        json!(0),
        json!(30),
        json!([1, 2, 3]),
        json!({"a": {"b": {"c": [null]}}}),
    ];
    for i in 0..(60 * scale) {
        let mut args = serde_json::Map::new();
        for _ in 0..next() % 5 {
            let keys = [
                "coin",
                "levels",
                "minutes",
                "bucket",
                "limit",
                "min_usd",
                "range",
                "source",
                "interval",
                "bars",
                "inputs",
                "config",
                "zzz",
                "side",
                "size_usd",
                "method",
                "limit_price",
                "stop_price",
                "reason",
                "ttl_seconds",
                "id",
            ];
            let key = keys[(next() % keys.len() as u64) as usize];
            args.insert(
                key.into(),
                values[(next() % values.len() as u64) as usize].clone(),
            );
        }
        let body = match next() % 8 {
            0 => json!("not an object"),
            1 => json!([{"jsonrpc": "2.0", "id": i, "method": "ping"}]),
            2 => json!({"jsonrpc": "1.0", "id": i, "method": "ping"}),
            3 => {
                json!({"jsonrpc": "2.0", "method": methods[(next() % methods.len() as u64) as usize]})
            }
            4 => {
                json!({"jsonrpc": "2.0", "id": values[(next() % values.len() as u64) as usize], "method": "tools/list"})
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": i,
                "method": methods[(next() % methods.len() as u64) as usize],
                "params": { "name": tools[(next() % tools.len() as u64) as usize], "arguments": Value::Object(args) },
            }),
        };
        let (status, answer) = rpc(&state, Some(&token), body.clone(), None).await;
        assert!(
            status.is_success() || status.is_client_error(),
            "{status} for {body}"
        );
        if status == StatusCode::OK {
            assert_eq!(answer["jsonrpc"], "2.0", "{body} -> {answer}");
            assert!(
                answer.get("result").is_some() != answer.get("error").is_some(),
                "{answer}"
            );
        }
    }
    // still answering
    let (status, body) = rpc(
        &state,
        Some(&token),
        json!({"jsonrpc": "2.0", "id": "end", "method": "ping"}),
        None,
    )
    .await;
    assert_eq!((status, body["id"].clone()), (StatusCode::OK, json!("end")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn versions_are_negotiated() {
    assert_eq!(negotiate(Some("2024-11-05")), "2024-11-05");
    assert_eq!(negotiate(Some("2099-01-01")), PROTOCOL_VERSIONS[0]);
    assert_eq!(negotiate(None), PROTOCOL_VERSIONS[0]);
}

// ---- 1.2.3 B4: an agent's name belongs to its session, not to the transport

fn initialize_as(id: u64, name: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "initialize",
        "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": name, "version": "1" } } })
}

/// A client that initializes: the session id the desk named.
async fn open_session(state: &Shared, token: &str, name: &str) -> String {
    let (status, body, given) = rpc_in(state, token, None, initialize_as(1, name)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    given.expect("initialize answers with Mcp-Session-Id")
}

fn propose_call(id: u64, coin: &str) -> Value {
    call(
        id,
        "propose_order",
        json!({ "coin": coin, "side": "buy", "size_usd": 20, "reason": "session test" }),
    )
}

async fn queue_clients(state: &Shared) -> Vec<(String, String)> {
    let queue = state
        .core
        .read()
        .await
        .request(crate::core::ApiRequest::Proposal(
            crate::core::ProposalOp::View { finished: 5 },
        ))
        .await
        .unwrap();
    queue["pending"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            (
                p["coin"].as_str().unwrap().to_string(),
                p["client"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

/// Two agents over HTTP, the one that initialized last must not take the other's name: each
/// request is attributed to the session it carries - in the queue, in the audit, in the
/// scorecard and in the agent's own reads.
#[tokio::test]
async fn two_agents_over_http_are_told_apart_by_their_sessions() {
    let (state, dir) = desk(8866);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    let one = open_session(&state, &token, "agent-one").await;
    let two = open_session(&state, &token, "agent-two").await;
    assert_ne!(one, two);
    assert!(one.len() >= 32 && one.chars().all(|c| c.is_ascii_hexdigit()));
    // agent-two initialized last; interleaved calls are still each their own
    for (n, (session, coin)) in [(&one, "SOAK0"), (&two, "SOAK2"), (&one, "SOAK4")]
        .into_iter()
        .enumerate()
    {
        let (_, answer, _) = rpc_in(
            &state,
            &token,
            Some(session),
            propose_call(10 + n as u64, coin),
        )
        .await;
        assert_eq!(answer["result"]["isError"], false, "{answer}");
    }
    let mut queue = queue_clients(&state).await;
    queue.sort();
    assert_eq!(
        queue,
        [
            ("SOAK0".to_string(), "agent-one".to_string()),
            ("SOAK2".to_string(), "agent-two".to_string()),
            ("SOAK4".to_string(), "agent-one".to_string()),
        ]
    );
    // what an agent reads is its own
    for (session, wanted) in [(&one, 2), (&two, 1)] {
        let (_, answer, _) = rpc_in(
            &state,
            &token,
            Some(session),
            call(20, "get_proposals", json!({})),
        )
        .await;
        let rows = answer["result"]["structuredContent"]["proposals"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(rows, wanted, "{answer}");
    }
    let (_, answer, _) = rpc_in(
        &state,
        &token,
        Some(&one),
        call(21, "get_agent_scorecard", json!({ "range": "all" })),
    )
    .await;
    let card = &answer["result"]["structuredContent"];
    assert_eq!(card["agent"], "mcp:agent-one", "{answer}");
    assert_eq!(card["rows"].as_array().unwrap().len(), 1);
    assert_eq!(card["rows"][0]["counts"]["proposed"], 2);
    // the page's scorecard has one row for each, with their own counts
    let all = state
        .core
        .read()
        .await
        .request(crate::core::ApiRequest::Proposal(
            crate::core::ProposalOp::Scorecard {
                range: "all".into(),
                mode: None,
            },
        ))
        .await
        .unwrap();
    let proposed = |label: &str| -> u64 {
        all["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["label"] == label)
            .unwrap_or_else(|| panic!("no row {label}: {all}"))["counts"]["proposed"]
            .as_u64()
            .unwrap()
    };
    assert_eq!(
        (proposed("mcp:agent-one"), proposed("mcp:agent-two")),
        (2, 1)
    );
    // the audit file names the session's client on every call
    let text = std::fs::read_to_string(dir.join(AUDIT_FILE)).unwrap();
    let rows: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let by_coin = |coin: &str| -> Vec<String> {
        rows.iter()
            .filter(|r| r["tool"] == "propose_order" && r["args"].as_str().unwrap().contains(coin))
            .map(|r| r["client"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(by_coin("SOAK0"), ["agent-one"]);
    assert_eq!(by_coin("SOAK2"), ["agent-two"]);
    assert_eq!(by_coin("SOAK4"), ["agent-one"]);
    // Setup's list of clients seen has both, and the sessions are what holds the names
    let names: Vec<String> = state.mcp.clients().into_iter().map(|c| c.name).collect();
    assert!(names.contains(&"agent-one".to_string()) && names.contains(&"agent-two".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}

/// An id the desk does not know (made up, expired, or from before the desk started) answers 404 so
/// the client initializes again; a client that sends no id still works but under a name of its own,
/// never another agent's; the table is bounded; the name a client gives is cleaned and bounded.
#[tokio::test]
async fn an_unknown_or_expired_session_answers_404_and_a_client_without_one_is_named_apart() {
    let (state, dir) = desk(8867);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    // an id nobody was given: every kind of request is told to start again
    let made_up = "0123456789abcdef0123456789abcdef";
    for body in [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        propose_call(3, "SOAK0"),
    ] {
        let (status, answer, given) = rpc_in(&state, &token, Some(made_up), body.clone()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}: {answer}");
        assert!(given.is_none());
        assert!(
            answer["error"]["message"]
                .as_str()
                .unwrap()
                .contains("initialize again"),
            "{answer}"
        );
    }
    assert!(queue_clients(&state).await.is_empty(), "nothing was taken");
    // a session that is used stays; one nobody used for too long is gone
    let session = open_session(&state, &token, "expiring").await;
    let list = json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" });
    assert_eq!(
        rpc_in(&state, &token, Some(&session), list.clone()).await.0,
        StatusCode::OK
    );
    state.mcp.age_sessions(SESSION_IDLE_MS + 1);
    let (status, _, _) = rpc_in(&state, &token, Some(&session), list.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "idle for too long");
    // the client initializes again, as the transport says, and carries on under its own name
    let again = open_session(&state, &token, "expiring").await;
    assert_ne!(again, session);
    let (_, answer, _) = rpc_in(&state, &token, Some(&again), propose_call(5, "SOAK0")).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    // initialize ignores an id it is given: it always opens a new session
    let (status, _, fresh) = rpc_in(
        &state,
        &token,
        Some(made_up),
        initialize_as(6, "reconnecting"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(fresh.is_some_and(|f| f != made_up));
    // no id at all: still served, and named so that it is nobody else's
    let (status, answer, _) = rpc_in(&state, &token, None, propose_call(7, "SOAK2")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let queue = queue_clients(&state).await;
    assert!(
        queue.contains(&("SOAK2".to_string(), NO_SESSION_NAME.to_string())),
        "{queue:?}"
    );
    assert!(queue.contains(&("SOAK0".to_string(), "expiring".to_string())));
    let text = std::fs::read_to_string(dir.join(AUDIT_FILE)).unwrap();
    assert!(text
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .any(|r| r["tool"] == "propose_order" && r["client"] == NO_SESSION_NAME));
    // the table is bounded: the one unused longest goes, never more than the cap
    for n in 0..(SESSIONS_KEPT + 6) {
        open_session(&state, &token, &format!("client-{n}")).await;
    }
    assert_eq!(state.mcp.session_count(), SESSIONS_KEPT);
    // a name is cleaned and bounded: no control or invisible characters, at most 40 characters
    let evil = "x\u{202E}evil\nname with a very long tail that goes on and on and on and on";
    let session = open_session(&state, &token, evil).await;
    let (_, answer, _) = rpc_in(&state, &token, Some(&session), propose_call(8, "SOAK4")).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let queue = queue_clients(&state).await;
    let (_, shown) = queue.iter().find(|(coin, _)| coin == "SOAK4").unwrap();
    assert!(shown.chars().count() <= 40, "{shown}");
    assert!(!shown.chars().any(|c| c.is_control() || c == '\u{202E}'));
    assert!(state
        .mcp
        .clients()
        .iter()
        .all(|c| c.name.chars().count() <= 40 && !c.name.chars().any(|c| c.is_control())));
    // no clientInfo at all: it is named unknown, not left empty
    let (_, _, bare) = rpc_in(
        &state,
        &token,
        None,
        json!({ "jsonrpc": "2.0", "id": 9, "method": "initialize", "params": {} }),
    )
    .await;
    let bare = bare.unwrap();
    let (_, answer, _) = rpc_in(&state, &token, Some(&bare), propose_call(10, "SOAK6")).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    assert!(queue_clients(&state)
        .await
        .contains(&("SOAK6".to_string(), "unknown".to_string())));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The clock of the sessions is an argument, not a sleep: idle time, use that keeps one alive, and
/// the bound that drops the one unused longest.
#[test]
fn sessions_expire_when_idle_are_kept_alive_by_use_and_the_table_is_bounded() {
    let dir = std::env::temp_dir().join(format!("kerf-mcp-clock-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let runtime = McpRuntime::open(&dir);
    let (id, name) = runtime.open_session("a", 1_000);
    assert_eq!(name, "a");
    // exactly at the limit it is alive, and the use is what the next expiry counts from
    assert_eq!(
        runtime
            .session_name(&id, 1_000 + SESSION_IDLE_MS)
            .as_deref(),
        Some("a")
    );
    assert_eq!(
        runtime
            .session_name(&id, 1_000 + 2 * SESSION_IDLE_MS)
            .as_deref(),
        Some("a"),
        "used at 1000 + limit, so alive another limit on"
    );
    assert_eq!(
        runtime.session_name(&id, 1_000 + 4 * SESSION_IDLE_MS + 1),
        None,
        "idle for more than the limit"
    );
    assert_eq!(
        runtime.session_name(&id, 1_000 + 4 * SESSION_IDLE_MS + 2),
        None
    );
    assert_eq!(runtime.session_count(), 0, "an expired one is dropped");
    // the table: the 65th takes the place of the one unused longest, a used one survives
    let (first, _) = runtime.open_session("first", 10);
    let mut others = Vec::new();
    for n in 1..SESSIONS_KEPT {
        others.push(runtime.open_session(&format!("c{n}"), 10 + n as u64).0);
    }
    assert_eq!(runtime.session_count(), SESSIONS_KEPT);
    assert!(runtime.session_name(&first, 5_000).is_some(), "used lately");
    let (newest, _) = runtime.open_session("newest", 6_000);
    assert_eq!(runtime.session_count(), SESSIONS_KEPT);
    assert!(runtime.session_name(&first, 6_001).is_some());
    assert!(runtime.session_name(&newest, 6_001).is_some());
    assert!(
        runtime.session_name(&others[0], 6_001).is_none(),
        "the one unused longest went"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// MCP's switches tell the desk whether an agent may propose, which is what the kill switches ask.
#[tokio::test]
async fn the_mcp_switches_say_whether_an_agent_may_propose() {
    let (state, dir) = desk(8868);
    let flags = state.ext.flags.clone();
    assert!(!flags.agents_may_propose());
    state.mcp.configure(Some(true), None).unwrap();
    assert!(!flags.agents_may_propose(), "read-only is still on");
    state.mcp.configure(None, Some(false)).unwrap();
    assert!(flags.agents_may_propose());
    state.mcp.configure(None, Some(true)).unwrap();
    assert!(!flags.agents_may_propose());
    state.mcp.configure(None, Some(false)).unwrap();
    state.mcp.configure(Some(false), None).unwrap();
    assert!(!flags.agents_may_propose(), "MCP off");
    // `--mcp-server` turns MCP on for the run, whatever was saved
    state.mcp.configure(None, Some(false)).unwrap();
    state.mcp.force_on().unwrap();
    assert!(flags.agents_may_propose());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Each stdio bridge is one client and so one session: two bridges are told apart, interleaved,
/// by the names their clients gave; a desk that forgot their sessions (it expired them) is
/// answered once more by the bridge opening a new one from the client's own `initialize`.
#[tokio::test]
async fn each_bridge_is_one_session_and_a_forgotten_session_is_opened_again() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (state, dir) = desk(addr.port());
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = crate::config::load_mcp_token(&dir).unwrap();
    let app = router(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app.into_make_service())
            .await
            .unwrap();
    });
    let say = |bridge: &mut crate::mcp_stdio::Bridge, line: Value| {
        let token = token.clone();
        let line = line.to_string();
        // the answer comes back with the bridge: its session changes as the desk answers
        let mut taken = std::mem::take(bridge);
        async move {
            let answer = crate::mcp_stdio::relay(addr, Some(&token), &line, &mut taken).await;
            (taken, answer)
        }
    };
    let mut one = crate::mcp_stdio::Bridge::default();
    let mut two = crate::mcp_stdio::Bridge::default();
    for (bridge, name) in [(&mut one, "bridge-one"), (&mut two, "bridge-two")] {
        let (back, answer) = say(bridge, initialize_as(1, name)).await;
        *bridge = back;
        assert!(answer.is_some());
        assert!(bridge.session().is_some());
    }
    assert_ne!(one.session(), two.session());
    // interleaved: the bridge that initialized last does not name the other's calls
    for (bridge, coin) in [(&mut one, "SOAK0"), (&mut two, "SOAK2")] {
        let (back, answer) = say(bridge, propose_call(2, coin)).await;
        *bridge = back;
        let answer: Value = serde_json::from_str(&answer.unwrap()).unwrap();
        assert_eq!(answer["result"]["isError"], false, "{answer}");
    }
    let mut queue = queue_clients(&state).await;
    queue.sort();
    assert_eq!(
        queue,
        [
            ("SOAK0".to_string(), "bridge-one".to_string()),
            ("SOAK2".to_string(), "bridge-two".to_string()),
        ]
    );
    // the desk forgets every session; the bridges' clients never notice
    let (before_one, before_two) = (
        one.session().unwrap().to_string(),
        two.session().unwrap().to_string(),
    );
    state.mcp.age_sessions(SESSION_IDLE_MS + 1);
    for (bridge, coin) in [(&mut two, "SOAK4"), (&mut one, "SOAK6")] {
        let (back, answer) = say(bridge, propose_call(3, coin)).await;
        *bridge = back;
        let answer: Value = serde_json::from_str(&answer.unwrap()).unwrap();
        assert_eq!(answer["result"]["isError"], false, "{answer}");
    }
    assert_ne!(one.session().unwrap(), before_one);
    assert_ne!(two.session().unwrap(), before_two);
    let mut queue = queue_clients(&state).await;
    queue.sort();
    assert_eq!(
        queue,
        [
            ("SOAK0".to_string(), "bridge-one".to_string()),
            ("SOAK2".to_string(), "bridge-two".to_string()),
            ("SOAK4".to_string(), "bridge-two".to_string()),
            ("SOAK6".to_string(), "bridge-one".to_string()),
        ]
    );
    assert!(state
        .mcp
        .audit_rows()
        .iter()
        .filter(|r| r.method == "tools/call")
        .all(|r| r.transport == "stdio" && r.client.starts_with("bridge-")));
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[path = "mcp_look_tests.rs"]
mod look;
