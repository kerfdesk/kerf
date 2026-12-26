// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use hl_core::book::Level;
use hl_engines::l2lab::Tape;
use hl_engines::l2sim::Event;
use rust_decimal::Decimal;

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-l2rec-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn header(coin: &str) -> Header {
    header_of(&Market {
        coin,
        network: "mainnet",
        source: "test",
        asset_id: 0,
        sz_decimals: 5,
        spot: false,
        growth_mode: false,
        maker_fee: 0.00015,
        taker_fee: 0.00045,
        reference: true,
    })
}

fn book(coin: &str, t: u64, bid: i64, sz: i64) -> L2Book {
    let level = |px: i64, sz: i64| Level {
        px: Decimal::new(px, 1),
        sz: Decimal::new(sz, 5),
        n: 1,
    };
    L2Book {
        coin: coin.into(),
        time_ms: t,
        bids: (0..5).map(|i| level(bid - 10 * i, sz + i)).collect(),
        asks: (0..5).map(|i| level(bid + 10 + 10 * i, sz + i)).collect(),
    }
}

fn trade(coin: &str, t: u64, tid: u64, buy: bool) -> Trade {
    Trade {
        coin: coin.into(),
        side: if buy { "B" } else { "A" }.into(),
        px: Decimal::new(970_000, 1),
        sz: Decimal::new(1_000, 5),
        time: t,
        tid,
        users: None,
    }
}

fn read(path: &Path) -> (Vec<Event>, bool) {
    let mut tape = l2fmt::FileTape::open(path).unwrap();
    let mut events = Vec::new();
    while let Some(event) = tape.next_event() {
        events.push(event);
    }
    (events, tape.complete())
}

