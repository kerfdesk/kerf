// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The markets at the start, read in parallel and shown as they arrive (v1.2.3).
//!
//! Until 1.2.2 the start read the clock twice, then the dex list, then every dex, then the spot
//! markets, and the page saw nothing until the last of them was in: on a 150 ms line the first
//! prices came after 3 to 4 seconds. Now the reads that do not depend on one another go out
//! together (`hl_core::discovery`), and what the first screen needs does not wait for the rest:
//!
//! * **The main dex** (Hyperliquid's own perps, BTC the default market) is the first part. The
//!   desk picks its market, subscribes the book and tells the page at once.
//! * **The HIP-3 dexes and the spot markets** join as they arrive: the radar is rebuilt for them
//!   at the next tick, the page gets the longer list at most every [`PUSH_GAP_MS`]. One dex that
//!   does not answer is left out and asked for again ([`RETRY_AFTER_MS`]); the others are not
//!   held back by it, and the page is told what is missing (`hello.markets_note`).
//! * **What needs every market** - the saved entries, icebergs and alerts of the last session
//!   (a record of a market that is not listed is dropped, so they wait for the lists), the
//!   account's open orders on every dex, the markets kept for the next core of the process - runs
//!   once, when every request of the discovery has been answered or has failed: exactly what the
//!   single read used to do. A dex that fails after that joins later, on a retry.
//!
//! The requests are the discovery's own, the same ones at the same weight; a dex that fails is
//! asked for again at most three times (20 of weight each).

use super::*;
use hl_core::discovery::{self, DexPlan};
use std::collections::{BTreeMap, BTreeSet};

/// A HIP-3 dex (or the dex list) that did not answer is asked for again after these waits, in
/// turn; past the last the desk stops and says that Refresh Markets reads it again.
pub(super) const RETRY_AFTER_MS: [u64; 3] = [3_000, 10_000, 30_000];
/// Dexes and spot pairs that joined the list are sent to the page after this long at the least:
/// the answers of a start come within a few hundred milliseconds, and the list is some 600
/// markets long.
pub(super) const PUSH_GAP_MS: u64 = 250;
/// While the start reads, the radar is built again for the dexes that joined at most this often (a
/// rebuild is a line in the log and a new set of streams; the answers of a start come within a
/// second). The last part builds it at once.
pub(super) const RADAR_REBUILD_GAP_MS: u64 = 300;

/// One dex (or the dex list) asked for again.
#[derive(Debug)]
pub(super) struct Retry {
    /// the dex; `None` for the dex list
    plan: Option<DexPlan>,
    error: String,
    /// reads that failed so far, the first one included
    pub(super) attempts: u32,
    /// when the next read is due; `None`: the desk gave up
    pub(super) next_ms: Option<u64>,
}

impl Retry {
    fn describe(&self, what: &str) -> String {
        match self.next_ms {
            Some(_) => format!(
                "{what} did not answer ({}): its markets are missing from the list, asked for again",
                self.error
            ),
            None => format!(
                "{what} did not answer after {} tries ({}): its markets are missing from the list - Refresh Markets reads them again",
                self.attempts, self.error
            ),
        }
    }
}

/// How far the start's discovery has come.
#[derive(Default)]
pub(super) struct Discovery {
    /// the main dex is in: the page has its markets and the desk its start market
    pub(super) begun: bool,
    /// every request of the discovery has been answered or has failed (or a whole discovery was
    /// taken in): what needs every market has run
    pub(super) finished: bool,
    /// HIP-3 dexes the discovery is reading and has not got yet
    pub(super) reading: BTreeSet<String>,
    /// HIP-3 dexes that did not answer
    pub(super) failed: BTreeMap<String, Retry>,
    /// the dex list did not answer
    pub(super) list: Option<Retry>,
    /// names of the dexes being asked for again now ("" the dex list)
    asking: HashSet<String>,
    /// dexes have joined since the radar was built: it is built again at the next tick
    radar_stale: bool,
    /// when the radar was last built by this discovery
    radar_built_ms: u64,
    /// the page is sent the markets soon (see [`PUSH_GAP_MS`]), not at the next two-second turn
    pub(super) push_soon: bool,
}

