// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of several desks in one program: real PAPER desks that copy one another, what
//! ends one of them meanwhile, and the buttons in the middle of it. A test marked `red` shows
//! something that is still wrong, and what is expected instead.

use super::*;

const MARKETS: [&str; 2] = ["SOAK2", "xyz:SOAK1"];

async fn link_of(state: &Shared, address: &str) -> DeskLink {
    let desks = state.desks.lock().await;
    let background = desks.iter().find(|d| d.address == address);
    let background = background.map(|desk| desk.link());
    drop(desks);
    match background {
        Some(link) => link,
        None => state.core.read().await.link(address),
    }
}

async fn trades(desk: &DeskLink, coin: &str, is_buy: bool, size: f64) -> Result<Value, String> {
    let order = json!({ "coin": coin, "is_buy": is_buy, "size": size, "slippage_bps": 100 });
    let order = serde_json::from_value(order).unwrap();
    desk.request(ApiRequest::MarketOrder(order)).await
}

async fn closes(desk: &DeskLink, coin: &str) -> Result<Value, String> {
    let close = ApiRequest::ClosePosition {
        coin: coin.into(),
        fraction: 1.0,
        maker: false,
    };
    desk.request(close).await
}

/// The markets the desk holds a position on, with their sizes.
async fn holds(desk: &DeskLink) -> Vec<(String, f64)> {
    let summary = desk.request(ApiRequest::DeskSummary).await;
    let summary = summary.unwrap_or_else(|error| panic!("{}: {error}", desk.address));
    let rows = summary["positions"].as_array().unwrap().iter();
    let size = |row: &Value| row["szi"].as_str().unwrap().parse::<f64>().unwrap();
    rows.map(|row| (row["coin"].as_str().unwrap().to_string(), size(row)))
        .filter(|(_, size)| *size != 0.0)
        .collect()
}

