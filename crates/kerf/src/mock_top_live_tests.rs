// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders, live: the `userFills` streams of the best traders against the mock exchange, over
//! real sockets. Nothing is subscribed while the feature is off (nor a fourth connection opened),
//! the streams never pass the room the desks leave of the exchange's ten unique users and give
//! places up when a desk starts, a snapshot replay is no news, a fill is told once whichever of the
//! stream and the poll is first, a refusal is "no room" and the traders stay polled, and a flood of
//! fills waits behind everything the desk does and is counted when it does not fit.
//!
//! The reader's own clock (`TopDesk::for_test`) is moved forward where a test would otherwise wait
//! a minute. Another desk of the process is simulated by a place in the ledger of the mock's
//! endpoint, with the exchange's allowance (the mock's cap of unique users) reduced by the account
//! it would follow.

use super::mock_chaos_tests::{ready, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::mock_top_traders_tests::{board, trader, Leaderboard};
use super::top_live_desk::live_sink;
use super::*;
use crate::ip_slots::{DeskSlot, Ledger};
use crate::mock_exchange::{watched_row, MockExchange, PERP_COIN};
use crate::test_timing::fuse_secs;
use hl_core::leaderboard::Source;
use hl_core::watch::{WatchFill, WatchFrame, WatchQueue};
use hl_core::ws::{WsEvent, WsMessage};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// A desk on the mock exchange with Top traders pointed at a mock of the leaderboard and its live
/// fills at the mock's own socket.
struct Live {
    mock: MockExchange,
    desk: LiveDesk,
    _lb: Leaderboard,
    /// the switch of this desk (not the process's)
    on: Arc<AtomicBool>,
    skew: Arc<AtomicU64>,
    ledger: Arc<Ledger>,
    /// the queue of the desk's watch connection, which a test may push frames into
    queue: Arc<WatchQueue>,
    /// the other desks of the process
    others: Vec<DeskSlot>,
}

struct Fast(tokio::task::JoinHandle<()>);

impl Drop for Fast {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn account(n: u8) -> Address {
    Address([n; 20])
}

impl Live {
    async fn start(rows: usize, on: bool) -> Live {
        let lb = Leaderboard::start(board(rows)).await;
        let on_flag = Arc::new(AtomicBool::new(on));
        let skew = Arc::new(AtomicU64::new(0));
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let ledger = Ledger::new();
        let queue = Arc::new(WatchQueue::default());
        let dir = std::env::temp_dir().join(format!(
            "kerf-top-live-desk-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (source, flag, clock) = (lb.source(), on_flag.clone(), skew.clone());
        let (url, shared, q) = (mock.ws_url.clone(), ledger.clone(), queue.clone());
        let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, move |core| {
            core.top.for_test(flag, source, clock);
            core.top.live.for_test(url, shared, Some(user));
            core.top.live.set_queue(q);
        });
        ready(&mock, &desk, &[PERP_COIN]).await;
        desk.handle
            .request(ApiRequest::Select {
                coin: PERP_COIN.into(),
            })
            .await
            .unwrap();
        // the scanner of X-Ray would read the same accounts: it is not what is measured here
        let mut config = desk.handle.request(ApiRequest::XrayView).await.unwrap()["config"].clone();
        config["enabled"] = json!(false);
        let config: hl_engines::xray::XrayConfig = serde_json::from_value(config).unwrap();
        desk.handle
            .request(ApiRequest::XrayConfig(config))
            .await
            .unwrap();
        Live {
            mock,
            desk,
            _lb: lb,
            on: on_flag,
            skew,
            ledger,
            queue,
            others: Vec::new(),
        }
    }

    async fn view(&self) -> Value {
        self.desk
            .handle
            .request(ApiRequest::TopTradersView)
            .await
            .expect("the Top traders view")
    }

    async fn configure(&self, params: TopTradersParams) -> Result<Value, String> {
        self.desk
            .handle
            .request(ApiRequest::TopTradersConfig(params))
            .await
    }

    async fn live_fills(&self, on: bool) {
        self.configure(TopTradersParams {
            live_fills: Some(on),
            ..Default::default()
        })
        .await
        .expect("the setting");
    }

    /// The setting `live_max` as the page or the API sends it: any JSON value.
    async fn live_max(&self, value: Value) -> Result<Value, String> {
        self.configure(TopTradersParams {
            live_max: Some(value),
            ..Default::default()
        })
        .await
    }

    /// The first view `check` accepts.
    async fn view_where(&self, what: &str, check: impl Fn(&Value) -> bool) -> Value {
        wait_for(what, || async {
            let view = self.view().await;
            check(&view).then_some(view)
        })
        .await
    }

    /// Waits until the exchange streams exactly the `count` best ranked traders. After a shrink the
    /// desk counts a stream out when it sends the unsubscription and the exchange when it has read
    /// it, so the exchange's own list is asked until it agrees (a list that never does fails here).
    async fn exchange_streams(&self, what: &str, count: usize) {
        wait_for(what, || async {
            (self.mock.watchers() == first(count)).then_some(())
        })
        .await
    }

    /// The first view whose `live` part `check` accepts.
    async fn live_where(&self, what: &str, check: impl Fn(&Value) -> bool) -> Value {
        self.view_where(what, |v| check(&v["live"])).await
    }

    /// Every trader gets a long of `sz` HYPE.
    fn give_positions(&self, count: usize, sz: &str) {
        for n in 0..count {
            self.mock.quote(PERP_COIN, false, "40.05", "1000");
            self.mock.taker_as(&trader(n), PERP_COIN, true, "40.05", sz);
        }
    }

    fn skip(&self, ms: u64) {
        self.skew.fetch_add(ms, Ordering::SeqCst);
    }

    /// The reader's clock runs thirty times as fast until the guard is dropped.
    fn fast(&self) -> Fast {
        let skew = self.skew.clone();
        Fast(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                skew.fetch_add(3_000, Ordering::SeqCst);
            }
        }))
    }

    /// Another desk of the process starts, following account `n`: it takes a place in the
    /// ledger, and one of the exchange's ten unique users.
    fn start_desk(&mut self, n: u8) {
        self.others.push(self.ledger.join(Some(account(n))));
        self.mock.set_user_cap(10 - self.others.len());
    }

    fn stop_desk(&mut self) {
        self.others.pop();
        self.mock.set_user_cap(10 - self.others.len());
    }

    /// The lines of the desk's alerts that Top traders made.
    async fn alerts(&self) -> Vec<String> {
        alerts_of(&self.desk.state())
    }

    async fn stop(self) {
        stop(self.desk).await;
    }
}

