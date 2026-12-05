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
        started.elapsed() < Duration::from_secs(2),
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
    assert_eq!(status.dropped, 0, "{status:?}");
    assert_eq!(status.written, total + 3, "{status:?}");
    calls.sort_unstable();
    // a call never waits for the writer (a debug build on a busy machine stays far below this)
    let p99 = calls[calls.len() * 99 / 100];
    assert!(p99 < 1_000_000, "a call took {p99} ns at p99");
    let btc = read_trades(&dir, "BTC", 0, u64::MAX, MAX_TRADES, None).unwrap();
    let eth = read_trades(&dir, "ETH", 0, u64::MAX, MAX_TRADES, None).unwrap();
    assert_eq!(
        (btc.trades.len() + eth.trades.len()) as u64,
        total.min(2 * MAX_TRADES as u64)
    );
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
