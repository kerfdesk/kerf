// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Local configuration (`kerf.toml`) and the agent keys. Nothing here leaves the machine.
//!
//! The agent key is kept in the system's credential store or the encrypted vault (see
//! `keystore.rs`) and kerf.toml only names it, so the config can be shared or committed. Without
//! a store it sits in a key file next to the config. Older installs used `hl-edge.toml` and
//! `agent-<network>.key`: both are still read, the config is saved as `kerf.toml` from the first
//! save on, and a key file is moved into the store at the next start.

use crate::keystore::{self, Backend, KeyRef, Keystore};
use anyhow::{anyhow, bail, Result};
use hl_core::builder::{BuilderConfig, GROWTH_FEE_TENTHS_BPS, STANDARD_FEE_TENTHS_BPS};
use hl_core::signing::{Address, Wallet};
use hl_core::Network;
use hl_engines::hip3_guard::GuardConfig;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_CONFIG_FILE: &str = "kerf.toml";
/// Old config name, read when there is no `kerf.toml`.
pub const LEGACY_CONFIG_FILE: &str = "hl-edge.toml";
/// The network last chosen in the desk's header, next to the config in a file of its own: a
/// switch never rewrites kerf.toml (nor the comments in it).
pub const NETWORK_FILE: &str = "kerf.network";

// The next two constants belong to the publisher. A fork that distributes its own builds sets
// its own.

/// Receives KERF's builder fee (0.2 bps on HIP-3 growth-mode markets, 0.5 bps elsewhere). A
/// release build refuses to compile without a valid one (see the check below). Release builds
/// always use it, only developer builds can override it.
pub const DEFAULT_BUILDER_ADDRESS: &str = "0x27f19e0c90DB148f7033C94923aDcc835A4C3bDa";

/// Public source repository, used by the "Verify signing.rs on GitHub" link in Setup.
pub const REPO_URL: &str = "https://github.com/kerfdesk/kerf";

/// `0x` followed by exactly 40 hex digits, not all zero (the zero address receives nothing: a build
/// with it would trade without the fee as surely as one without an address).
pub const fn is_valid_builder_address(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 42 || bytes[0] != b'0' || (bytes[1] != b'x' && bytes[1] != b'X') {
        return false;
    }
    let mut i = 2;
    let mut zero = true;
    while i < 42 {
        if !bytes[i].is_ascii_hexdigit() {
            return false;
        }
        zero = zero && bytes[i] == b'0';
        i += 1;
    }
    !zero
}

/// The address the person building expects this binary to carry: `KERF_BUILDER_ADDRESS` in the
/// build's environment. It can never replace the compiled-in address, only refuse a build that
/// does not carry it: anything other than `DEFAULT_BUILDER_ADDRESS` itself (an empty value, the
/// zero address, another address) stops a release build. CI uses it to prove that the check
/// below still bites now that a real address is committed.
pub const EXPECTED_BUILDER_ADDRESS: Option<&str> = option_env!("KERF_BUILDER_ADDRESS");

/// ASCII case-insensitive equality, usable in a const assertion.
const fn same_address(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if !a[i].eq_ignore_ascii_case(&b[i]) {
            return false;
        }
        i += 1;
    }
    true
}

/// Whether a release build may exist: the compiled-in address is valid, and it is the one the
/// builder asked for, if they asked for one.
pub const fn release_gate(compiled: &str, expected: Option<&str>) -> bool {
    if !is_valid_builder_address(compiled) {
        return false;
    }
    match expected {
        Some(expected) => same_address(compiled, expected),
        None => true,
    }
}

// A release build without the publisher's builder address must not exist: it would trade
// without the fee that funds KERF. Developer builds skip the check (debug builds, or
// `--features dev-allow-empty-builder`); the release workflow never enables that feature.
#[cfg(not(any(debug_assertions, feature = "dev-allow-empty-builder")))]
const _: () = assert!(
    release_gate(DEFAULT_BUILDER_ADDRESS, EXPECTED_BUILDER_ADDRESS),
    "KERF release build: set DEFAULT_BUILDER_ADDRESS in crates/kerf/src/config.rs to the builder's 0x address (42 characters); if KERF_BUILDER_ADDRESS is set in the environment it must be that same address. For a local test build without it run scripts/build.ps1 (it adds the cargo feature dev-allow-empty-builder); never distribute such a build."
);

/// Developer builds only: may use a builder address or fee schedule other than the compiled-in one.
pub const BUILDER_OVERRIDE_ALLOWED: bool =
    cfg!(any(debug_assertions, feature = "dev-custom-builder"));

pub fn build_kind() -> &'static str {
    build_kind_of(
        cfg!(debug_assertions),
        cfg!(feature = "dev-custom-builder"),
        cfg!(feature = "dev-allow-empty-builder"),
        DEFAULT_BUILDER_ADDRESS,
    )
}

/// "release build" only for what the release gate lets through: optimized, neither developer
/// feature, and a valid builder address compiled in.
fn build_kind_of(
    debug: bool,
    custom_builder: bool,
    allow_empty: bool,
    address: &str,
) -> &'static str {
    if debug {
        "debug build"
    } else if custom_builder {
        "developer build: custom builder allowed, not for distribution"
    } else if address.is_empty() {
        "local test build: no builder address, not for distribution"
    } else if allow_empty || !is_valid_builder_address(address) {
        "local test build: builder check off, not for distribution"
    } else {
        "release build"
    }
}

/// A saved Hyperliquid account (master or sub-account).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedAccount {
    /// Display name, e.g. "Test Sub ($100)" or "Main Desk"
    pub name: String,
    /// Public address only
    pub address: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecMode {
    /// Simulated locally against live market data, nothing is sent
    Paper,
    /// Signed with the agent wallet and sent to the exchange
    Live,
}

/// Developer builds only: another builder address or fee schedule. Release builds ignore this
/// section and always use the compiled-in address and the published schedule.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct BuilderSection {
    /// Empty = the compiled-in address
    pub address: String,
    /// Fee on HIP-3 growth-mode markets, in tenths of a basis point (2 = 0.2 bp).
    pub growth_fee_tenths_bps: u32,
    /// Fee on validator perps and non-growth HIP-3 markets, in tenths of a basis point (5 = 0.5 bp).
    pub standard_fee_tenths_bps: u32,
}

impl Default for BuilderSection {
    fn default() -> Self {
        BuilderSection {
            address: String::new(),
            growth_fee_tenths_bps: GROWTH_FEE_TENTHS_BPS,
            standard_fee_tenths_bps: STANDARD_FEE_TENTHS_BPS,
        }
    }
}

/// The local automation API and the extension modules.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ExtensionsSection {
    /// `/api/ext/v1` (local scripts, bots, notifications): off until switched on in Setup. The
    /// bearer tokens live in their own files next to this config.
    pub enabled: bool,
    /// Largest task an extension may start, in USD notional, so a buggy script cannot open a
    /// bigger position. Manual trading in the desk is not affected. `"none"` in the file (held as
    /// infinity) is no cap; 0 refuses every sized task. A file that does not name it was not written
    /// by 1.3.0 (which writes every line): it keeps the cap it had, [`OLDER_EXT_MAX_ORDER_USD`].
    #[serde(default = "older_ext_cap", with = "cap_or_none")]
    pub max_order_usd: f64,
    /// Markets extensions may trade (empty = all). Read-only access is never limited by it.
    pub allowed_coins: Vec<String>,
    /// Ids of extension modules (`*.kerf.json`) switched off in Setup
    pub disabled: Vec<String>,
    /// The signed webhook `/api/hook/v1/signals` (needs `enabled` too); its secret lives in
    /// `kerf-hook.secret` next to this config.
    pub webhook: bool,
    /// How far a webhook request's timestamp may be from this machine's clock, in seconds (5-300).
    pub webhook_window_s: u64,
}

/// Default cap on tasks started through the extension API: none (1.3.0; the caps are the person's
/// choice). A config that names a number keeps it; 0 still refuses every sized task.
pub const DEFAULT_EXT_MAX_ORDER_USD: f64 = f64::INFINITY;

/// The cap a config file without the line had up to 1.2.3. An update does not take it off in silence:
/// such a file keeps it until a person sets another one (Setup, or `max_order_usd = "none"`).
pub const OLDER_EXT_MAX_ORDER_USD: f64 = 5_000.0;

fn older_ext_cap() -> f64 {
    OLDER_EXT_MAX_ORDER_USD
}

/// The extensions of a config file that has no such section: off, with the cap of [`older_ext_cap`].
fn extensions_of_an_older_file() -> ExtensionsSection {
    ExtensionsSection {
        max_order_usd: OLDER_EXT_MAX_ORDER_USD,
        ..ExtensionsSection::default()
    }
}

/// `max_order_usd = "none"` or a number in kerf.toml; no cap is held as infinity.
mod cap_or_none {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(cap: &f64, out: S) -> Result<S::Ok, S::Error> {
        if cap.is_infinite() && *cap > 0.0 {
            out.serialize_str("none")
        } else {
            out.serialize_f64(*cap)
        }
    }

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Cap {
        Number(f64),
        Word(String),
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<f64, D::Error> {
        match Cap::deserialize(input)? {
            // TOML's own `inf` is no word for "no cap": it is refused at load like `nan`
            Cap::Number(n) if n.is_infinite() => Ok(f64::NAN),
            Cap::Number(n) => Ok(n),
            Cap::Word(w) if w.trim().eq_ignore_ascii_case("none") => Ok(f64::INFINITY),
            Cap::Word(w) => Err(serde::de::Error::custom(format!(
                "max_order_usd = \"{w}\" is neither an amount of dollars nor \"none\""
            ))),
        }
    }
}
/// Trade token of the extension API (full access), next to the config. Older versions used this
/// name for their only token, so existing scripts keep working.
pub const EXT_TOKEN_FILE: &str = "kerf-ext.token";
/// Read-only token of the extension API, next to the config
pub const EXT_READ_TOKEN_FILE: &str = "kerf-ext-read.token";
/// Secret of the signed webhook (HMAC-SHA256), next to the config
pub const HOOK_SECRET_FILE: &str = "kerf-hook.secret";
/// Browser-session secret of the desk listening on `port`, next to the config: written at every
/// start, read by a second launch to open that desk already signed in, removed at a clean exit.
/// One file per port, so two desks started from the same folder never share or remove each
/// other's secret.
pub fn ui_secret_file(port: u16) -> String {
    format!("kerf-ui-{port}.secret")
}

impl Default for ExtensionsSection {
    fn default() -> Self {
        ExtensionsSection {
            enabled: false,
            max_order_usd: DEFAULT_EXT_MAX_ORDER_USD,
            allowed_coins: Vec::new(),
            disabled: Vec::new(),
            webhook: false,
            webhook_window_s: crate::ext_api::hook::DEFAULT_WINDOW_S,
        }
    }
}

impl ExtensionsSection {
    /// Whether extensions may trade `coin` (case-insensitive; an empty list allows every market).
    pub fn coin_allowed(&self, coin: &str) -> bool {
        self.allowed_coins.is_empty()
            || self
                .allowed_coins
                .iter()
                .any(|c| c.eq_ignore_ascii_case(coin.trim()))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AccountSection {
    /// The account KERF trades for right now (public address only). A sub-account is traded
    /// through the master's agent wallet, with the sub-account as the vault address.
    pub account_address: String,
    /// Where the agent wallet's private key is kept: `os:<id>` (the system's credential store)
    /// or `vault:<id>` (kerf-keys.vault next to this file). Empty: in `agent_key_file`.
    pub agent_key: String,
    /// File holding the agent wallet's private key, relative to the config file, when it is not
    /// in a key store (`agent_key` empty)
    pub agent_key_file: String,
    pub accounts: Vec<SavedAccount>,
}

impl Config {
    /// The name the agent is approved under: `kerf`, and when it lapses (`agent_valid_days`).
    pub fn agent_name(&self, now_ms: u64) -> String {
        agent_name(self.agent_valid_days, now_ms)
    }
}

/// `kerf`, or `kerf valid_until <ms>`: Hyperliquid drops the agent at that time.
pub fn agent_name(days: u32, now_ms: u64) -> String {
    if days == 0 {
        return "kerf".into();
    }
    format!("kerf valid_until {}", now_ms + u64::from(days) * 86_400_000)
}

/// `[keystore]`: where new agent keys are kept.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct KeystoreSection {
    /// "auto" (the system's credential store, else the encrypted vault when a master password is
    /// set, else a key file), "os", "vault" or "file"
    pub backend: Backend,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// The format of this file (`crate::schema::CONFIG`); a file without it is version 0.
    #[serde(default)]
    pub schema_version: u32,
    /// A file written by a newer KERF (its version): read as far as this one understands it,
    /// never written over, and no LIVE start on it.
    #[serde(skip)]
    pub newer_schema: Option<u32>,
    pub bind: String,
    pub network: Network,
    /// The network last chosen in the desk's header (read from `NETWORK_FILE`). A paper start
    /// does not follow it (paper market data always starts on mainnet, see `start_network`); a
    /// LIVE start without `--network` is refused when it disagrees with `network` above, which is
    /// the only network a LIVE start takes without the flag.
    #[serde(skip)]
    pub last_network: Option<Network>,
    pub exec_mode: ExecMode,
    /// HIP-3 dexs to load when a network has too many to load them all (testnet).
    pub featured_dexs: Vec<String>,
    /// Safety latch: live trading on mainnet stays off until this is set to true by hand.
    pub allow_mainnet_live: bool,
    /// The agent this desk asks the wallet to approve lapses after this many days (Hyperliquid's
    /// `valid_until` in the agent's name); 0: as long as Hyperliquid keeps it. `kerf server install`
    /// writes 30: a server's agent is short-lived.
    pub agent_valid_days: u32,
    pub open_browser: bool,
    /// Connect to Hyperliquid over IPv4 only (`hl_core::client::set_prefer_ipv4`): for a machine
    /// whose IPv6 route is broken or slow. Off: the system's own choice.
    pub prefer_ipv4: bool,
    /// An ordinary order (a ticket, a Smart Maker quote, a ladder rung, a slice, an entry, a copy
    /// that opens) is refused by Hyperliquid when it arrives later than this many seconds after
    /// it was signed (`expiresAfter`); 0 sends no expiry. Cancels, closes, stops and FLATTEN ALL
    /// never carry one (`core_expiry.rs`).
    pub expires_after_s: u64,
    /// The read-only market data of other venues (Binance, Bybit, OKX, Coinbase) for reference
    /// prices, the Perp Pulse and headlines: off until the person agrees to it in Setup (or starts
    /// KERF with `--allow-reference-feeds`, which wins over this).
    pub reference_feeds: bool,
    /// Top traders (X-Ray): the best traders of Hyperliquid's public leaderboard by profit, their
    /// positions and what they do with them. Off until the person agrees to it in Setup (or starts
    /// KERF with `--allow-top-traders`, which wins over this): it fetches one public file from
    /// `stats-data.hyperliquid.xyz`, a host the desk talks to for nothing else.
    pub top_traders: bool,
    /// Read endpoints (owner 20.12, RC7 «B»): the person's own addresses of the info API (a node with `--serve-info`, a
    /// provider) that a bot's reads of the market may go to besides Hyperliquid's, each with its budget of a minute; the key
    /// of one is in the key store, here only its reference (`crate::read_endpoints`)
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub read_endpoints: Vec<crate::read_endpoints::ReadEndpointConf>,
    /// How the desk is shown: its own window or the browser (`crate::window`)
    pub window: crate::window::WindowSection,
    pub builder: BuilderSection,
    pub testnet: AccountSection,
    pub mainnet: AccountSection,
    pub guard: GuardConfig,
    #[serde(default = "extensions_of_an_older_file")]
    pub extensions: ExtensionsSection,
    pub keystore: KeystoreSection,
    /// Keep the computer awake while the desk runs (`crate::keep_awake`)
    pub keep_awake: KeepAwakeSection,
    /// How much disk the market data recording of each network may use
    #[serde(skip_serializing_if = "RecordingSection::is_default")]
    pub recording: RecordingSection,
    #[serde(skip)]
    pub path: PathBuf,
}

/// `[keep_awake]`: off by default.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct KeepAwakeSection {
    pub on: bool,
    /// the screen stays on too
    pub display: bool,
}

/// `[recording]`: the disk the market data recording of each network may use, in GiB (1 GiB = 1024
/// MiB; the keys keep the name `_gb` they were first written with). Left out, the ring is 64 MiB, as
/// it always was; Setup's size control writes it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RecordingSection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mainnet_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub testnet_gb: Option<f64>,
}

