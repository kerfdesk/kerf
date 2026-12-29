// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of the closes a follower owes and of the day's figure: whose a debt is, when
//! it is sent, what a restart leaves of it, and a loss that is counted once.

use super::tests::{close_on_its_way, d, desk_with_book, held, limited, main_dex, stamped};
use super::tests::{desk_holding, stream_fill};
use super::*;

pub(super) const COIN: &str = "SOAK2";
pub(super) const LEADER: &str = "0x00000000000000000000000000000000000000aa";
pub(super) const OTHER: &str = "0x00000000000000000000000000000000000000bb";

/// A LIVE desk of `position`, of which the copy opened `copied`; its fills from before are read.
pub(super) fn follower(position: &str, copied: &str) -> Core {
    let mut core = desk_with_book(&[(COIN, position)]);
    core.copied_before_done();
    core.copied_fill(COIN, LEADER, d(copied), Some(Decimal::ZERO), 500);
    core.copied_save();
    core
}

/// The leader's copied close of `sz`, refused for the rate limit at 2 s.
pub(super) fn owing(core: &mut Core, sz: &str) {
    close_on_its_way(core, 7, COIN, sz);
    let order = core.copy_book.unsettled.get_mut(&7).unwrap();
    order.why.leader = Some(LEADER.into());
    core.copied_save();
    core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
    assert_eq!(owed(core), Some(d(sz)));
}

pub(super) fn owed(core: &Core) -> Option<Decimal> {
    core.copy_book.debt(COIN).map(|owed| owed.sz)
}

/// Sizes of the closes on their way.
pub(super) fn on_way(core: &Core) -> Vec<Decimal> {
    let on_way = core.copy_book.unsettled.values();
    on_way.filter(|u| u.reduce_only).map(|u| u.sz).collect()
}

/// A fill that is on the stream and in the next read of the account.
pub(super) fn filled(core: &mut Core, start: &str, size: &str, at: u64, cloid: Option<Cloid>) {
    let size = d(size);
    let sz = size.abs().to_string();
    let fill = stream_fill(COIN, size.is_sign_positive(), &sz, at, cloid);
    core.incoming_start_position = Some(d(start));
    core.copy_note_fill(&fill);
    core.incoming_start_position = None;
    let after = d(start) + size;
    core.live_positions = vec![held(COIN, &after.to_string())];
    core.copy_note_state(&main_dex(), &stamped(at + 3_000), at + 3_000);
}

/// A trade of `leader`: the part of its position it closed, and what it opened.
pub(super) fn follow(leader: &str, is_buy: bool, part: f64, open: f64) -> FollowOrder {
    let order = CopyOrderParams {
        coin: COIN.into(),
        is_buy,
        reduce_sz: part,
        open_sz: open,
        slippage_bps: 30.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "test".into(),
    };
    FollowOrder {
        order,
        leader: leader.into(),
        part,
    }
}

/// The only copied order on its way that opens (or closes), filled whole from `start`.
pub(super) fn fill_on_way(core: &mut Core, start: &str, reduce_only: bool, at: u64) {
    let of = |u: &&UnsettledCopy| u.reduce_only == reduce_only;
    let u = core.copy_book.unsettled.values().find(of).unwrap().clone();
    let size = if u.is_buy { u.sz } else { -u.sz };
    filled(core, start, &size.to_string(), at, Some(u.cloid));
}

/// A leader of today and one from before, or a copy and a script, on one market.
fn owe(core: &mut Core, sz: &str, leader: Option<&str>, since_ms: u64) {
    let why = CopyWhy {
        slippage_bps: 30.0,
        source: "test".into(),
        since_ms,
        wanted_ms: since_ms,
        refusals: 0,
        leader: leader.map(Into::into),
        shorts: 0,
        said_ms: 0,
    };
    let message = Some(("HTTP 429", true, since_ms));
    assert!(core.owe_into(COIN, false, d(sz), &why, message));
    core.copied_save();
}

// ----- whose the debt is -----

/// A script's own close on the market is refused for the rate limit while a copied close is owed.
#[test]
fn a_copied_debt_outlives_a_close_of_a_script_on_the_same_market() {
    let mut core = follower("4", "2");
    owing(&mut core, "2");
    owe(&mut core, "1", None, 3_000);
    for now in (4_000..200_000).step_by(1_000) {
        core.copy_tick(now);
        for id in core.copy_book.unsettled.keys().copied().collect::<Vec<_>>() {
            core.copy_order_answered(id, &limited("HTTP 429"), now + 100);
        }
    }
    assert!(
        owed(&core).is_some_and(|sz| sz >= d("2")),
        "{:?}",
        owed(&core)
    );
}

