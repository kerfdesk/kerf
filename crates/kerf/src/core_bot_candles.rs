// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's copy of the candles bots ask (`candleSnapshot`), by market and interval (owner 20.12).
//!
//! A library asks the same market's history again and again (Freqtrade: its last few hundred candles every minute, ~100
//! weight a read). The copy answers what it covers; from the exchange only the missing tail is read, from the last candle
//! the copy holds (it may still have been open) to the end asked: ~20 weight. Reads of one market and interval go one at a
//! time, so the same request of two bots at once is one read.

use hl_core::candles::Candle;
use hl_core::client::ip_weight::{interval_ms, weight_of};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// The most candles kept of one market and interval (the exchange answers 5000 at most: the last ones of the range).
const KEPT: usize = 5_000;

/// The most candles kept of all of them together (about a kilobyte each). More is asked only by bots of hundreds of
/// markets with a long history: the copy asked longest ago goes, and is read again when it is asked.
const KEPT_IN_ALL: usize = 500_000;

#[derive(Default)]
struct Book {
    /// the start of the range the copy covers: every candle from here to the last one held is here
    from: u64,
    /// which question, of all that were asked, was the last about this copy
    asked: u64,
    /// the candles by their open time
    rows: BTreeMap<u64, Value>,
    /// the time up to which the exchange's answers cover the market whole (the end of a read, at most when it was sent):
    /// the socket's candle stream, whole since before this, carries the copy on from here with no read
    whole_to: u64,
}

impl Book {
    fn last(&self) -> Option<u64> {
        self.rows.keys().next_back().copied()
    }

    /// Whether every candle that the exchange would answer with, up to the last one held, is held. (Of a range that
    /// starts before the copy it gives the last 5000 only, and a full copy that ends inside the range has them.)
    fn covers(&self, a: &Asked) -> bool {
        self.from <= a.start || (self.rows.len() >= KEPT && self.last() <= Some(a.end))
    }

    fn touch(&mut self) {
        static ASKED: AtomicU64 = AtomicU64::new(1);
        self.asked = ASKED.fetch_add(1, Ordering::Relaxed);
    }

    /// The oldest candles over [`KEPT`] go, and the copy says no more that it covers them.
    fn trim(&mut self) {
        while self.rows.len() > KEPT {
            self.rows.pop_first();
            let first = self.rows.keys().next().copied();
            self.from = self.from.max(first.unwrap_or_default());
        }
    }
}

