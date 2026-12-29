// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The limits of a bot's token: each rule, and a machine that tries to get past the position limit.

use super::*;

fn d(text: &str) -> Decimal {
    text.parse().unwrap()
}

fn cloid(n: u64) -> Cloid {
    Cloid::from_hex(&format!("0x{n:032x}")).unwrap()
}

fn ask(is_buy: bool, sz: &str) -> Ask<'static> {
    Ask {
        bot: 1,
        coin: "ETH",
        is_buy,
        sz: d(sz),
        mark: 100.0,
        reached: None,
    }
}

fn limits(max_position_usd: f64) -> Limits {
    Limits {
        max_position_usd,
        max_orders_min: 0,
        ..Limits::default()
    }
}

fn rule(held: Result<(), Refusal>) -> &'static str {
    held.err().map_or("", |r| r.rule)
}

#[test]
fn a_turn_through_flat_is_held_to_the_limit_on_the_other_side() {
    let mut wall = Ledger::default();
    let l = limits(600.0);
    // v = +5, the limit is 6: selling 11 ends at -6, 12 at -7
    assert_eq!(rule(wall.check(&l, &ask(false, "11"), d("5"), 0.0, 0)), "");
    let held = wall.check(&l, &ask(false, "12"), d("5"), 0.0, 0);
    assert_eq!(rule(held), "max_position");
    // the resting orders count, each side for itself
    wall.sent(cloid(1), 1, &ask(true, "1"), 0);
    assert_eq!(rule(wall.check(&l, &ask(false, "11"), d("5"), 0.0, 0)), "");
    let held = wall.check(&l, &ask(true, "0.1"), d("5"), 0.0, 0);
    assert_eq!(rule(held), "max_position");
    assert_eq!(wall.refusals(1)["max_position"], 2);
    // another bot's orders are its own
    let other = Ask {
        bot: 2,
        ..ask(true, "6")
    };
    assert_eq!(rule(wall.check(&l, &other, d("0"), 0.0, 0)), "");
}

#[test]
fn a_position_past_the_limit_can_be_made_smaller() {
    let mut wall = Ledger::default();
    let mut l = limits(600.0);
    // the price went up: 8 are worth more than the limit of 6
    assert_eq!(rule(wall.check(&l, &ask(false, "3"), d("8"), 0.0, 0)), "");
    l.max_total_usd = 700.0;
    assert_eq!(rule(wall.check(&l, &ask(false, "3"), d("8"), 500.0, 0)), "");
    let held = wall.check(&l, &ask(true, "3"), d("0"), 500.0, 0);
    assert_eq!(rule(held), "max_total");
}

#[test]
fn an_order_that_moves_counts_with_the_one_it_replaces_until_that_has_ended() {
    let mut wall = Ledger::default();
    let l = limits(900.0);
    wall.sent(cloid(1), 1, &ask(true, "5"), 0);
    assert_eq!(rule(wall.check(&l, &ask(true, "4"), d("0"), 0.0, 0)), "");
    let held = wall.check(&l, &ask(true, "5"), d("0"), 0.0, 0);
    assert_eq!(rule(held), "max_position");
    wall.sent(cloid(2), 2, &ask(true, "4"), 0);
    assert_eq!(wall.working(1, "ETH"), (d("9"), d("0")));
    wall.over(&cloid(1), d("0"));
    assert_eq!(wall.working(1, "ETH"), (d("4"), d("0")));
}

