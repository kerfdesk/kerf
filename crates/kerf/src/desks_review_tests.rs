// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of the copy that runs: what its neighbours in `desks_runner_tests.rs` do not
//! try. A test marked `red` shows something that is still wrong, and what is expected instead.

use super::*;
use std::sync::atomic::AtomicU64;

/// Every request reaches the desk only after the milliseconds this returns (none at first): a desk
/// with a queue of work before each answer.
fn behind_a_queue(desk: &mut Fake) -> Arc<AtomicU64> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let core = std::mem::replace(&mut desk.link.tx, tx);
    let late: Arc<AtomicU64> = Arc::default();
    let wait = late.clone();
    tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            let (core, wait) = (core.clone(), wait.load(Ordering::SeqCst));
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                let _ = core.send(message);
            });
        }
    });
    late
}

/// What ends the desk, as a switch of network ends the one on screen: its link leads nowhere then.
pub(super) fn an_end_of(desk: &mut Fake) -> tokio::task::AbortHandle {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let core = std::mem::replace(&mut desk.link.tx, tx);
    let passes = tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            let _ = core.send(message);
        }
    });
    passes.abort_handle()
}

fn on(coin: &str, mut fill: CopyFill) -> CopyFill {
    fill.coin = coin.into();
    fill
}

/// The copies `desk` was asked for, as they were asked.
fn copies(desk: &Fake) -> Vec<String> {
    let asked = lock(&desk.asked);
    let copies = asked.iter().filter(|r| r.starts_with("CopyFollow("));
    copies.cloned().collect()
}

// ---- the group's loss limit ----

/// An account at +$80 answers every question, from some moment on each after 0.9 s; another is at
/// -$170. The group is at -$90, inside its limit of $100, and nothing is to be closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_answers_late_does_not_get_the_group_closed_inside_its_limit() {
    let leader = Fake::new(LEADER, |r| plain(r, -170.0));
    let mut busy = Fake::new(QUIET, |r| plain(r, 80.0));
    let late = behind_a_queue(&mut busy);
    let runner = copying(&leader, &[&busy], Some(100.0)).await;
    until("the first figures", || busy.count(&["DayPnl"]) >= 3).await;
    late.store(900, Ordering::SeqCst);
    let before = busy.count(&["DayPnl"]);
    until("the reads", || {
        busy.count(&["DayPnl"]) >= before + 16 || leader.count(&["FlattenAll"]) > 0
    })
    .await;
    let ended = lock(&runner.status).ended.clone();
    assert_eq!(ended, None, "every question was answered with +$80");
}

/// The other side of it: the account that answers after 0.9 s is the one that loses, past the limit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_loss_of_a_desk_that_answers_late_reaches_the_limit() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let mut busy = Fake::new(QUIET, |r| plain(r, -60.0));
    behind_a_queue(&mut busy).store(900, Ordering::SeqCst);
    let _runner = copying(&leader, &[&busy], Some(50.0)).await;
    let closed = || leader.count(&["FlattenAll"]) == 1;
    until("the group to be closed", closed).await;
}

/// An account said -$80 and has been silent since, far longer than a gain is trusted. Its loss still
/// counts: the group is closed as soon as another one has lost $30 of the $100.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_loss_of_a_silent_account_goes_on_counting() {
    let mut reads = 0;
    let leader = Fake::new(LEADER, move |r| match r {
        ApiRequest::DayPnl => {
            reads += 1;
            plain(r, if reads > 14 { -30.0 } else { 0.0 })
        }
        other => plain(other, 0.0),
    });
    let quiet = falls_silent(QUIET, 3, || figure(-80.0, 0.0, 1));
    let runner = copying(&leader, &[&quiet], Some(100.0)).await;
    let closed = || leader.count(&["FlattenAll"]) == 1;
    until("the group to be closed", closed).await;
    let ended = lock(&runner.status).ended.clone().unwrap();
    assert!(ended.contains("lost $110.00"), "{ended}");
    assert!(leader.count(&["DayPnl"]) > 14);
}

