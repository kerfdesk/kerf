// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a resting Smart Maker order does with the pressure it can read (v1.3).
//!
//! Each rule here is one switch, off unless it is asked for, so that each can be tried on a
//! recorded tape by itself (`kerf replay --edge '{"lean_against":0.6}'`) and only the ones that
//! pay are turned on in the desk:
//!
//! * **lean** - the fair price is not the middle of the spread while the book leans: an order
//!   steps a tick back from the best price while the top of the book leans against it;
//! * **lead** - a venue that moves first (Binance, when the reference feeds are on) moved
//!   against the order: the order steps back by that move before the market here follows;
//! * **hold** - a new order at a new price starts at the end of that price's queue: an order
//!   whose chance of a fill within 30 s is still good keeps its place when the best price
//!   steps ahead of it;
//! * **thin** - a best price with next to nothing resting at it is the first to be run over,
//!   and an order that joins it is the touch itself: the order joins the first price behind it
//!   that holds enough (one that already rests at the best price stays there);
//! * **settle** - a best price that has just appeared ahead of the order may be gone in a
//!   moment: the order follows it only once the market has stayed ahead of it for a while;
//! * **burst** - a burst of trades against the order's side (several times the usual flow of the
//!   last minute within a second): the order steps back until it has passed.
//!
//! All of them move the order away from the market or leave it where it is; none of them takes,
//! and none of them crosses the spread.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EdgeConfig {
    /// Lean: a tick back while the top of the book leans at least this far against the order,
    /// from 0 to 1: `(against - with) / (against + with)` over the best `lean_levels` levels,
    /// the order's own size left out. Back at the best price once it leans less than half that.
    pub lean_against: Option<f64>,
    /// 1: the best level of each side (the microprice); 3: the best three.
    pub lean_levels: u8,
    /// Lead: steps back when the leading venue's mid moved at least this many bps against the
    /// order within `lead_window_ms` (the host reads the move: `ref_move`); by the move itself,
    /// in ticks, and a tick more.
    pub lead_shift_bps: Option<f64>,
    /// Lead, in the market's own measure: the limit is this many times what the market's mid
    /// usually moves within `lead_window_ms` (its volatility over the last minute, as the
    /// order's flow meter reads it), and never less than one tick of the market. A limit in
    /// fixed bps suits one regime of a market and not the next; this one follows it. While the
    /// volatility is not known yet (the first seconds of a tape), `lead_shift_bps` stands in
    /// when it is set.
    pub lead_shift_vol: Option<f64>,
    pub lead_window_ms: u64,
    /// How long the order stays back after the last such move.
    pub lead_hold_ms: u64,
    /// Hold: the order keeps its place though the best price is ahead of it, while its chance
    /// of a fill within 30 s is at least this.
    pub hold_above: Option<f64>,
    /// Thin: the order does not join a best price that holds less than this many times what
    /// the order has left; it joins the first price behind it that does.
    pub thin_touch: Option<f64>,
    /// Settle: the order follows a best price that stepped ahead of it only after the market
    /// has stayed ahead of it for this long, ms.
    pub follow_after_ms: Option<u64>,
    /// Burst: a tick back when the size traded against the order's side within the last second
    /// is at least this many times a usual second of the last minute.
    pub burst_ratio: Option<f64>,
    /// How long the order stays back after the last such second.
    pub burst_hold_ms: u64,
}

impl Default for EdgeConfig {
    fn default() -> Self {
        EdgeConfig {
            lean_against: None,
            lean_levels: 1,
            lead_shift_bps: None,
            lead_shift_vol: None,
            lead_window_ms: 500,
            lead_hold_ms: 1_500,
            hold_above: None,
            thin_touch: None,
            follow_after_ms: None,
            burst_ratio: None,
            burst_hold_ms: 2_000,
        }
    }
}

impl EdgeConfig {
    /// The settings as given, or what is wrong with them.
    pub fn checked(self) -> Result<EdgeConfig, String> {
        let share = |name: &str, value: Option<f64>| match value {
            Some(v) if !(v.is_finite() && v > 0.0 && v <= 1.0) => {
                Err(format!("{name} is a share above 0, up to 1"))
            }
            _ => Ok(()),
        };
        share("lean_against", self.lean_against)?;
        share("hold_above", self.hold_above)?;
        if self.lean_levels != 1 && self.lean_levels != 3 {
            return Err("lean_levels is 1 or 3".into());
        }
        if self
            .lead_shift_bps
            .is_some_and(|v| !(v.is_finite() && v > 0.0))
        {
            return Err("lead_shift_bps is above 0".into());
        }
        if self
            .lead_shift_vol
            .is_some_and(|v| !(v.is_finite() && v > 0.0 && v <= 100.0))
        {
            return Err("lead_shift_vol is above 0, up to 100".into());
        }
        if self
            .burst_ratio
            .is_some_and(|v| !(v.is_finite() && v > 1.0))
        {
            return Err("burst_ratio is above 1".into());
        }
        if !(50..=10_000).contains(&self.lead_window_ms) {
            return Err("lead_window_ms is 50 to 10000".into());
        }
        if self
            .follow_after_ms
            .is_some_and(|ms| !(50..=60_000).contains(&ms))
        {
            return Err("follow_after_ms is 50 to 60000".into());
        }
        if self
            .thin_touch
            .is_some_and(|v| !(v.is_finite() && v > 0.0 && v <= 1_000.0))
        {
            return Err("thin_touch is above 0, up to 1000".into());
        }
        if self.lead_hold_ms > 60_000 || self.burst_hold_ms > 60_000 {
            return Err("a hold is at most 60000 ms".into());
        }
        Ok(self)
    }

