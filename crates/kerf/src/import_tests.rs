// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

const T0: i64 = 1_764_000_000_000; // 2025-11-24 16:00:00 UTC

#[test]
fn iso_times_in_their_forms() {
    assert_eq!(parse_iso("2025-11-24T16:00:00Z"), Some(T0));
    assert_eq!(parse_iso("2025-11-24 16:00:00"), Some(T0));
    assert_eq!(parse_iso("2025-11-24T16:00"), Some(T0));
    assert_eq!(parse_iso("2025-11-24T16:00:00.250Z"), Some(T0 + 250));
    assert_eq!(parse_iso("2025-11-24T16:00:00.5"), Some(T0 + 500));
    assert_eq!(parse_iso("2025-11-24T19:00:00+03:00"), Some(T0));
    assert_eq!(parse_iso("2025-11-24T11:00:00-0500"), Some(T0));
    assert_eq!(parse_iso("2025-11-24"), Some(T0 - 16 * 3_600_000));
    assert_eq!(parse_iso("1970-01-01"), Some(0));
    assert_eq!(parse_iso("2024-02-29T00:00:00Z"), Some(1_709_164_800_000));
    for bad in [
        "2025-13-01",
        "2025-11-24X16:00",
        "24.11.2025",
        "2025-11-24T25:00",
        "",
        "2025-11-24T16:00:00+3",
    ] {
        assert_eq!(parse_iso(bad), None, "{bad}");
    }
}

#[test]
fn unix_times_by_their_size() {
    assert_eq!(unix_ms(1_764_000_000.0), Some(T0));
    assert_eq!(unix_ms(1_764_000_000.25), Some(T0 + 250));
    assert_eq!(unix_ms(T0 as f64), Some(T0));
    assert_eq!(unix_ms(T0 as f64 * 1e3), Some(T0));
    assert_eq!(unix_ms(T0 as f64 * 1e6), Some(T0));
    assert_eq!(unix_ms(0.0), None);
    assert_eq!(unix_ms(f64::NAN), None);
}

#[test]
fn a_csv_of_bars_in_any_separator_and_case() {
    let comma = "Time,Open,High,Low,Close,Volume\n\
                 1764000000,100,101,99,100.5,12\n\
                 1764000060,100.5,102,100,101.5,9.5\n\
                 1764000120,101.5,101.75,100.25,100.75,3\n";
    let (bars, columns, skipped) = parse_csv(comma.as_bytes()).unwrap();
    assert_eq!(bars.t, vec![T0, T0 + 60_000, T0 + 120_000]);
    assert_eq!(bars.c, vec![100.5, 101.5, 100.75]);
    assert_eq!(bars.v, vec![12.0, 9.5, 3.0]);
    assert!(bars.buy.is_empty() && bars.funding.is_empty());
    assert_eq!(skipped, 0);
    assert_eq!(columns["time"], "Time");
    assert_eq!(columns["volume"], "Volume");
    // semicolons, a BOM, ISO times, quoted cells
    let semi = "\u{feff}date;o;h;l;c\n\"2025-11-24T16:00:00Z\";100;101;99;100.5\n2025-11-24 16:01:00;100.5;102;100;\"101.5\"\n";
    let (bars, columns, _) = parse_csv(semi.as_bytes()).unwrap();
    assert_eq!(bars.t, vec![T0, T0 + 60_000]);
    assert_eq!(bars.h, vec![101.0, 102.0]);
    assert!(bars.v.is_empty());
    assert_eq!(columns["time"], "date");
    // tabs, milliseconds, Binance's column names, out of order with a repeated time
    let tabs = "open_time\topen\thigh\tlow\tclose\tvolume\ttaker_buy_volume\n\
                1764000060000\t2\t3\t1\t2.5\t10\t6\n\
                1764000000000\t1\t2\t0.5\t1.5\t8\t2\n\
                1764000060000\t2\t3.5\t1\t3\t11\t7\n";
    let (bars, columns, skipped) = parse_csv(tabs.as_bytes()).unwrap();
    assert_eq!(bars.t, vec![T0, T0 + 60_000]);
    assert_eq!(
        bars.h,
        vec![2.0, 3.5],
        "the later row of a repeated time is kept"
    );
    assert_eq!(bars.buy, vec![2.0, 7.0]);
    assert_eq!(columns["buy_volume"], "taker_buy_volume");
    assert_eq!(skipped, 1);
}

#[test]
fn a_price_column_alone_makes_flat_bars() {
    let csv = "timestamp,price\n2025-11-24T16:00:00Z,10\n2025-11-24T16:00:30Z,10.5\n";
    let (bars, columns, _) = parse_csv(csv.as_bytes()).unwrap();
    assert_eq!(
        (bars.o.clone(), bars.h.clone(), bars.l.clone()),
        (bars.c.clone(), bars.c.clone(), bars.c.clone())
    );
    assert_eq!(columns["open"], "(price)");
}

