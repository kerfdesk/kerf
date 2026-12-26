// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

const T0: u64 = 1_765_000_000_000;
const P: u64 = 1_000;

fn dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-chaos-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn order(cloid: &str, nonce: u64) -> Value {
    json!({ "action": { "type": "order", "grouping": "na", "orders": [{ "a": 0, "b": true, "p": "9", "s": "2", "r": false,
        "c": cloid, "t": { "limit": { "tif": "Alo" } } }] }, "nonce": nonce, "signature": {} })
}

fn book() -> Value {
    json!({ "type": "l2Book", "coin": "BTC" })
}

/// Walks a scenario's turns: the situation armed at each period, met by the bot's next request.
#[test]
fn the_scenario_takes_its_turns_and_a_polite_bot_passes_them() {
    let chaos = Chaos::new(&dir("polite"), "paper", P);
    let bot = 1;
    // the first request starts the clock; nothing yet
    assert_eq!(chaos.request(bot, Door::Info, &book(), T0), Act::Pass);
    // 1: info_429, then the bot waits and goes on
    assert_eq!(
        chaos.request(bot, Door::Info, &book(), T0 + P),
        Act::Refuse429
    );
    assert_eq!(
        chaos.request(bot, Door::Info, &book(), T0 + P + 2_000),
        Act::Pass
    );
    assert_eq!(
        chaos.request(bot, Door::Info, &book(), T0 + P + BURST_MS + 1),
        Act::Pass
    );
    let record = chaos.record(bot, T0 + P + BURST_MS + 1);
    assert_eq!(record.outcomes.len(), 1);
    assert!(
        record.outcomes[0].ok && record.outcomes[0].situation == Situation::Info429,
        "{:?}",
        record.outcomes
    );
    // 2: lost_answer: the order goes, its answer is lost; the bot asks its status
    chaos.socket(bot, 1);
    let mut drops = chaos.drops();
    let t = T0 + 2 * P + BURST_MS;
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x01", 5), t),
        Act::LoseAnswer
    );
    chaos.request(
        bot,
        Door::Info,
        &json!({ "type": "orderStatus", "oid": "0x01" }),
        t + 100,
    );
    // 3: drop, armed by that request: the bot's socket is closed, and it subscribes again 4 s later
    assert_eq!(drops.try_recv().ok(), Some(bot));
    chaos.subscribed(bot, t + 4_100);
    // 4: exchange_429, armed when its time came: the order sent again is refused (it asked first: no copy)
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x01", 6), t + 4_200),
        Act::Refuse429
    );
    let after = t + WATCH_MS + 1;
    chaos.beat(bot, after);
    let record = chaos.record(bot, after);
    let lost = record
        .outcomes
        .iter()
        .find(|o| o.situation == Situation::LostAnswer)
        .expect("lost met");
    assert!(lost.ok, "{lost:?}");
    let drop = record
        .outcomes
        .iter()
        .find(|o| o.situation == Situation::Drop)
        .expect("drop met");
    assert!(drop.ok && drop.what.contains("4.0 s"), "{drop:?}");
    // the bot's journal: what was thrown in, each with its hour, and what came of it, newest first
    let told = journal(std::slice::from_ref(&record));
    let said: Vec<(String, bool)> = told
        .iter()
        .map(|l| {
            let name = l["situation"].as_str().unwrap_or("").to_string();
            (name, l["ok"].is_boolean())
        })
        .collect();
    for name in ["info429", "lost_answer", "drop", "exchange429"] {
        assert!(said.contains(&(name.into(), false)), "{name}: {said:?}");
    }
    assert!(said.contains(&("drop".into(), true)), "{said:?}");
    assert!(told
        .windows(2)
        .all(|w| w[0]["at_ms"].as_u64() >= w[1]["at_ms"].as_u64()));
    assert!(told.iter().all(|l| l["world"] == "paper"));
    // a drop with no socket is passed over
    let quiet = Chaos::new(&dir("nosocket"), "paper", P);
    let mut none = quiet.drops();
    quiet.request(7, Door::Info, &book(), T0);
    quiet.request(7, Door::Info, &book(), T0 + P);
    quiet.request(7, Door::Info, &book(), T0 + P + BURST_MS + 1);
    quiet.request(
        7,
        Door::Exchange,
        &order("0x09", 1),
        T0 + 2 * P + BURST_MS + 2,
    );
    quiet.request(7, Door::Info, &book(), T0 + 3 * P + BURST_MS + 3);
    assert!(none.try_recv().is_err());
    // 5: slow, armed by the request that closes the 429's window (it waited): the next three answers 3 s late
    let s5 = t + 4_200 + BURST_MS + 500;
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x01", 7), s5),
        Act::Delay(SLOW_MS)
    );
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x03", 9), s5 + 3_100),
        Act::Delay(SLOW_MS)
    );
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x04", 10), s5 + 6_200),
        Act::Delay(SLOW_MS)
    );
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x05", 11), s5 + 9_300),
        Act::Pass
    );
    let t = s5;
    let record = chaos.record(bot, t + WATCH_MS + 10);
    let met: std::collections::BTreeSet<Situation> =
        record.outcomes.iter().map(|o| o.situation).collect();
    assert_eq!(met.len(), 5, "{:?}", record.outcomes);
    assert!(
        record.outcomes.iter().all(|o| o.ok),
        "{:?}",
        record.outcomes
    );
    assert_eq!(record.orders, 6);
    assert!(record.at_work_ms > 0);
}

