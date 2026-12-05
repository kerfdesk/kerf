use super::*;

const T0: u64 = 1_800_000_000_000; // a moment well inside a UTC day
const MIN: u64 = 60_000;

fn hard() -> TiltConfig {
    TiltConfig {
        mode: TiltMode::Hard,
        ..TiltConfig::default()
    }
}

fn fill<'a>(
    coin: &'a str,
    is_buy: bool,
    sz: f64,
    px: f64,
    realized: f64,
    fees: f64,
    t: u64,
) -> TiltFill<'a> {
    TiltFill {
        coin,
        is_buy,
        sz,
        px,
        realized: Some(realized),
        fees,
        t_ms: t,
    }
}

/// A round trip on `coin`: buy `sz` at `px`, sell it all with `pnl` realized, $0.01 fee a side.
fn round_trip(tilt: &mut Tilt, coin: &str, sz: f64, px: f64, pnl: f64, t: u64) -> Vec<TiltEvent> {
    let mut events = tilt.on_fill(&fill(coin, true, sz, px, 0.0, 0.01, t), t);
    events.extend(tilt.on_fill(&fill(coin, false, sz, px, pnl, 0.01, t + 1), t + 1));
    events
}

#[test]
fn off_by_default_and_nothing_is_ever_refused_while_off() {
    let mut tilt = Tilt::new(TiltConfig::default(), TiltState::default());
    assert_eq!(tilt.config().mode, TiltMode::Off);
    tilt.on_tick(T0, Some(1_000.0));
    for i in 0..10 {
        round_trip(&mut tilt, "ETH", 1.0, 3_000.0, -500.0, T0 + i * 10);
    }
    assert_eq!(tilt.check_entry(Some(1e9), T0 + 200), Verdict::Allow);
    let view = tilt.view(T0 + 200);
    assert!(view.lock.is_none());
    // the day is still counted, so switching the guard on later starts from the truth
    assert_eq!(view.day.trades, 10);
    assert_eq!(view.day.losses, 10);
    assert!(
        (view.day.net_usd + 5_000.2).abs() < 1e-6,
        "{}",
        view.day.net_usd
    );
}

#[test]
fn a_losing_streak_starts_the_cooldown_and_closing_is_never_asked() {
    let mut config = hard();
    config.max_consecutive_losses = Some(3);
    config.cooldown_min = 15;
    let mut tilt = Tilt::new(config, TiltState::default());
    tilt.on_tick(T0, Some(1_000.0));
    assert!(round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -0.5, T0 + 1_000).is_empty());
    assert!(round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -0.5, T0 + 2_000).is_empty());
    assert_eq!(tilt.check_entry(Some(30.0), T0 + 2_500), Verdict::Allow);
    let events = round_trip(&mut tilt, "SOL", 0.2, 150.0, -0.2, T0 + 3_000);
    let lock = match events.as_slice() {
        [TiltEvent::Locked(lock)] => lock.clone(),
        other => panic!("one lock expected: {other:?}"),
    };
    assert_eq!(lock.kind, LockKind::LossStreak);
    assert_eq!(lock.reason, "3 losing trades in a row");
    assert_eq!(lock.until_ms - lock.since_ms, 15 * MIN);
    // new entries are refused, with the time left and the way out
    let refused = match tilt.check_entry(Some(30.0), T0 + 3_001 + 5 * MIN) {
        Verdict::Refuse(message) => message,
        other => panic!("{other:?}"),
    };
    assert!(refused.contains("locked for 10:00 more"), "{refused}");
    assert!(refused.contains("3 losing trades in a row"), "{refused}");
    assert!(refused.contains("FLATTEN ALL stay available"), "{refused}");
    let view = tilt.view(T0 + 3_001 + 5 * MIN);
    assert_eq!(view.blocked, 1);
    assert_eq!(view.lock.as_ref().unwrap().left_ms, 10 * MIN);
    assert!(view.lock.as_ref().unwrap().enforced);
    // a fill that closes a position while locked is taken as any other (the guard has no say in it)
    tilt.on_fill(
        &fill("BTC", true, 0.001, 60_000.0, 0.0, 0.01, T0 + 4_000),
        T0 + 4_000,
    );
    // the lock ends by itself, and the streak starts over
    let events = tilt.on_tick(lock.until_ms, None);
    assert_eq!(events, vec![TiltEvent::Unlocked(LockKind::LossStreak)]);
    assert_eq!(tilt.check_entry(Some(30.0), lock.until_ms), Verdict::Allow);
    assert_eq!(tilt.view(lock.until_ms).streak.losses, 0);
    assert_eq!(tilt.view(lock.until_ms).blocked, 0);
}

