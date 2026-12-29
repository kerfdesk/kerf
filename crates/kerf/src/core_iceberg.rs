// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Icebergs on the desk: started from the order panel or the extension API, driven by the core
//! like every engine (answers, fills, final statuses, the clock), and stopped with the rest by
//! CANCEL ALL, FLATTEN ALL and Stop All. Their settings and progress are kept in the standing
//! file; after a restart one that was working comes back stopped with what it had filled, and is
//! not resumed by itself.

use super::*;
use hl_engines::iceberg::{Iceberg, IcebergConfig, IcebergSnapshot};

pub(super) const SECTION: &str = "icebergs";
/// Icebergs working at once.
const MAX_WORKING: usize = 16;
/// Finished icebergs kept for the panel.
const MAX_FINISHED: usize = 12;

#[derive(Debug, Clone, Deserialize)]
pub struct IcebergParams {
    pub coin: String,
    pub is_buy: bool,
    /// the price every slice rests at (put on the market's tick grid)
    pub px: f64,
    /// the whole size, in coins
    pub total_sz: f64,
    /// what the book shows at a time, in coins
    pub display_sz: f64,
    #[serde(default)]
    pub variance_pct: f64,
    /// "alo" (post-only, the default) or "gtc"
    #[serde(default)]
    pub tif: Option<String>,
    #[serde(default)]
    pub reduce_only: bool,
}

/// What the standing file keeps of an iceberg.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedIceberg {
    config: IcebergConfig,
    #[serde(deserialize_with = "px::bounded")]
    filled: Decimal,
    started_ms: u64,
}

