// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The group of desks that copy: one risk contour over the leader and every follower, the emergency
//! button for all of them, and what an account needs before it may be armed.
//!
//! * The shared daily loss limit: what each account made or lost since the UTC day began (realized
//!   after fees, plus unrealized; each desk keeps its own figure, see `core_copy.rs`), summed. At
//!   the limit copying stops, every desk cancels its resting orders and, by the setting (on unless
//!   switched off), flattens, and the reason is written to every desk's log.
//! * FLATTEN ALL ACCOUNTS: every desk of the group cancels and flattens through its own guards, all
//!   at once. One that refuses or does not answer is reported as such and holds nobody up.
//! * Readiness: a desk that sends real orders needs its own agent key on this machine and the
//!   exchange's word that the agent is approved for that account. [`lacks`] says exactly what an
//!   account is missing, in the words the page shows (the page has the same function).

use crate::core::ApiRequest;
use crate::desks::{short, DeskLink};
use futures_util::future::{join_all, BoxFuture};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

/// How long a round waits for one desk's day; an answer that comes later is taken by the next one.
const DAY_WAIT: Duration = Duration::from_millis(600);
/// How long one desk has to say what it holds.
const LOOK_WAIT: Duration = Duration::from_secs(2);
/// How long one desk has to take the order to cancel and flatten (it answers at once).
const FLATTEN_ACK_WAIT: Duration = Duration::from_secs(3);
/// How long a desk is followed after the press until its positions are gone (its own sweeps run
/// for about five seconds).
pub const FLATTEN_SETTLE: Duration = Duration::from_secs(9);
/// How long a desk has to write a note into its log.
pub const NOTE_WAIT: Duration = Duration::from_secs(2);

/// What one account made or lost since the UTC day began.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DayFigure {
    pub realized_usd: f64,
    pub unrealized_usd: f64,
    pub total_usd: f64,
    pub fills: u64,
    /// the journal's earlier rows of the day are in
    pub complete: bool,
    /// when that day began: tells a new day's figures from a loss
    #[serde(skip)]
    pub day_start_ms: u64,
    /// the days that ended before it: when each began and what its fills realized
    #[serde(skip)]
    pub closed_days: Vec<(u64, f64)>,
}

/// What an account's trades made since a moment, read off its day figures. Each day counts by its
/// own result as the desk has it, not by what was last read of it: a loss may be closed after the
/// last read of a day, and be read only in the next one.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ResultSince {
    /// the day the count began, and what the account stood at then
    base: Option<(u64, f64)>,
    /// what each day since then realized
    days: BTreeMap<u64, f64>,
    now: f64,
}

impl ResultSince {
    /// The first complete figure is the start; a figure that still misses rows of the day is not read.
    pub fn read(&mut self, figure: &DayFigure) {
        if !figure.complete {
            return;
        }
        let first = self.base.map_or(figure.day_start_ms, |(day, _)| day);
        let today = (figure.day_start_ms, figure.realized_usd);
        self.days.extend(
            figure
                .closed_days
                .iter()
                .copied()
                .chain([today])
                .filter(|(day, _)| *day >= first),
        );
        self.now = self.days.values().sum::<f64>() + figure.unrealized_usd;
        self.base.get_or_insert((first, self.now));
    }

    /// USD lost since then (negative: made), `None` before the first figure.
    pub fn lost(&self) -> Option<f64> {
        self.base.map(|(_, base)| base - self.now)
    }
}

/// One account's day, or why it could not be read.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AccountDay {
    pub address: String,
    pub figure: Option<DayFigure>,
    pub error: Option<String>,
    /// the desk has not answered for a while, and `figure` is what it said last: a gain in it is not counted
    #[serde(skip)]
    pub lapsed: bool,
}

/// A desk's answer to `ApiRequest::DayPnl`.
pub fn parse_day(value: &Value) -> Option<DayFigure> {
    let number = |key: &str| value[key].as_f64().filter(|v| v.is_finite());
    let realized = number("realized_usd")?;
    let unrealized = number("unrealized_usd")?;
    Some(DayFigure {
        realized_usd: realized,
        unrealized_usd: unrealized,
        total_usd: realized + unrealized,
        fills: value["fills"].as_u64().unwrap_or(0),
        complete: value["complete"].as_bool().unwrap_or(false),
        day_start_ms: value["day_start_ms"].as_u64().unwrap_or(0),
        closed_days: serde_json::from_value(value["closed_days"].clone()).unwrap_or_default(),
    })
}

