// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Funding on the desk core, offline: the paper exchange's hourly settlement, the split between a
//! pair and the account, the reads of `userFunding` (pages, the rate guard, reconnects, the
//! cross-check against `cumFunding`), and one journal line per payment whichever way and however
//! often it arrives, across a restart and a rotation. A randomized run at the end holds the pair
//! cards against the journal.

use super::*;
use crate::journal::{read as read_journal, Journal, JOURNAL_LIMIT};
use crate::standing::StandingStore;
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::hip3::{FeeRates, Market, MarketKind};
use hl_core::ws::Trade;
use hl_engines::maker_chase::RepriceMode;
use hl_engines::pairs_engine::{CloseMode, PairConfig, LEG_B_HEDGE};
use rust_decimal::RoundingStrategy;
use serde::Deserialize;
use std::path::{Path, PathBuf};

const HOUR: u64 = 3_600_000;
const JOURNAL: &str = "kerf-journal-test.jsonl";

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-funding-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn payment(time: u64, coin: &str, usdc: &str, szi: &str, rate: &str) -> FundingPayment {
    FundingPayment {
        time,
        coin: coin.to_string(),
        usdc: dec(usdc),
        szi: dec(szi),
        funding_rate: dec(rate),
    }
}

/// A funding line as the file holds it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
struct WrittenLine {
    t_ms: u64,
    coin: String,
    usdc: f64,
    #[serde(default)]
    shares: Vec<FundingShareLine>,
}