#[test]
fn a_win_ends_the_streak_and_a_scratch_trade_does_not_count() {
    let mut config = hard();
    config.max_consecutive_losses = Some(2);
    let mut tilt = Tilt::new(config, TiltState::default());
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -0.5, T0);
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, 5.0, T0 + 10);
    assert_eq!(tilt.view(T0 + 20).streak.losses, 0);
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -0.5, T0 + 30);
    // exactly zero after fees: neither a win nor a loss
    let mut events = tilt.on_fill(
        &fill("ETH", true, 0.01, 3_000.0, 0.0, 0.0, T0 + 40),
        T0 + 40,
    );
    events.extend(tilt.on_fill(
        &fill("ETH", false, 0.01, 3_000.0, 0.0, 0.0, T0 + 41),
        T0 + 41,
    ));
    assert!(events.is_empty());
    assert_eq!(tilt.view(T0 + 50).streak.losses, 1);
    assert!(tilt.view(T0 + 50).lock.is_none());
}

#[test]
fn the_daily_limit_locks_until_the_day_ends() {
    let mut config = hard();
    config.daily_max_loss_usd = Some(50.0);
    config.daily_max_loss_pct = Some(2.0);
    let mut tilt = Tilt::new(config, TiltState::default());
    // 2 % of $1,000 = $20: the smaller of the two limits is in force
    tilt.on_tick(T0, Some(1_000.0));
    assert_eq!(tilt.view(T0).day.limit_usd, Some(20.0));
    assert!(round_trip(&mut tilt, "ETH", 0.1, 3_000.0, -12.0, T0 + 1_000).is_empty());
    let events = round_trip(&mut tilt, "ETH", 0.1, 3_000.0, -9.0, T0 + 2_000);
    let lock = match events.as_slice() {
        [TiltEvent::Locked(lock)] => lock.clone(),
        other => panic!("{other:?}"),
    };
    assert_eq!(lock.kind, LockKind::DailyLoss);
    assert!(lock.reason.contains("down $21.04"), "{}", lock.reason);
    assert!(lock.reason.contains("limit of $20.00"), "{}", lock.reason);
    let view = tilt.view(T0 + 3_000);
    assert_eq!(lock.until_ms, view.day.ends_ms);
    assert_eq!(lock.until_ms % 86_400_000, 0, "the day starts at 00:00 UTC");
    assert!(matches!(
        tilt.check_entry(None, T0 + 3_000),
        Verdict::Refuse(_)
    ));
    // the next day: unlocked, the figures start over, the equity is read again
    let mut events = tilt.on_tick(lock.until_ms, Some(979.0));
    events.sort_by_key(|e| matches!(e, TiltEvent::Unlocked(_)));
    assert_eq!(
        events,
        vec![
            TiltEvent::DayRolled,
            TiltEvent::Unlocked(LockKind::DailyLoss)
        ]
    );
    let view = tilt.view(lock.until_ms);
    assert_eq!(view.day.net_usd, 0.0);
    assert_eq!(view.day.trades, 0);
    assert_eq!(view.day.start_equity, Some(979.0));
    assert_eq!(tilt.check_entry(Some(100.0), lock.until_ms), Verdict::Allow);
}

