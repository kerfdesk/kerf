// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `SIGHUP` on Linux and macOS: the desk reads `kerf-theme.toml` and `kerf.toml` again, now, without
//! a restart (a service manager's `ExecReload=kill -HUP $MAINPID`, or `kill -HUP <pid>` by hand).
//! On Windows nothing listens: there is no such signal, and the theme is still watched once a second.
//!
//! * **The theme** is looked at at once, as `POST /api/theme` does after it wrote the file (the
//!   desk looks every second anyway: this is for a file changed from outside, now).
//! * **The settings of `kerf.toml`** that Setup already changes in the running desk are taken from
//!   the file the way Setup takes them - by the same calls - and only when the file's value is not
//!   the one in force: Keep Awake, the system notifications, the recording size (a size that would
//!   drop recorded history is refused: confirm it in Setup), the Guard's settings (the guard checks
//!   them, and may refuse them), and the two switches that let the desk read from an outside host
//!   (`reference_feeds`, `top_traders`) - **off only**. The file is read, never written.
//! * **A switch that opens a host is never switched on by a signal.** The reference feeds (Binance,
//!   Bybit, OKX, Coinbase) and Top traders (Hyperliquid's leaderboard file) each have a consent in
//!   the desk that names the hosts first; a line in a file, read by a signal, is not that consent.
//!   `true` in the file where the desk has `false` is named as needing a restart or the switch in
//!   the desk; `false` where the desk has `true` is taken up at once (the reads stop at the next
//!   tick, and Top traders' streams and polling are closed), unless the start option
//!   (`--allow-reference-feeds`, `--allow-top-traders`) holds it on.
//! * **Everything else is left as it is, and the log says which key and why**: the address the desk
//!   listens on, the network, PAPER or LIVE, the mainnet LIVE latch, the accounts and their keys,
//!   the builder fee, the markets the desk loads, what a core reads when it starts. A signal never
//!   switches PAPER and LIVE and never changes the network or the account.
//! * **Every key of the config is classified in [`plan`], by name**: that function takes the
//!   config apart without `..`, so a key added to it does not compile until it is said here what
//!   a reload does with it (`reload_names_every_key` in the tests walks the same list).
//!
//! A file that cannot be read or parsed changes nothing and is said. The core is asked for each
//! change through the requests Setup uses; nothing here is reachable from the page, MCP or the
//! automation API.

// The signal is Unix's: on Windows nothing calls the reload (its logic is tested there all the same)
#![cfg_attr(not(unix), allow(dead_code))]

use super::*;
use crate::config::KeepAwakeSection;
use crate::window::{NotifyMode, WindowSection};
use serde::Serialize;

/// A change of the file the running desk takes up.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Change {
    KeepAwake(KeepAwakeSection),
    Notifications(NotifyMode),
    /// the reference feeds go off (never on: see the module's notes)
    ReferenceFeedsOff,
    /// Top traders goes off (never on)
    TopTradersOff,
    /// the ring of the network the desk is on, in bytes (the other network's ring is kept for
    /// the desk that runs on it)
    Recording {
        network: Network,
        bytes: u64,
    },
    Guard(Box<GuardConfig>),
}

impl Change {
    fn key(&self) -> &'static str {
        match self {
            Change::KeepAwake(_) => "keep_awake",
            Change::Notifications(_) => "window.notifications",
            Change::ReferenceFeedsOff => "reference_feeds",
            Change::TopTradersOff => "top_traders",
            Change::Recording { .. } => "recording",
            Change::Guard(_) => "guard",
        }
    }
}

/// What a reload found in the file: what it takes up, and what needs a restart (a key and why).
#[derive(Debug, Default)]
pub(crate) struct Plan {
    pub live: Vec<Change>,
    pub restart: Vec<(&'static str, &'static str)>,
}

fn differs<T: Serialize>(running: &T, file: &T) -> bool {
    serde_json::to_value(running).ok() != serde_json::to_value(file).ok()
}

