// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF's own sample bot (v1.3.1, Connect a bot: "I have no bot yet"). A child module of `hl_compat`.
//!
//! `POST /api/bots/sample` makes one PAPER bot, `quoter-eth`, and a task of the desk that trades through it the way
//! another program's bot does: over HTTP at `http://127.0.0.1:<port>/hl/<token>`, with no header of a web page.
//! Nothing of it goes round the door: its limits, its bucket, its journal and the PAPER sandbox of a LIVE desk are
//! those of any bot, so what a person watches is what their own bot will meet.
//!
//! * PAPER only, on a LIVE desk too. The token is a PAPER one, and the routes that would change that say no for this
//!   bot ([`keeps`]): a move to LIVE or REPLAY, Chaos, other markets, a new token, another name. And the task does
//!   not take the routes' word for it: before each round it looks at its bot, and a bot that is not the PAPER bot it
//!   made (the bots' file changed by hand) gets no further request of it, no order and no exit.
//! * One on a desk. A second press while it runs answers with the same bot; after its end the same bot is used again.
//!   The desk knows its sample by the bot's number and the moment it was made, which nothing changes
//!   (`bot-sample.json` beside the bots' file keeps the two and the market): not by its name, its world or its
//!   markets, which are what the routes guard for it.
//! * It takes nobody's market and keeps nobody from theirs: it does not start while a PAPER bot has its market (a
//!   list that names it, or a bot with no list that is on it now: the rule the bots themselves are held to), and
//!   it ends and leaves the list when a person makes a PAPER bot that would trade it ([`gives_way`]).
//! * Beside a person on its market it bows out. The desk lets no bot open where the account holds a position that is
//!   not the bot's (`core_bot_ledger.rs`, `outside`): the sample does not start there, and when a person begins to
//!   trade its market in the middle of a run, the run ends after three rounds of that answer, its own position closed.
//!   It tells that answer by the rule the refusal names ([`crate::bot_wall::rules_in`]), not by its words.
//! * The token lives in the task and nowhere else: it is in no answer, no file and no line of a journal, and no error
//!   of the HTTP client (which names the address it asked) is written down or passed on.
//! * Never by itself: a restart of the desk starts no task. The bot stays in the list, marked, until a person asks.
//! * It ends after ten minutes, or when a person stops it. Its own end is a person's Stop and close (`kerfStop` with
//!   `flatten`) in the bot's world: the bot's orders and the bot's share of the position, nobody else's.
//! * The door's rule on web pages is not touched: the task is a local program, and a page that had the token would
//!   be refused as with any other.

use super::*;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// The sample bot's name in the list (the page marks it `sample` beside the name).
pub(super) const NAME: &str = "quoter-eth";
/// Its one market.
const COIN: &str = "ETH";
/// How long it trades before it stops by itself.
const RUN_MS: u64 = 10 * 60_000;
/// One round of quotes this often.
const TICK: Duration = Duration::from_secs(3);
/// What one quote is worth, USD.
const QUOTE_USD: f64 = 50.0;
/// How many quotes of one side it lets fill before that side stays out.
const SIDES_FULL: f64 = 3.0;
/// Its limits: the wall holds it as it holds any bot.
const MAX_ORDER_USD: f64 = 100.0;
const MAX_POSITION_USD: f64 = 300.0;
const MAX_DAY_LOSS_USD: f64 = 50.0;
/// How long the end of a run waits for the desk to confirm that the orders are off and the position is closed.
const CLOSE_WAIT: Duration = Duration::from_secs(60);
/// Rounds in a row with no answer of the door before the run ends.
const MISSES: u32 = 10;
/// Rounds in a row in which the desk kept it off its market before the run ends.
const ROUNDS_BESIDE: u32 = 3;
/// Why such a run ends, in the journal.
const BESIDE: &str = "the desk keeps it off its market, where somebody else holds a position or traded, and a bot opens nothing beside that";
/// Why a run ends when its bot is not what this module made.
const CHANGED: &str = "the sample bot stops and sends nothing more, no order and no exit: it is not the PAPER bot KERF made (its world, Chaos or its markets were changed). Look at its card: Stop and close there takes off what it has";
/// The file beside the bots' own that keeps which bot is the sample.
const FILE: &str = "bot-sample.json";

/// How long a new start waits for the run a person's Stop has ended before it takes that run off by force.
const LEAVE_WAIT: Duration = Duration::from_secs(10);

