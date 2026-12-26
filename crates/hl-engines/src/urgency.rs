// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! How hard a Smart Maker order pushes for its fill: the four settings a trader picks from, and
//! what each of them means in numbers.
//!
//! * `Passive` rests until it is filled or canceled. It follows the best price when that leaves,
//!   and never takes liquidity. This is the Smart Maker of 1.2.
//! * `Normal` works for up to a minute at the price the exchange's own Chase order keeps: one tick
//!   inside the best price while the spread has room for it, at the best price otherwise, moved as
//!   that price moves. It takes what is left when the minute is over. [`UrgencyPlan::joining`] is
//!   the option that waits at the best price instead and steps in front only while its chance of a
//!   fill within 30 s is low.
//! * `Urgent` works for 15 s, always one tick in front where the spread has room (re-stepped at
//!   most every 2.5 s), and takes what is left after the 15 s or once the price has moved 2 bps
//!   away.
//! * `Now` takes at once: an IOC through the spread, no post-only order at all.
//!
//! The order that takes is the same task's: its exchange stop and take-profit go on, and its
//! fills are the task's fills. The Anti-Snipe Shield guards the resting order in every setting
//! that has one (all but `Now`).
//!
//! The numbers are the result of the L2 Replay Lab runs on recorded tapes (docs/features.md,
//! "Urgency"). One rule of the first draft did not survive them: taking early once the drift of
//! the mid made waiting look dearer than the taker fee (`drift_weight`). On the tapes it took
//! a quarter of the orders and made them 0.46 bps dearer after the 30 s markout than leaving them
//! to rest, so no setting uses it; the Lab can still switch it on.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Urgency {
    #[default]
    Passive,
    Normal,
    Urgent,
    Now,
}

impl Urgency {
    pub const ALL: [Urgency; 4] = [
        Urgency::Passive,
        Urgency::Normal,
        Urgency::Urgent,
        Urgency::Now,
    ];

    pub fn parse(text: &str) -> Option<Urgency> {
        match text {
            "passive" => Some(Urgency::Passive),
            "normal" => Some(Urgency::Normal),
            "urgent" => Some(Urgency::Urgent),
            "now" => Some(Urgency::Now),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Urgency::Passive => "passive",
            Urgency::Normal => "normal",
            Urgency::Urgent => "urgent",
            Urgency::Now => "now",
        }
    }

    /// The numbers of the setting.
    pub fn plan(self) -> UrgencyPlan {
        let passive = UrgencyPlan {
            urgency: Urgency::Passive,
            take_after_ms: None,
            take_adverse_bps: None,
            drift_weight: None,
            inside: false,
            step_in_below: None,
            step_in_every_ms: 2_500,
            take_slip_bps: 5.0,
        };
        match self {
            Urgency::Passive => passive,
            Urgency::Normal => UrgencyPlan {
                urgency: self,
                take_after_ms: Some(60_000),
                inside: true,
                ..passive
            },
            Urgency::Urgent => UrgencyPlan {
                urgency: self,
                take_after_ms: Some(15_000),
                take_adverse_bps: Some(2.0),
                step_in_below: Some(1.0),
                ..passive
            },
            Urgency::Now => UrgencyPlan {
                urgency: self,
                take_after_ms: Some(0),
                ..passive
            },
        }
    }
}

/// What an urgency means in numbers. A plan other than [`Urgency::plan`] is the Replay Lab's way
/// to try other numbers; the desk always uses the setting's own.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UrgencyPlan {
    pub urgency: Urgency,
    /// What is left is taken (an IOC through the spread) once the order has worked this long.
    /// `None`: never.
    pub take_after_ms: Option<u64>,
    /// ...or once the mid has moved this far away from the order since it started, in bps.
    pub take_adverse_bps: Option<f64>,
    /// ...or once waiting is expected to cost more than taking: the drift of the mid away from
    /// the order, times the expected wait, times this weight, against the fees and the spread a
    /// taker pays over a maker. `None`: not weighed.
    pub drift_weight: Option<f64>,
    /// The order rests one tick inside the best price whenever the spread has room for it, and at
    /// the best price otherwise: the price of the exchange's Chase order. An offset the order was
    /// given (`ChaseConfig::offset_ticks`) goes first, and so does a guard that holds it back.
    pub inside: bool,
    /// The order steps one tick in front of the queue (never across the spread) once its chance
    /// of a fill within 30 s is under this; 1.0 or more: in front from the start. `None`: it
    /// joins the best price.
    pub step_in_below: Option<f64>,
    /// At most one step in front per this long.
    pub step_in_every_ms: u64,
    /// How far past the best opposite price the taking order may reach, in bps.
    pub take_slip_bps: f64,
}

impl Default for UrgencyPlan {
    fn default() -> Self {
        Urgency::Passive.plan()
    }
}

impl UrgencyPlan {
    /// The same setting waiting at the best price instead of inside it, with a step in front only
    /// while the chance of a fill is low. Only `Normal` works inside; the others are unchanged.
    pub fn joining(self) -> UrgencyPlan {
        if !self.inside {
            return self;
        }
        UrgencyPlan {
            inside: false,
            step_in_below: Some(0.40),
            step_in_every_ms: 5_000,
            ..self
        }
    }

