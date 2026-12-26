// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's side of the take-profit ladder and of what a protector (trailing stop, Auto-BE)
//! keeps across a restart.
//!
//! A ladder is part of an exchange stop's settings, so it travels wherever a `BracketConfig`
//! goes; here are the checks that need the position (a rung must be worth an order), the rung a
//! chart line or an order row stands for, and the removal of one rung.
//!
//! A protector lives in memory. Its settings, whether it has activated, its best mark and the
//! last stop it set are written to the standing store (section `protect`) and put back after a
//! restart - only onto a position on the same side that still has a stop resting on the exchange.
//! Anything else is dropped with a line in the execution log: a trail must never act on a
//! position it was not set for.

use super::*;
use hl_engines::position_protector::{ProtectFees, ProtectMemory, ProtectMode};
use hl_engines::tp_ladder::{self, TpRung};

const SECTION: &str = "protect";
/// Why a stop is not set without its level.
const NO_STOP_LEVEL: &str = "no stop level: nothing was changed. Send stop_px (a price above 0) or stop_pct (a distance in percent above 0); to take a stop off, cancel its order";
/// A best mark that moved is written at most this often: after a restart the trail starts from a
/// mark up to this old, which can only leave the stop where it is a little longer.
const PEAK_SAVE_MS: u64 = 5_000;
/// Live: how long a restored protector waits for the position's stop to show up (the stops an
/// earlier session left are adopted once the open orders have been read).
const RESTORE_WAIT_MS: u64 = 30_000;

/// One protector as the standing store keeps it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct StandingProtect {
    is_long: bool,
    config: ProtectConfig,
    #[serde(flatten)]
    memory: ProtectMemory,
}

impl StandingProtect {
    fn same_but_peak(&self, other: &StandingProtect) -> bool {
        let level = |item: &StandingProtect| StandingProtect {
            memory: ProtectMemory {
                peak_px: None,
                ..item.memory
            },
            ..item.clone()
        };
        level(self) == level(other)
    }
}

/// What the desk knows about the `protect` section of its standing store.
#[derive(Debug, Default)]
pub(super) struct SavedProtection {
    loaded: bool,
    /// read at the start and not yet put back onto its position (by market)
    waiting: BTreeMap<String, StandingProtect>,
    /// when the position of a waiting protector was first seen without a stop
    stopless_since: HashMap<String, u64>,
    /// what the section holds
    saved: BTreeMap<String, StandingProtect>,
    saved_ms: u64,
    /// the last write failed (said once)
    failing: bool,
}

/// The same rung: level and share as they were set (whether it has fired is the stop's to know).
fn same_level(a: &TpRung, b: &TpRung) -> bool {
    a.px == b.px && a.pct == b.pct && a.share_pct == b.share_pct
}

fn protection_name(config: &ProtectConfig) -> &'static str {
    match config.mode {
        ProtectMode::Trail { .. } => "trailing stop",
        ProtectMode::AutoBe { .. } => "Auto-BE",
    }
}

impl Core {
    /// Once a second: protectors of an earlier session go back onto their positions, and what
    /// the running ones must remember is written down.
    pub(super) fn protect_standing_tick(&mut self, now: u64) {
        self.restore_protection(now);
        self.save_protection(now);
    }

    /// `/api/positions/protect`: sets or removes the protector, and writes that down at once.
    pub(super) fn set_protection(
        &mut self,
        coin: &str,
        cfg: Option<ProtectConfig>,
        now: u64,
    ) -> Result<Value, String> {
        self.load_protection();
        let was_waiting = self.protect_saved.waiting.contains_key(coin);
        let answer = match self.protect(coin, cfg, now) {
            Err(_) if cfg.is_none() && was_waiting => Ok(json!({ "removed": true })),
            other => other,
        };
        // What an earlier session left for this market is replaced by what the user says now; a
        // setting the desk refused leaves it waiting for its position.
        if answer.is_ok() {
            self.protect_saved.waiting.remove(coin);
            self.protect_saved.stopless_since.remove(coin);
        }
        self.save_protection(now);
        answer
    }

    /// FLATTEN ALL: every protector ends with the press, also if a close does not go through -
    /// a stop that still rests then stays where it is.
    pub(super) fn end_protection(&mut self, why: &str, now: u64) {
        self.load_protection();
        let coins: Vec<String> = self.protectors.keys().cloned().collect();
        for coin in &coins {
            let Some(mut protector) = self.protectors.remove(coin) else {
                continue;
            };
            if !protector.is_watching() {
                continue;
            }
            let name = protection_name(protector.config());
            protector.cancel(now);
            self.log_exec(
                "manual",
                "protect",
                coin,
                format!("{name} ended by {why}"),
                "removed".into(),
                true,
                Timing::default(),
            );
        }
        self.protect_pending.clear();
        self.protect_saved.waiting.clear();
        self.protect_saved.stopless_since.clear();
        self.save_protection(now);
        self.state_dirty = true;
    }

