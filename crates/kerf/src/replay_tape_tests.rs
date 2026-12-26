// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::l2fmt::{FileWriter, FrameEncoder, Header};

/// What a test tape holds, in the tape's own time.
#[derive(Clone)]
pub(crate) enum Rec {
    /// (t, bids, asks) as (price, size) in units of the decimals
    Book(u64, Vec<(i64, i64)>, Vec<(i64, i64)>),
    /// (t, price, size, buyer took the ask, tid)
    Trade(u64, i64, i64, bool, u64),
}

/// Writes a finished recording of `market` that started at `start_ms`.
pub(crate) fn write_tape(
    path: &Path,
    market: &str,
    start_ms: u64,
    decimals: (u32, u32),
    recs: &[Rec],
) {
    let header = Header {
        app: "kerf test".into(),
        market: market.into(),
        network: "mainnet".into(),
        source: "test".into(),
        start_ms,
        px_decimals: decimals.0,
        sz_decimals: decimals.1,
        tick_size: Header::step_text(decimals.0),
        lot_size: Header::step_text(decimals.1),
        levels: 20,
        streams: vec!["book".into(), "trades".into()],
        ..Header::default()
    };
    let mut encoder = FrameEncoder::new(&header);
    let mut writer = FileWriter::create(path, &header).unwrap();
    let level = |(px, sz): &(i64, i64)| Level {
        px: Decimal::new(*px, decimals.0),
        sz: Decimal::new(*sz, decimals.1),
        n: 1,
    };
    for rec in recs {
        match rec {
            Rec::Book(t, bids, asks) => {
                let (b, a): (Vec<Level>, Vec<Level>) = (
                    bids.iter().map(level).collect(),
                    asks.iter().map(level).collect(),
                );
                assert!(encoder.book(*t, &b, &a));
            }
            Rec::Trade(t, px, sz, buy, tid) => {
                assert!(encoder.trade(
                    *t,
                    Decimal::new(*px, decimals.0),
                    Decimal::new(*sz, decimals.1),
                    *buy,
                    *tid
                ));
            }
        }
    }
    if let Some((raw, stats)) = encoder.take() {
        writer.data(&raw, &stats).unwrap();
    }
    writer.finish("test").unwrap();
}

/// A folder of its own for one test.
pub(crate) fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-tape-{tag}-{}-{}",
        std::process::id(),
        hl_core::now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const S: u64 = 1_765_000_800_000; // a whole hour + 0 s

fn btc_tape(dir: &Path) -> PathBuf {
    let path = dir.join("BTC-test.kl2");
    let book = |t| Rec::Book(t, vec![(1_000_000, 2_000)], vec![(1_000_050, 3_000)]);
    write_tape(
        &path,
        "BTC",
        S + 600_000,
        (1, 3),
        &[
            book(S + 600_000),
            Rec::Trade(S + 630_000, 1_000_050, 500, true, 11),
            Rec::Trade(S + 670_000, 1_000_000, 200, false, 12),
            Rec::Book(
                S + 680_000,
                vec![(1_000_010, 1_000)],
                vec![(1_000_050, 3_000)],
            ),
        ],
    );
    path
}

#[test]
fn the_tape_starts_within_an_hour_at_the_minute_it_was_recorded() {
    let h = HOUR_MS;
    assert_eq!(delta_for(S + 23 * 60_000, S + h + 5 * 60_000, h), h);
    assert_eq!(
        delta_for(S, S + h, h),
        h,
        "exactly on the hour: it starts now"
    );
    assert_eq!(delta_for(S, S + h + 1, h), 2 * h);
    assert_eq!(
        delta_for(S, S - 5, h),
        0,
        "a tape of the future plays at its time"
    );
    assert_eq!(
        delta_for(S, S + 30 * 24 * h, h),
        30 * 24 * h,
        "a month later: the same minute of the hour"
    );
    // a person who does not want to wait: within five minutes, at a minute that keeps 5m candles whole
    let soon = TapeStart::Soon.step_ms();
    let now = S + 9 * h + 7 * 60_000 + 1;
    let delta = delta_for(S, now, soon);
    assert!(S + delta >= now && S + delta < now + 5 * 60_000);
    assert_eq!(delta % (5 * 60_000), 0);
    assert_eq!(TapeStart::Hour.step_ms(), h);
    for start in [TapeStart::Soon, TapeStart::Hour] {
        assert_eq!(TapeStart::named(start.word()), start);
        assert_eq!(json!(start), json!(start.word()));
    }
    assert_eq!(TapeStart::named(""), TapeStart::Soon);
}

