// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where the market contexts come from (`core_feed.rs`): the documented `pac` stream merged into
//! the desk's markets and radar, what it does not carry (the premium and the impact prices), the
//! optional `assetCtxs` stream that supplies those two and nothing else, and a desk whose exchange
//! serves, silences or refuses that stream.

use super::ctx_feed::{ASSET_CTXS_WAIT_MS, EXTRAS_KEEP_MS};
use super::mock_chaos_tests::{desk_on_prepared, maker, resting_where, start_maker};
use super::mock_exchange_tests::{subscribed, wait_for};
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_GROWTH_COIN};
use hl_engines::radar::RadarFilter;

fn ctx(mark: f64) -> AssetCtx {
    AssetCtx {
        mark_px: mark,
        oracle_px: mark + 0.5,
        mid_px: Some(mark - 0.1),
        funding: 0.00002,
        open_interest: 500.0,
        day_ntl_vlm: 9_000_000.0,
        prev_day_px: mark - 1.0,
        ..AssetCtx::default()
    }
}

fn with_extras(mut ctx: AssetCtx) -> AssetCtx {
    ctx.premium = Some(0.001);
    ctx.impact_bid = Some(ctx.mark_px - 0.3);
    ctx.impact_ask = Some(ctx.mark_px + 0.3);
    ctx
}

/// An offline core with the validator dex and `xyz` loaded: the position of `coin` in its dex's
/// array, and a `pac` frame of that dex with `new` at that position and nothing at the others.
fn pac_core() -> Core {
    let (mut core, _rx, _ui) = offline_core(8);
    core.universe.dexs = ["", "xyz"]
        .into_iter()
        .enumerate()
        .map(|(index, name)| hip3::DexInfo {
            name: name.into(),
            full_name: name.into(),
            deployer: None,
            index: index as u32,
            loaded: true,
        })
        .collect();
    core.rebuild_radar();
    core
}

fn pac_frame(core: &Core, coin: &str, new: Option<AssetCtx>) -> WsEvent {
    let dex = core.universe.get(coin).unwrap().dex.clone();
    let layout = &core.dex_layouts[&dex];
    let mut ctxs = vec![None; layout.len()];
    ctxs[layout.iter().position(|c| c == coin).unwrap()] = new;
    WsEvent::PacCtxs {
        dexes: vec![(dex, ctxs)],
        snapshot: false,
    }
}

fn ctx_in_universe(core: &Core, coin: &str) -> AssetCtx {
    core.universe.get(coin).and_then(|m| m.ctx).unwrap()
}

/// The stream has no premium and no impact prices: a context it makes keeps those of the last
/// read for [`EXTRAS_KEEP_MS`], and shows none after that - and none where none was read.
#[test]
fn a_pac_context_carries_the_premium_of_a_recent_read_and_no_older_one() {
    let mut core = pac_core();
    let coin = "SOAK0";
    let now = now_ms();
    core.universe.get_mut(coin).unwrap().ctx = Some(with_extras(ctx(100.0)));
    core.ctx_extras_ms.insert(coin.into(), now - 1_000);
    core.last_dex_ctx_ms = 0;
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(101.0))));
    let held = ctx_in_universe(&core, coin);
    assert_eq!(
        (held.mark_px, held.oracle_px),
        (101.0, 101.5),
        "the frame's own fields"
    );
    assert_eq!(
        held.premium,
        Some(0.001),
        "read a second ago: still the premium"
    );
    assert_eq!(
        held.impact_bid,
        Some(99.7),
        "the impact prices of that read, not worked out again"
    );
    assert!(
        core.last_dex_ctx_ms >= now,
        "the stream spoke: no REST read is due"
    );
    // past the bound the premium is not carried any more
    core.ctx_extras_ms
        .insert(coin.into(), now - EXTRAS_KEEP_MS - 1_000);
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(102.0))));
    let held = ctx_in_universe(&core, coin);
    assert_eq!(
        (held.mark_px, held.premium, held.impact_bid, held.impact_ask),
        (102.0, None, None, None)
    );
    // and a market never read with one has none to carry
    core.ctx_extras_ms.remove(coin);
    core.universe.get_mut(coin).unwrap().ctx = Some(with_extras(ctx(100.0)));
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(103.0))));
    assert_eq!(ctx_in_universe(&core, coin).premium, None);
}

