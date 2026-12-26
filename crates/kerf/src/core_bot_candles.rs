// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's copy of the candles bots ask (`candleSnapshot`), by market and interval (owner 20.12).
//!
//! A library asks the same market's history again and again (Freqtrade: its last few hundred candles every minute, ~100
//! weight a read). The copy answers what it covers; from the exchange only the missing tail is read, from the last candle
//! the copy holds (it may still have been open) to the end asked: ~20 weight. Reads of one market and interval go one at a
//! time, so the same request of two bots at once is one read.

use hl_core::client::ip_weight::{interval_ms, weight_of};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// The most candles kept of one market and interval (the exchange answers 5000 at most).
const KEPT: usize = 5_000;

#[derive(Default)]
struct Book {
    /// the start of the range the copy covers (the startTime of the read that filled it)
    from: u64,
    /// the candles by their open time
    rows: BTreeMap<u64, Value>,
    /// the time up to which the exchange's answers cover the market whole (the end of a read, at most when it was sent):
    /// the socket's candle stream, whole since before this, carries the copy on from here with no read
    whole_to: u64,
}

/// The socket's candle stream of a market and interval (`crate::bot_stream::candles`): whole since this time, and the
/// rows it heard since then.
pub(super) type Live = (u64, Vec<(u64, Value)>);

fn books() -> &'static Mutex<HashMap<String, Book>> {
    static BOOKS: OnceLock<Mutex<HashMap<String, Book>>> = OnceLock::new();
    BOOKS.get_or_init(Default::default)
}

fn turns() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static TURNS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    TURNS.get_or_init(Default::default)
}

/// What a request of a bot needs.
pub(super) enum Plan {
    /// the copy covers it: no read
    Cached(Value),
    /// this read of the exchange (the tail, or the whole range), of this weight
    Fetch { fetch: Value, weight: u32 },
}

struct Asked {
    key: String,
    coin: String,
    interval: String,
    step: u64,
    start: u64,
    end: u64,
}

fn asked(host: &str, body: &Value, now: u64) -> Option<Asked> {
    let req = &body["req"];
    let coin = req["coin"].as_str()?.to_string();
    let interval = req["interval"].as_str()?.to_string();
    let step = interval_ms(&interval)?;
    let start = req["startTime"].as_u64()?;
    let end = req["endTime"].as_u64().unwrap_or(now);
    Some(Asked {
        key: format!("{host}|{coin}|{interval}"),
        coin,
        interval,
        step,
        start,
        end,
    })
}

fn slice(book: &Book, a: &Asked) -> Value {
    let rows: Vec<Value> = book
        .rows
        .range(a.start.saturating_sub(a.step - 1)..=a.end)
        .map(|(_, row)| row.clone())
        .collect();
    Value::Array(rows)
}

fn plan_of(a: &Asked, live: Option<Live>, now: u64) -> Plan {
    let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let fetch = |start: u64| json!({ "type": "candleSnapshot", "req": { "coin": a.coin, "interval": a.interval, "startTime": start, "endTime": a.end } });
    if let Some(book) = all.get_mut(&a.key).filter(|b| b.from <= a.start) {
        // (owner 20.12, RC7 «A») the socket's stream carries on what the exchange's answers covered: no read
        if let Some((_, rows)) =
            live.filter(|(since, _)| !book.rows.is_empty() && *since <= book.whole_to)
        {
            for (t, row) in rows {
                book.rows.insert(t, row);
            }
            book.whole_to = book.whole_to.max(now);
            return Plan::Cached(slice(book, a));
        }
        if let Some((&last, _)) = book.rows.iter().next_back() {
            // every candle asked is closed and held: from the copy
            if a.end < last {
                return Plan::Cached(slice(book, a));
            }
            let tail = fetch(last);
            let weight = weight_of("/info", &tail);
            return Plan::Fetch {
                fetch: tail,
                weight,
            };
        }
    }
    let whole = fetch(a.start);
    let weight = weight_of("/info", &whole);
    Plan::Fetch {
        fetch: whole,
        weight,
    }
}

/// What a `candleSnapshot` of a bot needs; `None`: not a request the copy can keep (no coin, interval or start).
/// `live`: the socket's stream of this market and interval, when it is whole.
pub(super) fn plan(host: &str, body: &Value, now: u64, live: Option<Live>) -> Option<Plan> {
    asked(host, body, now).map(|a| plan_of(&a, live, now))
}