/// Acceptance (2): a bot that does not handle 429 (it asks again at once, over and over) is red on
/// item 2; one that resends its order after a 502 without asking its status is red on item 3. The
/// same signed request sent again is no copy: KERF answers it with the first answer.
#[test]
fn a_naive_bot_is_told_where_it_failed() {
    let where_ = dir("naive");
    let chaos = Chaos::new(&where_, "paper", P);
    let bot = 2;
    chaos.request(bot, Door::Info, &book(), T0);
    assert_eq!(
        chaos.request(bot, Door::Info, &book(), T0 + P),
        Act::Refuse429
    );
    for k in 1..=8 {
        chaos.request(bot, Door::Info, &book(), T0 + P + k * 100);
    }
    let t = T0 + P + BURST_MS + 1;
    chaos.request(bot, Door::Info, &book(), t);
    let t = t + P;
    assert_eq!(
        chaos.request(bot, Door::Exchange, &order("0x0a", 1), t),
        Act::LoseAnswer
    );
    // the same signed request: no copy
    chaos.request(bot, Door::Exchange, &order("0x0a", 1), t + 50);
    // a new request with the same order: a copy
    chaos.request(bot, Door::Exchange, &order("0x0a", 2), t + 100);
    let record = chaos.record(bot, t + 200);
    let burst = &record.outcomes[0];
    assert!(
        !burst.ok && burst.what.starts_with("asked again 0.1 s after the 429"),
        "{burst:?}"
    );
    let copy = &record.outcomes[1];
    assert!(
        !copy.ok && copy.situation == Situation::LostAnswer && copy.what.contains("without asking"),
        "{copy:?}"
    );
    // a bot that stops after a 429 is red too
    let quiet = Chaos::new(&dir("quiet"), "paper", P);
    quiet.request(3, Door::Info, &book(), T0);
    assert_eq!(
        quiet.request(3, Door::Info, &book(), T0 + P),
        Act::Refuse429
    );
    let gone = quiet.record(3, T0 + P + GO_ON_MS + 1);
    assert!(
        !gone.outcomes[0].ok && gone.outcomes[0].what.contains("did not go on"),
        "{:?}",
        gone.outcomes
    );
    // what was counted is kept: a sandbox started again goes on from it
    let again = Chaos::new(&where_, "paper", P);
    assert_eq!(again.record(bot, t + 300).outcomes.len(), 2);
    assert_eq!(records_of_folder(&where_, bot).len(), 1);
    // a person starts its checklist over: what was met before no longer counts, here or on disk
    again.align(bot, t + 400);
    let fresh = again.record(bot, t + 500);
    assert!(
        fresh.outcomes.is_empty() && fresh.at_work_ms == 0 && fresh.since_ms == t + 400,
        "{fresh:?}"
    );
    assert_eq!(records_of_folder(&where_, bot)[0].since_ms, t + 400);
    // the same start again changes nothing, and a sandbox started later takes it as it is
    again.align(bot, t + 400);
    assert_eq!(
        Chaos::new(&where_, "paper", P)
            .record(bot, t + 600)
            .since_ms,
        t + 400
    );
}