/// The per-market stream and the REST reads are where the premium is read; the next frame of the
/// bulk stream then carries it.
#[test]
fn the_per_market_stream_and_a_rest_read_are_where_the_premium_comes_from() {
    let mut core = pac_core();
    let coin = "SOAK2";
    core.universe.get_mut(coin).unwrap().ctx = Some(ctx(50.0));
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(51.0))));
    assert_eq!(
        ctx_in_universe(&core, coin).premium,
        None,
        "nothing read yet"
    );
    // a REST read (the 10-minute metadata refresh, or the read of a silent stream)
    let mut market = core.universe.get(coin).unwrap().clone();
    market.ctx = Some(with_extras(ctx(52.0)));
    core.on_meta_refreshed(vec![market]);
    assert_eq!(ctx_in_universe(&core, coin).premium, Some(0.001));
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(53.0))));
    let held = ctx_in_universe(&core, coin);
    assert_eq!((held.mark_px, held.premium), (53.0, Some(0.001)));
    // the per-market stream (activeAssetCtx)
    let coin = "SOAK4";
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.into(),
        ctx: with_extras(ctx(70.0)),
    });
    core.ctx_rx.remove(coin); // (a followed market's own context is protected, see below)
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(71.0))));
    let held = ctx_in_universe(&core, coin);
    assert_eq!((held.mark_px, held.premium), (71.0, Some(0.001)));
}

/// A market followed closely has a context a second old from its own stream: a frame of the bulk
/// stream, which may be older, does not take it back.
#[test]
fn a_context_from_the_per_market_stream_is_not_overwritten_by_an_older_frame() {
    let mut core = pac_core();
    let coin = "SOAK0";
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.into(),
        ctx: with_extras(ctx(200.0)),
    });
    assert!(core.ctx_rx.contains_key(coin));
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(150.0))));
    assert_eq!(ctx_in_universe(&core, coin).mark_px, 200.0);
    // a quiet moment later it is the frame that is newer
    core.ctx_rx.insert(coin.into(), now_ms() - 6_000);
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(150.0))));
    assert_eq!(ctx_in_universe(&core, coin).mark_px, 150.0);
}

/// Dexes the desk has not loaded, and slots the stream could not read, change nothing - and the
/// frame still says the stream is alive.
#[test]
fn a_frame_of_other_dexes_and_empty_slots_changes_nothing_and_counts_as_alive() {
    let mut core = pac_core();
    let before: Vec<_> = core.universe.markets.iter().map(|m| m.ctx).collect();
    core.last_dex_ctx_ms = 0;
    core.on_ws_radar(WsEvent::PacCtxs {
        dexes: vec![
            ("not-loaded".into(), vec![Some(ctx(1.0))]),
            ("".into(), vec![None; 3]),
            ("xyz".into(), Vec::new()),
        ],
        snapshot: false,
    });
    let after: Vec<_> = core.universe.markets.iter().map(|m| m.ctx).collect();
    assert_eq!(before, after);
    assert!(core.last_dex_ctx_ms > 0);
    assert!(core.markets_dirty);
}

/// A stream that has been silent for a minute is said once, and again after it spoke.
#[test]
fn a_silent_pac_stream_is_noted_once_until_it_speaks_again() {
    let mut core = pac_core();
    core.on_ws_radar(pac_frame(&core, "SOAK0", Some(ctx(1.0))));
    assert!(core.pac_seen && !core.pac_silent_noted);
    core.note_pac_silent();
    assert!(core.pac_silent_noted && !core.pac_seen);
    core.note_pac_silent();
    assert!(
        core.pac_silent_noted,
        "(once: a second minute of silence says nothing new)"
    );
    core.on_ws_radar(pac_frame(&core, "SOAK0", Some(ctx(2.0))));
    assert!(core.pac_seen && !core.pac_silent_noted, "it spoke again");
}

