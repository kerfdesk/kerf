// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Funding records of the journal: one line per payment, read back once however often it was
//! written, kept across a rotation, summed into the per-ticker table and exported as rows a
//! spreadsheet can add up.

use super::*;
use serde_json::json;

const NAME: &str = "kerf-journal-mainnet-0xabc.jsonl";
/// a settlement time as Hyperliquid stamps it: a few tens of milliseconds past the hour
const T0: u64 = 1_795_741_200_049;
const HOUR: u64 = 3_600_000;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-journal-funding-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A payment of `usdc` on `szi`, with the pairs' parts as (owner, signed leg, dollars).
fn payment(
    t_ms: u64,
    coin: &str,
    usdc: f64,
    szi: f64,
    shares: &[(&str, f64, f64)],
) -> JournalFunding {
    JournalFunding {
        t_ms,
        coin: coin.to_string(),
        name: coin.to_string(),
        usdc,
        szi,
        rate: 0.0000125,
        shares: shares
            .iter()
            .map(|(owner, szi, part)| FundingShareLine {
                owner: owner.to_string(),
                kind: TaskKind::Carry,
                szi: *szi,
                usdc: *part,
                share: part / usdc,
            })
            .collect(),
    }
}

fn fill(tid: u64, t_ms: u64, coin: &str, fee: f64, realized: f64) -> JournalFill {
    JournalFill {
        t_ms,
        tid,
        coin: coin.to_string(),
        name: coin.to_string(),
        owner: "engine#1".to_string(),
        is_buy: false,
        px: 40.0,
        sz: 2.5,
        notional_usd: 100.0,
        maker: false,
        fee_usd: Some(fee),
        builder_fee_usd: Some(0.0),
        realized_pnl_usd: Some(realized),
        decision_px: None,
        trigger_px: None,
        open_px: None,
        spread_bps: None,
        est: None,
        fill_mid: None,
        kerf_free: false,
        tool: String::new(),
    }
}

