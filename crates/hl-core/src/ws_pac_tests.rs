// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The documented `pac` stream: frames recorded from Hyperliquid's public WebSocket on 2026-12-10
//! (trimmed to a few dexes and markets, positions kept), the merge of a snapshot and its diffs, and
//! the frames that are not what they should be. The docs and the wire agree on the shape: base64
//! of a raw DEFLATE of `[[dex, [ctx, ...]], ...]`, the first dex being `""`, every ctx in that
//! dex's universe order; a snapshot first, then diffs holding only the changed fields (`{}` when
//! none). On the wire the contexts carry no `premium` and no `impactPxs`, and a market without a
//! book has `"midPx": null`.

use crate::hip3::AssetCtx;
use crate::ws::{parse_frame, parse_message, BookTracker, Frame, PacMirror, Subscription, WsEvent};
use base64::Engine as _;
use serde_json::{json, Value};

const MAINNET_SNAPSHOT: &str = include_str!("testdata/pac_mainnet_snapshot_2026_12_10.json");
const MAINNET_DIFF: &str = include_str!("testdata/pac_mainnet_diff_2026_12_10.json");
const TESTNET_SNAPSHOT: &str = include_str!("testdata/pac_testnet_snapshot_2026_12_10.json");
const TESTNET_DIFF: &str = include_str!("testdata/pac_testnet_diff_2026_12_10.json");
const DEAD_BOOK: &str = include_str!("testdata/l2book_testnet_dead_xyz_nvda_2026_12_10.json");
const DEAD_CTX: &str = include_str!("testdata/activectx_testnet_dead_xyz_nvda_2026_12_10.json");
const ASSET_CTXS: &str = include_str!("testdata/assetctxs_mainnet_xyz_2026_12_10.json");

/// Feeds `text` through a tracker; the event it makes.
fn feed(tracker: &mut BookTracker, text: &str) -> Option<WsEvent> {
    parse_frame(text).and_then(|frame| tracker.apply(frame))
}

type Dexes = Vec<(String, Vec<Option<AssetCtx>>)>;

fn pac(event: Option<WsEvent>) -> (Dexes, bool) {
    match event {
        Some(WsEvent::PacCtxs { dexes, snapshot }) => (dexes, snapshot),
        other => panic!("not a pac event: {other:?}"),
    }
}

fn ctx_of<'a>(dexes: &'a Dexes, dex: &str, at: usize) -> &'a AssetCtx {
    dexes
        .iter()
        .find(|(name, _)| name == dex)
        .unwrap_or_else(|| panic!("no dex {dex:?}"))
        .1[at]
        .as_ref()
        .unwrap_or_else(|| panic!("no context at {dex:?}[{at}]"))
}

/// A frame as the wire has it, from the JSON it carries.
fn wire(payload: &Value) -> String {
    use std::io::Write;
    let mut deflate =
        flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    deflate.write_all(payload.to_string().as_bytes()).unwrap();
    let data = base64::engine::general_purpose::STANDARD.encode(deflate.finish().unwrap());
    json!({ "channel": "pac", "data": data }).to_string()
}

#[test]
fn the_subscription_is_the_documented_one() {
    assert_eq!(Subscription::Pac.to_json(), json!({ "type": "pac" }));
    // the stream of the undocumented name is still there to read, and is not the same stream
    assert_eq!(
        Subscription::AssetCtxs { dex: None }.to_json(),
        json!({ "type": "assetCtxs" })
    );
}

