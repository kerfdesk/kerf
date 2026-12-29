// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The second reading of the doors for programs: what the first tests did not walk through. A test marked
//! `#[ignore = "red: ..."]` shows something that is still wrong.

use super::*;
use axum::extract::State;

/// The answer of a door, as a program reads it.
async fn read(response: Response) -> (u16, String) {
    let status = response.status().as_u16();
    let body = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&body).to_string())
}

/// What a request of a program does once it is let in with `admitted`.
async fn goes(desk: &Desk, admitted: &Admitted, body: Value) -> (u16, String) {
    let state = desk.state.clone();
    ADMITTED
        .scope(admitted.clone(), async move {
            if body.get("intent").is_some() {
                let bytes = Bytes::from(body.to_string());
                read(intents::create(State(state), Ok(bytes)).await).await
            } else {
                read(run_signal(&state, body).await).await
            }
        })
        .await
}

/// A request that comes while the desk is locked, and what the lock was for: a switch to `to`, or a moment's work on the
/// desk that stays. Gives back what let the request in and the desk that left.
async fn comes_locked(desk: &Desk, to: Option<CoreHandle>) -> (Admitted, Option<CoreHandle>) {
    let mut locked = desk.state.core.write().await;
    let mut one = Box::pin(admit(&desk.state, Key::Token(TOKEN.into())));
    tokio::select! {
        biased;
        _ = &mut one => panic!("let in at a locked desk"),
        () = std::future::ready(()) => {}
    }
    let left = to.map(|to| desk.state.board.put(&mut locked, to));
    drop(locked);
    (one.await, left)
}

/// PAPER is open and a program has just spoken to it; the LIVE desk that is opened next holds a long of 4.
async fn paper_and_a_live_desk_with_a_position() -> (Desk, CoreHandle) {
    let desk = Desk::open(5_000.0).await;
    let live = desk.other(Network::Testnet, ExecMode::Live);
    let paper = desk.put(live).await;
    desk.trade(true, 4.0).await;
    let live = desk.put(paper).await;
    let (status, body) = desk
        .post("/api/ext/v1/signals", Door::SignalMaker.body("first"))
        .await;
    assert_eq!(status, 200, "{body}");
    (desk, live)
}

/// The closes a program can ask for.
fn closes() -> [(&'static str, Value); 3] {
    [
        (
            "close_position",
            json!({ "signal_id": "c-1", "action": "close_position", "coin": COIN, "maker": false }),
        ),
        (
            "half of it",
            json!({ "signal_id": "c-1", "action": "close_position", "coin": COIN, "maker": false, "fraction": 0.5 }),
        ),
        (
            "chase_exit",
            json!({ "intent": "chase_exit", "client_id": "c-1", "coin": COIN }),
        ),
    ]
}

/// "Closes and cancels are never carried over to another desk either" (docs/extensions.md). A bot closes its PAPER
/// position in the moment the person goes LIVE: the LIVE position is another one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_close_that_comes_during_a_switch_does_not_close_the_next_desks_position() {
    let mut wrong = Vec::new();
    for (name, body) in closes() {
        let (desk, live) = paper_and_a_live_desk_with_a_position().await;
        let (admitted, paper) = comes_locked(&desk, Some(live)).await;
        let (status, answer) = goes(&desk, &admitted, body).await;
        paper.unwrap().shutdown().await;
        if (status, code_of(&answer).as_str()) != (409, "desk_changed") {
            wrong.push(format!("{name}: {status} {}", data_of(&answer)));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// The same for FLATTEN ALL: what is sold at the market is the other desk's whole account.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_flatten_all_that_comes_during_a_switch_does_not_flatten_the_next_desk() {
    let (desk, live) = paper_and_a_live_desk_with_a_position().await;
    let (admitted, paper) = comes_locked(&desk, Some(live)).await;
    let body = json!({ "signal_id": "f-1", "action": "flatten_all" });
    let (status, answer) = goes(&desk, &admitted, body).await;
    paper.unwrap().shutdown().await;
    assert_eq!(
        (status, code_of(&answer)),
        (409, "desk_changed".into()),
        "{answer}"
    );
}

/// The desks a person goes between: from PAPER to LIVE, back, and to another account of LIVE.
const SWITCHES: [(ExecMode, ExecMode); 3] = [
    (ExecMode::Paper, ExecMode::Live),
    (ExecMode::Live, ExecMode::Paper),
    (ExecMode::Live, ExecMode::Live),
];

/// A close or a FLATTEN ALL that came before the switch and stood at the lock with it, at the door or right before it was
/// sent, reaches neither desk, and the answer says so in words a person can act on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_close_that_waited_for_the_lock_of_a_switch_is_refused_in_words() {
    let flatten = json!({ "signal_id": "c-1", "action": "flatten_all" });
    let bodies = closes()
        .into_iter()
        .chain([("flatten_all", flatten)])
        .collect::<Vec<_>>();
    for (from, to) in SWITCHES {
        for (name, body) in &bodies {
            for at_the_door in [true, false] {
                let what = format!("{name}, {from:?} to {to:?}, at the door: {at_the_door}");
                let desk = Desk::open(5_000.0).await;
                let first = desk.other(Network::Testnet, from);
                desk.put(first).await.shutdown().await;
                desk.trade(true, 2.0).await;
                let second = desk.other(Network::Testnet, to);
                let first = desk.put(second).await;
                desk.trade(true, 4.0).await;
                let second = desk.put(first).await;
                let ((status, answer), first) = if at_the_door {
                    let (admitted, first) = comes_locked(&desk, Some(second)).await;
                    (goes(&desk, &admitted, body.clone()).await, first.unwrap())
                } else {
                    let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
                    let mut locked = desk.state.core.write().await;
                    let mut one = Box::pin(goes(&desk, &admitted, body.clone()));
                    tokio::select! {
                        biased;
                        _ = &mut one => panic!("{what}: sent past the lock"),
                        () = std::future::ready(()) => {}
                    }
                    let first = desk.state.board.put(&mut locked, second);
                    drop(locked);
                    (one.await, first)
                };
                assert_eq!(
                    (status, code_of(&answer)),
                    (409, "desk_changed".into()),
                    "{what}: {answer}"
                );
                let nothing = if *name == "flatten_all" {
                    "nothing was cancelled or closed"
                } else {
                    "nothing was closed"
                };
                assert!(
                    answer.contains(nothing) && answer.contains("press FLATTEN ALL in KERF"),
                    "{what}: {answer}"
                );
                assert_eq!(desk.held().await, 4.0, "{what}: the desk that was opened");
                assert!(desk.tasks().await.is_empty(), "{what}");
                desk.put(first).await.shutdown().await;
                assert_eq!(desk.held().await, 2.0, "{what}: the desk that left");
                assert!(desk.tasks().await.is_empty(), "{what}");
            }
        }
    }
}

/// CANCEL ALL is the one thing that a switch does not turn away: it trades nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancel_all_that_comes_during_a_switch_cancels_at_the_next_desk() {
    let (desk, live) = paper_and_a_live_desk_with_a_position().await;
    let (admitted, paper) = comes_locked(&desk, Some(live)).await;
    let body = json!({ "signal_id": "c-1", "action": "cancel_all" });
    let (status, answer) = goes(&desk, &admitted, body).await;
    paper.unwrap().shutdown().await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(desk.held().await, 4.0);
}