/// Which bot of the desk is the sample, kept between runs of the desk: its number and the moment it was made. The
/// two together name one bot for ever: a number is given again after a restart of the desk, the moment is not, and no
/// route changes either.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Kept {
    id: u32,
    /// `created_ms` of the bot; a note without it names no bot
    #[serde(default)]
    made_ms: u64,
    coin: String,
}

/// A run of the sample bot.
struct Run {
    id: u32,
    ends_ms: u64,
    done: Arc<AtomicBool>,
    /// it trades no more and is closing what it has: over, though not done yet
    ending: Arc<AtomicBool>,
    /// wakes it between two rounds, to end at once
    leave: Arc<tokio::sync::Notify>,
    task: tokio::task::AbortHandle,
    #[cfg(test)]
    token: String,
}

/// What this process knows of one desk's sample bot.
#[derive(Default)]
struct Desk {
    read: bool,
    kept: Option<Kept>,
    run: Option<Run>,
}

/// By the desk's folder: several desks live in one process only in tests.
fn desks() -> &'static Mutex<HashMap<PathBuf, Desk>> {
    static DESKS: OnceLock<Mutex<HashMap<PathBuf, Desk>>> = OnceLock::new();
    DESKS.get_or_init(Default::default)
}

fn dir_of(state: &Shared) -> Option<PathBuf> {
    state.cfg.read().ok().map(|c| c.dir())
}

/// The desk's record, its file read once.
fn with_desk<R>(dir: &std::path::Path, f: impl FnOnce(&mut Desk) -> R) -> Option<R> {
    let mut all = desks().lock().ok()?;
    let desk = all.entry(dir.to_path_buf()).or_default();
    if !desk.read {
        desk.read = true;
        desk.kept = std::fs::read(dir.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    }
    Some(f(desk))
}

/// Is this grant the bot this module made? By its number and the moment it was made, and by nothing a person or a
/// file can change: what the sample must stay ([`as_made`]) is guarded *because* this says it is the sample.
fn ours(grant: &BotGrant, kept: &Kept) -> bool {
    grant.id == kept.id && kept.made_ms != 0 && grant.created_ms == kept.made_ms
}

/// Is the bot still as this module made it: a PAPER bot without Chaos on its one market?
fn as_made(grant: &BotGrant, coin: &str) -> bool {
    grant.mode == BotMode::Paper && !grant.chaos && grant.coins.len() == 1 && grant.coins[0] == coin
}

/// The desk's sample bot, if it has one still.
fn sample_of(state: &Shared) -> Option<(PathBuf, Kept, BotGrant)> {
    let dir = dir_of(state)?;
    let kept = with_desk(&dir, |d| d.kept.clone())??;
    let grant = state.bots.list().into_iter().find(|g| ours(g, &kept))?;
    Some((dir, kept, grant))
}

/// `sample` of a row of `/api/bots/state`: its market, when its run ends and whether it runs now; null for any
/// other bot.
pub(super) fn mark(state: &Shared, id: u32) -> Value {
    let Some((dir, kept, _)) = sample_of(state).filter(|(_, kept, _)| kept.id == id) else {
        return Value::Null;
    };
    let run = with_desk(&dir, |d| {
        d.run
            .as_ref()
            .filter(|r| r.id == id && !r.done.load(Ordering::SeqCst) && !r.task.is_finished())
            .map(|r| r.ends_ms)
    })
    .flatten();
    json!({ "coin": kept.coin, "ends_ms": run.unwrap_or(0), "running": run.is_some() })
}

/// The sample bot stays what it is: the refusal of a change `asked` for it on the bots' routes (`what`: "world",
/// "options" or "token"), None for any other bot and for a change that leaves it a plain PAPER bot on its market.
pub(super) fn keeps(state: &Shared, id: u32, asked: bool, what: &str) -> Option<Response> {
    if !asked || !sample_of(state).is_some_and(|(_, kept, _)| kept.id == id) {
        return None;
    }
    let text = match what {
        "world" => "the sample bot stays in PAPER: connect a bot of your own to take it further",
        "token" => "the sample bot's token stays inside KERF: connect a bot of your own for an address",
        "name" => "the sample bot keeps its name: connect a bot of your own to name it",
        _ => "the sample bot keeps its one market and runs without Chaos: connect a bot of your own to choose",
    };
    Some(refuse(StatusCode::CONFLICT, "sample", text))
}

/// A person's own bot comes first. When a new PAPER bot would trade the sample's market, the sample ends and leaves
/// the list (its orders off, its position closed): "a market is one bot's" never stands between a person and their
/// bot because they watched the sample first. A sample whose close is not confirmed stays, and the rule says so.
pub(super) async fn gives_way(state: &Shared, name: &str, mode: BotMode, coins: &[String]) {
    if mode != BotMode::Paper || name.trim().is_empty() {
        return;
    }
    let Some((dir, kept, grant)) = sample_of(state) else {
        return;
    };
    // a sample that is not the PAPER bot it was made as is ended by nobody but a person
    if !as_made(&grant, &kept.coin) {
        return;
    }
    let shares = |g: &BotGrant| {
        coins.is_empty() || g.coins.is_empty() || coins.iter().any(|c| g.coin_allowed(c))
    };
    if !shares(&grant) {
        return;
    }
    // another bot's list names a market of the new one: the new one is refused anyway, and the sample stays
    let names = |g: &BotGrant| !g.coins.is_empty() && coins.iter().any(|c| g.coin_allowed(c));
    let bots = state.bots.list();
    if bots
        .iter()
        .any(|g| g.id != grant.id && g.mode == mode && names(g))
    {
        return;
    }
    let _one = making().lock().await;
    let by = "KERF: a bot of yours takes its market";
    let closed = tokio::time::timeout(CLOSE_WAIT, stop_and_close(state, grant.id, by)).await;
    if !matches!(closed, Ok(Ok(()))) {
        return;
    }
    if remove(State(state.clone()), Path(grant.id)).await.status() != StatusCode::OK {
        return;
    }
    with_desk(&dir, |d| {
        d.kept = None;
        d.run = None;
    });
    let _ = std::fs::remove_file(dir.join(FILE));
}

/// The limits of the sample bot. No rule of silence: the desk ends its run itself.
fn limits() -> Limits {
    Limits {
        max_position_usd: MAX_POSITION_USD,
        max_total_usd: MAX_POSITION_USD,
        max_day_loss_usd: MAX_DAY_LOSS_USD,
        silence_s: Some(0),
        ..Default::default()
    }
}

/// `POST /api/bots/sample`: the desk's sample bot starts (or goes on, if it runs). The answer is the bot as the
/// page shows it, its market and when it stops by itself. There is no token and no address in it.
pub(super) async fn start(State(state): State<Shared>) -> Response {
    match begin(&state, COIN, RUN_MS).await {
        Ok(answer) => Json(answer).into_response(),
        Err(refusal) => refusal,
    }
}

/// One start at a time: a second press while the first is being made waits and finds the bot running.
fn making() -> &'static tokio::sync::Mutex<()> {
    static MAKING: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    MAKING.get_or_init(Default::default)
}

