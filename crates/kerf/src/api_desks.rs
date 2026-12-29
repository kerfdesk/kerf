// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desks of several accounts and the copy between them, as the browser reaches them (see
//! `crate::desks`): the list of running desks, starting and stopping a desk in the background,
//! switching the account on screen without stopping the desk that leaves it, and Copy / Lead: its
//! settings, the preview of what each follower would do, the start (which asks every follower for a
//! verified agent first), and the emergency button of the whole group.

use super::*;
use crate::core::COPIED_CLOSE_OWED;
use crate::desks::{
    self, plan_order, ratio_of, AtWork, CopyBatch, CopyConfig, CopyRunner, Desk, DeskLink,
    Equities, DESKS_LIMIT_WHY, MAX_DESKS,
};
use crate::desks_group::{
    self, flatten_all, lacks, lacks_text, note_all, GroupReport, Outcome, Target,
};
use futures_util::future::join_all;
use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::AtomicUsize;
use std::time::Duration;
use tokio::sync::{MutexGuard, RwLockWriteGuard};

/// How long the desks list waits for one desk's summary.
const SUMMARY_WAIT: Duration = Duration::from_secs(2);
/// How long a change of the desks waits for a word of one of them, and for a desk to take what it is only told.
const ASK_WAIT: Duration = Duration::from_secs(3);
const TELL_WAIT: Duration = Duration::from_secs(1);
/// How long a close asked for by Align may take.
const ALIGN_WAIT: Duration = Duration::from_secs(15);
/// How long a change waits for the one before it, and for the desk on screen to be done with what it was asked.
const TURN_WAIT: Duration = Duration::from_secs(10);
const CORE_WAIT: Duration = Duration::from_secs(10);
/// ...in short turns, between which the others pass (see [`core_for_change`]).
const WRITE_TURN: Duration = Duration::from_millis(250);
const WRITE_GAP: Duration = Duration::from_millis(20);
/// How long the end of one desk may take: its engines' and its bots' cancels are waited for (`core_bot_quit.rs`).
pub(crate) const STOP_WAIT: Duration = Duration::from_secs(20);
/// Looks in a row, one a second, before a desk that has nothing left to do gives its place back, and before one that
/// does not answer is told of.
const IDLE_LOOKS: u32 = 5;
const SILENT_LOOKS: u32 = 3;

/// What the desks of one program share beside the locks of `AppState`.
///
/// The order of the locks, one for the whole program: the turn, then `core`, then `desks`, then `copy`; what is in a
/// `std` mutex comes last and is held over no wait. The turn is held through a whole change of the desks or of the
/// copy, its questions included, and nobody but another change waits for it. `desks` and `copy` are held for a moment
/// and never while a desk is asked. `core` alone is held over an answer: for reading by a page's request (so that no
/// switch drops an order half way), for writing by a switch of network, mode or key, whose questions have a deadline.
/// What may wait for neither, the emergency buttons and the lists, takes the desk in front from here.
pub struct Board {
    turn: tokio::sync::Mutex<()>,
    /// presses of an emergency button, and closes at a group's limit, that are at work on the desks now
    at_work: Arc<AtomicUsize>,
    front: std::sync::Mutex<Front>,
    equities: std::sync::Mutex<HashMap<Network, Equities>>,
}

struct Front {
    /// the desk on screen, with the account it was started for
    link: DeskLink,
    network: Network,
    /// how often copying was told to stop: a start of the copy that was under way does not outlive it
    stops: u64,
}

impl Board {
    pub(super) fn new(core: &CoreHandle, cfg: &Config) -> Board {
        let account = cfg.account_address(core.network).map(|a| a.to_hex());
        Board {
            turn: tokio::sync::Mutex::new(()),
            at_work: Arc::default(),
            front: std::sync::Mutex::new(Front {
                link: core.link(&account.unwrap_or_default()),
                network: core.network,
                stops: 0,
            }),
            equities: std::sync::Mutex::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Front> {
        self.front.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A test has put something between the desk on screen and whoever asks it.
    #[cfg(test)]
    pub(crate) fn tapped(&self, core: &CoreHandle) {
        let mut front = self.lock();
        front.link = core.link(&front.link.address);
    }

    /// A test opens another desk by hand in the place of `core`, which is answered, still at work.
    #[cfg(test)]
    pub(crate) fn put(&self, core: &mut CoreHandle, fresh: CoreHandle) -> CoreHandle {
        let address = self.lock().link.address.clone();
        match self.bring(core, fresh, &address, false) {
            Ok(old) | Err(old) => old,
        }
    }

    /// The desk on screen and its network.
    fn front(&self) -> (DeskLink, Network) {
        let front = self.lock();
        (front.link.clone(), front.network)
    }

    fn network(&self) -> Network {
        self.lock().network
    }

    /// The accounts' equity on one network, as the desks list last read it. The same address on the other network is
    /// another account: its money sizes nothing here.
    fn equities(&self, network: Network) -> Equities {
        let mut all = self.equities.lock().unwrap_or_else(PoisonError::into_inner);
        all.entry(network).or_default().clone()
    }

    /// `Err` while an emergency button is at work on every desk: what it asked of a desk would end with the desk.
    pub(super) fn calm(&self) -> Result<(), String> {
        match self.at_work.load(Ordering::SeqCst) {
            0 => Ok(()),
            _ => Err(PRESS_AT_WORK.to_string()),
        }
    }

    /// `fresh`, a desk of `address`, comes to the screen in the place of `core`, which is answered. `ends`: the one
    /// that leaves is to be ended, and that does not go together with a press at work on it (`Err`: `fresh`, unused).
    pub(super) fn bring(
        &self,
        core: &mut CoreHandle,
        fresh: CoreHandle,
        address: &str,
        ends: bool,
    ) -> Result<CoreHandle, CoreHandle> {
        let mut front = self.lock();
        if ends && self.calm().is_err() {
            return Err(fresh);
        }
        front.link = fresh.link(address);
        front.network = fresh.network;
        Ok(std::mem::replace(core, fresh))
    }
}

/// What a switch that would end a desk says while an emergency button or the group's limit is at work on it.
pub(super) const PRESS_AT_WORK: &str =
    "CANCEL ALL, FLATTEN ALL ACCOUNTS, Align or the close at the group's loss limit is still at work on the desks: try again when it is done";

/// A press of an emergency button on every desk, and every desk that runs, the one on screen first. No desk it went to
/// is ended until it is over.
async fn press(state: &Shared) -> (AtWork, Vec<(DeskLink, Network)>) {
    let press = AtWork::new(&state.board.at_work);
    (press, running_desks(state).await)
}

/// The turn to change the desks or the copy: one change at a time, from its first question to its end.
async fn turn(state: &Shared) -> Result<MutexGuard<'_, ()>, String> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    let turn = tokio::time::timeout(TURN_WAIT, state.board.turn.lock());
    let turn = turn.await.map_err(|_| {
        "another change of the desks is still under way: try again in a moment".to_string()
    })?;
    // QUIT ENGINE while it waited
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    Ok(turn)
}

/// The core of the desk on screen, for writing. A writer that waits keeps out every reader who comes after it, and
/// the request it waits for may be of a desk that has stopped answering: so it waits in short turns, between which
/// the others pass, and not for ever.
async fn core_for_change(state: &Shared) -> Result<RwLockWriteGuard<'_, CoreHandle>, String> {
    let end = tokio::time::Instant::now() + CORE_WAIT;
    loop {
        if let Ok(core) = tokio::time::timeout(WRITE_TURN, state.core.write()).await {
            return Ok(core);
        }
        if tokio::time::Instant::now() >= end {
            return Err(
                "the desk on screen has not answered what it was asked before: try again in a moment"
                    .into(),
            );
        }
        tokio::time::sleep(WRITE_GAP).await;
    }
}

/// The desk on screen, held for a change, and the turn with it.
pub(super) struct HeldCore<'a> {
    core: RwLockWriteGuard<'a, CoreHandle>,
    _turn: MutexGuard<'a, ()>,
}

