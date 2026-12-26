// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part 2 (ff6826d), sections A.2 and A.4: the dollar limits that are not the bots' wall - the
//! automation API's cap, Tilt Guard, the agents' proposals - asked the way F-01 asked the wall: is the worth the
//! limit looks at the worth of what goes out. Paper mode on an offline core: nothing leaves the process.
//! A child module of `core`.
//!
//! `ca2_*` / `ca4_*` are controls (they pass and say what holds); `fNN_*` are the proofs of finding NN:
//! they FAILED on ff6826d, before it was fixed.

use super::*;
use hl_core::ws::Trade;
use hl_engines::tilt::{TiltConfig, TiltMode};

/// `extensions.max_order_usd` of these tests.
const CAP: f64 = 5_000.0;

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

fn from<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request parses")
}

fn dec(text: &str) -> f64 {
    text.parse::<f64>().unwrap_or(f64::NAN)
}

/// A request of the automation API, as `/api/ext/v1` hands it to the core.
fn ext(core: &mut Core, inner: ApiRequest) -> Result<Value, String> {
    core.on_api(ApiRequest::Ext {
        label: "audit".into(),
        cap_usd: CAP,
        inner: Box::new(inner),
        source: None,
    })
}

fn ioc(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    is_buy: bool,
    sz: i64,
) {
    core.send_ioc(Owner::Manual, coin, is_buy, Decimal::from(sz), false)
        .unwrap();
    pump(core, rx);
}

/// A buyer lifts `coin` up to `px`: every ask of ours at or below it fills.
fn buy_through(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    px: f64,
    tid: u64,
) {
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.to_string(),
        side: "B".into(),
        px: px::from_f64(px).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid,
        users: None,
    }]));
    pump(core, rx);
}

