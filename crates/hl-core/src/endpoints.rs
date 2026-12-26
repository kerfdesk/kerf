// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The only hosts this program may talk to.
//!
//! Every outgoing HTTP request and WebSocket connection is checked against this list first. No
//! telemetry, analytics or update check: the two Hyperliquid API hosts are the whole set. The one
//! exception is opt-in and separate: with the reference feeds switched on (the flag
//! `--allow-reference-feeds`, or the switch in Setup, which keeps its choice in kerf.toml), the desk
//! may read the public market data streams of other venues ([`REFERENCE_HOSTS`],
//! [`check_reference_url`]), never with a key and never to trade. The switch works both ways;
//! [`check_reference_url`] is the one gate, and it asks the switch every time.
//!
//! A second, separate opt-in: the Top traders reader (the flag `--allow-top-traders`, or its switch
//! in Setup, kept in kerf.toml) may fetch the one public file of Hyperliquid's leaderboard from
//! [`LEADERBOARD_HOST`] - a plain read of one fixed address, never with a key
//! ([`check_leaderboard_url`]). That host is not on [`ALLOWED_HOSTS`] either and is not a
//! reference host: [`check_url`] refuses it in every run.

use crate::{Error, Result};
use std::collections::BTreeSet;
use std::sync::Mutex;

pub const ALLOWED_HOSTS: [&str; 2] = ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"];

/// Every host a connection was actually allowed to, this run (for the runtime proof in Setup).
static CONTACTED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Checks that `url` is an `https://` or `wss://` URL to one of the allowed hosts.
pub fn check_url(url: &str) -> Result<()> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("wss://"))
        .ok_or_else(|| Error::Invalid(format!("refusing non-TLS or non-HTTP(S)/WSS URL: {url}")))?;
    // authority ends at the first '/', '?' or '#'
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return Err(Error::Invalid(format!(
            "refusing URL with credentials: {url}"
        )));
    }
    let host = authority
        .rsplit_once(':')
        .map(|(host, _)| host)
        .unwrap_or(authority)
        .to_ascii_lowercase();
    if ALLOWED_HOSTS.contains(&host.as_str()) {
        if let Ok(mut contacted) = CONTACTED.lock() {
            contacted.insert(host);
        }
        Ok(())
    } else {
        Err(Error::Invalid(format!(
            "host '{host}' is not on the allow-list {ALLOWED_HOSTS:?}"
        )))
    }
}

/// Hosts of the reference feeds (public market data of other venues, read-only). They are never
/// on [`ALLOWED_HOSTS`]: [`check_url`] refuses them in every run, and only
/// [`check_reference_url`] lets them through, once [`allow_reference_feeds`] was called at start
/// (`--allow-reference-feeds`). `data-stream.binance.vision` is Binance's market-data-only
/// endpoint, used when `stream.binance.com` refuses the region (HTTP 451); `fstream.binance.com`
/// carries Binance's USD-M perps (the `1000X` reference of Hyperliquid's `k` markets, and the Perp
/// Pulse); `stream.bybit.com` and `ws.okx.com` are Bybit's and OKX's public perp streams (the Perp
/// Pulse, `crate::pulse`).
pub const REFERENCE_HOSTS: [&str; 6] = [
    "stream.binance.com",
    "data-stream.binance.vision",
    "fstream.binance.com",
    "ws-feed.exchange.coinbase.com",
    "stream.bybit.com",
    "ws.okx.com",
];

static REFERENCE_FEEDS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The tests of this process that open and close the reference gate take this lock, and put the
/// gate back (closed) before they let go of it.
#[cfg(test)]
pub(crate) static TEST_GATE: Mutex<()> = Mutex::new(());
static REFERENCE_CONTACTED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Opens the reference hosts (the start option).
pub fn allow_reference_feeds() {
    set_reference_feeds(true);
}

/// Opens or closes the reference hosts. Closed, [`check_reference_url`] refuses every URL again, so
/// the feeds that ask it before each connection end by themselves, and the desk drops the ones
/// still connected.
pub fn set_reference_feeds(on: bool) {
    REFERENCE_FEEDS.store(on, std::sync::atomic::Ordering::SeqCst);
}

pub fn reference_feeds_allowed() -> bool {
    REFERENCE_FEEDS.load(std::sync::atomic::Ordering::SeqCst)
}

