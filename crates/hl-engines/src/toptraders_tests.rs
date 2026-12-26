// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use serde_json::json;

fn addr(n: u32) -> Address {
    let mut bytes = [0u8; 20];
    bytes[16..].copy_from_slice(&n.to_be_bytes());
    bytes[0] = 0xab;
    Address(bytes)
}

fn row(n: u32, name: Option<&str>) -> Row {
    Row {
        address: addr(n),
        name: name.map(str::to_string),
        account_value: 1_000_000.0,
        pnl: 1_000_000.0 - n as f64,
        roi: 0.25,
        volume: 5_000_000.0,
    }
}

/// A board whose every window holds `count` traders, the best first.
fn board(count: u32) -> Board {
    let rows: Vec<Row> = (1..=count).map(|n| row(n, None)).collect();
    Board {
        windows: [rows.clone(), rows.clone(), rows.clone(), rows],
        scanned: count as u64,
        skipped: 0,
    }
}

fn settings(count: usize) -> TopSettings {
    TopSettings {
        count,
        ..TopSettings::default()
    }
}

fn desk(count: usize, traders: u32) -> TopTraders {
    let mut top = TopTraders::new(settings(count));
    top.set_board(board(traders));
    top
}

/// A `clearinghouseState` answer: (coin, signed size, entry price, mark price, liquidation price).
fn account(value: f64, positions: &[(&str, f64, f64, f64, Option<f64>)]) -> Value {
    json!({
        "marginSummary": { "accountValue": value.to_string() },
        "assetPositions": positions.iter().map(|(coin, szi, entry, mark, liq)| json!({
            "type": "oneWay",
            "position": {
                "coin": coin,
                "szi": szi.to_string(),
                "entryPx": entry.to_string(),
                "positionValue": (szi.abs() * mark).to_string(),
                "liquidationPx": liq.map(|l| l.to_string()),
                "leverage": { "type": "cross", "value": 5 },
                "unrealizedPnl": "12.5",
            }
        })).collect::<Vec<_>>(),
        "time": 1,
    })
}

/// Reads `address` at `now` and answers with `answer`.
fn read(top: &mut TopTraders, address: Address, answer: Value, now: u64) {
    top.on_answer(address, Ok(answer), now);
}

/// Runs the reader for `minutes` of simulated time, 100 ms at a time, answering every read at once
/// with a flat account. Returns the booked weights as (time, weight) and the reads per trader.
fn run(top: &mut TopTraders, from: u64, minutes: u64) -> (Vec<u64>, HashMap<Address, Vec<u64>>) {
    let mut booked = Vec::new();
    let mut per_trader: HashMap<Address, Vec<u64>> = HashMap::new();
    let mut now = from;
    while now < from + minutes * 60_000 {
        if let Some(address) = top.next_request(now) {
            booked.push(now);
            per_trader.entry(address).or_default().push(now);
            top.on_answer(address, Ok(account(10_000.0, &[])), now);
        }
        now += 100;
    }
    (booked, per_trader)
}

/// The most reads in any window of one minute.
fn most_in_a_minute(times: &[u64]) -> usize {
    times
        .iter()
        .map(|t| {
            times
                .iter()
                .filter(|u| **u >= *t && **u < *t + 60_000)
                .count()
        })
        .max()
        .unwrap_or(0)
}

