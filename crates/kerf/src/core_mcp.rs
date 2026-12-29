// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the core answers for the MCP tools (`crate::mcp_tools`): a market's microstructure, the
//! whale activity X-Ray saw and the portfolio's risk. A market asked about that the desk does not
//! follow is followed for [`MCP_FOLLOW_MS`] (at most [`MCP_FOLLOW_MAX`] at once), so its book and
//! flow are there for the next call. Nothing here sends an order.

use super::*;

pub(super) const MCP_FOLLOW_MS: u64 = 10 * 60_000;
pub(super) const MCP_FOLLOW_MAX: usize = 4;

impl Core {
    /// The markets followed for MCP calls, until their time runs out.
    pub(super) fn mcp_follow_coins(&self) -> Vec<String> {
        self.mcp_follow.keys().cloned().collect()
    }

    /// Drops the follows whose time ran out (once a second).
    pub(super) fn mcp_follow_expire(&mut self, now: u64) {
        let before = self.mcp_follow.len();
        self.mcp_follow.retain(|_, until| *until > now);
        if self.mcp_follow.len() != before {
            self.resync_subscriptions();
        }
    }

    pub(super) fn mcp_follow_market(&mut self, coin: &str, now: u64) -> u64 {
        if let Some(until) = self.mcp_follow.get_mut(coin) {
            *until = now + MCP_FOLLOW_MS;
            return *until;
        }
        if self.mcp_follow.len() >= MCP_FOLLOW_MAX {
            // the one asked about longest ago makes room
            if let Some(oldest) = self
                .mcp_follow
                .iter()
                .min_by_key(|(_, until)| **until)
                .map(|(c, _)| c.clone())
            {
                self.mcp_follow.remove(&oldest);
            }
        }
        self.mcp_follow
            .insert(coin.to_string(), now + MCP_FOLLOW_MS);
        self.resync_subscriptions();
        now + MCP_FOLLOW_MS
    }

