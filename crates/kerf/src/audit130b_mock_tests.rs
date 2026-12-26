// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part 2 (ff6826d), sections A.3 (kerf-script strategies), A.4 (copy trading's own caps) and
//! A.5 (a fill between the start of the core and the fills snapshot), on the mock exchange: LIVE desks, real HTTP
//! and WebSocket. A child module of `core`.
//!
//! `ca3_*` / `ca4_*` are controls (they pass and say what holds); `fNN_*` are the proofs of finding NN:
//! they FAILED on ff6826d, before it was fixed.

use super::mock_chaos_tests::{d, desk_on, ready, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::bots::{BotGrant, BotMode};
use crate::desks::{CopyConfig, CopyRunner, Follower, GroupLimits, Sizing};
use crate::mock_exchange::{MockExchange, PERP_COIN};
use crate::script_runner::{self, Clock, EntryMode, ExitMode, Limits, StartBody, Strategies};
use std::sync::atomic::{AtomicU64, Ordering};

const MINUTE: u64 = 60_000;
const ETH: &str = "ETH";
const ETH_ASSET: u32 = 1;

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn sell_triggers(mock: &MockExchange, coin: &str) -> Decimal {
    mock.orders()
        .iter()
        .filter(|o| o.coin == coin && !o.is_buy && o.trigger_px.is_some())
        .map(|o| o.sz)
        .sum()
}

// ---------------------------------------------------------------------------------------------------------------
// A.4: copy trading - the follower's `Largest position`
// ---------------------------------------------------------------------------------------------------------------

async fn account_of(desk: &LiveDesk) -> String {
    desk.handle.request(ApiRequest::DeskSummary).await.unwrap()["account"]
        .as_str()
        .unwrap()
        .to_ascii_lowercase()
}

/// The leader buys 1 HYPE twice, 450 ms apart; the follower copies 1:1 with a largest position of $60 (1.49 HYPE
/// at 40). Its orders take `arrival_ms` to reach its exchange. What the follower holds in the end, and the orders
/// its exchange was sent.
async fn follower_after_two_buys(arrival_ms: u64) -> (Decimal, Vec<String>) {
    let (leader_mock, leader) = desk_on(&[PERP_COIN]).await;
    let (follower_mock, follower) = desk_on(&[PERP_COIN]).await;
    let (leader_address, follower_address) =
        (account_of(&leader).await, account_of(&follower).await);
    let copier = Follower {
        address: follower_address.clone(),
        sizing: Sizing::Fixed(1.0),
        max_order_usd: None,
        max_position_usd: Some(60.0),
        kill_loss_usd: None,
        enabled: true,
    };
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader_address.clone(),
        followers: vec![copier.clone()],
        slippage_bps: 100.0,
        group: GroupLimits::default(),
    };
    let names = HashMap::from([
        (leader_address.clone(), "Leader".to_string()),
        (follower_address.clone(), "Follower".to_string()),
    ]);
    let runner = CopyRunner::start(
        config,
        leader.handle.link(&leader_address),
        vec![(copier, follower.handle.link(&follower_address))],
        Arc::default(),
        names,
    )
    .await
    .unwrap();
    follower_mock.delay_arrival(arrival_ms);
    for bought in 1..=2 {
        let order = CopyOrderParams {
            coin: PERP_COIN.into(),
            is_buy: true,
            reduce_sz: 0.0,
            open_sz: 1.0,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "the leader's own order".into(),
        };
        leader
            .handle
            .request(ApiRequest::CopyOrder(order))
            .await
            .unwrap();
        wait_for("the leader's fill", || {
            let held = leader_mock.position(PERP_COIN);
            async move { (held == Decimal::from(bought)).then_some(()) }
        })
        .await;
        pause(450).await;
    }
    pause(arrival_ms + 3_000).await;
    follower_mock.delay_arrival(0);
    let held = follower_mock.position(PERP_COIN);
    let orders = follower_mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .map(|r| {
            format!(
                "{} {}",
                if r.action["orders"][0]["b"] == true {
                    "buy"
                } else {
                    "sell"
                },
                r.action["orders"][0]["s"]
            )
        })
        .collect();
    drop(runner);
    stop(leader).await;
    stop(follower).await;
    (held, orders)
}

