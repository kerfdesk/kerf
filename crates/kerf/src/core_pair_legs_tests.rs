// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A pair and the trades that are not its own (`core_pair_legs.rs`): a part of a leg closed by hand, FLATTEN ALL after
//! both legs were, a second pair or a bot on the market, and a pair nobody touched.

use super::core_bot_asks_tests::{grant, place};
use super::regression_tests::critical;
use super::*;
use crate::bots::{BotGrant, BotMode};
use hl_core::ws::{Trade, UserFill};

type Rx = mpsc::UnboundedReceiver<CoreMsg>;

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// Two markets with books, and a pair open on paper: 20 of A long, 8.13 of B short.
fn open_pair(tp: Option<f64>, sl: Option<f64>) -> (Core, Rx, u32, String, String) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let id = start_pair(&mut core, &mut rx, &a, &b, tp, sl);
    assert_eq!(
        (core.paper.position(&a), core.paper.position(&b)),
        (dec("20"), dec("-8.13"))
    );
    (core, rx, id, a, b)
}

fn start_pair(
    core: &mut Core,
    rx: &mut Rx,
    a: &str,
    b: &str,
    tp: Option<f64>,
    sl: Option<f64>,
) -> u32 {
    let id = enter_pair(core, rx, a, b, tp, sl);
    pump(core, rx);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    id
}

/// A pair whose hedge the exchange refuses: it fails with 20 of A. (The refusal stands in for the simulator's answer,
/// whose short of B stays on the account, nobody's.)
fn start_failed_pair(core: &mut Core, rx: &mut Rx, a: &str, b: &str) -> u32 {
    let id = enter_pair(core, rx, a, b, None, None);
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done)
                if done.coin == b && matches!(done.result, ExecResult::Filled { .. }) =>
            {
                done.result = ExecResult::rejected("Insufficient margin to place order.");
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    let pair = core.pairs[&id].snapshot();
    assert_eq!(pair.state, PairState::Failed, "{}", pair.reason);
    assert_eq!(legs(core, id), ("20".into(), "0".into()));
    id
}

/// The pair is started and the whole of leg A bought; what follows that waits in `rx`.
fn enter_pair(
    core: &mut Core,
    rx: &mut Rx,
    a: &str,
    b: &str,
    tp: Option<f64>,
    sl: Option<f64>,
) -> u32 {
    let params = PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: a.to_string(),
        leg_b: b.to_string(),
        long_spread: true,
        usd_per_leg: 200.0,
        beta: 1.0,
        tp_pct: tp,
        sl_pct: sl,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 500.0,
        slice_usd: None,
        close_mode: None,
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Spread,
    };
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(core, rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.to_string(),
        side: "A".into(),
        px: dec("9.9"),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: u64::from(id),
        users: None,
    }]));
    id
}

/// Close in Positions, `fraction` of it.
fn close_by_hand(core: &mut Core, rx: &mut Rx, coin: &str, fraction: f64) {
    core.on_api(ApiRequest::ClosePosition {
        coin: coin.to_string(),
        fraction,
        maker: false,
    })
    .unwrap();
    pump(core, rx);
}

fn buy(core: &mut Core, rx: &mut Rx, coin: &str, sz: &str) {
    core.send_ioc(Owner::Manual, coin, true, dec(sz), false)
        .unwrap();
    pump(core, rx);
}

fn close_pair(core: &mut Core, rx: &mut Rx, id: u32) {
    let _ = core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Taker),
    });
    ticks(core, rx);
}

