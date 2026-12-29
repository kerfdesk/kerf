// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Each request of a bot is either carried out or refused in words: what used to be answered "ok" without an action, or
//! dropped without a word, in PAPER on the desk core and LIVE on the mock exchange.

use super::mock_chaos_tests::{d, ready};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::MockExchange;

pub(super) const MINE: &str = "0x000000000000000000000000000000c1";
const STOP: &str = "0x000000000000000000000000000000c2";
const THEIRS: &str = "0x1111111111111111111111111111111111111111";
/// the address a bot writes in its requests: not the account's
pub(super) const WRITTEN: &str = "0x2222222222222222222222222222222222222222";

pub(super) fn grant(id: u32, mode: BotMode) -> BotGrant {
    BotGrant {
        id,
        name: format!("bot{id}"),
        mode,
        coins: Vec::new(),
        max_order_usd: 0.0,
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

pub(super) struct Paper {
    pub(super) core: Core,
    pub(super) rx: mpsc::UnboundedReceiver<CoreMsg>,
    _ui: broadcast::Receiver<Arc<str>>,
    pub(super) coin: String,
    pub(super) asset: u32,
}

impl Paper {
    pub(super) fn new() -> Paper {
        let (core, rx, ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        let asset = core.universe.markets[0].asset_id;
        let mut desk = Paper {
            core,
            rx,
            _ui: ui,
            coin,
            asset,
        };
        desk.quote(10.0);
        desk
    }

    /// The desk's second market, trading at 10: (coin, asset). Two bots are never on one market at a time, so a
    /// test with a second bot gives it this one.
    pub(super) fn second_market(&mut self) -> (String, u32) {
        let market = &self.core.universe.markets[1];
        let other = (market.coin.clone(), market.asset_id);
        self.core
            .on_ws(WsEvent::Book(synthetic_book(&other.0, 10.0, 3)));
        let ctx = AssetCtx {
            mark_px: 10.0,
            oracle_px: 10.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        };
        self.core.on_ws(WsEvent::AssetCtx {
            coin: other.0.clone(),
            ctx,
        });
        pump(&mut self.core, &mut self.rx);
        other
    }

    pub(super) fn quote(&mut self, px: f64) {
        let coin = self.coin.clone();
        self.core.on_ws(WsEvent::Book(synthetic_book(&coin, px, 3)));
        self.core.on_ws(WsEvent::AssetCtx {
            coin,
            ctx: AssetCtx {
                mark_px: px,
                oracle_px: px,
                mid_px: Some(px),
                ..AssetCtx::default()
            },
        });
        pump(&mut self.core, &mut self.rx);
    }

    pub(super) fn act(&mut self, who: &BotGrant, action: Value) -> Value {
        let (reply, mut answer) = oneshot::channel();
        self.core.bot_action(who.clone(), action, 0.0, reply);
        pump(&mut self.core, &mut self.rx);
        answer
            .try_recv()
            .expect("the answer came")
            .expect("an answer")
    }

    pub(super) fn ask(&mut self, who: &BotGrant, body: Value) -> Result<Value, String> {
        let (reply, mut answer) = oneshot::channel();
        self.core.bot_info(who.clone(), body, reply);
        answer.try_recv().expect("answered at once")
    }

    pub(super) fn limit(&self, buy: bool, px: &str, sz: &str, tif: &str, cloid: &str) -> Value {
        json!({ "a": self.asset, "b": buy, "p": px, "s": sz, "r": false, "c": cloid, "t": { "limit": { "tif": tif } } })
    }
}

pub(super) fn place(order: Value) -> Value {
    json!({ "type": "order", "grouping": "na", "orders": [order] })
}

pub(super) fn status(answer: &Value) -> &Value {
    &answer["response"]["data"]["statuses"][0]
}

/// An order that does not say whether it only reduces is not placed: it was taken as one that may open (LEDGER 359).
#[test]
fn an_order_without_its_reduce_only_word_is_refused() {
    let mut desk = Paper::new();
    desk.quote(10.0);
    let bot = grant(911, BotMode::Paper);
    let mut order = desk.limit(
        true,
        "9.9",
        "5",
        "Alo",
        "0x000000000000000000000000000000aa",
    );
    order.as_object_mut().unwrap().remove("r");
    let answer = desk.act(&bot, place(order.clone()));
    assert!(answer.to_string().contains("only reduces"), "{answer}");
    order["r"] = json!(false);
    let answer = desk.act(&bot, place(order));
    assert!(answer.to_string().contains("resting"), "{answer}");
}

#[test]
fn what_is_not_done_is_not_answered_ok() {
    let mut desk = Paper::new();
    let bot = grant(901, BotMode::Paper);
    for (action, words) in [
        (json!({ "type": "noop" }), "cancel it by its cloid"),
        (
            json!({ "type": "scheduleCancel", "time": now_ms() + 60_000 }),
            "not armed",
        ),
        (
            json!({ "type": "approveBuilderFee", "builder": THEIRS, "maxFeeRate": "0.01%" }),
            "main wallet",
        ),
        (
            json!({ "type": "setReferrer", "code": "SOMEONE" }),
            "owner of the account",
        ),
        (json!({ "type": "usdSend" }), "not an order action"),
    ] {
        let answer = desk.act(&bot, action);
        assert_eq!(answer["status"], "err", "{answer}");
        assert!(
            answer["response"].as_str().unwrap().contains(words),
            "{answer}"
        );
    }
}

#[test]
fn a_canceled_order_is_canceled_and_an_unknown_one_is_unknown() {
    let mut desk = Paper::new();
    let bot = grant(902, BotMode::Paper);
    let order = desk.limit(true, "9", "5", "Gtc", MINE);
    let oid = status(&desk.act(&bot, place(order)))["resting"]["oid"].clone();
    let asset = desk.asset;
    desk.act(
        &bot,
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": asset, "cloid": MINE }] }),
    );
    for wanted in [json!(MINE), oid] {
        let told = desk
            .ask(
                &bot,
                json!({ "type": "orderStatus", "user": WRITTEN, "oid": wanted }),
            )
            .unwrap();
        assert_eq!(told["order"]["status"], "canceled", "{told}");
        assert_eq!(told["order"]["order"]["cloid"], MINE, "{told}");
        assert_eq!(told["order"]["order"]["sz"], "5", "{told}");
    }
    let never = desk
        .ask(
            &bot,
            json!({ "type": "orderStatus", "user": WRITTEN, "oid": STOP }),
        )
        .unwrap();
    assert_eq!(never["status"], "unknownOid");
    let past = desk
        .ask(&bot, json!({ "type": "historicalOrders", "user": WRITTEN }))
        .unwrap();
    assert_eq!(past[0]["status"], "canceled", "{past}");
}

/// An order filled while it rests, and one the exchange ended by itself, are told on `orderUpdates` once each.
#[test]
fn the_end_of_an_order_is_told_once_whoever_ended_it() {
    let mut desk = Paper::new();
    let bot = grant(903, BotMode::Paper);
    let mut feed = desk.core.bots.feed.subscribe();
    let order = desk.limit(true, "9", "5", "Alo", MINE);
    desk.act(&bot, place(order));
    desk.quote(8.0);
    let mut words = Vec::new();
    while let Ok((id, channel, text)) = feed.try_recv() {
        if id == 903 && channel == "orderUpdates" {
            let update: Value = serde_json::from_str(&text).unwrap();
            let row = &update["data"][0];
            words.push((row["status"].clone(), row["order"]["sz"].clone()));
        }
    }
    assert_eq!(
        words,
        [(json!("open"), json!("5")), (json!("filled"), json!("0"))],
        "open, then filled"
    );
}

#[test]
fn a_limit_stop_rests_at_its_price_where_a_market_stop_sells() {
    for market in [false, true] {
        let mut desk = Paper::new();
        let bot = grant(904, BotMode::Paper);
        let buy = desk.limit(true, "10.5", "5", "Ioc", MINE);
        let bought = desk.act(&bot, place(buy));
        assert!(status(&bought)["filled"].is_object(), "{bought}");
        let stop = json!({ "a": desk.asset, "b": false, "p": if market { "8" } else { "9.5" }, "s": "5", "r": true, "c": STOP,
            "t": { "trigger": { "isMarket": market, "triggerPx": "9.6", "tpsl": "sl" } } });
        let placed = desk.act(&bot, place(stop));
        assert!(status(&placed)["resting"].is_object(), "{placed}");
        let open = desk
            .ask(&bot, json!({ "type": "frontendOpenOrders" }))
            .unwrap();
        let kind = if market { "Stop Market" } else { "Stop Limit" };
        assert_eq!(open[0]["orderType"], kind, "{open}");
        // the price falls past the limit of the limit stop
        desk.quote(9.0);
        let coin = desk.coin.clone();
        if market {
            assert!(desk.core.position_of(&coin).is_zero(), "sold");
        } else {
            assert_eq!(desk.core.position_of(&coin), d("5"), "nobody buys at 9.5");
            let open = desk.ask(&bot, json!({ "type": "openOrders" })).unwrap();
            assert!(
                open[0]["limitPx"] == "9.5" && open[0]["isTrigger"] == false,
                "{open}"
            );
            desk.quote(9.7);
            assert!(
                desk.core.position_of(&coin).is_zero(),
                "the price came back to it"
            );
        }
    }
}

#[test]
fn another_builders_code_goes_with_the_order_and_is_shown_or_is_taken_off() {
    for strip in [false, true] {
        let mut desk = Paper::new();
        let mut bot = grant(if strip { 906 } else { 905 }, BotMode::Paper);
        bot.strip_builder = strip;
        let order = desk.limit(true, "10.5", "5", "Ioc", MINE);
        let mut action = place(order);
        action["builder"] = json!({ "b": THEIRS, "f": 10 });
        let answer = desk.act(&bot, action);
        assert!(status(&answer)["filled"].is_object(), "{answer}");
        let receipts = desk.ask(&bot, json!({ "type": "kerfReceipts" })).unwrap();
        let receipt = &receipts[0];
        let notional = receipt["px"].as_f64().unwrap() * receipt["sz"].as_f64().unwrap();
        let theirs = receipt["fee_builder_usd"].as_f64().unwrap();
        assert_eq!(receipt["fee_kerf_usd"], 0.0, "{receipt}");
        let seen = crate::bots::builder_of(bot.id).expect("the bot's card has it");
        assert_eq!((seen.address.as_str(), seen.fee_bps), (THEIRS, 1.0));
        assert_eq!(seen.passed, !strip);
        if strip {
            assert!(theirs == 0.0 && receipt["builder"].is_null(), "{receipt}");
        } else {
            assert!((theirs - notional * 1e-4).abs() < 1e-9, "{receipt}");
            assert_eq!(receipt["builder"], THEIRS, "{receipt}");
        }
    }
    let mut desk = Paper::new();
    let order = desk.limit(true, "9", "5", "Gtc", MINE);
    let mut action = place(order);
    action["builder"] = json!({ "b": "nobody", "f": 10 });
    let answer = desk.act(&grant(907, BotMode::Paper), action);
    assert_eq!(answer["status"], "err", "{answer}");
}

#[test]
fn a_late_order_is_not_sent_and_a_late_cancel_is() {
    let mut desk = Paper::new();
    let bot = grant(908, BotMode::Paper);
    let order = desk.limit(true, "9", "5", "Gtc", MINE);
    let mut action = place(order);
    action["expiresAfter"] = json!(now_ms() - 1);
    let late = desk.act(&bot, action.clone());
    assert!(
        late["status"] == "err" && late.to_string().contains("expiresAfter"),
        "{late}"
    );
    action["expiresAfter"] = json!(now_ms() + 60_000);
    let placed = desk.act(&bot, action);
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    let cancel = json!({ "type": "cancelByCloid", "expiresAfter": now_ms() - 1,
        "cancels": [{ "asset": desk.asset, "cloid": MINE }] });
    let canceled = desk.act(&bot, cancel);
    assert_eq!(status(&canceled), "success", "{canceled}");
}

#[test]
fn a_priority_rate_past_eight_bps_is_refused() {
    let mut desk = Paper::new();
    let bot = grant(909, BotMode::Paper);
    for (rate, sent) in [(80_000, true), (80_001, false)] {
        let order = desk.limit(true, "10.5", "5", "Ioc", MINE);
        let mut action = place(order);
        action["grouping"] = json!({ "p": rate });
        action["kerfWaitedMs"] = json!(120);
        let answer = desk.act(&bot, action);
        assert_eq!(answer["status"] == "ok", sent, "{answer}");
    }
    let receipts = desk.ask(&bot, json!({ "type": "kerfReceipts" })).unwrap();
    assert_eq!(receipts[0]["priority_bps"], 8.0, "{receipts}");
    assert_eq!(
        receipts[0]["waited_ms"], 120,
        "held by the gateway for that long"
    );
}

#[test]
fn paper_answers_for_its_own_account_and_names_what_it_does_not_answer() {
    let mut desk = Paper::new();
    let bot = grant(910, BotMode::Paper);
    let (asset, coin) = (desk.asset, desk.coin.clone());
    let lever =
        json!({ "type": "updateLeverage", "asset": asset, "isCross": false, "leverage": 3 });
    assert_eq!(desk.act(&bot, lever)["status"], "ok");
    let about = |kind: &str| json!({ "type": kind, "user": WRITTEN, "coin": coin });
    let asset_data = desk.ask(&bot, about("activeAssetData")).unwrap();
    assert_eq!(
        asset_data["leverage"],
        json!({ "type": "isolated", "value": 3 })
    );
    assert_eq!(asset_data["user"], WRITTEN);
    let spot = desk.ask(&bot, about("spotClearinghouseState")).unwrap();
    assert!(spot["balances"][0]["coin"] == "USDC", "{spot}");
    let fees = desk.ask(&bot, about("userFees")).unwrap();
    assert!(fees["userCrossRate"].is_string(), "{fees}");
    assert_eq!(
        desk.ask(&bot, about("userAbstraction")).unwrap(),
        "disabled"
    );
    for kind in ["subAccounts", "portfolio", "referral", "vaultDetails"] {
        let refused = desk.ask(&bot, about(kind)).unwrap_err();
        assert!(
            refused.starts_with(NOT_SERVED) && refused.contains(kind),
            "{refused}"
        );
    }
    // above the token's limit
    let mut held = bot;
    held.max_leverage = 2;
    let lever = json!({ "type": "updateLeverage", "asset": asset, "isCross": true, "leverage": 3 });
    let answer = desk.act(&held, lever);
    assert!(
        answer["response"]
            .as_str()
            .unwrap()
            .contains("above the 2x"),
        "{answer}"
    );
}

/// What the desk keeps of each order of a bot has an end (it grew by 140 bytes an order for as long as KERF ran); an order
/// that still rests is never forgotten, however many ended after it.
#[test]
fn an_order_of_a_bot_is_forgotten_long_after_it_ended_and_never_while_it_rests() {
    let mut desk = Paper::new();
    let bot = grant(912, BotMode::Paper);
    let rests = desk.limit(true, "9.8", "5", "Alo", MINE);
    assert!(status(&desk.act(&bot, place(rests)))["resting"].is_object());
    let ends = desk.limit(true, "10.5", "5", "Ioc", STOP);
    assert!(status(&desk.act(&bot, place(ends)))["filled"].is_object());
    let of = |desk: &Paper, own: &str| {
        let own = Cloid::from_hex(own);
        let mut all = desk.core.bots.cloids.iter();
        all.find(|(_, (_, user))| *user == own).map(|(c, _)| *c)
    };
    let (rests, ended) = (of(&desk, MINE).unwrap(), of(&desk, STOP).unwrap());
    let coin = desk.coin.clone();
    for n in 0..super::bot_costs_desk::KEEP as u64 {
        assert!(desk.core.bots.cloids.contains_key(&ended), "{n}");
        let cloid = make_cloid(0, super::bots_desk::BOT_LEG, (912 << 48) | (1_000 + n));
        desk.core.bots.cloids.insert(cloid, (912, None));
        desk.core.bots.decided.insert(cloid, 10.0);
        let new = super::bot_costs_desk::New {
            bot: 912,
            coin: &coin,
            way: super::bot_costs_desk::Way::RawTaker,
            is_buy: true,
            sz: 5.0,
            m0: Some(10.0),
            now: now_ms(),
            est_bps: None,
        };
        desk.core.bots.costs.sent(cloid, new);
        desk.core.bot_cost_end(&cloid, false);
    }
    assert!(!desk.core.bots.cloids.contains_key(&ended));
    assert!(!desk.core.bots.decided.contains_key(&ended));
    assert_eq!(
        desk.core.bot_owner(&ended),
        Some(912),
        "a late fill of it is still the bot's"
    );
    assert!(desk.core.bots.cloids.contains_key(&rests));
    assert_eq!(desk.core.bots.cloids.len(), super::bot_costs_desk::KEEP + 1);
    let cancel =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": MINE }] });
    assert_eq!(status(&desk.act(&bot, cancel)), "success");
}

// ---- LIVE, on the mock exchange ----

pub(super) struct Live {
    pub(super) mock: MockExchange,
    pub(super) desk: LiveDesk,
}

const COIN: &str = "ETH";
pub(super) const ASSET: u32 = 1;

impl Live {
    pub(super) async fn start() -> Live {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let desk = LiveDesk::start(&mock, user, agent);
        ready(&mock, &desk, &[COIN]).await;
        Live { mock, desk }
    }

    pub(super) async fn act(&self, who: &BotGrant, action: Value) -> Value {
        let request = ApiRequest::BotAction {
            grant: who.clone(),
            action,
            cap_usd: 10_000.0,
            request: None,
        };
        self.desk
            .handle
            .request(request)
            .await
            .unwrap_or_else(|e| json!({ "core_error": e }))
    }

    pub(super) async fn ask(&self, who: &BotGrant, body: Value) -> Result<Value, String> {
        let request = ApiRequest::BotInfo {
            grant: who.clone(),
            body,
        };
        self.desk.handle.request(request).await
    }

    pub(super) fn sent(&self, kind: &str) -> Vec<Value> {
        self.mock
            .requests()
            .into_iter()
            .filter(|r| r.kind() == kind)
            .map(|r| json!({ "action": r.action, "expires": r.expires_after }))
            .collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_an_order_carries_what_the_bot_asked_for() {
    let live = Live::start().await;
    let bot = grant(920, BotMode::Live);
    let expires = now_ms() + 9_000;
    let answer = live
        .act(&bot, json!({ "type": "order", "grouping": { "p": 1_000 }, "expiresAfter": expires,
            "builder": { "b": THEIRS.to_uppercase().replacen("0X", "0x", 1), "f": 3 },
            "orders": [{ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": MINE, "t": { "limit": { "tif": "Alo" } } }] }))
        .await;
    assert!(status(&answer)["resting"].is_object(), "{answer}");
    let sent = live.sent("order").pop().expect("one order");
    assert_eq!(sent["action"]["builder"], json!({ "b": THEIRS, "f": 3 }));
    assert_eq!(sent["action"]["grouping"], json!({ "p": 1_000 }));
    assert_eq!(
        sent["expires"],
        json!(expires),
        "the bot's own, sooner than the desk's"
    );
    // a stop-limit leaves as one; nothing of the order before is on it
    let stop = json!({ "a": ASSET, "b": true, "p": "2150", "s": "0.05", "r": false, "c": STOP,
        "t": { "trigger": { "isMarket": false, "triggerPx": "2100", "tpsl": "sl" } } });
    let answer = live.act(&bot, place(stop)).await;
    assert!(status(&answer)["error"].is_null(), "{answer}");
    let sent = live.sent("order").pop().expect("the stop");
    let wire = &sent["action"]["orders"][0];
    assert_eq!(wire["t"]["trigger"]["isMarket"], false, "{sent}");
    assert_eq!(
        sent["action"]["builder"]["f"], 0,
        "KERF's code at a fee of 0: {sent}"
    );
    assert_eq!(sent["action"]["grouping"], "na");
    // a builder the account has not approved: the exchange's word, not a silent repeat without the code
    let mut dear = place(
        json!({ "a": ASSET, "b": true, "p": "1890", "s": "0.05", "r": false,
        "t": { "limit": { "tif": "Alo" } } }),
    );
    dear["builder"] = json!({ "b": THEIRS, "f": 90 });
    let before = live.sent("order").len();
    let answer = live.act(&bot, dear).await;
    assert!(answer.to_string().contains("not been approved"), "{answer}");
    assert_eq!(live.sent("order").len(), before + 1);
}

/// An order the desk has forgotten is still the bot's: told `unknownOid`, the bot takes it for never placed and sends it
/// once more. Another bot is not told of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_forgotten_order_is_still_told_to_the_bot_that_placed_it() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let again = Wallet::from_hex(&agent.expose_private_key_hex()).unwrap();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &[COIN]).await;
    let mut live = Live { mock, desk };
    let (bot, other) = (grant(922, BotMode::Live), grant(923, BotMode::Live));
    let rests = json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "t": { "limit": { "tif": "Alo" } } });
    let oid = status(&live.act(&bot, place(rests)).await)["resting"]["oid"].clone();
    assert!(oid.is_u64(), "{oid}");
    let cancel = json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": oid }] });
    assert_eq!(status(&live.act(&bot, cancel).await), "success");
    live.desk.handle.shutdown().await;
    // (a desk of the same account in a folder of its own knows nothing of the order)
    let desk = LiveDesk::start(&live.mock, user, again);
    ready(&live.mock, &desk, &[COIN]).await;
    let live = Live { desk, ..live };
    let ask = json!({ "type": "orderStatus", "user": WRITTEN, "oid": oid });
    let told = live.ask(&bot, ask.clone()).await.unwrap();
    assert_eq!(told["status"], "order", "{told}");
    assert_eq!(told["order"]["order"]["oid"], oid, "{told}");
    let told = live.ask(&other, ask).await.unwrap();
    assert_eq!(told["status"], "unknownOid", "{told}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_the_address_a_bot_wrote_never_reaches_the_exchange() {
    let live = Live::start().await;
    let bot = grant(921, BotMode::Live);
    let role = live
        .ask(&bot, json!({ "type": "userRole", "user": WRITTEN }))
        .await;
    assert!(role.is_ok(), "asked for the desk's account: {role:?}");
    let kinds = [
        "clearinghouseState",
        "spotClearinghouseState",
        "openOrders",
        "frontendOpenOrders",
        "orderStatus",
        "userFills",
        "userFillsByTime",
        "userFunding",
        "userRateLimit",
        "userFees",
        "historicalOrders",
        "userAbstraction",
        "userDexAbstraction",
        "activeAssetData",
        "maxBuilderFee",
        "userRole",
        "portfolio",
        "referral",
        "subAccounts",
        "extraAgents",
        "userNonFundingLedgerUpdates",
        "delegations",
        "vaultDetails",
        "aKindOfTomorrow",
    ];
    for kind in kinds {
        let _ = live
            .ask(
                &bot,
                json!({ "type": kind, "user": WRITTEN, "coin": COIN, "oid": 77, "startTime": 0 }),
            )
            .await;
    }
    for asked in live.mock.info_requests() {
        assert!(
            !asked.request.to_string().contains(WRITTEN),
            "{}",
            asked.request
        );
    }
    let refused = live
        .ask(&bot, json!({ "type": "referral", "user": WRITTEN }))
        .await;
    assert!(refused.unwrap_err().starts_with(NOT_SERVED));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_leverage_changes_within_the_token_and_only_where_the_bot_is_alone() {
    let live = Live::start().await;
    let mut bot = grant(922, BotMode::Live);
    let lever = |x: u32, cross: bool| json!({ "type": "updateLeverage", "asset": ASSET, "isCross": cross, "leverage": x });
    let data = live
        .ask(
            &bot,
            json!({ "type": "activeAssetData", "user": WRITTEN, "coin": COIN }),
        )
        .await
        .unwrap();
    let set = data["leverage"]["value"].as_u64().unwrap() as u32;
    let cross = data["leverage"]["type"] == "cross";
    // what is set already: ok, and nothing is sent
    let same = live.act(&bot, lever(set, cross)).await;
    assert_eq!(same["status"], "ok", "{same}");
    assert!(live.sent("updateLeverage").is_empty());
    // the token does not let it (0 would be no limit of its own: the market's highest)
    bot.max_leverage = 1;
    let other = if set == 2 { 3 } else { 2 };
    let refused = live.act(&bot, lever(other, cross)).await;
    assert!(
        refused["response"]
            .as_str()
            .unwrap()
            .contains("above the 1x of this bot's token"),
        "{refused}"
    );
    // within the token
    bot.max_leverage = 3;
    let done = live.act(&bot, lever(other, cross)).await;
    assert_eq!(done["status"], "ok", "{done}");
    assert_eq!(live.sent("updateLeverage").len(), 1);
    // an order of another bot on the market
    let theirs = place(
        json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "t": { "limit": { "tif": "Alo" } } }),
    );
    live.act(&grant(923, BotMode::Live), theirs).await;
    let refused = live.act(&bot, lever(1, cross)).await;
    assert!(
        refused["response"]
            .as_str()
            .unwrap()
            .contains("not this bot's"),
        "{refused}"
    );
    assert_eq!(live.sent("updateLeverage").len(), 1);
    // a market outside the token: refused by the rule's name, as an order there is (Freqtrade sets the leverage first)
    let mut elsewhere = grant(925, BotMode::Live);
    elsewhere.coins = vec!["BTC".to_string()];
    let outside = live.act(&elsewhere, lever(1, cross)).await;
    assert!(
        outside["response"]
            .as_str()
            .unwrap()
            .starts_with("limit markets: ETH is not in the markets of this bot (BTC)"),
        "{outside}"
    );
    assert_eq!(live.sent("updateLeverage").len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_an_order_canceled_by_the_person_is_canceled_for_the_bot() {
    let live = Live::start().await;
    let bot = grant(924, BotMode::Live);
    let buy = place(
        json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": MINE, "t": { "limit": { "tif": "Alo" } } }),
    );
    live.act(&bot, buy).await;
    assert_eq!(live.mock.open_orders(), 1);
    let _ = live.desk.handle.request(ApiRequest::CancelAll).await;
    for _ in 0..100 {
        let told = live
            .ask(
                &bot,
                json!({ "type": "orderStatus", "user": WRITTEN, "oid": MINE }),
            )
            .await
            .unwrap();
        if told["order"]["status"] == "canceled" {
            assert_eq!(told["order"]["order"]["cloid"], MINE, "{told}");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the bot is not told that its order was canceled");
}

#[test]
fn each_dex_is_an_account_of_its_own_and_no_position_is_told_twice() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    core.account_value = Some(1_000.0);
    core.live_positions = ["ETH", "xyz:NVDA"]
        .map(|coin| {
            let mut p = super::regression_tests::position_view(coin, "1");
            (p.margin_used, p.upnl) = (Some(100.0), Some(5.0));
            p
        })
        .to_vec();
    let bot = grant(9, BotMode::Live);
    for coin in ["ETH", "xyz:NVDA"] {
        core.bots.net.insert((9, coin.into()), Decimal::ONE);
    }
    let told = |dex: Value| {
        let state = core.bot_own_info(
            &bot,
            "clearinghouseState",
            &json!({ "type": "clearinghouseState", "user": WRITTEN, "dex": dex }),
        );
        let coins: Vec<String> = state["assetPositions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["position"]["coin"].as_str().unwrap().to_string())
            .collect();
        let value: f64 = state["marginSummary"]["accountValue"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        (coins.join(" "), value)
    };
    assert_eq!(told(Value::Null), ("ETH".into(), 895.0));
    assert_eq!(told(json!("")), ("ETH".into(), 895.0));
    assert_eq!(told(json!("xyz")), ("xyz:NVDA".into(), 105.0));
    assert_eq!(told(json!("flx")), (String::new(), 0.0));
    assert_eq!(told(json!("ALL_DEXES")), ("ETH xyz:NVDA".into(), 1_000.0));
}

#[test]
fn the_markets_are_told_with_the_desks_prices_when_the_budget_is_spent() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let mut ctx = core.universe.markets[0].ctx.expect("a context");
    (ctx.mark_px, ctx.mid_px) = (2_000.5, None);
    core.universe.markets[0].ctx = Some(ctx);
    let now = now_ms();
    core.last_dex_ctx_ms = now;
    let old = |name: &str| {
        json!([{ "universe": [{ "name": name }, { "name": "GONE", "isDelisted": true }] },
            [{ "markPx": "1", "midPx": "1", "impactPxs": ["1", "1"], "dayBaseVlm": "7" }, { "markPx": "3" }]])
    };
    let told = core.bot_live_ctxs(old(&coin), now).unwrap();
    assert_eq!(told[1][0]["markPx"], "2000.5", "{told}");
    assert!(told[1][0]["midPx"].is_null() && told[1][0]["impactPxs"].is_null());
    assert_eq!(told[1][1]["markPx"], "3");
    assert!(core.bot_live_ctxs(old("NOTHERE"), now).is_none());
    assert!(core.bot_live_ctxs(old(&coin), now + 3_600_000).is_none());
}

#[test]
fn a_bot_is_held_by_the_bots_own_share_and_a_busy_minute_not_by_the_desks_reads() {
    use hl_core::client::ip_weight;
    let (mut core, _rx, _ui) = offline_core(8);
    // a host of its own: the meter is shared by every test of the process
    core.client = std::sync::Arc::new(
        hl_core::client::HlClient::with_test_endpoint(Network::Mainnet, "http://127.0.0.1:9")
            .unwrap(),
    );
    let host = core.client.host();
    let now = now_ms();
    // (owner 20.12) the desk's own 700 of the minute leave the bots their reads: a bot past its first minute up to 900
    // in all (300 kept for orders), a light read and a bot in its first minute up to 1080 (120 kept)
    let (used, _) = core.client.ip_weight();
    ip_weight::note(&host, 700 - used, now);
    core.bot_read_limit(9, 20, now - 121_000);
    assert_eq!(core.bot_read_limit(9, 20, now), 900);
    assert_eq!(core.bot_read_limit(9, 2, now), 1080, "a book");
    assert_eq!(core.bot_read_limit(7, 20, now), 1080, "its first minute");
    assert_eq!(
        core.client.read_room(20, 900),
        None,
        "700 + 20 is no busy minute"
    );
    // the bots' own 720 of the minute spent: bot 9 waits
    core.bots.asks.note_bot_weight(now, 9, 720, "l2Book");
    assert!(
        core.bot_read_limit(9, 20, now) <= 720,
        "past the bots' share it waits"
    );
    // a sandbox's whole allowance is under what a desk keeps for a person: its bots still read
    assert_eq!(Core::reads_stop_at(1200, false), (900, 1080));
    for cap in [150, 300] {
        let (most, roomy) = Core::reads_stop_at(cap, true);
        let share = cap * super::bots_desk::BOT_READ_SHARE_PCT / 100;
        assert!(most >= share && roomy >= share, "{cap}: {most} {roomy}");
    }
    // a bot in its first minute still may, START_WEIGHT more
    let mut past = 0;
    while core.bot_read_limit(7, 20, now) == 1080 {
        past += 20;
    }
    assert_eq!(past, 720);
}

/// (owner 20.12, broker (a)) A bot's read counts at its estimate when it goes and at what it cost once the answer is
/// here: a candle read that came back short gives the bot's share its room back.
#[test]
fn a_bot_s_read_counts_at_what_it_cost_once_answered() {
    use super::bot_asks_desk::settle_bot_weight;
    let (mut core, _rx, _ui) = offline_core(8);
    let now = now_ms();
    let minute = 60_000;
    let body = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": now - 4_999 * minute, "endTime": now } });
    let spent = core
        .bots
        .asks
        .note_bot_weight(now, 9, 103, "candleSnapshot");
    assert_eq!(core.bots.asks.bot_weight_of(9, now), 103);
    // 600 candles came: 20 + 10
    let rows = Value::Array(vec![json!({}); 600]);
    settle_bot_weight(&spent, &body, &Ok(rows));
    assert_eq!(core.bots.asks.bot_weight_of(9, now), 30);
    assert_eq!(core.bots.asks.bot_weight(now), 30);
    assert_eq!(
        core.bots.asks.bot_weight_by_kind(now),
        vec![("candleSnapshot".to_string(), 30, 1)]
    );
    // a read that failed keeps what it was counted at
    let other = core.bots.asks.note_bot_weight(now, 9, 20, "fundingHistory");
    settle_bot_weight(
        &other,
        &json!({ "type": "fundingHistory" }),
        &Err("x".into()),
    );
    assert_eq!(core.bots.asks.bot_weight_of(9, now), 50);
}

/// An order that waits for its book while the person moves the bot to another world is not sent
/// when the book comes: the bot is told it was moved.
#[test]
fn an_order_waiting_for_its_book_is_not_sent_after_the_bot_was_moved() {
    let mut desk = Paper::new();
    let bot = grant(932, BotMode::Paper);
    let asset = desk.core.universe.markets[1].asset_id;
    let (reply, mut answer) = oneshot::channel();
    let order = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": format!("0x{:032x}", 3), "t": { "limit": { "tif": "Alo" } } });
    desk.core.bot_action(bot.clone(), place(order), 0.0, reply);
    pump(&mut desk.core, &mut desk.rx);
    assert!(answer.try_recv().is_err(), "it waits for the book");
    let mut moved = bot.clone();
    moved.world_epoch = 1;
    desk.core.bots.watch.roster.lock().unwrap().push(moved);
    assert_eq!(desk.core.bots.parked_due_now(), 1);
    desk.core.bot_tick(now_ms());
    pump(&mut desk.core, &mut desk.rx);
    let late = answer.try_recv().expect("answered").expect("an answer");
    assert_eq!(late["status"], "err", "{late}");
    assert!(
        late["response"].as_str().unwrap().contains("was moved"),
        "{late}"
    );
    assert_eq!(desk.core.paper.orders().count(), 0);
}

/// A request admitted before the person moved the bot to another world reaches the desk after the
/// move: nothing of it is done.
#[test]
fn a_request_of_the_world_the_bot_has_left_is_refused() {
    let mut desk = Paper::new();
    let bot = grant(931, BotMode::Paper);
    let mut moved = bot.clone();
    moved.world_epoch = 1;
    desk.core
        .bots
        .watch
        .roster
        .lock()
        .unwrap()
        .push(moved.clone());
    let late = desk.act(
        &bot,
        place(desk.limit(true, "9.9", "2", "Alo", &format!("0x{:032x}", 1))),
    );
    assert_eq!(late["status"], "err", "{late}");
    assert!(
        late["response"].as_str().unwrap().contains("was moved"),
        "{late}"
    );
    assert_eq!(desk.core.paper.orders().count(), 0);
    let now = desk.act(
        &moved,
        place(desk.limit(true, "9.9", "2", "Alo", &format!("0x{:032x}", 2))),
    );
    assert!(status(&now)["resting"].is_object(), "{now}");
}

/// PAPER keeps the address's request budget as Hyperliquid does: past it one request in 10 s goes
/// through and the others get the exchange's words; a cancel has twice the room.
#[test]
fn paper_spends_the_request_budget_of_the_address_as_the_exchange_does() {
    let mut desk = Paper::new();
    let bot = grant(932, BotMode::Paper);
    desk.core.bots.safety.paper_requests = 10_000;
    let a = desk.asset;
    let order = |n: u64| {
        place(json!({ "a": a, "b": true, "p": "9.9", "s": "2", "r": false,
        "c": format!("0x{n:032x}"), "t": { "limit": { "tif": "Alo" } } }))
    };
    let first = desk.act(&bot, order(1));
    assert!(
        status(&first)["resting"].is_object(),
        "one in 10 s goes through: {first}"
    );
    let second = desk.act(&bot, order(2));
    assert_eq!(second["status"], "err", "{second}");
    assert!(
        second["response"]
            .as_str()
            .unwrap()
            .starts_with("Too many cumulative requests sent (10002 > 10000)"),
        "{second}"
    );
    let cancel = desk.act(
        &bot,
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": a, "cloid": format!("0x{:032x}", 1) }] }),
    );
    assert_eq!(cancel["status"], "ok", "a cancel has room: {cancel}");
}

/// The budget grows with everything the address has traded. It grew with the last 5,000 fills only, the ones the desk
/// keeps, while the requests were counted all: a bot that traded for long was refused in PAPER for good.
#[test]
fn paper_counts_in_the_budget_what_was_traded_before_the_fills_the_desk_keeps() {
    let mut desk = Paper::new();
    let bot = grant(933, BotMode::Paper);
    let id = |n: u32| format!("0x{n:032x}");
    let bought = desk.act(&bot, place(desk.limit(true, "10.5", "20", "Ioc", &id(1))));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    // 5,000 fills later that one is not kept any more
    desk.core.fill_journal.clear();
    desk.core.bots.safety.paper_requests = 10_100;
    for n in 2..5 {
        let order = desk.limit(true, "9.9", "2", "Alo", &id(n));
        let answer = desk.act(&bot, place(order));
        assert!(status(&answer)["resting"].is_object(), "{n}: {answer}");
    }
    let told = desk
        .ask(&bot, json!({ "type": "userRateLimit", "user": WRITTEN }))
        .unwrap();
    assert!(told["nRequestsCap"].as_u64().unwrap() >= 10_200, "{told}");
}

/// REPLAY acceptance (4): the same tape played twice into a PAPER desk, the same orders of the bot:
/// the same fills (the tape is the market, and nothing else moves it).
#[test]
fn a_tape_played_twice_fills_the_same() {
    use crate::replay_tape::tests::{scratch, write_tape, Rec};
    let run = || {
        let mut desk = Paper::new();
        let bot = grant(940, BotMode::Paper);
        let start = now_ms() + 1_000 - crate::replay_tape::HOUR_MS;
        let file = scratch("twice").join("t.kl2");
        let mut recs = vec![Rec::Book(
            start,
            vec![(999, 500), (998, 900)],
            vec![(1_001, 500), (1_002, 900)],
        )];
        for k in 1..40u64 {
            let t = start + k * 250;
            let sell = k % 3 != 0;
            recs.push(Rec::Trade(
                t,
                if sell { 999 } else { 1_001 },
                50 + (k as i64 % 4) * 10,
                !sell,
                100 + k,
            ));
            if k % 5 == 0 {
                recs.push(Rec::Book(
                    t + 1,
                    vec![(999, 400 + k as i64), (998, 900)],
                    vec![(1_001, 500), (1_002, 900)],
                ));
            }
        }
        write_tape(&file, &desk.coin, start, (2, 2), &recs);
        let (tape, reader) = crate::replay_tape::open(&file, now_ms(), Default::default()).unwrap();
        // the first book, then the bot's bid at it, then the rest of the tape
        let (tx, mut rx) = mpsc::unbounded_channel();
        tape.play(reader, &tx, &mut |_| {});
        let mut msgs = Vec::new();
        while let Ok(m) = rx.try_recv() {
            msgs.push(m);
        }
        let mut msgs = msgs.into_iter();
        desk.core.handle(msgs.next().unwrap());
        pump(&mut desk.core, &mut desk.rx);
        let placed = desk.act(
            &bot,
            place(desk.limit(true, "9.99", "3", "Alo", &format!("0x{:032x}", 7))),
        );
        assert!(status(&placed)["resting"].is_object(), "{placed}");
        for m in msgs {
            desk.core.handle(m);
            pump(&mut desk.core, &mut desk.rx);
        }
        let fills: Vec<(String, String)> = desk
            .core
            .fill_journal
            .iter()
            .map(|f| (f.px.to_string(), f.sz.to_string()))
            .collect();
        fills
    };
    let (one, two) = (run(), run());
    assert!(!one.is_empty(), "the bid filled from the tape's sells");
    assert_eq!(one, two);
}

/// 1.3.0 RC7 (owner 20.12): two bots loading their markets at once, as CCXT does at its start (the perps with their
/// prices, the spot ones, the dexes), cost the address one read of each list; the lists of markets asked after it come
/// from the desk's copy and reach the exchange no more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_two_bots_loading_their_markets_at_once_cost_one_read_of_each_list() {
    let live = Live::start().await;
    let (one, two) = (grant(930, BotMode::Live), grant(931, BotMode::Live));
    live.mock.set_pac_every(200);
    let counted = |kind: &str| live.mock.coverage().info.get(kind).copied().unwrap_or(0);
    let spot_before = counted("spotMetaAndAssetCtxs");
    let load = |who: BotGrant| {
        let live = &live;
        async move {
            let mut answers = Vec::new();
            for kind in ["spotMetaAndAssetCtxs", "metaAndAssetCtxs", "perpDexs"] {
                answers.push(live.ask(&who, json!({ "type": kind })).await.unwrap());
            }
            answers
        }
    };
    let (a, b) = tokio::join!(load(one.clone()), load(two.clone()));
    assert_eq!(a[0], b[0], "the same answer for both");
    assert!(a[0][0]["universe"].is_array(), "{}", a[0]);
    assert!(a[1][0]["universe"].is_array(), "{}", a[1]);
    assert!(
        counted("spotMetaAndAssetCtxs") <= spot_before + 1,
        "one read of the spot markets for the two bots: {} then {}",
        spot_before,
        counted("spotMetaAndAssetCtxs")
    );
    // the lists of markets without their prices, and the dexes again: the desk's copy
    let (meta, spot_meta, dexes) = (counted("meta"), counted("spotMeta"), counted("perpDexs"));
    let perps = live.ask(&one, json!({ "type": "meta" })).await.unwrap();
    assert_eq!(perps, a[1][0], "meta is the first half of metaAndAssetCtxs");
    let spot = live.ask(&two, json!({ "type": "spotMeta" })).await.unwrap();
    assert_eq!(
        spot, a[0][0],
        "spotMeta is the first half of spotMetaAndAssetCtxs"
    );
    assert_eq!(
        live.ask(&one, json!({ "type": "perpDexs" })).await.unwrap(),
        a[2]
    );
    assert_eq!(
        (counted("meta"), counted("spotMeta"), counted("perpDexs")),
        (meta, spot_meta, dexes),
        "no read of a list of markets reached the exchange"
    );
    // more than a second later the prices of the copy are old: the stream's come with its list of markets, no read
    tokio::time::sleep(Duration::from_millis(1_300)).await;
    let ctxs = counted("metaAndAssetCtxs");
    let again = live
        .ask(&one, json!({ "type": "metaAndAssetCtxs" }))
        .await
        .unwrap();
    assert_eq!(again[0], a[1][0], "the same list of markets");
    assert!(again[1][0]["markPx"].is_string(), "{}", again[1][0]);
    assert_eq!(
        counted("metaAndAssetCtxs"),
        ctxs,
        "the prices came from the stream"
    );
}

/// (owner 20.12, a hard rule) a bot's read never takes the minute past the allowance less the desk's reserve: a candle
/// read counted before it goes (20 and one per 60 candles), not after its answer.
#[test]
fn a_bot_read_never_takes_the_minute_past_the_allowance_less_the_reserve() {
    use hl_core::client::ip_weight;
    let (mut core, _rx, _ui) = offline_core(8);
    core.client = std::sync::Arc::new(
        hl_core::client::HlClient::with_test_endpoint(Network::Mainnet, "http://127.0.0.1:8")
            .unwrap(),
    );
    let host = core.client.host();
    let now = now_ms();
    let candles = json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": 0, "endTime": 4_999u64 * 60_000 } });
    let weight = ip_weight::weight_of("/info", &candles);
    assert_eq!(weight, 20 + 5_000 / 60);
    let (used, cap) = core.client.ip_weight();
    ip_weight::note(&host, 1_000 - used, now);
    for bot in [7, 9] {
        let limit = core.bot_read_limit(bot, weight, now);
        assert!(limit <= cap - 120, "{limit}");
        assert!(
            core.client.read_room(weight, limit).is_some(),
            "1000 + {weight} is past {limit}: it waits or is refused"
        );
    }
}

/// (D.6) A bot that moves an order with `modify` may keep its cloid, and two orders carry it then: the one that was
/// replaced and the one in its place. `orderStatus` by that cloid named the one whose end the desk heard last. The
/// answer to a modify that fills at once comes before the exchange's word that the replaced order is canceled, so the
/// bot was told "canceled" of a cloid that had filled - and a bot that believes it sends the order again. The newest
/// order of a cloid is the one with the larger number.
#[test]
fn the_status_by_a_cloid_of_a_moved_order_is_the_status_of_the_order_in_its_place() {
    let mut desk = Paper::new();
    let bot = grant(940, BotMode::Paper);
    let asked = |desk: &mut Paper| {
        desk.ask(
            &bot,
            json!({ "type": "orderStatus", "user": WRITTEN, "oid": MINE }),
        )
        .unwrap()
    };
    // the whole way through the desk: placed, moved to a price that rests, moved to a price that fills
    let rests = desk.limit(true, "9", "5", "Gtc", MINE);
    let first = status(&desk.act(&bot, place(rests)))["resting"]["oid"].clone();
    let moved = desk.limit(true, "9.5", "5", "Gtc", MINE);
    let moved = desk.act(
        &bot,
        json!({ "type": "modify", "oid": first, "order": moved }),
    );
    assert_eq!(moved["status"], "ok", "{moved}");
    let told = asked(&mut desk);
    assert_eq!(told["order"]["status"], "open", "{told}");
    assert_ne!(
        told["order"]["order"]["oid"], first,
        "the order in its place: {told}"
    );
    assert_eq!(told["order"]["order"]["limitPx"], "9.5", "{told}");
    let second = told["order"]["order"]["oid"].clone();
    let crosses = desk.limit(true, "10.5", "5", "Gtc", MINE);
    let filled = desk.act(
        &bot,
        json!({ "type": "modify", "oid": second, "order": crosses }),
    );
    assert_eq!(filled["status"], "ok", "{filled}");
    let told = asked(&mut desk);
    assert_eq!(told["order"]["status"], "filled", "{told}");
    // the same when the word on the replaced order comes last, as the exchange's stream brings it after the answer
    let third = told["order"]["order"]["oid"].as_u64().expect("its number");
    let late = json!({ "coin": desk.coin.clone(), "side": "B", "limitPx": "9.5", "sz": "5", "origSz": "5",
        "oid": third + 1_000, "cloid": MINE });
    let mut early = late.clone();
    early["oid"] = json!(third + 999);
    desk.core.bot_say(bot.id, late, "filled");
    desk.core.bot_say(bot.id, early.clone(), "canceled");
    let told = asked(&mut desk);
    assert_eq!(
        (
            told["order"]["status"].as_str(),
            told["order"]["order"]["oid"].as_u64()
        ),
        (Some("filled"), Some(third + 1_000)),
        "the order that stands in place of the other is the one with the larger number: {told}"
    );
    // an order refused as it was placed has no number: it is the newest when it was heard last
    let mut refused = early.clone();
    refused["oid"] = json!(0);
    desk.core.bot_say(bot.id, refused, "rejected");
    let told = asked(&mut desk);
    assert_eq!(told["order"]["status"], "rejected", "{told}");
}

/// (24.12.2026, field by field against the answers of the exchange and what CCXT reads of them) Every resting order was
/// "Gtc", a post-only one too (CCXT's `postOnly` was false of a quoter's own quotes), a trigger was told no
/// `triggerCondition`, and an order that had ended had no `orderType`, `tif` or `reduceOnly` at all.
#[test]
fn an_order_is_told_with_every_field_the_exchange_tells() {
    const FIELDS: [&str; 16] = [
        "children",
        "cloid",
        "coin",
        "isPositionTpsl",
        "isTrigger",
        "limitPx",
        "oid",
        "orderType",
        "origSz",
        "reduceOnly",
        "side",
        "sz",
        "tif",
        "timestamp",
        "triggerCondition",
        "triggerPx",
    ];
    let whole = |order: &Value| {
        let mut names: Vec<&str> = order
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        names.sort_unstable();
        assert_eq!(names, FIELDS, "{order}");
    };
    let mut desk = Paper::new();
    let bot = grant(941, BotMode::Paper);
    let mut feed = desk.core.bots.feed.subscribe();
    let status_of = |desk: &mut Paper, oid: &Value| {
        let ask = json!({ "type": "orderStatus", "user": WRITTEN, "oid": oid });
        desk.ask(&bot, ask).unwrap()["order"].clone()
    };
    let quote = desk.limit(true, "9", "5", "Alo", MINE);
    let quote = status(&desk.act(&bot, place(quote)))["resting"]["oid"].clone();
    let taker = desk.limit(true, "10.5", "7", "Ioc", STOP);
    let taker = status(&desk.act(&bot, place(taker)))["filled"]["oid"].clone();
    let stop = |target: bool, px: &str, market: bool| {
        // the stop sells down to 7: at a worst price of 8 it would find no buyer at 7.5, and be canceled
        let worst = if market { "7" } else { px };
        json!({ "a": desk.asset, "b": false, "p": worst, "s": "2", "r": true, "t": { "trigger": {
            "isMarket": market, "triggerPx": px, "tpsl": if target { "tp" } else { "sl" } } } })
    };
    let (loss, gain) = (stop(false, "8", true), stop(true, "12", false));
    let loss = status(&desk.act(&bot, place(loss)))["resting"]["oid"].clone();
    let gain = status(&desk.act(&bot, place(gain)))["resting"]["oid"].clone();
    let rows = desk
        .ask(
            &bot,
            json!({ "type": "frontendOpenOrders", "user": WRITTEN }),
        )
        .unwrap();
    let row = |oid: &Value| {
        let found = rows.as_array().unwrap().iter().find(|o| o["oid"] == *oid);
        found.unwrap_or_else(|| panic!("{oid} in {rows}")).clone()
    };
    for oid in [&quote, &loss, &gain] {
        whole(&row(oid));
        let told = status_of(&mut desk, oid);
        assert_eq!(told["order"], row(oid), "both questions tell one order");
    }
    let kind = |o: &Value| {
        [
            o["orderType"].clone(),
            o["tif"].clone(),
            o["triggerCondition"].clone(),
            o["triggerPx"].clone(),
            o["reduceOnly"].clone(),
            o["isTrigger"].clone(),
        ]
    };
    assert_eq!(
        json!(kind(&row(&quote))),
        json!(["Limit", "Alo", "N/A", "0.0", false, false])
    );
    assert_eq!(
        json!(kind(&row(&loss))),
        json!(["Stop Market", null, "Price below 8", "8", true, true])
    );
    assert_eq!(
        json!(kind(&row(&gain))),
        json!([
            "Take Profit Limit",
            null,
            "Price above 12",
            "12",
            true,
            true
        ])
    );
    // an order that has ended: filled, and canceled
    let told = status_of(&mut desk, &taker);
    whole(&told["order"]);
    assert_eq!(told["status"], "filled", "{told}");
    assert_eq!(
        json!(kind(&told["order"])),
        json!(["Limit", "Ioc", "N/A", "0.0", false, false])
    );
    for oid in [&quote, &gain] {
        let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oid }] });
        assert_eq!(status(&desk.act(&bot, cancel)), "success");
        let told = status_of(&mut desk, oid);
        whole(&told["order"]);
        assert_eq!(told["status"], "canceled", "{told}");
        assert_eq!(kind(&told["order"]), kind(&row(oid)));
    }
    // a stop that fired is a trigger no more
    desk.quote(7.5);
    let past = desk
        .ask(&bot, json!({ "type": "historicalOrders", "user": WRITTEN }))
        .unwrap();
    for row in past.as_array().unwrap() {
        whole(&row["order"]);
    }
    let fired = past
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["order"]["orderType"] == "Stop Market" && r["status"] == "filled");
    let fired = fired.unwrap_or_else(|| panic!("the stop filled: {past}"));
    assert_eq!(
        json!(kind(&fired["order"])),
        json!(["Stop Market", "Gtc", "Triggered", "0.0", true, false])
    );
    // the desk's own mark on its rows is for the desk: no bot reads it, in an answer or on its stream
    let mut told = 0;
    while let Ok((_, channel, text)) = feed.try_recv() {
        told += usize::from(channel == "orderUpdates");
        assert!(!text.contains(super::bots_desk::SENT_AS), "{text}");
    }
    assert!(told >= 6, "{told} words on the orders");
    assert!(!past.to_string().contains(super::bots_desk::SENT_AS));
}

/// (24.12.2026, the same comparison; the formulas hold on 26 accounts of the exchange) The return on a position was 0,
/// its highest leverage 50 on every market, the maintenance margin 0, the raw USD the whole account, and in PAPER the
/// address had a budget of 0 requests: a bot that looks before it sends stood still.
#[test]
fn the_account_is_told_with_the_exchanges_numbers() {
    let mut desk = Paper::new();
    let bot = grant(942, BotMode::Paper);
    let most = desk.core.universe.get(&desk.coin).unwrap().max_leverage;
    let buy = desk.limit(true, "10.5", "30", "Ioc", MINE);
    assert!(status(&desk.act(&bot, place(buy)))["filled"].is_object());
    desk.quote(11.0);
    let state = desk
        .ask(
            &bot,
            json!({ "type": "clearinghouseState", "user": WRITTEN }),
        )
        .unwrap();
    let n = |v: &Value| {
        v.as_str()
            .unwrap_or_else(|| panic!("{v}"))
            .parse::<f64>()
            .unwrap()
    };
    let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-6, "{a} and {b}: {state}");
    let p = &state["assetPositions"][0]["position"];
    let (size, entry, pnl) = (n(&p["szi"]), n(&p["entryPx"]), n(&p["unrealizedPnl"]));
    let leverage = p["leverage"]["value"].as_f64().unwrap();
    assert!(pnl > 0.0, "{state}");
    near(n(&p["returnOnEquity"]), pnl / (size * entry / leverage));
    assert_eq!(p["maxLeverage"], most, "{state}");
    let worth = n(&p["positionValue"]);
    let account = &state["marginSummary"];
    near(
        n(&account["totalRawUsd"]),
        n(&account["accountValue"]) - worth,
    );
    let isolated = p["leverage"]["type"] == "isolated";
    let cross = &state["crossMarginSummary"];
    if isolated {
        near(n(&cross["totalNtlPos"]), 0.0);
        near(n(&cross["totalRawUsd"]), n(&cross["accountValue"]));
        near(n(&p["leverage"]["rawUsd"]), n(&p["marginUsed"]) - worth);
        near(n(&state["crossMaintenanceMarginUsed"]), 0.0);
    } else {
        assert_eq!(cross, account);
        near(
            n(&state["crossMaintenanceMarginUsed"]),
            worth / (2.0 * f64::from(most)),
        );
    }
    let rate = desk
        .ask(&bot, json!({ "type": "userRateLimit", "user": WRITTEN }))
        .unwrap();
    let (used, cap) = (
        rate["nRequestsUsed"].as_u64(),
        rate["nRequestsCap"].as_u64(),
    );
    assert!(used >= Some(1) && cap > Some(10_000), "{rate}");
    assert_eq!(cap, Some(10_000 + n(&rate["cumVlm"]) as u64), "{rate}");
    assert_eq!(rate["nRequestsSurplus"], 0, "{rate}");
}

/// The funding of a position: what the bot paid is positive, and what it paid before this position was opened is not
/// of this position.
#[test]
fn the_funding_of_a_position_is_told_with_the_exchanges_sign_since_it_was_opened() {
    let mut desk = Paper::new();
    let bot = grant(943, BotMode::Paper);
    let buy = desk.limit(true, "10.5", "30", "Ioc", MINE);
    desk.act(&bot, place(buy));
    let opened = desk.core.bots.accounts.book.row(bot.id, &desk.coin);
    let opened = opened.expect("the bot's row").opened_ms();
    assert!(opened > 0);
    for (time, usdc) in [
        (opened - 10, "-4"),
        (opened + 10, "-1.5"),
        (opened + 20, "0.25"),
    ] {
        let payment = hl_core::funding::FundingPayment {
            time,
            coin: desk.coin.clone(),
            usdc: d(usdc),
            szi: d("30"),
            funding_rate: d("0.0001"),
        };
        desk.core
            .bots
            .accounts
            .fundings
            .push_back((bot.id, payment));
    }
    let state = desk
        .ask(
            &bot,
            json!({ "type": "clearinghouseState", "user": WRITTEN }),
        )
        .unwrap();
    assert_eq!(
        state["assetPositions"][0]["position"]["cumFunding"],
        json!({ "allTime": "5.25", "sinceOpen": "1.25", "sinceChange": "1.25" }),
        "{state}"
    );
}

type Feed = broadcast::Receiver<(u32, &'static str, Arc<str>)>;

/// What `orderUpdates` has said to this bot since the last look: (status, oid, sz, origSz).
fn words(feed: &mut Feed, bot: u32) -> Vec<(String, u64, String, String)> {
    let mut said = Vec::new();
    loop {
        // (one feed for every test of this process: a busy moment of the others is skipped over)
        let (id, channel, text) = match feed.try_recv() {
            Ok(word) => word,
            Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => break,
        };
        if id != bot || channel != "orderUpdates" {
            continue;
        }
        let update: Value = serde_json::from_str(&text).unwrap();
        for row in update["data"].as_array().unwrap() {
            let of = |key: &str| row["order"][key].as_str().unwrap_or("").to_string();
            let oid = row["order"]["oid"].as_u64().expect("a number");
            let status = row["status"].as_str().unwrap().to_string();
            said.push((status, oid, of("sz"), of("origSz")));
        }
    }
    said
}

/// LEDGER 259: a refused order was told twice, first `rejected` without a number from the answer and then the
/// simulator's own word. A bot that counts its refusals counted two.
#[test]
fn a_refused_order_is_told_once_and_by_the_word_that_names_why() {
    let mut desk = Paper::new();
    let bot = grant(8_841, BotMode::Paper);
    let mut feed = desk.core.bots.feed.subscribe();
    let asked = |desk: &mut Paper, cloid: &str| {
        let ask = json!({ "type": "orderStatus", "user": WRITTEN, "oid": cloid });
        desk.ask(&bot, ask).unwrap()["order"]["status"].clone()
    };
    for (n, (px, tif, why)) in [
        ("9.00037", "Gtc", "tickRejected"),
        ("10.5", "Alo", "badAloPxRejected"),
        ("9", "Ioc", "iocCancelRejected"),
    ]
    .into_iter()
    .enumerate()
    {
        let cloid = format!("0x{:032x}", 0xE0 + n);
        let answer = desk.act(&bot, place(desk.limit(true, px, "5", tif, &cloid)));
        assert!(status(&answer)["error"].is_string(), "{answer}");
        let said = words(&mut feed, bot.id);
        assert_eq!(said.len(), 1, "{why}: {said:?}");
        assert_eq!(said[0].0, why, "{said:?}");
        assert_eq!(asked(&mut desk, &cloid), why);
    }
    // a change that is refused: one word on the order that did not come to be, the old one rests on
    let rests = desk.act(&bot, place(desk.limit(true, "9", "5", "Gtc", MINE)));
    let oid = status(&rests)["resting"]["oid"].clone();
    assert_eq!(words(&mut feed, bot.id)[0].0, "open");
    let crosses = desk.limit(true, "10.5", "5", "Alo", STOP);
    let answer = desk.act(
        &bot,
        json!({ "type": "modify", "oid": oid, "order": crosses }),
    );
    let said = words(&mut feed, bot.id);
    assert_eq!(said.len(), 1, "{answer} {said:?}");
    assert_eq!(said[0].0, "badAloPxRejected", "{said:?}");
    assert_eq!(asked(&mut desk, MINE), "open");
}

/// The same LIVE, where the exchange's stream may bring its own word on an order whose answer was the refusal: the bot
/// is not told again, and `orderStatus` has the number and the reason the stream gave.
#[test]
fn the_streams_word_on_an_order_already_told_as_refused_is_kept_and_not_told() {
    let mut desk = Paper::new();
    let bot = grant(8_842, BotMode::Paper);
    let mut feed = desk.core.bots.feed.subscribe();
    desk.act(&bot, place(desk.limit(true, "10.5", "5", "Alo", MINE)));
    assert_eq!(words(&mut feed, bot.id).len(), 1);
    let own = *desk.core.bots.cloids.keys().next().expect("the order");
    let late = hl_core::ws::BasicOrder {
        coin: desk.coin.clone(),
        side: "B".into(),
        limit_px: d("10.5"),
        sz: d("5"),
        oid: 77_001,
        timestamp: now_ms(),
        orig_sz: d("5"),
        cloid: Some(own.to_hex()),
        reduce_only: false,
    };
    desk.core.bot_stream_word(&late, "badAloPxRejected");
    let again = words(&mut feed, bot.id);
    assert!(again.is_empty(), "told once: {again:?}");
    let ask = json!({ "type": "orderStatus", "user": WRITTEN, "oid": 77_001 });
    let told = desk.ask(&bot, ask).unwrap();
    assert_eq!(told["order"]["status"], "badAloPxRejected", "{told}");
}

/// LEDGER 260: PAPER cuts a reduce-only order to the position, and the bot was told the size it had asked for: `open`
/// with 8 where 5 rested, and `filled` with 3 left of an order that had nothing left.
#[test]
fn a_reduce_only_order_cut_to_the_position_is_told_with_the_size_it_has() {
    let mut desk = Paper::new();
    let bot = grant(8_843, BotMode::Paper);
    let mut feed = desk.core.bots.feed.subscribe();
    let of_five = |word: &str, oid: u64, left: &str| {
        (word.to_string(), oid, left.to_string(), "5".to_string())
    };
    let sell = |desk: &Paper, px: &str, sz: &str| {
        let mut order = desk.limit(false, px, sz, "Gtc", STOP);
        order["r"] = json!(true);
        order
    };
    let bought = desk.act(&bot, place(desk.limit(true, "10.5", "5", "Ioc", MINE)));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    words(&mut feed, bot.id);
    let placed = desk.act(&bot, place(sell(&desk, "11", "8")));
    let oid = status(&placed)["resting"]["oid"].as_u64().expect("rests");
    let said = words(&mut feed, bot.id);
    assert_eq!(said, [of_five("open", oid, "5")]);
    let open = desk.ask(&bot, json!({ "type": "openOrders" })).unwrap();
    assert_eq!(open[0]["sz"], "5", "{open}");
    // the same for the order a change puts in its place, and for the end of the one it replaced
    let moved = desk.act(
        &bot,
        json!({ "type": "modify", "oid": oid, "order": sell(&desk, "10.9", "9") }),
    );
    assert_eq!(moved["status"], "ok", "{moved}");
    let mut said = words(&mut feed, bot.id);
    said.sort();
    assert_eq!(said.len(), 2, "{said:?}");
    let next = said[1].1;
    assert_ne!(next, oid);
    assert_eq!(said[0], of_five("canceled", oid, "5"));
    assert_eq!(said[1], of_five("open", next, "5"));
    desk.quote(11.5);
    assert!(desk.core.paper.position(&desk.coin).is_zero());
    let said = words(&mut feed, bot.id);
    assert_eq!(said, [of_five("filled", next, "0")]);
}

/// The same for a stop larger than the position: it is cut as it fires, and nothing of it is left. One the exchange
/// refuses as it fires ends under its own number, not as a refusal of an order without one.
#[test]
fn a_stop_that_fired_is_told_with_what_it_could_sell_and_under_its_own_number() {
    // a market stop of 8 on a position of 5; a limit stop of $9.50, which closes only a part
    for (market, sz, end) in [
        (true, "8", ("filled", "0")),
        (false, "1", ("canceled", "1")),
    ] {
        let mut desk = Paper::new();
        let bot = grant(8_844, BotMode::Paper);
        let mut feed = desk.core.bots.feed.subscribe();
        desk.act(&bot, place(desk.limit(true, "10.5", "5", "Ioc", MINE)));
        let stop = json!({ "a": desk.asset, "b": false, "p": if market { "8" } else { "9.5" }, "s": sz, "r": true, "c": STOP,
            "t": { "trigger": { "isMarket": market, "triggerPx": "9.6", "tpsl": "sl" } } });
        let placed = desk.act(&bot, place(stop));
        let oid = status(&placed)["resting"]["oid"].as_u64().expect("rests");
        words(&mut feed, bot.id);
        desk.quote(9.55);
        let said = words(&mut feed, bot.id);
        let (word, number, left, _) = said.last().expect("its end").clone();
        assert_eq!((word.as_str(), left.as_str()), end, "{said:?}");
        assert_eq!(number, oid, "{said:?}");
        assert_eq!(said.len(), 1, "{said:?}");
    }
}
