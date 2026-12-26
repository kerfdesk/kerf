// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Market discovery read in parallel and handed over as it arrives.
//!
//! [`crate::hip3::discover`] reads the markets in a fixed order and returns once every one of them is
//! in: the first screen waits for the slowest dex. This module reads the same requests (`userFees`
//! of the account, `perpDexs`, `metaAndAssetCtxs` of every dex to be loaded and
//! `spotMetaAndAssetCtxs`) at the same weight, but starts the ones that do not depend on another
//! together and hands each answer over the moment it is here ([`DiscoveryPart`]):
//!
//! 1. at once: the account's fee rates, the dex list and the main dex (Hyperliquid's own perps,
//!    BTC among them). The main dex is the first part, always: whatever else answers before it is
//!    held back until it has been handed over, so a host can show its first screen on it.
//! 2. when the main dex is in: the spot markets (on the connection the main dex just freed; they
//!    are the biggest answer and not needed for the first screen).
//! 3. when the dex list is in: the HIP-3 dexes, at most [`DEX_READS_IN_FLIGHT`] at a time, each as
//!    its own part. One that fails ([`DiscoveryPart::DexFailed`]) neither delays nor breaks the
//!    others.
//!
//! [`Universe::apply_part`] puts the parts together in the order a sequential read gives, so a
//! universe made of the parts is the one [`crate::hip3::discover`] returns whatever the order they came
//! in. [`discover_universe`] does exactly that, for a host that wants the whole of it at once.
//!
//! Every request goes through [`HlClient::info`], so the request meter counts each as before; the
//! requests are the same ones, only no longer one after the other.

use crate::client::HlClient;
use crate::hip3::{
    fetch_user_fees, parse_dex_markets, DexInfo, DiscoverOptions, Market, PerpDexWire, Universe,
    UserFeeRates,
};
use crate::spot::parse_spot_markets;
use crate::{Error, Result};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

/// How many HIP-3 dexes are read at the same time. Each read is a connection of its own (the
/// client speaks HTTP/1.1), and a connection costs a TCP and a TLS handshake. Eight stays under
/// the eleven the discovery has always opened at once (mainnet has ten HIP-3 dexes and the main
/// one), covers all but two of them in the first wave - the rest go on connections that are warm
/// by then - and leaves the first screen's own reads (the main dex, the dex list, the spot
/// markets, the clock) their share of the sockets and of the line.
pub const DEX_READS_IN_FLIGHT: usize = 8;

/// A dex to be read: its place in the dex list, and the open-interest caps the list carries
/// (they belong to the markets of the dexes, not to the list).
#[derive(Debug, Clone)]
pub struct DexPlan {
    pub info: DexInfo,
    pub caps: Arc<HashMap<String, f64>>,
}

/// What one request of the discovery brought.
#[derive(Debug)]
pub enum DiscoveryPart {
    /// Hyperliquid's own perps, priced at the account's fee rates. Always the first part.
    Main(Universe),
    /// The dex list: every dex the exchange lists (none of them read yet, so none `loaded`), and
    /// the names of those the discovery will read.
    Dexes {
        listed: Vec<DexInfo>,
        reading: Vec<String>,
    },
    /// The markets of one HIP-3 dex.
    Dex { plan: DexPlan, markets: Vec<Market> },
    /// A HIP-3 dex that could not be read (a host may ask for it again: [`read_dex`]).
    DexFailed { plan: DexPlan, error: String },
    /// The dex list could not be read: which HIP-3 dexes there are is not known.
    DexListFailed(String),
    /// The spot markets.
    Spot(Vec<Market>),
    /// The spot markets could not be read: the desk trades perps and says why.
    SpotFailed(String),
}

/// The account's fee rates, as a read that is started once and awaited by several.
type SharedFees<'a> = Shared<BoxFuture<'a, (UserFeeRates, bool)>>;