/// A few turns of the desk, and as many more as a closing pair needs: a close that took a part of the book tries again
/// for the rest 0.3 s later, then 0.6 s.
fn ticks(core: &mut Core, rx: &mut Rx) {
    for turn in 0..60 {
        pump(core, rx);
        core.on_tick();
        let closing = core.pairs.values().any(|p| p.state() == PairState::Closing);
        if turn >= 4 && !closing {
            break;
        }
        if closing {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    pump(core, rx);
}

fn legs(core: &Core, id: u32) -> (String, String) {
    let pair = core.pairs[&id].snapshot();
    (pair.leg_a.position, pair.leg_b.position)
}

/// Half of leg A closed by hand, and then the person buys 5 of their own: the pair closes the 10 it has left.
#[test]
fn a_leg_closed_by_half_is_closed_by_the_pair_to_what_is_left() {
    let (mut core, mut rx, id, a, b) = open_pair(None, None);
    close_by_hand(&mut core, &mut rx, &a, 0.5);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    assert_eq!(legs(&core, id), ("10".into(), "-8.13".into()));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(
        core.paper.position(&b),
        dec("-8.13"),
        "leg B is not touched"
    );
    buy(&mut core, &mut rx, &a, "5");
    close_pair(&mut core, &mut rx, id);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
    assert_eq!(core.paper.position(&b), Decimal::ZERO);
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
}

/// Leg B, the hedge, closed by hand: the pair does not open it again, and closes leg A alone.
#[test]
fn a_hedge_closed_by_hand_is_not_opened_again() {
    let (mut core, mut rx, id, a, b) = open_pair(None, None);
    close_by_hand(&mut core, &mut rx, &b, 1.0);
    for step in 0..4 {
        core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3 + step)));
        core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3 + step)));
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    assert_eq!(core.paper.position(&b), Decimal::ZERO);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    assert_eq!(legs(&core, id), ("20".into(), "0".into()));
    let told = critical(&core, "was closed outside the pair");
    assert_eq!(told.len(), 1, "one leg is left alone: {told:?}");
    close_pair(&mut core, &mut rx, id);
    assert_eq!(core.paper.position(&a), Decimal::ZERO);
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
}

/// Both legs closed by hand: the pair is over, with the result of those trades. FLATTEN ALL finds nothing of it, and
/// nobody is told that a position is still open.
#[test]
fn flatten_all_after_both_legs_were_closed_by_hand_finds_no_pair() {
    let (mut core, mut rx, id, a, b) = open_pair(None, None);
    close_by_hand(&mut core, &mut rx, &a, 1.0);
    close_by_hand(&mut core, &mut rx, &b, 1.0);
    let pair = core.pairs[&id].snapshot();
    assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
    let told = critical(&core, "nothing is left of the pair");
    assert!(
        told.is_empty(),
        "no alarm for a pair that is over: {told:?}"
    );
    assert!(
        pair.pnl_usd
            .is_some_and(|usd| usd.is_finite() && usd.abs() < 5.0),
        "{:?}",
        pair.pnl_usd
    );
    let sent = core.stats.fills;
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(true),
    })
    .unwrap();
    ticks(&mut core, &mut rx);
    assert_eq!(core.stats.fills, sent, "nothing was traded");
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
    let told = core.exec_log_view(200).to_string();
    assert!(!told.contains("STILL OPEN"), "{told}");
}