    /// The plan as given, or why it cannot be used.
    pub fn checked(self) -> Result<UrgencyPlan, String> {
        let share = |p: f64| p.is_finite() && (0.0..=1.0).contains(&p);
        if self.take_after_ms.is_some_and(|ms| ms > 3_600_000) {
            return Err("urgency: the wait before taking is at most an hour".into());
        }
        if self
            .take_adverse_bps
            .is_some_and(|bps| !(bps.is_finite() && bps > 0.0 && bps <= 1_000.0))
        {
            return Err("urgency: the move away is above 0 and at most 1000 bps".into());
        }
        if self
            .drift_weight
            .is_some_and(|w| !(w.is_finite() && w > 0.0 && w <= 100.0))
        {
            return Err("urgency: the weight of the drift is above 0 and at most 100".into());
        }
        if self.step_in_below.is_some_and(|p| !share(p)) {
            return Err(
                "urgency: the chance below which the order steps in front is 0 to 1".into(),
            );
        }
        if !(250..=600_000).contains(&self.step_in_every_ms) {
            return Err("urgency: a step in front at most every 0.25 s to 10 min".into());
        }
        if !(self.take_slip_bps.is_finite() && (0.0..=500.0).contains(&self.take_slip_bps)) {
            return Err(
                "urgency: the taking order reaches 0 to 500 bps past the best price".into(),
            );
        }
        Ok(self)
    }

    /// Whether the setting ever takes liquidity by itself.
    pub fn takes(&self) -> bool {
        self.take_after_ms.is_some()
            || self.take_adverse_bps.is_some()
            || self.drift_weight.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_four_settings_and_their_numbers() {
        for urgency in Urgency::ALL {
            assert_eq!(Urgency::parse(urgency.name()), Some(urgency));
            assert_eq!(urgency.plan().urgency, urgency);
            assert!(urgency.plan().checked().is_ok(), "{urgency:?}");
        }
        assert_eq!(Urgency::parse("panic"), None);
        assert_eq!(UrgencyPlan::default(), Urgency::Passive.plan());
        // Passive never takes and never steps in front: the Smart Maker of 1.2
        let passive = Urgency::Passive.plan();
        assert!(!passive.takes() && passive.step_in_below.is_none() && !passive.inside);
        let normal = Urgency::Normal.plan();
        assert_eq!(normal.take_after_ms, Some(60_000));
        // the price of the exchange's Chase order; joining the best price is the option
        assert!(normal.inside && normal.step_in_below.is_none());
        let joining = normal.joining();
        assert!(!joining.inside && joining.checked().is_ok());
        assert_eq!(joining.step_in_below, Some(0.40));
        assert_eq!(joining.take_after_ms, normal.take_after_ms);
        assert_eq!(joining.joining(), joining);
        for other in [Urgency::Passive, Urgency::Urgent, Urgency::Now] {
            assert_eq!(other.plan().joining(), other.plan());
        }
        // taking early on the drift of the mid cost more than it saved on the tapes: no setting has it
        assert!(normal.drift_weight.is_none() && normal.take_adverse_bps.is_none());
        assert!(Urgency::ALL.iter().all(|u| u.plan().drift_weight.is_none()));
        let urgent = Urgency::Urgent.plan();
        assert_eq!(urgent.take_after_ms, Some(15_000));
        assert_eq!(urgent.take_adverse_bps, Some(2.0));
        assert_eq!(urgent.step_in_below, Some(1.0));
        assert!((2_000..=3_000).contains(&urgent.step_in_every_ms));
        assert_eq!(Urgency::Now.plan().take_after_ms, Some(0));
    }

    #[test]
    fn a_plan_with_numbers_out_of_range_is_refused() {
        let ok = Urgency::Normal.plan();
        assert!(UrgencyPlan {
            take_slip_bps: 900.0,
            ..ok
        }
        .checked()
        .is_err());
        assert!(UrgencyPlan {
            step_in_below: Some(1.5),
            ..ok
        }
        .checked()
        .is_err());
        assert!(UrgencyPlan {
            take_adverse_bps: Some(0.0),
            ..ok
        }
        .checked()
        .is_err());
        assert!(UrgencyPlan {
            drift_weight: Some(f64::NAN),
            ..ok
        }
        .checked()
        .is_err());
        assert!(UrgencyPlan {
            step_in_every_ms: 10,
            ..ok
        }
        .checked()
        .is_err());
        assert!(UrgencyPlan {
            take_after_ms: Some(86_400_000),
            ..ok
        }
        .checked()
        .is_err());
    }

    #[test]
    fn the_names_are_what_the_api_reads() {
        assert_eq!(
            serde_json::to_string(&Urgency::Urgent).unwrap(),
            "\"urgent\""
        );
        let plan: UrgencyPlan = serde_json::from_str("{\"urgency\":\"normal\"}").unwrap();
        // a plan read with only its name keeps Passive's numbers: the desk asks `Urgency::plan`
        assert_eq!(plan.urgency, Urgency::Normal);
        assert_eq!(plan.take_after_ms, None);
    }
}