/// Control. With the follower's own fill seen before the next copy is planned, the second copy is cut to the room
/// left under the largest position: 1 + 0.49.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca4_a_followers_second_copy_is_cut_to_the_room_under_its_largest_position() {
    let (held, orders) = follower_after_two_buys(0).await;
    assert!(
        held * d("40.03") <= d("60.5") && held > d("1"),
        "largest position $60; the follower holds {held} HYPE; orders {orders:?}"
    );
}

/// F-19. The same two buys, and the follower's orders take 0.9 s to reach its exchange (a slow link, a busy
/// exchange). The second copy is planned while the first is still on its way: the room under the largest position
/// is counted from the position the desk has seen (0), the order on its way is not in it, and both go out whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f19_a_copy_planned_while_another_is_on_its_way_goes_past_the_largest_position() {
    let (held, orders) = follower_after_two_buys(900).await;
    assert!(
        held * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower holds {held} HYPE (${}); orders its exchange was sent: {orders:?}",
        held * d("40.03")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// A.5: a bot's fill between the start of the core and the account's fills snapshot
// ---------------------------------------------------------------------------------------------------------------

const MINE: &str = "0x000000000000000000000000000000b1";

fn bot(id: u32) -> BotGrant {
    BotGrant {
        id,
        name: format!("bot{id}"),
        mode: BotMode::Live,
        coins: vec![ETH.into()],
        max_order_usd: 1_000.0,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd: 1e9,
            max_day_loss_usd: 1e9,
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Default::default()
        },
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

async fn act(desk: &LiveDesk, action: Value) -> Value {
    let request = ApiRequest::BotAction {
        grant: bot(1),
        action,
        cap_usd: 1_000.0,
        request: None,
    };
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| json!({ "core_error": e }))
}

async fn ask(desk: &LiveDesk, body: Value) -> Value {
    desk.handle
        .request(ApiRequest::BotInfo {
            grant: bot(1),
            body,
        })
        .await
        .expect("an answer")
}

#[derive(Clone, Copy, PartialEq)]
enum Filled {
    /// while KERF was closed
    WhileClosed,
    /// with the new core built (its start time taken) and not running yet
    AsTheSessionBegins,
    /// while KERF was closed, two seconds before its start, on a machine whose clock is 3 s behind the exchange's:
    /// the fill's time (the exchange's) is later than the start time (this machine's)
    WhileClosedClockBehind,
}

/// A bot's buy of 0.05 ETH at 1900 rests; KERF is closed and started again on the same folder. `fill` is called
/// with the new core built (its start time is taken) and not running yet: nothing of the account has been read or
/// subscribed to. What the bot is told it holds afterwards, what its exit (with flatten) reports, and what the
/// exchange holds after that exit.
async fn bot_after_a_restart(filled: Filled) -> (Value, Value, Decimal) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut first = LiveDesk::start(&mock, user, agent);
    ready(&mock, &first, &[ETH]).await;
    let order = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": ETH_ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": MINE, "t": { "limit": { "tif": "Alo" } } }
    ] });
    let placed = act(&first, order).await;
    assert_eq!(mock.open_orders(), 1, "{placed}");
    let dir = first.dir.clone();
    first.handle.shutdown().await;
    mock.set_book(ETH, &[("1890", "5")], &[("1910", "5")]);
    let sell_into_it = || mock.taker(ETH, false, "1900", "0.05");
    match filled {
        Filled::WhileClosed => sell_into_it(),
        Filled::WhileClosedClockBehind => {
            mock.skew_clock(3_000);
            sell_into_it();
            mock.skew_clock(0);
        }
        Filled::AsTheSessionBegins => {}
    }
    pause(50).await;
    let desk =
        LiveDesk::start_tweaked(&mock, user, Wallet::from_hex(&key).unwrap(), dir, |_core| {
            if filled == Filled::AsTheSessionBegins {
                // the core exists (its start time is taken) and has not run: the fill is of this session, and the
                // account's fills are not subscribed to yet
                std::thread::sleep(Duration::from_millis(20));
                sell_into_it();
            }
        });
    assert_eq!(mock.position(ETH), d("0.05"), "the bot's order filled");
    mock.set_book(ETH, &[("1999", "50")], &[("2001", "50")]);
    ready(&mock, &desk, &[ETH]).await;
    pause(4_000).await;
    let told = ask(&desk, json!({ "type": "kerfLimits" })).await;
    let report = act(&desk, json!({ "type": "kerfExit", "flatten": true })).await;
    pause(2_000).await;
    let left = mock.position(ETH);
    stop(desk).await;
    (told, report, left)
}