#[test]
fn an_order_counts_until_its_fills_are_counted() {
    let mut wall = Ledger::default();
    wall.sent(cloid(1), 1, &ask(true, "5"), 0);
    // canceled with 2 filled, one of them not heard of yet
    wall.filled(&cloid(1), d("1"));
    wall.over(&cloid(1), d("2"));
    assert_eq!(wall.working(1, "ETH").0, d("1"));
    wall.filled(&cloid(1), d("1"));
    assert_eq!(wall.working(1, "ETH").0, d("0"));
    // an order nobody speaks of: not while it is on its way, then for five seconds more
    wall.sent(cloid(2), 2, &ask(true, "5"), 0);
    let none = |_: &Cloid| false;
    wall.look(none, [], 60_000);
    assert_eq!(wall.by_request(2), Some(cloid(2)));
    wall.answered(&cloid(2));
    wall.look(none, [], 61_000);
    wall.look(none, [], 65_999);
    assert_eq!(wall.working(1, "ETH").0, d("5"));
    wall.look(none, [], 66_000);
    assert_eq!(wall.working(1, "ETH").0, d("0"));
    // not seen is not ended: when the book shows it again (its answer was lost in a break) it counts again
    wall.adopt(cloid(2), 1, "ETH", true, d("5"), d("0"));
    assert_eq!(wall.working(1, "ETH").0, d("5"));
    // one that ended in words does not come back with a late picture of the book; one the ledger never saw counts
    wall.adopt(cloid(1), 1, "ETH", true, d("5"), d("0"));
    assert_eq!(wall.working(1, "ETH").0, d("5"));
    wall.adopt(cloid(9), 1, "ETH", false, d("3"), d("0"));
    assert_eq!(wall.working(1, "ETH").1, d("3"));
}

#[test]
fn the_price_is_the_one_the_book_gives_not_the_one_the_order_names() {
    let level = |px: &str| hl_core::book::Level {
        px: d(px),
        sz: d("10"),
        n: 1,
    };
    let book = hl_core::book::L2Book {
        coin: "ETH".into(),
        time_ms: 0,
        bids: vec![level("99.9"), level("90")],
        asks: vec![level("100.1"), level("110")],
    };
    let mut wall = Ledger::default();
    let mut held = |is_buy, sz: &str, px: &str, rests| {
        let order = Ask {
            reached: reached(&book, is_buy, d(sz), d(px), rests),
            ..ask(is_buy, sz)
        };
        rule(wall.check(&limits(0.0), &order, d("0"), 0.0, 0))
    };
    // the market order of the SDK: 5% past the mid, filled on the first level
    assert_eq!(held(true, "10", "105", false), "");
    // half as much again: the rest is killed at 105
    assert_eq!(held(true, "15", "105", false), "");
    // ... but reaches the level at 110 when its price lets it
    assert_eq!(held(true, "15", "111", false), "price");
    assert_eq!(held(false, "15", "89", false), "price");
    // more than the book shows: it may go to its own price
    assert_eq!(held(true, "30", "120", false), "price");
    // the rest of a GTC stands at 105 for anyone to hit
    assert_eq!(held(true, "15", "105", true), "price");
    // what only rests has no price to be wrong at
    assert_eq!(held(true, "10", "50", true), "");
}

#[test]
fn orders_a_minute_and_the_hours_of_the_week() {
    let mut wall = Ledger::default();
    let mut l = limits(0.0);
    l.max_orders_min = 3;
    let one = ask(true, "1");
    for n in 0..3 {
        assert_eq!(rule(wall.check(&l, &one, d("0"), 0.0, n * 1_000)), "");
        wall.sent(cloid(n), n, &one, n * 1_000);
    }
    let held = wall.check(&l, &one, d("0"), 0.0, 59_999);
    assert_eq!(rule(held), "orders_per_minute");
    assert_eq!(wall.orders_min(1, 59_999), 3);
    assert_eq!(rule(wall.check(&l, &one, d("0"), 0.0, 60_000)), "");

    let window = |days: Vec<u8>, from: &str, to: &str| Limits {
        hours: vec![Hours {
            days,
            from: from.into(),
            to: to.into(),
        }],
        ..limits(0.0)
    };
    // day 20,804 is 2026-12-17, a Thursday
    let at = |day: u64, hour: u64| (20_804 + day) * 86_400_000 + hour * 3_600_000;
    let day = window(vec![4], "08:00", "16:00");
    assert!(day.open_at(at(0, 8)) && !day.open_at(at(0, 16)) && !day.open_at(at(1, 9)));
    let night = window(vec![4], "22:00", "02:00");
    assert!(night.open_at(at(0, 23)) && night.open_at(at(1, 1)));
    assert!(!night.open_at(at(0, 1)) && !night.open_at(at(1, 23)));
    let held = wall.check(&day, &one, d("0"), 0.0, at(1, 9));
    assert_eq!(rule(held), "hours");
    assert!(window(vec![], "00:00", "24:00").open_at(at(3, 23)));
}