/// A long of 2 on the first market bought at 100 and sold at 99: one losing trade of about $200. A long of 6 on
/// the second market (at 50) stays open.
fn one_losing_trade(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
) -> (String, String) {
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(core, &a, 100.0);
    quote(core, &b, 50.0);
    ioc(core, rx, &a, true, 2);
    ioc(core, rx, &b, true, 6);
    assert_eq!(core.paper.position(&a), Decimal::from(2));
    quote(core, &a, 99.0);
    core.on_api(ApiRequest::ClosePosition {
        coin: a.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    pump(core, rx);
    assert!(core.paper.position(&a).is_zero());
    (a, b)
}

// ---------------------------------------------------------------------------------------------------------------
// A.4: the automation API's cap (`extensions.max_order_usd`): /api/ext/v1 tasks, signals, the webhook
// ---------------------------------------------------------------------------------------------------------------

/// Control. The cap counts a pair by both legs: $4,000 a leg at beta 1 is $8,000 and is refused under a $5,000 cap.
/// A task sized in coins is counted at the mid (no price of the caller's is in it), and a ladder sized from a dollar
/// risk is counted by the grid it would place.
#[test]
fn ca4_the_automation_cap_counts_both_legs_a_size_at_the_mid_and_a_risk_sized_grid() {
    let (mut core, _rx, _ui) = offline_core(4);
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(&mut core, &a, 100.0);
    quote(&mut core, &b, 50.0);
    let pair: PairParams = from(
        json!({ "leg_a": a, "leg_b": b, "long_spread": true, "usd_per_leg": 4000, "beta": 1.0 }),
    );
    let refused = ext(&mut core, ApiRequest::PairStart(pair)).unwrap_err();
    assert!(
        refused.contains("above the $5000.00 limit") && refused.contains("$8000"),
        "{refused}"
    );
    // 60 coins at a mid of 100 are $6,000
    let sized: ChaseParams = from(json!({ "coin": a, "is_buy": true, "size": 60.0 }));
    let refused = ext(&mut core, ApiRequest::ChaseStart(sized)).unwrap_err();
    assert!(refused.contains("above the $5000.00 limit"), "{refused}");
    // a grid that risks $300 at a 2 % stop is about $13,000 of orders
    let grid: LadderParams = from(json!({
        "coin": a, "is_buy": true, "orders": 4, "start_bps": 20, "end_bps": 80, "profile": "flat",
        "risk_usd": 300.0, "exchange_stop": { "stop_pct": 2.0 }
    }));
    let refused = ext(&mut core, ApiRequest::LadderStart(grid)).unwrap_err();
    assert!(refused.contains("above the $5000.00 limit"), "{refused}");
    assert!(core.pairs.is_empty() && core.chases.is_empty() && core.ladders.is_empty());
}

/// F-15. `POST /api/ext/v1/tasks/pair` with `"hedge": "dollar_neutral"`. The cap prices leg B as
/// `usd_per_leg x beta`; the engine ignores `beta` for a dollar-neutral pair (and for a carry) and makes leg B as
/// large as leg A. With `"beta": 0.01` a pair of $4,000 a leg is counted as $4,040 and opens $8,000 under a
/// $5,000 cap.
#[test]
fn f15_a_dollar_neutral_pair_of_the_automation_api_is_twice_what_its_cap_counted() {
    let (mut core, _rx, _ui) = offline_core(4);
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(&mut core, &a, 100.0);
    quote(&mut core, &b, 50.0);
    // the body of the request, as the route parses it
    let pair: PairParams = from(json!({
        "leg_a": a, "leg_b": b, "long_spread": true, "usd_per_leg": 4000, "beta": 0.01, "hedge": "dollar_neutral"
    }));
    let answer = ext(&mut core, ApiRequest::PairStart(pair));
    let started = answer.as_ref().ok().map(|v| {
        let card = core.pairs[&(v["id"].as_u64().unwrap() as u32)].snapshot();
        (
            dec(&card.leg_a.target_sz) * 100.0,
            dec(&card.leg_b.target_sz) * 50.0,
        )
    });
    assert!(
        started.is_none_or(|(leg_a, leg_b)| leg_a + leg_b <= CAP * 1.01),
        "the cap for automation is ${CAP}; the pair it let through: leg A ${:.2} + leg B ${:.2} (answer {answer:?})",
        started.unwrap_or_default().0,
        started.unwrap_or_default().1
    );
}

/// F-15, the carry: its engine shorts the same base quantity of the perp whatever `beta` the request names.
#[test]
fn f15_a_carry_is_counted_as_its_two_equal_legs_whatever_beta_it_names() {
    let (mut core, _rx, _ui) = offline_core(4);
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(&mut core, &a, 100.0);
    quote(&mut core, &b, 100.0);
    for beta in [0.0, 0.01, 1.0, 5.0] {
        let carry: PairParams = from(json!({
            "leg_a": a, "leg_b": b, "long_spread": true, "usd_per_leg": 4000, "beta": beta, "kind": "carry"
        }));
        assert_eq!(carry.both_legs_usd(), 8_000.0, "beta {beta}");
        let refused = ext(&mut core, ApiRequest::PairStart(carry)).unwrap_err();
        assert!(
            refused.contains("worth $8000") && refused.contains("above the $5000.00 limit"),
            "beta {beta}: {refused}"
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// A.4: Tilt Guard
// ---------------------------------------------------------------------------------------------------------------

fn hard_lock(core: &mut Core) {
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        max_consecutive_losses: Some(1),
        cooldown_min: 15,
        ..TiltConfig::default()
    }))
    .unwrap();
}

/// After the losing trade of about $200: nothing above about $400 for half an hour.
pub(super) fn revenge_limit(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
) -> (String, f64) {
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        revenge_multiplier: Some(2.0),
        revenge_window_min: 30,
        ..TiltConfig::default()
    }))
    .unwrap();
    let (a, _) = one_losing_trade(core, rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["revenge"]["active"], true, "{view}");
    let cap = view["revenge"]["max_entry_usd"].as_f64().unwrap();
    assert!((399.0..=402.0).contains(&cap), "{cap}");
    (a, cap)
}