impl Deref for HeldCore<'_> {
    type Target = CoreHandle;
    fn deref(&self) -> &CoreHandle {
        &self.core
    }
}

impl DerefMut for HeldCore<'_> {
    fn deref_mut(&mut self) -> &mut CoreHandle {
        &mut self.core
    }
}

/// Takes the turn and the desk on screen: every switch that is not one of account begins with it.
pub(super) async fn hold_core(state: &Shared) -> Result<HeldCore<'_>, String> {
    let turn = turn(state).await?;
    let core = core_for_change(state).await?;
    // QUIT ENGINE while it waited
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    Ok(HeldCore { core, _turn: turn })
}

fn account_of(text: &str) -> Result<String, String> {
    Address::from_hex(text.trim())
        .map(|a| a.to_hex().to_ascii_lowercase())
        .map_err(|_| {
            format!(
                "{:?} is not an account address",
                text.chars().take(64).collect::<String>()
            )
        })
}

fn saved_accounts(state: &Shared, network: Network) -> Vec<(String, String)> {
    state
        .cfg
        .read()
        .map(|cfg| {
            cfg.accounts(network)
                .into_iter()
                .map(|a| (a.address.to_ascii_lowercase(), a.name))
                .collect()
        })
        .unwrap_or_default()
}

fn name_of(saved: &[(String, String)], address: &str) -> String {
    saved
        .iter()
        .find(|(a, _)| a == address)
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| desks::short(address))
}

/// Every desk that runs and its network: the one on screen, then the ones in the background.
async fn running_desks(state: &Shared) -> Vec<(DeskLink, Network)> {
    let desks = state.desks.lock().await;
    let mut all = vec![state.board.front()];
    all.extend(desks.iter().map(|d| (d.link(), d.network)));
    all
}

/// The desks that run on `network`: an account is an address on one network.
async fn desks_on(state: &Shared, network: Network) -> Vec<DeskLink> {
    let desks = running_desks(state).await.into_iter();
    desks
        .filter(|(_, on)| *on == network)
        .map(|(link, _)| link)
        .collect()
}

/// One desk as the list sees it.
struct Seen {
    link: DeskLink,
    network: Network,
    name: String,
    summary: Result<Value, String>,
}

/// Every running desk, the one on screen first, each asked at once with the others for its summary; the accounts'
/// equity is kept for the copy on the way.
async fn look_at_desks(state: &Shared) -> Vec<Seen> {
    let desks = running_desks(state).await;
    let seen = join_all(desks.into_iter().map(|(link, network)| async move {
        let summary = link.within(SUMMARY_WAIT, ApiRequest::DeskSummary).await;
        Seen {
            name: name_of(&saved_accounts(state, network), &link.address),
            link,
            network,
            summary,
        }
    }))
    .await;
    for desk in &seen {
        let value = desk.summary.as_ref().ok();
        let value = value.and_then(|row| row["account_value"].as_f64());
        if let Some(value) = value.filter(|v| v.is_finite()) {
            state
                .board
                .equities(desk.network)
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(desk.link.address.clone(), value);
        }
    }
    seen
}

/// Every running desk, the one on screen first, with its summary.
pub(super) async fn desk_rows(state: &Shared) -> Vec<Value> {
    rows_of(look_at_desks(state).await).await
}

async fn rows_of(seen: Vec<Seen>) -> Vec<Value> {
    // with more than one desk, each row carries what its account made or lost since the UTC day
    // began (the Multi-Account Desk shows it); a single desk has nothing to compare it with
    let many = seen.len() >= 2;
    let rows = seen.into_iter().enumerate().map(|(at, desk)| async move {
        let day = match &desk.summary {
            Ok(_) if many => desk
                .link
                .within(SUMMARY_WAIT, ApiRequest::DayPnl)
                .await
                .ok(),
            _ => None,
        };
        let mut row = desks::desk_row(&desk.link.address, &desk.name, at == 0, desk.summary);
        if let Some(day) = day {
            row["day"] = day;
        }
        row
    });
    join_all(rows).await
}

/// Whether the desk of this account leads or follows in the copy that runs.
async fn in_copy(state: &Shared, address: &str, network: Network) -> bool {
    state.copy.lock().await.as_ref().is_some_and(|runner| {
        runner.network.is_none_or(|on| on == network)
            && (runner.config.leader == address
                || runner.config.followers.iter().any(|f| f.address == address))
    })
}

/// `Err` while the desk on screen leads or follows in the copy that runs: a switch that ends it would leave the copy
/// going on without it, and the leader's closes with nobody to make them. A copy that is over holds no desk.
pub(super) async fn screen_out_of_copy(state: &Shared) -> Result<(), String> {
    let (shown, network) = state.board.front();
    let copy = state.copy.lock().await;
    let runs = copy.as_ref().is_some_and(|c| c.status().running);
    drop(copy);
    match runs && in_copy(state, &shown.address, network).await {
        true => Err(COPY_HOLDS_THE_SCREEN.to_string()),
        false => Ok(()),
    }
}

/// What a switch that would end the desk on screen says while that desk takes part in the copy.
const COPY_HOLDS_THE_SCREEN: &str =
    "the desk on screen takes part in the copy that runs: press Stop copying in Copy / Lead first, then try again";