#[test]
fn the_day_can_start_at_another_hour() {
    let mut config = hard();
    config.daily_max_loss_usd = Some(10.0);
    config.day_start_utc_hour = 8;
    let mut tilt = Tilt::new(config, TiltState::default());
    tilt.on_tick(T0, None);
    let view = tilt.view(T0);
    assert_eq!(view.day.start_ms % 86_400_000, 8 * 3_600_000);
    assert!(view.day.start_ms <= T0 && T0 < view.day.ends_ms);
    assert_eq!(view.day.ends_ms - view.day.start_ms, 86_400_000);
}

#[test]
fn an_entry_much_larger_than_the_trade_that_just_lost_is_held_back() {
    let mut config = hard();
    config.revenge_multiplier = Some(2.0);
    config.revenge_window_min = 30;
    let mut tilt = Tilt::new(config, TiltState::default());
    // a win leaves no limit
    round_trip(&mut tilt, "ETH", 0.1, 3_000.0, 4.0, T0);
    assert_eq!(tilt.check_entry(Some(5_000.0), T0 + 10), Verdict::Allow);
    // a $300 trade loses: for 30 minutes nothing above $600 goes out
    round_trip(&mut tilt, "ETH", 0.1, 3_000.0, -4.0, T0 + 1_000);
    assert_eq!(tilt.check_entry(Some(600.0), T0 + 2_000), Verdict::Allow);
    let refused = match tilt.check_entry(Some(601.0), T0 + 1_001 + 10 * MIN) {
        Verdict::Refuse(message) => message,
        other => panic!("{other:?}"),
    };
    assert!(refused.contains("$601.00, above $600.00"), "{refused}");
    assert!(refused.contains("2x the $300.00 trade on ETH"), "{refused}");
    assert!(refused.contains("20:00 more"), "{refused}");
    let view = tilt.view(T0 + 2_000);
    assert!(view.revenge.active);
    assert_eq!(view.revenge.max_entry_usd, Some(600.0));
    assert!(view.lock.is_none(), "a size limit is not a lock");
    // a size the caller cannot name is not guessed at
    assert_eq!(tilt.check_entry(None, T0 + 2_000), Verdict::Allow);
    // after the window the limit is gone
    assert_eq!(
        tilt.check_entry(Some(9_000.0), T0 + 1_001 + 30 * MIN),
        Verdict::Allow
    );
    assert!(!tilt.view(T0 + 1_001 + 30 * MIN).revenge.active);
}

#[test]
fn soft_mode_warns_and_refuses_nothing() {
    let mut config = hard();
    config.mode = TiltMode::Soft;
    config.max_consecutive_losses = Some(1);
    let mut tilt = Tilt::new(config, TiltState::default());
    let events = round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -1.0, T0);
    assert!(matches!(events.as_slice(), [TiltEvent::Locked(_)]));
    let view = tilt.view(T0 + 10);
    assert!(!view.lock.as_ref().unwrap().enforced);
    assert!(matches!(
        tilt.check_entry(Some(30.0), T0 + 10),
        Verdict::Warn(_)
    ));
    assert_eq!(tilt.view(T0 + 20).blocked, 0);
}

#[test]
fn a_flip_closes_one_trade_and_opens_the_next() {
    let mut config = hard();
    config.max_consecutive_losses = Some(5);
    let mut tilt = Tilt::new(config, TiltState::default());
    tilt.on_fill(&fill("ETH", true, 1.0, 3_000.0, 0.0, 1.0, T0), T0);
    // sells 3: closes the long of 1 at a loss and opens a short of 2
    tilt.on_fill(
        &fill("ETH", false, 3.0, 2_990.0, -10.0, 3.0, T0 + 1),
        T0 + 1,
    );
    let view = tilt.view(T0 + 2);
    assert_eq!(view.day.trades, 1);
    assert_eq!(view.streak.losses, 1);
    // the short of 2 closes in profit: the streak ends
    tilt.on_fill(&fill("ETH", true, 2.0, 2_950.0, 80.0, 2.0, T0 + 3), T0 + 3);
    let view = tilt.view(T0 + 4);
    assert_eq!(view.day.trades, 2);
    assert_eq!(view.day.wins, 1);
    assert_eq!(view.streak.losses, 0);
    assert!(
        (view.day.net_usd - 64.0).abs() < 1e-9,
        "{}",
        view.day.net_usd
    );
}