/// Control. Under the lock one order against the position, no larger than it, goes out (it takes exposure off),
/// and one larger than the position is refused. After a loss an entry priced honestly above the size limit is
/// refused on every path the proofs below use: Smart Maker, Breakout by dollars, a ladder by its total, an iceberg
/// at the market's price.
#[test]
fn ca4_tilt_guard_refuses_what_it_is_told_the_worth_of() {
    let (mut core, mut rx, _ui) = offline_core(4);
    hard_lock(&mut core);
    let (_, b) = one_losing_trade(&mut core, &mut rx);
    let through: ChaseParams = from(json!({ "coin": b, "is_buy": false, "size": 9.0 }));
    assert!(core
        .on_api(ApiRequest::ChaseStart(through))
        .unwrap_err()
        .starts_with("Tilt Guard:"));

    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    let requests: Vec<(&str, ApiRequest)> = vec![
        (
            "Smart Maker",
            ApiRequest::ChaseStart(from(json!({ "coin": a, "is_buy": true, "usd": 900 }))),
        ),
        (
            "Breakout by dollars",
            ApiRequest::EntryStart(from(
                json!({ "coin": a, "is_buy": true, "level": 101.0, "usd": 900.0 }),
            )),
        ),
        (
            "Scaled Entry by its total",
            ApiRequest::LadderStart(from(json!({
                "coin": a, "is_buy": true, "total_usd": 900, "orders": 4, "start_bps": 20, "end_bps": 80, "profile": "flat"
            }))),
        ),
        (
            "Iceberg at the market's price",
            ApiRequest::IcebergStart(from(json!({
                "coin": a, "is_buy": false, "px": 99.5, "total_sz": 8, "display_sz": 2, "variance_pct": 0, "reduce_only": false
            }))),
        ),
    ];
    for (name, request) in requests {
        let refused = core.on_api(request).expect_err(name);
        assert!(
            refused.starts_with("Tilt Guard: this entry is $"),
            "{name} (limit ${cap:.2}): {refused}"
        );
    }
}

/// F-16. Tilt Guard has locked new entries. The desk is long 6. "An order against the position, no larger than
/// it" is not an entry, and the check is made for each order alone against the position as it is: two resting
/// sells of 6 both pass. Both fill, and the desk is short 6 - a new position opened under the lock.
#[test]
fn f16_under_the_tilt_lock_two_orders_against_one_position_open_the_other_side() {
    let (mut core, mut rx, _ui) = offline_core(4);
    hard_lock(&mut core);
    let (_, b) = one_losing_trade(&mut core, &mut rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["lock"]["enforced"], true, "{view}");
    assert_eq!(core.paper.position(&b), Decimal::from(6));
    let mut answers = Vec::new();
    for _ in 0..2 {
        let sell: ChaseParams = from(json!({ "coin": b, "is_buy": false, "size": 6.0 }));
        answers.push(core.on_api(ApiRequest::ChaseStart(sell)));
        pump(&mut core, &mut rx);
    }
    // a buyer lifts the offers
    for tid in 0..4 {
        buy_through(&mut core, &mut rx, &b, 51.0, 9_000 + tid);
        std::thread::sleep(Duration::from_millis(120));
        core.on_tick();
        pump(&mut core, &mut rx);
    }
    let position = core.paper.position(&b);
    assert!(
        position >= Decimal::ZERO,
        "new entries are locked ({}); the desk was long 6 and is now {position}; the two sells were answered {answers:?}",
        view["lock"]["reason"]
    );
}