/// Until when the sample's run trades; None when there is none, or when it is over: done, closing what it has, taken
/// off before it could say that it is done, or stopped by a person a moment ago, which the run itself hears with its
/// next request only.
fn trades_until(dir: &std::path::Path, grant: &BotGrant) -> Option<u64> {
    with_desk(dir, |d| {
        d.run
            .as_ref()
            .filter(|r| r.id == grant.id && !grant.kept.by_person)
            .filter(|r| !r.done.load(Ordering::SeqCst) && !r.ending.load(Ordering::SeqCst))
            .filter(|r| !r.task.is_finished())
            .map(|r| r.ends_ms)
    })
    .flatten()
}

/// Waits until the run that is over has gone, its last requests answered; one that does not go is taken off.
async fn last_run_leaves(dir: &std::path::Path) {
    let old = with_desk(dir, |d| {
        d.run
            .as_ref()
            .map(|r| (r.done.clone(), r.leave.clone(), r.task.clone()))
    })
    .flatten();
    let Some((done, leave, task)) = old else {
        return;
    };
    leave.notify_one();
    let gone = async {
        while !done.load(Ordering::SeqCst) && !task.is_finished() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    if tokio::time::timeout(LEAVE_WAIT, gone).await.is_err() {
        task.abort();
    }
}

/// Resume on the sample's card. Its run is over: there is nothing to go on, so a new one starts, as with
/// `POST /api/bots/sample`, and its refusals are the answer. None: not the sample, or its run trades still (held by the
/// day's loss or by somebody else's trade), and Resume is the one of any bot.
pub(super) async fn resumes(state: &Shared, id: u32) -> Option<Response> {
    let (dir, kept, grant) = sample_of(state).filter(|(_, kept, _)| kept.id == id)?;
    if trades_until(&dir, &grant).is_some() {
        return None;
    }
    Some(match begin(state, &kept.coin, RUN_MS).await {
        Ok(mut answer) => {
            answer["ok"] = json!(true);
            Json(answer).into_response()
        }
        Err(refusal) => refusal,
    })
}

async fn begin(state: &Shared, coin: &str, run_ms: u64) -> Result<Value, Response> {
    let _one = making().lock().await;
    let Some(dir) = dir_of(state) else {
        return Err(refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "config",
            "config lock poisoned",
        ));
    };
    // it runs: the same bot, the same end
    if let Some((_, kept, grant)) = sample_of(state) {
        if let Some(ends_ms) = trades_until(&dir, &grant) {
            return Ok(json!({ "bot": view(&grant), "coin": kept.coin, "ends_ms": ends_ms }));
        }
    }
    // a run that is over and has not gone yet (a person's Stop is a moment old, or it is closing what it has) goes
    // first: the bot has one run, and the end of an old one closes nothing of the new
    last_run_leaves(&dir).await;
    // the bots' file was changed by hand: what is not the PAPER bot this module made is not started again
    if let Some((_, kept, grant)) = sample_of(state) {
        if !as_made(&grant, &kept.coin) {
            return Err(refuse(
                StatusCode::CONFLICT,
                "sample",
                "the sample bot is not the PAPER bot KERF made (its world, Chaos or its markets were changed): remove it from the list, then start the sample again",
            ));
        }
    }
    // the door is the automation API's: PAPER switches it on for this run, a LIVE desk never by itself (as `create`)
    let desk_live = state.core.read().await.exec_mode == crate::config::ExecMode::Live;
    let on = state
        .cfg
        .read()
        .map(|c| state.ext.enabled(&c))
        .unwrap_or(false);
    if !on {
        if desk_live {
            return Err(refuse(
                StatusCode::CONFLICT,
                "api_off",
                "the automation API is off: switch it on in Setup -> Extensions & API first",
            ));
        }
        let forced = state
            .cfg
            .read()
            .map(|c| state.ext.force_on(&c))
            .unwrap_or(Err("config lock poisoned".into()));
        if let Err(e) = forced {
            return Err(refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "api_on_failed",
                &e,
            ));
        }
    }
    // a bot opens nothing on a market where the account holds a position that is not the bot's: said before the
    // start, not found out by the first refusal
    let old = sample_of(state).map(|(_, _, grant)| grant);
    if let Some(theirs) = held_beside(state, coin, old.as_ref()).await {
        let side = if theirs > 0.0 { "long" } else { "short" };
        let size = theirs.abs();
        let text = format!(
            "the PAPER account is {side} {size} {coin}, and that is not the sample bot's: a bot opens nothing beside it. Close that position, then start the sample"
        );
        return Err(refuse(StatusCode::CONFLICT, "account_holds", &text));
    }
    // the bot of the last run again, with a new token (the last one died with its task), or a new bot
    let (grant, token) = match sample_of(state) {
        Some((_, _, old)) => {
            resumed(state, &old).await?;
            match state.bots.new_token(old.id) {
                Ok(Some(made)) => made,
                Ok(None) => {
                    return Err(refuse(
                        StatusCode::CONFLICT,
                        "sample",
                        "the sample bot was removed just now: start it again",
                    ))
                }
                Err(e) => return Err(refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e)),
            }
        }
        None => {
            let coins = exact_coins(state, vec![coin.to_string()]).await?;
            // A market is one bot's in a world: the sample takes nobody's, and says whose it is. By the rule the bots
            // themselves are held to (`bots::market_taken`, `Core::bot_market_refusal`): a market a list names is that
            // bot's, and a bot with no list has a market only while it is on it. The sample did not start beside
            // any PAPER bot with no list, also one that had never traded its market.
            let others: Vec<BotGrant> = state.bots.list();
            let others = others.into_iter().filter(|g| g.mode == BotMode::Paper);
            for other in others {
                if !coins.iter().any(|c| other.coin_allowed(c)) {
                    continue;
                }
                let text = if !other.coins.is_empty() {
                    format!(
                        "{} trades {} in PAPER already, and a market is one bot's: the sample bot runs when no PAPER bot has {}",
                        other.name, coins[0], coins[0]
                    )
                } else {
                    match on_market(state, &other, &coins[0]).await {
                        Ok(false) => continue,
                        Ok(true) => format!(
                            "{} is on {} in PAPER now, with a position, an order or a task of its own, and a market is one bot's: the sample bot runs when {} has left {}",
                            other.name, coins[0], other.name, coins[0]
                        ),
                        Err(e) => format!(
                            "KERF could not read what {} has on {} in PAPER ({e}), and a market is one bot's: start the sample again in a moment",
                            other.name, coins[0]
                        ),
                    }
                };
                return Err(refuse(StatusCode::CONFLICT, "market_taken", &text));
            }
            state
                .bots
                .create_with(
                    NAME,
                    BotMode::Paper,
                    coins,
                    MAX_ORDER_USD,
                    limits(),
                    hl_core::now_ms(),
                )
                .map_err(|e| refuse(StatusCode::CONFLICT, "bot_refused", &e))?
        }
    };
    let market = grant.coins.first().cloned().unwrap_or_default();
    let kept = Kept {
        id: grant.id,
        made_ms: grant.created_ms,
        coin: market.clone(),
    };
    let text = serde_json::to_vec_pretty(&kept).unwrap_or_default();
    if let Err(e) = crate::config::write_atomically(&dir.join(FILE), &text, false) {
        // without the note a restart would not know its own bot: no bot is left behind for one
        let _ = state.bots.remove(grant.id);
        return Err(refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "sample",
            &format!("could not write {FILE}: {e}"),
        ));
    }
    let ends_ms = hl_core::now_ms() + run_ms;
    let done = Arc::new(AtomicBool::new(false));
    let ending = Arc::new(AtomicBool::new(false));
    let leave = Arc::new(tokio::sync::Notify::new());
    let door = Door::new(state.addr.port(), &token);
    let task = tokio::spawn(run(
        state.clone(),
        grant.id,
        market.clone(),
        door,
        ends_ms,
        [ending.clone(), done.clone()],
        leave.clone(),
    ));
    with_desk(&dir, |d| {
        d.kept = Some(kept);
        d.run = Some(Run {
            id: grant.id,
            ends_ms,
            done,
            ending,
            leave,
            task: task.abort_handle(),
            #[cfg(test)]
            token: token.clone(),
        });
    });
    drop(token);
    journal(
        grant.id,
        "event",
        "sample",
        format!(
            "the sample bot starts: it quotes {market} on both sides in PAPER and stops by itself in {} min",
            (run_ms / 60_000).max(1)
        ),
    );
    Ok(json!({ "bot": view(&grant), "coin": market, "ends_ms": ends_ms }))
}

