// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn the_chance_grows_with_the_horizon_and_falls_with_the_queue() {
    let model = Model {
        a: 0.0,
        bh: 1.0,
        be: 1.0,
        bd: 1.0,
    };
    // 10 ahead, 1 a second: 10 s to the front, 11 s with the order's own 1
    let at = |ahead: f64, own: f64, trade_rate: f64, cancel_rate: f64| Inputs {
        ahead,
        own,
        trade_rate,
        cancel_rate,
        ..Inputs::default()
    };
    let f = forecast(at(10.0, 1.0, 1.0, 0.0), &model);
    assert!(close(f.expected_s.unwrap(), 11.0));
    assert!(f.p10 < f.p30 && f.p30 < f.p60);
    // a = 0: the horizon that equals the expected time is a coin toss
    assert!(close(model.chance(11.0, 11.0, 0.0, None), 0.5));
    assert!((f.median_s.unwrap() - 11.0).abs() < 1e-3);
    let longer = forecast(at(100.0, 1.0, 1.0, 0.0), &model);
    assert!(longer.p30 < f.p30);
    // every chance is a probability
    for p in [f.p10, f.p30, f.p60, longer.p10, longer.p60] {
        assert!((0.0..=1.0).contains(&p));
    }
}

#[test]
fn cancellations_ahead_shorten_the_wait() {
    let plain = expected_fill_s(100.0, 0.0, 1.0, 0.0);
    let with_cancels = expected_fill_s(100.0, 0.0, 1.0, 0.05);
    assert!(close(plain, 100.0));
    // ln(1 + 0.05 * 100) / 0.05 = 35.8...
    assert!((with_cancels - (6.0f64).ln() / 0.05).abs() < 1e-9);
    assert!(with_cancels < plain);
}

#[test]
fn a_fill_is_no_likelier_than_a_trade_against_the_side() {
    // nothing ahead, a tiny order: the fitted curve alone calls it all but sure within 30 s
    let quick = |event_rate: Option<f64>| {
        forecast(
            Inputs {
                ahead: 0.0,
                own: 0.01,
                trade_rate: 0.5,
                cancel_rate: 0.0,
                event_rate,
                ..Inputs::default()
            },
            &Model::FITTED,
        )
    };
    let free = quick(None);
    assert!(free.p30 > 0.9, "{free:?}");
    // a busy tape (five trading moments a second) changes nothing
    let busy = quick(Some(5.0));
    assert!((busy.p30 - free.p30).abs() < 1e-9 && busy.median_s == free.median_s);
    // one trade a minute: 15% within 10 s, 39% within 30 s, 63% within the minute, and half
    // of such orders wait 42 s or more
    let slow = quick(Some(1.0 / 60.0));
    for (got, want) in [(slow.p10, 0.1535), (slow.p30, 0.3935), (slow.p60, 0.6321)] {
        assert!((got - want).abs() < 1e-3, "{slow:?}");
    }
    assert!((slow.median_s.unwrap() - 41.59).abs() < 0.01, "{slow:?}");
    // no trades at all: no fill, whatever the sizes say
    let dead = quick(Some(0.0));
    assert_eq!((dead.p10, dead.p60, dead.median_s), (0.0, 0.0, None));
    assert_eq!(no_trade_cap(None, 30.0), 1.0);
    assert_eq!(no_trade_cap(Some(f64::NAN), 30.0), 0.0);
    assert_eq!(no_trade_median_s(None), Some(0.0));
}

#[test]
fn the_meter_counts_the_moments_of_trading_not_the_prints() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((100.0, 5.0)), Some((100.1, 5.0)));
    // ten prints of one sweep, then one print a second for nine seconds: all sells
    for _ in 0..10 {
        meter.on_trade(1_000, 100.0, 0.1, false);
    }
    for second in 2..=10 {
        meter.on_trade(second * 1_000, 100.0, 0.1, false);
    }
    // ten moments in ten seconds for a buy order, none for a sell order
    assert!((meter.event_rate(true, 10_000) - 1.0).abs() < 1e-9);
    assert_eq!(meter.event_rate(false, 10_000), 0.0);
    assert!((meter.trade_rate(true, 10_000) - 0.19).abs() < 1e-9);
}