/// F-16 on the other ways to send an order against the position: each of them goes out reduce-only under the lock
/// (twice the position in all, and the other side is never opened), and without a lock as it was asked.
#[test]
fn f16_every_order_against_the_position_goes_out_reduce_only_under_the_lock() {
    let requests = |b: &str| -> Vec<(&'static str, ApiRequest)> {
        vec![
            (
                "market",
                ApiRequest::MarketOrder(from(json!({ "coin": b, "is_buy": false, "size": 6.0 }))),
            ),
            (
                "limit",
                ApiRequest::LimitOrder(from(
                    json!({ "coin": b, "is_buy": false, "px": 50.2, "usd": 6.0 * 50.2 }),
                )),
            ),
            (
                "iceberg",
                ApiRequest::IcebergStart(from(json!({ "coin": b, "is_buy": false, "px": 50.2,
                    "total_sz": 6, "display_sz": 2, "variance_pct": 0, "reduce_only": false }))),
            ),
            (
                "twap",
                ApiRequest::TwapStart(from(
                    json!({ "coin": b, "is_buy": false, "size": 6.0, "duration_min": 5 }),
                )),
            ),
            (
                "Smart Maker with a stop",
                ApiRequest::ChaseStart(from(json!({ "coin": b, "is_buy": false, "size": 6.0,
                    "exchange_stop": { "stop_pct": 2.0 } }))),
            ),
            (
                "1-click",
                ApiRequest::OneClickOrder {
                    coin: b.to_string(),
                    is_buy: false,
                    px: 50.2,
                    usd: 6.0 * 50.2,
                    reduce_only: false,
                },
            ),
        ]
    };
    for locked in [true, false] {
        for at in 0..6 {
            let (mut core, mut rx, _ui) = offline_core(4);
            if locked {
                hard_lock(&mut core);
            }
            let (_, b) = one_losing_trade(&mut core, &mut rx);
            core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
            let (name, request) = requests(&b).remove(at);
            let answer = core
                .on_api(request)
                .unwrap_or_else(|e| panic!("{name}, locked {locked}: {e}"));
            // an order taken at once names it in its answer, one that rests shows it on the book
            let mut flags: Vec<bool> = answer["reduce_only"].as_bool().into_iter().collect();
            for _ in 0..40 {
                pump(&mut core, &mut rx);
                if !flags.is_empty() {
                    break;
                }
                flags = core
                    .orders_view()
                    .iter()
                    .filter(|o| o.coin == b && !o.is_buy && o.trigger_px.is_none())
                    .map(|o| o.reduce_only)
                    .collect();
                std::thread::sleep(Duration::from_millis(50));
                core.on_tick();
            }
            assert!(
                !flags.is_empty() && flags.iter().all(|r| *r == locked),
                "{name}, locked {locked}: reduce-only {flags:?}"
            );
            assert!(
                !locked || core.brackets.is_empty(),
                "{name}: a stop of nothing"
            );
        }
    }
}

/// F-17, the F-01 trick. After a loss the size limit is about $400. An iceberg is valued at its own limit price:
/// a sell of 8 coins as a plain limit (`tif: gtc`) priced at 49.5 on a market at 99 is "$396" and is let through;
/// it is marketable and sells 8 coins at about 99: $792.
#[test]
fn f17_the_size_limit_after_a_loss_values_an_iceberg_at_the_price_written_on_it() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    let cheap: IcebergParams = from(json!({
        "coin": a, "is_buy": false, "px": 49.5, "total_sz": 8, "display_sz": 2, "variance_pct": 0,
        "tif": "gtc", "reduce_only": false
    }));
    let answer = core.on_api(ApiRequest::IcebergStart(cheap));
    for _ in 0..6 {
        pump(&mut core, &mut rx);
        std::thread::sleep(Duration::from_millis(60));
        core.on_tick();
    }
    let sold = -core.paper.position(&a);
    assert!(
        answer.is_err(),
        "the size limit is ${cap:.2}; a sell of 8 coins on a market at 99 (${:.2}) was let through as 8 x 49.5 = $396: {answer:?}; sold so far in paper: {sold}",
        8.0 * 99.0
    );
}

