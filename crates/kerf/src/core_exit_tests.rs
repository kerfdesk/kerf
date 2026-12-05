//! The exits of the positions table: the breakeven stop and its preview (the account's own rates and
//! tier, the entry fee the opening fills really paid) and CHASE EXIT of a share of the position.

use super::breakeven_desk::paid_entry_rate;
use super::*;
use hl_core::builder::FeeStanding;
use hl_core::hip3::FeeRates;

/// A paper desk with a long (or short) of 0.01 on a market that trades near 60,000, bought (sold) at the
/// touch, so its tick is a whole dollar and a few tenths of a basis point show in the stop's price.
fn holding(is_buy: bool) -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String) {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 60_000.0, 3)));
    core.send_ioc(Owner::Manual, &coin, is_buy, Decimal::new(1, 2), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(!core.position_of(&coin).is_zero(), "the position is held");
    (core, rx, coin)
}

fn rally(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str, mid: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, mid, 3)));
    pump(core, rx);
}

fn preview(core: &Core, coin: &str) -> Value {
    core.breakeven_preview(coin).unwrap()
}

fn bps(view: &Value, key: &str) -> f64 {
    view[key].as_f64().unwrap_or(f64::NAN)
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-6
}

#[test]
fn the_preview_shows_the_stop_the_button_places_and_sends_nothing() {
    let (mut core, mut rx, coin) = holding(true);
    rally(&mut core, &mut rx, &coin, 61_500.0);
    let (orders, log) = (core.orders_view().len(), core.exec_log.len());
    let view = preview(&core, &coin);
    assert_eq!(
        (orders, log),
        (core.orders_view().len(), core.exec_log.len()),
        "a preview places nothing and writes nothing"
    );
    assert_eq!(view["coin"], coin.as_str());
    assert_eq!(
        (view["ok"].clone(), view["problem"].clone()),
        (json!(true), Value::Null),
        "{view}"
    );
    assert_eq!(view["fee_tier"], "standard");
    let entry = core.entry_of(&coin).unwrap();
    assert_eq!(view["entry_px"].as_f64(), Some(entry));
    // KERF's share at the standard tier, the account's own taker rate on both ways (the entry was a taker fill)
    let taker = core.universe.get(&coin).unwrap().fees.taker * 10_000.0;
    assert!(close(bps(&view, "builder_bps"), 0.5), "{view}");
    assert!(close(bps(&view, "exit_fee_bps"), taker + 0.5), "{view}");
    assert_eq!(
        view["entry_fee_known"], true,
        "the opening fill is in this session"
    );
    assert!(close(bps(&view, "entry_fee_bps"), taker + 0.5), "{view}");
    assert!(
        close(bps(&view, "round_trip_bps"), 2.0 * (taker + 0.5)),
        "{view}"
    );
    // the button, then, puts the very stop the preview showed, and answers with the same fee numbers
    let moved = core
        .on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(moved["stop_px"], view["stop_px"]);
    assert_eq!(moved["buffer_bps"], view["buffer_bps"]);
    assert_eq!(moved["entry_px"], view["entry_px"]);
    assert_eq!(moved["round_trip_bps"], view["round_trip_bps"]);
    assert_eq!(moved["fee_tier"], "standard");
    // and the stop sits at the entry plus those fees, to the tick
    let (fee_in, fee_out) = (
        bps(&view, "entry_fee_bps") / 1e4,
        bps(&view, "exit_fee_bps") / 1e4,
    );
    let raw = entry * (1.0 + fee_in) / (1.0 - fee_out);
    let stop = view["stop_px"].as_f64().unwrap();
    assert!(
        stop >= raw - 1e-9 && stop - raw < 1.0 + 1e-9,
        "stop {stop} against {raw} on a whole-dollar tick"
    );
}