#[test]
fn the_budget_arithmetic_holds_at_twenty_and_scales_at_fifty() {
    assert_eq!(READ_WEIGHT, 2);
    assert_eq!(BUDGET_PER_MIN, 40);
    // twenty reads a minute: one every three seconds
    assert_eq!(READ_SPACING_MS, 3_000);
    assert_eq!(period_ms(1), 60_000);
    assert_eq!(
        period_ms(20),
        60_000,
        "twenty traders once a minute: 40 weight"
    );
    assert_eq!(period_ms(21), 63_000);
    assert_eq!(
        period_ms(50),
        150_000,
        "fifty traders once in two and a half minutes"
    );

    for (count, period) in [(20usize, 60_000u64), (50, 150_000)] {
        let mut top = desk(count, count as u32);
        let (booked, per_trader) = run(&mut top, 1_000_000, 10);
        // never more than twenty reads (40 weight) in any minute
        assert!(
            most_in_a_minute(&booked) as u32 * READ_WEIGHT <= BUDGET_PER_MIN,
            "N={count}: {} reads in a minute",
            most_in_a_minute(&booked)
        );
        let status = top.status(1_000_000 + 10 * 60_000 - 1);
        assert!(status.used_last_min <= BUDGET_PER_MIN, "{status:?}");
        // every trader is read, once per period (the first pass takes its time)
        assert_eq!(per_trader.len(), count);
        for (address, times) in &per_trader {
            let gaps: Vec<u64> = times.windows(2).map(|w| w[1] - w[0]).collect();
            assert!(!gaps.is_empty(), "{address}");
            assert!(
                gaps.iter().all(|g| *g >= period),
                "N={count}: a trader was read again after {gaps:?}, period {period}"
            );
            assert!(
                gaps.iter().all(|g| *g <= period + 6_000),
                "N={count}: a trader waited {gaps:?}, period {period}"
            );
        }
        // and the reader used the budget it was given, not a fraction of it
        let total = booked.len() as f64;
        let expected = 10.0 * 20.0;
        assert!(
            total >= expected * 0.9 && total <= expected,
            "N={count}: {total} reads in 10 minutes"
        );
    }
}

#[test]
fn a_new_list_is_read_in_rank_order_then_the_longest_unread() {
    let mut top = desk(5, 5);
    let order: Vec<Address> = (0..5)
        .map(|i| {
            let now = 10_000 + i * READ_SPACING_MS;
            let a = top.next_request(now).expect("a read");
            top.on_answer(a, Ok(account(1.0, &[])), now);
            a
        })
        .collect();
    assert_eq!(order, (1..=5).map(addr).collect::<Vec<_>>());
    // nothing is due before a period has passed
    assert_eq!(top.next_request(10_000 + 5 * READ_SPACING_MS), None);
    // after it the first read of the pass is read first
    assert_eq!(top.next_request(10_000 + 60_000), Some(addr(1)));
}

#[test]
fn one_read_at_a_time_and_a_pause_after_a_429() {
    let mut top = desk(20, 20);
    let first = top.next_request(1_000).unwrap();
    assert_eq!(top.next_request(10_000), None, "a read is out");
    top.on_answer(first, Err(ReadError::RateLimited), 1_100);
    assert_eq!(top.status(1_100).stats.rate_limited, 1);
    let until = top.status(1_100).paused_until.expect("paused");
    assert_eq!(until, 1_100 + 30_000);
    assert_eq!(top.next_request(1_100 + 29_000), None);
    let second = top
        .next_request(until)
        .expect("reads again after the pause");
    top.on_answer(second, Err(ReadError::RateLimited), until + 100);
    // the pause doubles
    assert_eq!(
        top.status(until + 100).paused_until,
        Some(until + 100 + 60_000)
    );
}

#[test]
fn the_reader_yields_to_the_desk() {
    let mut top = desk(20, 20);
    top.yield_until(50_000);
    assert_eq!(top.next_request(10_000), None);
    assert_eq!(top.next_request(49_999), None);
    assert!(top.next_request(50_000).is_some());
}

#[test]
fn a_failed_read_waits_and_backs_off_for_that_trader_only() {
    let mut top = desk(3, 3);
    let a = top.next_request(1_000).unwrap();
    top.on_answer(a, Err(ReadError::Other("boom".into())), 1_050);
    assert_eq!(top.status(1_050).stats.errors, 1);
    let b = top.next_request(1_000 + READ_SPACING_MS).unwrap();
    assert_ne!(a, b, "the next trader is read, not the same again");
    top.on_answer(b, Ok(account(1.0, &[])), 5_000);
    // `a` is not asked again before its wait is over, then it is, first
    let c = top.next_request(1_050 + 2 * READ_SPACING_MS).unwrap();
    assert_ne!(c, a);
    top.on_answer(c, Ok(account(1.0, &[])), 9_000);
    let again = top.next_request(1_050 + RETRY_AFTER_ERROR_MS).unwrap();
    assert_eq!(again, a);
    // an answer that is not an account counts as a failure too
    top.on_answer(a, Ok(json!({ "error": "x" })), 40_000);
    let view = top.traders(40_000);
    assert_eq!(view[0].error.as_deref(), Some("unreadable account"));
    assert!(view[0].read_ms.is_none());
}

