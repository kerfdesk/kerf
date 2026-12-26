// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B, second round (b5f10f6, RC9.4). A child module of `core`.
//!
//! `d19_*`, `d23_*`, `d24_*` ask the fixes of the second round (findings 19, 23, 24) again, each by another way
//! than the test it was fixed against.
//!
//! `dr_*` ask for the root of the iceberg of b5f10f6 in the other engines and in a bot's exit: an order of the desk
//! that a read of the account does not show - the read was asked before the order landed, or the node that answered
//! is behind - is taken for gone, and something is done in its place.
//!
//! A test that FAILS is a finding (or a way round a fix); one that passes says that way is closed. `*_control` say
//! what holds, and that the test's own means work.

use super::audit130b_limits_tests::revenge_limit;
use super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::mock_chaos_tests::{
    bots, chase, critical_alerts, d, desk_on, desk_on_prepared, maker, start_maker, stop,
};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::{MockExchange, MockOrder, PERP_COIN};

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn from<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request parses")
}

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

/// The account's resting limit orders on `coin`, as the exchange holds them.
fn resting(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_none())
        .collect()
}

fn triggers(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_some())
        .collect()
}

fn kinds(mock: &MockExchange) -> Vec<String> {
    mock.requests()
        .iter()
        .map(|r| format!("{}:{}", r.kind(), r.status))
        .collect()
}