async fn copy_status(state: &Shared) -> Value {
    match state.copy.lock().await.as_ref() {
        Some(runner) => serde_json::to_value(runner.status()).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

pub(super) async fn desks_list(State(state): State<Shared>) -> Response {
    let rows = desk_rows(&state).await;
    let copy = copy_status(&state).await;
    reply(Ok(
        json!({ "desks": rows, "copy": copy, "max_desks": MAX_DESKS, "max_desks_why": DESKS_LIMIT_WHY }),
    ))
}

#[derive(Deserialize)]
pub(super) struct DeskBody {
    address: String,
}

/// Starts a desk of another saved account in the background, in PAPER (LIVE is confirmed on
/// screen, for that account, like any switch to LIVE).
pub(super) async fn desks_start(
    State(state): State<Shared>,
    Json(body): Json<DeskBody>,
) -> Response {
    reply(start_background(&state, &body.address).await)
}

async fn start_background(state: &Shared, text: &str) -> Result<Value, String> {
    let address = account_of(text)?;
    let _turn = turn(state).await?;
    let (front, network) = state.board.front();
    if front.address == address {
        return Err("that account is the one on screen".into());
    }
    let running: Vec<(String, Network)> = {
        let desks = state.desks.lock().await;
        desks
            .iter()
            .map(|d| (d.address.clone(), d.network))
            .collect()
    };
    if running.contains(&(address.clone(), network)) {
        return Err(format!("a desk of {} runs already", desks::short(&address)));
    }
    if running.len() + 1 >= MAX_DESKS {
        return Err(format!(
            "at most {MAX_DESKS} desks run at once ({DESKS_LIMIT_WHY}): stop one in the desks list"
        ));
    }
    let mut handle = spawn_desk(state, network, &address)?;
    // off screen from its first moment: the desk in front keeps the browser and the recording
    mute(&handle.link(&address), true).await;
    let exec_mode = handle.exec_mode;
    let mut desks = state.desks.lock().await;
    // QUIT ENGINE has taken the desks it is to stop: this one would run on alone
    if state.stopping.load(Ordering::SeqCst) {
        drop(desks);
        handle.shutdown().await;
        return Err(STOPPING.into());
    }
    desks.push(Desk {
        address: address.clone(),
        network,
        handle,
        since_ms: now_ms(),
        leaves: false,
        idle_looks: 0,
    });
    Ok(json!({ "address": address, "network": network, "exec_mode": exec_mode }))
}

/// A new desk of a saved account, in PAPER.
fn spawn_desk(state: &Shared, network: Network, address: &str) -> Result<CoreHandle, String> {
    let mut cfg = state
        .cfg
        .read()
        .map_err(|_| "config lock poisoned")?
        .clone();
    cfg.select_account(network, address)
        .map_err(|e| format!("{e:#}"))?;
    let (ui, ext) = (state.ui.clone(), state.ext.link());
    (state.spawn_core)(cfg, network, ExecMode::Paper, ui, ext)
}

/// A desk that leaves the screen says nothing more to the browser and hands over the recording; one that comes to it
/// starts to. One that does not answer now hears it with the rest, when it does.
async fn mute(desk: &DeskLink, on: bool) {
    let _ = desk.within(TELL_WAIT, ApiRequest::MuteUi(on)).await;
}

/// Stops a desk in the background: its engines stop and cancel their orders (StopAll), the
/// positions and their exchange stops stay, as with QUIT ENGINE.
pub(super) async fn desks_stop(
    State(state): State<Shared>,
    Json(body): Json<DeskBody>,
) -> Response {
    reply(stop_background(&state, &body.address).await)
}

async fn stop_background(state: &Shared, text: &str) -> Result<Value, String> {
    let address = account_of(text)?;
    let _turn = turn(state).await?;
    let shown = state.board.network();
    // of two desks of one address, on the two networks, the one of the network on screen is meant
    let found = {
        let desks = state.desks.lock().await;
        let mut of_it = desks.iter().filter(|d| d.address == address);
        let first = of_it.clone().find(|d| d.network == shown);
        first
            .or_else(|| of_it.next())
            .map(|d| (d.link(), d.network))
    };
    let network = found.as_ref().map_or(shown, |(_, network)| *network);
    if in_copy(state, &address, network).await {
        return Err("that desk takes part in the copy: stop the copy first".to_string());
    }
    if let Some(owed) = copied_close_owed(found.map(|(link, _)| link)).await {
        return Err(format!("that desk still has {owed}"));
    }
    stop_desk(take_out(state, &address, network).await?).await;
    Ok(json!({ "stopped": address }))
}

/// Takes a desk out of the background, to be ended. Not while an emergency button is at work on it.
async fn take_out(state: &Shared, address: &str, network: Network) -> Result<Desk, String> {
    let mut desks = state.desks.lock().await;
    state.board.calm()?;
    let at = desks
        .iter()
        .position(|d| d.address == address && d.network == network)
        .ok_or("no desk of that account runs in the background")?;
    Ok(desks.remove(at))
}

/// The close a desk still owes a leader: it would be made by nobody once the desk is gone. (A desk
/// that does not answer can be stopped.)
pub(super) async fn copied_close_owed(desk: Option<DeskLink>) -> Option<String> {
    let blockers = work_of(&desk?, SUMMARY_WAIT).await.ok()?;
    blockers
        .into_iter()
        .find(|b| b.starts_with(COPIED_CLOSE_OWED))
}

/// What a desk still has to do, in words: it cannot be ended or moved to another account while there is any.
async fn work_of(desk: &DeskLink, wait: Duration) -> Result<Vec<String>, String> {
    let active = desk.within(wait, ApiRequest::ActiveCount).await?;
    Ok(blocker_list(&active))
}

async fn stop_desk(mut desk: Desk) {
    // (a desk that does not answer is let go: nobody waits for it for ever)
    let _ = tokio::time::timeout(STOP_WAIT, desk.handle.stop_everything()).await;
    desk.handle.shutdown().await;
}

/// The account on screen becomes `address`. The desk that leaves the screen goes on in the
/// background when it has work (running engines, stops, protectors), takes part in the copy or does not say, and
/// stops otherwise; a desk of `address` already running in the background comes to the front
/// as it is (its mode included), otherwise a new desk starts in PAPER.
pub(super) async fn switch_account(state: &Shared, text: &str) -> Result<Value, String> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    let target = account_of(text)?;
    let _turn = turn(state).await?;
    let exec_mode = {
        let core = state.core.read().await;
        crate::request_key::as_shown(core.exec_mode, core.network)?;
        core.exec_mode
    };
    let (front, network) = state.board.front();
    let summary = front.within(ASK_WAIT, ApiRequest::DeskSummary);
    let (summary, work) = tokio::join!(summary, work_of(&front, ASK_WAIT));
    // the account the desk on screen really trades (its own word; of one that says nothing, the one it was started for)
    let current = match summary {
        Ok(summary) => summary["account"].as_str().map(str::to_ascii_lowercase),
        Err(_) => Some(front.address.clone()).filter(|a| !a.is_empty()),
    };
    if current.as_deref() == Some(target.as_str()) {
        return Ok(json!({ "network": network, "exec_mode": exec_mode, "unchanged": true }));
    }
    // engines go on in the background with their desk; a script strategy belongs to the desk on screen and is stopped by
    // a person first
    let scripts = crate::script_runner::running(&state.strategies).await;
    if !scripts.is_empty() {
        return Err(format!("{STOP_ENGINES_FIRST}: {}.", scripts.join(", ")));
    }
    let idle = work.as_ref().is_ok_and(Vec::is_empty);
    let copying = match &current {
        Some(address) => in_copy(state, address, network).await,
        None => false,
    };
    if !idle || copying {
        // a desk without an account has nothing to run in the background under
        if current.is_none() {
            return Err(engines_first(&work?));
        }
        let desks = state.desks.lock().await;
        let waits = desks
            .iter()
            .any(|d| d.address == target && d.network == network);
        if desks.len() + 1 >= MAX_DESKS && !waits {
            return Err(format!(
                "at most {MAX_DESKS} desks run at once ({DESKS_LIMIT_WHY}): stop one in the desks list first"
            ));
        }
    }
    // the desk leaving the screen says nothing more to the browser and hands over the recording
    mute(&front, true).await;
    let shown = show(state, &target, network, current.clone(), !copying).await;
    let (mut summary, old) = match shown {
        Ok(shown) => shown,
        Err(error) => {
            let _ = front.send(ApiRequest::MuteUi(false));
            return Err(error);
        }
    };
    if summary["resumed"] == true {
        let (link, _) = state.board.front();
        mute(&link, false).await;
        let _ = link.within(TELL_WAIT, ApiRequest::Resync).await;
    }
    // Where a request of the page came in between, the desk has work by now: it is asked again, and only one that says
    // it has none is ended. (It may be one desk more than there are places for: that is better than a lost engine.)
    let ended = match (old, &current) {
        (Some(old), _) => Some(old),
        (None, Some(address)) if idle && !copying => match work_of(&front, ASK_WAIT).await {
            Ok(work) if work.is_empty() => take_out(state, address, network).await.ok(),
            _ => None,
        }
        .map(|desk| desk.handle),
        _ => None,
    };
    summary["left_running"] = match ended {
        Some(mut desk) => {
            desk.shutdown().await;
            Value::Null
        }
        None => json!(current),
    };
    let core = state.core.read().await;
    note_live_readiness(&core, &mut summary).await;
    Ok(summary)
}

/// Brings the desk of `target` to the screen, from the background or a new one, and leaves the one before it in the
/// background as the desk of `current` (`leaves`: until its work is done). Answers the words about the new one and the
/// old one where it has no account to run under (only that one is asked here, with a deadline: `core` and `desks` are
/// held for a moment otherwise).
async fn show(
    state: &Shared,
    target: &str,
    network: Network,
    current: Option<String>,
    leaves: bool,
) -> Result<(Value, Option<CoreHandle>), String> {
    let mut core = core_for_change(state).await?;
    // QUIT ENGINE while the switch waited for the core: nothing is written, nothing starts
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    // a desk without an account has nothing to run in the background under: what began on it while the switch waited is
    // not ended with it
    if current.is_none() {
        let work = blocker_list(&ask_held(&core, ApiRequest::ActiveCount).await?);
        if !work.is_empty() {
            return Err(engines_first(&work));
        }
    }
    let is_it = |d: &Desk| d.address == target && d.network == network;
    let waits = state.desks.lock().await.iter().any(is_it);
    let fresh = match waits {
        true => None,
        false => Some(spawn_desk(state, network, target)?),
    };
    let mut desks = state.desks.lock().await;
    let chosen = match state.stopping.load(Ordering::SeqCst) {
        true => Err(STOPPING.into()),
        false => edit_config(state, |cfg| cfg.select_account(network, target)),
    };
    let waiting = match &chosen {
        Ok(_) => desks
            .iter()
            .position(is_it)
            .map(|at| desks.remove(at).handle),
        Err(_) => None,
    };
    let (fresh, resumed) = match (chosen, fresh, waiting) {
        (Ok(_), _, Some(waiting)) => (waiting, true),
        (Ok(_), Some(fresh), None) => (fresh, false),
        (chosen, fresh, _) => {
            drop(desks);
            drop(core);
            if let Some(mut fresh) = fresh {
                fresh.shutdown().await;
            }
            return Err(chosen.err().unwrap_or_else(|| STOPPING.into()));
        }
    };
    let mut summary = json!({
        "network": fresh.network,
        "exec_mode": fresh.exec_mode,
        "live_blockers": fresh.live_blockers,
        "resumed": resumed,
    });
    crate::core::add_mode(&mut summary, fresh.mode_view());
    let old = match state.board.bring(&mut core, fresh, target, false) {
        Ok(old) | Err(old) => old,
    };
    let Some(address) = current else {
        return Ok((summary, Some(old)));
    };
    desks.push(Desk {
        address,
        network,
        handle: old,
        since_ms: now_ms(),
        leaves,
        idle_looks: 0,
    });
    Ok((summary, None))
}

/// The account the config now names has a desk in the background: it comes to the screen as it is, in the place of
/// `core` (which has nothing left to do and ends), instead of a second desk beside it. `None`: it has none.
pub(super) async fn bring_back(
    state: &Shared,
    core: &mut CoreHandle,
    address: &str,
) -> Option<Result<Value, String>> {
    let (front, network) = state.board.front();
    let is_it = |d: &Desk| d.address == address && d.network == network;
    if !state.desks.lock().await.iter().any(is_it) {
        return None;
    }
    mute(&front, true).await;
    let old = {
        let mut desks = state.desks.lock().await;
        let at = desks.iter().position(is_it)?;
        let mut desk = desks.remove(at);
        match state.board.bring(core, desk.handle, address, true) {
            Ok(old) => Ok(old),
            Err(waiting) => {
                desk.handle = waiting;
                desks.insert(at, desk);
                Err(PRESS_AT_WORK.to_string())
            }
        }
    };
    let mut old = match old {
        Ok(old) => old,
        Err(error) => {
            let _ = front.send(ApiRequest::MuteUi(false));
            return Some(Err(error));
        }
    };
    let link = core.link(address);
    mute(&link, false).await;
    let _ = link.within(TELL_WAIT, ApiRequest::Resync).await;
    old.shutdown().await;
    let mut summary = json!({
        "network": core.network,
        "exec_mode": core.exec_mode,
        "live_blockers": core.live_blockers,
        "resumed": true,
    });
    crate::core::add_mode(&mut summary, core.mode_view());
    Some(Ok(summary))
}

/// The copy settings of the network on screen, the status of the copy that runs and the note about a
/// settings file that was set aside: what `GET /api/copy` answers.
async fn copy_view(state: &Shared) -> Value {
    let network = state.board.network();
    let dir = state.cfg.read().map(|cfg| cfg.dir()).unwrap_or_default();
    let (saved, note) = desks::load_copy(&dir);
    let status = copy_status(state).await;
    json!({
        "config": saved.get(&network.to_string()),
        "status": status,
        "note": note,
    })
}

pub(super) async fn copy_get(State(state): State<Shared>) -> Response {
    reply(Ok(copy_view(&state).await))
}

/// The accounts that lead or follow in the copy settings (the one that runs, else the saved ones).
pub(super) fn group_members(
    saved: Option<&CopyConfig>,
    running: Option<&CopyConfig>,
) -> std::collections::HashSet<String> {
    [running, saved]
        .into_iter()
        .flatten()
        .flat_map(|config| {
            std::iter::once(config.leader.clone())
                .chain(config.followers.iter().map(|f| f.address.clone()))
        })
        .map(|address| address.to_ascii_lowercase())
        .collect()
}

/// Marks the sub-accounts of a `discover` answer that already lead or follow in the copy settings.
pub(super) async fn mark_in_group(state: &Shared, answer: &mut Value) {
    let network = state.board.network();
    let dir = state.cfg.read().map(|cfg| cfg.dir()).unwrap_or_default();
    let (saved, _) = desks::load_copy(&dir);
    let members = {
        let copy = state.copy.lock().await;
        let running = copy
            .as_ref()
            .filter(|runner| runner.network.is_none_or(|on| on == network));
        group_members(
            saved.get(&network.to_string()),
            running.map(|runner| &runner.config),
        )
    };
    // (indexing a missing key for writing would add it)
    let subs = answer.get_mut("sub_accounts").and_then(Value::as_array_mut);
    for sub in subs.into_iter().flatten() {
        let held = sub["address"]
            .as_str()
            .is_some_and(|a| members.contains(&a.to_ascii_lowercase()));
        sub["in_group"] = json!(held);
    }
}

#[derive(Deserialize)]
pub(super) struct FollowerAddBody {
    address: String,
    #[serde(default)]
    name: Option<String>,
}

/// One-click `Add to Multi-Account Desk`: the account is saved if it is not yet, and joins the copy
/// settings as a follower that is SWITCHED OFF (a fixed 1x, no cap), whatever the leader does. With no
/// settings yet the account on screen becomes the leader. Arming still asks for the follower's own
/// verified agent when copying starts.
pub(super) async fn copy_follower_add(
    State(state): State<Shared>,
    Json(body): Json<FollowerAddBody>,
) -> Response {
    let added = follower_add(&state, body).await;
    match added {
        Ok(()) => reply(Ok(copy_view(&state).await)),
        Err(error) => reply(Err(error)),
    }
}

async fn follower_add(state: &Shared, body: FollowerAddBody) -> Result<(), String> {
    // held to the end: a copy cannot start in the middle of an edit of its settings
    let _turn = turn(state).await?;
    if state.copy.lock().await.is_some() {
        return Err("copying runs: stop copying first".to_string());
    }
    let address = account_of(&body.address)?;
    // the settings are those of the network the page shows
    {
        let core = state.core.read().await;
        crate::request_key::as_shown(core.exec_mode, core.network)?;
    }
    let (front, network) = state.board.front();
    if front.address.is_empty() {
        return Err("no account is on screen to lead the copy: connect a wallet first".into());
    }
    let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
    let (all, _) = desks::load_copy(&dir);
    let mut config = all
        .get(&network.to_string())
        .cloned()
        .unwrap_or(CopyConfig {
            stagger_ms: None,
            leader: front.address.clone(),
            followers: Vec::new(),
            slippage_bps: desks::DEFAULT_COPY_SLIPPAGE_BPS,
            group: Default::default(),
        });
    if address == config.leader {
        return Err("the leader cannot follow itself".to_string());
    }
    if config.followers.iter().any(|f| f.address == address) {
        return Err(format!(
            "{} follows already: it is in the Multi-Account Desk",
            desks::short(&address)
        ));
    }
    if config.followers.len() >= desks::MAX_FOLLOWERS {
        return Err(format!(
            "a leader has 1 to {} followers: this copy has {} already",
            desks::MAX_FOLLOWERS,
            config.followers.len()
        ));
    }
    // the account is saved before it is named in the settings; a name is given when none was
    let known = saved_accounts(state, network);
    if !known.iter().any(|(a, _)| *a == address) {
        let name = body
            .name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map_or_else(|| desks::short(&address), str::to_string);
        edit_config(state, |cfg| cfg.save_account(network, &name, &address))?;
        let accounts = state
            .cfg
            .read()
            .map(|cfg| cfg.accounts(network))
            .unwrap_or_default();
        // the list is on file: a desk that does not answer now has it when it does
        let _ = front
            .within(TELL_WAIT, ApiRequest::SetAccounts(accounts))
            .await;
    }
    config.followers.push(desks::Follower {
        address,
        sizing: desks::Sizing::Fixed(1.0),
        max_order_usd: None,
        max_position_usd: None,
        kill_loss_usd: None,
        enabled: false,
    });
    let saved: Vec<String> = saved_accounts(state, network)
        .into_iter()
        .map(|(a, _)| a)
        .collect();
    let checked = config.checked(&saved)?;
    desks::save_copy(&dir, network, &checked)?;
    Ok(())
}

asked! {
    CopyConfig { "followers": desks::Follower, "group": desks::GroupLimits },
    desks::Follower,
    desks::GroupLimits,
}

/// Saves the copy settings of the network on screen (checked first); a running copy keeps the
/// settings it started with until it is started again.
pub(super) async fn copy_save(
    State(state): State<Shared>,
    Strict(body): Strict<CopyConfig>,
) -> Response {
    let result = async {
        let _turn = turn(&state).await?;
        let network = state.board.network();
        let saved: Vec<String> = saved_accounts(&state, network)
            .into_iter()
            .map(|(a, _)| a)
            .collect();
        let checked = body.checked(&saved)?;
        let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
        desks::save_copy(&dir, network, &checked)?;
        serde_json::to_value(&checked).map_err(|e| e.to_string())
    }
    .await;
    reply(result)
}

/// Starts copying with the saved settings: the leader and every enabled follower must have a
/// running desk (on screen or in the background).
pub(super) async fn copy_start(State(state): State<Shared>) -> Response {
    reply(start_copy(&state).await)
}

async fn start_copy(state: &Shared) -> Result<Value, String> {
    let stops = state.board.lock().stops;
    let _turn = turn(state).await?;
    if state.copy.lock().await.is_some() {
        return Err("the copy runs already: stop it first to change it".to_string());
    }
    // The desk on screen is taken into the copy here, in the turn a switch of mode, network or account takes,
    // and the window that pressed Start is asked once more what it shows: the route was called a moment ago, and
    // a switch may have ended since. A copy started from a window that shows PAPER is not armed on a desk that
    // has become LIVE; after this line the copy holds the desk it was shown.
    let network = {
        let core = state.core.read().await;
        crate::request_key::as_shown(core.exec_mode, core.network)?;
        core.network
    };
    let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
    let (saved, _) = desks::load_copy(&dir);
    let config = saved
        .get(&network.to_string())
        .cloned()
        .ok_or("no copy settings saved for this network")?;
    let names: HashMap<String, String> = saved_accounts(state, network).into_iter().collect();
    let accounts: Vec<String> = names.keys().cloned().collect();
    let config = config.checked(&accounts)?;
    let enabled = config.followers.iter().filter(|f| f.enabled).count();
    if let Some(refusal) = desks::copy_desks_refusal(enabled) {
        return Err(refusal);
    }
    // every desk is asked at once, and the equities are read on the way, for the first fills
    let mut running = look_at_desks(state).await;
    running.retain(|desk| desk.network == network);
    let find = |address: &str| running.iter().find(|desk| desk.link.address == address);
    let leader = find(&config.leader).ok_or_else(|| {
        format!(
            "no desk of the leader {} runs: show it or start it in the background",
            desks::short(&config.leader)
        )
    })?;
    let mut followers = Vec::new();
    let mut group = vec![leader];
    for follower in &config.followers {
        match find(&follower.address) {
            Some(desk) => {
                followers.push((follower.clone(), desk.link.clone()));
                group.extend(follower.enabled.then_some(desk));
            }
            None if !follower.enabled => {}
            None => {
                return Err(format!(
                    "no desk of the follower {} runs: start it in the background first",
                    desks::short(&follower.address)
                ))
            }
        }
    }
    // every desk that is to send real orders must have its own verified agent: the page says
    // which account lacks what, and so does this refusal
    let mut missing = Vec::new();
    for desk in group {
        let (address, name) = (&desk.link.address, &desk.name);
        match &desk.summary {
            Ok(summary) => missing.extend(lacks(address, name, summary)),
            Err(error) => missing.push(desks_group::Lack {
                address: address.clone(),
                what: "no_desk",
                text: format!(
                    "{name} ({}): its desk did not answer ({error})",
                    desks::short(address)
                ),
            }),
        }
    }
    if !missing.is_empty() {
        return Err(format!("copying is not armed: {}", lacks_text(&missing)));
    }
    let equities = state.board.equities(network);
    let at_work = state.board.at_work.clone();
    let mut runner = CopyRunner::start_with(
        at_work,
        config,
        leader.link.clone(),
        followers,
        equities,
        names,
    )
    .await?;
    runner.network = Some(network);
    let status = serde_json::to_value(runner.status()).map_err(|e| e.to_string())?;
    let mut copy = state.copy.lock().await;
    // what was pressed while the desks were asked holds: nothing starts after it
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.to_string());
    }
    if state.board.lock().stops != stops {
        return Err("copying was stopped while it was starting: start it again".into());
    }
    *copy = Some(runner);
    Ok(status)
}