/// What a file that differs from the desk in force asks of it. Pure: nothing is read or applied.
/// `network` is the network the desk is on (the recording ring is per network).
///
/// Every key of the config is named below, on both sides, and none is left to a `..`: a key added
/// to [`Config`] does not compile until it is placed here - taken up, named as needing a restart,
/// or said not to be a setting of the file at all.
pub(crate) fn plan(running: &Config, file: &Config, network: Network) -> Plan {
    let Config {
        // the format of the file: an older one is moved on when it is read
        schema_version: _,
        // a file of a newer KERF was refused before a plan is made
        newer_schema: _,
        bind: run_bind,
        network: run_network,
        // the header's last choice lives in its own file, not in this one
        last_network: _,
        exec_mode: run_exec_mode,
        featured_dexs: run_featured_dexs,
        allow_mainnet_live: run_allow_mainnet_live,
        agent_valid_days: run_agent_valid_days,
        open_browser: run_open_browser,
        prefer_ipv4: run_prefer_ipv4,
        expires_after_s: run_expires_after_s,
        reference_feeds: run_reference_feeds,
        top_traders: run_top_traders,
        read_endpoints: run_read_endpoints,
        window: run_window,
        builder: run_builder,
        testnet: run_testnet,
        mainnet: run_mainnet,
        guard: run_guard,
        extensions: run_extensions,
        keystore: run_keystore,
        keep_awake: run_keep_awake,
        recording: run_recording,
        // where the file is, not what is in it
        path: _,
    } = running;
    let Config {
        schema_version: _,
        newer_schema: _,
        bind: file_bind,
        network: file_network,
        last_network: _,
        exec_mode: file_exec_mode,
        featured_dexs: file_featured_dexs,
        allow_mainnet_live: file_allow_mainnet_live,
        agent_valid_days: file_agent_valid_days,
        open_browser: file_open_browser,
        prefer_ipv4: file_prefer_ipv4,
        expires_after_s: file_expires_after_s,
        reference_feeds: file_reference_feeds,
        top_traders: file_top_traders,
        read_endpoints: file_read_endpoints,
        window: file_window,
        builder: file_builder,
        testnet: file_testnet,
        mainnet: file_mainnet,
        guard: file_guard,
        extensions: file_extensions,
        keystore: file_keystore,
        keep_awake: file_keep_awake,
        recording: file_recording,
        path: _,
    } = file;
    // [`WindowSection`] too: the two notification switches are one choice (`notify_mode`), taken up;
    // the other two are decided when the desk starts
    let WindowSection {
        mode: run_window_mode,
        close_to_tray: run_close_to_tray,
        notifications: _,
        notify_fills: _,
    } = run_window;
    let WindowSection {
        mode: file_window_mode,
        close_to_tray: file_close_to_tray,
        notifications: _,
        notify_fills: _,
    } = file_window;

    let mut plan = Plan::default();
    if run_keep_awake != file_keep_awake {
        plan.live.push(Change::KeepAwake(*file_keep_awake));
    }
    if run_window.notify_mode() != file_window.notify_mode() {
        plan.live
            .push(Change::Notifications(file_window.notify_mode()));
    }
    // The switches that let the desk read from an outside host are taken up when they go off, and
    // only then: switching one on needs the consent of the desk, which names the hosts first, and
    // a line of a file read by a signal is not that (they are named with the other keys below).
    if *run_reference_feeds && !*file_reference_feeds {
        plan.live.push(Change::ReferenceFeedsOff);
    }
    if *run_top_traders && !*file_top_traders {
        plan.live.push(Change::TopTradersOff);
    }
    let ring = file_recording.ring_bytes(network);
    if run_recording.ring_bytes(network) != ring {
        plan.live.push(Change::Recording {
            network,
            bytes: ring,
        });
    }
    if run_guard != file_guard {
        plan.live.push(Change::Guard(Box::new(file_guard.clone())));
    }

    // What the desk reads once, when it starts (or when a switch starts a new core), what is too
    // dear to change by a signal, and what needs a consent a signal cannot give. The key names are
    // what kerf.toml calls them.
    let mut restart = |key: &'static str, changed: bool, why: &'static str| {
        if changed {
            plan.restart.push((key, why));
        }
    };
    restart(
        "bind",
        run_bind != file_bind,
        "the address is bound once, when the desk starts",
    );
    restart(
        "network",
        run_network != file_network,
        "the network is switched in the desk's header, never by a signal",
    );
    restart(
        "exec_mode",
        run_exec_mode != file_exec_mode,
        "PAPER and LIVE are switched in the desk (the LIVE lock), never by a signal",
    );
    restart(
        "allow_mainnet_live",
        run_allow_mainnet_live != file_allow_mainnet_live,
        "the mainnet LIVE latch is read when the desk starts: a signal never opens it",
    );
    restart(
        "reference_feeds",
        !*run_reference_feeds && *file_reference_feeds,
        "it makes the desk read public quotes from Binance, Bybit, OKX and Coinbase, which needs your consent: switch it on in Setup (it names the hosts first) or restart the desk; a signal only switches it off",
    );
    restart(
        "top_traders",
        !*run_top_traders && *file_top_traders,
        "it makes the desk read Hyperliquid's leaderboard file from stats-data.hyperliquid.xyz, which needs your consent: switch it on in Setup (it names the host first) or restart the desk; a signal only switches it off",
    );
    restart(
        "read_endpoints",
        run_read_endpoints != file_read_endpoints,
        "a read endpoint is a host the bots' reads go to, your choice in Setup (Feeds & MCP → Read endpoints, with its Test): a signal does not add one",
    );
    restart(
        "featured_dexs",
        run_featured_dexs != file_featured_dexs,
        "the markets are discovered when the desk starts",
    );
    restart(
        "agent_valid_days",
        run_agent_valid_days != file_agent_valid_days,
        "the agent's term is read when the desk starts",
    );
    restart(
        "open_browser",
        run_open_browser != file_open_browser,
        "it only matters when the desk starts",
    );
    restart(
        "prefer_ipv4",
        run_prefer_ipv4 != file_prefer_ipv4,
        "the desk's connections are made when it starts",
    );
    restart(
        "expires_after_s",
        run_expires_after_s != file_expires_after_s,
        "each core reads it when it starts",
    );
    restart(
        "window",
        run_window_mode != file_window_mode || run_close_to_tray != file_close_to_tray,
        "how the desk is shown is decided when it starts",
    );
    restart(
        "builder",
        differs(run_builder, file_builder),
        "the builder fee is fixed when the desk starts",
    );
    restart(
        "testnet",
        differs(run_testnet, file_testnet),
        "accounts and agent keys are changed in Setup, never by a signal",
    );
    restart(
        "mainnet",
        differs(run_mainnet, file_mainnet),
        "accounts and agent keys are changed in Setup, never by a signal",
    );
    restart(
        "keystore",
        differs(run_keystore, file_keystore),
        "the keys are opened when the desk starts",
    );
    restart(
        "extensions",
        differs(run_extensions, file_extensions),
        "the automation API is set up when the desk starts",
    );
    plan
}

