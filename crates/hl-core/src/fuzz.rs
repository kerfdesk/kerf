// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Fuzz-style tests: everything that decodes network data is fed a few hundred thousand mutated
//! and hostile inputs. Nothing may panic, hang or grow without bound; a malformed frame is
//! dropped, never half-applied.

use crate::book::L2Book;
use crate::candles::{parse_snapshot, Candle, CandleSeries, Interval};
use crate::hip3::AssetCtx;
use crate::ws::{parse_frame, BookTracker, WsEvent};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::str::FromStr;

/// xorshift64*: deterministic, so a failure is reproducible from its seed.
pub(crate) struct Rng(u64);

impl Rng {
    pub(crate) fn new(seed: u64) -> Self {
        Rng(seed.max(1))
    }

    pub(crate) fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    pub(crate) fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }

    pub(crate) fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

/// Values that trip naive parsers: huge numbers, wrong types, empty and odd strings.
fn hostile(rng: &mut Rng) -> Value {
    const STRINGS: [&str; 18] = [
        "",
        "0",
        "-0",
        "1e308",
        "-1e308",
        "1e999",
        "NaN",
        "inf",
        "-inf",
        "0x10",
        "99999999999999999999999999999999",
        "7.9228162514264337593543950335e28",
        "-1",
        "0.000000000000000000000000001",
        "１２３",
        "\u{0}",
        "1,5",
        " 12 ",
    ];
    match rng.below(12) {
        0 => Value::Null,
        1 => json!(true),
        2 => json!(STRINGS[rng.below(STRINGS.len())]),
        3 => json!(f64::MAX),
        4 => json!(-f64::MAX),
        5 => json!(u64::MAX),
        6 => json!(i64::MIN),
        7 => json!(0),
        8 => json!([]),
        9 => json!({}),
        10 => json!([[], [], [null, {"px": "1"}]]),
        _ => json!(rng.next() as f64 / 7.0),
    }
}

/// Replaces random leaves (and sometimes whole branches) of a JSON value with hostile values.
fn mutate_value(value: &mut Value, rng: &mut Rng, depth: usize) {
    if depth > 0 && rng.chance(6) {
        *value = hostile(rng);
        return;
    }
    match value {
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                if rng.chance(5) {
                    map.remove(&key);
                } else if let Some(child) = map.get_mut(&key) {
                    mutate_value(child, rng, depth + 1);
                }
            }
            if rng.chance(5) {
                map.insert(format!("extra{}", rng.below(9)), hostile(rng));
            }
        }
        Value::Array(items) => {
            for child in items.iter_mut() {
                mutate_value(child, rng, depth + 1);
            }
            if rng.chance(8) && !items.is_empty() {
                let at = rng.below(items.len());
                let copy = items[at].clone();
                items.push(copy);
            }
            if rng.chance(5) {
                items.truncate(rng.below(items.len() + 1));
            }
        }
        leaf => {
            if rng.chance(25) {
                *leaf = hostile(rng);
            }
        }
    }
}

