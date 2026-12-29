// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Reverse on the desk (positions table, hotkey): one per market at a time, driven like every
//! engine. When the old side had an exchange stop set on the position, the same distances can
//! follow the new position (`keep_stop`): the old stop cancels itself once the account shows the
//! side flipped, and a stop for the new side is set at the same percent from the new entry.

use super::*;
use hl_engines::reverse::{Reverse, ReverseSnapshot, ReverseState};

/// Finished reverses kept for the panel.
const MAX_FINISHED: usize = 8;
/// Slippage cap when none is given, in bps.
const DEFAULT_SLIPPAGE_BPS: f64 = 50.0;

#[derive(Debug, Clone, Deserialize)]
pub struct ReverseParams {
    pub coin: String,
    /// cap on how far from the touch each IOC may fill, in bps
    #[serde(default)]
    pub slippage_bps: Option<f64>,
    /// set the old stop's distances on the new position
    #[serde(default)]
    pub keep_stop: bool,
}

/// What the stop of the old side was, in percent of its entry, to set on the new side.
#[derive(Debug, Clone, Copy)]
pub(super) struct CarriedStop {
    stop_pct: Option<f64>,
    tp_pct: Option<f64>,
}

impl Core {
    /// The distances of the stop set on the position of `coin` (`is_long` side), in percent of
    /// the entry it works with.
    fn stop_distances(&self, coin: &str, is_long: bool, entry: f64) -> Option<CarriedStop> {
        // the stop set on the position itself first; else the stop a finished task left guarding
        // it (a Smart Maker's exchange stop is the position's only stop just the same)
        let on_side = |b: &&Bracket| {
            b.coin() == coin && b.is_long() == is_long && b.is_active() && !b.is_removed()
        };
        let bracket = self
            .brackets
            .values()
            .filter(on_side)
            .find(|b| b.follows_account())
            .or_else(|| self.brackets.values().find(on_side))?;
        let cfg = bracket.config();
        let pct = |level: Option<f64>| {
            level
                .filter(|_| entry > 0.0)
                .map(|px| ((px - entry) / entry * 100.0).abs())
        };
        let carried = CarriedStop {
            stop_pct: cfg.stop_pct.or_else(|| pct(cfg.stop_px)),
            tp_pct: cfg.tp_pct.or_else(|| pct(cfg.tp_px)),
        };
        (carried.stop_pct.is_some() || carried.tp_pct.is_some()).then_some(carried)
    }

    pub(super) fn reverse_start(
        &mut self,
        params: &ReverseParams,
        now: u64,
    ) -> Result<Value, String> {
        let coin = params.coin.clone();
        if self
            .reverses
            .values()
            .any(|r| r.coin() == coin && !r.is_terminal())
        {
            return Err("a reverse is already working on this market".into());
        }
        if self.reduce_only.contains(&coin) {
            return Err(
                "HIP-3 Guard has this market in reduce-only mode: a reverse would open a position"
                    .into(),
            );
        }
        self.require_fresh(&coin, now)?;
        let signed = self.held_now(&coin);
        if signed.is_zero() {
            return Err(self.no_position(&coin));
        }
        // a reverse closes and then opens the same size the other way: the second half is an entry
        let usd = self.market_usd(
            &coin,
            to_f64(signed),
            Written::market(signed < Decimal::ZERO, None),
        );
        self.tilt_entry(&coin, usd, now)?;
        let spec = self.market_spec(&coin).ok_or("unknown market")?;
        let book = self
            .books
            .get(&coin)
            .ok_or("no order book for this market yet - select it first")?;
        let slippage = params.slippage_bps.unwrap_or(DEFAULT_SLIPPAGE_BPS);
        let id = self.next_engine_id;
        let (reverse, commands) = Reverse::new(id, spec, signed, book, slippage, now)?;
        self.next_engine_id += 1;
        let carried = if params.keep_stop {
            let entry = self.entry_of(&coin).unwrap_or(0.0);
            self.stop_distances(&coin, signed > Decimal::ZERO, entry)
        } else {
            None
        };
        if let Some(carried) = carried {
            self.reverse_stops.insert(id, carried);
        }
        self.reverses.insert(id, reverse);
        self.run_cmds(Owner::Reverse(id), commands);
        Ok(json!({ "id": id, "stop_carried": carried.is_some() }))
    }

    pub(super) fn reverse_exec_done(&mut self, id: u32, done: ExecDone, now: u64) {
        let commands = self
            .reverses
            .get_mut(&id)
            .map(|r| r.on_exec_result(done.req_id, done.result, done.timing, now))
            .unwrap_or_default();
        self.run_cmds(Owner::Reverse(id), commands);
        self.reverse_settled(id, now);
    }

    pub(super) fn reverse_fill(&mut self, engine_id: u32, fill: &Fill, now: u64) -> bool {
        let Some(reverse) = self.reverses.get_mut(&engine_id) else {
            return false;
        };
        let commands = reverse.on_fill(fill, now);
        self.run_cmds(Owner::Reverse(engine_id), commands);
        true
    }

    pub(super) fn reverses_on_book(&mut self, book: &L2Book) {
        for reverse in self.reverses.values_mut().filter(|r| r.coin() == book.coin) {
            reverse.on_book(book);
        }
    }