/// What the account holds on the market that is not the sample's own, where the sample would trade in the desk's
/// own PAPER (on a LIVE desk its world is the sandbox, which has no position of a person's).
async fn held_beside(state: &Shared, coin: &str, grant: Option<&BotGrant>) -> Option<f64> {
    if state.core.read().await.exec_mode == crate::config::ExecMode::Live {
        return None;
    }
    let risk = asked(state, ApiRequest::McpRisk).await.ok()?;
    let all = risk["positions"]
        .as_array()?
        .iter()
        .find(|p| p["coin"] == coin)
        .and_then(|p| p["size"].as_f64())
        .unwrap_or(0.0);
    let own = match grant {
        Some(grant) => {
            let ask = json!({ "type": "clearinghouseState", "user": ZERO_USER });
            let account = asked(
                state,
                ApiRequest::BotInfo {
                    grant: grant.clone(),
                    body: ask,
                },
            )
            .await
            .ok()?;
            position_in(&account, coin)
        }
        None => 0.0,
    };
    let theirs = all - own;
    (theirs.abs() > 1e-9).then_some((theirs * 1e8).round() / 1e8)
}

/// Is this bot on the market in its world now? A position there or an order of its own resting there; and what may be
/// there and cannot be told from outside the core by its market (an order with no answer yet, a task of the bot's at
/// work) counts as being there. The bots' own rule (`Core::bot_on_market`), asked the way the bot would ask.
async fn on_market(state: &Shared, grant: &BotGrant, coin: &str) -> Result<bool, String> {
    let held = held_in_world(state, grant).await?;
    if held.positions.iter().any(|c| c == coin) || held.spot.iter().any(|c| c == coin) {
        return Ok(true);
    }
    if held.sending > 0 || !held.works.is_empty() {
        return Ok(true);
    }
    if held.orders == 0 {
        return Ok(false);
    }
    let ask = json!({ "type": "frontendOpenOrders", "user": ZERO_USER });
    let open = ask_world(state, grant, ask).await?;
    let open = open.as_array().ok_or("its open orders were not a list")?;
    Ok(open.iter().any(|o| o["coin"] == coin))
}

