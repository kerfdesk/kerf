// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::str::FromStr;
use std::time::Instant;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-record-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn trade(coin: &str, t: u64, px: &str, sz: &str, buy: bool, tid: u64) -> Trade {
    Trade {
        coin: coin.into(),
        side: if buy { "B" } else { "A" }.into(),
        px: d(px),
        sz: d(sz),
        time: t,
        tid,
        users: None,
    }
}

fn book(coin: &str, t: u64) -> L2Book {
    L2Book {
        coin: coin.into(),
        time_ms: t,
        bids: vec![hl_core::book::Level {
            px: d("99.5"),
            sz: d("3"),
            n: 1,
        }],
        asks: vec![
            hl_core::book::Level {
                px: d("100.5"),
                sz: d("2"),
                n: 1,
            },
            hl_core::book::Level {
                px: d("101"),
                sz: d("4.5"),
                n: 2,
            },
        ],
    }
}

fn followed(coins: &[&str]) -> Vec<String> {
    coins.iter().map(|c| c.to_string()).collect()
}

#[test]
fn trades_and_books_come_back_with_their_coverage() {
    let dir = temp_dir("roundtrip");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    // not followed yet: not recorded
    recorder.trade(&trade("BTC", 1_500, "100", "1", true, 1));
    recorder.follow(&followed(&["BTC", "xyz:NVDA"]), 2_000);
    recorder.trade(&trade("BTC", 2_100, "100.5", "0.5", true, 2));
    recorder.trade(&trade("BTC", 2_100, "100.5", "0.5", true, 2));
    recorder.trade(&trade("BTC", 2_200, "100", "1.25", false, 3));
    recorder.trade(&trade("xyz:NVDA", 2_300, "141.6", "3", true, 4));
    recorder.book(&book("BTC", 2_400), 2_400);
    recorder.book(&book("BTC", 2_900), 2_900);
    recorder.book(&book("BTC", 3_500), 3_500);
    recorder.follow(&followed(&["xyz:NVDA"]), 4_000);
    recorder.trade(&trade("BTC", 4_100, "99", "1", true, 5));
    recorder.finish();
    let status = recorder.status();
    assert_eq!((status.written, status.dropped), (9, 0), "{status:?}");
    assert!(status.bytes > 0 && status.segments >= 1);

    let read = read_trades(&dir, "BTC", 0, u64::MAX, 100, None).unwrap();
    let got: Vec<(u64, f64, f64, &str)> = read.trades.clone();
    assert_eq!(
        got,
        vec![(2_100, 100.5, 0.5, "B"), (2_200, 100.0, 1.25, "A")],
        "the repeat and the unfollowed prints are not recorded"
    );
    assert_eq!(read.coverage.intervals, vec![(2_000, 4_000)]);
    assert_eq!(read.coverage.first_ms, Some(2_100));
    assert_eq!(read.dropped, 0);
    let window = read_trades(&dir, "BTC", 2_150, 3_000, 100, None).unwrap();
    assert_eq!(window.trades.len(), 1);

    let books = read_books(&dir, "BTC", 0, u64::MAX, 1_000, 100, None).unwrap();
    let times: Vec<u64> = books.books.iter().map(|b| b.t_ms).collect();
    assert_eq!(times, vec![2_400, 3_500], "once a second at most");
    assert_eq!(books.books[0].bids, vec![(99.5, 3.0)]);
    assert_eq!(books.books[0].asks, vec![(100.5, 2.0), (101.0, 4.5)]);
    let markets = recorded_markets(&dir).unwrap();
    assert_eq!(markets.get("BTC"), Some(&2));
    assert_eq!(markets.get("xyz:NVDA"), Some(&1));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_restart_and_a_lost_connection_leave_holes() {
    let dir = temp_dir("sessions");
    // the writer's own lines (heartbeats) carry the wall clock: the session times are around it
    let base = hl_core::now_ms() - 60_000;
    let mut first = Recorder::start(dir.clone(), base);
    first.connection(true, base);
    first.follow(&followed(&["ETH"]), base);
    first.trade(&trade("ETH", base + 1_000, "2000", "1", true, 1));
    first.connection(false, base + 2_000);
    first.connection(true, base + 3_000);
    first.trade(&trade("ETH", base + 4_000, "2001", "1", false, 2));
    first.finish();
    // the desk was not running in between: a new session an hour later
    let later = base + 3_600_000;
    let mut second = Recorder::start(dir.clone(), later);
    second.connection(true, later);
    second.follow(&followed(&["ETH"]), later);
    second.trade(&trade("ETH", later + 1_000, "2100", "2", true, 3));
    second.finish();
    let read = read_trades(&dir, "ETH", 0, u64::MAX, 100, Some(later + 5_000)).unwrap();
    assert_eq!(read.trades.len(), 3);
    let intervals = &read.coverage.intervals;
    assert_eq!(intervals.len(), 3, "{intervals:?}");
    assert_eq!(
        intervals[0],
        (base, base + 2_000),
        "until the connection went down"
    );
    assert_eq!(intervals[1].0, base + 3_000, "again once it came back");
    assert!(
        intervals[1].1 >= base + 4_000 && intervals[1].1 < later,
        "until the last sign of life of that session: {intervals:?}"
    );
    assert_eq!(intervals[2], (later, later + 5_000), "now");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn the_ring_keeps_its_size_and_its_newest_records() {
    let dir = temp_dir("ring");
    let limits = Limits {
        ring_bytes: 40_000,
        segment_bytes: 8_000,
        queue: 100_000,
    };
    let mut recorder = Recorder::start_with(dir.clone(), limits, 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["SOL"]), 1_000);
    for i in 0..5_000u64 {
        recorder.trade(&trade("SOL", 2_000 + i, "150.25", "0.4", i % 2 == 0, i + 1));
    }
    recorder.finish();
    let on_disk: u64 = segments_in(&dir)
        .iter()
        .map(|p| fs::metadata(p).unwrap().len())
        .sum();
    assert!(
        on_disk <= limits.ring_bytes + limits.segment_bytes,
        "{on_disk}"
    );
    let read = read_trades(&dir, "SOL", 0, u64::MAX, MAX_TRADES, None).unwrap();
    assert!(read.trades.len() < 5_000, "the oldest went");
    assert_eq!(
        read.trades.last().map(|t| t.0),
        Some(6_999),
        "the newest stayed"
    );
    let first = read.coverage.first_ms.unwrap();
    assert!(
        first > 2_000,
        "the market's first record moved forward: {first}"
    );
    assert!(recorder.status().first_ms.is_some());
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_foreign_or_torn_segment_is_read_around() {
    let dir = temp_dir("torn");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["BTC"]), 1_000);
    recorder.trade(&trade("BTC", 1_100, "100", "1", true, 1));
    recorder.finish();
    // a segment of a later format, and a last line cut in the middle
    fs::write(
        dir.join(segment_name(500, 999_999)),
        "{\"k\":\"schema\",\"schema_version\":9}\nT BTC 600 1 1 B 9\n",
    )
    .unwrap();
    let current = segments_in(&dir).pop().unwrap();
    let mut text = fs::read_to_string(&current).unwrap();
    text.push_str("T BTC 1200 10");
    fs::write(&current, text).unwrap();
    let read = read_trades(&dir, "BTC", 0, u64::MAX, 100, None).unwrap();
    assert_eq!(read.trades, vec![(1_100, 100.0, 1.0, "B")]);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_full_queue_drops_and_counts_never_blocks() {
    let dir = temp_dir("full");
    let limits = Limits {
        queue: 1,
        ..Limits::default()
    };
    let mut recorder = Recorder::start_with(dir.clone(), limits, 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["BTC"]), 1_000);
    let started = Instant::now();
    for i in 0..20_000u64 {
        recorder.trade(&trade("BTC", 2_000 + i, "100", "1", true, i + 1));
    }
    assert!(
        started.elapsed() < crate::test_timing::fuse_secs(2),
        "the calls never wait for the writer"
    );
    recorder.finish();
    let status = recorder.status();
    assert!(status.dropped > 0, "{status:?}");
    assert_eq!(status.written + status.dropped, 20_000 + 2, "{status:?}");
    let read = read_trades(&dir, "BTC", 0, u64::MAX, MAX_TRADES, None).unwrap();
    assert!(read.dropped > 0, "the holes are said");
    let _ = fs::remove_dir_all(dir);
}