#[test]
fn the_stop_is_at_another_price_at_another_tier() {
    let (mut core, mut rx, coin) = holding(true);
    rally(&mut core, &mut rx, &coin, 61_500.0);
    let standard = preview(&core, &coin);
    assert_eq!(
        (standard["fee_tier"].as_str(), standard["ok"].as_bool()),
        (Some("standard"), Some(true))
    );
    // a Pro account bound to the KERF code sends its orders with no builder field: the way out is cheaper
    // by KERF's 0.5 bps, the way in stays what it was (it was paid at the standard rate)
    core.fee_standing = FeeStanding::new(30_000_000.0, true, 100_000_000.0);
    let waived = preview(&core, &coin);
    assert_eq!(
        (waived["fee_tier"].as_str(), waived["ok"].as_bool()),
        (Some("pro"), Some(true)),
        "{waived}"
    );
    assert!(close(bps(&waived, "builder_bps"), 0.0), "{waived}");
    assert!(close(
        bps(&waived, "exit_fee_bps"),
        bps(&standard, "exit_fee_bps") - 0.5
    ));
    assert!(close(
        bps(&waived, "entry_fee_bps"),
        bps(&standard, "entry_fee_bps")
    ));
    assert!(close(
        bps(&waived, "round_trip_bps"),
        bps(&standard, "round_trip_bps") - 0.5
    ));
    let (a, b) = (
        standard["stop_px"].as_f64().unwrap(),
        waived["stop_px"].as_f64().unwrap(),
    );
    assert!(
        b < a,
        "a long's breakeven is lower when the way out costs less: {b} against {a}"
    );
    assert!(
        (1.0..=4.0).contains(&(a - b)),
        "about 0.5 bps of 60,000 apart: {a} and {b}"
    );
    // a Pro account without the code pays 0.2 bps; a Desk account 0.1 bps
    core.fee_standing = FeeStanding::new(30_000_000.0, false, 0.0);
    assert!(close(bps(&preview(&core, &coin), "builder_bps"), 0.2));
    core.fee_standing = FeeStanding::new(150_000_000.0, false, 0.0);
    let desk = preview(&core, &coin);
    assert_eq!(desk["fee_tier"], "desk");
    assert!(close(bps(&desk, "builder_bps"), 0.1));
}

#[test]
fn the_way_out_is_the_accounts_own_taker_rate() {
    let (mut core, mut rx, coin) = holding(true);
    rally(&mut core, &mut rx, &coin, 61_500.0);
    let before = preview(&core, &coin);
    // the account reads a lower taker rate from userFees (a volume tier, a staking discount)
    let market = core.universe.get_mut(&coin).unwrap();
    market.fees = FeeRates {
        taker: 0.000_30,
        maker: market.fees.maker,
    };
    let after = preview(&core, &coin);
    assert!(close(bps(&after, "exit_fee_bps"), 3.0 + 0.5), "{after}");
    assert!(
        close(bps(&after, "entry_fee_bps"), bps(&before, "entry_fee_bps")),
        "what the entry paid does not follow the schedule"
    );
    assert!(after["stop_px"].as_f64() < before["stop_px"].as_f64());
}

#[test]
fn a_position_that_is_not_there_or_not_far_enough_in_profit_is_an_answer_with_its_reason() {
    let (mut core, _rx, coin) = holding(true);
    // bought at the touch, no rally: the breakeven level is shown, the stop is not offered
    let flat = preview(&core, &coin);
    assert_eq!(flat["ok"], false);
    assert!(
        flat["problem"]
            .as_str()
            .unwrap()
            .contains("not far enough in profit"),
        "{flat}"
    );
    assert!(
        flat["stop_px"].as_f64().unwrap() > flat["entry_px"].as_f64().unwrap(),
        "the level the stop would have: {flat}"
    );
    assert!(flat["buffer_bps"].as_f64().unwrap() > 0.0);
    // the button refuses with the same words
    let refused = core
        .on_api(ApiRequest::BreakevenStop { coin: coin.clone() })
        .unwrap_err();
    assert_eq!(refused, flat["problem"].as_str().unwrap());
    // no position: an answer, not an error; a market the desk does not know: an error
    let other = core.universe.markets[2].coin.clone();
    let none = preview(&core, &other);
    assert_eq!(
        (none["ok"].clone(), none["problem"].clone()),
        (json!(false), json!("no position on this market"))
    );
    assert_eq!(
        (none["entry_px"].as_f64(), none["stop_px"].as_f64()),
        (Some(0.0), Some(0.0))
    );
    assert!(
        none["round_trip_bps"].as_f64().unwrap() > 0.0,
        "what a round trip costs there, both ways at the taker rate"
    );
    assert_eq!(
        core.breakeven_preview("NOPE").unwrap_err(),
        "unknown market NOPE"
    );
    // a short in profit: the stop is below the entry
    let (mut short, mut rx2, coin2) = holding(false);
    rally(&mut short, &mut rx2, &coin2, 58_500.0);
    let view = preview(&short, &coin2);
    assert_eq!(view["ok"], true, "{view}");
    assert!(view["stop_px"].as_f64().unwrap() < view["entry_px"].as_f64().unwrap());
}