/// Checks that `url` is a `wss://` URL to one of the reference hosts and that the reference feeds
/// are switched on now.
pub fn check_reference_url(url: &str) -> Result<()> {
    if !reference_feeds_allowed() {
        return Err(Error::Invalid(
            "reference feeds are off: switch them on in Setup, or start KERF with --allow-reference-feeds"
                .into(),
        ));
    }
    let rest = url
        .strip_prefix("wss://")
        .ok_or_else(|| Error::Invalid(format!("a reference feed is a wss:// URL: {url}")))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return Err(Error::Invalid(format!(
            "refusing URL with credentials: {url}"
        )));
    }
    let host = authority
        .rsplit_once(':')
        .map(|(host, _)| host)
        .unwrap_or(authority)
        .to_ascii_lowercase();
    if REFERENCE_HOSTS.contains(&host.as_str()) {
        if let Ok(mut contacted) = REFERENCE_CONTACTED.lock() {
            contacted.insert(host);
        }
        Ok(())
    } else {
        Err(Error::Invalid(format!(
            "host '{host}' is not a reference feed host {REFERENCE_HOSTS:?}"
        )))
    }
}

/// Reference hosts this process has connected to (empty unless the feeds were allowed).
pub fn reference_hosts_contacted() -> Vec<String> {
    REFERENCE_CONTACTED
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default()
}

/// The host of Hyperliquid's public leaderboard file. It is not on the Hyperliquid API's allow-list
/// and not documented by Hyperliquid: the Top traders reader is the only code that may ask it, and
/// only while its switch is on ([`check_leaderboard_url`]).
pub const LEADERBOARD_HOST: &str = "stats-data.hyperliquid.xyz";
/// The one address the Top traders reader fetches (a `GET`, no body, no key).
pub const LEADERBOARD_URL: &str = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard";

static LEADERBOARD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static LEADERBOARD_CONTACTED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// The tests of this process that open and close the leaderboard gate take this lock, and put the
/// gate back (closed) before they let go of it.
#[cfg(test)]
pub(crate) static TEST_LEADERBOARD_GATE: Mutex<()> = Mutex::new(());

/// Opens the leaderboard host (the start option).
pub fn allow_leaderboard() {
    set_leaderboard(true);
}

/// Opens or closes the leaderboard host. Closed, [`check_leaderboard_url`] refuses its address
/// again, whoever asks.
pub fn set_leaderboard(on: bool) {
    LEADERBOARD.store(on, std::sync::atomic::Ordering::SeqCst);
}

pub fn leaderboard_allowed() -> bool {
    LEADERBOARD.load(std::sync::atomic::Ordering::SeqCst)
}

/// Checks that `url` is exactly [`LEADERBOARD_URL`] and that the Top traders switch is on now.
/// The one gate of the leaderboard host: no other path, no other scheme, no credentials.
pub fn check_leaderboard_url(url: &str) -> Result<()> {
    if !leaderboard_allowed() {
        return Err(Error::Invalid(
            "Top traders is off: switch it on in Setup, or start KERF with --allow-top-traders"
                .into(),
        ));
    }
    if url != LEADERBOARD_URL {
        return Err(Error::Invalid(format!(
            "the Top traders reader fetches only {LEADERBOARD_URL}, not {url}"
        )));
    }
    if let Ok(mut contacted) = LEADERBOARD_CONTACTED.lock() {
        contacted.insert(LEADERBOARD_HOST.to_string());
    }
    Ok(())
}

/// The leaderboard host, if this process has asked it (empty unless the switch was on).
pub fn leaderboard_hosts_contacted() -> Vec<String> {
    LEADERBOARD_CONTACTED
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default()
}

/// Tests only (feature `test-endpoints`, which only `crates/kerf`'s dev-dependencies enable): a
/// plain `http://` or `ws://` URL to 127.0.0.1, where a test runs its mock exchange. A gate of
/// its own: [`check_url`] and [`ALLOWED_HOSTS`] stay as they are, and a build of the binaries has
/// neither this function nor a client that calls it.
#[cfg(feature = "test-endpoints")]
pub fn check_loopback_url(url: &str) -> Result<()> {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("ws://"))
        .ok_or_else(|| {
            Error::Invalid(format!(
                "a test endpoint is a plain http:// or ws:// URL: {url}"
            ))
        })?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority
        .rsplit_once(':')
        .map(|(host, _)| host)
        .unwrap_or(authority);
    if host == "127.0.0.1" {
        Ok(())
    } else {
        Err(Error::Invalid(format!(
            "a test endpoint must be on 127.0.0.1: {url}"
        )))
    }
}

/// Hosts this process has connected to so far (always a subset of [`ALLOWED_HOSTS`]).
pub fn contacted_hosts() -> Vec<String> {
    CONTACTED
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default()
}

