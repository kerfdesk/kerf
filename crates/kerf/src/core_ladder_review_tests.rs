// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of a moved ladder on the desk: an entry that filled, with its fill still on the
//! way when the grid is pulled.

use super::*;

/// The top level is off the book and its cancel finds no order, as after a fill that the desk has
/// not been told of. The new grid may not spread the money of that level a second time.
#[test]
#[ignore = "red: 1.5 s after 'no such order' the whole amount goes out again"]
fn a_moved_ladder_does_not_buy_a_filled_level_again() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    let params = LadderParams {
        coin: coin.clone(),
        is_buy: true,
        total_usd: 200.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 60.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let id = core.on_api(ApiRequest::LadderStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let (top, usd) = core
        .paper
        .orders()
        .filter(|o| o.coin == coin)
        .max_by_key(|o| o.px)
        .map(|o| (o.cloid, to_f64(o.px) * to_f64(o.sz)))
        .unwrap();
    let asset = core.universe.markets[0].asset_id;
    let off = ExecCmd::CancelByCloid {
        req_id: 0,
        coin: coin.clone(),
        asset,
        cloid: top,
    };
    let book = synthetic_book(&coin, 10.0, 3);
    let fees = core.paper_fees(&coin);
    core.paper.execute(&off, Some(&book), fees, now_ms());
    assert_eq!(orders_on(&core, &coin), 3);
    core.on_api(ApiRequest::LadderMove(LadderMoveParams {
        id,
        start_px: 9.9,
        end_px: 9.8,
    }))
    .unwrap();
    pump(&mut core, &mut rx);
    core.on_tick();
    pump(&mut core, &mut rx);
    std::thread::sleep(std::time::Duration::from_millis(1_600));
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.on_tick();
    pump(&mut core, &mut rx);
    let again: f64 = core
        .paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| to_f64(o.px) * to_f64(o.sz))
        .sum();
    let said: Vec<&str> = core.exec_log.iter().map(|e| e.detail.as_str()).collect();
    assert!(again > 0.0, "no new grid: {said:#?}");
    assert!(
        again + usd < 205.0,
        "a $200 ladder: ${usd:.0} may have filled and ${again:.0} is sent again"
    );
}

/// A level of a ladder filled and its take-profit rests, the newest order on the market. Cancel
/// Last says "exchange stops and take-profits are never the last order": it takes a level.
#[test]
#[ignore = "red: Cancel Last takes the ladder's take-profit off, the position stays without one"]
fn cancel_last_leaves_the_take_profit_of_a_ladder() {
    let (mut core, mut rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let book = synthetic_book(&coin, 10.0, 3);
    core.on_ws(WsEvent::Book(book.clone()));
    let params = LadderParams {
        tp_bps: Some(50.0),
        ..ladder_params(&coin, true)
    };
    let id = core.on_api(ApiRequest::LadderStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    let cloid = core.ladders[&id].resting_cloids()[0];
    let level = core.paper.orders().find(|o| o.cloid == cloid);
    let (oid, px, sz) = level.map(|o| (o.oid, o.px, o.sz)).unwrap();
    let now = now_ms();
    let fill = Fill {
        coin: coin.clone(),
        oid,
        cloid: Some(cloid),
        tid: 1,
        px,
        sz,
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: now,
    };
    let mut sent = core.ladders.get_mut(&id).unwrap().on_fill(&fill, now);
    let Some(ExecCmd::Place {
        cloid: tp,
        reduce_only,
        ..
    }) = sent.first_mut()
    else {
        panic!("{sent:?}");
    };
    let tp = *tp;
    // the paper exchange knows nothing of the fill, so of no position to reduce
    *reduce_only = false;
    core.run_cmds(Owner::Ladder(id), sent);
    pump(&mut core, &mut rx);
    assert!(core.paper.orders().any(|o| o.cloid == tp), "it rests");

    core.on_api(ApiRequest::CancelLast { coin: Some(coin) })
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(core.paper.orders().any(|o| o.cloid == tp), "taken off");
}