/// The person closes and buys in one breath: the second order is filled before the desk has read the fill of the
/// first. The simulator's position is the person's own by then, and the pair's leg is gone all the same.
#[test]
fn a_position_opened_before_the_close_was_read_is_the_persons() {
    let (mut core, mut rx, id, a, b) = open_pair(None, None);
    core.on_api(ApiRequest::ClosePosition {
        coin: a.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    core.send_ioc(Owner::Manual, &a, true, dec("5"), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(legs(&core, id).0, "0");
    close_pair(&mut core, &mut rx, id);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
    assert_eq!(core.paper.position(&b), Decimal::ZERO);
}

/// The person's own part beside the pair's: bought on top and sold again, it takes nothing from the pair.
#[test]
fn a_persons_own_part_sold_again_leaves_the_pair_its_leg() {
    let (mut core, mut rx, id, a, _b) = open_pair(None, None);
    buy(&mut core, &mut rx, &a, "10");
    core.send_ioc(Owner::Manual, &a, false, dec("10"), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("20"));
    assert_eq!(legs(&core, id), ("20".into(), "-8.13".into()));
}

/// Two pairs on one market: the account shows one position, and nobody can say whose part a trade took. Together they
/// have no more than is left: the newest pair gives its leg first, and neither sells what the person buys next.
#[test]
fn of_two_pairs_on_a_market_the_newest_gives_its_leg_first() {
    let (mut core, mut rx, first, a, b) = open_pair(None, None);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let second = start_pair(&mut core, &mut rx, &a, &b, None, None);
    let whole = |a: &str| (a.to_string(), "-8.13".to_string());
    // 40 held, 10 closed, then 20 more
    close_by_hand(&mut core, &mut rx, &a, 0.25);
    assert_eq!(
        (legs(&core, first), legs(&core, second)),
        (whole("20"), whole("10"))
    );
    close_by_hand(&mut core, &mut rx, &a, 2.0 / 3.0);
    assert_eq!(core.paper.position(&a), dec("10"));
    assert_eq!(
        (legs(&core, first), legs(&core, second)),
        (whole("10"), whole("0"))
    );
    buy(&mut core, &mut rx, &a, "7");
    for id in [second, first] {
        close_pair(&mut core, &mut rx, id);
        let pair = core.pairs[&id].snapshot();
        assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
    }
    assert_eq!(core.paper.position(&a), dec("7"), "the person's own");
    assert_eq!(core.paper.position(&b), Decimal::ZERO);
}

/// A pair nobody touched: its take-profit and its stop close both legs, as ever.
#[test]
fn a_pair_nobody_touched_keeps_its_take_profit_and_its_stop() {
    for (tp, sl, px, word) in [
        (Some(1.0), None, 10.5, "take profit"),
        (None, Some(1.0), 9.5, "stop loss"),
    ] {
        let (mut core, mut rx, id, a, b) = open_pair(tp, sl);
        core.on_ws(WsEvent::Book(synthetic_book(&a, px, 3)));
        std::thread::sleep(Duration::from_millis(1_600));
        core.on_ws(WsEvent::Book(synthetic_book(&a, px, 4)));
        ticks(&mut core, &mut rx);
        let pair = core.pairs[&id].snapshot();
        assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
        assert!(pair.reason.starts_with(word), "{}", pair.reason);
        assert_eq!(core.paper.position(&a), Decimal::ZERO);
        assert_eq!(core.paper.position(&b), Decimal::ZERO);
    }
}

/// (LEDGER 286) Live, what the bots did before the start is not read yet: a trade by hand beside them could not be judged,
/// and the pair would go on with its whole leg. No pair is started on a market of theirs until it is read.
#[test]
fn live_no_pair_starts_beside_a_bot_whose_past_is_not_read() {
    let (mut core, _rx, _ui) = offline_core(8);
    let of = |core: &Core, n: usize| core.universe.markets[n].coin.clone();
    let (a, b, c) = (of(&core, 0), of(&core, 1), of(&core, 2));
    core.exec_mode = ExecMode::Live;
    core.offline = false;
    core.user = Some(
        hl_core::signing::Address::from_hex("0x00000000000000000000000000000000000000aa").unwrap(),
    );
    let mut who = grant(1, BotMode::Live);
    who.coins = vec![b.clone()];
    core.bots.watch.roster.lock().unwrap().push(who);
    core.startup_orders_ms = 0;
    let refused = core.pair_beside_unread_bot([&a, &b]).unwrap_err();
    assert!(refused.contains(&b), "{refused}");
    assert_eq!(core.pair_beside_unread_bot([&a, &c]), Ok(()), "no bot");
    core.startup_orders_ms = 1;
    assert_eq!(core.pair_beside_unread_bot([&a, &b]), Ok(()), "read");
}

/// Live: the exchange's word on the trade is what counts. A trade from before the pair's own newest fill on that
/// market, read late, knows nothing of the leg.
#[test]
fn live_a_trade_older_than_the_leg_takes_nothing_from_it() {
    let (mut core, _rx, id, a, _b) = open_pair(None, None);
    core.exec_mode = ExecMode::Live;
    let trade = |tid: u64, time: u64| WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![UserFill {
            coin: a.clone(),
            px: dec("10"),
            sz: dec("3"),
            side: "A".into(),
            time,
            oid: 800_000 + tid,
            tid: 800_000 + tid,
            crossed: true,
            fee: Decimal::ZERO,
            fee_token: None,
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: Some(dec("3")),
            dir: None,
            hash: None,
        }],
    };
    core.on_ws(trade(1, now_ms() - 600_000));
    assert_eq!(legs(&core, id).0, "20");
    core.on_ws(trade(2, now_ms() + 1));
    assert_eq!(legs(&core, id).0, "0");
}

/// An IOC of the bot on `market` (its place in the list), filled whole.
fn bot_trades(core: &mut Core, rx: &mut Rx, who: &BotGrant, market: usize, buy: bool, sz: &str) {
    let asset = core.universe.markets[market].asset_id;
    let coin = core.universe.markets[market].coin.clone();
    let before = core.paper.position(&coin);
    let order = json!({ "a": asset, "b": buy, "p": if buy { "20" } else { "5" }, "s": sz, "r": !buy,
        "t": { "limit": { "tif": "Ioc" } } });
    let (reply, mut answer) = oneshot::channel();
    core.bot_action(who.clone(), place(order), 0.0, reply);
    pump(core, rx);
    let went = if buy { dec(sz) } else { -dec(sz) };
    assert_eq!(
        core.paper.position(&coin) - before,
        went,
        "{:?}",
        answer.try_recv()
    );
}

/// A bot that holds 4 on `market`, and beside it the pair of `open_pair`: 20 of A long, 8.13 of B short.
fn pair_beside_a_bot(market: usize, sl: Option<f64>) -> (Core, Rx, u32, String, BotGrant) {
    let (mut core, mut rx, coins, who) = desk_with_a_bot(market);
    let id = start_pair(&mut core, &mut rx, &coins[0], &coins[2], None, sl);
    assert_eq!(legs(&core, id), ("20".into(), "-8.13".into()));
    (core, rx, id, coins[0].clone(), who)
}

/// Three markets with books, and a bot that holds 4 on `market`.
fn desk_with_a_bot(market: usize) -> (Core, Rx, Vec<String>, BotGrant) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let who = grant(1, BotMode::Paper);
    core.bots.watch.roster.lock().unwrap().push(who.clone());
    let coins: Vec<String> = core.universe.markets[..3]
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    let books = |core: &mut Core| {
        for (coin, px) in coins.iter().zip([10.0, 10.0, 24.6]) {
            core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
            let ctx = AssetCtx {
                mark_px: px,
                oracle_px: px,
                mid_px: Some(px),
                ..AssetCtx::default()
            };
            core.on_ws(WsEvent::AssetCtx {
                coin: coin.clone(),
                ctx,
            });
        }
    };
    books(&mut core);
    pump(&mut core, &mut rx);
    bot_trades(&mut core, &mut rx, &who, market, true, "4");
    books(&mut core);
    let row = core.bots.accounts.book.row(who.id, &coins[market]);
    assert_eq!(row.map(|r| r.v), Some(dec("4")), "the bot's own count");
    (core, rx, coins, who)
}

const OUTSIDE: &str = "was closed outside the pair";

fn count_of(core: &Core, bot: u32, coin: &str) -> Decimal {
    let row = core.bots.accounts.book.row(bot, coin);
    row.map(|r| r.v).unwrap_or_default()
}

/// A bot holds 4, the pair's leg is 20, and a hand sells 10 of the 24: 10 are left to the pair. Closed on its card or by
/// its stop, it sells those 10 and leaves the bot its 4; what the person opens next is theirs. (On the desk: 0.15 ETH
/// of a bot, a leg of 0.1938, 0.0646 sold by hand. The pair sold its whole 0.1938, the bot's 0.0646 with it.)
#[test]
fn a_pair_beside_a_bot_closes_what_a_hand_left_of_its_leg() {
    for stop in [false, true] {
        let (mut core, mut rx, id, a, who) = pair_beside_a_bot(0, stop.then_some(1.0));
        core.send_ioc(Owner::Manual, &a, false, dec("10"), true)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(core.paper.position(&a), dec("14"));
        assert_eq!(legs(&core, id), ("10".into(), "-8.13".into()));
        assert_eq!(critical(&core, OUTSIDE).len(), 1);
        if stop {
            core.on_ws(WsEvent::Book(synthetic_book(&a, 9.5, 3)));
            std::thread::sleep(Duration::from_millis(1_600));
            // 10 at the best bid: a rest worth less than $10 beside somebody else's position is no order, and stays
            core.on_ws(WsEvent::Book(synthetic_book(&a, 9.5, 5)));
            ticks(&mut core, &mut rx);
        } else {
            close_pair(&mut core, &mut rx, id);
        }
        let pair = core.pairs[&id].snapshot();
        assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
        assert_eq!(pair.reason.starts_with("stop loss"), stop);
        assert_eq!(core.paper.position(&a), dec("4"), "the bot's");
        assert_eq!(count_of(&core, who.id, &a), dec("4"));
        assert!(!core.bot_kept_off(who.id, &a), "nobody took from the bot");
        assert_eq!(critical(&core, "STILL OPEN"), Vec::<String>::new());
        buy(&mut core, &mut rx, &a, "5");
        close_pair(&mut core, &mut rx, id);
        assert_eq!(core.paper.position(&a), dec("9"), "the bot's and theirs");
    }
}

/// Close in Positions takes the whole market, the bot's part with it: the leg is gone, and the pair sends nothing there.
#[test]
fn the_whole_market_closed_by_hand_beside_a_bot_takes_the_leg() {
    let (mut core, mut rx, id, a, who) = pair_beside_a_bot(0, None);
    close_by_hand(&mut core, &mut rx, &a, 1.0);
    assert_eq!(core.paper.position(&a), Decimal::ZERO);
    assert_eq!(count_of(&core, who.id, &a), Decimal::ZERO);
    assert_eq!(legs(&core, id), ("0".into(), "-8.13".into()));
    buy(&mut core, &mut rx, &a, "5");
    close_pair(&mut core, &mut rx, id);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
}

/// The bot closes a part of its own, against the side of the pair's leg: the leg is whole.
#[test]
fn a_bots_own_trade_beside_a_pair_leaves_the_leg() {
    let (mut core, mut rx, id, a, who) = pair_beside_a_bot(0, None);
    bot_trades(&mut core, &mut rx, &who, 0, false, "2");
    assert_eq!(count_of(&core, who.id, &a), dec("2"));
    assert_eq!(legs(&core, id), ("20".into(), "-8.13".into()));
    assert_eq!(critical(&core, OUTSIDE), Vec::<String>::new());
}

/// The person's own part beside both, bought and sold again, is neither the bot's nor the pair's.
#[test]
fn a_persons_own_part_beside_a_pair_and_a_bot_leaves_the_leg() {
    let (mut core, mut rx, id, a, who) = pair_beside_a_bot(0, None);
    buy(&mut core, &mut rx, &a, "5");
    core.send_ioc(Owner::Manual, &a, false, dec("5"), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("24"));
    assert_eq!(count_of(&core, who.id, &a), dec("4"));
    assert_eq!(legs(&core, id), ("20".into(), "-8.13".into()));
    assert_eq!(critical(&core, OUTSIDE), Vec::<String>::new());
}

/// What a removed bot left is the account's, and its count follows nobody's trades. Taken off what the account holds it
/// could cut the leg by a position that is gone, and leave a real one with no stop: it is not.
#[test]
fn what_a_removed_bot_left_is_not_taken_off_the_leg() {
    let (mut core, mut rx, id, a, who) = pair_beside_a_bot(0, None);
    core.bots.watch.roster.lock().unwrap().clear();
    core.send_ioc(Owner::Manual, &a, false, dec("10"), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("14"));
    assert_eq!(count_of(&core, who.id, &a), dec("4"), "it still says so");
    assert_eq!(legs(&core, id), ("14".into(), "-8.13".into()));
}

/// Live: a leg of 20, bots that hold `held` there, and one order of the person that sells 6 in two trades. What the
/// account held before each is the exchange's word. Returns leg A.
fn live_leg_after_a_hand_sold_six(held: &[&str]) -> String {
    let (mut core, _rx, id, a, _b) = open_pair(None, None);
    core.exec_mode = ExecMode::Live;
    let mut account = dec("20");
    for (n, v) in held.iter().enumerate() {
        let who = grant(n as u32 + 1, BotMode::Live);
        core.bots.watch.roster.lock().unwrap().push(who.clone());
        let book = &mut core.bots.accounts.book;
        book.fill(who.id, &a, now_ms(), dec(v), dec("10"), 0.0);
        book.open(who.id, &a, now_ms() / 86_400_000).outside = account;
        account += dec(v);
    }
    for tid in [900_001, 900_002] {
        core.on_ws(WsEvent::UserFills {
            is_snapshot: false,
            fills: vec![UserFill {
                coin: a.clone(),
                px: dec("10"),
                sz: dec("3"),
                side: "A".into(),
                time: now_ms() + 1,
                oid: 900_000,
                tid,
                crossed: true,
                fee: Decimal::ZERO,
                fee_token: None,
                builder_fee: None,
                cloid: None,
                closed_pnl: None,
                start_position: Some(account),
                dir: None,
                hash: None,
            }],
        });
        account -= dec("3");
    }
    assert_eq!(critical(&core, OUTSIDE).len(), 1, "one order, one alert");
    legs(&core, id).0
}

/// Live, one order in two trades. A bot on the leg's side, or two bots, on one side or on both: 14 of the 20 are left. A bot on the other side is
/// netted by the first trade that is not its own, and the leg is what the account still shows: a close can take no more.
#[test]
fn live_the_leg_is_what_the_account_holds_besides_the_bots() {
    for (held, left) in [
        (&["4"][..], "14"),
        (&["4", "3"][..], "14"),
        (&["4", "-3"][..], "14"),
        (&["-4"][..], "10"),
    ] {
        assert_eq!(live_leg_after_a_hand_sold_six(held), left, "{held:?}");
    }
}

/// The bot is on a market the pair is not on: a close by hand there is no word about the pair, and one on the pair's own
/// market is counted as ever.
#[test]
fn a_bot_on_another_market_leaves_the_pair_to_be_judged() {
    let (mut core, mut rx, id, a, _who) = pair_beside_a_bot(1, None);
    let other = core.universe.markets[1].coin.clone();
    core.send_ioc(Owner::Manual, &other, false, dec("2"), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&other), dec("2"));
    assert_eq!(legs(&core, id).0, "20");
    close_by_hand(&mut core, &mut rx, &a, 0.5);
    assert_eq!(legs(&core, id), ("10".into(), "-8.13".into()));
}