/// Waits until the desk holds a position (`open`) or none.
async fn comes_to(what: &str, desk: &DeskLink, open: bool) {
    let end = Instant::now() + PATIENCE;
    loop {
        let held = holds(desk).await;
        if held.is_empty() != open {
            return;
        }
        assert!(Instant::now() < end, "{what}: it holds {held:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `leader` and `followers` copy on every market of these tests, each with its book.
async fn copying(state: &Shared, leader: &str, followers: &[&str]) {
    done(state, "/api/copy/config", group(leader, followers)).await;
    for address in followers.iter().chain([&leader]) {
        let desk = link_of(state, address).await;
        for coin in MARKETS {
            let _ = crate::desks_group::warm(&desk, coin, Duration::from_secs(3)).await;
        }
    }
    done(state, "/api/copy/start", json!({})).await;
}

/// The running copy as the page is told of it: whether it goes on, and its last words.
async fn copy_says(state: &Shared) -> (bool, Vec<String>) {
    let copy = state.copy.lock().await;
    let Some(status) = copy.as_ref().map(|runner| runner.status()) else {
        return (false, Vec::new());
    };
    let said = status
        .events
        .iter()
        .map(|e| format!("{}: {}", e.kind, e.text));
    (status.running, said.collect())
}

// ---- a desk of the copy is not ended under it ----

/// The follower on screen holds what it copied, and the person switches to the other network. Either
/// that is refused, as the stop of a desk is, or the copy says that it is over. Not: it goes on as
/// running, and the close of the leader reaches nobody.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follower_on_screen_is_not_ended_under_the_running_copy() {
    let state = desks_of(&[ONE]).await;
    copying(&state, ONE, &[MAIN]).await;
    let (leader, follower) = (link_of(&state, ONE).await, link_of(&state, MAIN).await);
    trades(&leader, "SOAK2", true, 2.0).await.unwrap();
    comes_to("the copied open", &follower, true).await;
    let (status, answer) = post(&state, "/api/session", json!({ "network": "testnet" })).await;
    if status != StatusCode::OK {
        closes(&leader, "SOAK2").await.unwrap();
        return comes_to("the copied close", &follower, false).await;
    }
    closes(&leader, "SOAK2").await.unwrap();
    comes_to("the leader's close", &leader, false).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    let (running, said) = copy_says(&state).await;
    assert!(!running, "accepted ({answer}), and the copy: {said:#?}");
}

/// The same with the leader on screen: nobody closes what its followers hold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_leader_on_screen_is_not_ended_under_the_running_copy() {
    let state = desks_of(&[ONE]).await;
    copying(&state, MAIN, &[ONE]).await;
    let (leader, follower) = (link_of(&state, MAIN).await, link_of(&state, ONE).await);
    trades(&leader, "SOAK2", true, 2.0).await.unwrap();
    comes_to("the copied open", &follower, true).await;
    let (status, answer) = post(&state, "/api/session", json!({ "network": "testnet" })).await;
    if status != StatusCode::OK {
        closes(&leader, "SOAK2").await.unwrap();
        return comes_to("the copied close", &follower, false).await;
    }
    tokio::time::sleep(Duration::from_secs(4)).await;
    let (running, said) = copy_says(&state).await;
    let left = holds(&follower).await;
    assert!(
        !running,
        "accepted ({answer}), left {left:?}, and the copy: {said:#?}"
    );
}

/// The group's own loss limit closes the accounts, one desk is slow to answer: until it is over, no
/// desk is ended, as under the button that does the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_desk_is_ended_while_the_groups_limit_closes_the_accounts() {
    let state = desks_of(&[ONE]).await;
    let slow = Tap::of(&state, ONE, false).await;
    let mut settings = group(MAIN, &[ONE]);
    settings["group"] = json!({ "daily_loss_usd": 0.05, "flatten_on_breach": true });
    done(&state, "/api/copy/config", settings).await;
    let leader = link_of(&state, MAIN).await;
    let _ = crate::desks_group::warm(&leader, "SOAK2", Duration::from_secs(3)).await;
    done(&state, "/api/copy/start", json!({})).await;
    slow.silent(true);
    // the fee alone is past the limit
    trades(&leader, "SOAK2", true, 40.0).await.unwrap();
    slow.gets(&["FlattenAll"]).await;
    let (status, answer) = post(&state, "/api/session", json!({ "network": "testnet" })).await;
    slow.silent(false);
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(answer.to_string().contains("loss limit"), "{answer}");
    // and when it is over, the switch goes
    let over = async {
        while state.board.calm().is_err() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let over = tokio::time::timeout(Duration::from_secs(60), over).await;
    over.expect("the close at the limit came to its end");
    done(&state, "/api/session", json!({ "network": "testnet" })).await;
}

/// The desk that leads is gone with the copy running and the follower holds what it copied. The refusal that keeps a desk
/// of a running copy is over with the copy: both buttons reach the follower, and the network can be changed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_whose_leader_is_gone_locks_nobody_in() {
    for pressed in [false, true] {
        let state = desks_of(&[ONE]).await;
        copying(&state, ONE, &[MAIN]).await;
        let (leader, follower) = (link_of(&state, ONE).await, link_of(&state, MAIN).await);
        trades(&leader, "SOAK2", true, 2.0).await.unwrap();
        comes_to("the copied open", &follower, true).await;
        for desk in state.desks.lock().await.iter_mut() {
            desk.handle.shutdown().await;
        }
        let end = Instant::now() + PATIENCE;
        while copy_says(&state).await.0 {
            assert!(Instant::now() < end, "the copy goes on without its leader");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if pressed {
            ended("CANCEL ALL", cancel_all_of_the_tray(&state)).await;
            let report = done(&state, "/api/copy/flatten-all", json!({})).await;
            assert_eq!(holds(&follower).await, [], "{report}");
        }
        done(&state, "/api/session", json!({ "network": "testnet" })).await;
    }
}

/// Two accounts copy one another in the background and the desk on screen has no account yet: the first account saved
/// replaces that desk, and the copy beside it loses nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_first_account_on_screen_leaves_the_copy_beside_it_alone() {
    let mut cfg = three_accounts();
    cfg.mainnet.account_address.clear();
    let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
    for address in [ONE, TWO] {
        done(&state, "/api/desks/start", json!({ "address": address })).await;
    }
    copying(&state, ONE, &[TWO]).await;
    let (leader, follower) = (link_of(&state, ONE).await, link_of(&state, TWO).await);
    trades(&leader, "SOAK2", true, 2.0).await.unwrap();
    comes_to("the copied open", &follower, true).await;
    let new = json!({ "name": "First", "address": MAIN });
    done(&state, "/api/accounts/save", new).await;
    let shown = link_of(&state, MAIN).await;
    let summary = shown.request(ApiRequest::DeskSummary).await.unwrap();
    assert_eq!(summary["account"], MAIN);
    closes(&leader, "SOAK2").await.unwrap();
    comes_to("the copied close", &follower, false).await;
    assert!(copy_says(&state).await.0);
}

