// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a core read at its start and the core started after it in the same process does not ask
//! the exchange for again.
//!
//! Opening or closing the LIVE lock, a setting that restarts the core, a switch of the account
//! and back: each stops the core and starts a new one, and up to the first live run of v1.2.0
//! every one of them read the whole exchange again - every market of every dex (`perpDexs`,
//! `metaAndAssetCtxs` per dex, `spotMetaAndAssetCtxs`: 280 of the IP address's 1200 of REST weight
//! a minute on mainnet's eleven dexes) and the account's role and approvals (two `userRole`
//! reads, the builder fee and the account's mode: 160). A desk that opened in PAPER and whose
//! lock was opened 23 seconds later stood at 1928 of 1200 on its own meter for most of a minute.
//!
//! A running core reads its markets once and their metadata again every ten minutes, and it asks
//! for the role and the approvals every five minutes once they are in order. So what a core read
//! is kept here, per exchange host, account and list of featured dexes, and the next core of the
//! process takes it as read while it is younger than that: the markets for ten minutes (their
//! prices and contexts follow on the streams within seconds), the role and the approvals for two
//! minutes and only when every one of them was read and in order. The clocks of the periodic
//! reads start from the moment the exchange was asked, not from the handover.

use super::{AccountRole, CandleKey};
use hl_core::account::AccountMode;
use hl_core::candles::Candle;
use hl_core::hip3::Universe;
use hl_core::signing::Address;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// The markets a core discovered stand for the next core this long.
pub(super) const MARKETS_KEPT_MS: u64 = 600_000;
/// The role, the agent's approval and the builder fee stand for the next core this long.
pub(super) const ONBOARDING_KEPT_MS: u64 = 120_000;

/// Whose reads these are: the exchange host asked (a mock exchange of the tests is a host of its
/// own), the account, and the dexes the discovery was asked to feature.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Key {
    pub host: String,
    pub user: Option<Address>,
    pub featured: Vec<String>,
}

/// The role and the approvals of an account as one round read them, all of them in order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Onboarding {
    /// whose approval was read: the agent this desk signs with and the builder it names
    pub agent: Option<Address>,
    pub builder: Option<Address>,
    pub agent_approved: Option<bool>,
    pub approved_tenths: Option<u64>,
    pub role: AccountRole,
    pub mode: AccountMode,
}

#[derive(Default)]
struct Kept {
    markets: Option<(Universe, u64)>,
    onboarding: Option<(Onboarding, u64)>,
}

/// The candles of a chart stand for the next core while the last of them is no older than this (and its own length): the
/// desk shows them at once and reads only what came after (`core_candles.rs`).
pub(super) const CANDLES_KEPT_MS: u64 = 600_000;
/// Of so many charts.
const CHARTS_KEPT: usize = 16;

type Charts = HashMap<(String, CandleKey), (u64, Arc<Vec<Candle>>)>;

fn charts() -> &'static Mutex<Charts> {
    static CHARTS: OnceLock<Mutex<Charts>> = OnceLock::new();
    CHARTS.get_or_init(Default::default)
}

/// The history of a chart as a core holds it, with no hole in it. Candles are the exchange's, whatever the account.
pub(super) fn keep_candles(host: &str, key: &CandleKey, candles: Vec<Candle>, now: u64) {
    let Some(last) = candles.last().map(|c| c.t) else {
        return;
    };
    let mut charts = charts().lock().unwrap_or_else(PoisonError::into_inner);
    let place = (host.to_string(), key.clone());
    // a core on its way out does not put its older candles over those of the core after it
    let newer = |(_, held): &(u64, Arc<Vec<Candle>>)| held.last().is_some_and(|c| c.t > last);
    if charts.get(&place).is_some_and(newer) {
        return;
    }
    charts.insert(place, (now, Arc::new(candles)));
    if charts.len() > CHARTS_KEPT {
        let oldest = charts.iter().min_by_key(|(_, (at, _))| *at);
        if let Some(oldest) = oldest.map(|(place, _)| place.clone()) {
            charts.remove(&oldest);
        }
    }
}

