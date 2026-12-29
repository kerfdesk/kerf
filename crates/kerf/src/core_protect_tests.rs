// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The take-profit ladder and the trailing stop on the desk core, in paper mode: one stop for the
//! position whatever moves it, the rungs fired one by one (two in one move too) with the stop
//! resized after each, the trail kept in the standing store across a restart and put back only
//! onto its own position, and what CANCEL ALL and FLATTEN ALL leave behind.

use super::*;
use crate::standing::{standing_file, StandingStore};
use hl_core::ws::Trade;
use hl_engines::position_protector::{ProtectConfig, ProtectMode};
use std::path::PathBuf;

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-protect-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The book and the exchange's mark at `px`, without the second's housekeeping.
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

/// The book and the mark at `px`, what follows from them, and a second of housekeeping.
fn mark(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str, px: f64) {
    quote(core, coin, px);
    pump(core, rx);
    core.protect_tick(now_ms());
    pump(core, rx);
}

/// Lets a burst of fills settle: a stop is resized after a second of quiet.
fn settle(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(1_050));
    core.on_tick();
    pump(core, rx);
}

/// The trail's cooldown runs out.
fn cooldown() {
    std::thread::sleep(Duration::from_millis(3_100));
}

/// A long of `sz` on the first market, bought from a book around `px`, without a tick of the
/// desk in between (a restored protector looks at the position on the first one).
fn buy(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, px: f64, sz: i64) -> String {
    let coin = core.universe.markets[0].coin.clone();
    quote(core, &coin, px);
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(sz), false)
        .unwrap();
    pump(core, rx);
    assert_eq!(core.paper.position(&coin), Decimal::from(sz));
    coin
}

/// Resting triggers of one kind on the paper exchange: (trigger price, size), lowest first.
fn triggers(core: &Core, coin: &str, tpsl: Tpsl) -> Vec<(Decimal, Decimal)> {
    let mut out: Vec<(Decimal, Decimal)> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == tpsl)
        .map(|t| (t.trigger_px, t.sz))
        .collect();
    out.sort();
    out
}

/// Exactly one stop-loss rests, for at least the whole position, and the take-profits together
/// fit in the position. Returns the stop's price.
fn one_stop(core: &Core, coin: &str) -> Decimal {
    let position = core.paper.position(coin).abs();
    let stops = triggers(core, coin, Tpsl::Sl);
    assert_eq!(stops.len(), 1, "one stop-loss for the position: {stops:?}");
    assert!(stops[0].1 >= position, "{stops:?} for {position}");
    let rungs: Decimal = triggers(core, coin, Tpsl::Tp).iter().map(|t| t.1).sum();
    assert!(rungs <= position, "take-profits {rungs} for {position}");
    stops[0].0
}

/// [`one_stop`] once the stop has been resized: its size is the position's.
fn settled_stop(core: &Core, coin: &str) -> Decimal {
    let px = one_stop(core, coin);
    assert_eq!(
        triggers(core, coin, Tpsl::Sl)[0].1,
        core.paper.position(coin)
    );
    px
}

fn active_stops(core: &Core, coin: &str) -> Vec<u32> {
    core.brackets
        .iter()
        .filter(|(_, b)| b.coin() == coin && b.is_active())
        .map(|(id, _)| *id)
        .collect()
}

/// A 2 % stop with a ladder of 30 / 30 / 40 % at 10.3, 10.6 and 10.9.
fn laddered() -> BracketConfig {
    BracketConfig {
        stop_pct: Some(2.0),
        tp_ladder: vec![
            TpRung::at_px(10.3, 30.0),
            TpRung::at_px(10.6, 30.0),
            TpRung::at_px(10.9, 40.0),
        ],
        ..BracketConfig::default()
    }
}

/// A trail `bps` behind the best mark, from the first fresh mark on.
fn trail(bps: f64) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct: 0.0,
            trail_pct: 0.0,
            min_step_bps: 20.0,
            trail_bps: Some(bps),
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    }
}

fn protect(core: &mut Core, coin: &str, cfg: Option<ProtectConfig>) {
    core.on_api(ApiRequest::Protect {
        coin: coin.to_string(),
        cfg,
    })
    .unwrap();
}

fn position_stop(core: &mut Core, coin: &str, cfg: BracketConfig) -> Result<Value, String> {
    core.on_api(ApiRequest::PositionStop {
        coin: coin.to_string(),
        cfg,
    })
}

fn logged(core: &Core, needle: &str) -> bool {
    core.exec_log.iter().any(|e| e.detail.contains(needle))
}

fn saved(path: &std::path::Path) -> Option<BTreeMap<String, StandingProtect>> {
    StandingStore::open(path.to_path_buf()).get(SECTION)
}

/// Another part of the desk's section of the same file.
fn entries() -> Value {
    json!([{ "coin": "SOAK0", "above": 10.5, "usd": 200 }])
}