    /// The lead rule is on: by a limit in bps, or by one in the market's own volatility.
    pub fn lead_on(&self) -> bool {
        self.lead_shift_bps.is_some() || self.lead_shift_vol.is_some()
    }

    /// The move of the leading venue the order steps back from, in bps: `lead_shift_vol` times
    /// the market's usual move within the window (`vol_bps`: how much its mid moves in a second),
    /// at least `tick_bps`; or `lead_shift_bps` where there is no volatility to go by.
    pub fn lead_limit_bps(&self, vol_bps: Option<f64>, tick_bps: Option<f64>) -> Option<f64> {
        let by_vol = self
            .lead_shift_vol
            .zip(vol_bps.filter(|v| v.is_finite() && *v > 0.0))
            .map(|(times, vol)| {
                let usual = vol * (self.lead_window_ms as f64 / 1_000.0).sqrt();
                (times * usual).max(
                    tick_bps
                        .filter(|t| t.is_finite() && *t > 0.0)
                        .unwrap_or(0.0),
                )
            });
        by_vol.or(self.lead_shift_bps)
    }

    pub fn any(&self) -> bool {
        self.lean_against.is_some()
            || self.lead_on()
            || self.hold_above.is_some()
            || self.follow_after_ms.is_some()
            || self.thin_touch.is_some()
            || self.burst_ratio.is_some()
    }
}

/// How often each rule acted on one order.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeStats {
    pub leans: u32,
    pub leads: u32,
    pub holds: u32,
    /// times the order waited before it followed the best price
    pub settles: u32,
    /// times the order joined a price behind a thin best price
    pub thins: u32,
    pub bursts: u32,
}

impl EdgeStats {
    pub fn add(&mut self, other: EdgeStats) {
        self.leans += other.leans;
        self.leads += other.leads;
        self.holds += other.holds;
        self.settles += other.settles;
        self.thins += other.thins;
        self.bursts += other.bursts;
    }
}

/// The furthest a move of the leading venue sends an order back, in ticks.
pub const MAX_LEAD_TICKS: i32 = 40;

/// What the rules remember of one order.
#[derive(Debug, Clone, Default)]
pub struct EdgeState {
    pub leaning: bool,
    /// stepped back until then, by this many ticks
    pub back_until: u64,
    pub back_ticks: i32,
    /// the order is being held at its price (counted once per stretch)
    pub holding: bool,
    /// since when the best price has been ahead of the order
    pub ahead_since: Option<u64>,
    /// the order is behind a thin best price (counted once per stretch)
    pub thin: bool,
    pub stats: EdgeStats,
}

impl EdgeState {
    /// The lean of the book against an order that sees `with` on its side and `against` on the
    /// other: updates whether the order is leaning back; true when it has just started to.
    pub fn on_depths(&mut self, cfg: &EdgeConfig, with: f64, against: f64) -> bool {
        let Some(limit) = cfg.lean_against else {
            self.leaning = false;
            return false;
        };
        let total = with + against;
        if !(total > 0.0) || !total.is_finite() {
            return false;
        }
        let lean = (against - with) / total;
        if !self.leaning && lean >= limit {
            self.leaning = true;
            self.stats.leans += 1;
            return true;
        }
        if self.leaning && lean < limit / 2.0 {
            self.leaning = false;
        }
        false
    }

    /// Steps the order back by `ticks` until `until_ms`; true when it was not stepped back.
    pub fn step_back(&mut self, ticks: i32, until_ms: u64, now_ms: u64) -> bool {
        let fresh = now_ms >= self.back_until;
        self.back_ticks = if fresh {
            ticks
        } else {
            self.back_ticks.max(ticks)
        };
        self.back_until = self.back_until.max(until_ms);
        fresh
    }

