// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A ladder's bounds dragged on the chart: the entries still resting are pulled, and once they
//! are off the book (and a moment longer, for fills under way) a new grid of what is left goes
//! out between the new bounds, with the same profile, take-profits and exchange stop. The two
//! grids never rest at the same time, so the ladder never holds more than its total.
//!
//! The new grid is a ladder of its own, with a new id. Every id the ladder had keeps naming it:
//! a pull, a cancel or another move sent with an older id acts on the grid that works now, and a
//! cancel or a pull while a move is still waiting drops the move, so no grid starts after it.

use super::*;

/// After the old entries are off the book, this long for their last fills to arrive.
const MOVE_QUIET_MS: u64 = 1_500;

#[derive(Debug, Clone, Deserialize)]
pub struct LadderMoveParams {
    pub id: u32,
    pub start_px: f64,
    pub end_px: f64,
}

/// How a grid started by a move is tied to the ladder before it.
#[derive(Debug, Clone, Copy)]
pub(super) struct LadderLink {
    /// the first id of the chain
    origin: u32,
    /// the ladder this grid took over from
    from: u32,
}

/// A move waiting for the old entries to be off the book.
#[derive(Debug, Clone)]
pub(super) struct LadderMove {
    start_px: f64,
    end_px: f64,
    /// when the old entries were first seen settled
    settled_ms: Option<u64>,
}

impl Core {
    pub(super) fn ladder_move(
        &mut self,
        params: &LadderMoveParams,
        now: u64,
    ) -> Result<Value, String> {
        for (name, px) in [("start", params.start_px), ("end", params.end_px)] {
            if !(px.is_finite() && px > 0.0) {
                return Err(format!("the {name} of the grid must be a price"));
            }
        }
        if (params.start_px - params.end_px).abs() < f64::EPSILON {
            return Err("start and end are the same price - give the ladder a range".into());
        }
        let id = self.ladder_current(params.id);
        let answer = json!({ "id": id, "asked": params.id, "moving": true });
        // dragged again before the new grid started: the move under way takes the new bounds
        if let Some(pending) = self.ladder_moves.get_mut(&id) {
            pending.start_px = params.start_px;
            pending.end_px = params.end_px;
            return Ok(answer);
        }
        let ladder = self.ladders.get_mut(&id).ok_or("no such ladder")?;
        if ladder.entries_settled() {
            return Err("this ladder has no entries left on the book to move".into());
        }
        let commands = ladder.pull(now);
        self.run_cmds(Owner::Ladder(id), commands);
        self.ladder_moves.insert(
            id,
            LadderMove {
                start_px: params.start_px,
                end_px: params.end_px,
                settled_ms: None,
            },
        );
        Ok(answer)
    }

    /// The grid that works a ladder now: after a move its rest lives under a new id.
    pub(super) fn ladder_current(&self, id: u32) -> u32 {
        self.ladder_chain.get(&id).copied().unwrap_or(id)
    }

    /// PULL LADDER by any id the ladder had. A move still waiting is dropped with it.
    pub(super) fn ladder_pull(&mut self, asked: u32, now: u64) -> Result<Value, String> {
        let id = self.ladder_current(asked);
        let commands = self.ladders.get_mut(&id).ok_or("no such ladder")?.pull(now);
        let move_dropped = self.drop_ladder_move(id);
        self.run_cmds(Owner::Ladder(id), commands);
        Ok(json!({ "id": id, "asked": asked, "move_dropped": move_dropped }))
    }

    /// Cancels the entries and the take-profits by any id the ladder had. A move still waiting
    /// is dropped with it: no grid starts after a cancel.
    pub(super) fn ladder_cancel(&mut self, asked: u32, now: u64) -> Result<Value, String> {
        let id = self.ladder_current(asked);
        let commands = self
            .ladders
            .get_mut(&id)
            .ok_or("no such ladder")?
            .cancel_all(now);
        let move_dropped = self.drop_ladder_move(id);
        self.run_cmds(Owner::Ladder(id), commands);
        Ok(json!({ "id": id, "asked": asked, "move_dropped": move_dropped }))
    }

    /// Forgets a move that has not started its new grid yet, and says so in the log.
    pub(super) fn drop_ladder_move(&mut self, id: u32) -> bool {
        let Some(pending) = self.ladder_moves.remove(&id) else {
            return false;
        };
        let coin = self
            .ladders
            .get(&id)
            .map(|l| l.coin().to_string())
            .unwrap_or_default();
        self.log_exec(
            Owner::Ladder(id).label(),
            "ladder",
            &coin,
            format!(
                "move to {} - {} dropped: the ladder was stopped before its new grid started",
                pending.start_px, pending.end_px
            ),
            "canceled".into(),
            true,
            Timing::default(),
        );
        true
    }

    /// The moves waiting on the ladders of one market (CANCEL on one market).
    pub(super) fn drop_ladder_moves_on(&mut self, coin: &str) {
        let ids: Vec<u32> = self
            .ladder_moves
            .keys()
            .copied()
            .filter(|id| self.ladders.get(id).is_none_or(|l| l.coin() == coin))
            .collect();
        for id in ids {
            self.drop_ladder_move(id);
        }
    }