#[test]
fn the_debts_of_two_leaders_are_kept_over_a_restart() {
    let mut core = follower("2", "2");
    owing(&mut core, "2");
    owe(&mut core, "1", Some(OTHER), 3_000);
    let kept: Option<Value> = core.standing.get("copied_closes");
    assert!(kept.is_some());
}

/// A close owed without a leader is not cut to what the copy holds.
#[test]
fn a_merged_debt_leaves_what_the_person_opened_after_it() {
    let mut core = follower("2", "2");
    owing(&mut core, "2");
    owe(&mut core, "1", None, 3_000);
    // the person takes 1.5 off by hand and then opens 5 of his own
    filled(&mut core, "2", "-1.5", 3_100, None);
    core.copy_tick(3_300);
    filled(&mut core, "0.5", "5", 3_500, None);
    core.copy_tick(10_000);
    let sent: Decimal = on_way(&core).into_iter().sum();
    assert!(
        sent <= d("1.5"),
        "the copy holds 0.5, the script asked 1: {sent} is sent"
    );
}

/// The settings name another leader while the copy of the first is still open.
#[test]
fn what_was_copied_from_the_leader_before_is_not_called_the_persons() {
    let mut core = follower("2", "2");
    core.copied_fill(COIN, OTHER, Decimal::ONE, Some(d("2")), 5_000);
    core.live_positions = vec![held(COIN, "3")];
    core.copied_save();
    let kept: Value = core.standing.get("copied_positions").unwrap();
    assert!(kept.to_string().contains(LEADER), "{kept}");
}

// ----- a close that never becomes a debt -----

#[test]
fn a_close_without_a_price_is_owed() {
    let mut core = follower("1", "1");
    core.books.remove(COIN);
    core.mids.remove(COIN);
    let mut markets = super::super::synthetic_markets(8);
    for market in &mut markets {
        market.ctx = None;
    }
    core.universe = hl_core::hip3::Universe::from_markets(markets);
    let refused = core.copy_follow(&follow(LEADER, false, 1.0, 0.0), 10_000, false);
    assert!(refused.unwrap_err().contains("no price yet"));
    assert_eq!(owed(&core), Some(Decimal::ONE));
}

#[test]
fn a_close_on_an_unlisted_market_is_owed() {
    let mut core = follower("1", "1");
    let markets = super::super::synthetic_markets(1);
    core.universe = hl_core::hip3::Universe::from_markets(markets);
    let refused = core.copy_follow(&follow(LEADER, false, 1.0, 0.0), 10_000, false);
    assert!(refused.unwrap_err().contains("unknown market"));
    assert_eq!(owed(&core), Some(Decimal::ONE));
}

/// FLATTEN ALL that cannot close the position ends, and the leader closed while it ran.
#[test]
fn a_close_that_comes_during_a_flatten_is_owed() {
    let mut core = follower("1", "1");
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    assert!(core.flatten.is_some());
    let refused = core.copy_follow(&follow(LEADER, false, 1.0, 0.0), 10_000, false);
    assert!(refused.unwrap_err().contains("is flattening"));
    core.flatten = None;
    assert_eq!(owed(&core), Some(Decimal::ONE));
}

// ----- when it is sent -----

/// The leader closed a crumb long ago and the exchange refused it; now it closes the rest.
#[test]
fn a_fresh_close_does_not_wait_at_the_pace_of_a_late_one() {
    let mut core = follower("8", "8");
    owing(&mut core, "1");
    let mut now = 3_000;
    while now < 100_000 {
        core.copy_tick(now);
        for id in core.copy_book.unsettled.keys().copied().collect::<Vec<_>>() {
            core.copy_order_answered(id, &limited("HTTP 429"), now + 100);
        }
        now += 1_000;
    }
    assert_eq!(owed(&core), Some(Decimal::ONE));
    let now = 101_000;
    core.on_ws(WsEvent::Book(super::super::synthetic_book(COIN, 24.6, 3)));
    core.copy_follow(&follow(LEADER, false, 1.0, 0.0), now, false)
        .unwrap();
    assert_eq!(on_way(&core), [d("7")], "the rest goes at once");
    let id = *core.copy_book.unsettled.keys().next().unwrap();
    core.copy_order_answered(id, &limited("HTTP 429"), now + 100);
    // the exchange takes orders again a second later
    let mut waited = None;
    for at in (now + 200..now + 60_000).step_by(200) {
        core.copy_tick(at);
        if !on_way(&core).is_empty() {
            waited = Some(at - now);
            break;
        }
    }
    assert!(
        waited.is_some_and(|ms| ms <= 10_000),
        "sent after {waited:?} ms"
    );
}