/// The candles a core of this process held for this chart a few minutes ago at most.
pub(super) fn candles(host: &str, key: &CandleKey, now: u64) -> Option<Arc<Vec<Candle>>> {
    let charts = charts().lock().unwrap_or_else(PoisonError::into_inner);
    let (_, candles) = charts.get(&(host.to_string(), key.clone()))?;
    let last = candles.last()?.t;
    (now.saturating_sub(last) <= CANDLES_KEPT_MS + key.1.ms()).then(|| candles.clone())
}

fn kept() -> &'static Mutex<HashMap<Key, Kept>> {
    static KEPT: OnceLock<Mutex<HashMap<Key, Kept>>> = OnceLock::new();
    KEPT.get_or_init(Default::default)
}

/// The markets `key`'s core discovered at `read_ms`.
pub(super) fn keep_markets(key: &Key, universe: &Universe, read_ms: u64) {
    let mut kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    kept.entry(key.clone()).or_default().markets = Some((universe.clone(), read_ms));
}

/// The markets a core of this process discovered for `key` less than ten minutes ago, and when.
pub(super) fn markets(key: &Key, now: u64) -> Option<(Universe, u64)> {
    let kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    kept.get(key)?
        .markets
        .as_ref()
        .filter(|(universe, read_ms)| {
            !universe.markets.is_empty() && now.saturating_sub(*read_ms) < MARKETS_KEPT_MS
        })
        .cloned()
}

/// The same for a core of another account: a wallet has just been connected, or the account was switched. The list of
/// markets is the exchange's; only the fee rates in it are the account's, and they go back to the base tier, said to be
/// unknown, until this account's own are read.
pub(super) fn markets_of_another_account(key: &Key, now: u64) -> Option<(Universe, u64)> {
    let kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    let (universe, read_ms) = kept
        .iter()
        .filter(|(of, _)| of.host == key.host && of.featured == key.featured)
        .filter_map(|(_, kept)| kept.markets.as_ref())
        .filter(|(universe, read_ms)| {
            !universe.markets.is_empty() && now.saturating_sub(*read_ms) < MARKETS_KEPT_MS
        })
        .max_by_key(|(_, read_ms)| *read_ms)?;
    let mut universe = universe.clone();
    universe.reprice(hl_core::hip3::UserFeeRates::default(), false);
    Some((universe, *read_ms))
}

/// The role and the approvals `key`'s core read at `read_ms`, every one of them in order.
pub(super) fn keep_onboarding(key: &Key, read: Onboarding, read_ms: u64) {
    let mut kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    kept.entry(key.clone()).or_default().onboarding = Some((read, read_ms));
}

/// Something of the role or the approvals is not in order (or was not read): the next core asks.
pub(super) fn forget_onboarding(key: &Key) {
    let mut kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(entry) = kept.get_mut(key) {
        entry.onboarding = None;
    }
}