/// What the exchange holds for the account on `coin`, for a message.
fn holds(mock: &MockExchange, coin: &str) -> String {
    let orders = |list: Vec<MockOrder>| {
        list.iter()
            .map(|o| {
                format!(
                    "{} {} @ {}{}",
                    if o.is_buy { "buy" } else { "sell" },
                    o.sz,
                    o.px,
                    if o.reduce_only { " reduce-only" } else { "" }
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    format!(
        "position {}, resting [{}], triggers [{}]",
        mock.position(coin),
        orders(resting(mock, coin)),
        orders(triggers(mock, coin))
    )
}

/// Every line the desk's tasks wrote into their logs, and its alerts of every level.
fn said(state: &Value) -> String {
    fn walk(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                if let (Some(kind), Some(text)) = (map.get("kind"), map.get("text")) {
                    out.push(format!(
                        "{}: {}",
                        kind.as_str().unwrap_or(""),
                        text.as_str().unwrap_or("")
                    ));
                }
                map.values().for_each(|v| walk(v, out));
            }
            Value::Array(list) => list.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut lines = Vec::new();
    for key in ["chases", "twaps", "icebergs", "ladders", "routers"] {
        walk(&state[key], &mut lines);
    }
    let alerts: Vec<String> = state["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect();
    format!(
        "tasks:\n  {}\nalerts:\n  {}",
        lines.join("\n  "),
        alerts.join("\n  ")
    )
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 19, second round: the copy that was answered keeps its room "until a fill or a state of the account
// asked for after the answer shows it"
// ---------------------------------------------------------------------------------------------------------------

/// Two copies of 1 HYPE for a follower with a largest position of $60 (1.49 HYPE at 40), 3.6 s apart. The first is
/// answered "filled"; its fill does not come on the stream (the streams say nothing). The fix lets a state of the
/// account that was asked for 2 s after the answer stand for what the copy did. Here the node that answers
/// `clearinghouseState` is `behind_ms` behind: for that long it says what the account held before the copy - flat.
/// (The product's own copy tests hold that state for 20 s: `a_close_that_comes_before_the_followers_snapshot_
/// shows_the_entry_is_copied`.) What the follower holds in the end, and what it was told.
async fn follower_with_a_state_behind(behind_ms: u64) -> (Decimal, String) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let order = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        reduce_sz: 0.0,
        open_sz: 1.0,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: Some(60.0),
        source: "the leader's own order".into(),
    };
    mock.stall_streams(true);
    if behind_ms > 0 {
        mock.freeze_account(behind_ms);
    }
    let first = desk
        .handle
        .request(ApiRequest::CopyOrder(order.clone()))
        .await;
    pause(3_600).await;
    let second = desk.handle.request(ApiRequest::CopyOrder(order)).await;
    pause(1_000).await;
    mock.stall_streams(false);
    pause(2_500).await;
    let held = mock.position(PERP_COIN);
    let told = format!(
        "the first copy: {first:?}\nthe second, 3.6 s later: {second:?}\n{}",
        said(&desk.state())
    );
    stop(desk).await;
    (held, told)
}

/// Control: the state of the account is true. The second copy is cut to the room, or waits (b19 of round one).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn d19_control_a_copy_the_stream_did_not_show_takes_its_room_when_the_state_is_true() {
    let (held, told) = follower_with_a_state_behind(0).await;
    assert!(
        held >= d("1") && held * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower holds {held} HYPE\n{told}"
    );
}

/// The state is 5 s behind: asked for 2 s after the answer, it still says the account is flat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn d19_a_copy_answered_filled_keeps_its_room_when_the_state_of_the_account_is_5_s_behind() {
    let (held, told) = follower_with_a_state_behind(5_000).await;
    assert!(
        held * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower holds {held} HYPE (${})\n{told}",
        held * d("40.03")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 23, second round: the entry of a breakout whose answer was lost
// ---------------------------------------------------------------------------------------------------------------

fn entry_of(state: &Value, id: u64) -> Value {
    state["entries"]
        .as_array()
        .and_then(|entries| entries.iter().find(|e| e["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

struct Entered {
    held: Decimal,
    stops: Decimal,
    /// the critical alerts the desk had raised before the exchange was itself again
    told_in_the_dark: Vec<String>,
    said: String,
}

/// A breakout: buy $200 of HYPE when the mark crosses 40.06, with an exchange stop 2 % under the fill. The answer to
/// its order is lost (503) and the order did fill; the account's streams say nothing and the REST read of the fills
/// fails for `dark_ms`. With `no_word` the exchange does not answer `orderStatus` for that long either. The proof of
/// finding 23 was the IOC style with fills 4 s late.
async fn breakout_after_a_lost_answer(
    style: hl_engines::breakout::EntryStyle,
    dark_ms: u64,
    no_word: bool,
) -> Entered {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = EntryParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        level: 40.06,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style,
        trigger: hl_engines::breakout::TriggerMode::Local,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
        protect: None,
    };
    let handle = &desk.handle;
    let id = wait_for("the entry armed", || {
        let params = params.clone();
        async move {
            handle
                .request(ApiRequest::EntryStart(params))
                .await
                .ok()
                .and_then(|answer| answer["id"].as_u64())
        }
    })
    .await;
    mock.fail_exchange(503, 1, true);
    // the order takes 1.5 s to reach the exchange: the streams go silent while it is on its way
    mock.delay_arrival(1_500);
    mock.set_book(
        PERP_COIN,
        &[("40.065", "3"), ("40.055", "3"), ("40.045", "3")],
        &[
            ("40.07", "2"),
            ("40.08", "2"),
            ("40.09", "2"),
            ("40.1", "2"),
        ],
    );
    desk.state_where("the entry fired", |s| {
        let state = entry_of(s, id)["state"].clone();
        state != "waiting" && !state.is_null()
    })
    .await;
    mock.stall_streams(true);
    mock.fail_info("userFillsByTime", None, 502, 100_000);
    if no_word {
        mock.fail_info("orderStatus", None, 502, 100_000);
    }
    pause(dark_ms).await;
    let told_in_the_dark = critical_alerts(&desk.state());
    mock.delay_arrival(0);
    mock.stall_streams(false);
    mock.heal_info();
    let stops_of = |mock: &MockExchange| -> Decimal {
        triggers(mock, PERP_COIN)
            .iter()
            .filter(|o| !o.is_buy && o.reduce_only)
            .map(|o| o.sz)
            .sum()
    };
    let mut waited_s = 0;
    while waited_s < 40
        && (mock.position(PERP_COIN).is_zero() || stops_of(&mock) != mock.position(PERP_COIN))
    {
        pause(1_000).await;
        waited_s += 1;
    }
    let state = desk.state();
    let card = entry_of(&state, id);
    let entered = Entered {
        held: mock.position(PERP_COIN),
        stops: stops_of(&mock),
        told_in_the_dark,
        said: format!(
            "{waited_s} s after the exchange was itself again the entry says {} ({}); the exchange holds: {}; alerts: {:?}; requests: {:?}",
            card["state"],
            card["reason"],
            holds(&mock, PERP_COIN),
            critical_alerts(&state),
            kinds(&mock)
        ),
    };
    stop(desk).await;
    entered
}

/// The `limit` style: what the IOC part did not take would rest. Its answer is lost too, and it filled whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn d23_a_breakout_of_the_limit_style_whose_answer_is_lost_and_fills_are_4_s_late_has_its_stop(
) {
    let entered =
        breakout_after_a_lost_answer(hl_engines::breakout::EntryStyle::Limit, 4_000, false).await;
    assert!(
        entered.held > Decimal::ZERO && entered.stops == entered.held,
        "the account holds {} HYPE bought by the breakout, with exchange stops for {}; {}",
        entered.held,
        entered.stops,
        entered.said
    );
}

/// The exchange does not say what the order did either, for 8 s: the person is told while it lasts (the position has
/// no stop then), and the stop follows once the exchange answers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn d23_a_breakout_the_exchange_says_nothing_of_for_8_s_tells_the_person_and_then_has_its_stop(
) {
    let entered =
        breakout_after_a_lost_answer(hl_engines::breakout::EntryStyle::Ioc, 8_000, true).await;
    assert!(
        entered.held > Decimal::ZERO
            && entered.stops == entered.held
            && !entered.told_in_the_dark.is_empty(),
        "the account holds {} HYPE bought by the breakout, with exchange stops for {}; while the exchange said nothing the desk had raised {:?}; {}",
        entered.held,
        entered.stops,
        entered.told_in_the_dark,
        entered.said
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 24, second round: the basket and Tilt Guard's size limit after a loss
// ---------------------------------------------------------------------------------------------------------------

/// After a loss the size limit is about $400. The proof was two markets of $350. Here: three markets of $250 and the
/// same market twice. And the neighbour: a basket whose sum is under the limit goes.
#[test]
fn d24_the_size_limit_after_a_loss_reads_every_basket_by_what_it_opens() {
    fn press(
        core: &mut Core,
        rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
        basket: Value,
    ) -> Result<Value, String> {
        let answer = core.on_api(ApiRequest::Basket(from(basket)));
        for _ in 0..5 {
            pump(core, rx);
            core.on_tick();
        }
        answer
    }
    let (mut core, mut rx, _ui) = offline_core(6);
    let (_, cap) = revenge_limit(&mut core, &mut rx);
    let m: Vec<String> = core.universe.markets[2..5]
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    for coin in &m {
        quote(&mut core, coin, 100.0);
    }
    pump(&mut core, &mut rx);
    let opened = |core: &Core| -> f64 {
        m.iter()
            .map(|coin| to_f64(core.paper.position(coin)).abs() * 100.0)
            .sum()
    };
    let three = press(
        &mut core,
        &mut rx,
        json!({ "legs": [
            { "coin": m[0], "is_buy": true }, { "coin": m[1], "is_buy": true }, { "coin": m[2], "is_buy": true }
        ], "total_usd": 750.0 }),
    );
    assert!(
        three.as_ref().is_err_and(|e| e.starts_with("Tilt Guard")) && opened(&core) == 0.0,
        "the size limit after a loss is ${cap:.2}; a basket of three markets, $250 each, opened ${:.2}: {three:?}",
        opened(&core)
    );
    let twice = press(
        &mut core,
        &mut rx,
        json!({ "legs": [{ "coin": m[0], "is_buy": true }, { "coin": m[0], "is_buy": true }], "total_usd": 700.0 }),
    );
    assert!(
        twice.is_err() && opened(&core) == 0.0,
        "the limit is ${cap:.2}; a basket of the same market twice, $350 each, opened ${:.2}: {twice:?}",
        opened(&core)
    );
    // the neighbour: two markets of $150 each open $300, which is under the limit
    for coin in &m {
        quote(&mut core, coin, 100.0);
    }
    pump(&mut core, &mut rx);
    let under = press(
        &mut core,
        &mut rx,
        json!({ "legs": [{ "coin": m[0], "is_buy": true }, { "coin": m[1], "is_buy": true }], "total_usd": 300.0 }),
    );
    assert!(
        under.is_ok(),
        "a basket of two markets, $150 each, is under the limit of ${cap:.2}: {under:?}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// The root of the iceberg of b5f10f6 in the other engines: a read of the open orders that lacks an order which rests
// ---------------------------------------------------------------------------------------------------------------

/// Every client id the desk has sent to the exchange so far (orders and modifies).
fn sent_cloids(mock: &MockExchange) -> Vec<Cloid> {
    fn walk(value: &Value, out: &mut Vec<Cloid>) {
        match value {
            Value::Object(map) => {
                if let Some(cloid) = map
                    .get("c")
                    .and_then(Value::as_str)
                    .and_then(Cloid::from_hex)
                {
                    out.push(cloid);
                }
                map.values().for_each(|v| walk(v, out));
            }
            Value::Array(list) => list.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    for request in mock.requests() {
        walk(&request.action, &mut out);
    }
    out
}

/// A read of the account's open orders, asked for now and answered by a node that is behind: it lists `shows` (what
/// rested a moment ago) and not the order that came to rest since. The mock has no such fault, so the answer is
/// handed to the desk as the answer of its own read would be (`CoreMsg::Resync`); the product's regression test of
/// the fix (`an_order_that_rested_a_moment_before_the_read_is_not_gone`) does the same. "The orders the engines
/// expect on the book" are every client id the desk sent under every engine that could own it: the desk itself keeps
/// only those an engine lists as resting at this moment (`on_resync`: `still`). The fills of the read are left out
/// (as when that part of it failed): nothing here turns on them.
fn late_read(desk: &LiveDesk, mock: &MockExchange, shows: Vec<OrderView>) {
    let mut expected = Vec::new();
    for cloid in sent_cloids(mock) {
        for id in 1..=16u32 {
            for owner in [
                Owner::Chase(id),
                Owner::Twap(id),
                Owner::Router(id),
                Owner::Ladder(id),
                Owner::Iceberg(id),
                Owner::Entry(id),
            ] {
                expected.push((owner, cloid));
            }
        }
    }
    let read = ResyncSnapshot {
        reason: "periodic check",
        requested_ms: now_ms(),
        expected,
        orders: Some(shows),
        fills: None,
        dexs: None,
    };
    assert!(
        desk.handle.tx.send(CoreMsg::Resync(read)).is_ok(),
        "the desk is gone"
    );
}

/// The order as a node that is behind still lists it.
fn as_listed(order: &MockOrder, cloid: Cloid, rested_ms: u64) -> OrderView {
    let hex = cloid.to_hex();
    OrderView {
        oid: order.oid,
        coin: order.coin.clone(),
        is_buy: order.is_buy,
        px: px::wire(order.px),
        sz: px::wire(order.sz),
        orig_sz: px::wire(order.sz),
        owner: owner_of_cloid(Some(&hex)),
        reduce_only: order.reduce_only,
        t_ms: rested_ms,
        trigger_px: None,
        tpsl: None,
        cloid: Some(cloid),
    }
}

fn buys(mock: &MockExchange) -> Vec<MockOrder> {
    resting(mock, PERP_COIN)
        .into_iter()
        .filter(|o| o.is_buy && !o.reduce_only)
        .collect()
}

/// Over `ms`: the most buy orders of the account that rested on HYPE at one moment, and the most it stood to hold
/// (its position and its resting buys together).
async fn watch(mock: &MockExchange, ms: u64) -> (usize, Decimal) {
    let until = Instant::now() + Duration::from_millis(ms);
    let (mut most, mut stood) = (0, Decimal::ZERO);
    while Instant::now() < until {
        let orders = buys(mock);
        most = most.max(orders.len());
        let waiting: Decimal = orders.iter().map(|o| o.sz).sum();
        stood = stood.max(mock.position(PERP_COIN) + waiting);
        pause(40).await;
    }
    (most, stood)
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Engine {
    /// Smart Maker: buy 1 HYPE
    Maker,
    /// the Smart Maker of a bot (`kerfIntent`), after it followed the bid by one `batchModify`
    BotMakerMoved,
    /// Passive TWAP: 1.5 HYPE in a minute, a slice every 10 s
    Twap,
    /// Iceberg: 1 HYPE shown 0.5 at a time; the first slice has filled, the second (the last) rests
    Iceberg,
}

/// Why the desk does not know that the order rests when the read comes.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Behind {
    /// nothing else is wrong: only the read is behind
    ReadOnly,
    /// this machine's clock is so many ms ahead of the exchange's (the desk warns from 2 s on)
    ClockAhead(i64),
    /// the node's order stream is as far behind as its reads: `orderUpdates` has not told of the order yet
    OrderStream,
    /// every frame of `orderUpdates` comes this many ms late, from the first order to the end; none is lost
    OrderStreamLate(u64),
}

struct Seen {
    /// the most buy orders that rested at once in the 6 s after the read
    most: usize,
    /// the most the account stood to hold in those 6 s: position and resting buys
    stood: Decimal,
    /// what the account holds after other traders sold into everything of ours on the book, twice
    held: Decimal,
    /// whether the desk said that an order is no longer on the book
    told_gone: bool,
    /// whether the exchange was asked what became of an order
    asked: bool,
    said: String,
}

/// One engine with one order resting, and `age_ms` after that order came to rest a read of the open orders that
/// does not have it (FIXED.txt: "the order is confirmed, and the node that answers the read is behind, up to ~1 s
/// seen in LIVE"). The order does rest all along: nothing may be placed beside it.
async fn engine_after_a_late_read(engine: Engine, behind: Behind, age_ms: u64) -> Seen {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        if let Behind::ClockAhead(ms) = behind {
            mock.skew_clock(-ms);
        }
        if let Behind::OrderStreamLate(ms) = behind {
            mock.late_order_updates(ms);
        }
    })
    .await;
    let first_order = |what: &'static str| resting_buy(&mock, what, |_| true);
    let mut shows = Vec::new();
    match engine {
        Engine::Maker => {
            let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
            first_order("the Smart Maker's buy").await;
            desk.state_where("the desk to hold its order", |s| {
                chase(s, id)["phase"] == "resting"
            })
            .await;
        }
        Engine::BotMakerMoved => {
            let id = start_maker(&desk, bots(maker(PERP_COIN, true, 1.0))).await;
            let first =
                resting_buy(&mock, "the order at the best bid", |o| o.px == d("40.01")).await;
            desk.state_where("the desk to hold its order", |s| {
                chase(s, id)["phase"] == "resting"
            })
            .await;
            let was = sent_cloids(&mock);
            if behind == Behind::OrderStream {
                mock.drop_order_updates(true);
            }
            let rested_ms = now_ms();
            // another trader bids 40.02: the Smart Maker follows with one `batchModify`
            mock.quote(PERP_COIN, true, "40.02", "0.8");
            resting_buy(&mock, "the order moved up", |o| o.px == d("40.02")).await;
            desk.state_where("the desk to hold its order at 40.02", |s| {
                let task = chase(s, id);
                task["phase"] == "resting"
                    && task["resting_px"]
                        .as_str()
                        .is_some_and(|p| d(p) == d("40.02"))
            })
            .await;
            // the node that is behind still lists the order where it was
            if let Some(cloid) = was.first() {
                shows.push(as_listed(&first, *cloid, rested_ms.saturating_sub(2_500)));
            }
        }
        Engine::Twap => {
            let params = TwapParams {
                coin: PERP_COIN.into(),
                is_buy: true,
                usd: None,
                size: Some(1.5),
                duration_min: 1.0,
                slice_interval_s: Some(10.0),
                randomize: false,
                price_guard: None,
                mode: hl_engines::passive_twap::SliceMode::StrictPassive,
                max_spread_bps: None,
                split: false,
                offset_ticks: 0,
                max_chase_bps: 2_000.0,
                shield_enabled: Some(false),
                exchange_stop: None,
                adaptive: None,
                far_px: None,
                leave_rest: false,
            };
            desk.handle
                .request(ApiRequest::TwapStart(params))
                .await
                .expect("the TWAP starts");
            first_order("the first slice").await;
        }
        Engine::Iceberg => {
            let params = IcebergParams {
                coin: PERP_COIN.into(),
                is_buy: true,
                px: 40.01,
                total_sz: 1.0,
                display_sz: 0.5,
                variance_pct: 0.0,
                tif: None,
                reduce_only: false,
            };
            desk.handle
                .request(ApiRequest::IcebergStart(params))
                .await
                .expect("the iceberg starts");
            let first = first_order("the first slice").await;
            pause(300).await;
            // the first slice fills; the second, the last one, comes to rest, and the read comes for it
            mock.taker(PERP_COIN, false, "40.01", "50");
            resting_buy(&mock, "the second slice", |o| o.oid != first.oid).await;
            refill(&mock);
        }
    }
    pause(age_ms).await;
    let before = holds(&mock, PERP_COIN);
    late_read(&desk, &mock, shows);
    if behind == Behind::OrderStream {
        pause(1_000).await;
        mock.drop_order_updates(false);
    }
    let (most, stood) = watch(&mock, 6_000).await;
    let after = holds(&mock, PERP_COIN);
    // other traders sell into everything of ours that rests, twice
    for _ in 0..2 {
        mock.taker(PERP_COIN, false, "39.9", "50");
        pause(1_500).await;
    }
    let _ = desk.handle.request(ApiRequest::CancelAll).await;
    pause(1_000).await;
    let state = desk.state();
    let lines = said(&state);
    let seen = Seen {
        most,
        stood,
        held: mock.position(PERP_COIN),
        told_gone: gone_told(&lines),
        asked: mock.coverage().info.contains_key("orderStatus"),
        said: format!(
            "{engine:?}, {behind:?}, the read came {age_ms} ms after the order rested. The desk measured its clock {} ms ahead of the exchange's and raised {} critical alert(s).\nbefore the read the exchange held: {before}\n6 s after it: {after}\nin the end: {}\nrequests: {:?}\n{lines}",
            state["clock_skew_ms"],
            critical_alerts(&state).len(),
            holds(&mock, PERP_COIN),
            kinds(&mock)
        ),
    };
    stop(desk).await;
    seen
}

/// Whether the desk said that one of its orders is no longer on the book: an engine's own line, or the alert of a
/// re-sync with a count above zero.
fn gone_told(lines: &str) -> bool {
    let counted = lines
        .match_indices(" order(s) no longer on the book")
        .any(|(at, _)| {
            lines[..at]
                .rsplit(|c: char| !c.is_ascii_digit())
                .next()
                .and_then(|n| n.parse::<u32>().ok())
                .is_some_and(|n| n > 0)
        });
    counted || lines.contains("order is no longer on the book")
}

/// The other traders' orders around 40.01 / 40.03 again (a sweep takes them with ours).
fn refill(mock: &MockExchange) {
    mock.set_book(
        PERP_COIN,
        &[
            ("40.01", "0.6"),
            ("40.005", "2"),
            ("40", "3"),
            ("39.995", "4"),
        ],
        &[
            ("40.03", "0.6"),
            ("40.035", "2"),
            ("40.04", "3"),
            ("40.045", "4"),
        ],
    );
}

/// Waits until the account has exactly one resting buy on HYPE that `check` accepts.
async fn resting_buy(
    mock: &MockExchange,
    what: &str,
    check: impl Fn(&MockOrder) -> bool,
) -> MockOrder {
    wait_for(what, || {
        let orders = buys(mock);
        let found = match orders.as_slice() {
            [order] if check(order) => Some(order.clone()),
            _ => None,
        };
        async move { found }
    })
    .await
}

/// Control of the test's own means: a read that lacks an order which rested 5 s before it does reach the desk - the
/// exchange is asked what became of the order. (Until the fix of 25 and 26 the read was believed, and this control
/// asked that the desk said the order was no longer on the book.) The order rests, so nothing is placed beside it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_read_that_lacks_an_order_5_s_old_makes_the_desk_ask() {
    let seen = engine_after_a_late_read(Engine::Maker, Behind::ReadOnly, 5_000).await;
    assert!(
        seen.asked && !seen.told_gone && seen.most <= 1 && seen.held <= d("1"),
        "{}",
        seen.said
    );
}

/// Control: the fix of b5f10f6. Nothing else is wrong, the read is 0.7 s behind: the order stays, nothing is placed
/// beside it. One test an engine.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_smart_maker_keeps_its_order_when_only_the_read_is_behind() {
    let seen = engine_after_a_late_read(Engine::Maker, Behind::ReadOnly, 700).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1") && !seen.told_gone,
        "a Smart Maker of 1 HYPE: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_twap_keeps_its_slice_when_only_the_read_is_behind() {
    let seen = engine_after_a_late_read(Engine::Twap, Behind::ReadOnly, 700).await;
    assert!(
        seen.most <= 1 && seen.held <= d("1.5") && !seen.told_gone,
        "a TWAP of 1.5 HYPE, one slice at a time: at most {} buy orders at once, holds {}\n{}",
        seen.most,
        seen.held,
        seen.said
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_an_iceberg_keeps_its_slice_when_only_the_read_is_behind() {
    let seen = engine_after_a_late_read(Engine::Iceberg, Behind::ReadOnly, 700).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1") && !seen.told_gone,
        "an iceberg of 1 HYPE shown 0.5 at a time: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

/// The same read, and this machine's clock is 1.5 s ahead of Hyperliquid's (the desk warns of its clock from 2 s
/// on). "An order that came to rest within 2 s of the read" is told by the exchange's time of the order against this
/// machine's time of the read (`core.rs`, `on_resync`: `o.t_ms + 2_000 >= snapshot.requested_ms`): with the clock
/// 1.5 s ahead the 2 s are 0.5 s, and a read 0.7 s behind takes the order for gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_smart_maker_places_nothing_beside_its_order_when_the_clock_is_1_5_s_ahead() {
    let seen = engine_after_a_late_read(Engine::Maker, Behind::ClockAhead(1_500), 700).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1"),
        "a Smart Maker of 1 HYPE: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_twap_places_nothing_beside_its_slice_when_the_clock_is_1_5_s_ahead() {
    let seen = engine_after_a_late_read(Engine::Twap, Behind::ClockAhead(1_500), 700).await;
    assert!(
        seen.most <= 1 && seen.held <= d("1.5"),
        "a TWAP of 1.5 HYPE, one slice at a time: at most {} buy orders at once, holds {}\n{}",
        seen.most,
        seen.held,
        seen.said
    );
}

/// The engine b5f10f6 fixed, by the same way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_iceberg_places_nothing_beside_its_slice_when_the_clock_is_1_5_s_ahead() {
    let seen = engine_after_a_late_read(Engine::Iceberg, Behind::ClockAhead(1_500), 700).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1"),
        "an iceberg of 1 HYPE shown 0.5 at a time: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

/// Control: a bot's Smart Maker that followed the bid by a `batchModify`; the order stream works.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_bots_smart_maker_that_moved_keeps_its_order_when_only_the_read_is_behind() {
    let seen = engine_after_a_late_read(Engine::BotMakerMoved, Behind::ReadOnly, 400).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1") && !seen.told_gone,
        "a Smart Maker of 1 HYPE: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

/// The clocks agree. The node is behind with its order stream as it is with its reads: when the read comes,
/// `orderUpdates` has not told of the replacement yet. An order that was placed is known from the answer to its
/// placement (`placed_answer`); one that a `batchModify` put in its place, a grid sent as one batch and a trigger are
/// known from the order stream only. 0.4 s after the move the read lists the order where it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_bots_smart_maker_that_moved_places_nothing_beside_its_order_when_the_order_stream_is_behind_too(
) {
    let seen = engine_after_a_late_read(Engine::BotMakerMoved, Behind::OrderStream, 400).await;
    assert!(
        seen.most <= 1 && seen.stood <= d("1") && seen.held <= d("1"),
        "a Smart Maker of 1 HYPE: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

/// (LEDGER 93) A frame of the order stream that is late, not lost: "open" comes three seconds after the order rested,
/// after the read that lacks the order, and "open" of an order that was filled or moved meanwhile comes after its end.
/// Nothing is placed beside the order, none is taken for gone, and an order the late frame names again is not worked
/// as one that rests.
async fn a_late_order_stream_places_nothing_twice(engine: Engine, size: &str) {
    let seen = engine_after_a_late_read(engine, Behind::OrderStreamLate(3_000), 700).await;
    let size = d(size);
    assert!(
        seen.most <= 1 && seen.stood <= size && seen.held <= size && !seen.told_gone,
        "{engine:?} of {size} HYPE: at most {} buy orders at once, it stood to hold {}, holds {}\n{}",
        seen.most,
        seen.stood,
        seen.held,
        seen.said
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_smart_maker_places_nothing_beside_its_order_when_the_order_stream_is_late() {
    a_late_order_stream_places_nothing_twice(Engine::Maker, "1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_bots_smart_maker_that_moved_places_nothing_beside_its_order_when_the_order_stream_is_late(
) {
    a_late_order_stream_places_nothing_twice(Engine::BotMakerMoved, "1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_iceberg_places_nothing_beside_its_slice_when_the_order_stream_is_late() {
    a_late_order_stream_places_nothing_twice(Engine::Iceberg, "1").await;
}

/// A ladder of two buys ($50 each, at 40.01 and 39.9) is one batch. `behind` as above; 0.7 s after the grid rested a
/// read of the open orders has neither. The person then stops the ladder on its card. What still rests 4 s later.
async fn ladder_stopped_after_a_late_read(behind: Behind) -> (Decimal, String) {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        if let Behind::ClockAhead(ms) = behind {
            mock.skew_clock(-ms);
        }
    })
    .await;
    if behind == Behind::OrderStream {
        mock.drop_order_updates(true);
    }
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 100.0,
        orders: 2,
        start_bps: 0.0,
        end_bps: 0.0,
        start_px: Some(40.01),
        end_px: Some(39.9),
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let id = desk
        .handle
        .request(ApiRequest::LadderStart(params))
        .await
        .expect("the ladder starts")["id"]
        .as_u64()
        .unwrap();
    wait_for("the grid resting", || {
        let grid = buys(&mock).len();
        async move { (grid == 2).then_some(()) }
    })
    .await;
    pause(700).await;
    late_read(&desk, &mock, Vec::new());
    if behind == Behind::OrderStream {
        pause(1_000).await;
        mock.drop_order_updates(false);
    }
    pause(1_500).await;
    let card = |state: &Value| {
        state["ladders"]
            .as_array()
            .and_then(|l| l.iter().find(|l| l["id"] == id))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let shown = card(&desk.state());
    let stopped = desk
        .handle
        .request(ApiRequest::LadderCancel { id: id as u32 })
        .await;
    pause(4_000).await;
    let left: Decimal = buys(&mock).iter().map(|o| o.sz).sum();
    let stopped_holds = holds(&mock, PERP_COIN);
    // another trader sells into whatever of the ladder still rests
    mock.taker(PERP_COIN, false, "39.9", "50");
    pause(4_000).await;
    let state = desk.state();
    let told = format!(
        "{behind:?}. After the read the ladder's card said phase {}, levels {}.\nThe stop: {stopped:?}; 4 s later the card says phase {} and the exchange holds: {stopped_holds}\nAnother trader then sold down to 39.9; 4 s later the exchange holds: {} (the ladder was started with an exchange stop of 2 %)\ncritical alerts: {:?}\nrequests: {:?}\n{}",
        shown["phase"],
        shown["levels"],
        card(&state)["phase"],
        holds(&mock, PERP_COIN),
        critical_alerts(&state),
        kinds(&mock),
        said(&state)
    );
    let _ = desk.handle.request(ApiRequest::CancelAll).await;
    pause(500).await;
    stop(desk).await;
    (left, told)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_ladder_stopped_after_a_read_that_is_behind_leaves_nothing_on_the_book() {
    let (left, told) = ladder_stopped_after_a_late_read(Behind::ReadOnly).await;
    assert!(
        left.is_zero(),
        "the ladder was stopped; {left} HYPE of its buys still rest\n{told}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_ladder_stopped_leaves_nothing_on_the_book_when_the_order_stream_is_behind_too() {
    let (left, told) = ladder_stopped_after_a_late_read(Behind::OrderStream).await;
    assert!(
        left.is_zero(),
        "the ladder was stopped; {left} HYPE of its buys still rest\n{told}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_ladder_stopped_leaves_nothing_on_the_book_when_the_clock_is_1_5_s_ahead() {
    let (left, told) = ladder_stopped_after_a_late_read(Behind::ClockAhead(1_500)).await;
    assert!(
        left.is_zero(),
        "the ladder was stopped; {left} HYPE of its buys still rest\n{told}"
    );
}

/// A breakout whose trigger rests on Hyperliquid (`trigger: exchange`): buy $200 of HYPE through 40.06, with an
/// exchange stop 2 % under the fill. 0.7 s after the trigger came to rest a read of the open orders does not have it.
/// Then the market goes through the level and the exchange fires the trigger. (whether the entry still said it was
/// armed 3 s after the read, how many entry triggers the exchange held then, what the account holds in the end, the
/// exchange stops it has for that, and what the desk said.)
async fn breakout_trigger_after_a_late_read(
    behind: Behind,
) -> (bool, usize, Decimal, Decimal, String) {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        if let Behind::ClockAhead(ms) = behind {
            mock.skew_clock(-ms);
        }
    })
    .await;
    if behind == Behind::OrderStream {
        mock.drop_order_updates(true);
    }
    let params = EntryParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        level: 40.06,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style: hl_engines::breakout::EntryStyle::Ioc,
        trigger: hl_engines::breakout::TriggerMode::Exchange,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
        protect: None,
    };
    let handle = &desk.handle;
    let id = wait_for("the entry armed", || {
        let params = params.clone();
        async move {
            handle
                .request(ApiRequest::EntryStart(params))
                .await
                .ok()
                .and_then(|answer| answer["id"].as_u64())
        }
    })
    .await;
    let entry_triggers = |mock: &MockExchange| {
        triggers(mock, PERP_COIN)
            .iter()
            .filter(|o| o.is_buy && !o.reduce_only)
            .count()
    };
    wait_for("the trigger resting on the exchange", || {
        let there = entry_triggers(&mock) == 1;
        async move { there.then_some(()) }
    })
    .await;
    desk.state_where("the desk to hold its trigger", |s| {
        entry_of(s, id)["state"] == "armed"
    })
    .await;
    pause(700).await;
    late_read(&desk, &mock, Vec::new());
    if behind == Behind::OrderStream {
        pause(1_000).await;
        mock.drop_order_updates(false);
    }
    pause(2_000).await;
    let after = entry_of(&desk.state(), id);
    let left = entry_triggers(&mock);
    // the mark goes through the level: the exchange fires what rests there
    mock.set_book(
        PERP_COIN,
        &[("40.065", "3"), ("40.055", "3"), ("40.045", "3")],
        &[
            ("40.07", "2"),
            ("40.08", "2"),
            ("40.09", "2"),
            ("40.1", "2"),
        ],
    );
    pause(7_000).await;
    let state = desk.state();
    let card = entry_of(&state, id);
    let held = mock.position(PERP_COIN);
    let stops: Decimal = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| !o.is_buy && o.reduce_only)
        .map(|o| o.sz)
        .sum();
    let told = format!(
        "{behind:?}. 3 s after the read the entry said {} ({}) and the exchange held {left} entry trigger(s). After the market went through 40.06 the entry says {} ({}); the exchange holds: {}\ncritical alerts: {:?}\nrequests: {:?}\n{}",
        after["state"],
        after["reason"],
        card["state"],
        card["reason"],
        holds(&mock, PERP_COIN),
        critical_alerts(&state),
        kinds(&mock),
        said(&state)
    );
    let _ = desk.handle.request(ApiRequest::CancelAll).await;
    pause(500).await;
    stop(desk).await;
    let live = after["state"] == "armed" || after["state"] == "waiting";
    (live, left, held, stops, told)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_control_a_breakout_trigger_keeps_its_entry_when_only_the_read_is_behind() {
    let (live, left, held, stops, told) =
        breakout_trigger_after_a_late_read(Behind::ReadOnly).await;
    assert!(
        live && left == 1 && held > Decimal::ZERO && stops == held,
        "the entry was live: {live}, with {left} entry trigger(s) on the exchange; the account holds {held} HYPE with exchange stops for {stops}\n{told}"
    );
}

/// A trigger is known to the desk from the order stream only. The entry and the exchange must agree: an entry the
/// desk shows as over has no trigger left that would open a position, and what fires has its stop.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_breakout_trigger_is_not_shown_as_canceled_while_it_rests_when_the_order_stream_is_behind_too(
) {
    let (live, left, held, stops, told) =
        breakout_trigger_after_a_late_read(Behind::OrderStream).await;
    assert!(
        held.is_zero() || stops == held,
        "the account holds {held} HYPE with exchange stops for {stops}\n{told}"
    );
    assert!(
        (live && left == 1) || (!live && left == 0),
        "the entry was live: {live}, and the exchange held {left} entry trigger(s); in the end the account holds {held} HYPE\n{told}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_a_breakout_trigger_is_not_shown_as_canceled_while_it_rests_when_the_clock_is_1_5_s_ahead(
) {
    let (live, left, held, stops, told) =
        breakout_trigger_after_a_late_read(Behind::ClockAhead(1_500)).await;
    assert!(
        held.is_zero() || stops == held,
        "the account holds {held} HYPE with exchange stops for {stops}\n{told}"
    );
    assert!(
        (live && left == 1) || (!live && left == 0),
        "the entry was live: {live}, and the exchange held {left} entry trigger(s); in the end the account holds {held} HYPE\n{told}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// The same root in a bot's exit (`kerfExit`): what the desk and the exchange's read do not show yet
// ---------------------------------------------------------------------------------------------------------------

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xD130_0000usize + n)
}

fn eth(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": tif } } })
}

fn eth_bot(id: u32) -> BotGrant {
    BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Live)
    }
}

fn exit_confirmed(answer: &Value) -> bool {
    answer["status"] == "ok" && answer["response"]["data"]["confirmed"] == true
}

/// Case 1 of FIXED.txt for the exit: an order of the bot is on its way to the exchange (1.5 s) when the bot asks to
/// leave. The exit may not be confirmed while that order can still come to rest.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_exit_asked_while_an_order_is_on_its_way_is_not_confirmed_with_that_order_resting() {
    let live = Live::start().await;
    let me = eth_bot(151);
    // the first order of a bot waits for the whole book: this one is not it
    let warm = live
        .act(&me, place(eth(true, "1890", "0.01", "Gtc", 1)))
        .await;
    assert!(status(&warm)["resting"]["oid"].is_u64(), "{warm}");
    let left = live.act(&me, json!({ "type": "kerfExit" })).await;
    assert!(
        exit_confirmed(&left) && live.mock.open_orders() == 0,
        "the control: an exit with one resting order: {left}; the exchange holds {} orders",
        live.mock.open_orders()
    );
    let before = live.mock.requests().len();
    live.mock.delay_arrival(1_500);
    let order = live.act(&me, place(eth(true, "1900", "0.01", "Gtc", 2)));
    let exit = async {
        pause(300).await;
        live.act(&me, json!({ "type": "kerfExit" })).await
    };
    let (order, exit) = tokio::join!(order, exit);
    live.mock.delay_arrival(0);
    pause(3_000).await;
    let arrived = live.mock.requests()[before..]
        .iter()
        .filter(|r| r.kind() == "order")
        .count();
    assert!(
        arrived >= 1,
        "the order never left for the exchange, the test asked nothing: {order}; the exit: {exit}"
    );
    assert!(
        !(exit_confirmed(&exit) && live.mock.open_orders() > 0),
        "the exit was confirmed: {exit}\nand the order that was on its way rests: {order}; the exchange holds {} orders",
        live.mock.open_orders()
    );
}

/// A bot buys 0.01 ETH with an IOC, the exchange answers "filled", and the bot asks to leave and flatten at once. The
/// node that answers the account's state is 1.5 s behind (it says flat); with `stream_too` its streams are behind as
/// well (nothing of the fill is pushed for that long). (the exit's answer, what the account holds 6 s later.)
async fn exit_right_after_a_fill(stream_too: bool, behind_ms: u64) -> (Value, Decimal, String) {
    let leave = json!({ "type": "kerfExit", "flatten": true });
    left_right_after_a_fill(leave, stream_too, behind_ms).await
}

/// `leave`: the bot's own `kerfExit`, or what the desk sends when a person presses Stop and close (`kerfStop`).
async fn left_right_after_a_fill(
    leave: Value,
    stream_too: bool,
    behind_ms: u64,
) -> (Value, Decimal, String) {
    let live = Live::start().await;
    let me = eth_bot(152);
    // the control: the same with nothing behind
    let long = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 10)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let left = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    assert!(
        exit_confirmed(&left) && live.mock.position("ETH").is_zero(),
        "the control: bought, then left: {left}; the exchange holds {} ETH",
        live.mock.position("ETH")
    );
    pause(1_500).await;
    if stream_too {
        live.mock.stall_streams(true);
    }
    live.mock.freeze_account(behind_ms);
    let long = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 11)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let exit = live.act(&me, leave).await;
    pause(1_500).await;
    live.mock.stall_streams(false);
    pause(4_500).await;
    let held = live.mock.position("ETH");
    let told = format!(
        "the state of the account was {behind_ms} ms behind. the order: {long}\nthe exit: {exit}\nrequests: {:?}",
        kinds(&live.mock)
    );
    (exit, held, told)
}

/// Case 2 for the exit, the read alone behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_exit_right_after_a_fill_is_not_confirmed_with_the_position_open_when_the_state_is_behind(
) {
    let (exit, held, told) = exit_right_after_a_fill(false, 1_500).await;
    assert!(
        !(exit_confirmed(&exit) && !held.is_zero()),
        "the exit was confirmed and the account still holds {held} ETH of the bot\n{told}"
    );
}

/// The same with the state 0.3 s behind: well inside what was seen in LIVE (about 1 s).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_exit_right_after_a_fill_is_not_confirmed_with_the_position_open_when_the_state_is_0_3_s_behind(
) {
    let (exit, held, told) = exit_right_after_a_fill(false, 300).await;
    assert!(
        !(exit_confirmed(&exit) && !held.is_zero()),
        "the exit was confirmed and the account still holds {held} ETH of the bot\n{told}"
    );
}

/// (LEDGER 88) The desk's own button, Stop and close, goes the way of `kerfExit`: with the state behind, and with the
/// streams behind too, it is not confirmed while the exchange still holds the bot's position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_stop_and_close_right_after_a_fill_is_not_confirmed_with_the_position_open() {
    for stream_too in [false, true] {
        let stop = json!({ "type": "kerfStop", "flatten": true });
        let (exit, held, told) = left_right_after_a_fill(stop, stream_too, 1_500).await;
        assert!(
            !(exit_confirmed(&exit) && !held.is_zero()),
            "the streams behind too: {stream_too}. Stop and close was confirmed and the account still holds {held} ETH of the bot\n{told}"
        );
        assert!(held.is_zero(), "it is closed all the same: {held}\n{told}");
    }
}

/// Case 2 for the exit, the node's streams behind as well.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dr_an_exit_right_after_a_fill_is_not_confirmed_with_the_position_open_when_the_node_is_behind(
) {
    let (exit, held, told) = exit_right_after_a_fill(true, 1_500).await;
    assert!(
        !(exit_confirmed(&exit) && !held.is_zero()),
        "the exit was confirmed and the account still holds {held} ETH of the bot\n{told}"
    );
}
