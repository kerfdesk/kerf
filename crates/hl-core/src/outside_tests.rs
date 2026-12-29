// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Numbers of the exchange, of a read endpoint and of a node that no market has. The release build
//! stops at a panic and `Decimal` panics on an overflow, so a number that cannot be a price or a
//! size must end at the door it came through.

use crate::client::{parse_exchange_response, OrderStatus};
use crate::cost::{fee_at_rate, rate_decimal};
use crate::funding::FundingPayment;
use crate::px;
use crate::ws::{parse_frame, parse_message, Frame, WsEvent};
use base64::Engine;
use rust_decimal::Decimal;
use serde_json::{json, Value};

/// The largest `Decimal`: read without a word, and any product with it overflows.
const HUGE: &str = "79228162514264337593543950335";

fn said(channel: &str, data: Value) -> Option<WsEvent> {
    parse_message(&json!({ "channel": channel, "data": data }).to_string())
}

fn fill(key: &str, value: &str) -> Value {
    let mut fill = json!({ "coin": "BTC", "px": "60000", "sz": "0.1", "side": "B", "time": 1, "oid": 1, "tid": 1,
        "fee": "0.1", "builderFee": "0.01", "closedPnl": "0", "startPosition": "0" });
    fill[key] = json!(value);
    fill
}

#[test]
fn a_fill_of_no_possible_size_is_not_read() {
    let fills = |fill: Value| said("userFills", json!({ "user": "0x0", "fills": [fill] }));
    let whole = |event: Option<WsEvent>| match event {
        Some(WsEvent::UserFills { fills, .. }) => fills.into_iter().next(),
        _ => None,
    };
    assert!(
        whole(fills(fill("px", "60000.5"))).is_some(),
        "a fill reads"
    );
    for key in ["px", "sz", "fee", "builderFee"] {
        for value in [HUGE, "-79228162514264337593543950335"] {
            let read = whole(fills(fill(key, value)));
            assert!(read.is_none(), "{key} {value}: {read:?}");
        }
    }
    // these two are told beside the fill: without them it is a fill all the same
    let read = whole(fills(fill("startPosition", HUGE))).expect("the fill stays");
    assert_eq!(read.start_position, None);
    let read = whole(fills(fill("closedPnl", HUGE))).expect("the fill stays");
    assert_eq!(read.closed_pnl, None);
}

#[test]
fn an_order_a_print_and_a_level_of_no_possible_size_are_not_read() {
    for (px, sz) in [(HUGE, "1"), ("1", HUGE)] {
        let update = json!([{ "order": { "coin": "BTC", "side": "B", "limitPx": px, "sz": sz, "oid": 1, "timestamp": 1,
            "origSz": "1" }, "status": "open", "statusTimestamp": 1 }]);
        assert_eq!(said("orderUpdates", update), None);
        let print =
            json!([{ "coin": "BTC", "side": "B", "px": px, "sz": sz, "time": 1, "tid": 1 }]);
        assert_eq!(said("trades", print), None);
        let book =
            json!({ "coin": "BTC", "time": 1, "levels": [[{ "px": px, "sz": sz, "n": 1 }], []] });
        assert_eq!(said("l2Book", book), None);
        let diff = json!({ "u": { "c": "BTC", "t": 12, "l": [[], [{ "p": px, "s": sz }]], "r": [[], []] } });
        let frame = json!({ "channel": "l2", "data": diff }).to_string();
        assert_eq!(parse_frame(&frame), None);
    }
}

#[test]
fn a_funding_row_and_an_answer_of_no_possible_size_are_not_counted() {
    let row = |usdc: &str, szi: &str| json!({ "time": 1, "coin": "BTC", "usdc": usdc, "szi": szi, "fundingRate": "0.0000125" });
    assert!(FundingPayment::from_wire(&row("-3.6", "1")).is_some());
    assert_eq!(FundingPayment::from_wire(&row(HUGE, "1")), None);
    assert_eq!(FundingPayment::from_wire(&row("1", HUGE)), None);

    let answer = parse_exchange_response(
        json!({ "status": "ok", "response": { "type": "order", "data": {
        "statuses": [{ "filled": { "totalSz": HUGE, "avgPx": "10", "oid": 7 } }] } } }),
    )
    .unwrap();
    let OrderStatus::Filled {
        total_sz, avg_px, ..
    } = &answer.statuses[0]
    else {
        panic!("{answer:?}");
    };
    assert_eq!((*total_sz, *avg_px), (Decimal::ZERO, Decimal::TEN));
}

