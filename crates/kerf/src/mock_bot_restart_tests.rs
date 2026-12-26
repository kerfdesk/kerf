// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A bot's orders over a restart of the desk, on the mock exchange: the order rests on the exchange, KERF stops and
//! starts again on the same folder, and the bot still asks for its order, cancels it and exits; what filled while
//! KERF was closed is the bot's too; an exit says "confirmed" only on the exchange's word.

use super::mock_chaos_tests::{d, ready};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::MockExchange;
use std::path::PathBuf;

const MINE: &str = "0x000000000000000000000000000000b1";
const COIN: &str = "ETH";
const ASSET: u32 = 1;

struct Stage {
    mock: MockExchange,
    user: Address,
    key: String,
    dir: PathBuf,
}

fn bot(id: u32) -> BotGrant {
    BotGrant {
        id,
        name: format!("bot{id}"),
        mode: BotMode::Live,
        coins: vec![COIN.into()],
        max_order_usd: 1_000.0,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd: 1e9,
            max_day_loss_usd: 1e9,
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Default::default()
        },
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

async fn act_as(desk: &LiveDesk, id: u32, action: Value, request: Option<&str>) -> Value {
    let request = ApiRequest::BotAction {
        grant: bot(id),
        action,
        cap_usd: 1_000.0,
        request: request.map(str::to_string),
    };
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| json!({ "core_error": e }))
}

async fn act(desk: &LiveDesk, action: Value) -> Value {
    act_as(desk, 1, action, None).await
}

async fn ask(desk: &LiveDesk, body: Value) -> Value {
    let request = ApiRequest::BotInfo {
        grant: bot(1),
        body,
    };
    desk.handle.request(request).await.expect("an answer")
}

