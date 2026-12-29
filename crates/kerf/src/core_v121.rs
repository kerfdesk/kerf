// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.1 in the core: three things the desk could not do, or said too early.
//!
//! * **FLATTEN ALL and a dex it has not read.** The run closes what the account shows, and the
//!   account is read dex by dex. A dex whose request failed (or that the desk had not read yet
//!   this session) shows nothing, and a run that found nothing to close used to end as "flat"
//!   five seconds after the press - with a position on that dex still open. Now a run that would
//!   end clean stays open while a dex of the account has not been read since the press: it asks
//!   for the account again and looks again every second, closes what a late answer shows, and
//!   past [`FLATTEN_READ_WAIT_MS`] ends as UNVERIFIED, naming the dexes. When such a dex is read
//!   at last, the desk says what it holds.
//! * **Refresh Markets** (`POST /api/markets/refresh`). The markets are discovered once at the
//!   start (and handed to the next core of the process for ten minutes), and only the metadata of
//!   the known ones is read again every ten minutes: a market listed since waited for a restart
//!   that was itself more than ten minutes away from the last one. On request the whole discovery
//!   runs again: new listings join the universe, the known markets get fresh metadata, and the
//!   ten-minute clocks start from this read.
//! * **Check status** (`POST /api/onboarding/check`): the role and the approvals read from
//!   Hyperliquid now and answered, for the page that asked (the periodic read answers nobody).

use super::*;

/// How long after the press a FLATTEN ALL that would end clean waits for the dexes it has not
/// read since the press.
pub(super) const FLATTEN_READ_WAIT_MS: u64 = 20_000;
/// The account is asked for again this often while such a dex is waited for.
pub(super) const FLATTEN_READ_RETRY_MS: u64 = 2_000;

/// The dexes of `all` whose positions were last read by a request sent before `since` (or never).
pub(super) fn dexs_unread_since(
    all: &[String],
    read: &HashMap<String, u64>,
    since: u64,
) -> Vec<String> {
    all.iter()
        .filter(|dex| read.get(*dex).is_none_or(|asked| *asked < since))
        .cloned()
        .collect()
}

/// A dex as a sentence names it: the validator-operated perps have no name of their own.
pub(super) fn dex_words(dex: &str) -> String {
    if dex.is_empty() {
        "Hyperliquid's own perps".to_string()
    } else {
        format!("the {dex} dex")
    }
}

pub(super) fn dexs_words(dexs: &[String]) -> String {
    dexs.iter()
        .map(|dex| dex_words(dex))
        .collect::<Vec<_>>()
        .join(", ")
}

impl Core {
    /// The dexes of the account whose positions have not been read since the press of the run
    /// in progress (live). Nothing without a run, in PAPER (the simulator is the account) and
    /// without an account.
    pub(super) fn flatten_unread_dexs(&self) -> Vec<String> {
        let Some(flatten) = self.flatten.as_ref() else {
            return Vec::new();
        };
        if self.exec_mode != ExecMode::Live || self.user.is_none() {
            return Vec::new();
        }
        dexs_unread_since(
            &self.account_dexs(),
            &self.dex_requested_ms,
            flatten.started_ms,
        )
    }

    /// A run with no sweep left would end now. Whether it stays open instead: it would end clean
    /// ("no position is left") and a dex of the account has not been read since the press. It
    /// then asks for the account again and looks again a second later; a position a late answer
    /// shows is closed by that look like any other. Past [`FLATTEN_READ_WAIT_MS`] the run ends
    /// and says which dexes it could not read: unknown is not flat.
    pub(super) fn flatten_awaits_dexs(&mut self, now: u64) -> bool {
        // a run that leaves a residual has said so, and FORCE FLATTEN has to be free for it: this
        // wait is for the one that would say "flat", or "only dust"
        if self.flat.residual.iter().any(|r| !r.dust) {
            return false;
        }
        let unread = self.flatten_unread_dexs();
        if unread.is_empty() {
            return false;
        }
        let Some(flatten) = self.flatten.as_mut() else {
            return false;
        };
        let (reason, started_ms) = (flatten.reason, flatten.started_ms);
        if now >= started_ms + FLATTEN_READ_WAIT_MS {
            let text = format!(
                "{reason} UNVERIFIED: {} could not be read for {} s after the press (Hyperliquid did not answer), so a position there is UNKNOWN, not closed. Check the account on Hyperliquid, and press FLATTEN ALL again once it answers",
                dexs_words(&unread),
                FLATTEN_READ_WAIT_MS / 1_000
            );
            self.log_exec(
                "panic",
                "flatten",
                "",
                text.clone(),
                "unverified".into(),
                false,
                Timing::default(),
            );
            self.alert(AlertLevel::Critical, "", text);
            self.flat.unread_dexs = unread;
            self.flat.unread_ms = Some(started_ms);
            self.state_dirty = true;
            return false;
        }
        flatten.sweeps.push(now + FLATTEN_RECHECK_MS);
        // the look that follows waits for a fresh snapshot of what it closes, as the first ones do
        flatten.stale_from_ms = now;
        let first = flatten.unread_asked_ms == 0;
        if first || now.saturating_sub(flatten.unread_asked_ms) >= FLATTEN_READ_RETRY_MS {
            flatten.unread_asked_ms = now;
            if first {
                self.log_exec(
                    "panic",
                    "flatten",
                    "",
                    format!(
                        "{reason}: {} has not been read since the press - asking again before the account is called flat",
                        dexs_words(&unread)
                    ),
                    "reading".into(),
                    true,
                    Timing::default(),
                );
            }
            // every dex: one that was never read is asked whatever the scope, one whose request
            // failed after an earlier read only by a read of the whole account
            self.refresh_account();
        }
        true
    }

