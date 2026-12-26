// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the Anti-Snipe actions of the no-code rules do on the desk (`reference_move` fires them the
//! moment a leading venue's quote shows the move, see `core_reference.rs`).
//!
//! * `pause_smart_maker`: the passive engines of every market are held for N seconds. Held is the
//!   engines' own pause (the HIP-3 guard's and the stale-data guard's): the resting quote is
//!   pulled through the engine, so its books stay right, nothing new is posted, positions and
//!   exchange stops are not touched, and the engines go on by themselves when the time is up. A
//!   new Smart Maker asked for meanwhile is refused with the time that is left.
//! * `cancel_makers`: the resting maker orders of the engines in the scope are pulled the same way
//!   (held for a moment so they are not posted again into the move), a ladder's entries are
//!   pulled, and the plain limit orders the person placed by hand are canceled. Stops,
//!   take-profits and reduce-only orders are never touched.

use super::*;
use hl_engines::rules::MakerScope;

/// A pulled quote is not posted again for this long: the move it ran from is still going.
const PULL_HOLD_MS: u64 = 2_000;

#[derive(Default)]
pub(super) struct AntiSnipe {
    /// every passive engine is held until then (0: no hold)
    all_until: u64,
    /// who asked for the hold in force
    by: String,
    /// markets held a moment by `cancel_makers`, until
    coins: HashMap<String, u64>,
    /// how many holds started this session
    starts: u32,
    /// the last reaction, from the leader's quote reaching the desk to the actions issued, in us
    pub(super) last_reaction_us: Option<u64>,
}

impl AntiSnipe {
    /// Whether the passive engines of this market are held now (as of the last tick).
    pub(super) fn holds(&self, coin: &str) -> bool {
        self.all_until > 0 || self.coins.contains_key(coin)
    }

    /// Why a new quote on this market is refused, while it is held.
    pub(super) fn refusal(&self, coin: &str, now: u64) -> Option<String> {
        let until = if self.all_until > 0 {
            self.all_until
        } else {
            *self.coins.get(coin)?
        };
        let left = until.saturating_sub(now).div_ceil(1_000).max(1);
        Some(format!(
            "Anti-Snipe is holding new quotes for {left} more s ({}): they go on by themselves",
            self.by
        ))
    }

    pub(super) fn reason(&self, coin: &str) -> Option<String> {
        self.holds(coin)
            .then(|| format!("Anti-Snipe, rule {}", self.by))
    }

    pub(super) fn view(&self, now: u64) -> Value {
        let mut markets: Vec<&String> = self.coins.keys().collect();
        markets.sort();
        json!({
            "holding": self.all_until > 0,
            "until_ms": (self.all_until > 0).then_some(self.all_until),
            "left_ms": (self.all_until > 0).then(|| self.all_until.saturating_sub(now)),
            "by": (self.all_until > 0 || !self.coins.is_empty()).then(|| self.by.clone()),
            "pulled_markets": markets,
            "starts": self.starts,
            "reaction_us": self.last_reaction_us,
        })
    }
}

impl Core {
    /// The engine's pause with a reason the event log can give.
    pub(super) fn pause_reason(&self, coin: &str) -> String {
        if self.paused.contains(coin) || self.stale.contains(coin) {
            "guard or stale market data".to_string()
        } else {
            self.anti_snipe
                .reason(coin)
                .unwrap_or_else(|| "guard or stale market data".to_string())
        }
    }

    /// Once a tick: a hold whose time is up lets its engines go on.
    pub(super) fn snipe_tick(&mut self, now: u64) {
        let snipe = &mut self.anti_snipe;
        if snipe.all_until == 0 && snipe.coins.is_empty() {
            return;
        }
        let mut free: Vec<String> = Vec::new();
        if snipe.all_until > 0 && now >= snipe.all_until {
            snipe.all_until = 0;
            // what the hold paused is every market it was told about, whatever the engines there
            free.extend(self.engines_paused.iter().cloned());
        }
        let snipe = &mut self.anti_snipe;
        let over: Vec<String> = snipe
            .coins
            .iter()
            .filter(|(_, until)| now >= **until)
            .map(|(coin, _)| coin.clone())
            .collect();
        for coin in over {
            snipe.coins.remove(&coin);
            free.push(coin);
        }
        if free.is_empty() {
            return;
        }
        free.sort();
        free.dedup();
        for coin in &free {
            self.apply_pause(coin);
        }
        self.state_dirty = true;
        if self.anti_snipe.all_until == 0 {
            self.alert(
                AlertLevel::Info,
                "",
                "Anti-Snipe hold is over: the Smart Maker quotes again".to_string(),
            );
        }
    }

