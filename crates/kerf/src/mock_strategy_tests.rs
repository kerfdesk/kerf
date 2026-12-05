//! A strategy run from a script on a LIVE desk over a mock exchange: it acts only on a bar that
//! closed after it started, enters with a capped IOC and puts the script's stop on the exchange,
//! keeps to one position, stops and flattens on request, and stops itself, closing its position,
//! once it has lost its limit.

use super::mock_chaos_tests::{desk_on, stop};
use super::mock_exchange_tests::wait_for;
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};
use crate::script_runner::{self, Clock, EntryMode, ExitMode, Limits, StartBody, Strategies};
use std::sync::atomic::{AtomicU64, Ordering};

const MINUTE: u64 = 60_000;

/// One-minute bars at 40 up to (not including) `until`, plus the forming one.
fn bars_until(mock: &MockExchange, from: u64, until: u64) {
    let bars: Vec<(u64, f64, f64, f64, f64, f64)> = (from..=until)
        .step_by(MINUTE as usize)
        .map(|t| (t, 40.0, 40.05, 39.95, 40.0, 10.0))
        .collect();
    mock.set_candles(PERP_COIN, &bars);
}

fn body(source: &str, kill_usd: f64) -> StartBody {
    StartBody {
        name: "always long".into(),
        source: source.into(),
        coin: PERP_COIN.into(),
        interval: Interval::M1,
        inputs: Default::default(),
        limits: Some(Limits {
            max_notional_usd: 30.0,
            max_trades_per_hour: 4,
            kill_on_drawdown_usd: kill_usd,
        }),
        entry: EntryMode::Ioc,
        exit: ExitMode::Flatten,
        order_usd: Some(20.0),
    }
}

async fn status_is(strategies: &Strategies, id: u32, want: &str) -> script_runner::StrategyView {
    wait_for(&format!("strategy {id} {want}"), || async move {
        script_runner::views(strategies)
            .await
            .into_iter()
            .find(|v| v.id == id && v.status == want)
    })
    .await
}

async fn desk_flat(desk: &super::mock_exchange_tests::LiveDesk) {
    wait_for("the desk sees no position", || {
        let handle = &desk.handle;
        async move {
            let summary = handle.request(ApiRequest::DeskSummary).await.ok()?;
            summary["positions"].as_array()?.is_empty().then_some(())
        }
    })
    .await;
}