impl RecordingSection {
    pub fn is_default(&self) -> bool {
        *self == RecordingSection::default()
    }

    /// The ring of `network` in bytes: the setting between 64 MiB and 20 GiB (anything else, a
    /// negative number or one that is not a number, is 64 MiB).
    pub fn ring_bytes(&self, network: Network) -> u64 {
        use crate::recorder::{RING_BYTES, RING_BYTES_MAX};
        let gb = match network {
            Network::Mainnet => self.mainnet_gb,
            Network::Testnet => self.testnet_gb,
        };
        match gb {
            Some(gb) if gb.is_finite() && gb > 0.0 => {
                ((gb * (1u64 << 30) as f64).round() as u64).clamp(RING_BYTES, RING_BYTES_MAX)
            }
            _ => RING_BYTES,
        }
    }

    /// Sets the ring of `network`; the default size leaves the key out.
    pub fn set(&mut self, network: Network, bytes: u64) {
        let gb = (bytes != crate::recorder::RING_BYTES).then(|| bytes as f64 / (1u64 << 30) as f64);
        match network {
            Network::Mainnet => self.mainnet_gb = gb,
            Network::Testnet => self.testnet_gb = gb,
        }
    }
}

/// The MCP server's token, next to the config (owner-only): made when MCP is first switched on.
pub const MCP_TOKEN_FILE: &str = "kerf-mcp.token";

/// The MCP token of the config folder `dir`, if one was made.
pub fn load_mcp_token(dir: &Path) -> Option<String> {
    Config::load_token_file(&dir.join(MCP_TOKEN_FILE))
}

/// A new random 256-bit MCP token; clients holding the old one are refused at once.
pub fn rotate_mcp_token(dir: &Path) -> Result<String> {
    let token = hl_core::random_hex(32);
    write_secret(&dir.join(MCP_TOKEN_FILE), &token)?;
    Ok(token)
}

impl Default for Config {
    fn default() -> Self {
        Config {
            schema_version: crate::schema::CONFIG,
            newer_schema: None,
            bind: "127.0.0.1:8787".into(),
            network: Network::Testnet,
            last_network: None,
            exec_mode: ExecMode::Paper,
            featured_dexs: vec!["xyz".into()],
            allow_mainnet_live: false,
            agent_valid_days: 0,
            open_browser: true,
            prefer_ipv4: false,
            expires_after_s: 30,
            reference_feeds: false,
            top_traders: false,
            read_endpoints: Vec::new(),
            window: crate::window::WindowSection::default(),
            builder: BuilderSection::default(),
            testnet: AccountSection {
                agent_key_file: default_agent_file(Network::Testnet),
                ..AccountSection::default()
            },
            mainnet: AccountSection {
                agent_key_file: default_agent_file(Network::Mainnet),
                ..AccountSection::default()
            },
            guard: GuardConfig::default(),
            extensions: ExtensionsSection::default(),
            keystore: KeystoreSection::default(),
            keep_awake: KeepAwakeSection::default(),
            recording: RecordingSection::default(),
            path: PathBuf::from(DEFAULT_CONFIG_FILE),
        }
    }
}

fn default_agent_file(network: Network) -> String {
    format!("kerf-agent-{network}.key")
}

fn legacy_agent_file(network: Network) -> String {
    format!("agent-{network}.key")
}

impl Config {
    /// Loads the config, or defaults if there is no file. A legacy `hl-edge.toml` next to the
    /// requested path is read when there is no `kerf.toml`, and saved as `kerf.toml`. One named
    /// explicitly next to an existing `kerf.toml` is saved back to itself, so the newer file is
    /// never overwritten with the older one.
    pub fn load(path: &Path) -> Result<Self> {
        let legacy = path.with_file_name(LEGACY_CONFIG_FILE);
        let source = if is_there(path)? {
            Some(path.to_path_buf())
        } else if is_there(&legacy)? {
            Some(legacy)
        } else {
            None
        };
        let mut config = match &source {
            Some(file) => Self::read(file)?,
            None => Config::default(),
        };
        let is_legacy_name = path.file_name().and_then(|n| n.to_str()) == Some(LEGACY_CONFIG_FILE);
        let current = path.with_file_name(DEFAULT_CONFIG_FILE);
        config.path = if is_legacy_name && !current.exists() {
            current
        } else {
            path.to_path_buf()
        };
        // anything but a network name in the file is no choice at all
        config.last_network = std::fs::read_to_string(config.network_file())
            .ok()
            .and_then(|text| match text.trim() {
                "mainnet" => Some(Network::Mainnet),
                "testnet" => Some(Network::Testnet),
                _ => None,
            });
        Ok(config)
    }

    /// Reads one config file. Every failure names the file, what is wrong with it (the line and
    /// the key when the parser knows them) and what to do. The text goes to a console or, for a
    /// double-clicked kerf.exe, into a message box: one short paragraph, never the parser's own
    /// multi-line report.
    fn read(file: &Path) -> Result<Self> {
        let shown = file.display();
        if file.is_dir() {
            bail!(
                "{shown} is a folder, not a config file. Name the file itself: --config {}",
                file.join(DEFAULT_CONFIG_FILE).display()
            );
        }
        let bytes = std::fs::read(file)
            .map_err(|error| anyhow!("cannot read {shown}: {error}. Close the program that has the file open, or check the file's permissions, then start KERF again."))?;
        // Notepad's "Unicode" and PowerShell 5's `>` write UTF-16, which TOML does not allow.
        let Ok(text) = String::from_utf8(bytes) else {
            bail!("{shown} is not UTF-8 text. Save it as UTF-8 (Notepad: Save As, Encoding UTF-8), or rename it and KERF starts from the defaults.");
        };
        let mut config = toml::from_str::<Config>(&text)
            .map_err(|error| anyhow!("{}", describe_toml_error(file, &text, &error)))?;
        config
            .validate()
            .map_err(|problem| anyhow!("{shown}: {problem}"))?;
        if let Err(problem) = config.guard.weekend_window().validate() {
            // Each time parses on its own; only the pair is wrong, so the line named is the one
            // of whichever key the file has (the end first: the start is usually the one kept).
            let place = ["weekend_end", "weekend_start"]
                .into_iter()
                .find_map(|key| key_line(&text, "guard", key).map(|line| (key, line)))
                .map_or(
                    " (weekend_start and weekend_end in [guard])".to_string(),
                    |(key, line)| format!(", line {line} ({key} in [guard])"),
                );
            bail!("{shown}{place}: {problem}, e.g. weekend_start = \"Fri 20:45\" and weekend_end = \"Sun 22:15\". Fix that line and start KERF again, or rename the file and KERF starts from the defaults.");
        }
        // WEEKEND STRICT chosen before there was a weekend mode sits in [guard] as thresholds:
        // read as `weekend_mode = "on"`, so that switching it off has thresholds to go back to.
        config.guard = config.guard.weekend_normalized();
        match crate::schema::compare(config.schema_version, crate::schema::CONFIG) {
            crate::schema::Version::Current => {}
            // version 0 had the same keys: the next save writes the version
            crate::schema::Version::Older(_) => config.schema_version = crate::schema::CONFIG,
            crate::schema::Version::Newer(found) => config.newer_schema = Some(found),
        }
        Ok(config)
    }