/// The bot's position on a market in its `clearinghouseState`.
fn position_in(account: &Value, coin: &str) -> f64 {
    account["assetPositions"]
        .as_array()
        .and_then(|all| all.iter().find(|p| p["position"]["coin"] == coin))
        .and_then(|p| p["position"]["szi"].as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0)
}

/// A person's stop of the last run is taken off (the end of a run is one), in the bot's world and in the bots' file:
/// while the file says stopped the bot is refused, as with the Resume of its card (`resume`).
async fn resumed(state: &Shared, grant: &BotGrant) -> Result<(), Response> {
    let answer = if sandbox_of(state, grant).await.is_some() {
        act_in_world(state, grant, json!({ "type": "kerfResume" })).await
    } else {
        asked(state, ApiRequest::BotResume { bot: grant.id }).await
    };
    match answer {
        Ok(_) => match state.bots.keep_stop(grant.id, false) {
            Ok(_) => Ok(()),
            Err(e) => Err(refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "not_resumed",
                &format!("the sample bot stays stopped: the bots' file could not be written ({e})"),
            )),
        },
        Err(e) => Err(refuse(StatusCode::CONFLICT, "not_resumed", &e)),
    }
}

/// Why a run ended.
#[derive(Debug, PartialEq)]
enum End {
    /// its ten minutes are over
    Time,
    /// a person stopped the bot in the desk: their stop did what they asked for
    Stopped,
    /// the token opens nothing any more: the bot was removed
    Gone,
    /// the desk is shutting down
    Quit,
    /// the bot is not the PAPER bot this module made any more: the task sends nothing further
    Changed,
    /// the door stopped answering, in our own words
    Failed(&'static str),
}

async fn run(
    state: Shared,
    id: u32,
    coin: String,
    door: Door,
    ends_ms: u64,
    [ending, done]: [Arc<AtomicBool>; 2],
    leave: Arc<tokio::sync::Notify>,
) {
    let end = quote(&state, id, &door, &coin, ends_ms, &leave).await;
    ending.store(true, Ordering::SeqCst);
    // the token ends here, with the address it was in
    drop(door);
    let said = match &end {
        End::Time => Some("the sample bot ran its time".to_string()),
        End::Failed(why) => Some(format!("the sample bot stops: {why}")),
        End::Changed => {
            // an exit is an action in the bot's world, and that world is not the sample's any more
            journal(id, "event", "sample", CHANGED.to_string());
            None
        }
        End::Stopped | End::Gone | End::Quit => None,
    };
    if let Some(said) = said {
        // an exit that never answers does not keep the run alive for ever
        let by = "KERF: the sample's run is over";
        let closed = tokio::time::timeout(CLOSE_WAIT, stop_and_close(&state, id, by))
            .await
            .unwrap_or_else(|_| Err("the exit was not confirmed in time".into()));
        let rest = match closed {
            Ok(()) => "its orders are off and its position is closed".to_string(),
            Err(e) => format!("its orders and its position are still there ({e}): press Stop and close on its card"),
        };
        journal(id, "event", "sample", format!("{said}: {rest}"));
    }
    done.store(true, Ordering::SeqCst);
}

/// The end of a run: a person's Stop and close, by the desk, in the bot's world. Only the bot's orders and the
/// bot's share of the position (`kerfStop` is the bot's own exit). `by`: whose stop the bot's events call it.
async fn stop_and_close(state: &Shared, id: u32, by: &str) -> Result<(), String> {
    let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return Ok(());
    };
    let action =
        json!({ "type": "kerfStop", "flatten": true, "keep_reduce_only": false, "by": by });
    let answer = act_in_world(state, &grant, action).await?;
    if answer["status"] == "ok" {
        Ok(())
    } else {
        Err(answer["response"]
            .as_str()
            .unwrap_or("the exit was not confirmed")
            .to_string())
    }
}