/// Ten thousand trades a second, paced: nothing is dropped, every call returns at once, and all
/// of them come back. `KERF_RECORD_STRESS_S` sets the duration (default 3 s; 60 for the full run).
#[test]
fn ten_thousand_trades_a_second_are_kept() {
    let seconds: u64 = std::env::var("KERF_RECORD_STRESS_S")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3);
    let dir = temp_dir("stress");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["BTC", "ETH"]), 1_000);
    let total = seconds * 10_000;
    let machine = crate::test_timing::Calibration::begin();
    let mut calls: Vec<u64> = Vec::with_capacity(total as usize);
    let started = Instant::now();
    let mut sent = 0u64;
    while sent < total {
        // 10 trades every millisecond
        let due = (started.elapsed().as_millis() as u64 + 1) * 10;
        while sent < due.min(total) {
            let coin = if sent.is_multiple_of(3) { "ETH" } else { "BTC" };
            let t = 2_000 + sent / 10;
            // the print as the stream delivers it, built before the clock starts
            let print = trade(
                coin,
                t,
                "64250.5",
                "0.0012",
                sent.is_multiple_of(2),
                sent + 1,
            );
            let call = Instant::now();
            recorder.trade(&print);
            calls.push(call.elapsed().as_nanos() as u64);
            sent += 1;
        }
        std::thread::sleep(Duration::from_micros(500));
    }
    recorder.finish();
    let status = recorder.status();
    calls.sort_unstable();
    // a call never waits for the writer: 1 ms at p99 as it stands on the gate machine
    // (`KERF_TIMED_TESTS=1`), times the slowness of the machine anywhere else
    let p99 = calls[calls.len() * 99 / 100];
    machine.within(
        "a call of the recorder at p99",
        Duration::from_nanos(p99),
        Duration::from_millis(1),
    );
    // Nothing dropped is the writer keeping up with 10,000 trades a second, which is the machine's
    // to vouch for. Anywhere else a writer that fell behind is told, and every trade is still
    // accounted for: written or counted as dropped, and what was written reads back.
    assert_eq!(status.written + status.dropped, total + 3, "{status:?}");
    if crate::test_timing::gate() {
        assert_eq!(status.dropped, 0, "{status:?}");
    } else if status.dropped > 0 {
        println!(
            "recorder stress: this machine did not keep up, {} of {total} trades dropped and counted",
            status.dropped
        );
    }
    let btc = read_trades(&dir, "BTC", 0, u64::MAX, MAX_TRADES, None).unwrap();
    let eth = read_trades(&dir, "ETH", 0, u64::MAX, MAX_TRADES, None).unwrap();
    if status.dropped == 0 {
        assert_eq!(
            (btc.trades.len() + eth.trades.len()) as u64,
            total.min(2 * MAX_TRADES as u64)
        );
    }
    println!(
        "recorder stress: {total} trades in {:.1} s, call p50 {} ns p99 {p99} ns max {} ns, {} bytes",
        started.elapsed().as_secs_f64(),
        calls[calls.len() / 2],
        calls[calls.len() - 1],
        status.bytes
    );
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn flow_in_bars_and_levels_from_the_trades() {
    let dir = temp_dir("flow");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["BTC"]), 1_000);
    // bar 0-60 s: buys 1 @ 100.2, 2 @ 100.7; a sell 0.5 @ 100.4. Bar 60-120 s: a sell 3 @ 99.9
    recorder.trade(&trade("BTC", 10_000, "100.2", "1", true, 1));
    recorder.trade(&trade("BTC", 20_000, "100.7", "2", true, 2));
    recorder.trade(&trade("BTC", 30_000, "100.4", "0.5", false, 3));
    recorder.trade(&trade("BTC", 70_000, "99.9", "3", false, 4));
    recorder.finish();
    let flow = read_flow(&dir, "BTC", 0, u64::MAX, 60_000, 0.5, None).unwrap();
    assert_eq!(flow.bars.len(), 2);
    let first = &flow.bars[0];
    assert_eq!((first.t_ms, first.trades), (0, 3));
    assert!((first.buy - 3.0).abs() < 1e-12 && (first.sell - 0.5).abs() < 1e-12);
    assert!((first.buy_usd - (100.2 + 2.0 * 100.7)).abs() < 1e-9);
    // levels: 100.0 (100.2 buy, 100.4 sell), 100.5 (100.7 buy)
    assert_eq!(first.levels, vec![(100.0, 1.0, 0.5), (100.5, 2.0, 0.0)]);
    assert_eq!(flow.bars[1].levels, vec![(99.5, 0.0, 3.0)]);
    assert_eq!(
        flow.profile,
        vec![(99.5, 0.0, 3.0), (100.0, 1.0, 0.5), (100.5, 2.0, 0.0)]
    );
    // the delta of the two bars: +2.5 then -3
    let deltas: Vec<f64> = flow.bars.iter().map(|b| b.buy - b.sell).collect();
    assert_eq!(deltas, vec![2.5, -3.0]);
    let plain = read_flow(&dir, "BTC", 0, u64::MAX, 60_000, 0.0, None).unwrap();
    assert!(plain.bars.iter().all(|b| b.levels.is_empty()) && plain.profile.is_empty());
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn market_context_is_kept_every_few_seconds_by_bar() {
    let dir = temp_dir("context");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    // not followed: nothing
    recorder.context("BTC", 10.0, 100.0, 100.1, 0.0000125, 1_000);
    recorder.follow(&followed(&["BTC"]), 2_000);
    recorder.context("BTC", 11.0, 101.0, 101.2, 0.00001, 2_000);
    // inside the five seconds: not kept
    recorder.context("BTC", 99.0, 99.0, 99.0, 0.0, 4_000);
    recorder.context("BTC", 12.0, 102.0, 102.3, -0.00002, 7_000);
    // a value that is not a number is never written
    recorder.context("BTC", f64::NAN, 1.0, 1.0, 0.0, 20_000);
    recorder.context("BTC", 13.0, 103.0, 103.4, 0.00003, 61_000);
    recorder.finish();
    // one-minute bars: the last sample of each bar
    let read = read_context(&dir, "BTC", 0, u64::MAX, 60_000, None).unwrap();
    let got: Vec<(u64, f64, f64, f64, f64)> = read
        .bars
        .iter()
        .map(|b| (b.t_ms, b.oi, b.mark, b.oracle, b.funding))
        .collect();
    assert_eq!(
        got,
        vec![
            (0, 12.0, 102.0, 102.3, -0.00002),
            (60_000, 13.0, 103.0, 103.4, 0.00003)
        ]
    );
    assert_eq!(read.coverage.first_ms, Some(2_000));
    // the trade readers skip the context lines
    let trades = read_trades(&dir, "BTC", 0, u64::MAX, 100, None).unwrap();
    assert!(trades.trades.is_empty());
    let flow = read_flow(&dir, "BTC", 0, u64::MAX, 60_000, 0.0, None).unwrap();
    assert!(flow.bars.is_empty());
    let _ = fs::remove_dir_all(&dir);
}