    fn load_protection(&mut self) {
        if self.protect_saved.loaded {
            return;
        }
        self.protect_saved.loaded = true;
        if let Some(items) = self
            .standing
            .get::<BTreeMap<String, StandingProtect>>(SECTION)
        {
            self.protect_saved.waiting.clone_from(&items);
            self.protect_saved.saved = items;
        }
    }

    fn restore_protection(&mut self, now: u64) {
        self.load_protection();
        // (a protection of a market that is not listed yet is dropped: the start reads the markets
        // in parts, and this waits for the last)
        if self.protect_saved.waiting.is_empty()
            || self.universe.markets.is_empty()
            || self.discovery_running()
        {
            return;
        }
        let live = self.exec_mode == ExecMode::Live;
        let coins: Vec<String> = self.protect_saved.waiting.keys().cloned().collect();
        for coin in coins {
            let Some(item) = self.protect_saved.waiting.get(&coin).cloned() else {
                continue;
            };
            // until the account has been read a missing position is unknown, not closed
            if live && !self.positions_read(&coin) {
                continue;
            }
            let name = protection_name(&item.config);
            let side = if item.is_long { "long" } else { "short" };
            let position = self.position_of(&coin);
            let dropped = if position.is_zero() {
                Some(format!("the {side} it protected is closed"))
            } else if (position > Decimal::ZERO) != item.is_long {
                Some(format!(
                    "the {side} it protected is now a {}",
                    if item.is_long { "short" } else { "long" }
                ))
            } else if self.protectors.contains_key(&coin) {
                // one set in this session stands
                self.protect_saved.waiting.remove(&coin);
                continue;
            } else if self.loosest_stop(&coin, item.is_long).is_none() {
                let since = *self
                    .protect_saved
                    .stopless_since
                    .entry(coin.clone())
                    .or_insert(now);
                if live && now.saturating_sub(since) < RESTORE_WAIT_MS {
                    continue;
                }
                Some(format!(
                    "the {side} has no exchange stop left to move - set a stop, then the protection again"
                ))
            } else {
                match self.restored_protector(&coin, &item, now) {
                    Ok(protector) => {
                        let snapshot = protector.snapshot();
                        self.protectors.insert(coin.clone(), protector);
                        self.log_exec(
                            "protect",
                            "protect",
                            &coin,
                            format!(
                                "{name} of an earlier session restored for the {side}: {}",
                                snapshot.message
                            ),
                            "restored".into(),
                            true,
                            Timing::default(),
                        );
                        self.resync_subscriptions();
                        None
                    }
                    Err(why) => Some(why),
                }
            };
            if let Some(why) = dropped {
                self.log_exec(
                    "protect",
                    "protect",
                    &coin,
                    format!("{name} of an earlier session not restored: {why}"),
                    "dropped".into(),
                    true,
                    Timing::default(),
                );
            }
            self.protect_saved.waiting.remove(&coin);
            self.protect_saved.stopless_since.remove(&coin);
            self.state_dirty = true;
        }
    }

    fn restored_protector(
        &self,
        coin: &str,
        item: &StandingProtect,
        now: u64,
    ) -> Result<PositionProtector, String> {
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let entry = self
            .entry_of(coin)
            .ok_or("no entry price for this position yet")?;
        let fee = market.fees.taker;
        let mut protector = PositionProtector::new(
            coin,
            item.config,
            item.is_long,
            entry,
            market.grid(),
            ProtectFees {
                entry: fee,
                exit: fee,
            },
            now,
        )?;
        protector.restore(item.memory, now);
        Ok(protector)
    }