/// Runtime self-check of the lock: foreign, plain-HTTP and look-alike hosts are refused.
pub fn lock_holds() -> bool {
    [
        "https://example.com/",
        "http://api.hyperliquid.xyz/info",
        "https://api.hyperliquid.xyz.evil.example/",
        "https://stats-data.hyperliquid.xyz/",
    ]
    .iter()
    .all(|url| check_url(url).is_err())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Network;

    #[test]
    fn the_configured_networks_are_allowed() {
        for network in [Network::Mainnet, Network::Testnet] {
            check_url(network.api_url()).unwrap();
            check_url(network.ws_url()).unwrap();
            check_url(&format!("{}/info", network.api_url())).unwrap();
            check_url(&format!("{}/exchange?x=1", network.api_url())).unwrap();
        }
        check_url("https://API.HYPERLIQUID.XYZ/info").unwrap();
        check_url("https://api.hyperliquid.xyz:443/info").unwrap();
    }

    #[test]
    fn everything_else_is_refused() {
        let refused = [
            "https://evil.example/info",
            "https://api.hyperliquid.xyz.evil.example/info",
            "https://evil.example/api.hyperliquid.xyz",
            "https://api.hyperliquid.xyz@evil.example/info",
            "http://api.hyperliquid.xyz/info",
            "ws://api.hyperliquid.xyz/ws",
            "https://stats-data.hyperliquid.xyz/x",
            "https://rpc.hyperliquid.xyz/evm",
            "https://app.hyperliquid.xyz",
            "",
            "api.hyperliquid.xyz",
            // a mock exchange of the tests: refused here in every build, test builds included
            "http://127.0.0.1:8080/info",
            "ws://127.0.0.1:9000/ws",
            "https://127.0.0.1/info",
        ];
        for url in refused {
            assert!(check_url(url).is_err(), "{url} must be refused");
        }
    }

    #[test]
    fn runtime_proof_lists_allowed_hosts_only() {
        assert!(lock_holds());
        let _ = check_url("https://evil.example/info");
        check_url("https://api.hyperliquid-testnet.xyz/info").unwrap();
        let contacted = contacted_hosts();
        assert!(contacted.contains(&"api.hyperliquid-testnet.xyz".to_string()));
        assert!(
            contacted
                .iter()
                .all(|host| ALLOWED_HOSTS.contains(&host.as_str())),
            "{contacted:?}"
        );
    }

    /// The reference hosts never pass the main gate, and pass their own only once allowed (the
    /// flag is process-wide: this test is the only one that sets it).
    #[test]
    fn reference_feeds_are_a_gate_of_their_own() {
        let _gate = TEST_GATE.lock().unwrap_or_else(|e| e.into_inner());
        for url in [
            "wss://stream.binance.com:9443/ws/btcusdt@bookTicker",
            "wss://data-stream.binance.vision/ws/btcusdt@bookTicker",
            "wss://ws-feed.exchange.coinbase.com",
        ] {
            assert!(check_url(url).is_err(), "{url} is not a Hyperliquid host");
        }
        if !reference_feeds_allowed() {
            assert!(check_reference_url("wss://ws-feed.exchange.coinbase.com").is_err());
        }
        allow_reference_feeds();
        check_reference_url("wss://stream.binance.com:9443/ws/btcusdt@bookTicker").unwrap();
        check_reference_url("wss://data-stream.binance.vision/ws/btcusdt@bookTicker").unwrap();
        check_reference_url("wss://fstream.binance.com/ws/1000pepeusdt@bookTicker").unwrap();
        check_reference_url("wss://WS-FEED.exchange.coinbase.com").unwrap();
        for url in [
            "https://stream.binance.com:9443/ws/x",
            "ws://stream.binance.com:9443/ws/x",
            "wss://api.binance.com/api/v3/order",
            "wss://binance.vision/ws/x",
            "wss://stream.binance.com.evil.example/ws",
            "wss://user@stream.binance.com/ws",
            "wss://api.hyperliquid.xyz/ws",
        ] {
            assert!(check_reference_url(url).is_err(), "{url} must be refused");
        }
        // the main gate and its proof are unchanged
        assert!(lock_holds());
        assert!(check_url("wss://stream.binance.com:9443/ws/x").is_err());
        assert!(contacted_hosts()
            .iter()
            .all(|host| ALLOWED_HOSTS.contains(&host.as_str())));
        assert!(reference_hosts_contacted()
            .iter()
            .all(|host| REFERENCE_HOSTS.contains(&host.as_str())));
        set_reference_feeds(false);
    }

    /// The switch works both ways, and `check_reference_url` is the one gate for it: shut again,
    /// every reference URL is refused as before, and the Hyperliquid gate never changed.
    #[test]
    fn the_reference_gate_closes_again() {
        let _gate = TEST_GATE.lock().unwrap_or_else(|e| e.into_inner());
        let urls = [
            "wss://stream.binance.com:9443/ws/btcusdt@bookTicker",
            "wss://data-stream.binance.vision/ws/btcusdt@bookTicker",
            "wss://fstream.binance.com/ws/1000pepeusdt@bookTicker",
            "wss://ws-feed.exchange.coinbase.com",
            "wss://stream.bybit.com/v5/public/linear",
            "wss://ws.okx.com:8443/ws/v5/public",
        ];
        set_reference_feeds(false);
        assert!(!reference_feeds_allowed());
        for url in urls {
            let refused = check_reference_url(url).expect_err(url).to_string();
            assert!(refused.contains("reference feeds are off"), "{refused}");
        }
        set_reference_feeds(true);
        assert!(reference_feeds_allowed());
        for url in urls {
            check_reference_url(url).expect(url);
        }
        // off again: every URL is refused again, not one is remembered as allowed
        set_reference_feeds(false);
        assert!(!reference_feeds_allowed());
        for url in urls {
            assert!(
                check_reference_url(url).is_err(),
                "{url} after switching off"
            );
        }
        // the start option is the same switch
        allow_reference_feeds();
        assert!(reference_feeds_allowed() && check_reference_url(urls[3]).is_ok());
        set_reference_feeds(false);
        // whichever way it stands, the two Hyperliquid hosts are all the main gate lets through
        for url in urls {
            assert!(check_url(url).is_err());
        }
        assert!(lock_holds());
    }

    /// The leaderboard host is a gate of its own: shut by default, one exact address when open, and
    /// the Hyperliquid allow-list and its proof never change.
    #[test]
    fn the_leaderboard_is_a_gate_of_its_own() {
        let _gate = TEST_LEADERBOARD_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        set_leaderboard(false);
        assert!(!leaderboard_allowed());
        let refused = check_leaderboard_url(LEADERBOARD_URL)
            .expect_err("off")
            .to_string();
        assert!(refused.contains("Top traders is off"), "{refused}");
        // the main gate never lets it through, whatever the switch says
        assert!(check_url(LEADERBOARD_URL).is_err());
        allow_leaderboard();
        assert!(leaderboard_allowed());
        check_leaderboard_url(LEADERBOARD_URL).unwrap();
        for url in [
            "https://stats-data.hyperliquid.xyz/Mainnet/vaults",
            "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard?x=1",
            "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard/",
            "https://stats-data.hyperliquid.xyz/Testnet/leaderboard",
            "http://stats-data.hyperliquid.xyz/Mainnet/leaderboard",
            "https://stats-data.hyperliquid.xyz@evil.example/Mainnet/leaderboard",
            "https://user@stats-data.hyperliquid.xyz/Mainnet/leaderboard",
            "https://stats-data.hyperliquid.xyz.evil.example/Mainnet/leaderboard",
            "https://api.hyperliquid.xyz/info",
            "https://example.com/",
            "",
        ] {
            assert!(check_leaderboard_url(url).is_err(), "{url} must be refused");
        }
        // the reference gate does not open it, and it does not open the reference hosts
        assert!(check_reference_url("wss://stats-data.hyperliquid.xyz/ws").is_err());
        assert!(lock_holds());
        assert!(contacted_hosts()
            .iter()
            .all(|host| ALLOWED_HOSTS.contains(&host.as_str())));
        assert_eq!(
            leaderboard_hosts_contacted(),
            vec![LEADERBOARD_HOST.to_string()]
        );
        // shut again: the same address is refused again
        set_leaderboard(false);
        assert!(check_leaderboard_url(LEADERBOARD_URL).is_err());
    }

    #[test]
    #[cfg(feature = "test-endpoints")]
    fn test_endpoints_are_loopback_only() {
        for url in [
            "http://127.0.0.1:61234",
            "http://127.0.0.1:61234/info",
            "ws://127.0.0.1:61234/ws",
        ] {
            check_loopback_url(url).unwrap();
        }
        for url in [
            "https://api.hyperliquid.xyz/info",
            "wss://api.hyperliquid-testnet.xyz/ws",
            "http://localhost:61234/info",
            "http://127.0.0.2:61234/info",
            "http://127.0.0.1.evil.example/info",
            "http://evil.example@127.0.0.1/info",
            "http://127.0.0.1@evil.example/info",
            "https://127.0.0.1/info",
            "127.0.0.1:61234",
        ] {
            assert!(check_loopback_url(url).is_err(), "{url} must be refused");
        }
        // the allow-list of the shipped binary is the same with the feature on
        assert!(check_url("http://127.0.0.1:61234/info").is_err() && lock_holds());
        assert_eq!(
            ALLOWED_HOSTS,
            ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"]
        );
    }
}
