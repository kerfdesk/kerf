// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What happened between each bot and the exchange, as it happened: the pulses of the BOTS screen's flow (an order, a
//! fill, a cancel, a refusal with its rule) and the bot's PnL of the day minute by minute, for its sparkline. Only what
//! happened is kept: no event, no pulse.

use serde::Serialize;
use std::collections::{HashMap, VecDeque};

/// The newest pulses kept of each bot.
pub const PULSES_KEPT: usize = 64;
const MINUTE_MS: u64 = 60_000;
const DAY_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Pulse {
    /// grows by one across all bots: the page tells a new pulse from one it has drawn
    pub seq: u64,
    pub at_ms: u64,
    /// `order`, `fill`, `cancel` or `refusal`
    pub kind: &'static str,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub coin: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buy: Option<bool>,
    /// the rule that held a refused order back
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<&'static str>,
    /// the price and size of an order or a fill, as the exchange writes them
    #[serde(skip_serializing_if = "Option::is_none")]
    pub px: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sz: Option<String>,
    /// a fill: whether it made liquidity (true) or took it
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maker: Option<bool>,
    /// a fill that closed something of the bot's own position: what that made against the bot's entry price, less the
    /// fill's whole fee, in USD. Absent on a fill that only opened, and where the entry of what was closed is not known
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pnl: Option<f64>,
}

/// The price and size of a pulse, and for a fill whether it was a maker's and what it made.
#[derive(Debug, Clone, Default)]
pub struct Detail {
    pub px: Option<String>,
    pub sz: Option<String>,
    pub maker: Option<bool>,
    pub pnl: Option<f64>,
}

#[derive(Debug, Default)]
pub struct Flow {
    seq: u64,
    pulses: HashMap<u32, VecDeque<Pulse>>,
    /// the UTC day, and its minutes with the PnL of the day at their last look
    spark: HashMap<u32, (u64, Vec<(u64, f64)>)>,
}

impl Flow {
    pub fn pulse(
        &mut self,
        bot: u32,
        kind: &'static str,
        coin: &str,
        buy: Option<bool>,
        rule: Option<&'static str>,
        at_ms: u64,
    ) {
        self.pulse_with(bot, kind, coin, buy, rule, Detail::default(), at_ms);
    }

    /// A pulse with its price and size.
    #[allow(clippy::too_many_arguments)]
    pub fn pulse_with(
        &mut self,
        bot: u32,
        kind: &'static str,
        coin: &str,
        buy: Option<bool>,
        rule: Option<&'static str>,
        detail: Detail,
        at_ms: u64,
    ) {
        self.seq += 1;
        let kept = self.pulses.entry(bot).or_default();
        kept.push_back(Pulse {
            seq: self.seq,
            at_ms,
            kind,
            coin: coin.to_string(),
            buy,
            rule,
            px: detail.px,
            sz: detail.sz,
            maker: detail.maker,
            pnl: detail.pnl.filter(|pnl| pnl.is_finite()),
        });
        while kept.len() > PULSES_KEPT {
            kept.pop_front();
        }
    }

    /// The bot's pulses, oldest first.
    pub fn pulses(&self, bot: u32) -> Vec<&Pulse> {
        self.pulses
            .get(&bot)
            .map(|p| p.iter().collect())
            .unwrap_or_default()
    }

    /// The PnL of the day as the desk sees it now; a new UTC day starts the line again.
    pub fn sample(&mut self, bot: u32, pnl: f64, now: u64) {
        if !pnl.is_finite() {
            return;
        }
        let (day, minute) = (now / DAY_MS, now / MINUTE_MS);
        let line = self.spark.entry(bot).or_insert((day, Vec::new()));
        if line.0 != day {
            *line = (day, Vec::new());
        }
        match line.1.last_mut() {
            Some((m, v)) if *m == minute => *v = pnl,
            _ => line.1.push((minute, pnl)),
        }
    }

    /// The day's line: `[minute start ms, PnL]`, oldest first; empty on another day.
    pub fn spark(&self, bot: u32, now: u64) -> Vec<[f64; 2]> {
        match self.spark.get(&bot) {
            Some((day, line)) if *day == now / DAY_MS => line
                .iter()
                .map(|(m, v)| [(*m * MINUTE_MS) as f64, (*v * 100.0).round() / 100.0])
                .collect(),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pulses_are_what_happened_newest_kept_and_numbered_across_bots() {
        let mut flow = Flow::default();
        flow.pulse(1, "order", "ETH", Some(true), None, 10);
        flow.pulse(2, "refusal", "", None, Some("max_order"), 11);
        for t in 0..PULSES_KEPT as u64 {
            flow.pulse(1, "fill", "ETH", Some(false), None, 100 + t);
        }
        let mine = flow.pulses(1);
        assert_eq!(mine.len(), PULSES_KEPT);
        assert!(
            mine.iter().all(|p| p.kind == "fill"),
            "the oldest went first"
        );
        assert_eq!(mine.last().unwrap().seq, PULSES_KEPT as u64 + 2);
        assert_eq!(flow.pulses(2)[0].rule, Some("max_order"));
        assert!(flow.pulses(3).is_empty(), "no event, no pulse");
    }

    #[test]
    fn the_sparkline_is_the_day_minute_by_minute_and_starts_again_at_midnight() {
        let mut flow = Flow::default();
        let day = 20_000 * DAY_MS;
        flow.sample(1, 1.0, day + 5_000);
        flow.sample(1, 1.5, day + 50_000);
        flow.sample(1, -0.25, day + 61_000);
        flow.sample(1, f64::NAN, day + 62_000);
        assert_eq!(
            flow.spark(1, day + 70_000),
            vec![[day as f64, 1.5], [(day + MINUTE_MS) as f64, -0.25]]
        );
        assert!(flow.spark(1, day + DAY_MS).is_empty(), "a new day");
        flow.sample(1, 0.5, day + DAY_MS + 1);
        assert_eq!(flow.spark(1, day + DAY_MS + 2).len(), 1);
    }
}