/// The question for its day that a desk has not answered yet. There is one at a time, and one that took longer than a
/// round is not given up: its answer is what the desk said last, whenever it comes.
#[derive(Default)]
pub struct DayAsked(tokio::sync::Mutex<Option<BoxFuture<'static, Result<Value, String>>>>);

impl DayAsked {
    /// What the desk says of its day within `DAY_WAIT`, and whether that is the answer to a question of an earlier
    /// round (the one to this round's question then still has to come).
    async fn read(&self, link: &DeskLink) -> (Result<Value, String>, bool) {
        let mut late = None;
        let ask = async {
            let mut asked = self.0.lock().await;
            if let Some(question) = asked.as_mut() {
                late = question.await.ok();
                *asked = None;
            }
            let answer = asked.insert(Box::pin(link.send(ApiRequest::DayPnl)?)).await;
            *asked = None;
            answer
        };
        let now = tokio::time::timeout(DAY_WAIT, ask).await;
        let now =
            now.unwrap_or_else(|_| Err(format!("no answer within {} s", DAY_WAIT.as_secs_f64())));
        match (now, late) {
            (Err(_), Some(late)) => (Ok(late), true),
            (now, _) => (now, false),
        }
    }
}

/// Every desk's day, read at once, and whether its answer came late (see [`DayAsked`]); a desk that has said nothing
/// is listed with the reason, and holds nobody up.
pub async fn read_days(desks: &[(&DeskLink, &DayAsked)]) -> Vec<(AccountDay, bool)> {
    let reads = desks.iter().map(|(link, asked)| async move {
        let (answer, late) = asked.read(link).await;
        let figure = answer.and_then(|value| {
            parse_day(&value).ok_or_else(|| "the desk's day figure is not readable".to_string())
        });
        let day = AccountDay {
            address: link.address.clone(),
            error: figure.as_ref().err().cloned(),
            figure: figure.ok(),
            lapsed: false,
        };
        (day, late)
    });
    join_all(reads).await
}

/// What each account counts for in the group's day (`None`: it was never read). A figure of a day that is over counts
/// by its open positions alone, since what it realized is not of this day. A desk that has not answered for a while
/// counts by its loss alone: a gain nobody can read any more covers no loss of another account. (While no desk at all
/// answers there is nothing new to judge, and the last figures stay as they are.)
fn counted(days: &[AccountDay]) -> impl Iterator<Item = (&AccountDay, Option<f64>)> {
    let figures = days.iter().filter_map(|d| d.figure.as_ref());
    let today = figures.map(|f| f.day_start_ms).max().unwrap_or(0);
    let news = days.iter().any(|d| d.error.is_none());
    days.iter().map(move |day| {
        let usd = day.figure.as_ref().map(|figure| {
            let usd = match figure.day_start_ms < today {
                true => figure.unrealized_usd,
                false => figure.total_usd,
            };
            match day.lapsed && news {
                true => usd.min(0.0),
                false => usd,
            }
        });
        (day, usd)
    })
}

/// What all the accounts made or lost since the UTC day began, those that could be read.
pub fn group_total(days: &[AccountDay]) -> f64 {
    counted(days).filter_map(|(_, usd)| usd).sum()
}

/// The limit was reached.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Breach {
    pub loss_usd: f64,
    pub limit_usd: f64,
    pub reason: String,
}

/// Whether the group's loss since the UTC day began has reached `limit_usd` (`None`: no limit).
/// A loss exactly at the limit counts: the limit is the most the group is to lose today.
pub fn judge(limit_usd: Option<f64>, days: &[AccountDay]) -> Option<Breach> {
    let limit = limit_usd.filter(|l| l.is_finite() && *l > 0.0)?;
    let total = group_total(days);
    if total > -limit {
        return None;
    }
    let loss = -total;
    let unread = days.iter().filter(|d| d.figure.is_none()).count();
    let lapsed = days.iter().filter(|d| d.lapsed && d.figure.is_some());
    let lapsed = lapsed.count();
    let parts: Vec<String> = counted(days)
        .filter_map(|(day, usd)| Some(format!("{} {}", short(&day.address), signed(usd?))))
        .collect();
    let mut reason = format!(
        "the group lost ${loss:.2} since the UTC day began (limit ${limit:.2}): {}",
        parts.join(", ")
    );
    if unread > 0 {
        reason.push_str(&format!(
            "; {unread} account(s) could not be read and are not counted"
        ));
    }
    if lapsed > 0 {
        reason.push_str(&format!(
            "; {lapsed} account(s) do not answer: of what they said last only a loss is counted"
        ));
    }
    Some(Breach {
        loss_usd: loss,
        limit_usd: limit,
        reason,
    })
}

