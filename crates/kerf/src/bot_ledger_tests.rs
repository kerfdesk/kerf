// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The accounts of the bots: the two identities (position, money) on random rows of trades, over midnights and restarts.

use super::*;

fn d(text: &str) -> Decimal {
    text.parse().unwrap()
}

const NOON: u64 = 20_804 * DAY_MS + DAY_MS / 2;
const DAY: u64 = 20_804;

#[test]
fn a_day_is_the_money_of_its_fills_and_the_change_of_what_was_held_at_midnight() {
    let mut book = Book::default();
    book.fill(1, "ETH", NOON, d("2"), d("100"), 0.1);
    // 2 x (103 - 100) less the fee
    assert!((book.day_pnl(1, DAY, |_| 103.0).unwrap() - 5.9).abs() < 1e-9);
    assert_eq!(book.day_pnl(1, DAY, |_| 0.0), None, "no price, no figure");
    assert_eq!(
        book.day_pnl(1, DAY + 1, |_| 103.0),
        None,
        "still counts yesterday"
    );
    // midnight at 110, then a half sold at 108: 2 x -2 of the day, 14.9 - 0.0... of the day before
    let begun = book.roll(DAY + 1, |_| Some(110.0));
    assert_eq!(begun.len(), 1);
    assert!((begun[0].3 - 19.9).abs() < 1e-9);
    book.fill(1, "ETH", (DAY + 1) * DAY_MS + 5, d("-1"), d("108"), 0.0);
    assert!((book.day_pnl(1, DAY + 1, |_| 108.0).unwrap() + 4.0).abs() < 1e-9);
    assert!((book.all_pnl(1, |_| 108.0).unwrap() - 15.9).abs() < 1e-9);
    assert_eq!(book.row(1, "ETH").unwrap().entry, Some(100.0));
    // the rows of another bot are its own
    assert_eq!(book.day_pnl(2, DAY, |_| 1.0), Some(0.0));
}

/// The result of the day is asked for before every order that opens. It added up every fill of the day each time: the
/// more a bot had traded since midnight, the longer its next order took.
#[test]
fn the_result_of_the_day_costs_the_same_after_a_day_of_many_fills() {
    let mut book = Book::default();
    let many = 200_000;
    for n in 0..many {
        let sz = if n % 2 == 0 { d("1") } else { d("-1") };
        book.fill(1, "ETH", NOON + n, sz, d("100"), 0.01);
    }
    let made = book.day_pnl(1, DAY, |_| 100.0).unwrap();
    assert!((made + 0.01 * many as f64).abs() < 1e-3, "{made}");
    let began = std::time::Instant::now();
    for _ in 0..1_000 {
        std::hint::black_box(book.day_pnl(1, DAY, |_| 100.0));
    }
    let took = began.elapsed();
    println!("a thousand asks took {took:?}");
    assert!(took.as_millis() < 200, "a thousand asks took {took:?}");
}

#[test]
fn a_midnight_the_desk_slept_through_is_counted_at_its_price() {
    let mut book = Book::default();
    let midnight = (DAY + 1) * DAY_MS;
    book.fill(1, "ETH", NOON, d("1"), d("100"), 0.0);
    // heard after a restart, with a fill of the new day already there
    book.fill(1, "ETH", midnight + 60_000, d("1"), d("90"), 0.0);
    assert!(book.row(1, "ETH").unwrap().asks_mark(DAY + 1));
    assert!(
        book.roll(DAY + 1, |_| None).is_empty(),
        "waits for the price"
    );
    assert_eq!(book.row(1, "ETH").unwrap().v, d("2"));
    assert_eq!(book.roll(DAY + 1, |_| Some(95.0)).len(), 1);
    let row = book.row(1, "ETH").unwrap();
    assert!((row.earned + 5.0).abs() < 1e-9);
    // 1 held from 95 and 1 bought at 90, now 92
    assert!((row.day_pnl(92.0).unwrap() + 1.0).abs() < 1e-9);
    // a fill of yesterday that came late moves the start, not the day
    book.fill(1, "ETH", midnight - 10, d("1"), d("94"), 0.0);
    let row = book.row(1, "ETH").unwrap();
    assert!((row.earned + 4.0).abs() < 1e-9);
    assert!((row.day_pnl(92.0).unwrap() + 4.0).abs() < 1e-9);
}

#[test]
fn the_loss_of_the_day_is_counted_anew_from_where_a_person_let_the_bot_go_on() {
    let mut book = Book::default();
    assert_eq!(book.lost(1, DAY, -50.0), 50.0);
    book.set_stop(
        1,
        Stop {
            stopped: false,
            day: DAY,
            from: -50.0,
        },
    );
    assert_eq!(book.lost(1, DAY, -60.0), 10.0);
    assert_eq!(book.lost(1, DAY, 5.0), 0.0);
    assert_eq!(book.lost(1, DAY + 1, -60.0), 60.0, "a new day, a new count");
}

/// A bot, a person and the exchange on one market. At every step: the bot's position and the person's are the account's, of
/// opposite signs never; the money of the two is the money of the account.
#[test]
fn the_position_and_the_money_are_split_without_a_rest() {
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    let mut dice = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    for row in 0..300 {
        let mut book = Book::default();
        book.open(1, "ETH", DAY);
        let (mut account, mut money) = (Decimal::ZERO, 0.0);
        // the person's own money: their fills, less what the bot's position paid for
        let mut theirs = 0.0;
        let mut day = DAY;
        for step in 0..200u64 {
            let t = NOON + step * DAY_MS / 60;
            let px = Decimal::new(9_000 + dice(2_000) as i64, 2);
            if t / DAY_MS > day {
                day = t / DAY_MS;
                // all rows begin at the price of the moment
                book.roll(day, |_| Some(float(px)));
            }
            let sz =
                Decimal::new(1 + dice(500) as i64, 2) * if dice(2) == 0 { d("1") } else { d("-1") };
            let fee = dice(100) as f64 / 1e3;
            match dice(5) {
                0 => {
                    let eaten = book.outside(1, "ETH", sz);
                    if !eaten.is_zero() {
                        book.fill(1, "ETH", t, eaten, px, 0.0);
                    }
                    theirs += float(-(sz - eaten) * px) - fee;
                    (account, money) = (account + sz, money + float(-sz * px) - fee);
                }
                1 if !account.is_zero() => {
                    let usdc = Decimal::new(dice(200) as i64 - 100, 3);
                    let part = book.funding(1, "ETH", t, usdc, account);
                    theirs += float(usdc - part);
                    money += float(usdc);
                }
                _ => {
                    book.fill(1, "ETH", t, sz, px, fee);
                    // the bot's trade against what the person holds closes nothing of theirs
                    (account, money) = (account + sz, money + float(-sz * px) - fee);
                }
            }
            let r = book.row(1, "ETH").unwrap();
            assert_eq!(r.v + r.outside, account, "row {row} step {step}");
            let mark = float(px);
            let all = book.all_pnl(1, |_| mark).unwrap() + theirs + float(r.outside) * mark;
            let want = money + float(account) * mark;
            assert!(
                (all - want).abs() < 1e-6,
                "row {row} step {step}: {all} {want}"
            );
        }
    }
}
