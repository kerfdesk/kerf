// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.2 in the core: what the live run of 2026-12-08 found.
//!
//! * **`live_ready` and an agent that is not approved.** What stands between a desk and LIVE was
//!   decided once, at the start, from what is on this machine: an account address, an agent key,
//!   the mainnet lock. Whether Hyperliquid lists that agent for the account is read after the
//!   start, and the answer never reached the list: a saved account whose agent was not approved
//!   said `agent_approved: false` next to `live_ready: true` and no blocker. Now the list the
//!   desk says ([`Core::live_blockers_now`]) carries [`AGENT_NOT_APPROVED`] once the exchange has
//!   answered so, in `hello` and in every answer that names the mode, and a switch to LIVE asks
//!   first ([`Core::live_readiness`]).
//!
//! The other fixes of 1.2.2 live where their code is: the L2 recording in `core.rs` (the book
//! handler), the `exits` of a `chase_exit` intent in `core_intents.rs`, the Funding Guard's clock
//! and words in `hl-engines`, the batch line of the execution log and `read_ms` of
//! `/api/markets/refresh` in `core.rs` and `core_v121.rs`, the diagnostics' sanitizer in
//! `core.rs` (`sanitize`).

use super::*;

/// The status of each of the `n` elements of a batch, in order. Hyperliquid answers a batch with
/// one status per element - except a payload it refuses at pre-validation (an empty batch, a
/// TP/SL that is not reduce-only, an order too far from the reference price, some tick checks):
/// then there is ONE error for the whole payload, and its documentation ("Error responses") says
/// to repeat it for every element. Read by position alone, the second and later orders of such a
/// batch were told "unexpected status: None" in place of the exchange's reason.
///
/// Only an error is repeated. One "resting" or "filled" names one order by its id: given to the
/// others it would invent orders that do not exist, so they keep "no status" and are refused.
pub(super) fn batch_statuses(statuses: &[OrderStatus], n: usize) -> Vec<Option<&OrderStatus>> {
    let whole = match statuses {
        [only @ OrderStatus::Error(_)] if n > 1 => Some(only),
        _ => None,
    };
    (0..n).map(|i| whole.or_else(|| statuses.get(i))).collect()
}

/// What the blockers say once Hyperliquid has answered that the agent wallet is not an approved
/// agent of the account. The page files it under Setup's step 2 by the word "agent" (it names no
/// "account": those words belong to step 1).
pub(crate) const AGENT_NOT_APPROVED: &str =
    "the agent wallet is not approved on Hyperliquid yet (approve it in Setup, step 2, then Check status)";

/// `blockers` with the agent's line as the approval stands now: there once (after the lines about
/// the address and the key, before the mainnet lock's, as a start would order them) while the
/// exchange's answer is "not approved", gone otherwise. An approval that was not read yet, or
/// could not be read, is no reason: a start cannot wait for it, and the exchange is the judge of
/// the first order. `role_known`: the approval is judged against the account's owner (a
/// sub-account's master), so it means nothing before the role was read.
pub(super) fn with_agent_approval(
    mut blockers: Vec<String>,
    has_account: bool,
    has_agent: bool,
    role_known: bool,
    approved: Option<bool>,
) -> Vec<String> {
    blockers.retain(|blocker| blocker != AGENT_NOT_APPROVED);
    if has_account && has_agent && role_known && approved == Some(false) {
        let at = blockers
            .iter()
            .position(|blocker| {
                blocker == MAINNET_LOCKED
                    || blocker.starts_with("kerf.toml was written by a newer KERF")
            })
            .unwrap_or(blockers.len());
        blockers.insert(at, AGENT_NOT_APPROVED.to_string());
    }
    blockers
}

impl Core {
    /// What stands between this desk and LIVE as it is known now: what the start found, and an
    /// agent the exchange has since answered is not approved (see [`with_agent_approval`]).
    pub(super) fn live_blockers_now(&self) -> Vec<String> {
        with_agent_approval(
            self.live_blockers.clone(),
            self.user.is_some(),
            self.agent.is_some(),
            self.account_role != AccountRole::Unknown,
            self.agent_approved,
        )
    }