/// The lock was taken and the desk stayed (an account was saved, or a switch was given up): what waited goes on, a
/// FLATTEN ALL included. The lock keeps no desk alive that was closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lock_without_another_desk_turns_nothing_away_and_keeps_no_desk_alive() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    let (admitted, _) = comes_locked(&desk, None).await;
    let body = json!({ "signal_id": "f-1", "action": "flatten_all" });
    let (status, answer) = goes(&desk, &admitted, body).await;
    assert_eq!(status, 200, "{answer}");
    drop(admitted);
    let gone = Arc::downgrade(&desk.state.core.read().await.epoch);
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    until("the desk that was closed to be let go", || async {
        (gone.strong_count() == 0).then_some(())
    })
    .await;
}

/// The gap between the moment another desk is open and the moment the lock has written that down. When somebody else waits
/// for the lock, a FLATTEN ALL that comes in the gap is told it was not carried out, and the desk that was opened is
/// untouched. When nobody waits there is no gap: it reads the desk that is open, and that is the one it flattens.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_flatten_all_right_after_a_switch_is_answered_and_never_lost() {
    for by_signal in [true, false] {
        for queued in [true, false] {
            let what = format!("signal: {by_signal}, somebody waits for the lock: {queued}");
            let (desk, live) = paper_and_a_live_desk_with_a_position().await;
            let mut locked = desk.state.core.write().await;
            let mut next = Box::pin(desk.state.core.write());
            if queued {
                tokio::select! {
                    biased;
                    _ = &mut next => panic!("{what}: two hold the lock"),
                    () = std::future::ready(()) => {}
                }
            }
            let opened = Arc::downgrade(&live.epoch);
            let mut paper = desk.state.board.put(&mut locked, live);
            drop(locked);
            // LIVE is open and nobody has looked at it: PAPER is still written down
            assert!(!desk.state.core.open().ptr_eq(&opened), "{what}");
            let mut one = Box::pin(admit(&desk.state, Key::Token(TOKEN.into())));
            let admitted = if queued {
                tokio::select! {
                    biased;
                    _ = &mut one => panic!("{what}: let in past the queue"),
                    () = std::future::ready(()) => {}
                }
                drop(next.await);
                one.await
            } else {
                one.await
            };
            let (status, answer) = if by_signal {
                let body = json!({ "signal_id": "f-1", "action": "flatten_all" });
                goes(&desk, &admitted, body).await
            } else {
                let state = desk.state.clone();
                ADMITTED
                    .scope(admitted.clone(), async move {
                        read(flatten_all(State(state)).await).await
                    })
                    .await
            };
            paper.shutdown().await;
            if queued {
                assert_eq!(
                    (status, code_of(&answer)),
                    (409, "desk_changed".into()),
                    "{what}: {answer}"
                );
                assert!(
                    answer.contains("nothing was cancelled or closed")
                        && answer.contains("press FLATTEN ALL in KERF"),
                    "{what}: {answer}"
                );
                assert_eq!(desk.held().await, 4.0, "{what}");
            } else {
                assert_eq!(status, 200, "{what}: {answer}");
                until("the desk that is open to be flat", || async {
                    (desk.held().await == 0.0).then_some(())
                })
                .await;
            }
        }
    }
}

/// The desk was switched long ago and no program has spoken since. Then an account is saved, which locks the desk for a
/// moment, and a signal comes in that moment: it was meant for the desk that was and is open.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_moments_lock_long_after_a_switch_is_not_a_switch() {
    let desk = Desk::open(5_000.0).await;
    let (status, body) = desk
        .post("/api/ext/v1/signals", Door::SignalMaker.body("first"))
        .await;
    assert_eq!(status, 200, "{body}");
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    let (admitted, _) = comes_locked(&desk, None).await;
    let (status, answer) = goes(&desk, &admitted, Door::SignalMaker.body("s-1")).await;
    assert_eq!(status, 200, "{answer}");
}

/// The person looks at another account and goes back; no program spoke meanwhile. What comes during the way back was
/// sent to the other account.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_comes_during_the_way_back_to_the_first_desk_was_not_sent_to_it() {
    let desk = Desk::open(5_000.0).await;
    let (status, body) = desk
        .post("/api/ext/v1/signals", Door::SignalMaker.body("first"))
        .await;
    assert_eq!(status, 200, "{body}");
    let first = desk
        .put(desk.other(Network::Testnet, ExecMode::Paper))
        .await;
    let (admitted, other) = comes_locked(&desk, Some(first)).await;
    let (status, answer) = goes(&desk, &admitted, Door::SignalMaker.body("s-1")).await;
    other.unwrap().shutdown().await;
    assert_eq!(
        (status, code_of(&answer)),
        (409, "desk_changed".into()),
        "{answer}"
    );
}

