// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::bracket::breakeven_stop;
use hl_core::px::{is_valid_px, tick_at};

const FEES: ProtectFees = ProtectFees {
    entry: 0.000_09,
    exit: 0.000_14,
};

fn auto_be(trigger_pct: f64, offset_bps: Option<f64>) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct,
            trigger_bps: None,
            offset_bps,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    }
}

/// Auto-BE that fires after the first take-profit, with or without a profit trigger in bps.
fn after_tp1(trigger_bps: Option<f64>, offset_bps: Option<f64>) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.0,
            trigger_bps,
            offset_bps,
            after_tp1: true,
        },
        cooldown_ms: 3_000,
    }
}

fn trail(activate_pct: f64, trail_pct: f64, min_step_bps: f64) -> ProtectConfig {
    ProtectConfig {
        mode: ProtectMode::Trail {
            activate_pct,
            trail_pct,
            min_step_bps,
            trail_bps: None,
            trail_usd: None,
            activate_px: None,
        },
        cooldown_ms: 3_000,
    }
}

/// xyz:NVDA-like market from 128.00: the tick is 0.01.
fn long(cfg: ProtectConfig) -> PositionProtector {
    PositionProtector::new("xyz:NVDA", cfg, true, 128.0, 3, FEES, 0).unwrap()
}

fn short(cfg: ProtectConfig) -> PositionProtector {
    PositionProtector::new("xyz:NVDA", cfg, false, 128.0, 3, FEES, 0).unwrap()
}

/// The proposed stop as the exchange would print it.
fn stop(proposal: Option<StopMove>) -> String {
    px::wire(dec(proposal.expect("a move").stop_px))
}

fn confirm(protector: &mut PositionProtector, now_ms: u64) {
    protector.on_move_result(Ok(()), now_ms);
}

fn refuse(protector: &mut PositionProtector, now_ms: u64) {
    protector.on_move_result(Err("rate limited".into()), now_ms);
}

/// A long trail (1 % activation, 0.5 % distance, 20 bps step) with its first stop at 128.65
/// confirmed at t = 0.
fn trailing_long() -> PositionProtector {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 0)), "128.65");
    confirm(&mut p, 0);
    p
}

/// Auto-BE and trailing move an exchange stop, and spot has none: a spot grid is refused. A bare
/// szDecimals still means a perp.
#[test]
fn spot_grid_is_refused() {
    let error = PositionProtector::new(
        "@107",
        auto_be(0.8, None),
        true,
        60.5,
        px::Grid::spot(2),
        FEES,
        0,
    )
    .err()
    .unwrap_or_default();
    assert_eq!(
        error,
        "Auto-BE and trailing move an exchange stop, and a spot market has none"
    );
    assert!(PositionProtector::new(
        "HYPE",
        auto_be(0.8, None),
        true,
        60.5,
        px::Grid::perp(2),
        FEES,
        0
    )
    .is_ok());
    assert!(PositionProtector::new("HYPE", auto_be(0.8, None), true, 60.5, 2, FEES, 0).is_ok());
}

#[test]
fn breakeven_covers_fees_for_a_long() {
    // Long BTC from 100,000: 0.45 bps maker in, 4.5 + 0.5 bps taker and builder out.
    let (fee_in, fee_out) = (0.000_045, 0.000_5);
    let mut p = PositionProtector::new(
        "BTC",
        auto_be(0.8, None),
        true,
        100_000.0,
        5,
        ProtectFees {
            entry: fee_in,
            exit: fee_out,
        },
        0,
    )
    .unwrap();
    assert!((p.snapshot().trigger_px.unwrap() - 100_800.0).abs() < 1e-6);
    let proposal = p.on_mark(100_801.0, None, 1_000).unwrap();
    assert_eq!(
        proposal.stop_px, 100_055.0,
        "100,054.53 rounded up to the tick"
    );
    assert_eq!(
        proposal.stop_px,
        breakeven_stop(true, 100_000.0, 100_801.0, fee_in, fee_out, 5)
            .unwrap()
            .stop_px,
        "same price as the BE button"
    );
    // Closing the whole position at the stop loses nothing.
    let sz = 0.5;
    let pnl = (proposal.stop_px - 100_000.0) * sz
        - 100_000.0 * sz * fee_in
        - proposal.stop_px * sz * fee_out;
    assert!(
        (0.0..1.0).contains(&pnl),
        "breakeven, not a profit target: {pnl}"
    );
    assert!(proposal.reason.contains("breakeven"), "{}", proposal.reason);
}

#[test]
fn breakeven_covers_fees_for_a_short() {
    let mut p =
        PositionProtector::new("xyz:NVDA", auto_be(0.8, None), false, 130.65, 2, FEES, 0).unwrap();
    assert!(p.on_mark(129.70, None, 1_000).is_none(), "0.73% in profit");
    let proposal = p.on_mark(129.60, None, 2_000).unwrap();
    assert_eq!(
        stop(Some(proposal.clone())),
        "130.61",
        "130.61995 rounded down"
    );
    assert_eq!(
        proposal.stop_px,
        breakeven_stop(false, 130.65, 129.60, FEES.entry, FEES.exit, 2)
            .unwrap()
            .stop_px
    );
    let pnl = (130.65 - proposal.stop_px) * 10.0
        - 130.65 * 10.0 * FEES.entry
        - proposal.stop_px * 10.0 * FEES.exit;
    assert!((0.0..0.2).contains(&pnl), "{pnl}");
}

/// The offset goes beyond the fee breakeven: entry x (1 + fee in) / (1 - fee out) x (1 + offset)
/// for a long (the account's rates), mirrored for a short.
#[test]
fn breakeven_with_an_explicit_offset() {
    assert_eq!(
        stop(long(auto_be(0.5, Some(10.0))).on_mark(128.70, None, 0)),
        "128.16",
        "128 x 1.00009 / 0.99986 x 1.001 = 128.1575, rounded up"
    );
    assert_eq!(
        stop(short(auto_be(0.5, Some(10.0))).on_mark(127.30, None, 0)),
        "127.84",
        "128 x 0.99991 / 1.00014 x 0.999 = 127.8426, rounded down"
    );
    assert_eq!(
        stop(long(auto_be(0.5, Some(0.0))).on_mark(128.70, None, 0)),
        "128.03",
        "no offset: the fee breakeven 128.0294, rounded up"
    );
    assert_eq!(
        stop(long(auto_be(0.5, None)).on_mark(128.70, None, 0)),
        "128.03",
        "no offset given: the same"
    );
}