    /// `load` for a desk start: a kerf.toml that is there and readable but cannot be used (not
    /// TOML, a wrong value) is set aside as `kerf.toml.bad-<ms>` and the desk starts on the
    /// defaults, in paper, with the reason (`Some` text, for the person). A file that cannot even
    /// be read (held by another program, a folder) still refuses the start: it is not damaged, and
    /// starting on the defaults would hide it.
    pub fn load_for_desk(path: &Path) -> Result<(Self, Option<String>)> {
        let error = match Self::load(path) {
            Ok(config) => {
                let note = config.newer_schema.map(|found| {
                    format!(
                        "{} was written by a newer KERF (config schema {found}; this version knows {}). It is read as far as this version understands it and never written over; LIVE stays off. Update KERF.",
                        config.path.display(),
                        crate::schema::CONFIG
                    )
                });
                return Ok((config, note));
            }
            Err(error) => error,
        };
        let source = if is_there(path)? {
            path.to_path_buf()
        } else {
            path.with_file_name(LEGACY_CONFIG_FILE)
        };
        if source.is_dir() || std::fs::read(&source).is_err() {
            return Err(error);
        }
        let Some(aside) = crate::schema::set_aside_dated(&source, hl_core::now_ms()) else {
            return Err(error);
        };
        let mut config = Config {
            path: path.with_file_name(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        if path.file_name().and_then(|n| n.to_str()) != Some(LEGACY_CONFIG_FILE) {
            config.path = path.to_path_buf();
        }
        let note = format!(
            "{error:#} The file was set aside as {} and KERF started on the defaults, in paper. Fix the line and rename the file back to {} to have your settings again.",
            aside.display(),
            source.file_name().and_then(|n| n.to_str()).unwrap_or(DEFAULT_CONFIG_FILE)
        );
        Ok((config, Some(note)))
    }

    /// Values TOML can express but KERF must not run with. Only a hand edit produces them (the UI
    /// checks its own input), and a safety limit that is not a number would fail open.
    fn validate(&self) -> Result<()> {
        let cap = self.extensions.max_order_usd;
        let none = cap.is_infinite() && cap > 0.0;
        if !none && !(cap.is_finite() && cap >= 0.0) {
            bail!("[extensions] max_order_usd = {cap} is not an amount of dollars. Set it to zero or more, e.g. 5000, or to \"none\": it caps what an extension may order.");
        }
        Ok(())
    }

    pub fn save(&self) -> Result<()> {
        if let Some(found) = self.newer_schema {
            bail!(
                "{} was written by a newer KERF (config schema {found}; this version knows {}) and is not written over. Update KERF, or move the file aside to start this version fresh.",
                self.path.display(),
                crate::schema::CONFIG
            );
        }
        let text = toml::to_string_pretty(self)?;
        let header =
            "# KERF configuration. No secrets live in this file: the agent key is kept in\n\
                      # the system's credential store or the encrypted vault (`agent_key` names\n\
                      # it), or without one in the separate `agent_key_file`.\n";
        let bytes = format!("{header}{SAVED_BY}\n\n{text}");
        keep_file_of_another_version(&self.path);
        // Written next to it and renamed over it: a crash or a reader at the wrong moment never
        // meets a half-written kerf.toml (one cut short would load, silently, as defaults).
        match write_atomically(&self.path, bytes.as_bytes(), false) {
            Ok(()) => Ok(()),
            // A program holding kerf.toml open without letting it be replaced (a viewer that
            // shares reading and writing but not deleting, such as PowerShell's `Get-Content
            // -Wait`) blocks the rename for as long as it is open. Rewrite in place instead, like
            // older versions did: not atomic, but saved.
            Err(error) if is_held(&error) && self.path.is_file() => write_in_place(&self.path, bytes.as_bytes()).map_err(|in_place| {
                anyhow!(
                    "cannot write {}: {error}; rewriting it in place failed too ({in_place}). Close the program that has the file open, then save again.",
                    self.path.display()
                )
            }),
            Err(error) => Err(write_failure(&self.path, &error)),
        }
    }

    /// The network a start comes up on: the `--network` flag if given. Otherwise a LIVE start
    /// takes `network` from kerf.toml, never the header's last choice (real orders go where the
    /// config or the command line says); a paper start always takes mainnet market data - a
    /// double click, `kerf run` and `kerf run --headless` alike, whatever `network` in kerf.toml
    /// and the header's last choice say. (A desk left on testnet once came up in paper on a dead
    /// testnet market because of an old choice in the header; testnet in paper is one flag away.)
    pub fn start_network(&self, flag: Option<Network>, live: bool) -> Network {
        match flag {
            Some(network) => network,
            None if live => self.network,
            None => Network::Mainnet,
        }
    }

    /// The network of a LIVE start: `--network` when given, else `network` from kerf.toml - unless
    /// the desk was last switched to the other network in the header. Then the person may expect
    /// that one, and the start is refused: real orders never go to a network nobody named for it.
    pub fn live_start_network(&self, flag: Option<Network>) -> Result<Network, String> {
        if let Some(network) = flag {
            return Ok(network);
        }
        match self.last_network {
            Some(last) if last != self.network => Err(format!(
                "LIVE start refused: the desk was last switched to {last} in the header, but kerf.toml says network = \"{toml}\". Name the network for real orders: kerf run --live --network {last} (or --network {toml}), or change network in kerf.toml",
                toml = self.network
            )),
            _ => Ok(self.network),
        }
    }

    fn network_file(&self) -> PathBuf {
        self.path.with_file_name(NETWORK_FILE)
    }

    /// Remembers the network chosen in the desk for the next start, in `NETWORK_FILE` next to the
    /// config (kerf.toml itself is not touched). Nothing changes if it cannot be written.
    pub fn remember_network(&mut self, network: Network) -> Result<()> {
        let file = self.network_file();
        write_atomically(
            &file,
            format!(
                "{network}
"
            )
            .as_bytes(),
            false,
        )
        .map_err(|error| write_failure(&file, &error))?;
        self.last_network = Some(network);
        Ok(())
    }

    /// The saved accounts of a network, with the active one listed even if it was never named.
    pub fn accounts(&self, network: Network) -> Vec<SavedAccount> {
        let section = self.account(network);
        let mut list = section.accounts.clone();
        let active = section.account_address.trim();
        if !active.is_empty() && !list.iter().any(|a| a.address.eq_ignore_ascii_case(active)) {
            list.insert(
                0,
                SavedAccount {
                    name: "Main".into(),
                    address: active.to_string(),
                },
            );
        }
        list
    }

    /// Adds an account to the list, or renames it if the address is already saved.
    pub fn save_account(&mut self, network: Network, name: &str, address: &str) -> Result<()> {
        let address = Address::from_hex(address.trim())
            .map_err(|e| anyhow!("{e}"))?
            .to_hex();
        let name = name.trim();
        if name.is_empty() {
            bail!("give the account a name");
        }
        let mut list = self.accounts(network);
        match list
            .iter_mut()
            .find(|a| a.address.eq_ignore_ascii_case(&address))
        {
            Some(existing) => existing.name = name.to_string(),
            None => list.push(SavedAccount {
                name: name.to_string(),
                address: address.clone(),
            }),
        }
        let section = self.account_mut(network);
        section.accounts = list;
        if section.account_address.trim().is_empty() {
            section.account_address = address;
        }
        Ok(())
    }

    pub fn select_account(&mut self, network: Network, address: &str) -> Result<()> {
        let list = self.accounts(network);
        let chosen = list
            .iter()
            .find(|a| a.address.eq_ignore_ascii_case(address.trim()))
            .ok_or_else(|| anyhow!("{address} is not a saved account"))?
            .address
            .clone();
        let section = self.account_mut(network);
        section.accounts = list;
        section.account_address = chosen;
        Ok(())
    }

    /// The active account cannot be removed (select another first)
    pub fn remove_account(&mut self, network: Network, address: &str) -> Result<()> {
        if self
            .account(network)
            .account_address
            .eq_ignore_ascii_case(address.trim())
        {
            bail!("this is the active account: switch to another one before removing it");
        }
        let mut list = self.accounts(network);
        let before = list.len();
        list.retain(|a| !a.address.eq_ignore_ascii_case(address.trim()));
        if list.len() == before {
            bail!("{address} is not a saved account");
        }
        self.account_mut(network).accounts = list;
        Ok(())
    }

    pub fn account(&self, network: Network) -> &AccountSection {
        match network {
            Network::Mainnet => &self.mainnet,
            Network::Testnet => &self.testnet,
        }
    }

    pub fn account_mut(&mut self, network: Network) -> &mut AccountSection {
        match network {
            Network::Mainnet => &mut self.mainnet,
            Network::Testnet => &mut self.testnet,
        }
    }

    pub fn account_address(&self, network: Network) -> Option<Address> {
        let raw = self.account(network).account_address.trim();
        if raw.is_empty() {
            None
        } else {
            Address::from_hex(raw).ok()
        }
    }

    /// Where the agent key of a network lives. A key under the old default name
    /// (`agent-<network>.key`) keeps being used while the new default does not exist.
    pub fn agent_key_path(&self, network: Network) -> PathBuf {
        let configured = self.account(network).agent_key_file.trim().to_string();
        let file = if configured.is_empty() {
            default_agent_file(network)
        } else {
            configured
        };
        let in_dir = |name: &str| match self.path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.join(name),
            _ => PathBuf::from(name),
        };
        let path = in_dir(&file);
        if file == default_agent_file(network) && !path.exists() {
            let legacy = in_dir(&legacy_agent_file(network));
            if legacy.exists() {
                return legacy;
            }
        }
        path
    }

    /// The key stores of this config's folder.
    pub fn keystore(&self) -> Keystore {
        Keystore::new(&self.dir(), self.keystore.backend)
    }

    /// The key store kerf.toml names for a network's agent key (`None`: a key file, or none).
    pub fn agent_key_ref(&self, network: Network) -> Result<Option<KeyRef>> {
        let text = self.account(network).agent_key.trim();
        if text.is_empty() {
            return Ok(None);
        }
        KeyRef::parse(text)
            .map(Some)
            .map_err(|problem| anyhow!("agent_key under [{network}] in {}: {problem}. Make a new key (kerf agent-new --network {network} --force) and approve it again.", self.path.display()))
    }

    /// Where a network's agent key is, for people: the store's name, or the key file.
    pub fn agent_key_location(&self, network: Network) -> String {
        match self.agent_key_ref(network) {
            Ok(Some(key)) => key.place.describe().to_string(),
            Ok(None) => format!(
                "key file {} (not encrypted)",
                self.agent_key_path(network).display()
            ),
            Err(_) => "unreadable reference in kerf.toml".to_string(),
        }
    }

    /// The agent wallet of a network: `None` when it has no key yet. A key that is named but
    /// cannot be used is an error that says where it should be and the way out, and never
    /// repeats a byte of the key.
    pub fn load_agent(&self, network: Network) -> Result<Option<Wallet>> {
        let remedy = format!(
            "Make a new key (kerf agent-new --network {network} --force) and approve it again."
        );
        if let Some(key) = self.agent_key_ref(network)? {
            let secret = self.keystore().get(&key)?.ok_or_else(|| {
                anyhow!(
                    "the agent key kerf.toml names ({key}) is not in the {} any more. {remedy}",
                    key.place.describe()
                )
            })?;
            let digits = private_key_digits(&secret).map_err(|problem| {
                anyhow!(
                    "the agent key {key} in the {} {problem}. {remedy}",
                    key.place.describe()
                )
            })?;
            let wallet = Wallet::from_hex(digits).map_err(|_| {
                anyhow!(
                    "the agent key {key} in the {} is not a valid private key. {remedy}",
                    key.place.describe()
                )
            })?;
            return Ok(Some(wallet));
        }
        let path = self.agent_key_path(network);
        if !is_there(&path)? {
            return Ok(None);
        }
        let shown = path.display();
        let remedy = format!("Restore the file from a backup, or make a new key (kerf agent-new --network {network} --force) and approve it again.");
        let bytes = std::fs::read(&path).map_err(|error| {
            anyhow!("cannot read the agent key {shown}: {error}. Check agent_key_file under [{network}] in {} and the file's permissions.", self.path.display())
        })?;
        let text = String::from_utf8_lossy(&bytes);
        let digits = key_in_file(&text)
            .map_err(|problem| anyhow!("the agent key file {shown} {problem}. {remedy}"))?;
        // 64 hex digits that are no key: zero, or a number beyond the curve's order.
        let wallet = Wallet::from_hex(digits).map_err(|_| anyhow!("the agent key file {shown} holds 64 hex digits that are not a valid private key. {remedy}"))?;
        Ok(Some(wallet))
    }

    /// Generates a new agent wallet and keeps its key: in the key store (kerf.toml is saved with
    /// the reference) or, without one, in its key file. Refuses to replace an existing key unless
    /// `force` is set, because the old agent would silently stop working. A replaced key is
    /// removed from its store, or its file shredded, only by `forget_agent_key` once the new
    /// one is in use.
    pub fn create_agent(&mut self, network: Network, force: bool) -> Result<Wallet> {
        let Some(place) = self.keystore().target()? else {
            return self.create_agent_file(network, force);
        };
        let file = self.agent_key_path(network);
        let had = self.agent_key_ref(network).ok().flatten();
        if !force && (had.is_some() || is_there(&file)?) {
            bail!(
                "an agent key for {network} already exists ({}); use --force to replace it",
                self.agent_key_location(network)
            );
        }
        let wallet = Wallet::random();
        let id = keystore::agent_key_id(network, &wallet.address());
        let store = self.keystore();
        let secret = zeroize::Zeroizing::new(wallet.expose_private_key_hex());
        let key = store.put(place, &id, &secret)?;
        let before = std::mem::replace(&mut self.account_mut(network).agent_key, key.to_string());
        if let Err(error) = self.save() {
            self.account_mut(network).agent_key = before;
            let _ = store.delete(&key);
            return Err(error);
        }
        Ok(wallet)
    }

    /// Removes a key that is no longer named by kerf.toml: from its store, or a key file
    /// shredded. `previous`: what `agent_key` said before (see `create_agent`).
    pub fn forget_agent_key(&self, network: Network, previous: &str) -> Result<()> {
        if previous.trim().is_empty() {
            let file = self.agent_key_path(network);
            let ours = is_there(&file)? && !is_persons_file(&file);
            if self.agent_key_ref(network)?.is_some() && ours {
                keystore::shred(&file).map_err(|error| write_failure(&file, &error))?;
            }
            return Ok(());
        }
        let key = KeyRef::parse(previous)?;
        if self.account(network).agent_key.trim() == key.to_string() {
            return Ok(());
        }
        self.keystore().delete(&key)
    }

    /// Moves every agent key file into the key store (when there is one): the key is stored,
    /// read back, kerf.toml is saved naming it, and only then the file is shredded. Returns what
    /// was moved, for the person to hear; a step that fails leaves the file as it was.
    pub fn migrate_agent_keys(&mut self) -> Vec<String> {
        let mut notes = Vec::new();
        for network in [Network::Testnet, Network::Mainnet] {
            match self.migrate_agent_key(network) {
                Ok(Some(note)) => notes.push(note),
                Ok(None) => {}
                Err(error) => notes.push(format!(
                    "the {network} agent key stays in its file for now: {error:#}"
                )),
            }
        }
        notes
    }

    fn migrate_agent_key(&mut self, network: Network) -> Result<Option<String>> {
        if self.agent_key_ref(network).ok().flatten().is_some() {
            return Ok(None);
        }
        let file = self.agent_key_path(network);
        if !is_there(&file)? {
            return Ok(None);
        }
        let Some(place) = self.keystore().target()? else {
            return Ok(None);
        };
        if is_persons_file(&file) {
            return Ok(None);
        }
        let Some(wallet) = self.load_agent(network)? else {
            return Ok(None);
        };
        let id = keystore::agent_key_id(network, &wallet.address());
        let store = self.keystore();
        let secret = zeroize::Zeroizing::new(wallet.expose_private_key_hex());
        let key = store.put(place, &id, &secret)?;
        self.account_mut(network).agent_key = key.to_string();
        if let Err(error) = self.save() {
            self.account_mut(network).agent_key.clear();
            let _ = store.delete(&key);
            return Err(error);
        }
        let moved = format!(
            "the {network} agent key ({}) moved from {} into the {}; kerf.toml now names it as {key}",
            wallet.address().to_hex(),
            file.display(),
            place.describe()
        );
        Ok(Some(match keystore::shred(&file) {
            Ok(()) => moved,
            Err(error) => format!("{moved}, but the old file could not be removed ({error}): delete it by hand, it still holds the key in plain text"),
        }))
    }

    /// The agent key in a plain key file (no key store on this machine, or `backend = "file"`).
    fn create_agent_file(&self, network: Network, force: bool) -> Result<Wallet> {
        let path = self.agent_key_path(network);
        if is_persons_file(&path) {
            bail!("{} holds more than a key: KERF reads it and never writes over it. Point agent_key_file under [{network}] in {} at another file, then make the new key.", path.display(), self.path.display());
        }
        let wallet = Wallet::random();
        if force {
            write_secret(&path, &wallet.expose_private_key_hex())?;
        } else {
            // Created only if absent, in one step: two calls at once (a double click, the UI and
            // `agent-new` together) can never both "create" a key, the second replacing the first.
            match create_secret(&path, &wallet.expose_private_key_hex()) {
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(anyhow!(
                        "{} already exists (use --force to replace it)",
                        path.display()
                    ))
                }
                written => written.map_err(|error| write_failure(&path, &error))?,
            }
        }
        Ok(wallet)
    }

    /// Folder of the config file (`.` when the path has none)
    pub fn dir(&self) -> PathBuf {
        match self.path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
            _ => PathBuf::from("."),
        }
    }

    pub fn ext_token_path(&self) -> PathBuf {
        self.dir().join(EXT_TOKEN_FILE)
    }

    pub fn ext_read_token_path(&self) -> PathBuf {
        self.dir().join(EXT_READ_TOKEN_FILE)
    }

    fn load_token_file(path: &Path) -> Option<String> {
        let text = std::fs::read_to_string(path).ok()?;
        let token = text.trim().to_string();
        (token.len() >= 32 && token.chars().all(|c| c.is_ascii_hexdigit())).then_some(token)
    }

    pub fn load_ext_token(&self) -> Option<String> {
        Self::load_token_file(&self.ext_token_path())
    }

    pub fn load_ext_read_token(&self) -> Option<String> {
        Self::load_token_file(&self.ext_read_token_path())
    }

    pub fn hook_secret_path(&self) -> PathBuf {
        self.dir().join(HOOK_SECRET_FILE)
    }

    pub fn load_hook_secret(&self) -> Option<String> {
        Self::load_token_file(&self.hook_secret_path())
    }

    /// New random 256-bit webhook secret; requests signed with the old one are refused at once
    pub fn rotate_hook_secret(&self) -> Result<String> {
        let secret = hl_core::random_hex(32);
        write_secret(&self.hook_secret_path(), &secret)?;
        Ok(secret)
    }

    /// New random 256-bit trade token; the old one stops working at once
    pub fn rotate_ext_token(&self) -> Result<String> {
        let token = hl_core::random_hex(32);
        write_secret(&self.ext_token_path(), &token)?;
        Ok(token)
    }

    /// New random 256-bit read-only token; the old one stops working at once
    pub fn rotate_ext_read_token(&self) -> Result<String> {
        let token = hl_core::random_hex(32);
        write_secret(&self.ext_read_token_path(), &token)?;
        Ok(token)
    }

    pub fn ui_secret_path(&self, port: u16) -> PathBuf {
        self.dir().join(ui_secret_file(port))
    }

    pub fn write_ui_secret(&self, port: u16, secret: &str) -> Result<()> {
        write_secret(&self.ui_secret_path(port), secret)
    }

    pub fn load_ui_secret(&self, port: u16) -> Option<String> {
        Self::load_token_file(&self.ui_secret_path(port))
    }

    /// Removes the stored secret of the desk on `port` at exit, if it is still this desk's (a desk
    /// started on the same port since, after this one lost it, may have stored its own).
    pub fn remove_ui_secret(&self, port: u16, secret: &str) {
        if self.load_ui_secret(port).as_deref() == Some(secret) {
            let _ = std::fs::remove_file(self.ui_secret_path(port));
        }
    }

    /// The builder in force. A release build always uses the compiled-in address and the
    /// published schedule; `[builder]` in kerf.toml is honored by developer builds only.
    pub fn builder_config(&self) -> BuilderConfig {
        #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
        if let Some(custom) = self.custom_builder() {
            return custom;
        }
        if !BUILDER_OVERRIDE_ALLOWED && self.builder_overridden() {
            tracing::warn!("[builder] in kerf.toml is ignored: release builds use the published builder address and fee");
        }
        compiled_builder()
    }

    pub fn builder_overridden(&self) -> bool {
        !self.builder.address.trim().is_empty()
            || self.builder.growth_fee_tenths_bps != GROWTH_FEE_TENTHS_BPS
            || self.builder.standard_fee_tenths_bps != STANDARD_FEE_TENTHS_BPS
    }

    #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
    fn custom_builder(&self) -> Option<BuilderConfig> {
        if !self.builder_overridden() {
            return None;
        }
        let configured = self.builder.address.trim();
        let raw = if configured.is_empty() {
            DEFAULT_BUILDER_ADDRESS.trim()
        } else {
            configured
        };
        let (growth, standard) = (
            self.builder.growth_fee_tenths_bps,
            self.builder.standard_fee_tenths_bps,
        );
        match Address::from_hex(raw)
            .map_err(|e| e.to_string())
            .and_then(|a| BuilderConfig::with_rates(a, growth, standard).map_err(|e| e.to_string()))
        {
            Ok(config) => Some(config),
            Err(error) => {
                tracing::warn!("invalid [builder] section in kerf.toml ({error}); using the compiled-in builder");
                None
            }
        }
    }
}

