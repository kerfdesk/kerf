// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot is told of an order whose answer was lost, on the mock exchange.

use super::super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::*;
use crate::bots::{BotGrant, BotMode};
use std::time::Duration;

fn cid(n: usize) -> String {
    format!("0x{:032x}", 0xD0_0000 + n)
}

fn order(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cid(n), "t": { "limit": { "tif": tif } } })
}

/// The `orderUpdates` of one bot, as they come: (cloid, status, oid).
struct Heard {
    rx: tokio::sync::broadcast::Receiver<(u32, &'static str, Arc<str>)>,
    bot: u32,
    said: Vec<(String, String, u64)>,
}

impl Heard {
    fn of(bot: u32) -> Heard {
        Heard {
            rx: crate::bots::feed().subscribe(),
            bot,
            said: Vec::new(),
        }
    }

    fn read(&mut self) -> &[(String, String, u64)] {
        while let Ok((bot, channel, text)) = self.rx.try_recv() {
            if bot != self.bot || channel != "orderUpdates" {
                continue;
            }
            let v: Value = serde_json::from_str(&text).unwrap();
            for row in v["data"].as_array().unwrap() {
                self.said.push((
                    row["order"]["cloid"].as_str().unwrap_or("").to_string(),
                    row["status"].as_str().unwrap().to_string(),
                    row["order"]["oid"].as_u64().unwrap_or(0),
                ));
            }
        }
        &self.said
    }

    /// The words said of one order once `count` of them are there, or what there is after 8 s.
    async fn words(&mut self, n: usize, count: usize) -> Vec<String> {
        let words = |said: &[(String, String, u64)]| -> Vec<String> {
            let mine = said.iter().filter(|(c, _, _)| *c == cid(n));
            mine.map(|(_, status, _)| status.clone()).collect()
        };
        for _ in 0..160 {
            if words(self.read()).len() >= count {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        words(self.read())
    }
}

fn told(answer: &Value) -> &str {
    status(answer)["error"].as_str().unwrap_or("")
}

/// It never arrived: `unknown` at once, `rejected` on the stream only when the exchange has said twice that it does not
/// know the order. The bot's own `orderStatus` waits for that word. Its size is out of the limits after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_that_never_arrived_is_unknown_first_and_rejected_once_the_exchange_says_so() {
    let live = Live::start().await;
    let me = BotGrant {
        limits: crate::bot_wall::Limits {
            max_position_usd: 30.0,
            max_day_loss_usd: 1_000.0,
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Default::default()
        },
        ..grant(60, BotMode::Live)
    };
    let mut heard = Heard::of(60);
    live.mock.fail_exchange(502, 1, false);
    let answer = live
        .act(&me, place(order(true, "1900", "0.01", "Gtc", 1)))
        .await;
    assert!(told(&answer).starts_with("unknown"), "{answer}");
    assert!(heard.read().is_empty(), "nothing is said of it yet");
    // its $20 stay in the limit of $30: the same again is held back
    let again = live
        .act(&me, place(order(true, "1900", "0.01", "Gtc", 2)))
        .await;
    assert!(told(&again).contains("max_position"), "{again}");
    let asked = live
        .ask(
            &me,
            json!({ "type": "orderStatus", "user": "0x0", "oid": cid(1) }),
        )
        .await
        .unwrap();
    assert_eq!(asked, json!({ "status": "unknownOid" }));
    assert_eq!(heard.words(1, 1).await, ["rejected"]);
    let again = live
        .act(&me, place(order(true, "1900", "0.01", "Gtc", 3)))
        .await;
    assert!(status(&again)["resting"].is_object(), "{again}");
    assert_eq!(live.mock.open_orders(), 1);
}

/// It rests: a cancel that comes meanwhile waits for the word and takes it off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_of_an_order_in_doubt_waits_and_takes_it_off() {
    let live = Live::start().await;
    let me = grant(61, BotMode::Live);
    let mut heard = Heard::of(61);
    live.mock.fail_exchange(502, 1, true);
    let answer = live
        .act(&me, place(order(true, "1900", "0.01", "Gtc", 11)))
        .await;
    assert!(told(&answer).starts_with("unknown"), "{answer}");
    let cancel =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cid(11) }] });
    let done = live.act(&me, cancel).await;
    assert_eq!(status(&done), &json!("success"), "{done}");
    assert_eq!(live.mock.open_orders(), 0);
    // "open" is said before it only when the word on the order came before the cancel's
    let mut words = heard.words(11, 1).await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    words = heard.words(11, words.len()).await;
    assert_eq!(words.last().unwrap(), "canceled", "{words:?}");
    assert!(!words.contains(&"rejected".to_string()), "{words:?}");
}

