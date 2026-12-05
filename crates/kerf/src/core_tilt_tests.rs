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
