// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::super::core_v114_tests::carry_core;
use super::super::mock_chaos_tests::{d, long_position, maker, ready, stop_at, until};
use super::super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::journal::{last_fills, read, Journal, JOURNAL_LIMIT};
use crate::mock_exchange::MockExchange;

fn folder(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-journal-gap-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("kerf-journal-mainnet-test.jsonl")
}

fn listed(tid: u64, time: u64, coin: &str, buy: bool, px: &str, sz: &str) -> UserFill {
    UserFill {
        coin: coin.into(),
        px: d(px),
        sz: d(sz),
        side: if buy { "B" } else { "A" }.into(),
        time,
        oid: tid,
        tid,
        crossed: true,
        fee: d("0.01"),
        fee_token: Some("USDC".into()),
        builder_fee: None,
        cloid: None,
        closed_pnl: Some(Decimal::ZERO),
        start_position: None,
        dir: None,
        hash: None,
    }
}

fn snapshot(core: &mut Core, fills: &[UserFill]) {
    core.on_ws(WsEvent::UserFills {
        is_snapshot: true,
        fills: fills.to_vec(),
    });
}

/// A LIVE desk on the journal at `path`, started again.
fn started(path: &std::path::Path) -> Core {
    let (mut core, _rx) = carry_core();
    core.exec_mode = ExecMode::Live;
    core.journal = Some(Journal::open(path.to_path_buf(), JOURNAL_LIMIT));
    core
}

/// The first session of an account trades once (id 5); KERF is closed; the account trades on.
fn first_session(path: &std::path::Path, at: u64) {
    let mut core = started(path);
    core.started_ms = at - 1_000;
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![listed(5, at, "SOAK0", true, "10", "3")],
    });
    assert_eq!(core.stats.fills, 1);
}

#[test]
fn what_was_traded_while_kerf_was_closed_is_in_the_journal_once() {
    let path = folder("closed");
    let now = now_ms();
    let last = now - 3 * 3_600_000;
    first_session(&path, last);
    let mut stop = listed(7, last + 7_000, "SOAK0", false, "9.5", "3");
    stop.closed_pnl = Some(d("-1.5"));
    // a spot buy pays its fee in the token it buys: 0.004 of it, 0.04 USD
    let mut spot = listed(8, last + 9_000, "@1", true, "10", "2");
    spot.fee = d("0.004");
    spot.fee_token = Some("SOAK0".into());
    let list = [
        spot,
        stop,
        listed(5, last, "SOAK0", true, "10", "3"),
        // from before KERF's journal of this account began
        listed(1, last - 86_400_000, "SOAK0", true, "9", "1"),
    ];
    for start in 0..2 {
        let mut core = started(&path);
        snapshot(&mut core, &list);
        assert_eq!(core.stats.fills, 0, "they are not of this session");
        assert!(core.exec_log.is_empty() && core.alerts.is_empty());
        let data = read(&path, JOURNAL_LIMIT);
        let ids: Vec<u64> = data.fills.iter().map(|f| f.fill.tid).collect();
        assert_eq!(ids, [5, 7, 8], "start {start}");
        assert_eq!(data.file.records, 3, "each written once, start {start}");
        let of = |i: usize| &data.fills[i].fill;
        assert_eq!(of(1).realized_pnl_usd, Some(-1.5));
        assert_eq!(
            (of(1).is_buy, of(1).maker, of(1).t_ms),
            (false, false, last + 7_000)
        );
        assert_eq!(
            (of(2).name.as_str(), of(2).owner.as_str()),
            ("SOAK0/USDC", "external")
        );
        assert!((of(2).fee_usd.unwrap() - 0.04).abs() < 1e-9);
        assert_eq!((of(1).decision_px, of(1).fill_mid), (None, None));
        if start == 0 {
            // the days' figures have them at once, and count none twice when the journal is read
            let rows: Vec<(u64, u64, f64)> = data
                .fills
                .iter()
                .map(|f| {
                    let f = &f.fill;
                    (
                        f.tid,
                        f.t_ms,
                        copy_desk::fill_net(f.realized_pnl_usd, f.fee_usd),
                    )
                })
                .collect();
            // (of the fills only those of today, UTC: until 03:00 the ones of three hours ago are yesterday's)
            let today = |times: &[u64]| {
                times
                    .iter()
                    .filter(|t| **t / 86_400_000 == now / 86_400_000)
                    .count() as u32
            };
            let missed = today(&[last + 7_000, last + 9_000]);
            assert_eq!(core.day_ledger.view(now).1, missed);
            core.day_pnl_backfilled(rows);
            assert_eq!(
                core.day_ledger.view(now).1,
                missed + today(&[last]),
                "only the fill of the first session is new"
            );
        }
    }
}

#[test]
fn a_journal_without_a_fill_does_not_take_what_the_account_did_before_kerf() {
    let path = folder("empty");
    let mut core = started(&path);
    let t = now_ms() - 60_000;
    snapshot(&mut core, &[listed(1, t, "SOAK0", true, "10", "1")]);
    assert!(read(&path, JOURNAL_LIMIT).fills.is_empty());
    assert_eq!(last_fills(&path, JOURNAL_LIMIT, u64::MAX, 0), None);
}

