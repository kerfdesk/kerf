// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.3 tests of the start's discovery of the markets against the mock exchange: a PAPER desk
//! whose page (a recorder of what the core pushes) is shown the main dex and BTC's book while a
//! HIP-3 dex is still being read, a dex that fails does not hold the others and is asked for
//! again, the reads are the ones a sequential discovery makes, at the same weight, and no more
//! HIP-3 dexes are read at once than the cap.

use super::mock_exchange_tests::wait_for;
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_DEX, MORE_DEXES};
use hl_core::client::ip_weight;
use std::path::PathBuf;

type Seen = Arc<std::sync::Mutex<Vec<(Instant, Value)>>>;

/// A PAPER desk on testnet whose clients talk to the mock, and what its page was sent.
struct Desk {
    handle: CoreHandle,
    seen: Seen,
    dir: PathBuf,
    started: Instant,
}

impl Desk {
    fn start(mock: &MockExchange) -> Desk {
        let dir = std::env::temp_dir().join(format!(
            "kerf-mock-discovery-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let (ui, ui_rx) = broadcast::channel(4_096);
        let socket = |wrap: fn(WsMessage) -> CoreMsg| {
            let tx = tx.clone();
            WsClient::spawn_test_endpoint(mock.ws_url.clone(), move |message| {
                let _ = tx.send(wrap(message));
            })
            .expect("a socket to the mock")
        };
        let links = Links {
            tx: tx.clone(),
            ui,
            client: Arc::new(
                HlClient::with_test_endpoint(Network::Testnet, &mock.api_url)
                    .expect("a client of the mock"),
            ),
            ws: socket(CoreMsg::Ws),
            ws_coarse: socket(CoreMsg::WsCoarse),
            ws_radar: socket(CoreMsg::WsRadar),
            ext: ExtLink::detached(),
        };
        let core = new_core(
            cfg,
            Network::Testnet,
            ExecMode::Paper,
            ExecMode::Paper,
            Vec::new(),
            None,
            None,
            Vec::new(),
            links,
        );
        let copy = core.copy_tx.clone();
        let epoch = core.panic.epoch.clone();
        let started = Instant::now();
        let task = tokio::spawn(core.run(rx));
        let handle = CoreHandle {
            tx,
            network: Network::Testnet,
            exec_mode: ExecMode::Paper,
            requested_mode: ExecMode::Paper,
            live_blockers: Vec::new(),
            copy,
            epoch,
            task: Some(task),
        };
        Desk {
            handle,
            seen: record(ui_rx),
            dir,
            started,
        }
    }

    /// The first push `check` accepts, with how long after the start it came.
    async fn first(&self, what: &str, check: impl Fn(&Value) -> bool) -> (Duration, Value) {
        let seen = self.seen.clone();
        let started = self.started;
        wait_for(what, || {
            let found = seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|(_, push)| check(push))
                .map(|(at, push)| (at.duration_since(started), push.clone()));
            async move { found }
        })
        .await
    }

    /// The latest push of kind `kind`.
    fn last(&self, kind: &str) -> Option<Value> {
        self.seen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .rev()
            .find(|(_, push)| push["t"] == kind)
            .map(|(_, push)| push.clone())
    }

    async fn stop(self) {
        let mut desk = self;
        desk.handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&desk.dir);
    }
}

