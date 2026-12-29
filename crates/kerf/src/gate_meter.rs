// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the bots' door measures of itself, for the Bots screen: per bot the client it says it
//! is (its `User-Agent`), its orders and its weight in the last minute, how long its requests
//! took (p50 / p95) and when it last asked; for the gateway the time a request spends in the
//! door itself (overhead), the time of what is behind it (the desk's core and Hyperliquid, or
//! the PAPER sandbox) and the waits for a limit. Only what really passed the door is counted:
//! nothing is estimated here.
//!
//! A request is measured inside [`measured`]: [`upstream`] and [`waited`], called by the door
//! while it serves the request, add to it; outside a measured request they do nothing.

use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The minute the rates are counted over.
const WINDOW_MS: u64 = 60_000;
/// How many timings of a bot (and of the gateway) the percentiles are taken over.
const KEEP: usize = 256;
/// A client name is cut to this many characters.
const CLIENT_CHARS: usize = 48;

#[derive(Default)]
struct Bot {
    client: Option<String>,
    /// (when, weight, orders) of each request in the last minute
    minute: VecDeque<(u64, u32, u32)>,
    /// whole time in the door, in ms
    took_ms: VecDeque<u32>,
    last_ms: Option<u64>,
    sockets_opened: u64,
}

#[derive(Default)]
struct Meters {
    bots: HashMap<u32, Bot>,
    /// the door's own share of a request, in microseconds
    overhead_us: VecDeque<u32>,
    /// what is behind the door (core and exchange, or the sandbox), in ms: of the actions only (orders, cancels, moves),
    /// as most reads are answered from the desk's memory and would make the round trip 0
    upstream_ms: VecDeque<u32>,
    /// waits for a limit, in ms (only the requests that waited)
    waits_ms: VecDeque<u32>,
}

fn meters() -> &'static Mutex<Meters> {
    static M: OnceLock<Mutex<Meters>> = OnceLock::new();
    M.get_or_init(Mutex::default)
}

fn keep<T>(list: &mut VecDeque<T>, v: T) {
    if list.len() >= KEEP {
        list.pop_front();
    }
    list.push_back(v);
}

#[derive(Default, Clone, Copy)]
struct Spent {
    upstream: Duration,
    waited: Duration,
    action: bool,
}

tokio::task_local! {
    static SPENT: Cell<Spent>;
}

/// Time spent behind the door while serving the request being measured.
pub fn upstream(d: Duration) {
    let _ = SPENT.try_with(|s| {
        let mut v = s.get();
        v.upstream += d;
        s.set(v);
    });
}

/// The request being measured is an action, not a read: its time is a round trip.
pub fn action() {
    let _ = SPENT.try_with(|s| {
        let mut v = s.get();
        v.action = true;
        s.set(v);
    });
}

/// Time the request being measured waited for a limit.
pub fn waited(d: Duration) {
    let _ = SPENT.try_with(|s| {
        let mut v = s.get();
        v.waited += d;
        s.set(v);
    });
}

/// The name a client gives itself, readable: `ccxt/4.5.98 …` → `CCXT 4.5.98`,
/// `freqtrade/2026.11` → `Freqtrade 2026.11`, `hyperliquid-python-sdk/0.24.1` → `python-sdk 0.24.1`,
/// `@nktkas/hyperliquid/0.33.3` → `TS SDK 0.33.3`, `python-requests/2.32` → `python-requests 2.32`.
pub fn client_name(user_agent: &str) -> Option<String> {
    let ua = user_agent.trim();
    if ua.is_empty() {
        return None;
    }
    let lower = ua.to_ascii_lowercase();
    let version_after = |key: &str| -> Option<String> {
        let at = lower.find(key)? + key.len();
        let rest = &ua[at..];
        let v: String = rest
            .trim_start_matches(['/', ' ', 'v'])
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
            .collect();
        (!v.is_empty()).then_some(v)
    };
    let named = |name: &str, key: &str| match version_after(key) {
        Some(v) => format!("{name} {v}"),
        None => name.to_string(),
    };
    let out = if lower.contains("freqtrade") {
        named("Freqtrade", "freqtrade")
    } else if lower.contains("ccxt") {
        named("CCXT", "ccxt")
    } else if lower.contains("hummingbot") {
        named("Hummingbot", "hummingbot")
    } else if lower.contains("hyperliquid-python-sdk") {
        named("python-sdk", "hyperliquid-python-sdk")
    } else if lower.contains("@nktkas/hyperliquid") {
        named("TS SDK", "@nktkas/hyperliquid")
    } else {
        // the first product token as it is: `name/version` → `name version`
        let first = ua.split_whitespace().next().unwrap_or(ua);
        first.replacen('/', " ", 1)
    };
    Some(out.chars().take(CLIENT_CHARS).collect())
}