#[test]
fn a_fee_rate_and_a_float_of_no_possible_size_overflow_nothing() {
    let ten = Decimal::TEN;
    for rate in [7.9e28, -7.9e28, 1e300, f64::NAN, f64::INFINITY] {
        let fee = fee_at_rate(ten, ten, rate_decimal(rate));
        assert!(fee.abs() <= Decimal::ONE_HUNDRED, "{rate}: {fee}");
    }
    for value in [7.9e28, -7.9e28, 1e14] {
        assert_eq!(px::from_f64(value) * ten, Decimal::ZERO, "{value}");
    }
}

#[test]
fn a_fill_of_no_possible_size_is_skipped_by_the_fee_check() {
    let perp = crate::reconcile::MarketFacts {
        spot: false,
        is_hip3: false,
        deployer_fee_scale: 0.0,
        growth_mode: false,
        token_fee_decimals: 8,
    };
    for (key, value) in [
        ("px", HUGE),
        ("sz", HUGE),
        ("fee", HUGE),
        ("builderFee", HUGE),
    ] {
        let mut fill = fill(key, value);
        fill["crossed"] = json!(true);
        fill["feeToken"] = json!("USDC");
        let report = crate::reconcile::reconcile(&[fill], &json!({}), &|_| Some(perp));
        assert_eq!(report.skipped, 1, "{key}");
    }
}

/// A frame of a few kilobytes that unpacks to more than any frame of the exchange is not read to its end.
#[test]
fn a_frame_that_unpacks_without_end_is_dropped() {
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    let blank = vec![b' '; 1 << 20];
    for _ in 0..65 {
        std::io::Write::write_all(&mut encoder, &blank).unwrap();
    }
    std::io::Write::write_all(&mut encoder, br#"[["", []]]"#).unwrap();
    let packed = base64::engine::general_purpose::STANDARD.encode(encoder.finish().unwrap());
    let frame = json!({ "channel": "pac", "data": packed }).to_string();
    assert!(parse_frame(&frame).is_none());
    let frame = json!({ "channel": "pac", "data": [["", []]] }).to_string();
    assert!(matches!(parse_frame(&frame), Some(Frame::Pac(_))));
}

/// One answer of an exchange that says `body` to whatever it is asked.
#[cfg(feature = "test-endpoints")]
fn says(body: Value) -> (String, std::thread::JoinHandle<()>) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let served = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let (mut heard, mut part) = (Vec::new(), [0_u8; 1_024]);
        while !String::from_utf8_lossy(&heard).contains("\"type\"") {
            let n = socket.read(&mut part).unwrap();
            heard.extend_from_slice(&part[..n]);
        }
        let body = body.to_string();
        let answer = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(answer.as_bytes()).unwrap();
    });
    (base, served)
}

/// Positions and orders are read out of the raw answer in many places: the answer is refused whole.
#[cfg(feature = "test-endpoints")]
#[tokio::test]
async fn an_answer_with_a_position_of_no_possible_size_is_refused() {
    let state =
        |szi: &str| json!({ "assetPositions": [{ "position": { "coin": "BTC", "szi": szi } }] });
    let orders =
        |sz: &str| json!([{ "coin": "BTC", "limitPx": "1", "sz": sz, "origSz": "1", "oid": 1 }]);
    for (body, read) in [
        (state("-1.5"), true),
        (state(HUGE), false),
        (state("-79228162514264337593543950335"), false),
        (orders("1"), true),
        (orders(HUGE), false),
    ] {
        let (base, served) = says(body.clone());
        let client =
            crate::client::HlClient::with_test_endpoint(crate::Network::Testnet, &base).unwrap();
        let answer = client.info::<Value>(json!({ "type": "test" })).await;
        served.join().unwrap();
        assert_eq!(answer.is_ok(), read, "{body}: {answer:?}");
    }
}
