// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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

/// The position a strategy decides on.
#[path = "mock_strategy_size_tests.rs"]
mod size;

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
        urgency: None,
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

/// One-minute bars at 40 from `first` up to the forming one at `until`; the bars named in `closes` (by their open)
/// close where it says.
fn bars_closing(mock: &MockExchange, first: u64, until: u64, closes: &[(u64, f64)]) {
    let bars: Vec<(u64, f64, f64, f64, f64, f64)> = (first..=until)
        .step_by(MINUTE as usize)
        .map(|t| {
            let close = closes
                .iter()
                .find(|(at, _)| *at == t)
                .map_or(40.0, |(_, close)| *close);
            (t, 40.0, close.max(40.05), close.min(39.95), close, 10.0)
        })
        .collect();
    mock.set_candles(PERP_COIN, &bars);
}

/// (1.3.0, the audit's list) The trades-an-hour limit holds back what opens, never what closes. With one trade an
/// hour the entry spent it, and the script's own exit on the next bar was skipped ("the trades-per-hour limit is
/// reached") and not asked again: the position stayed until the script raised its exit on another bar, or the loss
/// limit. The exit goes; it still counts, so the next entry of that hour waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_goes_when_the_trades_of_the_hour_are_spent() {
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
    bars_closing(&mock, first, open, &[]);
    let mut spec = body("enter_long(close > 41)\nexit_long(close < 39)", 50.0);
    spec.limits = Some(Limits {
        max_notional_usd: 30.0,
        max_trades_per_hour: 1,
        kill_on_drawdown_usd: 50.0,
    });
    let started = script_runner::start_with_clock(&strategies, link, spec, clock)
        .await
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    let evaluated = |n: u64| {
        let strategies = &strategies;
        async move {
            wait_for(&format!("evaluation {n}"), || async move {
                script_runner::views(strategies)
                    .await
                    .into_iter()
                    .find(|v| v.id == id && v.evaluations >= n)
            })
            .await
        }
    };

    // The desk keeps a read of the bars for 5 s of the machine's clock, and this strategy's clock is the test's own:
    // a bar is told after that copy has aged, else the strategy would be given the bar as it stood in its first
    // seconds (on the machine's clock the copy's age is taken off, `load_bars`, and such a bar is not evaluated).
    let aged = || tokio::time::sleep(Duration::from_millis(5_200));

    // the bar that closes at 42: the entry, the one trade of this hour
    aged().await;
    let entered = [(open, 42.0)];
    bars_closing(&mock, first, open + MINUTE, &entered);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    let view = evaluated(1).await;
    println!("the entry's bar: {:?}", view.actions);
    // $20 at the market's price, whatever the mock fills it at
    let held = {
        let mock = &mock;
        wait_for("the strategy's long", || async move {
            let held = mock.position(PERP_COIN);
            (held > Decimal::ZERO).then_some(held)
        })
        .await
    };
    println!("the strategy's long: {held}");

    // the next bar closes at 38: the script's exit
    aged().await;
    let left = [(open, 42.0), (open + MINUTE, 38.0)];
    bars_closing(&mock, first, open + 2 * MINUTE, &left);
    time.store(open + 2 * MINUTE + 3_000, Ordering::SeqCst);
    evaluated(2).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let view = evaluated(2).await;
    println!(
        "PPV_REACHED exit: position {}, actions {:?}",
        mock.position(PERP_COIN),
        view.actions
    );
    assert_eq!(
        mock.position(PERP_COIN),
        Decimal::ZERO,
        "the script's exit did not close the position: {:?}",
        view.actions
    );

    // and the limit is still a limit: the entry the next bar asks for waits for the hour
    aged().await;
    let again = [
        (open, 42.0),
        (open + MINUTE, 38.0),
        (open + 2 * MINUTE, 42.0),
    ];
    bars_closing(&mock, first, open + 3 * MINUTE, &again);
    time.store(open + 3 * MINUTE + 3_000, Ordering::SeqCst);
    evaluated(3).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let view = evaluated(3).await;
    assert_eq!(
        mock.position(PERP_COIN),
        Decimal::ZERO,
        "a second entry within the hour of a limit of one: {:?}",
        view.actions
    );
    assert!(
        view.actions
            .iter()
            .any(|a| a.action == "skipped" && a.detail.contains("trades-per-hour")),
        "{:?}",
        view.actions
    );
    script_runner::stop(&strategies, id, false).await.unwrap();
    stop(desk).await;
}

