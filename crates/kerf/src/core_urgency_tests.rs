// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Urgency on the desk core, in paper mode: a Smart Maker order that is taken - by the Take
//! button or key (`ChaseTake`) or by its own urgency - stays the task it was, so the exchange
//! stop and the take-profit it was started with protect what it fills as a taker too.

use super::*;
use hl_core::ws::Trade;
use hl_engines::maker_chase::ChaseOutcome;
use hl_engines::urgency::Urgency;

fn chase_params(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(4.0),
            tp_pct: Some(6.0),
            ..BracketConfig::default()
        }),
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

fn quote(core: &mut Core, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
}

/// Lets the desk work (answers, ticks) until `done` holds, for at most four seconds.
fn work(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    done: impl Fn(&Core) -> bool,
) -> bool {
    for _ in 0..80 {
        pump(core, rx);
        if done(core) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
        quote(core, coin, 10.0);
        core.on_tick();
    }
    pump(core, rx);
    done(core)
}

fn triggers(core: &Core, coin: &str, tpsl: Tpsl) -> Vec<(Decimal, Decimal)> {
    let mut out: Vec<(Decimal, Decimal)> = core
        .paper
        .triggers()
        .filter(|t| t.coin == coin && t.tpsl == tpsl)
        .map(|t| (t.trigger_px, t.sz))
        .collect();
    out.sort();
    out
}

/// One stop-loss and one take-profit rest, each for the whole position, on the right sides.
fn protected(core: &Core, coin: &str) -> bool {
    let position = core.paper.position(coin);
    let (stops, tps) = (
        triggers(core, coin, Tpsl::Sl),
        triggers(core, coin, Tpsl::Tp),
    );
    position > Decimal::ZERO
        && stops.len() == 1
        && tps.len() == 1
        && stops[0].1 >= position
        && tps[0].1 == position
}

fn start(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, params: ChaseParams) -> u32 {
    let id = core.on_api(ApiRequest::ChaseStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(core, rx);
    id
}

fn desk() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
) {
    let (mut core, rx, ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    quote(&mut core, &coin, 10.0);
    (core, rx, ui, coin)
}

#[test]
fn taking_a_resting_smart_maker_keeps_its_stop_and_take_profit() {
    let (mut core, mut rx, _ui, coin) = desk();
    let id = start(&mut core, &mut rx, chase_params(&coin, 50.0));
    assert_eq!(
        core.paper.orders().filter(|o| o.coin == coin).count(),
        1,
        "it rests as a maker"
    );
    assert!(
        triggers(&core, &coin, Tpsl::Sl).is_empty(),
        "nothing filled, nothing to protect yet"
    );
    let answer = core.on_api(ApiRequest::ChaseTake { id }).unwrap();
    assert_eq!(answer["taking"], true);
    assert!(
        work(&mut core, &mut rx, &coin, |core| protected(core, &coin)),
        "position {}, stops {:?}, take-profits {:?}, task {:?}",
        core.paper.position(&coin),
        triggers(&core, &coin, Tpsl::Sl),
        triggers(&core, &coin, Tpsl::Tp),
        core.chases.get(&id).map(|c| c.snapshot().events)
    );
    let chase = core.chases.get(&id).expect("the same task");
    let snap = chase.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done), "{:?}", snap.events);
    assert_eq!(snap.maker_sz, "0");
    assert_eq!(chase.taken(), core.paper.position(&coin));
    // the stop is below the entry and the take-profit above it
    let entry = Decimal::from(10);
    assert!(triggers(&core, &coin, Tpsl::Sl)[0].0 < entry);
    assert!(triggers(&core, &coin, Tpsl::Tp)[0].0 > entry);
    assert_eq!(
        core.paper.orders().filter(|o| o.coin == coin).count(),
        0,
        "nothing of the task is left resting"
    );
}

#[test]
fn taking_the_rest_of_a_partly_filled_order_protects_the_whole_position() {
    let (mut core, mut rx, _ui, coin) = desk();
    let id = start(&mut core, &mut rx, chase_params(&coin, 100.0));
    let (bid, shown) = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .map(|o| (o.px, o.sz))
        .expect("the order rests");
    // a seller trades the level out and four more of ours
    let ahead = core
        .books
        .get(&coin)
        .and_then(|b| b.bids.iter().find(|l| l.px == bid).map(|l| l.sz))
        .unwrap_or(Decimal::ZERO);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: bid,
        sz: ahead + Decimal::from(4),
        time: now_ms(),
        tid: 41,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    let part = core.paper.position(&coin);
    assert!(
        part > Decimal::ZERO && part < shown,
        "a part is filled as a maker: {part} of {shown}"
    );
    core.on_api(ApiRequest::ChaseTake { id }).unwrap();
    assert!(
        work(&mut core, &mut rx, &coin, |core| {
            core.paper.position(&coin) == shown && protected(core, &coin)
        }),
        "position {} of {shown}, stops {:?}, take-profits {:?}, task {:?}",
        core.paper.position(&coin),
        triggers(&core, &coin, Tpsl::Sl),
        triggers(&core, &coin, Tpsl::Tp),
        core.chases.get(&id).map(|c| c.snapshot().events)
    );
    let chase = core.chases.get(&id).unwrap();
    assert_eq!(chase.taken(), shown - part);
    assert_eq!(chase.filled(), shown);
}

