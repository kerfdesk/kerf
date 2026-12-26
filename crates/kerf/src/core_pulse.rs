// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Aggregated Perp Pulse of the selected market (`hl_core::pulse`), when the desk was started
//! with `--allow-reference-feeds`: the same perp on Binance, Bybit and OKX beside Hyperliquid's
//! own, Coinbase's spot pair from the reference quotes, and what they add up to - the median
//! price, Hyperliquid's premium against it, the funding of the others weighted by their open
//! interest, the total open interest and Hyperliquid's share. Read-only; nothing trades on it.

use super::*;
use hl_core::pulse::{perp_symbols, PerpSymbol, PerpTick, PulseEvent, PulseFeed, Venue};
use hl_core::reference::FeedStatus;

const STALE_MS: u64 = 15_000;

#[derive(Default)]
pub(super) struct PulseDesk {
    coin: String,
    symbols: Vec<PerpSymbol>,
    feeds: Vec<PulseFeed>,
    ticks: HashMap<Venue, (PerpTick, u64)>,
    status: HashMap<Venue, FeedStatus>,
    error: Option<String>,
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.retain(|v| v.is_finite());
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let n = values.len();
    Some(if n % 2 == 1 {
        values[n / 2]
    } else {
        (values[n / 2 - 1] + values[n / 2]) / 2.0
    })
}

impl Core {
    /// Drops every Perp Pulse feed and what it brought (the feeds were switched off).
    pub(super) fn pulse_stop(&mut self) {
        let desk = &mut self.perp_pulse;
        desk.feeds.clear();
        desk.ticks.clear();
        desk.status.clear();
        desk.symbols.clear();
        desk.error = None;
        desk.coin.clear();
    }

    /// Follows the selected market on the venues (nothing while the feeds are off).
    pub(super) fn pulse_follow(&mut self) {
        if !hl_core::endpoints::reference_feeds_allowed() || self.offline {
            return;
        }
        if self.perp_pulse.coin == self.selected {
            return;
        }
        let desk = &mut self.perp_pulse;
        desk.feeds.clear();
        desk.ticks.clear();
        desk.status.clear();
        desk.error = None;
        desk.coin = self.selected.clone();
        desk.symbols = perp_symbols(&self.selected);
        for symbol in desk.symbols.clone() {
            let tx = self.tx.clone();
            match hl_core::pulse::spawn(symbol, move |event| {
                let _ = tx.send(CoreMsg::Pulse(event));
            }) {
                Ok(feed) => self.perp_pulse.feeds.push(feed),
                Err(error) => self.perp_pulse.error = Some(error.to_string()),
            }
        }
    }

    pub(super) fn on_pulse(&mut self, event: PulseEvent) {
        let (venue, symbol) = match &event {
            PulseEvent::Tick { venue, symbol, .. } | PulseEvent::Status { venue, symbol, .. } => {
                (*venue, symbol.clone())
            }
        };
        if !self
            .perp_pulse
            .symbols
            .iter()
            .any(|s| s.venue == venue && s.symbol == symbol)
        {
            return;
        }
        match event {
            PulseEvent::Tick { tick, .. } => {
                let now = now_ms();
                let entry = self
                    .perp_pulse
                    .ticks
                    .entry(venue)
                    .or_insert_with(|| (PerpTick::default(), now));
                entry.0.merge(&tick);
                entry.1 = now;
            }
            PulseEvent::Status { status, .. } => {
                self.perp_pulse.status.insert(venue, status);
            }
        }
    }

    /// `state.pulse`.
    pub(super) fn pulse_view(&self, now: u64) -> Value {
        if !hl_core::endpoints::reference_feeds_allowed() {
            return json!({ "allowed": false });
        }
        self.pulse_compute(now)
    }