/// A reconnect lists the same fills again: only the first list of a start is looked through.
#[test]
fn a_reconnect_writes_nothing_more() {
    let path = folder("reconnect");
    let last = now_ms() - 3_600_000;
    first_session(&path, last);
    let mut core = started(&path);
    let list = [listed(7, last + 7_000, "SOAK0", false, "9.5", "3")];
    snapshot(&mut core, &list);
    snapshot(&mut core, &list);
    assert_eq!(read(&path, JOURNAL_LIMIT).file.records, 2);
}

/// The account's fills may come before the list of markets: they wait for the names and the tokens.
#[test]
fn the_rows_wait_for_the_markets_and_not_for_ever() {
    let path = folder("markets");
    let last = now_ms() - 3_600_000;
    first_session(&path, last);
    let mut core = started(&path);
    let markets = std::mem::take(&mut core.universe);
    let mut spot = listed(8, last + 9_000, "@1", true, "10", "2");
    spot.fee = d("0.004");
    spot.fee_token = Some("SOAK0".into());
    snapshot(&mut core, std::slice::from_ref(&spot));
    let now = now_ms();
    core.write_missed_fills(now + 1_000);
    assert_eq!(read(&path, JOURNAL_LIMIT).fills.len(), 1, "not yet");
    core.universe = markets;
    core.write_missed_fills(now + 2_000);
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(data.fills[1].fill.name, "SOAK0/USDC");
    // a market that is listed no more: a minute later, with the fee in dollars all the same
    let mut core = started(&path);
    core.universe = Default::default();
    spot.tid = 9;
    snapshot(&mut core, &[spot]);
    core.write_missed_fills(now_ms() + MARKETS_WAIT_MS + 1_000);
    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(data.fills.len(), 3);
    assert!((data.fills[2].fill.fee_usd.unwrap() - 0.04).abs() < 1e-9);
}

/// The last fills are found over a rotation, and a fill of the running session is not taken for the last one of the
/// session before.
#[test]
fn the_last_fill_is_read_from_the_end_of_both_files() {
    let path = folder("tail");
    first_session(&path, 1_000_000);
    let mut old = path.clone().into_os_string();
    old.push(".1");
    std::fs::rename(&path, &old).unwrap();
    assert_eq!(
        last_fills(&path, JOURNAL_LIMIT, u64::MAX, 500).unwrap().0,
        1_000_000
    );
    let mut core = started(&path);
    core.started_ms = 4_000_000;
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![listed(9, 5_000_000, "SOAK0", true, "10", "3")],
    });
    drop(core);
    let (last, ids) = last_fills(&path, JOURNAL_LIMIT, 4_000_000, 500).unwrap();
    assert_eq!(last, 1_000_000);
    assert!(ids.contains(&5) && ids.contains(&9));
    assert_eq!(
        last_fills(&path, JOURNAL_LIMIT, u64::MAX, 500).unwrap().0,
        5_000_000
    );
}

/// The whole way on the mock exchange: a long with its stop, KERF closed, the price falls, the exchange fires the
/// stop. After the next start the journal says what the exchange says, to the cent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_that_fired_while_kerf_was_closed_is_in_the_journal_after_the_start() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    let long = ChaseParams {
        exchange_stop: stop_at(2.0),
        ..maker("ETH", true, 0.05)
    };
    long_position(&mock, &desk, long, "1999.9").await;
    until("the stop resting", || mock.open_triggers() == 1).await;
    let dir = desk.dir.clone();
    desk.handle.shutdown().await;
    let seen = mock.fills().len();
    mock.shock("ETH", "-2.75");
    until("the stop fired", || mock.position("ETH").is_zero()).await;
    let desk = LiveDesk::start_in(&mock, user, Wallet::from_hex(&key).unwrap(), dir.clone());
    ready(&mock, &desk, &["ETH"]).await;
    let path = desk.journal.clone();
    let all = mock.fills();
    assert!(all.len() > seen);
    until("the journal has every fill", || {
        read(&path, JOURNAL_LIMIT).fills.len() == all.len()
    })
    .await;
    let kept = read(&path, JOURNAL_LIMIT).fills;
    let fees: f64 = kept.iter().filter_map(|f| f.fill.fee_usd).sum();
    let real: f64 = all.iter().map(|f| to_f64(f.fee_usd())).sum();
    assert!((fees - real).abs() < 1e-6, "{fees} {real}");
    let lost: f64 = kept.iter().filter_map(|f| f.fill.realized_pnl_usd).sum();
    assert!(lost < -1.0, "the loss of the stop is there: {lost}");
}