/// What the discovery's concurrent reads come back with.
enum Event {
    Main(Result<Universe>),
    List(Result<Vec<Option<PerpDexWire>>>),
    Dex(DexPlan, Result<Vec<Market>>),
    Spot(Result<Vec<Market>>),
}

fn main_dex() -> DexInfo {
    DexInfo {
        name: String::new(),
        full_name: "Hyperliquid".to_string(),
        deployer: None,
        index: 0,
        loaded: true,
    }
}

/// The dexes of a dex list, and which of them are read: the main dex always (it is no part of the
/// plan: it is read on its own), every dex when there are at most `load_all_up_to`, else the
/// featured ones. A `null` anywhere but at index 0 is a removed dex, skipped without shifting the
/// indices of the ones after it.
fn plan_dexes(
    dex_list: &[Option<PerpDexWire>],
    options: &DiscoverOptions,
) -> (Vec<DexInfo>, Vec<DexPlan>) {
    let load_all = dex_list.len() <= options.load_all_up_to;
    let caps: Arc<HashMap<String, f64>> = Arc::new(
        dex_list
            .iter()
            .flatten()
            .flat_map(|dex| dex.oi_caps())
            .collect(),
    );
    let (mut listed, mut plans) = (Vec::new(), Vec::new());
    for (index, entry) in dex_list.iter().enumerate() {
        let (name, full_name) = match entry {
            None if index == 0 => (String::new(), "Hyperliquid".to_string()),
            None => continue,
            Some(dex) => (dex.name.clone(), dex.full_name.clone()),
        };
        let wanted = load_all || options.featured_dexs.contains(&name);
        let info = DexInfo {
            name,
            full_name,
            deployer: entry.as_ref().and_then(|dex| dex.deployer.clone()),
            index: index as u32,
            loaded: index == 0,
        };
        if index != 0 && wanted {
            plans.push(DexPlan {
                info: info.clone(),
                caps: caps.clone(),
            });
        }
        listed.push(info);
    }
    (listed, plans)
}

/// The markets of one HIP-3 dex, priced at `fees`, with their open-interest caps.
pub async fn read_dex(
    client: &HlClient,
    plan: &DexPlan,
    fees: &UserFeeRates,
) -> Result<Vec<Market>> {
    let raw: Value = client
        .info_kept(
            json!({ "type": "metaAndAssetCtxs", "dex": plan.info.name }),
            crate::client::DISCOVERY_KEPT_MS,
        )
        .await?;
    let mut markets = parse_dex_markets(&plan.info.name, plan.info.index, &raw, fees)?;
    for market in &mut markets {
        market.oi_cap_usd = plan.caps.get(&market.coin).copied();
    }
    Ok(markets)
}

/// The dex list as a plan: every dex listed, and the HIP-3 dexes to read. For a host that asks
/// again for what did not come the first time.
pub async fn read_dex_list(
    client: &HlClient,
    options: &DiscoverOptions,
) -> Result<(Vec<DexInfo>, Vec<DexPlan>)> {
    let list: Vec<Option<PerpDexWire>> = client
        .info_kept(
            json!({ "type": "perpDexs" }),
            crate::client::DISCOVERY_KEPT_MS,
        )
        .await?;
    Ok(plan_dexes(&list, options))
}

async fn read_main(client: &HlClient, fees: SharedFees<'_>) -> Result<Universe> {
    let request = client.info_kept::<Value>(
        json!({ "type": "metaAndAssetCtxs", "dex": "" }),
        crate::client::DISCOVERY_KEPT_MS,
    );
    let ((rates, known), raw) = futures_util::future::join(fees, request).await;
    let markets = parse_dex_markets("", 0, &raw?, &rates)?;
    let mut universe = Universe::from_markets(markets);
    universe.dexs = vec![main_dex()];
    universe.user_fees = rates;
    universe.user_fees_known = known;
    Ok(universe)
}

