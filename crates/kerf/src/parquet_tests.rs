// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

// The files in testdata/parquet were written by a small stdlib-only writer and read back with
// hyparquet (another reader) before they were kept: 40 one-minute BTC-like bars from
// 2025-11-24 16:00 UTC, in several layouts.
const T0: i64 = 1_764_000_000_000;

fn file(name: &str) -> &'static [u8] {
    match name {
        "bars_plain" => include_bytes!("testdata/parquet/bars_plain.parquet"),
        "bars_snappy_dict" => include_bytes!("testdata/parquet/bars_snappy_dict.parquet"),
        "bars_gzip_v2" => include_bytes!("testdata/parquet/bars_gzip_v2.parquet"),
        "bars_zstd_dict_v2" => include_bytes!("testdata/parquet/bars_zstd_dict_v2.parquet"),
        "mixed_zstd" => include_bytes!("testdata/parquet/mixed_zstd.parquet"),
        "iso_dates" => include_bytes!("testdata/parquet/iso_dates.parquet"),
        other => panic!("no fixture {other}"),
    }
}

fn floats(table: &Table, name: &str) -> Vec<Option<f64>> {
    match &table.columns[name] {
        Column::Float(v) => v.clone(),
        Column::Int { values, .. } => values.iter().map(|v| v.map(|v| v as f64)).collect(),
        other => panic!("{name} is {other:?}"),
    }
}

#[test]
fn every_layout_reads_the_same_bars() {
    for name in [
        "bars_plain",
        "bars_snappy_dict",
        "bars_gzip_v2",
        "bars_zstd_dict_v2",
    ] {
        let table = read(file(name), &[]).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(table.rows, 40, "{name}");
        assert_eq!(
            table.names,
            ["timestamp", "open", "high", "low", "close", "volume"],
            "{name}"
        );
        let Column::Int { values, unit } = &table.columns["timestamp"] else {
            panic!("{name}: timestamp is not an integer column");
        };
        assert_eq!(*unit, Some(TimeUnit::Millis), "{name}");
        assert_eq!(values.len(), 40, "{name}");
        assert_eq!(values[0], Some(T0));
        assert_eq!(values[39], Some(T0 + 39 * 60_000));
        let (open, high, low, close, volume) = (
            floats(&table, "open"),
            floats(&table, "high"),
            floats(&table, "low"),
            floats(&table, "close"),
            floats(&table, "volume"),
        );
        assert_eq!(
            (open[0], high[0], low[0], close[0], volume[0]),
            (
                Some(60_000.0),
                Some(60_003.25),
                Some(59_982.25),
                Some(59_985.0),
                Some(1.5)
            ),
            "{name}"
        );
        assert_eq!(
            (open[39], high[39], low[39], close[39], volume[39]),
            (
                Some(60_000.0),
                Some(60_010.75),
                Some(59_997.25),
                Some(60_007.5),
                Some(2.5)
            ),
            "{name}"
        );
        // every bar's close is the next one's open
        for i in 1..40 {
            assert_eq!(open[i], close[i - 1], "{name} bar {i}");
        }
    }
}

#[test]
fn only_the_columns_asked_for_are_read() {
    let table = read(file("bars_zstd_dict_v2"), &["TIMESTAMP", "close"]).unwrap();
    let mut keys: Vec<&String> = table.columns.keys().collect();
    keys.sort();
    assert_eq!(keys, ["close", "timestamp"]);
    assert_eq!(table.names.len(), 6);
}

#[test]
fn optional_columns_keep_their_nulls() {
    let table = read(file("mixed_zstd"), &[]).unwrap();
    assert_eq!(table.rows, 12);
    let Column::Int { values, unit } = &table.columns["ts"] else {
        panic!("ts");
    };
    assert_eq!(*unit, Some(TimeUnit::Micros));
    assert_eq!(values[0], Some(T0 * 1_000));
    // FLOAT columns widen to f64 exactly for these values
    assert_eq!(floats(&table, "o")[0], Some(60_000.0));
    let vol = floats(&table, "vol");
    let expected = [
        Some(1.5),
        Some(1.75),
        Some(2.0),
        None,
        Some(2.5),
        Some(2.75),
        Some(3.0),
        None,
        Some(1.75),
        Some(2.0),
        Some(2.25),
        None,
    ];
    assert_eq!(vol, expected);
    let Column::Text(note) = &table.columns["note"] else {
        panic!("note");
    };
    assert_eq!(note[0], None);
    assert_eq!(note[1].as_deref(), Some("bar 1"));
    assert_eq!(note[5], None);
    assert_eq!(note[11].as_deref(), Some("bar 11"));
}