impl Discovery {
    /// The dexes that are not in the list yet, by name: still read, or failed.
    fn missing(&self) -> Vec<String> {
        let mut names: BTreeSet<&String> = self.reading.iter().collect();
        names.extend(self.failed.keys());
        names.into_iter().cloned().collect()
    }
}

/// What a read of the markets sends to the core.
fn send_part(tx: &mpsc::UnboundedSender<CoreMsg>, part: DiscoveryPart) {
    let _ = tx.send(CoreMsg::UniversePart(Box::new(part)));
}

/// Why the list of markets is not here, for a person: the raw error is in the log. `host` is the
/// address asked.
pub(super) fn no_markets_words(error: &str, host: &str) -> String {
    let host = host.trim_start_matches("https://");
    let low = error.to_ascii_lowercase();
    let unreachable = [
        "error sending request",
        "connect",
        "dns",
        "timed out",
        "timeout",
    ];
    if unreachable.iter().any(|word| low.contains(word)) {
        format!("No connection to {host}. Check the internet, VPN, firewall. Retrying.")
    } else {
        format!("{host} did not give its list of markets: {error}. Retrying.")
    }
}

impl Core {
    pub(super) fn discover_options(&self) -> DiscoverOptions {
        DiscoverOptions {
            featured_dexs: self.cfg.featured_dexs.clone(),
            load_all_up_to: 16,
            user: self.user,
        }
    }

    /// Reads the markets, `after` a wait: the parts come back as messages, then [`CoreMsg::UniverseDone`]
    /// - or, when not even the main dex could be read, the error the desk shows and tries again from.
    pub(super) fn spawn_discovery(&self, after: Duration) {
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let options = self.discover_options();
        tokio::spawn(async move {
            if !after.is_zero() {
                tokio::time::sleep(after).await;
            }
            let parts = tx.clone();
            let read =
                discovery::discover_parts(&client, &options, &mut |part| send_part(&parts, part))
                    .await;
            let _ = match read {
                Ok(()) => tx.send(CoreMsg::UniverseDone),
                Err(error) => tx.send(CoreMsg::UniverseLoaded(Err(error.to_string()))),
            };
        });
    }

    /// Whether the market a desk comes up on can be told yet: the first of the preferred markets
    /// that is listed has no better one still to come. A preferred market of a HIP-3 dex that is not
    /// in the list is still to come while the discovery reads (BTC and ETH, the main dex's, are
    /// there from the first part: nothing waits for the dexes in the ordinary case).
    fn start_market_ready(&self) -> bool {
        if !self.discovery_running() {
            return true;
        }
        for coin in &self.start_preferred {
            match self.universe.get(coin) {
                Some(market) if !market.is_delisted => return true,
                Some(_) => {}
                None if hip3::split_coin(coin).0.is_empty() => {}
                None => return false,
            }
        }
        // nothing preferred is listed: the end of the discovery says what the first market is
        false
    }

    /// The market a desk with none picked comes up on, followed and watched (see
    /// `core_start_market.rs`).
    pub(super) fn pick_start_market(&mut self) {
        if self.selected.is_empty() || self.universe.get(&self.selected).is_none() {
            if !self.start_market_ready() {
                return;
            }
            self.selected = self.default_start_market();
            // a dead market is traded for BTC once, a few seconds in; a core without sockets is
            // handed its market and its book: nothing to wait for
            if !self.offline {
                self.arm_start_market(now_ms());
            }
        }
        self.tape.follow(&self.selected);
    }