pub(super) async fn copy_stop(State(state): State<Shared>) -> Response {
    state.board.lock().stops += 1;
    let stopped = state.copy.lock().await.take();
    reply(Ok(json!({ "stopped": stopped.is_some() })))
}

/// What the preview is asked about: the settings as the form holds them (default: the saved
/// ones), and a trade to try them on (default: the leader's last fill).
#[derive(Deserialize, Default)]
pub(super) struct PreviewBody {
    #[serde(default)]
    config: Option<CopyConfig>,
    #[serde(default)]
    example: Option<Example>,
}

#[derive(Deserialize)]
struct Example {
    coin: String,
    is_buy: bool,
    sz: f64,
    /// the leader's position on the market before the trade (default: flat)
    #[serde(default)]
    start_position: f64,
}

/// The verdict of one follower's preview row, in one word the page keys its look on.
fn verdict_of(answer: &Value) -> &'static str {
    let orders = answer["orders"].as_array().is_some_and(|o| !o.is_empty());
    let cut = answer["skipped"].as_array().is_some_and(|s| !s.is_empty());
    match (orders, cut, answer["held_back"].is_null()) {
        (_, _, false) => "held",
        (false, _, true) => "nothing",
        (true, true, true) => "cut",
        (true, false, true) => "sends",
    }
}