    /// Ticks behind the best price the rules ask for now.
    pub fn offset(&mut self, now_ms: u64) -> i32 {
        let back = if now_ms < self.back_until {
            self.back_ticks.max(0)
        } else {
            self.back_ticks = 0;
            0
        };
        back.max(i32::from(self.leaning))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The lead rule's limit follows the market: so many times its usual move within the window,
    /// never under a tick; the limit in bps stands in only while the volatility is unknown.
    #[test]
    fn the_lead_limit_is_measured_in_the_markets_own_volatility() {
        let by_vol = EdgeConfig {
            lead_shift_vol: Some(3.0),
            lead_window_ms: 500,
            ..EdgeConfig::default()
        };
        assert!(by_vol.lead_on() && by_vol.any());
        // a market that moves 0.7 bps a second moves 0.495 bps in half a second: three of those
        let calm = by_vol.lead_limit_bps(Some(0.7), Some(0.1)).unwrap();
        assert!((calm - 3.0 * 0.7 * 0.5f64.sqrt()).abs() < 1e-12, "{calm}");
        // four times the volatility, four times the limit: nothing to retune when the regime changes
        let wild = by_vol.lead_limit_bps(Some(2.8), Some(0.1)).unwrap();
        assert!((wild / calm - 4.0).abs() < 1e-9);
        // a still market: no limit under a tick of it
        assert_eq!(by_vol.lead_limit_bps(Some(0.01), Some(0.7)), Some(0.7));
        // no volatility yet and no limit in bps: the rule waits
        assert_eq!(by_vol.lead_limit_bps(None, Some(0.1)), None);
        assert_eq!(by_vol.lead_limit_bps(Some(f64::NAN), None), None);
        // the rule by bps alone, as before
        let fixed = EdgeConfig {
            lead_shift_bps: Some(1.5),
            ..EdgeConfig::default()
        };
        assert_eq!(fixed.lead_limit_bps(Some(5.0), Some(0.1)), Some(1.5));
    }

    #[test]
    fn the_defaults_switch_every_rule_off_and_pass_the_check() {
        let cfg = EdgeConfig::default();
        assert!(!cfg.any());
        assert_eq!(cfg.checked(), Ok(cfg));
        let parsed: EdgeConfig = serde_json::from_str(r#"{"lean_against":0.6}"#).unwrap();
        assert!(parsed.any());
        assert_eq!(parsed.lean_levels, 1);
        assert!(serde_json::from_str::<EdgeConfig>(r#"{"lean":0.6}"#).is_err());
        for bad in [
            r#"{"lean_against":0}"#,
            r#"{"lean_against":1.2}"#,
            r#"{"hold_above":-0.1}"#,
            r#"{"lean_levels":2}"#,
            r#"{"lead_shift_bps":0}"#,
            r#"{"lead_shift_vol":0}"#,
            r#"{"lead_shift_vol":500}"#,
            r#"{"burst_ratio":1}"#,
            r#"{"follow_after_ms":10}"#,
            r#"{"thin_touch":0}"#,
            r#"{"lead_window_ms":10}"#,
            r#"{"burst_hold_ms":70000}"#,
        ] {
            let cfg: EdgeConfig = serde_json::from_str(bad).unwrap();
            assert!(cfg.checked().is_err(), "{bad}");
        }
    }

    #[test]
    fn an_order_leans_back_at_the_limit_and_returns_below_half_of_it() {
        let cfg = EdgeConfig {
            lean_against: Some(0.6),
            ..EdgeConfig::default()
        };
        let mut state = EdgeState::default();
        assert!(
            !state.on_depths(&cfg, 10.0, 30.0),
            "0.5 is short of the limit"
        );
        assert_eq!(state.offset(0), 0);
        assert!(state.on_depths(&cfg, 10.0, 40.0), "0.6");
        assert_eq!(state.offset(0), 1);
        assert!(
            !state.on_depths(&cfg, 10.0, 60.0),
            "still leaning: counted once"
        );
        assert!(
            !state.on_depths(&cfg, 10.0, 20.0),
            "0.33 is above half the limit"
        );
        assert_eq!(state.offset(0), 1);
        assert!(!state.on_depths(&cfg, 10.0, 15.0), "0.2: back");
        assert_eq!(state.offset(0), 0);
        assert_eq!(state.stats.leans, 1);
        // an empty book says nothing; the rule switched off forgets the lean
        state.on_depths(&cfg, 1.0, 9.0);
        assert!(!state.on_depths(&cfg, 0.0, 0.0));
        assert!(state.leaning);
        state.on_depths(&EdgeConfig::default(), 1.0, 9.0);
        assert!(!state.leaning);
    }

    #[test]
    fn a_step_back_lasts_until_its_time_and_a_second_one_only_extends_it() {
        let mut state = EdgeState::default();
        assert!(state.step_back(3, 1_500, 0));
        assert_eq!(state.offset(1_000), 3);
        assert!(!state.step_back(2, 2_500, 1_000), "already back");
        assert_eq!(state.offset(2_000), 3, "the deeper of the two");
        assert_eq!(state.offset(2_500), 0);
        assert!(state.step_back(1, 4_000, 3_000));
        state.leaning = true;
        assert_eq!(state.offset(3_500), 1);
        assert_eq!(
            state.offset(5_000),
            1,
            "the lean stays after the step back ends"
        );
    }
}