/// Where open interest was added or taken out: a rise with more buying is new longs, a fall with
/// more selling is longs closing, spread over the interval's levels by their volume; an interval
/// across a hole in the recording is not read, a change without a trade has no price.
#[test]
fn open_interest_profile_by_level_and_side() {
    let dir = temp_dir("oi-profile");
    let mut recorder = Recorder::start(dir.clone(), 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["BTC"]), 1_000);
    recorder.context("BTC", 100.0, 100.0, 100.0, 0.0, 2_000);
    recorder.trade(&trade("BTC", 3_000, "100.2", "1", true, 1));
    recorder.trade(&trade("BTC", 4_000, "100.7", "2", true, 2));
    recorder.trade(&trade("BTC", 5_000, "100.4", "0.5", false, 3));
    // +2.5 with 3 bought and 0.5 sold: new longs
    recorder.context("BTC", 102.5, 100.5, 100.5, 0.0, 7_000);
    recorder.trade(&trade("BTC", 9_000, "99.9", "3", false, 4));
    // -1.5 with 3 sold: longs closing
    recorder.context("BTC", 101.0, 99.9, 99.9, 0.0, 12_000);
    // a hole of 28 s: not read; then +1 with no trade: no price
    recorder.context("BTC", 105.0, 99.9, 99.9, 0.0, 40_000);
    recorder.context("BTC", 106.0, 99.9, 99.9, 0.0, 45_000);
    recorder.finish();
    let read = read_oi_profile(&dir, "BTC", 0, u64::MAX, 0.5, None).unwrap();
    assert_eq!((read.intervals, read.skipped), (3, 1));
    assert!((read.unplaced_oi - 1.0).abs() < 1e-9);
    let at = |level: f64| *read.levels.iter().find(|l| l.level == level).unwrap();
    // 2.5 of new longs: 1.5 of the 3.5 traded at 100.0, 2 at 100.5
    assert!((at(100.0).new_longs - 2.5 * 1.5 / 3.5).abs() < 1e-9);
    assert!((at(100.5).new_longs - 2.5 * 2.0 / 3.5).abs() < 1e-9);
    assert!((at(99.5).longs_closing - 1.5).abs() < 1e-9);
    assert_eq!(at(99.5).new_longs, 0.0);
    assert!((read.totals.new_longs - 2.5).abs() < 1e-9);
    assert!((read.totals.longs_closing - 1.5).abs() < 1e-9);
    assert_eq!(
        (read.totals.new_shorts, read.totals.shorts_closing),
        (0.0, 0.0)
    );
    assert!((read.totals.volume - 6.5).abs() < 1e-9);
    // a window that starts after the first sample keeps it as the baseline
    let later = read_oi_profile(&dir, "BTC", 8_000, u64::MAX, 0.5, None).unwrap();
    assert_eq!(later.intervals, 2);
    assert!((later.totals.longs_closing - 1.5).abs() < 1e-9);
    assert_eq!(later.totals.new_longs, 0.0);
    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------------------------
// the ring as a setting (1.2.3): summaries instead of walks, a size that changes while it records

/// A deterministic stream of numbers, so a ring built twice is the same ring.
struct Lcg(u64);