    /// Once a tick, outside a run: a dex the last run could not read and that has been read since
    /// is no longer listed as unknown, and the desk says what it holds - a position there was
    /// never part of that FLATTEN ALL.
    pub(super) fn flatten_unread_watch(&mut self) {
        let Some(since) = self.flat.unread_ms else {
            return;
        };
        let still = dexs_unread_since(&self.flat.unread_dexs, &self.dex_requested_ms, since);
        if still.len() == self.flat.unread_dexs.len() {
            return;
        }
        let read: Vec<String> = self
            .flat
            .unread_dexs
            .iter()
            .filter(|dex| !still.contains(dex))
            .cloned()
            .collect();
        let held: Vec<String> = self
            .open_positions()
            .into_iter()
            .filter(|(coin, _)| read.iter().any(|dex| hip3::split_coin(coin).0 == dex))
            .map(|(coin, szi)| format!("{} {}", self.display_name(&coin), px::wire(szi)))
            .collect();
        let names = dexs_words(&read);
        if held.is_empty() {
            let text = format!(
                "{names} could not be read during the last FLATTEN ALL and is read now: no position there"
            );
            self.log_exec(
                "panic",
                "flatten",
                "",
                text.clone(),
                "flat".into(),
                true,
                Timing::default(),
            );
            self.alert(AlertLevel::Info, "", text);
        } else {
            let text = format!(
                "POSITION FOUND after FLATTEN ALL: {names} could not be read during it and is read now - it holds {}. That FLATTEN ALL never reached it: press FLATTEN ALL again, or close it by hand",
                held.join(", ")
            );
            self.log_exec(
                "panic",
                "flatten",
                "",
                text.clone(),
                "position found".into(),
                false,
                Timing::default(),
            );
            self.alert(AlertLevel::Critical, "", text);
        }
        self.flat.unread_dexs = still;
        if self.flat.unread_dexs.is_empty() {
            self.flat.unread_ms = None;
        }
        self.state_dirty = true;
    }

    /// What the discovery of every market costs of the IP address's REST weight: `perpDexs`,
    /// `metaAndAssetCtxs` of each loaded dex, the spot metadata and the account's fee rates (20
    /// each).
    fn markets_refresh_cost(&self) -> u32 {
        20 * (self.universe.loaded_dexs().len() as u32 + 3)
    }

    /// `POST /api/markets/refresh`: the discovery of the start, run again now. It does not look
    /// at the ten-minute clocks (the metadata refresh, the markets handed from core to core); it
    /// does wait for room on the request meter, like every read that can wait.
    pub(super) fn markets_refresh(&mut self, reply: Reply) {
        let refusal = if self.offline {
            Some("This desk runs without an exchange: there are no markets to read.".to_string())
        } else if self.markets_refreshing {
            Some("The markets are being read already.".to_string())
        } else if !self.ip_room_for(self.markets_refresh_cost()) {
            Some(
                "Hyperliquid's request budget is busy right now. Try again in a minute."
                    .to_string(),
            )
        } else {
            None
        };
        if let Some(why) = refusal {
            let _ = reply.send(Err(why));
            return;
        }
        self.markets_refreshing = true;
        self.markets_refresh_asked = Some(Instant::now());
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let options = DiscoverOptions {
            featured_dexs: self.cfg.featured_dexs.clone(),
            load_all_up_to: 16,
            user: self.user,
        };
        tokio::spawn(async move {
            let result = spot_desk::discover_markets(&client, &options).await;
            let _ = tx.send(CoreMsg::MarketsRefreshed { result, reply });
        });
    }