/// Over the address's quota the exchange takes one order in ten seconds. The closes owed on seven
/// markets ask every 30 s for ever, and the person closes an eighth by hand.
#[test]
fn a_close_by_hand_does_not_wait_behind_the_debts() {
    let markets = super::super::synthetic_markets(16);
    let main = markets.iter().filter(|m| !m.coin.contains(':'));
    let coins: Vec<String> = main.map(|m| m.coin.clone()).take(8).collect();
    assert_eq!(coins.len(), 8);
    let positions: Vec<(&str, &str)> = coins.iter().map(|c| (c.as_str(), "2")).collect();
    let mut core = desk_holding(&positions);
    core.universe = hl_core::hip3::Universe::from_markets(markets);
    core.copied_before_done();
    for coin in &coins {
        let book = super::super::synthetic_book(coin, 24.6, 3);
        core.on_ws(WsEvent::Book(book));
        core.copied_fill(coin, LEADER, d("2"), Some(Decimal::ZERO), 500);
    }
    let why = CopyWhy {
        slippage_bps: 30.0,
        source: "test".into(),
        since_ms: 1_000,
        wanted_ms: 1_000,
        refusals: 1,
        leader: Some(LEADER.into()),
        shorts: 0,
        said_ms: 0,
    };
    for coin in &coins[..7] {
        core.owe_into(coin, false, d("2"), &why, None);
    }
    core.limiter.on_wallet_quota(now_ms());
    core.copy_tick(100_000);
    let coin = coins[7].clone();
    core.on_api(ApiRequest::Flatten { coin }).unwrap();
    let place = core
        .deferred
        .iter()
        .position(|held| held.cmd.coin() == coins[7]);
    assert_eq!(place, Some(0), "of {} held", core.deferred.len());
}

/// The desk leaves the screen (another account is chosen) while it owes a close.
#[tokio::test]
async fn a_desk_that_owes_a_close_is_not_stopped_by_a_switch() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    let active = core.on_api(ApiRequest::ActiveCount).unwrap();
    let blockers = active["blockers"].as_array().unwrap();
    assert!(!blockers.is_empty(), "{active}");
}

/// The rest of a close is under $10 and the person holds more on the market.
#[test]
fn a_small_rest_of_a_full_close_is_said() {
    let mut core = follower("5", "1");
    owing(&mut core, "1");
    core.copy_tick(20_000);
    let id = *core.copy_book.unsettled.keys().next().unwrap();
    let cloid = core.copy_book.unsettled[&id].cloid;
    let taken = ExecResult::Filled {
        total_sz: d("0.7"),
        avg_px: d("24.6"),
        oid: 1,
    };
    core.copy_order_answered(id, &taken, 20_100);
    filled(&mut core, "5", "-0.7", 20_100, Some(cloid));
    core.copy_tick(40_000);
    assert_eq!(core.copied_szi(COIN), d("0.3"), "still open");
    assert!(owed(&core).is_some() || !core.alerts.is_empty());
}

/// The leader turns over while the close of its old position is owed.
#[test]
fn a_turn_with_a_close_owed_ends_where_the_leader_is() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    core.copy_follow(&follow(LEADER, false, 0.0, 3.0), 2_100, false)
        .unwrap();
    fill_on_way(&mut core, "1", false, 2_200);
    core.copy_tick(20_000);
    let coming: Decimal = core.copy_book.unsettled.values().map(|u| u.sz).sum();
    assert_eq!(core.position_of(COIN) - coming, d("-3"));
}

// ----- a restart -----

/// KERF is killed right after a debt was sent again. The file is written before the order goes, so it
/// has the order and not the debt. The order filled.
#[test]
fn a_debt_sent_before_a_crash_is_not_sent_twice() {
    let mut before = follower("7", "2");
    owing(&mut before, "2");
    before.copy_tick(100_000);
    let cloid = before.copy_book.unsettled.values().next().unwrap().cloid;
    let mut after = started_with(&before, "5");
    after.copied_while_away(vec![away(77, "7", "-2", Some(cloid))]);
    after.copied_before_done();
    fresh_book(&mut after);
    after.copy_tick(now_ms() + 1_000);
    assert_eq!(on_way(&after), [], "the 5 left are the person's");
}