/// A desk that answers one question in five: its gain is never older than a few seconds, and goes on
/// covering the loss of the other.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_answer_now_and_then_keeps_a_gain_trusted() {
    let leader = Fake::new(LEADER, |r| plain(r, -170.0));
    let mut reads = 0;
    let rare = Fake::new(QUIET, move |r| match r {
        ApiRequest::DayPnl => {
            reads += 1;
            if reads % 5 == 1 {
                plain(r, 80.0)
            } else {
                Some(Err("busy".to_string()))
            }
        }
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&rare], Some(100.0)).await;
    until("the reads", || rare.count(&["DayPnl"]) >= 23).await;
    assert_eq!(lock(&runner.status).ended, None);
    assert_eq!(leader.count(&["FlattenAll"]), 0);
}

/// A desk that says nothing of its day by itself: each question hangs until the test answers it.
fn hangs_each_time(address: &str) -> Fake {
    falls_silent(address, 0, || None)
}

/// The day of `desk` is `day` in the answer to the question that hangs now, and the next question hangs again.
async fn answers_late(desk: &Fake, day: f64) {
    until("a question that hangs", || !lock(&desk.waiting).is_empty()).await;
    let asked = desk.count(&["DayPnl"]);
    desk.answers(0, figure(day, 0.0, 1).unwrap().unwrap());
    until("the next question", || desk.count(&["DayPnl"]) > asked).await;
}

/// Two answers in a row come late, +$80 and +$90, and the other account goes to -$185: with the newer one the group is
/// at -$95, inside its limit of $100. A third says that the gain is gone, and the group is closed at -$185.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_several_late_answers_the_newest_counts() {
    let other = Arc::new(AtomicU64::new(0));
    let lost = other.clone();
    let leader = Fake::new(LEADER, move |r| {
        plain(r, -(lost.load(Ordering::SeqCst) as f64))
    });
    let slow = hangs_each_time(QUIET);
    let runner = copying(&leader, &[&slow], Some(100.0)).await;
    answers_late(&slow, 80.0).await;
    answers_late(&slow, 90.0).await;
    other.store(185, Ordering::SeqCst);
    let before = leader.count(&["DayPnl"]);
    until("three rounds", || {
        leader.count(&["DayPnl"]) > before + 3 || leader.count(&["FlattenAll"]) > 0
    })
    .await;
    assert_eq!(lock(&runner.status).ended, None);
    answers_late(&slow, 0.0).await;
    leader.gets(&["FlattenAll"]).await;
    let ended = lock(&runner.status).ended.clone().unwrap();
    assert!(ended.contains("lost $185.00"), "{ended}");
}

/// The answer that was late says -$60, past the limit of $50; the desk is back and says +$5 to the next question of the
/// same round. The older word closes nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_loss_does_not_count_over_a_newer_answer() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let mut reads = 0;
    let back = Fake::new(QUIET, move |r| match r {
        ApiRequest::DayPnl => {
            reads += 1;
            (reads != 2).then(|| plain(r, 5.0)).flatten()
        }
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&back], Some(50.0)).await;
    until("a question that hangs", || !lock(&back.waiting).is_empty()).await;
    // the round that asked is over
    let before = leader.count(&["DayPnl"]);
    until("the next round", || leader.count(&["DayPnl"]) > before).await;
    back.answers(0, figure(-60.0, 0.0, 1).unwrap().unwrap());
    until("the reads", || back.count(&["DayPnl"]) >= 5).await;
    assert_eq!(lock(&runner.status).ended, None);
    assert_eq!(leader.count(&["FlattenAll"]), 0);
}

// ---- no close is lost ----

/// Four trades on one market at once. The market of one follower is not ready for the second of them;
/// the other follower does not wait for it, and both get the four in the order of the leader.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_follower_gets_the_trades_of_a_market_in_their_order() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let mut warmed = 0;
    let slow = Fake::new(QUICK, move |r| match r {
        ApiRequest::Warm { .. } => {
            warmed += 1;
            let ready = warmed != 2 && warmed != 5;
            ready.then(|| plain(r, 0.0)).flatten()
        }
        other => plain(other, 0.0),
    });
    let other = Fake::new(QUIET, |r| plain(r, 0.0));
    let _runner = copying(&leader, &[&slow, &other], None).await;
    let trades = [
        fill(1, true, 0.5, 0.0),
        fill(2, false, 0.5, 0.5),
        fill(3, true, 0.75, 0.0),
        fill(4, false, 0.75, 0.75),
    ];
    for trade in trades {
        leader.link.copy.send(trade).unwrap();
    }
    for desk in [&other, &slow] {
        until("the four copies", || opens(desk).len() == 4).await;
        assert_eq!(opens(desk), [0.5, 0.0, 0.75, 0.0]);
    }
}