/// F-17, the entry whose worth is not given. Breakout takes its size in coins (`size`) or from a dollar risk
/// (`risk_usd`) as well as in dollars; Tilt Guard is handed only the dollars field. 30 coins at 101 ($3,030) under
/// a limit of about $400 is armed.
#[test]
fn f17_the_size_limit_after_a_loss_does_not_see_a_breakout_sized_in_coins() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    let entry: EntryParams =
        from(json!({ "coin": a, "is_buy": true, "level": 101.0, "size": 30.0 }));
    let answer = core.on_api(ApiRequest::EntryStart(entry));
    assert!(
        answer.as_ref().is_err_and(|e| e.starts_with("Tilt Guard:")),
        "the size limit is ${cap:.2}; a breakout entry of 30 coins at 101 ($3030) was answered {answer:?}"
    );
}

/// F-17, the ladder sized from a dollar risk (`Max Risk ($)`; a signal with `max_risk_usd`). Tilt Guard is handed
/// `total_usd` of the request, which that mode does not use (0 from a signal); the grid is sized afterwards from
/// the risk. A grid that risks $50 at a 2 % stop is about $2,000 of orders under a limit of about $400.
#[test]
fn f17_the_size_limit_after_a_loss_does_not_see_a_ladder_sized_from_its_risk() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    let grid: LadderParams = from(json!({
        "coin": a, "is_buy": true, "orders": 4, "start_bps": 20, "end_bps": 80, "profile": "flat",
        "risk_usd": 50.0, "exchange_stop": { "stop_pct": 2.0 }
    }));
    let answer = core.on_api(ApiRequest::LadderStart(grid));
    pump(&mut core, &mut rx);
    let resting: f64 = core
        .orders_view()
        .iter()
        .filter(|o| o.coin == a && o.is_buy && o.trigger_px.is_none())
        .map(|o| dec(&o.px) * dec(&o.sz))
        .sum();
    assert!(
        answer.as_ref().is_err_and(|e| e.starts_with("Tilt Guard:")),
        "the size limit is ${cap:.2}; a ladder risking $50 was answered {answer:?} and rests ${resting:.2} of buys"
    );
}

/// F-17, the rest of the same limit: a breakout sized from a dollar risk is its whole size at its level, a pair is
/// both its legs, and an entry nobody can tell the worth of does not go out.
#[test]
fn f17_the_size_limit_after_a_loss_reads_a_breakout_from_its_risk_and_both_legs_of_a_pair() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let (a, cap) = revenge_limit(&mut core, &mut rx);
    // $20 at a 1 % stop from 101 is about $2,000
    let entry: EntryParams = from(json!({
        "coin": a, "is_buy": true, "level": 101.0, "risk_usd": 20.0, "exchange_stop": { "stop_pct": 1.0 }
    }));
    let refused = core.on_api(ApiRequest::EntryStart(entry)).unwrap_err();
    assert!(
        refused.starts_with("Tilt Guard: this entry is $"),
        "{refused}"
    );
    // one leg of $300 is under the limit of about $400, the pair of $600 is not
    let others: Vec<String> = core.universe.markets[2..4]
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    for coin in &others {
        quote(&mut core, coin, 100.0);
    }
    let pair: PairParams = from(json!({
        "leg_a": others[0], "leg_b": others[1], "long_spread": true, "usd_per_leg": 300, "beta": 1.0
    }));
    let refused = core.on_api(ApiRequest::PairStart(pair)).unwrap_err();
    assert!(
        refused.starts_with("Tilt Guard: this entry is $600"),
        "the limit is ${cap:.2}: {refused}"
    );
    let refused = core
        .tilt_gate(&a, true, None, None, now_ms())
        .expect_err("nobody can tell what it is worth");
    assert!(refused.contains("cannot be told"), "{refused}");
    assert!(core.pairs.is_empty() && core.entries.map.is_empty());
}