/// Two pairs on one market, most of it closed by hand: each closes what is left of its leg and ends; what the person
/// opens next is theirs.
#[test]
fn two_pairs_with_less_on_the_account_both_end_and_take_nothing_later() {
    let (mut core, mut rx, first, a, b) = open_pair(None, None);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let second = start_pair(&mut core, &mut rx, &a, &b, None, None);
    close_by_hand(&mut core, &mut rx, &a, 0.75);
    assert_eq!(core.paper.position(&a), dec("10"));
    for id in [first, second] {
        close_pair(&mut core, &mut rx, id);
        let pair = core.pairs[&id].snapshot();
        assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
    }
    assert_eq!(core.paper.position(&a), Decimal::ZERO);
    assert_eq!(core.paper.position(&b), Decimal::ZERO);
    assert_eq!(critical(&core, "STILL OPEN"), Vec::<String>::new());
    buy(&mut core, &mut rx, &a, "5");
    for id in [first, second] {
        close_pair(&mut core, &mut rx, id);
    }
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
}

/// Two markets with books, and a pair that failed with 20 of A: its hedge was refused.
fn failed_pair() -> (Core, Rx, u32, String, String) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let id = start_failed_pair(&mut core, &mut rx, &a, &b);
    (core, rx, id, a, b)
}