#[test]
fn breakeven_fires_once_then_done() {
    let mut p = long(auto_be(0.8, Some(5.0)));
    assert!(
        p.on_mark(129.00, None, 500).is_none(),
        "the trigger is 129.024"
    );
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.mode, snapshot.state, snapshot.badge),
        ("auto_be", "armed", "BE ARMED")
    );
    assert_eq!(stop(p.on_mark(129.03, None, 1_000)), "128.1");
    assert_eq!(p.snapshot().state, "moving");
    assert!(p.is_watching() && !p.is_finished());
    confirm(&mut p, 1_200);
    let snapshot = p.snapshot();
    assert_eq!((snapshot.state, snapshot.badge), ("done", "BE DONE"));
    assert_eq!(
        (snapshot.stop_px, snapshot.moves, snapshot.refused),
        (Some(128.1), 1, 0)
    );
    assert_eq!(
        (snapshot.last_move_ms, snapshot.finished_ms),
        (Some(1_200), Some(1_200))
    );
    assert!(p.is_finished() && !p.is_watching());
    for (i, mark) in [135.0, 128.5, 150.0].into_iter().enumerate() {
        assert!(
            p.on_mark(mark, Some(128.1), 60_000 + i as u64 * 10_000)
                .is_none(),
            "one move only"
        );
    }
}

/// A move dropped because the user moved the stop by hand is no refusal: no back-off, and the
/// next mark may propose again at once.
#[test]
fn forgotten_move_is_no_refusal() {
    let mut p = long(auto_be(0.8, Some(5.0)));
    let mut now = 1_000;
    // refusals would back off 3 s, 6 s, 12 s; replaced moves keep the plain 3 s cooldown
    for _ in 0..3 {
        assert_eq!(stop(p.on_mark(129.50, None, now)), "128.1");
        assert_eq!(p.snapshot().state, "moving");
        p.forget_move(now + 100);
        assert_eq!((p.snapshot().state, p.snapshot().refused), ("armed", 0));
        now += 3_000;
    }
    assert_eq!(stop(p.on_mark(129.50, None, now)), "128.1");
    // an answer for a forgotten move is not taken for the one in flight
    p.on_move_result_for(128.0, Ok(()), now + 100);
    assert_eq!(p.snapshot().moves, 0);
}

#[test]
fn refused_breakeven_retries_with_backoff() {
    let mut p = long(auto_be(0.8, Some(5.0)));
    let mut now = 1_000;
    for wait in [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000] {
        assert_eq!(stop(p.on_mark(129.50, None, now)), "128.1");
        refuse(&mut p, now);
        assert!(
            p.on_mark(129.50, None, now + wait - 1).is_none(),
            "still backing off after {wait} ms"
        );
        now += wait;
    }
    assert_eq!(p.snapshot().refused, 7);
    assert!(
        p.snapshot().message.contains("rate limited"),
        "{}",
        p.snapshot().message
    );
    // The mark fell back under breakeven: nothing to retry until it clears it again.
    assert!(p.on_mark(128.10, None, now).is_none());
    assert_eq!(p.snapshot().state, "armed");
    assert_eq!(stop(p.on_mark(128.11, None, now + 1)), "128.1");
    confirm(&mut p, now + 2);
    assert_eq!(
        (p.snapshot().state, p.snapshot().moves),
        ("done", 1),
        "done only after a confirmed move"
    );
}

#[test]
fn tighter_existing_stop_skips_breakeven() {
    for armed in [128.1, 128.50] {
        let mut p = long(auto_be(0.8, Some(5.0)));
        assert!(p.on_mark(129.03, Some(armed), 1_000).is_none());
        let snapshot = p.snapshot();
        assert_eq!(
            (snapshot.state, snapshot.moves, snapshot.stop_px),
            ("done", 0, None)
        );
        assert!(
            snapshot.message.contains("already at or beyond breakeven"),
            "{}",
            snapshot.message
        );
    }
    // A short's tighter stop is the lower one.
    let mut p = short(auto_be(0.8, Some(5.0)));
    assert!(p.on_mark(126.90, Some(127.50), 1_000).is_none());
    assert_eq!(p.snapshot().state, "done");
    // A looser stop is replaced.
    assert_eq!(
        stop(long(auto_be(0.8, Some(5.0))).on_mark(129.03, Some(126.0), 1_000)),
        "128.1"
    );
    assert_eq!(
        stop(short(auto_be(0.8, Some(5.0))).on_mark(126.90, Some(130.0), 1_000)),
        "127.9"
    );
    // a stop short of the fee breakeven is looser, whatever it is next to the entry
    assert_eq!(
        stop(long(auto_be(0.8, Some(5.0))).on_mark(129.03, Some(128.07), 1_000)),
        "128.1"
    );
}

#[test]
fn large_offset_waits_for_the_mark() {
    // Trigger at 128.64, breakeven 1 % beyond the fee breakeven at 129.31.
    let mut p = long(auto_be(0.5, Some(100.0)));
    assert!(p.on_mark(128.70, None, 1_000).is_none());
    assert!(
        p.snapshot().message.contains("waiting for the mark"),
        "{}",
        p.snapshot().message
    );
    assert!(
        p.on_mark(129.31, None, 2_000).is_none(),
        "a stop at the mark fires at once"
    );
    assert!(
        p.on_mark(129.315, None, 3_000).is_none(),
        "less than a tick away"
    );
    assert_eq!(stop(p.on_mark(129.32, None, 4_000)), "129.31");
}

#[test]
fn trail_activation_is_latched() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert!(
        p.on_mark(129.27, None, 0).is_none(),
        "activation is at 129.28"
    );
    let snapshot = p.snapshot();
    assert_eq!(
        (
            snapshot.mode,
            snapshot.state,
            snapshot.badge,
            snapshot.peak_px
        ),
        ("trail", "armed", "TRAIL ARMED", None)
    );
    assert_eq!(
        stop(p.on_mark(129.30, None, 1_000)),
        "128.65",
        "no stop yet: the first one goes out at once"
    );
    refuse(&mut p, 1_000);
    // Back under the activation level, with no stop set yet: still trailing from the peak.
    assert!(p.on_mark(129.00, None, 2_000).is_none());
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.badge, snapshot.peak_px),
        ("trailing", "TRAILING", Some(129.30))
    );
    assert_eq!(stop(p.on_mark(129.00, None, 4_000)), "128.65");
}

#[test]
fn long_trail_steps_up() {
    let mut p = trailing_long();
    assert!(
        p.on_mark(129.40, Some(128.65), 4_000).is_none(),
        "128.75 is 8 bps better, the step is 20"
    );
    assert_eq!(stop(p.on_mark(129.60, Some(128.65), 8_000)), "128.95");
    confirm(&mut p, 8_100);
    let proposal = p.on_mark(131.00, Some(128.95), 12_000).unwrap();
    assert_eq!(
        proposal.stop_px, 130.34,
        "130.345 rounded away from the mark"
    );
    assert!(proposal.reason.contains("trail"), "{}", proposal.reason);
    confirm(&mut p, 12_100);
    let snapshot = p.snapshot();
    assert_eq!(
        (
            snapshot.stop_px,
            snapshot.peak_px,
            snapshot.moves,
            snapshot.state
        ),
        (Some(130.34), Some(131.0), 3, "trailing")
    );
}