/// Rows still waiting for their market are written before the first fill of the session: KERF closed right after it
/// would not look for them again.
#[test]
fn a_new_fill_does_not_overtake_the_rows_that_wait() {
    let path = folder("overtake");
    let last = now_ms() - 3_600_000;
    first_session(&path, last);
    let mut core = started(&path);
    let gone = listed(7, last + 7_000, "GONE", false, "9.5", "3");
    snapshot(&mut core, std::slice::from_ref(&gone));
    assert_eq!(read(&path, JOURNAL_LIMIT).fills.len(), 1, "it waits");
    let fresh = listed(9, now_ms() + 5, "SOAK0", true, "10", "1");
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![fresh.clone()],
    });
    drop(core);
    let mut core = started(&path);
    // (later than the fill, whatever the pace of this machine)
    core.started_ms = now_ms() + 1_000;
    snapshot(&mut core, &[gone, fresh]);
    let data = read(&path, JOURNAL_LIMIT);
    let ids: Vec<u64> = data.fills.iter().map(|f| f.fill.tid).collect();
    assert_eq!((ids, data.file.records), (vec![5, 7, 9], 3));
}

/// The list the stream opens with holds the newest 30 fills: a longer absence is read by time, and nothing of it is
/// written before that read is in or given up.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_absence_leaves_no_hole_in_the_journal() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let dir = desk.dir.clone();
    desk.handle.shutdown().await;
    mock.traded_elsewhere(75);
    // the first try of the read fails (and the re-sync's of the start, whichever asks first): the rows of the list wait
    mock.fail_info("userFillsByTime", None, 503, 1_000);
    let desk = LiveDesk::start_in(&mock, user, Wallet::from_hex(&key).unwrap(), dir.clone());
    ready(&mock, &desk, &["ETH"]).await;
    let path = desk.journal.clone();
    let all = mock.fills_listed();
    let kept = || {
        let mut ids: Vec<u64> = read(&path, JOURNAL_LIMIT)
            .fills
            .iter()
            .map(|f| f.fill.tid)
            .collect();
        ids.sort_unstable();
        ids
    };
    let before = kept().len();
    assert!(
        before < 30,
        "nothing of the list is written alone: {before}"
    );
    mock.heal_info();
    let t0 = std::time::Instant::now();
    // (the third try comes a minute after the start)
    while kept().len() < all.len() && t0.elapsed() < Duration::from_secs(70) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let mut tids: Vec<u64> = all.iter().map(|f| f["tid"].as_u64().unwrap()).collect();
    tids.sort_unstable();
    assert_eq!(kept(), tids, "each of the {} once", all.len());
}

/// KERF is closed while the time between is still being read, after a new fill was written: the journal ends with the
/// newest fill then, and the note beside it says from where the next start has to look.
#[test]
fn a_hole_left_by_a_start_cut_short_is_filled_by_the_next_one() {
    let path = folder("cut-short");
    let last = now_ms() - 3_600_000;
    first_session(&path, last);
    let at = |tid: u64, after_s: u64| listed(tid, last + after_s * 1_000, "SOAK0", true, "10", "1");
    let ids = |path: &std::path::Path| -> Vec<u64> {
        let data = read(path, JOURNAL_LIMIT);
        assert_eq!(data.file.records as usize, data.fills.len(), "none twice");
        let mut ids: Vec<u64> = data.fills.iter().map(|f| f.fill.tid).collect();
        ids.sort_unstable();
        ids
    };
    let note = note_of(&path);
    // the list of the start does not go back to the journal's last fill: 20 and 21 are not in it
    let mut core = started(&path);
    core.started_ms = last + 1_000_000;
    snapshot(&mut core, &[at(22, 900), at(23, 910)]);
    assert!(note.exists(), "the read is not in");
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![at(24, 1_100)],
    });
    drop(core);
    assert_eq!(ids(&path), [5, 22, 23, 24]);
    // the next start: its list has the newest ones, the read brings the rest
    let mut core = started(&path);
    snapshot(&mut core, &[at(23, 910), at(24, 1_100)]);
    assert!(note.exists());
    let read_in = vec![
        listed(5, last, "SOAK0", true, "10", "3"),
        at(20, 200),
        at(21, 300),
        at(22, 900),
        at(23, 910),
        at(24, 1_100),
    ];
    core.missed_fills_read(Some(read_in), now_ms());
    assert_eq!(ids(&path), [5, 20, 21, 22, 23, 24]);
    let of = |note: &std::path::Path| std::fs::read_to_string(note).unwrap_or_default();
    assert_eq!(of(&note), MIXED, "all is there, in another order");
    // so the next start looks for the last fill in the whole file, and takes nothing twice
    let mut core = started(&path);
    snapshot(&mut core, &[at(22, 900), at(23, 910), at(24, 1_100)]);
    assert_eq!(ids(&path), [5, 20, 21, 22, 23, 24]);
    // a read that failed leaves the place to look from
    let mut core = started(&path);
    snapshot(&mut core, &[at(30, 3_000)]);
    core.missed_fills_read(None, now_ms());
    assert_eq!(ids(&path).last(), Some(&30));
    assert_eq!(of(&note), (last + 1_100_000).to_string());
    let mut core = started(&path);
    snapshot(&mut core, &[at(30, 3_000)]);
    core.missed_fills_read(
        Some(vec![at(24, 1_100), at(29, 2_900), at(30, 3_000)]),
        now_ms(),
    );
    assert_eq!(ids(&path), [5, 20, 21, 22, 23, 24, 29, 30]);
}