async fn read_spot(client: &HlClient, fees: SharedFees<'_>) -> Result<Vec<Market>> {
    let request = client.info_kept::<Value>(
        json!({ "type": "spotMetaAndAssetCtxs" }),
        crate::client::DISCOVERY_KEPT_MS,
    );
    let ((rates, _), raw) = futures_util::future::join(fees, request).await;
    Ok(parse_spot_markets(&raw?, &rates))
}

async fn read_planned_dex(
    client: &HlClient,
    plan: DexPlan,
    fees: SharedFees<'_>,
) -> (DexPlan, Result<Vec<Market>>) {
    let request = client.info_kept::<Value>(
        json!({ "type": "metaAndAssetCtxs", "dex": plan.info.name }),
        crate::client::DISCOVERY_KEPT_MS,
    );
    let ((rates, _), raw) = futures_util::future::join(fees, request).await;
    let markets = raw.and_then(|raw| {
        let mut markets = parse_dex_markets(&plan.info.name, plan.info.index, &raw, &rates)?;
        for market in &mut markets {
            market.oi_cap_usd = plan.caps.get(&market.coin).copied();
        }
        Ok(markets)
    });
    (plan, markets)
}

/// Where the parts go: held back until the main dex has been handed over.
struct Out<'a> {
    emit: &'a mut (dyn FnMut(DiscoveryPart) + Send),
    held: Vec<DiscoveryPart>,
    open: bool,
}

impl Out<'_> {
    fn send(&mut self, part: DiscoveryPart) {
        if self.open {
            (self.emit)(part);
        } else {
            self.held.push(part);
        }
    }

    fn open_with(&mut self, main: Universe) {
        (self.emit)(DiscoveryPart::Main(main));
        self.open = true;
        for part in std::mem::take(&mut self.held) {
            (self.emit)(part);
        }
    }
}

/// Reads the markets in parallel and hands each part over as it arrives (see the module's
/// description for the order). Returns when every request has been answered or has failed:
/// `Ok` when the main dex was read, `Err` when it could not be (nothing else is waited for then).
/// A failure of anything else is a part, not an error.
pub async fn discover_parts(
    client: &HlClient,
    options: &DiscoverOptions,
    emit: &mut (dyn FnMut(DiscoveryPart) + Send),
) -> Result<()> {
    // without the account's rates the base tier is assumed, and the universe says so
    let user = options.user;
    let fees: SharedFees<'_> = async move {
        match user {
            Some(user) => match fetch_user_fees(client, &user).await {
                Ok(fees) => (fees, true),
                Err(_) => (UserFeeRates::default(), false),
            },
            None => (UserFeeRates::default(), false),
        }
    }
    .boxed()
    .shared();

    let mut running: FuturesUnordered<BoxFuture<'_, Event>> = FuturesUnordered::new();
    running.push(async { Event::Main(read_main(client, fees.clone()).await) }.boxed());
    running.push(
        async {
            Event::List(
                client
                    .info_kept::<Vec<Option<PerpDexWire>>>(
                        json!({ "type": "perpDexs" }),
                        crate::client::DISCOVERY_KEPT_MS,
                    )
                    .await,
            )
        }
        .boxed(),
    );

    let mut out = Out {
        emit,
        held: Vec::new(),
        open: false,
    };
    let mut queue: VecDeque<DexPlan> = VecDeque::new();
    let mut in_flight = 0usize;
    while let Some(event) = running.next().await {
        match event {
            Event::Main(Err(error)) => return Err(error),
            Event::Main(Ok(main)) => {
                out.open_with(main);
                // the spot markets go on the connection the main dex has just freed
                running.push(async { Event::Spot(read_spot(client, fees.clone()).await) }.boxed());
            }
            Event::List(Err(error)) => {
                tracing::warn!("the HIP-3 dex list could not be read: {error}");
                out.send(DiscoveryPart::DexListFailed(error.to_string()));
            }
            Event::List(Ok(list)) => {
                let (listed, plans) = plan_dexes(&list, options);
                out.send(DiscoveryPart::Dexes {
                    listed,
                    reading: plans.iter().map(|plan| plan.info.name.clone()).collect(),
                });
                queue.extend(plans);
            }
            Event::Dex(plan, Ok(markets)) => {
                in_flight -= 1;
                out.send(DiscoveryPart::Dex { plan, markets });
            }
            Event::Dex(plan, Err(error)) => {
                in_flight -= 1;
                tracing::warn!("could not load HIP-3 dex '{}': {error}", plan.info.name);
                out.send(DiscoveryPart::DexFailed {
                    plan,
                    error: error.to_string(),
                });
            }
            Event::Spot(Ok(markets)) => out.send(DiscoveryPart::Spot(markets)),
            Event::Spot(Err(error)) => {
                tracing::warn!("spot markets could not be loaded: {error}");
                out.send(DiscoveryPart::SpotFailed(error.to_string()));
            }
        }
        while in_flight < DEX_READS_IN_FLIGHT {
            let Some(plan) = queue.pop_front() else { break };
            in_flight += 1;
            let fees = fees.clone();
            running.push(
                async move {
                    let (plan, markets) = read_planned_dex(client, plan, fees).await;
                    Event::Dex(plan, markets)
                }
                .boxed(),
            );
        }
    }
    Ok(())
}