fn chase_params(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

/// A seller sweeps `coin` down to `px`: every bid of ours at or above it fills.
fn sell_through(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str, px: f64) {
    let trade = Trade {
        coin: coin.to_string(),
        side: "A".into(),
        px: px::from_f64(px).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid: 1,
        users: None,
    };
    core.on_ws(WsEvent::Trades(vec![trade]));
    pump(core, rx);
}

#[test]
fn ladder_and_trail_share_one_stop() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [
            (d("10.3"), d("6")),
            (d("10.6"), d("6")),
            (d("10.9"), d("8"))
        ]
    );
    let first = settled_stop(&core, &coin);
    protect(&mut core, &coin, Some(trail(100.0)));
    // no activation level: the first fresh mark moves the stop 1 % under it
    mark(&mut core, &mut rx, &coin, 10.1);
    let trailed = settled_stop(&core, &coin);
    assert_eq!((first < trailed, trailed), (true, d("9.999")));
    // through the first rung while the trail waits out its cooldown: the stop shrinks to the 14
    // left, at the trail's level, and the other rungs keep their sizes
    mark(&mut core, &mut rx, &coin, 10.35);
    assert_eq!(core.paper.position(&coin), d("14"));
    assert_eq!(settled_stop(&core, &coin), trailed);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [(d("10.6"), d("6")), (d("10.9"), d("8"))]
    );
    cooldown();
    mark(&mut core, &mut rx, &coin, 10.4);
    let moved = settled_stop(&core, &coin);
    assert_eq!(moved, d("10.296"));
    // A trail move due right when the mark runs through the second rung: the resize after the
    // fill is on its way, so the move waits for its answer (never two placements of one stop)
    // and goes out a second later. One stop throughout.
    cooldown();
    mark(&mut core, &mut rx, &coin, 10.7);
    assert_eq!(core.paper.position(&coin), d("8"));
    assert!([moved, d("10.593")].contains(&one_stop(&core, &coin)));
    settle(&mut core, &mut rx);
    core.protect_tick(now_ms());
    let both = settled_stop(&core, &coin);
    assert_eq!(both, d("10.593"));
    assert_eq!(core.protectors[&coin].snapshot().stop_px, Some(10.593));
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), [(d("10.9"), d("8"))]);
    assert_eq!(active_stops(&core, &coin).len(), 1);
    // the last rung closes the position: every leg goes, the trail ends
    mark(&mut core, &mut rx, &coin, 10.95);
    settle(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert!(core.paper.position(&coin).is_zero());
    assert!(core.paper.triggers().all(|t| t.coin != coin));
    assert!(core.protectors.get(&coin).is_none_or(|p| p.is_finished()));
    assert!(core.standing.get::<Value>(SECTION).is_none());
}

#[test]
fn paper_fires_two_rungs_in_one_move() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    // past 10.3 and 10.6 at once: each rung sells into what the one before it left of the bids
    mark(&mut core, &mut rx, &coin, 10.65);
    assert_eq!(core.paper.position(&coin), d("8"));
    settle(&mut core, &mut rx);
    settled_stop(&core, &coin);
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), [(d("10.9"), d("8"))]);
    let stop = core.brackets.values().find(|b| b.coin() == coin).unwrap();
    let snapshot = stop.snapshot();
    let states: Vec<&str> = snapshot.tp_ladder.iter().map(|r| r.state).collect();
    assert_eq!(states, ["done", "done", "armed"]);
    for rung in [1, 2] {
        let text = format!("take-profit rung {rung} of 3 triggered: closed 6 @ ");
        let event = snapshot.events.iter().find(|e| e.text.starts_with(&text));
        let px: Decimal = event
            .and_then(|e| e.text[text.len()..].parse().ok())
            .unwrap_or_else(|| panic!("{text}: {:?}", snapshot.events));
        assert!(px > d("10.5") && px < d("10.65"), "{px}");
    }
}

/// A breakout entry, a Smart Maker or any task arms a stop through `BracketConfig` after its
/// fill. A trail set on that position moves that stop: one stop-loss rests at every point.
#[test]
fn trail_moves_the_bracket_stop_only() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9);
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), d("5"));
    let task_stop = active_stops(&core, &coin);
    assert_eq!(task_stop.len(), 1);
    let mut last = settled_stop(&core, &coin);
    protect(&mut core, &coin, Some(trail(100.0)));
    for (step, px) in [10.1, 10.25, 10.4, 10.3, 10.55].into_iter().enumerate() {
        if step > 0 {
            cooldown();
        }
        mark(&mut core, &mut rx, &coin, px);
        let now = one_stop(&core, &coin);
        settle(&mut core, &mut rx);
        assert_eq!(settled_stop(&core, &coin), now);
        assert_eq!(active_stops(&core, &coin), task_stop, "no second stop");
        assert!(now >= last, "the trail only tightens: {now} after {last}");
        last = now;
    }
    assert_eq!(last, d("10.444"));
}

/// The trail reaches a task's stop that covers only part of the position (5 of 25): that stop
/// grows to the whole position instead of a second stop being placed next to it.
#[test]
fn partial_stop_grows_instead_of_a_second() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9);
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), d("25"));
    assert_eq!(triggers(&core, &coin, Tpsl::Sl).len(), 1);
    let task_stop = active_stops(&core, &coin);
    protect(&mut core, &coin, Some(trail(100.0)));
    mark(&mut core, &mut rx, &coin, 10.2);
    one_stop(&core, &coin);
    settle(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Sl),
        [(d("10.098"), d("25"))],
        "one stop for all 25"
    );
    assert_eq!(active_stops(&core, &coin), task_stop);
    assert!(logged(&core, "now protects the whole position (25)"));
}

