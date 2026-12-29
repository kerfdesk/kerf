// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The copy that runs, over desks made of their answers alone: a desk that says nothing, one that
//! answers late, and what the runner makes of the order the answers come in.

use super::*;

#[path = "desks_review_tests.rs"]
mod review;

const LEADER: &str = "0x00000000000000000000000000000000000000a1";
const QUICK: &str = "0x00000000000000000000000000000000000000b1";
const QUIET: &str = "0x00000000000000000000000000000000000000b2";
/// How long a test waits for what has to come: far more than it takes.
const PATIENCE: Duration = Duration::from_secs(40);

type Said = Result<Value, String>;
type Answer = Option<Said>;

/// A desk that is only its answers (`None`: none until the test gives one), and all it was asked.
struct Fake {
    link: DeskLink,
    asked: Arc<Mutex<Vec<String>>>,
    waiting: Arc<Mutex<Vec<oneshot::Sender<Said>>>>,
}

impl Fake {
    fn new(address: &str, mut answer: impl FnMut(&ApiRequest) -> Answer + Send + 'static) -> Fake {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let waiting: Arc<Mutex<Vec<_>>> = Arc::default();
        let (list, unanswered) = (asked.clone(), waiting.clone());
        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                let CoreMsg::Api(request, reply) = message else {
                    continue;
                };
                let request = match request {
                    ApiRequest::Stamped { inner, .. } => *inner,
                    other => other,
                };
                lock(&list).push(format!("{request:?}"));
                match answer(&request) {
                    Some(said) => drop(reply.send(said)),
                    None => lock(&unanswered).push(reply),
                }
            }
        });
        let link = DeskLink {
            address: address.into(),
            tx,
            copy: broadcast::channel(64).0,
            epoch: Default::default(),
        };
        Fake {
            link,
            asked,
            waiting,
        }
    }

    /// Answers every request that has waited, as a desk does that has got to them at last.
    fn answers_all(&self, said: &Answer) {
        for reply in lock(&self.waiting).drain(..) {
            let _ = reply.send(said.clone().unwrap());
        }
    }

    /// Answers the request that has waited as number `at` (0: the longest).
    fn answers(&self, at: usize, said: Value) {
        let reply = lock(&self.waiting).remove(at);
        reply.send(Ok(said)).unwrap();
    }

    fn count(&self, words: &[&str]) -> usize {
        let asked = lock(&self.asked);
        let all = |request: &&String| words.iter().all(|w| request.contains(w));
        asked.iter().filter(all).count()
    }

    async fn gets(&self, words: &[&str]) {
        until(&format!("the desk to be asked {words:?}"), || {
            self.count(words) > 0
        })
        .await;
    }
}