/// (1.3.0, the audit's list) The loss limit closes the position, and looks whether it is closed. Its close was one
/// IOC and the strategy left at once as "killed": when that order was refused, or did not fill in the move that hit
/// the limit, the position stayed with nobody watching it and nothing said so. The close is asked again a poll
/// later while something is left; what is still open after the last try is said in the strategy's reason.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_killed_strategy_does_not_leave_its_position_when_the_close_is_refused() {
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
    let run = |limit: f64| {
        script_runner::start_with_clock(
            &strategies,
            link.clone(),
            body("enter_long(close > 0)", limit),
            clock.clone(),
        )
    };

    // the first close is refused, the second too: the third one goes
    let id = run(1.0).await.unwrap()["id"].as_u64().unwrap() as u32;
    bars_until(&mock, first, open + MINUTE);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    position_is(&mock, "the strategy's long", Decimal::new(5, 1)).await;
    mock.refuse(
        PERP_COIN,
        Some("Ioc"),
        "Insufficient margin to place order.",
        2,
    );
    mock.shock(PERP_COIN, "-10");
    let view = status_is(&strategies, id, "killed").await;
    println!(
        "PPV_REACHED kill: position {}, reason {:?}, actions {:?}",
        mock.position(PERP_COIN),
        view.reason,
        view.actions
    );
    assert_eq!(
        mock.position(PERP_COIN),
        Decimal::ZERO,
        "killed by its loss limit with the position still open and nothing said: {:?}",
        view.reason
    );
    assert!(!view.reason.unwrap().contains("still open"));
    mock.heal();
    desk_flat(&desk).await;

    // every close is refused: the strategy says that the position is still there
    let id = run(1.0).await.unwrap()["id"].as_u64().unwrap() as u32;
    mock.shock(PERP_COIN, "11.2");
    bars_until(&mock, first, open + 2 * MINUTE);
    time.store(open + 2 * MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the second strategy's long", || {
        let now = mock.position(PERP_COIN);
        async move { (now > Decimal::ZERO).then_some(()) }
    })
    .await;
    mock.refuse(
        PERP_COIN,
        Some("Ioc"),
        "Insufficient margin to place order.",
        50,
    );
    mock.shock(PERP_COIN, "-10");
    // (LEDGER 166) while its close is tried again and again the strategy says so: it was "running" for those polls
    let trying = wait_for(&format!("strategy {id} says it is closing"), || async {
        let views = script_runner::views(&strategies).await;
        let mut views = views.into_iter();
        views.find(|v| v.id == id && (v.closing || v.status != "running"))
    })
    .await;
    println!(
        "PPV_REACHED a strategy whose close is refused, before it has left: status {}, closing {}",
        trying.status, trying.closing
    );
    assert!(
        trying.status == "running" && trying.closing,
        "a strategy that is closing says so before it has left: status {}, closing {}",
        trying.status,
        trying.closing
    );
    assert_eq!(serde_json::to_value(&trying).unwrap()["closing"], true);
    let view = status_is(&strategies, id, "killed").await;
    assert!(!view.closing, "it has left: nothing is closing any more");
    assert!(serde_json::to_value(&view)
        .unwrap()
        .get("closing")
        .is_none());
    let reason = view.reason.clone().unwrap();
    println!(
        "PPV_REACHED kill refused: position {}, reason {reason:?}",
        mock.position(PERP_COIN)
    );
    assert!(
        mock.position(PERP_COIN) > Decimal::ZERO,
        "the scenario did not build"
    );
    assert!(
        reason.contains("the position is still open") && reason.contains("Close it by hand"),
        "killed with its position open, and the reason does not say so: {reason}"
    );
    mock.heal();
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

