// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A third reading of the copied closes: an order the file does not know of, an order that arrives
//! after its retry, a node that is behind as KERF starts, a market that is gone, a damaged section,
//! and the day's figure over turns, adds and two markets.

use super::copy_review_tests::{away, filled, follow, follower, fresh_book, on_way, owed};
use super::copy_review_tests::{fill_on_way, owing, started_with, COIN, LEADER};
use super::tests::{d, desk_holding, desk_with_book, held, main_dex, stamped, stream_fill};
use super::*;

/// The leader closes all of its position; the desk's copy of it follows. The orders that went.
fn leader_closes(core: &mut Core, now: u64) -> Vec<Decimal> {
    let _ = core.copy_follow(&follow(LEADER, false, 1.0, 0.0), now, false);
    on_way(core)
}

/// The position after `closes` (sells, reduce-only) reach the exchange in this order. One that
/// carries an `expiresAfter` is refused when it is `late`.
fn sold(core: &mut Core, start: &str, closes: &[(&UnsettledCopy, bool)]) -> Decimal {
    let now = now_ms();
    core.expiry.sample(now, now);
    let mut position = d(start);
    for (order, late) in closes {
        let cmd = ExecCmd::Place {
            req_id: 1,
            coin: COIN.into(),
            asset: 0,
            is_buy: order.is_buy,
            px: d("24"),
            sz: order.sz,
            tif: Tif::Ioc,
            reduce_only: order.reduce_only,
            cloid: order.cloid,
        };
        let expires = core.expires_after_for(Owner::Manual, &cmd, now);
        if !*late || expires.is_none() {
            position -= order.sz.min(position);
        }
    }
    position
}

fn close_on_way(core: &Core) -> UnsettledCopy {
    let mut closes = core.copy_book.unsettled.values().filter(|u| u.reduce_only);
    closes.next().expect("a close is on its way").clone()
}

// ----- an order the file does not know of -----

/// The person holds 1 and the copy 2. The copied close of 2 goes out and KERF is killed before the
/// file is written; it fills. The leader comes back with 2 and closes them: the copy closes 2.
#[test]
#[ignore = "red: a close whose record a crash lost leaves its part in the count: the next close takes the own"]
fn a_close_no_file_knows_of_does_not_make_the_persons_own_a_copy() {
    let mut before = follower("3", "2");
    let file: Value = before.standing.get("copied_positions").unwrap();
    assert_eq!(leader_closes(&mut before, 10_000), [d("2")]);
    let cloid = close_on_way(&before).cloid;

    let mut after = desk_with_book(&[(COIN, "1")]);
    after.standing.set("copied_positions", &file).unwrap();
    after.copied_while_away(vec![away(77, "3", "-2", Some(cloid))]);
    after.copied_before_done();
    fresh_book(&mut after);
    let opened = after.copy_follow(&follow(LEADER, true, 0.0, 2.0), now_ms(), false);
    assert!(opened.is_ok(), "{opened:?}");
    fill_on_way(&mut after, "1", false, 200_000);
    let closes = leader_closes(&mut after, now_ms());
    assert_eq!(closes, [d("2")], "1 of the 3 is the person's own");
}

/// The same with an open: what it bought is taken for the person's own, and stays.
#[test]
#[ignore = "red: an open whose record a crash lost is taken for the person's own and stays"]
fn an_open_no_file_knows_of_closes_with_its_leader() {
    let mut before = desk_with_book(&[]);
    before.copied_before_done();
    let opened = before.copy_follow(&follow(LEADER, true, 0.0, 2.0), 10_000, false);
    assert!(opened.is_ok(), "{opened:?}");
    let cloid = before.copy_book.unsettled.values().next().unwrap().cloid;

    let mut after = desk_with_book(&[(COIN, "2")]);
    after.copied_while_away(vec![away(77, "0", "2", Some(cloid))]);
    after.copied_before_done();
    fresh_book(&mut after);
    assert_eq!(leader_closes(&mut after, now_ms()), [d("2")]);
}

// ----- an order that arrives after its retry -----

