// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The two tools that propose a look (`propose_theme`, `propose_layout`) over the MCP endpoint and
//! the desk page's routes that decide them: who is offered them, what is refused at the call, what
//! a person's apply writes, and what no token of MCP can reach.

use super::*;
use crate::theme::{backup_in, path_in};

/// A desk whose core knows its config folder: the theme, the layouts and the proposals' files are
/// written there, in a folder of the test's own.
fn desk(port: u16) -> (Shared, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("kerf-mcp-look-{port}-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join("kerf.toml"),
        ..Config::default()
    };
    let state = crate::api::offline_state_in(cfg, format!("127.0.0.1:{port}").parse().unwrap());
    (state, dir)
}

async fn page(
    state: &Shared,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
        .header(CONTENT_TYPE, "application/json");
    for (name, value) in headers {
        request = request.header(*name, value.as_str());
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

fn session(state: &Shared) -> Vec<(&'static str, String)> {
    vec![("cookie", state.session.cookie_header())]
}

fn initialize(name: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": name, "version": "1" } } })
}

fn nord() -> Value {
    json!({
        "name": "Nord",
        "colors": { "canvas": "#0e1117", "accent": "#88c0d0", "bid": "#a5bf8e", "ask": "#d48d92" },
        "shape": { "gap_px": 4 }
    })
}

fn layout() -> Value {
    json!({
        "v": 2,
        "tab": "smart",
        "workspace": {
            "root": { "type": "split", "children": [{ "type": "panel", "id": "p1" }, { "type": "panel", "id": "p2" }] },
            "panels": { "p1": { "kind": "chart" }, "p2": { "kind": "order" } }
        }
    })
}

async fn names(state: &Shared, token: &str) -> Vec<String> {
    let (_, body) = rpc(
        state,
        Some(token),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        None,
    )
    .await;
    body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

async fn waiting_looks(state: &Shared) -> usize {
    let (_, view) = page(
        state,
        "GET",
        "/api/proposals?finished=5",
        &session(state),
        json!({}),
    )
    .await;
    view["data"]["looks"]["pending"].as_array().unwrap().len()
}

/// Offered only when proposals are on at all (read-only off) and the switch for looks is on; the
/// switch is on unless a person turned it off, and turning it off leaves the order tools alone.
#[tokio::test]
async fn the_look_tools_are_offered_with_proposals_and_their_own_switch() {
    let (state, dir) = desk(8871);
    state.mcp.configure(Some(true), None).unwrap();
    let token = state.mcp.token().unwrap();
    rpc(&state, Some(&token), initialize("look-agent"), None).await;
    // read-only is on: neither tool is listed, and a call is told why
    let listed = names(&state, &token).await;
    assert!(!listed
        .iter()
        .any(|n| n == "propose_theme" || n == "propose_layout"));
    for (tool, args) in [
        ("propose_theme", json!({ "theme": nord() })),
        ("propose_layout", json!({ "layout": layout() })),
    ] {
        let (_, refused) = rpc(&state, Some(&token), call(3, tool, args), None).await;
        let why = refused["error"]["message"].as_str().unwrap();
        assert!(
            why.contains("read-only") && why.contains("theme or a layout"),
            "{refused}"
        );
    }
    assert_eq!(waiting_looks(&state).await, 0);

    // proposals on: both are listed, and they say they are not reads
    state.mcp.configure(None, Some(false)).unwrap();
    let (_, body) = rpc(
        &state,
        Some(&token),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        None,
    )
    .await;
    let tools = body["result"]["tools"].as_array().unwrap();
    for tool in ["propose_theme", "propose_layout"] {
        let t = tools.iter().find(|t| t["name"] == tool).expect(tool);
        assert_eq!(t["annotations"]["readOnlyHint"], false);
        assert_eq!(t["annotations"]["destructiveHint"], false);
        assert_eq!(t["inputSchema"]["additionalProperties"], false);
        assert!(
            t["description"]
                .as_str()
                .unwrap()
                .contains("is not an order")
                || t["description"].as_str().unwrap().contains("not an order")
        );
    }
    // the theme's own schema is closed too: no key but the theme file's
    let theme_schema = &tools.iter().find(|t| t["name"] == "propose_theme").unwrap()["inputSchema"]
        ["properties"]["theme"];
    assert_eq!(theme_schema["additionalProperties"], false);
    let keys: Vec<&str> = theme_schema["properties"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    for key in [
        "name",
        "author",
        "colors",
        "chart",
        "fonts",
        "shape",
        "borders",
        "panels",
        "background",
        "effects",
    ] {
        assert!(keys.contains(&key), "{key}");
    }
    assert_eq!(keys.len(), 10);
    assert_eq!(
        theme_schema["properties"]["shape"]["additionalProperties"],
        false
    );

    // the person says no to looks and keeps the orders
    state.mcp.configure_all(None, None, Some(false)).unwrap();
    let listed = names(&state, &token).await;
    assert!(!listed
        .iter()
        .any(|n| n == "propose_theme" || n == "propose_layout"));
    assert!(
        listed.iter().any(|n| n == "propose_order") && listed.iter().any(|n| n == "get_proposals")
    );
    let (_, refused) = rpc(
        &state,
        Some(&token),
        call(4, "propose_theme", json!({ "theme": nord() })),
        None,
    )
    .await;
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("May propose themes and layouts"),
        "{refused}"
    );
    assert!(state.ext.flags.agents_may_propose(), "orders are still on");
    assert_eq!(waiting_looks(&state).await, 0);
    let (_, view) = page(&state, "GET", "/api/mcp", &session(&state), json!({})).await;
    assert_eq!(view["data"]["propose_look"], false);
    let tool = view["data"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "propose_theme")
        .unwrap()
        .clone();
    assert_eq!(tool["enabled"], false);
    // back on, from Setup's own route
    let answer = setup(&state, "/api/mcp/config", json!({ "propose_look": true })).await;
    assert_eq!(answer["data"]["propose_look"], true);
    assert!(names(&state, &token)
        .await
        .iter()
        .any(|n| n == "propose_theme"));
    // and read-only back on takes them away whatever that switch says
    state.mcp.configure(None, Some(true)).unwrap();
    assert!(!names(&state, &token)
        .await
        .iter()
        .any(|n| n == "propose_theme"));
    // the saved switches are read back after a restart
    state.mcp.configure(None, Some(false)).unwrap();
    state.mcp.configure_all(None, None, Some(false)).unwrap();
    let reopened = McpRuntime::open(&dir);
    assert!(!reopened.settings().propose_look);
    assert!(!reopened.settings().read_only);
    let _ = std::fs::remove_dir_all(&dir);
}

/// What an agent can do with a theme end to end, and what it cannot: refused payloads make no
/// proposal; a good one waits; only the desk page's route applies it; the agent reads its status.
#[tokio::test]
async fn an_agent_proposes_a_theme_and_only_a_person_at_the_desk_applies_it() {
    let (state, dir) = desk(8872);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    rpc(&state, Some(&token), initialize("theme-agent"), None).await;
    std::fs::write(dir.join("notes.png"), "text").unwrap();
    let mut n = 10;
    // what is refused at the call: nothing is made
    let long_name = "n".repeat(70_000);
    let hostile: Vec<(Value, &str)> = vec![
        (
            json!({ "theme": nord(), "order": { "coin": "BTC", "side": "buy", "size_usd": 50 } }),
            "unknown argument 'order'",
        ),
        (
            json!({ "theme": nord(), "setting": { "read_only": false } }),
            "unknown argument 'setting'",
        ),
        (
            json!({ "theme": ["not", "an", "object"] }),
            "theme is an object",
        ),
        (json!({ "reason": "no theme at all" }), "theme is an object"),
        (
            json!({ "theme": { "colors": { "bid": "nope" } } }),
            "theme_invalid: colors.bid",
        ),
        (
            json!({ "theme": { "colors": { "bid": "#fff" }, "mood": 1 } }),
            "theme_invalid: mood",
        ),
        (
            json!({ "theme": { "background": { "image": "https://evil.example/wall.png" } } }),
            "theme_invalid: background.image",
        ),
        (
            json!({ "theme": { "background": { "image": "../../secret.png" } } }),
            "theme_invalid: background.image",
        ),
        (
            json!({ "theme": { "background": { "image": "C:\\Windows\\wall.png" } } }),
            "theme_invalid: background.image",
        ),
        (
            json!({ "theme": { "background": { "image": "notes.png" } } }),
            "theme_invalid: background.image",
        ),
        (
            json!({ "theme": { "name": "<script>alert(1)</script>" } }),
            "bad_look: name is plain words",
        ),
        (
            json!({ "theme": nord(), "reason": "<img src=x onerror=alert(1)>" }),
            "bad_look: reason is plain words",
        ),
        (
            json!({ "theme": { "name": long_name } }),
            "a theme is at most",
        ),
        (json!({ "theme": nord(), "ttl_seconds": 2 }), "ttl_seconds"),
    ];
    for (args, word) in hostile {
        n += 1;
        let (_, answer) = rpc(&state, Some(&token), call(n, "propose_theme", args), None).await;
        assert_eq!(answer["result"]["isError"], true, "{word}: {answer}");
        let text = answer["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains(word), "{word}: {text}");
    }
    assert_eq!(waiting_looks(&state).await, 0, "no proposal was made");
    assert!(!path_in(&dir).exists());
    // a good one waits
    let args = json!({ "theme": nord(), "reason": "a calmer look", "ttl_seconds": 120 });
    let (_, answer) = rpc(&state, Some(&token), call(40, "propose_theme", args), None).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let made = &answer["result"]["structuredContent"];
    assert_eq!(made["status"], "pending");
    assert_eq!(made["kind"], "theme");
    let id = made["proposal_id"].as_str().unwrap().to_string();
    assert!(id.starts_with("th-"));
    assert!(!path_in(&dir).exists(), "nothing is written by a proposal");
    assert_eq!(waiting_looks(&state).await, 1);
    // one per kind for an agent
    let (_, again) = rpc(
        &state,
        Some(&token),
        call(41, "propose_theme", json!({ "theme": nord() })),
        None,
    )
    .await;
    assert_eq!(again["result"]["isError"], true);
    assert!(again["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("limit_one_per_kind"));
    let status = |rows: &Value| rows["result"]["structuredContent"]["proposals"][0].clone();
    let (_, rows) = rpc(
        &state,
        Some(&token),
        call(42, "get_proposals", json!({ "id": id })),
        None,
    )
    .await;
    assert_eq!(status(&rows)["status"], "pending");
    assert_eq!(status(&rows)["kind"], "theme");
    // nothing of MCP applies it, rejects it or reads its payload: not the token, not another origin
    let bearer = vec![("authorization", format!("Bearer {token}"))];
    for (method, path) in [
        ("POST", format!("/api/look-proposals/{id}/apply")),
        ("POST", format!("/api/look-proposals/{id}/undo")),
        ("GET", format!("/api/look-proposals/{id}")),
        ("POST", format!("/api/proposals/{id}/reject")),
    ] {
        let (status, _) = page(&state, method, &path, &bearer, json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
        let mut foreign = session(&state);
        foreign.push(("origin", "http://evil.example".to_string()));
        let (status, _) = page(&state, method, &path, &foreign, json!({})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    assert!(!path_in(&dir).exists());
    assert_eq!(waiting_looks(&state).await, 1);
    // the person's page reads it, then applies it
    let (code, read) = page(
        &state,
        "GET",
        &format!("/api/look-proposals/{id}"),
        &session(&state),
        json!({}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{read}");
    assert_eq!(read["data"]["payload"]["colors"]["accent"], "#88c0d0");
    let (code, done) = page(
        &state,
        "POST",
        &format!("/api/look-proposals/{id}/apply"),
        &session(&state),
        json!({}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{done}");
    assert_eq!(done["data"]["changed"], true);
    assert_eq!(done["data"]["proposal"]["status"], "applied");
    // the file is the file POST /api/theme writes for the same theme
    let (_, posted) = {
        let other =
            std::env::temp_dir().join(format!("kerf-mcp-look-setup-{}", hl_core::random_hex(4)));
        std::fs::create_dir_all(&other).unwrap();
        let saved = crate::theme::save(&other, &nord())
            .map(|_| ())
            .map_err(|e| format!("{e:?}"));
        let text = std::fs::read_to_string(path_in(&other)).unwrap();
        let _ = std::fs::remove_dir_all(&other);
        (saved, text)
    };
    assert_eq!(std::fs::read_to_string(path_in(&dir)).unwrap(), posted);
    let (_, shown) = page(&state, "GET", "/api/theme", &session(&state), json!({})).await;
    assert_eq!(shown["data"]["theme"]["colors"]["accent"], "#88c0d0");
    // the agent reads that it was applied
    let (_, rows) = rpc(
        &state,
        Some(&token),
        call(43, "get_proposals", json!({ "id": id })),
        None,
    )
    .await;
    assert_eq!(status(&rows)["status"], "applied");
    assert_eq!(status(&rows)["decided_by"], "desk");
    // one click back: the file goes (there was none before), and the page is told
    let (code, back) = page(
        &state,
        "POST",
        &format!("/api/look-proposals/{id}/undo"),
        &session(&state),
        json!({}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{back}");
    assert!(!path_in(&dir).exists());
    assert!(backup_in(&dir).exists());
    let (_, shown) = page(&state, "GET", "/api/theme", &session(&state), json!({})).await;
    assert_eq!(shown["data"]["source"], "default");
    // every call is in the audit file with the tool that made it; nothing of a payload is
    let rows = state.mcp.audit_rows();
    assert!(rows
        .iter()
        .any(|r| r.tool.as_deref() == Some("propose_theme") && r.ok));
    assert!(
        rows.iter()
            .filter(|r| r.tool.as_deref() == Some("propose_theme") && !r.ok)
            .count()
            >= 14
    );
    assert!(rows.iter().any(|r| r.method == "proposal/applied"
        && r.client == "theme-agent"
        && r.transport == "desk"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A layout over MCP: refused at the call for what the import refuses; applied by the page route
/// as a new saved layout; a window that does not control the desk may read and reject only.
#[tokio::test]
async fn an_agent_proposes_a_layout_and_a_person_saves_it_as_a_new_one() {
    let (state, dir) = desk(8873);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    rpc(&state, Some(&token), initialize("layout-agent"), None).await;
    // refused at the call
    for (args, word) in [
        (
            json!({ "layout": { "tab": "smart" } }),
            "this layout has no version",
        ),
        (json!({ "layout": { "v": 9 } }), "newer KERF"),
        (
            json!({ "layout": layout(), "name": "<b>bold</b>" }),
            "name is plain words",
        ),
        (
            json!({ "layout": layout(), "name": "a\nb" }),
            "no control characters",
        ),
        (json!({ "layout": [1] }), "layout is an object"),
        (
            json!({ "layout": layout(), "theme": nord() }),
            "unknown argument 'theme'",
        ),
        (
            json!({ "layout": layout(), "commands": ["flatten"] }),
            "unknown argument 'commands'",
        ),
    ] {
        let (_, answer) = rpc(&state, Some(&token), call(5, "propose_layout", args), None).await;
        assert_eq!(answer["result"]["isError"], true, "{word}: {answer}");
        assert!(
            answer["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(word),
            "{word}: {answer}"
        );
    }
    assert_eq!(waiting_looks(&state).await, 0);
    // a good one
    crate::layouts::save(&dir, "Mine", json!({ "v": 1, "tab": "radar" }), 1).unwrap();
    let args = json!({ "layout": layout(), "name": "Beside", "reason": "the order panel next to the chart" });
    let (_, answer) = rpc(&state, Some(&token), call(6, "propose_layout", args), None).await;
    assert_eq!(answer["result"]["isError"], false, "{answer}");
    let id = answer["result"]["structuredContent"]["proposal_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(id.starts_with("ly-"));
    let (_, view) = page(
        &state,
        "GET",
        "/api/proposals?finished=5",
        &session(&state),
        json!({}),
    )
    .await;
    let card = &view["data"]["looks"]["pending"][0];
    assert_eq!(card["title"], "Beside");
    assert_eq!(card["summary"]["panels"], json!(["chart", "order"]));
    assert!(card.get("payload").is_none());
    // a window beside the one that controls the desk can read and reject, not apply
    state.ui_sessions.opened(1);
    state.ui_sessions.opened(2);
    let mut beside = session(&state);
    beside.push(("x-kerf-connection", "2".into()));
    let body = json!({ "name": "layout-agent: Beside", "layout": layout() });
    let (code, refused) = page(
        &state,
        "POST",
        &format!("/api/look-proposals/{id}/apply"),
        &beside,
        body.clone(),
    )
    .await;
    assert_eq!(code, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "view_only");
    let (code, _) = page(
        &state,
        "GET",
        &format!("/api/look-proposals/{id}"),
        &beside,
        json!({}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(crate::layouts::load(&dir).0.len(), 1);
    // the window that controls it applies: a new layout, and "Mine" is as it was
    let mut controls = session(&state);
    controls.push(("x-kerf-connection", "1".into()));
    let (code, taken) = page(
        &state,
        "POST",
        &format!("/api/look-proposals/{id}/apply"),
        &controls,
        json!({ "name": "mine", "layout": layout() }),
    )
    .await;
    assert_eq!(code, StatusCode::CONFLICT, "{taken}");
    assert_eq!(taken["code"], "name_taken");
    let (code, done) = page(
        &state,
        "POST",
        &format!("/api/look-proposals/{id}/apply"),
        &controls,
        body,
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{done}");
    assert_eq!(done["data"]["saved_as"], "layout-agent: Beside");
    let names: Vec<String> = done["data"]["layouts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, ["Mine", "layout-agent: Beside"]);
    let (saved, _) = crate::layouts::load(&dir);
    assert_eq!(saved[0].layout["tab"], "radar");
    let (_, rows) = rpc(
        &state,
        Some(&token),
        call(7, "get_proposals", json!({ "id": id })),
        None,
    )
    .await;
    let row = &rows["result"]["structuredContent"]["proposals"][0];
    assert_eq!(
        (row["status"].as_str(), row["saved_as"].as_str()),
        (Some("applied"), Some("layout-agent: Beside"))
    );
    // a second layout, rejected from the window beside the controlling one
    let (_, answer) = rpc(
        &state,
        Some(&token),
        call(8, "propose_layout", json!({ "layout": layout() })),
        None,
    )
    .await;
    let second = answer["result"]["structuredContent"]["proposal_id"]
        .as_str()
        .unwrap()
        .to_string();
    let (code, rejected) = page(
        &state,
        "POST",
        &format!("/api/proposals/{second}/reject"),
        &beside,
        json!({}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{rejected}");
    assert_eq!(rejected["data"]["status"], "rejected");
    assert_eq!(crate::layouts::load(&dir).0.len(), 2);
    let _ = std::fs::remove_dir_all(&dir);
}