    /// `pause_smart_maker`: every passive engine held for `seconds`; answers what it did.
    pub(super) fn snipe_pause(
        &mut self,
        seconds: u64,
        by: &str,
        now: u64,
    ) -> Result<String, String> {
        if seconds == 0 {
            return Err("a hold lasts at least a second".into());
        }
        // a new epoch: an intent or a copied order decided before the move opens nothing
        self.panic_begin("Anti-Snipe", false, now);
        let until = now + seconds * 1_000;
        let fresh = self.anti_snipe.all_until == 0;
        self.anti_snipe.all_until = self.anti_snipe.all_until.max(until);
        self.anti_snipe.by = by.to_string();
        if fresh {
            self.anti_snipe.starts += 1;
            for coin in self.followed_markets() {
                self.apply_pause(&coin);
            }
            self.state_dirty = true;
            self.alert(
                AlertLevel::Info,
                "",
                format!("Anti-Snipe: Smart Maker held for {seconds} s by rule {by}; stops and positions untouched"),
            );
        }
        let engines = self.active_engine_count();
        Ok(format!(
            "{engines} engine{} held for {seconds} s, quotes pulled; stops untouched",
            if engines == 1 { "" } else { "s" }
        ))
    }

    /// Whether `coin` is in the scope of a `cancel_makers` of a rule on `rule_coin` that names
    /// `leaders`.
    fn in_snipe_scope(scope: MakerScope, coin: &str, rule_coin: &str, leaders: &[String]) -> bool {
        match scope {
            MakerScope::All => true,
            MakerScope::Market => coin == rule_coin,
            MakerScope::Alts if leaders.is_empty() => coin != rule_coin,
            MakerScope::Alts => !leaders.iter().any(|leader| leader == coin),
        }
    }

    /// `cancel_makers`: pulls what rests as a maker order in the scope; answers what it did.
    pub(super) fn snipe_cancel_makers(
        &mut self,
        scope: MakerScope,
        rule_coin: &str,
        leaders: &[String],
        by: &str,
        now: u64,
    ) -> Result<String, String> {
        self.panic_begin("Anti-Snipe", false, now);
        let in_scope = |coin: &str| Self::in_snipe_scope(scope, coin, rule_coin, leaders);
        // the engines: held a moment, which makes each pull its own order
        let coins: Vec<String> = self
            .followed_markets()
            .into_iter()
            .filter(|coin| in_scope(coin))
            .collect();
        let engines = self
            .chases
            .values()
            .filter(|c| !c.is_terminal() && in_scope(c.coin()))
            .count()
            + self
                .pairs
                .values()
                .filter(|p| !p.is_terminal() && p.coins().iter().any(|c| in_scope(c)))
                .count();
        if !coins.is_empty() {
            self.anti_snipe.by = by.to_string();
        }
        for coin in &coins {
            self.anti_snipe
                .coins
                .insert(coin.clone(), now + PULL_HOLD_MS);
            self.apply_pause(coin);
        }
        // a ladder's resting entries; its take-profits keep working
        let ladders: Vec<u32> = self
            .ladders
            .iter()
            .filter(|(_, l)| !l.is_terminal() && in_scope(l.coin()))
            .map(|(id, _)| *id)
            .collect();
        for id in &ladders {
            let commands = self
                .ladders
                .get_mut(id)
                .map(|l| l.pull(now))
                .unwrap_or_default();
            self.drop_ladder_move(*id);
            self.run_cmds(Owner::Ladder(*id), commands);
        }
        // the plain limit orders of the person: not an engine's, not a stop or a take-profit, not
        // reduce-only, not another app's
        let plain: Vec<(u32, u64)> = self
            .orders_view()
            .into_iter()
            .filter(|o| {
                o.owner == "manual" && o.trigger_px.is_none() && !o.reduce_only && in_scope(&o.coin)
            })
            .filter_map(|o| self.universe.get(&o.coin).map(|m| (m.asset_id, o.oid)))
            .collect();
        let orders = plain.len();
        if !plain.is_empty() {
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Manual,
                ExecCmd::CancelBatch {
                    req_id,
                    coin: "*".into(),
                    cancels: plain,
                },
            );
        }
        self.state_dirty = true;
        Ok(format!(
            "{engines} engine{} and {} ladder{} pulled, {orders} plain limit order{} canceled on {}",
            if engines == 1 { "" } else { "s" },
            ladders.len(),
            if ladders.len() == 1 { "" } else { "s" },
            if orders == 1 { "" } else { "s" },
            scope.label()
        ))
    }
}

#[cfg(test)]
#[path = "core_snipe_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mock_snipe_tests.rs"]
mod mock_tests;