#[test]
fn a_running_hard_lock_can_be_tightened_but_not_loosened() {
    let mut config = hard();
    config.max_consecutive_losses = Some(1);
    config.cooldown_min = 30;
    let mut tilt = Tilt::new(config.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -1.0, T0);
    assert!(tilt.view(T0 + 10).lock.is_some());
    for loosen in [
        TiltConfig {
            mode: TiltMode::Off,
            ..config.clone()
        },
        TiltConfig {
            mode: TiltMode::Soft,
            ..config.clone()
        },
        TiltConfig {
            max_consecutive_losses: Some(2),
            ..config.clone()
        },
        TiltConfig {
            max_consecutive_losses: None,
            ..config.clone()
        },
        TiltConfig {
            cooldown_min: 5,
            ..config.clone()
        },
        TiltConfig {
            day_start_utc_hour: 3,
            ..config.clone()
        },
    ] {
        let refused = tilt.set_config(loosen.clone(), T0 + 10).unwrap_err();
        assert!(
            refused.contains("can be tightened, not loosened"),
            "{loosen:?}: {refused}"
        );
    }
    assert!(tilt.view(T0 + 20).lock.is_some());
    // tighter is taken at once
    let tighter = TiltConfig {
        daily_max_loss_usd: Some(25.0),
        cooldown_min: 60,
        ..config.clone()
    };
    tilt.set_config(tighter, T0 + 30).unwrap();
    // after the lock anything goes again
    let end = tilt.view(T0 + 30).lock.unwrap().until_ms;
    tilt.on_tick(end, None);
    tilt.set_config(TiltConfig::default(), end + 1).unwrap();
    assert_eq!(tilt.config().mode, TiltMode::Off);
}

/// Found by the desk's fuzzer: a soft guard locked on its daily limit, the settings were then
/// changed to a hard guard without that limit, and the soft lock stayed and was enforced.
#[test]
fn a_lock_does_not_outlive_the_limit_that_made_it() {
    let soft = TiltConfig {
        mode: TiltMode::Soft,
        daily_max_loss_usd: Some(10.0),
        ..TiltConfig::default()
    };
    let mut tilt = Tilt::new(soft.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.1, 3_000.0, -25.0, T0);
    assert!(tilt.view(T0 + 10).lock.is_some());
    assert!(matches!(tilt.check_entry(None, T0 + 10), Verdict::Warn(_)));
    // hard, but with no daily limit: nothing to lock on
    let events = tilt
        .set_config(
            TiltConfig {
                mode: TiltMode::Hard,
                max_consecutive_losses: Some(5),
                ..TiltConfig::default()
            },
            T0 + 20,
        )
        .unwrap();
    assert_eq!(events, vec![TiltEvent::Unlocked(LockKind::DailyLoss)]);
    assert!(tilt.view(T0 + 30).lock.is_none());
    assert_eq!(tilt.check_entry(Some(100.0), T0 + 30), Verdict::Allow);

    // the other way: soft with the limit, then hard with the same limit - the lock holds, is
    // enforced now, began when it began and is not announced again
    let mut tilt = Tilt::new(soft.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.1, 3_000.0, -25.0, T0);
    let since = tilt.view(T0 + 10).lock.unwrap().since_ms;
    let events = tilt
        .set_config(
            TiltConfig {
                mode: TiltMode::Hard,
                ..soft.clone()
            },
            T0 + 5_000,
        )
        .unwrap();
    assert!(events.is_empty(), "{events:?}");
    let lock = tilt.view(T0 + 5_010).lock.unwrap();
    assert!(lock.enforced);
    assert_eq!(lock.since_ms, since);
    assert!(matches!(
        tilt.check_entry(None, T0 + 5_010),
        Verdict::Refuse(_)
    ));

    // a soft streak lock under a shorter cooldown that has already passed ends at once
    let streak = TiltConfig {
        mode: TiltMode::Soft,
        max_consecutive_losses: Some(1),
        cooldown_min: 30,
        ..TiltConfig::default()
    };
    let mut tilt = Tilt::new(streak.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -1.0, T0);
    assert!(tilt.view(T0 + 10).lock.is_some());
    let later = T0 + 10 * MIN;
    let events = tilt
        .set_config(
            TiltConfig {
                cooldown_min: 5,
                ..streak.clone()
            },
            later,
        )
        .unwrap();
    assert_eq!(events, vec![TiltEvent::Unlocked(LockKind::LossStreak)]);
    assert!(tilt.view(later).lock.is_none());
    // ... and under a longer one it runs from when it began
    let mut tilt = Tilt::new(streak.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -1.0, T0);
    let since = tilt.view(T0 + 10).lock.unwrap().since_ms;
    tilt.set_config(
        TiltConfig {
            cooldown_min: 60,
            ..streak
        },
        later,
    )
    .unwrap();
    let lock = tilt.view(later).lock.unwrap();
    assert_eq!((lock.since_ms, lock.until_ms), (since, since + 60 * MIN));
    // switched off: the soft lock goes, and that is said once
    let events = tilt.set_config(TiltConfig::default(), later + 1).unwrap();
    assert_eq!(events, vec![TiltEvent::Unlocked(LockKind::LossStreak)]);
    assert!(tilt.view(later + 2).lock.is_none());
    assert!(tilt
        .set_config(TiltConfig::default(), later + 3)
        .unwrap()
        .is_empty());
}

