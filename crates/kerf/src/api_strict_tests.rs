// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's own door on the routes that act on money (LEDGER 359): a misspelt field is refused by name, what would be
//! taken off by an omission is taken off only when it is said, and every body the page sends still gets to the core.

use super::*;
use tower::ServiceExt;

/// A desk in a folder of its own: settings that are taken are written there.
fn desk() -> Shared {
    let name = format!(
        "kerf-strict-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    );
    let dir = std::env::temp_dir().join(name);
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    offline_state(cfg, "127.0.0.1:8787".parse().unwrap())
}

async fn post(state: &Shared, uri: &str, body: &str) -> (StatusCode, String) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header(HOST, "127.0.0.1:8787")
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).to_string())
}

fn stop() -> Value {
    json!({ "stop_pct": 2.0, "tp_ladder": [{ "share_pct": 100.0, "pct": 3.0 }] })
}

/// What the page sends, by its own builders (ui/src: closing.ts, limitOrder.ts, twap.ts, entry.ts, spread.ts, carry.ts, ...).
fn of_the_page() -> Vec<(&'static str, Value)> {
    let tilt = serde_json::to_value(hl_engines::tilt::TiltConfig::default()).unwrap();
    let mut guard = serde_json::to_value(GuardConfig::default()).unwrap();
    guard["protective_mode"] = json!(true);
    vec![
        (
            "/api/positions/stop",
            json!({ "coin": "BTC", "cover": true, "stop_pct": 2.0 }),
        ),
        (
            "/api/positions/stop",
            json!({ "coin": "BTC", "cover": true, "stop_px": 90.0, "tp_ladder": [{ "share_pct": 100.0, "px": 110.0, "done": false }] }),
        ),
        (
            "/api/positions/stop",
            json!({ "coin": "BTC", "cover": true, "stop_px": 90.0, "tp_pct": 3.0 }),
        ),
        (
            "/api/positions/stop",
            json!({ "coin": "BTC", "cover": true }),
        ),
        (
            "/api/positions/protect",
            json!({ "coin": "BTC", "protect": null }),
        ),
        (
            "/api/positions/protect",
            json!({ "coin": "BTC", "protect": { "mode": "auto_be", "trigger_pct": 1.0, "offset_bps": 2.0 } }),
        ),
        (
            "/api/positions/protect",
            json!({ "coin": "BTC", "protect": { "mode": "trail", "activate_pct": 1.0, "trail_pct": 1.0, "min_step_bps": 5.0 } }),
        ),
        (
            "/api/guard/oracle-stop",
            json!({ "coin": "BTC", "stop_px": null }),
        ),
        (
            "/api/guard/oracle-stop",
            json!({ "coin": "BTC", "stop_px": 90.0 }),
        ),
        (
            "/api/positions/close",
            json!({ "coin": "BTC", "fraction": 0.5, "maker": false }),
        ),
        (
            "/api/positions/chase-exit",
            json!({ "coin": "BTC", "fraction": 1.0 }),
        ),
        (
            "/api/positions/chase-close",
            json!({ "coin": "BTC", "fraction": 1.0, "escalate_bps": 20.0 }),
        ),
        (
            "/api/positions/reverse",
            json!({ "coin": "BTC", "keep_stop": true }),
        ),
        (
            "/api/positions/bulk",
            json!({ "action": "trim", "fraction": 0.25, "maker": false }),
        ),
        (
            "/api/positions/bulk",
            json!({ "action": "close_losers", "maker": true }),
        ),
        ("/api/positions/breakeven", json!({ "coin": "BTC" })),
        ("/api/positions/flatten", json!({ "coin": "BTC" })),
        ("/api/orders/cancel", json!({ "coin": "BTC", "oid": 7 })),
        ("/api/orders/cancel-last", json!({ "coin": "BTC" })),
        (
            "/api/orders/move",
            json!({ "coin": "BTC", "kind": "limit", "px": 90.0, "oid": 7 }),
        ),
        ("/api/cancel-market", json!({ "coin": "BTC" })),
        (
            "/api/leverage",
            json!({ "coin": "BTC", "leverage": 5, "cross": true }),
        ),
        (
            "/api/order/market",
            json!({ "coin": "BTC", "is_buy": true, "usd": 100.0, "reduce_only": true }),
        ),
        (
            "/api/order/limit",
            json!({ "coin": "BTC", "is_buy": true, "px": 90.0, "usd": 100.0, "reduce_only": true, "post_only": true, "far_ok": true }),
        ),
        (
            "/api/order/plan",
            json!({ "coin": "BTC", "is_buy": true, "mode": "risk_usd", "value": 10.0, "maker": true, "entry_px": 100.0, "stop_px": 90.0,
            "tp_px": 120.0, "leverage": 3.0 }),
        ),
        (
            "/api/oneclick/order",
            json!({ "coin": "BTC", "is_buy": true, "px": 90.0, "usd": 100.0, "reduce_only": true }),
        ),
        (
            "/api/oneclick/cancel-level",
            json!({ "coin": "BTC", "px": 90.0 }),
        ),
        (
            "/api/chase/start",
            json!({ "coin": "BTC", "is_buy": true, "usd": 100.0, "size": null, "offset_ticks": 0, "max_chase_bps": 50.0,
            "slice_usd": null, "reduce_only": false, "shield_enabled": true, "exchange_stop": stop(), "stealth": false, "split": false,
            "zero_overfill": true, "min_requote_ms": 500, "urgency": "normal", "join_best": true,
            "toxicity": serde_json::to_value(hl_engines::maker_chase::ToxicityConfig::default()).unwrap() }),
        ),
        (
            "/api/entry/start",
            json!({ "coin": "BTC", "is_buy": true, "level": 100.0, "cross": "up", "trigger": "exchange", "usd": 100.0, "risk_usd": null,
            "size": null, "style": "limit", "cap_bps": 20.0, "rest_s": 30, "expires_in_s": null, "exchange_stop": stop(), "protect": { "mode": "auto_be", "trigger_pct": 1.0 } }),
        ),
        ("/api/entry/move", json!({ "id": 1, "level": 100.0 })),
        (
            "/api/twap/start",
            json!({ "coin": "BTC", "is_buy": true, "usd": 500.0, "duration_min": 10.0, "slice_interval_s": null, "randomize": true,
            "price_guard": null, "mode": "passive", "max_spread_bps": null, "split": false, "offset_ticks": 0, "shield_enabled": true, "exchange_stop": stop(),
            "adaptive": serde_json::to_value(hl_engines::passive_twap::AdaptiveSlice::default()).unwrap() }),
        ),
        (
            "/api/ladder/start",
            json!({ "coin": "BTC", "is_buy": true, "total_usd": 500.0, "risk_usd": null, "exchange_stop": stop(), "orders": 3,
            "start_bps": 10.0, "end_bps": 50.0, "start_px": null, "end_px": null, "profile": "flat", "skew": 3.0, "tp_bps": null, "limit": true, "max_total_usd": 600.0 }),
        ),
        (
            "/api/ladder/move",
            json!({ "id": 1, "start_px": 90.0, "end_px": 80.0 }),
        ),
        (
            "/api/iceberg/start",
            json!({ "coin": "BTC", "is_buy": true, "px": 90.0, "total_sz": 3.0, "display_sz": 1.0, "variance_pct": 0.0, "tif": "gtc", "reduce_only": false }),
        ),
        (
            "/api/pairs/start",
            json!({ "kind": "carry", "leg_a": "@1", "leg_b": "BTC", "long_spread": true, "usd_per_leg": 100.0, "beta": 1.0, "tp_pct": null,
            "sl_pct": null, "hedge_slippage_bps": 10.0, "slice_usd": null, "close_mode": "maker", "shield_enabled": true, "funding_guard": { "min_net_apr_pct": 0.0, "sustain_ms": 900000 } }),
        ),
        (
            "/api/pairs/start",
            json!({ "kind": "spread", "leg_a": "ETH", "leg_b": "BTC", "long_spread": true, "usd_per_leg": 100.0, "beta": 1.0, "entry": "passive",
            "hedge": "beta", "tp_pct": 1.0, "sl_pct": 1.0, "hedge_slippage_bps": 10.0, "slice_usd": 50.0, "close_mode": "taker", "shield_enabled": true, "funding_guard": null }),
        ),
        ("/api/pairs/close", json!({ "id": 1, "mode": "maker" })),
        (
            "/api/basket",
            json!({ "legs": [{ "coin": "BTC", "is_buy": true, "weight": 1.0 }], "total_usd": 100.0, "maker": false, "slippage_bps": 20.0 }),
        ),
        (
            "/api/script/strategy/start",
            json!({ "name": "x", "source": "enter_long(close > 0)", "coin": "BTC", "interval": "1m", "inputs": {}, "entry": "smart_maker",
            "exit": "chase_close", "order_usd": 50.0, "mode": "trade", "limits": { "max_notional_usd": 100.0, "max_trades_per_hour": 4, "kill_on_drawdown_usd": 5.0 } }),
        ),
        (
            "/api/script/strategy/stop",
            json!({ "id": 1, "flatten": true }),
        ),
        ("/api/tilt/config", tilt),
        ("/api/guard/config", guard),
    ]
}