#[test]
fn an_order_that_takes_by_its_urgency_keeps_its_stop_and_take_profit() {
    let (mut core, mut rx, _ui, coin) = desk();
    let params = ChaseParams {
        urgency: Some(Urgency::Now),
        ..chase_params(&coin, 50.0)
    };
    let id = start(&mut core, &mut rx, params);
    assert!(
        work(&mut core, &mut rx, &coin, |core| protected(core, &coin)),
        "position {}, stops {:?}, take-profits {:?}, task {:?}",
        core.paper.position(&coin),
        triggers(&core, &coin, Tpsl::Sl),
        triggers(&core, &coin, Tpsl::Tp),
        core.chases.get(&id).map(|c| c.snapshot().events)
    );
    let snap = core.chases.get(&id).unwrap().snapshot();
    assert_eq!(snap.urgency, "now");
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done), "{:?}", snap.events);
    assert_eq!(snap.maker_sz, "0");
}

#[test]
fn an_order_without_urgency_is_passive_and_the_urgency_asked_for_is_the_tasks() {
    let (mut core, mut rx, _ui, coin) = desk();
    let id = start(&mut core, &mut rx, chase_params(&coin, 50.0));
    let snap = core.chases.get(&id).unwrap().snapshot();
    assert_eq!((snap.urgency, snap.take_at_ms), ("passive", None));
    let params = ChaseParams {
        urgency: Some(Urgency::Normal),
        ..chase_params(&coin, 50.0)
    };
    let id = start(&mut core, &mut rx, params);
    let snap = core.chases.get(&id).unwrap().snapshot();
    assert_eq!(snap.urgency, "normal");
    assert_eq!(snap.take_at_ms, Some(snap.started_ms + 60_000));
    // as the request's JSON
    let parsed: ChaseParams = serde_json::from_value(json!({
        "coin": coin, "is_buy": true, "usd": 50.0, "urgency": "urgent"
    }))
    .unwrap();
    assert_eq!(parsed.urgency, Some(Urgency::Urgent));
    let parsed: ChaseParams =
        serde_json::from_value(json!({ "coin": coin, "is_buy": true, "usd": 50.0 })).unwrap();
    assert_eq!(parsed.urgency, None);
    assert!(serde_json::from_value::<ChaseParams>(json!({
        "coin": coin, "is_buy": true, "usd": 50.0, "urgency": "yesterday"
    }))
    .is_err());
}

#[test]
fn a_take_is_refused_when_there_is_nothing_to_take() {
    let (mut core, mut rx, _ui, coin) = desk();
    let unknown = core
        .on_api(ApiRequest::ChaseTake { id: 4_242 })
        .unwrap_err();
    assert!(unknown.contains("no such"), "{unknown}");
    // a paused market
    let id = start(&mut core, &mut rx, chase_params(&coin, 50.0));
    core.paused.insert(coin.clone());
    let paused = core.on_api(ApiRequest::ChaseTake { id }).unwrap_err();
    assert!(paused.contains("paused"), "{paused}");
    core.paused.remove(&coin);
    // an order that has ended
    core.on_api(ApiRequest::ChaseCancel { id }).unwrap();
    assert!(work(&mut core, &mut rx, &coin, |core| {
        core.chases.get(&id).is_none_or(|c| c.is_terminal())
    }));
    let over = core.on_api(ApiRequest::ChaseTake { id }).unwrap_err();
    assert!(over.contains("ended") || over.contains("no such"), "{over}");
    assert_eq!(core.paper.position(&coin), Decimal::ZERO);
}

#[test]
fn the_desk_reads_the_tape_for_the_queue_model_before_an_order_starts() {
    let (mut core, mut rx, _ui, coin) = desk();
    assert!(
        core.flows.contains_key(&coin),
        "a market with a book has a tape"
    );
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: Decimal::new(999, 2),
        sz: Decimal::from(2),
        time: now_ms(),
        tid: 7,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert!(
        core.flows[&coin].trade_rate(true, now_ms()) > 0.0,
        "a seller's print counts toward the fills of a resting buy"
    );
}