#[test]
fn text_dates_and_whole_number_prices() {
    let table = read(file("iso_dates"), &[]).unwrap();
    let Column::Text(dates) = &table.columns["date"] else {
        panic!("date");
    };
    assert_eq!(dates[0].as_deref(), Some("2026-11-01T00:00:00Z"));
    let Column::Int { values, unit } = &table.columns["close"] else {
        panic!("close");
    };
    assert_eq!((values[9], *unit), (Some(111), None));
}

#[test]
fn what_is_not_parquet_or_not_read_says_so() {
    assert!(read(b"time,open\n1,2\n", &[])
        .unwrap_err()
        .contains("not a Parquet file"));
    let good = file("bars_plain");
    // cut anywhere in the footer or the pages: an error, never a panic
    for cut in (8..good.len() - 8).step_by(37) {
        let mut damaged = good[..cut].to_vec();
        damaged.extend_from_slice(&good[good.len() - 8..]);
        let _ = read(&damaged, &[]);
    }
    // bytes flipped in the pages: an error or other values, never a panic
    for at in (4..good.len() - 8).step_by(13) {
        let mut damaged = good.to_vec();
        damaged[at] ^= 0xa5;
        let _ = read(&damaged, &[]);
    }
}

#[test]
fn snappy_copies_are_followed() {
    // "abcd" then a copy of 8 at offset 4 (tag 01: length 4 + 4, offset 4)
    let block = [12u8, 0x0c, b'a', b'b', b'c', b'd', 0b0001_0001, 4];
    assert_eq!(snappy_decompress(&block).unwrap(), b"abcdabcdabcd");
    // a copy pointing before the start is refused
    assert!(snappy_decompress(&[8u8, 0b0001_0001, 9]).is_err());
}

#[test]
fn rle_and_bit_packed_runs() {
    // a run of five 3s at width 2, then 8 bit-packed values 0..7 at width 3
    let mut data = vec![5 << 1, 3];
    data.push((1 << 1) | 1);
    let mut acc: u32 = 0;
    for (i, v) in (0..8u32).enumerate() {
        acc |= v << (3 * i);
    }
    data.extend_from_slice(&acc.to_le_bytes()[..3]);
    assert_eq!(rle_hybrid(&data[..2], 2, 5).unwrap(), vec![3; 5]);
    assert_eq!(
        rle_hybrid(&data[2..], 3, 8).unwrap(),
        (0..8).collect::<Vec<u32>>()
    );
    assert!(rle_hybrid(&[], 1, 3).is_err());
}

#[test]
fn delta_binary_packed_integers() {
    // block 128, 1 miniblock... a block of 128 values of width 0: 7 followed by min delta 60000
    let mut data = Vec::new();
    for v in [128u64, 1, 5, 0] {
        let mut v = v;
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                data.push(b);
                break;
            }
            data.push(b | 0x80);
        }
    }
    // total 5, first value 0 (zigzag 0); min delta 60000 (zigzag 120000), width 0
    for v in [120_000u64] {
        let mut v = v;
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                data.push(b);
                break;
            }
            data.push(b | 0x80);
        }
    }
    data.push(0);
    assert_eq!(
        delta_binary(&data, 5).unwrap(),
        vec![0, 60_000, 120_000, 180_000, 240_000]
    );
}

