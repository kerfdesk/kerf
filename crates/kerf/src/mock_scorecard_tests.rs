// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Agent Scorecard on a LIVE desk against the mock exchange, over real sockets: an agent
//! proposes, a person confirms on the desk's page, another trader fills the order, and the agent's
//! row - on the desk page's route, in the automation API's scorecard answer and in the agent's own
//! MCP tool - carries the numbers of that fill; a rejected proposal is valued after the two
//! horizons on the queue's test clock. Nothing reaches a real exchange.

use super::*;

/// The agent says who it is (`initialize`), so what it proposes carries its name.
async fn introduce(state: &Shared, token: &str, name: &str) {
    let (status, answer, session) = send_full(
        state,
        "POST",
        "/mcp",
        &[(AUTHORIZATION.as_str(), format!("Bearer {token}"))],
        json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": name, "version": "1" },
        } }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    // a client sends the session id back with everything it asks afterwards
    mcp_sessions().lock().unwrap().insert(
        token.to_string(),
        session.expect("initialize names a session"),
    );
}

async fn card(state: &Shared, range: &str) -> Value {
    let (status, body) = page(
        state,
        "GET",
        &format!("/api/proposals/scorecard?range={range}"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true, "{body}");
    body["data"].clone()
}

fn near(value: &Value, wanted: f64) -> bool {
    value.as_f64().is_some_and(|v| (v - wanted).abs() < 1e-6)
}

/// propose -> confirm -> fill -> the agent's row has the fill's numbers, by every way to read it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_confirmed_proposal_and_its_fill_make_a_row_with_the_fills_numbers() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    // the automation API on for this run, and its Read-Only token (the scorecard is a read)
    let cfg = state.cfg.read().unwrap().clone();
    state.ext.force_on(&cfg).unwrap();
    let ext_token = state.ext.read_token.read().unwrap().clone().unwrap();
    introduce(&state, &token, "mock-agent").await;

    // nothing proposed: an empty card, and it says which desk it is of
    let empty = card(&state, "session").await;
    assert_eq!(empty["rows"], json!([]));
    assert_eq!(empty["mode"], "live");
    assert_eq!(empty["marks_available"], true);

    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20, "reason": "the score" }),
    )
    .await;
    let waiting = card(&state, "session").await;
    assert_eq!(waiting["rows"][0]["counts"]["pending"], 1);
    assert_eq!(waiting["rows"][0]["executed"]["proposals"], 0);
    confirmed(&state, &id).await;
    the_next_order(&mock, 0, "the order of the proposal").await;
    // another trader sells into the resting bid
    mock.taker(PERP_COIN, false, "39.9", "5");
    let state_with_fill = desk
        .state_where("the fill on the proposal", |s| {
            s["proposals"]["finished"][0]["fills"]["count"]
                .as_u64()
                .is_some_and(|n| n > 0)
        })
        .await;
    let fills = state_with_fill["proposals"]["finished"][0]["fills"].clone();
    let charged: f64 = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN)
        .map(|f| f.fee_usd().to_string().parse::<f64>().unwrap())
        .sum();

    // the desk page's route
    let data = card(&state, "session").await;
    let row = &data["rows"][0];
    assert_eq!(row["label"], "mcp:mock-agent");
    assert_eq!(row["counts"]["proposed"], 1);
    assert_eq!(row["counts"]["confirmed_desk"], 1);
    assert_eq!(row["counts"]["confirmed_auto"], 0);
    let x = &row["executed"];
    assert_eq!(x["proposals"], 1);
    assert_eq!(x["with_fills"], 1);
    // the fill's own numbers: its volume, what the exchange charged, a ratio of what was proposed
    assert!(
        near(&x["volume_usd"], fills["usd"].as_f64().unwrap()),
        "{x} against {fills}"
    );
    assert!(near(&x["fees_usd"], charged), "{x} against {charged}");
    assert!(near(&x["filled_usd"], fills["usd"].as_f64().unwrap()));
    assert!(near(
        &x["fill_ratio"],
        fills["usd"].as_f64().unwrap() / 20.0
    ));
    // a buy that rested at the bid and filled at it: no close, so what is realized is the fees
    assert!(x["pnl_usd"].is_number(), "{x}");
    assert!(
        (x["pnl_usd"].as_f64().unwrap() + charged).abs() < 1e-6,
        "{x}"
    );
    // the markout is not due yet: a dash, not a zero
    assert_eq!(x["markout_5s"]["bps"], Value::Null);
    // the person's confirm took some seconds at most
    assert!(row["confirm_ms"]["median_ms"].as_u64().is_some());

    // the automation API's scorecard answer carries the same row, for every range
    let (status, body) = send(
        &state,
        "GET",
        "/api/ext/v1/scorecard",
        &[(AUTHORIZATION.as_str(), format!("Bearer {ext_token}"))],
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let agents = &body["data"]["agents"];
    assert_eq!(agents["mode"], "live");
    for range in ["session", "24h", "7d", "all"] {
        let r = &agents["ranges"][range]["rows"][0];
        assert_eq!(r["label"], "mcp:mock-agent", "{range}");
        assert!(near(
            &r["executed"]["volume_usd"],
            fills["usd"].as_f64().unwrap()
        ));
    }
    // and what was there before is there
    assert!(body["data"]["scorecard"]["net_usd"].is_number());

    // the agent reads its own row through MCP: the same numbers
    let seen = tool(
        &state,
        &token,
        "get_agent_scorecard",
        json!({ "range": "session" }),
    )
    .await;
    assert_eq!(seen["result"]["isError"], false, "{seen}");
    let mine = &seen["result"]["structuredContent"];
    assert_eq!(mine["rows"].as_array().unwrap().len(), 1);
    assert!(near(
        &mine["rows"][0]["executed"]["volume_usd"],
        fills["usd"].as_f64().unwrap()
    ));
    // another agent on the same desk sees none of it, and nothing of this one's name
    introduce(&state, &token, "an-intruder").await;
    let other = tool(&state, &token, "get_agent_scorecard", json!({})).await;
    assert_eq!(other["result"]["isError"], false, "{other}");
    assert_eq!(other["result"]["structuredContent"]["rows"], json!([]));
    assert!(!other.to_string().contains("mock-agent"), "{other}");
    // the tool is closed: an argument it does not know is refused by name
    let bad = tool(
        &state,
        &token,
        "get_agent_scorecard",
        json!({ "agent": "mock-agent" }),
    )
    .await;
    assert_eq!(bad["result"]["isError"], true);
    assert!(bad["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("unknown argument"));
    // the mode is asked for by name: LIVE's numbers are not PAPER's
    let paper = card(&state, "all").await;
    assert_eq!(paper["rows"].as_array().unwrap().len(), 1);
    let (status, none) = page(
        &state,
        "GET",
        "/api/proposals/scorecard?range=all&mode=paper",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{none}");
    assert_eq!(
        none["data"]["rows"],
        json!([]),
        "a LIVE proposal is not on the PAPER card"
    );
    assert_eq!(none["data"]["marks_available"], false);
    // a range or mode that is not one is refused in words, as a 400
    let (status, refused) = page(
        &state,
        "GET",
        "/api/proposals/scorecard?range=30d",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    // the route is the page's: an MCP token does not open it
    let (status, _) = send(
        &state,
        "GET",
        "/api/proposals/scorecard",
        &[(AUTHORIZATION.as_str(), format!("Bearer {token}"))],
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    stop(desk).await;
}

/// reject -> the shadow numbers appear after the horizons, on the queue's test clock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rejected_proposal_is_valued_after_the_horizons() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let state = wire(&desk);
    state.mcp.configure(Some(true), Some(false)).unwrap();
    let token = state.mcp.token().unwrap();
    introduce(&state, &token, "shadow-agent").await;
    mock.set_book(
        PERP_COIN,
        &[("40.000", "5"), ("39.990", "5")],
        &[("40.060", "1"), ("40.070", "5")],
    );
    book_ask_is(&desk, PERP_COIN, 40.06).await;
    let id = proposed(
        &state,
        &token,
        json!({ "coin": PERP_COIN, "side": "buy", "size_usd": 20 }),
    )
    .await;
    let (status, done) = page(
        &state,
        "POST",
        &format!("/api/proposals/{id}/reject"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let base = done["data"]["mid_at_decision"].as_f64().unwrap();
    assert!((base - 40.03).abs() < 1e-9, "{base}");
    // before the horizon there is a dash and the reason, not a zero
    let early = card(&state, "session").await;
    let h = &early["rows"][0]["shadow"]["rejected"]["h30s"];
    assert_eq!(h["pnl_usd"], Value::Null);
    assert_eq!(h["waiting"], 1);
    // the market rises 2.5%
    mock.set_book(
        PERP_COIN,
        &[("41.000", "5"), ("40.990", "5")],
        &[("41.060", "1"), ("41.070", "5")],
    );
    book_ask_is(&desk, PERP_COIN, 41.06).await;
    // the queue's clock runs 30 s on: the +30 s mid is taken (the desk's own state says so)
    desk.handle
        .request(ApiRequest::Proposal(ProposalOp::Clock(30_000)))
        .await
        .unwrap();
    desk.state_where("the +30 s horizon measured", |s| {
        s["proposals"]["finished"][0]["shadow"]["px_30s"]
            .as_f64()
            .is_some()
    })
    .await;
    let data = card(&state, "session").await;
    let shadow = &data["rows"][0]["shadow"];
    let h30 = &shadow["rejected"]["h30s"];
    let want = 20.0 * (41.03 / base - 1.0);
    assert!(near(&h30["pnl_usd"], want), "{h30} against {want}");
    assert!(
        want > 0.4,
        "a buy of a market that rose: a gain that was not had"
    );
    assert_eq!(h30["measured"], 1);
    assert_eq!(
        shadow["rejected"]["h5m"]["pnl_usd"],
        Value::Null,
        "5 min has not come"
    );
    assert_eq!(shadow["all"]["count"], 1);
    // it falls back, and 5 minutes on the second horizon is taken at that price
    mock.set_book(
        PERP_COIN,
        &[("39.000", "5"), ("38.990", "5")],
        &[("39.060", "1"), ("39.070", "5")],
    );
    book_ask_is(&desk, PERP_COIN, 39.06).await;
    desk.handle
        .request(ApiRequest::Proposal(ProposalOp::Clock(300_000)))
        .await
        .unwrap();
    desk.state_where("the +5 min horizon measured", |s| {
        s["proposals"]["finished"][0]["shadow"]["px_5m"]
            .as_f64()
            .is_some()
    })
    .await;
    let data = card(&state, "session").await;
    let shadow = &data["rows"][0]["shadow"]["rejected"];
    assert!(
        near(&shadow["h5m"]["pnl_usd"], 20.0 * (39.03 / base - 1.0)),
        "{shadow}"
    );
    assert!(shadow["h5m"]["pnl_usd"].as_f64().unwrap() < 0.0);
    // the first horizon keeps the price it was taken at
    assert!(near(&shadow["h30s"]["pnl_usd"], want));
    // no order ever went out
    assert!(orders_at_the_exchange(&mock).is_empty());
    stop(desk).await;
}