/// Keeps the markets, the books and the hellos the core pushes, with the time they came.
fn record(mut ui: broadcast::Receiver<Arc<str>>) -> Seen {
    let seen = Seen::default();
    let keep = seen.clone();
    tokio::spawn(async move {
        loop {
            match ui.recv().await {
                Ok(text)
                    if [r#""t":"markets""#, r#""t":"book""#, r#""t":"hello""#]
                        .iter()
                        .any(|kind| text.contains(kind)) =>
                {
                    if let Ok(push) = serde_json::from_str::<Value>(&text) {
                        keep.lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push((Instant::now(), push));
                    }
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    seen
}

async fn mock() -> MockExchange {
    let (user, agent) = (Wallet::random().address(), Wallet::random().address());
    MockExchange::start(&user.to_hex(), &agent.to_hex()).await
}

fn coins(markets: &Value) -> Vec<String> {
    markets["markets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["coin"].as_str().map(String::from))
        .collect()
}

fn lists(markets: &Value, prefix: &str) -> bool {
    coins(markets).iter().any(|coin| coin.starts_with(prefix))
}

fn reads_of(mock: &MockExchange, kind: &str) -> usize {
    mock.info_requests()
        .iter()
        .filter(|read| read.kind() == kind)
        .count()
}

/// The first screen does not wait for the slowest dex: with the xyz dex's metadata held back, the
/// page is sent the main dex's markets and BTC's book, the hello names the dex that is still
/// read, and when the dex is released its markets join the list, after the main dex's, and
/// nothing is named any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_main_dex_and_btc_show_while_a_hip3_dex_is_still_pending() {
    let mock = mock().await;
    mock.hold_meta(HIP3_DEX, true);
    let desk = Desk::start(&mock);

    let (_, markets) = desk
        .first("the main dex's markets", |push| {
            push["t"] == "markets" && lists(push, "BTC")
        })
        .await;
    assert!(
        !lists(&markets, "xyz:"),
        "the dex is held: {:?}",
        coins(&markets)
    );
    assert!(
        !markets["markets"].as_array().unwrap().is_empty()
            && markets["markets"][0]["mark"]
                .as_f64()
                .is_some_and(|px| px > 0.0),
        "the rows carry prices from the first part"
    );
    desk.first("BTC's book", |push| {
        push["t"] == "book" && push["coin"] == "BTC"
    })
    .await;
    // the first screen can be there before the held dex's read has reached the exchange (it waits
    // for nothing of that dex), so the read is waited for; it stays open because it is held
    let probe = &mock;
    wait_for(
        "the held dex's read to be the one still open",
        || async move { (probe.meta_open().0 == 1).then_some(()) },
    )
    .await;
    let hello = desk
        .first("a hello that names the dex", |push| {
            push["t"] == "hello" && push["dexs_missing"] == json!([HIP3_DEX])
        })
        .await
        .1;
    assert_eq!(hello["markets_note"], "Still reading the xyz dex");
    assert!(
        desk.last("markets").is_some_and(|m| !lists(&m, "xyz:")),
        "no HIP-3 market was shown before its dex was read"
    );

    mock.hold_meta(HIP3_DEX, false);
    let (_, full) = desk
        .first("the HIP-3 markets", |push| {
            push["t"] == "markets" && lists(push, "xyz:")
        })
        .await;
    let listed = coins(&full);
    let first_hip3 = listed.iter().position(|c| c.starts_with("xyz:")).unwrap();
    assert!(
        listed[..first_hip3]
            .iter()
            .all(|c| !c.contains(':') && !c.starts_with('@')),
        "the main dex comes first: {listed:?}"
    );
    assert!(listed.iter().any(|c| c == "BTC"));
    desk.first("a hello that names nothing", |push| {
        push["t"] == "hello" && push["dexs_missing"] == json!([]) && push["markets_note"].is_null()
    })
    .await;
    desk.stop().await;
}

/// A dex whose read fails is named, left out and asked for again; the dexes before and after it
/// are in the list while it is missing (they are not held back by it), and the discovery does not
/// ask for more than it must: one read of the dex list, one of every dex, the spot markets, and
/// one more of the dex that failed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dex_that_fails_does_not_hold_the_rest_and_is_asked_for_again() {
    let mock = mock().await;
    mock.list_more_dexes(2);
    mock.refuse_meta(MORE_DEXES[0], 1);
    let desk = Desk::start(&mock);

    let (_, markets) = desk
        .first("the other dexes' markets and the note", |push| {
            push["t"] == "markets"
                && lists(push, "xyz:")
                && lists(push, &format!("{}:", MORE_DEXES[1]))
        })
        .await;
    assert!(
        !lists(&markets, &format!("{}:", MORE_DEXES[0])),
        "{:?}",
        coins(&markets)
    );
    let hello = desk
        .first("a hello that names the dex", |push| {
            push["t"] == "hello" && push["dexs_missing"] == json!([MORE_DEXES[0]])
        })
        .await
        .1;
    let note = hello["markets_note"].as_str().unwrap();
    assert!(
        note.starts_with(&format!("The {} dex did not answer", MORE_DEXES[0]))
            && note.contains("asking again"),
        "{note}"
    );

    // after the wait (3 s) the dex is read again and joins
    let (took, full) = desk
        .first("the dex that failed", |push| {
            push["t"] == "markets" && lists(push, &format!("{}:", MORE_DEXES[0]))
        })
        .await;
    assert!(
        took >= Duration::from_millis(2_900),
        "asked again too soon: {took:?}"
    );
    let listed = coins(&full);
    let (a, b) = (
        listed
            .iter()
            .position(|c| c.starts_with(&format!("{}:", MORE_DEXES[0])))
            .unwrap(),
        listed
            .iter()
            .position(|c| c.starts_with(&format!("{}:", MORE_DEXES[1])))
            .unwrap(),
    );
    assert!(
        a < b,
        "the dex joins in its place, before the next dex: {listed:?}"
    );
    desk.first("a hello that names nothing", |push| {
        push["t"] == "hello" && push["dexs_missing"] == json!([])
    })
    .await;

    assert_eq!(reads_of(&mock, "perpDexs"), 1);
    // the main dex, the three HIP-3 dexes, and the one that failed again
    assert_eq!(reads_of(&mock, "metaAndAssetCtxs"), 5);
    assert_eq!(reads_of(&mock, "spotMetaAndAssetCtxs"), 1);
    desk.stop().await;
}

/// At most [`hl_core::discovery::DEX_READS_IN_FLIGHT`] HIP-3 dexes are read at the same time:
/// with all ten held back, eight reads are open and no more; released, every dex is read and the
/// peak never passes the cap.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_more_dexes_than_the_cap_are_read_at_once() {
    use hl_core::discovery::DEX_READS_IN_FLIGHT;
    let mock = mock().await;
    mock.list_more_dexes(9);
    let all: Vec<&str> = std::iter::once(HIP3_DEX).chain(MORE_DEXES).collect();
    for dex in &all {
        mock.hold_meta(dex, true);
    }
    let desk = Desk::start(&mock);
    let probe = &mock;
    wait_for("the first wave of reads", || async move {
        (probe.meta_open().0 == DEX_READS_IN_FLIGHT).then_some(())
    })
    .await;
    // a moment for any read past the cap to show itself
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(mock.meta_open(), (DEX_READS_IN_FLIGHT, DEX_READS_IN_FLIGHT));
    // the first screen is up all the same
    desk.first("the main dex", |push| {
        push["t"] == "markets" && lists(push, "BTC")
    })
    .await;

    for dex in &all {
        mock.hold_meta(dex, false);
    }
    desk.first("every dex", |push| {
        push["t"] == "hello" && push["dexs_missing"] == json!([]) && push["dex_count"] == 11
    })
    .await;
    assert_eq!(
        reads_of(&mock, "metaAndAssetCtxs"),
        11,
        "the main dex and ten others, once each"
    );
    assert_eq!(mock.meta_open().1, DEX_READS_IN_FLIGHT);
    let listed = coins(&desk.last("markets").unwrap());
    for dex in &all {
        assert!(
            listed.iter().any(|c| c.starts_with(&format!("{dex}:"))),
            "{dex}"
        );
    }
    desk.stop().await;
}

fn parity_options(user: &hl_core::signing::Address) -> hip3::DiscoverOptions {
    hip3::DiscoverOptions {
        featured_dexs: Vec::new(),
        load_all_up_to: 16,
        user: Some(*user),
    }
}

/// What a market is, without the contexts that move with the exchange's clock.
fn fingerprint(universe: &Universe) -> Value {
    json!({
        "dexs": universe.dexs.iter().map(|d| json!([d.name, d.full_name, d.index, d.loaded])).collect::<Vec<_>>(),
        "fees": universe.user_fees,
        "fees_known": universe.user_fees_known,
        "markets": universe.markets.iter().map(|m| json!([
            m.coin, m.kind, m.dex, m.dex_index, m.index_in_meta, m.asset_id, m.sz_decimals,
            m.max_leverage, m.is_hip3, m.growth_mode, m.collateral_token, m.fees.taker,
            m.fees.maker, m.oi_cap_usd, m.base, m.quote,
        ])).collect::<Vec<_>>(),
    })
}

/// The discovery read in parallel makes the universe the sequential one does - the set of markets,
/// their order, the dexes, the fees of the account - with the same reads at the same weight, as the
/// request meter counts it and as the exchange received it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_parallel_discovery_makes_the_sequential_universe_at_the_same_weight() {
    let (user, agent) = (Wallet::random().address(), Wallet::random().address());
    let mock = MockExchange::start(&user.to_hex(), &agent.to_hex()).await;
    mock.list_more_dexes(9);
    let client = HlClient::with_test_endpoint(Network::Testnet, &mock.api_url).unwrap();
    let options = parity_options(&user);
    let host = client.host();

    let before = ip_weight::used(&host, now_ms());
    let mut sequential = hip3::discover(&client, &options).await.unwrap();
    let spot = hl_core::spot::discover_spot(&client, &sequential.user_fees)
        .await
        .unwrap();
    sequential.add_spot(spot);
    let middle = ip_weight::used(&host, now_ms());
    let sequential_reads = mock.info_requests().len();
    let parallel = hl_core::discovery::discover_universe(&client, &options)
        .await
        .unwrap();
    let after = ip_weight::used(&host, now_ms());

    assert_eq!(parallel.markets.len(), sequential.markets.len());
    assert!(
        parallel.markets.len() > 10,
        "{} markets",
        parallel.markets.len()
    );
    assert_eq!(fingerprint(&parallel), fingerprint(&sequential));
    assert_eq!(parallel.markets[0].coin, sequential.markets[0].coin);
    assert!(parallel.user_fees_known, "the account's own rates");

    // the same reads...
    let reads = mock.info_requests();
    let shape = |reads: &[crate::mock_exchange::MockInfo]| {
        let mut shape: Vec<String> = reads
            .iter()
            .map(|r| {
                format!(
                    "{} {}",
                    r.kind(),
                    r.request["dex"].as_str().unwrap_or_default()
                )
            })
            .collect();
        shape.sort();
        shape
    };
    assert_eq!(
        shape(&reads[sequential_reads..]),
        shape(&reads[..sequential_reads])
    );
    // ...at the weight the meter counted and the weight of what the exchange received
    let weight = |reads: &[crate::mock_exchange::MockInfo]| -> u32 {
        reads
            .iter()
            .map(|r| ip_weight::weight_of("/info", &r.request))
            .sum()
    };
    assert_eq!(middle - before, weight(&reads[..sequential_reads]));
    assert_eq!(after - middle, weight(&reads[sequential_reads..]));
    assert_eq!(
        after - middle,
        middle - before,
        "no read is added or left out"
    );
    // the account's fee rates, the dex list, eleven dexes and the spot markets: 20 each
    assert_eq!(after - middle, 20 * (1 + 1 + 11 + 1));
}

/// What a PAPER start asks of the exchange, counted two ways: the request meter, and the reads
/// the mock received. The discovery is the dex list, a read of every dex and the spot markets;
/// the clock is read twice; nothing is asked twice.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_reads_each_market_list_once_and_the_meter_counts_every_read() {
    let mock = mock().await;
    mock.list_more_dexes(2);
    let desk = Desk::start(&mock);
    desk.first("every dex", |push| {
        push["t"] == "hello" && push["dex_count"] == 4 && push["dexs_missing"] == json!([])
    })
    .await;
    // the clock (two reads) and the discovery's reads are all there is, once the start has settled
    let wanted = [
        "exchangeStatus",
        "perpDexs",
        "metaAndAssetCtxs",
        "spotMetaAndAssetCtxs",
    ];
    let settled = || {
        let reads = mock.info_requests();
        let weight: u32 = reads
            .iter()
            .map(|r| ip_weight::weight_of("/info", &r.request))
            .sum();
        (reads, weight)
    };
    let host = mock.api_url.clone();
    wait_for("the meter to hold what the mock received", || {
        let (reads, weight) = settled();
        let metered = ip_weight::used(&host, now_ms());
        async move { (metered == weight && !reads.is_empty()).then_some(()) }
    })
    .await;
    let (reads, weight) = settled();
    for kind in reads.iter().map(|r| r.kind()) {
        assert!(wanted.contains(&kind), "a PAPER start asked for {kind}");
    }
    assert_eq!(reads_of(&mock, "perpDexs"), 1);
    assert_eq!(
        reads_of(&mock, "metaAndAssetCtxs"),
        4,
        "the main dex and the three HIP-3 dexes"
    );
    assert_eq!(reads_of(&mock, "spotMetaAndAssetCtxs"), 1);
    assert_eq!(
        reads_of(&mock, "exchangeStatus"),
        2,
        "the ping and the clock"
    );
    // 2 + 2 for the clock, 20 for the list, 80 for the dexes, 20 for the spot markets
    assert_eq!(weight, 2 + 2 + 20 + 4 * 20 + 20);
    desk.stop().await;
}