    /// One part of the discovery arrived.
    pub(super) fn on_universe_part(&mut self, part: DiscoveryPart) {
        let now = now_ms();
        if matches!(part, DiscoveryPart::Main(_))
            && !self.discovery.begun
            && self.universe.markets.is_empty()
        {
            if let DiscoveryPart::Main(main) = part {
                self.begin_universe(main, now);
            }
            return;
        }
        match &part {
            DiscoveryPart::Dexes { reading, .. } => {
                for name in reading {
                    let loaded = self
                        .universe
                        .dexs
                        .iter()
                        .any(|d| d.loaded && d.name == *name);
                    if !loaded && !self.discovery.failed.contains_key(name) {
                        self.discovery.reading.insert(name.clone());
                    }
                }
                // a dex list read again after it failed: what it lists is read now
                if self.discovery.list.take().is_some() {
                    self.discovery.asking.remove("");
                    tracing::info!("the dex list is read at last");
                }
            }
            DiscoveryPart::Dex { plan, markets } => {
                let name = &plan.info.name;
                self.discovery.reading.remove(name);
                self.discovery.asking.remove(name);
                for market in markets.iter().filter(|m| m.ctx.is_some()) {
                    self.ctx_extras_ms.insert(market.coin.clone(), now);
                }
                if self.discovery.failed.remove(name).is_some() {
                    let text = format!("{}: read at last", sentence(discovery_words(name)));
                    tracing::info!("{text}");
                    self.alert(AlertLevel::Info, "", text);
                    self.push_hello();
                }
            }
            DiscoveryPart::DexFailed { plan, error } => {
                self.on_dex_failed(plan.clone(), error.clone(), now);
            }
            DiscoveryPart::DexListFailed(error) => self.on_dex_list_failed(error.clone(), now),
            DiscoveryPart::Spot(markets) => {
                for market in markets.iter().filter(|m| m.ctx.is_some()) {
                    self.ctx_extras_ms.insert(market.coin.clone(), now);
                }
            }
            DiscoveryPart::Main(_) | DiscoveryPart::SpotFailed(_) => {}
        }
        // the page learns which dexes are still read from the next hello
        let dexes_listed = matches!(part, DiscoveryPart::Dexes { .. });
        if self.universe.apply_part(part) {
            crate::bots::note_markets(&self.universe);
            self.discovery.radar_stale = true;
            self.markets_dirty = true;
            self.discovery.push_soon = true;
        }
        if dexes_listed {
            self.push_hello();
        }
        // the market the desk waited for (a preferred one of a HIP-3 dex) has come
        if self.discovery.begun && self.selected.is_empty() {
            self.pick_start_market();
            if !self.selected.is_empty() {
                self.resync_subscriptions();
                self.push_hello();
            }
        }
    }

    /// The main dex is in: the first screen.
    fn begin_universe(&mut self, main: Universe, now: u64) {
        tracing::info!(
            "the main dex is read: {} markets, {} ms after the core started",
            main.markets.len(),
            now.saturating_sub(self.started_ms)
        );
        self.universe.apply_part(DiscoveryPart::Main(main));
        crate::bots::note_markets(&self.universe);
        // testnet spot and perp prices are unrelated: carries link by ticker there, never on mainnet
        self.universe.carry_link_by_ticker = !self.network.is_mainnet();
        self.universe.link_carry();
        for market in self.universe.markets.iter().filter(|m| m.ctx.is_some()) {
            self.ctx_extras_ms.insert(market.coin.clone(), now);
        }
        self.discovery.begun = true;
        self.universe_error = None;
        self.discovery.radar_built_ms = now;
        self.rebuild_radar();
        self.pick_start_market();
        self.resync_subscriptions();
        self.push_hello();
        self.push_markets();
    }

    /// Every request of the discovery has been answered or has failed: what needs every market.
    pub(super) fn on_universe_done(&mut self) {
        if std::mem::replace(&mut self.discovery.finished, true) {
            return;
        }
        let now = now_ms();
        let hip3 = self.universe.markets.iter().filter(|m| m.is_hip3).count();
        tracing::info!(
            "discovered {} markets ({} HIP-3) across {} loaded dex(s), {} ms after the core started",
            self.universe.markets.len(),
            hip3,
            self.universe.loaded_dexs().len(),
            now.saturating_sub(self.started_ms)
        );
        self.markets_read_ms = now;
        self.pick_start_market();
        self.last_meta_ms = self.last_meta_ms.min(now);
        self.last_fees_ms = self.last_fees_ms.min(now);
        if self.universe.user_fees_known {
            self.fees_read_ms = Some(now);
        }
        // the core after this one in the process takes what has been read, a dex that failed
        // left out (it is asked for again by whichever core is running by then)
        if !self.offline {
            handover::keep_markets(&self.handover_key(), &self.universe, now);
        }
        self.flush_radar();
        self.restore_entries(now_ms());
        self.restore_icebergs(now_ms());
        self.restore_alerts();
        self.resync_subscriptions();
        // Live: the exchange's view of the account (orders, recent fills) before anything else -
        // this also clears what an earlier session may have left behind.
        self.resync_at_start();
        self.push_hello();
        self.push_markets();
        self.push_pulse_init();
    }