    fn pulse_compute(&self, now: u64) -> Value {
        let desk = &self.perp_pulse;
        let coin = desk.coin.clone();
        let hl_mid = self.mid_of(&coin);
        let ctx = self
            .ctxs
            .get(&coin)
            .copied()
            .or_else(|| self.universe.get(&coin).and_then(|m| m.ctx));
        let basis = |mid: Option<f64>| {
            hl_mid
                .zip(mid)
                .filter(|(_, m)| *m > 0.0)
                .map(|(h, m)| (h / m - 1.0) * 10_000.0)
        };
        let hl_oi = ctx.map(|c| c.open_interest * c.mark_px);
        let hl_funding = ctx.map(|c| c.funding * 10_000.0);
        let mut venues = vec![json!({
            "venue": "Hyperliquid",
            "symbol": coin,
            "kind": "perp",
            "mid": hl_mid,
            "mark": ctx.map(|c| c.mark_px),
            "basis_bps": hl_mid.map(|_| 0.0),
            "funding_1h_bps": hl_funding,
            "funding_interval_h": 1,
            "next_funding_ms": Value::Null,
            "oi_usd": hl_oi,
            "volume_24h_usd": ctx.map(|c| c.day_ntl_vlm),
            "state": if hl_mid.is_some() { "live" } else { "connecting" },
            "reason": Value::Null,
            "host": "api.hyperliquid.xyz",
            "age_ms": Value::Null,
        })];
        let mut mids = Vec::new();
        let mut weighted = (0.0, 0.0);
        let mut plain_funding = Vec::new();
        let mut oi_total = hl_oi.unwrap_or(0.0);
        let mut live = usize::from(hl_mid.is_some());
        if let Some(m) = hl_mid {
            mids.push(m);
        }
        for symbol in &desk.symbols {
            let tick = desk.ticks.get(&symbol.venue);
            let age = tick.map(|(_, at)| now.saturating_sub(*at));
            let stale = age.is_none_or(|a| a > STALE_MS);
            let t = tick.map(|(t, _)| t);
            let scale = symbol.scale;
            let mid = t
                .and_then(|t| t.bid.zip(t.ask))
                .map(|(b, a)| (b + a) / 2.0 * scale)
                .or_else(|| t.and_then(|t| t.last).map(|l| l * scale));
            let interval = t.and_then(|t| t.funding_interval_h).unwrap_or(8.0);
            let funding_1h = t
                .and_then(|t| t.funding_rate)
                .map(|r| r / interval * 10_000.0);
            let oi_usd = t.and_then(|t| {
                t.oi_usd
                    .or_else(|| t.oi_base.zip(mid).map(|(oi, m)| oi * m / scale))
            });
            let (state, reason, host) = match (stale, desk.status.get(&symbol.venue)) {
                (false, _) => ("live", None, None),
                (true, Some(FeedStatus::Connected { host, .. })) if tick.is_some() => {
                    ("stale", None, Some(host.clone()))
                }
                (true, Some(FeedStatus::Connected { host, .. })) => {
                    ("connecting", None, Some(host.clone()))
                }
                (true, Some(FeedStatus::Absent { reason })) => {
                    ("absent", Some(reason.clone()), None)
                }
                (true, Some(FeedStatus::Blocked { reason, .. })) => {
                    ("blocked", Some(reason.clone()), None)
                }
                (true, Some(FeedStatus::Down { reason, .. })) => {
                    ("down", Some(reason.clone()), None)
                }
                (true, None) => ("connecting", None, None),
            };
            if !stale {
                live += 1;
                if let Some(m) = mid {
                    mids.push(m);
                }
                if let Some(f) = funding_1h {
                    match oi_usd {
                        Some(oi) if oi > 0.0 => {
                            weighted.0 += f * oi;
                            weighted.1 += oi;
                        }
                        _ => plain_funding.push(f),
                    }
                }
                oi_total += oi_usd.unwrap_or(0.0);
            }
            venues.push(json!({
                "venue": symbol.venue.name(),
                "symbol": symbol.symbol,
                "kind": "perp",
                "mid": mid,
                "mark": t.and_then(|t| t.mark).map(|m| m * scale),
                "basis_bps": basis(mid),
                "funding_1h_bps": funding_1h,
                "funding_interval_h": t.and_then(|t| t.funding_interval_h).or(t.and_then(|t| t.funding_rate).map(|_| 8.0)),
                "next_funding_ms": t.and_then(|t| t.next_funding_ms),
                "oi_usd": oi_usd,
                "volume_24h_usd": t.and_then(|t| t.volume_24h_usd),
                "state": state,
                "reason": reason,
                "host": host,
                "age_ms": age,
            }));
        }
        // Coinbase's spot pair, from the reference quotes
        let reference = self.reference_view(now);
        if let Some(quote) = reference["quotes"]
            .as_array()
            .and_then(|q| q.iter().find(|q| q["source"] == "coinbase"))
        {
            let mid = quote["mid"].as_f64();
            let state = quote["state"].as_str().unwrap_or("connecting").to_string();
            if state == "live" {
                live += 1;
                if let Some(m) = mid {
                    mids.push(m);
                }
            }
            venues.push(json!({
                "venue": "Coinbase",
                "symbol": quote["symbol"],
                "kind": "spot",
                "mid": mid,
                "mark": Value::Null,
                "basis_bps": basis(mid),
                "funding_1h_bps": Value::Null,
                "funding_interval_h": Value::Null,
                "next_funding_ms": Value::Null,
                "oi_usd": Value::Null,
                "volume_24h_usd": Value::Null,
                "state": state,
                "reason": quote["reason"],
                "host": quote["host"],
                "age_ms": quote["age_ms"],
            }));
        }
        let others_funding = if weighted.1 > 0.0 {
            let mut f = weighted.0 / weighted.1;
            if !plain_funding.is_empty() {
                f = (f + plain_funding.iter().sum::<f64>() / plain_funding.len() as f64) / 2.0;
            }
            Some(f)
        } else if !plain_funding.is_empty() {
            Some(plain_funding.iter().sum::<f64>() / plain_funding.len() as f64)
        } else {
            None
        };
        let mid_median = median(mids);
        json!({
            "allowed": true,
            "coin": coin,
            "venues": venues,
            "aggregate": {
                "mid_median": mid_median,
                "hl_premium_bps": basis(mid_median),
                "funding_1h_bps_weighted": others_funding,
                "hl_funding_minus_others_bps": hl_funding.zip(others_funding).map(|(h, o)| h - o),
                "oi_total_usd": (oi_total > 0.0).then_some(oi_total),
                "hl_oi_share": hl_oi.filter(|_| oi_total > 0.0).map(|h| h / oi_total),
                "venues_live": live,
            },
            "none_reason": (!coin.is_empty() && desk.symbols.is_empty())
                .then(|| hl_core::reference::no_reference_reason(&coin))
                .flatten(),
            "error": desk.error,
            "note": "read-only public market data: no key, no order; Binance streams no open interest",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_median_of_live_prices() {
        assert_eq!(median(vec![3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(vec![4.0, 1.0, 2.0, 3.0]), Some(2.5));
        assert_eq!(median(vec![f64::NAN]), None);
        assert_eq!(median(vec![]), None);
    }

    #[test]
    fn without_the_flag_the_pulse_says_so() {
        let (core, _rx, _ui) = offline_core(3);
        if !hl_core::endpoints::reference_feeds_allowed() {
            assert_eq!(core.pulse_view(now_ms()), json!({ "allowed": false }));
        }
    }

    #[test]
    fn ticks_merge_and_add_up() {
        let (mut core, _rx, _ui) = offline_core(3);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 5)));
        core.perp_pulse.coin = coin.clone();
        core.perp_pulse.symbols = vec![
            PerpSymbol {
                venue: Venue::Bybit,
                symbol: "XUSDT".into(),
                scale: 1.0,
            },
            PerpSymbol {
                venue: Venue::Okx,
                symbol: "X-USDT-SWAP".into(),
                scale: 1.0,
            },
        ];
        let tick = |venue: Venue, symbol: &str, t: PerpTick| PulseEvent::Tick {
            venue,
            symbol: symbol.into(),
            tick: t,
        };
        core.on_pulse(tick(
            Venue::Bybit,
            "XUSDT",
            PerpTick {
                bid: Some(99.9),
                ask: Some(100.1),
                funding_rate: Some(0.0008),
                funding_interval_h: Some(8.0),
                oi_usd: Some(3_000_000.0),
                ..Default::default()
            },
        ));
        core.on_pulse(tick(
            Venue::Okx,
            "X-USDT-SWAP",
            PerpTick {
                bid: Some(99.7),
                ask: Some(99.9),
                ..Default::default()
            },
        ));
        core.on_pulse(tick(
            Venue::Okx,
            "X-USDT-SWAP",
            PerpTick {
                funding_rate: Some(0.0016),
                oi_usd: Some(1_000_000.0),
                ..Default::default()
            },
        ));
        // a tick of a symbol not followed any more is dropped
        core.on_pulse(tick(
            Venue::Okx,
            "OTHER",
            PerpTick {
                bid: Some(1.0),
                ask: Some(2.0),
                ..Default::default()
            },
        ));
        let pulse = core.pulse_compute(now_ms());
        let okx = &pulse["venues"][2];
        assert!((okx["mid"].as_f64().unwrap() - 99.8).abs() < 1e-9);
        // 0.16 % per 8 h is 2 bps an hour
        assert!((okx["funding_1h_bps"].as_f64().unwrap() - 2.0).abs() < 1e-9);
        let agg = &pulse["aggregate"];
        // weighted by open interest: (1 bps x $3M + 2 bps x $1M) / $4M
        assert!(
            (agg["funding_1h_bps_weighted"].as_f64().unwrap() - 1.25).abs() < 1e-9,
            "{agg}"
        );
        assert!(agg["oi_total_usd"].as_f64().unwrap() >= 4_000_000.0);
    }
}