impl Core {
    fn iceberg_config(
        &self,
        params: &IcebergParams,
    ) -> Result<(IcebergConfig, MarketSpec), String> {
        let spec = self
            .market_spec(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        if !(params.px.is_finite() && params.px > 0.0) {
            return Err("enter the price the iceberg rests at".into());
        }
        for (name, sz) in [("total", params.total_sz), ("visible", params.display_sz)] {
            if !(sz.is_finite() && sz > 0.0) {
                return Err(format!("enter the {name} size"));
            }
        }
        // on the grid, away from the market: a buy never rounds up, a sell never down
        let mode = if params.is_buy {
            Round::Down
        } else {
            Round::Up
        };
        let px = px::round_px(px::from_f64(params.px).round_dp(9), spec.grid(), mode);
        let tif = match params.tif.as_deref().unwrap_or("alo") {
            "alo" | "post-only" => Tif::Alo,
            "gtc" | "limit" => Tif::Gtc,
            other => return Err(format!("unknown time in force '{other}' (alo or gtc)")),
        };
        let size = |sz: f64| px::round_sz(px::from_f64(sz), spec.sz_decimals);
        let config = IcebergConfig {
            coin: params.coin.clone(),
            is_buy: params.is_buy,
            px,
            total_sz: size(params.total_sz),
            display_sz: size(params.display_sz),
            variance_pct: params.variance_pct,
            tif,
            reduce_only: params.reduce_only,
        };
        config.check(&spec)?;
        Ok((config, spec))
    }

    pub(super) fn iceberg_start(
        &mut self,
        params: &IcebergParams,
        now: u64,
    ) -> Result<Value, String> {
        if !params.reduce_only && self.reduce_only.contains(&params.coin) {
            return Err("HIP-3 Guard has this market in reduce-only mode".into());
        }
        if self.paused.contains(&params.coin) {
            return Err(
                "HIP-3 Guard has paused this market - start the iceberg once it recovers".into(),
            );
        }
        if self.icebergs.values().filter(|i| !i.is_terminal()).count() >= MAX_WORKING {
            return Err(format!(
                "{MAX_WORKING} icebergs are working already: stop one first"
            ));
        }
        self.require_fresh(&params.coin, now)?;
        let (mut config, spec) = self.iceberg_config(params)?;
        if !params.reduce_only {
            let size = params.total_sz;
            let usd = self.market_usd(&params.coin, size, Written::limit(params.is_buy, params.px));
            config.reduce_only =
                self.tilt_gate(&params.coin, params.is_buy, Some(size), usd, now)?;
        }
        let id = self.next_engine_id;
        let (iceberg, commands) = Iceberg::new(id, config, spec, now)?;
        self.next_engine_id += 1;
        let answer = json!({
            "id": id,
            "px": px::wire(iceberg.config().px),
            "total_sz": px::wire(iceberg.config().total_sz),
            "display_sz": px::wire(iceberg.config().display_sz),
        });
        self.icebergs.insert(id, iceberg);
        self.resync_subscriptions();
        self.run_cmds(Owner::Iceberg(id), commands);
        self.save_icebergs();
        Ok(answer)
    }

    pub(super) fn iceberg_cancel(&mut self, id: u32, now: u64) -> Result<Value, String> {
        let commands = self
            .icebergs
            .get_mut(&id)
            .ok_or("no such iceberg")?
            .cancel(now);
        self.run_cmds(Owner::Iceberg(id), commands);
        self.save_icebergs();
        Ok(json!({ "id": id }))
    }

    /// Stops every working iceberg (CANCEL ALL, FLATTEN ALL, Stop All); returns how many.
    pub(super) fn cancel_icebergs(&mut self, now: u64) -> usize {
        let ids: Vec<u32> = self
            .icebergs
            .iter()
            .filter(|(_, i)| !i.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        for &id in &ids {
            let commands = self
                .icebergs
                .get_mut(&id)
                .map(|i| i.cancel(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Iceberg(id), commands);
        }
        if !ids.is_empty() {
            self.save_icebergs();
        }
        ids.len()
    }

    pub(super) fn icebergs_tick(&mut self, now: u64) {
        let ids: Vec<u32> = self.icebergs.keys().copied().collect();
        for id in ids {
            let commands = self
                .icebergs
                .get_mut(&id)
                .map(|i| i.on_tick(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Iceberg(id), commands);
        }
        self.prune_icebergs();
    }

    pub(super) fn iceberg_exec_done(&mut self, id: u32, done: ExecDone, now: u64) {
        let commands = self
            .icebergs
            .get_mut(&id)
            .map(|i| i.on_exec_result(done.req_id, done.result, done.timing, now))
            .unwrap_or_default();
        self.run_cmds(Owner::Iceberg(id), commands);
        self.save_icebergs();
    }

    /// A fill of an iceberg's slice; false when no iceberg has this engine id.
    pub(super) fn iceberg_fill(&mut self, engine_id: u32, fill: &Fill, now: u64) -> bool {
        let Some(iceberg) = self.icebergs.get_mut(&engine_id) else {
            return false;
        };
        let commands = iceberg.on_fill(fill, now);
        self.run_cmds(Owner::Iceberg(engine_id), commands);
        self.save_icebergs();
        true
    }

    /// The final status of a slice; false when no iceberg has this engine id.
    pub(super) fn iceberg_final(
        &mut self,
        engine_id: u32,
        cloid: &Cloid,
        filled: Decimal,
        now: u64,
    ) -> bool {
        let Some(iceberg) = self.icebergs.get_mut(&engine_id) else {
            return false;
        };
        let commands = iceberg.on_order_final(cloid, filled, now);
        self.run_cmds(Owner::Iceberg(engine_id), commands);
        self.save_icebergs();
        true
    }

    /// A re-sync did not find a slice on the exchange.
    pub(super) fn iceberg_gone(&mut self, engine_id: u32, cloid: Cloid, now: u64) -> bool {
        let Some(iceberg) = self.icebergs.get_mut(&engine_id) else {
            return false;
        };
        let commands = iceberg.on_order_gone(cloid, now);
        self.run_cmds(Owner::Iceberg(engine_id), commands);
        true
    }

    pub(super) fn iceberg_coins(&self) -> Vec<String> {
        self.icebergs
            .values()
            .filter(|i| !i.is_terminal())
            .map(|i| i.coin().to_string())
            .collect()
    }

    pub(super) fn iceberg_ids_working(&self) -> Vec<u32> {
        self.icebergs
            .iter()
            .filter(|(_, i)| !i.is_terminal())
            .map(|(id, _)| *id)
            .collect()
    }

    pub(super) fn icebergs_view(&self) -> Vec<IcebergSnapshot> {
        self.icebergs
            .values()
            .rev()
            .map(Iceberg::snapshot)
            .collect()
    }

    /// Finished icebergs beyond the newest few leave the panel (the journal keeps their fills).
    fn prune_icebergs(&mut self) {
        let finished: Vec<u32> = self
            .icebergs
            .iter()
            .filter(|(_, i)| i.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        let extra = finished.len().saturating_sub(MAX_FINISHED);
        for id in finished.into_iter().take(extra) {
            self.icebergs.remove(&id);
        }
    }

    /// The working icebergs, in the standing file (nothing when none works).
    fn save_icebergs(&mut self) {
        let saved: Vec<SavedIceberg> = self
            .icebergs
            .values()
            .filter(|i| !i.is_terminal())
            .map(|i| SavedIceberg {
                config: i.config().clone(),
                filled: i.filled(),
                started_ms: i.started_ms(),
            })
            .collect();
        let written = if saved.is_empty() {
            self.standing.clear(SECTION)
        } else {
            self.standing.set(SECTION, &saved)
        };
        if let Err(error) = written {
            tracing::warn!("icebergs not saved: {error}");
        }
    }

    /// What an earlier session left, once, when the markets are known: each iceberg that was
    /// working comes back stopped with the size it had filled.
    pub(super) fn restore_icebergs(&mut self, now: u64) {
        if self.icebergs_restored {
            return;
        }
        self.icebergs_restored = true;
        let Some(saved) = self.standing.get::<Vec<Value>>(SECTION) else {
            return;
        };
        for record in saved {
            // (each by itself: one that cannot be read must not hide the others)
            let record: SavedIceberg = match serde_json::from_value(record) {
                Ok(record) => record,
                Err(error) => {
                    tracing::warn!("a saved iceberg is not read: {error}");
                    continue;
                }
            };
            let Some(spec) = self.market_spec(&record.config.coin) else {
                continue;
            };
            let id = self.next_engine_id;
            self.next_engine_id += 1;
            let iceberg = Iceberg::interrupted(
                id,
                record.config,
                spec,
                record.filled,
                record.started_ms,
                now,
            );
            let text = iceberg.snapshot().reason;
            self.alert(AlertLevel::Info, iceberg.coin(), format!("iceberg: {text}"));
            self.icebergs.insert(id, iceberg);
        }
        // nothing of them works any more
        if let Err(error) = self.standing.clear(SECTION) {
            tracing::warn!("icebergs not saved: {error}");
        }
    }
}