// ---------------------------------------------------------------------------------------------------------------
// A.3: a strategy's entries and the desk's stale-data guard
// ---------------------------------------------------------------------------------------------------------------

/// Control (a strategy and a disconnect). A strategy enters through three requests of the desk: an IOC
/// (`CopyOrder`), a Smart Maker, a Scaled Entry. With the market's book 20 s old each of them is refused: a
/// strategy whose candles still answer over REST buys nothing on a price the desk cannot see.
#[test]
fn ca3_a_strategys_entries_are_refused_while_the_market_data_is_stale() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let a = core.universe.markets[0].coin.clone();
    quote(&mut core, &a, 100.0);
    let now = now_ms();
    core.book_rx.insert(a.clone(), now - 20_000);
    core.ctx_rx.remove(&a);
    core.refresh_stale(now);
    let entries: Vec<(&str, ApiRequest)> = vec![
        (
            "IOC",
            ApiRequest::CopyOrder(CopyOrderParams {
                coin: a.clone(),
                is_buy: true,
                reduce_sz: 0.0,
                open_sz: 0.2,
                slippage_bps: 30.0,
                max_order_usd: Some(21.0),
                max_position_usd: Some(31.5),
                source: "strategy".into(),
            }),
        ),
        (
            "Smart Maker",
            ApiRequest::ChaseStart(from(json!({ "coin": a, "is_buy": true, "usd": 20 }))),
        ),
        (
            "Scaled Entry",
            ApiRequest::LadderStart(from(json!({
                "coin": a, "is_buy": true, "total_usd": 100, "orders": 5, "start_bps": 0.0, "end_bps": 50.0, "profile": "flat"
            }))),
        ),
    ];
    for (name, request) in entries {
        let refused = core.on_api(request).expect_err(name);
        assert!(!refused.is_empty(), "{name}");
    }
    pump(&mut core, &mut rx);
    assert!(core.paper.position(&a).is_zero() && core.orders_view().is_empty());
}

// ---------------------------------------------------------------------------------------------------------------
// A.2: the agents' proposals (MCP)
// ---------------------------------------------------------------------------------------------------------------

const AGENT: &str = "audit-agent";

fn proposal(coin: &str, usd: f64, is_buy: bool, method: ProposalMethod) -> ProposeParams {
    ProposeParams {
        origin: Origin {
            source: ProposalSource::Mcp,
            name: AGENT.into(),
        },
        coin: coin.to_string(),
        is_buy,
        size_usd: usd,
        method,
        limit_px: None,
        stop_px: None,
        reason: "audit".into(),
        ttl_s: Some(45),
        urgency: None,
    }
}

fn propose(core: &mut Core, p: ProposeParams) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::Propose(p)))
}

fn confirm(core: &mut Core, answer: &Value) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::Confirm {
        id: answer["proposal_id"].as_str().unwrap().to_string(),
        // above the double-confirm size ($50) a person confirms twice: these tests are that person
        double: true,
    }))
}

/// A core with a market at 100 and 1-click unlocked (a `limit` proposal goes through the 1-click path).
fn agents_desk() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
) {
    let (mut core, rx, ui) = offline_core(8);
    let coin = core
        .universe
        .markets
        .iter()
        .find(|m| !m.is_hip3)
        .unwrap()
        .coin
        .clone();
    quote(&mut core, &coin, 100.0);
    core.on_api(ApiRequest::OneClickArm { on: true }).unwrap();
    (core, rx, ui, coin)
}