/// Another program has the first one's number (`int-1`) for its own `client_id`: the repeat of the first still hears of
/// the task it started itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repeat_is_answered_with_the_task_of_its_own_client_id() {
    let desk = Desk::open(5_000.0).await;
    let mine = Door::IntentMaker.body("mine");
    let (status, first) = desk.intent(mine.clone()).await;
    assert_eq!(status, 200, "{first}");
    let number = data_of(&first)["intent_id"].as_str().unwrap().to_string();
    let (status, body) = desk.intent(Door::IntentTwap.body(&number)).await;
    assert_eq!(status, 200, "{body}");
    let (status, again) = desk.intent(mine).await;
    assert_eq!(status, 200, "{again}");
    let data = data_of(&again);
    assert_eq!(
        (&data["intent_id"], &data["client_id"]),
        (&json!(number), &json!("mine")),
        "{data}"
    );
}

/// "A chase exit of a program closes the size it named" (CHANGELOG): 1 of 3 is 1, not 0.99.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_closes_the_very_size_it_named() {
    let mut wrong = Vec::new();
    for (held, size) in [(3.0, 1), (6.0, 1), (7.0, 3), (9.0, 2), (11.0, 4)] {
        let desk = Desk::open(5_000.0).await;
        desk.trade(true, held).await;
        let body =
            json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN, "size": size });
        let (status, body) = desk.intent(body).await;
        assert_eq!(status, 200, "{body}");
        let closes = data_of(&body)["size"].clone();
        if closes != json!(size.to_string()) {
            wrong.push(format!("{size} of {held}: closes {closes}"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// The desk was switched after a close was let in and before it went: refused, and the position there is untouched.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_close_let_in_before_a_switch_does_not_touch_the_next_desks_position() {
    for (name, body) in closes() {
        let (desk, live) = paper_and_a_live_desk_with_a_position().await;
        let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
        desk.put(live).await.shutdown().await;
        let (status, answer) = goes(&desk, &admitted, body).await;
        assert_eq!(
            (status, code_of(&answer)),
            (409, "desk_changed".into()),
            "{name}: {answer}"
        );
        assert_eq!(desk.held().await, 4.0, "{name}");
        assert!(desk.tasks().await.is_empty(), "{name}");
    }
}

/// An exit names 3 of 4, and while it waits the person sells 2 by hand: it closes what is left and no more.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_closes_what_is_left_when_the_position_shrank_under_its_size() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    desk.tap.hold(true);
    let body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN, "size": 3 });
    let ((status, body), ()) = tokio::join!(desk.intent(body), async {
        desk.tap.asked(1).await;
        desk.trade(false, 2.0).await;
        desk.tap.hold(false);
    });
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["size"], "2", "{body}");
}

/// The position was closed by hand while the exit waited: nothing starts, the `client_id` is free for the next one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_whose_position_is_gone_starts_nothing_and_frees_its_name() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    desk.tap.hold(true);
    let body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN });
    let ((status, answer), ()) = tokio::join!(desk.intent(body.clone()), async {
        desk.tap.asked(1).await;
        desk.trade(false, 4.0).await;
        desk.tap.hold(false);
    });
    assert_eq!(
        (status, code_of(&answer)),
        (409, "refused".into()),
        "{answer}"
    );
    assert!(desk.tasks().await.is_empty());
    desk.trade(true, 2.0).await;
    let (status, answer) = desk.intent(body).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(data_of(&answer)["size"], "2", "{answer}");
}

/// A share and a sum of dollars are of the position and the price of the moment the exit goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_by_share_or_by_dollars_is_of_the_position_when_it_goes() {
    for (name, how, wanted) in [
        ("share", json!({ "fraction": 0.5 }), 4.0),
        ("dollars", json!({ "size_usd": 34.6 }), 2.0),
        ("too many dollars", json!({ "size_usd": 4_000 }), 8.0),
    ] {
        let desk = Desk::open(5_000.0).await;
        desk.trade(true, 4.0).await;
        desk.tap.hold(true);
        let mut body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN });
        for (key, value) in how.as_object().unwrap() {
            body[key] = value.clone();
        }
        let ((status, body), ()) = tokio::join!(desk.intent(body), async {
            desk.tap.asked(1).await;
            desk.trade(true, 4.0).await;
            desk.tap.hold(false);
        });
        assert_eq!(status, 200, "{name}: {body}");
        let size: f64 = data_of(&body)["size"].as_str().unwrap().parse().unwrap();
        assert!((size - wanted).abs() < 0.03, "{name}: {size}");
    }
}

/// Two programs close the same position in the same wait: one exit works, never two over the size that is held.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_exits_in_one_wait_are_one_exit() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    desk.tap.hold(true);
    let one = Door::IntentExit.knock(&desk, "x-1");
    let two = Door::IntentExit.knock(&desk, "x-2");
    desk.tap.asked(4).await;
    desk.tap.hold(false);
    let mut answers = [one.await.unwrap().0, two.await.unwrap().0];
    answers.sort_unstable();
    assert_eq!(answers, [200, 409]);
    assert_eq!(desk.tasks().await.len(), 1);
}

/// Two programs with one `client_id` and different orders in the same wait: the second hears of the conflict.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_client_id_for_two_orders_in_one_wait_is_a_conflict() {
    let desk = Desk::open(5_000.0).await;
    desk.tap.hold(true);
    let one = Door::IntentMaker.knock(&desk, "same");
    let two = Door::IntentTwap.knock(&desk, "same");
    desk.tap.asked(4).await;
    desk.tap.hold(false);
    let mut answers = [one.await.unwrap(), two.await.unwrap()];
    answers.sort_by_key(|(status, _)| *status);
    assert_eq!(answers[0].0, 200, "{answers:?}");
    assert_eq!(
        (answers[1].0, code_of(&answers[1].1)),
        (409, "client_id_conflict".into()),
        "{answers:?}"
    );
    assert_eq!(desk.tasks().await.len(), 1);
}