fn order(buy: bool, px: &str, sz: &str, cloid: &str) -> Value {
    json!({ "type": "order", "grouping": "na", "orders": [
        { "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cloid, "t": { "limit": { "tif": "Alo" } } }
    ] })
}

fn exit(flatten: bool) -> Value {
    json!({ "type": "kerfExit", "flatten": flatten })
}

impl Stage {
    /// A desk on the mock whose bot has one resting buy of 0.05 at 1900; then that desk is closed.
    async fn closed_with_an_order() -> Stage {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let mut first = LiveDesk::start(&mock, user, agent);
        ready(&mock, &first, &[COIN]).await;
        let placed = act(&first, order(true, "1900", "0.05", MINE)).await;
        assert_eq!(mock.open_orders(), 1, "{placed}");
        let dir = first.dir.clone();
        first.handle.shutdown().await;
        assert_eq!(
            mock.open_orders(),
            1,
            "the order rests while KERF is closed"
        );
        Stage {
            mock,
            user,
            key,
            dir,
        }
    }

    /// The desk again on the same folder: the bot does not wait for it to be ready, KERF does.
    fn again(&self) -> LiveDesk {
        let agent = Wallet::from_hex(&self.key).unwrap();
        LiveDesk::start_in(&self.mock, self.user, agent, self.dir.clone())
    }

    fn orders_file(&self) -> PathBuf {
        std::fs::read_dir(&self.dir)
            .unwrap()
            .filter_map(|e| Some(e.ok()?.path()))
            .find(|p| p.to_string_lossy().contains("kerf-bots-orders-"))
            .expect("the bots' order file")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bots_order_is_still_the_bots_after_a_restart() {
    let stage = Stage::closed_with_an_order().await;
    let desk = stage.again();
    // asked the moment the desk starts: the answer waits until the desk knows the account
    let status = ask(
        &desk,
        json!({ "type": "orderStatus", "user": "", "oid": MINE }),
    )
    .await;
    assert_eq!(status["order"]["status"], "open", "{status}");
    assert_eq!(status["order"]["order"]["cloid"], MINE, "{status}");
    // another bot does not touch it
    let cancel = json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": MINE }] });
    let theirs = act_as(&desk, 2, cancel.clone(), None).await;
    assert!(theirs.to_string().contains("error"), "{theirs}");
    assert_eq!(stage.mock.open_orders(), 1);
    let mine = act(&desk, cancel).await;
    assert_eq!(mine["response"]["data"]["statuses"][0], "success", "{mine}");
    assert_eq!(stage.mock.open_orders(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_a_person_stopped_opens_nothing_after_a_restart_until_a_person_resumes_it() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut first = LiveDesk::start(&mock, user, agent);
    ready(&mock, &first, &[COIN]).await;
    let stopped = act(&first, json!({ "type": "kerfStop", "flatten": false })).await;
    assert_eq!(stopped["status"], "ok", "{stopped}");
    let dir = first.dir.clone();
    first.handle.shutdown().await;
    let desk = LiveDesk::start_in(&mock, user, Wallet::from_hex(&key).unwrap(), dir);
    ready(&mock, &desk, &[COIN]).await;
    let refused = act(&desk, order(true, "1900", "0.05", MINE)).await;
    assert!(
        refused.to_string().contains("stopped by a person"),
        "{refused}"
    );
    assert_eq!(mock.open_orders(), 0, "nothing went to the exchange");
    let resumed = act(&desk, json!({ "type": "kerfResume" })).await;
    assert_eq!(resumed["ok"], true, "{resumed}");
    let placed = act(&desk, order(true, "1900", "0.05", MINE)).await;
    assert_eq!(mock.open_orders(), 1, "{placed}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desk_does_not_leave_live_while_a_bot_has_an_order_there() {
    let stage = Stage::closed_with_an_order().await;
    let desk = stage.again();
    ready(&stage.mock, &desk, &[COIN]).await;
    let blockers = || async {
        let active = desk.handle.request(ApiRequest::ActiveCount).await.unwrap();
        active["blockers"].to_string()
    };
    let mut seen = String::new();
    for _ in 0..50 {
        seen = blockers().await;
        if seen.contains("resting order of a bot") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(seen.contains("1 resting order of a bot"), "{seen}");
    let report = act(&desk, exit(false)).await;
    assert_eq!(report["status"], "ok", "{report}");
    assert_eq!(stage.mock.open_orders(), 0);
    let mut after = String::new();
    for _ in 0..50 {
        after = blockers().await;
        if !after.contains("of a bot") && !after.contains("of bots") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        !after.contains("of a bot") && !after.contains("of bots"),
        "{after}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_after_a_restart_cancels_and_is_confirmed_by_the_exchange() {
    let stage = Stage::closed_with_an_order().await;
    let desk = stage.again();
    let report = act(&desk, exit(false)).await;
    let data = &report["response"]["data"];
    assert_eq!(report["status"], "ok", "{report}");
    assert!(
        data["confirmed"] == true && data["checked"] == true,
        "{report}"
    );
    assert_eq!(data["orders_canceled"], 1, "{report}");
    assert_eq!(stage.mock.open_orders(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_order_is_known_as_the_bots_even_when_the_file_is_lost() {
    let stage = Stage::closed_with_an_order().await;
    std::fs::remove_file(stage.orders_file()).unwrap();
    let desk = stage.again();
    // the bot's number is in KERF's own cloid: another bot's exit leaves the order alone
    let theirs = act_as(&desk, 2, exit(false), None).await;
    assert_eq!(theirs["response"]["data"]["orders_canceled"], 0, "{theirs}");
    assert_eq!(stage.mock.open_orders(), 1);
    let report = act(&desk, exit(false)).await;
    assert_eq!(report["response"]["data"]["confirmed"], true, "{report}");
    assert_eq!(stage.mock.open_orders(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_filled_while_kerf_was_closed_is_the_bots_and_is_closed_by_its_exit() {
    let stage = Stage::closed_with_an_order().await;
    stage
        .mock
        .set_book(COIN, &[("1890", "5")], &[("1910", "5")]);
    stage.mock.taker(COIN, false, "1900", "0.05");
    assert_eq!(stage.mock.position(COIN), d("0.05"), "it filled meanwhile");
    // the price came back since
    stage
        .mock
        .set_book(COIN, &[("1999", "50")], &[("2001", "50")]);
    let desk = stage.again();

    let fills = ask(&desk, json!({ "type": "userFills", "user": "" })).await;
    let row = fills
        .as_array()
        .and_then(|rows| rows.iter().find(|f| f["cloid"] == MINE))
        .unwrap_or_else(|| panic!("the fill under the bot's cloid: {fills}"));
    assert_eq!(row["sz"], "0.05");
    let status = ask(
        &desk,
        json!({ "type": "orderStatus", "user": "", "oid": MINE }),
    )
    .await;
    assert_eq!(status["order"]["status"], "filled", "{status}");
    let receipts = ask(&desk, json!({ "type": "kerfReceipts" })).await;
    assert_eq!(receipts[0]["cloid"], MINE, "{receipts}");
    assert_eq!(receipts[0]["earlier_run"], true, "{receipts}");
    let costs = ask(&desk, json!({ "type": "kerfCosts" })).await;
    let fee = costs["day"]["fee_usd"].as_f64().unwrap_or(0.0);
    assert!(costs["day"]["fills"] == 1 && fee > 0.0, "{costs}");

    let report = act(&desk, exit(true)).await;
    assert_eq!(report["response"]["data"]["confirmed"], true, "{report}");
    assert_eq!(report["response"]["data"]["closed"][0]["szi"], "-0.05");
    assert_eq!(stage.mock.position(COIN), Decimal::ZERO);

    // and once more: the closing fill is counted, so nothing is closed twice
    let mut desk = desk;
    desk.handle.shutdown().await;
    let third = stage.again();
    let report = act(&third, exit(true)).await;
    assert_eq!(report["response"]["data"]["confirmed"], true, "{report}");
    assert_eq!(report["response"]["data"]["closes"], 0, "{report}");
    assert_eq!(stage.mock.position(COIN), Decimal::ZERO);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_the_exchange_does_not_answer_is_not_confirmed() {
    let stage = Stage::closed_with_an_order().await;
    let desk = stage.again();
    ready(&stage.mock, &desk, &[COIN]).await;
    // nothing of bot 2 rests: without the exchange's word that is not said
    stage
        .mock
        .fail_info("frontendOpenOrders", None, 500, 10_000);
    let report = act_as(&desk, 2, exit(false), None).await;
    assert_eq!(report["status"], "err", "{report}");
    assert_eq!(report["exit_report"]["confirmed"], false, "{report}");
    assert_eq!(report["exit_report"]["checked"], false, "{report}");
    stage.mock.heal_info();
    let report = act_as(&desk, 2, exit(false), None).await;
    assert_eq!(report["response"]["data"]["confirmed"], true, "{report}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_signed_request_taken_before_the_restart_is_not_carried_out_again() {
    let stage = Stage::closed_with_an_order().await;
    let second = "0x000000000000000000000000000000b2";
    let mut desk = stage.again();
    let buy = order(true, "1890", "0.05", second);
    let placed = act_as(&desk, 1, buy.clone(), Some("17:ab")).await;
    assert_eq!(stage.mock.open_orders(), 2, "{placed}");
    desk.handle.shutdown().await;
    let desk = stage.again();
    let again = act_as(&desk, 1, buy, Some("17:ab")).await;
    assert_eq!(again["status"], "err", "{again}");
    assert_eq!(stage.mock.open_orders(), 2, "no second order");
}

/// The result of the day is the same before and after a restart, with what filled in between, and a bot its loss stopped
/// stays stopped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_day_of_a_bot_and_its_stop_are_the_same_after_a_restart() {
    // the fill and every question about it are of one day: a run that would cross 00:00 UTC begins after it
    let left = crate::bot_ledger::DAY_MS - now_ms() % crate::bot_ledger::DAY_MS;
    if left < 120_000 {
        tokio::time::sleep(Duration::from_millis(left + 1_000)).await;
    }
    let stage = Stage::closed_with_an_order().await;
    stage
        .mock
        .set_book(COIN, &[("1890", "5")], &[("1910", "5")]);
    stage.mock.taker(COIN, false, "1900", "0.05");
    let mut seen: Vec<Value> = Vec::new();
    for _ in 0..2 {
        let mut desk = stage.again();
        ready(&stage.mock, &desk, &[COIN]).await;
        let told = ask(&desk, json!({ "type": "kerfLimits" })).await;
        seen.push(told);
        desk.handle.shutdown().await;
    }
    let money = |v: &Value, field: &str| v["day"][field].as_f64().unwrap();
    for field in ["fee_usd", "pnl_usd", "all_pnl_usd"] {
        let (a, b) = (money(&seen[0], field), money(&seen[1], field));
        assert!((a - b).abs() < 0.005, "{field}: {a} {b}");
    }
    assert!(money(&seen[0], "pnl_usd").abs() > 0.01, "{}", seen[0]);
    assert_eq!(seen[1]["markets"][0]["position"], "0.05", "{}", seen[1]);

    // a stop written down is a stop after the next start
    let line = json!({ "k": "stop", "bot": 1, "stopped": true, "day": now_ms() / 86_400_000, "from": 0.0 });
    let path = stage.orders_file();
    let mut text = std::fs::read_to_string(&path).unwrap();
    text.push_str(&format!("{line}\n"));
    std::fs::write(&path, text).unwrap();
    let desk = stage.again();
    ready(&stage.mock, &desk, &[COIN]).await;
    let held = act(&desk, order(true, "1800", "0.05", MINE)).await;
    assert!(held.to_string().contains("limit day_loss"), "{held}");
    // what closes goes through
    let report = act(&desk, exit(true)).await;
    assert_eq!(report["response"]["data"]["confirmed"], true, "{report}");
    assert_eq!(stage.mock.position(COIN), Decimal::ZERO);
    let resumed = desk
        .handle
        .request(ApiRequest::BotResume { bot: 1 })
        .await
        .unwrap();
    assert_eq!(resumed["ok"], true);
    let placed = act(&desk, order(true, "1800", "0.05", MINE)).await;
    // three starts in a minute leave no request weight for an order: the stop itself is gone
    let said = placed.to_string();
    assert!(
        !said.contains("error") || said.contains("limit weight"),
        "{placed}"
    );
    let told = ask(&desk, json!({ "type": "kerfLimits" })).await;
    assert_eq!(told["day"]["stopped"], false, "{told}");
}

const OTHER: &str = "0x000000000000000000000000000000b2";
const THIRD: &str = "0x000000000000000000000000000000b3";

/// Every `p`, `s` and `triggerPx` of an action, with the path it was found at.
fn numbers_of(at: &str, value: &Value, found: &mut Vec<(String, String)>) {
    match value {
        Value::Object(fields) => {
            for (name, inner) in fields {
                let path = format!("{at}.{name}");
                match (name.as_str(), inner) {
                    ("p" | "s" | "triggerPx", Value::String(text)) => {
                        found.push((path, text.clone()))
                    }
                    _ => numbers_of(&path, inner, found),
                }
            }
        }
        Value::Array(items) => {
            for inner in items {
                numbers_of(at, inner, found);
            }
        }
        _ => {}
    }
}

/// The orders, modifies and batch modifies the exchange was sent, as (kind, action).
fn sent_orders(mock: &MockExchange) -> Vec<(String, Value)> {
    mock.requests()
        .into_iter()
        .filter(|r| matches!(r.kind(), "order" | "modify" | "batchModify"))
        .map(|r| (r.kind().to_string(), r.action))
        .collect()
}

/// A bot's request, asked again while the desk has not heard of the order it names yet.
async fn act_once_known(desk: &LiveDesk, action: Value) -> Value {
    let deadline =
        std::time::Instant::now() + crate::test_timing::fuse(super::mock_exchange_tests::WAIT);
    loop {
        let answer = act(desk, action.clone()).await;
        let waits = answer
            .to_string()
            .contains("Cannot modify canceled or filled order");
        if !waits || std::time::Instant::now() >= deadline {
            return answer;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// (Hyperliquid, the network upgrade of 12.12.2026) The exchange takes a price and a size only as it writes them
/// itself: "11.11", not "0011.11" and not "11.110". Any other text hashes to another signer, and the answer is
/// "User or API Wallet 0x… does not exist" with an address nobody knows. A bot writes its numbers as its language
/// prints them: "1900.50", "0.0500", 5e-2. The desk signs the number and not the text, so what the exchange is sent
/// is written its way in an order, a modify, a batchModify and a trigger; and what is no number at all is refused in
/// words, with nothing sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_numbers_of_a_bot_reach_the_exchange_as_the_exchange_writes_them() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &[COIN]).await;
    let limit = |px: Value, sz: Value, cloid: &str| json!({ "a": ASSET, "b": true, "p": px, "s": sz, "r": false, "c": cloid, "t": { "limit": { "tif": "Alo" } } });
    // zeros before and after, as text
    let placed = act(&desk, order(true, "01900.50", "0.0500", MINE)).await;
    assert_eq!(mock.open_orders(), 1, "{placed}");
    // JSON numbers, one with an exponent
    let numbers = json!({ "type": "order", "grouping": "na", "orders": [limit(json!(1899.5), json!(5e-2), OTHER)] });
    let placed = act(&desk, numbers).await;
    assert_eq!(mock.open_orders(), 2, "{placed}");
    let modify = json!({ "type": "modify", "oid": MINE, "order": limit(json!("1901.00"), json!("0.060"), MINE) });
    let modified = act_once_known(&desk, modify).await;
    let batch = json!({ "type": "batchModify", "modifies": [
        { "oid": OTHER, "order": limit(json!("01898.10"), json!("00.07"), OTHER) }
    ] });
    let batched = act_once_known(&desk, batch).await;
    let trigger = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": ASSET, "b": true, "p": "2200.00", "s": "0.050", "r": false,
          "t": { "trigger": { "isMarket": true, "triggerPx": "02100.0", "tpsl": "sl" } } }
    ] });
    let waits = act(&desk, trigger).await;
    let sent = sent_orders(&mock);
    let mut found = Vec::new();
    for (kind, action) in &sent {
        numbers_of(kind, action, &mut found);
    }
    for (path, text) in &found {
        let number: Decimal = text
            .parse()
            .unwrap_or_else(|_| panic!("{path} is {text:?}"));
        assert_eq!(
            &hl_core::px::wire(number),
            text,
            "{path} is not written as the exchange writes it"
        );
    }
    let texts = |kinds: &[&str], name: &str| -> Vec<String> {
        found
            .iter()
            .filter(|(path, _)| {
                kinds.iter().any(|kind| path.starts_with(kind)) && path.ends_with(name)
            })
            .map(|(_, text)| text.clone())
            .collect()
    };
    assert_eq!(texts(&["order"], ".p")[..2], ["1900.5", "1899.5"]);
    assert_eq!(texts(&["order"], ".s")[..2], ["0.05", "0.05"]);
    let moved = &["modify", "batchModify"];
    assert_eq!(
        (texts(moved, ".p"), texts(moved, ".s")),
        (
            vec!["1901".to_string(), "1898.1".to_string()],
            vec!["0.06".to_string(), "0.07".to_string()]
        ),
        "{modified} {batched}"
    );
    assert_eq!(texts(&["order"], ".triggerPx"), ["2100"], "{waits}");
    // a number written with an exponent is the number it says, and goes on as the exchange writes it
    let small = super::bots_desk::number(Some(&json!("1e-3")), "the size (`s`)");
    assert_eq!(small.map(hl_core::px::wire), Ok("0.001".to_string()));
    // no number at all: said in words, and nothing is signed
    let before = sent.len();
    for bad in ["0x10", "", "1,5", "NaN", "1.5.0"] {
        let refused = act(&desk, order(true, "1900", bad, THIRD)).await;
        assert!(
            refused
                .to_string()
                .contains("the size (`s`) is not a number"),
            "{bad:?}: {refused}"
        );
        let refused = act(&desk, order(true, bad, "0.05", THIRD)).await;
        assert!(
            refused
                .to_string()
                .contains("the price (`p`) is not a number"),
            "{bad:?}: {refused}"
        );
    }
    assert_eq!(sent_orders(&mock).len(), before);
    desk.handle.shutdown().await;
}

/// (L-16) LIVE: the stop a person pressed is in the bots' file and comes with the bot's grant on every request. A core
/// that has nothing else of the stop (its own file of the bots' orders is new, or gone) sends nothing of the bot to
/// the exchange, and the order of a bot nobody stopped goes as it always did.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_bot_the_file_says_is_stopped_sends_nothing_to_the_exchange() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &[COIN]).await;
    let placed = act(&desk, order(true, "1900", "0.05", MINE)).await;
    assert_eq!(mock.open_orders(), 1, "{placed}");
    let sent = sent_orders(&mock).len();
    let mut stopped = bot(1);
    stopped.kept.by_person = true;
    let request = ApiRequest::BotAction {
        grant: stopped,
        action: order(true, "1901", "0.05", OTHER),
        cap_usd: 1_000.0,
        request: None,
    };
    let held = desk.handle.request(request).await.expect("an answer");
    assert!(
        held.to_string()
            .contains("limit stopped: this bot was stopped by a person"),
        "{held}"
    );
    assert_eq!(mock.open_orders(), 1);
    assert_eq!(sent_orders(&mock).len(), sent, "nothing was signed");
    desk.handle.shutdown().await;
}