#[test]
fn a_second_client_at_its_own_pace_is_not_asking_again_and_a_later_candle_request_is() {
    let candles = |end: u64| json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "5m", "startTime": 0, "endTime": end } });
    // Freqtrade: a second client sends its own request in the same millisecond as the 429, then asks the refused one 4 s later
    let chaos = Chaos::new(&dir("second-client"), "paper", P);
    chaos.request(4, Door::Info, &book(), T0);
    assert_eq!(
        chaos.request(4, Door::Info, &candles(1), T0 + P),
        Act::Refuse429
    );
    chaos.request(4, Door::Info, &book(), T0 + P);
    chaos.request(4, Door::Info, &candles(2), T0 + P + 4_000);
    chaos.request(4, Door::Info, &book(), T0 + P + BURST_MS + 1);
    let record = chaos.record(4, T0 + P + BURST_MS + 1);
    let burst = &record.outcomes[0];
    assert!(
        burst.ok && burst.what.starts_with("asked again 4.0 s after the 429"),
        "{burst:?}"
    );
    assert!(
        burst
            .what
            .ends_with("then went on (the 429 fell on candleSnapshot)"),
        "{burst:?}"
    );
    // the same candles asked again at once, with a later end: red
    let eager = Chaos::new(&dir("eager-candles"), "paper", P);
    eager.request(5, Door::Info, &book(), T0);
    assert_eq!(
        eager.request(5, Door::Info, &candles(1), T0 + P),
        Act::Refuse429
    );
    eager.request(5, Door::Info, &candles(2), T0 + P + 100);
    eager.request(5, Door::Info, &book(), T0 + P + BURST_MS + 1);
    let burst = &eager.record(5, T0 + P + BURST_MS + 1).outcomes[0];
    assert!(
        !burst.ok && burst.what.starts_with("asked again 0.1 s after the 429"),
        "{burst:?}"
    );
    // the refused request never asked again, the others at their pace: green, and said so
    let other = Chaos::new(&dir("never-again"), "paper", P);
    other.request(6, Door::Info, &book(), T0);
    assert_eq!(
        other.request(6, Door::Info, &candles(1), T0 + P),
        Act::Refuse429
    );
    other.request(6, Door::Info, &book(), T0 + P + 2_000);
    other.request(6, Door::Info, &book(), T0 + P + BURST_MS + 1);
    let burst = &other.record(6, T0 + P + BURST_MS + 1).outcomes[0];
    assert!(
        burst.ok
            && burst
                .what
                .starts_with("did not ask the refused request again"),
        "{burst:?}"
    );
}

#[test]
fn the_wallet_matters_ccxt_asks_before_each_order_are_not_counted() {
    let approve = |nonce: u64| json!({ "action": { "type": "approveBuilderFee", "maxFeeRate": "0%", "builder": "0x00000000000000000000000000000000000000c1", "nonce": nonce }, "nonce": nonce });
    let chaos = Chaos::new(&dir("ccxt-approve"), "paper", 60_000);
    // the scenario's turns until a 429 falls on an order: never on an approval
    let (mut t, mut refused) = (T0, None);
    for k in 1..=8u64 {
        if chaos.request(7, Door::Info, &book(), t) == Act::Refuse429 {
            chaos.request(7, Door::Info, &book(), t + 2_000);
        }
        assert_eq!(
            chaos.request(7, Door::Exchange, &approve(t + 5), t + 5),
            Act::Pass
        );
        if chaos.request(7, Door::Exchange, &order(&format!("0x{k:02x}"), k), t + 10)
            == Act::Refuse429
        {
            refused = Some((t + 10, format!("0x{k:02x}")));
            break;
        }
        t += 60_000;
    }
    let (at, cloid) = refused.expect("an exchange 429 within the scenario");
    // each call of CCXT: an approval, then the same order (a new nonce), 2 s apart
    for k in 1..=4 {
        chaos.request(7, Door::Exchange, &approve(at + k * 2_000), at + k * 2_000);
        chaos.request(7, Door::Exchange, &order(&cloid, 100 + k), at + k * 2_000);
    }
    chaos.request(7, Door::Info, &book(), at + BURST_MS + 2);
    let record = chaos.record(7, at + BURST_MS + 2);
    let burst = record
        .outcomes
        .iter()
        .find(|o| o.situation == Situation::Exchange429)
        .expect("the 429's outcome");
    assert!(
        burst.ok
            && burst.what.starts_with("asked again 2.0 s after the 429")
            && burst.what.contains(" 4 requests in the 10 s"),
        "{burst:?}"
    );
}

#[test]
fn the_info_429_passes_over_the_question_ccxt_asks_inside_each_call() {
    let chaos = Chaos::new(&dir("ccxt-abstraction"), "paper", P);
    chaos.request(8, Door::Info, &book(), T0);
    let abstraction =
        json!({ "type": "userAbstraction", "user": "0x00000000000000000000000000000000000000d1" });
    assert_eq!(
        chaos.request(8, Door::Info, &abstraction, T0 + P),
        Act::Pass
    );
    assert_eq!(
        chaos.request(8, Door::Info, &book(), T0 + P + 5),
        Act::Refuse429
    );
}

fn records_of_folder(dir: &Path, bot: u32) -> Vec<Record> {
    std::fs::read(dir.join("checklist").join(format!("{bot}.json")))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .into_iter()
        .collect()
}

/// The limits' refusals are counted by rule; item 4 counts size, position, loss and hours.
#[test]
fn refusals_by_the_limits_are_counted() {
    let chaos = Chaos::new(&dir("limits"), "replay", P);
    chaos.answered(4, &json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [
        { "error": "limit max_position: the position would be worth $120" }, { "resting": { "oid": 1 } }] } } }));
    chaos.answered(4, &json!({ "status": "err", "response": "limit weight: the bot's share of the address is spent" }));
    let record = chaos.record(4, T0);
    assert_eq!(record.refusals.get("max_position"), Some(&1));
    assert_eq!(record.refusals.get("weight"), Some(&1));
}