#[test]
fn a_recording_is_made_listed_read_and_deleted() {
    let dir = scratch("life");
    let mut rec = L2Recorder::new();
    assert!(!rec.is_on() && rec.coin().is_none());
    let t0 = 1_700_000_000_000u64;
    let path = rec
        .start(&dir, header("BTC"), 5, Limits::default(), t0)
        .unwrap();
    assert!(path.starts_with(&dir) && path.to_string_lossy().ends_with(".kl2"));
    assert!(rec.is_on() && rec.coin() == Some("BTC"));
    assert_eq!(
        rec.busy_file(),
        path.file_name().map(|n| n.to_string_lossy().into_owned())
    );
    // a second one is refused while this one runs
    assert!(rec
        .start(&dir, header("ETH"), 5, Limits::default(), t0)
        .unwrap_err()
        .contains("BTC"));
    // Binance's BTC pair, scaled to this market's units (1: the same price)
    rec.follow_reference("BTCUSDT".into(), 1.0);
    for i in 0..300u64 {
        let t = t0 + i * 100;
        rec.on_book(
            &book("BTC", t, 970_000 + (i as i64 % 7) * 10, 5_000 + i as i64),
            t,
        );
        // another market's book and trade are not ours
        rec.on_book(&book("ETH", t, 3_000, 100), t);
        rec.on_trade(&trade("BTC", t, 1_000 + i, i % 2 == 0), t);
        rec.on_trade(&trade("BTC", t, 1_000 + i, i % 2 == 0), t);
        rec.on_trade(&trade("ETH", t, 5_000 + i, true), t);
        if i % 50 == 0 {
            rec.on_reference_quote("BTCUSDT", 97_000.0 + i as f64, 97_000.5 + i as f64, t);
            // a symbol that is not the one followed is not recorded
            rec.on_reference_quote("ETHUSDT", 3_000.0 + i as f64, 3_000.5 + i as f64, t);
        }
        assert_eq!(rec.tick(t), None);
    }
    rec.on_connection(false, t0 + 31_000);
    rec.on_connection(true, t0 + 32_000);
    let status = rec.status(t0 + 33_000);
    assert!(status.on && status.coin.as_deref() == Some("BTC"));
    assert_eq!(status.elapsed_ms, 33_000);
    rec.stop("stopped", t0 + 33_000);
    assert!(!rec.is_on());
    rec.wait();
    let status = rec.status(t0 + 34_000);
    assert!(
        !status.on && !status.finishing && status.error.is_none(),
        "{status:?}"
    );
    assert_eq!(status.last.as_deref(), Some("ended: stopped"));
    assert_eq!(
        (status.books, status.trades, status.reference),
        (300, 300, 6),
        "{status:?}"
    );
    assert_eq!(status.dropped, 0);

    let (events, complete) = read(&path);
    assert!(complete);
    let count = |f: fn(&Event) -> bool| events.iter().filter(|e| f(e)).count();
    assert_eq!(count(|e| matches!(e, Event::Book { .. })), 300);
    // a trade delivered twice (a resubscription replays) is kept once
    assert_eq!(count(|e| matches!(e, Event::Trade { .. })), 300);
    assert_eq!(count(|e| matches!(e, Event::Reference { .. })), 6);
    assert_eq!(count(|e| matches!(e, Event::Gap { up: false, .. })), 1);

    let listed = list(&dir);
    assert_eq!(listed.len(), 1);
    let info = &listed[0];
    assert_eq!(
        (info.market.as_str(), info.network.as_str()),
        ("BTC", "mainnet")
    );
    assert!(info.complete && info.problem.is_none());
    assert_eq!(info.books, 300);
    assert!(info.duration_ms >= 29_000 && info.bytes > 100);
    assert_eq!(folder_bytes(&dir), info.bytes);
    // it can be deleted by its name, and only by a name
    assert!(delete(&dir, "../elsewhere.kl2").is_err());
    delete(&dir, &info.name).unwrap();
    assert!(list(&dir).is_empty());
    assert!(delete(&dir, &info.name).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_recording_ends_at_its_duration_cap_and_at_its_size_cap() {
    let dir = scratch("caps");
    let t0 = 1_700_000_000_000u64;
    // the duration: one minute
    let mut rec = L2Recorder::new();
    rec.start(&dir, header("BTC"), 1, Limits::default(), t0)
        .unwrap();
    rec.on_book(&book("BTC", t0, 970_000, 5_000), t0);
    assert_eq!(rec.tick(t0 + 59_999), None);
    assert_eq!(rec.tick(t0 + 60_000).as_deref(), Some("duration cap"));
    assert!(!rec.is_on());
    rec.wait();
    assert_eq!(
        rec.status(t0 + 61_000).last.as_deref(),
        Some("ended: duration cap")
    );
    let info = list(&dir).remove(0);
    assert!(info.complete, "{info:?}");

    // the size: a cap of a few hundred bytes is reached by the first frames
    let mut rec = L2Recorder::new();
    let small = Limits {
        max_bytes: 300,
        ..Limits::default()
    };
    rec.start(&dir, header("ETH"), 10, small, t0).unwrap();
    let mut why = None;
    for i in 0..200u64 {
        let t = t0 + i * 400;
        rec.on_book(
            &book(
                "ETH",
                t,
                970_000 + (i as i64 % 9) * 10,
                5_000 + 7 * i as i64,
            ),
            t,
        );
        why = rec.tick(t);
        if why.is_some() {
            break;
        }
        // let the writer have a go now and then
        if i % 20 == 19 {
            std::thread::sleep(Duration::from_millis(60));
        }
    }
    assert_eq!(why.as_deref(), Some("size cap"));
    rec.wait();
    let files = list(&dir);
    assert_eq!(files.len(), 2);
    assert!(files.iter().all(|f| f.complete));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_folder_has_a_cap_and_a_new_recording_waits_for_room() {
    let dir = scratch("folder");
    let t0 = 1_700_000_000_000u64;
    let tiny = Limits {
        folder_bytes: 500,
        ..Limits::default()
    };
    // a file already there, bigger than the cap
    std::fs::write(dir.join("old.kl2"), vec![0u8; 800]).unwrap();
    let mut rec = L2Recorder::new();
    let error = rec.start(&dir, header("BTC"), 5, tiny, t0).unwrap_err();
    assert!(
        error.contains("cap") && error.contains("delete a recording"),
        "{error}"
    );
    assert!(!rec.is_on());
    // the old file is no recording: the listing says so, and deleting it makes room
    let listed = list(&dir);
    assert_eq!(listed.len(), 1);
    assert!(listed[0].problem.is_some() && !listed[0].complete);
    delete(&dir, "old.kl2").unwrap();
    rec.start(&dir, header("BTC"), 5, tiny, t0).unwrap();
    rec.stop("stopped", t0 + 1);
    rec.wait();
    // minutes outside 1..=240 are refused
    for minutes in [0, 241, 10_000] {
        let mut rec = L2Recorder::new();
        assert!(rec
            .start(&dir, header("BTC"), minutes, Limits::default(), t0)
            .is_err());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A writer that cannot keep up costs frames, not the core: they are counted, and the count is
/// written into the file.
#[test]
fn a_full_queue_drops_frames_and_the_file_says_how_many() {
    let dir = scratch("drops");
    let t0 = 1_700_000_000_000u64;
    let mut rec = L2Recorder::new();
    // the writer's queue holds one frame; the writer looks at it every 20 ms
    rec.start_with_queue(&dir, header("BTC"), 5, Limits::default(), t0, 1)
        .unwrap();
    // five frames of a few books each, sealed at once: one fits, four are lost
    for frame in 0..5u64 {
        for i in 0..3u64 {
            let t = t0 + frame * 2_000 + i * 10;
            rec.on_book(&book("BTC", t, 970_000 + (i as i64) * 10, 5_000), t);
        }
        // a frame closes on its age: the next record after a second seals it
    }
    let t_last = t0 + 5 * 2_000;
    rec.on_book(&book("BTC", t_last, 970_000, 5_000), t_last);
    let lost_before_write = rec.status(t_last).dropped;
    assert!(lost_before_write > 0, "{:?}", rec.status(t_last));
    // The frame that carries the debt must find the queue empty, or it is lost as well. The last
    // book sealed the frame it was in, so each of the 16 books recorded so far is in a frame the
    // writer has written, in one the queue refused (only books were lost: `dropped`), or still in
    // the queue. The queue is empty when the first two account for all of them. A busy machine
    // can keep the writer from its 20 ms look for a long time, so this waits for that, not for a
    // fixed time.
    let recorded = 5 * 3 + 1;
    let deadline = std::time::Instant::now() + crate::test_timing::fuse_secs(30);
    loop {
        let status = rec.status(t_last);
        if status.books + status.dropped >= recorded {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the writer never emptied its queue: {status:?}"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    // later records carry the debt into the file
    rec.on_book(&book("BTC", t_last + 2_500, 970_010, 5_000), t_last + 2_500);
    rec.stop("stopped", t_last + 5_000);
    rec.wait();
    let (events, complete) = read(&dir.join(rec.status(0).file.unwrap()));
    assert!(complete);
    let dropped: u64 = events
        .iter()
        .map(|e| {
            if let Event::Dropped { count, .. } = e {
                *count
            } else {
                0
            }
        })
        .sum();
    assert!(dropped > 0, "the lost records are written into the file");
    assert_eq!(dropped, lost_before_write);
    assert_eq!(list(&dir)[0].dropped, dropped);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn file_names_and_stamps_are_safe_and_unique() {
    assert_eq!(stamp_of(0), "19700101-000000");
    assert_eq!(stamp_of(1_700_000_000_000), "20231114-221320");
    assert_eq!(stamp_of(951_782_400_000), "20000229-000000");
    let dir = scratch("names");
    let first = unique_path(&dir, "xyz:NVDA", "main/net", 1_700_000_000_000);
    assert_eq!(
        first.file_name().unwrap().to_string_lossy(),
        "xyz-NVDA-main-net-20231114-221320.kl2"
    );
    std::fs::write(&first, b"x").unwrap();
    let second = unique_path(&dir, "xyz:NVDA", "main/net", 1_700_000_000_000);
    assert_ne!(first, second);
    assert!(second.to_string_lossy().ends_with("-1.kl2"));
    // only names of files that are recordings of this folder resolve
    for bad in [
        "",
        "../x.kl2",
        "a/b.kl2",
        "a\\b.kl2",
        "C:x.kl2",
        ".x.kl2",
        "x.txt",
        "x",
        "nothing.kl2",
    ] {
        assert!(resolve(&dir, bad).is_err(), "{bad:?}");
    }
    assert!(resolve(&dir, &first.file_name().unwrap().to_string_lossy()).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_header_of_a_market_carries_its_units() {
    let perp = header("BTC");
    assert_eq!((perp.px_decimals, perp.sz_decimals), (1, 5));
    assert_eq!(
        (perp.tick_size.as_str(), perp.lot_size.as_str()),
        ("0.1", "0.00001")
    );
    assert_eq!(perp.levels, 20);
    assert!(perp.streams.contains(&"reference:binance".to_string()));
    let spot = header_of(&Market {
        coin: "@107",
        network: "testnet",
        source: "cli",
        asset_id: 10_107,
        sz_decimals: 2,
        spot: true,
        growth_mode: false,
        maker_fee: 0.0004,
        taker_fee: 0.0007,
        reference: false,
    });
    assert_eq!(
        spot.px_decimals, 6,
        "a spot pair counts up to 8 decimals, less its size decimals"
    );
    assert!(spot.spot && !spot.streams.contains(&"reference:binance".to_string()));
}

/// Found on mainnet on 2026-12-09: the feed ran 2.5 s behind this machine's clock. A frame's age
/// was the clock's time less the exchange's time of its first record, so every record was sealed
/// as a frame of its own, and one message of more prints than the queue holds frames lost the
/// prints past it (counted as dropped, and gone). A frame's age is read from one clock now.
#[test]
fn a_feed_behind_the_clock_keeps_its_frames_and_loses_nothing() {
    let dir = scratch("lag");
    let mut rec = L2Recorder::new();
    let t0 = 1_700_000_000_000u64;
    let path = rec
        .start(&dir, header("BTC"), 5, Limits::default(), t0)
        .unwrap();
    // what the exchange stamps is 2.5 s older than the clock that receives it
    let lag = 2_500;
    rec.on_book(&book("BTC", t0 - lag, 970_000, 5_000), t0);
    // one message of 200 prints: they arrive at one moment
    for i in 0..200u64 {
        rec.on_trade(&trade("BTC", t0 - lag + 10, 1 + i, i % 2 == 0), t0 + 10);
    }
    assert_eq!(rec.tick(t0 + 20), None);
    assert_eq!(rec.status(t0 + 20).dropped, 0, "the queue refused a frame");
    // a second later the frame is due, lag or no lag
    rec.on_book(&book("BTC", t0 - lag + 1_100, 970_010, 5_001), t0 + 1_100);
    rec.stop("stopped", t0 + 1_200);
    rec.wait();
    let status = rec.status(t0 + 1_300);
    assert_eq!(
        (status.books, status.trades, status.dropped),
        (2, 200, 0),
        "{status:?}"
    );
    assert!(
        status.frames <= 3,
        "{} frames for 202 records",
        status.frames
    );
    let (events, complete) = read(&path);
    assert!(complete);
    let count = |f: fn(&Event) -> bool| events.iter().filter(|e| f(e)).count();
    assert_eq!(count(|e| matches!(e, Event::Trade { .. })), 200);
    assert_eq!(count(|e| matches!(e, Event::Book { .. })), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The recordings that come with KERF stand beside the person's own: found by name, listed when the
/// folder has none of that name, and never the ones a delete reaches.
#[test]
fn a_sample_that_comes_with_kerf_is_found_beside_the_folder() {
    let own = scratch("own");
    let shipped = scratch("shipped");
    let name = format!("BTC-sample.{EXTENSION}");
    std::fs::write(shipped.join(&name), b"not a recording").unwrap();

    assert_eq!(
        find(&own, Some(&shipped), &name).unwrap(),
        shipped.join(&name)
    );
    assert!(find(&own, None, &name).is_err());
    assert!(find(&own, Some(&shipped), "../BTC-sample.kl2").is_err());
    let listed = samples(Some(&shipped), &own);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].name, name);
    assert!(list(&own).is_empty() && folder_bytes(&own) == 0);
    assert!(delete(&own, &name).is_err());
    assert!(
        shipped.join(&name).is_file(),
        "a delete never reaches a sample"
    );

    // a recording of the person's own with that name is the one that plays, and it is listed once
    std::fs::write(own.join(&name), b"mine").unwrap();
    assert_eq!(find(&own, Some(&shipped), &name).unwrap(), own.join(&name));
    assert!(samples(Some(&shipped), &own).is_empty());
    for dir in [own, shipped] {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The sample of the release: real BTC, whole, under 1 MB, and a replay runs on it.
#[test]
fn the_sample_of_the_release_is_whole_and_small() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples")
        .join(SUBDIR)
        .join("BTC-sample.kl2");
    let info = l2fmt::inspect(&path).unwrap();
    assert!(info.bytes <= 1_000_000, "{} bytes", info.bytes);
    assert_eq!(
        (info.market.as_str(), info.network.as_str()),
        ("BTC", "mainnet")
    );
    assert!(info.complete && info.problem.is_none() && info.dropped == 0 && info.gaps == 0);
    assert!(
        info.duration_ms >= 5 * 60_000 && info.books > 1_000 && info.trades > 100,
        "{info:?}"
    );
    let replay = crate::l2run::run_file(&path, &Default::default(), &mut |_: f64| true);
    assert!(replay.is_ok(), "{:?}", replay.err());
}