async fn until(what: &str, holds: impl Fn() -> bool) {
    let end = tokio::time::Instant::now() + PATIENCE;
    while !holds() {
        assert!(
            tokio::time::Instant::now() < end,
            "waited in vain for {what}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// What a desk that has nothing to say answers; `day`: what its account made today.
fn plain(request: &ApiRequest, day: f64) -> Answer {
    Some(Ok(match request {
        ApiRequest::DayPnl => json!({
            "realized_usd": day, "unrealized_usd": 0.0, "fills": 1, "complete": true, "day_start_ms": 1,
        }),
        ApiRequest::DeskSummary => json!({ "positions": [], "flattening": false }),
        ApiRequest::FlattenProgress => json!({ "account_read": true, "unread_dexs": [] }),
        ApiRequest::Warm { .. } => json!({ "fresh": true, "book": true }),
        ApiRequest::ExtPosition { .. } => json!({ "size": 0.0 }),
        _ => json!({}),
    }))
}

async fn copying(leader: &Fake, followers: &[&Fake], limit: Option<f64>) -> CopyRunner {
    let follower = |address: &str| Follower {
        address: address.into(),
        sizing: Sizing::Fixed(1.0),
        max_order_usd: None,
        max_position_usd: None,
        kill_loss_usd: None,
        enabled: true,
    };
    let config = CopyConfig {
        stagger_ms: None,
        leader: leader.link.address.clone(),
        followers: followers
            .iter()
            .map(|f| follower(&f.link.address))
            .collect(),
        slippage_bps: 100.0,
        group: GroupLimits {
            daily_loss_usd: limit,
            flatten_on_breach: true,
        },
    };
    let followers = followers
        .iter()
        .map(|f| (follower(&f.link.address), f.link.clone()))
        .collect();
    let link = leader.link.clone();
    CopyRunner::start(config, link, followers, Arc::default(), HashMap::new())
        .await
        .unwrap()
}

fn fill(tid: u64, is_buy: bool, sz: f64, start: f64) -> CopyFill {
    CopyFill {
        tid,
        coin: "BTC".into(),
        is_buy,
        sz,
        px: 40.0,
        start_position: start,
        time_ms: now_ms(),
        spot: false,
    }
}

/// The group is past its daily loss limit and one follower does not answer at all: the others are
/// flattened, and the person is told which account is not judged any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_groups_loss_limit_is_watched_though_one_desk_is_silent() {
    let leader = Fake::new(LEADER, |r| plain(r, -60.0));
    let quick = Fake::new(QUICK, |r| plain(r, 0.0));
    let quiet = Fake::new(QUIET, |_| None);
    let runner = copying(&leader, &[&quiet, &quick], Some(50.0)).await;
    leader.gets(&["FlattenAll"]).await;
    quick.gets(&["FlattenAll"]).await;
    drop(runner);
}

/// The same for a desk that falls silent while the copy runs, here in the watch over the directions:
/// the limit is reached after that, and is seen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_falls_silent_does_not_stop_the_watch() {
    let silent = Arc::new(AtomicBool::new(false));
    let lost = silent.clone();
    let leader = Fake::new(LEADER, move |r| {
        let past = lost.load(Ordering::SeqCst);
        plain(r, if past { -60.0 } else { 0.0 })
    });
    // it holds a copied position, so its direction is watched; asked for that, it says nothing more
    let quiet = Fake::new(QUIET, move |r| match r {
        ApiRequest::DeskSummary => Some(Ok(json!({ "positions": [
            { "coin": "BTC", "szi": "1", "copied": "1", "copied_from": LEADER },
        ]}))),
        ApiRequest::ExtPosition { .. } => {
            silent.store(true, Ordering::SeqCst);
            None
        }
        _ if silent.load(Ordering::SeqCst) => None,
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&quiet], Some(50.0)).await;
    leader.gets(&["FlattenAll"]).await;
    drop(runner);
}

/// A desk whose day can no longer be read is named to the person, on a desk that answers and in the
/// status of the copy, once; its return is said too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_does_not_answer_is_named_to_the_person() {
    let silent = Arc::new(AtomicBool::new(true));
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let held = silent.clone();
    let quiet = Fake::new(QUIET, move |r| {
        if held.load(Ordering::SeqCst) {
            None
        } else {
            plain(r, 0.0)
        }
    });
    let runner = copying(&leader, &[&quiet], Some(50.0)).await;
    let who = short(QUIET);
    leader
        .gets(&["GroupNote", &who, "does not answer", "critical: true"])
        .await;
    let said = |words: &str| {
        let events = runner.status().events;
        let of = events.iter().filter(|e| e.follower == QUIET);
        of.filter(|e| e.text.contains(words)).count()
    };
    assert_eq!(said("does not answer"), 1);
    silent.store(false, Ordering::SeqCst);
    quiet.answers_all(&figure(0.0, 0.0, 1));
    until("its return to be said", || said("answers again") == 1).await;
    assert_eq!(leader.count(&["GroupNote", "does not answer"]), 1);
}

/// A day's figure, of the day that began at `day_start_ms`.
fn figure(realized: f64, unrealized: f64, day_start_ms: u64) -> Answer {
    Some(Ok(json!({
        "realized_usd": realized, "unrealized_usd": unrealized, "fills": 1, "complete": true,
        "day_start_ms": day_start_ms,
    })))
}

/// A desk that answers for its day until `answered` reads of it were made, and is silent about it then.
fn falls_silent(address: &str, answered: usize, day: impl Fn() -> Answer + Send + 'static) -> Fake {
    let mut asked = 0;
    Fake::new(address, move |r| match r {
        ApiRequest::DayPnl => {
            asked += 1;
            (asked <= answered).then(&day).flatten()
        }
        other => plain(other, 0.0),
    })
}