/// A request of bot `bot` that the door served: `weight` as Hyperliquid would count it, the
/// orders in it, its client, and how long it took in all.
fn note(
    bot: u32,
    client: Option<String>,
    weight: u32,
    orders: u32,
    took: Duration,
    spent: Spent,
    now: u64,
) {
    let Ok(mut m) = meters().lock() else { return };
    let own = took
        .saturating_sub(spent.upstream)
        .saturating_sub(spent.waited);
    keep(
        &mut m.overhead_us,
        own.as_micros().min(u32::MAX as u128) as u32,
    );
    if spent.action && !spent.upstream.is_zero() {
        keep(
            &mut m.upstream_ms,
            spent.upstream.as_millis().min(u32::MAX as u128) as u32,
        );
    }
    if !spent.waited.is_zero() {
        keep(
            &mut m.waits_ms,
            spent.waited.as_millis().min(u32::MAX as u128) as u32,
        );
    }
    let b = m.bots.entry(bot).or_default();
    if client.is_some() {
        b.client = client;
    }
    while b
        .minute
        .front()
        .is_some_and(|(at, ..)| now.saturating_sub(*at) > WINDOW_MS)
    {
        b.minute.pop_front();
    }
    b.minute.push_back((now, weight, orders));
    keep(
        &mut b.took_ms,
        took.as_millis().min(u32::MAX as u128) as u32,
    );
    b.last_ms = Some(now);
}

/// Serves `work` for bot `bot` (when the door knows it) and counts it.
pub async fn measured<F, R>(
    bot: Option<u32>,
    client: Option<String>,
    weight: u32,
    orders: u32,
    work: F,
) -> R
where
    F: std::future::Future<Output = R>,
{
    let started = Instant::now();
    let cell = Cell::new(Spent::default());
    let (answer, spent) = SPENT
        .scope(cell, async {
            let answer = work.await;
            (answer, SPENT.with(Cell::get))
        })
        .await;
    if let Some(bot) = bot {
        note(
            bot,
            client,
            weight,
            orders,
            started.elapsed(),
            spent,
            hl_core::now_ms(),
        );
    }
    answer
}

/// A bot opened a socket to the door.
pub fn socket_opened(bot: u32, client: Option<String>) {
    if let Ok(mut m) = meters().lock() {
        let b = m.bots.entry(bot).or_default();
        b.sockets_opened += 1;
        if client.is_some() {
            b.client = client;
        }
    }
}

/// A bot is gone: its counts with it.
pub fn forget(bot: u32) {
    if let Ok(mut m) = meters().lock() {
        m.bots.remove(&bot);
    }
}

fn pct(list: &VecDeque<u32>, p: f64) -> Option<u32> {
    if list.is_empty() {
        return None;
    }
    let mut v: Vec<u32> = list.iter().copied().collect();
    v.sort_unstable();
    let i = ((v.len() as f64 - 1.0) * p).round() as usize;
    Some(v[i.min(v.len() - 1)])
}

/// One bot's counts: `{client, orders_min, weight_min, p50_ms, p95_ms, last_ms, reconnects}`.
pub fn bot_view(bot: u32, now: u64) -> Value {
    let Ok(m) = meters().lock() else {
        return json!({});
    };
    let Some(b) = m.bots.get(&bot) else {
        return json!({ "client": null, "orders_min": 0, "weight_min": 0, "p50_ms": null, "p95_ms": null, "last_ms": null, "reconnects": 0 });
    };
    let recent = b
        .minute
        .iter()
        .filter(|(at, ..)| now.saturating_sub(*at) <= WINDOW_MS);
    let (weight, orders) = recent.fold((0u32, 0u32), |(w, o), (_, wt, n)| (w + wt, o + n));
    json!({
        "client": b.client,
        "orders_min": orders,
        "weight_min": weight,
        "p50_ms": pct(&b.took_ms, 0.5),
        "p95_ms": pct(&b.took_ms, 0.95),
        "last_ms": b.last_ms,
        "reconnects": b.sockets_opened.saturating_sub(1),
    })
}