/// The lead rule is the lab's alone: a desk that may read the feeds starts no order with it.
#[test]
fn a_smart_maker_of_the_desk_reads_no_leading_venue_even_with_the_feeds_allowed() {
    let (mut core, mut rx, _ui, coin) = desk();
    core.leaders_sync_as(true);
    let id = start(&mut core, &mut rx, chase_params(&coin, 50.0));
    assert!(!core.chases[&id].snapshot().lead);
}

/// The estimate of an order is written when it starts, and its fills carry the estimate's id:
/// the receipt is made from the two (`core_estimate`, `crate::receipt`).
#[test]
fn a_started_order_writes_its_estimate_and_its_fills_carry_it() {
    use crate::journal::{read, Journal, JOURNAL_LIMIT};
    use hl_engines::estimate::WayKind;
    let (mut core, mut rx, _ui, coin) = desk();
    let dir = std::env::temp_dir().join(format!(
        "kerf-estimate-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("kerf-journal-test.jsonl");
    core.journal = Some(Journal::open(path.clone(), JOURNAL_LIMIT));

    // a Smart Maker that takes at once, with its stop: the estimate is the taker's, under the
    // Smart Maker's name
    let params = ChaseParams {
        urgency: Some(Urgency::Now),
        ..chase_params(&coin, 50.0)
    };
    let id = start(&mut core, &mut rx, params);
    assert!(work(&mut core, &mut rx, &coin, |core| protected(
        core, &coin
    )));
    // a market order of the ticket
    core.on_api(ApiRequest::MarketOrder(market_orders::MarketOrderParams {
        coin: coin.clone(),
        is_buy: true,
        usd: Some(30.0),
        size: None,
        slippage_bps: None,
        reduce_only: false,
    }))
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(work(&mut core, &mut rx, &coin, |core| {
        core.paper.position(&coin) > Decimal::from(7)
    }));
    // a resting Smart Maker that nothing fills
    let resting = start(&mut core, &mut rx, chase_params(&coin, 40.0));
    drop(core.journal.take());

    let data = read(&path, JOURNAL_LIMIT);
    assert_eq!(data.estimates.len(), 3, "{:?}", data.estimates);
    let (taken, market, rests) = (&data.estimates[0], &data.estimates[1], &data.estimates[2]);
    assert_eq!(taken.owner, format!("engine#{id}"));
    assert_eq!(
        (taken.way(), taken.urgency),
        (WayKind::SmartMaker, Some(Urgency::Now))
    );
    assert_eq!(taken.est.median_s, Some(0.0));
    assert!((taken.est.usd - taken.taker_usd).abs() < 1e-12);
    assert_eq!(market.owner, "manual");
    assert_eq!((market.way(), market.urgency), (WayKind::Taker, None));
    assert!((market.notional_usd - 30.0).abs() < 0.2, "{market:?}");
    assert_eq!(rests.owner, format!("engine#{resting}"));
    assert_eq!(rests.urgency, Some(Urgency::Passive));
    assert!(
        rests.est.usd < rests.taker_usd,
        "resting is the cheaper way: {rests:?}"
    );
    assert!(taken.id < market.id && market.id < rests.id);

    // every fill of the two orders carries its estimate; the stop's fills would carry none
    let of = |est: u64| -> Vec<_> {
        data.fills
            .iter()
            .filter(|e| e.fill.est == Some(est))
            .collect()
    };
    let (first, second) = (of(taken.id), of(market.id));
    assert!(!first.is_empty() && !second.is_empty(), "{:?}", data.fills);
    assert_eq!(first.len() + second.len(), data.fills.len());
    assert!(first.iter().all(|e| e.fill.owner == taken.owner));
    assert!(second.iter().all(|e| e.fill.owner == "manual"));
    assert!(data
        .fills
        .iter()
        .all(|e| e.fill.spread_bps.is_some_and(|bps| bps > 0.0)));
    // and the receipt puts them together
    let receipt = crate::receipt::receipt_of(&data, market.id).unwrap();
    assert_eq!(receipt.fills as usize, second.len());
    assert!(receipt.filled_pct > 99.9, "{receipt:?}");
    let actual = receipt.actual.unwrap();
    assert!(
        (actual.usd - receipt.expected.usd).abs() < 0.01,
        "{receipt:?}"
    );
    assert!(crate::receipt::receipt_of(&data, rests.id)
        .unwrap()
        .actual
        .is_none());
    let _ = std::fs::remove_dir_all(&dir);
}