    pub(super) fn mcp_market(&mut self, coin: &str, levels: usize) -> Result<Value, String> {
        let now = now_ms();
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("there is no market {coin} on {}", self.network))?
            .clone();
        let followed_before = self.fine_subs.contains(coin);
        let until = (!followed_before || self.mcp_follow.contains_key(coin))
            .then(|| self.mcp_follow_market(coin, now));
        let mid = self.mid_of(coin);
        let book = self.books.get(coin);
        let tick = mid.map(|m| px::to_f64(px::tick_at(px::from_f64(m), market.grid())));
        let side = |levels_of: &[hl_core::book::Level]| -> Vec<Value> {
            let mut cum = 0.0;
            levels_of
                .iter()
                .take(levels)
                .map(|l| {
                    let (p, s) = (px::to_f64(l.px), px::to_f64(l.sz));
                    cum += p * s;
                    json!({ "px": p, "sz": s, "usd": round2(p * s), "cum_usd": round2(cum) })
                })
                .collect()
        };
        let ctx = self.ctxs.get(coin).copied().or(market.ctx);
        let micro = self.micro_view_of(coin, now);
        let spread_bps = book.and_then(|b| b.spread_bps());
        let funding = ctx.map(|c| c.funding).filter(|_| !market.is_spot());
        Ok(json!({
            "coin": coin,
            "name": self.display_name(coin),
            "network": self.network,
            "kind": if market.is_spot() { "spot" } else if coin.contains(':') { "hip3_perp" } else { "perp" },
            "followed": book.is_some(),
            "following_until_ms": until,
            "mid": mid,
            "tick": tick,
            "spread_bps": spread_bps,
            "mark": ctx.map(|c| c.mark_px),
            "oracle": ctx.map(|c| c.oracle_px).filter(|p| *p > 0.0),
            "funding_1h_bps": funding.map(|f| f * 10_000.0),
            "funding_apr_pct": funding.map(|f| f * 24.0 * 365.0 * 100.0),
            "open_interest_usd": ctx.map(|c| c.open_interest * c.mark_px).filter(|_| !market.is_spot()),
            "day_volume_usd": ctx.map(|c| c.day_ntl_vlm),
            "book": book.map(|b| json!({ "bids": side(&b.bids), "asks": side(&b.asks), "time_ms": b.time_ms })),
            "flow": micro,
            "note": if book.is_none() {
                "the desk started following this market just now: ask again in a few seconds for the book, about a minute for VPIN"
            } else if micro.is_null() || micro["vpin"].is_null() {
                "VPIN needs about a minute of trades after the desk starts following a market"
            } else {
                "OBI: -1 all asks .. +1 all bids within ~10 levels; VPIN: 0 balanced .. 1 one-sided aggressive flow"
            },
        }))
    }

    pub(super) fn mcp_whales(
        &mut self,
        coin: Option<String>,
        limit: usize,
        min_usd: f64,
    ) -> Result<Value, String> {
        let now = now_ms();
        let coin = coin.unwrap_or_else(|| self.selected.clone());
        if self.universe.get(&coin).is_none() {
            return Err(format!("there is no market {coin} on {}", self.network));
        }
        let mid = self.mid_of(&coin).unwrap_or(0.0);
        let rows: Vec<Value> = self
            .xray
            .xray
            .rows(hl_engines::xray::TAPE_CAP)
            .filter(|r| r.coin == coin && r.usd >= min_usd)
            .take(limit)
            .map(|r| {
                json!({
                    "t_ms": r.t_ms,
                    "side": if r.buy { "buy" } else { "sell" },
                    "usd": round2(r.usd),
                    "px": r.px,
                    "size": r.sz,
                    "prints": r.prints,
                    "account": r.taker.to_hex(),
                    "tag": r.tag,
                    "intent": r.intent.map(|i| i.label()),
                    "confirmed": r.confirmed,
                    "position_before": r.before_szi,
                    "position_after": r.after_szi,
                    "source": r.source,
                })
            })
            .collect();
        let status = self.xray.xray.status(now);
        Ok(json!({
            "coin": coin,
            "mid": (mid > 0.0).then_some(mid),
            "enabled": self.xray.xray.enabled(),
            "large_orders": rows,
            "accounts": self.xray.xray.whales(&coin, 20),
            "liquidation_zones": self.xray.xray.magnets(&coin, mid, now),
            "scanner": status,
            "note": "only the accounts X-Ray read, not the whole market; an intent without confirmed=true is estimated from the account's last read",
        }))
    }

    pub(super) fn mcp_risk(&mut self) -> Result<Value, String> {
        let now = now_ms();
        let positions: Vec<Value> = self
            .positions_view()
            .into_iter()
            .filter(|p| p.szi.parse::<f64>().is_ok_and(|s| s != 0.0))
            .map(|p| {
                let size = p.szi.parse::<f64>().unwrap_or(0.0);
                let mark = p.mark_px;
                let distance_pct = p
                    .liquidation_px
                    .zip(mark)
                    .filter(|(_, m)| *m > 0.0)
                    .map(|(liq, m)| ((liq - m) / m * 100.0).abs());
                let stop = self
                    .brackets
                    .values()
                    .find(|b| b.is_active() && !b.is_removed() && b.coin() == p.coin)
                    .map(|b| b.snapshot());
                json!({
                    "coin": p.coin,
                    "side": if size > 0.0 { "long" } else { "short" },
                    "size": size,
                    "notional_usd": p.notional.map(round2),
                    "entry_px": p.entry_px,
                    "mark_px": mark,
                    "unrealized_pnl": p.upnl.map(round2),
                    "margin_used": p.margin_used.map(round2),
                    "leverage": p.leverage,
                    "cross": p.cross,
                    "liquidation_px": p.liquidation_px,
                    "liquidation_distance_pct": distance_pct.map(|d| (d * 100.0).round() / 100.0),
                    "exchange_stop": stop,
                    "adl_rank": p.adl_rank,
                })
            })
            .collect();
        let stress = match self.on_api(ApiRequest::Stress { shocks_pct: None }) {
            Ok(stress) => stress,
            Err(why) => json!({ "note": why }),
        };
        let engines = self.active_engine_count();
        Ok(json!({
            "network": self.network,
            "mode": self.exec_mode,
            "account": self.user.map(|u| u.to_hex()),
            "account_value": self.account_value,
            "positions": positions,
            "engines_working": engines,
            "open_orders": self.orders_view().len(),
            "dead_mans_switch": { "enabled": self.dms.enabled, "armed_until_ms": self.dms.armed_until },
            "rules": { "count": self.rule_book.book.rules().len(), "paused": self.rule_book.book.is_paused() },
            "stress": stress,
            "as_of_ms": now,
            "note": if self.exec_mode == ExecMode::Paper {
                "paper mode: simulated positions on live market data; no liquidation prices"
            } else {
                "live account as the exchange reports it"
            },
        }))
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_market_asked_about_is_followed_for_a_while() {
        let (mut core, _rx, _ui) = offline_core(6);
        let coins: Vec<String> = core
            .universe
            .markets
            .iter()
            .map(|m| m.coin.clone())
            .collect();
        let answer = core.mcp_market(&coins[2], 5).unwrap();
        assert_eq!(answer["coin"], json!(coins[2]));
        assert!(answer["following_until_ms"].as_u64().is_some());
        assert!(core.mcp_follow_coins().contains(&coins[2]));
        // its book arrives: the next answer has levels with running totals
        core.on_ws(WsEvent::Book(synthetic_book(&coins[2], 50.0, 8)));
        let answer = core.mcp_market(&coins[2], 3).unwrap();
        let bids = answer["book"]["bids"].as_array().unwrap();
        assert_eq!(bids.len(), 3);
        assert!(bids[2]["cum_usd"].as_f64().unwrap() > bids[0]["cum_usd"].as_f64().unwrap());
        assert!(answer["spread_bps"].as_f64().is_some());
        // at most four at once: the one asked about longest ago goes
        for c in &coins[1..6] {
            core.mcp_market(c, 1).unwrap();
        }
        assert_eq!(core.mcp_follow_coins().len(), MCP_FOLLOW_MAX);
        // and they all go once their time ran out
        core.mcp_follow_expire(now_ms() + MCP_FOLLOW_MS + 1);
        assert!(core.mcp_follow_coins().is_empty());
        assert!(core
            .mcp_market("NOPE", 3)
            .unwrap_err()
            .contains("no market"));
    }

    #[test]
    fn risk_and_whales_answer_on_an_empty_desk() {
        let (mut core, _rx, _ui) = offline_core(3);
        let risk = core.mcp_risk().unwrap();
        assert_eq!(risk["positions"], json!([]));
        assert_eq!(risk["engines_working"], 0);
        assert!(risk["stress"].is_object());
        let whales = core.mcp_whales(None, 10, 0.0).unwrap();
        assert_eq!(whales["large_orders"], json!([]));
        assert!(core.mcp_whales(Some("NOPE".into()), 5, 0.0).is_err());
    }
}