fn alerts_of(state: &Value) -> Vec<String> {
    state["alerts"]
        .as_array()
        .map(|alerts| {
            alerts
                .iter()
                .filter_map(|a| a["message"].as_str())
                .filter(|m| m.starts_with('#'))
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

fn all_read(count: usize) -> impl Fn(&Value) -> bool {
    move |v| {
        v["traders"]
            .as_array()
            .is_some_and(|t| t.len() == count && t.iter().all(|t| t["read_ms"].is_u64()))
    }
}

fn streams(count: u64) -> impl Fn(&Value) -> bool {
    move |live| live["streams"] == count && live["acked"] == count
}

fn first(count: usize) -> Vec<String> {
    (0..count).map(trader).collect()
}

fn live_ranks(view: &Value) -> Vec<u64> {
    view["traders"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["live"] == true)
        .map(|t| t["rank"].as_u64().unwrap())
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The tests.

/// Off, nothing is subscribed and not even a fourth connection is opened; with the feature on and
/// the setting for live fills off the traders are polled as ever; the setting switches the streams
/// on and off by itself and switching it off closes the subscriptions.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_subscribed_while_off_and_the_setting_alone_switches_the_streams() {
    let top = Live::start(12, false).await;
    top.give_positions(12, "200");
    top.live_fills(false).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert!(top.mock.watch_log().is_empty(), "off: not one subscription");
    assert_eq!(
        top.mock.connections(),
        3,
        "off: the desk's own three sockets and no fourth"
    );
    assert!(top.view().await["live"].is_null(), "off: no live part");

    // on, with live fills off: every trader is read, none is streamed
    top.on.store(true, Ordering::SeqCst);
    let fast = top.fast();
    let view = top.view_where("every trader read", all_read(12)).await;
    let live = &view["live"];
    assert_eq!(
        (live["state"].as_str(), live["enabled"].as_bool()),
        (Some("off"), Some(false))
    );
    assert_eq!(view["settings"]["live_fills"], false);
    assert_eq!(live["streams"], 0);
    assert!(live_ranks(&view).is_empty());
    assert!(
        live["summary"]
            .as_str()
            .unwrap()
            .starts_with("Live fills are off: every trader is read every 60 s"),
        "{}",
        live["summary"]
    );
    assert!(top.mock.watch_log().is_empty());
    assert_eq!(top.mock.connections(), 3);

    // the setting on: four streams (the default of `live_max`), on a connection of their own
    top.live_fills(true).await;
    let view = top.live_where("four streams", streams(4)).await;
    assert_eq!(view["settings"]["live_max"], 4);
    assert_eq!(top.mock.watchers(), first(4));
    assert_eq!(top.mock.connections(), 4);
    assert_eq!(view["live"]["state"], "on");
    assert_eq!(live_ranks(&view), (1..=4).collect::<Vec<u64>>());

    // the person asks for eight: four more on the same connection
    top.live_max(json!(8)).await.expect("the setting");
    let view = top.live_where("eight streams", streams(8)).await;
    assert_eq!(top.mock.watchers(), first(8));
    assert_eq!(top.mock.connections(), 4);
    assert_eq!(live_ranks(&view), (1..=8).collect::<Vec<u64>>());

    // the setting off again: the subscriptions are given up and the connection is closed
    top.live_fills(false).await;
    top.live_where("the streams are gone", |l| {
        l["streams"] == 0 && l["state"] == "off"
    })
    .await;
    wait_for("the connection is closed", || async {
        (top.mock.connections() == 3 && top.mock.watchers().is_empty()).then_some(())
    })
    .await;
    let unsubscribed = top.mock.watch_log().iter().filter(|(_, on)| !*on).count();
    assert!(unsubscribed <= 8);
    drop(fast);
    top.stop().await;
}

/// Never more than the room, and by default never more than four: ten unique users, the desks'
/// accounts, a reserve of three for other programs on the address, `live_max` (4) at the most. The
/// desks that start change nothing at four while the room holds four, and what is left for others
/// is told. A person who asks for eight (and is warned what that leaves) gets what the desks leave
/// of ten less one: a desk that starts (a copier's follower, an account switch) then takes its
/// place from the streams, the worst ranked first, and gives it back when it stops. The exchange
/// refuses nothing; a setting out of range is refused in words and changes nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn streams_never_pass_the_room_and_a_desk_that_starts_takes_its_place_from_them() {
    let mut top = Live::start(12, false).await;
    top.give_positions(12, "200");
    top.on.store(true, Ordering::SeqCst);
    let _fast = top.fast();

    // the default, one desk: min(4, 10 - 1 - 3 = 6) = 4, and five places stay for others
    let view = top.live_where("four streams", streams(4)).await;
    let live = &view["live"];
    assert_eq!(top.mock.watchers(), first(4), "the four best ranked");
    assert_eq!(top.mock.connections(), 4, "one connection for all of them");
    assert_eq!(
        (
            live["room"].as_u64(),
            live["max"].as_u64(),
            live["max_setting"].as_u64(),
            live["allowance"].as_u64(),
            live["reserve"].as_u64(),
            live["others_left"].as_u64()
        ),
        (Some(4), Some(8), Some(4), Some(10), Some(3), Some(5))
    );
    assert!(live["warning"].is_null(), "no warning at the default");
    assert_eq!(
        (live["desk_users"].as_u64(), live["used"].as_u64()),
        (Some(1), Some(5))
    );
    assert_eq!(live_ranks(&view), (1..=4).collect::<Vec<u64>>());
    assert_eq!(
        live["summary"],
        "4 of 4 live (the setting); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 5."
    );

    // a second and a third desk start: still four (10 - 2 - 3 = 5, 10 - 3 - 3 = 4), and what is
    // left for others goes from five to three, never lower
    top.start_desk(2);
    let view = top
        .live_where("two desks seen", |l| l["desk_users"] == 2)
        .await;
    assert_eq!(
        (
            view["live"]["room"].as_u64(),
            view["live"]["others_left"].as_u64()
        ),
        (Some(4), Some(4))
    );
    top.start_desk(3);
    let view = top
        .live_where("three desks seen", |l| l["desk_users"] == 3)
        .await;
    assert_eq!(
        (
            view["live"]["room"].as_u64(),
            view["live"]["others_left"].as_u64()
        ),
        (Some(4), Some(3))
    );
    assert_eq!(view["live"]["streams"], 4);
    assert_eq!(top.mock.watchers(), first(4));
    assert_eq!(top.mock.watch_refusals(), 0);
    top.stop_desk();
    top.stop_desk();
    top.live_where("one desk seen", |l| l["desk_users"] == 1)
        .await;

    // a setting out of range is refused in words and nothing changes
    for bad in [json!(9), json!(-1), json!(4.5), json!("4"), json!(1000)] {
        let error = top.live_max(bad.clone()).await.unwrap_err();
        assert!(error.contains("0 to 8"), "{bad}: {error}");
    }
    assert_eq!(top.view().await["settings"]["live_max"], 4);

    // the person asks for eight: one desk, min(8, 10 - 1 - 1) = 8, one place left for others and
    // the warning says so, in the words the panel shows
    top.live_max(json!(8)).await.expect("the setting");
    let view = top.live_where("eight streams", streams(8)).await;
    let live = &view["live"];
    assert_eq!(top.mock.watchers(), first(8), "the eight best ranked");
    assert_eq!(
        (
            live["room"].as_u64(),
            live["max_setting"].as_u64(),
            live["reserve"].as_u64(),
            live["others_left"].as_u64(),
            live["used"].as_u64()
        ),
        (Some(8), Some(8), Some(1), Some(1), Some(9))
    );
    assert_eq!(
        live["warning"],
        "Other programs on this IP address will have 1 streamed account left."
    );
    assert_eq!(
        live["summary"],
        "8 of 8 live (the setting); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 9."
    );

    // a second desk starts: 7, and it is the worst place that is given up
    top.start_desk(2);
    let view = top.live_where("seven streams", streams(7)).await;
    top.exchange_streams("the exchange streams seven", 7).await;
    assert_eq!(view["live"]["room"], 7);
    assert_eq!(view["live"]["desk_users"], 2);
    assert_eq!(view["live"]["others_left"], 1);
    assert_eq!(
        view["live"]["summary"],
        "7 of 8 live; the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 9."
    );
    // a third: 6
    top.start_desk(3);
    top.live_where("six streams", streams(6)).await;
    top.exchange_streams("the exchange streams six", 6).await;
    assert_eq!(
        top.mock.watch_refusals(),
        0,
        "the exchange was never asked for more than it gives"
    );
    assert_eq!(
        top.mock.connections(),
        4,
        "fewer streams, the same one connection"
    );

    // they stop: the places come back, best ranked first
    top.stop_desk();
    top.live_where("seven streams again", streams(7)).await;
    top.stop_desk();
    top.live_where("eight streams again", streams(8)).await;
    assert_eq!(top.mock.watchers(), first(8));
    assert_eq!(top.mock.watch_refusals(), 0);

    // back to the default: the four worst places are given up at once, and the warning is gone
    top.live_max(json!(4)).await.expect("the setting");
    let view = top.live_where("four streams again", streams(4)).await;
    top.exchange_streams("the exchange streams four again", 4)
        .await;
    assert!(view["live"]["warning"].is_null());
    assert_eq!(view["live"]["others_left"], 5);
    top.stop().await;
}

/// A snapshot after a subscription - and the replay after a reconnect - is never news: no event,
/// no alert; a fill that follows it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_snapshot_replay_raises_no_alert_and_a_reconnect_asks_again() {
    let top = Live::start(3, false).await;
    top.give_positions(3, "200");
    // the account's recent fills, which the exchange sends after every subscription
    let old: Vec<Value> = (1..=5)
        .map(|n| watched_row(PERP_COIN, true, "40.0", "100", "0", 90_000 + n))
        .collect();
    top.mock.set_watch_snapshot(&trader(0), old);
    top.on.store(true, Ordering::SeqCst);
    let fast = top.fast();
    top.live_where("three streams", streams(3)).await;
    drop(fast);
    tokio::time::sleep(Duration::from_millis(800)).await;
    let view = top.view().await;
    assert!(
        view["events"].as_array().unwrap().is_empty(),
        "{}",
        view["events"]
    );
    assert!(top.alerts().await.is_empty());
    assert_eq!(view["live"]["counters"]["snapshots"], 3);
    assert_eq!(view["live"]["counters"]["connects"], 1);

    // the server hangs up on them: the client reconnects, asks again, and the replay is no news
    top.mock.kick_watchers();
    let view = top
        .live_where("reconnected", |l| {
            l["counters"]["connects"] == 2 && l["acked"] == 3 && l["counters"]["snapshots"] == 6
        })
        .await;
    assert_eq!(view["live"]["state"], "on");
    assert_eq!(view["live"]["counters"]["disconnects"], 1);
    let asked = |user: &str| {
        top.mock
            .watch_log()
            .iter()
            .filter(|(u, on)| u == user && *on)
            .count()
    };
    assert_eq!(
        (asked(&trader(0)), asked(&trader(1)), asked(&trader(2))),
        (2, 2, 2)
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(top.view().await["events"].as_array().unwrap().is_empty());
    assert!(top.alerts().await.is_empty());

    // a fill after the replay is one event and one alert
    top.mock.quote(PERP_COIN, false, "40.05", "1000");
    top.mock
        .taker_as(&trader(0), PERP_COIN, true, "40.05", "150");
    let view = top
        .view_where("one event", |v| {
            v["events"].as_array().is_some_and(|e| e.len() == 1)
        })
        .await;
    assert_eq!(view["events"][0]["source"], "fill");
    let state = top
        .desk
        .state_where("one alert", |s| alerts_of(s).len() == 1)
        .await;
    assert_eq!(alerts_of(&state).len(), 1);
    top.stop().await;
}

/// A change of position is one event whichever of the two sources has it first: the fill (at once,
/// with its own price and words) and the next read of the positions say it once; a fill the stream
/// lost is found by the read; a fill that comes after the read that found it is told already.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fill_is_reported_once_whether_the_stream_or_the_poll_is_first() {
    let top = Live::start(3, false).await;
    top.give_positions(3, "200");
    top.on.store(true, Ordering::SeqCst);
    {
        let _fast = top.fast();
        top.live_where("three streams", streams(3)).await;
        top.view_where("every trader read", all_read(3)).await;
    }
    assert!(top.view().await["events"].as_array().unwrap().is_empty());

    // the stream first: #1 adds 150
    top.mock.quote(PERP_COIN, false, "40.05", "1000");
    top.mock
        .taker_as(&trader(0), PERP_COIN, true, "40.05", "150");
    let view = top
        .view_where("the fill is an event", |v| {
            v["events"].as_array().is_some_and(|e| e.len() == 1)
        })
        .await;
    let event = view["events"][0].clone();
    assert_eq!(
        (
            event["source"].as_str(),
            event["change"].as_str(),
            event["rank"].as_u64()
        ),
        (Some("fill"), Some("increased"), Some(1))
    );
    assert_eq!(
        (
            event["before_szi"].as_f64(),
            event["after_szi"].as_f64(),
            event["delta"].as_f64()
        ),
        (Some(200.0), Some(350.0), Some(150.0))
    );
    assert_eq!(
        event["px"].as_f64(),
        Some(40.05),
        "the price of the fill, not a mark"
    );
    assert_eq!(event["dir"], "Open Long");
    assert_eq!(event["fills"], 1);
    assert!(event["fill_time_ms"].is_u64() && event["since_ms"].is_u64());
    assert_eq!(event["alert"], true);
    let state = top
        .desk
        .state_where("the alert", |s| {
            alerts_of(s)
                .iter()
                .any(|a| a.starts_with("#1 ") && a.contains("increased LONG HYPE by 150 to 350"))
        })
        .await;
    assert_eq!(alerts_of(&state).len(), 1);

    // the next read of that trader finds the same change: told already, not repeated
    top.skip(61_000);
    let t_ms = event["t_ms"].as_u64().unwrap();
    top.view_where("the trader is read again", |v| {
        v["traders"][0]["read_ms"]
            .as_u64()
            .is_some_and(|r| r > t_ms)
            && v["live"]["counters"]["told_by_stream"].as_u64() >= Some(1)
    })
    .await;
    let view = top.view().await;
    assert_eq!(
        view["events"].as_array().unwrap().len(),
        1,
        "{}",
        view["events"]
    );
    assert_eq!(top.alerts().await.len(), 1);

    // a fill the stream lost: #2 sells 100 and no message comes; the read finds it
    top.mock.mute_watch(true);
    top.mock.quote(PERP_COIN, true, "39.95", "1000");
    top.mock
        .taker_as(&trader(1), PERP_COIN, false, "39.95", "100");
    top.skip(61_000);
    let view = top
        .view_where("the read finds it", |v| {
            v["events"].as_array().is_some_and(|e| e.len() == 2)
        })
        .await;
    let found = &view["events"][0];
    assert_eq!(
        (
            found["source"].as_str(),
            found["change"].as_str(),
            found["rank"].as_u64()
        ),
        (Some("poll"), Some("reduced"), Some(2))
    );
    assert_eq!(
        (found["before_szi"].as_f64(), found["after_szi"].as_f64()),
        (Some(200.0), Some(100.0))
    );

    // the message of that fill turns up late: it was told by the read
    top.mock.mute_watch(false);
    top.mock.push_watch(
        &trader(1),
        vec![watched_row(PERP_COIN, false, "39.95", "100", "200", 90_100)],
    );
    let view = top
        .view_where("the late fill is recognised", |v| {
            v["live"]["counters"]["told_by_poll"].as_u64() == Some(1)
        })
        .await;
    assert_eq!(
        view["events"].as_array().unwrap().len(),
        2,
        "not an event of its own"
    );
    // and the same fill sent again is the same fill
    top.mock.push_watch(
        &trader(1),
        vec![watched_row(PERP_COIN, false, "39.95", "100", "200", 90_100)],
    );
    let view = top
        .view_where("a repeat is recognised", |v| {
            v["live"]["counters"]["repeated"].as_u64() == Some(1)
        })
        .await;
    assert_eq!(view["events"].as_array().unwrap().len(), 2);
    top.stop().await;
}

/// The exchange refuses a subscription (the limit of unique users, possibly used by a desk this
/// desk cannot see): that is "no room". The streams are all given up, the traders are read by
/// polling inside the same budget, the state says why, the next try is not soon and not in a loop,
/// and each refusal doubles the wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_subscription_is_no_room_and_the_traders_stay_polled() {
    let top = Live::start(12, false).await;
    top.give_positions(12, "200");
    // another machine behind the same address follows seven accounts: the exchange takes the
    // desk's own account and two more
    top.mock.set_user_cap(3);
    top.on.store(true, Ordering::SeqCst);
    let fast = top.fast();
    let view = top
        .live_where("a refusal is told", |l| l["state"] == "fallback")
        .await;
    let live = &view["live"];
    let reason = live["reason"].as_str().unwrap();
    assert!(
        reason.contains("refused a subscription")
            && reason.contains("no room")
            && reason.contains("Cannot track more than 3"),
        "{reason}"
    );
    assert_eq!(
        (live["streams"].as_u64(), live["acked"].as_u64()),
        (Some(0), Some(0))
    );
    assert_eq!(
        live["counters"]["fallbacks"], 1,
        "six refusals, one fall back"
    );
    assert!(top.mock.watch_refusals() >= 1);
    assert!(live["summary"]
        .as_str()
        .unwrap()
        .starts_with("Live fills are paused, every trader is read every 60 s"));
    assert!(
        live["summary"]
            .as_str()
            .unwrap()
            .contains("Next try in 10 min"),
        "{}",
        live["summary"]
    );
    wait_for("the streams are closed", || async {
        (top.mock.watchers().is_empty() && top.mock.connections() == 3).then_some(())
    })
    .await;
    assert!(live_ranks(&view).is_empty());

    // the traders are polled all the same, and the poll's budget is the one it always had
    let before = (0..12)
        .map(|n| top.mock.info_about(&trader(n)))
        .sum::<u64>();
    wait_for("the reads go on", || async {
        ((0..12)
            .map(|n| top.mock.info_about(&trader(n)))
            .sum::<u64>()
            >= before + 12)
            .then_some(())
    })
    .await;
    let view = top.view().await;
    assert!(
        view["status"]["used_last_min"].as_u64().unwrap() <= 40,
        "{}",
        view["status"]
    );
    drop(fast);

    // no loop: with the reader's clock at rest nothing is asked for again
    let (refused, logged) = (top.mock.watch_refusals(), top.mock.watch_log().len());
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(
        (top.mock.watch_refusals(), top.mock.watch_log().len()),
        (refused, logged)
    );
    let retry_at = top.view().await["live"]["retry_at_ms"].as_u64().unwrap();

    // ten minutes later it tries once more, is refused once more, and waits twice as long
    top.skip(10 * 60_000 + 1_000);
    let view = top
        .live_where("the second refusal", |l| l["counters"]["fallbacks"] == 2)
        .await;
    let at = view["at_ms"].as_u64().unwrap();
    let wait = view["live"]["retry_at_ms"].as_u64().unwrap() - at;
    assert!(
        (19 * 60_000..=20 * 60_000).contains(&wait),
        "the second wait is twenty minutes, not {wait} ms (the first was due at {retry_at})"
    );
    assert!(top.mock.watch_refusals() > refused);

    // there is room again: the next try finds it and the streams are on
    top.mock.set_user_cap(10);
    top.skip(21 * 60_000);
    let view = top.live_where("streams on again", streams(4)).await;
    assert_eq!(view["live"]["state"], "on");
    assert!(view["live"]["reason"].is_null());
    assert_eq!(top.mock.watchers(), first(4));
    top.stop().await;
}

