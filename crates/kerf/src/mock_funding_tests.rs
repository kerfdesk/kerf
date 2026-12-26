// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Funding on a LIVE desk against the mock exchange over real HTTP and WebSocket: a carry held
//! across several funding hours next to a position of another client on the same perp, a
//! reconnect in the middle, an hour settled during the unwind, a restart on the same journal,
//! then the journal's CSV against the account to the cent. The sign of every payment is checked
//! where it shows: the account's cash, the pair card, the journal, both CSV exports and the
//! journal summary.

use super::super::mock_exchange_tests::{carry_params, number, pair, wait_for, LiveDesk};
use super::*;
use crate::journal::{Range, JOURNAL_LIMIT};
use crate::mock_exchange::{MockExchange, FUNDING, PERP_COIN, SPOT_COIN};
use rust_decimal::RoundingStrategy;

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The desk up on the mock: markets discovered, the account read, both books followed.
async fn up(mock: &MockExchange, desk: &LiveDesk) {
    let (handle, exchange) = (&desk.handle, mock);
    wait_for("the account and the markets", || async move {
        let request = ApiRequest::CarryPreview {
            spot: SPOT_COIN.into(),
            perp: PERP_COIN.into(),
            usd: 100.0,
        };
        let funded = handle
            .request(request)
            .await
            .ok()
            .is_some_and(|p| p["funds_ok"] == true);
        (funded && exchange.coverage().info.contains_key("userRole")).then_some(())
    })
    .await;
    let wanted = vec![SPOT_COIN.to_string(), PERP_COIN.to_string()];
    for coin in [SPOT_COIN, PERP_COIN] {
        let wanted = wanted.clone();
        wait_for("a fresh book", || {
            let wanted = wanted.clone();
            async move {
                handle
                    .request(ApiRequest::Warm { coins: wanted })
                    .await
                    .ok()?;
                handle
                    .request(ApiRequest::Impact {
                        coin: coin.to_string(),
                        is_buy: true,
                        usd: 20.0,
                    })
                    .await
                    .ok()
            }
        })
        .await;
    }
}

/// Waits until the desk has every fill the exchange reported.
async fn fills_known(mock: &MockExchange, desk: &LiveDesk) {
    let want = mock.fills().len();
    desk.state_where("every fill on the desk", |s| {
        number(&s["session"]["fills"]) as usize == want
    })
    .await;
}

/// One hour settled by the exchange. The account's cash moves by exactly what each row says it
/// received: positive in, negative out. Returns that amount.
fn settle(mock: &MockExchange) -> Decimal {
    let (cash, rows) = (mock.perp_usdc(), mock.funding_payments().len());
    let paid = mock.pay_funding();
    let new = mock.funding_payments();
    assert_eq!(new.len(), rows + 1, "one perp is open");
    let received = new.last().unwrap().2;
    assert_eq!(received, -paid);
    assert_eq!(
        mock.perp_usdc() - cash,
        received,
        "the row's sign is the cash's"
    );
    received
}

async fn card_payments(desk: &LiveDesk, id: u64, payments: u64) -> Value {
    let state = desk
        .state_where("the payment on the card", |s| {
            pair(s, id)["funding_payments"] == payments
        })
        .await;
    pair(&state, id)
}

/// The funding lines of the journal once it holds `count` of them.
async fn journaled(desk_journal: &std::path::Path, count: usize) -> crate::journal::JournalData {
    wait_for("the payments in the journal", || {
        let data = crate::journal::read(desk_journal, JOURNAL_LIMIT);
        async move { (data.funding.len() >= count).then_some(data) }
    })
    .await
}

/// The CSV's cells by name, for the rows `keep` accepts.
fn csv_sum(csv: &str, column: &str, keep: impl Fn(&[&str]) -> bool) -> f64 {
    let mut lines = csv.lines().filter(|l| !l.is_empty());
    let header: Vec<&str> = lines.next().unwrap().split(',').collect();
    let at = header.iter().position(|c| *c == column).unwrap();
    lines
        .map(|l| l.split(',').collect::<Vec<&str>>())
        .filter(|row| keep(row))
        .map(|row| row[at].parse::<f64>().unwrap_or(0.0))
        .sum()
}