    /// The mode fields of an answer for a list of blockers.
    pub(super) fn live_readiness_view(&self, blockers: Vec<String>) -> Value {
        let mut answer = json!({
            "network": self.network,
            "exec_mode": self.exec_mode,
            "agent_approved": self.agent.as_ref().and(self.agent_approved),
        });
        add_mode(
            &mut answer,
            mode_view(self.network, self.exec_mode, &blockers),
        );
        answer["live_blockers"] = json!(blockers);
        answer
    }

    /// `ApiRequest::LiveReadiness`: the mode fields as the desk knows them, after one read of
    /// Hyperliquid when that can change them. Nothing is asked when there is no account, no agent
    /// key or no exchange, and nothing when the agent is known to be approved (the periodic read
    /// said so, or the core before this one handed it over). Otherwise the role and the approvals
    /// are read now, as `POST /api/onboarding/check` reads them: the desk takes the read (a fresh
    /// `hello` follows) and the answer is made from it.
    pub(super) fn live_readiness(&mut self, reply: Reply) {
        let agent = self.agent.as_ref().map(|a| a.address());
        let user = match (self.user, agent) {
            (Some(user), Some(_)) if !self.offline && self.agent_approved != Some(true) => user,
            _ => {
                let _ = reply.send(Ok(self.live_readiness_view(self.live_blockers_now())));
                return;
            }
        };
        let builder = self.builder.address.filter(|_| self.builder.is_active());
        self.last_onboarding_ms = now_ms();
        let asks = self.person_asks();
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let (network, exec_mode) = (self.network, self.exec_mode);
        let (found, role_before, approved_before) = (
            self.live_blockers.clone(),
            self.account_role,
            self.agent_approved,
        );
        tokio::spawn(async move {
            let read = accounts_desk::read_onboarding(
                &client,
                user,
                agent,
                builder,
                accounts_desk::CHECK_DEADLINE,
                asks,
            )
            .await;
            // a part that could not be read stays as the desk had it
            let role_known = read
                .role
                .map_or(role_before != AccountRole::Unknown, |role| {
                    role != AccountRole::Unknown
                });
            let approved = read.agent_approved.or(approved_before);
            let blockers = with_agent_approval(found, true, true, role_known, approved);
            let mut answer = json!({
                "network": network,
                "exec_mode": exec_mode,
                "agent_approved": approved,
            });
            add_mode(&mut answer, mode_view(network, exec_mode, &blockers));
            answer["live_blockers"] = json!(blockers);
            // the desk first: the page sees the same in the `hello` that follows
            let _ = tx.send(CoreMsg::Onboarding {
                agent_approved: read.agent_approved,
                approved_tenths: read.approved_tenths,
                role: read.role,
                mode: read.mode,
            });
            let _ = reply.send(Ok(answer));
        });
    }
}

// ---- what the live run of 2026-12-09 found ----
//
// * **FLATTEN ALL pressed before the account was read.** The run closes what Hyperliquid shows on
//   the account (`clearinghouseState` of every dex: positions opened by another app, or before
//   this desk started, are closed like its own). Pressed right after a switch to LIVE - the new
//   core had not read the account yet, or its read was refused - the first round found nothing,
//   the next look was five seconds away, and the answer of the press ("0 engines, 0 orders")
//   read as "nothing to do" while a position was open. Now a dex read for the first time since
//   the press is acted on when its answer arrives ([`Core::flatten_note_read`]), a dex that has
//   not answered is asked again every two seconds from the press on
//   ([`Core::flatten_reask_unread`]), and the answer of the press says what it found
//   ([`Core::flatten_press_note`], [`Core::flatten_progress`], and `flatten_answer` in `api.rs`):
//   the positions and the closes sent - or that the account could not be read, in so many words.
// * **The start-up check and the desk's own order.** The check ran three seconds after the start
//   on whatever the desk listed by then. A bot's intent sent in those three seconds had its own
//   resting order counted as "found on the exchange", and the automation API went on PAUSE BOTS
//   over it, with no reason to read anywhere. Now the check is made when the account and its open
//   orders have really been read ([`Core::startup_waiting`]), it does not count what this session
//   placed, the automation API takes no new intent before it is done ([`STARTING_UP`]), and a
//   PAUSE BOTS always carries its reason (`PauseNote` in `core_intents.rs`).