/// The leader closes twelve markets in one moment, the group's limit is judged before each copy, and
/// one account does not answer: the other follower gets all twelve, each whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twelve_markets_closed_at_once_are_closed_beside_a_silent_desk() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let quick = Fake::new(QUICK, |r| plain(r, 0.0));
    let quiet = Fake::new(QUIET, |_| None);
    let _runner = copying(&leader, &[&quiet, &quick], Some(1_000.0)).await;
    for at in 0..12u64 {
        let close = on(&format!("M{at}"), fill(at + 1, false, 1.0, 1.0));
        leader.link.copy.send(close).unwrap();
    }
    until("twelve copies", || copies(&quick).len() == 12).await;
    for at in 0..12 {
        let whole = [format!("coin: \"M{at}\""), "part: 1.0".to_string()];
        let of = |copy: &&String| whole.iter().all(|w| copy.contains(w.as_str()));
        assert_eq!(copies(&quick).iter().filter(of).count(), 1, "M{at}");
    }
}

/// The leader closes its whole position against a hundred small orders, more than the runner is told
/// of (here 64, in the program 256): it is flat, and so must the follower be.
#[tokio::test]
#[ignore = "red: the fills that were missed make the copied part of a whole close smaller, and the follower keeps the rest"]
async fn a_whole_close_of_more_fills_than_the_runner_is_told_of_closes_the_whole_copy() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let follower = Fake::new(QUICK, |r| plain(r, 0.0));
    let runner = copying(&leader, &[&follower], None).await;
    let of = |at: u64| fill(at, false, 1.0, (101 - at) as f64);
    leader.link.copy.send(of(1)).unwrap();
    follower.gets(&["Warm"]).await;
    // one message of the exchange: the runner gets no turn between its fills
    for at in 2..=100 {
        leader.link.copy.send(of(at)).unwrap();
    }
    until("the copy", || copies(&follower).len() == 1).await;
    let copy = copies(&follower).remove(0);
    let missed = runner.status().missed;
    assert!(copy.contains("part: 1.0"), "missed {missed}: {copy}");
}

/// A turn whose new side is too small to send, and the leader leaves that side again; the answers
/// come the other way round. Nothing of it is opened later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_small_turn_the_leader_took_back_is_not_opened_later() {
    let (leader, late, runner) = late_follower().await;
    assert_eq!(copied(&leader, &late, fill(1, true, 0.5, 0.0)).await, 0.5);
    late.answers(0, json!({ "sent": ["buy 0.5"], "skipped": [] }));
    let turned = copied(&leader, &late, fill(2, false, 0.6, 0.5)).await;
    assert!((turned - 0.1).abs() < 1e-9, "{turned}");
    copied(&leader, &late, fill(3, true, 0.1, -0.1)).await;
    late.answers(1, json!({ "sent": [], "skipped": [] }));
    late.answers(0, under_the_minimum(0.1));
    let told = || runner.status().followers[0].skipped == 2;
    until("both answers to be taken in", told).await;
    let next = copied(&leader, &late, fill(4, false, 0.75, 0.0)).await;
    assert_eq!(next, 0.75, "the side the leader left came back");
}

/// A follower passes its own loss limit while the copy of an open waits for its market: the open does
/// not leave, and the close behind it does all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_that_is_held_back_lets_the_close_behind_it_go() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let follower = Fake::new(QUICK, |r| match r {
        ApiRequest::Warm { .. } => None,
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&follower], None).await;
    leader.link.copy.send(fill(1, true, 0.5, 0.0)).unwrap();
    until("the open to wait", || follower.count(&["Warm"]) >= 2).await;
    let stop = "past its limit".to_string();
    lock(&runner.status).followers[0].stopped = Some(stop);
    leader.link.copy.send(fill(2, false, 0.5, 0.5)).unwrap();
    until("the close", || !copies(&follower).is_empty()).await;
    assert_eq!(opens(&follower), [0.0]);
    assert!(copies(&follower)[0].contains("part: 1.0"));
}