/// The whole discovery as one universe, as [`crate::hip3::discover`] returns it with the spot markets
/// added: the dex list failing is an error, a dex or the spot markets failing is not (the dex is
/// left unloaded, the spot markets are left out; both are said in the log).
pub async fn discover_universe(client: &HlClient, options: &DiscoverOptions) -> Result<Universe> {
    let mut universe = Universe::default();
    let mut list_error = None;
    discover_parts(client, options, &mut |part| match part {
        DiscoveryPart::DexListFailed(error) => list_error = Some(error),
        part => {
            universe.apply_part(part);
        }
    })
    .await?;
    match list_error {
        Some(error) => Err(Error::Http(error)),
        None => Ok(universe),
    }
}

impl Universe {
    /// Takes one part of a parallel discovery in, in the order a sequential read gives: the perps
    /// by dex, in the order of the dexes and of each dex's own list, the spot pairs last. A market
    /// the universe already has is left as it is. Answers whether markets were added.
    pub fn apply_part(&mut self, part: DiscoveryPart) -> bool {
        match part {
            DiscoveryPart::Main(main) => {
                if self.markets.is_empty() && self.dexs.is_empty() {
                    *self = main;
                    return true;
                }
                if !self.user_fees_known {
                    self.user_fees = main.user_fees;
                    self.user_fees_known = main.user_fees_known;
                }
                self.absorb(&main_dex(), main.markets)
            }
            DiscoveryPart::Dexes { listed, .. } => {
                for info in listed {
                    if !self.dexs.iter().any(|known| known.index == info.index) {
                        self.dexs.push(info);
                    }
                }
                self.dexs.sort_by_key(|dex| dex.index);
                false
            }
            DiscoveryPart::Dex { plan, markets } => self.absorb(&plan.info, markets),
            DiscoveryPart::DexFailed { plan, .. } => {
                if !self.dexs.iter().any(|known| known.index == plan.info.index) {
                    self.dexs.push(DexInfo {
                        loaded: false,
                        ..plan.info
                    });
                    self.dexs.sort_by_key(|dex| dex.index);
                }
                false
            }
            DiscoveryPart::Spot(spot) => {
                self.add_spot(spot);
                true
            }
            DiscoveryPart::DexListFailed(_) | DiscoveryPart::SpotFailed(_) => false,
        }
    }