fn signed(value: f64) -> String {
    if value < 0.0 {
        format!("-${:.2}", -value)
    } else {
        format!("+${value:.2}")
    }
}

/// What one desk did when the group asked it to cancel or flatten.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Outcome {
    pub address: String,
    pub name: String,
    /// the desk took the order
    pub ok: bool,
    /// its positions are gone (flatten only; `false` while some are left or could not be read)
    pub settled: bool,
    /// what it said or why it did not take the order
    pub text: String,
    pub engines_stopped: u64,
    pub orders_cancelled: u64,
    pub positions_before: u64,
    pub positions_left: Option<u64>,
}

fn open_positions(summary: &Value) -> u64 {
    summary["positions"]
        .as_array()
        .map(|rows| rows.len() as u64)
        .unwrap_or(0)
}

/// What a desk says after the press.
#[derive(PartialEq)]
struct Look {
    open: u64,
    /// its own FLATTEN ALL is still sweeping (it is, for a few seconds after the press; a zero seen earlier than that
    /// can be a snapshot that has not caught up with a fill)
    sweeping: bool,
    /// the markets whose positions were not read since the press, in words: `open` does not know of any there
    unread: Option<String>,
}

async fn look(link: &DeskLink) -> Option<Look> {
    let (summary, progress) = futures_util::join!(
        link.within(LOOK_WAIT, ApiRequest::DeskSummary),
        link.within(LOOK_WAIT, ApiRequest::FlattenProgress)
    );
    let (summary, progress) = (summary.ok()?, progress.ok()?);
    let dexs = progress["unread_dexs"].as_array().into_iter().flatten();
    let dexs: Vec<String> = dexs
        .map(|dex| match dex.as_str() {
            Some("") | None => "Hyperliquid's own perps".to_string(),
            Some(name) => format!("the {name} dex"),
        })
        .collect();
    Some(Look {
        open: open_positions(&summary),
        sweeping: summary["flattening"] == true,
        unread: match (progress["account_read"] == true, dexs.is_empty()) {
            (true, _) => None,
            (false, true) => Some("the account".to_string()),
            (false, false) => Some(dexs.join(", ")),
        },
    })
}

/// Presses a button on one desk. The press is in the desk's queue before anything is waited for, right behind the
/// question of what the desk holds: how many positions were open (0: it did not say), and what it answered.
async fn press(link: &DeskLink, button: ApiRequest) -> (u64, Result<Value, String>) {
    let held = link.send(ApiRequest::DeskSummary);
    let pressed = link.send(button);
    let held = async {
        let summary = tokio::time::timeout(LOOK_WAIT, held.ok()?)
            .await
            .ok()?
            .ok()?;
        Some(open_positions(&summary))
    };
    let pressed = async {
        tokio::time::timeout(FLATTEN_ACK_WAIT, pressed?)
            .await
            .unwrap_or_else(|_| Err("the desk did not answer in 3 s".to_string()))
    };
    let (held, pressed) = futures_util::join!(held, pressed);
    (held.unwrap_or(0), pressed)
}