/// How long the answer of a FLATTEN ALL waits for the account to be read since the press and for
/// the round that follows the read (`flatten_answer` in `api.rs`). Past it the answer says
/// `unverified`; the run itself goes on ([`super::v121::FLATTEN_READ_WAIT_MS`]).
pub(crate) const FLATTEN_REPLY_WAIT_MS: u64 = 4_000;
/// A refusal of the automation API while the start-up check is not done.
pub(crate) const STARTING_UP: &str = "starting_up";
/// While the start-up check waits for the open orders, they are asked for again this often.
const STARTUP_ORDERS_RETRY_MS: u64 = 5_000;

fn positions_json(positions: &[(String, Decimal)]) -> Value {
    json!(positions
        .iter()
        .map(|(coin, szi)| json!({ "coin": coin, "szi": px::wire(*szi) }))
        .collect::<Vec<_>>())
}

impl Core {
    /// The dexes of the account this core has never read (live): what it shows of them is
    /// nothing, and nothing is not flat.
    pub(super) fn dexs_never_read(&self) -> Vec<String> {
        if self.exec_mode != ExecMode::Live || self.user.is_none() {
            return Vec::new();
        }
        self.account_dexs()
            .into_iter()
            .filter(|dex| !self.dex_requested_ms.contains_key(dex))
            .collect()
    }

    /// What the press of FLATTEN ALL knows of the positions, beside the counts of what it
    /// cancelled: the positions the first round will close as the desk has them, and whether the
    /// account has been read at all by this core.
    pub(super) fn flatten_press_note(&self, summary: &mut Value) {
        let never = self.dexs_never_read();
        summary["positions_at_press"] = positions_json(&self.open_positions());
        summary["account_known"] = json!(never.is_empty());
        summary["unread_dexs"] = json!(never);
    }

    /// A dex of the account answers for the first time since the press of the run in progress:
    /// the run looks at once (on the next tick), not at its next scheduled look. Called before
    /// the answer is applied; the look comes after. Before the first round has gone nothing is
    /// scheduled: that round waits for the cancels of the press and will see this answer.
    pub(super) fn flatten_note_read(&mut self, fresh: &HashSet<String>, requested: u64) {
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        if !flatten.first_done || requested < flatten.started_ms {
            return;
        }
        let first_since_press = fresh.iter().any(|dex| {
            self.dex_requested_ms
                .get(dex)
                .is_none_or(|asked| *asked < flatten.started_ms)
        });
        if first_since_press {
            let now = now_ms();
            if !flatten.sweeps.iter().any(|t| *t <= now) {
                flatten.sweeps.push(now);
            }
        }
    }

    /// While a run is open and a dex of the account has not been read since the press, the
    /// account is asked for again every [`super::v121::FLATTEN_READ_RETRY_MS`] - from the press
    /// on, not only once the run has no round left: the read sent with the press may have failed.
    pub(super) fn flatten_reask_unread(&mut self, now: u64) {
        let unread = self.flatten_unread_dexs();
        if unread.is_empty() {
            return;
        }
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        let last = flatten.unread_asked_ms.max(flatten.started_ms);
        if now.saturating_sub(last) < super::v121::FLATTEN_READ_RETRY_MS {
            return;
        }
        let first = flatten.unread_asked_ms == 0;
        flatten.unread_asked_ms = now;
        let reason = flatten.reason;
        if first {
            let names: Vec<String> = unread
                .iter()
                .map(|dex| super::v121::dex_words(dex))
                .collect();
            self.log_exec(
                "panic",
                "flatten",
                "",
                format!(
                    "{reason}: {} has not been read since the press - asking again before the account is called flat",
                    names.join(", ")
                ),
                "reading".into(),
                true,
                Timing::default(),
            );
        }
        self.refresh_account();
    }