#[test]
fn settings_out_of_range_are_refused_in_words() {
    let bad = [
        (
            TiltConfig {
                daily_max_loss_usd: Some(0.5),
                ..hard()
            },
            "daily loss limit",
        ),
        (
            TiltConfig {
                daily_max_loss_usd: Some(f64::NAN),
                ..hard()
            },
            "daily loss limit",
        ),
        (
            TiltConfig {
                daily_max_loss_pct: Some(150.0),
                ..hard()
            },
            "percent",
        ),
        (
            TiltConfig {
                max_consecutive_losses: Some(0),
                ..hard()
            },
            "streak",
        ),
        (
            TiltConfig {
                revenge_multiplier: Some(0.5),
                ..hard()
            },
            "multiplier",
        ),
        (
            TiltConfig {
                revenge_window_min: 0,
                ..hard()
            },
            "minutes",
        ),
        (
            TiltConfig {
                cooldown_min: 5_000,
                ..hard()
            },
            "cooldown",
        ),
        (
            TiltConfig {
                day_start_utc_hour: 24,
                ..hard()
            },
            "hour",
        ),
    ];
    for (config, word) in bad {
        let error = config.clone().checked().unwrap_err();
        assert!(error.contains(word), "{config:?}: {error}");
    }
    // what a file holds is read leniently: unknown keys ignored, missing ones defaulted
    let read: TiltConfig =
        serde_json::from_str(r#"{"mode":"hard","cooldown_min":45,"new_key":1}"#).unwrap();
    assert_eq!(read.mode, TiltMode::Hard);
    assert_eq!(read.cooldown_min, 45);
    assert_eq!(read.revenge_window_min, 30);
}

#[test]
fn the_state_survives_a_restart_with_its_lock() {
    let mut config = hard();
    config.max_consecutive_losses = Some(1);
    let mut tilt = Tilt::new(config.clone(), TiltState::default());
    round_trip(&mut tilt, "ETH", 0.01, 3_000.0, -1.0, T0);
    assert!(tilt.take_dirty());
    assert!(!tilt.take_dirty());
    let saved = serde_json::to_string(tilt.state()).unwrap();
    let state: TiltState = serde_json::from_str(&saved).unwrap();
    let mut again = Tilt::new(config, state);
    assert!(matches!(
        again.check_entry(None, T0 + 60_000),
        Verdict::Refuse(_)
    ));
    assert_eq!(clock(90_000), "1:30");
    assert_eq!(clock(3_725_000), "1:02:05");
    assert_eq!(clock(1), "0:01");
}

/// Random fills, ticks, entries and setting changes: the guard never panics, never refuses
/// while off or soft, a lock always ends after it began, and what it shows is always finite.
#[test]
fn fuzz_tilt_guard_keeps_its_word() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let coins = ["BTC", "ETH", "SOL", "@107"];
    for _ in 0..20 * scale {
        let mut tilt = Tilt::new(TiltConfig::default(), TiltState::default());
        let mut now = T0 + next() % 86_400_000;
        for _ in 0..2_000 {
            now += next() % 600_000;
            match next() % 10 {
                0 => {
                    let pick = |n: u64, some: f64| (!n.is_multiple_of(3)).then_some(some);
                    let config = TiltConfig {
                        mode: [TiltMode::Off, TiltMode::Soft, TiltMode::Hard]
                            [(next() % 3) as usize],
                        daily_max_loss_usd: pick(next(), 1.0 + (next() % 500) as f64),
                        daily_max_loss_pct: pick(next(), 0.1 + (next() % 50) as f64),
                        max_consecutive_losses: (next() % 2 == 0)
                            .then_some(1 + (next() % 6) as u32),
                        revenge_multiplier: pick(next(), 1.0 + (next() % 5) as f64),
                        revenge_window_min: 1 + (next() % 120) as u32,
                        cooldown_min: 1 + (next() % 120) as u32,
                        day_start_utc_hour: (next() % 24) as u8,
                    };
                    let _ = tilt.set_config(config, now);
                }
                1 | 2 => {
                    let equity = (next() % 4 != 0).then_some((next() % 100_000) as f64 / 10.0);
                    tilt.on_tick(now, equity);
                }
                3 | 4 => {
                    let notional = (next() % 5 != 0).then_some((next() % 1_000_000) as f64 / 100.0);
                    let mode = tilt.config().mode;
                    match tilt.check_entry(notional, now) {
                        Verdict::Allow => {}
                        Verdict::Warn(_) => assert_eq!(mode, TiltMode::Soft),
                        Verdict::Refuse(message) => {
                            assert_eq!(mode, TiltMode::Hard);
                            assert!(message.starts_with("Tilt Guard:"));
                        }
                    }
                }
                _ => {
                    let coin = coins[(next() % 4) as usize];
                    let realized =
                        (next() % 4 != 0).then_some((next() % 2_001) as f64 / 10.0 - 100.0);
                    let odd = match next() % 40 {
                        0 => f64::NAN,
                        1 => f64::INFINITY,
                        2 => 0.0,
                        _ => 0.001 + (next() % 1_000) as f64 / 100.0,
                    };
                    tilt.on_fill(
                        &TiltFill {
                            coin,
                            is_buy: next() % 2 == 0,
                            sz: odd,
                            px: 1.0 + (next() % 100_000) as f64 / 10.0,
                            realized,
                            fees: (next() % 100) as f64 / 100.0,
                            t_ms: now,
                        },
                        now,
                    );
                }
            }
            let view = tilt.view(now);
            assert!(view.day.net_usd.is_finite());
            assert!(view.day.start_ms <= now && now < view.day.ends_ms);
            assert!(view.day.wins + view.day.losses <= view.day.trades);
            if let Some(lock) = &view.lock {
                assert!(
                    lock.until_ms > now && lock.since_ms <= now,
                    "{lock:?} at {now}"
                );
                assert_ne!(view.mode, TiltMode::Off);
            }
            if view.mode == TiltMode::Off {
                assert_eq!(tilt.check_entry(Some(1e12), now), Verdict::Allow);
            }
            let text = serde_json::to_string(&view).unwrap();
            assert!(!text.contains("NaN") && !text.contains("inf"), "{text}");
            let _: TiltState =
                serde_json::from_str(&serde_json::to_string(tilt.state()).unwrap()).unwrap();
        }
    }
}