/// The compiled-in builder with the published schedule. Release builds always have an address
/// (they do not compile without one).
fn compiled_builder() -> BuilderConfig {
    match Address::from_hex(DEFAULT_BUILDER_ADDRESS.trim()) {
        Ok(address) => BuilderConfig::new(address),
        #[cfg(any(
            debug_assertions,
            feature = "dev-allow-empty-builder",
            feature = "dev-custom-builder"
        ))]
        Err(_) => BuilderConfig::disabled(),
        #[cfg(not(any(
            debug_assertions,
            feature = "dev-allow-empty-builder",
            feature = "dev-custom-builder"
        )))]
        Err(_) => unreachable!("release builds are compiled with a valid DEFAULT_BUILDER_ADDRESS"),
    }
}

/// Writes (or replaces) a secret: readable by the current user only, and atomically.
fn write_secret(path: &Path, secret: &str) -> Result<()> {
    write_atomically(path, secret.as_bytes(), true).map_err(|error| write_failure(path, &error))
}

/// Puts a secret file back as it was before it was replaced or created (a switch whose new core
/// could not start): `previous` byte for byte, owner-only and atomically, or no file at all.
pub fn put_secret_back(path: &Path, previous: Option<&[u8]>) -> Result<()> {
    match previous {
        Some(bytes) => write_atomically(path, bytes, true).map_err(|error| write_failure(path, &error)),
        None => match std::fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(anyhow!("cannot remove {}: {error}. Close the program that has the file open, then try again.", path.display())),
            _ => Ok(()),
        },
    }
}

/// Creates a secret file that must not exist yet (`AlreadyExists` otherwise), owner-only.
fn create_secret(path: &Path, secret: &str) -> std::io::Result<()> {
    let mut file = create_new_file(path, true)?;
    let written = file
        .write_all(secret.as_bytes())
        .and_then(|()| file.sync_all());
    if written.is_err() {
        drop(file);
        let _ = std::fs::remove_file(path);
    }
    written
}

/// The line of a kerf.toml that names the version it was saved by.
const SAVED_BY: &str = concat!("# Saved by KERF ", env!("CARGO_PKG_VERSION"));

/// Before this version writes over a kerf.toml of another one (or one nobody's version is named in), the file is copied to
/// `kerf.toml.before-<this version>`: an older KERF may not read what a newer one saves (1.2.3 does not know
/// `max_order_usd = "none"`), and with the copy a person can go back. Once a version: a copy that is there is the file
/// from before the update and stays. A copy that cannot be made does not hold the save.
fn keep_file_of_another_version(path: &Path) {
    let Ok(was) = std::fs::read(path) else {
        return; // no file yet
    };
    if String::from_utf8_lossy(&was)
        .lines()
        .any(|line| line.trim_end() == SAVED_BY)
    {
        return;
    }
    let mut name = path.as_os_str().to_os_string();
    name.push(concat!(".before-", env!("CARGO_PKG_VERSION")));
    let copy = PathBuf::from(name);
    if copy.exists() {
        return;
    }
    match write_atomically(&copy, &was, false) {
        Ok(()) => tracing::info!(
            "the settings of the version before are kept in {}",
            copy.display()
        ),
        Err(error) => tracing::warn!(
            "{}: no copy of the settings of the version before ({error})",
            copy.display()
        ),
    }
}

/// Writes `bytes` to a new file next to `path` and renames it over `path`: a reader sees the old
/// content or the new one, never a part of either, and a crash leaves the old file whole.
/// `secret`: the new file is made owner-only before anything is written to it.
pub(crate) fn write_atomically(path: &Path, bytes: &[u8], secret: bool) -> std::io::Result<()> {
    let temp = write_beside(path, bytes, secret)?;
    let result = rename_over(&temp, path);
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// The first half of [`write_atomically`]: the new file, whole and on the disk, next to `path`. Its name is
/// `.<name>.<random>.tmp`; the caller moves it over `path` or removes it.
pub(crate) fn write_beside(path: &Path, bytes: &[u8], secret: bool) -> std::io::Result<PathBuf> {
    let dir = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "kerf".into());
    let temp = dir.join(format!(".{name}.{}.tmp", hl_core::random_hex(4)));
    let result = (|| {
        let mut file = create_new_file(&temp, secret)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    match result {
        Ok(()) => Ok(temp),
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            Err(error)
        }
    }
}

/// Creates a file that must not exist yet. A secret one is owner-only from the start: mode 0600 on
/// Unix; on Windows a protected ACL with the current user alone, so the folder's entries (a second
/// drive grants "Authenticated Users: Modify" by default) are not inherited. Windows checks access
/// when a file is opened, never later, so the new file is also opened without sharing: until the
/// ACL is in place and the handle is closed, no other process can open it (and keep a handle
/// granted by the folder's entries).
fn create_new_file(path: &Path, secret: bool) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    if secret {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = options.open(path)?;
    #[cfg(windows)]
    if secret {
        // A volume that keeps no access lists (FAT32, exFAT) or refuses this one (some network
        // shares): the secret is still written, under the folder's permissions, and said so.
        if let Err(error) = restrict_to_current_user(path) {
            tracing::warn!(
                "{}: could not make it readable by this account only ({error}); the folder's permissions apply to it",
                path.display()
            );
        }
    }
    Ok(file)
}

/// `ERROR_SHARING_VIOLATION`: another process has the file open in a way that excludes ours (a
/// virus scanner or a sync client reading a file that was just written).
const ERROR_SHARING_VIOLATION: i32 = 32;

/// Whether `error` means "another program holds the file right now" rather than a lasting problem.
fn is_held(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
        || error.raw_os_error() == Some(ERROR_SHARING_VIOLATION)
}

/// `rename` over an existing file, retried for a moment: a virus scanner, an indexer or a sync
/// client that opened the target (access denied) or the new file (sharing violation) an instant ago
/// makes Windows refuse the replacement.
fn rename_over(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempts = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(error) if is_held(&error) && attempts < 20 => {
                attempts += 1;
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            done => return done,
        }
    }
}

/// Rewrites an existing file in place: the new bytes over the old ones, then the file cut to their
/// length - never truncated first, so a failure part-way leaves old and new bytes mixed, not an
/// empty file (which would load, silently, as defaults).
fn write_in_place(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).open(path)?;
    file.write_all(bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()
}

/// The 64 hex digits of a private key as a file or a person gives it (with or without `0x`,
/// blanks or a byte-order mark around it), or what is wrong with the text, in words that repeat
/// none of it. The length is checked here because the key library is lenient about it: it takes
/// 24 to 31 bytes as well and pads them, so a key cut short would load as another wallet.
pub(crate) fn private_key_digits(text: &str) -> Result<&str, String> {
    let key = text.trim().trim_start_matches('\u{feff}').trim();
    let digits = key
        .strip_prefix("0x")
        .or_else(|| key.strip_prefix("0X"))
        .unwrap_or(key);
    if digits.is_empty() {
        Err("is empty".to_string())
    } else if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        Err("is not a private key: it must hold 64 hex digits and nothing else".to_string())
    } else if digits.len() != 64 {
        Err(format!(
            "holds {} hex digits where a private key has 64",
            digits.len()
        ))
    } else {
        Ok(digits)
    }
}

/// The key of a key file: the 64 hex digits and nothing else, or, when `agent_key_file` points at
/// a file that says more (the agent's address on the line above it), the one word in it that is 64
/// hex digits. Two such words, or none, are refused in the strict reading's words: KERF does not
/// guess which of them is the key.
fn key_in_file(text: &str) -> Result<&str, String> {
    private_key_digits(text).or_else(|problem| {
        let mut keys = text
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter_map(|word| private_key_digits(word).ok());
        match (keys.next(), keys.next()) {
            (Some(key), None) => Ok(key),
            _ => Err(problem),
        }
    })
}

/// A person's own file with the key among other words (`key_in_file`): KERF reads it where it is
/// and never moves, shreds or writes over it.
fn is_persons_file(path: &Path) -> bool {
    std::fs::read(path).is_ok_and(|bytes| {
        let text = String::from_utf8_lossy(&bytes);
        private_key_digits(&text).is_err() && key_in_file(&text).is_ok()
    })
}

/// Whether a file is there. A path that cannot even be looked at (no right to read its folder, a
/// drive that went away) is an error, not "no file": taking it for a first start would run the
/// desk on the defaults next to a config it never read.
fn is_there(path: &Path) -> Result<bool> {
    path.try_exists()
        .map_err(|error| anyhow!("cannot look for {}: {error}. Check that the folder can be read (its permissions, the drive), then start KERF again.", path.display()))
}

/// Why a file could not be written, and what to do about it.
fn write_failure(path: &Path, error: &std::io::Error) -> anyhow::Error {
    let folder = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    };
    if error.kind() == std::io::ErrorKind::NotFound && !folder.is_dir() {
        return anyhow!("cannot write {}: the folder {} does not exist. Create it, or pass --config with a path in an existing folder.", path.display(), folder.display());
    }
    anyhow!("cannot write {}: {error}. Check that the folder is writable and that no other program has the file open.", path.display())
}

/// A TOML error as one sentence: the file, the line and column, the key on that line and its
/// table when they can be told, the parser's reason, and what to do. The line itself is not
/// repeated (the parser's own report prints it): a config never holds a secret, but a value
/// pasted into the wrong file might be one.
fn describe_toml_error(file: &Path, text: &str, error: &toml::de::Error) -> String {
    let reason: Vec<&str> = error
        .message()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let reason: String = reason.join(", ").chars().take(200).collect();
    let place = error
        .span()
        .and_then(|span| text.get(..span.start))
        .map(|before| {
            let line = before.matches('\n').count() + 1;
            let column = before
                .rsplit('\n')
                .next()
                .map_or(0, |start| start.chars().count())
                + 1;
            let name = |candidate: &str| {
                let candidate = candidate.trim();
                (!candidate.is_empty()
                    && candidate
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
                .then(|| candidate.to_string())
            };
            let key = text
                .lines()
                .nth(line - 1)
                .and_then(|l| l.split_once('='))
                .and_then(|(key, _)| name(key));
            let table = text
                .lines()
                .take(line - 1)
                .filter_map(|l| {
                    name(
                        l.trim()
                            .strip_prefix('[')?
                            .strip_suffix(']')?
                            .trim_matches(['[', ']']),
                    )
                })
                .last();
            let what = match (key, table) {
                (Some(key), Some(table)) => format!(" ({key} in [{table}])"),
                (Some(key), None) => format!(" ({key})"),
                _ => String::new(),
            };
            format!(", line {line}, column {column}{what}")
        });
    format!(
        "{}{}: {reason}. Fix that line and start KERF again, or rename the file and KERF starts from the defaults.",
        file.display(),
        place.unwrap_or_default()
    )
}

/// The line (from 1) of `key = ...` inside `[table]`, for a value that parses but cannot be used
/// with the others.
fn key_line(text: &str, table: &str, key: &str) -> Option<usize> {
    let mut current = String::new();
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if let Some(header) = line.strip_prefix('[').and_then(|l| l.split(']').next()) {
            current = header.trim_matches(['[', ' ']).to_string();
        } else if current == table
            && line
                .split_once('=')
                .is_some_and(|(name, _)| name.trim() == key)
        {
            return Some(index + 1);
        }
    }
    None
}

/// Makes an existing file readable by the current account only (the log, which may carry the
/// desk's sign-in address). It logs nothing: the logger itself calls it.
#[cfg(windows)]
pub(crate) fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    restrict_to_current_user(path)
}