/// Mainnet's snapshot: eleven dexes on the wire, two kept here; every field of every market, no
/// premium and no impact prices, and `null` for the mid of a market with no book.
#[test]
fn a_mainnet_snapshot_is_read_whole() {
    let (dexes, snapshot) = pac(feed(&mut BookTracker::default(), MAINNET_SNAPSHOT.trim()));
    assert!(snapshot);
    assert_eq!(
        dexes
            .iter()
            .map(|(d, c)| (d.as_str(), c.len()))
            .collect::<Vec<_>>(),
        [("", 12), ("xyz", 6)],
        "the validator dex first, named \"\""
    );
    let btc = ctx_of(&dexes, "", 0);
    assert_eq!(
        (btc.mark_px, btc.oracle_px, btc.mid_px),
        (49569.7, 49596.7, Some(49563.5))
    );
    assert_eq!(
        (btc.funding, btc.open_interest, btc.prev_day_px),
        (-0.0000025542, 44063.92468, 47435.0)
    );
    assert!((btc.day_ntl_vlm - 5_022_815_673.452_143).abs() < 1.0);
    assert_eq!(
        (btc.premium, btc.impact_bid, btc.impact_ask),
        (None, None, None),
        "pac has no premium and no impact prices"
    );
    let no_book = ctx_of(&dexes, "", 3);
    assert_eq!((no_book.mark_px, no_book.mid_px), (0.37621, None));
    assert_eq!(ctx_of(&dexes, "xyz", 0).oracle_px, 26613.0);
    assert!(dexes
        .iter()
        .all(|(_, ctxs)| ctxs.iter().all(Option::is_some)));
}

/// The diff that followed it, 4.9 s later: only changed fields, `{}` for a market that did not
/// change; the merged state holds what was not repeated.
#[test]
fn a_mainnet_diff_merges_into_the_snapshot() {
    let mut tracker = BookTracker::default();
    let (before, _) = pac(feed(&mut tracker, MAINNET_SNAPSHOT.trim()));
    let (after, snapshot) = pac(feed(&mut tracker, MAINNET_DIFF.trim()));
    assert!(!snapshot);
    // changed fields replaced, the rest kept
    let (b, a) = (ctx_of(&before, "", 0), ctx_of(&after, "", 0));
    assert_eq!(
        (a.mark_px, a.oracle_px, a.mid_px),
        (49565.0, 49592.0, Some(49568.5))
    );
    assert_eq!(
        a.prev_day_px, b.prev_day_px,
        "prevDayPx was not in the diff"
    );
    assert_eq!(a.open_interest, 44058.41326);
    // only the funding changed
    let (b, a) = (ctx_of(&before, "", 2), ctx_of(&after, "", 2));
    assert_eq!(a.funding, -0.0000290325);
    assert_eq!(
        (a.mark_px, a.oracle_px, a.open_interest),
        (b.mark_px, b.oracle_px, b.open_interest)
    );
    // `{}`: the market is as it was (and its mid is still none), and it is still delivered:
    // a reader counts the market as read
    assert_eq!(ctx_of(&before, "", 3), ctx_of(&after, "", 3));
    assert_eq!(ctx_of(&after, "", 3).mid_px, None);
    // a dex whose diff has no funding keeps its snapshot's
    assert_eq!(ctx_of(&after, "xyz", 0).funding, 0.00000625);
    assert_eq!(ctx_of(&after, "xyz", 0).open_interest, 12979.8864);
    assert_eq!(after.len(), 2, "every dex of the frame is delivered");
}

/// Testnet: 296 dexes on the wire; the first one and two dexes that nobody trades.
#[test]
fn a_testnet_snapshot_and_diff_are_read_the_same_way() {
    let mut tracker = BookTracker::default();
    let (snap, snapshot) = pac(feed(&mut tracker, TESTNET_SNAPSHOT.trim()));
    assert!(snapshot);
    assert_eq!(
        snap.iter()
            .map(|(d, c)| (d.as_str(), c.len()))
            .collect::<Vec<_>>(),
        [("", 12), ("KNETIQ", 1), ("TOON", 3)]
    );
    // a market nobody trades: a mark and an oracle price, no mid
    let untraded = ctx_of(&snap, "TOON", 1);
    assert_eq!(
        (untraded.mark_px, untraded.oracle_px, untraded.mid_px),
        (10.0, 9.9, None)
    );
    assert_eq!(untraded.open_interest, 2.0);
    let (diff, snapshot) = pac(feed(&mut tracker, TESTNET_DIFF.trim()));
    assert!(!snapshot);
    assert_eq!(ctx_of(&diff, "", 0).funding, -0.0010879828);
    assert_eq!(ctx_of(&diff, "", 3).mark_px, 49745.0);
    assert_eq!(
        ctx_of(&diff, "", 3).prev_day_px,
        47976.0,
        "kept from the snapshot"
    );
    assert_eq!(
        ctx_of(&diff, "TOON", 1),
        ctx_of(&snap, "TOON", 1),
        "`{{}}`: unchanged"
    );
}