/// A 429 on the connection and a connection that keeps dropping are given up the same way: the
/// frames are the ones the connection hands the desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_429_and_a_dropping_stream_fall_back_to_polling_with_the_reason() {
    let top = Live::start(4, false).await;
    top.give_positions(4, "200");
    top.on.store(true, Ordering::SeqCst);
    let _fast = top.fast();
    top.live_where("four streams", streams(4)).await;

    let tell = |frame: WatchFrame| {
        if top.queue.push(frame) {
            let _ = top.desk.handle.tx.send(CoreMsg::TopLive);
        }
    };
    tell(WatchFrame::Disconnected(
        "connect failed: HTTP error: 429 Too Many Requests".into(),
    ));
    let view = top
        .live_where("the 429 is told", |l| l["state"] == "fallback")
        .await;
    let reason = view["live"]["reason"].as_str().unwrap().to_string();
    assert!(
        reason.contains("429") && reason.contains("no room"),
        "{reason}"
    );
    wait_for("the streams are closed", || async {
        (top.mock.watchers().is_empty() && top.mock.connections() == 3).then_some(())
    })
    .await;

    // later the streams are on again; then the connection drops six times in a short while
    top.skip(11 * 60_000);
    top.live_where("streams again", streams(4)).await;
    for n in 0..6 {
        tell(WatchFrame::Disconnected(format!("read error: reset {n}")));
    }
    let view = top
        .live_where("the dropping is told", |l| {
            l["state"] == "fallback" && l["counters"]["fallbacks"] == 2
        })
        .await;
    let reason = view["live"]["reason"].as_str().unwrap();
    assert!(reason.contains("dropped 6 times"), "{reason}");
    assert!(view["live"]["summary"]
        .as_str()
        .unwrap()
        .contains("Live fills are paused"));
    top.stop().await;
}

