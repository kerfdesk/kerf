// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk against a mock Hyperliquid exchange over real sockets ([`crate::mock_exchange`]): a
//! Spot-Perp Cash & Carry in LIVE mode from the maker entry to the full unwind, what the browser is
//! shown on the way, and the Execution Journal and both CSV exports reconciled with the exchange's
//! own fill history.

use super::*;
use crate::config::AccountSection;
use crate::journal::{Range, TaskKind};
use crate::mock_exchange::{
    MockExchange, MockFill, BASE_TOKEN, FUNDING, PERP_COIN, SPOT_COIN, SPOT_NAME,
};
use std::path::PathBuf;
use std::sync::Mutex;

/// The longest one step of the run may take. A loaded CI machine is slow, not stuck: no step waits
/// on a timer of more than five seconds (the account snapshot, a pair settling on the fill stream).
/// It is a fuse against a hang and nothing else, and goes through `test_timing::fuse` like every
/// other (`KERF_TEST_FUSE_SCALE`); the polls below look every 50 ms and give up only at the fuse.
pub(super) const WAIT: Duration = Duration::from_secs(30);

/// A LIVE testnet desk whose clients talk to the mock, built from `Links` like `spawn` builds one,
/// with the agent wallet handed over and the journal in a folder of its own. `state` holds the
/// latest state push the browser got.
pub(super) struct LiveDesk {
    pub(super) handle: CoreHandle,
    state: Arc<Mutex<Value>>,
    pub(super) journal: PathBuf,
    pub(super) dir: PathBuf,
}

