//! Strategies the desk runs from a script, each started on purpose with three limits it cannot
//! pass: the largest position it may hold (USD), the trades it may make in an hour and the loss
//! from its best point at which it stops and closes its position. A strategy is evaluated once per
//! closed bar of its market (never on the forming bar) and acts only through the desk's engines:
//! Smart Maker, Scaled Entry or a capped IOC to enter, Chase Close or FLATTEN to leave. Nothing
//! it does bypasses the desk's own checks (the HIP-3 guard, the $10 minimum, reduce-only exits).

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use hl_core::candles::Interval;
use hl_core::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex};

use crate::api::script_api::load_bars;
use crate::core::ApiRequest;
use crate::desks::DeskLink;

pub const MAX_STRATEGIES: usize = 4;
/// The history each evaluation runs over.
pub const EVAL_BARS: usize = 500;
const POLL_MS: u64 = 2_000;
/// A bar is evaluated this long after it closed (the exchange's candle is final by then).
const AFTER_CLOSE_MS: u64 = 2_000;
/// Evaluations in a row that could not read the history before the strategy stops.
const MAX_FAILURES: u32 = 30;
const ACTIONS_KEPT: usize = 50;
/// The largest limits a strategy may be given.
const MAX_NOTIONAL_USD: f64 = 1_000_000.0;
const MAX_TRADES_PER_HOUR: u32 = 60;
/// An IOC entry may fill this far beyond the touch.
const IOC_SLIPPAGE_BPS: f64 = 30.0;
/// A Scaled Entry rests this many orders from the touch to this far away.
const SCALED_ORDERS: u32 = 5;
const SCALED_END_BPS: f64 = 50.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Limits {
    pub max_notional_usd: f64,
    pub max_trades_per_hour: u32,
    pub kill_on_drawdown_usd: f64,
}

