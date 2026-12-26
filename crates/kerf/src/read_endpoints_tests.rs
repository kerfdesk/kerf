// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The tests that set the process's list of endpoints, one at a time (a lock an async test may hold across its reads).
static LISTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[test]
fn an_endpoint_is_https_or_a_private_http_and_never_the_exchange_path() {
    assert_eq!(
        check_url("https://node.example:3001/").unwrap(),
        "https://node.example:3001"
    );
    assert_eq!(
        check_url("https://rpc.example/hl/info").unwrap(),
        "https://rpc.example/hl"
    );
    assert!(
        check_url("http://127.0.0.1:3001").is_ok(),
        "a node of one's own"
    );
    assert!(check_url("http://192.168.1.20:3001").is_ok());
    assert!(check_url("http://localhost:3001").is_ok());
    assert!(
        check_url("http://node.example").is_err(),
        "a key over plain http across the internet"
    );
    assert!(check_url("https://node.example/exchange").is_err());
    assert!(check_url("https://user:pw@node.example").is_err());
    assert!(check_url("https://node.example/?apikey=1").is_err());
    assert!(check_url("ftp://node.example").is_err());
    assert!(check_url("not a url").is_err());
}

#[test]
fn only_the_markets_reads_go_to_an_endpoint_never_the_accounts() {
    assert!(routable(
        "l2Book",
        &json!({ "type": "l2Book", "coin": "BTC" })
    ));
    assert!(routable(
        "candleSnapshot",
        &json!({ "type": "candleSnapshot" })
    ));
    assert!(!routable(
        "clearinghouseState",
        &json!({ "type": "clearinghouseState", "user": "0x1" })
    ));
    assert!(!routable(
        "userFills",
        &json!({ "type": "userFills", "user": "0x1" })
    ));
    assert!(!routable(
        "l2Book",
        &json!({ "type": "l2Book", "coin": "BTC", "user": "0x1" })
    ));
    assert!(!routable("orderStatus", &json!({ "type": "orderStatus" })));
}

#[test]
fn an_endpoints_budget_kinds_it_failed_and_kinds_it_does_not_serve() {
    let e = Endpoint::new("https://node.example", "", None, 100);
    assert!(e.take("l2Book", 60, 1_000));
    assert!(
        !e.take("l2Book", 60, 2_000),
        "past the budget of the minute"
    );
    assert!(e.take("l2Book", 40, 2_000));
    assert_eq!(e.used(2_000), 100);
    let _one = LISTING.blocking_lock();
    assert!(
        e.take("l2Book", 60, 62_000),
        "a minute later the first read is out of the window"
    );
    e.failed("meta", "HTTP 500", 70_000);
    assert!(!e.take("meta", 1, 70_000));
    assert!(
        e.take("meta", 1, 70_000 + FORGET_FAIL_MS + 1),
        "asked again after a while"
    );
    set(vec![Endpoint::new(
        "https://tested.example",
        "",
        None,
        1_000,
    )]);
    note_test(
        "https://tested.example",
        &[("candleSnapshot".into(), false), ("l2Book".into(), true)],
    );
    let body = json!({ "type": "candleSnapshot" });
    assert!(
        pick("candleSnapshot", &body, 20, 1).is_none(),
        "the Test said it does not serve candles"
    );
    assert!(pick("l2Book", &json!({ "type": "l2Book" }), 2, 1).is_some());
    assert!(pick("clearinghouseState", &json!({ "user": "0x1" }), 2, 1).is_none());
    let view = &views(1)[0];
    assert_eq!(view["not_served"], json!(["candleSnapshot"]));
    assert_eq!(view["key_kept"], false);
    set(Vec::new());
}

/// Every path a stand-in was asked, with the key header it carried.
type Seen = Arc<Mutex<Vec<(String, Option<String>)>>>;