async fn position_is(mock: &MockExchange, what: &str, want: Decimal) {
    wait_for(what, || {
        let now = mock.position(PERP_COIN);
        async move { (now == want).then_some(()) }
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_trades_only_new_bars_within_its_limits() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let link = desk.handle.link("");
    let strategies: Strategies = Arc::default();
    // the strategy's time: in the middle of a minute
    let open = now_ms() / MINUTE * MINUTE;
    let time = Arc::new(AtomicU64::new(open + 30_000));
    let clock: Clock = {
        let time = time.clone();
        Arc::new(move || time.load(Ordering::SeqCst))
    };
    let first = open - 40 * MINUTE;
    bars_until(&mock, first, open);

    // a script that wants a long on every bar, with a 5% stop
    let started = script_runner::start_with_clock(
        &strategies,
        link.clone(),
        body("enter_long(close > 0)\nstop_loss_pct(5)", 50.0),
        clock.clone(),
    )
    .await
    .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    // the bars closed before the start are not acted on
    tokio::time::sleep(Duration::from_millis(4_500)).await;
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);

    // the next bar closes: one IOC of $20 at 40 = 0.5, and the 5% stop on the exchange
    bars_until(&mock, first, open + MINUTE);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    position_is(&mock, "the strategy's long", Decimal::new(5, 1)).await;
    wait_for("the script's stop on the exchange", || {
        let orders = mock.orders();
        async move {
            orders
                .iter()
                .any(|o| o.coin == PERP_COIN && !o.is_buy && o.trigger_px.is_some())
                .then_some(())
        }
    })
    .await;
    // another bar: the signal again, but the strategy is long already
    bars_until(&mock, first, open + 2 * MINUTE);
    time.store(open + 2 * MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the second evaluation", || async {
        script_runner::views(&strategies)
            .await
            .into_iter()
            .find(|v| v.id == id && v.evaluations >= 2)
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(mock.position(PERP_COIN), Decimal::new(5, 1), "one position");

    // stop and flatten
    script_runner::stop(&strategies, id, true).await.unwrap();
    let stopped = status_is(&strategies, id, "stopped").await;
    assert_eq!(stopped.reason.as_deref(), Some("stopped and flattened"));
    position_is(&mock, "flat after the stop", Decimal::ZERO).await;
    let entries: Vec<&str> = stopped
        .actions
        .iter()
        .filter(|a| a.ok)
        .map(|a| a.action.as_str())
        .collect();
    assert_eq!(
        entries,
        vec!["enter_long", "flatten"],
        "{:?}",
        stopped.actions
    );

    // without a stop, and a $1 loss limit: a 10% drop kills it and closes the position (once the
    // desk too sees the market flat: a position still shown would be refused as not its own)
    desk_flat(&desk).await;
    let killed = script_runner::start_with_clock(
        &strategies,
        link.clone(),
        body("enter_long(close > 0)", 1.0),
        clock.clone(),
    )
    .await
    .unwrap();
    let kid = killed["id"].as_u64().unwrap() as u32;
    bars_until(&mock, first, open + 3 * MINUTE);
    time.store(open + 3 * MINUTE + 3_000, Ordering::SeqCst);
    position_is(&mock, "the second strategy's long", Decimal::new(5, 1)).await;
    mock.shock(PERP_COIN, "-10");
    let view = status_is(&strategies, kid, "killed").await;
    assert!(view.reason.unwrap().contains("limit is $1.00"));
    position_is(&mock, "flat after the kill", Decimal::ZERO).await;
    // The desk reads the account on its own beat: until it has seen the flat market, the long of
    // the strategy that was just killed is still on its books, with the same size as the one
    // opened below, and waiting for "0.5 on HYPE" would end on that stale row.
    desk_flat(&desk).await;

    // a position on the market already: the strategy would take it for its own
    let held = crate::core::CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        reduce_sz: 0.0,
        open_sz: 0.5,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "a position opened by hand".into(),
    };
    desk.handle
        .request(ApiRequest::CopyOrder(held))
        .await
        .unwrap();
    position_is(&mock, "a position opened by hand", Decimal::new(5, 1)).await;
    // The desk's own view of THIS market at THIS size: a row left from the strategy that was
    // killed above (the desk reads the account on its own beat) or another market's would end
    // the wait too early, and the next start would not see the position yet.
    wait_for("the desk sees the position", || {
        let handle = &desk.handle;
        async move {
            let summary = handle.request(ApiRequest::DeskSummary).await.ok()?;
            summary["positions"]
                .as_array()?
                .iter()
                .any(|p| {
                    p["coin"] == PERP_COIN
                        && p["szi"]
                            .as_str()
                            .and_then(|s| s.parse::<f64>().ok())
                            .is_some_and(|szi| (szi - 0.5).abs() < 1e-9)
                })
                .then_some(())
        }
    })
    .await;
    let taken = script_runner::start_with_clock(
        &strategies,
        link.clone(),
        body("enter_long(close > 0)", 1.0),
        clock.clone(),
    )
    .await
    .unwrap_err();
    assert!(taken.contains("a position on"), "{taken}");
    // a strategy without its limits never starts
    let mut no_limits = body("enter_long(close > 0)", 1.0);
    no_limits.limits = None;
    let refused =
        script_runner::start_with_clock(&strategies, link.clone(), no_limits, clock.clone())
            .await
            .unwrap_err();
    assert!(refused.contains("three limits"), "{refused}");
    // nor one whose script does not run
    let broken = script_runner::start_with_clock(
        &strategies,
        link,
        body("enter_long(nonsense)", 1.0),
        clock,
    )
    .await
    .unwrap_err();
    assert!(broken.contains("does not run"), "{broken}");
    stop(desk).await;
}

/// A maker entry that has not filled when the next bar asks again stays the only one: the
/// strategy never stacks a second order on top of its first, and stopping it cancels it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resting_entry_is_never_doubled() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let link = desk.handle.link("");
    let strategies: Strategies = Arc::default();
    let open = now_ms() / MINUTE * MINUTE;
    let time = Arc::new(AtomicU64::new(open + 30_000));
    let clock: Clock = {
        let time = time.clone();
        Arc::new(move || time.load(Ordering::SeqCst))
    };
    let first = open - 40 * MINUTE;
    bars_until(&mock, first, open);
    let mut maker = body("enter_long(close > 0)", 50.0);
    maker.entry = EntryMode::SmartMaker;
    let started = script_runner::start_with_clock(&strategies, link.clone(), maker, clock)
        .await
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    let resting_buys = || {
        mock.orders()
            .iter()
            .filter(|o| o.coin == PERP_COIN && o.is_buy && o.trigger_px.is_none())
            .count()
    };
    for bar in 1..=3 {
        bars_until(&mock, first, open + bar * MINUTE);
        time.store(open + bar * MINUTE + 3_000, Ordering::SeqCst);
        wait_for("the evaluation of the bar", || async {
            script_runner::views(&strategies)
                .await
                .into_iter()
                .find(|v| v.id == id && v.evaluations >= bar)
        })
        .await;
        wait_for("the maker entry resting", || {
            let n = resting_buys();
            async move { (n >= 1).then_some(()) }
        })
        .await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(resting_buys(), 1, "one entry at a time (bar {bar})");
    }
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    script_runner::stop(&strategies, id, false).await.unwrap();
    status_is(&strategies, id, "stopped").await;
    wait_for("the entry canceled with the strategy", || {
        let n = resting_buys();
        async move { (n == 0).then_some(()) }
    })
    .await;
    stop(desk).await;
}
