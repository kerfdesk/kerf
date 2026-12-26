// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

fn level(px: f64) -> Value {
    json!({ "px": format!("{px}"), "sz": "1.5", "n": 2 })
}

/// A book frame of the socket: `n` levels a side around 100.
fn book_frame(n: usize, step: f64, time: u64, fast: bool) -> Value {
    let bids: Vec<Value> = (0..n)
        .map(|i| level(100.0 - step * (i as f64 + 1.0)))
        .collect();
    let asks: Vec<Value> = (0..n)
        .map(|i| level(100.0 + step * (i as f64 + 1.0)))
        .collect();
    let mut f = json!({ "coin": "BTC", "time": time, "levels": [bids, asks] });
    if fast {
        f["fast"] = json!(true);
    }
    f
}

fn held_book(now: u64) -> Store {
    let mut s = Store::default();
    let subs = subs_of(&json!({ "type": "l2Book", "coin": "BTC" })).unwrap();
    let moves = s.want(&subs, now);
    assert_eq!(moves.subscribe.len(), 2, "the fast book and the plain one");
    s
}

/// The REST answer of `l2Book` as the exchange gives it: the same keys and level fields.
#[test]
fn a_book_from_the_socket_is_the_rest_answer_top_fresh_and_depth_behind_it() {
    let now = 1_000_000;
    let mut s = held_book(now);
    s.frame(
        "l2Book:BTC",
        now - 9_000,
        &book_frame(20, 1.0, now - 9_000, false),
    );
    s.frame(
        "l2Book:BTC:fast",
        now - 300,
        &book_frame(5, 0.5, now - 300, true),
    );
    let book = s.book("BTC", now).expect("served from the socket");
    let keys: Vec<&String> = book.as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        ["coin", "levels", "time"],
        "no 'fast' field: the REST shape"
    );
    assert_eq!(book["time"], now - 300, "the time of the fresh top");
    let bids = book["levels"][0].as_array().unwrap();
    let asks = book["levels"][1].as_array().unwrap();
    assert_eq!(bids.len(), 20);
    assert_eq!(asks.len(), 20);
    assert_eq!(bids[0], level(99.5), "the best bid of the fast book");
    assert_eq!(bids[4], level(97.5));
    assert_eq!(
        bids[5],
        level(97.0),
        "then the plain book behind the fast one's last level"
    );
    assert_eq!(asks[5], level(103.0));
    let pxs: Vec<f64> = bids.iter().map(|l| px(l).unwrap()).collect();
    assert!(
        pxs.windows(2).all(|w| w[0] > w[1]),
        "bids best first, no level twice"
    );
    for l in bids.iter().chain(asks) {
        let mut fields: Vec<&String> = l.as_object().unwrap().keys().collect();
        fields.sort();
        assert_eq!(fields, ["n", "px", "sz"]);
    }
}

#[test]
fn a_stale_top_a_silent_socket_or_a_gap_send_the_read_to_rest() {
    let now = 1_000_000;
    let mut s = held_book(now);
    assert!(s.book("BTC", now).is_none(), "nothing heard yet");
    s.frame(
        "l2Book:BTC:fast",
        now - 1_500,
        &book_frame(5, 0.5, now, true),
    );
    s.frame("bbo:ETH", now - 100, &json!({}));
    assert!(s.book("BTC", now).is_none(), "the top is older than 1 s");
    s.frame("l2Book:BTC:fast", now - 200, &book_frame(5, 0.5, now, true));
    assert!(s.book("BTC", now).is_some());
    assert!(
        s.book("BTC", now + 2_500).is_none(),
        "nothing heard on the socket for 2.5 s"
    );
    s.gap();
    assert!(
        s.book("BTC", now).is_none(),
        "a reconnect drops what was heard"
    );
}

#[test]
fn a_thin_book_without_depth_is_its_fast_levels() {
    let now = 50_000;
    let mut s = held_book(now);
    s.frame("l2Book:BTC:fast", now, &book_frame(3, 1.0, now, true));
    let book = s.book("BTC", now).unwrap();
    assert_eq!(book["levels"][0].as_array().unwrap().len(), 3);
}

#[test]
fn all_mids_from_the_socket_is_the_rest_map() {
    let now = 10_000_000;
    let mut s = Store::default();
    s.want(&subs_of(&json!({ "type": "allMids" })).unwrap(), now);
    let data = json!({ "mids": { "BTC": "100.5", "@107": "30.1" } });
    s.frame("allMids", now - 1_500, &data);
    s.frame("bbo:BTC", now - 50, &json!({}));
    assert_eq!(s.mids(now), Some(data["mids"].clone()));
    assert!(
        s.mids(now + 600).is_none(),
        "older than 2 s: a read goes to REST"
    );
    assert!(
        subs_of(&json!({ "type": "allMids", "dex": "xyz" })).is_none(),
        "a HIP-3 dex's mids by REST"
    );
}