    /// The markets as the exchange lists them now. Listings the desk did not know join the
    /// universe (with their dex: its contexts are followed, the radar lists it); the known ones
    /// get the metadata the ten-minute refresh would have brought; nothing is dropped - an engine
    /// may still hold a market the exchange no longer lists, and those are only named.
    pub(super) fn on_markets_refreshed(&mut self, result: Result<Universe, String>, reply: Reply) {
        self.markets_refreshing = false;
        // `read_ms` of the answer: how long the read took, from the request to this answer. Until
        // 1.2.2 the field carried the time of day the read ended at (a timestamp, not a duration).
        let took_ms = self
            .markets_refresh_asked
            .take()
            .map_or(0, |asked| asked.elapsed().as_millis() as u64);
        let fresh = match result {
            Ok(fresh) => fresh,
            Err(error) => {
                let _ = reply.send(Err(format!(
                    "Hyperliquid did not answer the markets request: {error}"
                )));
                return;
            }
        };
        let now = now_ms();
        // the start's own discovery has not come back yet: this one is it
        if self.universe.markets.is_empty() {
            let count = fresh.markets.iter().filter(|m| !m.is_delisted).count();
            self.on_universe(fresh);
            let _ = reply.send(Ok(json!({
                "markets": count,
                "added": [],
                "added_coins": [],
                "removed": [],
                "read_ms": took_ms,
            })));
            return;
        }
        let changes = self.universe.merge_listings(&fresh);
        if fresh.user_fees_known {
            self.on_user_fees(Some(fresh.user_fees));
        }
        self.on_meta_refreshed(fresh.markets);
        if !changes.added.is_empty() {
            // the new markets' dexes get their context streams and the radar its rows
            self.rebuild_radar();
            self.resync_subscriptions();
        }
        self.markets_read_ms = now;
        self.last_meta_ms = now;
        if !self.offline {
            handover::keep_markets(&self.handover_key(), &self.universe, now);
        }
        let names = |coins: &[String]| -> Vec<String> {
            coins.iter().map(|coin| self.display_name(coin)).collect()
        };
        let (added, removed) = (names(&changes.added), names(&changes.removed));
        let count = self
            .universe
            .markets
            .iter()
            .filter(|m| !m.is_delisted)
            .count();
        let mut text = format!("markets read again on request: {count} listed");
        if !added.is_empty() {
            text.push_str(&format!("; new: {}", added.join(", ")));
        }
        if !removed.is_empty() {
            text.push_str(&format!(
                "; no longer listed by Hyperliquid (kept until the desk restarts): {}",
                removed.join(", ")
            ));
        }
        tracing::info!("{text}");
        self.log_exec(
            "meta",
            "meta",
            "",
            text,
            "markets refreshed".into(),
            true,
            Timing::default(),
        );
        self.markets_dirty = true;
        self.push_markets();
        let _ = reply.send(Ok(json!({
            "markets": count,
            "added": added,
            "added_coins": changes.added,
            "removed": removed,
            "read_ms": took_ms,
        })));
    }

    /// `POST /api/onboarding/check`: the account's role, the agent's approval and the builder
    /// fee, read from Hyperliquid now. The read updates the desk as the periodic one does (a
    /// fresh `hello` follows), and its verdict is the answer.
    pub(super) fn onboarding_check(&mut self, reply: Reply) {
        let account = self.user.map(|user| user.to_hex());
        let agent = self.agent.as_ref().map(|a| a.address());
        let agent_hex = agent.map(|a| a.to_hex());
        let builder = self.builder.address.filter(|_| self.builder.is_active());
        let needed = u64::from(self.builder.max_tenths_bps());
        let fee_ok = move |approved: Option<u64>| match builder {
            // this build charges no builder fee: there is nothing to approve
            None => Some(true),
            Some(_) => approved.map(|tenths| tenths >= needed),
        };
        let Some(user) = self.user.filter(|_| !self.offline) else {
            // nothing to ask (no account yet, or no exchange): what the desk knows
            let _ = reply.send(Ok(json!({
                "account": account,
                "agent": agent_hex,
                "agent_approved": agent.and(self.agent_approved),
                "fee_approved": account.as_ref().and(fee_ok(self.approved_tenths)),
            })));
            return;
        };
        self.last_onboarding_ms = now_ms();
        let asks = self.person_asks();
        let (client, tx) = (self.client.clone(), self.tx.clone());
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
            let answer = json!({
                "account": account,
                "agent": agent_hex,
                "agent_approved": agent.and(read.agent_approved),
                "fee_approved": fee_ok(read.approved_tenths),
            });
            // the desk first: the page that asked sees the same in its `hello`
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