fn asset_ctxs_frame(core: &Core, coin: &str, new: AssetCtx) -> WsEvent {
    let dex = core.universe.get(coin).unwrap().dex.clone();
    let layout = &core.dex_layouts[&dex];
    let mut ctxs = vec![None; layout.len()];
    ctxs[layout.iter().position(|c| c == coin).unwrap()] = Some(new);
    WsEvent::DexCtxs { dex, ctxs }
}

fn funding_row(core: &Core, coin: &str, at: u64) -> hl_engines::radar::FundingRow {
    core.radar
        .snapshot(&RadarFilter::default(), at)
        .funding
        .into_iter()
        .find(|row| row.coin == coin)
        .unwrap_or_else(|| panic!("no funding row for {coin}"))
}

/// The optional `assetCtxs` stream is a source of the premium and the impact prices and of
/// nothing else: a frame of it - older than the state `pac` made, as it can be - never overwrites a
/// mark, a mid or a funding rate, makes nothing fresher, and does not tell the desk the context
/// stream is alive.
#[test]
fn an_asset_ctxs_frame_gives_the_premium_and_never_a_mark_a_funding_or_freshness() {
    let mut core = pac_core();
    let coin = "SOAK0";
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(101.0))));
    let held = ctx_in_universe(&core, coin);
    assert_eq!(
        (held.mark_px, held.funding, held.premium),
        (101.0, 0.00002, None)
    );
    let at = now_ms() + 50;
    let (alive, row) = (core.last_dex_ctx_ms, funding_row(&core, coin, at));
    assert_eq!(row.premium_bps, None);
    // an older frame of the other stream: other mark, mid and funding, and a premium
    let mut old = with_extras(ctx(90.0));
    old.funding = 0.009;
    old.mid_px = Some(89.0);
    core.on_ws_radar(asset_ctxs_frame(&core, coin, old));
    let after = ctx_in_universe(&core, coin);
    assert_eq!(
        (
            after.mark_px,
            after.oracle_px,
            after.mid_px,
            after.funding,
            after.open_interest
        ),
        (
            held.mark_px,
            held.oracle_px,
            held.mid_px,
            held.funding,
            held.open_interest
        ),
        "nothing of the pac state is taken from it"
    );
    assert_eq!(
        (after.premium, after.impact_bid, after.impact_ask),
        (Some(0.001), Some(89.7), Some(90.3))
    );
    assert!(
        core.ctx_extras_ms.contains_key(coin),
        "stamped as a read of the premium"
    );
    assert_eq!(
        core.last_dex_ctx_ms, alive,
        "it does not say the context stream is alive"
    );
    let shown = funding_row(&core, coin, at);
    assert_eq!(
        shown.premium_bps,
        Some(10.0),
        "the radar shows the premium..."
    );
    assert_eq!(
        (shown.mark, shown.funding_hourly, shown.age_ms),
        (row.mark, row.funding_hourly, row.age_ms),
        "...and the same mark, funding and age as before"
    );
    // the pac frame that follows keeps the premium (its own fields win)
    core.on_ws_radar(pac_frame(&core, coin, Some(ctx(102.0))));
    let next = ctx_in_universe(&core, coin);
    assert_eq!(
        (next.mark_px, next.premium, next.impact_bid),
        (102.0, Some(0.001), Some(89.7))
    );
    assert_eq!(funding_row(&core, coin, at).premium_bps, Some(10.0));
    // a market whose context came from the per-market stream a moment ago has its own premium
    let live = "SOAK2";
    core.on_ws(WsEvent::AssetCtx {
        coin: live.into(),
        ctx: ctx(50.0),
    });
    core.on_ws_radar(asset_ctxs_frame(&core, live, with_extras(ctx(50.0))));
    assert_eq!(
        ctx_in_universe(&core, live).premium,
        None,
        "the per-market stream says there is none"
    );
    // frames for a dex the desk has not loaded, and empty slots, are nothing
    core.on_ws_radar(WsEvent::DexCtxs {
        dex: "other".into(),
        ctxs: vec![Some(ctx(1.0))],
    });
    core.on_ws_radar(WsEvent::DexCtxs {
        dex: String::new(),
        ctxs: vec![None; 3],
    });
}