/// The CSV's sum against the account's change, to the cent. The mock rounds each fill's
/// `closedPnl` to six decimals as Hyperliquid does while its cash keeps the exact amount, so the
/// two may part by a millionth per fill; a hundredth of a cent is the bound.
fn to_the_cent(what: &str, csv_sum: f64, account: f64, csv: &str) {
    assert!(
        (csv_sum - account).abs() < 1e-4,
        "{what}: the CSV sums to {csv_sum}, the account moved by {account}:\n{csv}"
    );
}

/// A carry held across four funding hours next to another client's short of 1 on the same perp.
/// Two hours at a positive rate (both shorts receive), the second pushed twice; one at a negative
/// rate (both pay) while the socket is down; one at a positive rate in the middle of the unwind.
/// After the close the other short pays an hour at a negative rate, and one more while the desk
/// restarts on the same journal; then the other client buys its short back. Over the session:
/// `sum(realized) - sum(fees) + sum(funding)` of the journal CSV's perp rows is the change of
/// the perps account value to the cent, and the whole CSV is the change of the account's equity
/// (spot at cost) once the spot fee paid in the token is counted once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn carry_funding_reconciles_to_the_cent() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let agent_key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    let dir = desk.dir.clone();
    up(&mock, &desk).await;
    let equity =
        |mock: &MockExchange| mock.account_value() + mock.spot_total("USDC") + mock.spot_cost();
    let (value_0, equity_0) = (mock.account_value(), equity(&mock));

    let id = desk
        .handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect("the carry starts")["id"]
        .as_u64()
        .unwrap();
    desk.state_where("the carry open and hedged", |s| {
        let p = pair(s, id);
        p["state"] == "open" && p["leg_b"]["position"] == "-2.5"
    })
    .await;
    let before = mock.fills().len();
    mock.order_from_elsewhere(PERP_COIN, false, "39", "1");
    assert_eq!(mock.position(PERP_COIN), d("-3.5"));
    let outside: Vec<u64> = mock.fills()[before..].iter().map(|f| f.tid).collect();
    fills_known(&mock, &desk).await;

    // two hours at +0.00125%: the carry's 2.5 and the other 1 receive, the second hour twice
    let mut received = vec![settle(&mock)];
    let card = card_payments(&desk, id, 1).await;
    assert!(number(&card["funding_usd"]) > 0.0, "{card}");
    mock.duplicate_funding_pushes(true);
    received.push(settle(&mock));
    card_payments(&desk, id, 2).await;
    mock.duplicate_funding_pushes(false);

    // the rate turns negative; the next hour is settled while the socket is down
    mock.set_funding(PERP_COIN, "-0.0002");
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 2_000 })
        .await
        .unwrap();
    desk.state_where("the socket down", |s| s["ws"]["connected"] == false)
        .await;
    received.push(settle(&mock));
    let card = card_payments(&desk, id, 3).await;
    assert!(
        number(&card["funding_usd"]) < 0.0,
        "paid more than received: {card}"
    );

    // The unwind, the rate positive again. It buys the short back first with an IOC; the asks
    // within its limit hold 0.6, so the rest is bought on a retry, and the hour settled right
    // after the first buy-back finds 1.9 of the short open.
    mock.set_funding(PERP_COIN, FUNDING);
    desk.state_where("the positive rate on the card", |s| {
        let guard = &pair(s, id)["funding_guard"];
        number(&guard["net_apr_pct"]) > 0.0 && guard["below_since_ms"].is_null()
    })
    .await;
    let bids = [("40.010", "0.6"), ("40.005", "2"), ("40.000", "3")];
    mock.set_book(PERP_COIN, &bids, &[("40.030", "0.6"), ("41.000", "20")]);
    mock.pay_funding_after_perp_fills(1);
    let rows = mock.funding_payments().len();
    desk.handle
        .request(ApiRequest::PairClose {
            id: id as u32,
            mode: Some(CloseMode::Maker),
        })
        .await
        .unwrap();
    wait_for("an hour settled after the first buy-back", || {
        let settled = mock.funding_payments().len() > rows;
        async move { settled.then_some(()) }
    })
    .await;
    mock.set_book(
        PERP_COIN,
        &bids,
        &[
            ("40.030", "0.6"),
            ("40.035", "2"),
            ("40.040", "3"),
            ("40.045", "4"),
        ],
    );
    desk.state_where("the carry closed", |s| pair(s, id)["state"] == "closed")
        .await;
    wait_for("nothing of the carry open", || {
        let done = mock.open_orders() == 0 && mock.position(PERP_COIN) == d("-1");
        async move { done.then_some(()) }
    })
    .await;
    let payments = mock.funding_payments();
    assert_eq!(payments.len(), rows + 1, "settled during the unwind");
    received.push(payments.last().unwrap().2);
    let closed = card_payments(&desk, id, 4).await;
    // after the close, the other client's short alone, at a negative rate again
    mock.set_funding(PERP_COIN, "-0.0002");
    received.push(settle(&mock));
    fills_known(&mock, &desk).await;
    let data = journaled(&desk.journal, 5).await;
    assert_eq!(
        pair(&desk.state(), id)["funding_payments"],
        4,
        "an hour after the close is not the carry's"
    );

    // what the card shows is what the journal gave the pair
    let owner = format!("engine#{id}");
    let shares: f64 = data
        .funding
        .iter()
        .flat_map(|f| &f.shares)
        .filter(|s| s.owner == owner)
        .map(|s| s.usdc)
        .sum();
    assert!(
        (number(&closed["funding_usd"]) - shares).abs() < 1e-12,
        "{closed}"
    );
    assert!((number(&closed["leg_b"]["funding_usd"]) - shares).abs() < 1e-12);
    assert_eq!(
        closed["last_funding_ms"].as_u64(),
        Some(data.funding[3].t_ms)
    );

    // each line against the exchange: its amount and size, the pair's leg at the hour
    let fills = mock.fills();
    let leg_at = |time: u64| -> Decimal {
        fills
            .iter()
            .filter(|f| f.coin == PERP_COIN && f.time <= time && !outside.contains(&f.tid))
            .map(|f| if f.is_buy { f.sz } else { -f.sz })
            .sum()
    };
    let payments = mock.funding_payments();
    for (line, (time, coin, usdc, szi)) in data.funding.iter().zip(&payments) {
        assert_eq!((line.t_ms, line.coin.as_str()), (*time, coin.as_str()));
        assert_eq!((line.usdc, line.szi), (to_f64(*usdc), to_f64(*szi)));
        let leg = leg_at(*time);
        if leg.is_zero() {
            assert!(line.shares.is_empty(), "{line:?}");
            continue;
        }
        let share =
            (*usdc * leg / *szi).round_dp_with_strategy(6, RoundingStrategy::MidpointAwayFromZero);
        assert_eq!(line.shares.len(), 1, "{line:?}");
        assert_eq!(
            (
                line.shares[0].owner.as_str(),
                line.shares[0].szi,
                line.shares[0].usdc
            ),
            (owner.as_str(), to_f64(leg), to_f64(share)),
            "{line:?}"
        );
        assert_eq!(line.shares[0].kind, crate::journal::TaskKind::Carry);
    }
    let partial = leg_at(payments[3].0);
    assert!(
        partial > d("-2.5") && partial < Decimal::ZERO,
        "the fourth hour was settled in the middle of the unwind: {partial}"
    );
    // the signs: received at a positive rate, paid at a negative one
    let signs: Vec<bool> = received.iter().map(|r| *r > Decimal::ZERO).collect();
    assert_eq!(signs, [true, true, false, true, false], "{received:?}");
    let first_session: f64 = received.iter().map(|r| to_f64(*r)).sum();
    let session_csv = desk.handle.request(ApiRequest::SessionCsv).await.unwrap()["csv"]
        .as_str()
        .unwrap()
        .to_string();
    let session_funding = csv_sum(&session_csv, "funding_usd", |row| row[5] == "FUNDING");
    assert!(
        (session_funding - first_session).abs() < 1e-9,
        "{session_csv}"
    );

    // the restart: one more hour is settled while the desk is down
    desk.handle.shutdown().await;
    received.push(settle(&mock));
    let agent = Wallet::from_hex(&agent_key).unwrap();
    let desk = LiveDesk::start_in(&mock, user, agent, dir.clone());
    up(&mock, &desk).await;
    let data = journaled(&desk.journal, 6).await;
    let last = &data.funding[5];
    assert_eq!(
        (last.usdc, last.szi, last.shares.len()),
        (to_f64(received[5]), -1.0, 0),
        "read after the restart, the account's"
    );
    mock.order_from_elsewhere(PERP_COIN, true, "41", "1");
    assert!(mock.perp_positions().is_empty());
    let data = wait_for("every fill in the journal", || {
        let data = crate::journal::read(&desk.journal, JOURNAL_LIMIT);
        let all = data.fills.len() == mock.fills().len();
        async move { all.then_some(data) }
    })
    .await;
    // nothing booked twice by the reconnect, the doubled push or the restart
    assert_eq!(data.funding.len(), received.len());
    assert_eq!(
        crate::journal::read(&desk.journal, JOURNAL_LIMIT).skipped_lines,
        0
    );

    // the journal CSV against the account
    let csv = data.csv(0);
    let net = |keep: &dyn Fn(&[&str]) -> bool| {
        csv_sum(&csv, "realized_pnl_usd", keep) - csv_sum(&csv, "fee_usd", keep)
            + csv_sum(&csv, "funding_usd", keep)
    };
    let funding_total: f64 = received.iter().map(|r| to_f64(*r)).sum();
    assert!(
        (csv_sum(&csv, "funding_usd", |_| true) - funding_total).abs() < 1e-9,
        "{csv}"
    );
    // a flipped sign would move the sums by twice the funding: several cents
    assert!(
        funding_total < -0.01,
        "the run paid more than it received: {funding_total}"
    );
    let perp_change = to_f64(mock.account_value() - value_0);
    to_the_cent(
        "perp rows",
        net(&|row| row[2] == PERP_COIN),
        perp_change,
        &csv,
    );
    // a spot buy pays its fee in the token: the sale's realized PnL carries it already
    let in_kind = csv_sum(&csv, "fee_usd", |row| {
        row[2].starts_with("'@") && row[5] == "BUY"
    });
    let equity_change = to_f64(equity(&mock) - equity_0);
    to_the_cent("all rows", net(&|_| true) + in_kind, equity_change, &csv);
    // the journal summary (`/api/journal`) says the same
    let total = data.summary(Range::All, 0, 0).total;
    assert!((total.funding_usd - funding_total).abs() < 1e-9);
    to_the_cent("net PnL", total.net_pnl_usd, equity_change, &csv);
    let coverage = mock.coverage();
    assert!(
        coverage.info.contains_key("userFunding"),
        "{:?}",
        coverage.info
    );
    assert!(coverage.subscriptions.contains_key("userFundings"));
    assert!(coverage.unknown.is_empty(), "{:?}", coverage.unknown);
    let mut desk = desk;
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Hundreds of positions paid at once, the pushes lost: after a reconnect the snapshot and the
/// pages of `userFunding` (500 rows each, boundaries inside one timestamp) bring every row, each
/// booked once; pushes sent twice are booked once too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_rows_read_in_pages_once() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    up(&mock, &desk).await;
    mock.lose_funding_pushes(true);
    let cash = mock.perp_usdc();
    for _ in 0..3 {
        mock.pay_funding_in_bulk(300, "0.01");
    }
    assert_eq!(mock.perp_usdc() - cash, d("9"));
    let asked = mock
        .coverage()
        .info
        .get("userFunding")
        .copied()
        .unwrap_or(0);
    let subscribed = || {
        mock.coverage()
            .subscriptions
            .get("userFundings")
            .copied()
            .unwrap_or(0)
    };
    let before_reconnect = subscribed();
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 500 })
        .await
        .unwrap();
    let data = journaled(&desk.journal, 900).await;
    // 300 rows of each hour: the second page starts inside the second hour, the third inside
    // the third (the snapshot may have brought the newest rows before it)
    wait_for("the read's three pages", || {
        let read = mock
            .coverage()
            .info
            .get("userFunding")
            .copied()
            .unwrap_or(0)
            - asked;
        async move { (read >= 3).then_some(()) }
    })
    .await;
    // the next payments come as pushes: only once the stream is back after the reconnect (a push
    // before that reaches no one, and the desk would read it only at its next hourly read)
    wait_for("the funding stream subscribed again", || {
        let now = subscribed();
        async move { (now > before_reconnect).then_some(()) }
    })
    .await;
    mock.lose_funding_pushes(false);
    mock.duplicate_funding_pushes(true);
    mock.pay_funding_in_bulk(40, "-0.02");
    let data = if data.funding.len() < 940 {
        journaled(&desk.journal, 940).await
    } else {
        data
    };
    let keys: HashSet<(u64, String)> = data
        .funding
        .iter()
        .map(|f| (f.t_ms, f.coin.clone()))
        .collect();
    assert_eq!((data.funding.len(), keys.len()), (940, 940));
    // the file too holds each payment once
    let text = std::fs::read_to_string(&desk.journal).unwrap();
    let lines = text
        .lines()
        .filter(|l| l.starts_with(r#"{"k":"funding""#))
        .count();
    assert_eq!(lines, 940);
    let total: f64 = data.funding.iter().map(|f| f.usdc).sum();
    assert!((total - (9.0 - 0.8)).abs() < 1e-9, "{total}");
    let csv = data.csv(0);
    assert!((csv_sum(&csv, "funding_usd", |_| true) - total).abs() < 1e-9);
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// The local exchange signs funding as Hyperliquid does (docs/api-spec.md 3.13): `usdc` of
/// `userFunding` and of the `userFundings` stream is the account's cash, so a long paying a
/// positive rate gets a negative row and the cash falls by it; `cumFunding` counts what the
/// position paid and has the opposite sign. Read over HTTP and WebSocket and parsed by the
/// desk's own parsers.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_exchange_signs_funding_like_hyperliquid() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let ws = WsClient::spawn_test_endpoint(mock.ws_url.clone(), move |message| {
        if let WsEvent::UserFundings {
            is_snapshot,
            fundings,
        } = message.event
        {
            let _ = tx.send((is_snapshot, fundings));
        }
    })
    .unwrap();
    ws.subscribe(Subscription::UserFundings {
        user: user.to_hex(),
    });
    let next = || {
        rx.recv_timeout(crate::test_timing::fuse_secs(10))
            .expect("a userFundings message")
    };
    assert_eq!(
        next(),
        (true, Vec::new()),
        "the snapshot of an account never paid"
    );
    let read = |user: String| {
        let client = &client;
        async move {
            let rows: Value = client
                .info(json!({ "type": "userFunding", "user": user, "startTime": 0 }))
                .await
                .unwrap();
            let state: Value = client
                .info(json!({ "type": "clearinghouseState", "user": user }))
                .await
                .unwrap();
            let cum = state["assetPositions"]
                .as_array()
                .and_then(|p| p.first())
                .and_then(|p| CumFunding::from_position(&p["position"]));
            (parse_fundings(&rows), cum)
        }
    };

    // a long of 2 at +0.00125% an hour pays
    mock.order_from_elsewhere(PERP_COIN, true, "41", "2");
    assert_eq!(mock.position(PERP_COIN), d("2"));
    let cash = mock.perp_usdc();
    let paid = mock.pay_funding();
    assert!(paid > Decimal::ZERO);
    let (rows, cum) = read(user.to_hex()).await;
    let row = rows.last().unwrap();
    assert_eq!((row.szi, row.funding_rate), (d("2"), d(FUNDING)));
    assert!(row.usdc < Decimal::ZERO, "{row:?}");
    assert_eq!(row.usdc, -paid);
    assert_eq!(
        mock.perp_usdc() - cash,
        row.usdc,
        "the cash moves by the row"
    );
    let cum = cum.unwrap();
    assert_eq!((cum.since_open, cum.since_change), (paid, paid));
    assert_eq!(cum.received_since_open(), row.usdc);
    let (is_snapshot, pushed) = next();
    assert!(!is_snapshot);
    assert_eq!(pushed, vec![row.clone()], "the push carries the same row");

    // the long becomes a short of 2 (a flip: `sinceOpen` starts over); at -0.02% it pays too
    mock.order_from_elsewhere(PERP_COIN, false, "39", "4");
    assert_eq!(mock.position(PERP_COIN), d("-2"));
    mock.set_funding(PERP_COIN, "-0.0002");
    let cash = mock.perp_usdc();
    let paid = mock.pay_funding();
    let (rows, cum) = read(user.to_hex()).await;
    let row = rows.last().unwrap();
    assert!(
        row.szi < Decimal::ZERO && row.funding_rate < Decimal::ZERO && row.usdc < Decimal::ZERO
    );
    assert_eq!(mock.perp_usdc() - cash, row.usdc);
    assert_eq!(cum.unwrap().since_open, paid, "counted from the flip");
    assert_eq!(next().1, vec![row.clone()]);

    // the short at a positive rate receives
    mock.set_funding(PERP_COIN, FUNDING);
    let cash = mock.perp_usdc();
    mock.pay_funding();
    let (rows, cum) = read(user.to_hex()).await;
    let row = rows.last().unwrap();
    assert!(row.usdc > Decimal::ZERO, "{row:?}");
    assert_eq!(mock.perp_usdc() - cash, row.usdc);
    assert_eq!(cum.unwrap().received_since_open(), rows[1].usdc + row.usdc);
    assert_eq!(rows.len(), 3);
    assert_eq!(next().1, vec![row.clone()]);
}