    /// Writes the section when what it should hold has changed. A best mark alone is written at
    /// most every `PEAK_SAVE_MS`.
    pub(super) fn save_protection(&mut self, now: u64) {
        self.load_protection();
        let mut next = self.protect_saved.waiting.clone();
        for (coin, protector) in &self.protectors {
            if protector.is_watching() {
                next.insert(
                    coin.clone(),
                    StandingProtect {
                        is_long: protector.is_long(),
                        config: *protector.config(),
                        memory: protector.memory(),
                    },
                );
            }
        }
        let saved = &self.protect_saved.saved;
        if next == *saved {
            return;
        }
        let peaks_only = next.len() == saved.len()
            && next
                .iter()
                .all(|(coin, item)| saved.get(coin).is_some_and(|old| old.same_but_peak(item)));
        self.protect_saved.saved_ms = self.protect_saved.saved_ms.min(now);
        if peaks_only && now - self.protect_saved.saved_ms < PEAK_SAVE_MS {
            return;
        }
        let written = if next.is_empty() {
            self.standing.clear(SECTION)
        } else {
            self.standing.set(SECTION, &next)
        };
        self.protect_saved.saved_ms = now;
        match written {
            Ok(()) => {
                self.protect_saved.saved = next;
                self.protect_saved.failing = false;
            }
            Err(error) if !self.protect_saved.failing => {
                self.protect_saved.failing = true;
                self.alert(
                    AlertLevel::Critical,
                    "",
                    format!("the trailing-stop settings could not be written ({error}): they work now, but a restart would not restore them"),
                );
            }
            Err(_) => {}
        }
    }