/// Makes the desk follow `coin` and waits (at most `wait`) until its book is current. A desk
/// follows the markets it works on and the one on its screen; the leader may trade any other, and
/// a copied order on a market the desk does not follow has no book to be priced against. A desk
/// that is still not current when the time is up, or says nothing, is left to say so itself when the
/// order comes.
pub async fn warm(link: &DeskLink, coin: &str, wait: Duration) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let coins = vec![coin.to_string()];
        let asked = link.request(ApiRequest::Warm { coins });
        let Ok(answer) = tokio::time::timeout_at(deadline, asked).await else {
            return Ok(());
        };
        let answer = answer?;
        let ready = answer["fresh"] == true && answer["book"] != false;
        if ready || tokio::time::Instant::now() >= deadline {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// One desk of the group, with the name the page shows for it.
#[derive(Clone)]
pub struct Target {
    pub name: String,
    pub link: DeskLink,
}

/// Cancels the resting orders of every desk (the engines stop and their orders come off; exchange
/// stops stay, as with CANCEL ALL), all at once.
pub async fn cancel_all(targets: &[Target]) -> Vec<Outcome> {
    join_all(targets.iter().map(|target| async move {
        let (before, answer) = press(&target.link, ApiRequest::CancelAll).await;
        match answer {
            Ok(done) => Outcome {
                address: target.link.address.clone(),
                name: target.name.clone(),
                ok: true,
                settled: true,
                text: format!(
                    "{} engine(s) stopped, {} other order(s) cancelled",
                    done["engines"].as_u64().unwrap_or(0),
                    done["orders"].as_u64().unwrap_or(0)
                ),
                engines_stopped: done["engines"].as_u64().unwrap_or(0),
                orders_cancelled: done["orders"].as_u64().unwrap_or(0),
                positions_before: before,
                positions_left: None,
            },
            Err(error) => failed(target, before, error),
        }
    }))
    .await
}

/// An account of the group whose desk does not run: the button did not reach it.
pub fn no_desk(address: &str, name: &str) -> Outcome {
    Outcome {
        address: address.to_string(),
        name: name.to_string(),
        ok: false,
        settled: false,
        text: "no desk of this account runs: nothing was cancelled or closed there. Start its desk in the background and press again, or close it on Hyperliquid".to_string(),
        engines_stopped: 0,
        orders_cancelled: 0,
        positions_before: 0,
        positions_left: None,
    }
}

fn failed(target: &Target, before: u64, error: String) -> Outcome {
    Outcome {
        address: target.link.address.clone(),
        name: target.name.clone(),
        ok: false,
        settled: false,
        text: error,
        engines_stopped: 0,
        orders_cancelled: 0,
        positions_before: before,
        positions_left: None,
    }
}

/// Cancels and flattens every desk, all at once, each through its own desk and its own guards
/// (`FlattenAll`: the desk cancels, closes with reduce-only orders and sweeps again for what is
/// left). Each desk is then followed until its positions are gone or `settle` has passed.
/// A desk that refuses or does not answer is an `Outcome` with `ok: false`; it never holds up the
/// others.
pub async fn flatten_all(targets: &[Target], settle: Duration) -> Vec<Outcome> {
    join_all(targets.iter().map(|target| async move {
        // each desk's own saved choice about the spot legs of a carry
        let button = ApiRequest::FlattenAll { sell_spot: None };
        let (mut before, answer) = press(&target.link, button).await;
        let done = match answer {
            Ok(done) => done,
            Err(error) => return failed(target, before, error),
        };
        let mut outcome = Outcome {
            address: target.link.address.clone(),
            name: target.name.clone(),
            ok: true,
            settled: false,
            text: String::new(),
            engines_stopped: done["engines"].as_u64().unwrap_or(0),
            orders_cancelled: done["orders"].as_u64().unwrap_or(0),
            positions_before: before,
            positions_left: None,
        };
        // follow the desk's own sweeps until they are over and nothing is left
        let deadline = tokio::time::Instant::now() + settle;
        let flat = Look {
            open: 0,
            sweeping: false,
            unread: None,
        };
        let seen = loop {
            let seen = look(&target.link).await;
            before = before.max(seen.as_ref().map_or(0, |look| look.open));
            if seen.as_ref() == Some(&flat) || tokio::time::Instant::now() >= deadline {
                break seen;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        };
        // no position on an account that was not read since the press: that is not known, and not called flat
        let unread = seen
            .as_ref()
            .filter(|look| look.open == 0)
            .and_then(|look| look.unread.clone());
        outcome.positions_left = seen.filter(|_| unread.is_none()).map(|look| look.open);
        // flat is flat: the desk's own sweeps may still be running at the end, they close nothing
        outcome.settled = outcome.positions_left == Some(0);
        outcome.positions_before = before;
        outcome.text = if outcome.settled {
            format!(
                "flat: {} engine(s) stopped, {} order(s) cancelled, {} position(s) closed",
                outcome.engines_stopped, outcome.orders_cancelled, before
            )
        } else {
            match (outcome.positions_left, unread) {
                (Some(left), _) => format!(
                    "{left} position(s) still open after {} s: the desk went on sweeping, check it",
                    settle.as_secs()
                ),
                (None, Some(unread)) => format!(
                    "orders are cancelled, but whether it is flat is UNKNOWN: {unread} could not be read in the {} s since the press. The desk goes on asking and closes what it finds, check the account on Hyperliquid",
                    settle.as_secs()
                ),
                (None, None) => "the desk stopped answering before it could be seen flat".to_string(),
            }
        };
        outcome
    }))
    .await
}

/// Writes `text` into the log and the alerts of every desk (each in its own time, at most two
/// seconds each); the answer says which desks took it.
pub async fn note_all(targets: &[Target], text: &str, critical: bool) -> Vec<(String, bool)> {
    join_all(targets.iter().map(|target| async move {
        let sent = tokio::time::timeout(
            NOTE_WAIT,
            target.link.request(ApiRequest::GroupNote {
                text: text.to_string(),
                critical,
            }),
        )
        .await;
        (target.link.address.clone(), matches!(sent, Ok(Ok(_))))
    }))
    .await
}

// ---------------------------------------------------------------------------------------------
// what an account needs before it is armed

/// One thing an account lacks before the group may send real orders through it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Lack {
    pub address: String,
    /// "no_desk", "agent_key", "agent_unverified", "agent_not_approved", "role"
    pub what: &'static str,
    pub text: String,
}

/// What `summary` (a desk's `DeskSummary`) says the account lacks before it is armed. A desk in
/// PAPER sends no real order, so it needs no agent. A LIVE desk needs its own agent key, and the
/// exchange's word that the agent is approved for this account; and it must know what the copies hold there.
pub fn lacks(address: &str, name: &str, summary: &Value) -> Vec<Lack> {
    let who = format!("{name} ({})", short(address));
    let lack = |what: &'static str, text: String| Lack {
        address: address.to_string(),
        what,
        text,
    };
    let mut out = Vec::new();
    if summary["role"]["kind"] == "unsupported" {
        out.push(lack(
            "role",
            format!(
                "{who}: {}",
                summary["role"]["reason"]
                    .as_str()
                    .unwrap_or("this kind of account cannot trade through an agent")
            ),
        ));
    }
    if summary["exec_mode"] != "live" {
        return out;
    }
    if summary["agent"].is_null() {
        out.push(lack(
            "agent_key",
            format!("{who}: no agent key of its own on this machine. Open Setup, Account & Mode, step 2 (Trade-Only Agent) for this account"),
        ));
    } else {
        match summary["agent_approved"].as_bool() {
            Some(true) => {}
            Some(false) => out.push(lack(
                "agent_not_approved",
                format!("{who}: its agent is not approved for this account. Approve it in Setup, Account & Mode, step 2"),
            )),
            None => out.push(lack(
                "agent_unverified",
                format!("{who}: its agent is not verified yet (Hyperliquid has not answered). Wait a moment, or open Setup, Account & Mode, step 2"),
            )),
        }
    }
    if summary["copies_unread"] == true {
        out.push(lack(
            "copies_unread",
            format!("{who}: KERF is still reading the trades made while it was closed. Try again in a moment"),
        ));
    }
    out
}