/// The answer to a copied close is lost and the exchange does not know the order, so it is sent
/// again. The first one was only slow, and carries no time after which the exchange refuses it.
#[test]
#[ignore = "red: a copied close has no expiresAfter: a slow one and its retry both fill"]
fn a_close_that_arrives_after_its_retry_leaves_the_persons_own() {
    let mut core = follower("3", "2");
    assert_eq!(leader_closes(&mut core, now_ms()), [d("2")]);
    let id = *core.copy_book.unsettled.keys().next().unwrap();
    let slow = close_on_way(&core);
    let lost = ExecResult::Rejected {
        kind: RejectKind::Transport,
        message: "no answer".into(),
    };
    core.copy_order_answered(id, &lost, now_ms());
    core.copy_word(&slow.cloid, Decimal::ZERO);
    fresh_book(&mut core);
    core.copy_tick(now_ms() + 1_000);
    let retry = close_on_way(&core);
    assert_eq!(retry.sz, d("2"), "sent again");
    let left = sold(&mut core, "3", &[(&slow, true), (&retry, false)]);
    assert_eq!(left, Decimal::ONE, "the person's own");
}

/// A copied close is on its way as KERF is closed. The list of fills KERF reads on connecting does
/// not have it yet: the order is a moment late, or the node that answers is.
#[test]
#[ignore = "red: a close on its way over a restart is sent again unasked: both fill"]
fn a_close_on_its_way_over_a_restart_is_asked_about_before_it_is_sent_again() {
    let mut before = follower("3", "2");
    assert_eq!(leader_closes(&mut before, 10_000), [d("2")]);
    let slow = close_on_way(&before);

    let mut after = started_with(&before, "3");
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    fresh_book(&mut after);
    after.copy_tick(now_ms() + 1_000);
    let again: Vec<UnsettledCopy> = after.copy_book.unsettled.values().cloned().collect();
    let mut wire = vec![(&slow, true)];
    wire.extend(again.iter().map(|order| (order, false)));
    let left = sold(&mut after, "3", &wire);
    assert_eq!(left, Decimal::ONE, "the person's own");
}

/// ... and its fill comes before the retry: nothing is sent twice.
#[test]
fn a_fill_that_comes_right_after_a_restart_ends_the_debt() {
    let mut before = follower("3", "2");
    leader_closes(&mut before, 10_000);
    let slow = close_on_way(&before);
    let mut after = started_with(&before, "3");
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    fresh_book(&mut after);
    filled(&mut after, "3", "-2", 200_000, Some(slow.cloid));
    after.copy_tick(now_ms() + 1_000);
    assert_eq!((on_way(&after), owed(&after)), (Vec::new(), None));
}

// ----- the first snapshot after a start comes from a node that is behind -----

/// The copy opened 2, its leader closed them, the close was refused and KERF is started again. The
/// first snapshot is from before the open.
#[test]
#[ignore = "red: a first snapshot without the position drops the debt without an alert"]
fn a_debt_is_not_forgotten_for_a_first_snapshot_that_is_behind() {
    let mut before = follower("2", "2");
    owing(&mut before, "2");
    let mut after = started_with(&before, "0");
    after.copied_while_away(vec![away(77, "0", "2", None)]);
    after.copied_before_done();
    fresh_book(&mut after);
    let now = now_ms() + 1_000;
    after.copy_tick(now);
    // the next snapshot is up to date
    after.live_positions = vec![held(COIN, "2")];
    after.copy_note_state(&main_dex(), &stamped(now), now);
    after.copy_tick(now + 1_000);
    assert_eq!(on_way(&after), [d("2")], "the leader has closed it");
}

/// While KERF was closed the person turned the position over: 3 short of their own. The first
/// snapshot is from before that and shows the copy's 2.
#[test]
#[ignore = "red: the first snapshot counts more than the newer fills read before it"]
fn a_first_snapshot_that_is_behind_does_not_let_a_copy_close_the_persons_own() {
    let before = follower("2", "2");
    let mut after = started_with(&before, "2");
    after.copied_while_away(vec![away(77, "2", "-5", None)]);
    after.copied_before_done();
    fresh_book(&mut after);
    assert_eq!(after.copied_szi(COIN), Decimal::ZERO);
    let opened = after.copy_follow(&follow(LEADER, true, 0.0, 1.0), now_ms(), false);
    assert_eq!(after.copy_book.unsettled.len(), 0, "{opened:?}");
}

// ----- a debt nobody can end -----