#[test]
fn limits_that_are_no_limits_are_not_taken() {
    let ok = Limits {
        max_position_usd: 100.0,
        max_day_loss_usd: 20.0,
        silence_s: Some(60),
        ..Limits::default()
    };
    assert!(ok.check(true).is_ok());
    assert!(Limits::default().check(false).is_ok());
    // every limit is the person's choice (owner 19.12): none is required, LIVE neither
    let none = Limits {
        max_orders_min: 0,
        ..Limits::default()
    };
    assert!(none.check(true).is_ok());
    let hours = |days: Vec<u8>, from: &str| {
        vec![Hours {
            days,
            from: from.into(),
            to: "16:00".into(),
        }]
    };
    let mut bad = vec![("max_position_usd", ok.clone()); 5];
    bad[0].1.max_position_usd = -1.0;
    bad[1].0 = "silence_s";
    bad[1].1.silence_s = Some(5);
    bad[2].0 = "max_total_usd";
    bad[2].1.max_total_usd = f64::NAN;
    bad[3].0 = "hours";
    bad[3].1.hours = hours(vec![], "8");
    bad[4].0 = "days";
    bad[4].1.hours = hours(vec![8], "08:00");
    for (name, limits) in bad {
        let said = limits.check(true).unwrap_err();
        assert!(said.contains(name), "{name}: {said}");
    }
    // a token file of an earlier version, and one of a later version
    let old: Limits = serde_json::from_str(r#"{"max_total_usd":5.0,"of_the_future":1}"#).unwrap();
    assert!(old.max_total_usd == 5.0 && old.max_price_bps == 200.0);
}

enum News {
    Fill(Cloid, bool, Decimal),
    Over(Cloid, Decimal),
    Answer(Cloid),
    Never(Cloid),
}

struct Resting {
    is_buy: bool,
    left: Decimal,
    filled: Decimal,
}

/// An exchange that is true and tells late, against the ledger that hears it late. Whatever the bot asks for, the position
/// of the exchange, with everything that rests there filled, is never past the limit.
#[test]
fn no_row_of_orders_fills_cancels_and_moves_gets_past_the_limit() {
    let limit = d("10");
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    let mut dice = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    let l = limits(1_000.0);
    let (mut let_through, mut held_back, mut most) = (0u64, 0u64, Decimal::ZERO);
    for row in 0..2_000u64 {
        let mut wall = Ledger::default();
        let (mut heard, mut truth) = (Decimal::ZERO, Decimal::ZERO);
        let mut book: HashMap<Cloid, Resting> = HashMap::new();
        // in the order the exchange tells them, each with the step it arrives at
        let mut news: VecDeque<(u64, News)> = VecDeque::new();
        for step in 0..60u64 {
            let late = step + dice(6);
            let at = news.back().map_or(late, |(at, _)| late.max(*at));
            let mut resting: Vec<Cloid> = book.keys().copied().collect();
            resting.sort_by_key(|c| c.to_hex());
            let pick = (!resting.is_empty()).then(|| resting[dice(resting.len() as u64) as usize]);
            match (dice(10), pick) {
                // a fill, whole or in part
                (0..=2, Some(c)) => {
                    let o = book.get_mut(&c).unwrap();
                    let part = if dice(2) == 0 {
                        o.left
                    } else {
                        (o.left / d("2")).round_dp(2).max(d("0.01")).min(o.left)
                    };
                    o.left -= part;
                    o.filled += part;
                    truth += if o.is_buy { part } else { -part };
                    news.push_back((at, News::Fill(c, o.is_buy, part)));
                    if o.left.is_zero() {
                        news.push_back((at, News::Over(c, o.filled)));
                        book.remove(&c);
                    }
                }
                (3, Some(c)) => {
                    let o = book.remove(&c).unwrap();
                    news.push_back((at, News::Over(c, o.filled)));
                }
                // a new order, or one in the place of another
                (kind, pick) => {
                    let old = pick.filter(|_| kind <= 5);
                    let is_buy = old.map_or(dice(2) == 0, |c| book[&c].is_buy);
                    let sz = Decimal::new(1 + dice(1_200) as i64, 2);
                    let order = Ask {
                        sz,
                        ..ask(is_buy, "1")
                    };
                    let id = cloid(row * 1_000 + step + 1);
                    if wall.check(&l, &order, heard, 0.0, step).is_err() {
                        held_back += 1;
                    } else {
                        let_through += 1;
                        wall.sent(id, step, &order, step);
                        if dice(10) == 0 {
                            // refused by the exchange: the one to be replaced stays
                            news.push_back((at, News::Never(id)));
                        } else {
                            if let Some(c) = old {
                                let gone = book.remove(&c).unwrap();
                                news.push_back((at, News::Over(c, gone.filled)));
                            }
                            news.push_back((at, News::Answer(id)));
                            let o = Resting {
                                is_buy,
                                left: sz,
                                filled: Decimal::ZERO,
                            };
                            book.insert(id, o);
                        }
                    }
                }
            }
            while news.front().is_some_and(|(at, _)| *at <= step) {
                match news.pop_front().unwrap().1 {
                    News::Fill(c, is_buy, sz) => {
                        heard += if is_buy { sz } else { -sz };
                        wall.filled(&c, sz);
                    }
                    News::Over(c, filled) => wall.over(&c, filled),
                    News::Answer(c) => wall.answered(&c),
                    News::Never(c) => wall.forget(&c),
                }
            }
            let side = |buys: bool| -> Decimal {
                book.values()
                    .filter(|o| o.is_buy == buys)
                    .map(|o| o.left)
                    .sum()
            };
            let worst = (truth + side(true)).max(side(false) - truth);
            most = most.max(worst);
            assert!(worst <= limit, "row {row} step {step}: {worst}");
        }
    }
    // the machine did trade, and it did knock on the wall
    assert!(
        let_through > 20_000 && held_back > 10_000,
        "{let_through} {held_back}"
    );
    assert!(most > d("9.9"), "{most}");
}

#[test]
fn an_order_that_only_reduces_is_in_no_limit_and_what_it_filled_is_known_from_the_answer() {
    let mut wall = Ledger::default();
    let l = limits(600.0);
    // a stop and a target as large as the position, and a close that may fill as it arrives
    wall.sent_reducing(cloid(1), 1, &ask(false, "5"), false);
    wall.sent_reducing(cloid(2), 2, &ask(false, "5"), true);
    assert_eq!(wall.working(1, "ETH"), (d("0"), d("0")));
    assert_eq!(wall.worst(1, "ETH", d("5")), d("5"));
    assert_eq!(rule(wall.check(&l, &ask(false, "5"), d("5"), 0.0, 0)), "");
    assert_eq!(wall.orders_min(1, 0), 0);
    assert_eq!(wall.opening(1, "ETH", false), d("0"));
    // on its way: only the one that may fill now
    assert_eq!(wall.closing(1, "ETH", false), d("5"));
    assert_eq!(wall.coming(1, "ETH", false), d("0"));
    // answered "filled 3": known at once, and counted once when the fill is here
    wall.over(&cloid(2), d("3"));
    assert_eq!(wall.closing(1, "ETH", false), d("0"));
    assert_eq!(wall.coming(1, "ETH", false), d("3"));
    wall.filled(&cloid(2), d("3"));
    assert_eq!(wall.coming(1, "ETH", false), d("0"));
    // one that rests is not on its way
    wall.sent_reducing(cloid(3), 3, &ask(false, "5"), true);
    wall.answered(&cloid(3));
    assert_eq!(wall.closing(1, "ETH", false), d("0"));
}

// The ledger adds up as it goes; it used to walk over every order it holds. The walk stays here and is asked the same
// in every test of the desk that reaches the ledger, after every change of it (`Ledger::sums_hold`), and what the book
// shows is worked in both ways at every look (`Walk`, `Core::bot_wall_look`).

thread_local! {
    /// off for a measurement of the speed only
    pub(crate) static WALK_TOO: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// The ledger as it was worked before: every order at every look.
pub(crate) struct Walk {
    open: HashMap<Cloid, Open>,
    ended: VecDeque<Cloid>,
}

impl Walk {
    pub(crate) fn of(ledger: &Ledger) -> Option<Walk> {
        WALK_TOO.get().then(|| Walk {
            open: ledger.open.clone(),
            ended: ledger.ended.clone(),
        })
    }

    pub(crate) fn adopt(
        &mut self,
        cloid: Cloid,
        bot: u32,
        coin: &str,
        is_buy: bool,
        left: Decimal,
        filled: Decimal,
    ) {
        if self.open.contains_key(&cloid) || self.ended.contains(&cloid) {
            return;
        }
        let order = Open {
            bot,
            coin: coin.to_string(),
            is_buy,
            left,
            filled,
            req_id: None,
            gone_ms: None,
            ended: false,
            reduces: false,
            takes: false,
        };
        self.open.insert(cloid, order);
    }

    pub(crate) fn look(&mut self, resting: &HashSet<Cloid>, now: u64) {
        let mut gone = Vec::new();
        for (cloid, o) in &mut self.open {
            let patience = if o.ended { COUNTED_BY_MS } else { GONE_MS };
            if o.req_id.is_some() || (resting.contains(cloid) && !o.ended) {
                o.gone_ms = None;
            } else if now.saturating_sub(*o.gone_ms.get_or_insert(now)) >= patience {
                gone.push(*cloid);
            }
        }
        for cloid in gone {
            self.open.remove(&cloid);
        }
    }

    pub(crate) fn same(&self, ledger: &Ledger) {
        assert_eq!(self.open, ledger.open, "a walk over every order says other");
    }
}

impl Ledger {
    pub(super) fn sums_hold(&self) {
        if !WALK_TOO.get() {
            return;
        }
        let mut walked: HashMap<(u32, &str, bool), [Decimal; 5]> = HashMap::new();
        let mut asked = HashMap::new();
        for (cloid, o) in &self.open {
            let sums = walked.entry((o.bot, &o.coin, o.is_buy)).or_default();
            let on_its_way = o.takes && o.req_id.is_some();
            let of = [
                !o.reduces,
                o.ended,
                !o.ended && !o.reduces,
                on_its_way,
                o.reduces && (o.ended || on_its_way),
            ];
            for (sum, counts) in sums.iter_mut().zip(of) {
                *sum += if counts { o.left } else { Decimal::ZERO };
            }
            asked.extend(o.req_id.map(|req_id| (req_id, *cloid)));
        }
        assert_eq!(asked, self.asked, "the orders on their way");
        for ((bot, coin, is_buy), sums) in &walked {
            let kept = [
                if *is_buy {
                    self.working(*bot, coin).0
                } else {
                    self.working(*bot, coin).1
                },
                self.coming(*bot, coin, *is_buy),
                self.opening(*bot, coin, *is_buy),
                self.closing(*bot, coin, *is_buy),
                self.leaving(*bot, coin, *is_buy),
            ];
            assert_eq!(*sums, kept, "bot {bot} on {coin}, buys: {is_buy}");
        }
        for (bot, markets) in &self.sums {
            for (coin, sums) in markets {
                let held = walked.keys().any(|(b, c, _)| b == bot && c == coin);
                assert!(held, "bot {bot} on {coin}: no order is there");
                let orders = self.open.values();
                let orders = orders.filter(|o| o.bot == *bot && o.coin == *coin).count();
                assert_eq!(orders, sums.orders);
                for (is_buy, side) in [(true, &sums.buys), (false, &sums.sells)] {
                    if !walked.contains_key(&(*bot, coin.as_str(), is_buy)) {
                        assert!(side.working.is_zero() && side.leaving.is_zero());
                    }
                }
            }
        }
    }
}