/// The funding lines of the journal in `dir` as written, copies included, oldest file first.
fn written_lines(dir: &Path) -> Vec<WrittenLine> {
    let mut lines = Vec::new();
    for name in [format!("{JOURNAL}.1"), JOURNAL.to_string()] {
        let Ok(text) = std::fs::read_to_string(dir.join(name)) else {
            continue;
        };
        for line in text.lines().filter(|l| l.starts_with(r#"{"k":"funding""#)) {
            lines.push(serde_json::from_str(line).unwrap());
        }
    }
    lines
}

/// A LIVE-mode core with no network behind it: its journal and standing store in `dir`, its
/// session started three hours ago so the payments of the last hours are its own.
fn live_core(dir: &Path, journal_limit: u64) -> Core {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    core.user = Some(Wallet::random().address());
    core.started_ms = now_ms() - 3 * HOUR;
    core.journal = Some(Journal::open(dir.join(JOURNAL), journal_limit));
    core.standing = StandingStore::open(dir.join("kerf-standing.json"));
    core
}

fn user_of(core: &Core) -> String {
    core.user.unwrap().to_hex()
}

/// Answers a `userFunding` request from `rows` as the exchange does: both ends inclusive, oldest
/// first, 500 rows at most.
fn serve(rows: &[FundingPayment], request: &Value) -> Vec<FundingPayment> {
    let (from, to) = (
        request["startTime"].as_u64().unwrap(),
        request["endTime"].as_u64().unwrap(),
    );
    rows.iter()
        .filter(|p| p.time >= from && p.time <= to)
        .take(hl_core::funding::USER_FUNDING_PAGE)
        .cloned()
        .collect()
}

/// Answers every page the core asks for from `rows`, moving `now` on while it waits. Returns
/// the requests sent.
fn read_all_pages(core: &mut Core, rows: &[FundingPayment], now: &mut u64) -> Vec<Value> {
    let user = user_of(core);
    let mut sent = Vec::new();
    for _ in 0..400 {
        match core.funding_next_request(&user, *now) {
            Some(request) => {
                let page = serve(rows, &request);
                sent.push(request);
                core.on_funding_page(Ok(page));
            }
            None if core.funding.is_reading() || core.funding.wanted_from().is_some() => {
                *now += 1_000;
            }
            None => return sent,
        }
    }
    panic!("the read never ended: {sent:?}");
}

/// An IOC of the account (no task) through the synthetic book.
fn take(core: &mut Core, coin: &str, is_buy: bool, sz: &str) {
    let market = core.universe.get(coin).unwrap();
    let (asset, mid) = (market.asset_id, market.ctx.unwrap().mid_px.unwrap());
    let px = if is_buy { mid * 1.05 } else { mid * 0.95 };
    let req_id = core.next_manual_req();
    let cmd = ExecCmd::Place {
        req_id,
        coin: coin.into(),
        asset,
        is_buy,
        px: dec(&format!("{px:.2}")),
        sz: dec(sz),
        tif: Tif::Ioc,
        reduce_only: false,
        cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
    };
    core.exec(Owner::Manual, cmd);
}

fn set_funding(core: &mut Core, coin: &str, rate: f64) {
    let mut ctx = core.universe.get(coin).unwrap().ctx.unwrap();
    ctx.funding = rate;
    core.ctxs.insert(coin.to_string(), ctx);
}

fn realized_of(core: &Core, coin: &str) -> f64 {
    core.positions_view()
        .iter()
        .find(|p| p.coin == coin)
        .and_then(|p| p.realized)
        .unwrap()
}

/// Paper: every open perp position is paid at each hour boundary (UTC), `size x oracle x rate`
/// at its own market's rate (a HIP-3 market has its own), each hour once - also after the clock
/// jumped several hours, and not again when it steps back. Every payment moves the position's
/// realized PnL by exactly its signed amount.
#[test]
fn paper_pays_each_hour_once() {
    let dir = temp_dir("paper-hours");
    let (mut core, mut rx, _ui) = offline_core(4);
    core.journal = Some(Journal::open(dir.join(JOURNAL), JOURNAL_LIMIT));
    for (coin, mid) in [("SOAK0", 10.0), ("xyz:SOAK1", 17.3)] {
        core.on_ws(WsEvent::Book(synthetic_book(coin, mid, 3)));
    }
    take(&mut core, "SOAK0", true, "2");
    take(&mut core, "xyz:SOAK1", false, "3");
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position("SOAK0"), dec("2"));
    assert_eq!(core.paper.position("xyz:SOAK1"), dec("-3"));
    set_funding(&mut core, "SOAK0", 0.0000125);
    set_funding(&mut core, "xyz:SOAK1", -0.0003);

    let h0 = now_ms() / HOUR;
    // the hour the session runs in is not paid for the time before it
    core.funding_second(h0 * HOUR + 1_000);
    core.funding_second((h0 + 1) * HOUR - 1);
    assert!(core.funding.session.is_empty());
    let (long_before, short_before) =
        (realized_of(&core, "SOAK0"), realized_of(&core, "xyz:SOAK1"));
    core.funding_second((h0 + 1) * HOUR);
    core.funding_second((h0 + 1) * HOUR + 30_000);
    let booked: Vec<(u64, &str, f64)> = core
        .funding
        .session
        .iter()
        .map(|f| (f.t_ms, f.coin.as_str(), f.usdc))
        .collect();
    // a long pays a positive rate; a short pays a negative one
    assert_eq!(
        booked,
        [
            ((h0 + 1) * HOUR, "SOAK0", -0.00025),
            ((h0 + 1) * HOUR, "xyz:SOAK1", -0.01557),
        ]
    );
    assert!((realized_of(&core, "SOAK0") - long_before + 0.00025).abs() < 1e-12);
    assert!((realized_of(&core, "xyz:SOAK1") - short_before + 0.01557).abs() < 1e-12);

    // the machine slept three hours: each of them is paid once, oldest first
    core.funding_second((h0 + 4) * HOUR + 7);
    let times: Vec<u64> = core
        .funding
        .session
        .iter()
        .skip(2)
        .map(|f| f.t_ms)
        .collect();
    assert_eq!(times, [2, 2, 3, 3, 4, 4].map(|h| (h0 + h) * HOUR));
    // the clock steps back, then forward again: nothing twice
    core.funding_second((h0 + 2) * HOUR + 5);
    core.funding_second((h0 + 4) * HOUR + 900);
    assert_eq!(core.funding.session.len(), 8);
    // the rate turns negative: the long receives
    set_funding(&mut core, "SOAK0", -0.0001);
    let before = realized_of(&core, "SOAK0");
    core.funding_second((h0 + 5) * HOUR);
    let last = core
        .funding
        .session
        .iter()
        .rev()
        .find(|f| f.coin == "SOAK0")
        .unwrap();
    assert_eq!((last.t_ms, last.usdc), ((h0 + 5) * HOUR, 0.002));
    assert!((realized_of(&core, "SOAK0") - before - 0.002).abs() < 1e-12);

    // the journal holds each payment once, signed as the position's PnL moved
    let journal = read_journal(&dir.join(JOURNAL), JOURNAL_LIMIT);
    assert_eq!((journal.funding.len(), written_lines(&dir).len()), (10, 10));
    let paid: f64 = journal
        .funding
        .iter()
        .filter(|f| f.coin == "SOAK0")
        .map(|f| f.usdc)
        .sum();
    let position = &core.paper.positions()["SOAK0"];
    assert!(
        (position.funding - paid).abs() < 1e-12,
        "{} vs {paid}",
        position.funding
    );
    assert!(
        journal.funding.iter().all(|f| f.shares.is_empty()),
        "no pair holds these"
    );

    // a clock set far ahead settles a week of hours, not one per hour of the difference
    core.funding_second((h0 + 5 + 10_000) * HOUR);
    assert_eq!(core.funding.session.len(), 10 + 2 * 168);
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "funding" && e.detail.starts_with("336 funding payments booked")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The spot pair `@1` trading SOAK0's token, linked to the SOAK0 perp for Cash & Carry.
fn add_spot_pair(core: &mut Core) {
    let spot = Market {
        coin: "@1".into(),
        kind: MarketKind::Spot,
        name: "SOAK0/USDC".into(),
        base: "SOAK0".into(),
        quote: "USDC".into(),
        base_full_name: None,
        carry_perp: None,
        dex: hl_core::spot::SPOT_DEX.into(),
        dex_index: 0,
        index_in_meta: 1,
        asset_id: 10_001,
        sz_decimals: 2,
        max_leverage: 1,
        is_hip3: false,
        only_isolated: false,
        margin_mode: None,
        is_delisted: false,
        growth_mode: false,
        deployer_fee_scale: 0.0,
        collateral_token: 0,
        fees: FeeRates {
            taker: 0.0007,
            maker: 0.0004,
        },
        ctx: Some(AssetCtx::spot(10.02, Some(10.02), 2_000_000.0, 10.0)),
        oi_cap_usd: None,
    };
    core.universe.add_spot(vec![spot]);
    core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("SOAK0", 10.0, 3)));
}

fn turn(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, rounds: usize) {
    for _ in 0..rounds {
        pump(core, rx);
        for coin in ["@1", "SOAK0"] {
            core.book_rx.insert(coin.to_string(), now_ms());
        }
        core.on_tick();
    }
    pump(core, rx);
}