/// One account said +$80 and then nothing more, another is at -$170: the group is past its limit of
/// $100, as far as anybody can tell, and the gain nobody can read covers it for a while only.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_gain_that_can_no_longer_be_read_covers_no_loss() {
    let leader = Fake::new(LEADER, |r| plain(r, -170.0));
    let quiet = falls_silent(QUIET, 3, || figure(80.0, 0.0, 1));
    let runner = copying(&leader, &[&quiet], Some(100.0)).await;
    let closed = || leader.count(&["FlattenAll"]) == 1;
    until("the group to be closed", closed).await;
    let ended = lock(&runner.status).ended.clone().unwrap();
    assert!(ended.contains("lost $170.00"), "{ended}");
}

/// The same gain, and the desk leaves a few reads in a row unanswered: nothing is closed for that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_few_missed_answers_do_not_close_the_group() {
    let leader = Fake::new(LEADER, |r| plain(r, -170.0));
    let mut reads = 0;
    let late = Fake::new(QUIET, move |r| match r {
        ApiRequest::DayPnl => {
            reads += 1;
            (reads != 3).then(|| plain(r, 80.0)).flatten()
        }
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&late], Some(100.0)).await;
    let hangs = || !lock(&late.waiting).is_empty();
    until("a question that hangs", hangs).await;
    let before = leader.count(&["DayPnl"]);
    let missed = || leader.count(&["DayPnl"]) >= before + 4;
    until("a few rounds without an answer", missed).await;
    late.answers(0, figure(80.0, 0.0, 1).unwrap().unwrap());
    until("the reads", || late.count(&["DayPnl"]) >= 9).await;
    assert_eq!(lock(&runner.status).ended, None);
    assert_eq!(leader.count(&["FlattenAll"]), 0);
}

/// A desk that takes `wait` for each answer about its day, one after another, as the one thread of a desk does.
fn slow(address: &str, wait: Duration, day: f64) -> Fake {
    let desk = Fake::new(address, |r| match r {
        ApiRequest::DayPnl => None,
        other => plain(other, 0.0),
    });
    let waiting = desk.waiting.clone();
    tokio::spawn(async move {
        loop {
            let next = lock(&waiting).pop();
            tokio::time::sleep(next.as_ref().map_or(Duration::from_millis(5), |_| wait)).await;
            if let Some(reply) = next {
                let _ = reply.send(figure(day, 0.0, 1).unwrap());
            }
        }
    });
    desk
}

/// One account is at +$80 and its desk takes 0.9 s, or 3 s, for every answer; another goes to -$170 and then to -$190,
/// the limit is $100. The gain counts all the time; the round in which the other says -$190 closes the group, it does
/// not wait for the slow desk; and that one has one question at a time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_answer_of_a_slow_desk_counts_and_no_round_waits_for_it() {
    let tries = [900, 3_000].map(|wait| {
        tokio::spawn(async move {
            let mut reads = 0;
            let leader = Fake::new(LEADER, move |r| match r {
                ApiRequest::DayPnl => {
                    reads += 1;
                    let day = match reads {
                        ..=8 => 0.0,
                        9..=20 => -170.0,
                        _ => -190.0,
                    };
                    plain(r, day)
                }
                other => plain(other, 0.0),
            });
            let slow = slow(QUIET, Duration::from_millis(wait), 80.0);
            let runner = copying(&leader, &[&slow], Some(100.0)).await;
            leader.gets(&["FlattenAll"]).await;
            let ended = lock(&runner.status).ended.clone().unwrap();
            assert!(ended.contains("lost $110.00"), "{wait} ms: {ended}");
            assert_eq!(leader.count(&["DayPnl"]), 21, "{wait} ms");
            let events = runner.status().events;
            let said = |words: &str| events.iter().filter(|e| e.text.contains(words)).count();
            assert_eq!(said("answers again"), 0, "{wait} ms: {events:?}");
            if wait == 3_000 {
                assert!(slow.count(&["DayPnl"]) < 11, "a question on top of another");
                assert_eq!(said("does not answer"), 1, "{events:?}");
            }
        })
    });
    for one in tries {
        one.await.unwrap();
    }
}

/// A desk that never answers has the one question, however many rounds go by.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_never_answers_is_asked_once() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let quiet = Fake::new(QUIET, |_| None);
    let runner = copying(&leader, &[&quiet], Some(100.0)).await;
    until("the rounds", || leader.count(&["DayPnl"]) >= 14).await;
    assert_eq!(quiet.count(&["DayPnl"]), 1);
    let events = runner.status().events;
    let named = events.iter().filter(|e| e.text.contains("does not answer"));
    assert_eq!(named.count(), 1, "{events:?}");
}

