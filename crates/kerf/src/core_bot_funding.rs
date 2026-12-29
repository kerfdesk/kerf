// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's copy of the funding history bots ask (`fundingHistory`), by market (RC7 «A», owner 20.12).
//!
//! Funding is paid once an hour: a library that asks a market's funding history every minute (Freqtrade does, ~20 weight a
//! read) asks the same rows sixty times. The copy answers a range it covers while no new hour has been paid since it was
//! read; after the hour (with a minute's grace for the exchange to write the row) the read goes to the exchange again.

use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock, PoisonError};

const HOUR: u64 = 3_600_000;
/// The exchange writes an hour's funding a few seconds after the hour: a copy read this long after it holds that row.
const GRACE_MS: u64 = 60_000;
/// The most rows kept of one market.
const KEPT: usize = 5_000;

#[derive(Default)]
struct Book {
    from: u64,
    rows: BTreeMap<u64, Value>,
    /// when the read that filled it was sent
    read_at: u64,
}

fn books() -> &'static Mutex<HashMap<String, Book>> {
    static BOOKS: OnceLock<Mutex<HashMap<String, Book>>> = OnceLock::new();
    BOOKS.get_or_init(Default::default)
}

fn asked(host: &str, body: &Value, now: u64) -> Option<(String, u64, u64)> {
    let coin = body.get("coin")?.as_str()?;
    let start = body.get("startTime")?.as_u64()?;
    let end = body
        .get("endTime")
        .and_then(Value::as_u64)
        .unwrap_or(now)
        .min(now);
    Some((format!("{host}|{coin}"), start, end))
}

/// The answer from the copy, when it covers the range and no hour was paid since it was read.
pub(super) fn cached(host: &str, body: &Value, now: u64) -> Option<Value> {
    let (key, start, end) = asked(host, body, now)?;
    // from a moment ahead of now, or a range that ends before it starts: nothing was paid in it (`BTreeMap::range` panics on one)
    if start > end {
        return Some(Value::Array(Vec::new()));
    }
    let all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let book = all.get(&key)?;
    // the last hour paid by the end asked: the copy holds its row when it was read a minute after it
    let paid = end - end % HOUR;
    if book.from > start || book.read_at < paid + GRACE_MS {
        return None;
    }
    Some(Value::Array(
        book.rows
            .range(start..=end)
            .map(|(_, r)| r.clone())
            .collect(),
    ))
}

/// What the exchange answered to a read sent at `sent`: kept for the next.
pub(super) fn keep(host: &str, body: &Value, sent: u64, answer: &Value) {
    let Some((key, start, _)) = asked(host, body, sent) else {
        return;
    };
    let Some(rows) = answer.as_array() else {
        return;
    };
    let mut all = books().lock().unwrap_or_else(PoisonError::into_inner);
    let book = all.entry(key).or_default();
    // a read from further back replaces a copy that does not reach it
    if book.rows.is_empty() || start < book.from || book.read_at + HOUR < sent {
        book.rows.clear();
        book.from = start;
    }
    for row in rows {
        if let Some(t) = row.get("time").and_then(Value::as_u64) {
            book.rows.insert(t, row.clone());
        }
    }
    while book.rows.len() > KEPT {
        book.rows.pop_first();
        book.from = book.rows.keys().next().copied().unwrap_or(book.from);
    }
    book.read_at = book.read_at.max(sent);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(start: u64) -> Value {
        json!({ "type": "fundingHistory", "coin": "BTC", "startTime": start })
    }

    #[test]
    fn a_funding_history_comes_from_the_copy_until_the_next_hour_is_paid() {
        let host = "funding.test";
        let t0 = 100 * HOUR;
        assert!(
            cached(host, &body(t0 - 10 * HOUR), t0 + 5 * 60_000).is_none(),
            "nothing kept yet"
        );
        let rows: Vec<Value> = (0..=10).map(|i| json!({ "coin": "BTC", "time": t0 - 10 * HOUR + i * HOUR + 50, "fundingRate": "0.00001" })).collect();
        keep(host, &body(t0 - 10 * HOUR), t0 + 2 * 60_000, &json!(rows));
        let again = cached(host, &body(t0 - 5 * HOUR), t0 + 30 * 60_000)
            .expect("the same hour: from the copy");
        assert_eq!(again.as_array().unwrap().len(), 6);
        assert!(
            cached(host, &body(t0 - 20 * HOUR), t0 + 30 * 60_000).is_none(),
            "further back than the copy"
        );
        assert!(
            cached(host, &body(t0 - 5 * HOUR), t0 + HOUR + 30_000).is_none(),
            "an hour was paid since: read again"
        );
        assert!(cached(host, &body(t0 - 5 * HOUR), t0 + HOUR + 5 * 60_000).is_none());
        keep(
            host,
            &body(t0 - 5 * HOUR),
            t0 + HOUR + 5 * 60_000,
            &json!([]),
        );
        assert!(cached(host, &body(t0 - 5 * HOUR), t0 + HOUR + 6 * 60_000).is_some());
    }

    /// A bot that asks for "the next hour" asks from a moment ahead of now: an empty list, as the exchange answers, not a panic (the
    /// release build ends the whole program on a panic).
    #[test]
    fn a_funding_history_from_a_moment_ahead_is_an_empty_list() {
        let host = "funding.ahead.test";
        let t0 = 100 * HOUR;
        let rows = json!([{ "coin": "BTC", "time": t0 + 50, "fundingRate": "0.00001" }]);
        keep(host, &body(t0 - HOUR), t0 + 2 * 60_000, &rows);
        let answer = cached(host, &body(t0 + 50 + HOUR), t0 + 30 * 60_000);
        assert_eq!(answer, Some(json!([])));
    }
}