/// What a reload did, for the log.
#[derive(Debug, Default)]
pub(crate) struct Report {
    /// the theme file's look: how many problems it has (`None`: the look could not be taken)
    pub theme_problems: Option<usize>,
    /// why kerf.toml was not read (`None`: it was, or there is none)
    pub config_problem: Option<String>,
    /// the keys taken up
    pub applied: Vec<&'static str>,
    /// the keys left as they are, and why
    pub ignored: Vec<(&'static str, String)>,
}

impl Report {
    /// The lines the desk writes: the first says what was done, one more for every key left alone.
    pub(crate) fn lines(&self) -> Vec<(bool, String)> {
        let mut lines = Vec::new();
        let theme = match self.theme_problems {
            Some(0) => "kerf-theme.toml read again".to_string(),
            Some(n) => {
                format!("kerf-theme.toml read again ({n} problem(s): see Setup -> Appearance)")
            }
            None => "kerf-theme.toml could not be read again".to_string(),
        };
        let config = match &self.config_problem {
            Some(problem) => format!("kerf.toml not read: {problem}"),
            None if self.applied.is_empty() => "kerf.toml read again: nothing to take up".into(),
            None => format!("kerf.toml read again: took up {}", self.applied.join(", ")),
        };
        lines.push((
            self.config_problem.is_none(),
            format!("SIGHUP: {theme}; {config}"),
        ));
        for (key, why) in &self.ignored {
            lines.push((
                false,
                format!("SIGHUP: kerf.toml `{key}` is not taken up: {why}"),
            ));
        }
        lines
    }
}

/// Reads `kerf-theme.toml` and `kerf.toml` again and takes up what can change in the running desk
/// (see the module's description). Never panics, never writes, never changes what a restart would.
pub(crate) async fn reload_from_disk(state: &Shared) -> Report {
    let mut report = Report::default();
    if state.stopping.load(Ordering::SeqCst) {
        report.config_problem = Some("the desk is shutting down".into());
        return report;
    }
    // the theme: a look at the file, now
    report.theme_problems = match state
        .core
        .read()
        .await
        .request(ApiRequest::Theme(crate::core::ThemeOp::Reload))
        .await
    {
        Ok(view) => Some(view["problems"].as_array().map_or(0, Vec::len)),
        Err(_) => None,
    };
    // the config
    let path = match state.cfg.read() {
        Ok(cfg) => cfg.path.clone(),
        Err(_) => {
            report.config_problem = Some("the config lock is poisoned".into());
            return report;
        }
    };
    let read = {
        let path = path.clone();
        tokio::task::spawn_blocking(move || path.exists().then(|| Config::load(&path))).await
    };
    let file = match read {
        Ok(Some(Ok(file))) => file,
        Ok(Some(Err(error))) => {
            report.config_problem = Some(format!("{error:#}"));
            return report;
        }
        Ok(None) => {
            report.config_problem = Some(format!("there is no {} to read", path.display()));
            return report;
        }
        Err(_) => {
            report.config_problem = Some("the file could not be read".into());
            return report;
        }
    };
    if file.newer_schema.is_some() {
        report.config_problem =
            Some("it was written by a newer KERF: it is read as far as this one understands it, and nothing is taken up from it".into());
        return report;
    }
    let network = state.core.read().await.network;
    let running = match state.cfg.read() {
        Ok(cfg) => cfg.clone(),
        Err(_) => {
            report.config_problem = Some("the config lock is poisoned".into());
            return report;
        }
    };
    let Plan { live, restart } = plan(&running, &file, network);
    for (key, why) in restart {
        report.ignored.push((key, why.to_string()));
    }
    for change in live {
        let key = change.key();
        match apply(state, change).await {
            Ok(()) => report.applied.push(key),
            Err(why) => report.ignored.push((key, why)),
        }
    }
    report
}

/// One change of the file, taken up the way Setup takes it up - except that the file is not
/// written: it is where the change came from.
async fn apply(state: &Shared, change: Change) -> Result<(), String> {
    let set = |edit: &dyn Fn(&mut Config)| -> Result<(), String> {
        let mut cfg = state
            .cfg
            .write()
            .map_err(|_| "the config lock is poisoned")?;
        edit(&mut cfg);
        Ok(())
    };
    match change {
        Change::KeepAwake(section) => {
            state
                .core
                .read()
                .await
                .request(ApiRequest::KeepAwake {
                    on: section.on,
                    display: section.display,
                })
                .await?;
            set(&|cfg| cfg.keep_awake = section)
        }
        Change::Notifications(mode) => {
            set(&|cfg| cfg.window.set_notify_mode(mode))?;
            crate::window::set_notify_mode(mode);
            // every page hears the choice with the hello that follows
            let _ = state.core.read().await.request(ApiRequest::Resync).await;
            Ok(())
        }
        Change::ReferenceFeedsOff => {
            if state.reference.cli() {
                return Err("KERF was started with --allow-reference-feeds, which wins over the file: start it without that option to turn the reference feeds off".into());
            }
            state.reference.set(false);
            set(&|cfg| cfg.reference_feeds = false)
        }
        Change::TopTradersOff => {
            if state.top_traders.cli() {
                return Err("KERF was started with --allow-top-traders, which wins over the file: start it without that option to turn Top traders off".into());
            }
            // the gate of the leaderboard host shuts at once; the core sees it at its next tick and
            // closes the streams, stops the polling and clears the ranking (`top_tick`)
            state.top_traders.set(false);
            set(&|cfg| cfg.top_traders = false)
        }
        Change::Recording { network, bytes } => {
            let (_, plan) = record_api::plan_ring(state, bytes).await?;
            if plan.shrink.is_some() {
                return Err("the new size is under what the recording holds, so it would drop recorded history: change it in Setup -> Recording, which shows what goes".into());
            }
            state
                .core
                .read()
                .await
                .request(ApiRequest::RecordSize { bytes })
                .await?;
            let file_ring = bytes;
            set(&|cfg| cfg.recording.set(network, file_ring))
        }
        Change::Guard(guard) => {
            let answer = state
                .core
                .read()
                .await
                .request(ApiRequest::GuardConfig(*guard.clone()))
                .await?;
            // what the guard accepted (it may have corrected a value) is what is in force
            let applied: GuardConfig =
                serde_json::from_value(answer["settings"].clone()).unwrap_or(*guard);
            set(&|cfg| cfg.guard = applied.clone())
        }
    }
}

/// What a `SIGHUP` is: the terminal the desk was started in has gone (it was started on one and
/// is on none now: the signal is the hangup it always was, and the desk stops the way Ctrl+C
/// stops it), or a request to read the files again. A desk started without a terminal (a service,
/// `nohup`, `--headless` in the background) always reads them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Hangup {
    Reload,
    Stop,
}