/// The gateway's counts: the door's own time p50/p95 (µs), what is behind it p50/p95 (ms),
/// the waits for a limit p95 (ms) and how many requests waited.
pub fn gate_view() -> Value {
    let Ok(m) = meters().lock() else {
        return json!({});
    };
    json!({
        "overhead_p50_us": pct(&m.overhead_us, 0.5),
        "overhead_p95_us": pct(&m.overhead_us, 0.95),
        "upstream_p50_ms": pct(&m.upstream_ms, 0.5),
        "upstream_p95_ms": pct(&m.upstream_ms, 0.95),
        "waits_p95_ms": pct(&m.waits_ms, 0.95),
        "waits": m.waits_ms.len(),
        "requests": m.overhead_us.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_is_named_as_people_know_it() {
        assert_eq!(
            client_name("ccxt/4.5.98 python-requests/2.32").as_deref(),
            Some("CCXT 4.5.98")
        );
        assert_eq!(
            client_name("freqtrade/2026.11").as_deref(),
            Some("Freqtrade 2026.11")
        );
        assert_eq!(
            client_name("python-requests/2.32.3").as_deref(),
            Some("python-requests 2.32.3")
        );
        assert_eq!(
            client_name("hyperliquid-python-sdk/0.24.1").as_deref(),
            Some("python-sdk 0.24.1")
        );
        assert_eq!(
            client_name("@nktkas/hyperliquid/0.33.3").as_deref(),
            Some("TS SDK 0.33.3")
        );
        assert_eq!(client_name("node").as_deref(), Some("node"));
        assert_eq!(client_name("   "), None);
    }

    #[tokio::test]
    async fn a_measured_request_counts_its_weight_orders_and_parts() {
        let bot = 9_001;
        let answer = measured(Some(bot), Some("CCXT 4.5.98".into()), 1, 2, async {
            action();
            upstream(Duration::from_millis(7_919));
            waited(Duration::from_millis(7_907));
            7
        })
        .await;
        assert_eq!(answer, 7);
        let v = bot_view(bot, hl_core::now_ms());
        assert_eq!(v["client"], "CCXT 4.5.98");
        assert_eq!(v["orders_min"], 2);
        assert_eq!(v["weight_min"], 1);
        assert!(v["last_ms"].is_u64());
        {
            // (the lists are the whole process's: other tests' requests are in them too)
            let m = meters().lock().unwrap();
            assert!(m.upstream_ms.contains(&7_919));
            assert!(m.waits_ms.contains(&7_907));
        }
        let waits: VecDeque<u32> = (1..=100).collect();
        assert_eq!(pct(&waits, 0.95), Some(95));
        forget(bot);
        assert_eq!(bot_view(bot, hl_core::now_ms())["orders_min"], 0);
    }

    /// (24.12.2026) "Round trip, Paper" said 0 ms beside a delay of 380 ms: a bot reads more often than it orders.
    #[tokio::test]
    async fn a_read_is_no_round_trip() {
        let trips = |ms: u32| {
            let m = meters().lock().unwrap();
            m.upstream_ms.iter().filter(|v| **v == ms).count()
        };
        let one = |order: bool| {
            measured(Some(9_002), None, 1, 0, async move {
                if order {
                    action();
                }
                upstream(Duration::from_millis(7_654_321));
            })
        };
        one(false).await;
        assert_eq!(trips(7_654_321), 0);
        one(true).await;
        assert_eq!(trips(7_654_321), 1);
        forget(9_002);
        meters()
            .lock()
            .unwrap()
            .upstream_ms
            .retain(|v| *v != 7_654_321);
    }

    #[test]
    fn outside_a_measured_request_nothing_is_counted() {
        upstream(Duration::from_secs(1));
        waited(Duration::from_secs(1));
    }
}