/// A long of 25 whose only stop is a task's, for the 5 that task bought.
fn stop_on_a_part(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> String {
    let coin = buy(core, rx, 10.0, 20);
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(core, rx);
    sell_through(core, rx, &coin, 9.9);
    settle(core, rx);
    assert_eq!(core.paper.position(&coin), d("25"));
    let stops = triggers(core, &coin, Tpsl::Sl);
    assert_eq!(stops.len(), 1);
    assert_eq!(
        stops[0].1,
        d("5"),
        "the task's stop closes what the task bought"
    );
    coin
}

fn cover(core: &mut Core, coin: &str, cfg: Option<BracketConfig>) -> Result<Value, String> {
    core.on_api(ApiRequest::PositionStopCover {
        coin: coin.to_string(),
        cfg,
    })
}

/// Cover all on a position whose stop closes 5 of 25: the same stop, at the same price, closes
/// all 25 and follows the position from then on. A plain move before it kept the 5.
#[test]
fn cover_all_grows_the_stop_where_it_is() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let task_stop = active_stops(&core, &coin);
    let moved = position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(9.6),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    assert_eq!(moved["moved"], json!(true));
    settle(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Sl),
        [(d("9.6"), d("5"))],
        "a plain move keeps the size the stop was placed for"
    );
    let answer = cover(&mut core, &coin, None).unwrap();
    assert_eq!(answer["covered"], json!(true));
    settle(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Sl),
        [(d("9.6"), d("25"))],
        "one stop for all 25, where it was"
    );
    assert_eq!(active_stops(&core, &coin), task_stop);
    assert!(logged(
        &core,
        "now protects the whole position (25), by user"
    ));
    // it follows the position now
    quote(&mut core, &coin, 10.0);
    core.send_ioc(Owner::Manual, &coin, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Sl), [(d("9.6"), d("30"))]);
    // asked again there is nothing to grow
    let again = cover(&mut core, &coin, None).unwrap();
    assert_eq!(again["covered"], json!(false));
}

/// A stop set as a distance stays at its price when it grows: 2 % was counted from the entry
/// of the 5 the task bought, and the whole 25 have another entry.
#[test]
fn cover_all_keeps_the_price_of_a_stop_set_in_percent() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let before = triggers(&core, &coin, Tpsl::Sl)[0].0;
    let answer = cover(&mut core, &coin, None).unwrap();
    assert_eq!(answer["covered"], json!(true));
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Sl), [(before, d("25"))]);
}

/// Two tasks left a stop each (5 and 5 of 30). Cover all alone does nothing and says why: each
/// has a level of its own. Move stop makes it one stop for all 30 at the new level; the other
/// one is taken off, since together they would close more than the position.
#[test]
fn several_stops_become_one_on_a_move() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(3.0),
        ..BracketConfig::default()
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let trade = Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: px::from_f64(9.9).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid: 2,
        users: None,
    };
    core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), d("30"));
    let before = triggers(&core, &coin, Tpsl::Sl);
    assert_eq!(before.len(), 2, "a stop of each task: {before:?}");
    let alone = cover(&mut core, &coin, None);
    assert!(
        alone
            .as_ref()
            .is_err_and(|e| e.contains("each at its own level")),
        "{alone:?}"
    );
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Sl), before);
    let answer = cover(
        &mut core,
        &coin,
        Some(BracketConfig {
            stop_px: Some(9.5),
            ..BracketConfig::default()
        }),
    )
    .unwrap();
    assert_eq!(answer["covered"], json!(true));
    settle(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Sl),
        [(d("9.5"), d("30"))],
        "one stop for all 30"
    );
    assert_eq!(active_stops(&core, &coin).len(), 1);
}

/// Two stops on one position, and the person removes one. Until the exchange confirms the cancel the removed stop
/// still counts as active, and Set stop moved "every stop of the market": moving a stop arms it, so the stop the
/// person had just removed was back, at the new level, beside the one that was meant.
#[test]
fn a_stop_the_person_removed_is_not_armed_again_by_the_next_set_stop() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(BracketConfig {
        stop_pct: Some(3.0),
        ..BracketConfig::default()
    });
    core.on_api(ApiRequest::ChaseStart(params)).unwrap();
    pump(&mut core, &mut rx);
    let trade = Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: px::from_f64(9.9).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid: 2,
        users: None,
    };
    core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    let mut stops = active_stops(&core, &coin);
    stops.sort_unstable();
    assert_eq!(stops.len(), 2, "a stop of each task");
    let (removed, kept) = (stops[0], stops[1]);
    // the person removes the first; its cancel is on its way (the exchange has not answered)
    let _on_its_way = core.brackets.get_mut(&removed).unwrap().disarm(now_ms());
    assert!(core.brackets[&removed].is_active() && core.brackets[&removed].is_removed());
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(9.5),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    settle(&mut core, &mut rx);
    assert!(
        core.brackets[&removed].is_removed(),
        "what the person removed stays removed"
    );
    let at_the_new_level = triggers(&core, &coin, Tpsl::Sl)
        .into_iter()
        .filter(|(px, _)| *px == d("9.5"))
        .count();
    assert_eq!(at_the_new_level, 1, "the stop that stayed is the one moved");
    assert_eq!(core.brackets[&kept].armed_trigger(Tpsl::Sl), Some(d("9.5")));
    // a protector's move leaves it alone as well
    assert_eq!(core.stops_of(&coin, true), [kept]);
}