/// A strategy that ends by itself - here its script fails on a new bar - takes its resting entry off, as one that is
/// stopped or killed does. Left there, the order would fill with nobody watching it: no stop of the script, no loss
/// limit, no exit on the next bar.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_that_fails_takes_its_resting_entry_off() {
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
    // a script that is within its operations over the few bars there are, and over them once the history is long
    let lines: Vec<String> = (0..45)
        .map(|n| format!("let s{n} = supertrend(3, 10)"))
        .collect();
    let heavy = format!("{}\nenter_long(close > 0)", lines.join("\n"));
    let mut maker = body(&heavy, 50.0);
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
    bars_until(&mock, first, open + MINUTE);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the maker entry resting", || {
        let n = resting_buys();
        async move { (n == 1).then_some(()) }
    })
    .await;
    // the next bar comes with eight hours of history behind it: the script fails on it
    bars_until(&mock, open - 480 * MINUTE, open + 2 * MINUTE);
    time.store(open + 2 * MINUTE + 3_000, Ordering::SeqCst);
    let ended = status_is(&strategies, id, "failed").await;
    let why = ended.reason.unwrap_or_default();
    assert!(why.contains("the script failed on a new bar"), "{why}");
    wait_for("the entry canceled with the strategy that failed", || {
        let n = resting_buys();
        async move { (n == 0).then_some(()) }
    })
    .await;
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    stop(desk).await;
}

/// (audit of 1.3.0, finding 22) The price falls past the script's stop while the stop is on its way: the exchange
/// refuses it. The desk closes the position by itself, the strategy writes it down, and nothing is left open. A stop
/// refused for another reason closes nothing: the desk places it again, and one refused again and again is said in
/// the strategy's actions.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_whose_stop_is_refused_with_the_price_past_it_closes_its_position() {
    for (past, refusals) in [(true, 0), (false, 1), (false, 1_000)] {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let strategies: Strategies = Arc::default();
        let open = now_ms() / MINUTE * MINUTE;
        let time = Arc::new(AtomicU64::new(open + 30_000));
        let clock: Clock = {
            let time = time.clone();
            Arc::new(move || time.load(Ordering::SeqCst))
        };
        bars_until(&mock, open - 40 * MINUTE, open + MINUTE);
        let source = "enter_long(close > 0)\nstop_loss_pct(1)";
        let link = desk.handle.link("");
        let started = script_runner::start_with_clock(&strategies, link, body(source, 50.0), clock)
            .await
            .unwrap();
        let id = started["id"].as_u64().unwrap() as u32;
        if past {
            mock.delay_arrival(700);
        } else {
            mock.refuse(
                PERP_COIN,
                Some("Trigger"),
                "Too many open orders.",
                refusals,
            );
        }
        time.store(open + MINUTE + 3_000, Ordering::SeqCst);
        wait_for("the strategy's long", || {
            let held = mock.position(PERP_COIN);
            async move { (held > Decimal::ZERO).then_some(()) }
        })
        .await;
        if past {
            mock.shock(PERP_COIN, "-3");
        }
        if refusals == 1 {
            // refused once: the desk places it again by itself, and there is nothing to tell
            wait_for("the stop placed again", || {
                let resting = mock.open_triggers();
                async move { (resting == 1).then_some(()) }
            })
            .await;
            let said = script_runner::views(&strategies).await;
            let words = said
                .iter()
                .flat_map(|v| &v.actions)
                .any(|a| a.action == "stop");
            assert!(
                !words && mock.position(PERP_COIN) > Decimal::ZERO,
                "{said:?}"
            );
            let _ = script_runner::stop(&strategies, id, true).await;
            stop(desk).await;
            continue;
        }
        let told = wait_for("the strategy's word on its stop", || {
            let strategies = &strategies;
            async move {
                script_runner::views(strategies)
                    .await
                    .into_iter()
                    .find(|v| v.id == id)?
                    .actions
                    .into_iter()
                    .find(|a| a.action == "stop")
            }
        })
        .await;
        mock.delay_arrival(0);
        assert!(!told.ok, "{told:?}");
        if past {
            assert!(told.detail.contains("already past it: closing"), "{told:?}");
            wait_for("a flat account", || {
                let held = mock.position(PERP_COIN);
                async move { held.is_zero().then_some(()) }
            })
            .await;
        } else {
            assert!(told.detail.contains("Too many open orders"), "{told:?}");
            assert!(mock.position(PERP_COIN) > Decimal::ZERO, "it stays");
        }
        let _ = script_runner::stop(&strategies, id, true).await;
        stop(desk).await;
    }
}