#[test]
fn short_trail_steps_down() {
    let mut p = short(trail(1.0, 0.5, 20.0));
    assert!(
        p.on_mark(126.73, None, 0).is_none(),
        "activation is at 126.72"
    );
    assert_eq!(
        stop(p.on_mark(126.70, None, 1_000)),
        "127.34",
        "127.3335 rounded away from the mark"
    );
    confirm(&mut p, 1_100);
    assert!(
        p.on_mark(126.60, Some(127.34), 5_000).is_none(),
        "127.24 is 8 bps better, the step is 20"
    );
    assert_eq!(stop(p.on_mark(126.40, Some(127.34), 9_000)), "127.04");
    confirm(&mut p, 9_100);
    assert_eq!(stop(p.on_mark(125.00, Some(127.04), 13_000)), "125.63");
    confirm(&mut p, 13_100);
    assert_eq!(
        (p.snapshot().stop_px, p.snapshot().peak_px),
        (Some(125.63), Some(125.0))
    );
}

#[test]
fn cooldown_spaces_the_moves() {
    let mut p = trailing_long();
    for now in [50, 1_000, 2_999] {
        assert!(
            p.on_mark(135.0, Some(128.65), now).is_none(),
            "{now} ms after the last move"
        );
    }
    assert_eq!(stop(p.on_mark(135.0, Some(128.65), 3_000)), "134.32");
    // A cooldown below 3 s is raised to 3 s.
    let cfg = ProtectConfig {
        cooldown_ms: 100,
        ..trail(1.0, 0.5, 20.0)
    };
    assert_eq!(long(cfg).config().cooldown_ms, 3_000);
}

#[test]
fn noisy_marks_stay_within_quota() {
    // 10,000 marks 50 ms apart, a few bps around the level the stop was set from: no move.
    let mut p = trailing_long();
    for i in 0..10_000u64 {
        let bps = (i % 7) as f64 - 3.0;
        assert!(
            p.on_mark(129.30 * (1.0 + bps / 1e4), Some(128.65), 50 + i * 50)
                .is_none(),
            "mark {i}"
        );
    }
    assert_eq!(p.snapshot().moves, 1);

    // The same noise on a mark that climbs 1 bp per tick: the cooldown sets the pace.
    let mut p = trailing_long();
    let (mut armed, mut last_ms, mut proposals) = (128.65, 0, 0u64);
    for i in 0..10_000u64 {
        let (now, bps) = (50 + i * 50, i as f64 + (i % 7) as f64 - 3.0);
        let Some(proposal) = p.on_mark(129.30 * (1.0 + bps / 1e4), Some(armed), now) else {
            continue;
        };
        assert!(now - last_ms >= 3_000, "moves {} ms apart", now - last_ms);
        assert!(
            proposal.stop_px / armed - 1.0 >= 0.001_999,
            "a step of {} to {}",
            armed,
            proposal.stop_px
        );
        confirm(&mut p, now);
        (armed, last_ms, proposals) = (proposal.stop_px, now, proposals + 1);
    }
    let elapsed = 10_000 * 50;
    assert!(
        (150..=elapsed / 3_000 + 1).contains(&proposals),
        "{proposals} moves in {elapsed} ms"
    );
    assert_eq!(p.snapshot().events.len(), 50, "the event log is bounded");
}

#[test]
fn refusals_back_off_and_success_resets() {
    let mut p = trailing_long();
    let mut now = 10_000;
    for wait in [3_000, 6_000, 12_000] {
        assert_eq!(
            stop(p.on_mark(135.0, Some(128.65), now)),
            "134.32",
            "a refused move is proposed again"
        );
        refuse(&mut p, now + 200);
        assert!(p
            .on_mark(135.0, Some(128.65), now + 200 + wait - 1)
            .is_none());
        now += 200 + wait;
    }
    assert_eq!(stop(p.on_mark(135.0, Some(128.65), now)), "134.32");
    confirm(&mut p, now);
    assert_eq!((p.snapshot().moves, p.snapshot().refused), (2, 3));
    // After a success the next refusal starts from the plain cooldown again.
    now += 3_000;
    assert_eq!(stop(p.on_mark(140.0, Some(134.32), now)), "139.3");
    refuse(&mut p, now);
    assert!(p.on_mark(140.0, Some(134.32), now + 2_999).is_none());
    assert_eq!(stop(p.on_mark(140.0, Some(134.32), now + 3_000)), "139.3");
}

#[test]
fn retrace_never_loosens_the_stop() {
    let mut p = trailing_long();
    assert_eq!(stop(p.on_mark(131.00, Some(128.65), 4_000)), "130.34");
    confirm(&mut p, 4_100);
    for (i, mark) in [130.90, 130.50, 130.36, 130.35, 131.00, 130.40]
        .into_iter()
        .enumerate()
    {
        let now = 10_000 + i as u64 * 5_000;
        assert!(p.on_mark(mark, Some(130.34), now).is_none(), "mark {mark}");
        // Even with the exchange stop gone or pulled back by hand, the last one set here holds.
        assert!(
            p.on_mark(mark, None, now + 1).is_none(),
            "mark {mark}, no stop armed"
        );
        assert!(
            p.on_mark(mark, Some(127.0), now + 2).is_none(),
            "mark {mark}, a looser stop armed"
        );
    }
    assert_eq!(
        (p.snapshot().stop_px, p.snapshot().peak_px),
        (Some(130.34), Some(131.0))
    );
}

#[test]
fn user_moved_stop_is_the_floor() {
    // The user pulled the long's stop up to 129.50 by hand.
    let mut p = trailing_long();
    assert!(
        p.on_mark(130.00, Some(129.50), 4_000).is_none(),
        "129.35 would loosen it"
    );
    assert!(
        p.on_mark(130.40, Some(129.50), 8_000).is_none(),
        "129.74 is less than a step better"
    );
    assert_eq!(stop(p.on_mark(130.50, Some(129.50), 12_000)), "129.84");

    let mut p = short(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(126.70, None, 0)), "127.34");
    confirm(&mut p, 0);
    assert!(
        p.on_mark(126.00, Some(126.50), 4_000).is_none(),
        "126.63 would loosen a stop at 126.50"
    );
    assert_eq!(stop(p.on_mark(125.50, Some(126.50), 8_000)), "126.13");
}