// ---- no close is lost ----

/// Histories of a leader that opens, adds, takes off and turns on two markets of two dexs, with pauses
/// around the moment in which trades are copied together, while the person brings one account after
/// another to the screen. When the leader is flat, so are both followers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_history_of_the_leader_ends_flat_on_both_followers() {
    let number = |name: &str, plain: u64| std::env::var(name).map_or(plain, |n| n.parse().unwrap());
    let from = number("KERF_DESKS_FROM", 1);
    let histories = number("KERF_DESKS_HISTORIES", 6);
    let mut copied: u64 = 0;
    for start in (from..from + histories).step_by(6) {
        let at_once = (start..(start + 6).min(from + histories)).map(|seed| {
            tokio::spawn(async move {
                let state = desks_of(&[ONE, TWO]).await;
                copying(&state, MAIN, &[ONE, TWO]).await;
                let leader = link_of(&state, MAIN).await;
                // the desk a test starts with has no account: one that was too slow to say so stays on screen
                let summary = leader.request(ApiRequest::DeskSummary).await.unwrap();
                assert_eq!(summary["account"], MAIN, "history {seed}: not set up");
                let followers = [link_of(&state, ONE).await, link_of(&state, TWO).await];
                let mut x: u64 = seed;
                let mut next = |n: u64| {
                    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
                    let mut z = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
                    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
                    ((z ^ (z >> 31)) >> 11) % n
                };
                for _ in 0..12 {
                    let coin = MARKETS[next(2) as usize];
                    match next(8) {
                        0 => {
                            let shown = [MAIN, ONE, TWO][next(3) as usize];
                            let body = json!({ "address": shown });
                            post(&state, "/api/accounts/select", body).await;
                        }
                        1 | 2 => drop(closes(&leader, coin).await),
                        n => {
                            let size = (1 + next(4)) as f64;
                            let _ = trades(&leader, coin, n % 2 == 0, size).await;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(next(300))).await;
                }
                for coin in MARKETS {
                    let _ = closes(&leader, coin).await;
                }
                comes_to(&format!("history {seed}, the leader"), &leader, false).await;
                for desk in &followers {
                    let who = format!("history {seed}, {}", desk.address);
                    comes_to(&who, desk, false).await;
                }
                let status = state.copy.lock().await.as_ref().unwrap().status();
                // the desks of a history end with it: hundreds of them would use up the files of the process
                done(&state, "/api/copy/stop", json!({})).await;
                for desk in state.desks.lock().await.iter_mut() {
                    desk.handle.shutdown().await;
                }
                state.core.write().await.shutdown().await;
                status.followers.iter().map(|f| f.copied).sum::<u64>()
            })
        });
        for (seed, history) in (start..).zip(at_once.collect::<Vec<_>>()) {
            let copies = history.await;
            copied += copies.unwrap_or_else(|error| panic!("history {seed}: {error}"));
        }
    }
    eprintln!("RUN {histories} from {from}: {copied} copies sent");
    assert!(copied > histories * 4, "{copied} copies in {histories}");
}

// ---- the buttons ----

/// FLATTEN ALL ACCOUNTS so soon after the leader's open that its copy is still on its way, at several
/// moments of that way: the accounts are flat and stay so, no copy opens behind the button.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_copy_opens_behind_the_button() {
    let presses = [0, 60, 145, 160, 260].map(|after| {
        tokio::spawn(async move {
            let state = desks_of(&[ONE, TWO]).await;
            copying(&state, MAIN, &[ONE, TWO]).await;
            let leader = link_of(&state, MAIN).await;
            trades(&leader, "SOAK2", true, 2.0).await.unwrap();
            tokio::time::sleep(Duration::from_millis(after)).await;
            let report = done(&state, "/api/copy/flatten-all", json!({})).await;
            tokio::time::sleep(Duration::from_secs(3)).await;
            for address in [MAIN, ONE, TWO] {
                let held = holds(&link_of(&state, address).await).await;
                assert!(held.is_empty(), "{after} ms, {address}: {held:?}, {report}");
            }
            for account in report["accounts"].as_array().unwrap() {
                assert_eq!(account["settled"], true, "{after} ms: {account}");
            }
        })
    });
    for press in presses {
        press.await.unwrap();
    }
}