/// An optional stream that does not answer is said once, thirty seconds after it was asked for,
/// and changes nothing else: no flag of stale data, no change to what the desk reads from `pac`.
#[test]
fn a_silent_asset_ctxs_stream_is_said_once_and_changes_nothing() {
    let mut core = pac_core();
    // (a core without sockets asks for nothing and waits for nothing)
    core.expect_asset_ctxs(1_000);
    assert_eq!(core.asset_ctxs_wait_ms, None);
    core.offline = false;
    core.expect_asset_ctxs(1_000);
    core.offline = true;
    assert_eq!(core.asset_ctxs_wait_ms, Some(1_000), "asked for: awaited");
    core.on_ws_radar(pac_frame(&core, "SOAK0", Some(ctx(5.0))));
    let (alive, stale) = (core.last_dex_ctx_ms, core.stale.clone());
    core.asset_ctxs_tick(1_000 + ASSET_CTXS_WAIT_MS - 1);
    assert!(core.asset_ctxs_wait_ms.is_some() && !core.asset_ctxs_missing);
    core.asset_ctxs_tick(1_000 + ASSET_CTXS_WAIT_MS);
    assert!(
        core.asset_ctxs_wait_ms.is_none() && core.asset_ctxs_missing,
        "said once"
    );
    core.asset_ctxs_tick(1_000 + 10 * ASSET_CTXS_WAIT_MS);
    assert_eq!(
        (core.last_dex_ctx_ms, core.stale.clone()),
        (alive, stale),
        "nothing else moved"
    );
    assert_eq!(ctx_in_universe(&core, "SOAK0").mark_px, 5.0);
    // when it answers after all, the note is over
    core.on_ws_radar(asset_ctxs_frame(&core, "SOAK0", with_extras(ctx(5.0))));
    assert!(!core.asset_ctxs_missing && core.asset_ctxs_seen && core.asset_ctxs_wait_ms.is_none());
    // a new connection of the radar asks again and waits again
    core.offline = false;
    core.on_ws_radar(WsEvent::Connected);
    core.offline = true;
    assert!(!core.asset_ctxs_seen);
    assert!(core.asset_ctxs_wait_ms.is_some() || core.radar_dexs.is_empty());
}

// --- a desk on a mock exchange: `assetCtxs` served, silent, refused ---