/// The desk ends with a question open, and the answer to it still comes: a loss past the limit. It is the last that is
/// known of that account, and it counts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_last_word_of_a_desk_that_ended_counts() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let mut quiet = falls_silent(QUIET, 2, || figure(0.0, 0.0, 1));
    let end = review::an_end_of(&mut quiet);
    let _runner = copying(&leader, &[&quiet], Some(50.0)).await;
    let hangs = || !lock(&quiet.waiting).is_empty();
    until("a question that hangs", hangs).await;
    end.abort();
    until("the end", || quiet.link.tx.is_closed()).await;
    quiet.answers(0, figure(-60.0, 0.0, 1).unwrap().unwrap());
    leader.gets(&["FlattenAll"]).await;
}

/// The copy is stopped with a question open, another desk has taken the place of the one that was asked, and a new copy
/// runs: the answer of the old one is nothing to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_meant_for_the_copy_before_counts_in_no_other() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let old = falls_silent(QUIET, 0, || None);
    let before = copying(&leader, &[&old], Some(50.0)).await;
    old.gets(&["DayPnl"]).await;
    drop(before);
    let new = Fake::new(QUIET, |r| plain(r, 0.0));
    let runner = copying(&leader, &[&new], Some(50.0)).await;
    old.answers_all(&figure(-1_000.0, 0.0, 1));
    until("the reads", || new.count(&["DayPnl"]) >= 4).await;
    assert_eq!(lock(&runner.status).ended, None);
    assert_eq!(leader.count(&["FlattenAll"]), 0);
}

/// What an account realized yesterday is not of this day, neither a gain nor a loss, though its desk
/// has said nothing since midnight: the group's day is the other account's, here $`today`.
async fn over_midnight(yesterday: f64, today: f64) -> (Fake, CopyRunner) {
    let mut reads = 0;
    let leader = Fake::new(LEADER, move |r| match r {
        ApiRequest::DayPnl => {
            reads += 1;
            match reads <= 3 {
                true => figure(0.0, 0.0, 1),
                false => figure(today, 0.0, 2),
            }
        }
        other => plain(other, 0.0),
    });
    let quiet = falls_silent(QUIET, 3, move || figure(yesterday, 0.0, 1));
    let runner = copying(&leader, &[&quiet], Some(100.0)).await;
    (leader, runner)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_gain_of_yesterday_covers_no_loss_of_today() {
    let (leader, _runner) = over_midnight(80.0, -120.0).await;
    let closed = || leader.count(&["FlattenAll"]) == 1;
    until("the group to be closed", closed).await;
    // (at the first read of the new day, not once the gain is too old to be trusted)
    let reads = leader.count(&["DayPnl"]);
    assert!(reads < 9, "closed after {reads} reads");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_loss_of_yesterday_is_not_added_to_today() {
    let (leader, runner) = over_midnight(-80.0, -30.0).await;
    until("the reads", || leader.count(&["DayPnl"]) >= 16).await;
    assert_eq!(lock(&runner.status).ended, None);
    assert_eq!(leader.count(&["FlattenAll"]), 0);
}

/// FLATTEN ALL ACCOUNTS on a desk that knows of no position and has not had the account read since
/// the press: it is not called flat. Once it is read, it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_not_read_since_the_press_is_not_called_flat() {
    let read = Arc::new(AtomicBool::new(false));
    let known = read.clone();
    let desk = Fake::new(QUICK, move |r| match r {
        ApiRequest::DeskSummary => Some(Ok(json!({ "positions": [], "flattening": true }))),
        ApiRequest::FlattenProgress if known.load(Ordering::SeqCst) => plain(r, 0.0),
        ApiRequest::FlattenProgress => Some(Ok(
            json!({ "account_read": false, "unread_dexs": ["", "xyz"] }),
        )),
        other => plain(other, 0.0),
    });
    let target = Target {
        name: "Hedge".into(),
        link: desk.link.clone(),
    };
    let targets = [target];
    let wait = Duration::from_millis(600);
    let told = flatten_all(&targets, wait).await.remove(0);
    assert!(told.ok && !told.settled, "{told:?}");
    assert!(told.text.contains("UNKNOWN"), "{told:?}");
    assert!(told.text.contains("the xyz dex"), "{told:?}");
    assert_eq!(told.positions_left, None);
    read.store(true, Ordering::SeqCst);
    let told = flatten_all(&targets, wait).await.remove(0);
    assert!(told.settled && told.text.starts_with("flat:"), "{told:?}");
}

/// The opening size of every copy `desk` was asked for, in their order.
fn opens(desk: &Fake) -> Vec<f64> {
    let size = |request: &String| {
        let at = request.find("open_sz: ")? + "open_sz: ".len();
        let end = request[at..].find([',', ' ', '}'])?;
        request[at..at + end].parse().ok()
    };
    let asked = lock(&desk.asked);
    let copies = asked.iter().filter(|r| r.starts_with("CopyFollow("));
    copies.filter_map(size).collect()
}

fn under_the_minimum(size: f64) -> Value {
    json!({ "sent": [], "skipped": [format!("an open of {size} ($4.00) {}", crate::core::OPEN_UNDER_MIN)] })
}

/// A leader and a follower that answers its copies when the test says so.
async fn late_follower() -> (Fake, Fake, CopyRunner) {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let late = Fake::new(QUICK, |r| match r {
        ApiRequest::CopyFollow(_) => None,
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&late], None).await;
    (leader, late, runner)
}

/// The next copy `late` is asked for after `fill`, by its opening size.
async fn copied(leader: &Fake, late: &Fake, fill: CopyFill) -> f64 {
    let before = opens(late).len();
    leader.link.copy.send(fill).unwrap();
    until("the next copy", || opens(late).len() > before).await;
    opens(late)[before]
}

/// An open too small to send, whose answer came after the leader had closed again: nothing is owed
/// for it, the leader is out of that trade.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_small_open_the_leader_took_back_is_not_opened_later() {
    let (leader, late, runner) = late_follower().await;
    assert_eq!(copied(&leader, &late, fill(1, true, 0.1, 0.0)).await, 0.1);
    copied(&leader, &late, fill(2, false, 0.1, 0.1)).await;
    late.answers(1, json!({ "sent": [], "skipped": [] }));
    late.answers(0, under_the_minimum(0.1));
    let told = || runner.status().followers[0].skipped == 2;
    until("both answers to be taken in", told).await;
    let next = copied(&leader, &late, fill(3, true, 0.2, 0.0)).await;
    assert_eq!(next, 0.2, "the trade the leader closed came back");
}