#[test]
fn the_kinds_of_change() {
    use Change::*;
    assert_eq!(classify(0.0, 5.0, 1e-9), Some(Opened));
    assert_eq!(classify(0.0, -5.0, 1e-9), Some(Opened));
    assert_eq!(classify(5.0, 8.0, 1e-9), Some(Increased));
    assert_eq!(classify(-5.0, -8.0, 1e-9), Some(Increased));
    assert_eq!(classify(8.0, 5.0, 1e-9), Some(Reduced));
    assert_eq!(classify(-8.0, -5.0, 1e-9), Some(Reduced));
    assert_eq!(classify(5.0, 0.0, 1e-9), Some(Closed));
    assert_eq!(classify(-5.0, 0.0, 1e-9), Some(Closed));
    assert_eq!(classify(5.0, -3.0, 1e-9), Some(Flipped));
    assert_eq!(classify(-5.0, 3.0, 1e-9), Some(Flipped));
    assert_eq!(classify(5.0, 5.0, 1e-9), None);
    assert_eq!(classify(5.0, 5.0 + 1e-12, 1e-9), None);
    assert_eq!(classify(f64::NAN, 5.0, 1e-9), None);
}

/// Reads trader 3 twice, `before` then `after`, and returns the events of the second read.
fn change(
    before: &[(&str, f64, f64, f64, Option<f64>)],
    after: &[(&str, f64, f64, f64, Option<f64>)],
) -> Vec<TopEvent> {
    let mut top = desk(5, 5);
    top.configure(TopSettings {
        count: 5,
        window: Window::Week,
        alerts: true,
        live_fills: false,
        ..TopSettings::default()
    });
    read(&mut top, addr(3), account(1e6, before), 10_000);
    assert!(top.events(10).is_empty(), "the first read is the baseline");
    read(&mut top, addr(3), account(1e6, after), 70_000);
    top.events(10).into_iter().cloned().collect()
}

#[test]
fn every_kind_of_change_is_found_with_its_wording() {
    // opened: the entry price, the size, the side
    let e = change(&[], &[("BTC", 12.4, 47_100.0, 47_150.0, Some(40_000.0))]);
    assert_eq!(e.len(), 1);
    assert_eq!(e[0].change, Change::Opened);
    assert_eq!(e[0].side, "long");
    assert_eq!(e[0].rank, 3);
    assert_eq!(e[0].px, 47_100.0);
    assert_eq!(e[0].text, "#3 0xab00..0003 opened LONG BTC 12.4 at 47,100");
    assert!(e[0].alert);
    assert_eq!(e[0].since_ms, 60_000);

    // increased
    let e = change(
        &[("ETH", -100.0, 3_000.0, 3_000.0, None)],
        &[("ETH", -150.0, 3_010.0, 3_020.0, None)],
    );
    assert_eq!(e[0].change, Change::Increased);
    assert_eq!(e[0].side, "short");
    assert_eq!(e[0].delta, 50.0);
    assert_eq!(
        e[0].text,
        "#3 0xab00..0003 increased SHORT ETH by 50 to 150 near 3,020"
    );

    // reduced
    let e = change(
        &[("ETH", 100.0, 3_000.0, 3_000.0, None)],
        &[("ETH", 40.0, 3_000.0, 3_100.0, None)],
    );
    assert_eq!(e[0].change, Change::Reduced);
    assert_eq!(
        e[0].text,
        "#3 0xab00..0003 reduced LONG ETH by 60 to 40 near 3,100"
    );

    // closed: the side it was
    let e = change(&[("SOL", 500.0, 150.0, 155.0, None)], &[]);
    assert_eq!(e[0].change, Change::Closed);
    assert_eq!(e[0].side, "long");
    assert_eq!(e[0].text, "#3 0xab00..0003 closed LONG SOL 500 near 155");
    assert_eq!(e[0].after_szi, 0.0);

    // flipped
    let e = change(
        &[("BTC", 2.0, 47_000.0, 47_000.0, None)],
        &[("BTC", -1.0, 47_050.0, 47_050.0, None)],
    );
    assert_eq!(e[0].change, Change::Flipped);
    assert_eq!(e[0].side, "short");
    assert_eq!(e[0].delta, 3.0);
    assert_eq!(
        e[0].text,
        "#3 0xab00..0003 flipped BTC from LONG to SHORT 1 at 47,050"
    );

    // two markets in one read give two events, in market order
    let e = change(
        &[("BTC", 1.0, 47_000.0, 47_000.0, None)],
        &[
            ("BTC", 2.0, 47_000.0, 47_000.0, None),
            ("ETH", 10.0, 3_000.0, 3_000.0, None),
        ],
    );
    let coins: Vec<_> = e.iter().map(|e| e.coin.as_str()).collect();
    assert_eq!(coins, ["ETH", "BTC"], "newest first");
}