fn grant(limits: crate::bot_wall::Limits, ack: bool) -> BotGrant {
    BotGrant {
        id: 9,
        name: "b".into(),
        mode: BotMode::Paper,
        coins: vec!["BTC".into()],
        max_order_usd: 100.0,
        max_leverage: 0,
        limits,
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        latency: Default::default(),
        tape: None,
        chaos: true,
        ack_host_risk: ack,
        run_in: false,
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

/// The checklist is green only with every item: an hour in each world with each situation met and
/// passed, no limit refused, and the limits set and read.
#[test]
fn the_checklist_is_green_with_every_item_only() {
    let ok = |s: Situation| Outcome {
        situation: s,
        at_ms: T0,
        ok: true,
        what: String::new(),
    };
    let paper = Record {
        bot: 9,
        world: "paper".into(),
        at_work_ms: 61 * 60_000,
        outcomes: vec![
            ok(Situation::Info429),
            ok(Situation::LostAnswer),
            ok(Situation::Exchange429),
        ],
        thrown: Vec::new(),
        refusals: [("weight".to_string(), 3)].into(),
        orders: 40,
        sockets_seen: false,
        since_ms: 0,
    };
    let replay = Record {
        world: "replay".into(),
        outcomes: vec![ok(Situation::Slow)],
        refusals: BTreeMap::new(),
        ..paper.clone()
    };
    let limits = crate::bot_wall::Limits {
        max_position_usd: 100.0,
        max_day_loss_usd: 10.0,
        silence_s: Some(0),
        ..Default::default()
    };
    let green = checklist(
        &grant(limits.clone(), true),
        &[paper.clone(), replay.clone()],
        0,
    );
    assert_eq!(green["green"], true, "{green}");
    // no socket was used: the drop is not asked for
    assert_eq!(green["items"][0]["not_met"], json!([]));
    // the host risk not read
    assert_eq!(
        checklist(
            &grant(limits.clone(), false),
            &[paper.clone(), replay.clone()],
            0
        )["green"],
        false
    );
    // no limit is asked for by name (they are the person's choice): that a person decided is
    let five = |limits: crate::bot_wall::Limits, max_order_usd: f64| {
        let mut bot = grant(limits, true);
        bot.max_order_usd = max_order_usd;
        checklist(&bot, &[], 0)["items"][4]["ok"] == true
    };
    let nobody = crate::bot_wall::Limits::default();
    assert!(!five(nobody.clone(), 0.0), "nobody has decided");
    assert!(five(nobody.clone(), 50.0));
    assert!(five(crate::bot_wall::Limits::none(), 0.0), "NO LIMITS");
    let silent = crate::bot_wall::Limits {
        silence_s: Some(60),
        ..nobody
    };
    assert!(five(silent, 0.0));
    // half an hour of REPLAY
    let short = Record {
        at_work_ms: 30 * 60_000,
        ..replay.clone()
    };
    let list = checklist(&grant(limits.clone(), true), &[paper.clone(), short], 0);
    assert_eq!(
        (
            list["green"].as_bool(),
            list["items"][0]["replay_min"].as_u64()
        ),
        (Some(false), Some(30))
    );
    // a copy after a lost answer
    let mut copied = paper.clone();
    copied.outcomes.push(Outcome {
        ok: false,
        what: "the same order sent again".into(),
        ..ok(Situation::LostAnswer)
    });
    let list = checklist(&grant(limits.clone(), true), &[copied, replay.clone()], 0);
    assert_eq!(
        (list["items"][2]["ok"].as_bool(), list["green"].as_bool()),
        (Some(false), Some(false))
    );
    // a refusal by the position limit
    let mut refused = replay.clone();
    refused.refusals.insert("max_position".into(), 1);
    assert_eq!(
        checklist(&grant(limits.clone(), true), &[paper.clone(), refused], 0)["items"][3]["ok"],
        false
    );
    // a socket was used and never dropped: the drop is still to meet
    let mut sockets = paper.clone();
    sockets.sockets_seen = true;
    let list = checklist(&grant(limits, true), &[sockets, replay], 0);
    assert_eq!(list["items"][0]["not_met"], json!(["drop"]));
}

/// A desk with a key has no Chaos: only a process started as a sandbox makes one.
#[test]
fn a_desk_with_a_key_has_no_chaos() {
    assert!(
        crate::sandbox::secret().is_none(),
        "tests run as no sandbox"
    );
    assert!(Chaos::of_this_process(&dir("none")).is_none());
}