pub(crate) fn hangup(started_on_terminal: bool, on_terminal_now: bool) -> Hangup {
    if started_on_terminal && !on_terminal_now {
        Hangup::Stop
    } else {
        Hangup::Reload
    }
}

/// Whether any of the three standard streams of this process is a terminal.
pub(crate) fn on_terminal() -> bool {
    use std::io::IsTerminal;
    std::io::stdin().is_terminal()
        || std::io::stdout().is_terminal()
        || std::io::stderr().is_terminal()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::RecordingSection;

    fn same() -> Config {
        Config::default()
    }

    #[test]
    fn a_file_like_the_desk_asks_for_nothing() {
        let plan = plan(&same(), &same(), Network::Mainnet);
        assert!(plan.live.is_empty() && plan.restart.is_empty(), "{plan:?}");
    }

    /// What Setup applies in the running desk is taken from the file, key by key.
    #[test]
    fn the_settings_setup_applies_live_are_taken_up() {
        let mut file = same();
        file.keep_awake = KeepAwakeSection {
            on: true,
            display: true,
        };
        file.window.set_notify_mode(NotifyMode::All);
        file.recording = RecordingSection {
            mainnet_gb: Some(2.0),
            testnet_gb: Some(3.0),
        };
        file.guard.oracle_trip_pct = 9.0;
        // the desk has both switches that open a host on; the file has them off
        let mut running = same();
        running.reference_feeds = true;
        running.top_traders = true;
        let plan = plan(&running, &file, Network::Mainnet);
        assert!(plan.restart.is_empty(), "{:?}", plan.restart);
        let keys: Vec<&str> = plan.live.iter().map(Change::key).collect();
        assert_eq!(
            keys,
            [
                "keep_awake",
                "window.notifications",
                "reference_feeds",
                "top_traders",
                "recording",
                "guard"
            ]
        );
        assert!(plan.live.contains(&Change::Recording {
            network: Network::Mainnet,
            bytes: 2 << 30
        }));
        // the other network's ring is not the running desk's
        let mut other = same();
        other.recording.testnet_gb = Some(3.0);
        assert!(super::plan(&same(), &other, Network::Mainnet)
            .live
            .is_empty());
    }

    /// What a core reads when it starts, and what decides where the money goes, is never taken
    /// up by a signal: each key is named with its reason, and nothing of it is in `live`.
    #[test]
    fn what_needs_a_restart_is_named_and_never_applied() {
        let mut file = same();
        file.bind = "127.0.0.1:9999".into();
        file.network = match same().network {
            Network::Mainnet => Network::Testnet,
            Network::Testnet => Network::Mainnet,
        };
        file.exec_mode = ExecMode::Live;
        file.allow_mainnet_live = true;
        file.featured_dexs = vec!["abc".into()];
        file.open_browser = !same().open_browser;
        file.prefer_ipv4 = true;
        file.reference_feeds = true;
        file.top_traders = true;
        file.expires_after_s = 5;
        file.window.close_to_tray = !same().window.close_to_tray;
        file.testnet.account_address = "0x0000000000000000000000000000000000000001".into();
        file.mainnet.account_address = "0x0000000000000000000000000000000000000002".into();
        file.keystore.backend = crate::keystore::Backend::File;
        let plan = plan(&same(), &file, Network::Mainnet);
        assert!(plan.live.is_empty(), "{:?}", plan.live);
        let keys: Vec<&str> = plan.restart.iter().map(|(key, _)| *key).collect();
        for key in [
            "bind",
            "network",
            "exec_mode",
            "allow_mainnet_live",
            "featured_dexs",
            "open_browser",
            "prefer_ipv4",
            "reference_feeds",
            "top_traders",
            "expires_after_s",
            "window",
            "testnet",
            "mainnet",
            "keystore",
        ] {
            assert!(keys.contains(&key), "{key} is not named: {keys:?}");
        }
        assert!(plan.restart.iter().all(|(_, why)| !why.is_empty()));
    }

    /// A switch that lets the desk read from an outside host is never switched on by a reload:
    /// `true` in the file where the desk has `false` is named, with the way to switch it on; the
    /// other way round it is taken up. Both on, or both off, is nothing.
    #[test]
    fn a_switch_that_opens_a_host_is_taken_up_when_it_goes_off_and_only_named_when_it_goes_on() {
        let mut on = same();
        on.reference_feeds = true;
        on.top_traders = true;
        let plan_on = plan(&same(), &on, Network::Mainnet);
        assert!(plan_on.live.is_empty(), "{:?}", plan_on.live);
        let named: Vec<&str> = plan_on.restart.iter().map(|(key, _)| *key).collect();
        assert_eq!(named, ["reference_feeds", "top_traders"]);
        for (key, why) in &plan_on.restart {
            assert!(
                why.contains("consent") && why.contains("Setup"),
                "{key}: {why}"
            );
        }
        assert!(
            plan_on.restart[1].1.contains("stats-data.hyperliquid.xyz"),
            "Top traders names its host"
        );
        let plan_off = plan(&on, &same(), Network::Mainnet);
        assert!(plan_off.restart.is_empty(), "{:?}", plan_off.restart);
        let keys: Vec<&str> = plan_off.live.iter().map(Change::key).collect();
        assert_eq!(keys, ["reference_feeds", "top_traders"]);
        for config in [same(), on.clone()] {
            let nothing = plan(&config, &config, Network::Mainnet);
            assert!(nothing.live.is_empty() && nothing.restart.is_empty());
        }
    }

    /// The leaves of a config as the file has them: (path with dots, value). A section with
    /// nothing in it that differs from the defaults is not written, so it has no leaf.
    fn leaves(prefix: &str, value: &Value, out: &mut Vec<(String, Value)>) {
        match value {
            Value::Object(map) => {
                for (key, inner) in map {
                    let path = if prefix.is_empty() {
                        key.clone()
                    } else {
                        format!("{prefix}.{key}")
                    };
                    leaves(&path, inner, out);
                }
            }
            other => out.push((prefix.to_string(), other.clone())),
        }
    }

    /// Other values for a leaf: a flipped switch, a number one more, a string that is another
    /// (the enums take their words), a list with one more in it.
    fn other_values(leaf: &Value) -> Vec<Value> {
        match leaf {
            Value::Bool(on) => vec![json!(!on)],
            Value::Number(n) => vec![match n.as_u64() {
                Some(u) => json!(u + 1),
                None => json!(n.as_f64().unwrap_or(0.0) + 1.0),
            }],
            // a string that is another string, or another word of the enum or the time of the week
            // the leaf may be
            // (a cap of "none" becomes one of dollars)
            Value::String(text) => [json!(format!("{text}x")), json!("mainnet"), json!("live")]
                .into_iter()
                .chain([json!(5000.0)])
                .chain([json!("browser"), json!("file"), json!("auto")])
                .chain([json!("Mon 00:07"), json!("Tue 00:07")])
                .filter(|v| v != leaf)
                .collect(),
            Value::Array(items) => [json!("x"), json!({ "name": "x", "address": "0x1" })]
                .into_iter()
                .map(|extra| {
                    let mut more = items.clone();
                    more.push(extra);
                    Value::Array(more)
                })
                .collect(),
            _ => Vec::new(),
        }
    }

    /// No key of the config can change in the file and be passed over in silence: every leaf of the
    /// default config, changed on its own, is either taken up (and then it is one of the settings
    /// Setup changes live) or named as needing a restart, under the key the file calls it. The
    /// format's number is the one thing that is not a setting. `plan` takes the config apart
    /// without `..`, so a new key stops compiling there first; this walk is the second net - a key
    /// that is placed but not looked at (an `_` that hides a setting) fails here.
    #[test]
    fn reload_names_every_key() {
        let base = serde_json::to_value(same()).unwrap();
        let mut all = Vec::new();
        leaves("", &base, &mut all);
        assert!(
            all.len() >= 30,
            "the walk found only {} leaves: {all:?}",
            all.len()
        );
        // the keys a reload takes up; every other key of the file needs a restart (or a switch in
        // the desk) and is never in `live`
        let live_keys = ["keep_awake", "window.notifications", "guard"];
        let mut seen = std::collections::BTreeSet::new();
        for (path, leaf) in &all {
            let pointer = format!("/{}", path.replace('.', "/"));
            let file = other_values(leaf)
                .into_iter()
                .find_map(|value| {
                    let mut tree = base.clone();
                    *tree.pointer_mut(&pointer).unwrap() = value;
                    serde_json::from_value::<Config>(tree).ok()
                })
                .unwrap_or_else(|| panic!("the walk cannot change `{path}`: teach `other_values`"));
            let plan = plan(&same(), &file, Network::Mainnet);
            let named: Vec<&str> = plan
                .live
                .iter()
                .map(Change::key)
                .chain(plan.restart.iter().map(|(key, _)| *key))
                .collect();
            let want = match path.as_str() {
                "schema_version" => None,
                text if text.starts_with("window.notif") => Some("window.notifications"),
                text => text.split('.').next(),
            };
            assert_eq!(
                named,
                want.into_iter().collect::<Vec<_>>(),
                "`{path}` in the file"
            );
            if let Some(key) = want {
                seen.insert(key);
                let is_live = !plan.live.is_empty();
                assert_eq!(
                    is_live,
                    live_keys.contains(&key),
                    "`{path}`: live or restart"
                );
            }
            assert!(plan.restart.iter().all(|(_, why)| !why.is_empty()));
        }
        // every key of the file was walked (the recording section is only written when it is not
        // the default: it has its own check below)
        for key in base.as_object().unwrap().keys() {
            assert!(
                key == "schema_version" || seen.contains(key.as_str()),
                "`{key}` was not walked: {seen:?}"
            );
        }
        // the recording ring is the network's own: the desk's ring is taken up, the other
        // network's is nobody's business
        for (field, network, taken) in [
            ("mainnet_gb", Network::Mainnet, true),
            ("testnet_gb", Network::Testnet, true),
            ("testnet_gb", Network::Mainnet, false),
            ("mainnet_gb", Network::Testnet, false),
        ] {
            let mut tree = base.clone();
            tree["recording"] = json!({ field: 2.0 });
            let file: Config = serde_json::from_value(tree).unwrap();
            let plan = plan(&same(), &file, network);
            let keys: Vec<&str> = plan.live.iter().map(Change::key).collect();
            assert_eq!(
                keys,
                if taken { vec!["recording"] } else { vec![] },
                "{field} on {network:?}"
            );
            assert!(plan.restart.is_empty());
        }
    }

    /// The signal of a terminal that went away is the hangup it always was; anywhere else it is a
    /// request to read the files again.
    #[test]
    fn a_hangup_of_a_gone_terminal_stops_the_desk_and_any_other_reloads() {
        assert_eq!(hangup(true, false), Hangup::Stop);
        assert_eq!(hangup(true, true), Hangup::Reload);
        assert_eq!(hangup(false, false), Hangup::Reload);
        assert_eq!(hangup(false, true), Hangup::Reload);
    }

    fn desk(cfg: Config) -> Shared {
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8793".parse().unwrap());
        state.reference = reference_api::ReferenceSwitch::local();
        state.top_traders = top_traders_api::TopTradersSwitch::local();
        Arc::new(state)
    }

    /// A desk whose kerf.toml is on disk as the desk was started with it.
    fn desk_with_file(tag: &str) -> Shared {
        desk_with(tag, |_| {})
    }

    /// The same, started with `edit` made to the config (the file is written with it).
    fn desk_with(tag: &str, edit: impl FnOnce(&mut Config)) -> Shared {
        let dir = std::env::temp_dir().join(format!(
            "kerf-reload-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        edit(&mut cfg);
        cfg.save().unwrap();
        desk(Config::load(&cfg.path).unwrap())
    }

    fn edit_file(state: &Shared, edit: impl FnOnce(&mut Config)) -> std::path::PathBuf {
        let path = state.cfg.read().unwrap().path.clone();
        let mut file = Config::load(&path).unwrap();
        edit(&mut file);
        file.save().unwrap();
        path
    }

    /// SIGHUP on a hand-edited file: the Guard's settings and the reference feeds are taken up in
    /// the running desk; the address, the expiry and the mainnet LIVE latch are named and stay as
    /// they are; the file is not written; the desk's network and mode do not move.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sighup_takes_up_the_live_settings_and_names_what_it_leaves() {
        let state = desk_with_file("edit");
        let (network, mode) = {
            let core = state.core.read().await;
            (core.network, core.exec_mode)
        };
        let recover_before = state.cfg.read().unwrap().guard.recover_ms;
        let path = edit_file(&state, |file| {
            file.reference_feeds = true;
            file.top_traders = true;
            file.guard.recover_ms = recover_before + 1_000;
            file.bind = "127.0.0.1:9999".into();
            file.expires_after_s = 7;
            file.allow_mainnet_live = true;
            file.exec_mode = ExecMode::Live;
        });
        let written = std::fs::read(&path).unwrap();

        let report = reload_from_disk(&state).await;
        assert_eq!(report.config_problem, None, "{report:?}");
        assert_eq!(report.theme_problems, Some(0), "{report:?}");
        assert_eq!(report.applied, ["guard"], "{report:?}");
        let ignored: Vec<&str> = report.ignored.iter().map(|(key, _)| *key).collect();
        assert_eq!(
            ignored,
            [
                "bind",
                "exec_mode",
                "allow_mainnet_live",
                "reference_feeds",
                "top_traders",
                "expires_after_s"
            ],
            "{report:?}"
        );
        assert!(report.ignored.iter().all(|(_, why)| !why.is_empty()));
        {
            let cfg = state.cfg.read().unwrap();
            // the switches that open a host were not switched on by the signal
            assert!(!cfg.reference_feeds && !cfg.top_traders);
            assert_eq!(state.reference.view(&cfg)["enabled"], false);
            assert_eq!(state.top_traders.view(&cfg)["enabled"], false);
            assert_eq!(cfg.guard.recover_ms, recover_before + 1_000);
            // what needs a restart is as the desk has it
            assert_eq!(cfg.bind, Config::default().bind);
            assert_eq!(cfg.expires_after_s, Config::default().expires_after_s);
            assert!(!cfg.allow_mainnet_live);
            assert_eq!(cfg.exec_mode, Config::default().exec_mode);
        }
        let core = state.core.read().await;
        assert_eq!(
            (core.network, core.exec_mode),
            (network, mode),
            "never switched"
        );
        drop(core);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            written,
            "the file is only read"
        );

        // the same file again: nothing is new to the desk but what it could not take
        let again = reload_from_disk(&state).await;
        assert!(again.applied.is_empty(), "{again:?}");
        let lines = report.lines();
        assert!(
            lines[0].1.starts_with(
                "SIGHUP: kerf-theme.toml read again; kerf.toml read again: took up guard"
            ),
            "{lines:?}"
        );
        assert!(lines
            .iter()
            .any(|(_, line)| line.contains("`bind` is not taken up")));
    }

    /// The two switches that open an outside host (the reference feeds, Top traders): the file
    /// says off, and the running desk's gates shut at once and its config follows; the file says
    /// on again, and nothing is opened - each is named with the way to switch it on. The file is
    /// only read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sighup_switches_the_outside_hosts_off_and_never_on() {
        let state = desk_with("hosts", |cfg| {
            cfg.reference_feeds = true;
            cfg.top_traders = true;
        });
        {
            let cfg = state.cfg.read().unwrap();
            state.reference.at_start(false, &cfg);
            state.top_traders.at_start(false, &cfg);
            assert_eq!(state.reference.view(&cfg)["enabled"], true);
            assert_eq!(state.top_traders.view(&cfg)["enabled"], true);
        }
        let path = edit_file(&state, |file| {
            file.reference_feeds = false;
            file.top_traders = false;
        });
        let written = std::fs::read(&path).unwrap();
        let report = reload_from_disk(&state).await;
        assert_eq!(
            report.applied,
            ["reference_feeds", "top_traders"],
            "{report:?}"
        );
        assert!(report.ignored.is_empty(), "{report:?}");
        {
            let cfg = state.cfg.read().unwrap();
            assert!(!cfg.reference_feeds && !cfg.top_traders);
            assert_eq!(state.reference.view(&cfg)["enabled"], false);
            assert_eq!(state.top_traders.view(&cfg)["enabled"], false);
            assert_eq!(state.top_traders.view(&cfg)["source"], "off");
        }
        assert_eq!(
            std::fs::read(&path).unwrap(),
            written,
            "the file is only read"
        );

        // the file asks for them again: the signal opens nothing, and says what does
        edit_file(&state, |file| {
            file.reference_feeds = true;
            file.top_traders = true;
        });
        let report = reload_from_disk(&state).await;
        assert!(report.applied.is_empty(), "{report:?}");
        let ignored: Vec<&str> = report.ignored.iter().map(|(key, _)| *key).collect();
        assert_eq!(ignored, ["reference_feeds", "top_traders"], "{report:?}");
        assert!(report
            .ignored
            .iter()
            .all(|(_, why)| why.contains("consent")));
        {
            let cfg = state.cfg.read().unwrap();
            assert!(!cfg.reference_feeds && !cfg.top_traders);
            assert_eq!(state.reference.view(&cfg)["enabled"], false);
            assert_eq!(state.top_traders.view(&cfg)["enabled"], false);
        }
        let lines = report.lines();
        assert!(lines
            .iter()
            .any(|(_, line)| line.contains("kerf.toml `top_traders` is not taken up: it makes the desk read Hyperliquid's leaderboard file")));
    }

    /// What the start option holds on, a reload does not switch off: it is named, with the option.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sighup_does_not_switch_off_what_a_start_option_holds_on() {
        let state = desk_with("options", |cfg| {
            cfg.reference_feeds = true;
            cfg.top_traders = true;
        });
        {
            let cfg = state.cfg.read().unwrap();
            state.reference.at_start(true, &cfg);
            state.top_traders.at_start(true, &cfg);
        }
        edit_file(&state, |file| {
            file.reference_feeds = false;
            file.top_traders = false;
        });
        let report = reload_from_disk(&state).await;
        assert!(report.applied.is_empty(), "{report:?}");
        let ignored: Vec<(&str, &String)> = report.ignored.iter().map(|(k, w)| (*k, w)).collect();
        assert_eq!(ignored.len(), 2, "{report:?}");
        assert!(
            ignored[0].1.contains("--allow-reference-feeds"),
            "{ignored:?}"
        );
        assert!(ignored[1].1.contains("--allow-top-traders"), "{ignored:?}");
        let cfg = state.cfg.read().unwrap();
        assert!(
            cfg.reference_feeds && cfg.top_traders,
            "the desk is as it was"
        );
        assert_eq!(state.reference.view(&cfg)["enabled"], true);
        assert_eq!(state.top_traders.view(&cfg)["enabled"], true);
    }

    /// A file that is not there, or cannot be parsed, changes nothing and says why; the theme is
    /// still looked at.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sighup_on_a_file_that_cannot_be_read_changes_nothing() {
        let state = desk_with_file("broken");
        let path = state.cfg.read().unwrap().path.clone();
        std::fs::write(&path, "bind = [\n").unwrap();
        let report = reload_from_disk(&state).await;
        assert!(report.config_problem.is_some(), "{report:?}");
        assert!(report.applied.is_empty() && report.ignored.is_empty());
        assert_eq!(report.theme_problems, Some(0));
        assert!(report.lines()[0].1.contains("kerf.toml not read"));
        std::fs::remove_file(&path).unwrap();
        let report = reload_from_disk(&state).await;
        assert!(
            report
                .config_problem
                .as_deref()
                .is_some_and(|p| p.contains("there is no")),
            "{report:?}"
        );
        assert!(state.cfg.read().unwrap().guard == GuardConfig::default());
    }

    /// A recording size cannot be taken up by a desk that does not record (here: offline); it is
    /// named with the reason and the size in force stays.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sighup_names_a_recording_size_the_desk_cannot_take_up() {
        let state = desk_with_file("ring");
        edit_file(&state, |file| {
            file.recording = RecordingSection {
                mainnet_gb: Some(2.0),
                testnet_gb: Some(2.0),
            };
        });
        let report = reload_from_disk(&state).await;
        assert!(report.applied.is_empty(), "{report:?}");
        let (key, why) = &report.ignored[0];
        assert_eq!(*key, "recording");
        assert!(why.contains("does not record"), "{why}");
        assert!(state.cfg.read().unwrap().recording.is_default());
    }

    #[test]
    fn the_report_says_what_was_done_and_names_every_key_left_alone() {
        let report = Report {
            theme_problems: Some(0),
            config_problem: None,
            applied: vec!["guard"],
            ignored: vec![("bind", "the address is bound once".into())],
        };
        let lines = report.lines();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].1.contains("took up guard"), "{:?}", lines[0]);
        assert!(lines[1]
            .1
            .contains("`bind` is not taken up: the address is bound once"));
        let broken = Report {
            theme_problems: None,
            config_problem: Some("line 3: expected a value".into()),
            ..Report::default()
        };
        assert!(broken.lines()[0].1.contains("kerf.toml not read: line 3"));
    }
}