#[test]
fn the_name_stands_in_the_line_and_dust_is_not_news() {
    let mut top = TopTraders::new(settings(3));
    let mut b = board(3);
    for ranking in &mut b.windows {
        ranking[1].name = Some("BobbyBigSize".into());
    }
    top.set_board(b);
    read(&mut top, addr(2), account(1e6, &[]), 1_000);
    read(
        &mut top,
        addr(2),
        account(1e6, &[("BTC", 12.4, 47_100.0, 47_100.0, None)]),
        61_000,
    );
    assert_eq!(
        top.events(1)[0].text,
        "#2 BobbyBigSize opened LONG BTC 12.4 at 47,100"
    );
    // an increase of one per cent of the position, and a position worth $500: neither is an event
    let e = change(
        &[("BTC", 100.0, 47_000.0, 47_000.0, None)],
        &[("BTC", 100.5, 47_000.0, 47_000.0, None)],
    );
    assert!(e.is_empty(), "{e:?}");
    let e = change(&[], &[("DOGE", 1_000.0, 0.5, 0.5, None)]);
    assert!(e.is_empty(), "$500 is below the floor: {e:?}");
    // a position that did not change is not an event, whatever its price did
    let e = change(
        &[("BTC", 5.0, 47_000.0, 47_000.0, Some(40_000.0))],
        &[("BTC", 5.0, 47_000.0, 52_000.0, Some(41_000.0))],
    );
    assert!(e.is_empty());
}

/// Twenty traders all change at once: the log gets a handful of alerts and one summary, every
/// change is listed all the same.
#[test]
fn twenty_changes_at_once_do_not_flood_the_alerts() {
    let mut top = desk(20, 20);
    for n in 1..=20 {
        read(&mut top, addr(n), account(1e6, &[]), 10_000);
    }
    for n in 1..=20 {
        read(
            &mut top,
            addr(n),
            account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
            70_000,
        );
    }
    assert_eq!(top.events(100).len(), 20, "all are listed");
    let alerts = top.take_alerts();
    assert_eq!(alerts.len(), ALERTS_PER_MIN, "{} alerts", alerts.len());
    assert!(top.take_alerts().is_empty(), "each is announced once");
    // the rest are counted, and said once
    assert_eq!(top.take_summary(70_000), Some(14));
    assert_eq!(top.take_summary(71_000), None);
    // a minute later the limit has room again; the same trader on the same market waits its minute
    read(
        &mut top,
        addr(1),
        account(1e6, &[("BTC", 20.0, 47_000.0, 47_000.0, None)]),
        131_000,
    );
    read(
        &mut top,
        addr(1),
        account(1e6, &[("BTC", 30.0, 47_000.0, 47_000.0, None)]),
        132_000,
    );
    let alerts = top.take_alerts();
    assert_eq!(alerts.len(), 1, "one a minute per trader and market");
    // later, the summary of what that left out
    assert_eq!(top.take_summary(70_000 + SUMMARY_EVERY_MS), Some(1));
}