/// What the door did not give.
enum Lost {
    /// 401: the token is nobody's
    Gone,
    /// the bot was stopped by a person
    Stopped,
    /// the desk keeps the bot off its market: the account holds something there that is not the bot's
    Beside,
    /// the bot is not there, or is not the PAPER bot this module made: nothing more is sent
    Not(End),
    /// no answer, or a refusal of this one request
    Miss,
}

/// The bots' address with the sample's token in it. No `Debug`, no `Display`: the address is never written.
struct Door {
    client: reqwest::Client,
    base: String,
}

impl Door {
    fn new(port: u16, token: &str) -> Door {
        Door {
            client: reqwest::Client::builder()
                .no_proxy()
                .user_agent("kerf-sample")
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap_or_default(),
            base: format!("http://127.0.0.1:{port}/hl/{token}"),
        }
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value, Lost> {
        // the client's error names the address, and the token is in it: it is dropped here, unread
        let sent = self
            .client
            .post(format!("{}/{path}", self.base))
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|_| Lost::Miss)?;
        if sent.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(Lost::Gone);
        }
        if !sent.status().is_success() {
            return Err(Lost::Miss);
        }
        let bytes = sent.bytes().await.map_err(|_| Lost::Miss)?;
        serde_json::from_slice(&bytes).map_err(|_| Lost::Miss)
    }

    async fn info(&self, body: Value) -> Result<Value, Lost> {
        self.post("info", body).await
    }

    async fn exchange(&self, action: Value) -> Result<Value, Lost> {
        let body = json!({ "action": action, "nonce": hl_core::now_ms(), "signature": { "r": "0x0", "s": "0x0", "v": 27 } });
        let answer = self.post("exchange", body).await?;
        if said_stopped(&answer) {
            return Err(Lost::Stopped);
        }
        if said_beside(&answer) {
            return Err(Lost::Beside);
        }
        Ok(answer)
    }
}