#[test]
fn stop_never_at_or_past_the_mark() {
    // The first stop was refused, then the mark fell to where the stop would be.
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(131.00, None, 0)), "130.34");
    refuse(&mut p, 0);
    for mark in [129.00, 130.34, 130.345] {
        assert!(
            p.on_mark(mark, None, 5_000).is_none(),
            "a stop at 130.34 with the mark at {mark} fires at once"
        );
    }
    assert_eq!(
        stop(p.on_mark(130.35, None, 5_000)),
        "130.34",
        "one tick clear"
    );

    let mut p = short(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(125.00, None, 0)), "125.63");
    refuse(&mut p, 0);
    for mark in [127.00, 125.63, 125.625] {
        assert!(p.on_mark(mark, None, 5_000).is_none(), "mark {mark}");
    }
    assert_eq!(stop(p.on_mark(125.62, None, 5_000)), "125.63");
}

#[test]
fn one_move_in_flight() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 0)), "128.65");
    for (now, mark) in [(4_000, 131.0), (10_000, 135.0), (29_999, 140.0)] {
        assert!(
            p.on_mark(mark, None, now).is_none(),
            "the first move is not answered yet"
        );
        assert_eq!(p.snapshot().state, "moving");
    }
    assert_eq!(
        p.snapshot().peak_px,
        Some(140.0),
        "the peak is followed meanwhile"
    );
    confirm(&mut p, 29_999);
    assert_eq!(stop(p.on_mark(140.0, Some(128.65), 30_000)), "139.3");
    // An answer nobody is waiting for changes nothing.
    confirm(&mut p, 30_100);
    confirm(&mut p, 30_200);
    refuse(&mut p, 30_300);
    assert_eq!((p.snapshot().moves, p.snapshot().refused), (2, 0));
}

#[test]
fn lost_answer_times_out() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 1_000)), "128.65");
    assert!(p.on_mark(131.0, None, 30_999).is_none());
    assert_eq!((p.snapshot().state, p.snapshot().refused), ("moving", 0));
    // 30 s without an answer: counted as a failed move, retried after the back-off.
    assert!(p.on_mark(131.0, None, 31_000).is_none());
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.refused, snapshot.stop_px),
        ("trailing", 1, None)
    );
    assert!(
        snapshot.message.contains("no answer"),
        "{}",
        snapshot.message
    );
    assert!(p.on_mark(131.0, None, 33_999).is_none());
    assert_eq!(stop(p.on_mark(131.0, None, 34_000)), "130.34");
    // The lost move had gone through after all: the host reports it as the armed stop.
    let mut p = long(auto_be(0.8, Some(5.0)));
    assert_eq!(stop(p.on_mark(129.03, None, 1_000)), "128.1");
    assert!(p.on_mark(129.03, Some(128.1), 31_000).is_none());
    assert_eq!(
        (p.snapshot().state, p.snapshot().refused, p.snapshot().moves),
        ("done", 1, 0)
    );
}

#[test]
fn paused_means_no_moves_and_no_peak() {
    let mut p = trailing_long();
    p.set_paused(true, 4_000);
    assert_eq!(p.snapshot().state, "paused");
    assert!(p.is_watching());
    for (i, mark) in [131.0, 140.0, 150.0].into_iter().enumerate() {
        assert!(p
            .on_mark(mark, Some(128.65), 10_000 + i as u64 * 5_000)
            .is_none());
    }
    assert_eq!(
        p.snapshot().peak_px,
        Some(129.30),
        "stale marks do not move the peak"
    );
    p.set_paused(false, 30_000);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.stop_px, snapshot.moves),
        ("trailing", Some(128.65), 1),
        "resuming keeps the state"
    );
    assert!(p.on_mark(129.35, Some(128.65), 31_000).is_none());
    assert_eq!(stop(p.on_mark(131.0, Some(128.65), 32_000)), "130.34");

    // Paused before the trigger: a stale mark beyond it does not fire.
    let mut p = long(auto_be(0.8, None));
    p.set_paused(true, 0);
    assert!(p.on_mark(135.0, None, 1_000).is_none());
    p.set_paused(false, 2_000);
    assert!(p.on_mark(128.5, None, 3_000).is_none());
    assert_eq!(p.snapshot().state, "armed");
}

#[test]
fn flat_or_flipped_position_closes() {
    for signed in [Decimal::ZERO, -Decimal::ONE] {
        let mut p = trailing_long();
        p.on_position(Decimal::ONE, 128.0, 1_000);
        assert_eq!(
            p.snapshot().state,
            "trailing",
            "the same position changes nothing"
        );
        p.on_position(signed, 0.0, 2_000);
        let snapshot = p.snapshot();
        assert_eq!(
            (
                snapshot.state,
                snapshot.message.as_str(),
                snapshot.finished_ms
            ),
            ("closed", "position closed", Some(2_000))
        );
        assert!(
            snapshot
                .events
                .iter()
                .all(|e| e.kind != "error" && e.kind != "retry"),
            "a clean end"
        );
        assert!(p.is_finished() && !p.is_watching());
        assert!(p.on_mark(140.0, None, 10_000).is_none());
    }
    // A short that turned into a long is gone too, with a move still in flight.
    let mut p = short(auto_be(0.8, Some(5.0)));
    assert_eq!(stop(p.on_mark(126.90, None, 1_000)), "127.9");
    p.on_position(Decimal::ONE, 127.0, 1_100);
    assert_eq!(p.snapshot().state, "closed");
    confirm(&mut p, 1_200);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.moves, snapshot.stop_px),
        ("closed", 1, Some(127.9)),
        "the answer is recorded, nothing reopens"
    );
    assert_eq!(snapshot.message, "position closed");
}

/// Auto-BE after TP1: no mark fires it, the first take-profit does; the stop goes to the fee
/// breakeven at the next mark that leaves room for it.
#[test]
fn breakeven_after_the_first_take_profit() {
    let mut p = long(after_tp1(None, None));
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.trigger, snapshot.trigger_px, snapshot.breakeven_px),
        ("tp1", None, Some(128.03))
    );
    assert!(snapshot
        .message
        .contains("as soon as its first take-profit fills"));
    for (i, mark) in [129.0, 140.0, 200.0].into_iter().enumerate() {
        assert!(
            p.on_mark(mark, None, 1_000 + i as u64).is_none(),
            "no mark fires it"
        );
    }
    assert_eq!(p.snapshot().state, "armed");
    p.on_take_profit(5_000);
    assert!(p
        .snapshot()
        .message
        .contains("the first take-profit filled"));
    assert_eq!(stop(p.on_mark(129.0, Some(126.0), 5_001)), "128.03");
    confirm(&mut p, 5_100);
    assert_eq!(
        (p.snapshot().state, p.snapshot().stop_px),
        ("done", Some(128.03))
    );
    // a second report of the take-profit changes nothing
    p.on_take_profit(6_000);
    assert!(p.on_mark(130.0, Some(128.03), 9_000).is_none());

    // a short: the stop goes below the entry by the fees
    let mut p = short(after_tp1(None, Some(5.0)));
    p.on_take_profit(1_000);
    assert_eq!(stop(p.on_mark(127.0, Some(130.0), 1_001)), "127.9");
}