/// What `desks_start` says when accounts lack something: one sentence per lack.
pub fn lacks_text(lacks: &[Lack]) -> String {
    lacks
        .iter()
        .map(|l| l.text.clone())
        .collect::<Vec<_>>()
        .join("; ")
}

/// The report of a press of the emergency button or a breach, for the page and the logs.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GroupReport {
    pub t_ms: u64,
    /// why it happened: "FLATTEN ALL ACCOUNTS" or the breach's reason
    pub reason: String,
    pub flattened: bool,
    pub accounts: Vec<Outcome>,
}

impl GroupReport {
    /// One line for a log: what was asked and how many accounts took it.
    pub fn line(&self) -> String {
        let ok = self.accounts.iter().filter(|o| o.ok).count();
        let settled = self.accounts.iter().filter(|o| o.settled).count();
        let what = if self.flattened {
            "cancelled and flattened"
        } else {
            "cancelled"
        };
        format!(
            "{}: {what} on {ok} of {} account(s){}",
            self.reason,
            self.accounts.len(),
            if self.flattened {
                format!(", {settled} seen flat")
            } else {
                String::new()
            }
        )
    }
}

pub fn report_json(report: &GroupReport) -> Value {
    serde_json::to_value(report).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0x00000000000000000000000000000000000000a1";
    const B: &str = "0x00000000000000000000000000000000000000b1";
    const C: &str = "0x00000000000000000000000000000000000000b2";

    fn day(address: &str, realized: f64, unrealized: f64) -> AccountDay {
        AccountDay {
            address: address.into(),
            figure: Some(DayFigure {
                realized_usd: realized,
                unrealized_usd: unrealized,
                total_usd: realized + unrealized,
                fills: 1,
                complete: true,
                day_start_ms: 0,
                closed_days: Vec::new(),
            }),
            error: None,
            lapsed: false,
        }
    }

    /// The losses of a copy are counted from its start, not from the day's, and a new UTC day, whose
    /// figures begin at zero, neither forgets nor doubles them. Figures that miss rows are not read.
    #[test]
    fn a_result_is_counted_from_its_start_and_over_midnight() {
        let at = |day_start_ms, realized, unrealized, complete| DayFigure {
            realized_usd: realized,
            unrealized_usd: unrealized,
            total_usd: realized + unrealized,
            fills: 1,
            complete,
            day_start_ms,
            closed_days: Vec::new(),
        };
        let mut result = ResultSince::default();
        result.read(&at(1, 0.0, 0.0, false));
        assert_eq!(result.lost(), None, "not read yet");
        result.read(&at(1, -40.0, 0.0, true));
        assert_eq!(
            result.lost(),
            Some(0.0),
            "the day's earlier loss is not the copy's"
        );
        result.read(&at(1, -45.0, -3.0, true));
        assert_eq!(result.lost(), Some(8.0));
        result.read(&at(2, 0.0, -3.0, true));
        assert_eq!(result.lost(), Some(8.0), "midnight");
        result.read(&at(2, -4.0, 0.0, true));
        assert_eq!(result.lost(), Some(9.0));
        // what day 2 closed after its last read, and a day nobody read at all
        result.read(&DayFigure {
            closed_days: vec![(0, -500.0), (1, -45.0), (2, -14.0), (3, -1.0)],
            ..at(4, 0.0, 0.0, true)
        });
        assert_eq!(result.lost(), Some(20.0), "day 0 was before the count");
    }

    #[test]
    fn a_desks_figure_is_realized_plus_unrealized() {
        let figure = parse_day(&json!({
            "realized_usd": -3.5, "unrealized_usd": 1.25, "total_usd": 9.0, "fills": 4, "complete": true
        }))
        .unwrap();
        assert_eq!(figure.total_usd, -2.25, "the sum is made here, not trusted");
        assert_eq!((figure.fills, figure.complete), (4, true));
        assert!(parse_day(&json!({ "realized_usd": 1.0 })).is_none());
        assert!(parse_day(&json!({ "realized_usd": "x", "unrealized_usd": 1.0 })).is_none());
    }

    #[test]
    fn the_group_limit_counts_every_account_and_trips_at_the_limit() {
        let days = vec![day(A, -20.0, -5.0), day(B, -10.0, 3.0), day(C, 4.0, 0.0)];
        assert_eq!(group_total(&days), -28.0);
        assert!(judge(None, &days).is_none(), "no limit set");
        assert!(judge(Some(0.0), &days).is_none(), "zero is no limit");
        assert!(judge(Some(f64::NAN), &days).is_none());
        assert!(judge(Some(28.01), &days).is_none(), "not yet");
        let breach = judge(Some(28.0), &days).expect("at the limit it trips");
        assert_eq!((breach.loss_usd, breach.limit_usd), (28.0, 28.0));
        assert!(breach
            .reason
            .contains("lost $28.00 since the UTC day began"));
        assert!(
            breach.reason.contains("0x0000..00a1 -$25.00"),
            "{}",
            breach.reason
        );
        assert!(
            breach.reason.contains("0x0000..00b2 +$4.00"),
            "{}",
            breach.reason
        );
        // a gain on one account offsets a loss on another: the contour is one
        let offset = vec![day(A, -50.0, 0.0), day(B, 40.0, 0.0)];
        assert!(judge(Some(20.0), &offset).is_none());
        assert!(judge(Some(10.0), &offset).is_some());
    }

    #[test]
    fn an_account_that_could_not_be_read_is_said_and_not_counted() {
        let mut days = vec![day(A, -30.0, 0.0)];
        days.push(AccountDay {
            address: B.into(),
            figure: None,
            error: Some("no answer within 0.6 s".into()),
            lapsed: false,
        });
        let breach = judge(Some(25.0), &days).unwrap();
        assert!(
            breach
                .reason
                .ends_with("1 account(s) could not be read and are not counted"),
            "{}",
            breach.reason
        );
        assert!(judge(Some(35.0), &days).is_none());
    }

    #[test]
    fn what_an_account_lacks_is_said_for_a_live_desk_only() {
        let live = |extra: Value| {
            let mut base = json!({ "exec_mode": "live", "agent": "0xabc", "agent_approved": true, "role": { "kind": "master" } });
            for (key, value) in extra.as_object().unwrap() {
                base[key] = value.clone();
            }
            base
        };
        assert!(
            lacks(B, "Scalps", &live(json!({}))).is_empty(),
            "verified agent: ready"
        );
        let none = lacks(
            B,
            "Scalps",
            &live(json!({ "agent": null, "agent_approved": null })),
        );
        assert_eq!(none.len(), 1);
        assert_eq!(none[0].what, "agent_key");
        assert!(none[0]
            .text
            .starts_with("Scalps (0x0000..00b1): no agent key of its own on this machine"));
        assert!(none[0].text.contains("Setup, Account & Mode, step 2"));
        let refused = lacks(B, "Scalps", &live(json!({ "agent_approved": false })));
        assert_eq!(refused[0].what, "agent_not_approved");
        let unknown = lacks(B, "Scalps", &live(json!({ "agent_approved": null })));
        assert_eq!(unknown[0].what, "agent_unverified");
        // PAPER sends nothing: no agent is needed, whatever it has
        let paper = json!({ "exec_mode": "paper", "agent": null, "agent_approved": null, "role": { "kind": "master" } });
        assert!(lacks(B, "Scalps", &paper).is_empty());
        let unread = lacks(B, "Scalps", &live(json!({ "copies_unread": true })));
        assert_eq!(unread.len(), 1);
        assert!(unread[0].text.contains("still reading the trades"));
        // an address that cannot trade through an agent is named in PAPER too
        let vault = json!({ "exec_mode": "paper", "role": { "kind": "unsupported", "reason": "a vault cannot be traded with an agent" } });
        let found = lacks(B, "Vault", &vault);
        assert_eq!(found[0].what, "role");
        assert!(found[0]
            .text
            .contains("a vault cannot be traded with an agent"));
        let both = lacks(
            B,
            "X",
            &json!({ "exec_mode": "live", "agent": null, "role": { "kind": "unsupported", "reason": "r" } }),
        );
        assert_eq!(
            both.iter().map(|l| l.what).collect::<Vec<_>>(),
            ["role", "agent_key"]
        );
        assert!(lacks_text(&both).contains("; "));
    }

    #[test]
    fn a_report_is_told_in_one_line() {
        let outcome = |address: &str, ok: bool, settled: bool| Outcome {
            address: address.into(),
            name: "x".into(),
            ok,
            settled,
            text: String::new(),
            engines_stopped: 0,
            orders_cancelled: 0,
            positions_before: 1,
            positions_left: None,
        };
        let report = GroupReport {
            t_ms: 1,
            reason: "FLATTEN ALL ACCOUNTS".into(),
            flattened: true,
            accounts: vec![
                outcome(A, true, true),
                outcome(B, true, false),
                outcome(C, false, false),
            ],
        };
        assert_eq!(
            report.line(),
            "FLATTEN ALL ACCOUNTS: cancelled and flattened on 2 of 3 account(s), 1 seen flat"
        );
        let cancel = GroupReport {
            flattened: false,
            ..report
        };
        assert_eq!(
            cancel.line(),
            "FLATTEN ALL ACCOUNTS: cancelled on 2 of 3 account(s)"
        );
    }
}