/// The headers of a request came to PAPER, the rest of it after the switch to LIVE: it is a request to PAPER.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_body_that_ends_after_the_switch_belongs_to_the_desk_of_its_headers() {
    let close =
        json!({ "signal_id": "s-1", "action": "close_position", "coin": COIN, "maker": false });
    for (hook, path, body) in [
        (
            false,
            Door::SignalMaker.path(),
            Door::SignalMaker.body("s-1"),
        ),
        (false, Door::TaskTwap.path(), Door::TaskTwap.body("")),
        (
            false,
            Door::IntentMaker.path(),
            Door::IntentMaker.body("s-1"),
        ),
        (false, Door::SignalMaker.path(), close.clone()),
        (true, Door::HookMaker.path(), Door::HookMaker.body("s-1")),
        (true, Door::HookMaker.path(), close),
    ] {
        let desk = Desk::open(5_000.0).await;
        let live = desk.other(Network::Testnet, ExecMode::Live);
        let paper = desk.put(live).await;
        desk.trade(true, 4.0).await;
        let live = desk.put(paper).await;
        let body = body.to_string();
        let t_ms = now_ms();
        let key = if hook {
            format!(
                "X-Kerf-Timestamp: {t_ms}\r\nX-Kerf-Signature: {}",
                hook::signature(SECRET, t_ms, body.as_bytes())
            )
        } else {
            format!("Authorization: Bearer {TOKEN}")
        };
        // (a request that was let in holds the identity of its desk)
        let idle = Arc::strong_count(&desk.state.core.read().await.epoch);
        let mut stream = tokio::net::TcpStream::connect(desk.addr).await.unwrap();
        let headers = format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n{key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            desk.addr,
            body.len()
        );
        stream.write_all(headers.as_bytes()).await.unwrap();
        until("a request let in by its headers", || async {
            (Arc::strong_count(&desk.state.core.read().await.epoch) > idle).then_some(())
        })
        .await;
        desk.put(live).await.shutdown().await;
        stream.write_all(body.as_bytes()).await.unwrap();
        let mut answer = String::new();
        let _ = tokio::time::timeout(
            crate::test_timing::fuse_secs(20),
            stream.read_to_string(&mut answer),
        )
        .await;
        assert!(
            answer.starts_with("HTTP/1.1 409") && answer.contains("desk_changed"),
            "{path} {body}: {answer}"
        );
        assert_eq!(desk.held().await, 4.0, "{path} {body}");
        assert!(desk.tasks().await.is_empty(), "{path} {body}");
    }
}

/// A signal refused because of a switch may be sent again with its id when it is meant for this desk: it starts once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signal_refused_by_a_switch_can_be_sent_again_and_starts_once() {
    let desk = Desk::open(5_000.0).await;
    desk.tap.hold(true);
    let waits = Door::SignalMaker.knock(&desk, "s-1");
    desk.tap.asked(1).await;
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    let (status, answer) = waits.await.unwrap();
    assert_eq!(
        (status, code_of(&answer)),
        (409, "desk_changed".into()),
        "{answer}"
    );
    for again in [false, true] {
        let (status, answer) = Door::SignalMaker.knock(&desk, "s-1").await.unwrap();
        assert_eq!(status, 200, "{answer}");
        assert_eq!(data_of(&answer)["deduplicated"] == true, again, "{answer}");
    }
    assert_eq!(desk.tasks().await.len(), 1);
}

/// The person looks at another account inside the wait and comes back: the desk is the one the request was sent to, so
/// it goes on there, once, and nothing is left at the other.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_and_back_inside_the_wait_leaves_nothing_at_the_other_desk() {
    let desk = Desk::open(5_000.0).await;
    desk.tap.hold(true);
    let waits = Door::IntentMaker.knock(&desk, "r-1");
    desk.tap.asked(1).await;
    let first = desk
        .put(desk.other(Network::Testnet, ExecMode::Paper))
        .await;
    assert!(desk.tasks().await.is_empty());
    let other = desk.put(first).await;
    desk.tap.hold(false);
    let (status, answer) = waits.await.unwrap();
    let here = desk.tasks().await.len();
    let mut first = desk.put(other).await;
    assert!(desk.tasks().await.is_empty(), "nothing at the other desk");
    first.shutdown().await;
    // the door may have looked while the other desk was open: then it says so and starts nothing
    match status {
        200 => assert_eq!(here, 1, "{answer}"),
        _ => assert_eq!((code_of(&answer), here), ("desk_changed".into(), 0)),
    }
}

/// KERF is stopped inside the wait: no new order starts, a way out still goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_inside_the_wait_starts_nothing_new_and_lets_an_exit_out() {
    for door in DOORS {
        let desk = Desk::open(5_000.0).await;
        if door == Door::IntentExit {
            desk.trade(true, 4.0).await;
        }
        desk.tap.hold(true);
        let waits = door.knock(&desk, "d-1");
        desk.tap.asked(1).await;
        desk.state.stopping.store(true, Ordering::SeqCst);
        desk.tap.hold(false);
        let (status, answer) = waits.await.unwrap();
        let exit = door == Door::IntentExit;
        assert_eq!(status, if exit { 200 } else { 409 }, "{door:?}: {answer}");
        assert_eq!(desk.tasks().await.len(), usize::from(exit), "{door:?}");
    }
}