impl Lcg {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

const COINS: [&str; 3] = ["BTC", "ETH", "SOL"];

/// One session through the ring's own writer: trades (some out of order, as a resubscription
/// brings them), books, context samples, heartbeats, markets followed and dropped, connections
/// that go down and come back, and records the queue dropped. Returns the time it ended at.
fn write_session(ring: &mut Ring, rng: &mut Lcg, mut t: u64, steps: u64) -> u64 {
    let mut tid = t;
    for _ in 0..steps {
        t += 20 + rng.below(1_500);
        let coin = COINS[(rng.below(10) / 4).min(2) as usize];
        let on = rng.below(2);
        let line = match rng.below(100) {
            0..=59 => {
                tid += 1;
                let at = if rng.below(20) == 0 { t - 4_000 } else { t };
                format!(
                    "T {coin} {at} {}.5 0.{:03} {} {tid}",
                    100 + rng.below(9),
                    1 + rng.below(900),
                    if rng.below(2) == 0 { "B" } else { "A" }
                )
            }
            60..=69 => format!("L {coin} {t} 99.5:3,99:4 100.5:2,101:4.5"),
            70..=77 => format!(
                "X {coin} {t} {} 100.25 100.5 0.0000125",
                50_000 + rng.below(400)
            ),
            78..=82 => format!("H {t}"),
            83..=88 => format!("F {coin} {t} {on}"),
            89..=91 => format!("C {t} {on}"),
            92..=93 => format!("D {t} {}", 1 + rng.below(40)),
            _ => format!("R {t}"),
        };
        ring.write(&line, t).unwrap();
    }
    t
}

/// A folder of several sessions, with a ring size that trims the oldest segments, a segment of
/// another format and a segment cut in the middle of a line. Returns the folder and the time its
/// last session ended at.
fn rich_ring(tag: &str, seed: u64) -> (PathBuf, u64) {
    let dir = temp_dir(tag);
    let limits = Limits {
        ring_bytes: 300_000,
        segment_bytes: 3_000,
        queue: 1_000,
    };
    let mut rng = Lcg(seed);
    let mut t = 1_700_000_000_000u64;
    for session in 0..4u64 {
        let mut ring = Ring::open(&dir, limits, t).unwrap();
        for coin in COINS {
            if rng.below(4) != 0 {
                ring.write(&format!("F {coin} {t} 1"), t).unwrap();
            }
        }
        ring.write(&format!("C {t} 1"), t).unwrap();
        t = write_session(&mut ring, &mut rng, t + 1, 1_500 + session * 100);
        // every session ends with every market followed and the connection up, so the next session's
        // start closes a covered stretch at the session's last sign of life
        ring.write(&format!("C {t} 1"), t).unwrap();
        for coin in COINS {
            ring.write(&format!("F {coin} {t} 1"), t).unwrap();
        }
        t += 1_000;
        ring.write(&format!("H {t}"), t).unwrap();
        if session != 3 {
            ring.close().unwrap();
        } else {
            ring.flush().unwrap();
        }
        // the desk was off for a while
        t += 3_600_000;
    }
    // a segment of a later format, and the newest cut in the middle of a line
    fs::write(
        dir.join(segment_name(5, 999_999)),
        "{\"k\":\"schema\",\"schema_version\":9}\nT BTC 600 1 1 B 9\n",
    )
    .unwrap();
    let newest = segments_in(&dir).pop().unwrap();
    let mut text = fs::read_to_string(&newest).unwrap();
    text.push_str("T BTC 1700000099999 10");
    fs::write(&newest, text).unwrap();
    (dir, t - 3_600_000)
}

/// What a read answers by its summaries and what it answers by walking every line.
fn both<T: PartialEq + std::fmt::Debug>(what: &str, read: impl Fn() -> T) {
    let indexed = read();
    index::FULL_WALK.with(|full| full.set(true));
    let walked = read();
    index::FULL_WALK.with(|full| full.set(false));
    assert_eq!(indexed, walked, "{what}");
}

fn all_reads_agree(dir: &Path, end: u64, rng: &mut Lcg, windows: usize) {
    let start = 1_700_000_000_000u64;
    let mut ranges = vec![
        (0, u64::MAX),
        (start, end),
        (end + 10_000, end + 20_000),
        (0, 5),
    ];
    for _ in 0..windows {
        let a = start + rng.below(end - start + 1);
        let width = [1_000, 60_000, 900_000, 5_000_000, 86_400_000][rng.below(5) as usize];
        ranges.push((a, a + width));
    }
    for coin in ["BTC", "ETH", "SOL", "NONE"] {
        for &(from, to) in &ranges {
            let live = [None, Some(end + 5_000)][rng.below(2) as usize];
            let what = format!("{coin} {from}..{to} live {live:?}");
            both(&format!("trades {what}"), || {
                read_trades(dir, coin, from, to, 60, live).unwrap()
            });
            both(&format!("books {what}"), || {
                read_books(dir, coin, from, to, 5_000, 40, live).unwrap()
            });
            both(&format!("flow {what}"), || {
                read_flow(dir, coin, from, to, 60_000, 0.5, live).unwrap()
            });
            both(&format!("context {what}"), || {
                read_context(dir, coin, from, to, 5_000, live).unwrap()
            });
            both(&format!("oi {what}"), || {
                read_oi_profile(dir, coin, from, to, 1.0, live).unwrap()
            });
        }
    }
}

#[test]
fn reads_by_summaries_equal_reads_by_walking_every_line() {
    let (dir, end) = rich_ring("summaries", 7);
    let segments = segments_in(&dir).len();
    assert!(segments > 40, "the ring is many segments: {segments}");
    let mut rng = Lcg(99);
    all_reads_agree(&dir, end, &mut rng, 25);
    // the markets and their counts: the T lines of the segments of this format
    let markets = recorded_markets(&dir).unwrap();
    for coin in COINS {
        let lines = segments_in(&dir)
            .iter()
            .filter_map(|p| fs::read_to_string(p).ok())
            .filter(|text| text.starts_with(HEADER))
            .flat_map(|text| text.lines().map(str::to_string).collect::<Vec<_>>())
            .filter(|line| line.starts_with(&format!("T {coin} ")))
            .count() as u64;
        assert!(lines > 100, "{coin} has trades: {lines}");
        assert_eq!(
            markets.get(coin).copied().unwrap_or(0),
            lines,
            "{coin}: the count of a market is its T lines, as walking them says"
        );
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_folder_without_its_summaries_is_indexed_by_being_read_and_reads_the_same() {
    let (dir, end) = rich_ring("nosummaries", 11);
    let sidecars = |dir: &Path| {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "idx"))
            .count()
    };
    let before = sidecars(&dir);
    assert!(
        before > 10,
        "the writer left a summary for each closed segment: {before}"
    );
    // a folder written before summaries existed: none
    for entry in fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()) {
        if entry.path().extension().is_some_and(|x| x == "idx") {
            fs::remove_file(entry.path()).unwrap();
        }
    }
    assert_eq!(sidecars(&dir), 0);
    let bytes: Vec<(PathBuf, Vec<u8>)> = segments_in(&dir)
        .into_iter()
        .map(|p| {
            let data = fs::read(&p).unwrap();
            (p, data)
        })
        .collect();
    let mut rng = Lcg(5);
    all_reads_agree(&dir, end, &mut rng, 6);
    assert!(
        sidecars(&dir) >= before - 2,
        "reading wrote the summaries back: {} of {before}",
        sidecars(&dir)
    );
    for (path, data) in bytes {
        assert_eq!(fs::read(&path).unwrap(), data, "{path:?} is as it was");
    }
    // a summary that is not for the segment's size is not believed
    let one = segments_in(&dir)[3].clone();
    let mut grown = fs::read_to_string(&one).unwrap();
    grown.push_str("T BTC 1700000000500 100.5 1 B 77\n");
    fs::write(&one, grown).unwrap();
    let read = read_trades(&dir, "BTC", 1_700_000_000_500, 1_700_000_000_500, 10, None).unwrap();
    assert!(read
        .trades
        .iter()
        .any(|t| t.1 == 100.5 && t.2 == 1.0 && t.0 == 1_700_000_000_500));
    let _ = fs::remove_dir_all(dir);
}