/// One trader who moves many markets at once uses three alerts, not the whole minute's six.
#[test]
fn one_busy_trader_cannot_use_up_the_others_share() {
    let mut top = desk(5, 5);
    let coins: Vec<String> = (0..10).map(|i| format!("COIN{i}")).collect();
    read(&mut top, addr(1), account(1e6, &[]), 10_000);
    read(&mut top, addr(2), account(1e6, &[]), 10_000);
    let basket: Vec<(&str, f64, f64, f64, Option<f64>)> = coins
        .iter()
        .map(|c| (c.as_str(), 100.0, 100.0, 100.0, None))
        .collect();
    read(&mut top, addr(1), account(1e6, &basket), 70_000);
    assert_eq!(top.events(100).len(), 10, "every change is listed");
    assert_eq!(top.take_alerts().len(), ALERTS_PER_TRADER_PER_MIN);
    // the next trader still gets its alert in the same minute
    read(
        &mut top,
        addr(2),
        account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
        70_500,
    );
    assert_eq!(top.take_alerts().len(), 1);
    assert_eq!(top.take_summary(71_000), Some(7), "the rest are counted");
}

#[test]
fn the_ten_minute_limit_and_the_gap_rule() {
    let mut top = desk(20, 20);
    // forty changes in ten minutes, one every 14 s (so the minute's limit and the trader's own
    // minute are never the ones that bind): twenty are announced, twenty are counted
    for n in 1..=20 {
        read(&mut top, addr(n), account(1e6, &[]), 1_000);
    }
    let mut announced = 0;
    for i in 0..40u32 {
        read(
            &mut top,
            addr(i % 20 + 1),
            account(1e6, &[("BTC", 10.0 + i as f64, 47_000.0, 47_000.0, None)]),
            1_000 + (i as u64 + 1) * 14_000,
        );
        announced += top.take_alerts().len();
    }
    assert_eq!(announced, ALERTS_PER_10_MIN);
    assert_eq!(top.take_summary(1_000 + 41 * 14_000), Some(20));
    // an account not read for more than ten minutes before: its change is listed, not announced
    let mut top = desk(5, 5);
    read(&mut top, addr(1), account(1e6, &[]), 1_000);
    read(
        &mut top,
        addr(1),
        account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
        1_000 + ALERT_MAX_GAP_MS + 1,
    );
    assert_eq!(top.events(5).len(), 1);
    assert!(!top.events(5)[0].alert);
    assert!(top.take_alerts().is_empty());
    assert_eq!(top.take_summary(1_000_000), None, "not counted as left out");
    // alerts off: the change is listed and nothing is announced or counted
    let mut top = TopTraders::new(TopSettings {
        alerts: false,
        ..settings(5)
    });
    top.set_board(board(5));
    read(&mut top, addr(1), account(1e6, &[]), 1_000);
    read(
        &mut top,
        addr(1),
        account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
        61_000,
    );
    assert_eq!(top.events(5).len(), 1);
    assert!(top.take_alerts().is_empty());
    assert_eq!(top.take_summary(10_000_000), None);
}