/// Paper Cash & Carry next to a manual short on the same perp: the payment on the whole short is
/// split by the legs at the hour, the card shows the pair's part (and keeps it once the pair is
/// closed), the journal line names the pair with its share, and what is left is the account's.
#[test]
fn paper_carry_card_matches_journal() {
    let dir = temp_dir("paper-carry");
    let (mut core, mut rx, _ui) = offline_core(4);
    core.journal = Some(Journal::open(dir.join(JOURNAL), JOURNAL_LIMIT));
    add_spot_pair(&mut core);
    let params = PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: "@1".into(),
        leg_b: "SOAK0".into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 30.0,
        offset_ticks: 0,
        max_chase_bps: 500.0,
        slice_usd: None,
        close_mode: Some(CloseMode::Taker),
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Carry,
    };
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    turn(&mut core, &mut rx, 1);
    let bid = core
        .paper
        .orders()
        .find(|o| o.coin == "@1")
        .map(|o| o.px)
        .unwrap();
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: "@1".into(),
        side: "A".into(),
        px: bid - Decimal::new(5, 2),
        sz: Decimal::from(50),
        time: now_ms(),
        tid: 7,
        users: None,
    }]));
    turn(&mut core, &mut rx, 5);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    let leg = dec(&core.pairs[&id].snapshot().leg_b.position);
    assert!(leg < Decimal::ZERO);
    take(&mut core, "SOAK0", false, "5");
    pump(&mut core, &mut rx);
    let whole = core.paper.position("SOAK0");
    assert_eq!(whole, leg - dec("5"));
    set_funding(&mut core, "SOAK0", 0.0000125);

    let h0 = now_ms() / HOUR;
    core.funding_second((h0 + 1) * HOUR);
    let line = core
        .funding
        .session
        .back()
        .cloned()
        .expect("the hour is paid");
    let usdc = (-whole * dec("10") * dec("0.0000125")).round_dp(6);
    let share =
        (usdc * leg / whole).round_dp_with_strategy(6, RoundingStrategy::MidpointAwayFromZero);
    assert!(usdc > Decimal::ZERO, "the shorts receive a positive rate");
    assert_eq!(line.usdc, to_f64(usdc));
    assert_eq!(line.shares.len(), 1);
    let part = &line.shares[0];
    assert_eq!(
        (part.owner.clone(), part.kind, part.szi, part.usdc),
        (
            format!("engine#{id}"),
            TaskKind::Carry,
            to_f64(leg),
            to_f64(share)
        )
    );
    assert!((part.share - to_f64(share) / to_f64(usdc)).abs() < 1e-12);
    let (account_szi, account_usdc) = line.account_part();
    assert!((account_szi + 5.0).abs() < 1e-9, "{account_szi}");
    assert!((account_usdc - to_f64(usdc - share)).abs() < 1e-12);
    let card = core.pairs[&id].snapshot();
    assert_eq!(
        (
            card.funding_usd,
            card.leg_b.funding_usd,
            card.leg_a.funding_usd
        ),
        (to_f64(share), to_f64(share), 0.0)
    );
    assert_eq!(
        (card.funding_payments, card.last_funding_ms),
        (1, Some((h0 + 1) * HOUR))
    );
    assert!(card.held_since_ms.is_some());

    // the carry is unwound; the next hour pays the manual short alone
    core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Taker),
    })
    .unwrap();
    turn(&mut core, &mut rx, 8);
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
    assert_eq!(core.paper.position("SOAK0"), dec("-5"));
    core.funding_second((h0 + 2) * HOUR);
    let after = core.funding.session.back().cloned().unwrap();
    assert_eq!(
        (after.t_ms, after.szi, after.usdc),
        ((h0 + 2) * HOUR, -5.0, 0.000625)
    );
    assert!(
        after.shares.is_empty(),
        "a payment after the close is not the pair's"
    );
    let closed = core.pairs[&id].snapshot();
    assert_eq!(
        (closed.funding_usd, closed.funding_payments),
        (card.funding_usd, 1),
        "a finished pair keeps its numbers"
    );

    // the journal agrees with the card, and the session export's rows add up to the payments
    let journal = read_journal(&dir.join(JOURNAL), JOURNAL_LIMIT);
    let owned: f64 = journal
        .funding
        .iter()
        .flat_map(|f| &f.shares)
        .filter(|s| s.owner == format!("engine#{id}"))
        .map(|s| s.usdc)
        .sum();
    assert_eq!(owned, closed.funding_usd);
    let csv = fills_csv(&core.fill_journal, &core.funding.session);
    let funding_rows: Vec<&str> = csv.lines().filter(|l| l.contains(",FUNDING,")).collect();
    assert_eq!(funding_rows.len(), 3, "{csv}");
    let summed: f64 = funding_rows
        .iter()
        .map(|row| row.split(',').nth(16).unwrap().parse::<f64>().unwrap())
        .sum();
    assert!((summed - (line.usdc + after.usdc)).abs() < 1e-9, "{csv}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// One payment through every way it reaches a LIVE desk - the push, the snapshot after a
/// reconnect, the page of a read - is one journal line. A restart on the same journal (rotated
/// meanwhile) books nothing twice and reads what it missed while it was down.
/// This machine's clock is five minutes ahead of the exchange's. A funding payment of the session's first minutes
/// carries the exchange's time, earlier than the session's start by this clock: it was history and was never booked.
/// And a payment that comes before the clock has been read waits for the reading.
#[test]
fn a_clock_that_is_ahead_does_not_make_this_sessions_funding_history() {
    let push = |core: &mut Core, fundings: Vec<FundingPayment>| {
        core.on_ws(WsEvent::UserFundings {
            is_snapshot: false,
            fundings,
        });
    };
    let booked =
        |dir: &Path| -> Vec<u64> { written_lines(dir).into_iter().map(|l| l.t_ms).collect() };
    let dir = temp_dir("clock");
    let mut core = live_core(&dir, 1 << 20);
    core.clock_skew_ms = Some(300_000);
    let started_there = core.started_ms - 300_000;
    let now = now_ms();
    let before = payment(started_there - 60_000, "SOAK0", "0.02", "-1", "0.0000125");
    let in_it = payment(started_there + 60_000, "SOAK0", "0.01", "-1", "0.0000125");
    assert!(
        in_it.time < core.started_ms,
        "earlier than the start by this clock"
    );
    core.funding_second(now);
    push(&mut core, vec![before.clone(), in_it.clone()]);
    core.fills_watermark_ms = now;
    core.funding_second(now);
    assert_eq!(
        booked(&dir),
        [in_it.time],
        "the session's payment is booked; the one before the session is history"
    );
    // the reading of the clock is on its way: a payment that comes first waits for it
    let dir = temp_dir("clock-waits");
    let mut core = live_core(&dir, 1 << 20);
    core.clock_asked_ms = Some(now);
    let started_there = core.started_ms - 300_000;
    let in_it = payment(started_there + 60_000, "SOAK0", "0.01", "-1", "0.0000125");
    push(&mut core, vec![in_it.clone()]);
    core.funding_second(now);
    assert!(
        !core.funding.started,
        "not told apart by this machine's clock"
    );
    core.on_clock_skew(300_000, 20.0);
    core.fills_watermark_ms = now;
    core.funding_second(now);
    core.funding_second(now);
    assert_eq!(booked(&dir), [in_it.time]);
}

#[test]
fn every_source_books_a_payment_once() {
    let dir = temp_dir("sources");
    // two payments and the version line fit a file: the journal rotates on the way
    let mut core = live_core(&dir, 340);
    let mut now = now_ms();
    let h = now / HOUR;
    let p1 = payment((h - 2) * HOUR + 24, "SOAK0", "0.01", "-1", "0.0000125");
    let p2 = payment((h - 1) * HOUR + 31, "SOAK0", "-0.02", "-1", "-0.000025");
    let p3 = payment((h - 1) * HOUR + 31, "xyz:SOAK1", "0.03", "-2", "0.0000125");
    let p4 = payment(now - 60_000, "SOAK2", "-0.04", "3", "0.0000125");
    let push = |core: &mut Core, is_snapshot: bool, fundings: &[&FundingPayment]| {
        core.on_ws(WsEvent::UserFundings {
            is_snapshot,
            fundings: fundings.iter().map(|p| (*p).clone()).collect(),
        });
    };
    core.funding_second(now);
    push(&mut core, false, &[&p1]);
    // the fill stream has not passed the hour yet: the payment waits, counted already
    assert_eq!((core.funding.pending(), written_lines(&dir).len()), (1, 0));
    core.fills_watermark_ms = now;
    core.funding_second(now);
    assert_eq!(written_lines(&dir).len(), 1);
    push(&mut core, true, &[&p1, &p2]);
    push(&mut core, false, &[&p2]);
    // the read the start asked for overlaps the stream
    let history = [p1.clone(), p2.clone(), p3.clone()];
    let requests = read_all_pages(&mut core, &history, &mut now);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["startTime"], json!(core.started_ms));
    push(&mut core, false, &[&p4]);
    core.funding_second(now);
    let keys: Vec<(u64, String)> = written_lines(&dir)
        .into_iter()
        .map(|l| (l.t_ms, l.coin))
        .collect();
    assert_eq!(
        keys,
        [&p1, &p2, &p3, &p4].map(|p| (p.time, p.coin.clone())),
        "each payment once, in the order booked"
    );
    assert!(
        dir.join(format!("{JOURNAL}.1")).exists(),
        "the journal rotated"
    );
    let through = core.funding.through_ms();
    core.funding_flush();
    drop(core);

    // a payment settled while the desk was down
    let p5 = payment(now_ms() - 20_000, "SOAK0", "0.05", "-1", "0.0000125");
    let mut core = live_core(&dir, 300);
    let mut now = now_ms();
    core.fills_watermark_ms = now;
    core.funding_second(now);
    // a restart reads from where the last session's reads were complete, with the overlap
    assert_eq!(core.funding.wanted_from(), Some(through - 10 * 60_000));
    push(&mut core, true, &[&p1, &p2, &p3, &p4, &p5]);
    let all = [p1.clone(), p2.clone(), p3.clone(), p4.clone(), p5.clone()];
    read_all_pages(&mut core, &all, &mut now);
    core.funding_second(now);
    let lines = written_lines(&dir);
    assert_eq!(
        lines.last().map(|l| (l.t_ms, l.coin.as_str())),
        Some((p5.time, "SOAK0"))
    );
    let mut keys: Vec<(u64, String)> = lines.iter().map(|l| (l.t_ms, l.coin.clone())).collect();
    keys.sort();
    keys.dedup();
    assert_eq!(keys.len(), lines.len(), "no payment twice: {lines:?}");
    assert_eq!(
        read_journal(&dir.join(JOURNAL), 300).funding.len(),
        lines.len()
    );
    // the sign as the exchange sent it, in the journal and in the session export
    assert_eq!(lines.last().unwrap().usdc, 0.05);
    assert_eq!(core.funding.session.back().map(|f| f.usdc), Some(0.05));
    assert_eq!(
        core.funding.session.len(),
        1,
        "the restarted session booked one payment"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// More than 500 rows with a page boundary inside one timestamp: the second page is asked from
/// that timestamp again and every row is booked once. Pages wait while the request budget is low
/// or the exchange pushes back.
#[test]
fn reads_page_inclusively_behind_the_guard() {
    let dir = temp_dir("paging");
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    core.fills_watermark_ms = u64::MAX;
    let mut now = now_ms();
    let h = now / HOUR;
    let row = |time: u64, i: usize| payment(time, &format!("C{i}"), "0.000125", "-1", "0.0000125");
    let (t1, t2, t3) = ((h - 2) * HOUR + 24, (h - 1) * HOUR + 47, now - 1_000);
    let mut rows: Vec<FundingPayment> = (0..300).map(|i| row(t1, i)).collect();
    rows.extend((0..400).map(|i| row(t2, i)));
    rows.extend((0..50).map(|i| row(t3, i)));
    core.funding_second(now);
    let user = user_of(&core);
    // the budget is spent: nothing goes out, the read waits its turn
    core.limiter.set_budget(10_000, 10_000);
    assert_eq!(core.funding_next_request(&user, now), None);
    assert!(core.funding.is_reading());
    core.limiter.set_budget(0, 10_000);
    assert_eq!(
        core.funding_next_request(&user, now + 1_000),
        None,
        "not before its retry"
    );
    now += 5_000;
    let first = core
        .funding_next_request(&user, now)
        .expect("the first page");
    assert_eq!(first["type"], "userFunding");
    assert_eq!(first["startTime"], json!(core.started_ms));
    core.on_funding_page(Ok(serve(&rows, &first)));
    // pushed back by the exchange: the next page waits too
    core.limiter.on_rate_limited(now);
    assert_eq!(core.funding_next_request(&user, now + 400), None);
    now += 70_000;
    let second = core
        .funding_next_request(&user, now)
        .expect("the second page");
    assert_eq!(
        second["startTime"],
        json!(t2),
        "asked from the boundary's timestamp again"
    );
    core.on_funding_page(Ok(serve(&rows, &second)));
    assert_eq!(core.funding_next_request(&user, now + 1_000), None);
    assert!(!core.funding.is_reading());
    let lines = written_lines(&dir);
    assert_eq!(lines.len(), rows.len(), "every row once");
    let mut keys: Vec<(u64, String)> = lines.iter().map(|l| (l.t_ms, l.coin.clone())).collect();
    keys.sort();
    keys.dedup();
    assert_eq!(keys.len(), rows.len());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A read that fails ends where it stands and is asked again after a pause that doubles; the
/// user is told once several reads in a row failed.
#[test]
fn failed_reads_back_off_and_alert() {
    let dir = temp_dir("failed");
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    let t = now_ms();
    core.funding_second(t);
    let user = user_of(&core);
    let request = core
        .funding_next_request(&user, t)
        .expect("the start's read");
    core.on_funding_page(Err("timed out".into()));
    assert!(!core.funding.is_reading());
    assert_eq!(core.funding.wanted_from(), Some(core.started_ms));
    assert_eq!(
        core.funding_next_request(&user, t + 3_000),
        None,
        "not at once"
    );
    let again = core
        .funding_next_request(&user, t + 10_000)
        .expect("retried");
    assert_eq!(again["startTime"], request["startTime"]);
    let alerts = |core: &Core| {
        core.alerts
            .iter()
            .filter(|a| a.message.contains("could not be read from Hyperliquid"))
            .count()
    };
    assert_eq!(alerts(&core), 0);
    core.on_funding_page(Err("502".into()));
    for _ in 0..3 {
        let later = now_ms() + 600_000;
        assert!(core.funding_next_request(&user, later).is_some());
        core.on_funding_page(Err("502".into()));
    }
    assert_eq!(alerts(&core), 1, "told once");
    // a read that succeeds starts the count over
    let later = now_ms() + 1_200_000;
    assert!(core.funding_next_request(&user, later).is_some());
    core.on_funding_page(Ok(Vec::new()));
    assert!(!core.funding.is_reading() && core.funding.wanted_from().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A reconnect asks for one read of what the socket missed (the first connection does not: the
/// start has asked already), and so does each hour a little after it was settled.
#[test]
fn reconnect_and_each_hour_ask_for_a_read() {
    let dir = temp_dir("schedule");
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    core.offline = false;
    core.ws_connected = true;
    core.connected_ms = 1_000;
    core.funding_start();
    assert_eq!(core.funding.wanted_from(), Some(core.started_ms));
    core.funding.wanted_from = None;
    let now = now_ms();
    core.funding_schedule_reads(now);
    core.funding_schedule_reads(now + 1_000);
    assert_eq!(core.funding.wanted_from(), None, "the first connection");
    core.connected_ms = 2_000;
    core.funding_schedule_reads(now + 2_000);
    let start = (core.funding.through_ms() - 10 * 60_000).max(core.funding.ledger.floor_ms());
    assert_eq!(core.funding.wanted_from(), Some(start));
    core.funding.wanted_from = None;
    core.funding_schedule_reads(now + 3_000);
    assert_eq!(core.funding.wanted_from(), None, "one read per reconnect");
    let hourly = (now / HOUR + 1) * HOUR + 75_000;
    core.funding_schedule_reads(hourly - 1);
    assert_eq!(core.funding.wanted_from(), None);
    core.funding_schedule_reads(hourly);
    assert!(core.funding.wanted_from().is_some(), "the hour's read");
    core.funding.wanted_from = None;
    core.funding_schedule_reads(hourly + 60_000);
    assert_eq!(core.funding.wanted_from(), None, "once an hour");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The schedule looks at the socket once a second. A socket that dropped and came back before its first
/// look at the first connection is a reconnect, not the first connection: the payments of the gap are
/// read all the same (this is the race that made `many_rows_read_in_pages_once` fail one run in
/// twenty on a loaded machine: its drill came within the second of the desk's start).
#[test]
fn a_reconnect_before_the_first_look_at_the_socket_still_asks_for_a_read() {
    let dir = temp_dir("first-look");
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    core.offline = false;
    core.funding_start();
    core.funding.wanted_from = None;
    let now = now_ms();
    // the first connection comes and goes before a tick has seen it, then a second one comes
    core.ws_connected = true;
    core.connected_ms = 1_000;
    core.ws_reconnects = 1;
    core.connected_ms = 2_000;
    core.funding_schedule_reads(now);
    assert!(
        core.funding.wanted_from().is_some(),
        "the gap is read: its pushes are gone"
    );
    // a desk that never dropped has only its first connection, and the start's read covers that
    let mut calm = live_core(&dir, JOURNAL_LIMIT);
    calm.offline = false;
    calm.funding_start();
    calm.funding.wanted_from = None;
    calm.ws_connected = true;
    calm.connected_ms = 1_000;
    calm.funding_schedule_reads(now);
    assert_eq!(
        calm.funding.wanted_from(),
        None,
        "the first connection, no reconnect"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

fn cum_read(coin: &str, since_open: &str, state_ms: u64) -> CumFundingRead {
    // as `clearinghouseState` has it: what the position paid, so a short that received has a
    // negative `sinceOpen`
    let position = json!({
        "coin": coin,
        "szi": "-1.0",
        "cumFunding": { "allTime": since_open, "sinceOpen": since_open, "sinceChange": since_open },
    });
    CumFundingRead {
        requested_ms: state_ms,
        read_dexs: vec![String::new()],
        state_ms: HashMap::from([(String::new(), state_ms)]),
        positions: cum_funding_of(&position).into_iter().collect(),
    }
}

/// `cumFunding.sinceOpen` moving by what was booked agrees; a move the desk has no payment for
/// asks for one re-read after the grace period, and a difference the complete re-read does not
/// explain is told to the user once.
#[test]
fn cross_check_rereads_then_alerts() {
    let dir = temp_dir("cross");
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    core.fills_watermark_ms = u64::MAX;
    let mut now = now_ms();
    core.funding_second(now);
    core.funding.wanted_from = None;
    let h = now / HOUR;
    // the short has received 1.00 since it opened
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.0", (h - 1) * HOUR + 5_000), now);
    core.on_ws(WsEvent::UserFundings {
        is_snapshot: false,
        fundings: vec![payment(h * HOUR + 31, "SOAK0", "0.25", "-1", "0.0000125")],
    });
    let anchor = h * HOUR + 4_000;
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.25", anchor), now);
    assert_eq!(core.funding.wanted_from(), None, "agrees");
    // 0.30 more that no stream brought
    let state = h * HOUR + 9_000;
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.55", state), now);
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.55", state + 1), now + 19_000);
    assert_eq!(core.funding.wanted_from(), None, "within the grace period");
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.55", state + 2), now + 20_000);
    assert_eq!(core.funding.wanted_from(), Some(anchor - 10 * 60_000));
    now += 20_000;
    let user = user_of(&core);
    let request = core.funding_next_request(&user, now).expect("the re-read");
    assert!(core
        .funding
        .reading
        .as_ref()
        .is_some_and(|r| r.for_cross_check));
    assert_eq!(request["startTime"], json!(anchor - 10 * 60_000));
    core.on_funding_page(Ok(Vec::new()));
    assert!(!core.funding.is_reading());
    let before = core.alerts.len();
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.55", state + 3), now + 30_000);
    let raised: Vec<&str> = core
        .alerts
        .iter()
        .skip(before)
        .map(|a| a.message.as_str())
        .collect();
    assert_eq!(raised.len(), 1, "{raised:?}");
    assert!(
        raised[0].contains("Funding of SOAK0")
            && raised[0].contains("booked +$0.0000")
            && raised[0].contains("moved by +$0.3000"),
        "{}",
        raised[0]
    );
    assert!(core
        .exec_log
        .iter()
        .any(|e| e.kind == "funding" && e.result == "differs"));
    // told once: the comparison goes on from the exchange's number
    core.funding_cross_check_at(&cum_read("SOAK0", "-1.55", state + 4), now + 60_000);
    assert_eq!(core.alerts.len(), before + 1);
    // a paper desk never compares: its payments are not the account's
    let (mut paper, _rx, _ui) = offline_core(4);
    paper.funding_second(now_ms());
    paper.funding_cross_check_at(&cum_read("SOAK0", "-9.0", state), now + 90_000);
    assert!(paper.funding.wanted_from().is_none());
    assert!(paper
        .alerts
        .iter()
        .all(|a| !a.message.contains("Funding of")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A spread of SOAK0 against SOAK2 that the randomized run feeds directly.
fn spread_pair(core: &Core, id: u32) -> PairsEngine {
    let cfg = PairConfig {
        kind: PairKind::Spread,
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        leg_a: "SOAK0".into(),
        leg_b: "SOAK2".into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        trigger_confirm_ms: 0,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        fee_a: FeeStamp::published(FeeTier::Standard),
        fee_b: FeeStamp::published(FeeTier::Standard),
        reprice_mode: RepriceMode::Modify,
        close_mode: CloseMode::Taker,
        maker_close_timeout_ms: 60_000,
        shield_enabled: false,
        funding_guard: None,
    };
    let (a, b) = (
        core.market_spec("SOAK0").unwrap(),
        core.market_spec("SOAK2").unwrap(),
    );
    PairsEngine::new(id, cfg, a, b, 10.0, 24.6, now_ms()).expect("a spread")
}

const FUZZ_COINS: [&str; 3] = ["SOAK0", "SOAK2", "xyz:SOAK1"];

#[derive(Default)]
struct ModelPair {
    legs: HashMap<&'static str, Vec<(u64, Decimal)>>,
    session: u32,
    released_ms: Option<u64>,
}

impl ModelPair {
    fn size_at(&self, coin: &str, time: u64) -> Decimal {
        if self.released_ms.is_some_and(|r| time >= r) {
            return Decimal::ZERO;
        }
        self.legs
            .get(coin)
            .into_iter()
            .flatten()
            .filter(|(at, _)| *at <= time)
            .map(|(_, c)| *c)
            .sum()
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    fn lots(&mut self, max: u64) -> Decimal {
        let lots = Decimal::new(self.below(max) as i64 + 1, 2);
        if self.chance(50) {
            lots
        } else {
            -lots
        }
    }
}

/// The model exchange of the randomized run: the account's positions and every payment.
struct Model {
    rng: Rng,
    /// the exchange's clock, ahead of this machine's (a page waits for the latter)
    now: u64,
    session: u32,
    pairs: HashMap<u32, ModelPair>,
    next_id: u32,
    outside: HashMap<&'static str, Decimal>,
    settled: Vec<FundingPayment>,
    /// payments settled from here on must end up in the journal
    book_from: u64,
    tid: u64,
    /// journal lines checked so far
    checked: usize,
    shared: usize,
    seed: u64,
}

impl Model {
    fn net(&self, coin: &str) -> Decimal {
        self.outside.get(coin).copied().unwrap_or_default()
            + self
                .pairs
                .values()
                .map(|p| p.size_at(coin, u64::MAX))
                .sum::<Decimal>()
    }

    fn fill(&mut self, coin: &str, change: Decimal, pair: Option<u32>) -> Fill {
        self.tid += 1;
        Fill {
            coin: coin.into(),
            oid: self.tid,
            cloid: pair.map(|id| make_cloid(id, LEG_B_HEDGE, self.tid)),
            tid: self.tid,
            px: dec("10"),
            sz: change.abs(),
            is_buy: change > Decimal::ZERO,
            fee: Some(0.0),
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms: self.now,
        }
    }

    /// One hour settled on every open position; its push is lost, sent once or twice.
    fn settle_hour(&mut self, core: &mut Core) {
        self.now = (self.now / HOUR + 1) * HOUR + self.rng.below(90);
        let mut fresh = Vec::new();
        for coin in FUZZ_COINS {
            let szi = self.net(coin);
            if szi.is_zero() {
                continue;
            }
            let rate = Decimal::new(self.rng.below(1_300) as i64 - 400, 8);
            let px = Decimal::new(self.rng.below(9_000_000) as i64 + 500, 2);
            fresh.push(FundingPayment {
                time: self.now,
                coin: coin.to_string(),
                usdc: (-szi * px * rate).round_dp(6),
                szi,
                funding_rate: rate,
            });
        }
        self.settled.extend(fresh.iter().cloned());
        if fresh.is_empty() || !self.rng.chance(80) {
            return;
        }
        if self.rng.chance(50) {
            fresh.reverse();
        }
        for _ in 0..1 + u32::from(self.rng.chance(25)) {
            core.on_ws(WsEvent::UserFundings {
                is_snapshot: false,
                fundings: fresh.clone(),
            });
        }
    }

    fn pair_fill(&mut self, core: &mut Core) {
        self.now += 1 + self.rng.below(120_000);
        let mut alive: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.session == self.session && p.released_ms.is_none())
            .map(|(id, _)| *id)
            .collect();
        alive.sort_unstable();
        if alive.is_empty() {
            return;
        }
        let id = alive[self.rng.below(alive.len() as u64) as usize];
        let coin = if self.rng.chance(50) {
            "SOAK0"
        } else {
            "SOAK2"
        };
        let held = self.pairs[&id].size_at(coin, u64::MAX);
        let change = if !held.is_zero() && self.rng.chance(30) {
            -held
        } else {
            self.rng.lots(400)
        };
        let now = self.now;
        if let Some(pair) = self.pairs.get_mut(&id) {
            pair.legs.entry(coin).or_default().push((now, change));
        }
        let fill = self.fill(coin, change, Some(id));
        core.funding_on_fill(&fill);
    }

    fn outside_fill(&mut self, core: &mut Core) {
        self.now += 1 + self.rng.below(60_000);
        let coin = FUZZ_COINS[self.rng.below(3) as usize];
        let held = self.outside.get(coin).copied().unwrap_or_default();
        let change = if !held.is_zero() && self.rng.chance(30) {
            -held
        } else {
            self.rng.lots(400)
        };
        *self.outside.entry(coin).or_default() += change;
        let fill = self.fill(coin, change, None);
        core.funding_on_fill(&fill);
    }

    /// The pairs of the session leave the desk: what they hold stays on the account.
    fn release(&mut self, ids: &[u32]) {
        let now = self.now;
        for id in ids {
            let Some(pair) = self.pairs.get_mut(id) else {
                continue;
            };
            if pair.released_ms.is_some() {
                continue;
            }
            for coin in FUZZ_COINS {
                let held = pair.size_at(coin, u64::MAX);
                *self.outside.entry(coin).or_default() += held;
            }
            pair.released_ms = Some(now);
        }
    }

    /// The journal's new lines against the model, then every card against the journal.
    fn check(&mut self, core: &Core, dir: &Path, written: &mut usize, step: usize) {
        let seed = self.seed;
        let lines = written_lines(dir);
        let mut keys: Vec<(u64, &str)> = lines.iter().map(|l| (l.t_ms, l.coin.as_str())).collect();
        keys.sort_unstable();
        let all = keys.len();
        keys.dedup();
        assert_eq!(
            keys.len(),
            all,
            "seed {seed} step {step}: a payment journaled twice"
        );
        for line in &lines[*written..] {
            let payment = self
                .settled
                .iter()
                .find(|p| p.time == line.t_ms && p.coin == line.coin)
                .unwrap_or_else(|| panic!("seed {seed} step {step}: {line:?} was never settled"));
            assert_eq!(
                line.usdc,
                to_f64(payment.usdc),
                "seed {seed} step {step}: the sign as sent"
            );
            let mut claims: Vec<(u32, Decimal)> = self
                .pairs
                .iter()
                .filter(|(_, p)| p.session == self.session)
                .map(|(id, p)| (*id, p.size_at(&payment.coin, payment.time)))
                .filter(|(_, size)| !size.is_zero())
                .collect();
            claims.sort_by_key(|(id, _)| *id);
            let want: Vec<(String, f64)> = hl_engines::funding::attribute(payment, &claims)
                .into_iter()
                .map(|s| (format!("engine#{}", s.pair), to_f64(s.usdc)))
                .collect();
            let got: Vec<(String, f64)> = line
                .shares
                .iter()
                .map(|s| (s.owner.clone(), s.usdc))
                .collect();
            assert_eq!(got, want, "seed {seed} step {step}: shares of {payment:?}");
            self.checked += 1;
            self.shared += usize::from(!got.is_empty());
        }
        *written = lines.len();
        for (id, pair) in &core.pairs {
            let owner = format!("engine#{id}");
            let journaled: f64 = lines
                .iter()
                .flat_map(|l| &l.shares)
                .filter(|s| s.owner == owner)
                .map(|s| s.usdc)
                .sum();
            assert!(
                (pair.funding_usd() - journaled).abs() < 1e-9,
                "seed {seed} step {step}: {owner} shows {} against {journaled} journaled",
                pair.funding_usd()
            );
        }
    }
}

/// The desk core against a model exchange: pair and outside fills on three perps, hourly
/// payments pushed (lost, doubled, reordered), snapshots, paged reads, pairs dismissed, restarts
/// on the same journal (after a clean stop or a crash). After every step: no payment journaled
/// twice, each new line split as the pairs of the session that booked it held the position at
/// the hour, every card's funding the sum of its shares in the journal. At the end every payment
/// settled since the first start is journaled.
fn fuzz_episode(seed: u64, steps: usize) -> (usize, usize) {
    let dir = temp_dir(&format!("fuzz-{seed:x}"));
    let start = now_ms() + 2 * 86_400_000;
    let mut model = Model {
        rng: Rng(seed | 1),
        now: start,
        session: 1,
        pairs: HashMap::new(),
        next_id: 1,
        outside: HashMap::new(),
        settled: Vec::new(),
        book_from: start,
        tid: 0,
        checked: 0,
        shared: 0,
        seed,
    };
    let mut written = 0usize;
    let mut core = live_core(&dir, JOURNAL_LIMIT);
    core.started_ms = start;
    core.funding_second(start);
    for step in 0..steps {
        match model.rng.below(100) {
            0..=17 => model.settle_hour(&mut core),
            18..=44 => model.pair_fill(&mut core),
            45..=54 => model.outside_fill(&mut core),
            55..=60 => {
                let id = model.next_id;
                model.next_id += 1;
                core.pairs.insert(id, spread_pair(&core, id));
                model.pairs.insert(
                    id,
                    ModelPair {
                        session: model.session,
                        ..ModelPair::default()
                    },
                );
            }
            61..=63 => {
                // dismissed: the desk lets go of it, the positions stay
                let mut ids: Vec<u32> = core.pairs.keys().copied().collect();
                ids.sort_unstable();
                if !ids.is_empty() {
                    let id = ids[model.rng.below(ids.len() as u64) as usize];
                    model.now += 1;
                    core.pairs.remove(&id);
                    model.release(&[id]);
                    core.funding_second(model.now);
                }
            }
            64..=70 => {
                let newest: Vec<FundingPayment> =
                    model.settled.iter().rev().take(100).cloned().collect();
                core.on_ws(WsEvent::UserFundings {
                    is_snapshot: true,
                    fundings: newest,
                });
            }
            71..=78 => {
                core.funding_want_read(core.funding.ledger.floor_ms());
                let rows = model.settled.clone();
                read_all_pages(&mut core, &rows, &mut model.now);
            }
            79..=81 => {
                // a stop books what waits with the fills on hand; a crash leaves it to the next
                // start's read
                if model.rng.chance(50) {
                    core.funding_flush();
                }
                model.check(&core, &dir, &mut written, step);
                let kept = !written_lines(&dir).is_empty()
                    || core
                        .standing
                        .get::<Standing>(STANDING_SECTION)
                        .is_some_and(|s| s.through_ms > 0);
                drop(core);
                let ids: Vec<u32> = model.pairs.keys().copied().collect();
                model.release(&ids);
                model.session += 1;
                if !kept {
                    // nothing was ever booked: the history before the new start is not its own
                    model.book_from = model.now;
                }
                core = live_core(&dir, JOURNAL_LIMIT);
                core.started_ms = model.now;
                core.fills_watermark_ms = model.now;
                core.funding_second(model.now);
                let rows = model.settled.clone();
                read_all_pages(&mut core, &rows, &mut model.now);
            }
            _ => model.now += 1 + model.rng.below(30_000),
        }
        core.fills_watermark_ms = model.now;
        core.funding_second(model.now);
        model.check(&core, &dir, &mut written, step);
    }
    // the stream catches up and one last read: nothing settled since the start is missing
    model.now += 1_000;
    core.funding_want_read(core.funding.ledger.floor_ms());
    let rows = model.settled.clone();
    read_all_pages(&mut core, &rows, &mut model.now);
    core.fills_watermark_ms = model.now;
    core.funding_second(model.now);
    model.check(&core, &dir, &mut written, steps);
    let journaled: HashSet<(u64, String)> = written_lines(&dir)
        .into_iter()
        .map(|l| (l.t_ms, l.coin))
        .collect();
    for payment in model.settled.iter().filter(|p| p.time >= model.book_from) {
        assert!(
            journaled.contains(&payment.key()),
            "seed {seed}: {payment:?} was never journaled"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
    (model.checked, model.shared)
}

/// One seed of 1,500 steps by default; `KERF_FUZZ_SEEDS=8 KERF_FUZZ_STEPS=20000` for a long run,
/// `KERF_FUZZ_FIRST=<n>` starting at its n-th seed (to split a long run over processes).
#[test]
fn funding_desk_fuzz() {
    let seeds: u64 = std::env::var("KERF_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let steps: usize = std::env::var("KERF_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1_500);
    let first: u64 = std::env::var("KERF_FUZZ_FIRST")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let (mut checked, mut shared) = (0, 0);
    for seed in first..first + seeds {
        let (c, s) = fuzz_episode(
            0xF0AD_1A6E ^ seed.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            steps,
        );
        checked += c;
        shared += s;
    }
    eprintln!(
        "funding desk fuzz: {seeds} seed(s) x {steps} steps, {checked} payments journaled and checked, {shared} split between pairs"
    );
    assert!(checked > 100 && shared > 20, "the run exercised too little");
}