/// A ring of 1.2.2: 64 MiB, 4 MiB segments, no summary files. It opens as it is, nothing of it is
/// rewritten, and what it holds is read.
#[test]
fn a_ring_written_by_1_2_2_opens_unchanged() {
    let dir = temp_dir("legacy");
    let t0 = hl_core::now_ms() - 3 * 3_600_000;
    {
        // what the 1.2.2 writer made: the same lines, in segments, and no .idx
        let limits = Limits {
            segment_bytes: 20_000,
            ..Limits::default()
        };
        let mut ring = Ring::open(&dir, limits, t0).unwrap();
        ring.write(&format!("C {t0} 1"), t0).unwrap();
        ring.write(&format!("F BTC {t0} 1"), t0).unwrap();
        let mut rng = Lcg(3);
        let end = write_session(&mut ring, &mut rng, t0 + 1, 3_000);
        ring.close().unwrap();
        assert!(end > t0);
    }
    for entry in fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()) {
        if entry.path().extension().is_some_and(|x| x == "idx") {
            fs::remove_file(entry.path()).unwrap();
        }
    }
    let files = |dir: &Path| -> Vec<(String, Vec<u8>)> {
        segments_in(dir)
            .into_iter()
            .map(|p| {
                (
                    p.file_name().unwrap().to_string_lossy().into_owned(),
                    fs::read(&p).unwrap(),
                )
            })
            .collect()
    };
    let before = files(&dir);
    assert!(before.len() > 5, "{} segments", before.len());
    // the desk starts on it with the default 64 MiB
    let mut recorder = Recorder::start(dir.clone(), t0 + 10_000_000);
    recorder.connection(true, t0 + 10_000_000);
    let status = recorder.status();
    assert!(status.on && status.error.is_none(), "{status:?}");
    assert_eq!(status.ring_bytes, RING_BYTES);
    let held: u64 = before.iter().map(|(_, data)| data.len() as u64).sum();
    assert!(
        status.bytes >= held,
        "what the ring holds counts: {} of {held}",
        status.bytes
    );
    let read = read_trades(&dir, "BTC", 0, u64::MAX, MAX_TRADES, None).unwrap();
    assert!(!read.trades.is_empty());
    recorder.finish();
    let after = files(&dir);
    for (name, data) in &before {
        let kept = after
            .iter()
            .find(|(n, _)| n == name)
            .expect("a segment is still there");
        assert_eq!(&kept.1, data, "{name} is as 1.2.2 left it");
    }
    assert_eq!(
        after.len(),
        before.len() + 1,
        "one new segment: this session"
    );
    let _ = fs::remove_dir_all(dir);
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let until = Instant::now() + crate::test_timing::fuse_secs(10);
    while !done() {
        assert!(Instant::now() < until, "gave up waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// `count` trades of SOL, the writer let to catch up after every chunk (the queue is small on purpose).
fn fill(recorder: &mut Recorder, from_tid: u64, count: u64, t0: u64) {
    let target = recorder.status().written;
    for i in 0..count {
        recorder.trade(&trade(
            "SOL",
            t0 + i,
            "150.25",
            "0.4",
            i % 2 == 0,
            from_tid + i,
        ));
        if (i + 1) % 10_000 == 0 || i + 1 == count {
            let wanted = target + i + 1;
            wait_for("the writer to catch up", || {
                let status = recorder.status();
                status.written + status.dropped >= wanted
            });
        }
    }
    assert_eq!(recorder.status().dropped, 0, "the queue never overflowed");
}

/// The limit holds for each of the six sizes (the choices of Setup, scaled by 1/4096 to keep the
/// test small), and its segments are cut as `Limits::for_ring` says.
#[test]
fn the_limit_is_honoured_for_each_size() {
    for choice in size::CHOICES {
        let ring_bytes = choice / 4_096;
        let limits = Limits {
            ring_bytes,
            segment_bytes: (ring_bytes / 16).max(1_000),
            queue: 20_000,
        };
        let dir = temp_dir("each-size");
        let mut recorder = Recorder::start_with(dir.clone(), limits, 1_000);
        recorder.connection(true, 1_000);
        recorder.follow(&followed(&["SOL"]), 1_000);
        // about three times what the ring may hold: ~48 bytes a trade
        let count = (ring_bytes * 3 / 48).max(2_000);
        fill(&mut recorder, 1, count, 2_000);
        recorder.finish();
        let on_disk: u64 = segments_in(&dir)
            .iter()
            .map(|p| fs::metadata(p).unwrap().len())
            .sum();
        assert!(
            on_disk <= ring_bytes + limits.segment_bytes,
            "{} ring: {on_disk} bytes on disk, the cap {ring_bytes} + a segment {}",
            size::words(choice),
            limits.segment_bytes
        );
        assert!(
            on_disk >= ring_bytes / 2,
            "a ring is used up to its cap: {on_disk} of {ring_bytes}"
        );
        let read = read_trades(&dir, "SOL", 0, u64::MAX, MAX_TRADES, None).unwrap();
        assert_eq!(
            read.trades.last().map(|t| t.0),
            Some(2_000 + count - 1),
            "the newest trade of the {} ring stayed",
            size::words(choice)
        );
        let _ = fs::remove_dir_all(dir);
    }
    // what the desk uses: the segments of a bigger ring are bigger, up to 16 MiB
    assert_eq!(Limits::for_ring(RING_BYTES).segment_bytes, SEGMENT_BYTES);
    assert_eq!(Limits::for_ring(size::GIB).segment_bytes, 16 * 1024 * 1024);
    assert_eq!(
        Limits::for_ring(20 * size::GIB).segment_bytes,
        16 * 1024 * 1024
    );
    let segments = 20 * size::GIB / Limits::for_ring(20 * size::GIB).segment_bytes;
    assert!(segments <= 1_280, "{segments} segments in a 20 GiB ring");
}

/// Growing raises the cap at once; shrinking has the oldest segments deleted, newest kept and
/// readable, and what the preview said would go is what went.
#[test]
fn the_size_changes_while_it_records_and_shrinking_drops_the_oldest() {
    let dir = temp_dir("resize");
    let limits = Limits {
        ring_bytes: 400_000,
        segment_bytes: 10_000,
        queue: 20_000,
    };
    let mut recorder = Recorder::start_with(dir.clone(), limits, 1_000);
    recorder.connection(true, 1_000);
    recorder.follow(&followed(&["SOL"]), 1_000);
    // about 35 bytes a trade: 14,000 of them are more than the 400,000 the ring may hold
    fill(&mut recorder, 1, 14_000, 2_000);
    std::thread::sleep(Duration::from_millis(500));
    let first = recorder.status();
    assert!(
        first.bytes > 300_000 && first.bytes <= 400_000 + 10_000,
        "{first:?}"
    );

    // grow: the cap is the new one, nothing is deleted, more is kept
    recorder.set_ring_bytes(900_000);
    assert_eq!(recorder.status().ring_bytes, 900_000);
    fill(&mut recorder, 100_000, 20_000, 100_000);
    std::thread::sleep(Duration::from_millis(500));
    let grown = recorder.status();
    assert!(
        grown.bytes > 400_000 + 10_000,
        "the ring grew past its old cap: {grown:?}"
    );
    assert!(grown.bytes <= 900_000 + 10_000, "{grown:?}");

    // shrink: say what goes first, then do it
    let before = segments_in(&dir);
    let preview = size::shrink_preview(&dir, 300_000);
    assert!(
        preview.drops_segments > 0 && preview.drops_bytes > 0,
        "{preview:?}"
    );
    recorder.set_ring_bytes(300_000);
    wait_for("the ring to shrink", || {
        recorder.status().bytes <= 300_000 + 10_000
    });
    let shrunk = recorder.status();
    assert_eq!(shrunk.ring_bytes, 300_000);
    let after = segments_in(&dir);
    assert!(!before[0].exists(), "the oldest segment went");
    let gone = (before.len() - after.len()) as u64;
    // the writer counts the bytes it has not flushed yet too: it may take one more than the files said
    assert!(
        gone >= preview.drops_segments && gone <= preview.drops_segments + 1,
        "{gone} segments went, the preview said {preview:?}"
    );
    assert!(
        segment_start(&after[0]) >= preview.keeps_from_ms,
        "the history that stays starts where the preview said, or a segment later"
    );
    // oldest first: every segment that went is older than every one that stayed
    assert!(before[..gone as usize].iter().all(|p| !p.exists()));
    assert!(before[gone as usize..].iter().all(|p| p.exists()));
    // the newest is readable
    recorder.finish();
    let read = read_trades(&dir, "SOL", 0, u64::MAX, MAX_TRADES, None).unwrap();
    assert_eq!(read.trades.last().map(|t| t.0), Some(100_000 + 20_000 - 1));
    assert!(read.trades.len() < 34_000, "the oldest trades are gone");
    // a summary of a segment that went is gone with it
    let orphans = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|x| x == "idx"))
        .filter(|e| !e.path().with_extension("rec").exists())
        .count();
    assert_eq!(orphans, 0);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_size_is_checked_against_the_disk_before_it_is_taken() {
    let dir = temp_dir("plan");
    let gib = size::GIB;
    // the range
    assert!(size::plan(&dir, 10 * 1024, 0, None)
        .unwrap_err()
        .contains("64 MiB to 20 GiB"));
    assert!(size::plan(&dir, 21 * gib, 0, None)
        .unwrap_err()
        .contains("64 MiB to 20 GiB"));
    // the disk: a 20 GiB ring on a drive with 21 GiB free leaves less than the 2 GiB the desk keeps
    let refused = size::plan(&dir, 20 * gib, 0, Some(21 * gib)).unwrap_err();
    assert!(
        refused.contains("20 GiB needs up to 20 GiB more"),
        "{refused}"
    );
    assert!(
        refused.contains("21 GiB free") && refused.contains("keeps 2 GiB free"),
        "{refused}"
    );
    // what the ring holds already counts against what it needs
    let plan = size::plan(&dir, 20 * gib, 15 * gib, Some(8 * gib)).unwrap();
    assert_eq!((plan.grows_by, plan.margin_bytes), (5 * gib, 2 * gib));
    assert!(plan.shrink.is_none());
    // without a reading of the disk only the range is checked
    assert!(size::plan(&dir, 20 * gib, 0, None).is_ok());
    // the margin is a twentieth of a big ring when that is more than 2 GiB
    assert_eq!(size::margin_bytes(20 * gib), 2 * gib);
    assert_eq!(size::margin_bytes(64 * size::MIB), 2 * gib);
    assert_eq!(size::words(64 * size::MIB), "64 MiB");
    assert_eq!(size::words(gib), "1 GiB");
    assert_eq!(size::words(gib + gib / 2), "1.5 GiB");
    // the binary words, never the decimal ones: 1,000,000,000 bytes is not a GiB
    assert_eq!(size::words(1_000_000_000), "954 MiB");
    // a smaller ring says what it drops
    let (ring, _) = rich_ring("plan-ring", 21);
    let held: u64 = segments_in(&ring)
        .iter()
        .map(|p| fs::metadata(p).unwrap().len())
        .sum();
    let plan = size::plan(&ring, 64 * size::MIB, held + size::MIB, Some(100 * gib)).unwrap();
    assert!(plan.shrink.is_none(), "64 MiB holds a ring of {held} bytes");
    let small = size::shrink_preview(&ring, held / 2);
    assert_eq!(small.bytes_now, held);
    assert!(small.drops_bytes >= held / 2 - 3_000 && small.keeps_bytes + small.drops_bytes == held);
    assert!(small.keeps_from_ms > small.first_ms);
    // the newest segment is never dropped
    let nothing = size::shrink_preview(&ring, 1);
    assert_eq!(
        nothing.keeps_from_ms,
        segments_in(&ring).last().and_then(|p| segment_start(p))
    );
    let _ = fs::remove_dir_all(ring);
    let _ = fs::remove_dir_all(dir);
    // the free space of this machine's drive can be read
    assert!(size::free_bytes(&std::env::temp_dir()).is_some_and(|free| free > 0));
}

/// A ring of many GiB built from one real-looking segment (its summary shifted in time for each
/// copy), then asked what the desk asks of it. Not part of the suite:
/// `KERF_RING_DIR=<folder> KERF_RING_GB=20 cargo test -p kerf --lib -- --ignored --nocapture a_big_ring`
#[test]
#[ignore = "builds a ring of gigabytes on disk: run it by hand with KERF_RING_DIR"]
fn a_big_ring_is_read_in_milliseconds() {
    let Ok(base) = std::env::var("KERF_RING_DIR") else {
        panic!("KERF_RING_DIR names the folder the ring is built in");
    };
    let gb: u64 = std::env::var("KERF_RING_GB")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20);
    let dir = PathBuf::from(base).join("ring");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let segment_bytes = 16 * 1024 * 1024u64;
    let count = gb * 1024 * 1024 * 1024 / segment_bytes;
    // One segment of BTC at the rate measured on mainnet (its book once a second, 20 levels a
    // side, about 13 trades a second), made once with 13-digit times; every segment of the ring is
    // a copy of it with its times rewritten to its own four hours, and its summary the template's
    // moved to the same hours. So the lines and the summaries agree, and a read finds real data.
    let day = 86_400_000u64;
    let seg_ms = 4 * 3_600_000u64;
    let start = hl_core::now_ms() - count * seg_ms;
    const BASE: u64 = 1_000_000_000_000;
    let mut text = String::new();
    // the byte offset and the time (ms after BASE) of every time field of the template
    let mut stamps: Vec<(usize, u64)> = Vec::new();
    text.push_str(HEADER);
    text.push('\n');
    {
        let mut rel = 0u64;
        let mut tid = 0u64;
        let bids = "48969:21.71047,48968:1.08396,48967:3.2,48966:0.5,48965:7.1,48964:1.1,48963:0.4,48962:9,48961:2.2,48960:30.5,48959:1.2,48958:0.9,48957:4.4,48956:3,48955:0.2,48954:12,48953:0.1,48952:8.8,48951:0.7,48950:15";
        let asks = "48970:12.1,48971:0.2,48972:3.3,48973:0.9,48974:1.4,48975:6.1,48976:0.3,48977:2,48978:5.5,48979:0.1,48980:9.9,48981:1.7,48982:0.6,48983:2.8,48984:4,48985:0.5,48986:7.7,48987:1.3,48988:2.4,48989:6";
        let mut stamp = |text: &mut String, prefix: &str, rel: u64, rest: &str| {
            text.push_str(prefix);
            stamps.push((text.len(), rel));
            text.push_str(&format!("{}", BASE + rel));
            text.push_str(rest);
            text.push('\n');
        };
        while (text.len() as u64) < segment_bytes - 4_096 {
            rel += 1_000;
            stamp(&mut text, "L BTC ", rel, &format!(" {bids} {asks}"));
            if rel.is_multiple_of(5_000) {
                stamp(
                    &mut text,
                    "X BTC ",
                    rel,
                    " 123456.789 48969.5 48969 0.0000125",
                );
            }
            for k in 0..13u64 {
                tid += 1;
                let rest = format!(
                    " 4896{}.5 0.0{:03} {} {}",
                    k % 3,
                    1 + (tid * 37) % 900,
                    if tid.is_multiple_of(2) { "B" } else { "A" },
                    951_711_843_443_269u64 + tid
                );
                stamp(&mut text, "T BTC ", rel + k * 70, &rest);
            }
            if rel.is_multiple_of(10_000) {
                stamp(&mut text, "H ", rel, "");
            }
        }
    }
    let template = dir.join("template.tmp");
    fs::write(&template, &text).unwrap();
    // its summary, read by the same code that reads any segment
    fs::rename(&template, dir.join("template.rec")).unwrap();
    let proto = index::scan_segment(&dir.join("template.rec")).expect("the template reads");
    fs::remove_file(dir.join("template.rec")).unwrap();
    let bytes = text.into_bytes();
    println!(
        "template: {} bytes, {} time fields, summary {} events",
        bytes.len(),
        stamps.len(),
        proto.events.len()
    );
    let built = Instant::now();
    for i in 0..count {
        let t0 = start + i * seg_ms;
        let path = dir.join(segment_name(t0, i));
        let mut copy = bytes.clone();
        for (at, rel) in &stamps {
            copy[*at..*at + 13].copy_from_slice((t0 + rel).to_string().as_bytes());
        }
        fs::write(&path, &copy).unwrap();
        // the summary of the copy: the template's, its times moved from BASE to this segment's hours
        let mut summary = proto.clone();
        summary.bytes = copy.len() as u64;
        let shift = |t: u64| t - BASE + t0;
        for coin in summary.coins.values_mut() {
            for span in [&mut coin.trades, &mut coin.books, &mut coin.context] {
                if span.n > 0 {
                    span.lo = shift(span.lo);
                    span.hi = shift(span.hi);
                }
            }
            coin.first = shift(coin.first);
        }
        for event in &mut summary.events {
            match event {
                index::Event::Session { t } | index::Event::Alive { t } => *t = shift(*t),
                index::Event::Connection { t, .. } | index::Event::Follow { t, .. } => {
                    *t = shift(*t)
                }
            }
        }
        if i == 0 {
            summary.events.insert(0, index::Event::Session { t: t0 });
            summary
                .events
                .insert(1, index::Event::Connection { t: t0, up: true });
            summary.events.insert(
                2,
                index::Event::Follow {
                    coin: "BTC".into(),
                    t: t0,
                    on: true,
                },
            );
        }
        index::write_sidecar(&path, &summary);
    }
    println!(
        "built {count} segments, {gb} GiB, in {:.1} s",
        built.elapsed().as_secs_f64()
    );
    let end = start + count * seg_ms;
    let timed = |what: &str, f: &mut dyn FnMut()| {
        let t = Instant::now();
        f();
        println!("{what}: {:.1} ms", t.elapsed().as_secs_f64() * 1000.0);
        t.elapsed()
    };
    // the desk starts on it: nothing but a listing
    let mut recorder = None;
    let opened = timed("open the ring and start the writer", &mut || {
        recorder = Some(Recorder::start_with(
            dir.clone(),
            Limits::for_ring(gb * size::GIB),
            end,
        ));
    });
    assert!(opened < Duration::from_secs(3), "{opened:?}");
    let mut recorder = recorder.unwrap();
    let status = recorder.status();
    assert!(
        status.error.is_none() && status.segments >= count,
        "{status:?}"
    );
    let cold = timed(
        "the markets of the status, first time (a summary of every segment is read)",
        &mut || {
            let _ = recorded_markets(&dir).unwrap();
        },
    );
    let warm = timed("the markets of the status, again", &mut || {
        let _ = recorded_markets(&dir).unwrap();
    });
    println!(
        "{} markets, BTC trades counted: {:?}",
        recorded_markets(&dir).unwrap().len(),
        recorded_markets(&dir).unwrap().get("BTC")
    );
    let hour = timed("trades of the last hour", &mut || {
        let read = read_trades(&dir, "BTC", end - 3_600_000, end, 5_000, Some(end)).unwrap();
        println!(
            "  {} trades, coverage {:?}",
            read.trades.len(),
            read.coverage.intervals.len()
        );
    });
    let flow_day = timed(
        "flow of the last day, 1 minute bars with levels",
        &mut || {
            let _ = read_flow(&dir, "BTC", end - day, end, 60_000, 1.0, Some(end)).unwrap();
        },
    );
    if gb <= 4 {
        // what a read was before the summaries: every line of the ring (only on a small ring: this is the cost it had)
        index::FULL_WALK.with(|full| full.set(true));
        let _ = timed(
            "the same flow of the last day by walking every line of the ring (the old way)",
            &mut || {
                let _ = read_flow(&dir, "BTC", end - day, end, 60_000, 1.0, Some(end)).unwrap();
            },
        );
        index::FULL_WALK.with(|full| full.set(false));
    }
    let _ = timed("books of the last 6 hours", &mut || {
        let _ = read_books(
            &dir,
            "BTC",
            end - 6 * 3_600_000,
            end,
            5_000,
            5_000,
            Some(end),
        )
        .unwrap();
    });
    let _ = timed("open interest profile of the last day", &mut || {
        let _ = read_oi_profile(&dir, "BTC", end - day, end, 1.0, Some(end)).unwrap();
    });
    let _ = timed(
        "the whole ring's coverage of BTC (no lines: a trade of 1 ms)",
        &mut || {
            let read = read_trades(&dir, "BTC", end, end, 10, Some(end)).unwrap();
            println!("  intervals {:?}", read.coverage.intervals.len());
        },
    );
    println!("shrink preview 20 GiB -> 2 GiB:");
    let _ = timed("the preview of a shrink to a tenth", &mut || {
        let p = size::shrink_preview(&dir, gb * size::GIB / 10);
        println!(
            "  drops {} segments, {} bytes",
            p.drops_segments, p.drops_bytes
        );
    });
    let _ = timed("shrink to a tenth, taken up by the writer", &mut || {
        recorder.set_ring_bytes(gb * size::GIB / 10);
        wait_for("the big shrink", || {
            recorder.status().bytes <= gb * size::GIB / 10 + segment_bytes
        });
    });
    recorder.finish();
    assert!(cold < Duration::from_secs(10), "{cold:?}");
    assert!(warm < Duration::from_millis(500), "{warm:?}");
    assert!(hour < Duration::from_secs(3), "{hour:?}");
    assert!(flow_day < Duration::from_secs(10), "{flow_day:?}");
    let _ = fs::remove_dir_all(&dir);
}