/// The tape plays its market to the core and to the sockets, with every stamp moved by Δ, and
/// answers the bot's reads of that market and of no other.
#[test]
fn a_tape_plays_its_market_and_answers_for_it_alone() {
    let file = btc_tape(&scratch("plays"));
    let now = S + 600_000 + HOUR_MS - 10_000;
    let (tape, reader) = open(&file, now, TapeStart::Hour).unwrap();
    assert_eq!(
        (tape.coin.as_str(), tape.delta_ms, tape.start_ms),
        ("BTC", HOUR_MS, S + 600_000 + HOUR_MS)
    );
    assert_eq!(tape.end_ms, S + 680_000 + HOUR_MS);
    // before it starts: the market is refused with when it starts
    let Answer::No(why) = tape.info("l2Book", &json!({ "type": "l2Book", "coin": "BTC" }), now)
    else {
        panic!()
    };
    assert!(why.contains("starts in 10 s"), "{why}");
    let mut frames = tape.frames();
    let (core, mut to_core) = mpsc::unbounded_channel();
    let mut waited = Vec::new();
    tape.play(reader, &core, &mut |t| waited.push(t));
    let d = HOUR_MS;
    assert_eq!(
        waited,
        vec![
            S + 600_000 + d,
            S + 630_000 + d,
            S + 670_000 + d,
            S + 680_000 + d
        ]
    );
    // the core: books and prints of the tape, stamped in desk time
    let mut seen = Vec::new();
    while let Ok(CoreMsg::Tape(m)) = to_core.try_recv() {
        seen.push(match m.event {
            WsEvent::Book(b) => format!("book {} {} {}", b.time_ms - d, b.bids[0].px, b.asks[0].sz),
            WsEvent::Trades(t) => format!(
                "trade {} {} {} {}",
                t[0].time - d,
                t[0].side,
                t[0].px,
                t[0].sz
            ),
            _ => "other".into(),
        });
    }
    assert_eq!(
        seen,
        [
            format!("book {} 100000.0 3.000", S + 600_000),
            format!("trade {} B 100005.0 0.500", S + 630_000),
            format!("trade {} A 100000.0 0.200", S + 670_000),
            format!("book {} 100001.0 3.000", S + 680_000),
        ]
    );
    // the sockets: the streams in the hub's words
    let mut keys = Vec::new();
    while let Ok(HubEvent::Frame(f)) = frames.try_recv() {
        keys.push(f.key.clone());
    }
    for key in [
        "l2Book:BTC",
        "bbo:BTC",
        "allMids",
        "trades:BTC",
        "candle:BTC:1m",
        "candle:BTC:1d",
    ] {
        assert!(keys.iter().any(|k| k == key), "{key} in {keys:?}");
    }
    // the reads
    let at = S + 700_000 + d;
    let Answer::No(ended) = tape.info("l2Book", &json!({ "coin": "BTC" }), at) else {
        panic!()
    };
    assert!(ended.contains("has ended"), "{ended}");
    assert_eq!(
        tape.info("allMids", &json!({}), at),
        Answer::Now(json!({ "BTC": "100003" }))
    );
    let Answer::Now(trades) = tape.info("recentTrades", &json!({ "coin": "BTC" }), at) else {
        panic!()
    };
    assert_eq!(trades.as_array().unwrap().len(), 2);
    assert_eq!(trades[1]["side"], "A");
    assert_eq!(trades[1]["time"], S + 670_000 + d);
    let Answer::No(other) = tape.info("l2Book", &json!({ "coin": "ETH" }), at) else {
        panic!()
    };
    assert!(other.contains("ETH is not on the tape"), "{other}");
    assert_eq!(tape.info("meta", &json!({}), at), Answer::Pass);
    // the candles of the tape: 1m of the two prints, at desk time
    let candles = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m",
        "startTime": S + 600_000 + d, "endTime": at } });
    let Answer::Now(rows) = tape.info("candleSnapshot", &candles, at) else {
        panic!()
    };
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!(rows[0]["t"], S + 600_000 + d);
    assert_eq!(rows[0]["T"], S + 660_000 + d - 1);
    assert_eq!(
        (
            rows[0]["o"].as_str(),
            rows[0]["v"].as_str(),
            rows[0]["n"].as_u64()
        ),
        (Some("100005.0"), Some("0.500"), Some(1))
    );
    // before the tape: the exchange's candles of the same hours, moved by Δ
    let warm = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "5m",
        "startTime": S + 600_000 + d - 3_600_000, "endTime": at } });
    let Answer::Before(asked) = tape.info("candleSnapshot", &warm, at) else {
        panic!()
    };
    assert_eq!(asked["req"]["startTime"], S + 600_000 - 3_600_000);
    assert_eq!(asked["req"]["endTime"], S + 600_000);
    let exchange = json!([
        { "t": S + 300_000, "T": S + 600_000 - 1, "s": "BTC", "i": "5m", "o": "1", "c": "2", "h": "2", "l": "1", "v": "9", "n": 4 },
        { "t": S + 600_000, "T": S + 900_000 - 1, "s": "BTC", "i": "5m", "o": "3", "c": "3", "h": "3", "l": "3", "v": "1", "n": 1 },
    ]);
    let merged = tape.candles_with(exchange, &warm);
    let merged = merged.as_array().unwrap();
    assert_eq!(
        merged.len(),
        2,
        "the exchange's candle the tape has begun is the tape's: {merged:?}"
    );
    assert_eq!(
        (merged[0]["t"].as_u64(), merged[0]["n"].as_u64()),
        (Some(S + 300_000 + d), Some(4))
    );
    assert_eq!(
        (merged[1]["t"].as_u64(), merged[1]["n"].as_u64()),
        (Some(S + 600_000 + d), Some(2))
    );
    // the socket's subscriptions
    assert!(tape
        .serves(&json!({ "type": "trades", "coin": "BTC" }))
        .is_ok());
    assert!(tape
        .serves(&json!({ "type": "candle", "coin": "BTC", "interval": "15m" }))
        .is_ok());
    assert!(tape.serves(&json!({ "type": "allMids" })).is_ok());
    assert!(tape
        .serves(&json!({ "type": "l2Book", "coin": "ETH" }))
        .unwrap_err()
        .contains("not on the tape"));
    assert!(tape
        .serves(&json!({ "type": "l2Book", "coin": "BTC", "nSigFigs": 3 }))
        .is_err());
    assert!(tape
        .serves(&json!({ "type": "activeAssetCtx", "coin": "BTC" }))
        .is_err());
}