/// Whether a read of this market and interval is on its way (owner 21.12): a request that comes meanwhile (a library
/// that gave up waiting and asks again) waits its turn and is answered from the copy the read fills, so it is not
/// counted in the bots' share a second time.
pub(super) fn in_flight(host: &str, body: &Value) -> bool {
    let Some(a) = asked(host, body, 0) else {
        return false;
    };
    turns()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&a.key)
        .is_some_and(|turn| turn.try_lock().is_err())
}

/// Reads what is missing (one read of a market and interval at a time: a request that waited may find it covered) and
/// answers the range asked from the copy; with it what the read cost (owner 20.12, broker (a)): 0 when the copy came to
/// cover it while it waited its turn, `None` when the read failed (what it was counted at stays).
pub(super) async fn fetch_and_answer(
    client: Arc<hl_core::client::HlClient>,
    host: String,
    body: Value,
) -> (Result<Value, String>, Option<u32>) {
    fetch_and_answer_via(client, host, body, None).await
}

/// The same, the missing part read of a read endpoint first (RC7 «B»; the bot's id for its count): one that fails sends
/// the read on to Hyperliquid. What it cost the address: 0 when the endpoint answered.
pub(super) async fn fetch_and_answer_via(
    client: Arc<hl_core::client::HlClient>,
    host: String,
    body: Value,
    endpoint: Option<(Arc<crate::read_endpoints::Endpoint>, u32)>,
) -> (Result<Value, String>, Option<u32>) {
    match fetch_and_answer_inner(client, host, body, endpoint).await {
        Ok((answer, cost)) => (Ok(answer), Some(cost)),
        Err(e) => (Err(e), None),
    }
}