/// The leg of a failed pair closed by hand, whole or by half, then a position of the person's own: the card of the pair
/// closes what is left of the leg, and never what the person opened. (On the desk: 38.8161 ETH of a pair whose BTC was
/// refused for margin, closed by hand; the card then sold the person's new 0.4852 ETH.)
#[test]
fn a_failed_pairs_leg_closed_by_hand_is_off_its_card() {
    for (part, left) in [(1.0, "0"), (0.5, "10")] {
        let (mut core, mut rx, id, a, _b) = failed_pair();
        close_by_hand(&mut core, &mut rx, &a, part);
        assert_eq!(core.paper.position(&a), dec(left));
        assert_eq!(legs(&core, id).0, left);
        assert_eq!(core.pairs[&id].state(), PairState::Failed);
        buy(&mut core, &mut rx, &a, "5");
        close_pair(&mut core, &mut rx, id);
        assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
        assert_eq!(legs(&core, id).0, "0");
        assert_eq!(critical(&core, "STILL OPEN"), Vec::<String>::new());
    }
}

/// The same beside a bot: the bot keeps its 4.
#[test]
fn a_failed_pairs_leg_reduced_by_hand_beside_a_bot_leaves_the_bot_its_part() {
    let (mut core, mut rx, coins, who) = desk_with_a_bot(0);
    let a = coins[0].clone();
    let id = start_failed_pair(&mut core, &mut rx, &a, &coins[2]);
    core.send_ioc(Owner::Manual, &a, false, dec("10"), true)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(legs(&core, id).0, "10");
    close_pair(&mut core, &mut rx, id);
    assert_eq!(core.paper.position(&a), dec("4"), "the bot's");
    assert_eq!(count_of(&core, who.id, &a), dec("4"));
}