/// What each follower would do with the leader's last fill (or an example), and why something is
/// cut or left out: each follower's own desk works its order out exactly as it would for a real
/// one and sends nothing.
pub(super) async fn copy_preview(
    State(state): State<Shared>,
    Json(body): Json<PreviewBody>,
) -> Response {
    reply(preview(&state, body).await)
}

async fn preview(state: &Shared, body: PreviewBody) -> Result<Value, String> {
    let network = state.board.network();
    let saved = saved_accounts(state, network);
    let addresses: Vec<String> = saved.iter().map(|(a, _)| a.clone()).collect();
    let config = match body.config {
        Some(config) => config.checked(&addresses)?,
        None => {
            let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
            let (all, _) = desks::load_copy(&dir);
            all.get(&network.to_string())
                .cloned()
                .ok_or("no copy settings yet: choose a leader and a follower first")?
                .checked(&addresses)?
        }
    };
    // the equities as they are now
    look_at_desks(state).await;
    let links = desks_on(state, network).await;
    let find = |address: &str| links.iter().find(|l| l.address == address).cloned();
    let leader = find(&config.leader).ok_or_else(|| {
        format!(
            "no desk of the leader {} runs: show it or start it in the background",
            desks::short(&config.leader)
        )
    })?;
    // the trade: the one given, or what the leader did last
    let (source, fill) = match body.example {
        Some(example) => (
            "example",
            crate::core::CopyFill {
                tid: 0,
                coin: example.coin.clone(),
                is_buy: example.is_buy,
                sz: example.sz,
                px: 0.0,
                start_position: example.start_position,
                time_ms: now_ms(),
                spot: false,
            },
        ),
        None => {
            let last = leader.within(ASK_WAIT, ApiRequest::CopyLastFill).await?;
            (
                "last fill",
                crate::core::CopyFill {
                    tid: last["tid"].as_u64().unwrap_or(0),
                    coin: last["coin"].as_str().unwrap_or_default().to_string(),
                    is_buy: last["is_buy"].as_bool().unwrap_or(true),
                    sz: last["sz"].as_f64().unwrap_or(0.0),
                    px: last["px"].as_f64().unwrap_or(0.0),
                    start_position: last["start_position"].as_f64().unwrap_or(0.0),
                    time_ms: last["time_ms"].as_u64().unwrap_or(0),
                    spot: last["spot"].as_bool().unwrap_or(false),
                },
            )
        }
    };
    let batch = CopyBatch::of(&fill);
    let equities = state.board.equities(network);
    let equity_of = |address: &str| {
        equities
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(address)
            .copied()
    };
    let leader_equity = equity_of(&config.leader);
    let mut rows = Vec::new();
    for follower in &config.followers {
        let name = name_of(&saved, &follower.address);
        let base = |verdict: &str, note: Option<String>| {
            json!({
                "address": follower.address,
                "name": name,
                "enabled": follower.enabled,
                "verdict": verdict,
                "note": note,
                "orders": [],
                "skipped": [],
                "held_back": null,
            })
        };
        if !follower.enabled {
            rows.push(base("off", Some("switched off in the settings".into())));
            continue;
        }
        let own = equity_of(&follower.address);
        let ratio = match ratio_of(follower, leader_equity, own) {
            Ok(ratio) => ratio,
            // what closes needs no share: it is a part of what the copy holds
            Err(words) if batch.reduce > 0.0 => desks::Ratio { value: 0.0, words },
            Err(why) => {
                rows.push(base("nothing", Some(why)));
                continue;
            }
        };
        let Some(link) = find(&follower.address) else {
            rows.push(base(
                "no_desk",
                Some("no desk of this account runs: start it in the background first".to_string()),
            ));
            continue;
        };
        let order = match plan_order(&config, follower, &batch, leader_equity, own) {
            Ok(order) => order,
            Err(why) => {
                rows.push(base("nothing", Some(why)));
                continue;
            }
        };
        // the desk follows the market first: a market it does not work on has no book yet
        let _ = desks_group::warm(&link, &order.coin, Duration::from_millis(1_500)).await;
        let follow = crate::core::FollowOrder {
            order,
            leader: config.leader.clone(),
            part: batch.part(),
        };
        let answer = link
            .within(ASK_WAIT, ApiRequest::CopyFollowPreview(follow))
            .await;
        match answer {
            Ok(mut answer) => {
                let verdict = verdict_of(&answer);
                answer["address"] = json!(follower.address);
                answer["name"] = json!(name);
                answer["enabled"] = json!(true);
                answer["verdict"] = json!(verdict);
                answer["ratio"] = json!(ratio.value);
                answer["ratio_words"] = json!(ratio.words);
                answer["follower_sz"] =
                    json!({ "reduce": answer["reduce_wanted"], "open": batch.open * ratio.value });
                rows.push(answer);
            }
            Err(why) => {
                let mut row = base("error", Some(why));
                row["ratio"] = json!(ratio.value);
                row["ratio_words"] = json!(ratio.words);
                rows.push(row);
            }
        }
    }
    Ok(json!({
        "source": source,
        "leader": config.leader,
        "leader_equity": leader_equity,
        "fill": {
            "coin": batch.coin,
            "is_buy": batch.is_buy,
            "sz": batch.sz,
            "reduce": batch.reduce,
            "open": batch.open,
            "px": fill.px,
            "spot": batch.spot,
            "start_position": fill.start_position,
        },
        "rows": rows,
    }))
}