// ---- the fee the opening fills paid ----

fn fill(
    tid: u64,
    coin: &str,
    is_buy: bool,
    sz: f64,
    notional: f64,
    fee: Option<f64>,
    crossed: bool,
) -> FillRecord {
    FillRecord {
        t_ms: tid,
        tid,
        oid: tid,
        coin: coin.into(),
        name: coin.into(),
        owner: "manual".into(),
        is_buy,
        px: notional / sz,
        sz,
        notional,
        crossed,
        fee,
        builder_fee: None,
        m5_bps: None,
        m5_usd: None,
        m30_bps: None,
        m30_usd: None,
    }
}

fn journal(rows: Vec<FillRecord>) -> VecDeque<FillRecord> {
    rows.into_iter().collect()
}

#[test]
fn the_entry_fee_is_what_the_opening_fills_paid_a_maker_fill_included() {
    // a maker fill: 1.5 bps maker + 0.5 bps KERF on $1,000 = $0.20
    let maker = journal(vec![fill(1, "BTC", true, 2.0, 1_000.0, Some(0.20), false)]);
    let rate = paid_entry_rate(&maker, "BTC", true, 2.0, |_| 99.0).unwrap();
    assert!(close(rate * 10_000.0, 2.0), "{rate}");
    // two fills, the newer one first taken back until they make up the position: a $1,000 maker fill and
    // a $1,000 taker fill ($0.50) are 2.0 and 5.0 bps, 3.5 on the two
    let mixed = journal(vec![
        fill(1, "BTC", true, 2.0, 1_000.0, Some(0.20), false),
        fill(2, "BTC", true, 2.0, 1_000.0, Some(0.50), true),
    ]);
    assert!(close(
        paid_entry_rate(&mixed, "BTC", true, 4.0, |_| 99.0).unwrap() * 10_000.0,
        3.5
    ));
    // only the newest fill makes up a position of its size: 5.0 bps
    assert!(close(
        paid_entry_rate(&mixed, "BTC", true, 2.0, |_| 99.0).unwrap() * 10_000.0,
        5.0
    ));
    // a fill that is more than the position counts for the part that is held
    let big = journal(vec![fill(1, "BTC", true, 10.0, 5_000.0, Some(1.0), true)]);
    assert!(close(
        paid_entry_rate(&big, "BTC", true, 4.0, |_| 99.0).unwrap() * 10_000.0,
        2.0
    ));
    // a fee that is not known is estimated by the caller
    let unknown = journal(vec![fill(1, "BTC", true, 2.0, 1_000.0, None, true)]);
    assert!(close(
        paid_entry_rate(&unknown, "BTC", true, 2.0, |f| f.notional * 0.0005).unwrap(),
        0.0005
    ));
}

#[test]
fn a_position_the_sessions_fills_do_not_explain_has_no_known_entry_fee() {
    let fills = journal(vec![
        fill(1, "BTC", true, 1.0, 500.0, Some(0.1), true),
        // a sell of the same market, and a buy of another, are no part of a long's entry
        fill(2, "BTC", false, 1.0, 500.0, Some(0.1), true),
        fill(3, "ETH", true, 5.0, 500.0, Some(0.1), true),
    ]);
    assert!(
        paid_entry_rate(&fills, "BTC", true, 2.0, |_| 0.0).is_none(),
        "the session bought 1.0 of the 2.0 held"
    );
    assert!(paid_entry_rate(&fills, "BTC", true, 1.0, |_| 0.0).is_some());
    assert!(
        paid_entry_rate(&fills, "BTC", false, 1.0, |_| 0.0).is_some(),
        "the short side reads the sells"
    );
    assert!(paid_entry_rate(&fills, "SOL", true, 1.0, |_| 0.0).is_none());
    assert!(paid_entry_rate(&VecDeque::new(), "BTC", true, 1.0, |_| 0.0).is_none());
    assert!(paid_entry_rate(&fills, "BTC", true, 0.0, |_| 0.0).is_none());
}