/// A profit trigger and TP1 together: whichever comes first fires it.
#[test]
fn breakeven_on_profit_or_tp1_whichever_first() {
    // 50 bps of 128 is 128.64
    let mut p = long(after_tp1(Some(50.0), Some(5.0)));
    assert_eq!(p.snapshot().trigger, "profit_or_tp1");
    assert_eq!(p.snapshot().trigger_px, Some(128.0 * 1.005));
    assert!(p.on_mark(128.63, None, 1_000).is_none());
    assert_eq!(stop(p.on_mark(128.65, None, 2_000)), "128.1");

    let mut p = long(after_tp1(Some(50.0), Some(5.0)));
    assert!(p.on_mark(128.30, None, 1_000).is_none());
    p.on_take_profit(1_500);
    assert_eq!(stop(p.on_mark(128.30, None, 2_000)), "128.1");
}

/// The market gapped back through breakeven after TP1 filled: a stop there would fire at once,
/// so nothing moves (the stop that rests stays) until the mark clears breakeven again.
#[test]
fn a_gap_back_through_breakeven_waits_for_the_mark() {
    let mut p = long(after_tp1(None, None));
    p.on_take_profit(1_000);
    for (i, mark) in [127.50, 128.00, 128.03, 128.035].into_iter().enumerate() {
        assert!(
            p.on_mark(mark, Some(126.0), 2_000 + i as u64 * 1_000)
                .is_none(),
            "mark {mark}: the stop would sit on or past it"
        );
    }
    assert!(
        p.snapshot()
            .message
            .contains("waiting for the mark to clear breakeven at 128.03"),
        "{}",
        p.snapshot().message
    );
    assert_eq!((p.snapshot().state, p.snapshot().moves), ("armed", 0));
    assert_eq!(stop(p.on_mark(128.04, Some(126.0), 9_000)), "128.03");

    let mut p = short(after_tp1(None, None));
    p.on_take_profit(1_000);
    // the short's fee breakeven is 127.97 (127.9706, rounded down)
    assert!(p.on_mark(128.20, Some(130.0), 2_000).is_none());
    assert!(p.on_mark(127.97, Some(130.0), 3_000).is_none());
    assert_eq!(stop(p.on_mark(127.96, Some(130.0), 4_000)), "127.97");
}

/// The profit trigger in bps is the same level as the one in percent.
#[test]
fn breakeven_trigger_in_bps() {
    let cfg = |bps| ProtectConfig {
        mode: ProtectMode::AutoBe {
            trigger_pct: 0.0,
            trigger_bps: Some(bps),
            offset_bps: None,
            after_tp1: false,
        },
        cooldown_ms: 3_000,
    };
    let by_bps = long(cfg(80.0)).snapshot();
    let by_pct = long(auto_be(0.8, None)).snapshot();
    assert_eq!(by_bps.trigger_px, by_pct.trigger_px);
    assert_eq!(by_bps.trigger, "profit");
    let mut p = long(cfg(80.0));
    assert!(
        p.on_mark(129.00, None, 1_000).is_none(),
        "the trigger is 129.024"
    );
    assert_eq!(stop(p.on_mark(129.03, None, 2_000)), "128.03");
    // TP1 means nothing to Auto-BE without after_tp1, nor to a trail
    let mut p = long(cfg(80.0));
    p.on_take_profit(1_000);
    assert!(p.on_mark(128.5, None, 2_000).is_none());
    let mut p = long(trail(1.0, 0.5, 20.0));
    p.on_take_profit(1_000);
    assert!(p.on_mark(128.5, None, 2_000).is_none());
    assert_eq!(p.snapshot().badge, "TRAIL ARMED");
}

/// What TP1 did survives a restart of the desk (the memory in the standing store) and an entry
/// that moves because the position was added to.
#[test]
fn a_filled_tp1_survives_a_restart_and_an_added_position() {
    let mut before = long(after_tp1(None, None));
    before.on_take_profit(1_000);
    let memory = before.memory();
    assert!(memory.tp1_filled && memory.triggered);
    let json = serde_json::to_string(&memory).unwrap();
    assert!(json.contains("\"tp1_filled\":true"), "{json}");
    let read: ProtectMemory = serde_json::from_str(&json).unwrap();

    let mut after = long(after_tp1(None, None));
    after.restore(read, 50_000);
    after.on_position(Decimal::from(3), 129.0, 50_100);
    // the fee breakeven of the new entry 129: 129.0297, rounded up
    assert_eq!(stop(after.on_mark(129.5, Some(126.0), 51_000)), "129.03");
    // a memory written before after_tp1 existed reads as "not filled"
    let old: ProtectMemory =
        serde_json::from_str(r#"{"triggered":false,"peak_px":null,"stop_px":null}"#).unwrap();
    assert!(!old.tp1_filled);
}

#[test]
fn added_position_moves_the_levels() {
    // Auto-BE: a higher average entry moves the trigger and the breakeven price up.
    let mut p = long(auto_be(0.8, Some(5.0)));
    let events = p.snapshot().events.len();
    p.on_position(Decimal::TWO, 128.0, 500);
    p.on_position(Decimal::TWO, f64::NAN, 600);
    assert_eq!(
        (p.snapshot().entry_px, p.snapshot().events.len()),
        (128.0, events),
        "same or unreadable entry: nothing changes"
    );
    p.on_position(Decimal::from(4), 130.0, 1_000);
    assert!((p.snapshot().trigger_px.unwrap() - 131.04).abs() < 1e-9);
    assert!(
        p.on_mark(129.50, None, 2_000).is_none(),
        "past the old trigger only"
    );
    assert_eq!(stop(p.on_mark(131.05, None, 3_000)), "130.1");
    // Added to again while that move is in flight: the stop set is short of the new breakeven,
    // so it becomes the floor and the protector keeps watching.
    p.on_position(Decimal::from(6), 132.0, 3_100);
    confirm(&mut p, 3_200);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.stop_px, snapshot.badge),
        ("armed", Some(130.1), "BE ARMED")
    );
    assert!(
        p.on_mark(133.00, Some(130.1), 10_000).is_none(),
        "the new trigger is 133.056"
    );
    assert_eq!(stop(p.on_mark(133.10, Some(130.1), 11_000)), "132.1");
    confirm(&mut p, 11_100);
    p.on_position(Decimal::from(8), 133.0, 12_000);
    assert_eq!(p.snapshot().state, "done", "done stays done");

    // An active trail keeps trailing from its peak; the stop only goes up.
    let mut p = trailing_long();
    p.on_position(Decimal::TWO, 135.0, 1_000);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.entry_px, snapshot.stop_px),
        ("trailing", 135.0, Some(128.65))
    );
    assert!(p.on_mark(129.00, Some(128.65), 5_000).is_none());
    assert_eq!(stop(p.on_mark(130.00, Some(128.65), 6_000)), "129.35");
}

