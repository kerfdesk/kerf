// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desks of several accounts and the copy between them, as the browser reaches them (see
//! `crate::desks`): the list of running desks, starting and stopping a desk in the background,
//! switching the account on screen without stopping the desk that leaves it, and Copy / Lead: its
//! settings, the preview of what each follower would do, the start (which asks every follower for a
//! verified agent first), and the emergency button of the whole group.

use super::*;
use crate::desks::{
    self, plan_order, ratio_of, CopyBatch, CopyConfig, CopyRunner, Desk, DeskLink, DESKS_LIMIT_WHY,
    MAX_DESKS,
};
use crate::desks_group::{self, flatten_all, lacks, lacks_text, note_all, GroupReport, Target};
use futures_util::future::join_all;
use std::collections::HashMap;
use std::time::Duration;

/// How long the desks list waits for one desk's summary.
const SUMMARY_WAIT: Duration = Duration::from_secs(2);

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

/// The account the desk on screen trades (lowercase hex), from the config.
fn shown_account(state: &Shared, network: Network) -> Option<String> {
    state
        .cfg
        .read()
        .ok()?
        .account_address(network)
        .map(|a| a.to_hex().to_ascii_lowercase())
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

/// Every running desk, the one on screen first, with its summary; the accounts' equity is kept
/// for the copy on the way.
pub(super) async fn desk_rows(state: &Shared) -> Vec<Value> {
    let (shown, network) = {
        let core = state.core.read().await;
        let network = core.network;
        let address = shown_account(state, network).unwrap_or_default();
        (core.link(&address), network)
    };
    let saved = saved_accounts(state, network);
    let mut links: Vec<(DeskLink, bool)> = vec![(shown, true)];
    links.extend(state.desks.lock().await.iter().map(|d| (d.link(), false)));
    let mut rows = Vec::new();
    for (link, on_screen) in links.iter().cloned() {
        let summary = tokio::time::timeout(SUMMARY_WAIT, link.request(ApiRequest::DeskSummary))
            .await
            .unwrap_or_else(|_| Err("no answer within 2 s".into()));
        if let Ok(row) = &summary {
            if let Some(value) = row["account_value"].as_f64().filter(|v| v.is_finite()) {
                state
                    .equities
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .insert(link.address.clone(), value);
            }
        }
        let name = name_of(&saved, &link.address);
        rows.push(desks::desk_row(&link.address, &name, on_screen, summary));
    }
    // with more than one desk, each row carries what its account made or lost since the UTC day
    // began (the Multi-Account Desk shows it); a single desk has nothing to compare it with
    if rows.len() >= 2 {
        let days = join_all(links.iter().map(|(link, _)| async move {
            tokio::time::timeout(SUMMARY_WAIT, link.request(ApiRequest::DayPnl))
                .await
                .ok()
                .and_then(Result::ok)
        }))
        .await;
        for (row, day) in rows.iter_mut().zip(days) {
            if let (Some(day), None) = (day, row.get("error")) {
                row["day"] = day;
            }
        }
    }
    rows
}

/// Whether `address` leads or follows in the copy that runs.
async fn in_copy(state: &Shared, address: &str) -> bool {
    state.copy.lock().await.as_ref().is_some_and(|runner| {
        runner.config.leader == address
            || runner.config.followers.iter().any(|f| f.address == address)
    })
}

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
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    let address = account_of(text)?;
    let network = state.core.read().await.network;
    if shown_account(state, network).as_deref() == Some(address.as_str()) {
        return Err("that account is the one on screen".into());
    }
    let mut running = state.desks.lock().await;
    if running.iter().any(|d| d.address == address) {
        return Err(format!("a desk of {} runs already", desks::short(&address)));
    }
    if running.len() + 1 >= MAX_DESKS {
        return Err(format!(
            "at most {MAX_DESKS} desks run at once ({DESKS_LIMIT_WHY}): stop one in the desks list"
        ));
    }
    let mut cfg = state
        .cfg
        .read()
        .map_err(|_| "config lock poisoned")?
        .clone();
    cfg.select_account(network, &address)
        .map_err(|e| format!("{e:#}"))?;
    let handle = (state.spawn_core)(
        cfg,
        network,
        ExecMode::Paper,
        state.ui.clone(),
        state.ext.link(),
    )?;
    // off screen from its first moment: the desk in front keeps the browser and the recording
    let _ = handle.request(ApiRequest::MuteUi(true)).await;
    let exec_mode = handle.exec_mode;
    running.push(Desk {
        address: address.clone(),
        network,
        handle,
        since_ms: now_ms(),
    });
    Ok(json!({ "address": address, "network": network, "exec_mode": exec_mode }))
}