/// Live, the user stream stood still while the person sold the leg of the older pair: its close found nothing there, and it
/// is closed. The trade told of after that is counted to it, and the pair at work on the same market keeps its whole leg.
#[test]
fn live_a_trade_told_after_a_pair_closed_is_not_taken_from_the_pair_at_work() {
    let (mut core, mut rx, old, a, b) = open_pair(None, None);
    let new = start_pair(&mut core, &mut rx, &a, &b, None, None);
    core.exec_mode = ExecMode::Live;
    let pair = core.pairs.get_mut(&old).unwrap();
    let mut now = now_ms();
    let mut cmds = pair.close("the person", Some(CloseMode::Taker), now);
    for _ in 0..50 {
        for cmd in std::mem::take(&mut cmds) {
            let ExecCmd::Place {
                req_id, coin, sz, ..
            } = cmd
            else {
                continue;
            };
            let answer = if coin == a {
                ExecResult::rejected("Reduce only order would increase position. asset=1")
            } else {
                ExecResult::Filled {
                    oid: 1,
                    total_sz: sz,
                    avg_px: dec("24.6"),
                }
            };
            cmds.extend(pair.on_exec_result(req_id, answer, Timing::default(), now));
        }
        now += 100;
        cmds.extend(pair.on_tick(now));
    }
    assert_eq!(pair.state(), PairState::Closed);
    assert!(pair.awaits_word(&a));
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![UserFill {
            coin: a.clone(),
            px: dec("10"),
            sz: dec("20"),
            side: "A".into(),
            time: now_ms() + 1,
            oid: 900_000,
            tid: 900_001,
            crossed: true,
            fee: Decimal::ZERO,
            fee_token: None,
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: Some(dec("40")),
            dir: None,
            hash: None,
        }],
    });
    assert!(
        !core.pairs[&old].awaits_word(&a),
        "the closed one has its word"
    );
    assert_eq!(legs(&core, new), ("20".into(), "-8.13".into()));
    assert_eq!(critical(&core, OUTSIDE), Vec::<String>::new());
}