/// The same, and the order never reached the exchange: the close is still to be made.
#[test]
fn a_debt_lost_in_a_crash_is_sent_after_it() {
    let mut before = follower("7", "2");
    owing(&mut before, "2");
    before.copy_tick(100_000);
    let mut after = started_with(&before, "7");
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    fresh_book(&mut after);
    after.copy_tick(now_ms() + 1_000);
    assert_eq!(on_way(&after), [d("2")]);
}

/// The first close goes before the file is written. KERF is killed in between: the file has neither
/// the order nor a debt. The order filled, and nothing is sent a second time.
#[test]
fn a_first_close_that_no_file_knows_of_is_not_sent_twice() {
    let mut before = follower("2", "2");
    let copied: Value = before.standing.get("copied_positions").unwrap();
    let close = before.copy_follow(&follow(LEADER, false, 1.0, 0.0), 10_000, false);
    assert_eq!(close.unwrap()["sent"][0]["size"], "2");
    let cloid = before.copy_book.unsettled.values().next().unwrap().cloid;
    let mut after = desk_with_book(&[]);
    after.standing.set("copied_positions", &copied).unwrap();
    after.copied_while_away(vec![away(77, "2", "-2", Some(cloid))]);
    after.copied_before_done();
    fresh_book(&mut after);
    after.copy_tick(now_ms() + 1_000);
    assert_eq!(on_way(&after), []);
    assert_eq!(after.copied_szi(COIN), Decimal::ZERO);
}

/// A desk of `position` that starts with the file `before` has written.
pub(super) fn started_with(before: &Core, position: &str) -> Core {
    let sections = ["copied_positions", "copied_orders", "copied_closes"];
    let file: Vec<(&str, Value)> = sections
        .iter()
        .filter_map(|name| Some((*name, before.standing.get::<Value>(name)?)))
        .collect();
    let mut after = desk_with_book(&[(COIN, position)]);
    after.standing.set_together(file).unwrap();
    after
}

pub(super) fn away(tid: u64, start: &str, size: &str, cloid: Option<Cloid>) -> AwayFill {
    AwayFill {
        tid,
        time: 100_050,
        coin: COIN.into(),
        start: Some(d(start)),
        size: d(size),
        cloid: cloid.map(|cloid| cloid.to_hex()),
    }
}

pub(super) fn fresh_book(core: &mut Core) {
    core.on_ws(WsEvent::Book(super::super::synthetic_book(
        COIN,
        24.6,
        now_ms(),
    )));
}

/// Back to 1.3.0 for a while: it leaves the section it does not know as it was. There the person
/// closed, and the leader opened anew.
#[test]
fn a_debt_from_before_a_rollback_does_not_close_a_later_copy() {
    let mut before = follower("2", "2");
    owing(&mut before, "2");
    let later = follower("3", "3");
    let copied: Value = later.standing.get("copied_positions").unwrap();
    let mut after = desk_with_book(&[(COIN, "3")]);
    after.standing = std::mem::take(&mut before.standing);
    after
        .standing
        .set_together(vec![("copied_positions", copied)])
        .unwrap();
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    let now = now_ms();
    after.on_ws(WsEvent::Book(super::super::synthetic_book(COIN, 24.6, now)));
    after.copy_tick(now + 1_000);
    assert_eq!(on_way(&after), [], "its leader still holds it");
}

/// A file of 1.3.0 has no closes: what it holds is read, and nothing is owed.
#[test]
fn a_file_of_before_the_debts_is_read() {
    let old = follower("2", "2");
    let copied: Value = old.standing.get("copied_positions").unwrap();
    let mut after = desk_with_book(&[(COIN, "2")]);
    after
        .standing
        .set_together(vec![("copied_positions", copied)])
        .unwrap();
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    assert_eq!((after.copied_szi(COIN), owed(&after)), (d("2"), None));
}

// ----- the other side, and no more than that -----

/// A short that was copied: the debt buys, the copied part of it and no more, once.
#[test]
fn a_debt_on_a_short_buys_the_copied_part_once() {
    let mut core = follower("-5", "-2");
    core.copy_follow(&follow(LEADER, true, 1.0, 0.0), 1_000, false)
        .unwrap();
    let id = *core.copy_book.unsettled.keys().next().unwrap();
    core.copy_order_answered(id, &limited("HTTP 429"), 1_100);
    assert_eq!(owed(&core), Some(d("2")));
    core.copy_tick(100_000);
    let sent = core.copy_book.unsettled.values().next().unwrap().clone();
    assert_eq!(
        (sent.is_buy, sent.sz, sent.reduce_only),
        (true, d("2"), true)
    );
    let id = *core.copy_book.unsettled.keys().next().unwrap();
    let taken = ExecResult::Filled {
        total_sz: d("2"),
        avg_px: d("24.6"),
        oid: 1,
    };
    core.copy_order_answered(id, &taken, 100_100);
    core.copy_tick(101_000);
    assert_eq!(
        on_way(&core),
        [d("2")],
        "answered, not seen yet: not sent twice"
    );
    fill_on_way(&mut core, "-5", true, 100_050);
    for now in (102_000..1_000_000).step_by(1_000) {
        core.copy_tick(now);
        assert!(on_way(&core).is_empty());
    }
    assert_eq!(core.position_of(COIN), d("-3"));
}