impl Limits {
    fn checked(self) -> Result<Limits, String> {
        if !(self.max_notional_usd.is_finite()
            && self.max_notional_usd >= 10.0
            && self.max_notional_usd <= MAX_NOTIONAL_USD)
        {
            return Err(format!("max_notional_usd is $10 to ${MAX_NOTIONAL_USD:.0}"));
        }
        if !(1..=MAX_TRADES_PER_HOUR).contains(&self.max_trades_per_hour) {
            return Err(format!("max_trades_per_hour is 1 to {MAX_TRADES_PER_HOUR}"));
        }
        if !(self.kill_on_drawdown_usd.is_finite() && self.kill_on_drawdown_usd > 0.0) {
            return Err("kill_on_drawdown_usd is a loss above $0".into());
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryMode {
    SmartMaker,
    Scaled,
    Ioc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExitMode {
    ChaseClose,
    Flatten,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartBody {
    pub name: String,
    pub source: String,
    pub coin: String,
    pub interval: Interval,
    #[serde(default)]
    pub inputs: BTreeMap<String, f64>,
    /// all three must be given
    pub limits: Option<Limits>,
    pub entry: EntryMode,
    pub exit: ExitMode,
    /// the size of an entry; the script's `order_usd` when not given
    #[serde(default)]
    pub order_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Action {
    pub t_ms: u64,
    /// the closed bar that asked for it
    pub bar_ms: u64,
    /// enter_long, exit_short, kill, skipped...
    pub action: String,
    pub detail: String,
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StrategyView {
    pub id: u32,
    pub name: String,
    pub coin: String,
    pub interval: Interval,
    pub entry: EntryMode,
    pub exit: ExitMode,
    pub limits: Limits,
    pub order_usd: Option<f64>,
    /// running, stopped, killed or failed
    pub status: String,
    pub reason: Option<String>,
    pub started_ms: u64,
    pub last_bar_ms: u64,
    pub evaluations: u64,
    /// the strategy's P&L estimate: what its market's position made while it ran
    pub pnl: f64,
    pub peak_pnl: f64,
    pub position: f64,
    pub actions: VecDeque<Action>,
}

pub struct StrategyRun {
    view: Arc<std::sync::Mutex<StrategyView>>,
    stop: watch::Sender<Option<bool>>,
}

/// The strategies of this desk process.
pub type Strategies = Arc<Mutex<Vec<StrategyRun>>>;

/// The time strategies go by (tests move it on instead of waiting for bars to close).
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

fn lock(view: &std::sync::Mutex<StrategyView>) -> std::sync::MutexGuard<'_, StrategyView> {
    view.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub async fn views(strategies: &Strategies) -> Vec<StrategyView> {
    strategies
        .lock()
        .await
        .iter()
        .map(|s| lock(&s.view).clone())
        .collect()
}

/// Starts a strategy after checking the script runs on its market.
pub async fn start(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
) -> Result<Value, String> {
    start_with_clock(strategies, link, body, Arc::new(now_ms)).await
}

pub async fn start_with_clock(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
    clock: Clock,
) -> Result<Value, String> {
    let limits = body
        .limits
        .ok_or("a strategy runs only with all three limits: max_notional_usd, max_trades_per_hour and kill_on_drawdown_usd")?
        .checked()?;
    if let Some(usd) = body.order_usd {
        if !(usd.is_finite() && usd >= 10.0 && usd <= limits.max_notional_usd) {
            return Err("order_usd is $10 to the strategy's max_notional_usd".into());
        }
    }
    let name = body.name.trim().chars().take(48).collect::<String>();
    if name.is_empty() {
        return Err("a strategy needs a name".into());
    }
    // the script must run and raise signals on this market now
    let loaded = load_bars(&link, &body.coin, body.interval, EVAL_BARS, clock())
        .await?
        .closed_only();
    if loaded.market["spot"] == true {
        return Err("strategies trade perps: a spot pair's balance is not a position".into());
    }

    let (source, inputs) = (body.source.clone(), body.inputs.clone());
    let bars = loaded.bars.clone();
    let out = tokio::task::spawn_blocking(move || kerf_script::run(&source, &bars, &inputs))
        .await
        .map_err(|_| "the script stopped unexpectedly".to_string())?;
    if let Some(e) = &out.error {
        return Err(format!("the script does not run: {e}"));
    } // a position already there would count as the strategy's (its P&L, its loss limit, its side)
    let (held, _) = position_of(&link, &body.coin).await?;
    if held != 0.0 {
        return Err(format!(
            "there is a position on {} already: close it first, or run the strategy on another market",
            body.coin
        ));
    }
    let mut list = strategies.lock().await;
    list.retain(|s| lock(&s.view).status == "running" || !s.stop.is_closed());
    let running = list
        .iter()
        .filter(|s| lock(&s.view).status == "running")
        .count();
    if running >= MAX_STRATEGIES {
        return Err(format!("at most {MAX_STRATEGIES} strategies run at once"));
    }
    if list.iter().any(|s| {
        let v = lock(&s.view);
        v.status == "running" && v.coin == body.coin
    }) {
        return Err("a strategy already trades this market".into());
    }
    let id = list.iter().map(|s| lock(&s.view).id).max().unwrap_or(0) + 1;
    let now = clock();
    let iv = body.interval.ms();
    let view = Arc::new(std::sync::Mutex::new(StrategyView {
        id,
        name,
        coin: body.coin.clone(),
        interval: body.interval,
        entry: body.entry,
        exit: body.exit,
        limits,
        order_usd: body.order_usd.or(out.settings.order_usd),
        status: "running".into(),
        reason: None,
        started_ms: now,
        // the bars closed before the start are history, not signals
        last_bar_ms: (now / iv) * iv - iv,
        evaluations: 0,
        pnl: 0.0,
        peak_pnl: 0.0,
        position: 0.0,
        actions: VecDeque::new(),
    }));
    let (stop, stopped) = watch::channel(None);
    tokio::spawn(run(view.clone(), link, body, out.settings, stopped, clock));
    list.push(StrategyRun {
        view: view.clone(),
        stop,
    });
    let shown = lock(&view).clone();
    let answer = serde_json::to_value(shown).map_err(|e| e.to_string())?;
    tracing::info!("strategy {id} started on {}", lock(&view).coin);
    Ok(answer)
}

/// Stops a strategy (and closes its position with `flatten`).
pub async fn stop(strategies: &Strategies, id: u32, flatten: bool) -> Result<Value, String> {
    let list = strategies.lock().await;
    let run = list
        .iter()
        .find(|s| lock(&s.view).id == id)
        .ok_or_else(|| format!("there is no strategy {id}"))?;
    if lock(&run.view).status == "running" {
        let _ = run.stop.send(Some(flatten));
    }
    let view = lock(&run.view).clone();
    serde_json::to_value(view).map_err(|e| e.to_string())
}

/// Stops every strategy (the desk is quitting); positions stay.
pub async fn stop_all(strategies: &Strategies) {
    for s in strategies.lock().await.iter() {
        let _ = s.stop.send(Some(false));
    }
}

fn note(
    view: &std::sync::Mutex<StrategyView>,
    bar_ms: u64,
    action: &str,
    detail: String,
    ok: bool,
) {
    let mut v = lock(view);
    if v.actions.len() >= ACTIONS_KEPT {
        v.actions.pop_front();
    }
    v.actions.push_back(Action {
        t_ms: now_ms(),
        bar_ms,
        action: action.to_string(),
        detail,
        ok,
    });
}

/// The position of `coin` on the desk: size (negative short) and unrealized P&L.
async fn position_of(link: &DeskLink, coin: &str) -> Result<(f64, f64), String> {
    let summary = link.request(ApiRequest::DeskSummary).await?;
    let row = summary["positions"]
        .as_array()
        .and_then(|rows| rows.iter().find(|p| p["coin"] == coin));
    Ok(match row {
        Some(p) => (
            p["szi"]
                .as_str()
                .and_then(|s| s.parse::<f64>().ok())
                .or_else(|| p["szi"].as_f64())
                .unwrap_or(0.0),
            p["upnl"].as_f64().unwrap_or(0.0),
        ),
        None => (0.0, 0.0),
    })
}

/// Tracks the strategy's P&L from its market's position: the unrealized P&L, plus the share of it
/// that was taken whenever the position shrank.
#[derive(Debug, Default)]
struct PnlTrack {
    realized: f64,
    last: (f64, f64),
}

impl PnlTrack {
    fn update(&mut self, size: f64, upnl: f64) -> f64 {
        let (prev_size, prev_upnl) = self.last;
        if prev_size != 0.0 {
            let flipped = size != 0.0 && size.signum() != prev_size.signum();
            let closed = if flipped {
                1.0
            } else {
                ((prev_size.abs() - size.abs()) / prev_size.abs()).clamp(0.0, 1.0)
            };
            self.realized += prev_upnl * closed;
        }
        self.last = (size, upnl);
        self.realized + upnl
    }
}

async fn exit_position(link: &DeskLink, coin: &str, mode: ExitMode) -> Result<Value, String> {
    match mode {
        ExitMode::Flatten => {
            link.request(ApiRequest::Flatten {
                coin: coin.to_string(),
            })
            .await
        }
        ExitMode::ChaseClose => {
            let params = serde_json::from_value(json!({ "coin": coin, "fraction": 1.0 }))
                .map_err(|e| e.to_string())?;
            link.request(ApiRequest::ChaseClose(params)).await
        }
    }
}

/// An entry a strategy sends.
struct EntryOrder<'a> {
    coin: &'a str,
    is_buy: bool,
    usd: f64,
    /// the price that sizes an IOC
    px: f64,
    mode: EntryMode,
    /// the strategy's largest position
    max_position_usd: f64,
}

async fn enter_position(
    link: &DeskLink,
    order: &EntryOrder<'_>,
    settings: &kerf_script::Settings,
    source: &str,
) -> Result<Value, String> {
    // the desk's panic epoch as the strategy decides: a CANCEL ALL pressed before the order
    // reaches the desk drops it (see `core_panic.rs`)
    let decided_in = link.epoch();
    let EntryOrder {
        coin,
        is_buy,
        usd,
        px,
        mode,
        max_position_usd,
    } = *order;
    let bracket = (settings.stop_loss_pct.is_some() || settings.take_profit_pct.is_some())
        .then(|| json!({ "stop_pct": settings.stop_loss_pct, "tp_pct": settings.take_profit_pct }));
    match mode {
        EntryMode::SmartMaker => {
            let params = serde_json::from_value(json!({
                "coin": coin, "is_buy": is_buy, "usd": usd, "exchange_stop": bracket,
            }))
            .map_err(|e| e.to_string())?;
            link.request_at(decided_in, ApiRequest::ChaseStart(params))
                .await
        }
        EntryMode::Scaled => {
            let params = serde_json::from_value(json!({
                "coin": coin, "is_buy": is_buy, "total_usd": usd, "orders": SCALED_ORDERS,
                "start_bps": 0.0, "end_bps": SCALED_END_BPS, "profile": "flat",
                "exchange_stop": bracket,
            }))
            .map_err(|e| e.to_string())?;
            link.request_at(decided_in, ApiRequest::LadderStart(params))
                .await
        }
        EntryMode::Ioc => {
            let answer = link
                .request_at(
                    decided_in,
                    ApiRequest::CopyOrder(crate::core::CopyOrderParams {
                        coin: coin.to_string(),
                        is_buy,
                        reduce_sz: 0.0,
                        open_sz: usd / px,
                        slippage_bps: IOC_SLIPPAGE_BPS,
                        max_order_usd: Some(usd * 1.05),
                        max_position_usd: Some(max_position_usd * 1.05),
                        source: source.to_string(),
                    }),
                )
                .await?;
            if let Some(cfg) = bracket {
                // the fill needs its stop on the exchange: placed on the position it made
                tokio::time::sleep(Duration::from_millis(1_500)).await;
                if let Ok(cfg) = serde_json::from_value(cfg) {
                    let placed = link
                        .request(ApiRequest::PositionStop {
                            coin: coin.to_string(),
                            cfg,
                        })
                        .await;
                    if let Err(e) = placed {
                        return Err(format!("entered, but the stop was refused: {e}"));
                    }
                }
            }
            Ok(answer)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Want {
    Long,
    Short,
}

async fn run(
    view: Arc<std::sync::Mutex<StrategyView>>,
    link: DeskLink,
    spec: StartBody,
    settings: kerf_script::Settings,
    mut stopped: watch::Receiver<Option<bool>>,
    clock: Clock,
) {
    let iv = spec.interval.ms();
    let (id, limits) = {
        let v = lock(&view);
        (v.id, v.limits)
    };
    let label = format!("strategy {id} {}", spec.name.trim());
    let mut pnl = PnlTrack::default();
    let mut failures = 0u32;
    let mut pending: Option<(Want, u64)> = None;
    let mut trades: VecDeque<u64> = VecDeque::new();
    let mut last_px = f64::NAN;
    // a Smart Maker or Scaled Entry of the strategy still working: never two at once
    let mut working: Option<Working> = None;
    let finish = |status: &str, reason: String| {
        let mut v = lock(&view);
        v.status = status.to_string();
        v.reason = Some(reason);
    };
    loop {
        tokio::select! {
            changed = stopped.changed() => {
                let flatten = changed.ok().and(*stopped.borrow()).unwrap_or(false);
                cancel_working(&link, &mut working).await;
                if flatten {
                    let done = exit_position(&link, &spec.coin, ExitMode::Flatten).await;
                    note(&view, 0, "flatten", done.as_ref().map_or_else(|e| e.clone(), |_| "closing the position".into()), done.is_ok());
                }
                finish("stopped", if flatten { "stopped and flattened".into() } else { "stopped".into() });
                return;
            }
            _ = tokio::time::sleep(Duration::from_millis(POLL_MS)) => {}
        }
        let now = clock();
        // the loss limit is watched all the time, not only at bar closes
        let (size, upnl) = match position_of(&link, &spec.coin).await {
            Ok(p) => p,
            Err(e) => {
                finish("failed", format!("the desk stopped answering: {e}"));
                return;
            }
        };
        let current = pnl.update(size, upnl);
        let (peak, drawdown) = {
            let mut v = lock(&view);
            v.pnl = current;
            v.peak_pnl = v.peak_pnl.max(current);
            v.position = size;
            (v.peak_pnl, v.peak_pnl - current)
        };
        if drawdown >= limits.kill_on_drawdown_usd {
            cancel_working(&link, &mut working).await;
            let done = exit_position(&link, &spec.coin, ExitMode::Flatten).await;
            note(
                &view,
                0,
                "kill",
                format!("down ${drawdown:.2} from its best (${peak:.2}): flattening"),
                done.is_ok(),
            );
            tracing::warn!("{label} hit its loss limit and was stopped");
            finish(
                "killed",
                format!(
                    "lost ${drawdown:.2} from its best, the limit is ${:.2}",
                    limits.kill_on_drawdown_usd
                ),
            );
            return;
        }
        // a reverse: the entry waits until the exit has closed the position
        if let Some((want, bar_ms)) = pending {
            if size == 0.0 {
                pending = None;
                cancel_working(&link, &mut working).await;
                working = act_entry(
                    &view,
                    &link,
                    &spec,
                    &settings,
                    &label,
                    want,
                    bar_ms,
                    size,
                    &mut trades,
                    limits,
                    last_px,
                    now,
                )
                .await;
            } else if now > bar_ms + 2 * iv {
                pending = None;
                note(
                    &view,
                    bar_ms,
                    "skipped",
                    "the reverse's exit did not finish within a bar".into(),
                    false,
                );
            }
        }
        let closed_open = (now / iv) * iv;
        let last_closed = closed_open.saturating_sub(iv);
        let due = last_closed > lock(&view).last_bar_ms && now >= closed_open + AFTER_CLOSE_MS;
        if !due {
            continue;
        }
        let loaded = match load_bars(&link, &spec.coin, spec.interval, EVAL_BARS, now).await {
            Ok(l) => l.closed_only(),
            Err(e) => {
                failures += 1;
                if failures >= MAX_FAILURES {
                    finish("failed", format!("the history could not be read: {e}"));
                    return;
                }
                continue;
            }
        };
        failures = 0;
        if loaded.bars.time.last().copied() != Some(last_closed as i64) {
            // the exchange's candle for the bar is not there yet
            continue;
        }
        let px = loaded.bars.close.last().copied().unwrap_or(f64::NAN);
        last_px = px;
        let (source, inputs, bars) = (spec.source.clone(), spec.inputs.clone(), loaded.bars);
        let out =
            match tokio::task::spawn_blocking(move || kerf_script::run(&source, &bars, &inputs))
                .await
            {
                Ok(out) => out,
                Err(_) => {
                    finish("failed", "the script stopped unexpectedly".into());
                    return;
                }
            };
        {
            let mut v = lock(&view);
            v.last_bar_ms = last_closed;
            v.evaluations += 1;
        }
        if let Some(e) = out.error {
            finish("failed", format!("the script failed on a new bar: {e}"));
            return;
        }
        let i = out.bars.saturating_sub(1);
        let raised = |list: &Vec<usize>| list.last() == Some(&i);
        let (enter_long, exit_long) = (
            raised(&out.signals.enter_long),
            raised(&out.signals.exit_long),
        );
        let (enter_short, exit_short) = (
            raised(&out.signals.enter_short),
            raised(&out.signals.exit_short),
        );
        let want = match (enter_long, enter_short) {
            (true, false) => Some(Want::Long),
            (false, true) => Some(Want::Short),
            _ => None,
        };
        let long = size > 0.0;
        let short = size < 0.0;
        let leave = (long && (exit_long || want == Some(Want::Short)))
            || (short && (exit_short || want == Some(Want::Long)));
        if leave {
            if !within_rate(&mut trades, limits, now) {
                note(
                    &view,
                    last_closed,
                    "skipped",
                    "the trades-per-hour limit is reached".into(),
                    false,
                );
                continue;
            }
            let action = if long { "exit_long" } else { "exit_short" };
            // what is still working of the entry would fill after the exit
            cancel_working(&link, &mut working).await;
            let done = exit_position(&link, &spec.coin, spec.exit).await;
            note(
                &view,
                last_closed,
                action,
                done.as_ref()
                    .map_or_else(|e| e.clone(), |_| format!("{:?}", spec.exit)),
                done.is_ok(),
            );
            if done.is_ok() {
                trades.push_back(now);
                // a reverse enters once the exit has closed the position
                if let Some(w) = want {
                    let reverses = (long && w == Want::Short) || (short && w == Want::Long);
                    let blocked =
                        (w == Want::Long && exit_long) || (w == Want::Short && exit_short);
                    if reverses && !blocked {
                        pending = Some((w, last_closed));
                    }
                }
            }
            continue;
        }
        // flat with an entry still working: an exit of its side, or the other side's entry, ends it
        if let Some(w) = working.as_ref().map(|w| w.side) {
            let ends = (w == Want::Long && (exit_long || want == Some(Want::Short)))
                || (w == Want::Short && (exit_short || want == Some(Want::Long)));
            if ends {
                cancel_working(&link, &mut working).await;
            }
        }
        if let Some(w) = want {
            let same = (w == Want::Long && long) || (w == Want::Short && short);
            let blocked = (w == Want::Long && exit_long) || (w == Want::Short && exit_short);
            let in_flight = working.as_ref().is_some_and(|k| k.side == w);
            if !same && !blocked && !in_flight && size == 0.0 {
                cancel_working(&link, &mut working).await;
                working = act_entry(
                    &view,
                    &link,
                    &spec,
                    &settings,
                    &label,
                    w,
                    last_closed,
                    size,
                    &mut trades,
                    limits,
                    px,
                    now,
                )
                .await;
            }
        }
    }
}

/// An entry engine the strategy started and has not seen end.
#[derive(Debug, Clone, Copy)]
struct Working {
    mode: EntryMode,
    id: u32,
    side: Want,
}

/// Stops the strategy's entry engine if one is working (a finished one refuses: nothing to do).
async fn cancel_working(link: &DeskLink, working: &mut Option<Working>) {
    let Some(w) = working.take() else { return };
    let request = match w.mode {
        EntryMode::SmartMaker => ApiRequest::ChaseCancel { id: w.id },
        EntryMode::Scaled => ApiRequest::LadderCancel { id: w.id },
        EntryMode::Ioc => return,
    };
    let _ = link.request(request).await;
}

/// Whether another trade fits in the last hour.
fn within_rate(trades: &mut VecDeque<u64>, limits: Limits, now: u64) -> bool {
    while trades
        .front()
        .is_some_and(|t| now.saturating_sub(*t) >= 3_600_000)
    {
        trades.pop_front();
    }
    trades.len() < limits.max_trades_per_hour as usize
}

#[allow(clippy::too_many_arguments)]
async fn act_entry(
    view: &std::sync::Mutex<StrategyView>,
    link: &DeskLink,
    spec: &StartBody,
    settings: &kerf_script::Settings,
    label: &str,
    want: Want,
    bar_ms: u64,
    size: f64,
    trades: &mut VecDeque<u64>,
    limits: Limits,
    px: f64,
    now: u64,
) -> Option<Working> {
    let action = if want == Want::Long {
        "enter_long"
    } else {
        "enter_short"
    };
    if !within_rate(trades, limits, now) {
        note(
            view,
            bar_ms,
            "skipped",
            "the trades-per-hour limit is reached".into(),
            false,
        );
        return None;
    }
    let order_usd = lock(view).order_usd.unwrap_or(100.0);
    let usd = order_usd.min(limits.max_notional_usd);
    if size != 0.0 || usd < 10.0 {
        note(
            view,
            bar_ms,
            "skipped",
            "the position limit leaves no room for a $10 order".into(),
            false,
        );
        return None;
    }
    // the IOC's size is priced at the bar's close; the desk caps its price at the touch
    if spec.entry == EntryMode::Ioc && !(px.is_finite() && px > 0.0) {
        note(
            view,
            bar_ms,
            action,
            "no price to size the order".into(),
            false,
        );
        return None;
    }
    let order = EntryOrder {
        coin: &spec.coin,
        is_buy: want == Want::Long,
        usd,
        px,
        mode: spec.entry,
        max_position_usd: limits.max_notional_usd,
    };
    let done = enter_position(link, &order, settings, label).await;
    note(
        view,
        bar_ms,
        action,
        done.as_ref()
            .map_or_else(|e| e.clone(), |_| format!("${usd:.2} by {:?}", spec.entry)),
        done.is_ok(),
    );
    if done.is_ok() {
        trades.push_back(now);
    }
    let id = done.ok().and_then(|v| v["id"].as_u64())?;
    (spec.entry != EntryMode::Ioc).then_some(Working {
        mode: spec.entry,
        id: id as u32,
        side: want,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_are_all_required_and_bounded() {
        let ok = Limits {
            max_notional_usd: 50.0,
            max_trades_per_hour: 4,
            kill_on_drawdown_usd: 5.0,
        };
        assert!(ok.checked().is_ok());
        for bad in [
            Limits {
                max_notional_usd: 5.0,
                ..ok
            },
            Limits {
                max_notional_usd: f64::NAN,
                ..ok
            },
            Limits {
                max_trades_per_hour: 0,
                ..ok
            },
            Limits {
                max_trades_per_hour: 1_000,
                ..ok
            },
            Limits {
                kill_on_drawdown_usd: 0.0,
                ..ok
            },
        ] {
            assert!(bad.checked().is_err(), "{bad:?}");
        }
        let body: StartBody = serde_json::from_value(json!({
            "name": "x", "source": "", "coin": "BTC", "interval": "1m",
            "entry": "ioc", "exit": "flatten"
        }))
        .unwrap();
        assert!(body.limits.is_none());
    }

    #[test]
    fn the_hourly_trade_count_slides() {
        let limits = Limits {
            max_notional_usd: 50.0,
            max_trades_per_hour: 2,
            kill_on_drawdown_usd: 5.0,
        };
        let mut trades = VecDeque::from([0, 1_000]);
        assert!(!within_rate(&mut trades, limits, 2_000));
        assert!(within_rate(&mut trades, limits, 3_600_000));
        assert_eq!(trades.len(), 1);
    }

    #[test]
    fn pnl_follows_the_position_as_it_closes() {
        let mut p = PnlTrack::default();
        assert_eq!(p.update(1.0, 0.0), 0.0);
        assert_eq!(p.update(1.0, 4.0), 4.0);
        // half closed: half of the 4 is taken, the rest still open
        assert_eq!(p.update(0.5, 2.0), 4.0);
        assert_eq!(p.update(0.5, -1.0), 1.0);
        // closed at -1 on the half
        assert_eq!(p.update(0.0, 0.0), 1.0);
        // a flip takes all of it
        p.update(-2.0, 0.0);
        p.update(-2.0, 3.0);
        assert_eq!(p.update(1.0, 0.0), 4.0);
    }
}