/// An explicit `null` is news (the book has no mid now); a missing key is not. An unknown field
/// is carried along and read by nobody. The plain array form is accepted as the compressed one.
#[test]
fn null_is_a_value_a_missing_key_is_not_and_an_unknown_field_is_ignored() {
    let mut tracker = BookTracker::default();
    let snapshot = json!([["", [{
        "markPx": "100.0", "oraclePx": "99.5", "midPx": "100.1", "funding": "0.0000125",
        "openInterest": "10", "dayNtlVlm": "1000", "prevDayPx": "98", "newField": {"a": 1}
    }]]]);
    let (dexes, _) = pac(feed(
        &mut tracker,
        &json!({ "channel": "pac", "data": snapshot }).to_string(),
    ));
    let ctx = ctx_of(&dexes, "", 0);
    assert_eq!(
        (ctx.mark_px, ctx.mid_px, ctx.funding),
        (100.0, Some(100.1), 0.0000125)
    );
    let (dexes, _) = pac(feed(
        &mut tracker,
        &wire(&json!([["", [{ "midPx": null }]]])),
    ));
    let ctx = ctx_of(&dexes, "", 0);
    assert_eq!(ctx.mid_px, None, "the book has no mid now");
    assert_eq!(
        (ctx.mark_px, ctx.oracle_px),
        (100.0, 99.5),
        "the rest is as it was"
    );
    let (dexes, _) = pac(feed(
        &mut tracker,
        &wire(&json!([["", [{ "midPx": "100.2" }]]])),
    ));
    assert_eq!(ctx_of(&dexes, "", 0).mid_px, Some(100.2));
}

/// A market listed after the snapshot comes at the end of its dex's array, as the universe has it;
/// a dex the snapshot did not hold is taken in; a shorter array leaves the rest alone.
#[test]
fn a_market_or_a_dex_that_appears_is_taken_in() {
    let mut tracker = BookTracker::default();
    let one = json!({ "markPx": "1.0", "oraclePx": "1.0", "midPx": "1.0" });
    feed(
        &mut tracker,
        &wire(&json!([["", [one, one]], ["xyz", [one]]])),
    );
    let (dexes, snapshot) = pac(feed(
        &mut tracker,
        &wire(&json!([
            ["", [{}, {}, { "markPx": "2.0", "oraclePx": "2.0" }]],
            ["new", [{ "markPx": "3.0", "oraclePx": "3.0" }]],
            ["xyz", []]
        ])),
    ));
    assert!(!snapshot);
    assert_eq!(dexes.len(), 3);
    assert_eq!(ctx_of(&dexes, "", 2).mark_px, 2.0);
    assert_eq!(dexes[0].1.len(), 3);
    assert_eq!(ctx_of(&dexes, "new", 0).mark_px, 3.0);
    assert_eq!(
        ctx_of(&dexes, "xyz", 0).mark_px,
        1.0,
        "an empty array says nothing about the rest"
    );
}

/// A reconnection starts the stream again with a snapshot: what the connection held is gone, and
/// the first frame after it reads as the snapshot it is. So does a subscription taken back.
#[test]
fn a_new_connection_starts_over_with_a_snapshot() {
    let mut tracker = BookTracker::default();
    let first = wire(&json!([["", [
        { "markPx": "5.0", "oraclePx": "5.0" },
        { "markPx": "6.0", "oraclePx": "6.0" },
        { "markPx": "7.0", "oraclePx": "7.0" }
    ]]]));
    assert!(pac(feed(&mut tracker, &first)).1);
    assert!(!pac(feed(&mut tracker, &wire(&json!([["", [{}, {}, {}]]])))).1);
    let resets: [fn(&mut BookTracker); 2] = [|t| t.clear(), |t| t.forget_pac()];
    for reset in resets {
        feed(&mut tracker, &first);
        reset(&mut tracker);
        let (dexes, snapshot) = pac(feed(
            &mut tracker,
            &wire(&json!([["", [{}, { "markPx": "9.0", "oraclePx": "9.0" }]]])),
        ));
        assert!(snapshot, "the first frame of a stream is a snapshot");
        assert_eq!(dexes[0].1[0], None, "nothing of the old connection is kept");
        assert_eq!(dexes[0].1.len(), 2, "nor its third market");
        assert_eq!(ctx_of(&dexes, "", 1).mark_px, 9.0);
    }
}