/// Did the desk answer that a person stopped this bot? By the rule the refusal names (`core_bot_ledger.rs` writes it
/// with the same constant), not by its words.
fn said_stopped(answer: &Value) -> bool {
    crate::bot_wall::rules_in(answer).contains(&crate::bot_wall::RULE_STOPPED)
}

/// Did the desk answer that it keeps the bot off its market: the account holds something there that is not the
/// bot's, or somebody else traded there? A bot opens nothing beside that (`core_bot_ledger.rs`, the rule `outside`):
/// its close would be a close of somebody else's. The same rule is named for the few seconds in which the desk has
/// not read the account's positions yet, which is why one such answer ends nothing ([`ROUNDS_BESIDE`]).
fn said_beside(answer: &Value) -> bool {
    crate::bot_wall::rules_in(answer).contains(&crate::bot_wall::RULE_OUTSIDE)
}

/// Is the task's bot still there, and still the PAPER bot this module made? Asked before each round, of the bots'
/// book itself: the routes refuse to change the sample, and this holds when something went round them.
fn still_ours(state: &Shared, id: u32, coin: &str) -> Result<(), End> {
    match state.bots.list().into_iter().find(|g| g.id == id) {
        None => Err(End::Gone),
        Some(grant) if !as_made(&grant, coin) => Err(End::Changed),
        Some(_) => Ok(()),
    }
}

/// The market as the exchange numbers it: its place in `meta` and the decimals of a size.
struct Market {
    asset: u64,
    sz_decimals: u32,
}

async fn market_of(door: &Door, coin: &str) -> Result<Market, Lost> {
    let meta = door.info(json!({ "type": "meta" })).await?;
    let found = meta["universe"].as_array().and_then(|all| {
        all.iter()
            .position(|m| m["name"] == coin)
            .map(|i| (i, &all[i]))
    });
    match found {
        Some((asset, m)) => Ok(Market {
            asset: asset as u64,
            sz_decimals: m["szDecimals"].as_u64().unwrap_or(0) as u32,
        }),
        None => Err(Lost::Miss),
    }
}

/// A size of `usd` at `px`, cut down to the market's decimals; None when it is nothing.
fn size_for(usd: f64, px: f64, sz_decimals: u32) -> Option<(f64, String)> {
    if !(px.is_finite() && px > 0.0) {
        return None;
    }
    let unit = 10f64.powi(sz_decimals as i32);
    let size = (usd / px * unit).floor() / unit;
    (size > 0.0).then(|| (size, format!("{size:.*}", sz_decimals as usize)))
}

/// The bot's quotes still resting: the order numbers of an answer to `order`.
fn resting_in(answer: &Value) -> Vec<u64> {
    answer["response"]["data"]["statuses"]
        .as_array()
        .map(|all| {
            all.iter()
                .filter_map(|s| s["resting"]["oid"].as_u64())
                .collect()
        })
        .unwrap_or_default()
}