#[test]
fn a_grouped_book_or_another_kind_is_not_the_sockets() {
    assert!(subs_of(&json!({ "type": "l2Book", "coin": "BTC", "nSigFigs": 4 })).is_none());
    assert!(subs_of(&json!({ "type": "l2Book", "coin": "BTC", "mantissa": 2 })).is_none());
    assert!(subs_of(&json!({ "type": "l2Book", "coin": "BTC", "nSigFigs": null })).is_some());
    assert!(subs_of(&json!({ "type": "metaAndAssetCtxs" })).is_none());
    assert!(subs_of(&json!({ "type": "clearinghouseState", "user": "0x0" })).is_none());
}

#[test]
fn streams_unused_are_dropped_and_the_held_ones_stay_inside_the_limits() {
    let mut s = Store::default();
    let sub = |c: &str| json!({ "type": "candle", "coin": c, "interval": "1m" });
    s.want(&[sub("A")], 0);
    let moves = s.want(&[sub("B")], IDLE_MS + 1);
    assert_eq!(moves.unsubscribe, vec![sub("A")], "idle for 5 min: dropped");
    assert_eq!(moves.subscribe, vec![sub("B")]);
    // a minute's messages are capped: a stream past them is not held, its read goes by REST
    let mut s = Store::default();
    let mut sent = 0;
    for i in 0..(MAX_SUB_MSGS + 10) {
        sent += s.want(&[sub(&format!("C{i}"))], 1_000).subscribe.len();
    }
    assert!(sent < MAX_SUB_MSGS, "{sent}");
    // the least recently used goes first past the most held
    let mut s = Store::default();
    let mut t = 0;
    for i in 0..MAX_HELD {
        t += 1_000; // a second apart: inside the message cap and the idle time
        s.want(&[sub(&format!("D{i}"))], t);
    }
    s.want(&[sub("D0")], t + 1); // D0 read again
    let moves = s.want(&[sub("E")], t + 1_000);
    assert_eq!(moves.unsubscribe, vec![sub("D1")]);
    assert_eq!(s.held(), MAX_HELD);
}

#[test]
fn a_candle_stream_is_whole_from_its_first_frame_and_a_gap_ends_it() {
    let mut s = Store::default();
    let body = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": 0 } });
    s.want(&subs_of(&body).unwrap(), 0);
    assert!(
        s.candles("BTC", "1m", 0).is_none(),
        "nothing heard: not whole"
    );
    let row = |t: u64, c: &str| json!({ "t": t, "T": t + 59_999, "s": "BTC", "i": "1m", "o": "1", "c": c, "h": "1", "l": "1", "v": "0", "n": 1 });
    s.frame("candle:BTC:1m", 1_000, &row(0, "1"));
    s.frame("candle:BTC:1m", 1_500, &row(0, "2"));
    s.frame("candle:BTC:1m", 61_000, &row(60_000, "3"));
    let (since, rows) = s.candles("BTC", "1m", 61_500).unwrap();
    assert_eq!(since, 1_000);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].1["c"], "2", "the last word on a candle");
    s.gap();
    assert!(s.candles("BTC", "1m", 61_500).is_none());
}

#[test]
fn the_reads_are_counted_by_way_for_a_bot_and_for_all() {
    let bot = 987_654;
    note(bot, Route::Stream, "l2Book", 5_000);
    note(bot, Route::Stream, "l2Book", 5_001);
    note(bot, Route::Rest, "candleSnapshot", 5_002);
    note(bot, Route::Endpoint, "l2Book", 5_003);
    let c = counts(bot, 5_010);
    assert_eq!(c["all"], json!({ "stream": 2, "rest": 1, "endpoint": 1 }));
    assert_eq!(c["minute"]["stream"], 2);
    let l2 = c["by_kind"]
        .as_array()
        .unwrap()
        .iter()
        .find(|k| k["kind"] == "l2Book")
        .unwrap();
    assert_eq!(l2["stream"], 2);
    assert_eq!(l2["endpoint"], 1);
    assert_eq!(counts(bot, 70_000)["minute"]["stream"], 0, "a minute later");
    assert!(totals(5_010)["all"]["stream"].as_u64().unwrap() >= 2);
}