/// What a broken or hostile frame does: nothing. No event, no panic, and what the connection
/// holds is not touched.
#[test]
fn frames_that_are_not_pac_are_dropped() {
    let good = json!([["", [{ "markPx": "5.0", "oraclePx": "5.0" }]]]);
    let compressed_junk = {
        use std::io::Write;
        let mut deflate =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        deflate.write_all(b"this is not json").unwrap();
        base64::engine::general_purpose::STANDARD.encode(deflate.finish().unwrap())
    };
    let not_pac = [
        json!({ "channel": "pac" }).to_string(),
        json!({ "channel": "pac", "data": null }).to_string(),
        json!({ "channel": "pac", "data": 5 }).to_string(),
        json!({ "channel": "pac", "data": { "": [] } }).to_string(),
        json!({ "channel": "pac", "data": "!!! not base64 !!!" }).to_string(),
        json!({ "channel": "pac", "data": "AAAA" }).to_string(),
        json!({ "channel": "pac", "data": compressed_junk }).to_string(),
        json!({ "channel": "pac", "data": "" }).to_string(),
        "{\"channel\":\"pac\",\"data\":".to_string(),
        "".to_string(),
    ];
    let mut tracker = BookTracker::default();
    let (dexes, _) = pac(feed(
        &mut tracker,
        &json!({ "channel": "pac", "data": good }).to_string(),
    ));
    assert_eq!(dexes.len(), 1);
    for text in &not_pac {
        assert_eq!(feed(&mut tracker, text), None, "{text}");
        assert_eq!(parse_message(text), None, "{text}");
    }
    // a frame whose pairs are not pairs reads as the empty frame, and so does the empty one
    for payload in [
        json!([]),
        json!([1, "a", null, ["x"], ["a", 5], [5, []], { "a": [] }]),
    ] {
        let text = wire(&payload);
        assert!(matches!(parse_frame(&text), Some(Frame::Pac(pairs)) if pairs.is_empty()));
        assert_eq!(feed(&mut tracker, &text), None, "no dex, no event");
    }
    // the dexes that were fine survive the frames that were not
    let (dexes, snapshot) = pac(feed(&mut tracker, &wire(&json!([["", [{}]]]))));
    assert!(!snapshot);
    assert_eq!(ctx_of(&dexes, "", 0).mark_px, 5.0);
    // an entry that is not an object is no news, an empty dex is delivered as empty
    let (dexes, _) = pac(feed(
        &mut tracker,
        &wire(&json!([["", [7]], ["empty", []]])),
    ));
    assert_eq!(ctx_of(&dexes, "", 0).mark_px, 5.0);
    assert_eq!(dexes[1], ("empty".to_string(), Vec::new()));
}

/// Alone, a frame has nothing to merge into: `parse_message` reads it as a snapshot.
#[test]
fn a_frame_read_alone_is_a_snapshot() {
    let (dexes, snapshot) = pac(parse_message(MAINNET_SNAPSHOT.trim()));
    assert!(snapshot);
    assert_eq!(dexes.len(), 2);
    let (dexes, snapshot) = pac(parse_message(MAINNET_DIFF.trim()));
    assert!(snapshot, "nothing before it");
    assert!(
        dexes.iter().flat_map(|(_, c)| c).any(Option::is_none),
        "a diff alone is partial: {dexes:?}"
    );
}