async fn fetch_and_answer_inner(
    client: Arc<hl_core::client::HlClient>,
    host: String,
    body: Value,
    endpoint: Option<(Arc<crate::read_endpoints::Endpoint>, u32)>,
) -> Result<(Value, u32), String> {
    let a = asked(&host, &body, hl_core::now_ms())
        .ok_or("candleSnapshot: no coin, interval or startTime")?;
    let turn = turns()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(a.key.clone())
        .or_default()
        .clone();
    let _turn = turn.lock().await;
    let fetch = match plan_of(&a, None, 0) {
        Plan::Cached(answer) => return Ok((answer, 0)),
        Plan::Fetch { fetch, .. } => fetch,
    };
    let sent = hl_core::now_ms();
    let by_endpoint = match &endpoint {
        Some((e, bot)) => match e.info(&fetch).await {
            Ok(rows) if rows.is_array() => {
                crate::bot_stream::note(
                    *bot,
                    crate::bot_stream::Route::Endpoint,
                    "candleSnapshot",
                    hl_core::now_ms(),
                );
                Some(rows)
            }
            Ok(_) => {
                e.failed("candleSnapshot", "not a list of candles", hl_core::now_ms());
                None
            }
            Err(why) => {
                e.failed("candleSnapshot", &why, hl_core::now_ms());
                None
            }
        },
        None => None,
    };
    let (rows, cost) = match by_endpoint {
        Some(rows) => (rows, 0),
        None => {
            if let Some((_, bot)) = &endpoint {
                crate::bot_stream::note(
                    *bot,
                    crate::bot_stream::Route::Rest,
                    "candleSnapshot",
                    hl_core::now_ms(),
                );
            }
            let rows: Value = client
                .info(fetch.clone())
                .await
                .map_err(|e| e.to_string())?;
            let cost = hl_core::client::ip_weight::actual_weight_of("/info", &fetch, &rows);
            (rows, cost)
        }
    };
    let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let book = all.entry(a.key.clone()).or_default();
    let read_from = fetch["req"]["startTime"].as_u64().unwrap_or(a.start);
    // a whole range reaches from its start to now: with what the copy held (inside it) the copy covers from its start
    let tail = book.rows.contains_key(&read_from) && book.from <= a.start;
    if !tail {
        book.from = if book.rows.is_empty() {
            read_from
        } else {
            book.from.min(read_from)
        };
    }
    for row in rows.as_array().into_iter().flatten() {
        if let Some(t) = row["t"].as_u64() {
            book.rows.insert(t, row.clone());
        }
    }
    book.whole_to = book.whole_to.max(a.end.min(sent));
    while book.rows.len() > KEPT {
        if let Some((&first, _)) = book.rows.iter().next() {
            book.rows.remove(&first);
            book.from = book.rows.keys().next().copied().unwrap_or(first);
        }
    }
    Ok((slice(book, &a), cost))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candle(t: u64) -> Value {
        json!({ "t": t, "T": t + 59_999, "s": "BTC", "i": "1m", "o": "1", "c": "1", "h": "1", "l": "1", "v": "0", "n": 0 })
    }

    fn body(start: u64, end: u64) -> Value {
        json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": start, "endTime": end } })
    }

    /// (owner 21.12) a request that comes while the same market and interval is being read waits for that read and is
    /// not counted again; once it is done, the next one is a read of its own again.
    #[test]
    fn a_read_on_its_way_is_seen_and_the_next_after_it_is_not() {
        let host = "candles-flight.test";
        let asked = body(0, 60_000 * 100);
        assert!(!in_flight(host, &asked), "nothing on its way yet");
        let turn = turns()
            .lock()
            .unwrap()
            .entry(format!("{host}|BTC|1m"))
            .or_default()
            .clone();
        let held = turn.try_lock().expect("the turn is free");
        assert!(in_flight(host, &asked), "the read is on its way");
        let mut eth = asked.clone();
        eth["req"]["coin"] = json!("ETH");
        assert!(!in_flight(host, &eth), "another market is not");
        drop(held);
        assert!(
            !in_flight(host, &asked),
            "done: the next request reads for itself"
        );
        assert!(
            !in_flight(host, &json!({ "type": "candleSnapshot", "req": {} })),
            "not a request the copy keeps"
        );
    }

    /// (owner 20.12) a library asking its last candles again reads only the tail: ~20 weight, not ~100.
    #[test]
    fn a_covered_range_reads_only_its_tail_and_a_closed_one_reads_nothing() {
        let host = "candles.test";
        let m = 60_000;
        let first = body(0, 499 * m);
        let Some(Plan::Fetch { weight, .. }) = plan(host, &first, 0, None) else {
            panic!("an empty copy reads the whole range")
        };
        assert_eq!(weight, 20 + 500 / 60);
        {
            let mut all = books().lock().unwrap();
            let book = all.entry(format!("{host}|BTC|1m")).or_default();
            book.from = 0;
            for i in 0..500 {
                book.rows.insert(i * m, candle(i * m));
            }
        }
        let again = body(100 * m, 501 * m);
        match plan(host, &again, 0, None) {
            Some(Plan::Fetch { fetch, weight }) => {
                assert_eq!(
                    fetch["req"]["startTime"],
                    499 * m,
                    "from the last candle held"
                );
                assert_eq!(weight, 20);
            }
            _ => panic!("the tail is read"),
        }
        match plan(host, &body(10 * m, 400 * m), 0, None) {
            Some(Plan::Cached(rows)) => {
                let rows = rows.as_array().unwrap().clone();
                assert_eq!(rows.len(), 391);
                assert_eq!(rows[0]["t"], 10 * m);
            }
            _ => panic!("closed candles held come from the copy"),
        }
    }

    /// (owner 20.12, RC7 «A») the socket's candle stream, whole since before the last read, carries the copy on: the
    /// history and its open candle with no read; a stream cut since (whole only from later) sends the tail to the exchange.
    #[test]
    fn the_candle_stream_carries_the_copy_on_with_no_read() {
        let host = "candles-live.test";
        let m = 60_000;
        {
            let mut all = books().lock().unwrap();
            let book = all.entry(format!("{host}|BTC|1m")).or_default();
            book.from = 0;
            for i in 0..100 {
                book.rows.insert(i * m, candle(i * m));
            }
            book.whole_to = 99 * m + 30_000;
        }
        let mut open = candle(100 * m);
        open["c"] = json!("2");
        let live = (
            99 * m + 10_000,
            vec![(99 * m, candle(99 * m)), (100 * m, open.clone())],
        );
        match plan(host, &body(50 * m, 101 * m), 100 * m + 20_000, Some(live)) {
            Some(Plan::Cached(rows)) => {
                let rows = rows.as_array().unwrap();
                assert_eq!(rows.len(), 51);
                assert_eq!(
                    rows.last().unwrap(),
                    &open,
                    "the open candle as the stream has it"
                );
            }
            _ => panic!("a whole stream answers with no read"),
        }
        let late = (100 * m + 50_000, vec![]);
        match plan(host, &body(50 * m, 102 * m), 101 * m + 30_000, Some(late)) {
            Some(Plan::Fetch { fetch, .. }) => assert_eq!(fetch["req"]["startTime"], 100 * m),
            _ => panic!("a stream whole only since after the copy's end: the tail is read"),
        }
    }

    #[test]
    fn the_weight_of_a_candle_read_is_counted_before_it_goes() {
        let m = 60_000;
        assert_eq!(
            weight_of("/info", &body(0, 5_999 * m)),
            20 + 5_000 / 60,
            "5000 at most"
        );
        assert_eq!(weight_of("/info", &body(0, 59 * m)), 21);
    }
}