#[derive(Deserialize)]
pub(super) struct AlignBody {
    follower: String,
    coin: String,
}

/// `POST /api/copy/align` (the button of a GROUP DIRECTION DESYNC): closes the follower's
/// position on the market at once - a reduce-only close, it opens nothing. The follower is flat
/// there afterwards and takes the leader's next fills on that market as they come.
pub(super) async fn copy_align(
    State(state): State<Shared>,
    Json(body): Json<AlignBody>,
) -> Response {
    reply(align(&state, body).await)
}

async fn align(state: &Shared, body: AlignBody) -> Result<Value, String> {
    // the desks as they are at the press, each with its own account: a switch that comes now changes nothing
    let (_press, running) = press(state).await;
    let wanted = body.follower.to_ascii_lowercase();
    let network = {
        let copy = state.copy.lock().await;
        let follows = |runner: &&CopyRunner| {
            let mut followers = runner.config.followers.iter();
            followers.any(|f| f.address.eq_ignore_ascii_case(&wanted))
        };
        let runner = copy.as_ref().filter(follows);
        let runner = runner.ok_or("this account is not a follower of the running copy")?;
        runner.network.unwrap_or_else(|| state.board.network())
    };
    let (link, _) = running
        .into_iter()
        .find(|(link, on)| *on == network && link.address.eq_ignore_ascii_case(&wanted))
        .ok_or("the follower's desk is not running")?;
    let close = link.send(ApiRequest::ClosePosition {
        coin: body.coin.clone(),
        fraction: 1.0,
        maker: false,
    })?;
    let answer = tokio::time::timeout(ALIGN_WAIT, close)
        .await
        .map_err(|_| {
            format!(
                "the desk did not answer in {} s: look at its {} position before you press again",
                ALIGN_WAIT.as_secs(),
                body.coin
            )
        })??;
    Ok(json!({ "follower": wanted, "coin": body.coin, "closed": answer }))
}