/// Control. Filled while KERF was closed: at the next start the fill is the bot's, its position is counted and its
/// exit closes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca5_a_bots_fill_while_kerf_was_closed_is_counted_and_closed_by_its_exit() {
    let (told, report, left) = bot_after_a_restart(Filled::WhileClosed).await;
    assert!(
        told["markets"][0]["position"] == "0.05" && left.is_zero(),
        "the bot is told {}; its exit reported {report}; the exchange still holds {left} ETH",
        told["markets"]
    );
}

/// F-20. The same order fills in the first moments of the new session: after the core's start time and before the
/// socket's `userFills` snapshot. The read of what happened while KERF was closed keeps only fills before the start
/// time; the first snapshot of the session is taken as history whatever its fills' times are; the re-sync skips what
/// the snapshot marked as seen. The fill is nobody's: the bot is told it holds nothing, its limits count nothing, and
/// its exit with flatten reports done while the position stays on the account.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f20_a_bots_fill_between_the_start_and_the_fills_snapshot_is_nobodys() {
    let (told, report, left) = bot_after_a_restart(Filled::AsTheSessionBegins).await;
    assert!(
        told["markets"][0]["position"] == "0.05" && left.is_zero(),
        "the bot's buy of 0.05 ETH filled as the session began. The bot is told {}; its exit with flatten reported {report}; the exchange still holds {left} ETH",
        told["markets"]
    );
}

/// F-20, the same hole made wider by the clock. The split between "before this session" and "this session" is
/// this machine's clock against the exchange's time of the fill. On a machine 3 s behind, a fill made 2 s BEFORE
/// KERF started carries a time after the start: the read of the past drops it, the first snapshot takes it for
/// history. The window is the clock's error plus the time to connect.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f20_a_bots_fill_just_before_the_start_is_nobodys_when_this_machines_clock_is_behind() {
    let (told, report, left) = bot_after_a_restart(Filled::WhileClosedClockBehind).await;
    assert!(
        told["markets"][0]["position"] == "0.05" && left.is_zero(),
        "the bot's buy of 0.05 ETH filled while KERF was closed, stamped 3 s ahead of this machine's clock. The bot is told {}; its exit with flatten reported {report}; the exchange still holds {left} ETH",
        told["markets"]
    );
}

// ---------------------------------------------------------------------------------------------------------------
// A.3: strategies run from a script
// ---------------------------------------------------------------------------------------------------------------

type Bar = (u64, f64, f64, f64, f64, f64);

fn flat(t: u64) -> Bar {
    (t, 40.0, 40.05, 39.95, 40.0, 10.0)
}

fn strategy(source: &str) -> StartBody {
    StartBody {
        name: "audit".into(),
        source: source.into(),
        coin: PERP_COIN.into(),
        interval: Interval::M1,
        inputs: Default::default(),
        limits: Some(Limits {
            max_notional_usd: 30.0,
            max_trades_per_hour: 4,
            kill_on_drawdown_usd: 50.0,
        }),
        entry: EntryMode::Ioc,
        exit: ExitMode::Flatten,
        order_usd: Some(20.0),
        urgency: None,
    }
}