    /// The start's discovery has its first screen and is still reading: the list of markets is not whole.
    pub(super) fn discovery_running(&self) -> bool {
        self.discovery.begun && !self.discovery.finished
    }

    /// A whole discovery was taken in at once (the markets of the core before this one, a
    /// Refresh Markets answered before the start's own read): nothing is left for the parts.
    pub(super) fn discovery_taken_whole(&mut self) {
        self.discovery.begun = true;
        self.discovery.finished = true;
        self.discovery.reading.clear();
        self.discovery.radar_stale = false;
    }

    fn flush_radar(&mut self) {
        if std::mem::replace(&mut self.discovery.radar_stale, false) {
            self.discovery.radar_built_ms = now_ms();
            self.rebuild_radar();
        }
    }

    /// A HIP-3 dex did not answer: its markets are left out of the list and it is asked for again.
    fn on_dex_failed(&mut self, plan: DexPlan, error: String, now: u64) {
        let name = plan.info.name.clone();
        self.discovery.reading.remove(&name);
        self.discovery.asking.remove(&name);
        let attempts = self.discovery.failed.get(&name).map_or(0, |r| r.attempts) + 1;
        let retry = Retry {
            plan: Some(plan),
            error,
            attempts,
            next_ms: RETRY_AFTER_MS
                .get(attempts as usize - 1)
                .map(|wait| now + wait),
        };
        // said when the dex first fails and when the desk gives up, not at every try
        if attempts == 1 || retry.next_ms.is_none() {
            let text = retry.describe(&sentence(discovery_words(&name)));
            tracing::warn!("{text}");
            self.alert(AlertLevel::Info, "", text);
        }
        self.discovery.failed.insert(name, retry);
        self.push_hello();
    }

    fn on_dex_list_failed(&mut self, error: String, now: u64) {
        self.discovery.asking.remove("");
        let attempts = self.discovery.list.as_ref().map_or(0, |r| r.attempts) + 1;
        let retry = Retry {
            plan: None,
            error,
            attempts,
            next_ms: RETRY_AFTER_MS
                .get(attempts as usize - 1)
                .map(|wait| now + wait),
        };
        if attempts == 1 || retry.next_ms.is_none() {
            let text = retry.describe("The list of HIP-3 dexes");
            tracing::warn!("{text}");
            self.alert(AlertLevel::Info, "", text);
        }
        self.discovery.list = Some(retry);
        self.push_hello();
    }

    /// Every tick: the radar is built again for the dexes that joined, and what did not answer is
    /// asked for again when its time comes and the request meter has room (a read that can wait).
    pub(super) fn discovery_tick(&mut self, now: u64) {
        if self.discovery.radar_stale
            && self.discovery.begun
            && now.saturating_sub(self.discovery.radar_built_ms) >= RADAR_REBUILD_GAP_MS
        {
            self.flush_radar();
        }
        if self.offline || !self.discovery.begun {
            return;
        }
        let due = |retry: &Retry| retry.next_ms.is_some_and(|at| at <= now);
        let dexs: Vec<DexPlan> = self
            .discovery
            .failed
            .iter()
            .filter(|(name, retry)| due(retry) && !self.discovery.asking.contains(*name))
            .filter_map(|(_, retry)| retry.plan.clone())
            .collect();
        let list_due =
            self.discovery.list.as_ref().is_some_and(due) && !self.discovery.asking.contains("");
        if dexs.is_empty() && !list_due {
            return;
        }
        let cost = 20 * (dexs.len() as u32 + u32::from(list_due));
        if !self.ip_room_for(cost) {
            return;
        }
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let fees = self.universe.user_fees;
        if list_due {
            self.discovery.asking.insert(String::new());
            let have: HashSet<String> = self
                .universe
                .dexs
                .iter()
                .filter(|d| d.loaded)
                .map(|d| d.name.clone())
                .collect();
            let (client, tx, options) = (client.clone(), tx.clone(), self.discover_options());
            tokio::spawn(async move {
                read_dex_list_again(&client, &options, &fees, have, &tx).await;
            });
        }
        for plan in dexs {
            self.discovery.asking.insert(plan.info.name.clone());
            let (client, tx) = (client.clone(), tx.clone());
            tokio::spawn(async move {
                let part = match discovery::read_dex(&client, &plan, &fees).await {
                    Ok(markets) => DiscoveryPart::Dex { plan, markets },
                    Err(error) => DiscoveryPart::DexFailed {
                        plan,
                        error: error.to_string(),
                    },
                };
                send_part(&tx, part);
            });
        }
    }