/// The acceptance test of the backlog, for the exchange that stops serving the stream its
/// documentation never listed - by saying nothing (`silent`) or by refusing the subscription with
/// an `error` frame (`refuse`). The desk goes on: it follows the documented `pac` stream, its data
/// is not stale, the contexts of markets it does not follow still move, an order is placed - and
/// its socket is not disturbed: not one connection is opened after the start.
async fn a_desk_goes_on_without_asset_ctxs(refuse: bool) {
    let (mock, desk) = desk_on_prepared(&["ETH"], |mock| {
        if refuse {
            mock.refuse_asset_ctxs(true);
        } else {
            mock.silence_asset_ctxs(true);
        }
        mock.set_pac_every(250);
    })
    .await;
    subscribed(&mock, "pac", "").await;
    let connections = mock.sockets().0;
    // it asked, once per dex, and was not answered: that is all there is to say about it
    wait_for("the desk's optional subscription to assetCtxs", || async {
        let asked = if refuse {
            mock.asset_ctxs_refusals() >= 2
        } else {
            mock.coverage()
                .subscriptions
                .get("assetCtxs")
                .is_some_and(|n| *n >= 2)
        };
        asked.then_some(())
    })
    .await;
    // the funding of a market nobody follows moves on the exchange: the desk hears it from `pac`
    let ask = |coin: &'static str| {
        let handle = &desk.handle;
        async move {
            handle
                .request(ApiRequest::ExtMarkets {
                    coin: Some(coin.into()),
                    class: RadarClass::All,
                    kind: MarketsKind::Perp,
                })
                .await
                .expect("the market list")["markets"][0]
                .clone()
        }
    };
    assert_eq!(
        ask(HIP3_GROWTH_COIN).await["live_book"],
        false,
        "nobody follows it"
    );
    mock.set_funding(HIP3_GROWTH_COIN, "0.0002");
    let moved = wait_for("the funding of an unfollowed market, from pac", || async {
        let market = ask(HIP3_GROWTH_COIN).await;
        (market["funding_hourly"].as_f64() == Some(0.0002)).then_some(market)
    })
    .await;
    assert_eq!(moved["live_book"], false);
    // data is not stale, nothing is critical
    let followed = ask("ETH").await;
    assert_eq!(followed["stale"], Value::Null, "{followed}");
    let state = desk.state();
    let critical: Vec<&Value> = state["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["level"] == "critical")
        .collect();
    assert!(critical.is_empty(), "{critical:#?}");
    // an order can be placed
    start_maker(&desk, maker("ETH", true, 0.01)).await;
    resting_where(&mock, "ETH", "the maker's order on the exchange", |_| true).await;
    // the refusal or the silence did not make the desk reconnect or ask again and again
    let (opened, _, _) = mock.sockets();
    assert_eq!(
        opened, connections,
        "a connection was opened after the start"
    );
    if refuse {
        assert!(
            mock.asset_ctxs_refusals() <= 4,
            "asked again and again: {}",
            mock.asset_ctxs_refusals()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_on_an_exchange_whose_asset_ctxs_is_silent_works() {
    a_desk_goes_on_without_asset_ctxs(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_on_an_exchange_that_refuses_asset_ctxs_works() {
    a_desk_goes_on_without_asset_ctxs(true).await;
}

/// The exchange serves `assetCtxs` (it does today): a market the desk does not follow shows its
/// premium in the radar's funding rows and its impact width in the thin-book rows, and keeps them
/// across the frames of `pac` (which carry neither).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_served_asset_ctxs_fills_the_premium_and_the_impact_width_of_unfollowed_markets() {
    let (mock, desk): (MockExchange, _) =
        desk_on_prepared(&["ETH"], |mock| mock.set_pac_every(250)).await;
    let radar = || async {
        desk.handle
            .request(ApiRequest::ExtRadar(RadarFilter::default()))
            .await
            .expect("the radar")["radar"]
            .clone()
    };
    let row = wait_for(
        "the premium of an unfollowed market in the radar",
        || async {
            let radar = radar().await;
            radar["funding"]
                .as_array()?
                .iter()
                .find(|r| r["coin"] == HIP3_GROWTH_COIN && r["premium_bps"].is_number())
                .cloned()
        },
    )
    .await;
    assert!(
        (row["premium_bps"].as_f64().unwrap() - 3.0).abs() < 1e-6,
        "{row}"
    );
    let thin = wait_for(
        "the impact width of an unfollowed market in the thin-book rows",
        || async {
            let radar = radar().await;
            radar["thin"]
                .as_array()?
                .iter()
                .find(|r| r["coin"] != "ETH" && r["impact_width_bps"].is_number())
                .cloned()
        },
    )
    .await;
    assert!(thin["impact_width_bps"].as_f64().unwrap() >= 0.0, "{thin}");
    // the frames of pac that came and go meanwhile carry neither, and the premium stays
    let until = Instant::now() + Duration::from_millis(1_500);
    while Instant::now() < until {
        let radar = radar().await;
        let premium = radar["funding"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["coin"] == HIP3_GROWTH_COIN))
            .map(|r| r["premium_bps"].clone());
        assert_eq!(
            premium
                .as_ref()
                .and_then(Value::as_f64)
                .map(|p| (p - 3.0).abs() < 1e-6),
            Some(true),
            "{premium:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(mock.coverage().subscriptions.contains_key("assetCtxs"));
}