    pub(super) fn reverses_tick(&mut self, now: u64) {
        let ids: Vec<u32> = self.reverses.keys().copied().collect();
        for id in ids {
            // the account was read since the answer was lost and shows the new side: that is what the order opened
            let shown = self.reverses.get(&id).and_then(|r| {
                let (cloid, lost_ms, is_long) = r.open_unknown()?;
                let position = self.position_of(r.coin());
                let read = self.dex_requested_ms.get(hip3::split_coin(r.coin()).0);
                let its_side = !position.is_zero() && (position > Decimal::ZERO) == is_long;
                (its_side && read.is_some_and(|at| *at > lost_ms))
                    .then_some((cloid, position.abs()))
            });
            if let Some((cloid, size)) = shown {
                if let Some(reverse) = self.reverses.get_mut(&id) {
                    reverse.on_order_final(&cloid, size, now);
                }
            }
            let commands = self
                .reverses
                .get_mut(&id)
                .map(|r| r.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Reverse(id), commands);
            self.reverse_settled(id, now);
        }
        let finished: Vec<u32> = self
            .reverses
            .iter()
            .filter(|(_, r)| r.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        for id in finished
            .iter()
            .take(finished.len().saturating_sub(MAX_FINISHED))
        {
            self.reverses.remove(id);
        }
    }

    /// A reverse that has just ended: said in the log, and the old stop's distances set on the
    /// new position when that was asked.
    fn reverse_settled(&mut self, id: u32, now: u64) {
        let Some(reverse) = self.reverses.get(&id).filter(|r| r.is_terminal()) else {
            return;
        };
        let snapshot = reverse.snapshot();
        let opened = reverse.opened();
        let opened_px = reverse.opened_px();
        let carried = self.reverse_stops.remove(&id);
        if self.reverses_logged.insert(id) {
            let ok = snapshot.state == ReverseState::Done;
            self.log_exec(
                Owner::Reverse(id).label(),
                "reverse",
                &snapshot.coin,
                snapshot.reason.clone(),
                if ok { "done" } else { "failed" }.into(),
                ok,
                Timing::default(),
            );
            if !ok {
                self.alert(
                    AlertLevel::Critical,
                    &snapshot.coin,
                    format!("reverse: {}", snapshot.reason),
                );
            }
        }
        let Some(carried) = carried.filter(|_| !opened.is_zero()) else {
            return;
        };
        let coin = snapshot.coin;
        let cfg = BracketConfig {
            stop_pct: carried.stop_pct,
            tp_pct: carried.tp_pct,
            ..BracketConfig::default()
        };
        let Some(spec) = self.market_spec(&coin) else {
            return;
        };
        // the distances are set from the price the new position really has - the average of the
        // pieces it filled in - and from the mid only when that is not known
        let entry = opened_px
            .map(to_f64)
            .filter(|px| *px > 0.0)
            .or_else(|| self.mid_of(&coin))
            .unwrap_or(0.0);
        if let Err(error) = cfg.validate(opened > Decimal::ZERO, entry) {
            self.alert(
                AlertLevel::Critical,
                &coin,
                format!("reverse: the stop could not follow the new position ({error}) - set it by hand"),
            );
            return;
        }
        let stop_id = self.next_engine_id;
        self.next_engine_id += 1;
        let (bracket, commands) = Bracket::for_position(
            stop_id,
            spec,
            opened > Decimal::ZERO,
            cfg,
            opened.abs(),
            entry,
            now,
        );
        self.brackets.insert(stop_id, bracket);
        self.run_cmds(Owner::Bracket(stop_id), commands);
    }

    /// The answers to both orders of a reverse can be in before their fills are told, and the stop of the new side is set
    /// on the answers. A fill of those orders told after that, which left another position (`left`) on the way there,
    /// says nothing against the stop: the fill that opened the new side comes too, and the next read of the account.
    /// Until they were all told, that goes for every fill of the market: a trade by hand among them, the old stop that
    /// fired for a part, the late fills of the reverse before.
    pub(super) fn late_fill_of_reverse(&self, fill: &Fill, is_long: bool, left: Decimal) -> bool {
        let its_side = !left.is_zero() && (left > Decimal::ZERO) == is_long;
        !its_side
            && self.reverses.values().any(|r| {
                let opened = r.opened();
                let its_own = fill.cloid.is_some_and(|cloid| r.owns(&cloid));
                r.coin() == fill.coin
                    && (its_own || r.awaits_fills())
                    && !opened.is_zero()
                    && (opened > Decimal::ZERO) == is_long
            })
    }

    /// CANCEL ALL, FLATTEN ALL, Stop All: no reverse opens anything any more.
    pub(super) fn abort_reverses(&mut self, why: &str, now: u64) -> usize {
        let ids = self.reverse_ids_working();
        for id in &ids {
            if let Some(reverse) = self.reverses.get_mut(id) {
                reverse.abort(why, now);
            }
            self.reverse_stops.remove(id);
            self.reverse_settled(*id, now);
        }
        ids.len()
    }

    pub(super) fn reverses_view(&self) -> Vec<ReverseSnapshot> {
        self.reverses
            .values()
            .rev()
            .map(Reverse::snapshot)
            .collect()
    }

    pub(super) fn reverse_ids_working(&self) -> Vec<u32> {
        self.reverses
            .iter()
            .filter(|(_, r)| !r.is_terminal())
            .map(|(id, _)| *id)
            .collect()
    }

    pub(super) fn reverse_owns(&self, engine_id: u32, cloid: &Cloid) -> bool {
        self.reverses.get(&engine_id).is_some_and(|r| r.owns(cloid))
    }
}