struct Run {
    mock: MockExchange,
    desk: LiveDesk,
    strategies: Strategies,
    id: u32,
    /// the open of the bar that is forming when the strategy starts
    open: u64,
    first: u64,
    time: Arc<AtomicU64>,
}

impl Run {
    /// A strategy on HYPE 1m started in the middle of a minute, on forty flat bars.
    async fn start(source: &str) -> Run {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let strategies: Strategies = Arc::default();
        let open = now_ms() / MINUTE * MINUTE;
        let time = Arc::new(AtomicU64::new(open + 30_000));
        let clock: Clock = {
            let time = time.clone();
            Arc::new(move || time.load(Ordering::SeqCst))
        };
        let first = open - 40 * MINUTE;
        let bars: Vec<Bar> = (first..=open).step_by(MINUTE as usize).map(flat).collect();
        mock.set_candles(PERP_COIN, &bars);
        let started = script_runner::start_with_clock(
            &strategies,
            desk.handle.link(""),
            strategy(source),
            clock,
        )
        .await
        .unwrap();
        let id = started["id"].as_u64().unwrap() as u32;
        // the history read at the start is answered again as it is for 5 s: let it age
        pause(5_500).await;
        Run {
            mock,
            desk,
            strategies,
            id,
            open,
            first,
            time,
        }
    }

    /// Flat bars up to and including the one that opens at `until` (the forming one).
    fn flat_until(&self, until: u64) -> Vec<Bar> {
        (self.first..=until)
            .step_by(MINUTE as usize)
            .map(flat)
            .collect()
    }

    async fn view(&self) -> script_runner::StrategyView {
        script_runner::views(&self.strategies)
            .await
            .into_iter()
            .find(|v| v.id == self.id)
            .unwrap()
    }

    async fn evaluated(&self, times: u64) {
        let (strategies, id) = (&self.strategies, self.id);
        wait_for("the evaluation of the bar", || async move {
            script_runner::views(strategies)
                .await
                .into_iter()
                .find(|v| v.id == id && v.evaluations >= times)
        })
        .await;
    }

    async fn end(self) {
        let _ = script_runner::stop(&self.strategies, self.id, true).await;
        pause(500).await;
        stop(self.desk).await;
    }
}

/// F-21. A strategy is evaluated "on the closed bars only". The read it makes two seconds after a close also brings
/// the bar that has just opened, as it stands after its first seconds. When the next read fails (HTTP 502 here; the
/// desk's own download budget does the same), the desk answers with what it kept - and the bar that was two seconds
/// old is now "closed" by the clock, so the script is run on it. Here that bar opened with a spike to 41 and closed
/// at 40: the script (`enter_long(close > 40.5)`) has no signal on the closed bar and buys on the spike.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f21_a_strategy_takes_the_first_seconds_of_a_bar_for_its_close_when_a_candle_read_fails() {
    let run = Run::start("enter_long(close > 40.5)").await;
    // the bar closes flat; the next one opens with a spike: two seconds in, it stands at 41
    let mut bars = run.flat_until(run.open);
    bars.push((run.open + MINUTE, 40.0, 41.0, 40.0, 41.0, 1.0));
    run.mock.set_candles(PERP_COIN, &bars);
    run.time.store(run.open + MINUTE + 3_000, Ordering::SeqCst);
    run.evaluated(1).await;
    pause(1_000).await;
    assert_eq!(
        run.mock.position(PERP_COIN),
        Decimal::ZERO,
        "the closed bar was flat: no signal"
    );
    // the spike is gone within the minute: that bar closes at 40.0. The read of it fails.
    let mut bars = run.flat_until(run.open);
    bars.push((run.open + MINUTE, 40.0, 41.0, 39.95, 40.0, 10.0));
    bars.push(flat(run.open + 2 * MINUTE));
    run.mock.set_candles(PERP_COIN, &bars);
    run.mock.fail_info("candleSnapshot", None, 502, 100_000);
    pause(5_500).await;
    run.time
        .store(run.open + 2 * MINUTE + 3_000, Ordering::SeqCst);
    pause(9_000).await;
    let view = run.view().await;
    let held = run.mock.position(PERP_COIN);
    run.mock.heal_info();
    assert!(
        held.is_zero(),
        "the bar closed at 40.0 (no signal) and its read failed; the strategy bought {held} HYPE on the bar as it stood two seconds after its open (41.0); evaluations {}, status {}, actions: {:?}",
        view.evaluations,
        view.status,
        view.actions
    );
    // and once the bar can be read again it is evaluated, on its close
    run.evaluated(2).await;
    assert!(
        run.mock.position(PERP_COIN).is_zero(),
        "the bar closed flat"
    );
    run.end().await;
}