/// The copies asked longest ago go until `most` candles are left, but never the one of `key`.
fn make_room(all: &mut HashMap<String, Book>, key: &str, most: usize) {
    let mut held: usize = all.values().map(|book| book.rows.len()).sum();
    while held > most {
        let others = all.iter().filter(|(k, _)| *k != key);
        let Some(oldest) = others
            .min_by_key(|(_, book)| book.asked)
            .map(|(k, _)| k.clone())
        else {
            return;
        };
        held -= all.remove(&oldest).map_or(0, |book| book.rows.len());
    }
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

/// The candles of the range asked, the last 5000 of them at most (as the exchange answers).
fn slice(rows: &BTreeMap<u64, Value>, a: &Asked) -> Value {
    let rows = rows
        .range(a.start.saturating_sub(a.step - 1)..=a.end)
        .rev()
        .take(KEPT);
    let mut rows: Vec<Value> = rows.map(|(_, row)| row.clone()).collect();
    rows.reverse();
    Value::Array(rows)
}

fn plan_of(a: &Asked, live: Option<Live>, now: u64) -> Plan {
    // a range that ends before it starts holds nothing (and `BTreeMap::range` panics on one): no copy and no read is needed
    if a.start > a.end {
        return Plan::Cached(json!([]));
    }
    let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let fetch = |start: u64, end: u64| {
        let fetch = json!({ "type": "candleSnapshot", "req": { "coin": a.coin, "interval": a.interval, "startTime": start, "endTime": end } });
        let weight = weight_of("/info", &fetch);
        Plan::Fetch { fetch, weight }
    };
    if let Some(book) = all.get_mut(&a.key).filter(|b| !b.rows.is_empty()) {
        book.touch();
        let last = book.last().unwrap_or_default();
        if !book.covers(a) {
            // an older range that does not reach the copy: it is read up to the copy, or the candles between the two
            // would be missing (one that is too old to be kept with the copy is read as it was asked)
            let near = last.saturating_sub(a.start) / a.step < KEPT as u64;
            let to = if near { a.end.max(book.from) } else { a.end };
            return fetch(a.start, to);
        }
        // (owner 20.12, RC7 «A») the socket's stream carries on what the exchange's answers covered: no read
        if let Some((_, rows)) = live.filter(|(since, _)| *since <= book.whole_to) {
            for (t, row) in rows {
                book.rows.insert(t, row);
            }
            book.whole_to = book.whole_to.max(now);
            let answer = slice(&book.rows, a);
            book.trim();
            return Plan::Cached(answer);
        }
        // every candle asked is closed and held: from the copy
        if a.end < last {
            return Plan::Cached(slice(&book.rows, a));
        }
        return fetch(last, a.end);
    }
    fetch(a.start, a.end)
}

/// The rows of a read endpoint's answer when they are candles of the market and interval asked. (Hyperliquid's own are
/// taken as they come.)
fn candles(rows: &Value, a: &Asked, to: u64) -> bool {
    // (a spot market is asked by either of its two names)
    let named = !a.coin.contains(['/', '@']);
    rows.as_array().is_some_and(|rows| {
        rows.iter().all(|row| {
            Candle::from_wire(row).is_some_and(|(coin, _, candle)| {
                let interval = &row["i"];
                (!named || coin.is_empty() || coin == a.coin)
                    && (interval.is_null() || *interval == *a.interval)
                    && candle.t <= to
            })
        })
    })
}

/// Takes the candles read (`from` to `to`, sent at `sent`) into the copy, and answers the range asked.
fn take(a: &Asked, from: u64, to: u64, sent: u64, rows: &[Value]) -> Value {
    let read = rows.iter().filter_map(|row| {
        // (the candle that was open at `from` started before it)
        let near = from.saturating_sub(2 * a.step)..=to;
        let t = row["t"].as_u64().filter(|t| near.contains(t))?;
        Some((t, row.clone()))
    });
    let mut read: BTreeMap<u64, Value> = read.collect();
    let first = read.keys().next().copied();
    // the last 5000 of a longer range: the ones before them were not said to be missing
    let from = match first {
        Some(first) if read.len() >= KEPT && first > from.saturating_add(a.step) => first,
        _ => from,
    };
    let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let held = all
        .get(&a.key)
        .and_then(|book| Some((book.from, book.last()?)));
    if held.is_some_and(|(held, _)| to.saturating_add(a.step) < held)
        || (held.is_none() && first.is_none())
    {
        // older than the copy and apart from it, or nothing at all: answered, not kept
        return slice(&read, a);
    }
    let book = all.entry(a.key.clone()).or_default();
    match held {
        Some((held, last)) if from <= last.saturating_add(a.step) => book.from = held.min(from),
        // nothing is known of the time between the copy and these: they are the copy now
        _ => {
            *book = Book {
                from,
                ..Default::default()
            }
        }
    }
    if first.is_some() {
        book.whole_to = book.whole_to.max(to.min(sent));
    }
    book.rows.append(&mut read);
    book.touch();
    let answer = slice(&book.rows, a);
    book.trim();
    make_room(&mut all, &a.key, KEPT_IN_ALL);
    answer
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
    let turn = {
        let mut turns = turns().lock().unwrap_or_else(PoisonError::into_inner);
        // (any name may be asked for: only the ones being read stay)
        turns.retain(|_, turn| Arc::strong_count(turn) > 1);
        turns.entry(a.key.clone()).or_default().clone()
    };
    let _turn = turn.lock().await;
    let fetch = match plan_of(&a, None, 0) {
        Plan::Cached(answer) => return Ok((answer, 0)),
        Plan::Fetch { fetch, .. } => fetch,
    };
    let at = |key: &str, asked: u64| fetch["req"][key].as_u64().unwrap_or(asked);
    let (from, to) = (at("startTime", a.start), at("endTime", a.end));
    let sent = hl_core::now_ms();
    let by_endpoint = match &endpoint {
        Some((e, bot)) => match e.info(&fetch).await {
            Ok(rows) if candles(&rows, &a, to) => {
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
    let Some(rows) = rows.as_array() else {
        return Err("candleSnapshot: the answer is not a list of candles".into());
    };
    Ok((take(&a, from, to, sent, rows), cost))
}

#[cfg(test)]
#[path = "bot_requests_fuzz.rs"]
mod bot_requests_fuzz;
#[cfg(test)]
#[path = "outside_values_tests.rs"]
mod outside_values_tests;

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

    /// A range that ends before it starts, asked of a held copy: an empty list, not a panic (the release build ends the whole program).
    #[test]
    fn a_range_that_ends_before_it_starts_is_an_empty_list() {
        let host = "candles.reversed.test";
        let now = 10_000 * 60_000;
        {
            let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
            let book = all.entry(format!("{host}|BTC|1m")).or_default();
            book.from = 0;
            for i in 0..100u64 {
                book.rows.insert(i * 60_000, candle(i * 60_000));
            }
        }
        let body = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": 50 * 60_000, "endTime": 10 * 60_000 } });
        match plan(host, &body, now, None) {
            Some(Plan::Cached(rows)) => assert_eq!(rows, json!([])),
            _ => panic!("the copy covers it"),
        }
    }

    fn held(host: &str, rows: impl Iterator<Item = u64>, from: u64) {
        let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
        let book = all.entry(format!("{host}|BTC|1m")).or_default();
        book.from = from;
        for i in rows {
            book.rows.insert(i * M, candle(i * M));
            book.whole_to = i * M;
        }
    }

    const M: u64 = 60_000;

    /// An exchange that has the candles `rows` (by minute) and answers the range asked, the last 5000 at most, as
    /// Hyperliquid does (asked 28.12); or `says`, whatever is asked. With it, the ranges it was asked.
    type Ranges = Arc<Mutex<Vec<(u64, u64)>>>;
    async fn exchange(
        rows: Vec<u64>,
        says: Option<Value>,
    ) -> (Arc<hl_core::client::HlClient>, String, Ranges) {
        let asked = Ranges::default();
        let seen = asked.clone();
        let app = axum::Router::new().route(
            "/info",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let (rows, says, seen) = (rows.clone(), says.clone(), seen.clone());
                async move {
                    let at = |key: &str| body["req"][key].as_u64().unwrap();
                    let (start, end) = (at("startTime"), at("endTime"));
                    seen.lock().unwrap().push((start / M, end / M));
                    let found = rows.iter().map(|i| i * M);
                    let found: Vec<u64> = found.filter(|t| (start..=end).contains(t)).collect();
                    let cut = &found[found.len().saturating_sub(5_000)..];
                    axum::Json(says.unwrap_or_else(|| cut.iter().map(|t| candle(*t)).collect()))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let client =
            hl_core::client::HlClient::with_test_endpoint(hl_core::Network::Testnet, &base);
        (Arc::new(client.unwrap()), base, asked)
    }

    /// The minutes of the candles in an answer: how many, the first, the last.
    fn minutes(answer: &Value) -> (usize, u64, u64) {
        let rows = answer.as_array().unwrap();
        let at = |row: Option<&Value>| row.map_or(0, |row| row["t"].as_u64().unwrap() / M);
        (rows.len(), at(rows.first()), at(rows.last()))
    }

    /// Two ranges that do not meet, then one between them: the candles that were never read are read, not answered as
    /// if the market had none.
    #[tokio::test]
    async fn the_gap_between_two_reads_is_read_and_not_answered_as_empty() {
        let (client, host, asked) = exchange((0..700).collect(), None).await;
        for (start, end) in [(500, 600), (100, 200), (250, 450), (100, 550)] {
            let body = body(start * M, end * M);
            let (said, _) = fetch_and_answer(client.clone(), host.clone(), body).await;
            let want = ((end - start + 1) as usize, start, end);
            assert_eq!(minutes(&said.unwrap()), want);
        }
        let asked = asked.lock().unwrap().len();
        assert!(asked <= 3, "no more reads than there were: {asked}");
    }

    /// The exchange gives the last 5000 candles of a longer range: the copy does not say it holds the ones before.
    #[tokio::test]
    async fn an_answer_cut_at_the_most_there_is_covers_only_what_it_holds() {
        let (client, host, asked) = exchange((0..9_000).collect(), None).await;
        let read = |start: u64, end: u64| {
            let (client, host, body) = (client.clone(), host.clone(), body(start * M, end * M));
            async move { minutes(&fetch_and_answer(client, host, body).await.0.unwrap()) }
        };
        assert_eq!(read(0, 7_000).await, (5_000, 2_001, 7_000));
        assert_eq!(read(0, 1_000).await, (1_001, 0, 1_000), "older ones");
        // the long range asked again a minute later: the copy still has all that the exchange would give
        assert_eq!(read(0, 7_001).await, (5_000, 2_002, 7_001));
        let last = *asked.lock().unwrap().last().unwrap();
        assert_eq!(last, (7_000, 7_001), "only the tail is read");
        // an absence longer than the exchange gives: nothing is held of the time between
        assert_eq!(read(6_990, 8_999).await.0, 2_010);
        assert_eq!(read(0, 8_999).await, (5_000, 4_000, 8_999));
    }

    #[tokio::test]
    async fn an_answer_that_is_no_list_is_a_refusal_and_not_an_empty_market() {
        for says in [json!(null), json!({ "error": "x" }), json!("x")] {
            let (client, host, _) = exchange(Vec::new(), Some(says.clone())).await;
            let asked = body(0, 10 * M);
            let (said, _) = fetch_and_answer(client, host.clone(), asked.clone()).await;
            assert!(said.is_err(), "{says}: {said:?}");
            assert!(!books()
                .lock()
                .unwrap()
                .contains_key(&format!("{host}|BTC|1m")));
        }
    }

    /// The candle stream of a market carries its copy on for days with no read: the copy stays as long as it may be.
    #[test]
    fn a_copy_the_stream_carries_on_stays_within_its_length() {
        let host = "candles-long.test";
        held(host, 0..5_000, 0);
        let live = (
            4_999 * M,
            (5_000..5_300).map(|i| (i * M, candle(i * M))).collect(),
        );
        let asked = body(5_200 * M, 5_310 * M);
        let Some(Plan::Cached(rows)) = plan(host, &asked, 5_300 * M, Some(live)) else {
            panic!("the stream carries the copy on")
        };
        assert_eq!(minutes(&rows), (100, 5_200, 5_299));
        let of = |book: &Book| (book.rows.len(), book.from);
        let kept = of(&books().lock().unwrap()[&format!("{host}|BTC|1m")]);
        assert_eq!(kept, (KEPT, 300 * M));
    }

    /// Any name may be asked for as a market. One the exchange has no candles of leaves nothing behind.
    #[tokio::test]
    async fn markets_that_are_not_there_leave_nothing_behind() {
        let (client, host, _) = exchange(Vec::new(), None).await;
        for i in 0..50 {
            let mut asked = body(0, 10 * M);
            asked["req"]["coin"] = json!(format!("NONE{i}"));
            let (said, _) = fetch_and_answer(client.clone(), host.clone(), asked).await;
            assert_eq!(said, Ok(json!([])));
        }
        let of_host = |key: &String| key.starts_with(&host);
        let books = books()
            .lock()
            .unwrap()
            .keys()
            .filter(|k| of_host(k))
            .count();
        assert_eq!(books, 0);
        let turns = turns()
            .lock()
            .unwrap()
            .keys()
            .filter(|k| of_host(k))
            .count();
        assert!(turns <= 1, "{turns}");
    }

    /// The candles of all the markets together have a limit too: the copy asked longest ago goes first.
    #[test]
    fn the_copy_asked_longest_ago_goes_first() {
        let mut all: HashMap<String, Book> = HashMap::new();
        for (name, asked, candles) in [("a", 3, 40), ("b", 1, 40), ("c", 2, 40)] {
            let rows = (0..candles).map(|i| (i, json!(null))).collect();
            let book = Book {
                rows,
                asked,
                ..Default::default()
            };
            all.insert(name.into(), book);
        }
        make_room(&mut all, "c", 100);
        let mut left: Vec<&String> = all.keys().collect();
        left.sort();
        assert_eq!(left, ["a", "c"]);
        make_room(&mut all, "c", 10);
        assert_eq!(all.len(), 1, "the one just read stays: {:?}", all.keys());
    }

    /// Rows a read endpoint may send and no exchange would: the exchange is asked instead.
    #[tokio::test]
    async fn rows_of_a_read_endpoint_that_are_no_candles_are_not_kept() {
        let bad = |key: &str, value: Value| {
            let mut row = candle(5 * M);
            row[key] = value;
            json!([candle(4 * M), row])
        };
        for rows in [
            bad("o", json!("NaN")),
            bad("l", json!("-5")),
            bad("h", json!("0.5")),
            bad("c", json!(null)),
            bad("s", json!("ETH")),
            bad("i", json!("1h")),
            bad("t", json!(u64::MAX)),
            bad("t", json!("5")),
            json!([1, 2]),
        ] {
            let (_, base, _) = exchange(Vec::new(), Some(rows.clone())).await;
            let (client, host, asked) = exchange((0..11).collect(), None).await;
            let endpoint = Arc::new(crate::read_endpoints::Endpoint::new(&base, "", None, 0));
            let ask = body(0, 10 * M);
            let (said, _) = fetch_and_answer_via(client, host, ask, Some((endpoint, 1))).await;
            assert_eq!(minutes(&said.unwrap()), (11, 0, 10), "{rows}");
            assert_eq!(asked.lock().unwrap().len(), 1, "{rows}");
        }
    }
}