/// Move stop from the row of the position: the stop goes to the new level and closes all of it.
#[test]
fn cover_with_levels_moves_and_grows() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let answer = cover(
        &mut core,
        &coin,
        Some(BracketConfig {
            stop_px: Some(9.5),
            ..BracketConfig::default()
        }),
    )
    .unwrap();
    assert_eq!(answer["moved"], json!(true));
    assert_eq!(answer["covered"], json!(true));
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Sl), [(d("9.5"), d("25"))]);
}

/// A move the desk refuses (a long's stop above the price) grows nothing either; and a position
/// without a stop has nothing to widen.
#[test]
fn refused_cover_changes_nothing() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let before = triggers(&core, &coin, Tpsl::Sl);
    let refused = cover(
        &mut core,
        &coin,
        Some(BracketConfig {
            stop_px: Some(11.0),
            ..BracketConfig::default()
        }),
    );
    assert!(refused.is_err(), "{refused:?}");
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Sl), before);
    assert!(!logged(&core, "now protects the whole position"));

    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    let none = cover(&mut core, &coin, None);
    assert!(
        none.as_ref()
            .is_err_and(|e| e.contains("no exchange stop to widen")),
        "{none:?}"
    );
    // with levels it is a plain Set stop, for all of the position
    cover(
        &mut core,
        &coin,
        Some(BracketConfig {
            stop_px: Some(9.8),
            ..BracketConfig::default()
        }),
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(settled_stop(&core, &coin), d("9.8"));
}

#[test]
fn refused_trail_move_keeps_stop_and_rungs() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    let first = settled_stop(&core, &coin);
    let rungs = triggers(&core, &coin, Tpsl::Tp);
    protect(&mut core, &coin, Some(trail(100.0)));
    quote(&mut core, &coin, 10.1);
    // the exchange refuses the moved stop: it is taken off the paper book again
    let mut refused = false;
    while let Ok(message) = rx.try_recv() {
        match message {
            CoreMsg::Exec(mut done)
                if !refused
                    && done.kind == "trigger"
                    && matches!(done.result, ExecResult::Resting { .. }) =>
            {
                refused = true;
                let newest = core
                    .paper
                    .triggers()
                    .filter(|t| t.coin == coin && t.tpsl == Tpsl::Sl)
                    .max_by_key(|t| t.oid)
                    .map(|t| t.cloid)
                    .unwrap();
                let cancel = ExecCmd::CancelByCloid {
                    req_id: 0,
                    coin: coin.clone(),
                    asset: core.market_spec(&coin).unwrap().asset_id,
                    cloid: newest,
                };
                let fees = core.paper_fees(&coin);
                core.paper.execute(&cancel, None, fees, now_ms());
                done.result = ExecResult::rejected("Invalid TP/SL price. asset=0");
                core.handle(CoreMsg::Exec(done));
            }
            other => core.handle(other),
        }
    }
    assert!(refused);
    core.protect_tick(now_ms());
    pump(&mut core, &mut rx);
    assert_eq!(settled_stop(&core, &coin), first, "the old stop stays");
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), rungs);
    assert!(logged(&core, "stop not moved to 9.999"));
    assert_eq!(core.protectors[&coin].snapshot().refused, 1);
    // nothing is sent again before the back-off has run out
    let sent = core.paper.triggers().map(|t| t.oid).max();
    mark(&mut core, &mut rx, &coin, 10.12);
    assert_eq!(core.paper.triggers().map(|t| t.oid).max(), sent);
}

#[test]
fn cancel_all_keeps_rungs_and_trail() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    protect(&mut core, &coin, Some(trail(100.0)));
    mark(&mut core, &mut rx, &coin, 10.1);
    let before: Vec<u64> = core.paper.triggers().map(|t| t.oid).collect();
    core.on_api(ApiRequest::CancelAll).unwrap();
    settle(&mut core, &mut rx);
    let after: Vec<u64> = core.paper.triggers().map(|t| t.oid).collect();
    assert_eq!(after, before, "the stop and its three rungs stay");
    assert!(core.protectors[&coin].is_watching());
    assert!(core.standing.get::<Value>(SECTION).is_some());
    cooldown();
    mark(&mut core, &mut rx, &coin, 10.2);
    assert_eq!(
        settled_stop(&core, &coin),
        d("10.098"),
        "and the trail goes on"
    );
}

