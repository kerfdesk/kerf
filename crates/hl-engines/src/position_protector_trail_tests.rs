// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

const FEES: ProtectFees = ProtectFees {
    entry: 0.00045,
    exit: 0.00045,
};

fn trail_cfg() -> ProtectMode {
    ProtectMode::Trail {
        activate_pct: 0.0,
        trail_pct: 0.0,
        min_step_bps: 20.0,
        trail_bps: None,
        trail_usd: None,
        activate_px: None,
    }
}

fn cfg(mode: ProtectMode) -> ProtectConfig {
    ProtectConfig {
        mode,
        cooldown_ms: 3_000,
    }
}

fn pct(trail_pct: f64) -> ProtectConfig {
    let ProtectMode::Trail {
        min_step_bps,
        trail_bps,
        trail_usd,
        activate_px,
        activate_pct,
        ..
    } = trail_cfg()
    else {
        unreachable!()
    };
    cfg(ProtectMode::Trail {
        activate_pct,
        trail_pct,
        min_step_bps,
        trail_bps,
        trail_usd,
        activate_px,
    })
}

fn usd(trail_usd: f64) -> ProtectConfig {
    let mut config = pct(0.0);
    if let ProtectMode::Trail { trail_usd: usd, .. } = &mut config.mode {
        *usd = Some(trail_usd);
    }
    config
}

fn bps(trail_bps: f64) -> ProtectConfig {
    let mut config = pct(0.0);
    if let ProtectMode::Trail { trail_bps: bps, .. } = &mut config.mode {
        *bps = Some(trail_bps);
    }
    config
}

fn from_px(mut config: ProtectConfig, px: f64) -> ProtectConfig {
    if let ProtectMode::Trail { activate_px, .. } = &mut config.mode {
        *activate_px = Some(px);
    }
    config
}

/// A long from 100.00 on a market with a 0.01 tick.
fn long(config: ProtectConfig) -> PositionProtector {
    PositionProtector::new("xyz:NVDA", config, true, 100.0, 3, FEES, 0).unwrap()
}

fn short(config: ProtectConfig) -> PositionProtector {
    PositionProtector::new("xyz:NVDA", config, false, 100.0, 3, FEES, 0).unwrap()
}

fn confirm(p: &mut PositionProtector, now: u64) {
    p.on_move_result(Ok(()), now);
}

#[test]
fn trails_at_once_without_activation() {
    let mut p = long(pct(1.0));
    let snapshot = p.snapshot();
    assert_eq!((snapshot.state, snapshot.badge), ("trailing", "TRAILING"));
    assert!(
        snapshot.message.contains("from now"),
        "{}",
        snapshot.message
    );
    // the position is under water: the stop goes 1% under the first mark seen all the same
    let stop = p.on_mark(99.0, None, 1_000).unwrap();
    assert_eq!(stop.stop_px, 98.01);
    confirm(&mut p, 1_100);
    assert_eq!(p.snapshot().peak_px, Some(99.0));
    // and with a stop already resting it only ever tightens it
    assert!(p.on_mark(98.5, Some(98.01), 10_000).is_none());
    let next = p.on_mark(101.0, Some(98.01), 11_000).unwrap();
    assert_eq!(next.stop_px, 99.99);
}

#[test]
fn activation_price_starts_the_trail() {
    let mut p = long(from_px(pct(1.0), 104.0));
    assert_eq!(p.snapshot().trigger_px, Some(104.0));
    assert_eq!(p.snapshot().badge, "TRAIL ARMED");
    assert!(p.on_mark(103.99, Some(98.0), 1_000).is_none());
    assert_eq!(p.snapshot().peak_px, None, "no peak before it is active");
    let stop = p.on_mark(104.0, Some(98.0), 2_000).unwrap();
    assert_eq!(stop.stop_px, 102.96);
    // an entry that moves (the position was added to) leaves a price where it is
    p.on_position(rust_decimal::Decimal::ONE, 101.0, 2_500);
    assert_eq!(p.snapshot().trigger_px, Some(104.0));

    let mut p = short(from_px(pct(1.0), 96.0));
    assert!(p.on_mark(96.01, Some(102.0), 1_000).is_none());
    let stop = p.on_mark(95.9, Some(102.0), 2_000).unwrap();
    assert_eq!(
        stop.stop_px, 96.859,
        "95.90 + 1%: five significant figures under 100"
    );
}

