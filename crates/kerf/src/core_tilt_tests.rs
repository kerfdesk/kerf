// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tilt Guard on the desk core, in paper mode: a losing trade locks every way of opening a
//! position, whoever asks, while every way of closing one stays open; soft mode lets the order
//! out and says so; a running lock cannot be loosened.

use super::*;
use hl_engines::tilt::{TiltConfig, TiltMode};

fn quote(core: &mut Core, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
}

fn ioc(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    is_buy: bool,
    sz: i64,
    reduce_only: bool,
) {
    core.send_ioc(Owner::Manual, coin, is_buy, Decimal::from(sz), reduce_only)
        .unwrap();
    pump(core, rx);
}

fn from<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request parses")
}

/// A long of 2 on the first market bought at 100 and sold at 99: one losing trade. A long of 6
/// on the second market stays open.
fn one_losing_trade(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
) -> (String, String) {
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(core, &a, 100.0);
    quote(core, &b, 50.0);
    ioc(core, rx, &a, true, 2, false);
    ioc(core, rx, &b, true, 6, false);
    assert_eq!(core.paper.position(&a), Decimal::from(2));
    quote(core, &a, 99.0);
    core.on_api(ApiRequest::ClosePosition {
        coin: a.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    pump(core, rx);
    assert!(core.paper.position(&a).is_zero());
    (a, b)
}

/// Every request that would open a position on `coin` (or on the open position `held`).
fn entries(coin: &str, held: &str) -> Vec<(&'static str, ApiRequest)> {
    vec![
        (
            "Smart Maker",
            ApiRequest::ChaseStart(from(json!({ "coin": coin, "is_buy": true, "usd": 200 }))),
        ),
        (
            "Scaled Entry",
            ApiRequest::LadderStart(from(json!({
                "coin": coin, "is_buy": true, "total_usd": 200, "orders": 4,
                "start_bps": 10, "end_bps": 60, "profile": "linear"
            }))),
        ),
        (
            "Iceberg",
            ApiRequest::IcebergStart(from(json!({
                "coin": coin, "is_buy": true, "px": 98.5, "total_sz": 4, "display_sz": 1,
                "variance_pct": 0, "reduce_only": false
            }))),
        ),
        (
            "Passive TWAP",
            ApiRequest::TwapStart(from(
                json!({ "coin": coin, "is_buy": true, "usd": 400, "duration_min": 10 }),
            )),
        ),
        (
            "1-click",
            ApiRequest::OneClickOrder {
                coin: coin.into(),
                is_buy: true,
                px: 98.9,
                usd: 100.0,
                reduce_only: false,
            },
        ),
        (
            "Reverse",
            ApiRequest::Reverse(from(json!({ "coin": held }))),
        ),
        (
            "Basket",
            ApiRequest::Basket(from(json!({
                "legs": [{ "coin": coin, "is_buy": true }, { "coin": held, "is_buy": true }],
                "total_usd": 400
            }))),
        ),
    ]
}

#[test]
fn a_losing_streak_locks_every_entry_and_no_exit() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.on_api(ApiRequest::OneClickArm { on: true }).ok();
    let hard = TiltConfig {
        mode: TiltMode::Hard,
        max_consecutive_losses: Some(1),
        cooldown_min: 15,
        ..TiltConfig::default()
    };
    let view = core.on_api(ApiRequest::TiltConfig(hard.clone())).unwrap();
    assert_eq!(view["mode"], "hard");
    assert_eq!(view["schema_version"], 1);
    assert_eq!(view["lock"], Value::Null);
    assert_eq!(view["paper"], true);

    let (a, b) = one_losing_trade(&mut core, &mut rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["lock"]["kind"], "loss_streak", "{view}");
    assert_eq!(view["lock"]["enforced"], true);
    assert_eq!(view["lock"]["reason"], "1 losing trade in a row");
    assert_eq!(view["day"]["trades"], 1);
    assert_eq!(view["day"]["losses"], 1);
    assert!(view["day"]["net_usd"].as_f64().unwrap() < 0.0);
    let left = view["lock"]["left_ms"].as_u64().unwrap();
    assert!((14 * 60_000..=15 * 60_000).contains(&left), "{left}");
    assert!(core
        .alerts
        .iter()
        .any(|alert| alert.message.contains("new entries are locked for")));

    for (name, request) in entries(&a, &b) {
        let refused = core.on_api(request).unwrap_err();
        assert!(
            refused.starts_with("Tilt Guard: new entries are locked for"),
            "{name}: {refused}"
        );
        assert!(refused.contains("FLATTEN ALL stay available"), "{name}");
    }
    pump(&mut core, &mut rx);
    assert!(core.chases.is_empty() && core.ladders.is_empty());
    assert_eq!(
        core.paper.position(&b),
        Decimal::from(6),
        "nothing was opened"
    );
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["blocked"], 7);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "tilt" && e.result == "refused"));

    // every way out stays open: a passive reduce-only close, an order against the position
    // that is no larger than it, a market close of a part, FLATTEN ALL
    let passive = core
        .on_api(ApiRequest::ClosePosition {
            coin: b.clone(),
            fraction: 0.5,
            maker: true,
        })
        .expect("a passive close is not an entry");
    let id = passive["id"].as_u64().unwrap() as u32;
    core.on_api(ApiRequest::ChaseCancel { id }).unwrap();
    pump(&mut core, &mut rx);
    let against: ChaseParams = from(json!({ "coin": b, "is_buy": false, "size": 2.0 }));
    let id = core
        .on_api(ApiRequest::ChaseStart(against))
        .expect("an order against the position, within its size, takes exposure off")["id"]
        .as_u64()
        .unwrap() as u32;
    core.on_api(ApiRequest::ChaseCancel { id }).unwrap();
    pump(&mut core, &mut rx);
    // ... but one larger than the position would open the other side
    let through: ChaseParams = from(json!({ "coin": b, "is_buy": false, "size": 9.0 }));
    assert!(core
        .on_api(ApiRequest::ChaseStart(through))
        .unwrap_err()
        .starts_with("Tilt Guard:"));
    core.on_api(ApiRequest::ClosePosition {
        coin: b.clone(),
        fraction: 0.5,
        maker: false,
    })
    .expect("a close at market is never refused");
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&b), Decimal::from(3));
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(false),
    })
    .expect("FLATTEN ALL is never refused");
    // the flatten works in passes, a tick apart
    for _ in 0..100 {
        pump(&mut core, &mut rx);
        if core.paper.position(&b).is_zero() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        core.on_tick();
    }
    assert!(core.paper.position(&b).is_zero());

    // the lock cannot be lifted from the desk
    for loosen in [
        TiltConfig::default(),
        TiltConfig {
            mode: TiltMode::Soft,
            ..hard.clone()
        },
        TiltConfig {
            cooldown_min: 1,
            ..hard.clone()
        },
    ] {
        let refused = core.on_api(ApiRequest::TiltConfig(loosen)).unwrap_err();
        assert!(
            refused.contains("can be tightened, not loosened"),
            "{refused}"
        );
    }
    assert_eq!(core.on_api(ApiRequest::TiltView).unwrap()["mode"], "hard");
}