#[test]
fn flatten_all_ends_ladder_and_trail() {
    let (mut core, mut rx, _ui) = offline_core(4);
    core.standing.set("entries", &entries()).unwrap();
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    protect(&mut core, &coin, Some(trail(100.0)));
    mark(&mut core, &mut rx, &coin, 10.35);
    assert_eq!(core.paper.position(&coin), d("14"), "the first rung fired");
    assert!(core.standing.get::<Value>(SECTION).is_some());
    core.on_api(ApiRequest::FlattenAll {
        sell_spot: Some(true),
    })
    .unwrap();
    settle(&mut core, &mut rx);
    settle(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert!(core.paper.position(&coin).is_zero());
    assert!(
        core.paper.triggers().all(|t| t.coin != coin),
        "all legs gone"
    );
    assert!(core.protectors.is_empty(), "the trail ended");
    assert!(logged(&core, "trailing stop ended by FLATTEN ALL"));
    assert!(core.standing.get::<Value>(SECTION).is_none());
    assert_eq!(core.standing.get::<Value>("entries"), Some(entries()));
}

#[test]
fn restart_restores_the_trail() {
    let dir = temp_dir("restart");
    let path = standing_file(&dir, "mainnet", true, None);
    let (mut first, mut rx, _ui) = offline_core(4);
    first.standing = StandingStore::open(path.clone());
    let coin = buy(&mut first, &mut rx, 10.0, 20);
    position_stop(
        &mut first,
        &coin,
        BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut first, &mut rx);
    protect(&mut first, &coin, Some(trail(100.0)));
    mark(&mut first, &mut rx, &coin, 10.2);
    assert_eq!(settled_stop(&first, &coin), d("10.098"));
    // a best mark alone is written at most every few seconds
    mark(&mut first, &mut rx, &coin, 10.25);
    first.save_protection(now_ms() + PEAK_SAVE_MS);
    let kept = &saved(&path).unwrap()[&coin];
    assert_eq!(
        (kept.is_long, kept.memory),
        (
            true,
            ProtectMemory {
                triggered: true,
                peak_px: Some(10.25),
                stop_px: Some(10.098),
                tp1_filled: false,
            }
        )
    );
    drop(first);

    // The stop rests on (live, it is adopted at start): the trail is put back with its peak
    // and its stop, and the peak it remembered moves the stop on the first fresh mark.
    let (mut core, mut rx, _ui) = offline_core(4);
    core.standing = StandingStore::open(path.clone());
    let coin = buy(&mut core, &mut rx, 10.3, 20);
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(10.098),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    let restored = core.protectors[&coin].snapshot();
    assert_eq!(
        (restored.badge, restored.peak_px, restored.stop_px),
        ("TRAILING", Some(10.25), Some(10.098))
    );
    assert!(logged(
        &core,
        "trailing stop of an earlier session restored"
    ));
    mark(&mut core, &mut rx, &coin, 10.2);
    assert_eq!(settled_stop(&core, &coin), d("10.147"));
    assert_eq!(saved(&path).unwrap()[&coin].memory.stop_px, Some(10.147));
    let _ = std::fs::remove_dir_all(dir);
}

/// A setting the desk refuses does not throw away what an earlier session left for the market.
#[test]
fn refused_setting_keeps_the_earlier_trail() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let item = StandingProtect {
        is_long: true,
        config: trail(100.0),
        memory: ProtectMemory {
            triggered: true,
            peak_px: Some(10.25),
            stop_px: Some(10.098),
            tp1_filled: false,
        },
    };
    core.standing
        .set(SECTION, &BTreeMap::from([(coin.clone(), item)]))
        .unwrap();
    let refused = core
        .on_api(ApiRequest::Protect {
            coin: coin.clone(),
            cfg: Some(trail(1.0)),
        })
        .unwrap_err();
    assert!(refused.contains("bps"), "{refused}");
    assert!(core.standing.get::<Value>(SECTION).is_some());
    buy(&mut core, &mut rx, 10.3, 20);
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(10.098),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert_eq!(
        core.protectors[&coin].snapshot().peak_px,
        Some(10.25),
        "the earlier trail is back"
    );
}

/// Auto-BE as soon as the first take-profit fills, at the fee breakeven plus `offset_bps`.
fn breakeven_after_tp1(offset_bps: Option<f64>) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.0,
            trigger_bps: None,
            offset_bps,
            after_tp1: true,
        },
        cooldown_ms: 3_000,
    }
}

/// Auto-BE after TP1 on the desk: a position far in profit keeps its stop until the first rung
/// fires; then the exchange stop goes to the breakeven of the account's fees at once, sized to
/// what the rung left, and the protector is done.
#[test]
fn the_first_rung_moves_the_stop_to_breakeven() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    let first = settled_stop(&core, &coin);
    protect(&mut core, &coin, Some(breakeven_after_tp1(Some(5.0))));
    let armed = core.protectors[&coin].snapshot();
    assert_eq!((armed.trigger, armed.trigger_px), ("tp1", None));
    let breakeven = armed.breakeven_px.unwrap();
    let entry = core.entry_of(&coin).unwrap();
    assert!(breakeven > entry * 1.0005, "{breakeven} beyond {entry}");
    // in profit, short of the first rung: nothing moves
    for px in [10.1, 10.2, 10.29] {
        mark(&mut core, &mut rx, &coin, px);
        assert_eq!(settled_stop(&core, &coin), first);
    }
    assert_eq!(core.protectors[&coin].snapshot().state, "armed");
    // through the first rung
    mark(&mut core, &mut rx, &coin, 10.35);
    assert_eq!(core.paper.position(&coin), d("14"));
    settle(&mut core, &mut rx);
    core.protect_tick(now_ms());
    let moved = settled_stop(&core, &coin);
    assert_eq!(
        moved,
        px::from_f64(breakeven).normalize(),
        "the stop is at breakeven"
    );
    let snapshot = core.protectors[&coin].snapshot();
    assert_eq!((snapshot.state, snapshot.badge), ("done", "BE DONE"));
    assert!(
        snapshot
            .events
            .iter()
            .any(|e| e.text.contains("the first take-profit filled")),
        "{:?}",
        snapshot.events
    );
    // the other rungs are where they were
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [(d("10.6"), d("6")), (d("10.9"), d("8"))]
    );
}