/// The market of a debt is delisted: the exchange has settled the position, and says so in the
/// account's state only.
#[test]
fn a_debt_on_a_delisted_market_ends_with_the_position() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    let listed = super::super::synthetic_markets(1);
    core.universe = hl_core::hip3::Universe::from_markets(listed);
    core.copy_tick(20_000);
    assert!(core.copy_switch_blocker().is_some());
    core.live_positions.clear();
    core.copy_note_state(&main_dex(), &stamped(30_000), 30_000);
    core.copy_tick(31_000);
    assert_eq!(core.copy_switch_blocker(), None);
}

/// A dex is gone from the exchange as KERF starts: no state of the account is ever read for it.
#[test]
#[ignore = "red: no state of a dex that is gone is ever read: the debt never ends, not by FLATTEN ALL either"]
fn a_debt_on_a_dex_that_is_gone_does_not_hold_the_desk_for_ever() {
    const GONE: &str = "gone:XYZ";
    let mut core = desk_holding(&[]);
    core.copied_before_done();
    core.copied_fill(GONE, LEADER, d("2"), Some(Decimal::ZERO), 500);
    let why = CopyWhy::new(Some(LEADER.into()), 1_000);
    assert!(core.owe_into(GONE, false, d("2"), &why, None));
    for now in (10_000..4_000_000).step_by(5_000) {
        core.copy_note_state(&main_dex(), &stamped(now), now);
        core.copy_tick(now);
    }
    // the person does what KERF says
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    core.flatten = None;
    core.copy_note_state(&main_dex(), &stamped(4_001_000), 4_001_000);
    core.copy_tick(4_002_000);
    assert_eq!(core.copy_switch_blocker(), None);
}

// ----- the file -----

/// A section of the file cannot be read (the file itself can). What was copied is taken for the
/// person's own from then on, and no close of the leader is followed.
#[test]
#[ignore = "red: a section that cannot be read counts as empty, without a word"]
fn a_section_that_cannot_be_read_is_said() {
    let before = follower("2", "2");
    let mut file: Value = before.standing.get("copied_positions").unwrap();
    file[COIN]["szi"] = json!("two");
    let mut after = desk_with_book(&[(COIN, "2")]);
    after.standing.set("copied_positions", &file).unwrap();
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    fresh_book(&mut after);
    leader_closes(&mut after, now_ms());
    assert!(
        !on_way(&after).is_empty() || !after.alerts.is_empty(),
        "2 stay open, and nobody is told"
    );
}

// ----- the day's figure -----

/// Random numbers, the same on every machine.
struct Rnd(u64);

impl Rnd {
    fn of(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % n
    }
}

/// What a history of the day may have besides closes.
#[derive(Clone, Copy, Debug, Default)]
struct Day {
    adds: bool,
    turns: bool,
    /// a state now and then from a node that is behind
    behind: bool,
}