    /// `ApiRequest::FlattenProgress`: where the run in progress stands - whether the account has
    /// been read since the press, what the run sent a close for, what is still open as the desk
    /// has it. `settled`: the first round has gone, every dex has answered since the press and
    /// no look is due: what is said here is what the run found. Without a run: how the last ended.
    pub(super) fn flatten_progress(&self, now: u64) -> Value {
        let unread = self.flatten_unread_dexs();
        let positions = self.open_positions();
        let Some(flatten) = self.flatten.as_ref() else {
            return json!({
                "running": false,
                "settled": true,
                "account_read": self.flat.unread_dexs.is_empty(),
                "unread_dexs": self.flat.unread_dexs,
                "closes": [],
                "positions": positions_json(&positions),
                "rounds_sent": self.flat.last.as_ref().map(|last| last["rounds_sent"].clone()),
                "last": self.flat.last,
            });
        };
        let look_due = flatten.sweeps.iter().any(|t| *t <= now);
        let account_read = unread.is_empty();
        json!({
            "running": true,
            "settled": flatten.first_done && account_read && !look_due,
            "account_read": account_read,
            "unread_dexs": unread,
            "closes": positions_json(&flatten.found),
            "positions": positions_json(&positions),
            "rounds_sent": flatten.step,
            "refused_429": flatten.refused_429,
            "running_ms": now.saturating_sub(flatten.started_ms),
        })
    }

    /// Whether this session placed the order: its client order id carries this core's tag and it
    /// is not older than the core (an earlier process can have drawn the same tag).
    fn own_order(&self, order: &OrderView) -> bool {
        order.t_ms >= self.started_ms
            && order.cloid.as_ref().and_then(hl_engines::cloid_session) == Some(self.cloid_tag)
    }

    /// What the start-up check still waits for, in words (empty: it can be made): the positions
    /// of every dex of the account and an answer about its open orders, both read by this core.
    pub(super) fn startup_waiting(&self) -> Vec<String> {
        let mut waiting = Vec::new();
        let unread = self.dexs_never_read();
        if !unread.is_empty() {
            let names: Vec<String> = unread
                .iter()
                .map(|dex| super::v121::dex_words(dex))
                .collect();
            waiting.push(format!("the positions on {}", names.join(", ")));
        }
        let late = self.held_dexs_without_orders();
        if self.startup_orders_ms == 0 {
            waiting.push("the open orders".to_string());
        } else if !late.is_empty() {
            let names: Vec<String> = late.iter().map(|dex| super::v121::dex_words(dex)).collect();
            waiting.push(format!("the open orders on {}", names.join(", ")));
        }
        waiting
    }

    /// Whether the start-up check is still to be made by this core (LIVE, with an account and an
    /// exchange to ask).
    pub(super) fn startup_pending(&self) -> bool {
        !self.startup_checked
            && self.exec_mode == ExecMode::Live
            && !self.offline
            && self.user.is_some()
    }

