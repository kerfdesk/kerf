// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// Lot 0.01, tick 0.01 between 100 and 1000.
fn spec() -> MarketSpec {
    MarketSpec {
        coin: "TEST".into(),
        asset_id: 7,
        sz_decimals: 2,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn exchange(is_buy: bool, cross: Cross, sz: &str) -> EntryConfig {
    let mut cfg = EntryConfig::new("TEST", is_buy, cross, d("100"), d(sz));
    cfg.trigger = TriggerMode::Exchange;
    cfg
}

/// A buy of 1 through 100 on the exchange, armed at 99.
fn armed(cfg: EntryConfig) -> BreakoutEntry {
    BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap()
}

struct Trigger {
    req_id: u64,
    is_buy: bool,
    trigger_px: Decimal,
    limit_px: Decimal,
    sz: Decimal,
    tpsl: Tpsl,
    cloid: Cloid,
}

fn trigger(commands: &[ExecCmd]) -> Trigger {
    match commands {
        [ExecCmd::PlaceTrigger {
            req_id,
            is_buy,
            trigger_px,
            limit_px,
            sz,
            tpsl,
            reduce_only: false,
            cloid,
            ..
        }] => Trigger {
            req_id: *req_id,
            is_buy: *is_buy,
            trigger_px: *trigger_px,
            limit_px: *limit_px,
            sz: *sz,
            tpsl: *tpsl,
            cloid: *cloid,
        },
        other => panic!("expected one stop-entry trigger, got {other:?}"),
    }
}

fn cancel_of(commands: &[ExecCmd]) -> (u64, Cloid) {
    match commands {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] => (*req_id, *cloid),
        other => panic!("expected a cancel by client id, got {other:?}"),
    }
}

fn fill(cloid: Cloid, px: &str, sz: &str, tid: u64) -> Fill {
    Fill {
        coin: "TEST".into(),
        oid: 77,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

fn answer(entry: &mut BreakoutEntry, req_id: u64, result: ExecResult, at: u64) -> Vec<ExecCmd> {
    entry.on_exec_result(req_id, result, Timing::default(), at)
}

/// Armed, its trigger sent at 1 000 and acknowledged as resting.
fn resting(cfg: EntryConfig) -> (BreakoutEntry, Trigger) {
    let mut entry = armed(cfg);
    let sent = trigger(&entry.on_price(99.0, 1_000));
    assert!(answer(
        &mut entry,
        sent.req_id,
        ExecResult::Resting { oid: 77 },
        1_100
    )
    .is_empty());
    (entry, sent)
}

#[test]
fn trigger_rests_on_the_exchange_for_every_side_and_direction() {
    // (buy, direction, armed at, trigger kind, limit 20 bps from the level against the order)
    let cases = [
        (true, Cross::Up, 99.0, Tpsl::Sl, "100.2"),
        (false, Cross::Down, 101.0, Tpsl::Sl, "99.8"),
        (true, Cross::Down, 101.0, Tpsl::Tp, "100.2"),
        (false, Cross::Up, 99.0, Tpsl::Tp, "99.8"),
    ];
    for (is_buy, cross, start, tpsl, limit) in cases {
        let mut entry = BreakoutEntry::new(1, exchange(is_buy, cross, "1"), spec(), start, 1_000)
            .unwrap_or_else(|e| panic!("{is_buy} {cross:?}: {e}"));
        assert_eq!(entry.state(), EntryState::Waiting);
        entry.take_dirty();
        let sent = trigger(&entry.on_price(start, 1_000));
        assert_eq!(
            (
                sent.is_buy,
                sent.trigger_px,
                sent.limit_px,
                sent.sz,
                sent.tpsl
            ),
            (is_buy, d("100"), d(limit), d("1"), tpsl),
            "{is_buy} {cross:?}"
        );
        assert_eq!(crate::parse_cloid(&sent.cloid), Some((1, LEG_ORDER, 1)));
        assert_eq!(entry.state(), EntryState::Armed);
        // its id is saved before it leaves: a restart follows it instead of placing another
        assert!(entry.take_dirty());
        let saved = entry.saved().unwrap();
        assert_eq!(saved.trigger_cloid, Some(sent.cloid.to_hex()));
        assert_eq!(saved.fired_ms, None);
        assert!(!entry.snapshot().on_exchange);
        assert!(entry.resting_cloids().is_empty(), "not acknowledged yet");
        assert_eq!(entry.claimed_cloids(), vec![sent.cloid]);
        assert!(answer(
            &mut entry,
            sent.req_id,
            ExecResult::Resting { oid: 77 },
            1_100
        )
        .is_empty());
        let snapshot = entry.snapshot();
        assert!(snapshot.on_exchange);
        assert_eq!(snapshot.trigger_mode, TriggerMode::Exchange);
        assert_eq!(entry.resting_cloids(), vec![sent.cloid]);
        assert_eq!(entry.trigger_of(sent.cloid), Some((tpsl, d("100"))));
        // the desk's readings change nothing: the exchange watches its own mark
        let through = if cross == Cross::Up { 100.5 } else { 99.5 };
        assert!(entry.on_price(through, 2_000).is_empty());
        assert!(entry.on_price(through, 3_000).is_empty());
        assert!(entry.on_tick(3_100).is_empty());
        assert_eq!(entry.state(), EntryState::Armed);
    }
}

#[test]
fn fired_trigger_fills_and_ends_filled() {
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    entry.take_notes();
    entry.take_dirty();
    assert!(entry
        .on_fill(&fill(sent.cloid, "100.1", "0.6", 1), 5_000)
        .is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    // the fact that it fired is saved: a restart shows it interrupted, never places again
    assert!(entry.take_dirty());
    assert_eq!(entry.saved().unwrap().fired_ms, Some(5_000));
    assert_eq!(entry.saved().unwrap().trigger_cloid, None);
    assert_eq!(entry.trigger_of(sent.cloid), None);
    entry.on_fill(&fill(sent.cloid, "100.2", "0.4", 2), 5_010);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 1 @ 100.14");
    let kinds: Vec<&str> = entry.take_notes().iter().map(|n| n.kind).collect();
    assert_eq!(kinds, ["fired", "filled"]);
    // a repeated fill is not counted twice
    entry.on_fill(&fill(sent.cloid, "100.2", "0.4", 2), 5_020);
    assert_eq!(entry.filled(), d("1"));
}

#[test]
fn part_filled_trigger_ends_on_the_final_or_the_wait() {
    // the order stream ends it
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    assert!(entry.on_trigger_fired(&sent.cloid, 5_000).is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    entry.on_fill(&fill(sent.cloid, "100.2", "0.4", 1), 5_010);
    assert_eq!(entry.state(), EntryState::Fired);
    entry.on_order_final(&sent.cloid, d("0.4"), 5_020);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.4 of 1 @ 100.20: the rest found nothing within the cap and is not chased"
    );
    assert!(entry.snapshot().partial);

    // no word from the stream: the fills' wait ends it, on the cap, not on a lost answer
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    entry.on_fill(&fill(sent.cloid, "100.2", "0.4", 1), 5_000);
    assert!(entry.on_tick(5_000 + FILLS_WAIT_MS - 1).is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    entry.on_tick(5_000 + FILLS_WAIT_MS);
    assert_eq!(entry.state(), EntryState::Filled);
    assert!(
        entry.reason().contains("within the cap"),
        "{}",
        entry.reason()
    );
}

#[test]
fn trigger_that_finds_nothing_within_the_cap_ends_unfilled() {
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    entry.on_trigger_fired(&sent.cloid, 5_000);
    entry.on_order_final(&sent.cloid, Decimal::ZERO, 5_010);
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "nothing to take within the cap (100.20): not chased"
    );
}

#[test]
fn trigger_canceled_by_the_user_or_by_other_hands() {
    // the user, after it rests
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    let (req, cloid) = cancel_of(&entry.cancel("canceled by the user", true, 2_000));
    assert_eq!(cloid, sent.cloid);
    assert_eq!(entry.state(), EntryState::Closing);
    answer(&mut entry, req, ExecResult::Canceled, 2_100);
    assert_eq!(entry.state(), EntryState::Canceled);
    assert_eq!(entry.reason(), "canceled by the user");

    // the user, before the placement was answered: canceled by client id at once
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    let sent = trigger(&entry.on_price(99.0, 1_000));
    let (req, _) = cancel_of(&entry.cancel("CANCEL ALL", true, 1_010));
    // the placement's answer meanwhile changes nothing
    assert!(answer(
        &mut entry,
        sent.req_id,
        ExecResult::Resting { oid: 77 },
        1_020
    )
    .is_empty());
    assert_eq!(entry.state(), EntryState::Closing);
    answer(&mut entry, req, ExecResult::Canceled, 1_030);
    assert_eq!(
        (entry.state(), entry.reason()),
        (EntryState::Canceled, "CANCEL ALL")
    );

    // canceled from another app: the order stream says so
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    entry.on_order_final(&sent.cloid, Decimal::ZERO, 3_000);
    assert_eq!(entry.state(), EntryState::Canceled);
    assert!(
        entry.reason().contains("without firing"),
        "{}",
        entry.reason()
    );

    // or a re-sync finds it gone
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    entry.on_order_gone(sent.cloid, 3_000);
    assert_eq!(entry.state(), EntryState::Canceled);
    assert!(
        entry.reason().contains("without firing"),
        "{}",
        entry.reason()
    );
}

#[test]
fn cancel_that_loses_the_race_with_the_fire() {
    // the fills come first: the entry ends filled, not canceled
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    let (req, _) = cancel_of(&entry.cancel("canceled by the user", true, 2_000));
    entry.on_fill(&fill(sent.cloid, "100.1", "0.5", 1), 2_010);
    assert_eq!(entry.state(), EntryState::Fired);
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    assert!(answer(&mut entry, req, missing.clone(), 2_020).is_empty());
    entry.on_order_final(&sent.cloid, d("0.5"), 2_030);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.5 of 1 @ 100.10: the rest found nothing within the cap and is not chased"
    );

    // the cancel finds nothing first: the fills still get their time
    let (mut entry, sent) = resting(exchange(true, Cross::Up, "1"));
    let (req, _) = cancel_of(&entry.cancel("canceled by the user", true, 2_000));
    answer(&mut entry, req, missing.clone(), 2_010);
    assert_eq!(entry.state(), EntryState::Closing);
    assert!(entry.on_tick(2_010 + DOUBT_WAIT_MS - 1).is_empty());
    entry.on_fill(&fill(sent.cloid, "100.1", "1", 1), 4_000);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 1 @ 100.10");

    // and none comes: the cancel stands
    let (mut entry, _) = resting(exchange(true, Cross::Up, "1"));
    let (req, _) = cancel_of(&entry.cancel("canceled by the user", true, 2_000));
    answer(&mut entry, req, missing, 2_010);
    entry.on_tick(2_010 + DOUBT_WAIT_MS);
    assert_eq!(
        (entry.state(), entry.reason()),
        (EntryState::Canceled, "canceled by the user")
    );
}

#[test]
fn refused_or_lost_trigger() {
    // refused for good: nothing was placed and nothing is sent again
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    let sent = trigger(&entry.on_price(99.0, 1_000));
    let refusal = ExecResult::rejected("Insufficient margin to place order.");
    assert!(answer(&mut entry, sent.req_id, refusal, 1_100).is_empty());
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "Hyperliquid refused the trigger: Insufficient margin to place order. - nothing was placed"
    );
    assert!(entry.on_price(99.0, 1_200).is_empty());

    // lost on the network: canceled by client id to clear the doubt
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    let sent = trigger(&entry.on_price(99.0, 1_000));
    let (req, cloid) = cancel_of(&answer(
        &mut entry,
        sent.req_id,
        ExecResult::transport("timed out"),
        1_100,
    ));
    assert_eq!(cloid, sent.cloid);
    answer(&mut entry, req, ExecResult::Canceled, 1_200);
    assert_eq!(entry.state(), EntryState::Failed);
    assert!(
        entry
            .reason()
            .starts_with("the trigger's request got no answer"),
        "{}",
        entry.reason()
    );

    // no answer at all: the same, after the wait
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    let sent = trigger(&entry.on_price(99.0, 1_000));
    assert!(entry.on_tick(1_000 + ANSWER_WAIT_MS - 1).is_empty());
    let (_, cloid) = cancel_of(&entry.on_tick(1_000 + ANSWER_WAIT_MS));
    assert_eq!(cloid, sent.cloid);
}

#[test]
fn expiry_and_the_guard_cancel_a_resting_trigger() {
    let mut cfg = exchange(true, Cross::Up, "1");
    cfg.expires_ms = Some(60_000);
    let (mut entry, sent) = resting(cfg);
    assert!(entry.on_tick(59_999).is_empty());
    let (req, cloid) = cancel_of(&entry.on_tick(60_000));
    assert_eq!(cloid, sent.cloid);
    answer(&mut entry, req, ExecResult::Canceled, 60_100);
    assert_eq!(entry.state(), EntryState::Expired);
    assert_eq!(
        entry.reason(),
        "expired: the level was not crossed in time - its trigger was canceled"
    );

    let (mut entry, _) = resting(exchange(true, Cross::Up, "1"));
    entry.set_refusal(Some("HIP-3 Guard paused TEST".into()));
    let (req, _) = cancel_of(&entry.on_tick(2_000));
    answer(&mut entry, req, ExecResult::Canceled, 2_100);
    assert_eq!(entry.state(), EntryState::Canceled);
    assert_eq!(
        entry.reason(),
        "HIP-3 Guard paused TEST: its trigger was canceled"
    );
}

#[test]
fn trigger_waits_for_a_clear_moment_and_is_never_placed_late() {
    // held (stale data): nothing goes out until a live reading on the starting side
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    entry.set_hold(Some("market data is stale".into()));
    assert!(entry.on_price(99.0, 1_000).is_empty());
    assert_eq!(entry.state(), EntryState::Waiting);
    entry.set_hold(None);
    trigger(&entry.on_price(99.2, 1_500));

    // the guard holds the market: not placed until it lets go
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    entry.set_refusal(Some("HIP-3 Guard paused TEST".into()));
    assert!(entry.on_price(99.0, 1_000).is_empty());
    entry.set_refusal(None);
    trigger(&entry.on_price(99.0, 1_100));

    // the level went by while it was held: missed, not placed into a market already through it
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    entry.set_hold(Some("market data is stale".into()));
    entry.on_price(99.0, 1_000);
    entry.set_hold(None);
    assert!(entry.on_price(100.3, 2_000).is_empty());
    assert_eq!(entry.state(), EntryState::Missed);
    assert_eq!(
        entry.reason(),
        "the price (100.3) crossed 100 before the trigger could be placed on Hyperliquid: not fired late"
    );
}

#[test]
fn trigger_is_followed_again_after_a_restart() {
    let (entry, sent) = resting(exchange(true, Cross::Up, "1"));
    let saved = entry.saved().unwrap();
    let text = serde_json::to_string(&saved).unwrap();
    let read: SavedEntry = serde_json::from_str(&text).unwrap();
    assert_eq!(read, saved, "{text}");

    // still there: the entry follows it under its old client id and places nothing new
    let mut entry = BreakoutEntry::restore(9, read.clone(), spec(), 500_000);
    assert_eq!(entry.state(), EntryState::Armed);
    assert!(entry.snapshot().restored);
    assert!(entry.snapshot().on_exchange);
    assert_eq!(entry.claimed_cloids(), vec![sent.cloid]);
    assert_eq!(entry.resting_cloids(), vec![sent.cloid]);
    let notes = entry.take_notes();
    assert_eq!(notes[0].kind, "rearmed");
    assert!(entry.on_price(99.0, 500_100).is_empty());
    assert!(entry.on_tick(500_200).is_empty());
    entry.on_fill(&fill(sent.cloid, "100.1", "1", 1), 600_000);
    assert_eq!(entry.state(), EntryState::Filled);

    // gone while the desk was away: said so, never placed again
    let mut entry = BreakoutEntry::restore(9, read.clone(), spec(), 500_000);
    entry.on_order_gone(sent.cloid, 500_500);
    assert_eq!(entry.state(), EntryState::Interrupted);
    assert!(
        entry.reason().contains("KERF attached no stop"),
        "{}",
        entry.reason()
    );

    // the user cancels the followed trigger by its old id
    let mut entry = BreakoutEntry::restore(9, read.clone(), spec(), 500_000);
    let (_, cloid) = cancel_of(&entry.cancel("canceled by the user", true, 500_100));
    assert_eq!(cloid, sent.cloid);

    // the expiry passed meanwhile: the first tick cancels it
    let mut expiring = read.clone();
    expiring.cfg.expires_ms = Some(400_000);
    let mut entry = BreakoutEntry::restore(9, expiring, spec(), 500_000);
    let (_, cloid) = cancel_of(&entry.on_tick(500_050));
    assert_eq!(cloid, sent.cloid);

    // it had fired before the restart: interrupted, like a local entry
    let mut fired = read.clone();
    fired.fired_ms = Some(450_000);
    let entry = BreakoutEntry::restore(9, fired, spec(), 500_000);
    assert_eq!(entry.state(), EntryState::Interrupted);

    // an id that cannot be read: nothing is assumed
    let mut broken = read;
    broken.trigger_cloid = Some("0xnot-a-cloid".into());
    let entry = BreakoutEntry::restore(9, broken, spec(), 500_000);
    assert_eq!(entry.state(), EntryState::Failed);
}

#[test]
fn what_an_exchange_trigger_refuses() {
    let mut spot = spec();
    spot.spot = true;
    let error = BreakoutEntry::new(1, exchange(true, Cross::Up, "1"), spot, 99.0, 1_000)
        .err()
        .unwrap();
    assert!(error.contains("no trigger orders on spot"), "{error}");

    let mut limit = exchange(true, Cross::Up, "1");
    limit.style = EntryStyle::Limit;
    let error = BreakoutEntry::new(1, limit, spec(), 99.0, 1_000)
        .err()
        .unwrap();
    assert!(error.contains("needs the local trigger"), "{error}");

    // a resting trigger is not moved in place
    let (mut entry, _) = resting(exchange(true, Cross::Up, "1"));
    let error = entry.relevel(d("101"), d("1"), 99.0, 2_000).unwrap_err();
    assert!(error.contains("cancel it and arm a new one"), "{error}");

    // a trigger whose id could not be saved does not go out
    let mut entry = armed(exchange(true, Cross::Up, "1"));
    trigger(&entry.on_price(99.0, 1_000));
    entry.abort_unsent("disk full", 1_000);
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "the trigger was not placed: its state could not be saved (disk full)"
    );
}