/// A program cancels everything through its own door while another request of it waits: that one does not start after.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancel_all_through_a_door_counts_for_what_waits_at_the_others() {
    for by_signal in [true, false] {
        let desk = Desk::open(5_000.0).await;
        desk.tap.hold(true);
        let waits = Door::TaskMaker.knock(&desk, "");
        desk.tap.asked(1).await;
        let (status, answer) = if by_signal {
            let body = json!({ "signal_id": "c-1", "action": "cancel_all" });
            desk.post("/api/ext/v1/signals", body).await
        } else {
            desk.post("/api/ext/v1/emergency/cancel-all", json!({}))
                .await
        };
        assert_eq!(status, 200, "{answer}");
        desk.ask(ApiRequest::ExtPause { paused: false })
            .await
            .unwrap();
        desk.tap.hold(false);
        let (status, answer) = waits.await.unwrap();
        assert_eq!(
            (status, code_of(&answer)),
            (409, "panic_barrier".into()),
            "{by_signal}: {answer}"
        );
        assert!(desk.tasks().await.is_empty(), "{by_signal}");
    }
}

/// The trade token becomes the Read-Only one inside the wait: it reads and trades no more, a close included.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_key_that_only_reads_now_sends_nothing() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
    *desk.state.ext.token.write().unwrap() = Some(OTHER.into());
    *desk.state.ext.read_token.write().unwrap() = Some(TOKEN.into());
    let mut bodies = closes().map(|(_, body)| body).to_vec();
    bodies.push(Door::SignalMaker.body("s-1"));
    bodies.push(Door::IntentMaker.body("s-1"));
    for body in bodies {
        let (status, answer) = goes(&desk, &admitted, body.clone()).await;
        assert_eq!(
            (status, code_of(&answer)),
            (401, "unauthorized".into()),
            "{body}: {answer}"
        );
    }
    assert_eq!(desk.held().await, 4.0);
    assert!(desk.tasks().await.is_empty());
}

/// The number of an intent at the desk before cancels nothing at this one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_number_of_the_desk_before_cancels_nothing_here() {
    let desk = Desk::open(5_000.0).await;
    let (status, first) = desk.intent(Door::IntentMaker.body("r-1")).await;
    assert_eq!(status, 200, "{first}");
    let old = data_of(&first)["intent_id"].as_str().unwrap().to_string();
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    let (status, second) = desk.intent(Door::IntentMaker.body("r-2")).await;
    assert_eq!(status, 200, "{second}");
    assert_ne!(data_of(&second)["intent_id"], json!(old));
    let bearer = format!("Bearer {TOKEN}");
    for id in [old.as_str(), "r-1"] {
        let path = format!("/api/ext/v1/intents/{id}");
        let headers = [("Authorization", bearer.as_str())];
        let (status, answer) = http(desk.addr, "DELETE", &path, &headers, None).await;
        assert_eq!(status, 404, "{id}: {answer}");
    }
    let tasks = desk.tasks().await;
    assert_eq!(tasks.len(), 1);
    assert_ne!(tasks[0]["state"], "canceled", "{tasks:?}");
}

/// A hundred requests of programs wait for a price and the person goes LIVE: the switch does not stand in their queue,
/// and not one of them starts there.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hundred_waiting_requests_neither_hold_a_switch_nor_follow_it() {
    let desk = Arc::new(Desk::open(5_000.0).await);
    desk.tap.hold(true);
    let doors = [
        Door::SignalMaker,
        Door::SignalTwap,
        Door::SignalLadder,
        Door::SignalPair,
        Door::IntentMaker,
        Door::IntentTwap,
        Door::IntentLadder,
    ];
    let mut waiting = Vec::new();
    for n in 0..100 {
        let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
        let (desk, body) = (desk.clone(), doors[n % 7].body(&format!("h-{n}")));
        waiting.push(tokio::spawn(
            async move { goes(&desk, &admitted, body).await },
        ));
    }
    desk.tap.asked(200).await;
    desk.switch(Network::Testnet, ExecMode::Live).await;
    for (n, one) in waiting.into_iter().enumerate() {
        let (status, answer) = one.await.unwrap();
        assert_eq!(
            (status, code_of(&answer)),
            (409, "desk_changed".into()),
            "{n}: {answer}"
        );
    }
    assert!(desk.tasks().await.is_empty());
}

/// The random walk of the first tests with a seed, a length and up to three events a case, from outside.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "long: KERF_DOORS_SEED and KERF_DOORS_CASES say what to walk"]
async fn a_long_walk_with_a_seed_of_its_own() {
    let number = |name: &str, or: u64| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(or)
    };
    let seed = number("KERF_DOORS_SEED", 1).max(1);
    let total = number("KERF_DOORS_CASES", 1_000);
    let mut rng = Rng(seed);
    let mut done = 0;
    while done < total {
        let batch = (total - done).min(80);
        let mut cases = Vec::new();
        for _ in 0..batch {
            let count = 1 + rng.below(3);
            let events = (0..count)
                .map(|_| EVENTS[rng.below(EVENTS.len())])
                .collect();
            cases.push(Case {
                door: DOORS[rng.below(DOORS.len())],
                events,
                asks: 1 + rng.below(4),
            });
        }
        all_of(cases).await;
        done += batch;
        eprintln!("seed {seed}: {done} of {total} without a fault");
    }
}

// ---- the page's own routes switch the desk while programs speak ----

const MAIN: &str = "0x00000000000000000000000000000000000000a1";
const SECOND: &str = "0x00000000000000000000000000000000000000b1";

/// Stands between a desk's handle and its core and stops the switch that takes this desk off the screen in its middle:
/// at the word it is told to wait for.
struct Halfway {
    stop: AtomicBool,
    /// the switch is one of the account: it stops at the word that nothing more goes to the browser
    account: AtomicBool,
    reached: tokio::sync::Notify,
    go_on: tokio::sync::Notify,
    /// answers for the core that a FLATTEN ALL is still at work, as LIVE is for seconds
    flattening: AtomicBool,
    looks: AtomicUsize,
}

impl Halfway {
    async fn of_screen(desk: &Desk) -> Arc<Halfway> {
        let mut core = desk.state.core.write().await;
        let halfway = Halfway::on(&mut core);
        desk.state.board.tapped(&core);
        halfway
    }