/// What TP1 did is in the standing store: a desk started after it puts the protector back fired,
/// and the next fresh mark moves the stop to breakeven although no rung fires in this session.
#[test]
fn a_filled_tp1_is_kept_across_a_restart() {
    let dir = temp_dir("be-tp1");
    let path = standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let mut store = StandingStore::open(path.clone());
    let item = StandingProtect {
        is_long: true,
        config: breakeven_after_tp1(None),
        memory: ProtectMemory {
            triggered: true,
            peak_px: None,
            stop_px: None,
            tp1_filled: true,
        },
    };
    store
        .set(SECTION, &BTreeMap::from([(coin.clone(), item.clone())]))
        .unwrap();
    // the file says so in plain words, under its schema version
    let file: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(file["schema_version"], 1);
    assert!(file.to_string().contains("\"tp1_filled\":true"), "{file}");
    assert!(file.to_string().contains("\"after_tp1\":true"), "{file}");
    core.standing = store;
    buy(&mut core, &mut rx, 10.0, 14);
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    let restored = core.protectors[&coin].snapshot();
    assert_eq!(restored.trigger, "tp1");
    let breakeven = restored.breakeven_px.unwrap();
    mark(&mut core, &mut rx, &coin, 10.3);
    assert_eq!(
        settled_stop(&core, &coin),
        px::from_f64(breakeven).normalize()
    );
    assert_eq!(core.protectors[&coin].snapshot().state, "done");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn restored_trail_never_loosens_the_stop_found() {
    let dir = temp_dir("tighter");
    let path = standing_file(&dir, "mainnet", true, None);
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let mut store = StandingStore::open(path.clone());
    let item = StandingProtect {
        is_long: true,
        config: trail(100.0),
        memory: ProtectMemory {
            triggered: true,
            peak_px: Some(10.25),
            stop_px: Some(10.098),
            tp1_filled: false,
        },
    };
    store
        .set(SECTION, &BTreeMap::from([(coin.clone(), item)]))
        .unwrap();
    core.standing = store;
    buy(&mut core, &mut rx, 10.4, 20);
    // the stop that rests now is tighter than anything the trail remembers
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(10.2),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert!(core.protectors.contains_key(&coin));
    for px in [10.3, 10.25, 10.29] {
        mark(&mut core, &mut rx, &coin, px);
        assert_eq!(settled_stop(&core, &coin), d("10.2"));
    }
    cooldown();
    mark(&mut core, &mut rx, &coin, 10.5);
    assert_eq!(settled_stop(&core, &coin), d("10.395"));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn earlier_trail_needs_its_own_position() {
    let dir = temp_dir("dropped");
    let item = |is_long| StandingProtect {
        is_long,
        config: trail(100.0),
        memory: ProtectMemory {
            triggered: true,
            peak_px: Some(10.25),
            stop_px: Some(10.098),
            tp1_filled: false,
        },
    };
    let cases: [(&str, bool, Option<i64>, bool, &str); 3] = [
        (
            "closed",
            true,
            None,
            false,
            "the long it protected is closed",
        ),
        (
            "flipped",
            false,
            Some(20),
            true,
            "the short it protected is now a long",
        ),
        (
            "stopless",
            true,
            Some(20),
            false,
            "has no exchange stop left to move",
        ),
    ];
    for (tag, is_long, bought, with_stop, why) in cases {
        let path = standing_file(&dir, tag, true, None);
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        let mut store = StandingStore::open(path.clone());
        store.set("entries", &entries()).unwrap();
        store
            .set(SECTION, &BTreeMap::from([(coin.clone(), item(is_long))]))
            .unwrap();
        core.standing = store;
        if let Some(sz) = bought {
            buy(&mut core, &mut rx, 10.3, sz);
        }
        if with_stop {
            position_stop(
                &mut core,
                &coin,
                BracketConfig {
                    stop_pct: Some(2.0),
                    ..BracketConfig::default()
                },
            )
            .unwrap();
            pump(&mut core, &mut rx);
        }
        core.protect_tick(now_ms());
        assert!(core.protectors.is_empty(), "{tag}");
        assert!(
            logged(&core, "trailing stop of an earlier session not restored") && logged(&core, why),
            "{tag}: {:?}",
            core.exec_log.iter().map(|e| &e.detail).collect::<Vec<_>>()
        );
        let reopened = StandingStore::open(path);
        assert!(reopened.get::<Value>(SECTION).is_none(), "{tag}");
        assert_eq!(reopened.get::<Value>("entries"), Some(entries()), "{tag}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// Another part of the desk keeps its own section of the same standing file: setting, moving,
/// restoring and removing a trail never touches it.
#[test]
fn foreign_standing_section_untouched() {
    let dir = temp_dir("foreign");
    let path = standing_file(&dir, "mainnet", true, None);
    let mut store = StandingStore::open(path.clone());
    store.set("entries", &entries()).unwrap();
    drop(store);
    let (mut first, mut rx, _ui) = offline_core(4);
    first.standing = StandingStore::open(path.clone());
    let coin = buy(&mut first, &mut rx, 10.0, 20);
    position_stop(&mut first, &coin, laddered()).unwrap();
    pump(&mut first, &mut rx);
    protect(&mut first, &coin, Some(trail(100.0)));
    mark(&mut first, &mut rx, &coin, 10.2);
    assert!(saved(&path).is_some());
    drop(first);
    let reopened = StandingStore::open(path.clone());
    assert_eq!(reopened.get::<Value>("entries"), Some(entries()));

    let (mut core, mut rx, _ui) = offline_core(4);
    core.standing = StandingStore::open(path.clone());
    let coin = buy(&mut core, &mut rx, 10.3, 20);
    position_stop(
        &mut core,
        &coin,
        BracketConfig {
            stop_px: Some(10.098),
            ..BracketConfig::default()
        },
    )
    .unwrap();
    pump(&mut core, &mut rx);
    core.protect_tick(now_ms());
    assert!(core.protectors.contains_key(&coin));
    assert_eq!(
        StandingStore::open(path.clone()).get::<Value>("entries"),
        Some(entries())
    );
    protect(&mut core, &coin, None);
    drop(core);
    let last = StandingStore::open(path);
    assert!(last.get::<Value>(SECTION).is_none());
    assert_eq!(last.get::<Value>("entries"), Some(entries()));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn trail_waits_for_fresh_data() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    let first = settled_stop(&core, &coin);
    protect(&mut core, &coin, Some(trail(100.0)));
    // the book goes stale: a mark that would move the stop moves nothing
    let now = now_ms();
    core.book_rx.insert(coin.clone(), now - 20_000);
    core.ctx_rx.remove(&coin);
    core.refresh_stale(now);
    core.protect_tick(now);
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 10.2,
            oracle_px: 10.2,
            mid_px: Some(10.2),
            ..AssetCtx::default()
        },
    });
    pump(&mut core, &mut rx);
    assert_eq!(settled_stop(&core, &coin), first);
    assert_eq!(core.protectors[&coin].snapshot().state, "paused");
    // fresh again: the trail resumes on the next mark
    mark(&mut core, &mut rx, &coin, 10.2);
    mark(&mut core, &mut rx, &coin, 10.2);
    assert_eq!(settled_stop(&core, &coin), d("10.098"));
}

#[test]
fn dragged_rung_moves_alone() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    let stop = settled_stop(&core, &coin);
    let rung = |core: &Core, index: usize| {
        core.orders_view()
            .into_iter()
            .find(|o| core.rung_of_order(o).is_some_and(|(_, i)| i == index))
            .map(|o| o.oid)
            .unwrap()
    };
    // the chart line of the second rung: that rung only
    let moved = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: MoveKind::Tp,
            px: 10.75,
            oid: Some(rung(&core, 1)),
        })
        .unwrap();
    assert_eq!(moved["px"], "10.75");
    pump(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [
            (d("10.3"), d("6")),
            (d("10.75"), d("6")),
            (d("10.9"), d("8"))
        ]
    );
    assert_eq!(settled_stop(&core, &coin), stop);
    // the order list tells the browser which rung a line is
    let tags: Vec<Value> = core
        .orders_for_ui()
        .into_iter()
        .filter_map(|o| o.get("rung").cloned())
        .collect();
    assert_eq!(tags.len(), 3);
    assert!(tags.contains(&json!({ "index": 1, "of": 3, "share_pct": 30.0 })));
    // without an order id a ladder cannot tell which rung is meant
    let unnamed = core
        .on_api(ApiRequest::MoveOrder {
            coin: coin.clone(),
            kind: MoveKind::Tp,
            px: 10.8,
            oid: None,
        })
        .unwrap_err();
    assert!(unnamed.contains("name the rung"), "{unnamed}");
    // the x on the first rung removes that rung; its 30 % stays under the stop
    core.on_api(ApiRequest::CancelOrder {
        coin: coin.clone(),
        oid: rung(&core, 0),
    })
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        triggers(&core, &coin, Tpsl::Tp),
        [(d("10.75"), d("6")), (d("10.9"), d("8"))]
    );
    assert_eq!(settled_stop(&core, &coin), stop);
}