/// Reads a Parquet file named by `KERF_PARQUET_CHECK` and prints its first and last rows, to
/// compare by hand with another reader (`cargo test -p kerf parquet_file_by_hand -- --ignored
/// --nocapture`).
#[test]
#[ignore]
fn parquet_file_by_hand() {
    let path = std::env::var("KERF_PARQUET_CHECK").expect("KERF_PARQUET_CHECK=<file>");
    let bytes = std::fs::read(path).unwrap();
    let table = read(&bytes, &[]).unwrap();
    println!("rows {} created_by {:?}", table.rows, table.created_by);
    for name in &table.names {
        let column = &table.columns[name];
        let show = |i: usize| match column {
            Column::Int { values, .. } => format!("{:?}", values[i]),
            Column::Float(v) => format!("{:?}", v[i]),
            Column::Text(v) => format!(
                "{:?}",
                v[i].as_deref()
                    .map(|s| s.chars().take(24).collect::<String>())
            ),
            Column::Bool(v) => format!("{:?}", v[i]),
        };
        println!(
            "{name}: len {} first {} last {}",
            column.len(),
            show(0),
            show(column.len() - 1)
        );
    }
}

// ---- files that are wrong on purpose -----------------------------------------------------
//
// The release build stops at a panic, and an allocation that cannot be made stops it as well: a
// file someone was sent must end in words.