    fn on(handle: &mut CoreHandle) -> Arc<Halfway> {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let core = std::mem::replace(&mut handle.tx, tx);
        let halfway = Arc::new(Halfway {
            stop: AtomicBool::new(false),
            account: AtomicBool::new(false),
            reached: tokio::sync::Notify::new(),
            go_on: tokio::sync::Notify::new(),
            flattening: AtomicBool::new(false),
            looks: AtomicUsize::new(0),
        });
        let own = halfway.clone();
        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                let message = match message {
                    CoreMsg::Api(ApiRequest::FlattenProgress, reply)
                        if own.flattening.load(Ordering::SeqCst) =>
                    {
                        own.looks.fetch_add(1, Ordering::SeqCst);
                        let _ = reply.send(Ok(json!({
                            "running": true, "settled": false, "account_read": true,
                            "unread_dexs": [], "closes": [], "positions": [],
                        })));
                        continue;
                    }
                    other => other,
                };
                let here = match &message {
                    // the first word of a switch of the network or the mode, with the lock held
                    CoreMsg::Api(ApiRequest::ActiveCount, _) => !own.account.load(Ordering::SeqCst),
                    // the last word of a switch of the account before it takes the lock
                    CoreMsg::Api(ApiRequest::MuteUi(true), _) => own.account.load(Ordering::SeqCst),
                    _ => false,
                };
                if here && own.stop.swap(false, Ordering::SeqCst) {
                    own.reached.notify_one();
                    own.go_on.notified().await;
                }
                if core.send(message).is_err() {
                    return;
                }
            }
        });
        halfway
    }
}

/// A desk with two accounts of its own, whose switches go through the page's routes.
async fn desk_of_two_accounts() -> Desk {
    let desk = Desk::open(5_000.0).await;
    {
        let mut cfg = desk.state.cfg.write().unwrap();
        for network in [Network::Testnet, Network::Mainnet] {
            cfg.save_account(network, "Main", MAIN).unwrap();
            cfg.save_account(network, "Second", SECOND).unwrap();
        }
        cfg.save().unwrap();
    }
    desk.switch(Network::Testnet, ExecMode::Paper).await;
    desk
}

async fn by_the_page(desk: &Desk, path: &str, body: Value) -> (u16, String) {
    let cookie = desk.state.session.cookie_header();
    http(
        desk.addr,
        "POST",
        path,
        &[("Cookie", &cookie)],
        Some(&body.to_string()),
    )
    .await
}

/// Sends `asks` of a program while the page's switch has the desk and has not opened the next one, and lets the switch
/// end. Gives back the switch's answer and theirs.
async fn during(
    desk: &Desk,
    path: &str,
    body: Value,
    asks: &[(&str, Value)],
) -> ((u16, String), Vec<(u16, String)>) {
    let halfway = Halfway::of_screen(desk).await;
    let identity = desk.state.core.read().await.epoch.clone();
    let account = path == "/api/accounts/select";
    halfway.account.store(account, Ordering::SeqCst);
    halfway.stop.store(true, Ordering::SeqCst);
    let idle = Arc::weak_count(&identity);
    let programs = async {
        halfway.reached.notified().await;
        // a switch of the account asks the desk nothing under the lock: it is held there by the list of the desks
        let desks = if account {
            let desks = desk.state.desks.lock().await;
            halfway.go_on.notify_one();
            until("the switch to have the desk", || async {
                desk.state.core.try_read().is_err().then_some(())
            })
            .await;
            Some(desks)
        } else {
            None
        };
        let answers =
            futures_util::future::join_all(asks.iter().map(|(to, ask)| desk.post(to, ask.clone())));
        let release = async {
            // whoever waits at the door has written down the desk that was open
            until("the programs at the door", || async {
                (Arc::weak_count(&identity) >= idle + asks.len()).then_some(())
            })
            .await;
            if desks.is_none() {
                halfway.go_on.notify_one();
            }
            drop(desks);
        };
        tokio::join!(answers, release).0
    };
    tokio::join!(by_the_page(desk, path, body), programs)
}

fn asks_of_a_program() -> [(&'static str, Value); 5] {
    let signals = "/api/ext/v1/signals";
    [
        (
            signals,
            json!({ "signal_id": "p-1", "action": "close_position", "coin": COIN, "maker": false }),
        ),
        (
            signals,
            json!({ "signal_id": "p-2", "action": "flatten_all" }),
        ),
        ("/api/ext/v1/emergency/flatten-all", json!({})),
        ("/api/ext/v1/intents", Door::IntentTwap.body("p-3")),
        (signals, Door::SignalMaker.body("p-4")),
    ]
}

fn an_exit() -> Value {
    json!({ "intent": "chase_exit", "client_id": "way-out", "coin": COIN })
}

/// The page switches the network, the mode and the account by its own routes while a program closes, flattens and buys:
/// each is refused in words, at the way there and at the way back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_pages_own_switches_turn_away_what_comes_during_them() {
    let desk = desk_of_two_accounts().await;
    let live = json!({ "exec_mode": "live", "expect_network": "testnet", "expect_account": MAIN });
    for (path, body) in [
        ("/api/session", live),
        ("/api/session", json!({ "exec_mode": "paper" })),
        ("/api/session", json!({ "network": "mainnet" })),
        ("/api/session", json!({ "network": "testnet" })),
        ("/api/accounts/select", json!({ "address": SECOND })),
        ("/api/accounts/select", json!({ "address": MAIN })),
    ] {
        let before = Arc::downgrade(&desk.state.core.read().await.epoch);
        let (switch, answers) = during(&desk, path, body.clone(), &asks_of_a_program()).await;
        assert_eq!(switch.0, 200, "{path} {body}: {}", switch.1);
        let now = desk.state.core.read().await.epoch.clone();
        assert!(!before.ptr_eq(&Arc::downgrade(&now)), "{path} {body}");
        for (ask, (status, answer)) in asks_of_a_program().iter().zip(answers) {
            assert_eq!(
                (status, code_of(&answer)),
                (409, "desk_changed".into()),
                "{path} {body}, {ask:?}: {answer}"
            );
        }
        assert!(desk.tasks().await.is_empty(), "{path} {body}");
    }
}

