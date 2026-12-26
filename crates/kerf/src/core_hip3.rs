// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The line of a HIP-3 market in the ticket: who lists it, what its price follows, whether the
//! base market looks closed ([`hl_engines::hip3_card`]), the spread against what is usual for it,
//! the room under the open-interest cap and the fees. It goes with the state push
//! (`selected.hip3`) and holds nothing back: the HIP-3 Guard is what stops orders.
//!
//! The deployer's note on the market (`perpAnnotation`) is read once when the market is first
//! selected. The spreads are kept next to the config in `kerf-spreads.json`, by the hour for
//! seven days, so that "usual" is worth something after a restart.

use super::*;
use hl_engines::hip3_card::{
    wide_by, BaseMarket, OracleWatch, SpreadHistory, SpreadHours, SAMPLE_EVERY_MS,
};

pub const SPREADS_FILE: &str = "kerf-spreads.json";
pub const SPREADS_SCHEMA: u32 = 1;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct SpreadsFile {
    /// by network
    networks: HashMap<String, SpreadHours>,
}

/// What the deployer says of a market.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Hip3About {
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Default)]
pub(super) struct Hip3Desk {
    oracles: HashMap<String, OracleWatch>,
    spreads: SpreadHistory,
    /// asked once a market; `None` while the answer is on its way or when there is none
    about: HashMap<String, Option<Hip3About>>,
    dir: Option<std::path::PathBuf>,
    network: String,
    sampled_ms: u64,
}

fn load_spreads(dir: &std::path::Path) -> SpreadsFile {
    use crate::schema::{read_json, Loaded};
    match read_json::<SpreadsFile>(&dir.join(SPREADS_FILE), SPREADS_SCHEMA, |_, data| Ok(data)) {
        Loaded::Read(file) => file,
        Loaded::Missing => SpreadsFile::default(),
        Loaded::SetAside(why) => {
            tracing::warn!("{SPREADS_FILE}: {why}");
            SpreadsFile::default()
        }
    }
}

impl Hip3Desk {
    pub(super) fn open(dir: std::path::PathBuf, network: Network) -> Self {
        let network = network.to_string();
        let hours = load_spreads(&dir).networks.remove(&network);
        Hip3Desk {
            spreads: SpreadHistory::new(hours.unwrap_or_default()),
            dir: Some(dir),
            network,
            ..Hip3Desk::default()
        }
    }

    fn save(&mut self) {
        if !self.spreads.take_dirty() {
            return;
        }
        let Some(dir) = &self.dir else { return };
        let mut file = load_spreads(dir);
        file.networks
            .insert(self.network.clone(), self.spreads.hours().clone());
        if let Err(error) =
            crate::schema::write_json(&dir.join(SPREADS_FILE), SPREADS_SCHEMA, &file)
        {
            tracing::warn!("could not save {SPREADS_FILE}: {error}");
        }
    }
}

impl Core {
    /// Every 5 s: the oracles and the spreads of the HIP-3 markets with live data.
    pub(super) fn hip3_tick(&mut self, now: u64) {
        if now < self.hip3.sampled_ms + SAMPLE_EVERY_MS {
            return;
        }
        self.hip3.sampled_ms = now;
        let mut coins: Vec<String> = self.fine_subs.union(&self.bbo_subs).cloned().collect();
        coins.retain(|coin| {
            self.universe.get(coin).is_some_and(|m| m.is_hip3)
                && self.staleness(coin, now).is_none()
        });
        for coin in &coins {
            if let Some(spread) = self.books.get(coin).and_then(|b| b.spread_bps()) {
                self.hip3.spreads.on_spread(coin, now, spread);
            }
            if self.fine_subs.contains(coin) {
                if let Some(ctx) = self.ctxs.get(coin) {
                    let watch = self.hip3.oracles.entry(coin.clone()).or_default();
                    watch.on_oracle(now, ctx.oracle_px);
                }
            }
        }
        self.hip3
            .oracles
            .retain(|coin, _| self.fine_subs.contains(coin));
        self.hip3.save();
        self.hip3_ask_about(self.selected.clone());
    }

    fn hip3_ask_about(&mut self, coin: String) {
        if self.offline
            || self.hip3.about.contains_key(&coin)
            || !self.universe.get(&coin).is_some_and(|m| m.is_hip3)
        {
            return;
        }
        self.hip3.about.insert(coin.clone(), None);
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let request = json!({ "type": "perpAnnotation", "coin": coin });
            // a market without a note answers null: then there is nothing to show
            if let Ok(Some(about)) = client.info::<Option<Hip3About>>(request).await {
                let _ = tx.send(CoreMsg::Hip3About(coin, about));
            }
        });
    }

    pub(super) fn hip3_about(&mut self, coin: String, about: Hip3About) {
        self.hip3.about.insert(coin, Some(about));
        self.state_dirty = true;
    }

    /// `selected.hip3` of the state push; null for any other market.
    pub(super) fn hip3_view(&self, coin: &str, now: u64) -> Value {
        let Some(market) = self.universe.get(coin).filter(|m| m.is_hip3) else {
            return Value::Null;
        };
        let dex = self.universe.dexs.iter().find(|d| d.name == market.dex);
        let ctx = self.ctxs.get(coin).copied().or(market.ctx);
        let oracle = self
            .hip3
            .oracles
            .get(coin)
            .cloned()
            .unwrap_or_default()
            .view(ctx.map(|c| c.mark_px));
        let spread = self.books.get(coin).and_then(|b| b.spread_bps());
        let usual = self.hip3.spreads.usual(coin, now);
        let wide = spread
            .zip(usual)
            .and_then(|(spread, usual)| wide_by(spread, usual));
        let about = self.hip3.about.get(coin).cloned().flatten();
        let oi_usd = ctx.map(|c| c.open_interest * c.mark_px);
        let mut warnings: Vec<String> = Vec::new();
        if oracle.base == BaseMarket::Closed {
            warnings.push(format!(
                "The base market looks closed: the oracle moved in {} of the last {} readings{}",
                oracle.moved,
                oracle.steps,
                oracle
                    .gap_bps
                    .map(|gap| format!(", the mark is {:.0} bps from it", gap.abs()))
                    .unwrap_or_default()
            ));
        }
        if let (Some(times), Some(spread), Some(usual)) = (wide, spread, usual) {
            warnings.push(format!(
                "The spread is {times:.1}x its usual: {spread:.1} bps against {:.1}",
                usual.bps
            ));
        }
        json!({
            "dex": market.dex,
            "dex_name": dex.map(|d| d.full_name.clone()),
            "deployer": dex.and_then(|d| d.deployer.clone()),
            "category": about.as_ref().and_then(|a| a.category.clone()),
            "about": about.and_then(|a| a.description),
            "oracle": oracle,
            "spread_bps": spread,
            "usual_spread": usual,
            "oi_usd": oi_usd,
            "oi_cap_usd": market.oi_cap_usd,
            "taker_bps": market.fees.taker * 10_000.0,
            "maker_bps": market.fees.maker * 10_000.0,
            "growth_mode": market.growth_mode,
            "warnings": warnings,
        })
    }
}

#[cfg(test)]
#[path = "core_hip3_tests.rs"]
mod core_tests;