/// Stops a desk in the background: its engines stop and cancel their orders (StopAll), the
/// positions and their exchange stops stay, as with QUIT ENGINE.
pub(super) async fn desks_stop(
    State(state): State<Shared>,
    Json(body): Json<DeskBody>,
) -> Response {
    let result = async {
        let address = account_of(&body.address)?;
        if in_copy(&state, &address).await {
            return Err("that desk takes part in the copy: stop the copy first".to_string());
        }
        let desk = {
            let mut running = state.desks.lock().await;
            let at = running
                .iter()
                .position(|d| d.address == address)
                .ok_or("no desk of that account runs in the background")?;
            running.remove(at)
        };
        stop_desk(desk).await;
        Ok(json!({ "stopped": address }))
    }
    .await;
    reply(result)
}

async fn stop_desk(mut desk: Desk) {
    desk.handle.stop_everything().await;
    desk.handle.shutdown().await;
}

/// The account on screen becomes `address`. The desk that leaves the screen goes on in the
/// background when it has work (running engines, stops, protectors) or takes part in the copy,
/// and stops otherwise; a desk of `address` already running in the background comes to the front
/// as it is (its mode included), otherwise a new desk starts in PAPER.
pub(super) async fn switch_account(state: &Shared, text: &str) -> Result<Value, String> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    let target = account_of(text)?;
    let mut slot = state.core.write().await;
    // QUIT ENGINE while the switch waited for the core: nothing is written, nothing starts
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    let network = slot.network;
    // the account the desk on screen really trades (its own word, not the file's)
    let current = slot
        .request(ApiRequest::DeskSummary)
        .await
        .ok()
        .and_then(|summary| summary["account"].as_str().map(str::to_ascii_lowercase));
    if current.as_deref() == Some(target.as_str()) {
        return Ok(json!({ "network": network, "exec_mode": slot.exec_mode, "unchanged": true }));
    }
    // engines go on in the background with their desk; a script strategy belongs to the desk on screen and is stopped by
    // a person first
    let scripts = crate::script_runner::running(&state.strategies).await;
    if !scripts.is_empty() {
        return Err(format!("{STOP_ENGINES_FIRST}: {}.", scripts.join(", ")));
    }
    let busy = blockers_of(state, &slot).await.err();
    let copying = match &current {
        Some(address) => in_copy(state, address).await,
        None => false,
    };
    let park = busy.is_some() || copying;
    let mut running = state.desks.lock().await;
    if park {
        // a desk without an account has nothing to run in the background under
        let Some(_) = &current else {
            return Err(busy.unwrap_or_else(|| STOP_ENGINES_FIRST.to_string()));
        };
        if running.len() + 1 >= MAX_DESKS && !running.iter().any(|d| d.address == target) {
            return Err(format!(
                "at most {MAX_DESKS} desks run at once ({DESKS_LIMIT_WHY}): stop one in the desks list first"
            ));
        }
    }
    let waiting = running
        .iter()
        .position(|d| d.address == target && d.network == network)
        .map(|at| running.remove(at));
    let before = match edit_config(state, |cfg| cfg.select_account(network, &target)) {
        Ok(before) => before,
        Err(error) => {
            running.extend(waiting);
            return Err(error);
        }
    };
    // the desk leaving the screen says nothing more to the browser and hands over the recording
    let _ = slot.request(ApiRequest::MuteUi(true)).await;
    let resumed = waiting.is_some();
    let fresh = match waiting {
        Some(desk) => {
            let _ = desk.handle.request(ApiRequest::MuteUi(false)).await;
            let _ = desk.handle.request(ApiRequest::Resync).await;
            desk.handle
        }
        None => {
            let cfg = state
                .cfg
                .read()
                .map_err(|_| "config lock poisoned")?
                .clone();
            match (state.spawn_core)(
                cfg,
                network,
                ExecMode::Paper,
                state.ui.clone(),
                state.ext.link(),
            ) {
                Ok(fresh) => fresh,
                Err(error) => {
                    let section = before.account(network).clone();
                    put_back(state, |cfg| *cfg.account_mut(network) = section);
                    let _ = slot.request(ApiRequest::MuteUi(false)).await;
                    return Err(error);
                }
            }
        }
    };
    let mut summary = json!({
        "network": fresh.network,
        "exec_mode": fresh.exec_mode,
        "live_blockers": fresh.live_blockers,
        "resumed": resumed,
        "left_running": park.then(|| current.clone()).flatten(),
    });
    crate::core::add_mode(&mut summary, fresh.mode_view());
    note_live_readiness(&fresh, &mut summary).await;
    let old = std::mem::replace(&mut *slot, fresh);
    match (park, current) {
        (true, Some(address)) => running.push(Desk {
            address,
            network,
            handle: old,
            since_ms: now_ms(),
        }),
        _ => {
            drop(running);
            let mut old = old;
            old.shutdown().await;
        }
    }
    Ok(summary)
}