/// Control: the F-01 trick on `Most per proposal` ($100 by default). A proposal has no size in coins: its worth is
/// the `size_usd` the limit reads, and the order is sized from it at the price it rests at. A `limit` priced far
/// through the market (a sell at 1 on a market at 100, which would be 100 coins) is post-only and is refused at
/// the confirm; a buy priced far below rests as $100 at its own price; $101 is refused by the limit whatever its
/// price.
#[test]
fn ca2_a_limit_proposal_priced_far_from_the_market_is_worth_what_the_limit_read() {
    let (mut core, mut rx, _ui, coin) = agents_desk();
    for (is_buy, px) in [(false, 1.0), (true, 5_000.0)] {
        let mut far = proposal(&coin, 100.0, is_buy, ProposalMethod::Limit);
        far.limit_px = Some(px);
        match propose(&mut core, far) {
            Err(_) => {}
            Ok(answer) => {
                let refused = confirm(&mut core, &answer).unwrap_err();
                assert!(refused.contains("would cross"), "{refused}");
            }
        }
        pump(&mut core, &mut rx);
        assert!(core.orders_view().is_empty() && core.paper.position(&coin).is_zero());
    }
    let mut over = proposal(&coin, 101.0, true, ProposalMethod::Limit);
    over.limit_px = Some(1.0);
    let refused = propose(&mut core, over).unwrap_err();
    assert!(refused.starts_with("limit_per_proposal: "), "{refused}");
    let mut low = proposal(&coin, 100.0, true, ProposalMethod::Limit);
    low.limit_px = Some(1.0);
    let answer = propose(&mut core, low).unwrap();
    confirm(&mut core, &answer).unwrap();
    pump(&mut core, &mut rx);
    let orders = core.orders_view();
    let worth: f64 = orders.iter().map(|o| dec(&o.px) * dec(&o.sz)).sum();
    assert!(
        orders.len() == 1 && (worth - 100.0).abs() < 1.0,
        "{orders:?}"
    );
    // confirmed once: the second confirm finds nothing waiting
    assert!(confirm(&mut core, &answer).is_err());
    pump(&mut core, &mut rx);
    assert_eq!(core.orders_view().len(), 1);
}

/// F-18. An agent proposes to close a part of a long: the card a person reads says SELL. The side is checked when
/// it is proposed and is not kept: the confirm takes the side from the position it finds. The position turned
/// short meanwhile (a fill of a resting order, a bot, the person's own click), and the confirmed SELL goes out as
/// a BUY.
#[test]
fn f18_a_chase_exit_confirmed_after_the_position_turned_goes_out_on_the_other_side() {
    let (mut core, mut rx, _ui, coin) = agents_desk();
    ioc(&mut core, &mut rx, &coin, true, 2);
    let answer = propose(
        &mut core,
        proposal(&coin, 60.0, false, ProposalMethod::ChaseExit),
    )
    .unwrap();
    let card = core.proposals_view(now_ms())["pending"][0]["side"]
        .to_string()
        .to_lowercase();
    assert!(card.contains("sell"), "the card: {card}");
    // within the proposal's 45 s the position turns: long 2 -> short 1
    ioc(&mut core, &mut rx, &coin, false, 3);
    assert_eq!(core.paper.position(&coin), Decimal::from(-1));
    let confirmed = confirm(&mut core, &answer);
    pump(&mut core, &mut rx);
    let buys: Vec<String> = core
        .orders_view()
        .iter()
        .filter(|o| o.coin == coin && o.is_buy)
        .map(|o| {
            format!(
                "buy {} @ {}{}",
                o.sz,
                o.px,
                if o.reduce_only { " reduce-only" } else { "" }
            )
        })
        .collect();
    let tasks: Vec<String> = core
        .chases
        .values()
        .map(|c| {
            let s = c.snapshot();
            format!(
                "{} {} {}",
                if s.is_buy { "BUY" } else { "SELL" },
                s.total_sz,
                s.phase
            )
        })
        .collect();
    assert!(
        confirmed.is_err() && buys.is_empty() && tasks.is_empty(),
        "the card said SELL $60 (chase_exit of a long); the position is now {}; after the confirm the desk works: tasks {tasks:?}, orders {buys:?}; the confirm answered {}",
        core.paper.position(&coin),
        confirmed.as_ref().map_or_else(|e| e.clone(), |v| format!("ok, status {}", v["status"]))
    );
}
