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

async fn rpc(
    state: &Shared,
    token: Option<&str>,
    body: Value,
    origin: Option<&str>,
) -> (StatusCode, Value) {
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
    let response = router(state.clone())
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 22)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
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
    assert!(body["result"]["instructions"]
        .as_str()
        .unwrap()
        .contains("No tool places"));
    // a notification gets no answer
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    assert_eq!(
        rpc(&state, Some(&token), note, None).await.0,
        StatusCode::ACCEPTED
    );
    // five tools, all read-only; the backtest is not offered
    let list = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" });
    let (_, body) = rpc(&state, Some(&token), list.clone(), None).await;
    let tools = body["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 5);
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
    assert_eq!(body["result"]["tools"].as_array().unwrap().len(), 6);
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
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some(&token), line)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(answer["id"], "a");
    assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
    let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some(&token), list)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(answer["result"]["tools"].as_array().unwrap().len(), 5);
    // the call came by stdio
    assert!(state
        .mcp
        .audit_rows()
        .iter()
        .all(|r| r.transport == "stdio"));
    // a wrong token: the desk's refusal, in the request's name
    let answer: Value = serde_json::from_str(
        &crate::mcp_stdio::relay(addr, Some("bad"), list)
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
            let key = [
                "coin", "levels", "minutes", "bucket", "limit", "min_usd", "range", "source",
                "interval", "bars", "inputs", "config", "zzz",
            ][(next() % 13) as usize];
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