/// The live socket's frames of the tape's market are not this desk's market any more.
#[test]
fn the_live_market_of_the_tape_is_taken_out() {
    let (tape, _) = open(&btc_tape(&scratch("hides")), S, TapeStart::Hour).unwrap();
    let book = |coin: &str| {
        WsEvent::Book(L2Book {
            coin: coin.into(),
            time_ms: 1,
            bids: vec![],
            asks: vec![],
        })
    };
    assert!(tape.hides(&mut book("BTC")));
    assert!(!tape.hides(&mut book("ETH")));
    let trade = |coin: &str| Trade {
        coin: coin.into(),
        side: "B".into(),
        px: Decimal::ONE,
        sz: Decimal::ONE,
        time: 1,
        tid: 1,
        users: None,
    };
    let mut both = WsEvent::Trades(vec![trade("BTC"), trade("ETH")]);
    assert!(!tape.hides(&mut both));
    assert!(matches!(&both, WsEvent::Trades(t) if t.len() == 1 && t[0].coin == "ETH"));
    let mut only = WsEvent::Trades(vec![trade("BTC")]);
    assert!(tape.hides(&mut only));
    let mut mids = WsEvent::Mids {
        dex: None,
        mids: [("BTC".to_string(), 1.0), ("ETH".to_string(), 2.0)].into(),
    };
    assert!(!tape.hides(&mut mids));
    assert!(matches!(&mids, WsEvent::Mids { mids, .. } if mids.len() == 1));
}