/// The desk that was left for another account goes on in the background and comes back as the very same one. What comes
/// on the way back was not sent to it, and its position stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_comes_back_from_the_background_is_not_closed_by_what_came_on_the_way() {
    let desk = desk_of_two_accounts().await;
    desk.trade(true, 4.0).await;
    let (status, body) = desk.intent(Door::IntentTwap.body("keeps-it-busy")).await;
    assert_eq!(status, 200, "{body}");
    let first = Arc::downgrade(&desk.state.core.read().await.epoch);
    let select = "/api/accounts/select";
    let (status, answer) = by_the_page(&desk, select, json!({ "address": SECOND })).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(desk.held().await, 0.0);
    let mut asks = asks_of_a_program().to_vec();
    asks.push(("/api/ext/v1/intents", an_exit()));
    let (switch, answers) = during(&desk, select, json!({ "address": MAIN }), &asks).await;
    assert_eq!(switch.0, 200, "{}", switch.1);
    let now = Arc::downgrade(&desk.state.core.read().await.epoch);
    assert!(first.ptr_eq(&now), "the same desk is back");
    for (ask, (status, answer)) in asks.iter().zip(answers) {
        assert_eq!(
            (status, code_of(&answer)),
            (409, "desk_changed".into()),
            "{ask:?}: {answer}"
        );
    }
    assert!(desk.held().await >= 4.0);
}

/// A program wants out of the position of the desk that is just being left. It hears that the desk was switched and the
/// position stays, not that there is no position: that is the word of the other desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_during_a_switch_is_not_told_that_there_is_no_position() {
    let desk = desk_of_two_accounts().await;
    desk.trade(true, 4.0).await;
    let asks = [("/api/ext/v1/intents", an_exit())];
    let mainnet = json!({ "network": "mainnet" });
    let (switch, answers) = during(&desk, "/api/session", mainnet, &asks).await;
    assert_eq!(switch.0, 200, "{}", switch.1);
    let (status, answer) = &answers[0];
    assert_eq!(
        (*status, code_of(answer)),
        (409, "desk_changed".into()),
        "{answer}"
    );
}

/// The same for an exit let in before the switch, whose body came to its end after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_let_in_before_a_switch_is_not_told_that_there_is_no_position() {
    let desk = desk_of_two_accounts().await;
    desk.trade(true, 4.0).await;
    let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    let (status, answer) = goes(&desk, &admitted, an_exit()).await;
    assert_eq!(
        (status, code_of(&answer)),
        (409, "desk_changed".into()),
        "{answer}"
    );
}

/// An intent read or cancelled at the desk before the switch: the next desk knows no such intent, and its word is not
/// the answer. The task works on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_intent_of_the_desk_before_is_not_told_to_be_unknown() {
    let desk = desk_of_two_accounts().await;
    let (status, body) = desk.intent(Door::IntentTwap.body("goes-on")).await;
    assert_eq!(status, 200, "{body}");
    let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
    let select = "/api/accounts/select";
    let (status, answer) = by_the_page(&desk, select, json!({ "address": SECOND })).await;
    assert_eq!(status, 200, "{answer}");
    let (state, id) = (
        || State(desk.state.clone()),
        || axum::extract::Path("goes-on".to_string()),
    );
    let answers = ADMITTED
        .scope(admitted, async {
            [
                read(intents::cancel(state(), id()).await).await,
                read(intents::one(state(), id()).await).await,
                read(intents::list(state()).await).await,
            ]
        })
        .await;
    for (status, answer) in answers {
        assert_eq!(
            (status, code_of(&answer)),
            (409, "desk_changed".into()),
            "{answer}"
        );
    }
    let (status, answer) = by_the_page(&desk, select, json!({ "address": MAIN })).await;
    assert_eq!(status, 200, "{answer}");
    assert_ne!(desk.tasks().await[0]["state"], "canceled");
}

/// The size of a signal by its risk is counted at the desk the signal was sent to. The desk opened meanwhile has no price
/// yet: it is not asked, and its "no price" is not the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_size_by_risk_is_never_counted_at_the_desk_opened_meanwhile() {
    let desk = Desk::open(5_000.0).await;
    let admitted = admit(&desk.state, Key::Token(TOKEN.into())).await;
    let mut next = desk.other(Network::Mainnet, ExecMode::Live);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let core = std::mem::replace(&mut next.tx, tx);
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            if let CoreMsg::Api(ApiRequest::Risk(_), reply) = message {
                count.fetch_add(1, Ordering::SeqCst);
                let _ = reply.send(Err("no price for this market yet".into()));
            } else if core.send(message).is_err() {
                return;
            }
        }
    });
    let _before = desk.put(next).await;
    let twap = json!({ "action": "passive_twap", "side": "buy", "duration_min": 5 });
    for (n, mut body) in [
        json!({ "action": "maker_buy" }),
        json!({ "action": "maker_sell" }),
        twap,
    ]
    .into_iter()
    .enumerate()
    {
        body["signal_id"] = json!(format!("by-risk-{n}"));
        body["coin"] = json!(COIN);
        body["max_risk_usd"] = json!(5);
        body["sl_pct"] = json!(1);
        let (status, answer) = goes(&desk, &admitted, body.clone()).await;
        assert_eq!(
            (status, code_of(&answer)),
            (409, "desk_changed".into()),
            "{body}: {answer}"
        );
    }
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    assert!(desk.tasks().await.is_empty());
}