impl LiveDesk {
    pub(super) fn start(mock: &MockExchange, user: Address, agent: Wallet) -> LiveDesk {
        let dir = std::env::temp_dir().join(format!(
            "kerf-mock-exchange-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self::start_in(mock, user, agent, dir)
    }

    /// A desk on the config folder `dir`, with the journal and the standing store a real desk
    /// keeps there: a desk started on the folder of one that stopped is that desk restarted.
    pub(super) fn start_in(
        mock: &MockExchange,
        user: Address,
        agent: Wallet,
        dir: PathBuf,
    ) -> LiveDesk {
        Self::start_tweaked(mock, user, agent, dir, |_| {})
    }

    /// [`Self::start_in`] with `tweak` applied to the core before it runs (a setting of the core
    /// itself that no config or request reaches: the markets a desk prefers at its start).
    pub(super) fn start_tweaked(
        mock: &MockExchange,
        user: Address,
        agent: Wallet,
        dir: PathBuf,
        tweak: impl FnOnce(&mut Core),
    ) -> LiveDesk {
        let defaults = Config::default();
        let testnet = AccountSection {
            account_address: user.to_hex(),
            ..defaults.testnet.clone()
        };
        let cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            testnet,
            ..defaults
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
        let accounts = cfg.accounts(Network::Testnet);
        let journal = journal_path(&cfg, Network::Testnet, ExecMode::Live, Some(user));
        let mut core = new_core(
            cfg,
            Network::Testnet,
            ExecMode::Live,
            ExecMode::Live,
            Vec::new(),
            Some(user),
            Some(agent),
            accounts,
            links,
        );
        core.journal = Some(crate::journal::Journal::open(
            journal.clone(),
            crate::journal::JOURNAL_LIMIT,
        ));
        core.standing = crate::standing::StandingStore::open(crate::standing::standing_file(
            &dir,
            &Network::Testnet.to_string(),
            false,
            Some(&user.to_hex()),
        ));
        core.bot_open_memory();
        tweak(&mut core);
        let copy = core.copy_tx.clone();
        let epoch = core.panic.epoch.clone();
        let task = tokio::spawn(core.run(rx));
        let handle = CoreHandle {
            tx,
            network: Network::Testnet,
            exec_mode: ExecMode::Live,
            requested_mode: ExecMode::Live,
            live_blockers: Vec::new(),
            copy,
            epoch,
            task: Some(task),
        };
        LiveDesk {
            handle,
            state: watch_state(ui_rx),
            journal,
            dir,
        }
    }

    pub(super) fn state(&self) -> Value {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// The first state push `check` accepts; the test fails after `WAIT` with the last one seen.
    pub(super) async fn state_where(&self, what: &str, check: impl Fn(&Value) -> bool) -> Value {
        self.state_within(what, WAIT, check).await
    }

    /// [`Self::state_where`] for something the desk learns on a slower clock of its own than
    /// `WAIT` (the address budget is read once a minute while it has room): the test fails
    /// after `wait`.
    pub(super) async fn state_within(
        &self,
        what: &str,
        wait: Duration,
        check: impl Fn(&Value) -> bool,
    ) -> Value {
        let deadline = Instant::now() + crate::test_timing::fuse(wait);
        loop {
            let state = self.state();
            if check(&state) {
                return state;
            }
            // (the connection and the alerts first: a desk that waits for the fill stream says so there)
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {what}; ws: {}; alerts: {}; pairs: {}",
                state["ws"],
                state["alerts"],
                state["pairs"]
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// Keeps the latest `state` push of the desk.
pub(super) fn watch_state(mut ui: broadcast::Receiver<Arc<str>>) -> Arc<Mutex<Value>> {
    let latest = Arc::new(Mutex::new(Value::Null));
    let keep = latest.clone();
    tokio::spawn(async move {
        loop {
            match ui.recv().await {
                Ok(text) if text.contains(r#""t":"state""#) => {
                    if let Ok(state) = serde_json::from_str::<Value>(&text) {
                        if state["t"] == "state" {
                            *keep.lock().unwrap_or_else(|e| e.into_inner()) = state;
                        }
                    }
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    latest
}

/// Polls `probe` every 50 ms until it gives a value; fails the test after `WAIT`.
pub(super) async fn wait_for<T, F, Fut>(what: &str, mut probe: F) -> T
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Option<T>>,
{
    let deadline = Instant::now() + crate::test_timing::fuse(WAIT);
    loop {
        if let Some(value) = probe().await {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Waits until the mock holds the desk's subscription `kind` for `key`.
pub(super) async fn subscribed(mock: &MockExchange, kind: &str, key: &str) {
    let what = format!("the desk's {kind} subscription for {key}");
    wait_for(&what, || async {
        mock.is_subscribed(kind, key).then_some(())
    })
    .await;
}

/// Waits until the desk's own book of `coin` has its best ask at `ask` (what a test that just
/// moved the mock's book needs before it asks the desk for something that reads the book).
pub(super) async fn book_ask_is(desk: &LiveDesk, coin: &str, ask: f64) {
    wait_for(
        &format!("the desk's book of {coin} at an ask of {ask}"),
        || async {
            let impact = desk
                .handle
                .request(ApiRequest::Impact {
                    coin: coin.to_string(),
                    is_buy: true,
                    usd: 20.0,
                })
                .await
                .ok()?;
            impact["touch_px"]
                .as_f64()
                .filter(|touch| (touch - ask).abs() < 1e-9)
                .map(|_| ())
        },
    )
    .await;
}

pub(super) fn pair(state: &Value, id: u64) -> Value {
    state["pairs"]
        .as_array()
        .and_then(|pairs| pairs.iter().find(|p| p["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

pub(super) fn number(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(f64::NAN)
}

pub(super) fn size(value: &Value) -> Decimal {
    value
        .as_str()
        .and_then(|s| Decimal::from_str(s).ok())
        .unwrap_or_else(|| panic!("not a size: {value}"))
}

/// The texts of one state push a person reads: the pairs' events and reasons, the execution log,
/// the alerts.
pub(super) fn texts_shown(state: &Value) -> Vec<String> {
    let mut texts = Vec::new();
    for task in state["pairs"].as_array().into_iter().flatten() {
        texts.extend(
            task["events"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|e| e["text"].as_str().map(String::from)),
        );
        texts.extend(task["reason"].as_str().map(String::from));
    }
    for row in state["exec_log"].as_array().into_iter().flatten() {
        texts.extend(
            ["detail", "result"]
                .iter()
                .filter_map(|key| row[*key].as_str().map(String::from)),
        );
    }
    texts.extend(
        state["alerts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["message"].as_str().map(String::from)),
    );
    texts
}

/// Whether a pair's card has booked the fee of every fill the exchange reported. An IOC is sized
/// from its answer, but its fee comes with its fill on the stream, which may arrive later.
pub(super) fn fees_booked(p: &Value, fills: &[MockFill]) -> bool {
    let fees = |coin: &str| {
        fills
            .iter()
            .filter(|f| f.coin == coin)
            .map(|f| to_f64(f.fee_usd()))
            .sum::<f64>()
    };
    (number(&p["leg_a"]["fees_usd"]) - fees(SPOT_COIN)).abs() < 1e-9
        && (number(&p["leg_b"]["fees_usd"]) - fees(PERP_COIN)).abs() < 1e-9
}

/// The pair's PnL from the exchange's fills: the cash both legs traded, what each leg still holds
/// at the mid the card shows, less the fees paid in USDC (the fee of a spot buy is missing from the
/// tokens held, so the mark has it already).
fn pnl_from_fills(fills: &[MockFill], mid_a: f64, mid_b: f64) -> f64 {
    let (mut pnl, mut held_a, mut held_b) = (0.0, Decimal::ZERO, Decimal::ZERO);
    for fill in fills {
        let cash = to_f64(fill.px * fill.sz);
        pnl += if fill.is_buy { -cash } else { cash };
        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        if fill.fee_token == "USDC" {
            pnl -= to_f64(fill.fee);
        }
        if fill.coin == SPOT_COIN {
            held_a += if fill.fee_token == "USDC" {
                signed
            } else {
                signed - fill.fee
            };
        } else {
            held_b += signed;
        }
    }
    pnl + to_f64(held_a) * mid_a + to_f64(held_b) * mid_b
}

/// The clients that may talk to the mock exist in test builds only: hl-core's `test-endpoints` is
/// asked for by this crate's dev-dependency alone, which resolver 2 keeps out of every build of the
/// binaries - never by a normal dependency, a feature of this crate or hl-core's defaults.
#[test]
fn loopback_clients_stay_out_of_the_shipped_binary() {
    let manifest =
        |path: &str| -> toml::Table { std::fs::read_to_string(path).unwrap().parse().unwrap() };
    let kerf = manifest(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"));
    let hl_core = manifest(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../hl-core/Cargo.toml"
    ));
    let workspace = manifest(concat!(env!("CARGO_MANIFEST_DIR"), "/../../Cargo.toml"));
    let asks = |section: Option<&toml::Value>| {
        section
            .and_then(|s| s.get("hl-core"))
            .and_then(|d| d.get("features"))
            .and_then(|f| f.as_array())
            .is_some_and(|f| f.iter().any(|v| v.as_str() == Some("test-endpoints")))
    };
    assert!(
        asks(kerf.get("dev-dependencies")),
        "the mock test needs the feature"
    );
    assert!(!asks(kerf.get("dependencies")));
    let targets = kerf
        .get("target")
        .and_then(|t| t.as_table())
        .into_iter()
        .flat_map(|t| t.values());
    for target in targets {
        assert!(!asks(target.get("dependencies")), "{target}");
    }
    for (name, enables) in kerf["features"].as_table().unwrap() {
        assert!(
            !enables
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str().is_some_and(|f| f.contains("test-endpoints"))),
            "feature {name}"
        );
    }
    let core_features = hl_core["features"].as_table().unwrap();
    assert!(!core_features["default"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str() == Some("test-endpoints")));
    assert_eq!(
        core_features["test-endpoints"].as_array().map(Vec::len),
        Some(0),
        "it turns nothing else on"
    );
    assert_eq!(
        workspace["workspace"]["resolver"].as_str(),
        Some("2"),
        "resolver 1 would build the binaries with dev-dependency features"
    );
}

/// What the Pairs form sends for a carry with its defaults: maker unwind, shield on, Funding Guard
/// on (exit below 0% APR for 15 minutes), a $250 slice.
pub(super) fn carry_params() -> PairParams {
    PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: SPOT_COIN.into(),
        leg_b: PERP_COIN.into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: default_max_chase(),
        slice_usd: Some(250.0),
        close_mode: Some(CloseMode::Maker),
        shield_enabled: Some(true),
        funding_guard: Some(FundingGuardConfig {
            min_net_apr_pct: 0.0,
            sustain_ms: 15 * 60_000,
        }),
        kind: PairKind::Carry,
    }
}

/// The whole carry against an exchange that answers like Hyperliquid: the spot bought passively
/// (the taker sells into the resting bid in three pieces, after the desk followed a bid that stepped
/// in front of it with `batchModify`), each piece hedged at once with a perp IOC short of the gross
/// base quantity, the state the card shows, then Unwind Carry (the spot sold passively, re-priced
/// once by cancel + replace, the short bought back in step), and finally the journal, its CSV, the
/// session CSV and the account on the exchange agreeing to the cent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_carry_round_trip_reconciles_with_the_exchange() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    let (handle, exchange) = (&desk.handle, &mock);

    // Up: markets discovered (the spot pair linked to its perp), the account verified, both
    // balances read - the preview says the account pays for $100 a leg.
    let preview = wait_for("a carry preview with the funds", || async move {
        let request = ApiRequest::CarryPreview {
            spot: SPOT_COIN.into(),
            perp: PERP_COIN.into(),
            usd: 100.0,
        };
        handle
            .request(request)
            .await
            .ok()
            .filter(|p| p["funds_ok"] == true)
    })
    .await;
    assert_eq!(
        (
            preview["name"].as_str(),
            preview["account_mode"].as_str(),
            preview["base_sz"].as_f64()
        ),
        (Some(SPOT_NAME), Some("standard"), Some(2.5)),
        "{preview}"
    );
    // The Pairs form follows the two legs, their books arrive; the dead man's switch is turned on.
    handle
        .request(ApiRequest::PairWatch(Some(PairWatchParams {
            leg_a: SPOT_COIN.into(),
            leg_b: PERP_COIN.into(),
            long_spread: true,
            beta: 1.0,
        })))
        .await
        .unwrap();
    for coin in [SPOT_COIN, PERP_COIN] {
        wait_for("the two books", || async move {
            handle
                .request(ApiRequest::Impact {
                    coin: coin.into(),
                    is_buy: true,
                    usd: 50.0,
                })
                .await
                .ok()
        })
        .await;
    }
    handle
        .request(ApiRequest::DmsEnable { on: true })
        .await
        .unwrap();

    // The entry.
    let id = handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect("the carry starts")["id"]
        .as_u64()
        .unwrap();
    let open = desk
        .state_where(
            "the carry open, hedged, every fee booked, the wallet read again",
            |state| {
                let p = pair(state, id);
                let held = state["spot"]["holdings"].as_array().is_some_and(|h| {
                    h.iter()
                        .any(|t| t["token"] == BASE_TOKEN && number(&t["total"]) > 2.4)
                });
                p["state"] == "open"
                    && p["leg_b"]["position"] == "-2.5"
                    && p["funding_guard"]["net_apr_pct"].is_number()
                    && held
                    && fees_booked(&p, &exchange.fills())
            },
        )
        .await;
    let p = pair(&open, id);
    let fills = mock.fills();
    let spot_buys: Vec<&MockFill> = fills
        .iter()
        .filter(|f| f.coin == SPOT_COIN && f.is_buy)
        .collect();
    let perp_sells: Vec<&MockFill> = fills
        .iter()
        .filter(|f| f.coin == PERP_COIN && !f.is_buy)
        .collect();
    assert_eq!(
        fills.len(),
        spot_buys.len() + perp_sells.len(),
        "{fills:#?}"
    );
    // the resting bid was hit in three pieces, each a maker fill paying 4 bps in the token bought
    // and no builder fee (builder codes do not apply to the buying side of spot)
    assert_eq!(spot_buys.len(), 3, "{fills:#?}");
    for fill in &spot_buys {
        assert!(
            !fill.crossed && fill.fee_token == BASE_TOKEN && fill.builder_fee.is_none(),
            "{fill:?}"
        );
        assert_eq!(
            fill.fee,
            (fill.sz * Decimal::from_str("0.0004").unwrap()).round_dp(8),
            "{fill:?}"
        );
    }
    let bought: Decimal = spot_buys.iter().map(|f| f.sz).sum();
    let fee_in_tokens: Decimal = spot_buys.iter().map(|f| f.fee).sum();
    assert_eq!(bought, Decimal::from_str("2.5").unwrap());
    // Hedge sizing: the short is the gross base quantity bought, the wallet holds what the fee left.
    let shorted: Decimal = perp_sells.iter().map(|f| f.sz).sum();
    assert_eq!(shorted, bought, "{fills:#?}");
    assert_eq!(size(&p["leg_b"]["position"]), -bought);
    assert_eq!(size(&p["leg_a"]["position"]), bought - fee_in_tokens);
    assert_eq!(mock.spot_total(BASE_TOKEN), bought - fee_in_tokens);
    assert_eq!(
        mock.perp_positions(),
        vec![(PERP_COIN.to_string(), -bought)]
    );
    for fill in &perp_sells {
        assert!(
            // the hedge takes: no builder code on it, so no builder fee on its fills
            fill.crossed && fill.fee_token == "USDC" && fill.builder_fee.is_none(),
            "{fill:?}"
        );
    }
    let hedge_orders: HashSet<u64> = perp_sells.iter().map(|f| f.oid).collect();
    assert_eq!(
        p["hedges"].as_u64(),
        Some(hedge_orders.len() as u64),
        "one hedge per IOC the exchange filled"
    );
    assert_eq!(
        (
            p["chase"]["filled_sz"].as_str(),
            p["chase"]["outcome"].as_str()
        ),
        (Some("2.5"), Some("done"))
    );
    // Delta: the tokens held against the tokens short, at the spot mid - the fee kept in the token.
    let (mid_a, mid_b) = (number(&p["leg_a"]["mid"]), number(&p["leg_b"]["mid"]));
    assert!(
        (number(&p["unhedged_usd"]) - to_f64(-fee_in_tokens) * mid_a).abs() < 1e-9,
        "{p}"
    );
    // PnL and fees, from the exchange's own fills at the mids the card shows.
    assert!(
        (number(&p["pnl_usd"]) - pnl_from_fills(&fills, mid_a, mid_b)).abs() < 1e-6,
        "{p}"
    );
    let fees_of = |coin: &str| {
        fills
            .iter()
            .filter(|f| f.coin == coin)
            .map(|f| to_f64(f.fee_usd()))
            .sum::<f64>()
    };
    assert!(
        (number(&p["leg_a"]["fees_usd"]) - fees_of(SPOT_COIN)).abs() < 1e-9,
        "{p}"
    );
    assert!(
        (number(&p["leg_b"]["fees_usd"]) - fees_of(PERP_COIN)).abs() < 1e-9,
        "{p}"
    );
    // Funding guard: armed, collecting the perp's funding.
    let guard = &p["funding_guard"];
    assert_eq!(
        (
            guard["config"]["min_net_apr_pct"].as_f64(),
            guard["config"]["sustain_ms"].as_u64(),
            guard["tripped"].as_bool()
        ),
        (Some(0.0), Some(900_000), Some(false)),
        "{guard}"
    );
    assert!(guard["below_since_ms"].is_null(), "{guard}");
    assert!(
        (number(&guard["net_apr_pct"]) - funding_apr_pct(FUNDING.parse().unwrap())).abs() < 1e-9,
        "{guard}"
    );
    // The wallet as shown, and every text naming the pair HYPE/USDC, never its wire coin.
    let holding = open["spot"]["holdings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["token"] == BASE_TOKEN)
        .cloned()
        .unwrap();
    assert_eq!(
        (holding["market"].as_str(), holding["name"].as_str()),
        (Some(SPOT_COIN), Some(SPOT_NAME)),
        "{holding}"
    );
    assert!(
        (number(&holding["total"]) - to_f64(bought - fee_in_tokens)).abs() < 1e-12,
        "{holding}"
    );
    let texts = texts_shown(&open);
    assert!(
        texts
            .iter()
            .any(|t| t.contains(&format!("buy 2.5 {SPOT_NAME} on spot"))),
        "{texts:#?}"
    );
    assert!(
        texts.iter().all(|t| !t.contains(SPOT_COIN)),
        "a wire coin in a text: {texts:#?}"
    );

    // Unwind Carry: the card sends the pair's close mode.
    handle
        .request(ApiRequest::PairClose {
            id: id as u32,
            mode: Some(CloseMode::Maker),
        })
        .await
        .unwrap();
    let closed = desk
        .state_where("the carry closed, every fee booked", |state| {
            let p = pair(state, id);
            p["state"] == "closed" && fees_booked(&p, &exchange.fills())
        })
        .await;
    let p = pair(&closed, id);
    wait_for("nothing open on the exchange", || async move {
        (exchange.open_orders() == 0 && exchange.perp_positions().is_empty()).then_some(())
    })
    .await;
    let fills = mock.fills();
    let spot_sells: Vec<&MockFill> = fills
        .iter()
        .filter(|f| f.coin == SPOT_COIN && !f.is_buy)
        .collect();
    let perp_buys: Vec<&MockFill> = fills
        .iter()
        .filter(|f| f.coin == PERP_COIN && f.is_buy)
        .collect();
    // the resting ask was lifted in three pieces: maker fills paying 4 bps in USDC, with no
    // KERF fee (a pair's leg); every piece was followed by a reduce-only IOC on the perp
    assert_eq!(spot_sells.len(), 3, "{fills:#?}");
    for fill in &spot_sells {
        let notional = fill.px * fill.sz;
        assert!(
            !fill.crossed && fill.fee_token == "USDC" && fill.builder_fee.is_none(),
            "{fill:?}"
        );
        assert_eq!(
            fill.fee,
            (notional * Decimal::from_str("0.0004").unwrap()).round_dp(6),
            "{fill:?}"
        );
    }
    assert!(
        perp_buys
            .iter()
            .all(|f| f.crossed && f.builder_fee.is_none()),
        "{fills:#?}"
    );
    assert_eq!(
        perp_buys.iter().map(|f| f.sz).sum::<Decimal>(),
        shorted,
        "the whole short bought back"
    );
    // What is left of the spot is the fee's crumb below one lot (0.01): by design it stays.
    let sold: Decimal = spot_sells.iter().map(|f| f.sz).sum();
    let dust = bought - fee_in_tokens - sold;
    assert!(
        dust > Decimal::ZERO && dust < Decimal::from_str("0.01").unwrap(),
        "{dust}"
    );
    assert_eq!(mock.spot_total(BASE_TOKEN), dust);
    assert_eq!(
        (size(&p["leg_a"]["position"]), size(&p["leg_b"]["position"])),
        (dust, Decimal::ZERO),
        "{p}"
    );
    assert_eq!(p["reason"], "closed by user", "{p}");
    let (mid_a, mid_b) = (number(&p["leg_a"]["mid"]), number(&p["leg_b"]["mid"]));
    assert!(
        (number(&p["pnl_usd"]) - pnl_from_fills(&fills, mid_a, mid_b)).abs() < 1e-6,
        "{p}"
    );
    let texts = texts_shown(&closed);
    assert!(
        texts
            .iter()
            .any(|t| t.contains(&format!("maker close: working 2.49 {SPOT_NAME} passively"))),
        "{texts:#?}"
    );
    assert!(
        texts.iter().all(|t| !t.contains(SPOT_COIN)),
        "a wire coin in a text: {texts:#?}"
    );
    // The desk sees the account flat too (after its next account snapshot).
    desk.state_where("no position and no order on the desk", |state| {
        state["orders"].as_array().is_some_and(Vec::is_empty)
            && state["positions"]
                .as_array()
                .is_some_and(|p| p.iter().all(|x| number(&x["szi"]) == 0.0))
    })
    .await;
    // The dead man's switch was armed while the carry worked and disarmed once it was done.
    let switch = wait_for("the dead man's switch disarmed", || async move {
        let (log, armed, fired) = exchange.dead_mans_switch();
        (armed.is_none() && log.last() == Some(&None)).then_some((log, fired))
    })
    .await;
    assert!(
        switch.0.iter().any(Option::is_some) && switch.1 == 0,
        "{switch:?}"
    );

    // The Execution Journal, its CSV export and the session CSV against the exchange.
    let info = handle.request(ApiRequest::JournalInfo).await.unwrap();
    let path = PathBuf::from(info["path"].as_str().unwrap());
    assert_eq!(path, desk.journal);
    // a pair's task line is written once its close is settled on the fill stream
    let data = wait_for("the carry's task line in the journal", || {
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        let written = data.tasks.iter().any(|t| t.kind == TaskKind::Carry);
        async move { written.then_some(data) }
    })
    .await;
    let fills = mock.fills();
    let name_of = |fill: &MockFill| {
        if fill.coin == SPOT_COIN {
            SPOT_NAME
        } else {
            PERP_COIN
        }
    };
    assert_eq!(data.fills.len(), fills.len(), "one journal line per fill");
    assert_eq!(data.skipped_lines, 0);
    let close = |journal: Option<f64>, exchange: Decimal| {
        journal.is_some_and(|j| (j - to_f64(exchange)).abs() < 1e-9)
    };
    for fill in &fills {
        let entry = data
            .fills
            .iter()
            .find(|e| e.fill.tid == fill.tid)
            .unwrap_or_else(|| panic!("fill {} not in the journal", fill.tid));
        let j = &entry.fill;
        assert_eq!(
            (j.coin.as_str(), j.name.as_str(), j.is_buy, j.maker, j.t_ms),
            (
                fill.coin.as_str(),
                name_of(fill),
                fill.is_buy,
                !fill.crossed,
                fill.time
            ),
            "{fill:?}"
        );
        assert_eq!((j.px, j.sz), (to_f64(fill.px), to_f64(fill.sz)), "{fill:?}");
        assert!(close(j.fee_usd, fill.fee_usd()), "fee {j:?} vs {fill:?}");
        assert_eq!(
            j.builder_fee_usd,
            fill.builder_fee.map(to_f64),
            "builder fee {j:?} vs {fill:?}"
        );
        assert!(
            close(j.realized_pnl_usd, fill.closed_pnl),
            "realized PnL {j:?} vs {fill:?}"
        );
        assert_eq!(j.owner, format!("engine#{id}"));
    }
    let sum = |field: fn(&MockFill) -> Decimal| to_f64(fills.iter().map(field).sum::<Decimal>());
    let (fees, builder, realized) = (
        sum(MockFill::fee_usd),
        sum(|f| f.builder_fee.unwrap_or_default()),
        sum(|f| f.closed_pnl),
    );
    // a spot buy's fee is kept in the token: the sale's closedPnl carries it already
    let in_kind = sum(|f| {
        if f.coin == SPOT_COIN && f.is_buy {
            f.fee_usd()
        } else {
            Decimal::ZERO
        }
    });
    let total = data.summary(Range::All, 0, 0).total;
    let cents = |usd: f64| (usd * 100.0).round() as i64;
    for (what, journal, exchange) in [
        ("fees", total.fees_usd, fees),
        ("builder fees", total.builder_fees_usd, builder),
        ("realized PnL", total.realized_pnl_usd, realized),
        ("net PnL", total.net_pnl_usd, realized - (fees - in_kind)),
    ] {
        assert!(
            cents(journal) == cents(exchange) && (journal - exchange).abs() < 1e-6,
            "{what}: journal {journal} vs exchange {exchange}"
        );
    }
    assert_eq!(total.trades, fills.len() as u64);
    // the carry's task: the volume of its passive spot legs
    let task = data
        .tasks
        .iter()
        .find(|t| t.kind == TaskKind::Carry)
        .unwrap();
    assert_eq!(
        (task.id, task.coin.as_str(), task.name.as_str()),
        (id, SPOT_COIN, SPOT_NAME)
    );
    let passive: f64 = fills
        .iter()
        .filter(|f| f.coin == SPOT_COIN)
        .map(|f| to_f64(f.px * f.sz))
        .sum();
    assert!(
        (task.volume_usd - passive).abs() < 1e-6,
        "{task:?} vs {passive}"
    );
    // /api/journal.csv (the session range) and Export Session CSV: a row per fill, the same cents
    let journal_csv = data.csv(info["session_start_ms"].as_u64().unwrap());
    let session_csv = handle.request(ApiRequest::SessionCsv).await.unwrap()["csv"]
        .as_str()
        .unwrap()
        .to_string();
    for (export, csv) in [
        ("journal CSV", journal_csv.as_str()),
        ("session CSV", session_csv.as_str()),
    ] {
        let rows: Vec<Vec<&str>> = csv
            .lines()
            .skip(1)
            .filter(|line| !line.is_empty())
            .map(|line| line.split(',').collect())
            .collect();
        assert_eq!(rows.len(), fills.len(), "{export}:\n{csv}");
        for fill in &fills {
            let row = rows
                .iter()
                .find(|r| r[1] == fill.tid.to_string())
                .unwrap_or_else(|| panic!("{export}: no row for {}", fill.tid));
            let market = if fill.coin.starts_with('@') {
                format!("'{}", fill.coin)
            } else {
                fill.coin.clone()
            };
            let side = if fill.is_buy { "BUY" } else { "SELL" };
            let liquidity = if fill.crossed { "taker" } else { "maker" };
            assert_eq!(
                (row[2], row[3], row[5], row[9]),
                (market.as_str(), name_of(fill), side, liquidity),
                "{export}: {row:?}"
            );
            assert_eq!(
                row[10],
                format!("{:.6}", to_f64(fill.fee_usd())),
                "{export} fee: {row:?}"
            );
            assert_eq!(
                row[11],
                fill.builder_fee
                    .map(|b| format!("{:.6}", to_f64(b)))
                    .unwrap_or_default(),
                "{export} builder fee: {row:?}"
            );
            if export == "journal CSV" {
                assert_eq!(
                    row[12],
                    format!("{:.6}", to_f64(fill.closed_pnl)),
                    "{export} realized PnL: {row:?}"
                );
            }
        }
    }

    // Everything the desk asked for is something the mock answers like the exchange.
    let coverage = mock.coverage();
    assert!(coverage.unknown.is_empty(), "{:?}", coverage.unknown);
    let info_types = [
        "exchangeStatus",
        "userFees",
        "perpDexs",
        "metaAndAssetCtxs",
        "spotMetaAndAssetCtxs",
        "userRole",
        "maxBuilderFee",
        "userAbstraction",
        "frontendOpenOrders",
        "userFillsByTime",
        "clearinghouseState",
        "spotClearinghouseState",
        "userRateLimit",
        "fundingHistory",
    ];
    for kind in info_types {
        assert!(
            coverage.info.contains_key(kind),
            "never asked for {kind}: {:?}",
            coverage.info
        );
    }
    for kind in [
        "l2",
        "bbo",
        "trades",
        "activeAssetCtx",
        "orderUpdates",
        "userFills",
        "fastAssetCtxs",
        "pac",
        "assetCtxs",
    ] {
        assert!(
            coverage.subscriptions.contains_key(kind),
            "never subscribed to {kind}: {:?}",
            coverage.subscriptions
        );
    }
    // (1.2.3) the contexts come from the documented `pac` stream; `assetCtxs` (not in the docs) is
    // asked for as an optional source of the premium and the impact prices, and nothing else
    assert!(
        coverage.subscriptions.contains_key("pac"),
        "{:?}",
        coverage.subscriptions
    );
    for kind in ["order", "batchModify", "cancel", "scheduleCancel"] {
        assert!(
            coverage.actions.contains_key(kind),
            "never sent {kind}: {:?}",
            coverage.actions
        );
    }
    eprintln!(
        "mock exchange run: {} fills, fees ${fees:.6} (builder ${builder:.6}), realized ${realized:.6}; info {:?}; subscriptions {:?}; actions {:?}",
        fills.len(),
        coverage.info,
        coverage.subscriptions,
        coverage.actions
    );
    // Nothing went wrong on the way: no critical alert (a lost connection, a refused order, a rate
    // limit, an imbalance) in the whole run.
    let last = desk.state();
    let critical: Vec<&Value> = last["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["level"] == "critical")
        .collect();
    assert!(critical.is_empty(), "{critical:#?}");
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}