/// A local stand-in of a node: answers meta and l2Book, not candles; remembers every path and header it was sent.
async fn stub() -> (String, Seen, Arc<AtomicUsize>) {
    use axum::{routing::any, Router};
    let seen: Seen = Arc::default();
    let hits = Arc::new(AtomicUsize::new(0));
    let (s, h) = (seen.clone(), hits.clone());
    let app = Router::new().fallback(any(move |req: axum::extract::Request| {
        let (s, h) = (s.clone(), h.clone());
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let path = req.uri().path().to_string();
            let key = req.headers().get("x-api-key").and_then(|v| v.to_str().ok()).map(String::from);
            s.lock().unwrap().push((path, key));
            let bytes = axum::body::to_bytes(req.into_body(), 1 << 20).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            match body["type"].as_str() {
                Some("meta") => axum::Json(json!({ "universe": [{ "name": "BTC" }, { "name": "ETH" }] })).into_response(),
                Some("l2Book") => axum::Json(json!({ "coin": "BTC", "time": 1, "levels": [[{ "px": "100", "sz": "1", "n": 1 }], [{ "px": "101", "sz": "1", "n": 1 }]] })).into_response(),
                _ => (axum::http::StatusCode::UNPROCESSABLE_ENTITY, "unsupported").into_response(),
            }
        }
    }));
    use axum::response::IntoResponse;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), seen, hits)
}

#[tokio::test]
async fn an_endpoint_is_asked_on_info_only_with_its_key_and_a_kind_it_does_not_serve_fails() {
    let (url, seen, _) = stub().await;
    let e = Endpoint::new(&url, "x-api-key", Some(Zeroizing::new("k-123".into())), 0);
    let meta = e.info(&json!({ "type": "meta" })).await.unwrap();
    assert_eq!(meta["universe"][0]["name"], "BTC");
    let err = e
        .info(&json!({ "type": "candleSnapshot", "req": {} }))
        .await
        .unwrap_err();
    assert_eq!(err, "HTTP 422");
    let seen = seen.lock().unwrap().clone();
    assert!(seen.iter().all(|(path, _)| path == "/info"), "{seen:?}");
    assert!(seen.iter().all(|(_, key)| key.as_deref() == Some("k-123")));
    assert!(
        !format!("{}", e.view(0)).contains("k-123"),
        "the key is never shown back"
    );
}

#[tokio::test]
async fn an_endpoint_that_does_not_answer_is_left_for_the_next_way() {
    // nothing listens here: the read fails, the kind is not asked of it again, the next way (Hyperliquid) takes it
    let e = Arc::new(Endpoint::new("http://127.0.0.1:9", "", None, 0));
    let _one = LISTING.lock().await;
    set(Vec::new());
    *all().lock().unwrap() = vec![e.clone()];
    let body = json!({ "type": "l2Book", "coin": "BTC" });
    let picked = pick("l2Book", &body, 2, 1_000).expect("room in its minute");
    let why = picked.info(&body).await.unwrap_err();
    picked.failed("l2Book", &why, 1_000);
    assert!(pick("l2Book", &body, 2, 1_001).is_none());
    assert_eq!(e.view(1_001)["not_served"], json!(["l2Book"]));
    set(Vec::new());
}

#[test]
fn the_test_compares_the_five_reads_as_markets_move() {
    let book = |b: &str, a: &str| json!({ "levels": [[{ "px": b }], [{ "px": a }]] });
    assert!(compare("l2Book", &book("100.1", "100.3"), &book("100.0", "100.2")).is_ok());
    assert!(compare("l2Book", &book("90", "91"), &book("100", "101")).is_err());
    let meta = |n: &[&str]| json!({ "universe": n.iter().map(|x| json!({ "name": x })).collect::<Vec<_>>() });
    assert!(compare("meta", &meta(&["BTC", "ETH"]), &meta(&["BTC", "ETH"])).is_ok());
    assert!(compare("meta", &meta(&["BTC"]), &meta(&["BTC", "ETH"])).is_err());
    assert!(compare(
        "allMids",
        &json!({ "BTC": "100.2", "ETH": "3" }),
        &json!({ "BTC": "100", "ETH": "3" })
    )
    .is_ok());
    assert!(compare(
        "allMids",
        &json!({ "BTC": "100" }),
        &json!({ "BTC": "100", "ETH": "3", "SOL": "1" })
    )
    .is_err());
    let acct = |v: &str| json!({ "marginSummary": { "accountValue": v } });
    assert!(compare("clearinghouseState", &acct("10.0"), &acct("10.0")).is_ok());
    assert!(compare("clearinghouseState", &acct("12.0"), &acct("10.0")).is_err());
    let candles = |c: &str| json!([{ "t": 0, "c": "1" }, { "t": 60_000, "c": c }, { "t": 120_000, "c": "9" }]);
    assert!(compare("candleSnapshot", &candles("2"), &candles("2")).is_ok());
    assert!(compare("candleSnapshot", &candles("3"), &candles("2")).is_err());
    assert_eq!(test_reads("0xabc", 10_000_000).len(), 5);
}