/// With three desks running the nine connections the desks may use are all theirs: there is none
/// to spare, the traders are polled and the state says so; one desk stops and the streams start.
/// Switching Top traders off closes the subscriptions and the connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn there_is_no_connection_to_spare_with_three_desks_and_off_closes_the_streams() {
    let mut top = Live::start(6, false).await;
    top.give_positions(6, "200");
    // eight is the most the setting allows: no setting makes a connection of the nine the desks hold
    top.live_max(json!(8)).await.expect("the setting");
    top.start_desk(2);
    top.start_desk(3);
    top.on.store(true, Ordering::SeqCst);
    let fast = top.fast();
    let view = top
        .live_where("no connection to spare", |l| l["state"] == "unavailable")
        .await;
    let reason = view["live"]["reason"].as_str().unwrap();
    assert!(
        reason.contains("no connection to spare") && reason.contains("9 of the exchange's 10"),
        "{reason}"
    );
    assert_eq!(view["live"]["desk_connections"], 9);
    assert!(top.mock.watch_log().is_empty());
    assert_eq!(
        top.mock.connections(),
        3,
        "this desk's own three, no fourth"
    );
    top.view_where("the traders are polled", all_read(6)).await;

    // a desk stops: a connection is spared and the traders are streamed
    top.stop_desk();
    let view = top.live_where("six streams", streams(6)).await;
    assert_eq!(top.mock.connections(), 4);
    assert_eq!(view["live"]["room"], 7);
    assert_eq!(
        view["live"]["summary"],
        "All 6 followed traders are live; their positions are still read every 60 s to confirm them. The exchange allows 10 streamed accounts per IP and this desk uses 8."
    );

    // Top traders off: everything of the live part is closed
    top.on.store(false, Ordering::SeqCst);
    wait_for(
        "the subscriptions and the connection are closed",
        || async { (top.mock.watchers().is_empty() && top.mock.connections() == 3).then_some(()) },
    )
    .await;
    assert!(top.view().await["live"].is_null());
    let subscribed = top.mock.watch_log().iter().filter(|(_, on)| *on).count();
    assert_eq!(subscribed, 6, "six subscriptions in all, none again");
    drop(fast);
    top.stop().await;
}