/// The clock of this computer is five seconds ahead of the exchange's, and the leader closes right
/// after the start: it is not a trade of the past.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: with the computer's clock ahead, what the leader does after the start is taken for its history and dropped without a word"]
async fn a_close_after_the_start_is_copied_though_this_computers_clock_is_ahead() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let follower = Fake::new(QUICK, |r| plain(r, 0.0));
    let _runner = copying(&leader, &[&follower], None).await;
    let mut close = fill(1, false, 1.0, 1.0);
    close.time_ms -= 5_000;
    leader.link.copy.send(close).unwrap();
    until("the close", || copies(&follower).len() == 1).await;
}

// ---- the end ----

/// FLATTEN ALL ACCOUNTS while a copy waits for its market: it does not leave any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_that_waits_for_its_market_does_not_leave_after_the_button() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let follower = Fake::new(QUICK, |r| match r {
        ApiRequest::Warm { .. } => None,
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&follower], None).await;
    leader.link.copy.send(fill(1, true, 0.5, 0.0)).unwrap();
    until("the open to wait", || follower.count(&["Warm"]) >= 2).await;
    runner.halt("the button");
    let waiting = std::mem::take(&mut *lock(&follower.waiting));
    for reply in waiting {
        let _ = reply.send(Ok(json!({ "fresh": true, "book": true })));
    }
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(copies(&follower), Vec::<String>::new());
}

/// A desk that took the button and says nothing of how far it is: it is not called flat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_does_not_say_how_far_it_is_is_not_called_flat() {
    let desk = Fake::new(QUICK, |r| match r {
        ApiRequest::FlattenProgress => None,
        other => plain(other, 0.0),
    });
    let target = Target {
        name: "Hedge".into(),
        link: desk.link.clone(),
    };
    let told = flatten_all(&[target], Duration::from_millis(600)).await;
    assert!(told[0].ok && !told[0].settled, "{told:?}");
    assert!(!told[0].text.contains("flat:"), "{told:?}");
    assert_eq!(told[0].positions_left, None);
}

/// The leader's desk is ended while the copy runs: no fill will come any more, and the copy says that
/// it is over.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_whose_leader_has_no_desk_any_more_does_not_go_on_as_running() {
    let mut leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let end = an_end_of(&mut leader);
    let follower = Fake::new(QUICK, |r| plain(r, 0.0));
    let runner = copying(&leader, &[&follower], None).await;
    // the test's own hold on the channel goes with the desk, as the core's does
    leader.link.copy = broadcast::channel(1).0;
    end.abort();
    follower.gets(&["GroupNote", "does not answer"]).await;
    let before = follower.count(&["DayPnl"]);
    until("two more reads", || {
        follower.count(&["DayPnl"]) > before + 1
    })
    .await;
    let status = runner.status();
    let said: Vec<&String> = status.events.iter().map(|e| &e.text).collect();
    assert!(!status.running, "{said:?}");
}

/// The leader's desk is gone and its followers hold what they copied: the group's loss limit goes on watching them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_followers_of_a_leader_without_a_desk_keep_the_groups_limit() {
    let lost = Arc::new(AtomicU64::new(0));
    let day = lost.clone();
    let mut leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let end = an_end_of(&mut leader);
    let follower = Fake::new(QUICK, move |r| {
        plain(r, -(day.load(Ordering::SeqCst) as f64))
    });
    let runner = copying(&leader, &[&follower], Some(50.0)).await;
    follower.gets(&["DayPnl"]).await;
    end.abort();
    until("the end of the copy", || !runner.status().running).await;
    lost.store(60, Ordering::SeqCst);
    follower.gets(&["FlattenAll"]).await;
}

/// The same end, as the person is told of it: the page has a line for why a copy ended by itself, and the followers are
/// left with their positions.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: the reason is only in the list of events, the page's line for it stays empty"]
async fn a_copy_that_ended_with_its_leaders_desk_says_why() {
    let mut leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let end = an_end_of(&mut leader);
    let follower = Fake::new(QUICK, |r| plain(r, 0.0));
    let runner = copying(&leader, &[&follower], None).await;
    end.abort();
    until("the end of the copy", || !runner.status().running).await;
    let status = runner.status();
    assert!(status.ended.is_some(), "{:?}", status.events);
}