fn entry(fill: JournalFill) -> JournalEntry {
    JournalEntry {
        fill,
        m1: None,
        m5: None,
        m30: None,
    }
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

/// The CSV as cells (no cell of these tests needs quoting).
fn rows(csv: &str) -> Vec<Vec<String>> {
    csv.split("\r\n")
        .filter(|line| !line.is_empty())
        .map(|line| line.split(',').map(String::from).collect())
        .collect()
}

fn column(header: &[String], name: &str) -> usize {
    header.iter().position(|c| c == name).unwrap()
}

/// What a spreadsheet user adds up: `sum(realized) - sum(fees) + sum(funding)`.
fn spreadsheet_net(csv: &str) -> f64 {
    let table = rows(csv);
    let (realized, fee, funding) = (
        column(&table[0], "realized_pnl_usd"),
        column(&table[0], "fee_usd"),
        column(&table[0], "funding_usd"),
    );
    let cell = |row: &[String], at: usize| row[at].parse::<f64>().unwrap_or(0.0);
    table[1..]
        .iter()
        .map(|row| cell(row, realized) - cell(row, fee) + cell(row, funding))
        .sum()
}

#[test]
fn funding_line_keeps_its_wire_format() {
    let dir = temp_dir("wire");
    let path = dir.join(NAME);
    let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
    // the pair's short received its part; a manual long next to it paid
    let line = payment(T0, "HYPE", 0.003, -1.5, &[("engine#3", -2.5, 0.005)]);
    journal.append_funding(line.clone());
    let text = std::fs::read_to_string(&path).unwrap();
    assert_eq!(
        text,
        "{\"k\":\"schema\",\"schema_version\":1}\n{\"k\":\"funding\",\"t_ms\":1795741200049,\"coin\":\"HYPE\",\"name\":\"HYPE\",\"usdc\":0.003,\"szi\":-1.5,\"rate\":0.0000125,\"shares\":[{\"owner\":\"engine#3\",\"kind\":\"carry\",\"szi\":-2.5,\"usdc\":0.005,\"share\":1.6666666666666667}]}\n"
    );
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(data.funding, vec![line.clone()]);
    assert!(data.fills.is_empty() && data.tasks.is_empty());
    assert_eq!((data.skipped_lines, data.file.records), (0, 1));
    // what the pair's share leaves is the account's: here a payment the manual long made
    let (szi, usdc) = line.account_part();
    assert!(near(szi, 1.0) && near(usdc, -0.002), "{szi} {usdc}");
    // a line written without shares (an account-only payment) reads as one
    std::fs::write(
        &path,
        "{\"k\":\"funding\",\"t_ms\":5,\"coin\":\"BTC\",\"name\":\"BTC\",\"usdc\":-0.25,\"szi\":0.1,\"rate\":0.0001}\n",
    )
    .unwrap();
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(data.funding.len(), 1);
    assert!(data.funding[0].shares.is_empty());
    assert_eq!(data.funding[0].account_part(), (0.1, -0.25));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Two desks on one journal, a line copied by hand: the payment counts once, the first time.
#[test]
fn payment_written_twice_counts_once() {
    let dir = temp_dir("twice");
    let path = dir.join(NAME);
    let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
    let first = payment(T0, "HYPE", 0.00125, -2.5, &[("engine#1", -2.5, 0.00125)]);
    journal.append_funding(first.clone());
    journal.append_funding(payment(T0, "BTC", -0.75, 0.1, &[]));
    journal.append_funding(JournalFunding {
        name: "a later copy".into(),
        ..first.clone()
    });
    journal.append_funding(payment(T0 + HOUR, "HYPE", 0.00125, -2.5, &[]));
    let data = read(&path, JOURNAL_LIMIT);
    let keys: Vec<(u64, &str)> = data
        .funding
        .iter()
        .map(|f| (f.t_ms, f.coin.as_str()))
        .collect();
    assert_eq!(keys, [(T0, "HYPE"), (T0, "BTC"), (T0 + HOUR, "HYPE")]);
    assert_eq!(data.funding[0], first, "the first copy is kept");
    let total = data.summary(Range::All, 0, 0).total;
    assert!(near(total.funding_usd, 0.00125 - 0.75 + 0.00125));
    let csv = data.csv(0);
    assert_eq!(rows(&csv).len(), 1 + 3, "{csv}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A journal an older desk wrote has no funding line: it reads as it did, with no funding.
#[test]
fn old_journal_reads_without_funding() {
    let dir = temp_dir("old");
    let path = dir.join(NAME);
    // fills and a task, as every version of the desk writes them
    let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
    journal.append_fill(JournalFill {
        is_buy: true,
        realized_pnl_usd: None,
        decision_px: None,
        trigger_px: None,
        open_px: None,
        ..fill(1, 1_000, "BTC", 0.015, 0.0)
    });
    journal.append_fill(fill(2, 2_000, "BTC", 0.015, 1.0));
    journal.append_task(JournalTask {
        t_ms: 2_000,
        id: 1,
        kind: TaskKind::Maker,
        coin: "BTC".into(),
        name: "BTC".into(),
        volume_usd: 100.0,
        saved_vs_taker_usd: 0.02,
        saved_vs_twap_usd: None,
    });
    drop(journal);
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains("funding"), "{text}");
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(
        (data.fills.len(), data.funding.len(), data.skipped_lines),
        (2, 0, 0)
    );
    let total = data.summary(Range::All, 0, 0).total;
    assert_eq!(total.funding_usd, 0.0);
    assert!(near(total.net_pnl_usd, 1.0 - 0.03));
    let csv = data.csv(0);
    let table = rows(&csv);
    assert_eq!(table.len(), 3);
    assert!(table[1..]
        .iter()
        .all(|r| r.len() == 25 && r[17].is_empty() && r[18].is_empty()));
    assert!(near(spreadsheet_net(&csv), total.net_pnl_usd));
    assert!(funding_keys(&path, JOURNAL_LIMIT, 0).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rotation_keeps_funding_payments() {
    let dir = temp_dir("rotate");
    let path = dir.join(NAME);
    let mut journal = Journal::open(path.clone(), 2_048);
    for hour in 0..60 {
        journal.append_fill(fill(hour + 1, T0 + hour * HOUR - 5_000, "HYPE", 0.01, 0.0));
        journal.append_funding(payment(T0 + hour * HOUR, "HYPE", 0.00125, -2.5, &[]));
    }
    assert_eq!(journal.dropped(), 0);
    assert!(rotated(&path).exists(), "the journal rotated");
    let data = read(&path, 2_048);
    let times: Vec<u64> = data.funding.iter().map(|f| f.t_ms).collect();
    assert!(times.len() >= 4, "{times:?}");
    let first = times[0];
    assert!(first > T0, "the oldest payments left with the oldest file");
    assert_eq!(
        times,
        (0..times.len() as u64)
            .map(|i| first + i * HOUR)
            .collect::<Vec<_>>(),
        "the newest payments, in order, none twice"
    );
    // both files are scanned for what a starting desk must not book again
    let keys = funding_keys(&path, 2_048, 0);
    assert_eq!(
        keys.iter().map(|(t, _)| *t).collect::<Vec<_>>(),
        times,
        "the rotated file's payments too"
    );
    let since = funding_keys(&path, 2_048, first + 2 * HOUR);
    assert_eq!(since.first().map(|(t, _)| *t), Some(first + 2 * HOUR));
    assert!(since.iter().all(|(_, coin)| coin == "HYPE"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A payment is a row per owner under the fills' header, merged in by time: the pair's part, then
/// the account's. Its dollars are in `funding_usd`, signed as the cash moved.
#[test]
fn funding_rows_add_up_to_the_payment() {
    let mut data = JournalData::default();
    data.fills
        .push(entry(fill(1, T0 - 1_000, "HYPE", 0.045, 0.0)));
    data.fills
        .push(entry(fill(2, T0 + HOUR + 1_000, "HYPE", 0.045, 0.5)));
    // a short of 10: the pair's 2.5 and a manual 7.5, both receive
    data.funding.push(payment(
        T0,
        "HYPE",
        0.005,
        -10.0,
        &[("engine#1", -2.5, 0.00125)],
    ));
    // the next hour the rate is negative: the whole short is the pair's and pays
    data.funding.push(payment(
        T0 + HOUR,
        "HYPE",
        -0.0175,
        -2.5,
        &[("engine#1", -2.5, -0.0175)],
    ));
    // a coin no pair holds
    data.funding
        .push(payment(T0 + 2 * HOUR, "BTC", -0.31, 0.1, &[]));
    let csv = data.csv(0);
    let table = rows(&csv);
    assert_eq!(table[0].join(","), CSV_HEADER);
    assert!(table.iter().all(|r| r.len() == 25), "{csv}");
    let shown: Vec<(String, &str, &str, &str, &str, &str)> = table[1..]
        .iter()
        .map(|r| {
            (
                r[0].clone(),
                r[1].as_str(),
                r[4].as_str(),
                r[5].as_str(),
                r[7].as_str(),
                r[17].as_str(),
            )
        })
        .collect();
    let at = |t: u64| utc_iso(t);
    assert_eq!(
        shown,
        [
            (at(T0 - 1_000), "1", "engine#1", "SELL", "2.5", ""),
            (at(T0), "", "engine#1", "FUNDING", "-2.5", "0.001250"),
            (at(T0), "", "account", "FUNDING", "-7.5", "0.003750"),
            (
                at(T0 + HOUR),
                "",
                "engine#1",
                "FUNDING",
                "-2.5",
                "-0.017500"
            ),
            (at(T0 + HOUR + 1_000), "2", "engine#1", "SELL", "2.5", ""),
            (
                at(T0 + 2 * HOUR),
                "",
                "account",
                "FUNDING",
                "0.1",
                "-0.310000"
            ),
        ],
        "{csv}"
    );
    for row in table[1..].iter().filter(|r| r[5] == "FUNDING") {
        // nothing of a fill: no trade id, price, notional, fee or realized PnL
        assert!(
            [1, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16]
                .iter()
                .all(|&at| row[at].is_empty()),
            "{row:?}"
        );
        assert_eq!(row[18], "0.0000125");
    }
    // the payments sum to the cash the account got, whatever the split
    let funding: f64 = table[1..]
        .iter()
        .filter_map(|r| r[17].parse::<f64>().ok())
        .sum();
    assert!(near(funding, 0.005 - 0.0175 - 0.31), "{funding}");
    let total = data.summary(Range::All, 0, 0).total;
    assert!(near(spreadsheet_net(&csv), total.net_pnl_usd));
    // the range cuts payments by their settlement time, as it cuts fills
    let later = rows(&data.csv(T0 + 1));
    assert_eq!(later.len(), 1 + 3);
    assert_eq!(later[1][5], "FUNDING");
}

#[test]
fn summary_counts_funding_in_net() {
    let mut data = JournalData::default();
    data.fills.push(entry(fill(1, T0, "HYPE", 0.1, 1.0)));
    data.funding
        .push(payment(T0 + HOUR, "HYPE", 0.3, -2.5, &[]));
    data.funding.push(payment(T0 + HOUR, "BTC", -0.2, 0.1, &[]));
    // settled before the range: not counted
    data.funding
        .push(payment(T0 - HOUR, "HYPE", 50.0, -2.5, &[]));
    let summary = data.summary(Range::Session, T0, 0);
    let row = |coin: &str| summary.rows.iter().find(|r| r.coin == coin).unwrap();
    let hype = row("HYPE");
    assert!(
        near(hype.funding_usd, 0.3) && near(hype.net_pnl_usd, 1.0 - 0.1 + 0.3),
        "{hype:?}"
    );
    // a ticker with funding and no fill in the range still has its row
    let btc = row("BTC");
    assert_eq!((btc.trades, btc.name.as_str()), (0, "BTC"));
    assert!(
        near(btc.funding_usd, -0.2) && near(btc.net_pnl_usd, -0.2),
        "{btc:?}"
    );
    assert!(near(summary.total.funding_usd, 0.1));
    assert!(near(summary.total.net_pnl_usd, 1.0 - 0.1 + 0.1));
    let json = serde_json::to_value(&summary).unwrap();
    assert_eq!(
        json["total"]["funding_usd"],
        json!(summary.total.funding_usd)
    );
}

/// A hand edit that no payment can be is not a record.
#[test]
fn implausible_funding_line_is_skipped() {
    let dir = temp_dir("implausible");
    let path = dir.join(NAME);
    std::fs::write(
        &path,
        concat!(
            "{\"k\":\"funding\",\"t_ms\":5,\"coin\":\"BTC\",\"name\":\"BTC\",\"usdc\":1e18,\"szi\":0.1,\"rate\":0.0001}\n",
            "{\"k\":\"funding\",\"t_ms\":6,\"coin\":\"BTC\",\"name\":\"BTC\",\"usdc\":0.5,\"szi\":0.1,\"rate\":0.0001,\"shares\":[{\"owner\":\"engine#1\",\"kind\":\"carry\",\"szi\":0.1,\"usdc\":1e18,\"share\":1.0}]}\n",
            "{\"k\":\"funding\",\"t_ms\":7,\"coin\":\"BTC\",\"name\":\"BTC\",\"usdc\":-0.5,\"szi\":0.1,\"rate\":0.0001}\n",
        ),
    )
    .unwrap();
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!((data.funding.len(), data.skipped_lines), (1, 2));
    assert_eq!(data.funding[0].t_ms, 7);
    let _ = std::fs::remove_dir_all(&dir);
}