/// The quoter: every few seconds its last quotes come off and two new ones go in at the touch, post-only; a side
/// that filled three times over stays out until the other side brings the position back.
async fn quote(
    state: &Shared,
    id: u32,
    door: &Door,
    coin: &str,
    ends_ms: u64,
    leave: &tokio::sync::Notify,
) -> End {
    let mut misses = 0;
    let mut beside = 0;
    let mut market = None;
    let mut resting: Vec<u64> = Vec::new();
    let mut cleared = false;
    loop {
        if hl_core::now_ms() >= ends_ms {
            return End::Time;
        }
        if state.stopping.load(Ordering::SeqCst) {
            return End::Quit;
        }
        if let Err(end) = still_ours(state, id, coin) {
            return end;
        }
        let round = async {
            if market.is_none() {
                market = Some(market_of(door, coin).await?);
            }
            let Some(market) = market.as_ref() else {
                return Err(Lost::Miss);
            };
            // what a run before this one left resting comes off first (a desk that was shut down in the middle of one)
            if !cleared {
                let open = door
                    .info(json!({ "type": "openOrders", "user": ZERO_USER }))
                    .await?;
                resting = open
                    .as_array()
                    .map(|all| {
                        all.iter()
                            .filter(|o| o["coin"] == coin)
                            .filter_map(|o| o["oid"].as_u64())
                            .collect()
                    })
                    .unwrap_or_default();
                cleared = true;
            }
            one_round(state, id, door, coin, market, &mut resting).await
        };
        match round.await {
            Ok(()) => (misses, beside) = (0, 0),
            Err(Lost::Not(end)) => return end,
            Err(Lost::Gone) => return End::Gone,
            Err(Lost::Stopped) => return End::Stopped,
            // a person trades its market: the sample leaves it to them, its own position closed
            Err(Lost::Beside) => {
                beside += 1;
                if beside >= ROUNDS_BESIDE {
                    return End::Failed(BESIDE);
                }
            }
            Err(Lost::Miss) => {
                misses += 1;
                if misses >= MISSES {
                    return End::Failed("the bots' address did not answer it");
                }
            }
        }
        let left = ends_ms.saturating_sub(hl_core::now_ms());
        // told to leave (a person stopped it and starts it again) it goes between two rounds: nothing of it is on its way
        tokio::select! {
            _ = tokio::time::sleep(TICK.min(Duration::from_millis(left.max(1)))) => {}
            _ = leave.notified() => return End::Stopped,
        }
    }
}

/// The user a library names in its reads of the account: the desk answers with the bot's own, whoever is named.
const ZERO_USER: &str = "0x0000000000000000000000000000000000000000";

/// One round. Whether the bot is still the PAPER bot this module made is asked again before each request that
/// changes something: a round is several requests long.
async fn one_round(
    state: &Shared,
    id: u32,
    door: &Door,
    coin: &str,
    market: &Market,
    resting: &mut Vec<u64>,
) -> Result<(), Lost> {
    let book = door.info(json!({ "type": "l2Book", "coin": coin })).await?;
    let touch = |side: usize| {
        book["levels"][side][0]["px"]
            .as_str()
            .map(str::to_string)
            .filter(|px| px.parse::<f64>().is_ok_and(|p| p > 0.0))
    };
    let (Some(bid), Some(ask)) = (touch(0), touch(1)) else {
        return Err(Lost::Miss);
    };
    let account = door
        .info(json!({ "type": "clearinghouseState", "user": ZERO_USER }))
        .await?;
    let held = position_in(&account, coin);
    if !resting.is_empty() {
        still_ours(state, id, coin).map_err(Lost::Not)?;
        let cancels: Vec<Value> = resting
            .iter()
            .map(|oid| json!({ "a": market.asset, "o": oid }))
            .collect();
        door.exchange(json!({ "type": "cancel", "cancels": cancels }))
            .await?;
        resting.clear();
    }
    let mid = (bid.parse::<f64>().unwrap_or(0.0) + ask.parse::<f64>().unwrap_or(0.0)) / 2.0;
    let Some((size, size_text)) = size_for(QUOTE_USD, mid, market.sz_decimals) else {
        return Err(Lost::Miss);
    };
    let full = SIDES_FULL * size;
    let order = |buy: bool, px: &str| json!({ "a": market.asset, "b": buy, "p": px, "s": size_text, "r": false, "t": { "limit": { "tif": "Alo" } } });
    let mut orders = Vec::new();
    if held < full - size / 2.0 {
        orders.push(order(true, &bid));
    }
    if held > -full + size / 2.0 {
        orders.push(order(false, &ask));
    }
    if orders.is_empty() {
        return Ok(());
    }
    still_ours(state, id, coin).map_err(Lost::Not)?;
    let answer = door
        .exchange(json!({ "type": "order", "grouping": "na", "orders": orders }))
        .await?;
    *resting = resting_in(&answer);
    Ok(())
}

#[cfg(test)]
#[path = "bot_sample_tests.rs"]
mod tests;
