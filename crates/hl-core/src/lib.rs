// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `hl-core`: everything needed to talk to Hyperliquid, and nothing else.
//!
//! - [`signing`]: EIP-712 signing of L1 actions and user-signed actions (no I/O).
//! - [`actions`]: wire shape of exchange actions (field order matters for hashing).
//! - [`builder`]: the typed fee path; every order carries its fee stamp `{b, f}`.
//! - [`cost`]: the one calculation of what an execution cost (fees, slippage, markout, funding).
//! - [`reconcile`]: an account's reported fees against the fee formula, fill by fill.
//! - [`ratelimit`]: client-side guard for Hyperliquid's request budgets.
//! - [`hip3`]: discovery of validator perps and HIP-3 builder-deployed perps, asset ids, fees.
//! - [`discovery`]: the same discovery read in parallel, each answer handed over as it arrives.
//! - [`spot`]: discovery of spot (HIP-1) pairs, their asset ids, and the spot-perp link behind
//!   Cash & Carry.
//! - [`px`]: price / size rounding under Hyperliquid's significant-figure rules (perp and spot).
//! - [`book`]: L2 book snapshot helpers (BBO, depth, sweep).
//! - [`client`]: REST client for `/info` and `/exchange`.
//! - [`endpoints`]: allow-list of the hosts this program may contact.
//! - [`leaderboard`]: Hyperliquid's public leaderboard file, streamed and reduced to the best accounts
//!   (the Top traders feature, opt-in, behind its own gate in [`endpoints`]).
//! - [`funding`]: funding payments of an account (`userFunding`, the `userFundings` stream,
//!   `cumFunding`) and the paging that reads them without gaps.
//! - [`ws`]: WebSocket client with auto-reconnect and resubscription.
//! - [`watch`]: other accounts' `userFills` over a WebSocket of its own (Top traders' live fills), and
//!   the bounded queue that carries them to the desk.
//! - [`account`]: account abstraction modes (Manual / Unified / Portfolio Margin), collateral and
//!   spot balances.
//! - [`candles`]: OHLCV candles from `candleSnapshot` and the `candle` stream, bounded.

pub mod account;
pub mod actions;
pub mod book;
pub mod builder;
pub mod candles;
pub mod client;
pub mod cost;
pub mod discovery;
pub mod endpoints;
pub mod funding;
pub mod hip3;
pub mod leaderboard;
pub mod pulse;
pub mod px;
pub mod ratelimit;
pub mod reconcile;
pub mod reference;
pub mod signing;
pub mod spot;
pub mod watch;
pub mod ws;
pub mod ws_hub;

#[cfg(test)]
mod fuzz;
#[cfg(test)]
mod mainnet_grid_tests;
#[cfg(test)]
mod outside_tests;
#[cfg(test)]
mod property_tests;
#[cfg(test)]
mod ws_pac_tests;

use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;

/// Which Hyperliquid deployment we talk to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    Mainnet,
    Testnet,
}

impl Network {
    pub fn api_url(self) -> &'static str {
        match self {
            Network::Mainnet => "https://api.hyperliquid.xyz",
            Network::Testnet => "https://api.hyperliquid-testnet.xyz",
        }
    }

    pub fn ws_url(self) -> &'static str {
        match self {
            Network::Mainnet => "wss://api.hyperliquid.xyz/ws",
            Network::Testnet => "wss://api.hyperliquid-testnet.xyz/ws",
        }
    }

    pub fn is_mainnet(self) -> bool {
        matches!(self, Network::Mainnet)
    }

    /// Value of the `hyperliquidChain` field in user-signed actions.
    pub fn hyperliquid_chain(self) -> &'static str {
        match self {
            Network::Mainnet => "Mainnet",
            Network::Testnet => "Testnet",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Network::Mainnet => "mainnet",
            Network::Testnet => "testnet",
        }
    }
}

impl fmt::Display for Network {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Network {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.to_ascii_lowercase().as_str() {
            "mainnet" | "main" => Ok(Network::Mainnet),
            "testnet" | "test" => Ok(Network::Testnet),
            other => Err(Error::Invalid(format!("unknown network '{other}'"))),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("signing failed: {0}")]
    Signing(String),
    #[error("http error: {0}")]
    Http(String),
    #[error("rate limited by Hyperliquid (HTTP 429)")]
    RateLimited,
    #[error("exchange rejected the request: {0}")]
    Exchange(String),
    #[error("unexpected response: {0}")]
    Decode(String),
}

pub type Result<T> = std::result::Result<T, Error>;

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `bytes` random bytes from the operating system's generator, as lowercase hex (64 characters
/// for 32 bytes = 256 bits). Used for local secrets such as the extension API token.
pub fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut buffer = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buffer);
    hex::encode(buffer)
}

#[cfg(test)]
mod tests {
    #[test]
    fn random_tokens_are_256_bit_hex() {
        let a = super::random_hex(32);
        let b = super::random_hex(32);
        assert_eq!(a.len(), 64);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, b);
    }
}