/// F-21 by another reader (LEDGER 80). The desk answers a history read less than five seconds ago as it is, whoever
/// asked for it: the page of KERF Script, a second strategy. Here somebody else reads the candles just before a bar
/// closes, with the bar at 41; it closes at 40, and the strategy looks two seconds after the close. The copy it is
/// given was read before the close, so the bar in it is not closed: no signal is taken from it, and the bar is
/// evaluated on its close once the candles are read again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f21_a_history_somebody_else_read_before_the_close_is_not_the_close() {
    let run = Run::start("enter_long(close > 40.5)").await;
    let mut bars = run.flat_until(run.open - MINUTE);
    bars.push((run.open, 40.0, 41.0, 40.0, 41.0, 9.0));
    run.mock.set_candles(PERP_COIN, &bars);
    let read = run
        .desk
        .handle
        .request(ApiRequest::ScriptData {
            coin: PERP_COIN.into(),
            interval: Interval::M1,
            count: 40,
        })
        .await
        .unwrap();
    let last = read["candles"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["t"], run.open, "{last}");
    // the last seconds of the bar take the spike back
    run.mock
        .set_candles(PERP_COIN, &run.flat_until(run.open + MINUTE));
    pause(2_600).await;
    run.time.store(run.open + MINUTE + 2_100, Ordering::SeqCst);
    run.evaluated(1).await;
    pause(1_000).await;
    let view = run.view().await;
    let held = run.mock.position(PERP_COIN);
    assert!(
        held.is_zero(),
        "the bar closed at 40.0; the strategy bought {held} HYPE on a copy read before its close (41.0): {:?}",
        view.actions
    );
    run.end().await;
}

/// F-22. An IOC entry's stop is a second request, sent 1.5 s after the entry. The price falls 3 % in that time
/// (the script's stop is at 1 %): the stop is refused, the strategy notes it and goes on. The position stays open
/// with no stop on the exchange, and nothing closes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f22_an_ioc_entry_whose_stop_is_refused_is_left_with_no_stop() {
    let run = Run::start("enter_long(close > 0)\nstop_loss_pct(1)").await;
    run.mock
        .set_candles(PERP_COIN, &run.flat_until(run.open + MINUTE));
    run.time.store(run.open + MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the strategy's long", || {
        let held = run.mock.position(PERP_COIN);
        async move { (held > Decimal::ZERO).then_some(()) }
    })
    .await;
    run.mock.shock(PERP_COIN, "-3");
    pause(6_000).await;
    let view = run.view().await;
    let (held, stops) = (
        run.mock.position(PERP_COIN),
        sell_triggers(&run.mock, PERP_COIN),
    );
    assert!(
        held.is_zero() || stops == held,
        "the script's stop is 1 %; the strategy holds {held} HYPE with {stops} under a stop on the exchange (bid/ask now {:?}); status {}, actions: {:?}",
        run.mock.bbo(PERP_COIN),
        view.status,
        view.actions
    );
    run.end().await;
}
