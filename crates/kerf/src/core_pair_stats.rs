// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The pair form's numbers and the pair cards' live ones: the prices and funding of two legs,
//! the statistics of their candle closes (`hl_engines::pair_stats`, computed by the API layer from
//! two candle requests) kept per pair of legs, and from them each pair's ratio, z-score, combined
//! funding and net P&L.

use super::*;
use hl_engines::pair_stats::PairStats;
use hl_engines::pairs_engine::pair_net_funding_apr;

/// Statistics kept for this many pairs of legs (the oldest go first).
const MAX_KEPT: usize = 32;

/// Statistics of one pair of legs, as last computed.
#[derive(Debug, Clone)]
pub struct KeptStats {
    pub stats: PairStats,
    pub interval: Interval,
    pub bars: usize,
    pub at_ms: u64,
}

impl Core {
    /// Both legs' mids, hourly funding rates and names, for the pair form.
    pub(super) fn pair_quote(&self, leg_a: &str, leg_b: &str) -> Result<Value, String> {
        let leg = |coin: &str| -> Result<Value, String> {
            let market = self
                .universe
                .get(coin)
                .ok_or_else(|| format!("unknown market {coin}"))?;
            let funding = self
                .ctxs
                .get(coin)
                .copied()
                .or(market.ctx)
                .map(|c| c.funding)
                .filter(|_| !market.is_spot());
            Ok(json!({
                "coin": coin,
                "name": self.display_name(coin),
                "mid": self.mid_of(coin),
                "funding_hourly": funding,
                "spot": market.is_spot(),
            }))
        };
        Ok(json!({ "leg_a": leg(leg_a)?, "leg_b": leg(leg_b)? }))
    }

    pub(super) fn keep_pair_stats(&mut self, leg_a: String, leg_b: String, kept: KeptStats) {
        if self.pair_stats.len() >= MAX_KEPT
            && !self
                .pair_stats
                .contains_key(&(leg_a.clone(), leg_b.clone()))
        {
            if let Some(oldest) = self
                .pair_stats
                .iter()
                .min_by_key(|(_, k)| k.at_ms)
                .map(|(key, _)| key.clone())
            {
                self.pair_stats.remove(&oldest);
            }
        }
        self.pair_stats.insert((leg_a, leg_b), kept);
        self.state_dirty = true;
    }

    /// A pair's card: the engine's snapshot and what the desk adds to it - the price ratio of the
    /// legs, the z-score of the spread against the last statistics of these legs (with the beta
    /// the pair trades), the combined funding rate it collects now, and the net of P&L and funding.
    pub(super) fn pair_view(&self, pair: &PairsEngine, mut snapshot: PairSnapshot) -> Value {
        let cfg = pair.config();
        let (mid_a, mid_b) = (snapshot.leg_a.mid, snapshot.leg_b.mid);
        let ratio = match (mid_a, mid_b) {
            (Some(a), Some(b)) if b > 0.0 => Some(a / b),
            _ => None,
        };
        // The spread the pair holds is built with its own beta: statistics computed with another
        // hedge describe another spread, and give no z-score for this one.
        let kept = self
            .pair_stats
            .get(&(cfg.leg_a.clone(), cfg.leg_b.clone()))
            .filter(|k| (k.stats.hedge - cfg.beta).abs() < 1e-9);
        let z = match (kept, mid_a, mid_b) {
            (Some(k), Some(a), Some(b)) => k.stats.z_at(a, b),
            _ => None,
        };
        let funding = |coin: &str| {
            self.ctxs
                .get(coin)
                .copied()
                .or_else(|| self.universe.get(coin).and_then(|m| m.ctx))
                .map(|c| c.funding)
        };
        let net_funding_apr = if cfg.kind == PairKind::Carry {
            funding(&cfg.leg_b).map(|fb| pair_net_funding_apr(true, 1.0, 0.0, fb))
        } else {
            match (funding(&cfg.leg_a), funding(&cfg.leg_b)) {
                (Some(fa), Some(fb)) => Some(pair.net_funding_apr(fa, fb)),
                _ => None,
            }
        };
        let net_pnl = snapshot.pnl_usd.map(|pnl| pnl + snapshot.funding_usd);
        if pair
            .coins()
            .iter()
            .any(|coin| self.universe.get(coin).is_some_and(|m| m.is_spot()))
        {
            self.show_events(&mut snapshot.events, &mut snapshot.reason);
        }
        let mut value = serde_json::to_value(&snapshot).unwrap_or_default();
        value["ratio"] = json!(ratio);
        value["z_score"] = json!(z);
        value["z_stats"] = json!(kept.map(|k| json!({
            "interval": k.interval,
            "bars": k.bars,
            "at_ms": k.at_ms,
            "mean_ratio": k.stats.ratio_mean,
            "half_life_bars": k.stats.half_life_bars,
            "correlation": k.stats.correlation,
        })));
        value["net_funding_apr_pct"] = json!(net_funding_apr);
        value["net_pnl_usd"] = json!(net_pnl);
        value
    }
}