    /// Whether the page is sent the markets now: every two seconds while they change, and soon
    /// after dexes joined the list (the markets of a start come in within a second).
    pub(super) fn markets_push_due(&self, now: u64) -> bool {
        let since = now.saturating_sub(self.last_markets_ms);
        self.markets_dirty
            && (since >= self.crash.gap(MARKETS_EVERY_MS)
                || (self.discovery.push_soon && since >= PUSH_GAP_MS))
    }

    /// The dexes not in the list yet (still read, or failed), for the page.
    pub(super) fn dexs_missing(&self) -> Vec<String> {
        self.discovery.missing()
    }

    /// What the page can say about a list that is not whole, in a sentence (`None`: it is whole).
    pub(super) fn markets_note(&self) -> Option<String> {
        let d = &self.discovery;
        let mut parts = Vec::new();
        if let Some(list) = &d.list {
            parts.push(match list.next_ms {
                Some(_) => "The list of HIP-3 dexes did not answer: asking again".to_string(),
                None => "The list of HIP-3 dexes did not answer: Refresh Markets reads it again"
                    .to_string(),
            });
        }
        let failed: Vec<&str> = d.failed.keys().map(String::as_str).collect();
        if !failed.is_empty() {
            let giving_up = d.failed.values().all(|r| r.next_ms.is_none());
            parts.push(format!(
                "{} did not answer, {} markets are missing{}",
                dexes_words(&failed),
                if failed.len() == 1 { "its" } else { "their" },
                if giving_up {
                    ": Refresh Markets reads them again"
                } else {
                    ": asking again"
                }
            ));
        }
        if !d.reading.is_empty() {
            let names: Vec<&str> = d.reading.iter().map(String::as_str).collect();
            parts.push(format!("still reading {}", dexes_words(&names)));
        }
        (!parts.is_empty()).then(|| sentence(parts.join("; ")))
    }
}

fn discovery_words(dex: &str) -> String {
    v121::dex_words(dex)
}

/// Dexes as a sentence names them: "the xyz dex", "the abc, xyz dexes".
fn dexes_words(names: &[&str]) -> String {
    match names {
        [one] => v121::dex_words(one),
        many => format!("the {} dexes", many.join(", ")),
    }
}

/// A text that starts a sentence: its first letter in capitals.
fn sentence(text: String) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => text,
    }
}

/// The dex list read again, and the dexes it lists that the desk does not have, read in turn.
async fn read_dex_list_again(
    client: &HlClient,
    options: &DiscoverOptions,
    fees: &hip3::UserFeeRates,
    have: HashSet<String>,
    tx: &mpsc::UnboundedSender<CoreMsg>,
) {
    use futures_util::stream::{self, StreamExt};
    let (listed, plans) = match discovery::read_dex_list(client, options).await {
        Ok(read) => read,
        Err(error) => {
            send_part(tx, DiscoveryPart::DexListFailed(error.to_string()));
            return;
        }
    };
    let plans: Vec<DexPlan> = plans
        .into_iter()
        .filter(|plan| !have.contains(&plan.info.name))
        .collect();
    send_part(
        tx,
        DiscoveryPart::Dexes {
            listed,
            reading: plans.iter().map(|plan| plan.info.name.clone()).collect(),
        },
    );
    stream::iter(plans)
        .for_each_concurrent(discovery::DEX_READS_IN_FLIGHT, |plan| async move {
            let part = match discovery::read_dex(client, &plan, fees).await {
                Ok(markets) => DiscoveryPart::Dex { plan, markets },
                Err(error) => DiscoveryPart::DexFailed {
                    plan,
                    error: error.to_string(),
                },
            };
            send_part(tx, part);
        })
        .await;
}