/// Two markets that lost before the history starts and whose price stands still since: whatever is
/// closed, added or turned over, the day has lost $70 at every moment. The states come before the
/// fills or after them. Gives the histories that have another figure at some moment (and the
/// shortest of them), and the ones that have it still when everything is told.
fn days_gone_wrong(day: Day) -> (usize, String, usize, String) {
    const COINS: [&str; 2] = ["SOAK1", "SOAK2"];
    struct Told {
        coin: usize,
        ms: u64,
        start: i64,
        size: i64,
        realized: f64,
    }
    fn state(core: &mut Core, stamp: u64, shown: [(i64, f64); 2], now: u64) {
        let rows = shown.iter().zip(COINS).filter(|((szi, _), _)| *szi != 0);
        let rows = rows.map(|((szi, upnl), coin)| PositionView {
            upnl: Some(*upnl),
            ..held(coin, &szi.to_string())
        });
        core.live_positions = rows.collect();
        core.copy_note_state(&main_dex(), &stamped(stamp), now);
    }
    fn tell(core: &mut Core, fill: &Told, tid: u64) {
        let size = fill.size.abs().to_string();
        let mut told = stream_fill(COINS[fill.coin], fill.size > 0, &size, fill.ms, None);
        told.tid = tid;
        core.incoming_start_position = Some(Decimal::from(fill.start));
        core.day_ledger_fill(&told, Some(fill.realized), fill.ms);
        core.copy_note_fill(&told);
        core.incoming_start_position = None;
    }
    let mut core = desk_with_book(&[]);
    let (mut wrong, mut lasting) = (Vec::new(), Vec::new());
    let loss = -70.0;
    for seed in 1..=3_000_u64 {
        let mut rnd = Rnd(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
        core.copy_book = CopyBook::default();
        core.day_ledger = DayLedger::default();
        let mut now = 1_000_000;
        // size and open result of each market
        let mut open = [(4_i64, -40.0_f64), (-6, -30.0)];
        let mut states = vec![(now, open)];
        let mut untold: VecDeque<Told> = VecDeque::new();
        let mut story = vec![format!("{open:?}")];
        let mut tid = 0;
        let mut was_wrong = false;
        state(&mut core, now, open, now);
        for _ in 0..40 {
            now += 1 + rnd.of(900);
            match rnd.of(7) {
                0 | 1 => {
                    let coin = rnd.of(2) as usize;
                    let (szi, upnl) = open[coin];
                    if szi == 0 {
                        continue;
                    }
                    let adds = day.adds && rnd.of(3) == 0;
                    let mut size = 1 + rnd.of(6) as i64;
                    if !adds && !day.turns {
                        size = size.min(szi.abs());
                    }
                    let size = if adds { size } else { -size } * szi.signum();
                    let closed = if adds { 0 } else { size.abs().min(szi.abs()) };
                    let realized = upnl * closed as f64 / szi.abs() as f64;
                    open[coin] = (szi + size, upnl - realized);
                    story.push(format!("{now} {coin}: {size} from {szi}, {realized}"));
                    untold.push_back(Told {
                        coin,
                        ms: now,
                        start: szi,
                        size,
                        realized,
                    });
                    states.push((now, open));
                }
                2 | 3 => {
                    if let Some(fill) = untold.pop_front() {
                        tid += 1;
                        tell(&mut core, &fill, tid);
                        let Told { coin, size, ms, .. } = fill;
                        story.push(format!("{now} told of {coin}: {size} at {ms}"));
                    }
                }
                at => {
                    let (stamp, shown) = if day.behind && at == 4 && states.len() > 1 {
                        states[states.len() - 2]
                    } else {
                        (now, open)
                    };
                    state(&mut core, stamp, shown, now);
                    story.push(format!("{now} a state of {stamp}: {shown:?}"));
                }
            }
            let total = core.day_pnl_view(now)["total_usd"].as_f64().unwrap();
            if !was_wrong && (total - loss).abs() > 1e-6 {
                was_wrong = true;
                wrong.push((
                    story.len(),
                    format!("seed {seed}: {total}\n{}", story.join("\n")),
                ));
            }
        }
        for fill in untold.drain(..) {
            tid += 1;
            tell(&mut core, &fill, tid);
        }
        now += 5_000;
        state(&mut core, now, open, now);
        let total = core.day_pnl_view(now)["total_usd"].as_f64().unwrap();
        if (total - loss).abs() > 1e-6 {
            lasting.push((
                story.len(),
                format!("seed {seed}: {total}\n{}", story.join("\n")),
            ));
        }
    }
    let shortest = |all: &mut Vec<(usize, String)>| {
        all.sort();
        all.first()
            .map(|(_, story)| story.clone())
            .unwrap_or_default()
    };
    let (first, last) = (shortest(&mut wrong), shortest(&mut lasting));
    (wrong.len(), first, lasting.len(), last)
}

#[test]
fn closes_on_two_markets_leave_the_days_loss_as_it_is() {
    let (wrong, first, _, _) = days_gone_wrong(Day::default());
    assert_eq!(wrong, 0, "of 3000\n{first}");
}

/// A state of before a close comes after the one that had it, and the fill is not told yet: the
/// loss counts with the position and once more as a part that is gone.
#[test]
#[ignore = "red: an old state after a newer one counts a loss twice until the fill is told"]
fn a_state_that_is_behind_does_not_count_a_loss_twice() {
    let day = Day {
        behind: true,
        ..Day::default()
    };
    let (wrong, first, _, _) = days_gone_wrong(day);
    assert_eq!(wrong, 0, "of 3000\n{first}");
}

/// Closes and adds within a second or two, of which a state is told before the fills: when all of
/// it is told, the figure is right again.
#[test]
#[ignore = "red: a rest of a part that is gone stays in the figure"]
fn a_position_that_is_added_to_leaves_no_part_of_a_loss_behind() {
    let day = Day {
        adds: true,
        ..Day::default()
    };
    let (_, _, lasting, last) = days_gone_wrong(day);
    assert_eq!(lasting, 0, "of 3000\n{last}");
}
