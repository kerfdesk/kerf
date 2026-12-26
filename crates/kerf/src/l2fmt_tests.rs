// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use hl_engines::l2lab::Tape;
use std::path::PathBuf;
use std::str::FromStr;

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-l2fmt-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn header() -> Header {
    Header {
        app: "kerf test".into(),
        market: "BTC".into(),
        network: "mainnet".into(),
        source: "test".into(),
        start_ms: 1_700_000_000_000,
        px_decimals: 1,
        sz_decimals: 5,
        tick_size: Header::step_text(1),
        lot_size: Header::step_text(5),
        levels: 20,
        streams: vec!["book".into(), "trades".into(), "reference:binance".into()],
        ..Header::default()
    }
}

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

fn level(px: i64, sz: i64) -> Level {
    Level {
        px: Decimal::new(px, 1),
        sz: Decimal::new(sz, 5),
        n: 1,
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// A market that moves: the whole book of each update (`levels` a side, best first), in the
/// units of `header()`, and the prints between them.
struct Market {
    rng: Rng,
    mid: i64,
    bids: Vec<(i64, i64)>,
    asks: Vec<(i64, i64)>,
}

impl Market {
    fn new(seed: u64) -> Market {
        let mut m = Market {
            rng: Rng(seed | 1),
            mid: 970_000,
            bids: Vec::new(),
            asks: Vec::new(),
        };
        m.rebuild();
        m
    }

    fn rebuild(&mut self) {
        self.bids = (0..20)
            .map(|i| {
                (
                    self.mid - 5 - 10 * i,
                    10_000 + (self.rng.below(900_000) as i64),
                )
            })
            .collect();
        self.asks = (0..20)
            .map(|i| {
                (
                    self.mid + 5 + 10 * i,
                    10_000 + (self.rng.below(900_000) as i64),
                )
            })
            .collect();
    }

    /// One update: a level or two change size, now and then the market steps (and the window
    /// with it).
    fn step(&mut self) {
        match self.rng.below(12) {
            0 => {
                self.mid += 10;
                self.bids.insert(0, (self.mid - 5, 50_000));
                self.bids.truncate(20);
                self.asks.remove(0);
                let last = self.asks.last().unwrap().0;
                self.asks.push((last + 10, 70_000));
            }
            1 => {
                self.mid -= 10;
                self.asks.insert(0, (self.mid + 5, 40_000));
                self.asks.truncate(20);
                self.bids.remove(0);
                let last = self.bids.last().unwrap().0;
                self.bids.push((last - 10, 60_000));
            }
            2 => {
                // a level thins to nothing and a book with fewer levels follows; a book that
                // is short enough is made whole again
                if self.bids.len() > 12 {
                    let at = self.rng.below(self.bids.len() as u64 - 1) as usize;
                    self.bids.remove(at);
                } else {
                    self.rebuild();
                }
            }
            _ => {
                for _ in 0..1 + self.rng.below(3) {
                    let side = if self.rng.below(2) == 0 {
                        &mut self.bids
                    } else {
                        &mut self.asks
                    };
                    let i = self.rng.below(side.len() as u64) as usize;
                    side[i].1 = 10_000 + self.rng.below(900_000) as i64;
                }
            }
        }
    }

    fn levels(side: &[(i64, i64)]) -> Vec<Level> {
        side.iter().map(|(px, sz)| level(*px, *sz)).collect()
    }
}

/// Everything a run of a market writes, and what the file must give back.
fn record(
    path: &Path,
    seed: u64,
    updates: usize,
    frame_every: usize,
    finish: Option<&str>,
) -> (Vec<Event>, usize) {
    let header = header();
    let mut encoder = FrameEncoder::new(&header);
    let mut writer = FileWriter::create(path, &header).unwrap();
    let mut market = Market::new(seed);
    let mut expect: Vec<Event> = Vec::new();
    let mut t = header.start_ms;
    let mut tid = 9_000_000_000_000_000u64;
    let mut frames = 0;
    for n in 0..updates {
        t += 40 + market.rng.below(200);
        if n % 3 == 0 {
            let buy = market.rng.below(2) == 0;
            let px = if buy {
                market.asks[0].0
            } else {
                market.bids[0].0
            };
            let sz = 100 + market.rng.below(5_000) as i64;
            tid += 1 + market.rng.below(3);
            assert!(encoder.trade(t, Decimal::new(px, 1), Decimal::new(sz, 5), buy, tid));
            expect.push(Event::Trade {
                t_ms: t,
                px,
                sz,
                buy,
                tid,
            });
        }
        if n % 7 == 0 {
            let bid = 97_000.0 + (n as f64) * 0.05;
            assert!(encoder.reference(t, 0, bid, bid + 0.5));
            let (b, a) = (
                (bid * 10.0).round() as i64,
                ((bid + 0.5) * 10.0).round() as i64,
            );
            expect.push(Event::Reference {
                t_ms: t,
                source: 0,
                bid: b,
                ask: a,
            });
        }
        market.step();
        // the first book of a frame is whole; one unchanged since the one before is not written
        assert!(encoder.book(
            t,
            &Market::levels(&market.bids),
            &Market::levels(&market.asks)
        ));
        expect.push(Event::Book {
            t_ms: t,
            bids: market.bids.clone(),
            asks: market.asks.clone(),
        });
        if n % frame_every == frame_every - 1 {
            if let Some((raw, stats)) = encoder.take() {
                writer.data(&raw, &stats).unwrap();
                frames += 1;
            }
        }
    }
    if let Some((raw, stats)) = encoder.take() {
        writer.data(&raw, &stats).unwrap();
        frames += 1;
    }
    match finish {
        Some(reason) => {
            writer.finish(reason).unwrap();
        }
        None => drop(writer),
    }
    (expect, frames)
}

fn read_all(path: &Path) -> (Vec<Event>, Option<String>, bool) {
    let mut tape = FileTape::open(path).unwrap();
    let mut events = Vec::new();
    while let Some(event) = tape.next_event() {
        events.push(event);
    }
    let damage = tape.damage().map(str::to_string);
    (events, damage, tape.complete())
}

#[test]
fn a_recording_reads_back_exactly() {
    let dir = scratch("roundtrip");
    let path = dir.join("a.kl2");
    let (expect, frames) = record(&path, 1, 3_000, 40, Some("finished"));
    assert!(frames > 50);
    let (events, damage, complete) = read_all(&path);
    assert!(complete && damage.is_none(), "{damage:?}");
    // the books come back whole (the tape's order differs only by the sort within a frame)
    let books = |list: &[Event]| -> Vec<Event> {
        list.iter()
            .filter(|e| matches!(e, Event::Book { .. }))
            .cloned()
            .collect()
    };
    assert_eq!(books(&events), books(&expect));
    let other = |list: &[Event]| -> Vec<Event> {
        list.iter()
            .filter(|e| !matches!(e, Event::Book { .. }))
            .cloned()
            .collect()
    };
    assert_eq!(other(&events), other(&expect));
    assert_eq!(events.len(), expect.len());
    let info = inspect(&path).unwrap();
    assert!(info.complete && info.problem.is_none());
    assert_eq!(info.market, "BTC");
    assert_eq!(info.books, 3_000);
    assert_eq!(info.trades, 1_000);
    assert_eq!(info.dropped, 0);
    assert_eq!(info.network, "mainnet");
    assert!(info.duration_ms > 100_000);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_same_inputs_make_the_same_file() {
    let dir = scratch("same");
    let (a, b) = (dir.join("a.kl2"), dir.join("b.kl2"));
    record(&a, 5, 1_500, 25, Some("finished"));
    record(&b, 5, 1_500, 25, Some("finished"));
    assert_eq!(std::fs::read(&a).unwrap(), std::fs::read(&b).unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn updates_cost_a_few_bytes_each() {
    let dir = scratch("size");
    let path = dir.join("a.kl2");
    record(&path, 3, 10_000, 100, Some("finished"));
    let size = std::fs::metadata(&path).unwrap().len();
    // 10,000 book updates of a 20-level book, a third of them with a print and a seventh with a
    // reference quote: a whole book is about 100 bytes of numbers, an update a handful
    assert!(size < 10_000 * 24, "{size} bytes for 10,000 updates");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A frame stands on its own: its first book is whole, and nothing in it refers to the frame
/// before.
#[test]
fn every_frame_can_be_read_alone() {
    let dir = scratch("alone");
    let path = dir.join("a.kl2");
    record(&path, 9, 600, 50, Some("finished"));
    let mut reader = Reader::open(&path).unwrap();
    let mut frames = Vec::new();
    while let Some(raw) = reader.next_frame() {
        frames.push(raw);
    }
    assert!(frames.len() >= 10);
    for raw in &frames {
        let mut events = Vec::new();
        decode_frame(raw, 20, &mut events).unwrap();
        let first = events
            .iter()
            .find(|e| matches!(e, Event::Book { .. }))
            .unwrap();
        let Event::Book { bids, asks, .. } = first else {
            unreachable!()
        };
        assert!(!bids.is_empty() && !asks.is_empty());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_book_with_a_level_gone_or_new_at_the_edge_of_the_window_is_exact() {
    // the window is cut by the decoder, so a level that fell out is not listed; one that is
    // removed inside it is
    let mut encoder = FrameEncoder::new(&Header {
        levels: 4,
        ..header()
    });
    type Side = Vec<(i64, i64)>;
    let books: Vec<(Side, Side)> = vec![
        (
            vec![(1000, 5), (990, 6), (980, 7), (970, 8)],
            vec![(1010, 5), (1020, 6)],
        ),
        // a new best bid pushes the last one out of the window
        (
            vec![(1005, 1), (1000, 5), (990, 6), (980, 7)],
            vec![(1010, 5), (1020, 6)],
        ),
        // a level inside goes, the one beyond the window comes in
        (
            vec![(1005, 1), (1000, 5), (980, 7), (970, 8)],
            vec![(1010, 5)],
        ),
        // the whole bid side goes, and an ask level appears
        (vec![], vec![(1010, 5), (1015, 9)]),
        // and the bids come back
        (vec![(900, 3)], vec![(1010, 5), (1015, 9)]),
    ];
    let mut t = 1_000;
    for (bids, asks) in &books {
        t += 10;
        let to_levels = |side: &Vec<(i64, i64)>| -> Vec<Level> {
            side.iter()
                .map(|(px, sz)| Level {
                    px: Decimal::new(*px, 1),
                    sz: Decimal::new(*sz, 5),
                    n: 1,
                })
                .collect()
        };
        assert!(encoder.book(t, &to_levels(bids), &to_levels(asks)));
    }
    let (raw, stats) = encoder.take().unwrap();
    assert_eq!(stats.books, 5);
    let mut events = Vec::new();
    decode_frame(&raw, 4, &mut events).unwrap();
    assert_eq!(events.len(), 5);
    for (event, (bids, asks)) in events.iter().zip(&books) {
        let Event::Book {
            bids: got_bids,
            asks: got_asks,
            ..
        } = event
        else {
            panic!()
        };
        assert_eq!((got_bids, got_asks), (bids, asks));
    }
}

#[test]
fn an_update_that_changes_nothing_is_not_written() {
    let mut encoder = FrameEncoder::new(&header());
    let bids = [level(1000, 5), level(999, 6)];
    let asks = [level(1001, 5)];
    assert!(encoder.book(1_000, &bids, &asks));
    let len = encoder.len();
    assert!(encoder.book(1_050, &bids, &asks));
    assert_eq!(encoder.len(), len);
    let (_, stats) = encoder.take().unwrap();
    assert_eq!(stats.books, 1);
}

#[test]
fn what_the_format_cannot_hold_is_counted_as_dropped_and_said() {
    let dir = scratch("drops");
    let path = dir.join("a.kl2");
    let header = header();
    let mut encoder = FrameEncoder::new(&header);
    let mut writer = FileWriter::create(&path, &header).unwrap();
    assert!(encoder.book(1_000, &[level(1000, 5)], &[level(1001, 5)]));
    // a price with two decimals on a market of one
    assert!(!encoder.trade(1_010, d("100.05"), d("0.5"), true, 7));
    // a size finer than the lot
    assert!(!encoder.trade(1_020, d("100.0"), d("0.000001"), true, 8));
    assert!(!encoder.book(
        1_030,
        &[Level {
            px: d("99.95"),
            sz: d("1"),
            n: 1
        }],
        &[level(1001, 5)]
    ));
    assert!(!encoder.reference(1_040, 0, f64::NAN, 1.0));
    // the recorder lost two more (its queue was full)
    encoder.dropped(1_050, 2);
    assert!(encoder.trade(1_060, d("100.0"), d("0.5"), false, 9));
    let (raw, stats) = encoder.take().unwrap();
    assert_eq!(stats.dropped, 6);
    writer.data(&raw, &stats).unwrap();
    writer.finish("finished").unwrap();
    let (events, damage, complete) = read_all(&path);
    assert!(complete && damage.is_none());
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
    assert_eq!(dropped, 6);
    assert_eq!(inspect(&path).unwrap().dropped, 6);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A file cut anywhere is read up to its last whole frame and says that it was cut; one cut
/// inside the header is refused.
#[test]
fn a_truncated_file_is_read_to_its_last_whole_frame() {
    let dir = scratch("cut");
    let path = dir.join("a.kl2");
    record(&path, 2, 800, 40, Some("finished"));
    let bytes = std::fs::read(&path).unwrap();
    let (whole, _, _) = read_all(&path);
    let books = |list: &[Event]| {
        list.iter()
            .filter(|e| matches!(e, Event::Book { .. }))
            .count()
    };
    let cut = dir.join("cut.kl2");
    let mut last = 0usize;
    for at in (0..bytes.len()).step_by(bytes.len() / 60 + 1) {
        std::fs::write(&cut, &bytes[..at]).unwrap();
        match FileTape::open(&cut) {
            Err(error) => assert!(at < 14 + 1024, "{at}: {error}"),
            Ok(mut tape) => {
                let mut events = Vec::new();
                while let Some(event) = tape.next_event() {
                    events.push(event);
                }
                assert!(!tape.complete(), "{at}");
                assert!(tape.damage().is_some(), "{at}");
                // never more than the whole file, and more of it the later the cut
                assert!(books(&events) <= books(&whole));
                assert!(books(&events) >= last, "{at}: {} < {last}", books(&events));
                last = books(&events);
            }
        }
    }
    // half a file: not complete, and the listing says what it still holds
    std::fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
    let info = inspect(&cut).unwrap();
    assert!(
        !info.complete
            && info
                .problem
                .as_deref()
                .is_some_and(|p| p.contains("cut off") || p.contains("not finished")),
        "{info:?}"
    );
    assert!(info.books > 0 && info.books < 800);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_recording_without_its_end_is_not_finished_and_still_reads() {
    let dir = scratch("noend");
    let path = dir.join("a.kl2");
    let (expect, _) = record(&path, 4, 500, 50, None);
    let (events, damage, complete) = read_all(&path);
    assert!(!complete);
    assert!(damage.unwrap().contains("not finished"));
    assert_eq!(events.len(), expect.len());
    let info = inspect(&path).unwrap();
    assert!(!info.complete);
    assert_eq!(info.books, 500);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_damaged_frame_stops_the_read_and_the_earlier_ones_stay() {
    let dir = scratch("bad");
    let path = dir.join("a.kl2");
    record(&path, 6, 800, 40, Some("finished"));
    let good = std::fs::read(&path).unwrap();
    let (all, _, _) = read_all(&path);
    let mut bytes = good.clone();
    // a byte in the middle of the file, inside some frame's data
    let at = bytes.len() / 2;
    bytes[at] ^= 0x55;
    std::fs::write(&path, &bytes).unwrap();
    let (events, damage, complete) = read_all(&path);
    assert!(!complete);
    let damage = damage.expect("the damage is said");
    assert!(
        damage.contains("damaged") || damage.contains("cut off"),
        "{damage}"
    );
    assert!(!events.is_empty() && events.len() < all.len());
    // what was read before the damage is exactly what the file held there
    assert_eq!(events[..events.len().min(10)], all[..events.len().min(10)]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_file_of_another_version_is_refused_in_words() {
    let dir = scratch("version");
    let path = dir.join("a.kl2");
    record(&path, 7, 100, 50, Some("finished"));
    let good = std::fs::read(&path).unwrap();
    // a newer format
    let mut newer = good.clone();
    newer[8..10].copy_from_slice(&2u16.to_le_bytes());
    std::fs::write(&path, &newer).unwrap();
    let error = FileTape::open(&path).err().unwrap();
    assert!(
        error.contains("newer") && error.contains("update KERF"),
        "{error}"
    );
    // format 0 and not a recording at all
    let mut zero = good.clone();
    zero[8..10].copy_from_slice(&0u16.to_le_bytes());
    std::fs::write(&path, &zero).unwrap();
    assert!(FileTape::open(&path).is_err());
    std::fs::write(&path, b"this is a text file, not a recording").unwrap();
    assert!(FileTape::open(&path)
        .err()
        .unwrap()
        .contains("not a KERF L2 recording"));
    std::fs::write(&path, b"").unwrap();
    assert!(FileTape::open(&path).is_err());
    // a header that says it is of a newer schema
    let newer_schema = Header {
        schema_version: 9,
        ..header()
    };
    let json = serde_json::to_vec(&newer_schema).unwrap();
    let mut file = MAGIC.to_vec();
    file.extend_from_slice(&VERSION.to_le_bytes());
    file.extend_from_slice(&(json.len() as u32).to_le_bytes());
    file.extend_from_slice(&json);
    file.extend_from_slice(&crc32(&json).to_le_bytes());
    std::fs::write(&path, &file).unwrap();
    assert!(FileTape::open(&path).err().unwrap().contains("newer"));
    // a header whose checksum fails
    let mut damaged = good.clone();
    damaged[20] ^= 0x01;
    std::fs::write(&path, &damaged).unwrap();
    assert!(FileTape::open(&path).err().unwrap().contains("checksum"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_crc_and_the_numbers_are_the_standard_ones() {
    // the zip / PNG check value
    assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    assert_eq!(crc32(b""), 0);
    let mut buf = Vec::new();
    for v in [0u64, 1, 127, 128, 300, 1 << 40, u64::MAX] {
        put_varint(&mut buf, v);
    }
    for v in [0i64, -1, 1, -64, 64, i64::MIN, i64::MAX] {
        put_signed(&mut buf, v);
    }
    let mut cur = Cursor { data: &buf, at: 0 };
    for v in [0u64, 1, 127, 128, 300, 1 << 40, u64::MAX] {
        assert_eq!(cur.varint().unwrap(), v);
    }
    for v in [0i64, -1, 1, -64, 64, i64::MIN, i64::MAX] {
        assert_eq!(cur.signed().unwrap(), v);
    }
    assert!(cur.done());
    // a number that never ends, or does not fit
    let mut long = Cursor {
        data: &[0xff; 11],
        at: 0,
    };
    assert!(long.varint().is_err());
}

#[test]
fn garbage_in_a_frame_is_an_error_not_a_panic() {
    let mut rng = Rng(99);
    for round in 0..300 {
        let n = 1 + rng.below(80) as usize;
        let raw: Vec<u8> = (0..n).map(|_| rng.next() as u8).collect();
        let mut events = Vec::new();
        let _ = decode_frame(&raw, 20, &mut events);
        let _ = round;
    }
    // a book of changes with nothing before it
    let mut raw = Vec::new();
    put_varint(&mut raw, 1_000);
    raw.push(T_DELTA);
    put_signed(&mut raw, 0);
    put_varint(&mut raw, 0);
    put_varint(&mut raw, 0);
    assert!(decode_frame(&raw, 20, &mut Vec::new())
        .unwrap_err()
        .contains("before the whole book"));
}

#[test]
fn references_and_gaps_come_back() {
    let mut encoder = FrameEncoder::new(&header());
    assert!(encoder.reference(1_000, 0, 97_000.0, 97_000.5));
    assert!(
        encoder.reference(1_001, 0, 97_000.0, 97_000.5),
        "an identical quote is not an error"
    );
    assert!(encoder.reference(1_002, 0, 96_999.9, 97_000.6));
    encoder.connection(1_003, false);
    encoder.connection(1_900, true);
    let (raw, stats) = encoder.take().unwrap();
    assert_eq!((stats.reference, stats.gaps), (2, 1));
    let mut events = Vec::new();
    decode_frame(&raw, 20, &mut events).unwrap();
    assert_eq!(
        events,
        vec![
            Event::Reference {
                t_ms: 1_000,
                source: 0,
                bid: 970_000,
                ask: 970_005
            },
            Event::Reference {
                t_ms: 1_002,
                source: 0,
                bid: 969_999,
                ask: 970_006
            },
            Event::Gap {
                t_ms: 1_003,
                up: false
            },
            Event::Gap {
                t_ms: 1_900,
                up: true
            },
        ]
    );
    // the encoder is empty after a frame is taken, and starts the next with a whole book
    assert!(encoder.is_empty() && encoder.take().is_none());
}