    /// The start-up check, once per session in LIVE: what the exchange holds for this account
    /// when the desk comes up. No engine of an earlier session is ever resumed - a Smart Maker, a
    /// TWAP, a ladder, a pair and the copier are not saved at all, an iceberg comes back stopped,
    /// a conditional entry interrupted - so after a crash or a restart the desk starts with every
    /// algorithm off. What it finds on the exchange (orders left resting, positions, stops) is
    /// said in one banner to compare against, and the automation API starts on PAUSE BOTS when
    /// anything is there: a bot does not carry on by itself into a state nobody has looked at.
    ///
    /// (v1.2.2) It is made when the answers are in - the positions of every dex and the open
    /// orders, read by this core - not at a fixed three seconds on whatever was listed by then.
    /// What this session placed itself is not "found". Until it is made, `state.startup` says
    /// what it waits for and the automation API takes no new intent ([`STARTING_UP`]).
    pub(super) fn startup_check(&mut self, now: u64) {
        if !self.startup_pending() {
            return;
        }
        let waiting = self.startup_waiting();
        if !waiting.is_empty() {
            let orders_missing = self.startup_orders_ms == 0;
            let pending = json!({
                "pending": true,
                "waiting_for": waiting,
                "since_ms": self.started_ms,
            });
            if self.startup.as_ref() != Some(&pending) {
                self.startup = Some(pending);
                self.state_dirty = true;
            }
            // the start's read of the open orders failed: it is asked again, when the meter has room
            if orders_missing
                && !self.resync_inflight
                && now.saturating_sub(self.last_resync_check_ms) >= STARTUP_ORDERS_RETRY_MS
                && self.ip_room_for(40)
            {
                self.request_resync_working("start-up check");
            }
            return;
        }
        self.startup_checked = true;
        let positions = self.open_positions();
        let foreign: Vec<&OrderView> = self
            .live_orders
            .values()
            .filter(|o| !self.own_order(o))
            .collect();
        let stops = foreign.iter().filter(|o| is_protective_trigger(o)).count();
        let resting = foreign.len() - stops;
        // a Conditional Entry that waits for its price is the one thing that goes on after a restart
        let entries = self.entries.map.values();
        let armed = entries.filter(|e| e.is_waiting() || e.is_armed()).count();
        let interrupted = self.icebergs.len() + self.entries.map.len() - armed;
        let found = !positions.is_empty() || resting > 0 || stops > 0;
        let bots_paused = found && self.ext_flags.is_api_on() && !self.ext_flags.is_paused();
        if bots_paused {
            self.ext_pause_because(
                "startup_check",
                format!(
                    "the start-up check found {} position(s), {resting} resting order(s) and {stops} exchange stop(s) on the account when this desk went LIVE: compare them with what you expect, then RESUME BOTS",
                    positions.len()
                ),
                now,
            );
        }
        self.startup = Some(json!({
            "t_ms": now,
            "waited_ms": now.saturating_sub(self.started_ms),
            "positions": positions.len(),
            "orders": resting,
            "stops": stops,
            "interrupted": interrupted,
            "entries_waiting": armed,
            "bots_paused": bots_paused,
            "clean": !found,
        }));
        if found {
            let names: Vec<String> = positions
                .iter()
                .map(|(coin, szi)| format!("{} {}", self.display_name(coin), px::wire(*szi)))
                .collect();
            let text = format!(
                "START-UP CHECK: Hyperliquid holds {} position(s){}, {} resting order(s) and {} exchange stop(s) for this account. No algorithm of an earlier session was resumed{}{}. Compare with what you expect before trading{}",
                positions.len(),
                if names.is_empty() { String::new() } else { format!(" ({})", names.join(", ")) },
                resting,
                stops,
                match armed {
                    0 => ": every engine is off".to_string(),
                    1 => ", except a waiting Conditional Entry, which is armed again".to_string(),
                    n => format!(", except {n} waiting Conditional Entries, which are armed again"),
                },
                if interrupted > 0 { format!(" ({interrupted} saved task(s) shown as interrupted)") } else { String::new() },
                if bots_paused { " - the automation API is on PAUSE BOTS until RESUME BOTS" } else { "" },
            );
            self.log_exec(
                "start",
                "start",
                "",
                text.clone(),
                "paused".into(),
                true,
                Timing::default(),
            );
            self.alert(AlertLevel::Info, "", text);
        }
        self.state_dirty = true;
    }

    /// The open orders of the dexes the start had left for later are here: a check that found nothing is made again when
    /// one of them has an order of before (the bots were let in, and the page said that the account is clean).
    pub(super) fn startup_check_of_the_rest(&mut self) {
        let clean = self.startup.as_ref().is_some_and(|s| s["clean"] == true);
        if clean && self.live_orders.values().any(|o| !self.own_order(o)) {
            self.startup_checked = false;
        }
    }

    /// While the start-up check is not done: why a request of the automation API that opens
    /// something is refused. What closes, cancels or protects goes through, as under PAUSE BOTS.
    pub(super) fn ext_startup_refusal(&self, request: &ApiRequest) -> Option<String> {
        if !self.startup_pending()
            || crate::api::reduces_risk(request)
            || matches!(request, ApiRequest::GuardWatch { .. })
        {
            return None;
        }
        let waiting = self.startup_waiting();
        Some(format!(
            "{STARTING_UP}: the desk went LIVE {} ms ago and its start-up check is not done: it still reads {} from Hyperliquid. Nothing new starts before the desk knows what the account holds - send it again in a moment",
            now_ms().saturating_sub(self.started_ms),
            if waiting.is_empty() { "the account".to_string() } else { waiting.join(" and ") },
        ))
    }
}
