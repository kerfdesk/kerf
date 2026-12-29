// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Strategies the desk runs from a script, each started on purpose with three limits it cannot
//! pass: the largest position it may hold (USD), the trades it may make in an hour and the loss
//! from its best point at which it stops and closes its position. A strategy is evaluated once per
//! closed bar of its market (never on the forming bar) and acts only through the desk's engines:
//! Smart Maker, Scaled Entry or a capped IOC to enter, Chase Close or FLATTEN to leave. Nothing
//! it does bypasses the desk's own checks (the HIP-3 guard, the $10 minimum, reduce-only exits).
//!
//! A strategy is started in one of two modes. In **Trade** mode (the default, and the only mode
//! before 1.2.3) it places those orders itself. In **Propose** mode it places nothing: each order it
//! would have placed is a proposal on the desk's queue (`core_proposals_script.rs`, source `script`,
//! agent `script:<name>`), and a person confirms it on the desk page. What the bus does for an
//! agent's proposal it does for this one, because it is the same function. The strategy's position is
//! always the desk's real one (read every poll), so a proposal that was rejected, expired or refused
//! leaves it flat and an exit of nothing proposes nothing; the only beliefs of its own are the
//! proposals it has in flight, and those are re-read from the queue on every poll.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use hl_core::candles::Interval;
use hl_core::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex};

use crate::api::script_api::load_bars;
use crate::core::{ApiRequest, ProposalMethod, ScriptAsk, ScriptProposalOp, ScriptSize};
use crate::desks::DeskLink;

pub const MAX_STRATEGIES: usize = 4;
/// The history each evaluation runs over.
pub const EVAL_BARS: usize = 500;
const POLL_MS: u64 = 2_000;
/// A bar is evaluated this long after it closed (the exchange's candle is final by then).
const AFTER_CLOSE_MS: u64 = 2_000;
/// Evaluations in a row that could not read the history before the strategy stops.
const MAX_FAILURES: u32 = 30;
/// A strategy that ends with a close asks again this many times, a poll apart, while its position is still there.
const CLOSE_RETRIES: u32 = 4;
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

/// How a strategy acts on its signals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// It places its orders itself, within its three limits.
    #[default]
    Trade,
    /// Every order it would have placed is a proposal a person confirms on the desk page.
    Propose,
}

/// `POST /api/script/strategy/start`: a strategy and how it acts (Trade when the body names no mode).
#[derive(Debug, Clone, Deserialize)]
pub struct StartRequest {
    #[serde(flatten)]
    pub body: StartBody,
    #[serde(default)]
    pub mode: Mode,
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
    /// how hard a Smart Maker entry pushes for its fill; the script's `urgency` when not given,
    /// passive when neither says
    #[serde(default)]
    pub urgency: Option<hl_engines::urgency::Urgency>,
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
    /// passive, normal, urgent or now: the urgency of the Smart Maker entries
    pub urgency: &'static str,
    /// trade or propose
    pub mode: Mode,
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
    /// It is ending and its closing order is still being tried (Stop & flatten, the loss limit): for up to five polls
    /// the strategy is neither trading nor gone, and the page says "closing" where it said "running".
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub closing: bool,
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

/// Starts a strategy in Trade mode after checking the script runs on its market.
pub async fn start(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
) -> Result<Value, String> {
    start_as(strategies, link, body, Mode::Trade).await
}

/// Starts a strategy in the mode the page chose.
pub async fn start_as(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
    mode: Mode,
) -> Result<Value, String> {
    start_with_clock_as(strategies, link, body, mode, Arc::new(now_ms)).await
}

pub async fn start_with_clock(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
    clock: Clock,
) -> Result<Value, String> {
    start_with_clock_as(strategies, link, body, Mode::Trade, clock).await
}

/// What a proposal cannot say. The bus has a Smart Maker, a post-only limit and a Chase Exit: a
/// strategy whose orders are anything else does not start in Propose mode, and the words say why.
fn propose_problem(entry: EntryMode, exit: ExitMode) -> Option<String> {
    if entry != EntryMode::SmartMaker {
        return Some("Propose mode needs Smart Maker entries: a Scaled Entry or an IOC order cannot be a proposal (a proposal is a Smart Maker, a post-only limit or a Chase Exit). Pick Smart Maker, or run the strategy in Trade mode".into());
    }
    if exit != ExitMode::ChaseClose {
        return Some("Propose mode needs Chase Close exits: FLATTEN closes at market, which a proposal cannot ask for. Pick Chase Close (it is proposed as a Chase Exit, a passive close that never goes to market), or run the strategy in Trade mode".into());
    }
    None
}

pub async fn start_with_clock_as(
    strategies: &Strategies,
    link: DeskLink,
    body: StartBody,
    mode: Mode,
    clock: Clock,
) -> Result<Value, String> {
    if mode == Mode::Propose {
        if let Some(problem) = propose_problem(body.entry, body.exit) {
            return Err(problem);
        }
    }
    if body.urgency.is_some() && body.entry != EntryMode::SmartMaker {
        return Err(
            "urgency is a setting of Smart Maker entries: pick Smart Maker, or leave it out".into(),
        );
    }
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
    }
    if mode == Mode::Propose {
        // the bus has an exchange stop but no take-profit: it cannot be asked for
        if out.settings.take_profit_pct.is_some() {
            return Err("the script sets take_profit_pct: a proposal carries an exchange stop but no take-profit. Take it out of the script and let exit_long / exit_short close the trade, or run the strategy in Trade mode".into());
        }
        if out.settings.stop_loss_pct.is_some_and(|pct| pct >= 50.0) {
            return Err(
                "the script's stop_loss_pct is 50% or more: a proposal's stop is below 50%".into(),
            );
        }
    }
    // a position already there would count as the strategy's (its P&L, its loss limit, its side)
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
    // the form's urgency, else the script's own statement; a Smart Maker setting only
    let urgency = body
        .urgency
        .or_else(|| {
            out.settings
                .urgency
                .as_deref()
                .and_then(hl_engines::urgency::Urgency::parse)
        })
        .filter(|_| body.entry == EntryMode::SmartMaker);
    if mode == Mode::Propose && urgency == Some(hl_engines::urgency::Urgency::Now) {
        return Err("Propose mode cannot ask for urgency now: it is a market order, which a proposal cannot be. Pick passive, normal or urgent, or run the strategy in Trade mode".into());
    }
    let mut body = body;
    body.urgency = urgency;
    let view = Arc::new(std::sync::Mutex::new(StrategyView {
        id,
        name,
        coin: body.coin.clone(),
        interval: body.interval,
        entry: body.entry,
        exit: body.exit,
        limits,
        order_usd: body.order_usd.or(out.settings.order_usd),
        urgency: urgency.unwrap_or_default().name(),
        mode,
        status: "running".into(),
        reason: None,
        started_ms: now,
        // the bars closed before the start are history, not signals
        last_bar_ms: (now / iv) * iv - iv,
        evaluations: 0,
        pnl: 0.0,
        peak_pnl: 0.0,
        closing: false,
        position: 0.0,
        actions: VecDeque::new(),
    }));
    let (stop, stopped) = watch::channel(None);
    tokio::spawn(run(
        view.clone(),
        link,
        body,
        out.settings,
        stopped,
        clock,
        mode,
    ));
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
    if flatten && lock(&run.view).mode == Mode::Propose {
        return Err("a strategy in Propose mode places nothing itself, Stop & flatten included: stop it, then close the position with CHASE EXIT or FLATTEN on the desk".into());
    }
    if lock(&run.view).status == "running" {
        let _ = run.stop.send(Some(flatten));
    }
    let view = lock(&run.view).clone();
    serde_json::to_value(view).map_err(|e| e.to_string())
}