#[test]
fn a_position_from_before_the_session_is_given_the_taker_fee_and_the_preview_says_so() {
    let (mut core, mut rx, coin) = holding(true);
    rally(&mut core, &mut rx, &coin, 61_500.0);
    core.fill_journal.clear();
    let view = preview(&core, &coin);
    assert_eq!(view["entry_fee_known"], false, "{view}");
    let taker = core.universe.get(&coin).unwrap().fees.taker * 10_000.0;
    assert!(
        close(bps(&view, "entry_fee_bps"), taker + 0.5),
        "the dearest case: a taker fill at the standard tier"
    );
}

// ---- CHASE EXIT of a share of the position ----

fn long_of(units: Decimal) -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String) {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.send_ioc(Owner::Manual, &coin, true, units, false)
        .unwrap();
    pump(&mut core, &mut rx);
    (core, rx, coin)
}

fn exit(core: &mut Core, coin: &str, fraction: f64) -> Result<Value, String> {
    core.on_api(ApiRequest::ChaseExit(ChaseExitParams {
        coin: coin.into(),
        fraction,
        max_chase_bps: None,
    }))
}

#[test]
fn chase_exit_closes_a_quarter_or_a_half_of_the_position_passively() {
    for (fraction, share) in [(0.25, 4), (0.5, 2)] {
        let (mut core, mut rx, coin) = long_of(Decimal::from(20));
        let held = core.position_of(&coin);
        assert!(held >= Decimal::from(8), "a position to split: {held}");
        let sz_decimals = core.universe.get(&coin).unwrap().sz_decimals;
        let expected = px::round_sz(held / Decimal::from(share), sz_decimals);
        let answer = exit(&mut core, &coin, fraction).unwrap();
        pump(&mut core, &mut rx);
        assert_eq!(answer["size"], px::wire(expected), "{fraction}: {answer}");
        assert_eq!(
            (
                answer["side"].as_str(),
                answer["reduce_only"].as_bool(),
                answer["passive"].as_bool()
            ),
            (Some("sell"), Some(true), Some(true))
        );
        let order = core
            .paper
            .orders()
            .find(|o| o.coin == coin)
            .cloned()
            .expect("a passive order rests");
        assert!(!order.is_buy && order.reduce_only, "{order:?}");
        assert_eq!(order.sz, expected, "a share of the position, not all of it");
        // a second exit on the market waits for the first
        assert_eq!(
            exit(&mut core, &coin, 0.5).unwrap_err(),
            "a passive close is already working on this market: cancel it first"
        );
    }
}

#[test]
fn the_whole_position_is_the_default_and_a_fraction_outside_the_range_is_refused() {
    let (mut core, mut rx, coin) = long_of(Decimal::from(20));
    let held = core.position_of(&coin);
    for bad in [0.0, -0.1, 1.5, f64::NAN] {
        assert_eq!(
            exit(&mut core, &coin, bad).unwrap_err(),
            "close between 1% and 100% of the position",
            "{bad}"
        );
    }
    // the request without a fraction is the whole position
    let params: ChaseExitParams = serde_json::from_value(json!({ "coin": coin })).unwrap();
    assert_eq!(params.fraction, 1.0);
    let answer = core.on_api(ApiRequest::ChaseExit(params)).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(answer["size"], px::wire(held));
}

#[test]
fn a_share_under_the_ten_dollar_minimum_is_refused_in_words_and_the_whole_is_not() {
    // 3 units at 10 is $30: a quarter is $7.50, which Hyperliquid would not take as a resting reduce-only order
    let (mut core, _rx, coin) = long_of(Decimal::from(3));
    let held = core.position_of(&coin);
    assert!(
        held < Decimal::from(4) && held >= Decimal::from(1),
        "{held}"
    );
    let refused = exit(&mut core, &coin, 0.25).unwrap_err();
    assert!(
        refused.starts_with("25% of this position is $"),
        "{refused}"
    );
    assert!(
        refused.contains("Hyperliquid refuses a partial close under $10"),
        "{refused}"
    );
    assert!(refused.contains("close 100% at market"), "{refused}");
    assert!(core.paper.orders().next().is_none(), "nothing was sent");
    // a whole position that fell under the minimum cannot rest as a passive order either, and the words say what to do
    let (mut small, _rx2, coin2) = long_of(Decimal::from(1));
    small.on_ws(WsEvent::Book(synthetic_book(&coin2, 5.0, 3)));
    let whole = exit(&mut small, &coin2, 1.0).unwrap_err();
    assert!(
        whole.contains("a maker order under $10 cannot rest on Hyperliquid"),
        "{whole}"
    );
    assert!(whole.contains("close 100% at market"), "{whole}");
}