/// FLATTEN ALL ACCOUNTS: copying stops, then every desk of the group cancels and flattens, all at
/// once, each through its own guards. The group is the leader and the followers of the copy (the
/// running one's settings, else the saved ones); without any settings, every desk that runs. The
/// answer is the report, account by account: the ones whose desk does not run or does not answer too.
pub(super) async fn copy_flatten_all(State(state): State<Shared>) -> Response {
    // a task of its own: a page that goes away in the middle does not cut the flatten short
    let task = tokio::spawn(async move { flatten_group(&state).await });
    reply(
        task.await
            .unwrap_or_else(|_| Err("the flatten was interrupted".to_string())),
    )
}

async fn flatten_group(state: &Shared) -> Result<Value, String> {
    let (_press, running) = press(state).await;
    // copying stops first: nothing copied goes out from here on, and a start of the copy that is under way ends
    state.board.lock().stops += 1;
    // the settings of the running copy, else the saved ones
    let halted = {
        let copy = state.copy.lock().await;
        copy.as_ref().map(|runner| {
            runner.halt("copying stopped: FLATTEN ALL ACCOUNTS was pressed");
            (runner.config.clone(), runner.network)
        })
    };
    let shown = state.board.network();
    let network = halted.as_ref().and_then(|(_, on)| *on).unwrap_or(shown);
    let config = match halted {
        Some((config, _)) => Some(config),
        None => {
            let dir = state.cfg.read().map(|cfg| cfg.dir()).unwrap_or_default();
            desks::load_copy(&dir).0.get(&network.to_string()).cloned()
        }
    };
    let target = |link: &DeskLink, network: Network| Target {
        name: name_of(&saved_accounts(state, network), &link.address),
        link: link.clone(),
    };
    let mut targets: Vec<Target> = Vec::new();
    let mut without_desk: Vec<Outcome> = Vec::new();
    match &config {
        Some(config) => {
            let mut wanted = vec![config.leader.to_ascii_lowercase()];
            for follower in &config.followers {
                let address = follower.address.to_ascii_lowercase();
                if !wanted.contains(&address) {
                    wanted.push(address);
                }
            }
            for address in &wanted {
                let of_it =
                    |(link, on): &&(DeskLink, Network)| *on == network && link.address == *address;
                match running.iter().find(of_it) {
                    Some((link, on)) => targets.push(target(link, *on)),
                    None => {
                        let name = name_of(&saved_accounts(state, network), address);
                        without_desk.push(desks_group::no_desk(address, &name));
                    }
                }
            }
        }
        None => targets.extend(running.iter().map(|(link, on)| target(link, *on))),
    }
    if targets.is_empty() {
        let names: Vec<String> = without_desk
            .iter()
            .map(|account| desks::who(&account.name, &account.address))
            .collect();
        return Err(format!(
            "no desk of the group runs: nothing was cancelled or closed on {}. Start their desks in the background and press again, or close them on Hyperliquid",
            names.join(", ")
        ));
    }
    let mut accounts = flatten_all(&targets, desks_group::FLATTEN_SETTLE).await;
    accounts.extend(without_desk);
    let mut report = GroupReport {
        t_ms: now_ms(),
        reason: "FLATTEN ALL ACCOUNTS".into(),
        flattened: true,
        accounts,
    };
    let line = report.line();
    // unreachable desks are in the report as they are; the rest get the line in their log
    let text = format!("FLATTEN ALL ACCOUNTS was pressed: copying stopped ({line})");
    let noted = note_all(&targets, &text, true).await;
    for outcome in &mut report.accounts {
        if outcome.ok && !noted.iter().any(|(a, ok)| *a == outcome.address && *ok) {
            outcome.text.push_str(" (its log could not be written)");
        }
    }
    if let Some(runner) = state.copy.lock().await.as_ref() {
        runner.record_report(report.clone());
    }
    Ok(desks_group::report_json(&report))
}