/// (audit of 1.3.0, part 2) CANCEL ALL, FLATTEN ALL or a Stop pressed while the strategy reads the bars of its next
/// signal: the read is slow, the signal is decided after it, and the entry does not go out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_decided_on_bars_read_across_a_kill_switch_does_not_go_out() {
    tokio::join!(
        an_entry_after("nothing"),
        an_entry_after("cancel all"),
        an_entry_after("stop"),
    );
}

async fn an_entry_after(pressed: &str) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let strategies: Strategies = Arc::default();
    let open = now_ms() / MINUTE * MINUTE;
    let time = Arc::new(AtomicU64::new(open + 30_000));
    let clock: Clock = {
        let time = time.clone();
        Arc::new(move || time.load(Ordering::SeqCst))
    };
    bars_until(&mock, open - 40 * MINUTE, open + MINUTE);
    let source = "enter_long(close > 0)";
    let link = desk.handle.link("");
    let started = script_runner::start_with_clock(&strategies, link, body(source, 50.0), clock)
        .await
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    // the desk's copy of the bars (5 s) is over: the next look reads them again
    tokio::time::sleep(Duration::from_millis(5_500)).await;
    mock.delay_candles(1_500);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the slow read of the bars", || {
        let waiting = mock.candles_waiting();
        async move { (waiting > 0).then_some(()) }
    })
    .await;
    match pressed {
        "cancel all" => {
            desk.handle.request(ApiRequest::CancelAll).await.unwrap();
        }
        "stop" => {
            script_runner::stop(&strategies, id, false).await.unwrap();
        }
        _ => {}
    }
    if pressed == "stop" {
        status_is(&strategies, id, "stopped").await;
    } else {
        wait_for("the evaluation", || {
            let strategies = &strategies;
            async move {
                let views = script_runner::views(strategies).await;
                let v = views.into_iter().find(|v| v.id == id)?;
                (!v.actions.is_empty()).then_some(())
            }
        })
        .await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let held = mock.position(PERP_COIN);
    if pressed == "nothing" {
        assert_eq!(held, Decimal::new(5, 1), "the entry goes out by itself");
    } else {
        assert!(
            held.is_zero(),
            "{pressed}: the entry went out after it, {held}"
        );
    }
    mock.delay_candles(0);
    let _ = script_runner::stop(&strategies, id, true).await;
    stop(desk).await;
}