/// Nothing a frame says makes the connection keep more than it should.
#[test]
fn the_mirror_is_bounded() {
    let mut mirror = PacMirror::default();
    let one = json!({ "markPx": "1.0", "oraclePx": "1.0" });
    let many_dexes: Vec<(String, Vec<Value>)> = (0..3_000)
        .map(|i| (format!("d{i}"), vec![one.clone()]))
        .collect();
    let Some(WsEvent::PacCtxs { dexes, .. }) = mirror.apply(many_dexes) else {
        panic!()
    };
    assert_eq!(
        dexes.len(),
        2_000,
        "the dexes beyond the bound are not kept"
    );
    let huge = vec![("big".to_string(), vec![one.clone(); 10_001])];
    mirror.clear();
    assert_eq!(
        mirror.apply(huge),
        None,
        "a dex with that many markets is no dex"
    );
    let fine = vec![("big".to_string(), vec![one; 10_000])];
    assert!(mirror.apply(fine).is_some());
}

/// The dead market of testnet as the exchange served it on 2026-12-10: a book that has both
/// sides (a bid at 247.12, an ask at 500) 6,769 bps apart, and a context with no premium and no
/// impact prices (`null`).
#[test]
fn the_dead_testnet_market_as_recorded() {
    let Some(WsEvent::Book(book)) = parse_message(DEAD_BOOK.trim()) else {
        panic!("no book")
    };
    assert_eq!(book.coin, "xyz:NVDA");
    assert_eq!(
        book.best_bid().map(|l| l.px.to_string()).as_deref(),
        Some("247.12")
    );
    assert_eq!(
        book.best_ask().map(|l| l.px.to_string()).as_deref(),
        Some("500.0")
    );
    let spread = book.spread_bps().unwrap();
    assert!((spread - 6769.0).abs() < 1.0, "{spread}");
    let Some(WsEvent::AssetCtx { coin, ctx }) = parse_message(DEAD_CTX.trim()) else {
        panic!("no ctx")
    };
    assert_eq!(coin, "xyz:NVDA");
    assert_eq!(
        (ctx.mark_px, ctx.oracle_px, ctx.mid_px),
        (288.86, 212.87, Some(373.56))
    );
    assert_eq!(
        (ctx.premium, ctx.impact_bid, ctx.impact_ask),
        (None, None, None)
    );
}

/// `assetCtxs` as it was still served on 2026-12-10 (the desk no longer asks for it): positional
/// contexts that do carry the premium and the impact prices.
#[test]
fn the_undocumented_stream_still_reads_as_it_did() {
    let Some(WsEvent::DexCtxs { dex, ctxs }) = parse_message(ASSET_CTXS.trim()) else {
        panic!("no ctxs")
    };
    assert_eq!((dex.as_str(), ctxs.len()), ("xyz", 3));
    let first = ctxs[0].as_ref().unwrap();
    assert_eq!(first.oracle_px, 26613.0);
    assert!(first.premium.is_some() && first.impact_bid.is_some() && first.impact_ask.is_some());
}

/// What the client does with a subscription the exchange refuses: an `error` frame is read as no
/// event at all (it is a frame of the connection, so it counts as life), and the connection task
/// does nothing else with it - no reconnection, no subscribing again. A subscription that is never
/// acknowledged is the same: nothing waits for it. (The socket's behaviour is tested end to end
/// on the mock exchange, which refuses `assetCtxs` with such a frame and counts connections.)
#[test]
fn a_refused_subscription_is_no_event() {
    let mut tracker = BookTracker::default();
    for text in [
        r#"{"channel":"error","data":"Invalid subscription {\"type\":\"assetCtxs\",\"dex\":\"xyz\"}"}"#,
        r#"{"channel":"error","data":null}"#,
        r#"{"channel":"error"}"#,
        r#"{"channel":"subscriptionResponse","data":{"method":"subscribe","subscription":{"type":"assetCtxs"}}}"#,
    ] {
        assert_eq!(parse_frame(text), None, "{text}");
        assert_eq!(parse_message(text), None, "{text}");
        assert_eq!(feed(&mut tracker, text), None, "{text}");
    }
    // what the connection holds is untouched by them
    let (dexes, snapshot) = pac(feed(&mut tracker, MAINNET_SNAPSHOT.trim()));
    assert!(snapshot && dexes.len() == 2);
}