#[test]
fn ladder_refusals_say_why() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    let with = |rungs: Vec<TpRung>| BracketConfig {
        stop_pct: Some(2.0),
        tp_ladder: rungs,
        ..BracketConfig::default()
    };
    // 3 % of 20 at 10.3 is 0.6, about $5.6 at the limit of its market order
    let small = position_stop(
        &mut core,
        &coin,
        with(vec![TpRung::at_px(10.3, 3.0), TpRung::at_px(10.6, 97.0)]),
    )
    .unwrap_err();
    assert!(
        small.contains("rung 1") && small.contains("under $10"),
        "{small}"
    );
    let five =
        position_stop(&mut core, &coin, with(vec![TpRung::at_pct(1.0, 10.0); 5])).unwrap_err();
    assert!(five.contains("at most 4 rungs"), "{five}");
    let over = position_stop(
        &mut core,
        &coin,
        with(vec![TpRung::at_pct(1.0, 60.0), TpRung::at_pct(2.0, 50.0)]),
    )
    .unwrap_err();
    assert!(over.contains("add up to 110%"), "{over}");
    let both = position_stop(
        &mut core,
        &coin,
        BracketConfig {
            tp_pct: Some(2.0),
            ..with(vec![TpRung::at_pct(1.0, 50.0)])
        },
    )
    .unwrap_err();
    assert!(both.contains("not both"), "{both}");
    let below = position_stop(&mut core, &coin, with(vec![TpRung::at_px(9.9, 50.0)])).unwrap_err();
    assert!(below.contains("above the price"), "{below}");
    // a task's ladder is sized on what the task will build: 1 % of $50 is no order
    let mut params = chase_params(&coin, 50.0);
    params.exchange_stop = Some(with(vec![
        TpRung::at_pct(1.0, 10.0),
        TpRung::at_pct(2.0, 90.0),
    ]));
    let task = core.on_api(ApiRequest::ChaseStart(params)).unwrap_err();
    assert!(task.contains("rung 1") && task.contains("$10"), "{task}");
    assert!(core.paper.triggers().next().is_none(), "nothing was placed");
    pump(&mut core, &mut rx);
}