/// Once a second: the desks list and the copy's status for the browser (`{"t": "desks"}`); a desk that has nothing
/// left to do in the background gives its place back.
pub(crate) fn spawn_desks_monitor(state: Shared) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut silent = 0;
        loop {
            tick.tick().await;
            if state.stopping.load(Ordering::SeqCst) {
                return;
            }
            let seen = look_at_desks(&state).await;
            tell_if_silent(&state, &seen, &mut silent);
            for (address, network) in finished(&state, &seen).await {
                let state = state.clone();
                tokio::spawn(async move { free(&state, &address, network).await });
            }
            let rows = rows_of(seen).await;
            let copy = copy_status(&state).await;
            let message = json!({ "t": "desks", "desks": rows, "copy": copy, "max_desks": MAX_DESKS, "max_desks_why": DESKS_LIMIT_WHY });
            let _ = state.ui.send(Arc::from(message.to_string()));
        }
    });
}

/// With several desks at work, the one on screen is the only one that shows a person anything: when it has stopped
/// answering, the window says so in its place, once.
fn tell_if_silent(state: &Shared, seen: &[Seen], silent: &mut u32) {
    let (front, rest) = match seen.split_first() {
        Some((front, rest)) if !rest.is_empty() => (front, rest),
        _ => return,
    };
    let Err(error) = &front.summary else {
        *silent = 0;
        return;
    };
    *silent = silent.saturating_add(1);
    if *silent == SILENT_LOOKS {
        let text = format!(
            "{} does not answer ({error}). The other {} go on: look at its positions on Hyperliquid",
            desks::who(&front.name, &front.link.address),
            rest.len()
        );
        tell_person(state, "The desk on screen is silent", text);
    }
}

/// Words for the person that no desk can be asked to show.
fn tell_person(state: &Shared, title: &str, body: String) {
    tracing::warn!("{title}: {body}");
    if let Some(shell) = state.shell.get() {
        let title = title.to_string();
        shell(crate::window::ShellCommand::Notify(crate::window::Toast {
            title,
            body,
        }));
    }
}

/// The desks that went on in the background for their work and have had none for a while.
async fn finished(state: &Shared, seen: &[Seen]) -> Vec<(String, Network)> {
    let mut desks = state.desks.lock().await;
    let mut done = Vec::new();
    for desk in desks.iter_mut().filter(|desk| desk.leaves) {
        let row = seen
            .iter()
            .find(|s| s.link.address == desk.address && s.network == desk.network);
        let idle = row.is_some_and(|s| {
            s.summary.as_ref().is_ok_and(|v| {
                v["active"] == 0
                    && v["flattening"] != true
                    && v["positions"].as_array().is_some_and(Vec::is_empty)
            })
        });
        desk.idle_looks = if idle { desk.idle_looks + 1 } else { 0 };
        if desk.idle_looks >= IDLE_LOOKS {
            // (one that turns out to have something left is asked again after as many looks)
            desk.idle_looks = 0;
            done.push((desk.address.clone(), desk.network));
        }
    }
    done
}

/// Ends such a desk, once it says itself that nothing of it is left: no engine, order, position or bot.
async fn free(state: &Shared, address: &str, network: Network) {
    // a change of the desks is under way: at the next look
    let Ok(_turn) = state.board.turn.try_lock() else {
        return;
    };
    if in_copy(state, address, network).await {
        return;
    }
    let link = {
        let desks = state.desks.lock().await;
        let mut desks = desks.iter();
        desks
            .find(|d| d.address == address && d.network == network && d.leaves)
            .map(Desk::link)
    };
    let Some(link) = link else { return };
    let (work, all) = tokio::join!(
        link.within(ASK_WAIT, ApiRequest::ActiveCount),
        link.within(ASK_WAIT, ApiRequest::ExtState)
    );
    let (Ok(work), Ok(all)) = (work, all) else {
        return;
    };
    let none = |list: &Value| list.as_array().is_some_and(Vec::is_empty);
    // (a market traded and closed stays in the list with a size of 0, for its realized result)
    let flat = |list: &Value| {
        let shut = |row: &Value| row["szi"].as_str().and_then(|s| s.parse().ok()) == Some(0.0);
        list.as_array().is_some_and(|rows| rows.iter().all(shut))
    };
    // a LIVE desk that is not connected does not know what the account holds
    let known = all["exec_mode"] != "live" || all["ws"]["connected"] == true;
    let idle = work["active"] == 0
        && work["bots_leaving"] == 0
        && blocker_list(&work).is_empty()
        && none(&all["orders"])
        && flat(&all["positions"])
        && all["bots"]["working"] == 0;
    if !known || !idle {
        return;
    }
    if let Ok(desk) = take_out(state, address, network).await {
        stop_desk(desk).await;
        tracing::info!(
            "the desk of {} had nothing left to do in the background and was closed",
            desks::short(address)
        );
    }
}

/// QUIT ENGINE: the copy stops and every desk in the background stops its engines and ends, all at once: one that
/// does not answer keeps none of the others at work.
pub(crate) async fn stop_background_desks(state: &Shared) {
    drop(state.copy.lock().await.take());
    let running: Vec<Desk> = std::mem::take(&mut *state.desks.lock().await);
    join_all(running.into_iter().map(stop_desk)).await;
}

/// CANCEL ALL of the tray: every desk at once, the ones in the background too. The person is told of each account
/// that did not confirm.
pub(crate) async fn cancel_all_desks(state: &Shared) {
    let (_press, running) = press(state).await;
    let targets: Vec<Target> = running
        .into_iter()
        .map(|(link, network)| Target {
            name: name_of(&saved_accounts(state, network), &link.address),
            link,
        })
        .collect();
    let (_, outcomes) = tokio::join!(
        crate::script_runner::stop_all(&state.strategies),
        desks_group::cancel_all(&targets)
    );
    let failed: Vec<String> = outcomes
        .iter()
        .filter(|outcome| !outcome.ok)
        .map(|outcome| {
            let who = desks::who(&outcome.name, &outcome.address);
            format!("{who}: {}", outcome.text)
        })
        .collect();
    if failed.is_empty() {
        return;
    }
    let text = format!(
        "not confirmed by {}. Its orders may still rest: look at them on Hyperliquid",
        failed.join("; ")
    );
    let noted = note_all(&targets, &format!("CANCEL ALL: {text}"), true).await;
    // the desk on screen shows it; when that is the silent one, the window does
    if noted.first().is_some_and(|(_, ok)| *ok) {
        tracing::warn!("CANCEL ALL: {text}");
    } else {
        tell_person(state, "CANCEL ALL", text);
    }
}