/// (the audit of 23.12) The loss limit counts what the strategy's trades closed and the fees they paid. It was read
/// from the position every two seconds: the unrealized P&L of the look before, taken when the position shrank. A
/// long that the script's own stop sold in a fall was last seen at $0, so the trade that lost $2 against a limit
/// of $1 counted as nothing and the strategy ran on, to the next entry and the next stop.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_loss_limit_counts_a_trade_its_stop_closed_between_two_looks_and_the_fees() {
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
    // a long of $20 at 40 with a 5% stop on the exchange, and a loss limit of $1
    let started = script_runner::start_with_clock(
        &strategies,
        link.clone(),
        body("enter_long(close > 0)\nstop_loss_pct(5)", 1.0),
        clock.clone(),
    )
    .await
    .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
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
    // the strategy looks at its long, flat in price, once more
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    // the market falls 10% at once, through the stop: the long is sold some $2 under its entry
    mock.shock(PERP_COIN, "-10");
    position_is(&mock, "sold by the stop", Decimal::ZERO).await;
    desk_flat(&desk).await;
    // two looks of the strategy later
    tokio::time::sleep(Duration::from_millis(4_500)).await;
    let view = script_runner::views(&strategies)
        .await
        .into_iter()
        .find(|v| v.id == id)
        .unwrap();
    let fills = mock.fills();
    let closed: f64 = fills.iter().map(|f| to_f64(f.closed_pnl)).sum();
    let fees: f64 = fills.iter().map(|f| to_f64(f.fee_usd())).sum();
    println!(
        "PPV_REACHED after the stop: the exchange says closed {closed} fees {fees} in {} fills; the strategy is {} with P&L {} ({:?})",
        fills.len(),
        view.status,
        view.pnl,
        view.reason
    );
    assert!(
        closed < -1.5 && fees > 0.0,
        "the trade lost: {closed}, {fees}"
    );
    assert!(
        (view.pnl - (closed - fees)).abs() < 0.01,
        "the strategy's P&L is what its trades closed less their fees: {} against {closed} - {fees}",
        view.pnl
    );
    assert_eq!(view.status, "killed", "{:?}", view.reason);
    assert!(view.reason.unwrap().contains("limit is $1.00"));
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    stop(desk).await;
}

// ---- the desk's own count of a market (ApiRequest::MarketResult) ----

/// What the desk tells a strategy of its market is what the exchange wrote on the fills: what they closed, the fees
/// they paid, how many they were.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desk_counts_what_the_fills_of_a_market_closed_and_paid() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let told = || async {
        desk.handle
            .request(ApiRequest::MarketResult {
                coin: PERP_COIN.into(),
                since_ms: 0,
            })
            .await
            .unwrap()
    };
    let before = told().await;
    assert_eq!(
        (before["fills"].as_u64(), before["closed_usd"].as_f64()),
        (Some(0), Some(0.0)),
        "{before}"
    );
    // a long of 0.5 is bought, the market falls 10% and the long is sold
    let ioc = |is_buy: bool| crate::core::CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy,
        reduce_sz: if is_buy { 0.0 } else { 0.5 },
        open_sz: if is_buy { 0.5 } else { 0.0 },
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "the count of a market".into(),
    };
    desk.handle
        .request(ApiRequest::CopyOrder(ioc(true)))
        .await
        .unwrap();
    position_is(&mock, "the long", Decimal::new(5, 1)).await;
    wait_for("the desk sees the long", || {
        let handle = &desk.handle;
        async move {
            let summary = handle.request(ApiRequest::DeskSummary).await.ok()?;
            summary["positions"]
                .as_array()?
                .iter()
                .any(|p| p["coin"] == PERP_COIN)
                .then_some(())
        }
    })
    .await;
    mock.shock(PERP_COIN, "-10");
    wait_for("the desk has heard the fall", || {
        let handle = &desk.handle;
        async move {
            let summary = handle.request(ApiRequest::DeskSummary).await.ok()?;
            summary["positions"]
                .as_array()?
                .iter()
                .any(|p| p["coin"] == PERP_COIN && p["upnl"].as_f64().is_some_and(|u| u < -1.0))
                .then_some(())
        }
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    desk.handle
        .request(ApiRequest::CopyOrder(ioc(false)))
        .await
        .unwrap();
    position_is(&mock, "sold", Decimal::ZERO).await;
    let fills = mock.fills();
    let closed: f64 = fills.iter().map(|f| to_f64(f.closed_pnl)).sum();
    let fees: f64 = fills.iter().map(|f| to_f64(f.fee_usd())).sum();
    assert!(closed < -1.5 && fees > 0.0, "{closed} {fees}");
    let after = wait_for("the desk has heard both fills", || async {
        let now = told().await;
        (now["fills"] == fills.len()).then_some(now)
    })
    .await;
    assert!(
        (after["closed_usd"].as_f64().unwrap() - closed).abs() < 1e-6,
        "{after}"
    );
    assert!(
        (after["fees_usd"].as_f64().unwrap() - fees).abs() < 1e-6,
        "{after}"
    );
    assert_eq!(after["funding_usd"], 0.0);
    stop(desk).await;
}