#[test]
fn nobody_trading_means_no_fill_is_expected() {
    let f = forecast(
        Inputs {
            ahead: 5.0,
            own: 1.0,
            trade_rate: 0.0,
            cancel_rate: 0.2,
            ..Inputs::default()
        },
        &Model::FITTED,
    );
    assert_eq!(f.expected_s, None);
    assert_eq!(f.median_s, None);
    assert_eq!((f.p10, f.p30, f.p60), (0.0, 0.0, 0.0));
    // and an order with nothing ahead and no size left is as good as filled
    // nothing to wait for: as sure as the model ever is
    let sure = Model::FITTED.chance(10.0, 0.0, 0.0, None);
    assert!(sure > Model::FITTED.chance(10.0, 5.0, 0.0, None) && sure <= 1.0);
}

#[test]
fn the_meter_counts_takers_against_the_side_of_the_order() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((100.0, 50.0)), Some((101.0, 40.0)));
    // sellers hit the bid: 3 in all; a buyer lifts the ask: 7
    meter.on_trade(1_000, 100.0, 1.0, false);
    meter.on_trade(2_000, 100.0, 2.0, false);
    meter.on_trade(3_000, 101.0, 7.0, true);
    meter.on_book(10_000, Some((100.0, 47.0)), Some((101.0, 33.0)));
    assert!(meter.is_warm(10_000));
    // a buy order rests on the bids and is filled by sellers: 3 over 10 s
    assert!(close(meter.trade_rate(true, 10_000), 0.3));
    assert!(close(meter.trade_rate(false, 10_000), 0.7));
    // the levels shrank by exactly what traded: no cancellation
    assert!(close(meter.cancel_rate(true, 10_000), 0.0));
    assert!(close(meter.cancel_rate(false, 10_000), 0.0));
}

#[test]
fn size_that_left_a_level_without_a_print_is_a_cancellation() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((100.0, 50.0)), Some((101.0, 40.0)));
    meter.on_trade(1_000, 100.0, 5.0, false);
    // the bid lost 15: 5 traded, 10 of 50 canceled; the ask grew
    meter.on_book(10_000, Some((100.0, 35.0)), Some((101.0, 45.0)));
    assert!(close(meter.cancel_rate(true, 10_000), 0.2 / 10.0));
    assert!(close(meter.cancel_rate(false, 10_000), 0.0));
    // a new best price says nothing of cancellations at the old one
    meter.on_book(11_000, Some((99.5, 10.0)), Some((101.0, 45.0)));
    assert!(close(meter.cancel_rate(true, 11_000), 0.2 / 11.0));
}

#[test]
fn old_prints_leave_the_window() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((100.0, 50.0)), Some((101.0, 40.0)));
    meter.on_trade(1_000, 100.0, 6.0, false);
    assert!(meter.trade_rate(true, 30_000) > 0.0);
    meter.on_book(70_000, Some((100.0, 50.0)), Some((101.0, 40.0)));
    assert!(close(meter.trade_rate(true, 70_000), 0.0));
}

#[test]
fn a_young_meter_gives_no_forecast() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((100.0, 50.0)), Some((101.0, 40.0)));
    meter.on_trade(500, 100.0, 1.0, false);
    assert!(meter
        .forecast(true, 10.0, 1.0, 0.0, 1_000, &Model::FITTED)
        .is_none());
    assert!(meter
        .forecast(true, 10.0, 1.0, 0.0, FLOW_WARMUP_MS, &Model::FITTED)
        .is_some());
}

#[test]
fn the_drift_is_the_move_of_the_mid_per_second() {
    let mut meter = FlowMeter::new();
    meter.on_book(0, Some((99.5, 1.0)), Some((100.5, 1.0)));
    assert_eq!(meter.drift_bps_per_s(0), None);
    // the mid goes from 100 to 100.1 in 10 s: 10 bps, 1 bps a second
    meter.on_book(10_000, Some((99.6, 1.0)), Some((100.6, 1.0)));
    assert!((meter.drift_bps_per_s(10_000).unwrap() - 1.0).abs() < 1e-9);
}

#[test]
fn an_order_behind_the_best_price_is_less_likely_the_further_and_the_calmer() {
    let model = Model {
        a: 1.0,
        bh: 0.5,
        be: 0.5,
        bd: 1.0,
    };
    let at_touch = model.chance(30.0, 5.0, 0.0, Some(0.5));
    let near = model.chance(30.0, 5.0, 1.0, Some(0.5));
    let far = model.chance(30.0, 5.0, 5.0, Some(0.5));
    assert!(at_touch > near && near > far);
    // the same distance is nearer on a market that moves more, and nearer over a longer horizon
    assert!(model.chance(30.0, 5.0, 5.0, Some(2.0)) > far);
    assert!(model.chance(60.0, 5.0, 5.0, Some(0.5)) > far);
    // a mid that was not seen to move: the distance counts in full
    assert!(model.chance(30.0, 5.0, 5.0, None) <= far);
    assert!(model.chance(30.0, 5.0, 5.0, Some(0.0)) <= far);
    // the median is where the chance crosses one half
    let median = model.median_s(5.0, 1.0, Some(0.5)).unwrap();
    assert!((model.chance(median, 5.0, 1.0, Some(0.5)) - 0.5).abs() < 1e-3);
    assert_eq!(model.median_s(f64::INFINITY, 0.0, None), None);
}