/// It filled: the stream says so once, the position is the bot's, and nothing says `rejected`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_in_doubt_that_filled_is_told_as_filled() {
    let live = Live::start().await;
    let me = grant(62, BotMode::Live);
    let mut heard = Heard::of(62);
    live.mock.fail_exchange(502, 1, true);
    let answer = live
        .act(&me, place(order(true, "2100", "0.01", "Ioc", 21)))
        .await;
    assert!(told(&answer).starts_with("unknown"), "{answer}");
    assert_eq!(heard.words(21, 1).await, ["filled"]);
    let state = json!({ "type": "orderStatus", "user": "0x0", "oid": cid(21) });
    let asked = live.ask(&me, state).await.unwrap();
    assert_eq!(asked["order"]["status"], "filled", "{asked}");
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(heard.words(21, 1).await, ["filled"], "said once");
}

/// The bot leaves, or a person takes everything off, while the order is in doubt: it does not stay behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_in_doubt_does_not_outlive_an_exit_or_a_cancel_all() {
    for (n, by_person) in [(31, false), (32, true)] {
        let live = Live::start().await;
        let me = grant(30 + n as u32, BotMode::Live);
        live.mock.fail_exchange(502, 1, true);
        let answer = live
            .act(&me, place(order(true, "1900", "0.01", "Gtc", n)))
            .await;
        assert!(told(&answer).starts_with("unknown"), "{answer}");
        if by_person {
            let all = live.desk.handle.request(ApiRequest::CancelAll).await;
            assert!(all.is_ok(), "{all:?}");
        } else {
            let exit = live.act(&me, json!({ "type": "kerfExit" })).await;
            assert_eq!(exit["status"], "ok", "{exit}");
        }
        for _ in 0..120 {
            if live.mock.open_orders() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(live.mock.open_orders(), 0, "by a person: {by_person}");
    }
}

/// An entry sent whole with its stop, the answer lost: every leg is `unknown`, and each is told when the word is in.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_whose_answer_was_lost_is_told_leg_by_leg() {
    let live = Live::start().await;
    let me = grant(64, BotMode::Live);
    let mut heard = Heard::of(64);
    live.mock.fail_exchange(502, 1, true);
    let stop = json!({ "a": ASSET, "b": false, "p": "1700", "s": "0.01", "r": true, "c": cid(42),
        "t": { "trigger": { "isMarket": true, "triggerPx": "1800", "tpsl": "sl" } } });
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [order(true, "1900", "0.01", "Gtc", 41), stop] });
    let answer = live.act(&me, group.clone()).await;
    let statuses = answer["response"]["data"]["statuses"].as_array().unwrap();
    assert_eq!(statuses.len(), 2);
    for one in statuses {
        let said = one["error"].as_str().unwrap_or("");
        assert!(said.starts_with("unknown"), "{answer}");
    }
    assert_eq!(heard.words(41, 1).await, ["open"]);
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    assert!(
        heard.words(42, 0).await.is_empty(),
        "its stop waits on the exchange for the entry: nothing is said of it"
    );
    // the same, and it never arrived: neither is there
    let live = Live::start().await;
    let me = grant(65, BotMode::Live);
    let mut heard = Heard::of(65);
    live.mock.fail_exchange(502, 1, false);
    live.act(&me, group).await;
    assert_eq!(heard.words(41, 1).await, ["rejected"]);
    assert_eq!(heard.words(42, 1).await, ["rejected"]);
}