/// The strategies that run, as a refusal names them.
pub async fn running(strategies: &Strategies) -> Vec<String> {
    let list = strategies.lock().await;
    let views = list.iter().map(|s| lock(&s.view));
    views
        .filter(|v| v.status == "running")
        .map(|v| {
            format!(
                "strategy {} \u{ab}{}\u{bb} on {} (Stop on the Script page)",
                v.id, v.name, v.coin
            )
        })
        .collect()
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

/// What the fills of the strategy's market have settled on the desk (`ApiRequest::MarketResult`): what they closed,
/// the fees they paid, and the funding booked since the strategy started. And the position they left, which the desk's
/// summary shows only after its next read of the account, seconds later (`position_of`).
#[derive(Debug, Default, Clone, Copy, PartialEq)]
struct Settled {
    closed: f64,
    fees: f64,
    funding: f64,
    fills: u64,
    held: f64,
    /// nothing of the desk's is on its way to change `held`: an entry never goes out on a position that is not known
    known: bool,
}

async fn settled_of(link: &DeskLink, coin: &str, since_ms: u64) -> Result<Settled, String> {
    let answer = link
        .request(ApiRequest::MarketResult {
            coin: coin.to_string(),
            since_ms,
        })
        .await?;
    let usd = |key: &str| {
        answer[key]
            .as_f64()
            .filter(|v| v.is_finite())
            .unwrap_or(0.0)
    };
    Ok(Settled {
        closed: usd("closed_usd"),
        fees: usd("fees_usd"),
        funding: usd("funding_usd"),
        fills: answer["fills"].as_u64().unwrap_or(0),
        held: usd("held"),
        known: answer["held_settled"] == true && answer["held"].is_number(),
    })
}

/// The strategy's P&L: what the fills of its market closed since it started, less the fees they paid, with the
/// funding of the position, plus what the open position is worth now.
///
/// It was read from the position alone, every two seconds: the unrealized P&L of the last look, taken in the share
/// the position shrank by. A position closed between two looks - a stop, a fast market - left the result of the
/// look before it (often $0), and no fee was ever in it: a strategy that lost its limit several times over in
/// stopped trades and fees ran on.
#[derive(Debug, Default)]
struct PnlTrack {
    /// what the market had settled when the strategy looked first, before any order of its own (a strategy talks to
    /// one core: when the desk changes its mode, network or account that core ends and the strategy with it, so
    /// one count serves all of its run)
    base: Option<Settled>,
}

impl PnlTrack {
    fn update(&mut self, settled: Settled, upnl: f64) -> f64 {
        // the funding is asked for since the start already: its base is nothing
        let base = *self.base.get_or_insert(Settled {
            funding: 0.0,
            ..settled
        });
        (settled.closed - base.closed) - (settled.fees - base.fees)
            + (settled.funding - base.funding)
            + upnl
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

/// After the closing order of a strategy that is ending: is the position gone? The close is one IOC. It may be
/// refused, and in the move that hit a loss limit it may not fill, so the position is looked at a poll later and the
/// close is asked again while something is left. None: closed. Some: what is left after the last try, in words for
/// the person, who is the only one left to close it.
async fn left_open(link: &DeskLink, coin: &str, first: &Result<Value, String>) -> Option<String> {
    let mut why = first.as_ref().err().cloned().unwrap_or_default();
    for attempt in 0..=CLOSE_RETRIES {
        // a close that went out is given a poll to fill and to be seen; one that was refused at once (no position
        // on the market) is looked at now
        if attempt > 0 || first.is_ok() {
            tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
        }
        let size = match position_of(link, coin).await {
            Ok((size, _)) => size,
            Err(e) => {
                return Some(format!(
                "the desk stopped answering ({e}): look whether the position on {coin} is closed"
            ))
            }
        };
        if size == 0.0 {
            return None;
        }
        if attempt == CLOSE_RETRIES {
            let last = if why.is_empty() {
                String::new()
            } else {
                format!(" (the last answer: {why})")
            };
            return Some(format!(
                "the position is still open: {size} {coin} after {} tries to close it{last}. Close it by hand",
                CLOSE_RETRIES + 1
            ));
        }
        match exit_position(link, coin, ExitMode::Flatten).await {
            Ok(_) => why.clear(),
            Err(e) => why = e,
        }
    }
    None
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
    /// a Smart Maker entry's urgency (none: passive)
    urgency: Option<hl_engines::urgency::Urgency>,
}

async fn enter_position(
    link: &DeskLink,
    order: &EntryOrder<'_>,
    settings: &kerf_script::Settings,
    source: &str,
    // the desk's panic epoch as the strategy began to look at the bar: a CANCEL ALL pressed before the order reaches the
    // desk drops it (see `core_panic.rs`)
    decided_in: u64,
) -> Result<Value, String> {
    let EntryOrder {
        coin,
        is_buy,
        usd,
        px,
        mode,
        max_position_usd,
        urgency,
    } = *order;
    let bracket = (settings.stop_loss_pct.is_some() || settings.take_profit_pct.is_some())
        .then(|| json!({ "stop_pct": settings.stop_loss_pct, "tp_pct": settings.take_profit_pct }));
    match mode {
        EntryMode::SmartMaker => {
            let params = serde_json::from_value(json!({
                "coin": coin, "is_buy": is_buy, "usd": usd, "exchange_stop": bracket,
                "urgency": urgency,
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
            let order = crate::core::CopyOrderParams {
                coin: coin.to_string(),
                is_buy,
                reduce_sz: 0.0,
                open_sz: usd / px,
                slippage_bps: IOC_SLIPPAGE_BPS,
                max_order_usd: Some(usd * 1.05),
                max_position_usd: Some(max_position_usd * 1.05),
                source: source.to_string(),
            };
            let request = match bracket {
                // the stop goes to the exchange with the fill itself (see `core_strategy_stop.rs`)
                Some(cfg) => ApiRequest::StrategyEntry {
                    order,
                    stop: serde_json::from_value(cfg).map_err(|e| e.to_string())?,
                },
                None => ApiRequest::CopyOrder(order),
            };
            link.request_at(decided_in, request).await
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Want {
    Long,
    Short,
}

/// The stop of the strategy's last entry, looked at on every poll: what the desk did when it was refused is written in
/// the strategy's own actions, and a position the desk's one closing order did not close is closed again.
#[derive(Debug, Clone, Copy)]
struct StopWatch {
    id: u32,
    bar_ms: u64,
    told: bool,
}

async fn look_at_stop(
    link: &DeskLink,
    view: &std::sync::Mutex<StrategyView>,
    coin: &str,
    size: f64,
    watched: &mut Option<StopWatch>,
) {
    let Some(watch) = watched.as_mut() else {
        return;
    };
    let Ok(answer) = link
        .request(ApiRequest::StrategyStop { id: watch.id })
        .await
    else {
        return;
    };
    if answer["known"] != true {
        *watched = None;
        return;
    }
    if let Some(words) = answer["closing"].as_str() {
        if !watch.told {
            watch.told = true;
            note(view, watch.bar_ms, "stop", words.to_string(), false);
        } else if size != 0.0 {
            let _ = exit_position(link, coin, ExitMode::Flatten).await;
        } else {
            *watched = None;
        }
    } else if let (Some(why), false) = (answer["refused"].as_str(), watch.told) {
        watch.told = true;
        let text = format!("the exchange refused the stop ({why}): the position has none");
        note(view, watch.bar_ms, "stop", text, false);
    }
}

async fn run(
    view: Arc<std::sync::Mutex<StrategyView>>,
    link: DeskLink,
    spec: StartBody,
    settings: kerf_script::Settings,
    mut stopped: watch::Receiver<Option<bool>>,
    clock: Clock,
    mode: Mode,
) {
    let iv = spec.interval.ms();
    let (id, limits) = {
        let v = lock(&view);
        (v.id, v.limits)
    };
    let label = format!("strategy {id} {}", spec.name.trim());
    let mut pnl = PnlTrack::default();
    // this machine's clock, not the strategy's (a test moves that one): the desk reads its funding since then
    let started_ms = now_ms();
    let mut failures = 0u32;
    let mut pending: Option<(Want, u64, u64)> = None;
    // a bar that waits a poll for its position to be known, and the desk's panic epoch it was first decided in
    let mut waiting: Option<(u64, u64)> = None;
    let mut trades: VecDeque<u64> = VecDeque::new();
    let mut last_px = f64::NAN;
    // a Smart Maker or Scaled Entry of the strategy still working: never two at once
    let mut working: Option<Working> = None;
    let mut stop_watch: Option<StopWatch> = None;
    // Propose mode only: this strategy never places an order, so the only things it can have in
    // flight are proposals, and they are looked at again on every poll
    let proposing = mode == Mode::Propose;
    let mut closing: Option<AskRef> = None;
    // the last evaluation's signal and numbers, as the person reads them in a proposal
    let mut evidence = String::new();
    let finish = |status: &str, reason: String| {
        let mut v = lock(&view);
        v.status = status.to_string();
        v.reason = Some(reason);
        v.closing = false;
    };
    loop {
        tokio::select! {
            changed = stopped.changed() => {
                // a strategy that proposes closes nothing itself, whatever it was told
                let flatten = changed.ok().and(*stopped.borrow()).unwrap_or(false) && !proposing;
                cancel_working(&link, &mut working).await;
                leave_no_ask(&link, proposing, &mut working, &mut closing).await;
                let mut left = None;
                if flatten {
                    let done = exit_position(&link, &spec.coin, ExitMode::Flatten).await;
                    note(&view, 0, "flatten", done.as_ref().map_or_else(|e| e.clone(), |_| "closing the position".into()), done.is_ok());
                    // "flattened" is said of a position that is gone, not of an order that was sent
                    lock(&view).closing = true;
                    left = left_open(&link, &spec.coin, &done).await;
                    if let Some(left) = &left {
                        note(&view, 0, "flatten", left.clone(), false);
                    }
                }
                finish("stopped", match (flatten, left) {
                    (true, None) => "stopped and flattened".into(),
                    (true, Some(left)) => format!("stopped; {left}"),
                    (false, _) => "stopped".into(),
                });
                return;
            }
            _ = tokio::time::sleep(Duration::from_millis(POLL_MS)) => {}
        }
        let now = clock();
        // the loss limit is watched all the time, not only at bar closes
        let (size, upnl) = match position_of(&link, &spec.coin).await {
            Ok(p) => p,
            Err(e) => {
                leave_nothing(&link, proposing, &mut working, &mut closing).await;
                finish("failed", format!("the desk stopped answering: {e}"));
                return;
            }
        };
        let settled = match settled_of(&link, &spec.coin, started_ms).await {
            Ok(settled) => settled,
            Err(e) => {
                leave_nothing(&link, proposing, &mut working, &mut closing).await;
                finish("failed", format!("the desk stopped answering: {e}"));
                return;
            }
        };
        let current = pnl.update(settled, upnl);
        let (peak, drawdown) = {
            let mut v = lock(&view);
            v.pnl = current;
            v.peak_pnl = v.peak_pnl.max(current);
            v.position = size;
            (v.peak_pnl, v.peak_pnl - current)
        };
        if drawdown >= limits.kill_on_drawdown_usd {
            cancel_working(&link, &mut working).await;
            if proposing {
                // nothing is closed without a person: the loss limit stops the strategy and asks
                // for the exit, with the longest time a proposal may wait
                leave_no_ask(&link, proposing, &mut working, &mut closing).await;
                let asked = if size == 0.0 {
                    Err("it holds no position".to_string())
                } else {
                    let reason = format!(
                        "loss limit: down ${drawdown:.2} from its best (${peak:.2}), the limit is ${:.2}. The strategy has stopped; this closes its position",
                        limits.kill_on_drawdown_usd
                    );
                    let name = label_name(&view);
                    ask_exit(
                        &link,
                        &name,
                        &spec.coin,
                        size,
                        reason,
                        Some(crate::core::MAX_PROPOSAL_TTL_S),
                    )
                    .await
                };
                note(
                    &view,
                    0,
                    "kill",
                    match &asked {
                        Ok(answer) => format!(
                            "down ${drawdown:.2} from its best (${peak:.2}): stopped. Proposed a Chase Exit of the whole position ({}): confirm it on the desk to close",
                            answer["id"].as_str().unwrap_or("?")
                        ),
                        Err(e) => format!(
                            "down ${drawdown:.2} from its best (${peak:.2}): stopped, no exit proposed ({e}); the position stays until you close it"
                        ),
                    },
                    asked.is_ok(),
                );
                tracing::warn!("{label} hit its loss limit and was stopped");
                finish(
                    "killed",
                    format!(
                        "lost ${drawdown:.2} from its best, the limit is ${:.2}. It places nothing itself: the position stays until you confirm the proposed exit or close it",
                        limits.kill_on_drawdown_usd
                    ),
                );
                return;
            }
            let done = exit_position(&link, &spec.coin, ExitMode::Flatten).await;
            note(
                &view,
                0,
                "kill",
                format!("down ${drawdown:.2} from its best (${peak:.2}): flattening"),
                done.is_ok(),
            );
            tracing::warn!("{label} hit its loss limit and was stopped");
            // the loss limit is there to end the loss: the strategy does not leave before its position is gone, or
            // before it has said that it is not
            lock(&view).closing = true;
            let left = left_open(&link, &spec.coin, &done).await;
            if let Some(left) = &left {
                note(&view, 0, "kill", left.clone(), false);
                tracing::warn!("{label}: {left}");
            }
            finish(
                "killed",
                format!(
                    "lost ${drawdown:.2} from its best, the limit is ${:.2}{}",
                    limits.kill_on_drawdown_usd,
                    left.map(|left| format!("; {left}")).unwrap_or_default()
                ),
            );
            return;
        }
        if proposing {
            reconcile(&link, &view, &mut working, &mut closing).await;
        }
        look_at_stop(&link, &view, &spec.coin, size, &mut stop_watch).await;
        // a reverse: the entry waits until the exit has closed the position, and for no longer than a bar: then it is
        // the next bar that decides
        if let Some((want, bar_ms, decided_in)) = pending {
            if now > bar_ms + 2 * iv {
                pending = None;
                note(
                    &view,
                    bar_ms,
                    "skipped",
                    "the reverse's exit did not finish within a bar".into(),
                    false,
                );
            } else if size == 0.0 && settled.held == 0.0 && settled.known {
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
                    decided_in,
                    size,
                    &mut trades,
                    limits,
                    last_px,
                    now,
                    proposing.then_some(evidence.as_str()),
                    &mut stop_watch,
                )
                .await;
                // the position read above is no longer the position
                continue;
            }
        }
        let closed_open = (now / iv) * iv;
        let last_closed = closed_open.saturating_sub(iv);
        let due = last_closed > lock(&view).last_bar_ms && now >= closed_open + AFTER_CLOSE_MS;
        if !due {
            continue;
        }
        // whatever is decided on this bar is decided from here on: the read of the bars may be slow, and a CANCEL ALL, a
        // FLATTEN ALL or a Stop pressed during it comes before the decision
        let decided_in = match waiting {
            Some((bar, epoch)) if bar == last_closed => epoch,
            Some((bar, _)) => {
                waiting = None;
                let why = "the position was not known before the next bar closed";
                note(&view, bar, "skipped", why.into(), false);
                link.epoch()
            }
            None => link.epoch(),
        };
        let loaded = match load_bars(&link, &spec.coin, spec.interval, EVAL_BARS, now).await {
            Ok(l) => l.closed_only(),
            Err(e) => {
                failures += 1;
                if failures >= MAX_FAILURES {
                    leave_nothing(&link, proposing, &mut working, &mut closing).await;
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
                    leave_nothing(&link, proposing, &mut working, &mut closing).await;
                    finish("failed", "the script stopped unexpectedly".into());
                    return;
                }
            };
        // an entry may have filled while the bars were read: the bar is decided on the position there is now. A desk that
        // does not say it gets no order, and the bar stays for the next look
        let Ok(settled) = settled_of(&link, &spec.coin, started_ms).await else {
            continue;
        };
        let size = settled.held;
        // stopped meanwhile: the head of the loop hears it, and nothing is placed on this bar
        if stopped.has_changed().unwrap_or(true) {
            continue;
        }
        let decided = || {
            let mut v = lock(&view);
            v.last_bar_ms = last_closed;
            v.evaluations += 1;
        };
        if let Some(e) = out.error {
            decided();
            leave_nothing(&link, proposing, &mut working, &mut closing).await;
            finish("failed", format!("the script failed on a new bar: {e}"));
            return;
        }
        let i = out.bars.saturating_sub(1);
        if proposing {
            evidence = evidence_of(&out.plots, i, px, last_closed, spec.interval);
        }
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
        // an entry still working: an exit of its side, or the other side's entry, ends it. Flat, as far as the desk
        // knows: what it fills before the cancel arrives, or an order on its way, is seen on the next look, and the bar
        // is decided there
        let ends = working.as_ref().is_some_and(|w| match w.side {
            Want::Long => exit_long || want == Some(Want::Short),
            Want::Short => exit_short || want == Some(Want::Long),
        });
        let asks = want.is_some() || exit_long || exit_short;
        if size == 0.0 && (ends || (asks && !settled.known)) {
            if ends {
                cancel_working(&link, &mut working).await;
            }
            waiting = Some((last_closed, decided_in));
            continue;
        }
        waiting = None;
        decided();
        let leave = (long && (exit_long || want == Some(Want::Short)))
            || (short && (exit_short || want == Some(Want::Long)));
        if leave {
            if closing.is_some() {
                // an exit is waiting for a person or working: it is not asked again on top of itself
                note(
                    &view,
                    last_closed,
                    "skipped",
                    "an exit it asked for is still waiting or working".into(),
                    false,
                );
                continue;
            }
            // the trades-an-hour limit holds back what opens (`act_entry`), never what closes: an exit that was
            // skipped here was not asked again, and the position stayed. The exit still counts as a trade of the hour
            let action = if long { "exit_long" } else { "exit_short" };
            // what is still working of the entry would fill after the exit
            cancel_working(&link, &mut working).await;
            let done = if proposing {
                let reason = ask_reason(action, &spec, &evidence);
                ask_exit(&link, &label_name(&view), &spec.coin, size, reason, None).await
            } else {
                exit_position(&link, &spec.coin, spec.exit).await
            };
            note(
                &view,
                last_closed,
                action,
                match &done {
                    Err(e) => e.clone(),
                    Ok(answer) if proposing => {
                        proposed_words("a Chase Exit of the whole position", answer)
                    }
                    Ok(_) => format!("{:?}", spec.exit),
                },
                done.is_ok(),
            );
            if let (true, Ok(answer)) = (proposing, &done) {
                closing = AskRef::of(answer, label_name(&view), last_closed, action);
            }
            if done.is_ok() {
                trades.push_back(now);
            }
            // a reverse enters once the exit has closed the position. An exit refused while the size is not certain may
            // mean that the position is gone already (closed elsewhere, its fill lost): it enters once that is known
            if done.is_ok() || (!proposing && !settled.known) {
                if let Some(w) = want {
                    let reverses = (long && w == Want::Short) || (short && w == Want::Long);
                    let blocked =
                        (w == Want::Long && exit_long) || (w == Want::Short && exit_short);
                    if reverses && !blocked {
                        pending = Some((w, last_closed, decided_in));
                    }
                }
            }
            continue;
        }
        if ends {
            cancel_working(&link, &mut working).await;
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
                    decided_in,
                    size,
                    &mut trades,
                    limits,
                    px,
                    now,
                    proposing.then_some(evidence.as_str()),
                    &mut stop_watch,
                )
                .await;
            }
        }
    }
}

/// An entry engine the strategy started and has not seen end. In Propose mode the entry is a
/// proposal first (`proposal`) and an engine only once a person has confirmed it.
#[derive(Debug, Clone)]
struct Working {
    mode: EntryMode,
    id: u32,
    side: Want,
    proposal: Option<AskRef>,
}

/// Stops the strategy's entry engine if one is working (a finished one refuses: nothing to do).
/// In Propose mode a proposal still waiting is taken back, and the task of one a person confirmed
/// meanwhile is cancelled like any other.
async fn cancel_working(link: &DeskLink, working: &mut Option<Working>) {
    let Some(w) = working.take() else { return };
    if let Some(ask) = &w.proposal {
        if let Some(task) = withdraw(link, ask, "the strategy no longer wants it").await {
            let _ = link.request(ApiRequest::ChaseCancel { id: task }).await;
        }
        return;
    }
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
    // the desk's panic epoch the entry was decided in
    decided_in: u64,
    size: f64,
    trades: &mut VecDeque<u64>,
    limits: Limits,
    px: f64,
    now: u64,
    // Propose mode: the evidence the proposal carries (None: place the order)
    asking: Option<&str>,
    stop_watch: &mut Option<StopWatch>,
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
        urgency: spec.urgency,
    };
    let done = match asking {
        None => enter_position(link, &order, settings, label, decided_in).await,
        Some(evidence) => {
            let reason = ask_reason(action, spec, evidence);
            ask_entry(
                link,
                &label_name(view),
                &order,
                settings,
                reason,
                decided_in,
            )
            .await
        }
    };
    note(
        view,
        bar_ms,
        action,
        match &done {
            Err(e) => e.clone(),
            Ok(answer) if asking.is_some() => {
                proposed_words(&format!("${usd:.2} by Smart Maker"), answer)
            }
            Ok(_) => format!("${usd:.2} by {:?}", spec.entry),
        },
        done.is_ok(),
    );
    if done.is_ok() {
        trades.push_back(now);
    }
    if asking.is_some() {
        // a proposal waits (or a PAPER desk confirmed it at once): its fate is read on the next polls
        let ask = AskRef::of(&done.ok()?, label_name(view), bar_ms, action)?;
        return Some(Working {
            mode: spec.entry,
            id: ask.task.unwrap_or(0),
            side: want,
            proposal: Some(ask),
        });
    }
    let answer = done.ok()?;
    // the stop of an engine's entry has the engine's own number
    let stop = answer["stop"].as_u64().or_else(|| answer["id"].as_u64());
    *stop_watch = stop.map(|id| StopWatch {
        id: id as u32,
        bar_ms,
        told: false,
    });
    // the desk learns at once that nobody but the strategy looks after this stop
    if let Some(id) = stop {
        let _ = link
            .request(ApiRequest::StrategyStop { id: id as u32 })
            .await;
    }
    let id = answer["id"].as_u64()?;
    (spec.entry != EntryMode::Ioc).then_some(Working {
        mode: spec.entry,
        id: id as u32,
        side: want,
        proposal: None,
    })
}

// ---- Propose mode: what a strategy asks the queue, and how it follows what became of it

/// A proposal this strategy made and has not seen the end of.
#[derive(Debug, Clone)]
struct AskRef {
    /// the strategy's name: the agent the queue files it under
    name: String,
    id: String,
    /// the closed bar that asked for it
    bar_ms: u64,
    action: &'static str,
    /// the desk's task, once a person confirmed it
    task: Option<u32>,
}

impl AskRef {
    /// The proposal an answer of the queue names (None when it does not name one).
    fn of(answer: &Value, name: String, bar_ms: u64, action: &'static str) -> Option<AskRef> {
        Some(AskRef {
            name,
            id: answer["id"].as_str()?.to_string(),
            bar_ms,
            action,
            task: answer["task_id"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok()),
        })
    }
}

/// What the queue says became of a proposal.
enum Fate {
    /// still waiting for a person (or the queue cannot say right now: ask again next poll)
    Waiting,
    /// a person confirmed it and the desk started it; `active`: the task still works
    Started { task: Option<u32>, active: bool },
    /// it ended without an order: the action word and the queue's own words
    Ended(&'static str, String),
}

fn label_name(view: &std::sync::Mutex<StrategyView>) -> String {
    lock(view).name.clone()
}

/// The words a person reads as the reason of a proposal: which signal, on which bar, and the numbers.
fn ask_reason(action: &str, spec: &StartBody, evidence: &str) -> String {
    let n = spec.name.trim();
    format!("{n}: {action} on the {evidence}")
}

/// The signal's numbers: the bar and its close, and the last value of what the script plots.
fn evidence_of(
    plots: &[kerf_script::Plot],
    i: usize,
    px: f64,
    bar_ms: u64,
    interval: Interval,
) -> String {
    let closed_at = crate::core::utc_iso(bar_ms + interval.ms());
    let mut text = format!(
        "{interval} bar that closed {} UTC: close {px}",
        closed_at[..16].replace('T', " ")
    );
    for plot in plots
        .iter()
        .filter(|p| {
            matches!(
                p.kind,
                kerf_script::PlotKind::Line | kerf_script::PlotKind::Histogram
            )
        })
        .filter_map(|p| {
            p.values
                .get(i)
                .filter(|v| v.is_finite())
                .map(|v| (&p.name, *v))
        })
        .take(4)
    {
        text.push_str(&format!(", {} {:.4}", plot.0, plot.1));
    }
    text
}

/// What a note says of a proposal that was taken: waiting for a person, or already confirmed (a PAPER
/// desk with the auto-confirm on).
fn proposed_words(what: &str, answer: &Value) -> String {
    let id = answer["id"].as_str().unwrap_or("?");
    if answer["status"] == "executed" {
        format!("proposed {what} ({id}), confirmed at once by the PAPER auto-confirm")
    } else {
        format!("proposed {what} ({id}), waiting for a person")
    }
}

/// A Smart Maker entry as a proposal, with the script's stop-loss as the exchange stop it carries.
async fn ask_entry(
    link: &DeskLink,
    name: &str,
    order: &EntryOrder<'_>,
    settings: &kerf_script::Settings,
    reason: String,
    // as for an order: a CANCEL ALL pressed since drops the proposal
    decided_in: u64,
) -> Result<Value, String> {
    let ask = ScriptAsk {
        name: name.to_string(),
        coin: order.coin.to_string(),
        is_buy: order.is_buy,
        size: ScriptSize::Usd(order.usd),
        method: ProposalMethod::SmartMaker,
        stop_pct: settings.stop_loss_pct,
        urgency: order.urgency,
        reason,
        ttl_s: None,
    };
    link.request_at(
        decided_in,
        ApiRequest::ScriptProposal(ScriptProposalOp::Propose(ask)),
    )
    .await
}

/// A Chase Exit of the whole position as a proposal (`size` is the position, negative short: a
/// short is closed with a buy).
async fn ask_exit(
    link: &DeskLink,
    name: &str,
    coin: &str,
    size: f64,
    reason: String,
    ttl_s: Option<u64>,
) -> Result<Value, String> {
    let decided_in = link.epoch();
    let ask = ScriptAsk {
        name: name.to_string(),
        coin: coin.to_string(),
        is_buy: size < 0.0,
        size: ScriptSize::WholePosition,
        method: ProposalMethod::ChaseExit,
        stop_pct: None,
        reason,
        ttl_s,
        urgency: None,
    };
    link.request_at(
        decided_in,
        ApiRequest::ScriptProposal(ScriptProposalOp::Propose(ask)),
    )
    .await
}

/// Takes back a proposal that still waits. What comes back is the task of one a person had already
/// confirmed and that still works (the caller may cancel it).
async fn withdraw(link: &DeskLink, ask: &AskRef, why: &str) -> Option<u32> {
    let answer = link
        .request(ApiRequest::ScriptProposal(ScriptProposalOp::Withdraw {
            name: ask.name.clone(),
            id: ask.id.clone(),
            why: why.to_string(),
        }))
        .await
        .ok()?;
    if answer["status"] == "executed" && answer["task_active"] == true {
        return answer["task_id"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok());
    }
    None
}

async fn fate(link: &DeskLink, ask: &AskRef) -> Fate {
    let answer = link
        .request(ApiRequest::ScriptProposal(ScriptProposalOp::Status {
            name: ask.name.clone(),
            id: ask.id.clone(),
        }))
        .await;
    let answer = match answer {
        Ok(answer) => answer,
        // the desk does not know it any more: whatever it was, it is not waiting
        Err(e) if e.starts_with(crate::core::NO_SUCH_PROPOSAL) => {
            return Fate::Ended("cancelled", "the desk no longer holds it".into())
        }
        // the queue cannot say now: keep what is known and ask again
        Err(_) => return Fate::Waiting,
    };
    match answer["status"].as_str() {
        Some("pending") => Fate::Waiting,
        Some("executed") => Fate::Started {
            task: answer["task_id"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok()),
            active: answer["task_active"] == true,
        },
        other => {
            let word = match other {
                Some("rejected") => "rejected",
                Some("expired") => "expired",
                Some("failed") => "refused",
                _ => "cancelled",
            };
            Fate::Ended(
                word,
                answer["status_reason"]
                    .as_str()
                    .unwrap_or("it ended")
                    .to_string(),
            )
        }
    }
}

/// Propose mode, on every poll: the proposals the strategy has in flight are read from the queue
/// and what it believes follows. Confirmed and started: the order works (an entry becomes the
/// working entry it would have been); rejected, expired, cancelled or refused: it never happened,
/// the strategy holds nothing and will ask again on a later signal; a task that ended is forgotten.
async fn reconcile(
    link: &DeskLink,
    view: &std::sync::Mutex<StrategyView>,
    working: &mut Option<Working>,
    closing: &mut Option<AskRef>,
) {
    if let Some(ask) = working.as_ref().and_then(|w| w.proposal.clone()) {
        match fate(link, &ask).await {
            Fate::Waiting => {}
            Fate::Started { task, active } => {
                if ask.task.is_none() {
                    note(
                        view,
                        ask.bar_ms,
                        "confirmed",
                        format!(
                            "{} {} confirmed: its Smart Maker is working",
                            ask.action, ask.id
                        ),
                        true,
                    );
                }
                match working.as_mut().filter(|_| active) {
                    Some(w) => {
                        w.id = task.unwrap_or(0);
                        w.proposal = Some(AskRef { task, ..ask });
                    }
                    // it filled or ended: the position says which, and nothing is in flight
                    None => *working = None,
                }
            }
            Fate::Ended(word, why) => {
                note(
                    view,
                    ask.bar_ms,
                    word,
                    format!("{} {}: {why}", ask.action, ask.id),
                    false,
                );
                *working = None;
            }
        }
    }
    if let Some(ask) = closing.clone() {
        match fate(link, &ask).await {
            Fate::Waiting => {}
            Fate::Started { task, active } => {
                if ask.task.is_none() {
                    note(
                        view,
                        ask.bar_ms,
                        "confirmed",
                        format!(
                            "{} {} confirmed: its Chase Exit is working",
                            ask.action, ask.id
                        ),
                        true,
                    );
                }
                *closing = active.then_some(AskRef { task, ..ask });
            }
            Fate::Ended(word, why) => {
                note(
                    view,
                    ask.bar_ms,
                    word,
                    format!("{} {}: {why}", ask.action, ask.id),
                    false,
                );
                *closing = None;
            }
        }
    }
}

/// Propose mode, however the strategy ends: nothing it asked for is left waiting, and an entry a
/// person confirmed stops working. (Trade mode has no proposals to take back.)
async fn leave_no_ask(
    link: &DeskLink,
    proposing: bool,
    working: &mut Option<Working>,
    closing: &mut Option<AskRef>,
) {
    if !proposing {
        return;
    }
    cancel_working(link, working).await;
    if let Some(ask) = closing.take() {
        withdraw(link, &ask, "the strategy ended").await;
    }
}

/// A strategy that ends by itself (`failed`) leaves no entry working, as one that is stopped or killed does: nobody
/// watches that order any more, and the next bar would not take it off. Its position and the position's stop stay: a
/// failure is no reason to close.
async fn leave_nothing(
    link: &DeskLink,
    proposing: bool,
    working: &mut Option<Working>,
    closing: &mut Option<AskRef>,
) {
    cancel_working(link, working).await;
    leave_no_ask(link, proposing, working, closing).await;
}

/// A strategy that is listed as running and does nothing.
#[cfg(test)]
pub(crate) async fn list_running(strategies: &Strategies, name: &str, coin: &str) {
    let limits = Limits {
        max_notional_usd: 100.0,
        max_trades_per_hour: 1,
        kill_on_drawdown_usd: 10.0,
    };
    let view = StrategyView {
        id: 1,
        name: name.into(),
        coin: coin.into(),
        interval: Interval::M1,
        entry: EntryMode::Ioc,
        exit: ExitMode::Flatten,
        limits,
        order_usd: None,
        urgency: "passive",
        mode: Mode::Trade,
        status: "running".into(),
        reason: None,
        started_ms: 0,
        last_bar_ms: 0,
        evaluations: 0,
        pnl: 0.0,
        peak_pnl: 0.0,
        closing: false,
        position: 0.0,
        actions: VecDeque::new(),
    };
    strategies.lock().await.push(StrategyRun {
        view: Arc::new(std::sync::Mutex::new(view)),
        stop: watch::channel(None).0,
    });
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

    /// (the audit of 23.12) The loss limit counts what the market's fills closed and paid, not the unrealized P&L of
    /// the look before. A long of 1 is opened for a $9 fee and stopped out $40 lower between two looks: the position
    /// the strategy saw last was worth $0.
    #[test]
    fn pnl_is_what_the_fills_closed_less_their_fees_plus_what_is_open() {
        let at = |closed: f64, fees: f64, fills: u64| Settled {
            closed,
            fees,
            fills,
            ..Settled::default()
        };
        let mut p = PnlTrack::default();
        // the market had a history before the strategy: it is not the strategy's
        assert_eq!(p.update(at(120.0, 30.0, 7), 0.0), 0.0);
        // its entry: a fee and nothing closed
        assert_eq!(p.update(at(120.0, 39.0, 8), 0.0), -9.0);
        assert_eq!(p.update(at(120.0, 39.0, 8), 4.0), -5.0);
        // stopped out between two looks: the fill closed -$40 and paid $9, nothing is open
        let after = p.update(at(80.0, 48.0, 9), 0.0);
        println!("PPV_REACHED after a stop between two looks: {after}");
        assert_eq!(after, -58.0);
        // a flip: the fill closes the long and opens the short
        let mut p = PnlTrack::default();
        p.update(at(0.0, 0.0, 0), 0.0);
        p.update(at(0.0, 1.0, 1), 3.0);
        assert_eq!(p.update(at(3.0, 2.0, 2), -0.5), 0.5);
        // funding of the position since the start
        let paid = Settled {
            funding: -0.25,
            ..at(3.0, 2.0, 2)
        };
        assert_eq!(p.update(paid, -0.5), 0.25);
    }
}