/// Two small opens on their way at once: both are owed, not the one answered last.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_small_opens_on_their_way_at_once_are_both_owed() {
    let (leader, late, runner) = late_follower().await;
    copied(&leader, &late, fill(1, true, 0.25, 0.0)).await;
    copied(&leader, &late, fill(2, true, 0.5, 0.25)).await;
    late.answers(0, under_the_minimum(0.25));
    late.answers(0, under_the_minimum(0.5));
    let told = || runner.status().followers[0].skipped == 2;
    until("both answers to be taken in", told).await;
    let next = copied(&leader, &late, fill(3, true, 1.0, 0.75)).await;
    assert_eq!(next, 1.75);
}

/// The market of the leader's open takes its time to be ready at the follower's desk, that of the close
/// after it does not: the close goes out behind the open all the same, or the follower would be left
/// with the open.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_does_not_overtake_the_open_it_closes() {
    let leader = Fake::new(LEADER, |r| plain(r, 0.0));
    let mut warmed = 0;
    let follower = Fake::new(QUICK, move |r| match r {
        // the first is asked as the burst begins, the second for the order that opens
        ApiRequest::Warm { .. } => {
            warmed += 1;
            (warmed != 2).then(|| plain(r, 0.0)).flatten()
        }
        other => plain(other, 0.0),
    });
    let runner = copying(&leader, &[&follower], None).await;
    leader.link.copy.send(fill(1, true, 0.1, 0.0)).unwrap();
    let second = || follower.count(&["Warm"]) == 2;
    until("the open to wait for its market", second).await;
    leader.link.copy.send(fill(2, false, 0.1, 0.1)).unwrap();
    until("both copies", || opens(&follower).len() == 2).await;
    assert_eq!(opens(&follower), [0.1, 0.0]);
    drop(runner);
}