#[test]
fn distance_in_price_units_and_bps() {
    let mut p = long(usd(1.5));
    assert!(p.snapshot().message.contains("$1.5 behind"));
    let stop = p.on_mark(102.0, Some(98.0), 1_000).unwrap();
    assert_eq!(stop.stop_px, 100.5);
    assert!(
        stop.reason.contains("$1.5 behind the peak 102"),
        "{}",
        stop.reason
    );
    confirm(&mut p, 1_050);
    let stop = p.on_mark(103.0, Some(100.5), 5_000).unwrap();
    assert_eq!(stop.stop_px, 101.5, "the same $1.50 at any price");

    let mut p = short(usd(1.5));
    assert_eq!(p.on_mark(97.0, Some(102.0), 1_000).unwrap().stop_px, 98.5);

    let mut p = long(bps(50.0));
    let stop = p.on_mark(102.0, Some(98.0), 1_000).unwrap();
    assert_eq!(stop.stop_px, 101.49);
    assert!(stop.reason.contains("50 bps behind"), "{}", stop.reason);
}

#[test]
fn refuses_unclear_trail_settings() {
    let refused = |config: ProtectConfig| config.validate().unwrap_err();
    assert!(refused(pct(0.0)).contains("set one trailing distance"));
    let mut two = pct(1.0);
    if let ProtectMode::Trail { trail_usd, .. } = &mut two.mode {
        *trail_usd = Some(2.0);
    }
    assert!(refused(two).contains("set one trailing distance"));
    assert!(refused(bps(4.0)).contains("between 5 and 5000 bps"));
    assert!(refused(bps(5_001.0)).contains("between 5 and 5000 bps"));
    assert!(refused(bps(f64::NAN)).contains("bps"));
    assert!(refused(usd(0.0)).contains("in USD must be above zero"));
    assert!(refused(usd(-3.0)).contains("in USD must be above zero"));
    assert!(refused(usd(f64::INFINITY)).contains("in USD"));
    assert!(refused(from_px(pct(1.0), 0.0)).contains("activation price must be above zero"));
    assert!(refused(from_px(pct(1.0), f64::NAN)).contains("activation price"));
    let mut both = from_px(pct(1.0), 104.0);
    if let ProtectMode::Trail { activate_pct, .. } = &mut both.mode {
        *activate_pct = 2.0;
    }
    assert!(refused(both).contains("as a profit (%) or as a price, not both"));
    assert!(bps(5.0).validate().is_ok() && bps(5_000.0).validate().is_ok());
    assert!(usd(1.5).validate().is_ok() && from_px(usd(1.5), 104.0).validate().is_ok());

    // a distance in USD is judged against the entry once it is known
    let far = PositionProtector::new("X", usd(60.0), true, 100.0, 3, FEES, 0)
        .err()
        .unwrap();
    assert!(
        far.contains("$60") && far.contains("60% of the entry 100") && far.contains("0.05 and 50%"),
        "{far}"
    );
    let near = PositionProtector::new("X", usd(0.01), true, 100.0, 3, FEES, 0)
        .err()
        .unwrap();
    assert!(near.contains("0.01% of the entry"), "{near}");
}