#[test]
fn cancel_ends_it() {
    let mut p = trailing_long();
    p.cancel(5_000);
    p.cancel(6_000);
    p.set_paused(true, 7_000);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.state, snapshot.finished_ms, snapshot.badge),
        ("canceled", Some(5_000), "TRAILING")
    );
    assert!(p.is_finished());
    assert!(p.on_mark(140.0, Some(128.65), 10_000).is_none());
}

#[test]
fn clock_stepping_back_does_not_freeze() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 1_000_000_000)), "128.65");
    confirm(&mut p, 1_000_000_000);
    // The wall clock jumps back by days: the cooldown is 3 s from now, not until the old time.
    assert!(p.on_mark(131.0, Some(128.65), 5_000).is_none());
    assert!(p.on_mark(131.0, Some(128.65), 7_999).is_none());
    assert_eq!(stop(p.on_mark(131.0, Some(128.65), 8_000)), "130.34");
    // Back again with that move unanswered: it times out 30 s from now.
    assert!(p.on_mark(131.0, Some(128.65), 1_000).is_none());
    assert!(p.on_mark(131.0, Some(128.65), 30_999).is_none());
    assert_eq!(p.snapshot().state, "moving");
    assert!(p.on_mark(131.0, Some(128.65), 31_000).is_none());
    assert_eq!(p.snapshot().refused, 1);
    assert_eq!(stop(p.on_mark(131.0, Some(128.65), 34_000)), "130.34");
    // And during a back-off: it lasts its own length (6 s after the second failure).
    refuse(&mut p, 34_000);
    assert!(p.on_mark(131.0, Some(128.65), 100).is_none());
    assert!(p.on_mark(131.0, Some(128.65), 6_099).is_none());
    assert_eq!(stop(p.on_mark(131.0, Some(128.65), 6_100)), "130.34");
}

#[test]
fn garbage_inputs_never_propose() {
    let garbage = [
        f64::NAN,
        f64::INFINITY,
        f64::NEG_INFINITY,
        0.0,
        -0.0,
        -128.0,
        1e300,
        -1e300,
        1e13,
        1e-12,
        f64::MIN_POSITIVE,
    ];
    for bad in garbage {
        assert!(
            PositionProtector::new("X", trail(1.0, 0.5, 20.0), true, bad, 3, FEES, 0).is_err(),
            "entry {bad}"
        );
        // Waiting for the trigger.
        let mut p = long(auto_be(0.8, None));
        assert!(p.on_mark(bad, None, 1_000).is_none(), "mark {bad}");
        assert!(p.on_mark(bad, Some(bad), 2_000).is_none());
        assert_eq!(p.snapshot().state, "armed");
        // Trailing, with a mark that would move the stop if the rest were readable.
        for is_long in [true, false] {
            let mut p = if is_long {
                trailing_long()
            } else {
                short(trail(1.0, 0.5, 20.0))
            };
            let mark = if is_long { 140.0 } else { 120.0 };
            if !is_long {
                assert!(p.on_mark(126.70, None, 0).is_some());
                confirm(&mut p, 0);
            }
            let before = p.snapshot();
            assert!(p.on_mark(bad, None, 10_000).is_none(), "mark {bad}");
            assert!(p.on_mark(bad, Some(128.65), 10_001).is_none(), "mark {bad}");
            assert_eq!(
                p.snapshot().peak_px,
                before.peak_px,
                "mark {bad} is not a peak"
            );
            assert!(
                p.on_mark(mark, Some(bad), 10_002).is_none(),
                "an unreadable armed stop ({bad}) is not 'no stop'"
            );
            p.on_position(
                if is_long { Decimal::ONE } else { -Decimal::ONE },
                bad,
                10_003,
            );
            assert_eq!(p.snapshot().entry_px, 128.0, "entry {bad}");
            let proposal = p
                .on_mark(mark, before.stop_px, 10_004)
                .expect("clean inputs still work");
            assert!(proposal.stop_px.is_finite() && proposal.stop_px > 0.0);
        }
    }
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert!(PositionProtector::new(
            "X",
            auto_be(0.8, None),
            true,
            128.0,
            3,
            ProtectFees {
                entry: bad,
                exit: 0.0
            },
            0
        )
        .is_err());
        assert!(PositionProtector::new(
            "X",
            auto_be(0.8, None),
            true,
            128.0,
            3,
            ProtectFees {
                entry: 0.0,
                exit: bad
            },
            0
        )
        .is_err());
    }
    // Absurd but finite: prices at the edges of the accepted range, any lot size, the largest size.
    for (entry, sz_decimals) in [
        (1e12, 0),
        (1e12, 9),
        (1e-9, 0),
        (1e-9, 40),
        (128.0, u32::MAX),
    ] {
        for is_long in [true, false] {
            for cfg in [
                auto_be(100.0, Some(500.0)),
                auto_be(0.01, None),
                trail(0.01, 50.0, 5.0),
                trail(99.0, 0.05, 500.0),
            ] {
                let Ok(mut p) = PositionProtector::new(
                    "X",
                    cfg,
                    is_long,
                    entry,
                    sz_decimals,
                    ProtectFees {
                        entry: 9.0,
                        exit: -9.0,
                    },
                    u64::MAX,
                ) else {
                    continue;
                };
                for (i, factor) in [1.0, 0.5, 1.999, 1e-3, 1e3, 1.0].into_iter().enumerate() {
                    if let Some(proposal) =
                        p.on_mark(entry * factor, Some(entry), i as u64 * 40_000)
                    {
                        assert!(usable(proposal.stop_px), "{proposal:?}");
                        p.on_move_result(
                            if i % 2 == 0 {
                                Ok(())
                            } else {
                                Err(String::new())
                            },
                            u64::MAX,
                        );
                    }
                    p.on_position(
                        if is_long { Decimal::MAX } else { Decimal::MIN },
                        entry * factor,
                        u64::MAX - i as u64,
                    );
                }
                let snapshot = p.snapshot();
                assert!(
                    snapshot.entry_px.is_finite() && snapshot.trigger_px.is_none_or(f64::is_finite)
                );
            }
        }
    }
}