/// A full disk stops the recording, and it goes on by itself once there is room: the hole is in the coverage and in
/// the count of dropped records, and the tries leave no empty segments behind.
#[test]
fn a_full_disk_stops_the_recording_until_there_is_room() {
    let dir = temp_dir("full");
    let t0 = hl_core::now_ms();
    let mut recorder = Recorder::start(dir.clone(), t0);
    recorder.connection(true, t0);
    recorder.follow(&followed(&["SOL"]), t0);
    recorder.trade(&trade("SOL", t0, "150", "1", true, 1));
    wait_for("the first trade in the file", || {
        read_trades(&dir, "SOL", 0, u64::MAX, 10, None).is_ok_and(|read| read.trades.len() == 1)
    });

    crate::disk::leave_room(&dir, Some(0));
    recorder.trade(&trade("SOL", t0 + 1, "151", "1", true, 2));
    wait_for("the full disk to be noticed", || {
        recorder.status().error.is_some()
    });
    assert!(recorder.disk_full() && recorder.is_on());
    recorder.follow(&followed(&["SOL", "BTC"]), hl_core::now_ms());
    recorder.trade(&trade("SOL", t0 + 2, "152", "1", true, 3));
    // several tries fail
    std::thread::sleep(Duration::from_millis(3 * RESUME_MS));
    assert!(recorder.disk_full());
    // (a try makes a segment and takes it off again: a look in that very moment sees two)
    wait_for("the tries to leave nothing behind", || {
        segments_in(&dir).len() == 1
    });
    let status = recorder.status();
    assert_eq!(
        (status.written, status.dropped >= 2),
        (3, true),
        "{status:?}"
    );

    crate::disk::leave_room(&dir, None);
    wait_for("the recording to go on", || {
        recorder.status().error.is_none()
    });
    assert!(!recorder.disk_full());
    let back = hl_core::now_ms();
    recorder.trade(&trade("SOL", back, "153", "1", true, 4));
    recorder.trade(&trade("BTC", back, "90000", "1", true, 5));
    recorder.finish();

    let read = read_trades(&dir, "SOL", 0, u64::MAX, 10, None).unwrap();
    let prices: Vec<f64> = read.trades.iter().map(|t| t.1).collect();
    assert_eq!(prices, [150.0, 153.0], "{read:?}");
    assert_eq!(read.coverage.intervals.len(), 2, "{read:?}");
    assert!(read.dropped >= 2, "{read:?}");
    let read = read_trades(&dir, "BTC", 0, u64::MAX, 10, None).unwrap();
    assert_eq!(
        (read.trades.len(), read.coverage.intervals.len()),
        (1, 1),
        "a market followed while the disk was full: {read:?}"
    );
    let _ = fs::remove_dir_all(dir);
}