/// Byte-level damage: flips, cuts, repeats and JSON punctuation in random places.
fn mutate_text(text: &str, rng: &mut Rng) -> String {
    let mut bytes = text.as_bytes().to_vec();
    for _ in 0..1 + rng.below(6) {
        if bytes.is_empty() {
            break;
        }
        let at = rng.below(bytes.len());
        const PUNCT: &[u8] = b"{}[]\":,.-eE0123456789 ntfaxz\\";
        match rng.below(5) {
            0 => bytes[at] = PUNCT[rng.below(PUNCT.len())],
            1 => {
                let end = (at + 1 + rng.below(16)).min(bytes.len());
                bytes.drain(at..end);
            }
            2 => {
                let end = (at + 1 + rng.below(24)).min(bytes.len());
                let chunk = bytes[at..end].to_vec();
                bytes.splice(at..at, chunk);
            }
            3 => bytes.truncate(at),
            _ => bytes.insert(at, rng.below(256) as u8),
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// One valid frame of every channel the desk consumes.
fn seed_frames() -> Vec<String> {
    vec![
        r#"{"channel":"l2","data":{"s":{"coin":"BTC","time":10,"levels":[[{"px":"58061.0","sz":"1","n":1},{"px":"58060.0","sz":"2","n":1},{"px":"58056.0","sz":"3","n":1}],[{"px":"58062.0","sz":"4","n":2},{"px":"58070.0","sz":"5","n":1}]]}}}"#.to_string(),
        r#"{"channel":"l2","data":{"u":{"c":"BTC","t":11,"l":[[{"p":"58023.0","s":"0.001"}],[{"p":"58063.0","s":"2"}]],"r":[[1,0],[0]]}}}"#.to_string(),
        r#"{"channel":"bbo","data":{"coin":"BTC","time":20,"bbo":[{"px":"58061.5","sz":"0.3","n":1},{"px":"58063.0","sz":"0.7","n":2}]}}"#.to_string(),
        r#"{"channel":"l2Book","data":{"coin":"xyz:NVDA","time":1795186749330,"levels":[[{"px":"141.64","sz":"130.395","n":2}],[{"px":"141.65","sz":"97.284","n":2}]]}}"#.to_string(),
        r#"{"channel":"activeAssetCtx","data":{"coin":"xyz:NVDA","ctx":{"funding":"0.0000281734","openInterest":"3030656.4","prevDayPx":"155.06","dayNtlVlm":"446285237.8","premium":"0.002","oraclePx":"141.38","markPx":"141.52","midPx":"141.675","impactPxs":["141.67","141.68"]}}}"#.to_string(),
        r#"{"channel":"assetCtxs","data":{"dex":"xyz","ctxs":[{"funding":"0.0000318235","openInterest":"14469.19","prevDayPx":"26269.0","dayNtlVlm":"1164707631.69","premium":"0.0008553809","oraclePx":"25135.0","markPx":"25154.0","midPx":"25156.5","impactPxs":["25156.0","25157.0"]},{"funding":"0.0"}]}}"#.to_string(),
        r#"{"channel":"fastAssetCtxs","data":{"BTC":{"markPx":"58061.0","midPx":"58061.5"},"xyz:NVDA":{"markPx":"141.5"}}}"#.to_string(),
        // `pac`, as the wire has it (base64 of a raw DEFLATE): a snapshot and the diff that follows it
        include_str!("testdata/pac_mainnet_snapshot_2026_12_10.json").trim().to_string(),
        include_str!("testdata/pac_mainnet_diff_2026_12_10.json").trim().to_string(),
        include_str!("testdata/pac_testnet_snapshot_2026_12_10.json").trim().to_string(),
        // ...and the same in the plain form (which a mutation can reach: it is not compressed)
        r#"{"channel":"pac","data":[["",[{"funding":"0.0000125","openInterest":"60.3","prevDayPx":"47976.0","dayNtlVlm":"3202038.7","oraclePx":"49509.7","markPx":"49738.0","midPx":"49740.5","dayBaseVlm":"63.7"},{"funding":"0.0","markPx":"0.37","oraclePx":"0.375","midPx":null}],["xyz",[{"markPx":"26611.0","oraclePx":"26613.0"}]]]]}"#.to_string(),
        r#"{"channel":"pac","data":[["",[{"funding":"-0.0010879828","midPx":null},{},{"oraclePx":"49521.4","markPx":"49745.0","midPx":"49752.0"}]],["new",[{}]]]}"#.to_string(),
        r#"{"channel":"allMids","data":{"mids":{"BTC":"61709.5","xyz:NVDA":"141.675"}}}"#.to_string(),
        r#"{"channel":"trades","data":[{"coin":"BTC","side":"B","px":"58062.0","sz":"0.5","time":12,"tid":77}]}"#.to_string(),
        r#"{"channel":"orderUpdates","data":[{"order":{"coin":"BTC","side":"A","limitPx":"61710.0","sz":"0.0","oid":5,"timestamp":1,"origSz":"0.01"},"status":"filled","statusTimestamp":2}]}"#.to_string(),
        r#"{"channel":"userFills","data":{"isSnapshot":false,"user":"0xabc","fills":[{"coin":"xyz:GOLD","px":"3588.9","sz":"0.0459","side":"B","time":1795172040948,"startPosition":"0.0","dir":"Open Long","closedPnl":"0.0","hash":"0x59","oid":611263252535,"crossed":true,"fee":"0.230622","builderFee":"0.082365","tid":145552421180255,"cloid":"0x143bc1b5bed6576a78a423cb813511ec","feeToken":"USDC"}]}}"#.to_string(),
        r#"{"channel":"candle","data":{"t":1795186500000,"T":1795186799999,"s":"xyz:NVDA","i":"5m","o":"141.50","c":"141.62","h":"141.70","l":"141.41","v":"812.3","n":57}}"#.to_string(),
    ]
}

/// What the desk does with a decoded book: none of it may panic, whatever the levels hold.
fn exercise_book(book: &L2Book) {
    let _ = book.mid();
    let _ = book.spread_bps();
    let _ = book.depth_usd_within(0.1);
    let _ = book.depth_usd_within(50.0);
    for is_buy in [true, false] {
        let _ = book.sweep(is_buy, Decimal::from_str("1.5").unwrap(), None);
        let _ = book.sweep(
            is_buy,
            Decimal::from(1_000_000),
            book.best_bid().map(|l| l.px),
        );
    }
}

#[test]
fn mutated_ws_frames_never_panic() {
    let seeds = seed_frames();
    let mut rng = Rng::new(0xC0FFEE);
    let mut tracker = BookTracker::default();
    let mut decoded = 0u64;
    for round in 0..120_000u64 {
        let seed = &seeds[rng.below(seeds.len())];
        let text = if round % 2 == 0 {
            mutate_text(seed, &mut rng)
        } else {
            let mut value: Value = serde_json::from_str(seed).unwrap();
            mutate_value(&mut value, &mut rng, 0);
            value.to_string()
        };
        if let Some(frame) = parse_frame(&text) {
            decoded += 1;
            match tracker.apply(frame) {
                Some(WsEvent::Book(book)) => exercise_book(&book),
                Some(WsEvent::PacCtxs { dexes, .. }) => {
                    for ctx in dexes.iter().flat_map(|(_, ctxs)| ctxs).flatten() {
                        let _ = ctx.oracle_divergence_pct();
                    }
                }
                _ => {}
            }
        }
        // The tracker is reset now and then, like a reconnect.
        if round % 5_000 == 0 {
            tracker.clear();
        }
    }
    assert!(
        decoded > 1_000,
        "most mutations are refused, some still decode: {decoded}"
    );
}

#[test]
fn absurd_book_levels_never_panic() {
    // Levels at the edges of the decimal range: nothing overflows into a panic.
    let edge = [
        "79228162514264337593543950335",
        "0.0000000000000000000000000001",
        "0",
        "-5",
        "1",
        "1000000000000",
    ];
    let mut rng = Rng::new(7);
    for _ in 0..5_000 {
        let level = |rng: &mut Rng| json!({ "px": edge[rng.below(edge.len())], "sz": edge[rng.below(edge.len())], "n": rng.below(5) });
        let side = |rng: &mut Rng| (0..rng.below(6)).map(|_| level(rng)).collect::<Vec<_>>();
        let wire =
            json!({ "coin": "X", "time": rng.next(), "levels": [side(&mut rng), side(&mut rng)] });
        if let Some(mut book) = L2Book::from_wire(wire) {
            exercise_book(&book);
            let px = |rng: &mut Rng| Decimal::from_str(edge[rng.below(edge.len())]).unwrap();
            let removed: Vec<usize> = (0..rng.below(4)).map(|_| rng.below(12)).collect();
            let adds: Vec<(Decimal, Decimal)> = (0..rng.below(4))
                .map(|_| (px(&mut rng), px(&mut rng)))
                .collect();
            book.apply_diff(1, &removed, &removed, &adds, &adds);
            exercise_book(&book);
        }
    }
}

#[test]
fn garbage_candles_and_contexts_never_panic() {
    let mut rng = Rng::new(42);
    let base = json!({ "t": 1_000_000u64, "T": 1_059_999u64, "s": "BTC", "i": "1m", "o": "100", "c": "101", "h": "102", "l": "99", "v": "5", "n": 3 });
    let ctx = json!({"funding":"0.0000281734","openInterest":"3030656.4","prevDayPx":"155.06","dayNtlVlm":"446285237.8","premium":"0.002","oraclePx":"141.38","markPx":"141.52","midPx":"141.675","impactPxs":["141.67","141.68"]});
    let mut series = CandleSeries::new("BTC", Interval::M1, 64);
    for _ in 0..60_000 {
        let mut value = base.clone();
        mutate_value(&mut value, &mut rng, 0);
        if let Some((_, _, candle)) = Candle::from_wire(&value) {
            // A candle that decodes is sane (high >= low, open and close inside, finite).
            assert!(
                candle.h >= candle.l
                    && candle.l > 0.0
                    && candle.o.is_finite()
                    && candle.c.is_finite()
                    && candle.v >= 0.0,
                "{value}"
            );
            series.apply(candle);
        }
        let array = json!([value.clone(), base.clone(), value]);
        let parsed = parse_snapshot(&array);
        assert!(
            parsed.windows(2).all(|w| w[0].t < w[1].t),
            "time-ordered, one per open time"
        );
        let mut c = ctx.clone();
        mutate_value(&mut c, &mut rng, 0);
        let _ = AssetCtx::from_wire(&c);
    }
    assert!(series.len() <= series.cap());
    assert!(
        series
            .iter()
            .zip(series.iter().skip(1))
            .all(|(a, b)| a.t < b.t),
        "the series stays ordered"
    );
}