#[test]
fn config_ranges_and_json() {
    assert!(
        auto_be(0.8, None).validate().is_ok()
            && auto_be(0.01, Some(0.0)).validate().is_ok()
            && auto_be(100.0, Some(500.0)).validate().is_ok()
    );
    assert!(
        trail(1.0, 0.5, 20.0).validate().is_ok()
            && trail(0.01, 0.05, 5.0).validate().is_ok()
            && trail(100.0, 50.0, 500.0).validate().is_ok()
    );
    let refused = [
        (auto_be(0.0, None), "breakeven trigger"),
        (auto_be(100.1, None), "breakeven trigger"),
        (auto_be(f64::NAN, None), "breakeven trigger"),
        (auto_be(0.8, Some(-1.0)), "breakeven offset"),
        (auto_be(0.8, Some(501.0)), "breakeven offset"),
        (auto_be(0.8, Some(f64::NAN)), "breakeven offset"),
        (trail(-0.5, 0.5, 20.0), "trailing activation"),
        (trail(0.005, 0.5, 20.0), "trailing activation"),
        (trail(f64::INFINITY, 0.5, 20.0), "trailing activation"),
        (trail(1.0, 0.04, 20.0), "trailing distance"),
        (trail(1.0, 50.1, 20.0), "trailing distance"),
        (trail(1.0, f64::NAN, 20.0), "trailing distance"),
        (trail(1.0, 0.5, 4.9), "trailing step"),
        (trail(1.0, 0.5, 501.0), "trailing step"),
        (trail(1.0, 0.5, f64::NAN), "trailing step"),
        (
            ProtectConfig {
                mode: ProtectMode::AutoBe {
                    trigger_pct: 0.8,
                    trigger_bps: Some(80.0),
                    offset_bps: None,
                    after_tp1: false,
                },
                cooldown_ms: 3_000,
            },
            "not both",
        ),
        (after_tp1(Some(0.5), None), "between 1 and 10000 bps"),
        (after_tp1(Some(10_001.0), None), "between 1 and 10000 bps"),
        (after_tp1(Some(f64::NAN), None), "between 1 and 10000 bps"),
        (after_tp1(None, Some(600.0)), "breakeven offset"),
    ];
    // TP1 alone needs no profit trigger, and goes with one in bps
    assert!(after_tp1(None, None).validate().is_ok());
    assert!(after_tp1(Some(40.0), Some(5.0)).validate().is_ok());
    for (cfg, what) in refused {
        let err = cfg.validate().unwrap_err();
        assert!(err.contains(what), "{cfg:?}: {err}");
        assert_eq!(
            PositionProtector::new("X", cfg, true, 128.0, 3, FEES, 0).err(),
            Some(err)
        );
    }
    let err = PositionProtector::new("X", auto_be(100.0, None), false, 128.0, 3, FEES, 0)
        .err()
        .unwrap();
    assert!(err.contains("short"), "a short cannot gain 100%: {err}");

    let cfg: ProtectConfig =
        serde_json::from_str(r#"{"mode":"trail","activate_pct":1,"trail_pct":0.5}"#).unwrap();
    assert_eq!(cfg, trail(1.0, 0.5, 20.0), "default step and cooldown");
    let cfg: ProtectConfig =
        serde_json::from_str(r#"{"mode":"auto_be","trigger_pct":0.8,"cooldown_ms":500}"#).unwrap();
    assert_eq!(
        cfg,
        ProtectConfig {
            cooldown_ms: 500,
            ..auto_be(0.8, None)
        }
    );
    assert_eq!(cfg.normalized(), auto_be(0.8, None));
    assert!(
        serde_json::from_str::<ProtectConfig>(r#"{"mode":"martingale","trigger_pct":0.8}"#)
            .is_err()
    );
    // the new fields are left out when unused, so a config saved before them reads the same
    let json = serde_json::to_string(&auto_be(0.8, None)).unwrap();
    assert!(
        !json.contains("after_tp1") && !json.contains("trigger_bps"),
        "{json}"
    );
    let cfg: ProtectConfig =
        serde_json::from_str(r#"{"mode":"auto_be","after_tp1":true,"offset_bps":5}"#).unwrap();
    assert_eq!(cfg, after_tp1(None, Some(5.0)));
    for cfg in [
        auto_be(0.8, Some(5.0)),
        auto_be(0.8, None),
        after_tp1(Some(40.0), None),
        trail(1.0, 0.5, 35.0),
    ] {
        let json = serde_json::to_string(&cfg).unwrap();
        assert_eq!(
            serde_json::from_str::<ProtectConfig>(&json).unwrap(),
            cfg,
            "{json}"
        );
    }
    let snapshot = serde_json::to_value(trailing_long().snapshot()).unwrap();
    assert_eq!(snapshot["config"]["mode"], "trail");
    assert_eq!(
        (
            snapshot["state"].as_str(),
            snapshot["stop_px"].as_f64(),
            snapshot["events"][0]["kind"].as_str()
        ),
        (Some("trailing"), Some(128.65), Some("place"))
    );
}

struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// uniform in [0, 1)
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn chance(&mut self, p: f64) -> bool {
        self.unit() < p
    }
}

/// One random session: marks drifting into profit, a host that confirms, refuses or loses moves,
/// a user who moves or removes the stop, pauses, additions to the position, a clock that
/// sometimes steps back, bad ticks. Every proposal is checked; returns how many there were.
fn random_session(seed: u64, is_long: bool, cfg: ProtectConfig) -> u32 {
    const SZ_DECIMALS: u32 = 3;
    let mut rng = SplitMix64(seed);
    let mut p =
        PositionProtector::new("xyz:NVDA", cfg, is_long, 128.0, SZ_DECIMALS, FEES, 0).unwrap();
    let trailing = matches!(cfg.mode, ProtectMode::Trail { .. });
    let toward_profit = if is_long { 1.0 } else { -1.0 };
    let tighter = |a: f64, b: f64| if is_long { a.max(b) } else { a.min(b) };
    let beyond = |a: f64, b: f64| if is_long { a > b } else { a < b };
    let (mut now, mut mark) = (0u64, 128.0f64);
    // the stop on the exchange as the host reports it, and the tightest one confirmed to the protector
    let (mut armed, mut confirmed): (Option<f64>, Option<f64>) = (None, None);
    // the unanswered proposal and the last one, with their times as a stepping clock leaves them
    let mut in_flight: Option<(f64, u64)> = None;
    let mut last: Option<(f64, u64)> = None;
    let mut best_proposed: Option<f64> = None;
    let (mut paused, mut proposals) = (false, 0);
    for step in 0..2_000 {
        if rng.chance(0.01) {
            now = now.saturating_sub(rng.next() % 120_000);
        } else {
            now += rng.next() % 4_000;
        }
        for (_, at) in in_flight.iter_mut().chain(last.iter_mut()) {
            *at = (*at).min(now);
        }
        if in_flight.is_some_and(|(_, sent)| now - sent >= ANSWER_TIMEOUT_MS) {
            in_flight = None;
        }
        match rng.next() % 40 {
            0 => {
                paused = !paused;
                p.set_paused(paused, now);
            }
            1 => armed = None,
            2 | 3 => {
                armed = Some(
                    ((mark * (1.0 - toward_profit * rng.unit() * 0.03)) * 100.0).round() / 100.0,
                )
            }
            4 => p.on_position(
                Decimal::from(step + 1) * Decimal::from(if is_long { 1 } else { -1 }),
                128.0 * (0.99 + rng.unit() * 0.02),
                now,
            ),
            _ => {}
        }
        if let Some((stop_px, _)) = in_flight.filter(|_| rng.chance(0.5)) {
            in_flight = None;
            if rng.chance(0.7) {
                armed = Some(stop_px);
                confirmed = Some(confirmed.map_or(stop_px, |c| tighter(c, stop_px)));
                p.on_move_result(Ok(()), now);
            } else {
                p.on_move_result(Err("refused".into()), now);
            }
        }
        mark = (mark * (1.0 + toward_profit * (rng.unit() - 0.48) * 0.004)).clamp(64.0, 256.0);
        let bad_mark = rng
            .chance(0.02)
            .then(|| [f64::NAN, 0.0, -1.0, f64::INFINITY, 1e300][(rng.next() % 5) as usize]);
        let bad_stop = rng.chance(0.02);
        let Some(proposal) = p.on_mark(
            bad_mark.unwrap_or(mark),
            if bad_stop { Some(f64::NAN) } else { armed },
            now,
        ) else {
            continue;
        };
        let stop_px = proposal.stop_px;
        let context = format!("seed {seed} step {step} long {is_long}: {proposal:?}, mark {mark}, armed {armed:?}, confirmed {confirmed:?}");
        proposals += 1;
        assert!(
            bad_mark.is_none() && !bad_stop && !paused && !p.is_finished(),
            "{context}"
        );
        assert!(
            is_valid_px(dec(stop_px), SZ_DECIMALS),
            "on the tick grid: {context}"
        );
        // only ever tighter
        assert!(
            armed.is_none_or(|a| beyond(stop_px, a)),
            "looser than the armed stop: {context}"
        );
        assert!(
            confirmed.is_none_or(|c| beyond(stop_px, c)),
            "looser than its own stop: {context}"
        );
        assert!(
            !trailing || best_proposed.is_none_or(|b| !beyond(b, stop_px)),
            "behind an earlier proposal {best_proposed:?}: {context}"
        );
        // at least a tick short of the mark
        let tick = tick_at(dec(stop_px), SZ_DECIMALS);
        assert!(
            if is_long {
                dec(stop_px) + tick <= dec(mark)
            } else {
                dec(stop_px) - tick >= dec(mark)
            },
            "at or past the mark: {context}"
        );
        // one in flight, and the pace
        assert!(
            in_flight.is_none(),
            "a second move while {in_flight:?} is unanswered: {context}"
        );
        assert!(
            last.is_none_or(|(_, at)| now - at >= MIN_COOLDOWN_MS),
            "too soon after {last:?} at {now}: {context}"
        );
        in_flight = Some((stop_px, now));
        last = in_flight;
        best_proposed = Some(best_proposed.map_or(stop_px, |b| tighter(b, stop_px)));
    }
    p.on_position(Decimal::ZERO, 0.0, now);
    assert!(p.on_mark(mark, armed, now + 100_000).is_none());
    assert!(
        matches!(p.snapshot().state, "closed" | "done"),
        "{}",
        p.snapshot().state
    );
    proposals
}

/// `FUZZ_SCALE=50` runs fifty times as many sessions (the same switch as the other fuzzers).
#[test]
fn random_sessions_keep_the_invariants() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1);
    for cfg in [
        trail(0.5, 0.4, 10.0),
        trail(0.2, 1.5, 5.0),
        auto_be(0.5, None),
        auto_be(0.3, Some(40.0)),
    ] {
        for is_long in [true, false] {
            let proposals: u32 = (0..40 * scale)
                .map(|seed| random_session(seed * 7919 + 1, is_long, cfg))
                .sum();
            let enough = if matches!(cfg.mode, ProtectMode::Trail { .. }) {
                400
            } else {
                40
            };
            assert!(
                proposals >= enough,
                "{cfg:?} long {is_long}: only {proposals} proposals checked"
            );
        }
    }
}

/// The snapshot shows the mark the protector acts on, so the user can tell it from the book's
/// middle. A stale mark (paused) is not taken.
#[test]
fn snapshot_shows_the_last_mark_seen() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(p.snapshot().mark_px, None);
    assert!(p.on_mark(128.40, None, 1_000).is_none());
    assert_eq!(p.snapshot().mark_px, Some(128.40));
    p.set_paused(true, 2_000);
    assert!(p.on_mark(140.0, None, 2_500).is_none());
    assert_eq!(p.snapshot().mark_px, Some(128.40));
}