/// A failed pair and a pair at work on one market: a close by hand takes what the failed one left first, and then the
/// leg of the pair at work. A failed pair with nothing left stands in nobody's way.
#[test]
fn a_hand_closes_what_a_failed_pair_left_before_the_leg_of_a_pair_at_work() {
    let (mut core, mut rx, failed, a, b) = failed_pair();
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let open = start_pair(&mut core, &mut rx, &a, &b, None, None);
    assert_eq!(core.paper.position(&a), dec("40"));
    for (left_failed, left_open) in [("5", "20"), ("0", "10")] {
        core.send_ioc(Owner::Manual, &a, false, dec("15"), true)
            .unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(
            (legs(&core, failed).0, legs(&core, open).0),
            (left_failed.into(), left_open.into())
        );
    }
    assert_eq!(core.pairs[&open].state(), PairState::Open);
    close_by_hand(&mut core, &mut rx, &a, 0.5);
    assert_eq!(legs(&core, open).0, "5");
}

/// The leg a pair is closing passively is closed by hand: the resting order goes, and what the person opens there next
/// is theirs.
#[test]
fn a_leg_closed_by_hand_under_a_passive_close_leaves_what_the_person_buys_next() {
    let (mut core, mut rx, id, a, _b) = open_pair(None, None);
    core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Maker),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs[&id].state(), PairState::Closing);
    close_by_hand(&mut core, &mut rx, &a, 1.0);
    assert_eq!(legs(&core, id).0, "0");
    buy(&mut core, &mut rx, &a, "5");
    ticks(&mut core, &mut rx);
    let pair = core.pairs[&id].snapshot();
    assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
}