#[test]
fn a_new_ranking_keeps_the_positions_of_those_who_stay() {
    let mut top = desk(3, 5);
    read(
        &mut top,
        addr(2),
        account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
        1_000,
    );
    read(&mut top, addr(1), account(1e6, &[]), 1_000);
    // a new board: trader 2 stays (second), a new one comes in on top, trader 1 leaves
    let mut b = board(5);
    for ranking in &mut b.windows {
        ranking.swap(0, 3);
    }
    top.set_board(b);
    let view = top.traders(2_000);
    assert_eq!(view.len(), 3);
    assert_eq!(view[0].address, addr(4));
    assert!(view[0].read_ms.is_none(), "a new trader is read first");
    assert!(view.iter().all(|t| t.address != addr(1)));
    let kept = view.iter().find(|t| t.address == addr(2)).unwrap();
    assert!(kept.read_ms.is_some() && kept.positions.len() == 1);
    // the new trader's first read is a baseline: no event, no alert
    assert_eq!(top.next_request(2_000), Some(addr(4)));
    read(
        &mut top,
        addr(4),
        account(1e6, &[("BTC", 10.0, 47_000.0, 47_000.0, None)]),
        2_100,
    );
    assert!(top.events(5).is_empty());
    assert!(top.take_alerts().is_empty());
    // a change of the window or the count ranks again from the board in hand
    top.configure(settings(2));
    assert_eq!(top.traders(2_200).len(), 2);
}

#[test]
fn marks_for_the_chart_hold_entry_and_liquidation_of_the_selected_coin() {
    let mut top = desk(5, 5);
    read(
        &mut top,
        addr(1),
        account(
            1e6,
            &[
                ("BTC", 10.0, 47_000.0, 47_500.0, Some(41_000.0)),
                ("ETH", -50.0, 3_000.0, 3_100.0, Some(3_900.0)),
            ],
        ),
        1_000,
    );
    read(
        &mut top,
        addr(3),
        account(1e6, &[("BTC", -4.0, 48_000.0, 47_500.0, None)]),
        2_000,
    );
    read(&mut top, addr(2), account(1e6, &[]), 3_000);
    let marks = top.marks("BTC", 4_000);
    assert_eq!(marks.len(), 2, "only those with a BTC position");
    assert_eq!((marks[0].rank, marks[0].side), (1, "long"));
    assert_eq!(marks[0].entry_px, 47_000.0);
    assert_eq!(marks[0].liquidation_px, Some(41_000.0));
    assert_eq!(marks[0].size, 10.0);
    assert_eq!((marks[1].rank, marks[1].side), (3, "short"));
    assert_eq!(marks[1].liquidation_px, None);
    assert!(top.marks("HYPE", 4_000).is_empty());
    let eth = top.marks("ETH", 4_000);
    assert_eq!(eth[0].side, "short");
    assert_eq!(eth[0].liquidation_px, Some(3_900.0));
}

#[test]
fn a_read_that_is_too_old_is_marked_stale() {
    let mut top = desk(20, 20);
    read(
        &mut top,
        addr(1),
        account(1e6, &[("BTC", 1.0, 1.0, 1.0, None)]),
        1_000,
    );
    let fresh = top.traders(1_000 + 60_000)[0].stale;
    let old = top.traders(1_000 + 3 * 60_000 + 1)[0].stale;
    assert!(!fresh && old);
    assert!(!top.marks("BTC", 1_000 + 60_000)[0].stale);
    assert!(top.marks("BTC", 1_000 + 3 * 60_000 + 1)[0].stale);
}

/// What the desk sends is bounded however much there is: 50 traders with 30 positions each, and
/// a thousand changes.
#[test]
fn the_output_is_bounded() {
    let mut top = desk(50, 50);
    let many: Vec<(String, f64)> = (0..30)
        .map(|i| (format!("COIN{i}"), 10.0 + i as f64))
        .collect();
    let positions = |scale: f64| -> Vec<(&str, f64, f64, f64, Option<f64>)> {
        many.iter()
            .map(|(c, s)| (c.as_str(), s * scale, 100.0, 100.0, Some(50.0)))
            .collect()
    };
    for n in 1..=50 {
        read(&mut top, addr(n), account(1e6, &positions(1.0)), 1_000);
    }
    for round in 0..10u64 {
        for n in 1..=50 {
            let scale = 1.0 + (round % 2) as f64 + 1.0;
            read(
                &mut top,
                addr(n),
                account(1e6, &positions(scale)),
                61_000 + round * 60_000,
            );
        }
    }
    assert!(top.events(10_000).len() <= EVENTS_CAP);
    let view = top.traders(3_000_000);
    assert_eq!(view.len(), 50);
    for t in &view {
        assert!(t.positions.len() <= POSITIONS_SENT);
        assert_eq!(t.positions_total, 30);
        // the largest first
        assert!(t
            .positions
            .windows(2)
            .all(|w| w[0].position_value >= w[1].position_value));
    }
    assert!(top.marks("COIN3", 3_000_000).len() <= MAX_COUNT);
    let body = json!({
        "traders": view,
        "events": top.events(EVENTS_SENT),
        "marks": top.marks("COIN3", 3_000_000),
        "status": top.status(3_000_000),
    })
    .to_string();
    assert!(body.len() < 200_000, "{} bytes", body.len());
    assert!(top.events(EVENTS_SENT).len() <= EVENTS_SENT);
    // alerts waiting for the desk are bounded by the limiter too
    assert!(top.take_alerts().len() <= ALERTS_PER_10_MIN * 3);
}