/// The page cancels a bot's task by the number it has on the desk, and every desk counts from 1. A click made on the
/// list of one account must not cancel the task of another account that has the same number.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: the page's Cancel of a bot's task cancels the task with the same number at the desk opened meanwhile"]
async fn a_cancel_on_the_page_never_takes_the_task_of_another_account() {
    let desk = desk_of_two_accounts().await;
    let (status, body) = desk.intent(Door::IntentTwap.body("of-main")).await;
    assert_eq!(status, 200, "{body}");
    let clicked = desk.tasks().await[0]["task_id"].clone();
    let select = "/api/accounts/select";
    let (status, answer) = by_the_page(&desk, select, json!({ "address": SECOND })).await;
    assert_eq!(status, 200, "{answer}");
    let (status, body) = desk.intent(Door::IntentTwap.body("of-second")).await;
    assert_eq!(status, 200, "{body}");
    let (status, answer) = by_the_page(&desk, "/api/bots/cancel", json!({ "id": clicked })).await;
    let task = desk.tasks().await[0].clone();
    assert!(
        task["cancel_requested"] != true && task["state"] != "canceled",
        "the click was on task {clicked} of the first account: {status} {answer}, now {task}"
    );
}

/// CANCEL ALL names the desk it was carried out at when that is not the one it was sent to, by the endpoint and by a
/// signal, and says nothing of desks when no switch came between.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_all_during_a_switch_names_the_desk_it_cancelled_at() {
    let desk = desk_of_two_accounts().await;
    let to = "/api/ext/v1/emergency/cancel-all";
    let (status, answer) = desk.post(to, json!({})).await;
    assert_eq!(status, 200, "{answer}");
    assert!(data_of(&answer).get("message").is_none(), "{answer}");
    let signal = json!({ "signal_id": "p-1", "action": "cancel_all" });
    let asks = [(to, json!({})), ("/api/ext/v1/signals", signal)];
    let body = json!({ "address": SECOND });
    let (switch, answers) = during(&desk, "/api/accounts/select", body, &asks).await;
    assert_eq!(switch.0, 200, "{}", switch.1);
    for (status, answer) in answers {
        assert_eq!(status, 200, "{answer}");
        let said = answer.to_lowercase();
        for word in [
            "paper on the testnet",
            &SECOND.to_lowercase(),
            "desk before were not touched",
        ] {
            assert!(said.contains(word), "{word}: {answer}");
        }
    }
}

/// The switch is refused under the lock (an engine runs, the config cannot be saved): the desk is the one the program
/// spoke to, and its close is carried out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_switch_that_is_refused_halfway_turns_no_close_away() {
    for engine in [true, false] {
        let desk = desk_of_two_accounts().await;
        desk.trade(true, 4.0).await;
        let (path, body) = if engine {
            let (status, body) = desk.intent(Door::IntentLadder.body("runs")).await;
            assert_eq!(status, 200, "{body}");
            ("/api/session", json!({ "network": "mainnet" }))
        } else {
            // a folder stands where kerf.toml is to be written
            let mut cfg = desk.state.cfg.write().unwrap();
            cfg.path = desk.dir.join("taken").join(DEFAULT_CONFIG_FILE);
            std::fs::create_dir_all(cfg.path.join("full")).unwrap();
            ("/api/accounts/select", json!({ "address": SECOND }))
        };
        let close =
            json!({ "signal_id": "p-1", "action": "close_position", "coin": COIN, "maker": false });
        let asks = [("/api/ext/v1/signals", close)];
        let (switch, answers) = during(&desk, path, body, &asks).await;
        assert_ne!(switch.0, 200, "{}", switch.1);
        assert_eq!(answers[0].0, 200, "{}", answers[0].1);
        until("the position to be closed", || async {
            (desk.held().await == 0.0).then_some(())
        })
        .await;
    }
}

/// The account changes and the desk that leaves goes on in the background with its bots. A CANCEL ALL a program sent to
/// it stops the other desk: the answer must not read as if the bots it was meant for had stopped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_all_during_a_change_of_account_does_not_pass_for_done() {
    let desk = desk_of_two_accounts().await;
    let (status, body) = desk.intent(Door::IntentTwap.body("goes-on")).await;
    assert_eq!(status, 200, "{body}");
    let select = "/api/accounts/select";
    let asks = [("/api/ext/v1/emergency/cancel-all", json!({}))];
    let (switch, answers) = during(&desk, select, json!({ "address": SECOND }), &asks).await;
    assert_eq!(switch.0, 200, "{}", switch.1);
    let (status, answer) = by_the_page(&desk, select, json!({ "address": MAIN })).await;
    assert_eq!(status, 200, "{answer}");
    let state = desk.tasks().await[0]["state"].clone();
    let (status, answer) = &answers[0];
    assert!(
        state == "canceled" || *status != 200 || answer.contains("desk"),
        "the task it was sent to stop is {state}, the answer is {status} {answer}"
    );
}

/// FLATTEN ALL was taken by one desk; the person looks at another account while it closes. The answer is about the desk
/// that took it, never about the one on screen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "red: the answer to FLATTEN ALL tells of the account that was opened after the press"]
async fn the_answer_to_flatten_all_is_of_the_desk_that_took_it() {
    let desk = desk_of_two_accounts().await;
    desk.trade(true, 4.0).await;
    let halfway = Halfway::of_screen(&desk).await;
    halfway.flattening.store(true, Ordering::SeqCst);
    let looks_elsewhere = async {
        until("a look at how far it is", || async {
            (halfway.looks.load(Ordering::SeqCst) > 0).then_some(())
        })
        .await;
        by_the_page(&desk, "/api/accounts/select", json!({ "address": SECOND })).await
    };
    let (answer, switch) = tokio::join!(
        desk.post("/api/ext/v1/emergency/flatten-all", json!({})),
        looks_elsewhere
    );
    assert_eq!(switch.0, 200, "{}", switch.1);
    let data = data_of(&answer.1);
    assert!(
        data["state"] != "flat" || answer.1.contains("desk"),
        "{} {}",
        answer.0,
        answer.1
    );
}