/// The copy runs between two accounts in the background, and the screen has moved to the other
/// network: the button closes the accounts of the copy, on the network they are on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_button_reaches_the_copy_of_the_network_that_is_not_on_screen() {
    let state = desks_of(&[ONE, TWO]).await;
    copying(&state, ONE, &[TWO]).await;
    let (leader, follower) = (link_of(&state, ONE).await, link_of(&state, TWO).await);
    done(&state, "/api/session", json!({ "network": "testnet" })).await;
    trades(&leader, "SOAK2", true, 2.0).await.unwrap();
    comes_to("the copied open", &follower, true).await;
    let report = done(&state, "/api/copy/flatten-all", json!({})).await;
    assert_eq!(holds(&leader).await, [], "{report}");
    assert_eq!(holds(&follower).await, [], "{report}");
    let rows = report["accounts"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{report}");
    assert!(rows.iter().all(|r| r["settled"] == true), "{report}");
}

/// No group was ever saved: the button takes every desk that runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_button_without_a_group_takes_every_desk() {
    let state = desks_of(&[ONE, TWO]).await;
    let report = done(&state, "/api/copy/flatten-all", json!({})).await;
    let rows = report["accounts"].as_array().unwrap();
    for address in [MAIN, ONE, TWO] {
        let of = rows.iter().find(|r| r["address"] == address);
        assert_eq!(of.unwrap()["ok"], true, "{report}");
    }
}

/// A question of the page hangs on the desk on screen, a switch of network waits behind it, and both
/// buttons are pressed: they get past the two, to every other desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_buttons_get_past_a_question_that_hangs_and_the_switch_behind_it() {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(ONE, &[TWO])).await;
    let hangs = Tap::of_screen(&state, true).await;
    let one = Tap::of(&state, ONE, false).await;
    let two = Tap::of(&state, TWO, false).await;
    let order = json!({ "coin": "SOAK2", "is_buy": true, "size": 1.0, "slippage_bps": 100 });
    let asked = press(&state, "/api/order/market", order);
    hangs.gets(&["MarketOrder"]).await;
    let switch = press(&state, "/api/session", json!({ "network": "testnet" }));
    tokio::time::sleep(Duration::from_millis(200)).await;
    let tray = cancel_all_of_the_tray(&state);
    let flatten = press(&state, "/api/copy/flatten-all", json!({}));
    for desk in [&one, &two] {
        desk.gets(&["CancelAll"]).await;
        desk.gets(&["FlattenAll"]).await;
    }
    ended("CANCEL ALL", tray).await;
    let (status, report) = ended("FLATTEN ALL ACCOUNTS", flatten).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    hangs.silent(false);
    ended("the question", asked).await;
    ended("the switch", switch).await;
}

/// CANCEL ALL of the tray in the middle of a switch of account: each desk gets it, and gets it once,
/// the one that leaves the screen too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_in_the_middle_of_a_switch_reaches_each_desk_once() {
    let state = desks_of(&[ONE, TWO]).await;
    let main = Tap::of_screen(&state, true).await;
    let one = Tap::of(&state, ONE, false).await;
    let two = Tap::of(&state, TWO, false).await;
    let switch = press(&state, "/api/accounts/select", json!({ "address": ONE }));
    until("the switch to ask", || {
        !main.seen.lock().unwrap().is_empty()
    })
    .await;
    let pressed = cancel_all_of_the_tray(&state);
    for desk in [&main, &one, &two] {
        desk.gets(&["CancelAll"]).await;
    }
    main.silent(false);
    ended("CANCEL ALL", pressed).await;
    ended("the switch", switch).await;
    for desk in [&main, &one, &two] {
        let seen = desk.seen.lock().unwrap();
        let times = seen.iter().filter(|r| r.starts_with("CancelAll")).count();
        assert_eq!(times, 1, "{seen:?}");
    }
}