fn varint(mut v: u64) -> Vec<u8> {
    let mut out = Vec::new();
    while v >= 0x80 {
        out.push(v as u8 | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
    out
}

/// A whole number, `delta` fields after the one before it.
fn int(delta: u8, v: i64) -> Vec<u8> {
    let mut out = vec![(delta << 4) | 6];
    out.extend(varint(((v << 1) ^ (v >> 63)) as u64));
    out
}

fn text(delta: u8, v: &str) -> Vec<u8> {
    let mut out = vec![(delta << 4) | 8];
    out.extend(varint(v.len() as u64));
    out.extend(v.as_bytes());
    out
}

fn body(fields: &[Vec<u8>]) -> Vec<u8> {
    let mut out = fields.concat();
    out.push(0);
    out
}

fn structure(delta: u8, fields: &[Vec<u8>]) -> Vec<u8> {
    let mut out = vec![(delta << 4) | 12];
    out.extend(body(fields));
    out
}

fn list(delta: u8, items: &[Vec<u8>]) -> Vec<u8> {
    let mut out = vec![(delta << 4) | 9, ((items.len() as u8) << 4) | 12];
    out.extend(items.concat());
    out
}

fn with_footer(pages: &[u8], footer: &[u8]) -> Vec<u8> {
    let mut out = MAGIC.to_vec();
    out.extend(pages);
    out.extend(footer);
    out.extend((footer.len() as u32).to_le_bytes());
    out.extend(MAGIC);
    out
}

/// What one page says of itself.
struct Page {
    dictionary: bool,
    optional: bool,
    physical: i64,
    codec: i64,
    encoding: i64,
    values: i64,
    /// its size unpacked
    size: i64,
    bytes: Vec<u8>,
}

/// A file of one column of one page.
fn one_page(page: Page) -> Vec<u8> {
    let about = [int(1, page.values), int(1, page.encoding)];
    let kind = if page.dictionary { 2 } else { 0 };
    let mut pages = body(&[
        int(1, kind),
        int(1, page.size),
        int(1, page.bytes.len() as i64),
        structure(if page.dictionary { 4 } else { 2 }, &about),
    ]);
    pages.extend(&page.bytes);
    let column = body(&[
        int(1, page.physical),
        int(2, i64::from(page.optional)),
        text(1, "a"),
    ]);
    let chunk = body(&[structure(3, &[int(4, page.codec), int(1, 1), int(4, 4)])]);
    let footer = body(&[
        list(2, &[body(&[text(4, "root")]), column]),
        int(1, 1),
        list(1, &[body(&[list(1, &[chunk])])]),
    ]);
    with_footer(&pages, &footer)
}

fn plain_page(physical: i64, values: i64, bytes: Vec<u8>) -> Page {
    Page {
        dictionary: false,
        optional: false,
        physical,
        codec: 0,
        encoding: 0,
        values,
        size: bytes.len() as i64,
        bytes,
    }
}

#[test]
fn a_page_by_hand_is_read() {
    let table = read(
        &one_page(plain_page(5, 1, 7.5f64.to_le_bytes().to_vec())),
        &[],
    )
    .unwrap();
    assert_eq!(table.columns["a"], Column::Float(vec![Some(7.5)]));
}

#[test]
fn a_page_that_says_it_holds_more_than_any_page_is_refused() {
    for values in [i64::MAX, 1 << 60, 1 << 40] {
        for physical in [0, 1, 2, 3, 4, 5, 6] {
            let page = plain_page(physical, values, vec![1; 64]);
            assert!(read(&one_page(page), &[]).is_err(), "{physical} {values}");
            let page = Page {
                dictionary: true,
                ..plain_page(physical, values, vec![1; 64])
            };
            assert!(read(&one_page(page), &[]).is_err(), "{physical} {values}");
        }
        // one run that says every value is there, and one bit-packed run without an end
        for run in [varint((values as u64) << 1), varint(u64::MAX)] {
            let mut levels = run;
            levels.push(1);
            let mut bytes = (levels.len() as u32).to_le_bytes().to_vec();
            bytes.extend(levels);
            let page = Page {
                optional: true,
                ..plain_page(5, values, bytes)
            };
            assert!(read(&one_page(page), &[]).is_err(), "{values}");
        }
    }
}

#[test]
fn runs_and_blocks_longer_than_the_page_are_refused() {
    let mut run = varint(u64::MAX);
    run.push(1);
    for width in [1, 7, 32] {
        assert!(rle_hybrid(&run, width, 100).is_err(), "{width}");
    }
    // DELTA_BINARY_PACKED: the block, its parts, how many values, the first, the least delta, the widths
    for (block, minis, width) in [(1u64 << 63, 1, 64), (1 << 60, 2, 63), (1 << 63, 1 << 62, 1)] {
        let mut data = [
            varint(block),
            varint(minis),
            varint(10),
            varint(2),
            varint(2),
        ]
        .concat();
        data.extend([width; 16]);
        assert!(delta_binary(&data, 10).is_err(), "{block} {minis} {width}");
    }
}

#[test]
fn a_time_of_no_calendar_is_no_end() {
    let mut bytes = i64::MAX.to_le_bytes().to_vec();
    bytes.extend(i32::MAX.to_le_bytes());
    let table = read(&one_page(plain_page(3, 1, bytes)), &[]).unwrap();
    assert_eq!(table.columns["a"].len(), 1);
}

#[test]
fn a_gzip_page_that_unpacks_to_more_than_it_said_is_refused() {
    let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut packed, &vec![0; 1 << 20]).unwrap();
    let page = Page {
        codec: 2,
        size: 8,
        ..plain_page(5, 1, packed.finish().unwrap())
    };
    let said = read(&one_page(page), &[]).unwrap_err();
    assert!(said.contains("longer than it said"), "{said}");
}

#[test]
fn a_long_text_named_again_and_again_is_refused() {
    let dict = Column::Text(vec![Some("x".repeat(1 << 20))]);
    assert!(pick(&dict, &[0; 10]).is_ok());
    assert!(pick(&dict, &[0; 300]).is_err());
}

/// Lists in lists: each level is one byte of the file and a call of its own.
#[test]
fn a_footer_that_nests_without_end_is_refused() {
    for kind in [0x19u8, 0x1a] {
        let mut footer = vec![kind];
        footer.extend(vec![kind; 2_000_000]);
        let said = read(&with_footer(&[], &footer), &[]).unwrap_err();
        assert!(said.contains("nests too deep"), "{said}");
    }
    // maps in maps: one pair, a map to a map
    let mut footer = vec![0x1b];
    for _ in 0..1_000_000 {
        footer.extend([1, 0xbb]);
    }
    let said = read(&with_footer(&[], &footer), &[]).unwrap_err();
    assert!(said.contains("nests too deep"), "{said}");
}

/// A map of yes and no: each of them is a byte of the file, or it would count to its end from one line.
#[test]
fn a_map_longer_than_the_file_is_refused() {
    let mut footer = vec![0x1b];
    footer.extend(varint(1 << 60));
    footer.push(0x12);
    assert!(read(&with_footer(&[], &footer), &[]).is_err());
}