/// Requests that only take an order or a position off, with every field needed: a name too many does not keep it on.
const ONLY_OFF: [&str; 5] = [
    "/api/orders/cancel",
    "/api/cancel-market",
    "/api/positions/flatten",
    "/api/positions/breakeven",
    "/api/oneclick/cancel-level",
];

/// The words of this door; an answer without them is the core's own.
fn turned_away(answer: &str) -> bool {
    ["unknown field", "is missing", "left out", "missing field"]
        .iter()
        .any(|w| answer.contains(w))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_misspelt_field_is_refused_and_the_pages_requests_are_not() {
    let state = desk();
    for (route, sent) in of_the_page() {
        let (status, answer) = post(&state, route, &sent.to_string()).await;
        assert!(
            !turned_away(&answer)
                && (status == StatusCode::OK || status == StatusCode::BAD_REQUEST),
            "{route} {sent}: {status} {answer}"
        );
        if ONLY_OFF.contains(&route) {
            continue;
        }
        let mut typo = sent.clone();
        typo["reduceonly"] = json!(true);
        let (status, answer) = post(&state, route, &typo.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{route}: {answer}");
        assert!(
            answer.contains("unknown field `reduceonly`"),
            "{route}: {answer}"
        );
        // and in every part of it
        for part in [
            "exchange_stop",
            "protect",
            "toxicity",
            "adaptive",
            "funding_guard",
            "limits",
        ] {
            if !sent[part].is_object() {
                continue;
            }
            let mut typo = sent.clone();
            typo[part]["stop_price"] = json!(90.0);
            let (status, answer) = post(&state, route, &typo.to_string()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{route} {part}: {answer}");
            assert!(answer.contains("stop_price"), "{route} {part}: {answer}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_taken_off_or_closed_whole_by_an_omission() {
    let state = desk();
    let mut half = serde_json::to_value(hl_engines::tilt::TiltConfig::default()).unwrap();
    half.as_object_mut().unwrap().remove("daily_max_loss_usd");
    for (route, sent, word) in [
        (
            "/api/positions/protect",
            json!({ "coin": "BTC" }),
            "\\\"protect\\\": null",
        ),
        (
            "/api/guard/oracle-stop",
            json!({ "coin": "BTC" }),
            "\\\"stop_px\\\": null",
        ),
        ("/api/tilt/config", json!({}), "daily_max_loss_usd"),
        ("/api/tilt/config", half, "daily_max_loss_usd"),
        (
            "/api/guard/config",
            json!({ "protective_mode": true }),
            "oracle_trip_pct",
        ),
    ] {
        let (status, answer) = post(&state, route, &sent.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{route} {sent}: {answer}");
        assert!(answer.contains(word), "{route} {sent}: {answer}");
    }
}

/// The answer of a refused request is the desk's own; a body that is not JSON is told so as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_refusal_reads_like_every_other_one() {
    let state = desk();
    let (status, answer) = post(&state, "/api/positions/stop", r#"{"coin":"BTC","stop":90}"#).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let answer: Value = serde_json::from_str(&answer).expect("JSON");
    assert_eq!(answer["ok"], false);
    let text = answer["error"].as_str().unwrap();
    assert!(
        text.contains("unknown field `stop`") && text.contains("stop_px"),
        "{text}"
    );
    let (status, answer) = post(&state, "/api/orders/cancel-last", "[null]").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(answer.contains("named fields"), "{answer}");
    let (status, _) = post(&state, "/api/positions/stop", "stop_px=90").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, answer) = post(
        &state,
        "/api/positions/stop",
        r#"{"coin":"BTC","stop_px":"high"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
}

/// The bots' own routes: a limit that is misspelt makes no bot, and a stop says what becomes of the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bot_is_not_made_or_stopped_by_a_guess() {
    let state = desk();
    for sent in [
        json!({ "name": "a", "max_order_us": 50.0 }),
        json!({ "name": "a", "limits": { "max_day_los_usd": 25.0 } }),
        json!({ "name": "a", "limits": { "hours": [{ "from": "08:00", "to": "20:00", "day": [1] }] } }),
    ] {
        let (status, answer) = post(&state, "/api/bots", &sent.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sent}: {answer}");
        assert!(answer.contains("unknown field"), "{sent}: {answer}");
    }
    assert!(state.bots.list().is_empty());

    let limits = crate::bot_wall::Limits::default();
    let paper = crate::bots::BotMode::Paper;
    let (bot, _) = state
        .bots
        .create_with("mm", paper, Vec::new(), 0.0, limits, 1)
        .unwrap();
    let route = |what: &str| format!("/api/bots/{}/{what}", bot.id);
    for sent in [
        json!({ "flaten": true }),
        json!({ "flatten": true, "keep_reduceonly": true }),
    ] {
        let (status, answer) = post(&state, &route("stop"), &sent.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sent}: {answer}");
    }
    assert!(!state.bots.list()[0].kept.by_person, "it was not stopped");
    for (what, sent) in [
        ("options", json!({ "max_order_us": 50.0 })),
        ("options", json!({ "limits": { "max_day_los_usd": 25.0 } })),
        ("world", json!({ "wrld": "replay" })),
    ] {
        let (status, answer) = post(&state, &route(what), &sent.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{what} {sent}: {answer}");
    }
    // the three buttons of the page's Stop (ui/src/botsDesk.ts)
    for sent in [
        json!({ "flatten": false, "keep_reduce_only": true }),
        json!({ "flatten": false, "keep_reduce_only": false }),
        json!({ "flatten": true, "keep_reduce_only": false }),
    ] {
        let (status, answer) = post(&state, &route("stop"), &sent.to_string()).await;
        assert_ne!(status, StatusCode::BAD_REQUEST, "{sent}: {answer}");
        assert!(state.bots.list()[0].kept.by_person, "{sent}");
    }
}

/// A stop that says nothing stops the bot, and what it leaves out keeps the stops of its position.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bare_stop_stops_the_bot() {
    for sent in [
        "",
        "{}",
        "null",
        "[]",
        "stop",
        r#"{"flatten":false}"#,
        r#"{"flatten":"yes"}"#,
    ] {
        let state = desk();
        let limits = crate::bot_wall::Limits::default();
        let paper = crate::bots::BotMode::Paper;
        let (bot, _) = state
            .bots
            .create_with("mm", paper, Vec::new(), 0.0, limits, 1)
            .unwrap();
        let (status, answer) = post(&state, &format!("/api/bots/{}/stop", bot.id), sent).await;
        assert_ne!(status, StatusCode::BAD_REQUEST, "{sent}: {answer}");
        assert!(state.bots.list()[0].kept.by_person, "{sent}: {answer}");
    }
    let quiet = crate::hl_compat::stop_said(&json!({}));
    assert_eq!(quiet, (false, true), "not closed, its stops kept");
    assert_eq!(
        crate::hl_compat::stop_said(&json!({ "keep_reduce_only": false })),
        (false, false)
    );
    assert_eq!(
        crate::hl_compat::stop_said(&json!({ "flatten": true })),
        (true, true)
    );
    // one field that cannot be read does not silence the other: the person wanted it closed (LEDGER 365)
    for (sent, said) in [
        (
            json!({ "flatten": true, "keep_reduce_only": "x" }),
            (true, true),
        ),
        (
            json!({ "flatten": true, "keep_reduce_only": null }),
            (true, true),
        ),
        (
            json!({ "flatten": "yes", "keep_reduce_only": false }),
            (false, false),
        ),
    ] {
        assert_eq!(crate::hl_compat::stop_said(&sent), said, "{sent}");
    }
}

/// What stops, cancels or closes is not refused for a body it does not need.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_takes_risk_off_works_without_a_word() {
    let state = desk();
    for (route, sent) in [
        ("/api/cancel-all", ""),
        ("/api/cancel-all", "{}"),
        ("/api/flatten-all", ""),
        ("/api/flatten-all", "{}"),
        ("/api/copy/stop", ""),
        ("/api/bots/pause", ""),
        ("/api/orders/cancel-last", "{}"),
        ("/api/positions/chase-exit", r#"{"coin":"BTC"}"#),
        ("/api/positions/flatten", r#"{"coin":"BTC","why":"x"}"#),
        ("/api/cancel-market", r#"{"coin":"BTC","why":"x"}"#),
        ("/api/orders/cancel", r#"{"coin":"BTC","oid":7,"why":"x"}"#),
        ("/api/chase/cancel", r#"{"id":1}"#),
        ("/api/twap/cancel", r#"{"id":1}"#),
        ("/api/ladder/cancel", r#"{"id":1}"#),
        ("/api/iceberg/cancel", r#"{"id":1}"#),
        ("/api/entry/cancel", r#"{"id":1}"#),
        ("/api/script/strategy/stop", r#"{"id":1}"#),
    ] {
        let (status, answer) = post(&state, route, sent).await;
        assert!(
            !turned_away(&answer)
                && (status == StatusCode::OK || status == StatusCode::BAD_REQUEST),
            "{route} {sent}: {status} {answer}"
        );
        assert!(!answer.contains("JSON"), "{route} {sent}: {answer}");
    }
}

fn rule(triggers: Value, actions: Value) -> Value {
    json!({ "rule": { "name": "r", "enabled": false, "coin": "BTC", "match": "all", "triggers": triggers, "actions": actions,
        "cooldown_s": 60, "max_fires_per_hour": 4, "max_notional_usd": 1000.0, "live": false } })
}

/// A rule's trigger and action are parts of the request like any other: a sell that was to reduce only would open, and
/// an entry would stand without its stop (LEDGER 364). Every kind with every field the page's editor sends
/// (ui/src/rules.ts) is taken as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_misspelt_field_inside_a_rule_is_refused_by_name() {
    let above = json!({ "kind": "price_above", "px": 90.0 });
    let alert = json!({ "kind": "alert" });
    let state = desk();
    for (triggers, actions, name, place) in [
        (
            json!([above]),
            json!([alert, { "kind": "smart_maker", "side": "sell", "usd": 100.0, "reduceonly": true }]),
            "reduceonly",
            "actions",
        ),
        (
            json!([above]),
            json!([{ "kind": "smart_maker", "side": "buy", "usd": 100.0, "stop_pc": 2.0 }]),
            "stop_pc",
            "actions",
        ),
        (
            json!([above]),
            json!([{ "kind": "close_position", "fraction": 1.0, "reduce_only": true }]),
            "reduce_only",
            "actions",
        ),
        (
            json!([{ "kind": "magnet_near", "within_bps": 50.0, "side": "any", "min_us": 1e6 }]),
            json!([alert]),
            "min_us",
            "triggers",
        ),
    ] {
        let sent = rule(triggers, actions).to_string();
        let (status, answer) = post(&state, "/api/rules/save", &sent).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sent}: {answer}");
        assert!(
            answer.contains(&format!("unknown field `{name}`"))
                && answer.contains(&format!("`{place}`"))
                && answer.contains("nothing was done"),
            "{sent}: {answer}"
        );
    }

    let triggers = [
        above,
        json!({ "kind": "price_below", "px": 90.0 }),
        json!({ "kind": "obi_above", "value": 0.5 }),
        json!({ "kind": "obi_below", "value": -0.5 }),
        json!({ "kind": "vpin_above", "value": 0.6 }),
        json!({ "kind": "absorption", "side": "bid" }),
        json!({ "kind": "whale_print", "min_usd": 250000.0, "side": "buy", "intents": [] }),
        json!({ "kind": "magnet_near", "within_bps": 50.0, "min_usd": 0.0, "side": "any" }),
        json!({ "kind": "funding_above", "bps_per_hour": 1.0 }),
        json!({ "kind": "funding_below", "bps_per_hour": -1.0 }),
        json!({ "kind": "spread_below", "bps": 2.0 }),
        json!({ "kind": "pnl_above", "usd": 10.0 }),
        json!({ "kind": "pnl_below", "usd": -10.0 }),
        json!({ "kind": "position", "state": "flat" }),
        json!({ "kind": "time_between", "from": "08:00", "to": "20:00" }),
        json!({ "kind": "news", "keywords": ["etf"], "window_s": 60 }),
        json!({ "kind": "reference_move", "venue": "binance", "coin": "BTC", "bps": 15.0, "window_ms": 1000, "direction": "either" }),
    ];
    let actions = [
        alert,
        json!({ "kind": "alert", "text": "look" }),
        json!({ "kind": "smart_maker", "side": "buy", "usd": 100.0, "offset_ticks": 0, "stop_pct": 2.0, "reduce_only": false }),
        json!({ "kind": "close_position", "fraction": 0.5, "maker": true }),
        json!({ "kind": "cancel_orders" }),
        json!({ "kind": "pause_rules" }),
        json!({ "kind": "cancel_makers", "scope": "alts" }),
        json!({ "kind": "pause_smart_maker", "seconds": 30 }),
    ];
    for (trigger, action) in triggers
        .iter()
        .map(|t| (t, &actions[0]))
        .chain(actions.iter().map(|a| (&triggers[0], a)))
    {
        // the types take it, so that a typo in it would be seen
        serde_json::from_value::<hl_engines::rules::Trigger>(trigger.clone()).expect("a trigger");
        serde_json::from_value::<hl_engines::rules::Action>(action.clone()).expect("an action");
        let sent = rule(json!([trigger]), json!([action])).to_string();
        let (_, answer) = post(&state, "/api/rules/save", &sent).await;
        assert!(!turned_away(&answer), "{sent}: {answer}");
        let mut typo = (trigger.clone(), action.clone());
        typo.0["stop_price"] = json!(1.0);
        typo.1["stop_price"] = json!(1.0);
        for sent in [
            rule(json!([typo.0]), json!([action])),
            rule(json!([trigger]), json!([typo.1])),
        ] {
            let (_, answer) = post(&state, "/api/rules/save", &sent.to_string()).await;
            assert!(
                answer.contains("unknown field `stop_price`"),
                "{sent}: {answer}"
            );
        }
    }
}

/// The door is the request's: a rule saved by an earlier version, a name in it this one does not know, is still a rule.
#[test]
fn a_saved_rule_with_a_strange_name_is_still_read() {
    let above = json!({ "kind": "price_above", "px": 90.0, "was": 1 });
    let act = json!({ "kind": "alert", "text": "look", "was": 1 });
    let mut saved = rule(json!([above]), json!([act]))["rule"].clone();
    saved["was"] = json!(1);
    serde_json::from_value::<hl_engines::rules::Rule>(saved).expect("it is read");
}

/// A size said twice is refused with both names: a zero in coins beside dollars went out in dollars, a size in coins
/// beside dollars dropped the dollars. One of them with the other null, as the page sends it, is taken.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_size_given_two_ways_is_refused() {
    let state = desk();
    let twap = json!({ "coin": "BTC", "is_buy": true, "duration_min": 30.0 });
    let entry = json!({ "coin": "BTC", "is_buy": true, "level": 90.0 });
    for (route, whole, ways) in [
        (
            "/api/order/limit",
            json!({ "coin": "BTC", "is_buy": true, "px": 90.0 }),
            &["size", "usd"][..],
        ),
        (
            "/api/order/market",
            json!({ "coin": "BTC", "is_buy": true }),
            &["size", "usd"][..],
        ),
        (
            "/api/chase/start",
            json!({ "coin": "BTC", "is_buy": true }),
            &["size", "usd"][..],
        ),
        ("/api/twap/start", twap.clone(), &["size", "usd"][..]),
        ("/api/twap/preview", twap, &["size", "usd"][..]),
        (
            "/api/entry/start",
            entry.clone(),
            &["size", "usd", "risk_usd"][..],
        ),
        (
            "/api/entry/preview",
            entry,
            &["size", "usd", "risk_usd"][..],
        ),
    ] {
        for (at, one) in ways.iter().enumerate() {
            let mut sent = whole.clone();
            for way in ways {
                sent[*way] = Value::Null;
            }
            sent[*one] = json!(300.0);
            let (_, answer) = post(&state, route, &sent.to_string()).await;
            assert!(
                !answer.contains("given together"),
                "{route} {sent}: {answer}"
            );
            for other in &ways[at + 1..] {
                for (a, b) in [(0.0, 300.0), (300.0, 0.0), (1.0, 300.0)] {
                    let mut sent = sent.clone();
                    sent[*one] = json!(a);
                    sent[*other] = json!(b);
                    let (status, answer) = post(&state, route, &sent.to_string()).await;
                    assert_eq!(status, StatusCode::BAD_REQUEST, "{route} {sent}: {answer}");
                    assert!(
                        answer.contains(&format!("`{one}` and `{other}` are given together"))
                            && answer.contains("nothing was done"),
                        "{route} {sent}: {answer}"
                    );
                }
            }
        }
    }
}