#[test]
fn rows_that_cannot_be_read_are_skipped_and_counted() {
    let csv = "time,open,high,low,close\n\
               1764000000,100,101,99,100\n\
               not a time,1,2,0.5,1\n\
               1764000060,100,99,101,100\n\
               1764000120,0,1,0,1\n\
               1764000180,100,101,99,\n\
               1764000240,100,101,99,100.5\n";
    let (bars, _, skipped) = parse_csv(csv.as_bytes()).unwrap();
    assert_eq!(bars.t.len(), 2);
    assert_eq!(skipped, 4);
}

#[test]
fn files_without_what_bars_need_are_refused_by_name() {
    let no_time = parse_csv(b"open,high,low,close\n1,2,0.5,1\n").unwrap_err();
    assert!(no_time.contains("no time column") && no_time.contains("open, high, low, close"));
    let no_close = parse_csv(b"time,open,high,low\n1764000000,1,2,0.5\n").unwrap_err();
    assert!(no_close.contains("no close column"));
    let half = parse_csv(b"time,open,close\n1764000000,1,1\n1764000060,1,1\n").unwrap_err();
    assert!(half.contains("come together"));
    assert!(parse_csv(b"time,close\n1764000000,1\n")
        .unwrap_err()
        .contains("fewer than two"));
    assert!(parse_csv(&[0xff, 0xfe, 0x00])
        .unwrap_err()
        .contains("UTF-8"));
}

#[test]
fn parquet_files_import_like_csv() {
    let (bars, columns, skipped) =
        parse_parquet(include_bytes!("testdata/parquet/bars_zstd_dict_v2.parquet")).unwrap();
    assert_eq!(bars.t.len(), 40);
    assert_eq!((bars.t[0], bars.t[39]), (T0, T0 + 39 * 60_000));
    assert_eq!(
        (bars.o[0], bars.c[39], bars.v[39]),
        (60_000.0, 60_007.5, 2.5)
    );
    assert_eq!(skipped, 0);
    assert_eq!(columns["time"], "timestamp");
    // microseconds, float prices, a volume with nulls
    let (bars, columns, _) =
        parse_parquet(include_bytes!("testdata/parquet/mixed_zstd.parquet")).unwrap();
    assert_eq!(bars.t[0], T0);
    assert!(bars.v[3].is_nan());
    assert_eq!(bars.v[4], 2.5);
    assert_eq!(columns["close"], "c");
    // dates as text, whole-number prices
    let (bars, _, _) = parse_parquet(include_bytes!("testdata/parquet/iso_dates.parquet")).unwrap();
    assert_eq!(bars.t.len(), 10);
    assert_eq!(bars.t[1] - bars.t[0], 86_400_000);
    assert_eq!(bars.c[9], 111.0);
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kerf-import-{tag}-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn datasets_are_kept_listed_loaded_and_removed() {
    let dir = temp_dir("store");
    let csv = "time,open,high,low,close,volume\n1764000000,1,2,0.5,1.5,3\n1764000060,1.5,2,1,1.75,4\n1764000120,1.75,2,1.5,1.8,5\n";
    let first = import(
        &dir,
        "C:\\data\\btc 1m.csv",
        Format::Csv,
        csv.as_bytes(),
        1_000,
    )
    .unwrap();
    assert_eq!(first.name, "btc 1m.csv");
    assert_eq!(
        (first.bars, first.interval_ms, first.first_ms),
        (3, 60_000, T0)
    );
    assert!(first.has_volume && !first.has_flow);
    let second = import(
        &dir,
        "bars.parquet",
        Format::Parquet,
        include_bytes!("testdata/parquet/bars_gzip_v2.parquet"),
        2_000,
    )
    .unwrap();
    let listed = list(&dir);
    assert_eq!(
        listed.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(),
        [second.id.as_str(), first.id.as_str()]
    );
    let (dataset, bars) = load(&dir, &first.id).unwrap();
    assert_eq!(dataset, first);
    assert_eq!(bars.c, vec![1.5, 1.75, 1.8]);
    // ids are checked: no path outside the folder
    for bad in ["../kerf", "..\\x", "", "a/b"] {
        assert!(load(&dir, bad).is_err(), "{bad}");
        assert!(remove(&dir, bad).is_err(), "{bad}");
    }
    remove(&dir, &first.id).unwrap();
    assert!(load(&dir, &first.id).is_err());
    assert_eq!(list(&dir).len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn formats_from_names_and_words() {
    assert_eq!(Format::of_name("a.CSV"), Some(Format::Csv));
    assert_eq!(Format::of_name("x.parquet"), Some(Format::Parquet));
    assert_eq!(Format::of_name("noext"), None);
    assert!(Format::parse("xlsx").is_err());
}