#[test]
fn soft_mode_lets_the_entry_out_and_says_so() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Soft,
        max_consecutive_losses: Some(1),
        ..TiltConfig::default()
    }))
    .unwrap();
    let (a, _) = one_losing_trade(&mut core, &mut rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["lock"]["enforced"], false);
    let params: ChaseParams = from(json!({ "coin": a, "is_buy": true, "usd": 200 }));
    core.on_api(ApiRequest::ChaseStart(params))
        .expect("soft mode refuses nothing");
    assert_eq!(core.chases.len(), 1);
    assert!(core
        .alerts
        .iter()
        .any(|alert| alert.message.contains("soft mode: the order went out")));
}

#[test]
fn an_oversized_entry_after_a_loss_is_held_back_and_a_moved_grid_is_not_an_entry() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        revenge_multiplier: Some(2.0),
        revenge_window_min: 30,
        ..TiltConfig::default()
    }))
    .unwrap();
    // the losing trade was 2 coins bought just above 100: about $200, so nothing above about
    // $400 for half an hour
    let (a, _) = one_losing_trade(&mut core, &mut rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["revenge"]["active"], true);
    let cap = view["revenge"]["max_entry_usd"].as_f64().unwrap();
    assert!((399.0..=402.0).contains(&cap), "{cap}");
    assert_eq!(view["revenge"]["coin"], a);
    assert_eq!(view["lock"], Value::Null);
    let big: ChaseParams = from(json!({ "coin": a, "is_buy": true, "usd": 900 }));
    let refused = core.on_api(ApiRequest::ChaseStart(big)).unwrap_err();
    assert!(
        refused.starts_with("Tilt Guard: this entry is $") && refused.contains("2x the $"),
        "{refused}"
    );
    // a grid within the size goes out, and moving it is the same ladder, not a new entry
    let grid: LadderParams = from(json!({
        "coin": a, "is_buy": true, "total_usd": 300, "orders": 4,
        "start_bps": 20, "end_bps": 80, "profile": "linear"
    }));
    let id = core.on_api(ApiRequest::LadderStart(grid)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    // a second losing trade elsewhere would not matter here: lock the desk by a streak instead
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        revenge_multiplier: Some(2.0),
        revenge_window_min: 30,
        max_consecutive_losses: Some(1),
        ..TiltConfig::default()
    }))
    .unwrap();
    assert_eq!(
        core.on_api(ApiRequest::TiltView).unwrap()["lock"]["kind"],
        "loss_streak"
    );
    core.on_api(ApiRequest::LadderMove(LadderMoveParams {
        id,
        start_px: 98.0,
        end_px: 97.0,
    }))
    .unwrap();
    // the old entries leave the book, then a quiet moment, then the new grid
    for _ in 0..60 {
        // the market keeps quoting: a grid is never placed on a frozen price
        quote(&mut core, &a, 99.0);
        pump(&mut core, &mut rx);
        core.on_tick();
        if core.ladder_current(id) != id {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    pump(&mut core, &mut rx);
    let current = core.ladder_current(id);
    assert_ne!(
        current,
        id,
        "the grid was not re-placed while entries are locked: {:?}",
        core.alerts
            .iter()
            .map(|a| a.message.clone())
            .collect::<Vec<_>>()
    );
    assert!(!core.ladders[&current].is_terminal());
}

/// A PAPER desk without money on the exchange: the percent is taken of the paper account, so the
/// "2% a day" the button fills in is a limit there too.
#[test]
fn a_daily_limit_in_percent_is_of_the_paper_account_on_a_paper_desk() {
    for on_exchange in [None, Some(0.0)] {
        let (mut core, mut rx, _ui) = offline_core(4);
        core.account_value = on_exchange;
        if on_exchange.is_none() {
            core.user = None;
        }
        let now = now_ms();
        core.on_api(ApiRequest::TiltConfig(TiltConfig {
            mode: TiltMode::Hard,
            daily_max_loss_pct: Some(0.1),
            // a day that does not roll over while the test runs
            day_start_utc_hour: ((now / 3_600_000 + 12) % 24) as u8,
            ..TiltConfig::default()
        }))
        .unwrap();
        core.tilt_tick(now);
        let start = core.paper.equity(|_| None);
        let day = core.tilt.tilt.view(now).day;
        assert_eq!(day.start_equity, Some(start), "{on_exchange:?}");
        assert!(day
            .limit_usd
            .is_some_and(|limit| (limit - start / 1_000.0).abs() < 1e-6));
        // a trade that loses twice the limit
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        ioc(&mut core, &mut rx, &coin, true, 2, false);
        quote(&mut core, &coin, 100.0 - start / 1_000.0);
        core.on_api(ApiRequest::ClosePosition {
            coin: coin.clone(),
            fraction: 1.0,
            maker: false,
        })
        .unwrap();
        pump(&mut core, &mut rx);
        assert!(core.paper.position(&coin).is_zero());
        let entry = core.tilt_gate(&coin, true, None, Some(50.0), now_ms());
        assert!(entry.is_err(), "{on_exchange:?}: the day's loss locks");
    }
}

#[test]
fn the_closing_time_flattens_the_desk_in_hard_mode_and_only_warns_in_soft_mode() {
    for mode in [TiltMode::Hard, TiltMode::Soft] {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        quote(&mut core, &coin, 100.0);
        ioc(&mut core, &mut rx, &coin, true, 2, false);
        let minute = now_ms() / 60_000 + 2;
        let at = minute * 60_000;
        core.on_api(ApiRequest::TiltConfig(TiltConfig {
            mode,
            // a day that does not roll over while the test runs
            day_start_utc_hour: ((minute / 60 + 12) % 24) as u8,
            close_at_utc_min: Some((minute % 1_440) as u32),
            ..TiltConfig::default()
        }))
        .unwrap();
        core.tilt_tick(at - 1);
        pump(&mut core, &mut rx);
        assert_eq!(core.paper.position(&coin), Decimal::from(2));
        core.tilt_tick(at);
        let hard = mode == TiltMode::Hard;
        for _ in 0..100 {
            pump(&mut core, &mut rx);
            if !hard || core.paper.position(&coin).is_zero() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            core.on_tick();
        }
        assert_eq!(core.paper.position(&coin).is_zero(), hard, "{mode:?}");
        let entry = core.tilt_gate(&coin, true, None, Some(50.0), at + 1);
        assert_eq!(entry.is_err(), hard, "{mode:?}");
    }
}

/// (1.3.0, the audit's list) The day's trades are counted when they open. With one trade left, two entries placed one
/// after the other on two markets both went out, and both filled: two trades where the limit says one. An entry that
/// rests on a market where nothing is held is a trade of the day already, and the next one is refused beside it.
#[test]
fn two_entries_do_not_both_go_out_for_the_one_trade_that_is_left() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.on_api(ApiRequest::OneClickArm { on: true }).ok();
    let hard = TiltConfig {
        mode: TiltMode::Hard,
        max_trades_day: Some(1),
        ..TiltConfig::default()
    };
    core.on_api(ApiRequest::TiltConfig(hard)).unwrap();
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(&mut core, &a, 100.0);
    quote(&mut core, &b, 50.0);
    let bid = |coin: &str, px: f64| ApiRequest::OneClickOrder {
        coin: coin.into(),
        is_buy: true,
        px,
        usd: 100.0,
        reduce_only: false,
    };
    // two bids under the price, on two markets: either would be the one trade of the day
    let first = core.on_api(bid(&a, 99.0));
    pump(&mut core, &mut rx);
    let second = core.on_api(bid(&b, 49.5));
    pump(&mut core, &mut rx);
    assert!(first.is_ok(), "{first:?}");
    // the price comes to both
    quote(&mut core, &a, 98.5);
    pump(&mut core, &mut rx);
    quote(&mut core, &b, 49.0);
    pump(&mut core, &mut rx);
    let held = [core.paper.position(&a), core.paper.position(&b)];
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    println!(
        "PPV_REACHED the second entry: {second:?}; held {held:?}; the day {} lock {}",
        view["day"], view["lock"]
    );
    assert!(
        !held[0].is_zero(),
        "the first entry is the day's trade: {held:?}"
    );
    assert!(
        held[1].is_zero(),
        "two trades were opened with a limit of one a day: {held:?}"
    );
    let refused = second.unwrap_err();
    assert!(
        refused.starts_with("Tilt Guard: 1 more trade may be opened today (the limit is 1), and an order that opens waits on"),
        "{refused}"
    );
    // nothing waits any more and the trade is opened: the day's lock says the rest
    let third = core.on_api(bid(&b, 48.5)).unwrap_err();
    assert!(
        third.starts_with("Tilt Guard: new entries are locked for"),
        "{third}"
    );

    // the control: with two trades a day both entries go out, and an entry beside a position of its own market is no new trade
    let (mut core, mut rx, _ui) = offline_core(4);
    core.on_api(ApiRequest::OneClickArm { on: true }).ok();
    let two = TiltConfig {
        mode: TiltMode::Hard,
        max_trades_day: Some(2),
        ..TiltConfig::default()
    };
    core.on_api(ApiRequest::TiltConfig(two)).unwrap();
    quote(&mut core, &a, 100.0);
    quote(&mut core, &b, 50.0);
    core.on_api(bid(&a, 99.0)).unwrap();
    pump(&mut core, &mut rx);
    core.on_api(bid(&b, 49.5)).unwrap();
    pump(&mut core, &mut rx);
    core.on_api(bid(&a, 98.0))
        .expect("another order of the same trade that waits");
    pump(&mut core, &mut rx);
}