    /// The ladders as the page shows them, newest first, each with its place in its chain of
    /// moves: `origin` (the first id), `moved_from`, `moved_to` and `move_pending`.
    pub(super) fn ladders_view(&self) -> Vec<Value> {
        self.ladders
            .iter()
            .rev()
            .map(|(id, ladder)| {
                let mut row = serde_json::to_value(ladder.snapshot()).unwrap_or(Value::Null);
                let link = self.ladder_links.get(id);
                let moved_to = self
                    .ladder_links
                    .iter()
                    .find(|(_, l)| l.from == *id)
                    .map(|(next, _)| *next);
                row["origin"] = json!(link.map_or(*id, |l| l.origin));
                row["moved_from"] = json!(link.map(|l| l.from));
                row["moved_to"] = json!(moved_to);
                row["move_pending"] = json!(self.ladder_moves.contains_key(id));
                row
            })
            .collect()
    }

    /// Chains whose grid is gone from the list are forgotten with it.
    pub(super) fn prune_ladder_links(&mut self) {
        let ladders = &self.ladders;
        self.ladder_chain
            .retain(|_, current| ladders.contains_key(current));
        self.ladder_links.retain(|id, _| ladders.contains_key(id));
    }

    /// Moves whose old entries are settled start their new grid.
    pub(super) fn ladder_moves_tick(&mut self, now: u64) {
        let ids: Vec<u32> = self.ladder_moves.keys().copied().collect();
        for id in ids {
            let settled = self.ladders.get(&id).is_none_or(|l| l.entries_settled());
            let Some(pending) = self.ladder_moves.get_mut(&id) else {
                continue;
            };
            if !settled {
                pending.settled_ms = None;
                continue;
            }
            let since = *pending.settled_ms.get_or_insert(now);
            if now < since + MOVE_QUIET_MS {
                continue;
            }
            let Some(pending) = self.ladder_moves.remove(&id) else {
                continue;
            };
            let result = self.ladder_regrid(id, &pending);
            let (text, ok) = match result {
                Ok(new_id) => (
                    format!(
                        "grid moved to {} - {}: ladder#{new_id} works the rest",
                        pending.start_px, pending.end_px
                    ),
                    true,
                ),
                Err(error) => (
                    format!("grid not moved: {error} (the old entries are off the book)"),
                    false,
                ),
            };
            let coin = self
                .ladders
                .get(&id)
                .map(|l| l.coin().to_string())
                .unwrap_or_default();
            if !ok {
                self.alert(AlertLevel::Critical, &coin, format!("ladder#{id}: {text}"));
            }
            self.log_exec(
                Owner::Ladder(id).label(),
                "ladder",
                &coin,
                text,
                if ok { "moved" } else { "failed" }.into(),
                ok,
                Timing::default(),
            );
        }
    }

    /// The new grid: what the old one did not fill, between the new bounds.
    fn ladder_regrid(&mut self, id: u32, pending: &LadderMove) -> Result<u32, String> {
        let ladder = self.ladders.get(&id).ok_or("the ladder is gone")?;
        let cfg = ladder.config().clone();
        let left = cfg.total_usd - ladder.filled_usd();
        // every level at least the exchange minimum, and never more levels than the old grid had
        let orders = (cfg.orders.min(ladder.unfilled_levels() as u32))
            .min((left / hl_engines::MIN_ORDER_NOTIONAL).floor() as u32);
        if orders < hl_engines::ladder::MIN_ORDERS {
            return Err(format!(
                "${left:.2} is left: not enough for a grid of {} orders of $10",
                hl_engines::ladder::MIN_ORDERS
            ));
        }
        let params = LadderParams {
            coin: cfg.coin.clone(),
            is_buy: cfg.is_buy,
            total_usd: left,
            orders,
            start_bps: 0.0,
            end_bps: 0.0,
            start_px: Some(pending.start_px),
            end_px: Some(pending.end_px),
            profile: cfg.profile,
            skew: cfg.skew,
            tp_bps: cfg.tp_bps,
            exchange_stop: self.brackets.get(&id).map(|b| b.config().clone()),
            max_total_usd: None,
            risk_usd: None,
            limit: cfg.tif == Tif::Gtc,
        };
        // the same ladder between new bounds, not a new entry: the Tilt Guard is not asked
        self.tilt_bypass = true;
        let started = self.on_api(ApiRequest::LadderStart(params));
        self.tilt_bypass = false;
        let started = started?;
        let new_id = started["id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or_else(|| "the new grid did not start".to_string())?;
        // every id this ladder had now names the new grid
        let origin = self.ladder_links.get(&id).map_or(id, |l| l.origin);
        self.ladder_links
            .insert(new_id, LadderLink { origin, from: id });
        for current in self.ladder_chain.values_mut() {
            if *current == id {
                *current = new_id;
            }
        }
        self.ladder_chain.insert(id, new_id);
        Ok(new_id)
    }
}