/// The answer to a move that timed out arrives after the next move went out: it is not taken
/// for the newer one.
#[test]
fn late_answer_is_not_misattributed() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 1_000)), "128.65");
    // no answer for 30 s; the market runs on, and after the back-off a second move goes out
    assert!(p.on_mark(131.0, None, 31_000).is_none());
    assert_eq!(stop(p.on_mark(131.0, None, 34_000)), "130.34");
    // only now the host reports the first move (128.65) as done
    p.on_move_result_for(128.65, Ok(()), 34_100);
    let snapshot = p.snapshot();
    assert_eq!(
        (snapshot.stop_px, snapshot.moves, snapshot.state),
        (None, 0, "moving"),
        "the move in flight is 130.34, not 128.65"
    );
    // the answer for the move in flight does count
    p.on_move_result_for(130.34, Ok(()), 34_200);
    assert_eq!(
        (p.snapshot().stop_px, p.snapshot().moves),
        (Some(130.34), 1)
    );
}

/// No stop rests and the mark is back under the level the trail asks for: nothing is placed
/// there (it would fire at once), and the snapshot says what is waited for.
#[test]
fn trail_without_stop_says_why() {
    let mut p = long(trail(1.0, 0.5, 20.0));
    assert_eq!(stop(p.on_mark(129.30, None, 1_000)), "128.65");
    refuse(&mut p, 1_050);
    // the market drops through the level before the next try
    assert!(p.on_mark(128.50, None, 5_000).is_none());
    assert!(
        p.snapshot()
            .message
            .contains("waiting for the mark to clear the trailing stop at 128.65"),
        "{}",
        p.snapshot().message
    );
    // clear of it again: the stop goes out, never lower than first asked
    assert_eq!(stop(p.on_mark(129.30, None, 6_000)), "128.65");
}

#[path = "position_protector_review_tests.rs"]
mod review;