/// The debt of one market says nothing to another, and FLATTEN ALL that closed it ends it.
#[test]
fn a_flatten_that_closed_the_position_ends_the_debt() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    core.copy_tick(20_000);
    assert_eq!(on_way(&core), [], "the sweep closes it");
    assert_eq!(owed(&core), Some(Decimal::ONE), "until it is closed");
    filled(&mut core, "1", "-1", 21_000, None);
    core.flatten = None;
    core.copy_tick(30_000);
    assert_eq!((on_way(&core), owed(&core)), (Vec::new(), None));
}

// ----- the day's figure -----

/// A LIVE desk whose snapshot shows `position` with `upnl`, stamped `at`.
fn read(core: &mut Core, position: &str, upnl: f64, at: u64) {
    core.live_positions = vec![PositionView {
        upnl: Some(upnl),
        ..held(COIN, position)
    }];
    core.copy_note_state(&main_dex(), &stamped(at), at);
}

fn day_fill(core: &mut Core, start: &str, size: &str, at: u64, realized: f64) {
    let size = d(size);
    let sz = size.abs().to_string();
    let mut fill = stream_fill(COIN, size.is_sign_positive(), &sz, at, None);
    fill.tid = at * 10 + start.parse::<u64>().unwrap();
    core.incoming_start_position = Some(d(start));
    core.day_ledger_fill(&fill, Some(realized), at);
    core.copy_note_fill(&fill);
    core.incoming_start_position = None;
}

fn total(core: &mut Core) -> f64 {
    let total = core.day_pnl_view(9_000)["total_usd"].as_f64().unwrap();
    (total * 1e6).round() / 1e6
}

/// The fills of one order carry one time: each of the six orders they may come in.
#[test]
fn three_fills_of_one_millisecond_count_once_in_every_order() {
    let fills = [("4", "-1", -10.0), ("3", "-1", -10.0), ("2", "-1", -10.0)];
    let orders = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ];
    let wrong: Vec<_> = orders
        .into_iter()
        .filter_map(|order| {
            let mut core = desk_holding(&[]);
            read(&mut core, "4", -40.0, 1);
            for at in order {
                let (start, size, realized) = fills[at];
                day_fill(&mut core, start, size, 5_000, realized);
            }
            let total = total(&mut core);
            (total != -40.0).then_some((order, total))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:?}");
}

/// The account is read flat before the closing fill is on the stream.
#[test]
fn a_loss_is_not_lost_between_the_snapshot_and_the_fill() {
    let mut core = desk_holding(&[]);
    read(&mut core, "4", -40.0, 1);
    core.live_positions.clear();
    core.copy_note_state(&main_dex(), &stamped(7_000), 7_000);
    assert_eq!(total(&mut core), -40.0);
}

/// The fill comes at last: the figure is whole again, nothing of it stays behind.
#[test]
fn a_loss_is_counted_when_its_late_fill_comes() {
    let mut core = desk_holding(&[]);
    read(&mut core, "4", -40.0, 1);
    core.live_positions.clear();
    core.copy_note_state(&main_dex(), &stamped(7_000), 7_000);
    day_fill(&mut core, "4", "-4", 6_900, -40.0);
    assert_eq!(total(&mut core), -40.0);
}

/// One was closed, one more was opened, and the fill of that never came: the account's reads show
/// 4 again, with the loss of 4.
#[test]
fn a_lost_fill_does_not_hide_a_part_of_the_loss() {
    let mut core = desk_holding(&[]);
    read(&mut core, "4", -40.0, 1);
    day_fill(&mut core, "4", "-1", 5_000, -10.0);
    let short: Vec<(u64, f64)> = (8_000..100_000)
        .step_by(1_000)
        .filter_map(|at| {
            read(&mut core, "4", -60.0, at);
            let total = total(&mut core);
            (total != -70.0).then_some((at, total))
        })
        .collect();
    assert!(
        short.is_empty(),
        "{:?} .. {:?}",
        short.first(),
        short.last()
    );
}