/// Set SL from the positions table sends the ladder back as it rests, the fired rung marked
/// done: the stop moves, the rungs left stay as they are and the fired one is not sold again.
#[test]
fn stop_moved_with_its_ladder_kept() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 20);
    position_stop(&mut core, &coin, laddered()).unwrap();
    pump(&mut core, &mut rx);
    mark(&mut core, &mut rx, &coin, 10.35);
    settle(&mut core, &mut rx);
    let rungs = triggers(&core, &coin, Tpsl::Tp);
    let oids: Vec<u64> = core
        .paper
        .triggers()
        .filter(|t| t.tpsl == Tpsl::Tp)
        .map(|t| t.oid)
        .collect();
    // the price is past the fired rung: as it was set, without the done mark, it is kept fired
    let mut cfg = laddered();
    cfg.stop_pct = None;
    cfg.stop_px = Some(10.1);
    position_stop(&mut core, &coin, cfg).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(settled_stop(&core, &coin), d("10.1"));
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), rungs);
    let still: Vec<u64> = core
        .paper
        .triggers()
        .filter(|t| t.tpsl == Tpsl::Tp)
        .map(|t| t.oid)
        .collect();
    assert_eq!(still, oids, "the rungs were not placed again");
    assert_eq!(core.paper.position(&coin), d("14"));
}

/// LEDGER 359: a request without a stop's level is refused, on a move and on Cover all, and the stop that stands stays
/// where it is with its size. A target alone is still set where no stop stands.
#[test]
fn a_request_without_a_stop_never_takes_the_standing_one_off() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = stop_on_a_part(&mut core, &mut rx);
    let before = triggers(&core, &coin, Tpsl::Sl);
    assert_eq!(before.len(), 1);
    for sent in [
        json!({}),
        json!({ "stop_px": 0.0 }),
        json!({ "stop_px": -9.5 }),
        json!({ "stop_pct": 0.0 }),
        json!({ "tp_pct": 3.0 }),
        json!({ "tp_px": 11.0 }),
        json!({ "stop_px": 0.0, "tp_px": 11.0 }),
        json!({ "tp_ladder": [{ "share_pct": 100.0, "px": 11.0 }] }),
    ] {
        let cfg: BracketConfig = serde_json::from_value(sent.clone()).unwrap();
        for covers in [false, true] {
            let answer = if covers {
                cover(&mut core, &coin, Some(cfg.clone()))
            } else {
                position_stop(&mut core, &coin, cfg.clone())
            };
            let why = answer.expect_err(&format!("{sent} with cover {covers}"));
            assert!(
                why.contains("stop_px") && why.contains("nothing was changed"),
                "{sent}: {why}"
            );
            settle(&mut core, &mut rx);
            assert_eq!(
                triggers(&core, &coin, Tpsl::Sl),
                before,
                "{sent}, cover {covers}"
            );
            assert!(triggers(&core, &coin, Tpsl::Tp).is_empty(), "{sent}");
        }
    }

    // no stop on this one: nothing to lose, and a target may stand alone; nothing at all is still refused
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = buy(&mut core, &mut rx, 10.0, 5);
    assert!(position_stop(&mut core, &coin, BracketConfig::default()).is_err());
    let target = BracketConfig {
        tp_px: Some(11.0),
        ..BracketConfig::default()
    };
    position_stop(&mut core, &coin, target).unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(triggers(&core, &coin, Tpsl::Tp), [(d("11"), d("5"))]);
}

#[path = "core_protect_review_tests.rs"]
mod review;