/// A hard guard with `max` trades a day over three quoted markets.
fn desk_of_trades(
    max: u32,
) -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    Vec<String>,
) {
    let (mut core, rx, ui) = offline_core(4);
    core.on_api(ApiRequest::OneClickArm { on: true }).ok();
    let hard = TiltConfig {
        mode: TiltMode::Hard,
        max_trades_day: Some(max),
        ..TiltConfig::default()
    };
    core.on_api(ApiRequest::TiltConfig(hard)).unwrap();
    let coins: Vec<String> = core
        .universe
        .markets
        .iter()
        .take(3)
        .map(|m| m.coin.clone())
        .collect();
    for (coin, px) in coins.iter().zip([100.0, 50.0, 20.0]) {
        quote(&mut core, coin, px);
    }
    (core, rx, ui, coins)
}

fn basket_of(coins: &[&String]) -> ApiRequest {
    let legs: Vec<Value> = coins
        .iter()
        .map(|coin| json!({ "coin": coin, "is_buy": true }))
        .collect();
    ApiRequest::Basket(from(json!({ "legs": legs, "total_usd": 400 })))
}

/// (the audit of 23.12) An order split over several markets was one question to Tilt Guard, asked for its first
/// market: with one trade left today a basket of two markets went out whole and opened two. Each market of the
/// basket where nothing is held is a trade of the day.
#[test]
fn a_basket_is_a_trade_of_the_day_on_each_market_where_it_opens() {
    let (mut core, mut rx, _ui, coins) = desk_of_trades(1);
    let (a, b) = (&coins[0], &coins[1]);
    let answer = core.on_api(basket_of(&[a, b]));
    pump(&mut core, &mut rx);
    let held = [core.paper.position(a), core.paper.position(b)];
    println!("PPV_REACHED a basket of two markets with one trade left: {answer:?}; held {held:?}");
    assert!(
        held[0].is_zero() && held[1].is_zero(),
        "two trades were opened with a limit of one a day: {held:?}"
    );
    let refused = answer.unwrap_err();
    assert!(
        refused.starts_with(
            "Tilt Guard: 1 more trade may be opened today (the limit is 1), and this order opens 2: one on each market where nothing is held."
        ),
        "{refused}"
    );

    // the entry that waits on a third market is counted beside the basket's two
    let (mut core, mut rx, _ui, coins) = desk_of_trades(2);
    let (a, b, c_held) = (&coins[0], &coins[1], &coins[2]);
    core.on_api(ApiRequest::OneClickOrder {
        coin: c_held.clone(),
        is_buy: true,
        px: 19.5,
        usd: 100.0,
        reduce_only: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let refused = core.on_api(basket_of(&[a, b])).unwrap_err();
    assert!(
        refused
            .contains("2 more trades may be opened today (the limit is 2), and this order opens 2")
            && refused.contains("and an order that opens waits on"),
        "{refused}"
    );
    pump(&mut core, &mut rx);
    assert!(core.paper.position(a).is_zero() && core.paper.position(b).is_zero());

    // the controls. Two trades a day: the basket of two goes out and both are held
    let (mut core, mut rx, _ui, coins) = desk_of_trades(2);
    let (a, b) = (&coins[0], &coins[1]);
    core.on_api(basket_of(&[a, b]))
        .expect("two markets, two trades left");
    pump(&mut core, &mut rx);
    assert!(!core.paper.position(a).is_zero() && !core.paper.position(b).is_zero());
    // a leg that adds to what is held is no new trade: one is held, one trade is left, and the basket opens one
    let (mut core, mut rx, _ui, coins) = desk_of_trades(2);
    let (a, b) = (&coins[0], &coins[1]);
    ioc(&mut core, &mut rx, a, true, 1, false);
    assert_eq!(core.paper.position(a), Decimal::ONE);
    core.on_api(basket_of(&[a, b]))
        .expect("one leg adds to the position, the other is the trade that is left");
    pump(&mut core, &mut rx);
    assert!(core.paper.position(a) > Decimal::ONE && !core.paper.position(b).is_zero());
}

/// The same of a pair: both legs are opened by one press, and Tilt Guard was asked for leg A alone. With one trade
/// left the pair started and opened on two markets.
#[test]
fn a_pair_is_a_trade_of_the_day_on_each_leg() {
    let pair = |coins: &[String]| {
        ApiRequest::PairStart(from(json!({
            "leg_a": coins[0], "leg_b": coins[1], "long_spread": true, "usd_per_leg": 200, "beta": 1.0
        })))
    };
    let (mut core, mut rx, _ui, coins) = desk_of_trades(1);
    let answer = core.on_api(pair(&coins));
    pump(&mut core, &mut rx);
    println!(
        "PPV_REACHED a pair with one trade left: {answer:?}; pairs running {}",
        core.pairs.len()
    );
    assert!(
        core.pairs.is_empty(),
        "a pair opens two trades and one is left"
    );
    let refused = answer.unwrap_err();
    assert!(
        refused.starts_with(
            "Tilt Guard: 1 more trade may be opened today (the limit is 1), and this order opens 2"
        ),
        "{refused}"
    );
    // the control: with two trades left it starts
    let (mut core, mut rx, _ui, coins) = desk_of_trades(2);
    core.on_api(pair(&coins))
        .expect("two legs, two trades left");
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs.len(), 1);
}