/// The proof on the running core, counted and not timed: a flood of fills of watched traders is
/// queued, CANCEL ALL and a request for the stream's tally are sent behind it, and both are
/// handled before one fill of the flood is. The queue holds what fits and counts what it let go;
/// the rest is worked off a bounded number of fills at a time, in the market-data lane.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_flood_of_ten_thousand_fills_waits_behind_cancel_all_and_the_drops_are_counted() {
    const FLOOD: u64 = 10_000;
    let (mut core, rx, _page) = offline_core(4);
    core.top.for_test(
        Arc::new(AtomicBool::new(true)),
        Source::Loopback("http://127.0.0.1:9".into()),
        Arc::new(AtomicU64::new(0)),
    );
    let who = Address([0xab; 20]);
    let rows = vec![hl_core::leaderboard::Row {
        address: who,
        name: None,
        account_value: 1_000_000.0,
        pnl: 1_000_000.0,
        roi: 0.2,
        volume: 5_000_000.0,
    }];
    core.top.engine.set_board(hl_core::leaderboard::Board {
        windows: [rows.clone(), rows.clone(), rows.clone(), rows],
        scanned: 1,
        skipped: 0,
    });
    core.top.engine.on_answer(
        who,
        Ok(json!({ "marginSummary": { "accountValue": "900000" }, "assetPositions": [] })),
        now_ms(),
    );
    core.top.engine.set_live(&[who]);
    let queue = core.top.live.queue();
    let tx = core.tx.clone();
    let sink = live_sink(queue.clone(), tx.clone());
    let base = now_ms();
    for k in 0..FLOOD {
        let buy = k % 2 == 0;
        sink(WsMessage {
            event: WsEvent::Watch(WatchFrame::Fills {
                user: who,
                fills: vec![WatchFill {
                    coin: "BTC".into(),
                    px: 50_000.0,
                    sz: 50.0,
                    buy,
                    time: base + k,
                    start_position: if buy { 0.0 } else { 50.0 },
                    dir: if buy { "Open Long" } else { "Close Long" }.into(),
                    closed_pnl: 0.0,
                    tid: 1_000_000 + k,
                    liquidation: false,
                }],
                recv_ms: base + k,
            }),
            recv_at: Instant::now(),
        });
    }
    assert_eq!(queue.pushed_fills(), FLOOD);
    assert_eq!(
        (queue.held_fills() as u64, queue.dropped_fills()),
        (queue.cap_fills() as u64, FLOOD - queue.cap_fills() as u64),
        "what does not fit is let go, oldest first, and counted"
    );
    let ask = |request: ApiRequest| {
        let (reply, answer) = oneshot::channel();
        tx.send(CoreMsg::Api(request, reply)).unwrap();
        answer
    };
    let answer = ask(ApiRequest::CancelAll);
    let tally = ask(ApiRequest::TopTradersView);
    let task = tokio::spawn(core.run(rx));
    let result = tokio::time::timeout(fuse_secs(5), answer)
        .await
        .expect("answered")
        .expect("not dropped");
    assert!(result.is_ok(), "{result:?}");
    let view = tokio::time::timeout(fuse_secs(5), tally)
        .await
        .expect("answered")
        .expect("not dropped")
        .unwrap();
    let handled = |view: &Value| view["live"]["counters"]["handled_fills"].as_u64().unwrap();
    // the request that follows CANCEL ALL finds not one fill of the flood handled
    assert_eq!(
        handled(&view),
        0,
        "{} of {FLOOD} fills were handled before the requests queued behind them",
        handled(&view)
    );
    // the flood is then worked off, a bounded number of fills at a time
    let deadline = Instant::now() + fuse_secs(30);
    let view = loop {
        let (reply, answer) = oneshot::channel();
        tx.send(CoreMsg::Api(ApiRequest::TopTradersView, reply))
            .unwrap();
        let view = answer.await.unwrap().unwrap();
        if view["live"]["queue"]["frames"] == 0
            && handled(&view) + view["live"]["dropped"].as_u64().unwrap() == FLOOD
        {
            break view;
        }
        assert!(
            Instant::now() < deadline,
            "the flood was never worked off: {}",
            view["live"]
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    let live = &view["live"];
    assert_eq!(
        (
            handled(&view),
            live["dropped"].as_u64(),
            live["queue"]["pushed_fills"].as_u64()
        ),
        (4_000, Some(6_000), Some(FLOOD))
    );
    assert_eq!(
        live["counters"]["fills"], 4_000,
        "every fill that fitted was taken in"
    );
    assert_eq!(live["counters"]["events"], 4_000);
    // every message of the core took at most DRAIN_FILLS of them
    assert!(live["counters"]["frames"].as_u64().unwrap() >= 4_000);
    // and what the desk announces is inside the alert limits, whatever the flood
    let alerts = view["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["alert"] == true)
        .count();
    assert!(
        alerts <= hl_engines::toptraders::ALERTS_PER_10_MIN,
        "{alerts} alerts"
    );
    let _ = tx.send(CoreMsg::Shutdown);
    let _ = tokio::time::timeout(fuse_secs(5), task).await;
}