#[test]
fn old_and_new_json() {
    // what a desk before the new fields wrote and read
    let old = r#"{"mode":"trail","activate_pct":1.0,"trail_pct":0.5,"min_step_bps":20.0,"cooldown_ms":3000}"#;
    let config: ProtectConfig = serde_json::from_str(old).unwrap();
    assert_eq!(config.mode.trail_distance(), Some(TrailDistance::Pct(0.5)));
    assert_eq!(serde_json::to_string(&config).unwrap(), old);

    let at_once: ProtectConfig =
        serde_json::from_str(r#"{"mode":"trail","trail_usd":1.5}"#).unwrap();
    assert_eq!(at_once, usd(1.5));
    let from: ProtectConfig = serde_json::from_str(
        r#"{"mode":"trail","trail_bps":50,"activate_px":104,"min_step_bps":10}"#,
    )
    .unwrap();
    assert_eq!(from.mode.trail_distance(), Some(TrailDistance::Pct(0.5)));
    assert!(matches!(
        from.mode,
        ProtectMode::Trail {
            activate_px: Some(px),
            min_step_bps,
            ..
        } if px == 104.0 && min_step_bps == 10.0
    ));
    for config in [usd(1.5), bps(50.0), from_px(pct(1.0), 104.0)] {
        let json = serde_json::to_string(&config).unwrap();
        assert_eq!(
            serde_json::from_str::<ProtectConfig>(&json).unwrap(),
            config,
            "{json}"
        );
    }
    let memory: ProtectMemory = serde_json::from_str("{}").unwrap();
    assert_eq!(memory, ProtectMemory::default());
}

#[test]
fn stop_through_the_mark_is_not_proposed() {
    let mut p = long(usd(1.0));
    let stop = p.on_mark(105.0, Some(98.0), 1_000).unwrap();
    assert_eq!(stop.stop_px, 104.0);
    // the exchange refused it and the market gapped under where the stop would be
    p.on_move_result(Err("Invalid TP/SL price.".into()), 1_100);
    for (i, mark) in [103.9, 103.0, 104.0, 104.005].into_iter().enumerate() {
        assert!(
            p.on_mark(mark, Some(98.0), 10_000 + i as u64 * 10_000)
                .is_none(),
            "a stop at 104 with the mark at {mark} would fire at once"
        );
    }
    // back above it by a tick: the same stop is offered again, never a looser one
    let again = p.on_mark(104.02, Some(98.0), 100_000).unwrap();
    assert_eq!(again.stop_px, 104.0);
}

#[test]
fn restart_keeps_the_peak_and_never_loosens() {
    let mut before = long(from_px(pct(0.5), 103.0));
    let stop = before.on_mark(105.0, Some(98.0), 1_000).unwrap();
    assert_eq!(stop.stop_px, 104.47);
    confirm(&mut before, 1_050);
    let memory = before.memory();
    assert_eq!(
        memory,
        ProtectMemory {
            triggered: true,
            peak_px: Some(105.0),
            stop_px: Some(104.47),
            tp1_filled: false,
        }
    );
    let json = serde_json::to_string(&memory).unwrap();
    let memory: ProtectMemory = serde_json::from_str(&json).unwrap();

    // a new session: the price sits under the old peak, the stop rests where it was left
    let mut after = long(from_px(pct(0.5), 103.0));
    assert_eq!(after.snapshot().badge, "TRAIL ARMED");
    after.restore(memory, 500_000);
    let snapshot = after.snapshot();
    assert_eq!(
        (snapshot.badge, snapshot.peak_px),
        ("TRAILING", Some(105.0))
    );
    assert_eq!(snapshot.stop_px, Some(104.47));
    assert!(snapshot
        .message
        .contains("restored after a restart, peak 105, stop 104.47"));
    assert!(after.on_mark(104.8, Some(104.47), 501_000).is_none());
    // a mark between the old peak and a step above it moves nothing either
    assert!(after.on_mark(105.1, Some(104.47), 505_000).is_none());
    let next = after.on_mark(105.5, Some(104.47), 510_000).unwrap();
    assert_eq!(next.stop_px, 104.97);

    // the stop was loosened by hand on the exchange while the desk was closed: the trail does
    // not go back to it, it waits until it can tighten beyond the stop it set itself
    let mut loosened = long(from_px(pct(0.5), 103.0));
    loosened.restore(memory, 500_000);
    assert!(loosened.on_mark(104.9, Some(101.0), 501_000).is_none());
    let next = loosened.on_mark(105.5, Some(101.0), 510_000).unwrap();
    assert!(next.stop_px >= 104.47);

    // the stop found is tighter than anything remembered: it is the floor
    let mut tighter = long(from_px(pct(0.5), 103.0));
    tighter.restore(memory, 500_000);
    assert!(tighter.on_mark(105.5, Some(105.2), 510_000).is_none());

    // nothing remembered (saved before it activated): it starts armed, as set
    let mut fresh = long(from_px(pct(0.5), 103.0));
    fresh.restore(ProtectMemory::default(), 500_000);
    assert_eq!(fresh.snapshot().badge, "TRAIL ARMED");
    assert!(fresh.on_mark(102.0, Some(98.0), 501_000).is_none());
}

#[test]
fn rally_costs_one_move_per_cooldown() {
    let mut p = long(bps(50.0));
    let mut armed = Some(98.0);
    let (mut moves, mut now) = (0u32, 0u64);
    // 10 minutes of a steady climb, a mark every 100 ms
    for i in 0..6_000u64 {
        now = i * 100;
        let mark = 100.0 + i as f64 * 0.002;
        if let Some(stop) = p.on_mark(mark, armed, now) {
            assert!(armed.is_none_or(|a| stop.stop_px > a), "only ever tighter");
            moves += 1;
            p.on_move_result_for(stop.stop_px, Ok(()), now + 50);
            armed = Some(stop.stop_px);
        }
    }
    // 12% up in steps of at least 20 bps is at most ~57 moves, and never more than one per 3 s
    assert!((30..=60).contains(&moves), "{moves}");
    assert!(u64::from(moves) <= now / 3_000 + 1);
    assert_eq!(p.snapshot().moves, moves);
}