/// The role and the approvals a core of this process read for `key`, this agent and this builder
/// less than two minutes ago, and when.
pub(super) fn onboarding(
    key: &Key,
    agent: Option<Address>,
    builder: Option<Address>,
    now: u64,
) -> Option<(Onboarding, u64)> {
    let kept = kept().lock().unwrap_or_else(PoisonError::into_inner);
    kept.get(key)?.onboarding.filter(|(read, read_ms)| {
        read.agent == agent
            && read.builder == builder
            && now.saturating_sub(*read_ms) < ONBOARDING_KEPT_MS
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(host: &str) -> Key {
        Key {
            host: format!("http://handover-test-{host}-{}", hl_core::random_hex(6)),
            user: Some(Address([7; 20])),
            featured: vec!["xyz".into()],
        }
    }

    fn one_market() -> Universe {
        Universe::from_markets(super::super::synthetic_markets(1))
    }

    /// The markets stand for ten minutes from the moment they were read, for the same host,
    /// account and featured dexes only; an empty list is nothing to hand over.
    #[test]
    fn the_markets_are_handed_over_for_ten_minutes_to_the_same_desk_only() {
        let key = key("markets");
        let t0 = 1_000_000;
        assert!(markets(&key, t0).is_none(), "nothing kept yet");
        keep_markets(&key, &one_market(), t0);
        let (universe, read_ms) = markets(&key, t0 + 23_000).expect("kept");
        assert_eq!((universe.markets.len(), read_ms), (1, t0));
        assert!(markets(&key, t0 + MARKETS_KEPT_MS - 1).is_some());
        assert!(
            markets(&key, t0 + MARKETS_KEPT_MS).is_none(),
            "ten minutes old: read again"
        );
        let other_account = Key {
            user: Some(Address([8; 20])),
            ..key.clone()
        };
        let other_dexes = Key {
            featured: Vec::new(),
            ..key.clone()
        };
        let other_host = Key {
            host: "https://api.hyperliquid-testnet.xyz".into(),
            ..key.clone()
        };
        for other in [other_account, other_dexes, other_host] {
            assert!(markets(&other, t0 + 1).is_none(), "{other:?}");
        }
        keep_markets(&key, &Universe::default(), t0 + 5);
        assert!(markets(&key, t0 + 6).is_none(), "no markets, no handover");
    }

    /// A core of another account takes the list, the newest one, and none of the fees of the account before it.
    #[test]
    fn another_account_takes_the_markets_without_the_fees() {
        let mine = key("another");
        let (t0, now) = (1_000_000, 1_044_000);
        let cheap = hl_core::hip3::UserFeeRates {
            taker: 0.0001,
            maker: 0.0,
            ..Default::default()
        };
        let mut read = one_market();
        read.reprice(cheap, true);
        keep_markets(&mine, &read, t0);
        let other = Key {
            user: Some(Address([8; 20])),
            ..mine.clone()
        };
        let (taken, read_ms) = markets_of_another_account(&other, now).expect("taken");
        assert_eq!((taken.markets.len(), read_ms), (1, t0));
        assert!(!taken.user_fees_known);
        let mut base = one_market();
        base.reprice(Default::default(), false);
        assert_eq!(taken.markets[0].fees.taker, base.markets[0].fees.taker);
        assert!(taken.markets[0].fees.taker > read.markets[0].fees.taker);
        // the account itself has its own fees still
        assert!(markets(&mine, now).unwrap().0.user_fees_known);
        // the newest of two, and not for ever
        keep_markets(
            &Key {
                user: None,
                ..mine.clone()
            },
            &read,
            t0 + 9,
        );
        assert_eq!(markets_of_another_account(&other, now).unwrap().1, t0 + 9);
        assert!(markets_of_another_account(&other, t0 + 9 + MARKETS_KEPT_MS).is_none());
        for other in [
            Key {
                host: "https://api.hyperliquid-testnet.xyz".into(),
                ..other.clone()
            },
            Key {
                featured: Vec::new(),
                ..other.clone()
            },
        ] {
            assert!(markets_of_another_account(&other, now).is_none());
        }
    }

    /// The role and the approvals stand for two minutes, for the agent and the builder they were
    /// read for, and not at all once the core says they are not in order.
    #[test]
    fn the_approvals_are_handed_over_for_two_minutes_to_the_same_agent_only() {
        let key = key("onboarding");
        let (agent, builder) = (Some(Address([1; 20])), Some(Address([2; 20])));
        let read = Onboarding {
            agent,
            builder,
            agent_approved: Some(true),
            approved_tenths: Some(5),
            role: AccountRole::Master,
            mode: AccountMode::default(),
        };
        let t0 = 2_000_000;
        assert!(onboarding(&key, agent, builder, t0).is_none());
        keep_onboarding(&key, read, t0);
        assert_eq!(
            onboarding(&key, agent, builder, t0 + 23_000),
            Some((read, t0))
        );
        assert!(onboarding(&key, agent, builder, t0 + ONBOARDING_KEPT_MS - 1).is_some());
        assert!(onboarding(&key, agent, builder, t0 + ONBOARDING_KEPT_MS).is_none());
        assert!(
            onboarding(&key, Some(Address([3; 20])), builder, t0 + 1).is_none(),
            "another agent's approval was not read"
        );
        assert!(
            onboarding(&key, None, builder, t0 + 1).is_none(),
            "a desk without a key is another desk"
        );
        assert!(onboarding(&key, agent, None, t0 + 1).is_none());
        forget_onboarding(&key);
        assert!(onboarding(&key, agent, builder, t0 + 1).is_none());
        // forgetting what was never kept is nothing
        forget_onboarding(&self::key("never"));
    }
}
