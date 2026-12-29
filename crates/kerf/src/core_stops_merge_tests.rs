// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where two rules on the newest fills meet: the copied closes doubt a read of the account for a minute after a fill,
//! the stops and the buttons believe the reads again once one has held the fills. One record serves both.

use super::copy_review_tests::{fill_on_way, follow, follower, COIN, LEADER};
use super::tests::{d, desk_holding, held, main_dex, stamped, stream_fill};
use super::*;

/// The next read of the account, taken at `at` by the exchange's clock.
fn read(core: &mut Core, position: &str, entry: f64, at: u64) {
    core.live_positions.clear();
    if !d(position).is_zero() {
        let mut view = held(COIN, position);
        view.entry_px = entry;
        core.live_positions.push(view);
    }
    core.copy_note_state(&main_dex(), &stamped(at), at);
}

fn told(core: &mut Core, start: &str, size: &str, px: &str, at: u64) {
    let size = d(size);
    let sz = size.abs().to_string();
    let mut fill = stream_fill(COIN, size > Decimal::ZERO, &sz, at, None);
    fill.px = d(px);
    core.incoming_start_position = Some(d(start));
    core.copy_note_fill(&fill);
}

/// The stream loses a close and an open at another price, and the reads show the new entry. The next
/// fill goes on from what the account said, not from the fill of a minute and a half ago.
#[test]
#[ignore = "red: the entry of the old fills outlives the reads that show another one"]
fn the_entry_goes_on_from_the_newest_read_of_the_account() {
    let mut core = desk_holding(&[]);
    told(&mut core, "0", "1", "100", 10_000);
    read(&mut core, "1", 100.0, 13_000);
    read(&mut core, "1", 200.0, 90_000);
    assert_eq!(core.entry_of(COIN), Some(200.0));
    told(&mut core, "1", "-0.5", "210", 95_000);
    assert_eq!(core.held_now(COIN), d("0.5"));
    assert_eq!(
        core.entry_of(COIN),
        Some(200.0),
        "a part closed moves no entry"
    );
}

/// The leader turns over and the rate guard holds the close. When the guard lets go, a read of a node
/// that is behind is in, from before the copy was opened.
#[test]
fn a_copied_close_the_guard_held_outlives_a_read_that_is_behind() {
    let mut core = follower("0", "0");
    core.copy_follow(&follow(LEADER, true, 0.0, 1.0), 10_000, false)
        .unwrap();
    fill_on_way(&mut core, "0", false, 10_100);
    assert_eq!(core.held_now(COIN), d("1"));
    core.limiter.on_wallet_quota(now_ms());
    core.copy_follow(&follow(LEADER, false, 1.0, 1.0), 14_000, false)
        .unwrap();
    let closes = |held: &Deferred| {
        matches!(
            held.cmd,
            ExecCmd::Place {
                reduce_only: true,
                ..
            }
        )
    };
    let close = core.deferred.iter().position(closes).expect("held");
    let close = core.deferred.remove(close).unwrap();
    read(&mut core, "0", 0.0, 15_000);
    assert_eq!(core.copy_view(COIN).0, d("1"), "the copying doubts it");
    let sent = core.refresh_deferred(close.owner, close.cmd);
    assert!(sent.is_some(), "the close is dropped");
}

/// The other way round: a buy the stream lost brings the position back to a size it had before. The copying takes
/// that read for an old one for a minute and knows 1, the account holds 3: the held close goes for all of it.
#[test]
fn a_close_the_guard_held_goes_for_all_a_read_shows() {
    let mut core = follower("0", "0");
    told(&mut core, "0", "3", "100", 10_000);
    told(&mut core, "3", "-2", "100", 10_100);
    read(&mut core, "1", 100.0, 13_000);
    read(&mut core, "3", 100.0, 20_000);
    assert_eq!(core.held_now(COIN), d("3"));
    assert_eq!(core.copy_view(COIN).0, d("1"), "the copying doubts it");
    let asset = core.universe.get(COIN).expect("listed").asset_id;
    let close = |is_buy: bool| ExecCmd::Place {
        req_id: 1,
        coin: COIN.into(),
        asset,
        is_buy,
        px: d("100"),
        sz: d("3"),
        tif: Tif::Ioc,
        reduce_only: true,
        cloid: make_cloid(0, 0, 7),
    };
    match core.refresh_deferred(Owner::Manual, close(false)) {
        Some(ExecCmd::Place { sz, .. }) => assert_eq!(sz, d("3")),
        other => panic!("the close is not sent: {other:?}"),
    }
    assert!(
        core.refresh_deferred(Owner::Manual, close(true)).is_none(),
        "a long is not closed by a buy"
    );
}

/// What the larger of the two costs: the leader turns over, the guard holds the close, the person closes by hand
/// meanwhile and the stream loses that fill; the reads are right. The close goes and the exchange refuses it,
/// reduce-only. It is not repeated in a crowd, nobody is alarmed, and nothing stays owed once the reads are believed.
#[test]
fn a_held_close_of_what_is_gone_already_is_refused_and_ends_quietly() {
    let mut core = follower("0", "0");
    core.copy_follow(&follow(LEADER, true, 0.0, 1.0), 10_000, false)
        .unwrap();
    fill_on_way(&mut core, "0", false, 10_100);
    core.limiter.on_wallet_quota(now_ms());
    core.copy_follow(&follow(LEADER, false, 1.0, 1.0), 14_000, false)
        .unwrap();
    let close = core.deferred.pop_front().expect("held");
    core.deferred.clear();
    read(&mut core, "0", 0.0, 16_000);
    assert_eq!(core.held_now(COIN), d("0"));
    let Some(ExecCmd::Place {
        reduce_only: true, ..
    }) = core.refresh_deferred(close.owner, close.cmd)
    else {
        panic!("the close is dropped");
    };
    let mut sent = 1;
    for now in (16_000..100_000).step_by(500) {
        let on_way: Vec<u64> = core.copy_book.unsettled.keys().copied().collect();
        for id in on_way {
            let refused = ExecResult::rejected("Reduce only order would increase position.");
            core.copy_order_answered(id, &refused, now);
        }
        core.limiter = ActionLimiter::new();
        read(&mut core, "0", 0.0, now);
        core.copy_tick(now);
        let closes = core.copy_book.unsettled.values().filter(|u| u.reduce_only);
        sent += closes.count();
    }
    assert!(core.copy_book.unsettled.is_empty() && core.copy_book.owed.is_empty());
    assert!((2..=10).contains(&sent), "{sent} closes sent");
    let alarms: Vec<&str> = core
        .alerts
        .iter()
        .filter(|a| a.level == AlertLevel::Critical)
        .map(|a| a.message.as_str())
        .collect();
    assert!(alarms.is_empty(), "{alarms:?}");
}