#[test]
fn settings_have_limits_and_defaults() {
    let d = TopSettings::default();
    assert_eq!((d.count, d.window, d.alerts), (20, Window::Week, true));
    assert!(d.checked().is_ok());
    for count in [0usize, 51, 1000] {
        let error = TopSettings { count, ..d }.checked().unwrap_err();
        assert!(error.contains("1 to 50"), "{error}");
    }
    assert!(TopSettings { count: 50, ..d }.checked().is_ok());
    assert!(TopSettings { count: 1, ..d }.checked().is_ok());
    let parsed: TopSettings =
        serde_json::from_str(r#"{"count": 7, "window": "all_time"}"#).unwrap();
    assert_eq!(
        (parsed.count, parsed.window, parsed.alerts),
        (7, Window::AllTime, true)
    );
    // a file with fields of a newer version still reads
    let parsed: TopSettings = serde_json::from_str(r#"{"count": 9, "color": "red"}"#).unwrap();
    assert_eq!(parsed.count, 9);
}

/// `live_max` is 4 unless the person chose, also for a settings file that was written before the
/// key existed (it must not read as the old eight); 0 to 8 are allowed, nothing else.
#[test]
fn live_max_is_four_by_default_and_in_an_older_file_and_limited_to_eight() {
    let d = TopSettings::default();
    assert_eq!(d.live_max, 4);
    let older: TopSettings = serde_json::from_str(
        r#"{"count": 20, "window": "week", "alerts": true, "live_fills": true}"#,
    )
    .unwrap();
    assert_eq!(
        older.live_max, 4,
        "a file without the key is the default, not eight"
    );
    assert!(older.checked().is_ok());
    let chosen: TopSettings = serde_json::from_str(r#"{"live_max": 8}"#).unwrap();
    assert_eq!(chosen.live_max, 8);
    for live_max in 0..=8usize {
        assert!(
            TopSettings { live_max, ..d }.checked().is_ok(),
            "{live_max}"
        );
    }
    for live_max in [9usize, 10, 1000] {
        let error = TopSettings { live_max, ..d }.checked().unwrap_err();
        assert_eq!(error, live_max_refusal());
        assert!(error.contains("0 to 8"), "{error}");
    }
    // a negative number is not a size at all
    assert!(serde_json::from_str::<TopSettings>(r#"{"live_max": -1}"#).is_err());
}

#[test]
fn numbers_are_written_for_people() {
    assert_eq!(fmt_px(47_100.0), "47,100");
    assert_eq!(fmt_px(47_100.51), "47,100.5");
    assert_eq!(fmt_px(3_020.0), "3,020");
    assert_eq!(fmt_px(155.0), "155");
    assert_eq!(fmt_px(0.5), "0.5");
    assert_eq!(fmt_px(0.123456), "0.12346");
    assert_eq!(fmt_px(1_234_567.0), "1,234,567");
    assert_eq!(fmt_size(12.4), "12.4");
    assert_eq!(fmt_size(150.0), "150");
    assert_eq!(fmt_size(0.00012), "0.0001");
    assert_eq!(fmt_size(12_345.678), "12,345.7");
}