    /// A protector's move reaches a stop that covers only part of the position: that stop takes
    /// over the whole position (see `Bracket::cover_whole_position`).
    pub(super) fn cover_whole_position(&mut self, id: u32, coin: &str, signed: Decimal, now: u64) {
        let entry = self.entry_of(coin).unwrap_or(0.0);
        let commands = self
            .brackets
            .get_mut(&id)
            .map(|b| b.cover_whole_position(signed, entry, now))
            .unwrap_or_default();
        self.run_cmds(Owner::Bracket(id), commands);
        self.log_exec(
            "protect",
            "stop",
            coin,
            format!(
                "{} now protects the whole position ({}) for the {}",
                Owner::Bracket(id).label(),
                px::wire(signed.abs()),
                self.protector_name(coin)
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
    }

    /// Cover all (POST /api/positions/stop with `cover`): the stop of this position closes all
    /// of it from now on. A task's stop, or one adopted from an earlier session, closes only the
    /// size it was placed for, and a plain move keeps that size (`ApiRequest::PositionStop`).
    /// Here the first stop grows to the account's position and follows it, by the rule the
    /// protector has (`tighten_stops`): one stop grows, never a second one beside it.
    ///
    /// Without `cfg` the stop stays at its price: a distance in % is pinned to the price it
    /// stands at, since the entry it would be counted from is now the whole position's. With
    /// `cfg` (Move stop on the row) the stop is moved as well; the levels are checked first, so
    /// a refused move grows nothing. Several stops on one position: with `cfg` the first takes
    /// the whole position at the new level and the others are taken off (together they would
    /// close more than the position); without it nothing is done and the answer says why, since
    /// each of them has a level of its own. A position without a stop gets a plain one, which
    /// covers it.
    pub(super) fn cover_position_stop(
        &mut self,
        coin: &str,
        cfg: Option<BracketConfig>,
        now: u64,
    ) -> Result<Value, String> {
        let position = self.position_of(coin);
        if position.is_zero() {
            return Err("no position on this market".into());
        }
        let is_long = position > Decimal::ZERO;
        let mut stops: Vec<u32> = self
            .brackets
            .iter()
            .filter(|(_, b)| b.coin() == coin && b.is_active() && b.is_long() == is_long)
            .map(|(id, _)| *id)
            .collect();
        stops.sort_unstable();
        let Some(&first) = stops.first() else {
            return match cfg {
                Some(cfg) => self.on_api(ApiRequest::PositionStop {
                    coin: coin.to_string(),
                    cfg,
                }),
                None => Err("this position has no exchange stop to widen: set one first".into()),
            };
        };
        let whole = stops
            .iter()
            .any(|id| self.brackets.get(id).is_some_and(|b| b.follows_account()));
        let covered: Decimal = stops
            .iter()
            .filter_map(|id| self.brackets.get(id))
            .map(|b| b.position())
            .sum();
        let grows = !whole && covered < position.abs();
        if !grows {
            return match cfg {
                Some(cfg) => {
                    let mut moved = self.on_api(ApiRequest::PositionStop {
                        coin: coin.to_string(),
                        cfg,
                    })?;
                    moved["covered"] = json!(false);
                    Ok(moved)
                }
                None => Ok(json!({ "id": first, "covered": false })),
            };
        }
        let others: Vec<u32> = stops.iter().copied().filter(|id| *id != first).collect();
        if cfg.is_none() && !others.is_empty() {
            return Err(format!(
                "this position has {} exchange stops, each at its own level: Move stop sets one level and covers all of it",
                stops.len()
            ));
        }
        let mid = self.mid_of(coin).ok_or("no price for this market yet")?;
        let entry = self.entry_of(coin).unwrap_or(mid);
        if let Some(cfg) = &cfg {
            self.stop_is_named(&stops, cfg, is_long, entry)?;
            self.check_stop_levels(coin, Some(first), cfg, is_long, entry, mid, position.abs())?;
        }
        // the price the stop stands at, before its entry becomes the whole position's
        let pinned = match &cfg {
            Some(_) => None,
            None => self.brackets.get(&first).and_then(|b| {
                let kept = b.config();
                let level = b.armed_trigger(Tpsl::Sl).map(to_f64)?;
                kept.stop_px.is_none().then_some(BracketConfig {
                    stop_pct: None,
                    stop_px: Some(level),
                    tp_pct: kept.tp_pct,
                    tp_px: kept.tp_px,
                    tp_ladder: kept.tp_ladder.clone(),
                })
            }),
        };
        let commands = self
            .brackets
            .get_mut(&first)
            .map(|b| b.cover_whole_position(position, entry, now))
            .unwrap_or_default();
        self.run_cmds(Owner::Bracket(first), commands);
        self.log_exec(
            "manual",
            "stop",
            coin,
            format!(
                "{} now protects the whole position ({}), by user",
                Owner::Bracket(first).label(),
                px::wire(position.abs())
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        if let Some(pinned) = pinned {
            let commands = self
                .brackets
                .get_mut(&first)
                .map(|b| b.move_levels(pinned, "user: cover all, the price kept", now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(first), commands);
        }
        // the first stop closes all of it now: the others would close the same size again
        for id in &others {
            let commands = self
                .brackets
                .get_mut(id)
                .map(|b| b.disarm(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(*id), commands);
            self.log_exec(
                "manual",
                "stop",
                coin,
                format!(
                    "{} taken off: {} closes the whole position",
                    Owner::Bracket(*id).label(),
                    Owner::Bracket(first).label()
                ),
                "sent".into(),
                true,
                Timing::default(),
            );
        }
        match cfg {
            // The new levels go to the one stop that is left. Not through `PositionStop`: it moves
            // every stop of the market that still has a leg on the exchange, and a stop taken off
            // a moment ago has one until its cancel is answered - moved, it would be armed again
            // beside the one that now closes everything.
            Some(cfg) => {
                let level = cfg.stop_for(is_long, entry);
                if let Some(level) = level {
                    self.hand_over_from_protector(coin, is_long, level, now);
                }
                let commands = self
                    .brackets
                    .get_mut(&first)
                    .map(|b| b.set_config(cfg, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Bracket(first), commands);
                let shown = level
                    .map(|l| format!("{}", (l * 1e8).round() / 1e8))
                    .unwrap_or_else(|| "the new level".into());
                self.log_exec(
                    "manual",
                    "stop",
                    coin,
                    format!("exchange stop moved by user -> {shown}"),
                    "sent".into(),
                    true,
                    Timing::default(),
                );
                Ok(json!({ "id": first, "moved": true, "covered": true }))
            }
            None => Ok(json!({ "id": first, "covered": true })),
        }
    }

    fn protector_name(&self, coin: &str) -> &'static str {
        self.protectors
            .get(coin)
            .map_or("protection", |p| protection_name(p.config()))
    }

    /// The levels of a request replace the ones that stand: without a stop among them the standing one would be taken
    /// off, and whoever sent it may only have misspelt the field (LEDGER 359). A target alone is for a position whose
    /// brackets hold no stop.
    pub(super) fn stop_is_named(
        &self,
        standing: &[u32],
        cfg: &BracketConfig,
        is_long: bool,
        entry: f64,
    ) -> Result<(), String> {
        let holds_stop = standing
            .iter()
            .filter_map(|id| self.brackets.get(id))
            .any(|b| b.config().stop_for(is_long, entry).is_some());
        let target = cfg.tp_pct.is_some() || cfg.tp_px.is_some() || !cfg.tp_ladder.is_empty();
        if cfg.stop_for(is_long, entry).is_some() || (target && !holds_stop) {
            return Ok(());
        }
        Err(NO_STOP_LEVEL.into())
    }

    /// New levels for the exchange stop `id` of a position (`None`: a stop not placed yet),
    /// checked before anything is sent: the stop and a single take-profit against the price as
    /// always, and every rung of the take-profit ladder that is new or changed - beyond the price,
    /// at least one lot and the exchange's $10 minimum on `size`. A rung left as it was is not
    /// judged again: one the price has passed is about to fire, one the position outgrew rests
    /// under the stop as it is, and neither may block a move of the stop or of another rung.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn check_stop_levels(
        &self,
        coin: &str,
        id: Option<u32>,
        cfg: &BracketConfig,
        is_long: bool,
        entry: f64,
        mid: f64,
        size: Decimal,
    ) -> Result<(), String> {
        let old = id
            .and_then(|id| self.brackets.get(&id))
            .map(|b| b.config().tp_ladder)
            .unwrap_or_default();
        let kept = |i: usize| {
            old.get(i)
                .zip(cfg.tp_ladder.get(i))
                .is_some_and(|(old, new)| same_level(old, new))
        };
        let mut probe = cfg.clone();
        for (i, rung) in probe.tp_ladder.iter_mut().enumerate() {
            rung.done |= kept(i);
        }
        // a take-profit adopted without a stop is checked on its own
        if probe.stop_px.is_none() && probe.stop_pct.is_none() {
            probe.validate_take_profit(is_long, mid)?;
        } else {
            probe.validate_for_position(is_long, entry, mid)?;
        }
        if cfg.tp_ladder.is_empty() || size <= Decimal::ZERO {
            return Ok(());
        }
        let sz_decimals = self
            .universe
            .get(coin)
            .map(|m| m.sz_decimals)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        tp_ladder::check_sizes_where(
            &cfg.tp_ladder,
            is_long,
            entry,
            Some(mid),
            size,
            sz_decimals,
            |i| !kept(i),
        )
    }

    /// The ladder of `cfg` against the size it would be set on: every rung at least one lot and
    /// at least the exchange's minimum order value, and beyond `price`.
    pub(super) fn ladder_fits(
        &self,
        coin: &str,
        cfg: &BracketConfig,
        is_long: bool,
        entry: f64,
        price: Option<f64>,
        size: Decimal,
    ) -> Result<(), String> {
        if cfg.tp_ladder.is_empty() {
            return Ok(());
        }
        let sz_decimals = self
            .universe
            .get(coin)
            .map(|m| m.sz_decimals)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        tp_ladder::check_sizes(&cfg.tp_ladder, is_long, entry, price, size, sz_decimals)
    }

    /// Which stop and which rung of its ladder an open order is.
    pub(super) fn rung_of_order(&self, order: &OrderView) -> Option<(u32, usize)> {
        let id = order
            .owner
            .strip_prefix("stop#")
            .and_then(|id| id.parse::<u32>().ok())?;
        let rung = self.brackets.get(&id)?.rung_of(order.cloid?)?;
        Some((id, rung))
    }

    /// For the browser: the rung a take-profit order is, so its chart line can say "TP 2/3 30%".
    pub(super) fn rung_tag(&self, order: &OrderView) -> Option<Value> {
        let (id, rung) = self.rung_of_order(order)?;
        let ladder = self.brackets.get(&id)?.config().tp_ladder;
        Some(json!({
            "index": rung,
            "of": ladder.len(),
            "share_pct": ladder.get(rung)?.share_pct,
        }))
    }

    /// The x on a rung's order removes that rung only: the stop and the other rungs stay.
    pub(super) fn drop_rung_order(&mut self, coin: &str, oid: u64, now: u64) -> Option<Value> {
        let order = self
            .orders_view()
            .into_iter()
            .find(|o| o.oid == oid && o.coin == coin)?;
        let (id, rung) = self.rung_of_order(&order)?;
        let commands = self.brackets.get_mut(&id)?.drop_rung(rung, now);
        self.run_cmds(Owner::Bracket(id), commands);
        self.log_exec(
            "manual",
            "stop",
            coin,
            format!(
                "take-profit rung {} of {} removed by user",
                rung + 1,
                Owner::Bracket(id).label()
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Some(json!({ "routed": format!("take-profit rung {} removed", rung + 1) }))
    }

    /// A take-profit line moved on the chart, for a stop with a ladder: the rung to move. With
    /// no rung named (no order id) it is the only one still open, or the request is refused.
    pub(super) fn rung_to_move(cfg: &BracketConfig, rung: Option<usize>) -> Result<usize, String> {
        let open: Vec<usize> = cfg
            .tp_ladder
            .iter()
            .enumerate()
            .filter(|(_, r)| !r.done)
            .map(|(i, _)| i)
            .collect();
        match (rung, open.as_slice()) {
            (Some(i), _) if open.contains(&i) => Ok(i),
            (Some(_), _) => Err("that take-profit rung has already fired".into()),
            (None, [only]) => Ok(*only),
            (None, []) => Err("every rung of this take-profit ladder has fired".into()),
            (None, _) => Err(
                "this position has a take-profit ladder: name the rung by the order id of its line"
                    .into(),
            ),
        }
    }
}

#[cfg(test)]
#[path = "core_protect_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mock_protect_tests.rs"]
mod mock_tests;