/// The copy settings of the network on screen, the status of the copy that runs and the note about a
/// settings file that was set aside: what `GET /api/copy` answers.
async fn copy_view(state: &Shared) -> Value {
    let network = state.core.read().await.network;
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
    let network = state.core.read().await.network;
    let dir = state.cfg.read().map(|cfg| cfg.dir()).unwrap_or_default();
    let (saved, _) = desks::load_copy(&dir);
    let members = {
        let copy = state.copy.lock().await;
        group_members(
            saved.get(&network.to_string()),
            copy.as_ref().map(|runner| &runner.config),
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
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.to_string());
    }
    // held to the end: a copy cannot start in the middle of an edit of its settings
    let copy = state.copy.lock().await;
    if copy.is_some() {
        return Err("copying runs: stop copying first".to_string());
    }
    let address = account_of(&body.address)?;
    let network = state.core.read().await.network;
    let shown = shown_account(state, network)
        .ok_or("no account is on screen to lead the copy: connect a wallet first")?;
    let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
    let (all, _) = desks::load_copy(&dir);
    let mut config = all
        .get(&network.to_string())
        .cloned()
        .unwrap_or(CopyConfig {
            stagger_ms: None,
            leader: shown,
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
        state
            .core
            .read()
            .await
            .request(ApiRequest::SetAccounts(accounts))
            .await?;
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
    drop(copy);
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
        let network = state.core.read().await.network;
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
    let result = async {
        if state.stopping.load(Ordering::SeqCst) {
            return Err(STOPPING.to_string());
        }
        let mut copy = state.copy.lock().await;
        if copy.is_some() {
            return Err("the copy runs already: stop it first to change it".to_string());
        }
        // The desk on screen is taken into the copy here, under the lock a switch of mode, network or account takes,
        // and the window that pressed Start is asked once more what it shows: the route was called a moment ago, and
        // a switch may have ended since. A copy started from a window that shows PAPER is not armed on a desk that
        // has become LIVE; after this line the copy holds the desk it was shown.
        let (network, on_screen) = {
            let core = state.core.read().await;
            crate::request_key::as_shown(core.exec_mode, core.network)?;
            let shown = shown_account(&state, core.network).unwrap_or_default();
            (core.network, core.link(&shown))
        };
        let dir = state.cfg.read().map_err(|_| "config lock poisoned")?.dir();
        let (saved, _) = desks::load_copy(&dir);
        let config = saved
            .get(&network.to_string())
            .cloned()
            .ok_or("no copy settings saved for this network")?;
        let accounts: Vec<String> = saved_accounts(&state, network)
            .into_iter()
            .map(|(a, _)| a)
            .collect();
        let config = config.checked(&accounts)?;
        let enabled = config.followers.iter().filter(|f| f.enabled).count();
        if let Some(refusal) = desks::copy_desks_refusal(enabled) {
            return Err(refusal);
        }
        let names: HashMap<String, String> = saved_accounts(&state, network).into_iter().collect();
        let mut links: Vec<DeskLink> = vec![on_screen];
        links.extend(state.desks.lock().await.iter().map(Desk::link));
        let find = |address: &str| links.iter().find(|l| l.address == address).cloned();
        let leader = find(&config.leader).ok_or_else(|| {
            format!(
                "no desk of the leader {} runs: show it or start it in the background",
                desks::short(&config.leader)
            )
        })?;
        let mut followers = Vec::new();
        for follower in &config.followers {
            match find(&follower.address) {
                Some(link) => followers.push((follower.clone(), link)),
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
        let mut group: Vec<&DeskLink> = vec![&leader];
        group.extend(
            followers
                .iter()
                .filter(|(f, _)| f.enabled)
                .map(|(_, link)| link),
        );
        for link in group {
            let name = name_of(&saved_accounts(&state, network), &link.address);
            match link.request(ApiRequest::DeskSummary).await {
                Ok(summary) => missing.extend(lacks(&link.address, &name, &summary)),
                Err(error) => missing.push(desks_group::Lack {
                    address: link.address.clone(),
                    what: "no_desk",
                    text: format!(
                        "{name} ({}): its desk did not answer ({error})",
                        desks::short(&link.address)
                    ),
                }),
            }
        }
        if !missing.is_empty() {
            return Err(format!("copying is not armed: {}", lacks_text(&missing)));
        }
        // the equities as they are now, for the first fills
        drop(desk_rows(&state).await);
        let runner =
            CopyRunner::start(config, leader, followers, state.equities.clone(), names).await?;
        let status = serde_json::to_value(runner.status()).map_err(|e| e.to_string())?;
        *copy = Some(runner);
        Ok(status)
    }
    .await;
    reply(result)
}

pub(super) async fn copy_stop(State(state): State<Shared>) -> Response {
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

/// Every desk that runs: the one on screen, then the ones in the background.
async fn running_links(state: &Shared, network: Network) -> Vec<DeskLink> {
    let shown = shown_account(state, network).unwrap_or_default();
    let mut links = vec![state.core.read().await.link(&shown)];
    links.extend(state.desks.lock().await.iter().map(Desk::link));
    links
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
    let network = state.core.read().await.network;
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
    drop(desk_rows(state).await);
    let links = running_links(state, network).await;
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
            let last = leader.request(ApiRequest::CopyLastFill).await?;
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
    let equity_of = |address: &str| {
        state
            .equities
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
        let answer = tokio::time::timeout(
            Duration::from_secs(3),
            link.request(ApiRequest::CopyFollowPreview(follow)),
        )
        .await
        .unwrap_or_else(|_| Err("the desk did not answer in 3 s".into()));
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

/// FLATTEN ALL ACCOUNTS: copying stops, then every desk of the group cancels and flattens, all at
/// once, each through its own guards. The group is the leader and the followers of the copy (the
/// running one's settings, else the saved ones); without any settings, every desk that runs. The
/// answer is the report, account by account.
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
    let network = state.core.read().await.network;
    let wanted = body.follower.to_ascii_lowercase();
    let listed = state.copy.lock().await.as_ref().is_some_and(|runner| {
        runner
            .config
            .followers
            .iter()
            .any(|f| f.address.eq_ignore_ascii_case(&wanted))
    });
    if !listed {
        return reply(Err(
            "this account is not a follower of the running copy".into()
        ));
    }
    let Some(link) = running_links(&state, network)
        .await
        .into_iter()
        .find(|link| link.address.eq_ignore_ascii_case(&wanted))
    else {
        return reply(Err("the follower's desk is not running".into()));
    };
    let close = ApiRequest::ClosePosition {
        coin: body.coin.clone(),
        fraction: 1.0,
        maker: false,
    };
    reply(
        link.request(close)
            .await
            .map(|answer| json!({ "follower": wanted, "coin": body.coin, "closed": answer })),
    )
}

pub(super) async fn copy_flatten_all(State(state): State<Shared>) -> Response {
    // a task of its own: a page that goes away in the middle does not cut the flatten short
    let task = tokio::spawn(async move { flatten_group(&state).await });
    reply(
        task.await
            .unwrap_or_else(|_| Err("the flatten was interrupted".to_string())),
    )
}

async fn flatten_group(state: &Shared) -> Result<Value, String> {
    let network = state.core.read().await.network;
    let saved = saved_accounts(state, network);
    let links = running_links(state, network).await;
    // the settings of the running copy, else the saved ones
    let running_config = state.copy.lock().await.as_ref().map(|r| r.config.clone());
    let config = match running_config {
        Some(config) => Some(config),
        None => {
            let dir = state.cfg.read().map(|cfg| cfg.dir()).unwrap_or_default();
            desks::load_copy(&dir).0.get(&network.to_string()).cloned()
        }
    };
    let wanted: Vec<String> = match &config {
        Some(config) => std::iter::once(config.leader.clone())
            .chain(config.followers.iter().map(|f| f.address.clone()))
            .map(|a| a.to_ascii_lowercase())
            .collect(),
        None => links.iter().map(|l| l.address.clone()).collect(),
    };
    let mut targets: Vec<Target> = Vec::new();
    for address in &wanted {
        if let Some(link) = links.iter().find(|l| &l.address == address) {
            if !targets.iter().any(|t| &t.link.address == address) {
                targets.push(Target {
                    name: name_of(&saved, address),
                    link: link.clone(),
                });
            }
        }
    }
    if targets.is_empty() {
        return Err("no desk of the group runs: there is nothing to flatten".into());
    }
    // copying stops first: nothing copied goes out from here on
    if let Some(runner) = state.copy.lock().await.as_ref() {
        runner.halt("copying stopped: FLATTEN ALL ACCOUNTS was pressed");
    }
    let accounts = flatten_all(&targets, desks_group::FLATTEN_SETTLE).await;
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

/// Once a second: the desks list and the copy's status for the browser (`{"t": "desks"}`).
pub(crate) fn spawn_desks_monitor(state: Shared) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            if state.stopping.load(Ordering::SeqCst) {
                return;
            }
            let rows = desk_rows(&state).await;
            let copy = copy_status(&state).await;
            let message = json!({ "t": "desks", "desks": rows, "copy": copy, "max_desks": MAX_DESKS, "max_desks_why": DESKS_LIMIT_WHY });
            let _ = state.ui.send(Arc::from(message.to_string()));
        }
    });
}

/// QUIT ENGINE: the copy stops and every desk in the background stops its engines and ends.
pub(crate) async fn stop_background_desks(state: &Shared) {
    drop(state.copy.lock().await.take());
    let running: Vec<Desk> = std::mem::take(&mut *state.desks.lock().await);
    for desk in running {
        stop_desk(desk).await;
    }
}

/// CANCEL ALL of the tray: every desk, the ones in the background too.
pub(crate) async fn cancel_all_desks(state: &Shared) {
    crate::script_runner::stop_all(&state.strategies).await;
    let mut links = vec![state.core.read().await.link("")];
    links.extend(state.desks.lock().await.iter().map(Desk::link));
    for link in links {
        if let Err(error) = link.request(ApiRequest::CancelAll).await {
            tracing::warn!("CANCEL ALL on a desk failed: {error}");
        }
    }
}