#[test]
fn the_moves_of_the_mid_are_measured_per_second() {
    let mut meter = FlowMeter::new();
    assert_eq!(meter.vol_bps(0), None);
    // the mid steps 1 bps up or down every 250 ms: 4 squared bps a second, 2 bps per root second
    let mut mid = 10_000.0;
    for i in 0..=40u64 {
        mid += if i % 2 == 0 { 1.0 } else { -1.0 };
        meter.on_book(i * 250, Some((mid - 0.5, 5.0)), Some((mid + 0.5, 5.0)));
    }
    let vol = meter.vol_bps(10_000).unwrap();
    assert!((vol - 2.0).abs() < 0.01, "{vol}");
}

#[test]
fn prints_at_the_price_eat_the_queue_ahead() {
    let mut pos = QueuePos::new(true, 100.0, 10.0, 0);
    assert!(close(pos.ahead, 10.0));
    // a buyer's print is the other side's business; so is a print at another price
    pos.on_trade(100.0, 4.0, true, 1.0);
    pos.on_trade(99.5, 4.0, false, 1.0);
    assert!(close(pos.ahead, 10.0));
    pos.on_trade(100.0, 4.0, false, 1.0);
    assert!(close(pos.ahead, 6.0));
    // a print larger than the queue ahead: the rest is the order's fill, then the size behind
    pos.on_level(6.0 + 5.0);
    assert!(close(pos.behind, 5.0));
    pos.on_trade(100.0, 9.0, false, 1.0);
    assert!(close(pos.ahead, 0.0));
    assert!(close(pos.behind, 3.0));
}

#[test]
fn cancellations_are_split_in_proportion() {
    let mut pos = QueuePos::new(false, 101.0, 30.0, 0);
    // 10 joined behind
    pos.on_level(40.0);
    assert!(close(pos.ahead, 30.0) && close(pos.behind, 10.0));
    // 8 canceled: 6 of them ahead (30 of 40), 2 behind
    pos.on_level(32.0);
    assert!(close(pos.ahead, 24.0) && close(pos.behind, 8.0));
    // more canceled than stands behind: the rest must have been ahead
    let mut pos = QueuePos::new(true, 100.0, 9.0, 0);
    pos.on_level(10.0);
    pos.on_level(2.0);
    assert!(close(pos.ahead + pos.behind, 2.0));
    assert!(pos.ahead >= 0.0 && pos.behind >= 0.0);
    // an unreadable level changes nothing
    pos.on_level(f64::NAN);
    assert!(close(pos.ahead + pos.behind, 2.0));
}

#[test]
fn a_fast_tape_costs_the_meter_no_more_memory_than_a_quiet_one() {
    let mut meter = FlowMeter::new();
    // 200,000 prints and as many book updates in two minutes: 0.6 ms apart
    let at = |i: u64| 1_000 + i * 600 / 1_000;
    for i in 0..200_000u64 {
        meter.on_trade(at(i), 100.0, 1.0, i % 2 == 0);
        meter.on_book(
            at(i),
            Some((99.9, 50.0 - (i % 7) as f64)),
            Some((100.0, 50.0 - (i % 5) as f64)),
        );
    }
    let held = meter.prints.iter().map(VecDeque::len).sum::<usize>()
        + meter.cancels.iter().map(VecDeque::len).sum::<usize>()
        + meter.mids.len();
    let most =
        (FLOW_WINDOW_MS / SLOT_MS + 2) as usize * 4 + (FLOW_WINDOW_MS / MID_STEP_MS + 2) as usize;
    assert!(held <= most, "{held} readings held, at most {most}");
    // and the speeds are the tape's: every other print is a seller's, one each 1.2 ms
    let now = at(200_000);
    let sellers = meter.trade_rate(true, now);
    assert!((sellers / (1_000.0 / 1.2) - 1.0).abs() < 0.01, "{sellers}");
    assert!(meter.cancel_rate(true, now) > 0.0);
}