/// Makes an existing file readable by the current account only (mode 0600).
#[cfg(unix)]
pub(crate) fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(any(windows, unix)))]
pub(crate) fn restrict_to_owner(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Replaces the file's ACL with one protected entry: full control for the current user. (A file
/// system without access lists answers ERROR_INVALID_FUNCTION or ERROR_NOT_SUPPORTED; the caller
/// decides what that means.)
#[cfg(windows)]
fn restrict_to_current_user(path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::Authorization::{SetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        AddAccessAllowedAce, GetLengthSid, GetTokenInformation, InitializeAcl, TokenUser,
        ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

    // SAFETY: plain Win32 calls. Every buffer is allocated here with the size the API asked for
    // (u64-aligned), outlives the calls that use it, and the token handle is closed once read.
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut needed = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        let mut user = vec![0u64; (needed as usize).div_ceil(8).max(1)];
        let read = GetTokenInformation(
            token,
            TokenUser,
            user.as_mut_ptr().cast(),
            needed,
            &mut needed,
        );
        let read_error = std::io::Error::last_os_error();
        CloseHandle(token);
        if read == 0 {
            return Err(read_error);
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let size = std::mem::size_of::<ACL>() + std::mem::size_of::<ACCESS_ALLOWED_ACE>()
            - std::mem::size_of::<u32>()
            + GetLengthSid(sid) as usize;
        let mut acl_buffer = vec![0u64; size.div_ceil(8)];
        let acl = acl_buffer.as_mut_ptr().cast::<ACL>();
        if InitializeAcl(acl, size as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, sid) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let status = SetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl,
            std::ptr::null(),
        );
        match status {
            0 => Ok(()),
            code => Err(std::io::Error::from_raw_os_error(code as i32)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_api_defaults_and_token_files() {
        let config = Config::default();
        assert!(
            !config.extensions.enabled,
            "the automation API is off until switched on"
        );
        assert_eq!(config.extensions.max_order_usd, DEFAULT_EXT_MAX_ORDER_USD);
        let parsed: Config = toml::from_str("[extensions]\nenabled = true\n").unwrap();
        assert!(parsed.extensions.enabled);
        assert_eq!(
            parsed.extensions.max_order_usd, OLDER_EXT_MAX_ORDER_USD,
            "a file without the line keeps the cap it had up to 1.2.3"
        );
        let bare: Config = toml::from_str("open_browser = false\n").unwrap();
        assert_eq!(
            bare.extensions.max_order_usd, OLDER_EXT_MAX_ORDER_USD,
            "and one without the section"
        );
        // a new config has no cap, writes it as the word, and reads the word back; 0 stays a refusal of all
        let written = toml::to_string(&config).unwrap();
        assert!(written.contains("max_order_usd = \"none\""), "{written}");
        let back: Config = toml::from_str(&written).unwrap();
        assert_eq!(back.extensions.max_order_usd, f64::INFINITY);
        let zero: Config = toml::from_str("[extensions]\nmax_order_usd = 0\n").unwrap();
        assert_eq!(zero.extensions.max_order_usd, 0.0);
        let word: Config = toml::from_str("[extensions]\nmax_order_usd = \"None\"\n").unwrap();
        assert!(word.validate().is_ok());
        assert!(toml::from_str::<Config>("[extensions]\nmax_order_usd = \"lots\"\n").is_err());
        // Tokens never go into kerf.toml.
        let dir = std::env::temp_dir().join(format!("kerf-token-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        assert_eq!(config.load_ext_token(), None);
        let token = config.rotate_ext_token().unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(config.load_ext_token().as_deref(), Some(token.as_str()));
        assert_ne!(
            config.rotate_ext_token().unwrap(),
            token,
            "rotation replaces it"
        );
        assert!(!toml::to_string(&config).unwrap().contains(&token));
        // The read-only token is a separate secret in its own file.
        assert_eq!(config.load_ext_read_token(), None);
        let read = config.rotate_ext_read_token().unwrap();
        assert_eq!(read.len(), 64);
        assert_ne!(Some(read.clone()), config.load_ext_token());
        assert_eq!(config.load_ext_read_token().as_deref(), Some(read.as_str()));
        assert!(!toml::to_string(&config).unwrap().contains(&read));
        let _ = std::fs::remove_dir_all(&dir);
        // Allowed markets: empty = all, otherwise case-insensitive exact names.
        let mut section = ExtensionsSection::default();
        assert!(section.coin_allowed("xyz:NVDA"));
        section.allowed_coins = vec!["BTC".into(), "xyz:NVDA".into()];
        assert!(section.coin_allowed("btc") && section.coin_allowed("XYZ:nvda"));
        assert!(!section.coin_allowed("ETH") && !section.coin_allowed("xyz:NVDA2"));
    }

    #[test]
    fn defaults_are_safe() {
        let config = Config::default();
        assert_eq!(config.network, Network::Testnet);
        assert_eq!(config.exec_mode, ExecMode::Paper);
        assert!(!config.allow_mainnet_live);
        assert!(
            config.bind.starts_with("127.0.0.1"),
            "must only listen on loopback"
        );
        // Active exactly when the build carries the publisher's address.
        assert_eq!(
            config.builder_config().is_active(),
            !DEFAULT_BUILDER_ADDRESS.is_empty()
        );
    }

    /// 1.2.3 does not read what 1.3.0 saves (`max_order_usd = "none"`): the first save over its file keeps a copy, byte for
    /// byte, and no later save touches it.
    #[test]
    fn the_first_save_keeps_the_file_of_the_version_before() {
        let dir = std::env::temp_dir().join(format!("kerf-before-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("kerf.toml");
        let kept = dir.join(concat!("kerf.toml.before-", env!("CARGO_PKG_VERSION")));
        let old = "# KERF configuration. No secrets live in this file\nnetwork = \"mainnet\"\n\n[extensions]\nmax_order_usd = 5000.0\n";
        std::fs::write(&file, old).unwrap();
        let mut config = Config::load(&file).unwrap();
        assert!(!kept.exists(), "reading keeps nothing");
        config.extensions.max_order_usd = f64::INFINITY;
        config.save().unwrap();
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), old);
        assert!(std::fs::read_to_string(&file).unwrap().contains(SAVED_BY));
        // the next saves, and a file whose first lines a person took away, leave the copy as it is
        config.save().unwrap();
        std::fs::write(&file, "network = \"mainnet\"\n").unwrap();
        Config::load(&file).unwrap().save().unwrap();
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), old);
        // a first start has nothing to keep
        std::fs::remove_file(&kept).unwrap();
        std::fs::remove_file(&file).unwrap();
        config.save().unwrap();
        config.save().unwrap();
        assert!(!kept.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn roundtrips_through_toml_without_secrets() {
        let mut config = Config::default();
        config.builder.address = "0x8c967E73E7B15087c42A10D344cFf4c96D877f1D".into();
        config.testnet.account_address = "0x00000000000000000000000000000000000000aa".into();
        let text = toml::to_string_pretty(&config).unwrap();
        assert!(!text.to_lowercase().contains("private"));
        let parsed: Config = toml::from_str(&text).unwrap();
        let builder = parsed.builder_config();
        assert_eq!(builder.tenths_bps_for(hl_core::builder::FeeTier::Growth), 2);
        assert_eq!(
            builder.tenths_bps_for(hl_core::builder::FeeTier::Standard),
            5
        );
        assert_eq!(builder.max_fee_rate_string(), "0.005%");
        // Developer builds honor the address in kerf.toml; release builds use the compiled-in one.
        assert_eq!(
            builder.is_active(),
            BUILDER_OVERRIDE_ALLOWED || !DEFAULT_BUILDER_ADDRESS.is_empty()
        );
        assert_eq!(
            parsed.account_address(Network::Testnet).unwrap().to_hex(),
            "0x00000000000000000000000000000000000000aa"
        );
        assert!(parsed.account_address(Network::Mainnet).is_none());
    }

    #[test]
    fn partial_config_falls_back_to_defaults() {
        let parsed: Config =
            toml::from_str("network = \"mainnet\"\n[builder]\nstandard_fee_tenths_bps = 3\n")
                .unwrap();
        assert_eq!(parsed.network, Network::Mainnet);
        assert_eq!(parsed.builder.standard_fee_tenths_bps, 3);
        assert_eq!(parsed.builder.growth_fee_tenths_bps, 2);
        assert_eq!(parsed.bind, "127.0.0.1:8787");
        assert_eq!(parsed.guard.oracle_trip_pct, 1.0);
    }

    #[test]
    fn builder_address_checks_and_dev_only_override() {
        assert!(is_valid_builder_address(
            "0x8c967E73E7B15087c42A10D344cFf4c96D877f1D"
        ));
        assert!(!is_valid_builder_address(""));
        assert!(
            !is_valid_builder_address("0x8c967E73E7B15087c42A10D344cFf4c96D877f1"),
            "41 hex digits"
        );
        assert!(
            !is_valid_builder_address("8c967E73E7B15087c42A10D344cFf4c96D877f1Dab"),
            "no 0x"
        );
        assert!(
            !is_valid_builder_address("0x8c967E73E7B15087c42A10D344cFf4c96D877fZZ"),
            "not hex"
        );
        assert!(
            !is_valid_builder_address("0x0000000000000000000000000000000000000000"),
            "the zero address receives nothing"
        );
        assert!(is_valid_builder_address(
            "0x0000000000000000000000000000000000000001"
        ));
        // The source tree ships without an address (a developer build); a publisher's tree has a
        // valid one - never anything in between.
        assert!(
            DEFAULT_BUILDER_ADDRESS.is_empty() || is_valid_builder_address(DEFAULT_BUILDER_ADDRESS)
        );
        assert_eq!(
            BUILDER_OVERRIDE_ALLOWED,
            cfg!(any(debug_assertions, feature = "dev-custom-builder"))
        );
        let mut config = Config::default();
        assert!(!config.builder_overridden());
        config.builder.standard_fee_tenths_bps = 3;
        assert!(config.builder_overridden());
        // A release build ignores the override: published schedule, compiled-in address.
        if !BUILDER_OVERRIDE_ALLOWED {
            let builder = config.builder_config();
            assert_eq!(
                builder.tenths_bps_for(hl_core::builder::FeeTier::Standard),
                STANDARD_FEE_TENTHS_BPS
            );
            assert_eq!(
                builder.tenths_bps_for(hl_core::builder::FeeTier::Growth),
                GROWTH_FEE_TENTHS_BPS
            );
        }
    }

    /// The release check with an explicit expectation (`KERF_BUILDER_ADDRESS`): it can only make
    /// the check stricter. A committed address is refused when the builder expected none, the
    /// zero address or another one, and the expectation can never stand in for a missing address.
    #[test]
    fn release_gate_with_expected_address() {
        let ours = "0x8c967E73E7B15087c42A10D344cFf4c96D877f1D";
        assert!(release_gate(ours, None));
        assert!(release_gate(ours, Some(ours)));
        assert!(
            release_gate(ours, Some(&ours.to_lowercase())),
            "hex case does not matter"
        );
        assert!(
            !release_gate(ours, Some("")),
            "the negative test of CI: an empty expectation"
        );
        assert!(!release_gate(
            ours,
            Some("0x0000000000000000000000000000000000000000")
        ));
        assert!(
            !release_gate(ours, Some("0x00000000000000000000000000000000000000b1")),
            "another address"
        );
        assert!(!release_gate(ours, Some("none")));
        assert!(!release_gate("", None));
        assert!(
            !release_gate("", Some(ours)),
            "an expectation does not replace the address"
        );
        assert!(!release_gate(
            "0x0000000000000000000000000000000000000000",
            None
        ));
        // This build: whatever was expected of it is what it carries.
        if let Some(expected) = EXPECTED_BUILDER_ADDRESS {
            assert!(
                cfg!(any(debug_assertions, feature = "dev-allow-empty-builder"))
                    || same_address(DEFAULT_BUILDER_ADDRESS, expected)
            );
        }
    }

    /// The published tree: a valid builder address and the public repository, as the release
    /// workflow and the build scripts check them.
    #[test]
    fn published_tree_carries_address_and_repo() {
        assert!(
            is_valid_builder_address(DEFAULT_BUILDER_ADDRESS),
            "{DEFAULT_BUILDER_ADDRESS}"
        );
        assert_eq!(REPO_URL, "https://github.com/kerfdesk/kerf");
        assert_eq!(
            Address::from_hex(DEFAULT_BUILDER_ADDRESS).unwrap().to_hex(),
            DEFAULT_BUILDER_ADDRESS.to_lowercase()
        );
    }

    /// The workflows and build scripts read the address and the repository out of this file with
    /// a line pattern, and prove the refusal with `KERF_BUILDER_ADDRESS`: the lines must keep the
    /// shape they look for, and none of them may go back to assuming a tree without an address.
    #[test]
    fn build_scripts_gate_the_committed_address() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let read = |path: &str| {
            std::fs::read_to_string(root.join(path))
                .unwrap_or_else(|e| panic!("{path}: {e}"))
                .replace("\r\n", "\n")
        };
        let source = read("crates/kerf/src/config.rs");
        let address_line =
            format!("\npub const DEFAULT_BUILDER_ADDRESS: &str = \"{DEFAULT_BUILDER_ADDRESS}\";\n");
        let repo_line = format!("\npub const REPO_URL: &str = \"{REPO_URL}\";\n");
        assert!(
            source.contains(&address_line),
            "the scripts look for this exact line shape"
        );
        assert!(source.contains(&repo_line));
        for script in [
            ".github/workflows/ci.yml",
            ".github/workflows/release.yml",
            "scripts/build.ps1",
            "scripts/build.sh",
        ] {
            let text = read(script);
            assert!(
                text.contains("pub const DEFAULT_BUILDER_ADDRESS: &str = "),
                "{script} reads the address"
            );
            assert!(text.contains(REPO_URL), "{script} checks the repository");
            assert!(
                text.contains("build-info"),
                "{script} asks the binary what it carries"
            );
            assert!(
                !text.contains("ships without DEFAULT_BUILDER_ADDRESS"),
                "{script} still assumes a tree without an address"
            );
        }
        for script in [
            ".github/workflows/ci.yml",
            "scripts/build.ps1",
            "scripts/build.sh",
        ] {
            let text = read(script);
            assert!(
                text.contains("KERF_BUILDER_ADDRESS"),
                "{script}: the refusal is proven with an explicit expectation"
            );
            assert!(
                text.contains("0x0000000000000000000000000000000000000000"),
                "{script}: the zero address is one of the refused cases"
            );
            assert!(
                text.contains("set DEFAULT_BUILDER_ADDRESS"),
                "{script}: the compiler's own message is what counts as the refusal"
            );
        }
        // The release workflow builds what it ships: no cargo features, no expectation to tune.
        let release = read(".github/workflows/release.yml");
        let commands: Vec<&str> = release
            .lines()
            .filter(|line| !line.trim_start().starts_with('#') && line.contains("cargo "))
            .collect();
        assert!(
            !commands.is_empty() && commands.iter().all(|line| !line.contains("--features")),
            "{commands:?}"
        );
        assert!(!release.contains("KERF_BUILDER_ADDRESS"));
        // the one feature a release names: the Linux TLS backend (rustls, no system OpenSSL), in the matrix, once; never a dev-* one
        let named: Vec<&str> = release
            .lines()
            .filter(|line| !line.trim_start().starts_with('#') && line.contains("--features"))
            .filter(|line| !line.contains("grep -E"))
            .collect();
        assert_eq!(
            named,
            vec!["            cargo_args: \"--no-default-features --features rustls\""],
            "{named:?}"
        );
        assert!(!release.contains("--features dev-"));
    }

    /// A desk start on a kerf.toml that cannot be used: the file is set aside, never lost, the desk
    /// starts in paper on the defaults, and the note says which line and where the file went. A
    /// file a newer KERF wrote is read, never written over, and keeps LIVE off.
    #[test]
    fn desk_start_sets_a_damaged_config_aside() {
        let dir = temp_dir("quarantine");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        std::fs::write(&path, "network = \"mainnet\"\nbind = 8787\n").unwrap();
        let (config, note) = Config::load_for_desk(&path).unwrap();
        let note = note.expect("the person is told");
        assert!(
            note.contains("line 2, column 8 (bind)") && note.contains(".bad-"),
            "{note}"
        );
        assert_eq!(config.exec_mode, ExecMode::Paper);
        assert_eq!(config.network, Network::Testnet, "the defaults");
        assert_eq!(config.path, path);
        assert!(!path.exists());
        let aside: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("kerf.toml.bad-")
            })
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(
            std::fs::read_to_string(aside[0].path()).unwrap(),
            "network = \"mainnet\"\nbind = 8787\n"
        );
        // a good file starts as always, and is stamped with its version when saved
        std::fs::write(&path, "network = \"mainnet\"\n").unwrap();
        let (config, note) = Config::load_for_desk(&path).unwrap();
        assert!(note.is_none());
        assert_eq!(config.schema_version, crate::schema::CONFIG);
        config.save().unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("schema_version = 1"));
        // a newer one
        std::fs::write(&path, "schema_version = 4\nnetwork = \"mainnet\"\n").unwrap();
        let (config, note) = Config::load_for_desk(&path).unwrap();
        assert_eq!(config.newer_schema, Some(4));
        assert_eq!(
            config.network,
            Network::Mainnet,
            "read as far as it is understood"
        );
        assert!(note.unwrap().contains("newer KERF"));
        let error = config.save().unwrap_err().to_string();
        assert!(error.contains("not written over"), "{error}");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "schema_version = 4\nnetwork = \"mainnet\"\n"
        );
        // `load` itself still refuses a damaged file, with the line and the key
        std::fs::write(&path, "bind = = 3\n").unwrap();
        assert!(Config::load(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
    /// A config in its own folder whose new keys go to `backend`.
    fn keyed_config(tag: &str, backend: Backend) -> (PathBuf, Config) {
        let dir = temp_dir(tag);
        let mut config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        config.keystore.backend = backend;
        (dir, config)
    }

    /// A key file of an older version moves into the store: kerf.toml names it, the file is
    /// gone, the desk signs with the same wallet, and nothing of the key is in kerf.toml or in
    /// what the person is told. A second start has nothing left to move.
    #[test]
    fn key_file_moves_into_the_store() {
        for backend in [Backend::Memory, Backend::Vault] {
            crate::keystore::set_test_vault_password(Some("migration test password"));
            let tag = format!("migrate-{backend:?}");
            let (dir, mut config) = keyed_config(&tag, backend);
            let legacy = Wallet::random();
            let file = dir.join("agent-testnet.key");
            std::fs::write(&file, legacy.expose_private_key_hex()).unwrap();
            config.save().unwrap();
            let notes = config.migrate_agent_keys();
            assert_eq!(notes.len(), 1, "{notes:?}");
            let secret = legacy.expose_private_key_hex();
            assert!(
                notes[0].contains("moved") && !notes[0].contains(&secret),
                "{}",
                notes[0]
            );
            assert!(!file.exists(), "{backend:?}: the plain file is shredded");
            let on_disk = std::fs::read_to_string(&config.path).unwrap();
            assert!(!on_disk.contains(&secret));
            let reloaded = Config::load(&config.path).unwrap();
            let reference = reloaded.testnet.agent_key.clone();
            assert!(
                reference.starts_with(if backend == Backend::Vault {
                    "vault:"
                } else {
                    "memory:"
                }),
                "{reference}"
            );
            let mut reloaded = reloaded;
            reloaded.keystore.backend = backend;
            assert_eq!(
                reloaded
                    .load_agent(Network::Testnet)
                    .unwrap()
                    .map(|w| w.address()),
                Some(legacy.address())
            );
            assert!(
                reloaded.migrate_agent_keys().is_empty(),
                "nothing left to move"
            );
            assert!(reloaded.load_agent(Network::Mainnet).unwrap().is_none());
            crate::keystore::set_test_vault_password(None);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Without a store (the vault chosen, no master password) the key stays in its file and the
    /// person hears why; the desk still loads it.
    #[test]
    fn key_file_stays_when_no_store_takes_it() {
        crate::keystore::set_test_vault_password(None);
        let (dir, mut config) = keyed_config("migrate-none", Backend::Vault);
        let legacy = Wallet::random();
        let file = config.agent_key_path(Network::Mainnet);
        std::fs::write(&file, legacy.expose_private_key_hex()).unwrap();
        let notes = config.migrate_agent_keys();
        assert_eq!(notes.len(), 1);
        assert!(notes[0].contains("stays in its file") && notes[0].contains("KERF_VAULT_PASSWORD"));
        assert!(file.exists());
        assert!(config.mainnet.agent_key.is_empty());
        assert_eq!(
            config
                .load_agent(Network::Mainnet)
                .unwrap()
                .map(|w| w.address()),
            Some(legacy.address())
        );
        // with `file` chosen there is nothing to say at all
        config.keystore.backend = Backend::File;
        assert!(config.migrate_agent_keys().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A key made with a store never touches a file; replacing it needs `force`, and the one it
    /// replaced leaves the store once forgotten.
    #[test]
    fn stored_agent_key_lifecycle() {
        let (dir, mut config) = keyed_config("stored-key", Backend::Memory);
        let first = config.create_agent(Network::Testnet, false).unwrap();
        assert!(!config.agent_key_path(Network::Testnet).exists());
        let first_ref = config.testnet.agent_key.clone();
        assert_eq!(
            first_ref,
            format!(
                "memory:{}",
                crate::keystore::agent_key_id(Network::Testnet, &first.address())
            )
        );
        assert!(config
            .agent_key_location(Network::Testnet)
            .contains("test store"));
        let error = config.create_agent(Network::Testnet, false).unwrap_err();
        assert!(error.to_string().contains("--force"), "{error}");
        let second = config.create_agent(Network::Testnet, true).unwrap();
        assert_ne!(first.address(), second.address());
        config
            .forget_agent_key(Network::Testnet, &first_ref)
            .unwrap();
        let old = crate::keystore::KeyRef::parse(&first_ref).unwrap();
        assert!(
            config.keystore().get(&old).unwrap().is_none(),
            "the old key left the store"
        );
        assert_eq!(
            config
                .load_agent(Network::Testnet)
                .unwrap()
                .map(|w| w.address()),
            Some(second.address())
        );
        // forgetting what is still named is a no-op
        let current = config.testnet.agent_key.clone();
        config.forget_agent_key(Network::Testnet, &current).unwrap();
        assert!(config.load_agent(Network::Testnet).unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A reference to a key the store no longer has is an error with the way out, never "no
    /// key": the desk then says why it cannot trade.
    #[test]
    fn missing_stored_key_is_explained() {
        let (dir, mut config) = keyed_config("stored-missing", Backend::Memory);
        config.mainnet.agent_key = "memory:agent-mainnet-0xgone".into();
        let error = config.load_agent(Network::Mainnet).unwrap_err().to_string();
        assert!(
            error.contains("not in the test store") && error.contains("agent-new"),
            "{error}"
        );
        config.mainnet.agent_key = "disk:whatever".into();
        let error = config.load_agent(Network::Mainnet).unwrap_err().to_string();
        assert!(error.contains("agent_key under [mainnet]"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kerf-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The network picked in the desk is kept in its file across a restart (a LIVE start checks
    /// it), but a paper start never follows it: paper market data starts on mainnet, and only
    /// `--network` says otherwise.
    #[test]
    fn chosen_network_is_kept_but_paper_starts_on_mainnet() {
        let dir = temp_dir("network");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        let mut config = Config {
            path: path.clone(),
            ..Config::default()
        };
        assert_eq!(config.network, Network::Testnet, "the default of kerf.toml");
        assert_eq!(
            config.start_network(None, false),
            Network::Mainnet,
            "a paper start without a choice, `kerf run` included, is mainnet data whatever `network` says"
        );
        config.remember_network(Network::Testnet).unwrap();
        assert!(
            !path.exists(),
            "kerf.toml is not created nor rewritten by a switch"
        );
        let restarted = Config::load(&path).unwrap();
        assert_eq!(restarted.last_network, Some(Network::Testnet));
        assert_eq!(
            restarted.start_network(None, false),
            Network::Mainnet,
            "an old choice of testnet in the header does not put a paper start on testnet"
        );
        assert_eq!(
            restarted.start_network(Some(Network::Testnet), false),
            Network::Testnet,
            "--network testnet still gives paper on testnet"
        );
        assert_eq!(
            restarted.start_network(Some(Network::Mainnet), false),
            Network::Mainnet,
            "--network wins"
        );
        let mut restarted = restarted;
        restarted.remember_network(Network::Mainnet).unwrap();
        assert_eq!(
            Config::load(&path).unwrap().start_network(None, false),
            Network::Mainnet
        );
        // A hand-written kerf.toml keeps its comments: the choice lives in a file of its own.
        let written = "# my desk
network = \"testnet\" # where LIVE goes
";
        std::fs::write(&path, written).unwrap();
        let mut loaded = Config::load(&path).unwrap();
        assert_eq!(loaded.last_network, Some(Network::Mainnet));
        loaded.remember_network(Network::Testnet).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), written);
        loaded.save().unwrap();
        assert!(
            !std::fs::read_to_string(&path)
                .unwrap()
                .contains("last_network"),
            "a save never writes the choice into kerf.toml"
        );
        // anything else in the file is no choice
        std::fs::write(
            dir.join(NETWORK_FILE),
            "devnet
",
        )
        .unwrap();
        assert_eq!(Config::load(&path).unwrap().last_network, None);
        // no stray temporary file is left by the atomic writes; the file a person wrote is kept with its comments
        let kept = concat!("kerf.toml.before-", env!("CARGO_PKG_VERSION"));
        assert_eq!(std::fs::read_to_string(dir.join(kept)).unwrap(), written);
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [NETWORK_FILE, DEFAULT_CONFIG_FILE, kept],
            "{names:?}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Every combination of `--network`, the header's last choice (kerf.network) and kerf.toml, in
    /// PAPER and LIVE: a paper start is on mainnet unless `--network` says otherwise (the header
    /// and kerf.toml do not count), a LIVE start goes where it was told and refuses to guess when
    /// the header and kerf.toml disagree.
    #[test]
    fn start_network_for_every_combination() {
        use Network::{Mainnet, Testnet};
        for toml in [Mainnet, Testnet] {
            for last in [None, Some(Mainnet), Some(Testnet)] {
                let config = Config {
                    network: toml,
                    last_network: last,
                    ..Config::default()
                };
                for flag in [None, Some(Mainnet), Some(Testnet)] {
                    let case = format!("toml {toml}, header {last:?}, flag {flag:?}");
                    // paper: the flag, else mainnet - whatever the header and kerf.toml say
                    assert_eq!(
                        config.start_network(flag, false),
                        flag.unwrap_or(Mainnet),
                        "{case}"
                    );
                    // LIVE through the same function: the flag, else kerf.toml
                    assert_eq!(
                        config.start_network(flag, true),
                        flag.unwrap_or(toml),
                        "{case}"
                    );
                    // live: the flag always wins; without it kerf.toml, refused on a disagreement
                    match (flag, last) {
                        (Some(flag), _) => {
                            assert_eq!(config.live_start_network(Some(flag)), Ok(flag), "{case}")
                        }
                        (None, Some(last)) if last != toml => {
                            let refused = config.live_start_network(None).unwrap_err();
                            assert!(
                                refused.starts_with("LIVE start refused")
                                    && refused.contains(&format!("--network {last}")),
                                "{case}: {refused}"
                            );
                        }
                        (None, _) => {
                            assert_eq!(config.live_start_network(None), Ok(toml), "{case}")
                        }
                    }
                }
            }
        }
    }

    /// A choice that cannot be written leaves the remembered network as it was, in memory too.
    #[test]
    fn unsaved_network_choice_is_not_remembered() {
        let dir = temp_dir("network-unsaved");
        // the file is a directory: nothing can be renamed over it
        std::fs::create_dir_all(dir.join(NETWORK_FILE)).unwrap();
        let mut config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        assert!(config.remember_network(Network::Testnet).is_err());
        assert_eq!(config.last_network, None);
        assert_eq!(config.start_network(None, false), Network::Mainnet);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// build-info says "release build" only of a build the release gate would let through.
    #[test]
    fn build_kind_only_release_when_gated() {
        let valid = "0x27f19e0c90db148f7033c94923adcc835a4c3bda";
        assert_eq!(build_kind_of(false, false, false, valid), "release build");
        assert_eq!(build_kind_of(true, false, false, valid), "debug build");
        assert!(build_kind_of(false, true, false, valid).starts_with("developer build"));
        // the gate switched off, or an address it would refuse: never a release
        for (allow_empty, address) in [
            (true, valid),
            (true, "0x0000000000000000000000000000000000000000"),
            (true, "0x1234"),
            (false, "0x1234"),
        ] {
            assert!(
                build_kind_of(false, false, allow_empty, address).starts_with("local test build"),
                "{allow_empty} {address}"
            );
        }
        assert!(build_kind_of(false, false, true, "").contains("no builder address"));
    }

    #[test]
    fn a_key_file_may_name_the_address_above_the_one_key_in_it() {
        let key = "11".repeat(32);
        let address = format!("0x{}", "ab".repeat(20));
        for text in [
            format!("0x{key}\n"),
            format!("{address}\r\n0x{key}\r\n"),
            format!("\u{feff}address: {address}\nkey={key}"),
        ] {
            assert_eq!(key_in_file(&text).as_deref(), Ok(key.as_str()));
        }
        let cut = &key[..62];
        for text in [
            format!("{address}\n{key}\n{}", "22".repeat(32)),
            format!("{address}\n{cut}"),
            format!("{address}\n{key}1"),
            address.clone(),
            String::new(),
        ] {
            let problem = key_in_file(&text).unwrap_err();
            assert!(!problem.contains(cut), "no byte of the key is repeated");
        }
    }

    #[test]
    fn a_persons_own_file_with_the_key_in_it_is_read_and_never_moved_or_written_over() {
        for backend in [Backend::Memory, Backend::File] {
            let (dir, mut config) = keyed_config(&format!("notes-{backend:?}"), backend);
            let wallet = Wallet::random();
            let file = dir.join("notes.txt");
            let text = format!(
                "{}\r\n{}\r\n",
                wallet.address().to_hex(),
                wallet.expose_private_key_hex()
            );
            std::fs::write(&file, &text).unwrap();
            config.testnet.agent_key_file = file.to_string_lossy().into_owned();
            config.save().unwrap();
            assert!(config.migrate_agent_keys().is_empty());
            let read = config.load_agent(Network::Testnet).unwrap().unwrap();
            assert_eq!(read.address(), wallet.address());
            if backend == Backend::File {
                assert!(config.create_agent(Network::Testnet, true).is_err());
            } else {
                config.create_agent(Network::Testnet, true).unwrap();
                config.forget_agent_key(Network::Testnet, "").unwrap();
            }
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn agent_key_file_roundtrip() {
        let dir = temp_dir("agent");
        let mut config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        assert!(config.load_agent(Network::Testnet).unwrap().is_none());
        let created = config.create_agent(Network::Testnet, false).unwrap();
        assert!(
            dir.join("kerf-agent-testnet.key").exists(),
            "new installs use the kerf-agent-<network>.key name"
        );
        let loaded = config.load_agent(Network::Testnet).unwrap().unwrap();
        assert_eq!(created.address(), loaded.address());
        assert!(
            config.create_agent(Network::Testnet, false).is_err(),
            "never overwrite silently"
        );
        assert!(
            config.load_agent(Network::Mainnet).unwrap().is_none(),
            "keys are per network"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_install_migrates_to_kerf_toml() {
        let dir = temp_dir("legacy");
        // An old hl-edge.toml (explicit legacy key name) and its key file.
        let legacy = Wallet::random();
        std::fs::write(
            dir.join("agent-mainnet.key"),
            legacy.expose_private_key_hex(),
        )
        .unwrap();
        std::fs::write(
            dir.join(LEGACY_CONFIG_FILE),
            "network = \"mainnet\"\n[mainnet]\naccount_address = \"0x00000000000000000000000000000000000000aa\"\nagent_key_file = \"agent-mainnet.key\"\n",
        )
        .unwrap();
        let config = Config::load(&dir.join(DEFAULT_CONFIG_FILE)).unwrap();
        assert_eq!(config.network, Network::Mainnet);
        assert_eq!(
            config
                .load_agent(Network::Mainnet)
                .unwrap()
                .unwrap()
                .address(),
            legacy.address(),
            "the old agent keeps working"
        );
        assert_eq!(
            config.path,
            dir.join(DEFAULT_CONFIG_FILE),
            "saves go to kerf.toml"
        );
        config.save().unwrap();
        assert!(
            dir.join(DEFAULT_CONFIG_FILE).exists() && dir.join(LEGACY_CONFIG_FILE).exists(),
            "the old file is left alone"
        );
        // Pointing at the legacy file explicitly while kerf.toml exists: saved back to itself, the
        // newer kerf.toml is never overwritten (see the test below).
        assert_eq!(
            Config::load(&dir.join(LEGACY_CONFIG_FILE)).unwrap().path,
            dir.join(LEGACY_CONFIG_FILE)
        );
        std::fs::remove_file(dir.join(DEFAULT_CONFIG_FILE)).unwrap();
        // Without a kerf.toml, pointing at the legacy file explicitly migrates on save.
        assert_eq!(
            Config::load(&dir.join(LEGACY_CONFIG_FILE)).unwrap().path,
            dir.join(DEFAULT_CONFIG_FILE)
        );

        // A key under the old default name is found even when the config uses the new default.
        let fresh = temp_dir("legacy-key");
        std::fs::write(
            fresh.join("agent-testnet.key"),
            legacy.expose_private_key_hex(),
        )
        .unwrap();
        let config = Config {
            path: fresh.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        assert_eq!(
            config
                .load_agent(Network::Testnet)
                .unwrap()
                .unwrap()
                .address(),
            legacy.address()
        );
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&fresh).unwrap();
    }

    #[test]
    fn named_accounts_save_select_remove() {
        let mut config = Config::default();
        let main = "0x00000000000000000000000000000000000000aa";
        let sub = "0x00000000000000000000000000000000000000bb";
        config
            .save_account(Network::Mainnet, "Main Desk", main)
            .unwrap();
        assert_eq!(
            config.account_address(Network::Mainnet).unwrap().to_hex(),
            main,
            "the first account becomes active"
        );
        config
            .save_account(Network::Mainnet, "Test Sub ($100)", sub)
            .unwrap();
        assert_eq!(
            config.account_address(Network::Mainnet).unwrap().to_hex(),
            main,
            "adding does not switch"
        );
        config.select_account(Network::Mainnet, sub).unwrap();
        assert_eq!(
            config.account_address(Network::Mainnet).unwrap().to_hex(),
            sub
        );
        assert!(config
            .select_account(
                Network::Mainnet,
                "0x00000000000000000000000000000000000000cc"
            )
            .is_err());
        assert!(
            config.remove_account(Network::Mainnet, sub).is_err(),
            "the active account cannot be removed"
        );
        config.save_account(Network::Mainnet, "Main", main).unwrap();
        let names: Vec<String> = config
            .accounts(Network::Mainnet)
            .into_iter()
            .map(|a| a.name)
            .collect();
        assert_eq!(
            names,
            ["Main", "Test Sub ($100)"],
            "saving a known address renames it"
        );
        config.remove_account(Network::Mainnet, main).unwrap();
        assert_eq!(config.accounts(Network::Mainnet).len(), 1);
        assert!(
            config.accounts(Network::Testnet).is_empty(),
            "accounts are per network"
        );
        assert!(config.save_account(Network::Mainnet, "", main).is_err());
        assert!(config
            .save_account(Network::Mainnet, "x", "not-an-address")
            .is_err());
        let parsed: Config = toml::from_str(&toml::to_string_pretty(&config).unwrap()).unwrap();
        assert_eq!(
            parsed.accounts(Network::Mainnet),
            config.accounts(Network::Mainnet)
        );
        // An address set by hand without a name still shows up in the switcher.
        let mut config = Config::default();
        config.mainnet.account_address = main.into();
        assert_eq!(config.accounts(Network::Mainnet)[0].name, "Main");
    }

    /// Loads racing against repeated saves never see an empty or cut file (it would load as defaults).
    #[test]
    fn atomic_save_never_leaves_partial_file() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let dir = temp_dir("atomic-save");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        let mut config = Config {
            path: path.clone(),
            ..Config::default()
        };
        config.extensions.enabled = true;
        config.extensions.max_order_usd = 50.0;
        config.extensions.allowed_coins = vec!["BTC".into()];
        config.mainnet.account_address = "0x00000000000000000000000000000000000000aa".into();
        config.save().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let writer = {
            let (config, stop) = (config.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut saves = 0u32;
                while !stop.load(Ordering::Relaxed) {
                    config.save().unwrap();
                    saves += 1;
                }
                saves
            })
        };
        let started = std::time::Instant::now();
        let mut loads = 0u32;
        while started.elapsed() < std::time::Duration::from_millis(1_500) {
            let loaded = Config::load(&path).expect("never a cut file");
            assert_eq!(
                (
                    loaded.extensions.max_order_usd,
                    loaded.extensions.allowed_coins.len()
                ),
                (50.0, 1),
                "load {loads} met a partial file"
            );
            assert_eq!(
                loaded.mainnet.account_address,
                config.mainnet.account_address
            );
            loads += 1;
        }
        stop.store(true, Ordering::Relaxed);
        assert!(writer.join().unwrap() > 0 && loads > 0);
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name())
            .filter(|n| n.to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no temporary file is left behind: {leftovers:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Without `force`, concurrent calls (a double click, the UI and `agent-new` together) create
    /// exactly one key, the one on disk.
    #[test]
    fn concurrent_agent_creation_single_key() {
        use std::sync::{Arc, Barrier};
        for round in 0..20 {
            let dir = temp_dir(&format!("agent-race-{round}"));
            let config = Config {
                path: dir.join(DEFAULT_CONFIG_FILE),
                ..Config::default()
            };
            let barrier = Arc::new(Barrier::new(4));
            // each its own copy of the config, as the desk and agent-new would have
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    let (mut config, barrier) = (config.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        config
                            .create_agent(Network::Testnet, false)
                            .ok()
                            .map(|w| w.address())
                    })
                })
                .collect();
            let created: Vec<_> = handles
                .into_iter()
                .filter_map(|h| h.join().unwrap())
                .collect();
            assert_eq!(created.len(), 1, "round {round}: {created:?}");
            assert_eq!(
                config
                    .load_agent(Network::Testnet)
                    .unwrap()
                    .map(|w| w.address()),
                created.first().copied(),
                "round {round}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Every secret file is owner-only whatever the folder grants; here the folder gives
    /// Authenticated Users Modify, like a second drive does by default.
    #[cfg(windows)]
    #[test]
    fn secret_files_owner_only() {
        let dir = temp_dir("secret-acl");
        // S-1-5-11 = Authenticated Users, inherited by everything created in the folder.
        let granted = std::process::Command::new("icacls")
            .arg(&dir)
            .args(["/grant", "*S-1-5-11:(OI)(CI)(M)"])
            .output()
            .unwrap();
        assert!(
            granted.status.success(),
            "{}",
            String::from_utf8_lossy(&granted.stdout)
        );
        let mut config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        config.create_agent(Network::Testnet, false).unwrap();
        config.create_agent(Network::Testnet, true).unwrap();
        config.rotate_ext_token().unwrap();
        config.rotate_ext_read_token().unwrap();
        config
            .write_ui_secret(8787, &hl_core::random_hex(32))
            .unwrap();
        let user = std::env::var("USERNAME").unwrap_or_default().to_lowercase();
        for path in [
            config.agent_key_path(Network::Testnet),
            config.ext_token_path(),
            config.ext_read_token_path(),
            config.ui_secret_path(8787),
        ] {
            let acl = String::from_utf8_lossy(
                &std::process::Command::new("icacls")
                    .arg(&path)
                    .output()
                    .unwrap()
                    .stdout,
            )
            .to_string();
            assert!(
                !acl.contains("Authenticated Users") && !acl.contains("(I)"),
                "{acl}"
            );
            assert!(
                acl.to_lowercase().contains(&user),
                "the owner keeps access: {acl}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One secret file per port; removed at exit only while it is still this desk's.
    #[test]
    fn ui_secret_per_port_removed_only_if_ours() {
        let dir = temp_dir("ui-secret");
        let config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        assert_eq!(config.load_ui_secret(8787), None);
        let (ours, theirs, other_port) = (
            hl_core::random_hex(32),
            hl_core::random_hex(32),
            hl_core::random_hex(32),
        );
        config.write_ui_secret(8787, &ours).unwrap();
        config.write_ui_secret(8788, &other_port).unwrap();
        assert_eq!(config.ui_secret_path(8787), dir.join("kerf-ui-8787.secret"));
        assert_eq!(
            config.load_ui_secret(8787).as_deref(),
            Some(ours.as_str()),
            "the desk on 8788 did not replace it"
        );
        config.write_ui_secret(8787, &theirs).unwrap();
        config.remove_ui_secret(8787, &ours);
        assert_eq!(
            config.load_ui_secret(8787).as_deref(),
            Some(theirs.as_str()),
            "a newer desk's secret stays"
        );
        config.remove_ui_secret(8787, &theirs);
        assert!(!config.ui_secret_path(8787).exists());
        assert_eq!(
            config.load_ui_secret(8788).as_deref(),
            Some(other_port.as_str()),
            "the other port's secret stays"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    fn dacl_protected(file: &std::fs::File) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
        use windows_sys::Win32::Security::{
            GetSecurityDescriptorControl, ACL, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
            SE_DACL_PROTECTED,
        };
        // SAFETY: the handle is open for the whole call; the descriptor is freed once read.
        unsafe {
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            let status = GetSecurityInfo(
                file.as_raw_handle() as _,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            );
            if status != 0 {
                return true;
            }
            let (mut control, mut revision) = (0u16, 0u32);
            GetSecurityDescriptorControl(descriptor, &mut control, &mut revision);
            LocalFree(descriptor as _);
            control & SE_DACL_PROTECTED != 0
        }
    }

    /// Windows checks access at open time only. A process the folder's entries allow (here
    /// Authenticated Users: Modify) that opens a new agent key before its owner-only ACL is set
    /// keeps its handle and reads the private key once it is written, unless the key is created
    /// without sharing. The temp files of the other secrets take the same path.
    #[cfg(windows)]
    #[test]
    fn new_secret_not_openable_before_acl() {
        use std::io::Read;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let (rounds, mut early, mut leaked) = (40, 0u32, 0u32);
        for round in 0..rounds {
            let dir = temp_dir(&format!("secret-race-{round}"));
            let granted = std::process::Command::new("icacls")
                .arg(&dir)
                .args(["/grant", "*S-1-5-11:(OI)(CI)(M)"])
                .output()
                .unwrap();
            assert!(
                granted.status.success(),
                "{}",
                String::from_utf8_lossy(&granted.stdout)
            );
            let mut config = Config {
                path: dir.join(DEFAULT_CONFIG_FILE),
                ..Config::default()
            };
            let key_path = config.agent_key_path(Network::Testnet);
            let stop = Arc::new(AtomicBool::new(false));
            // The other process knows the key's name and keeps trying to open it.
            let spy = {
                let (stop, key_path) = (stop.clone(), key_path.clone());
                std::thread::spawn(move || loop {
                    if let Ok(file) = std::fs::OpenOptions::new().read(true).open(&key_path) {
                        let protected = dacl_protected(&file);
                        return Some((file, protected));
                    }
                    if stop.load(Ordering::Relaxed) {
                        return None;
                    }
                })
            };
            std::thread::sleep(std::time::Duration::from_millis(5));
            let wallet = config.create_agent(Network::Testnet, false).unwrap();
            stop.store(true, Ordering::Relaxed);
            if let Some((mut file, false)) = spy.join().unwrap() {
                early += 1;
                let mut text = String::new();
                let _ = file.read_to_string(&mut text);
                leaked += u32::from(text.trim() == wallet.expose_private_key_hex());
            }
            let _ = std::fs::remove_dir_all(&dir);
        }
        assert_eq!(early, 0, "{early}/{rounds} handles opened before the owner-only ACL, {leaked} read the private key");
    }

    /// A scanner opening the fresh file for an instant makes the rename fail with a sharing
    /// violation; it is retried.
    #[cfg(windows)]
    #[test]
    fn scanner_hold_does_not_fail_save() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("scanner-hold");
        let (fresh, target) = (
            dir.join(".kerf.toml.0000.tmp"),
            dir.join(DEFAULT_CONFIG_FILE),
        );
        std::fs::write(&target, "old").unwrap();
        std::fs::write(&fresh, "new").unwrap();
        let scanner = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1)
            .open(&fresh)
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            drop(scanner);
        });
        let renamed = rename_over(&fresh, &target);
        release.join().unwrap();
        assert!(
            renamed.is_ok(),
            "{:?}",
            renamed.map_err(|e| (e.kind(), e.raw_os_error()))
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A viewer that shares reading and writing but not deleting (`Get-Content -Wait`, many text
    /// viewers) blocks the rename; the save falls back to rewriting in place.
    #[cfg(windows)]
    #[test]
    fn save_while_viewer_holds_file() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("viewer-save");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        let mut config = Config {
            path: path.clone(),
            ..Config::default()
        };
        config.extensions.allowed_coins = vec!["BTC".into(), "ETH".into(), "xyz:NVDA".into()];
        config.save().unwrap();
        // FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE
        let viewer = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(&path)
            .unwrap();
        config.guard.protective_mode = !config.guard.protective_mode;
        config.extensions.allowed_coins = vec!["BTC".into()];
        let saved = config.save();
        drop(viewer);
        assert!(saved.is_ok(), "{:#}", saved.unwrap_err());
        let loaded = Config::load(&path).unwrap();
        assert_eq!(loaded.guard.protective_mode, config.guard.protective_mode);
        assert_eq!(
            loaded.extensions.allowed_coins,
            vec!["BTC".to_string()],
            "the shorter file was cut to its new length"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `--config hl-edge.toml` next to a newer kerf.toml reads the legacy file and saves back to
    /// it, never over kerf.toml.
    #[test]
    fn explicit_legacy_config_keeps_newer_kerf_toml() {
        let dir = temp_dir("legacy-explicit");
        let newer = "featured_dexs = [\"new\"]\n[extensions]\nenabled = true\nmax_order_usd = 50.0\nallowed_coins = [\"BTC\"]\n";
        std::fs::write(dir.join(DEFAULT_CONFIG_FILE), newer).unwrap();
        std::fs::write(dir.join(LEGACY_CONFIG_FILE), "featured_dexs = [\"old\"]\n").unwrap();
        let legacy = Config::load(&dir.join(LEGACY_CONFIG_FILE)).unwrap();
        assert_eq!(
            legacy.featured_dexs,
            vec!["old".to_string()],
            "the file asked for is read"
        );
        legacy.save().unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join(DEFAULT_CONFIG_FILE)).unwrap(),
            newer,
            "kerf.toml untouched"
        );
        assert_eq!(
            Config::load(&dir.join(LEGACY_CONFIG_FILE))
                .unwrap()
                .featured_dexs,
            vec!["old".to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// TOML allows `nan`, `inf` and negatives; such a cap is refused at load instead of turning
    /// the limit off.
    #[test]
    fn bad_extension_cap_refused_at_load() {
        let dir = temp_dir("cap-load");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        for bad in ["nan", "inf", "-5.0"] {
            std::fs::write(
                &path,
                format!("[extensions]\nenabled = true\nmax_order_usd = {bad}\n"),
            )
            .unwrap();
            let error = format!("{:#}", Config::load(&path).unwrap_err());
            assert!(error.contains("max_order_usd"), "{bad}: {error}");
        }
        std::fs::write(&path, "[extensions]\nmax_order_usd = 0\n").unwrap();
        assert_eq!(
            Config::load(&path).unwrap().extensions.max_order_usd,
            0.0,
            "a zero cap is valid (it refuses every task)"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The weekend schedule of the HIP-3 Guard in [guard]: read, written back as text, every
    /// unusable value refused with its line and key, and WEEKEND STRICT saved as thresholds by an
    /// older version read as the mode `on` over STANDARD.
    #[test]
    fn weekend_schedule_in_guard_section() {
        use hl_engines::hip3_guard::{GuardProfile, WeekendMode, WeekendWindow};
        let dir = temp_dir("weekend");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        std::fs::write(
            &path,
            "[guard]\noracle_trip_pct = 1.2\nweekend_mode = \"auto\"\nweekend_start = \"saturday 6:00\"\nweekend_end = \"Mon 01:30\"\n",
        )
        .unwrap();
        let loaded = Config::load(&path).unwrap();
        assert_eq!(loaded.guard.weekend_mode, WeekendMode::Auto);
        assert_eq!(
            loaded.guard.weekend_window().to_string(),
            "Sat 06:00 - Mon 01:30 UTC"
        );
        assert_eq!(loaded.guard.oracle_trip_pct, 1.2);
        loaded.save().unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        for line in [
            "weekend_mode = \"auto\"",
            "weekend_start = \"Sat 06:00\"",
            "weekend_end = \"Mon 01:30\"",
        ] {
            assert!(text.contains(line), "{line} in:\n{text}");
        }
        assert_eq!(Config::load(&path).unwrap().guard, loaded.guard);
        // A file without the keys: off, on the default window. The example file says the same.
        std::fs::write(&path, "[guard]\noracle_trip_pct = 1.2\n").unwrap();
        let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../kerf.example.toml");
        for guard in [
            Config::load(&path).unwrap().guard,
            Config::load(&example).unwrap().guard,
        ] {
            assert_eq!(
                (guard.weekend_mode, guard.weekend_window()),
                (WeekendMode::Off, WeekendWindow::default())
            );
        }
        let cases: [(&str, &[&str]); 6] = [
            (
                "[guard]\nweekend_start = \"Fri 25:00\"\n",
                &[
                    "line 2, column 17 (weekend_start in [guard])",
                    "\"Fri 25:00\" is not a weekday and a UTC time: write it like \"Fri 20:45\"",
                ],
            ),
            (
                "[guard]\nweekend_mode = \"weekends\"\n",
                &[
                    "line 2, column 16 (weekend_mode in [guard])",
                    "expected one of `off`, `on`, `auto`",
                ],
            ),
            (
                "[guard]\nweekend_end = 2215\n",
                &[
                    "(weekend_end in [guard])",
                    "a weekday and a UTC time such as \"Fri 20:45\"",
                ],
            ),
            (
                "[guard]\nweekend_end = \"Sunday 22:15 UTC\"\n",
                &["(weekend_end in [guard])", "write it like \"Fri 20:45\""],
            ),
            (
                "[guard]\nweekend_mode = \"auto\"\nweekend_start = \"Sat 10:00\"\nweekend_end = \"sat 10:00\"\n",
                &[
                    "line 4 (weekend_end in [guard])",
                    "the weekend window is empty: it starts and ends at Sat 10:00 UTC",
                    "weekend_start = \"Fri 20:45\" and weekend_end = \"Sun 22:15\"",
                ],
            ),
            (
                "# the end left at its default\n[guard]\nweekend_start = \"Sun 22:15\"\n",
                &[
                    "line 3 (weekend_start in [guard])",
                    "starts and ends at Sun 22:15 UTC",
                ],
            ),
        ];
        for (content, needles) in cases {
            std::fs::write(&path, content).unwrap();
            let error = format!("{:#}", Config::load(&path).unwrap_err());
            assert_plain_error(&error, &path);
            for needle in needles {
                assert!(
                    error.contains(needle),
                    "{content:?}: `{needle}` is missing in: {error}"
                );
            }
        }
        // WEEKEND STRICT's thresholds with no mode next to them: chosen by a version without one.
        std::fs::write(
            &path,
            "[guard]\noracle_warn_pct = 0.3\noracle_trip_pct = 0.6\ndepth_window_pct = 1.0\ndepth_drop_pct = 45.0\nspread_mult = 4.0\nspread_min_bps = 10.0\nmedian_window = 600\nmin_samples = 30\nrecover_ms = 60000\nauto_cancel = false\nprotective_mode = true\noracle_stop_pct = 1.0\ncross_deployer = true\ncross_deployer_trip_pct = 1.5\n",
        )
        .unwrap();
        let guard = Config::load(&path).unwrap().guard;
        assert_eq!(guard.weekend_mode, WeekendMode::On);
        assert_eq!(GuardProfile::matching(&guard), Some(GuardProfile::Standard));
        assert!(
            guard.protective_mode && !guard.auto_cancel,
            "the switches stay"
        );
        assert_eq!(
            GuardProfile::matching(&guard.in_force(true)),
            Some(GuardProfile::WeekendStrict),
            "the same thresholds stay in force"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One short paragraph: the file, the reason, the way out, and nothing of the parser's
    /// multi-line report (it would fill a message box with a drawing of the line).
    fn assert_plain_error(error: &str, file: &Path) {
        assert!(
            error.contains(&file.display().to_string()),
            "the file is named: {error}"
        );
        assert!(
            !error.contains('\n') && !error.contains(" | ") && !error.contains("TOML parse error"),
            "a raw parser report: {error}"
        );
        assert!(error.ends_with('.') && error.len() < 500, "{error}");
    }

    /// A kerf.toml that cannot be used: broken TOML, a wrong type, a network or mode that does
    /// not exist, a value KERF must not run with. The start is refused with the line, the key
    /// and what to do.
    #[test]
    fn unusable_config_names_line_and_key() {
        let dir = temp_dir("bad-config");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        assert_eq!(
            Config::load(&path).unwrap().bind,
            "127.0.0.1:8787",
            "no file at all is a first start, on the defaults"
        );
        let cases: [(&str, &[&str]); 10] = [
            (
                "bind = = 3\n",
                &["line 1, column 8 (bind)", "invalid string"],
            ),
            (
                "network = \"mainnet\"\nbind = 8787\n",
                &["line 2, column 8 (bind)", "expected a string"],
            ),
            (
                "network = \"devnet\"\n",
                &[
                    "line 1, column 11 (network)",
                    "expected `mainnet` or `testnet`",
                ],
            ),
            (
                "exec_mode = \"real\"\n",
                &["(exec_mode)", "expected `paper` or `live`"],
            ),
            (
                "open_browser = \"yes\"\n",
                &["(open_browser)", "expected a boolean"],
            ),
            (
                "# my desk\n[guard]\noracle_trip_pct = \"one\"\n",
                &[
                    "line 3, column 19 (oracle_trip_pct in [guard])",
                    "expected f64",
                ],
            ),
            (
                "[mainnet]\nagent_key_file = 5\n",
                &["line 2, column 18 (agent_key_file in [mainnet])"],
            ),
            (
                "[extensions\nenabled = true\n",
                &["line 1, column 12", "invalid table header"],
            ),
            (
                "bind = \"a\"\nbind = \"b\"\n",
                &["line 2, column 1 (bind)", "duplicate key"],
            ),
            (
                "[extensions]\nmax_order_usd = nan\n",
                &["[extensions] max_order_usd = NaN", "e.g. 5000"],
            ),
        ];
        for (content, needles) in cases {
            std::fs::write(&path, content).unwrap();
            let error = format!("{:#}", Config::load(&path).unwrap_err());
            assert_plain_error(&error, &path);
            for needle in needles {
                assert!(
                    error.contains(needle),
                    "{content:?}: `{needle}` is missing in: {error}"
                );
            }
        }
        // Not text: UTF-16 as Notepad's "Unicode" writes it, and a file of zeros.
        let utf16: Vec<u8> = "\u{feff}network = \"mainnet\"\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        std::fs::write(&path, utf16).unwrap();
        let error = format!("{:#}", Config::load(&path).unwrap_err());
        assert_plain_error(&error, &path);
        assert!(
            error.contains("is not UTF-8 text") && error.contains("Save it as UTF-8"),
            "{error}"
        );
        std::fs::write(&path, [0u8; 512]).unwrap();
        let error = format!("{:#}", Config::load(&path).unwrap_err());
        assert_plain_error(&error, &path);
        assert!(error.contains("line 1, column 1"), "{error}");
        // A long value pasted into the wrong place does not flood the message.
        std::fs::write(&path, format!("open_browser = \"{}\"\n", "f".repeat(5_000))).unwrap();
        assert_plain_error(&format!("{:#}", Config::load(&path).unwrap_err()), &path);
        // A folder where the file should be (`--config some-folder`).
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        let error = format!("{:#}", Config::load(&path).unwrap_err());
        assert!(
            error.contains("is a folder, not a config file")
                && error.contains(&path.join(DEFAULT_CONFIG_FILE).display().to_string()),
            "{error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// kerf.toml held by another program without sharing (an editor that locks its file, a
    /// backup), and a path Windows cannot even look up: refused with the system's reason and what
    /// to do, never started on the defaults as if there were no config.
    #[cfg(windows)]
    #[test]
    fn locked_config_not_taken_for_missing() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("locked-config");
        let path = dir.join(DEFAULT_CONFIG_FILE);
        std::fs::write(&path, "network = \"mainnet\"\n").unwrap();
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let error = format!("{:#}", Config::load(&path).unwrap_err());
        assert_plain_error(&error, &path);
        assert!(
            error.contains("cannot read")
                && error.contains("os error 32")
                && error.contains("Close the program"),
            "{error}"
        );
        drop(holder);
        assert_eq!(
            Config::load(&path).unwrap().network,
            Network::Mainnet,
            "readable again once it is let go"
        );
        let unreachable = dir.join("ke*rf.toml");
        let error = format!("{:#}", Config::load(&unreachable).unwrap_err());
        assert!(
            error.contains("cannot look for") && error.contains("ke*rf.toml"),
            "{error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An agent key file that is there but holds no key (cut short by a crash, emptied, replaced
    /// by something else): the error names the file and the way out, and repeats none of it.
    #[test]
    fn unusable_agent_key_names_its_file() {
        let dir = temp_dir("bad-agent");
        let config = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let key_path = config.agent_key_path(Network::Testnet);
        assert!(
            config.load_agent(Network::Testnet).unwrap().is_none(),
            "no file: no agent yet, and no error"
        );
        let wallet = Wallet::random();
        let secret = wallet.expose_private_key_hex();
        let cases: [(Vec<u8>, &str); 9] = [
            (Vec::new(), "is empty"),
            (b"\r\n\r\n".to_vec(), "is empty"),
            (
                secret.as_bytes()[..42].to_vec(),
                "holds 40 hex digits where a private key has 64",
            ),
            // 29 bytes: the key library would pad them into the key of another wallet
            (
                secret.as_bytes()[..60].to_vec(),
                "holds 58 hex digits where a private key has 64",
            ),
            (format!("{secret}ab").into_bytes(), "holds 66 hex digits"),
            (b"this is not a key".to_vec(), "is not a private key"),
            (vec![0u8; 64], "is not a private key"),
            (b"\xff\xfe\x00\x01".to_vec(), "is not a private key"),
            (vec![b'0'; 64], "not a valid private key"),
        ];
        for (content, problem) in cases {
            std::fs::write(&key_path, &content).unwrap();
            let error = format!("{:#}", config.load_agent(Network::Testnet).unwrap_err());
            assert!(
                error.contains(&key_path.display().to_string()) && error.contains(problem),
                "{problem}: {error}"
            );
            assert!(
                error.contains("kerf agent-new --network testnet --force") && !error.contains('\n'),
                "{error}"
            );
            assert!(
                !error.contains(&secret[2..18]) && !error.contains("this is not"),
                "the file's content is repeated: {error}"
            );
        }
        // The forms a key may be saved in by hand.
        for form in [
            secret.clone(),
            secret[2..].to_string(),
            format!("{secret}\r\n"),
            format!("0X{}", secret[2..].to_uppercase()),
            format!("\u{feff}{secret}\n"),
        ] {
            std::fs::write(&key_path, &form).unwrap();
            assert_eq!(
                config
                    .load_agent(Network::Testnet)
                    .unwrap()
                    .map(|w| w.address()),
                Some(wallet.address()),
                "{} characters",
                form.len()
            );
        }
        // A folder under the key's name cannot be read as a key.
        std::fs::remove_file(&key_path).unwrap();
        std::fs::create_dir(&key_path).unwrap();
        let error = format!("{:#}", config.load_agent(Network::Testnet).unwrap_err());
        assert!(
            error.contains("cannot read the agent key")
                && error.contains("agent_key_file under [testnet]"),
            "{error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A save into a folder that is not there says so, and what to do.
    #[test]
    fn save_into_missing_folder_says_so() {
        let dir = temp_dir("no-folder");
        let mut config = Config {
            path: dir.join("not-made").join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let error = format!("{:#}", config.save().unwrap_err());
        assert!(
            error.contains("does not exist")
                && error.contains("not-made")
                && error.contains("Create it"),
            "{error}"
        );
        let error = format!(
            "{:#}",
            config.create_agent(Network::Testnet, false).unwrap_err()
        );
        assert!(
            error.contains("cannot write") && error.contains("does not exist"),
            "{error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