    /// The markets of the dex `info`, read: the dex is loaded, and its markets that are new join
    /// the universe in their place.
    fn absorb(&mut self, info: &DexInfo, markets: Vec<Market>) -> bool {
        match self.dexs.iter_mut().find(|dex| dex.index == info.index) {
            Some(known) => known.loaded = true,
            None => self.dexs.push(DexInfo {
                loaded: true,
                ..info.clone()
            }),
        }
        self.dexs.sort_by_key(|dex| dex.index);
        let mut known: HashSet<String> = self.markets.iter().map(|m| m.coin.clone()).collect();
        let before = self.markets.len();
        self.markets
            .extend(markets.into_iter().filter(|m| known.insert(m.coin.clone())));
        if self.markets.len() == before {
            return false;
        }
        // stable: a dex's markets keep the order of its own list, the spot pairs stay last
        self.markets
            .sort_by_key(|m| (m.is_spot(), if m.is_spot() { 0 } else { m.dex_index }));
        self.reindex();
        self.link_carry();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn perps(name: &str, index: u32, coins: &[&str]) -> Vec<Market> {
        let universe: Vec<Value> = coins
            .iter()
            .map(|coin| json!({ "szDecimals": 2, "name": coin, "maxLeverage": 10 }))
            .collect();
        parse_dex_markets(
            name,
            index,
            &json!([{ "universe": universe }, []]),
            &UserFeeRates::default(),
        )
        .unwrap()
    }

    fn plan(name: &str, index: u32) -> DexPlan {
        DexPlan {
            info: DexInfo {
                name: name.into(),
                full_name: name.to_uppercase(),
                deployer: None,
                index,
                loaded: false,
            },
            caps: Arc::default(),
        }
    }

    fn main_part() -> DiscoveryPart {
        let mut main = Universe::from_markets(perps("", 0, &["BTC", "ETH", "SOL"]));
        main.dexs = vec![main_dex()];
        DiscoveryPart::Main(main)
    }

    fn dexes_part(names: &[(&str, u32)]) -> DiscoveryPart {
        DiscoveryPart::Dexes {
            listed: names.iter().map(|(n, i)| plan(n, *i).info).collect(),
            reading: names.iter().map(|(n, _)| n.to_string()).collect(),
        }
    }

    fn coins(universe: &Universe) -> Vec<&str> {
        universe.markets.iter().map(|m| m.coin.as_str()).collect()
    }

    /// The parts of a discovery arrive in any order but the main dex first; the universe they make
    /// is the sequential read's: by dex index, each dex in its own order.
    #[test]
    fn parts_in_any_order_make_the_sequential_universe() {
        let dex = |name: &str, index: u32, list: &[&str]| DiscoveryPart::Dex {
            plan: plan(name, index),
            markets: perps(name, index, list),
        };
        let all = [("aaa", 1), ("bbb", 2), ("ccc", 3)];
        let mut late_first = Universe::default();
        for part in [
            main_part(),
            dexes_part(&all),
            dex("ccc", 3, &["ccc:Z", "ccc:Y"]),
            dex("aaa", 1, &["aaa:A", "aaa:B"]),
            DiscoveryPart::Spot(Vec::new()),
            dex("bbb", 2, &["bbb:M"]),
        ] {
            late_first.apply_part(part);
        }
        let mut in_order = Universe::default();
        for part in [
            main_part(),
            dexes_part(&all),
            dex("aaa", 1, &["aaa:A", "aaa:B"]),
            dex("bbb", 2, &["bbb:M"]),
            dex("ccc", 3, &["ccc:Z", "ccc:Y"]),
        ] {
            in_order.apply_part(part);
        }
        let expected = [
            "BTC", "ETH", "SOL", "aaa:A", "aaa:B", "bbb:M", "ccc:Z", "ccc:Y",
        ];
        assert_eq!(coins(&late_first), expected);
        assert_eq!(coins(&in_order), expected);
        for universe in [&late_first, &in_order] {
            assert_eq!(universe.loaded_dexs(), ["", "aaa", "bbb", "ccc"]);
            assert_eq!(
                universe.get("ccc:Y").map(|m| m.asset_id),
                Some(crate::hip3::asset_id(3, 1))
            );
        }
    }

    /// A dex that failed is listed and not loaded; the dexes around it are loaded and in place; when
    /// it is read at last its markets join where its index puts them.
    #[test]
    fn a_failed_dex_is_listed_unloaded_and_joins_in_its_place_when_read() {
        let mut universe = Universe::default();
        universe.apply_part(main_part());
        universe.apply_part(dexes_part(&[("aaa", 1), ("bbb", 2)]));
        universe.apply_part(DiscoveryPart::Dex {
            plan: plan("bbb", 2),
            markets: perps("bbb", 2, &["bbb:M"]),
        });
        universe.apply_part(DiscoveryPart::DexFailed {
            plan: plan("aaa", 1),
            error: "502".into(),
        });
        assert_eq!(universe.loaded_dexs(), ["", "bbb"]);
        assert_eq!(universe.dexs.len(), 3, "the failed dex is still listed");
        assert_eq!(coins(&universe), ["BTC", "ETH", "SOL", "bbb:M"]);
        let added = universe.apply_part(DiscoveryPart::Dex {
            plan: plan("aaa", 1),
            markets: perps("aaa", 1, &["aaa:A"]),
        });
        assert!(added);
        assert_eq!(coins(&universe), ["BTC", "ETH", "SOL", "aaa:A", "bbb:M"]);
        assert_eq!(universe.loaded_dexs(), ["", "aaa", "bbb"]);
        // the same dex again changes nothing
        let again = universe.apply_part(DiscoveryPart::Dex {
            plan: plan("aaa", 1),
            markets: perps("aaa", 1, &["aaa:A"]),
        });
        assert!(!again);
        assert_eq!(universe.markets.len(), 5);
    }

    /// The plan is the sequential discovery's: every dex when there are few, the featured ones when
    /// there are many, a removed dex (null) skipped without shifting the indices after it, and
    /// the open-interest caps of the list on the markets of the dexes.
    #[test]
    fn the_dex_plan_is_the_sequential_one() {
        let wire = |name: &str, caps: Value| -> Option<PerpDexWire> {
            Some(
                serde_json::from_value(json!({
                    "name": name, "fullName": name.to_uppercase(), "assetToStreamingOiCap": caps,
                }))
                .unwrap(),
            )
        };
        let list = vec![
            None,
            wire("xyz", json!([["xyz:A", "1000000"]])),
            None,
            wire("abc", json!([])),
        ];
        let few = DiscoverOptions {
            featured_dexs: Vec::new(),
            load_all_up_to: 16,
            user: None,
        };
        let (listed, plans) = plan_dexes(&list, &few);
        let names: Vec<(&str, u32)> = listed.iter().map(|d| (d.name.as_str(), d.index)).collect();
        assert_eq!(names, [("", 0), ("xyz", 1), ("abc", 3)]);
        assert!(listed[0].loaded && !listed[1].loaded && !listed[2].loaded);
        let planned: Vec<(&str, u32)> = plans
            .iter()
            .map(|p| (p.info.name.as_str(), p.info.index))
            .collect();
        assert_eq!(planned, [("xyz", 1), ("abc", 3)]);
        assert_eq!(plans[0].caps.get("xyz:A"), Some(&1_000_000.0));

        let many = DiscoverOptions {
            featured_dexs: vec!["abc".into()],
            load_all_up_to: 2,
            user: None,
        };
        let (listed, plans) = plan_dexes(&list, &many);
        assert_eq!(listed.len(), 3, "every dex is still listed");
        assert_eq!(
            plans
                .iter()
                .map(|p| p.info.name.as_str())
                .collect::<Vec<_>>(),
            ["abc"]
        );
    }
}
