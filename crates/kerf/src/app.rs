// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Launch modes, the command line and the local HTTP server.
//!
//! Desktop (`kerf.exe` started without arguments, e.g. by a double-click) runs the safe default,
//! simulated execution on mainnet market data (`--network testnet` for testnet),
//! opens the browser and shows fatal errors in a message box (there is no console). If a desk
//! already runs on the same config folder, it says so, opens that one in the browser and exits.
//!
//! Console (`kerf-cli`, on Windows `kerf-cli.exe`, and `kerf.exe` with arguments) is the
//! usual command-line tool.
//!
//! A desk writes `kerf.log` next to its config however it was started, and only one desk runs per
//! config folder (`DeskLock`).

use crate::config::{Config, ExecMode};
use crate::{api, cli, core, verify};
use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use hl_core::Network;
use std::ffi::OsString;
use std::future::IntoFuture;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Frontend {
    /// `kerf.exe`: GUI subsystem on Windows, no console window
    Desktop,
    /// `kerf-cli`
    Console,
}

#[derive(Parser, Debug)]
#[command(
    name = "kerf",
    // Usage lines say `kerf` whichever file was started (kerf.exe, kerf-cli).
    bin_name = "kerf",
    version,
    about = "KERF - Microstructure Execution Desk. A local, non-custodial execution terminal for Hyperliquid perps and HIP-3 markets.\n\nTo start the desk, run `kerf` with nothing after it. It opens in PAPER mode: simulated fills on live mainnet market data, and nothing is sent to the exchange.",
    after_help = "A paper start always comes up on mainnet unless --network testnet says otherwise; the network picked in the desk's header applies to that session only.\n\nFour commands for testnet and development are left out of the list above: bench, approve-agent, approve-builder-fee and verify-builder. They still run, and docs/commands.md describes them."
)]
pub struct Cli {
    /// Config file. Default: the KERF_CONFIG variable; else a kerf.toml next to the program when
    /// one is already there, in a writable folder that is no system or program folder; else your
    /// user folder (%APPDATA%\kerf, ~/Library/Application Support/kerf or ~/.config/kerf). The
    /// working directory is never searched. An older hl-edge.toml is read and saved as kerf.toml
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,
    /// Serve the running desk's MCP server over stdio, for an AI client that starts a program
    /// (an MCP client). Read-only tools by default; with May propose orders on, an
    /// agent can propose an order that a person confirms on the desk. No tool places one. Switch
    /// MCP on in Setup first
    #[arg(long)]
    pub mcp: bool,
    /// With --mcp: where the desk listens, when it was started with --bind (default: bind in the
    /// config)
    #[arg(long = "bind", id = "mcp_bind", requires = "mcp")]
    pub mcp_bind: Option<String>,
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Args, Debug, Default, Clone, PartialEq)]
pub struct RunArgs {
    /// testnet or mainnet (default: PAPER starts on mainnet market data; a LIVE start follows `network` in kerf.toml)
    #[arg(long, value_parser = network_arg)]
    pub network: Option<Network>,
    /// Simulate execution locally against live market data
    #[arg(long, conflicts_with = "live")]
    pub paper: bool,
    /// Send real orders signed by the agent wallet
    #[arg(long)]
    pub live: bool,
    /// Address to listen on, loopback only (default: bind in the config, 127.0.0.1:8787)
    #[arg(long)]
    pub bind: Option<String>,
    /// Show the desk in the system browser instead of its own window
    #[arg(long, conflicts_with = "headless")]
    pub browser: bool,
    /// Show nothing: serve the desk for a browser opened by hand (the address is printed and
    /// written to kerf.log)
    #[arg(long)]
    pub headless: bool,
    /// The older name of --headless
    #[arg(long, hide = true)]
    pub no_open: bool,
    /// Also read the public market data of Binance, Bybit, OKX and Coinbase for reference prices
    /// and the Perp Pulse, and take News-to-Trade headlines (read-only: no key, no order; off
    /// unless given or switched on in Setup, which keeps the choice in kerf.toml; this option
    /// wins over that switch)
    #[arg(long)]
    pub allow_reference_feeds: bool,
    /// Also read Hyperliquid's public leaderboard file (stats-data.hyperliquid.xyz, about 39 MB an
    /// hour) for Top traders in X-Ray: the best traders by profit and their positions (read-only:
    /// no key, no order; off unless given or switched on in Setup, which keeps the choice in
    /// kerf.toml; this option wins over that switch)
    #[arg(long)]
    pub allow_top_traders: bool,
    /// Let the MCP server offer backtests of KERF Script (still only with read-only switched off
    /// in Setup -> MCP)
    #[arg(long)]
    pub mcp_allow_backtest: bool,
    /// Switch the local automation API (/api/ext/v1: intents, signals, the event stream) on for
    /// this run, without a click in Setup and without touching kerf.toml. The tokens are made
    /// next to the config if they are not there yet and stay mandatory.
    #[arg(long)]
    pub api: bool,
    /// Switch the MCP server on for this run (read-only unless Setup says otherwise), without a
    /// click in Setup and without touching its saved switch. Its token stays mandatory.
    #[arg(long)]
    pub mcp_server: bool,
}

#[derive(Subcommand, Debug, PartialEq)]
// parsed once at the start: the size of the replay's switches is not worth a box
#[allow(clippy::large_enum_variant)]
pub enum Command {
    /// Start the desk (the default, in paper mode)
    Run(RunArgs),
    /// Write a default config file
    Init,
    /// Read-only check of market discovery: asset ids, fees, growth mode, live book
    Scan {
        /// testnet or mainnet
        #[arg(long, default_value = "mainnet", value_parser = network_arg)]
        network: Network,
        /// HIP-3 dex to list ("" for validator perps)
        #[arg(long, default_value = "xyz")]
        dex: String,
        /// Rows of the market table to print, the most traded first
        #[arg(long, default_value_t = 15)]
        limit: usize,
        /// Market to probe over REST and WebSocket (default: the most traded one)
        #[arg(long)]
        book: Option<String>,
    },
    /// Verify our signatures against the real API (testnet, or --network mainnet) using a throw-away key
    Doctor {
        /// testnet or mainnet (nothing can trade on either: no account knows the key)
        #[arg(long, default_value = "testnet", value_parser = network_arg)]
        network: Network,
    },
    /// Measure local signing and decision latency
    #[command(hide = true)]
    Bench,
    /// Record the L2 order book and trades of a market into a file (public market data only)
    Record(crate::l2cli::RecordArgs),
    /// Replay a recording: what the desk's Smart Maker settings would have got on that tape
    Replay(crate::l2cli::ReplayArgs),
    /// Execution cost tools: `kerf cost reconcile --address 0x...` checks an account's fees
    /// against the fee formula, fill by fill (public reads only: no key, nothing signed)
    Cost(crate::cost_cli::CostArgs),
    /// KERF as a service of a Linux server of your own: install, status, as, live, uninstall
    Server(crate::server_cli::ServerArgs),
    /// The bots of the desk running on this config: new, list, checklist
    Bots(crate::server_cli::BotsArgs),
    /// Print what this binary was built with: version, build kind, builder address, repository
    BuildInfo,
    /// Generate the agent (API) wallet on this machine
    AgentNew {
        /// testnet or mainnet: each network has an agent key of its own
        #[arg(long, default_value = "testnet", value_parser = network_arg)]
        network: Network,
        /// Replace an existing agent key (the new agent has to be approved again)
        #[arg(long)]
        force: bool,
    },
    /// Open or close the mainnet LIVE lock (allow_mainnet_live in kerf.toml) without editing the
    /// file; the desk's Setup does the same from its Go Live step
    MainnetLive {
        /// unlock, lock or status
        #[arg(value_parser = ["unlock", "lock", "status"])]
        action: String,
        /// Do not ask to type LIVE before unlocking (for scripts)
        #[arg(long)]
        yes: bool,
    },
    /// Approve the agent wallet with the main key from $HL_MAIN_KEY (testnet helper)
    #[command(hide = true)]
    ApproveAgent {
        /// testnet or mainnet
        #[arg(long, default_value = "testnet", value_parser = network_arg)]
        network: Network,
        /// Read the main key for mainnet too (without it a mainnet approval is refused: the
        /// desk's Setup signs in your browser wallet and needs no key here)
        #[arg(long)]
        yes_mainnet: bool,
    },
    /// Approve the builder fee with the main key from $HL_MAIN_KEY (testnet helper)
    #[command(hide = true)]
    ApproveBuilderFee {
        /// testnet or mainnet
        #[arg(long, default_value = "testnet", value_parser = network_arg)]
        network: Network,
        /// Read the main key for mainnet too (without it a mainnet approval is refused: the
        /// desk's Setup signs in your browser wallet and needs no key here)
        #[arg(long)]
        yes_mainnet: bool,
    },
    /// Open the desk that runs on this config (a headless one included) in the system browser,
    /// signed in; `--print` only prints the link
    Attach {
        /// print the sign-in link instead of opening it
        #[arg(long)]
        print: bool,
    },
    /// Live check with one small real order, on testnet: does an order keep its builder fee after batchModify?
    #[command(hide = true)]
    VerifyBuilder {
        /// testnet only (mainnet is refused: the check places a real order)
        #[arg(long, default_value = "testnet", value_parser = network_arg)]
        network: Network,
        /// Market to use
        #[arg(long, default_value = "BTC")]
        coin: String,
        /// Order size in USD (kept tiny; must be >= 10)
        #[arg(long, default_value_t = 12.0)]
        usd: f64,
        /// How long to wait for a passive fill before forcing one with an IOC replacement
        #[arg(long, default_value_t = 20)]
        passive_secs: u64,
    },
}

/// `--network`: clap prints this after "invalid value 'x' for '--network <NETWORK>':".
pub(crate) fn network_arg(text: &str) -> Result<Network, String> {
    text.parse()
        .map_err(|_| "expected testnet or mainnet".to_string())
}

/// What runs when no command is given: simulated execution on live mainnet data
/// (`Config::start_network`: a paper start is on mainnet unless `--network` says otherwise).
pub fn default_run() -> RunArgs {
    RunArgs {
        paper: true,
        ..RunArgs::default()
    }
}

pub fn resolve(command: Option<Command>) -> Command {
    command.unwrap_or_else(|| Command::Run(default_run()))
}

/// `key=value` lines a build script can check: what this binary carries, not what the source
/// tree says.
fn build_info() -> String {
    format!(
        "version={}
kind={}
builder={}
repo={}
window={}
",
        env!("CARGO_PKG_VERSION"),
        crate::config::build_kind(),
        crate::config::DEFAULT_BUILDER_ADDRESS,
        crate::config::REPO_URL,
        if crate::window::NATIVE_BUILT {
            "native"
        } else {
            "browser"
        }
    )
}

/// Where the log goes: `kerf.log` next to the config whenever a desk is served, however it was
/// started (a double click, `kerf.exe run --network testnet`, `kerf-cli run`). The other
/// commands print to the console only.
fn log_file(command: &Command, config_path: &Path) -> Option<PathBuf> {
    matches!(command, Command::Run(_)).then(|| config_path.with_file_name(LOG_FILE))
}

/// The log file of a config folder.
const LOG_FILE: &str = "kerf.log";

/// `kerf --mcp`: the MCP server of the desk running on this config, over stdio
/// (`crate::mcp_stdio`). The config is only read: the desk owns the folder.
fn mcp_bridge(config_path: &Path, bind: Option<&str>) -> Result<()> {
    let cfg = Config::load(config_path)?;
    crate::mcp_stdio::run(&cfg.dir(), bind.unwrap_or(&cfg.bind))
}

/// Entry point of both binaries
pub fn start(frontend: Frontend) -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().collect();
    let desktop = frontend == Frontend::Desktop && args.len() <= 1;
    let mcp = args.iter().skip(1).any(|a| a == "--mcp");
    if frontend == Frontend::Desktop && !desktop && !mcp {
        // kerf.exe used from a terminal: print into that terminal.
        attach_parent_console();
    }
    let cli = match Cli::try_parse_from(&args) {
        Ok(cli) => cli,
        Err(error) => {
            let _ = error.print();
            return if error.use_stderr() {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            };
        }
    };
    let chosen = crate::places::choose(
        &crate::places::Places::from_environment(cli.config.as_deref()),
        &crate::places::write_probe,
    );
    let config_path = chosen.path.clone();
    if cli.mcp {
        if cli.command.is_some() {
            eprintln!("error: --mcp takes no command: `kerf --mcp [--config <kerf.toml>]`");
            return ExitCode::from(2);
        }
        // stdout carries the protocol and nothing else: no log, no console attached
        return match mcp_bridge(&config_path, cli.mcp_bind.as_deref()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("kerf --mcp: {error:#}");
                ExitCode::FAILURE
            }
        };
    }
    let command = resolve(cli.command);
    // The per-user folder is made before anything is opened in it (kerf.log is the first file).
    let place_lines = if matches!(command, Command::Run(_)) || writes_desk_folder(&command) {
        crate::places::prepare(&chosen)
    } else {
        Vec::new()
    };
    let mut desk = match open_desk(&command, &config_path) {
        Ok(desk) => desk,
        Err(running) if matches!(command, Command::Run(_)) => {
            return show_running_desk(&running, &config_path, &command, desktop)
        }
        Err(running) => {
            eprintln!("error: {}", beside_desk(&running, &config_path));
            return ExitCode::FAILURE;
        }
    };
    let (log, log_error) = match desk.log.take() {
        Some(Ok(log)) => (Some(log), None),
        Some(Err(error)) => (None, Some(error)),
        None => (None, None),
    };
    init_logging(log, !desktop);
    log_panics();
    // (the one-shot commands print to the console only: their output is read by scripts)
    if matches!(command, Command::Run(_)) {
        for line in &place_lines {
            tracing::warn!("{line}");
        }
    }
    let lock_error = match (&command, &desk.lock) {
        (Command::Run(_), Some(Err(error))) => Some(error),
        _ => None,
    };
    let trouble = folder_trouble(&config_path, lock_error, log_error.as_ref());
    for line in &trouble {
        tracing::warn!("{line}");
    }
    // A double-clicked kerf.exe has no console for these lines and, without kerf.log, no file
    // either: a box says them, on a thread of its own so that the desk starts meanwhile.
    #[cfg(windows)]
    if desktop && !trouble.is_empty() {
        let text = trouble.join("\n\n");
        std::thread::spawn(move || info_box(&text));
    }

    let serves_desk = matches!(command, Command::Run(_));
    let result = (|| -> Result<()> {
        // What this binary is and how fast it signs do not depend on kerf.toml: a config that
        // cannot be read must not keep `build-info` from the build scripts that ask it.
        let mut cfg = if serves_desk {
            // a damaged kerf.toml does not keep the desk from starting: it is set aside
            let (cfg, note) = Config::load_for_desk(&config_path)?;
            if let Some(note) = note {
                tracing::error!("{note}");
                crate::core::note_at_start(true, note);
            }
            cfg
        } else if reads_config(&command) {
            Config::load(&config_path)?
        } else {
            Config::default()
        };
        // Agent key files of older versions go into the key store, by the one process that
        // holds the folder (a desk, or agent-new).
        if desk.lock.as_ref().is_some_and(|lock| lock.is_ok()) {
            for note in cfg.migrate_agent_keys() {
                if serves_desk {
                    tracing::warn!("{note}");
                    crate::core::note_at_start(false, note);
                } else {
                    println!("{note}");
                }
            }
        }
        // (RC7 «B») the person's read endpoints, their keys from the key store
        if serves_desk {
            for note in crate::read_endpoints::load(&cfg) {
                tracing::warn!("read endpoint left out: {note}");
                crate::core::note_at_start(false, format!("read endpoint left out: {note}"));
            }
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .context("the async runtime could not start")?;
        match command {
            Command::Run(args) => {
                let lock = desk.lock.as_mut().and_then(|lock| lock.as_mut().ok());
                let shown = crate::window::shown_for(
                    args.headless || args.no_open,
                    args.browser,
                    cfg.open_browser,
                    cfg.window.mode,
                );
                #[cfg(kerf_shell)]
                if shown == crate::window::Shown::Native {
                    let settings = cfg.window.clone();
                    let data = cfg.dir().join(crate::shell::WEBVIEW_DIR);
                    let runtime = &runtime;
                    return crate::shell::serve_in_window(settings, data, move |link| {
                        runtime.block_on(run(cfg, args, frontend, lock, Opener::Window(link)))
                    });
                }
                let opener = match shown {
                    crate::window::Shown::None => Opener::Nothing,
                    _ => Opener::Browser,
                };
                runtime.block_on(run(cfg, args, frontend, lock, opener))
            }
            Command::Init => {
                if cfg.path.exists() {
                    println!("{} already exists", cfg.path.display());
                } else {
                    cfg.save()?;
                    println!("wrote {}", cfg.path.display());
                }
                Ok(())
            }
            Command::Scan {
                network,
                dex,
                limit,
                book,
            } => runtime.block_on(cli::scan(&cfg, network, &dex, limit, book)),
            Command::Doctor { network } => runtime.block_on(cli::doctor(&cfg, network)),
            Command::Bench => cli::bench(),
            Command::Record(args) => runtime.block_on(crate::l2cli::record(&args, &cfg.dir())),
            Command::Replay(args) => crate::l2cli::replay(&args, &cfg.dir()),
            Command::Cost(args) => runtime.block_on(crate::cost_cli::run(&args)),
            Command::Server(args) => crate::server_cli::server(&args),
            Command::Bots(args) => runtime.block_on(crate::server_cli::bots(&cfg, &args)),
            Command::BuildInfo => {
                print!("{}", build_info());
                Ok(())
            }
            Command::AgentNew { network, force } => cli::agent_new(&mut cfg, network, force),
            Command::MainnetLive { action, yes } => {
                let typed = (action == "unlock" && !yes).then(|| {
                    println!(
                        "This opens LIVE trading on Hyperliquid MAINNET for {}.",
                        cfg.path.display()
                    );
                    println!("Type LIVE and press Enter to confirm:");
                    let mut line = String::new();
                    let _ = std::io::stdin().read_line(&mut line);
                    line
                });
                println!(
                    "{}",
                    cli::mainnet_live(&mut cfg, &action, typed.as_deref())?
                );
                Ok(())
            }
            Command::Attach { print } => attach(&cfg, print),
            Command::ApproveAgent {
                network,
                yes_mainnet,
            } => runtime.block_on(cli::approve_agent(&cfg, network, yes_mainnet)),
            Command::ApproveBuilderFee {
                network,
                yes_mainnet,
            } => runtime.block_on(cli::approve_builder_fee(&cfg, network, yes_mainnet)),
            Command::VerifyBuilder {
                network,
                coin,
                usd,
                passive_secs,
            } => runtime.block_on(verify::verify_builder(
                &cfg,
                network,
                &coin,
                usd,
                passive_secs,
            )),
        }
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            // A desk's failure belongs in kerf.log. A one-shot command has no log: its logger
            // would only print the same sentence a second time.
            if serves_desk {
                tracing::error!("{error:#}");
            }
            // The folder is free before the box waits for a click: starting again then is not
            // taken for a second desk.
            drop(desk);
            if desktop {
                message_box(&format!("{error:#}"));
            } else {
                eprintln!("error: {error:#}");
            }
            ExitCode::FAILURE
        }
    }
}

/// The log level can be set with `KERF_LOG` (trace, debug, info, warn, error). `console`: there
/// is a terminal to print to as well (everything but a double-clicked kerf.exe).
fn init_logging(file: Option<RotatingLog>, console: bool) {
    let level = match std::env::var("KERF_LOG")
        .or_else(|_| std::env::var("HL_EDGE_LOG"))
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "trace" => tracing::Level::TRACE,
        "debug" => tracing::Level::DEBUG,
        "warn" => tracing::Level::WARN,
        "error" => tracing::Level::ERROR,
        _ => tracing::Level::INFO,
    };
    // A line that cannot be written is lost. The library would say so with `eprintln!`, and that panics when the standard
    // error cannot be written either (a file on the same full disk): a release build ends there.
    let builder = tracing_subscriber::fmt()
        .with_max_level(level)
        .with_target(false)
        .log_internal_errors(false);
    match file {
        Some(log) => builder
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(LogSink { log, console }))
            .init(),
        // Colour codes only for a terminal: redirected into a file they are noise.
        None => builder
            .compact()
            .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
            .init(),
    }
}

/// A panic ends a release build at once (`panic = "abort"`): its message and location go to
/// kerf.log first, since a double-clicked kerf.exe has no console for the default report.
fn log_panics() {
    let report = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        tracing::error!("panic: {info}");
        report(info);
    }));
}

/// What `run` logs on this thread, as kerf.log would hold it.
#[cfg(test)]
pub(crate) fn captured_log(run: impl FnOnce()) -> String {
    struct Lines(Arc<std::sync::Mutex<Vec<u8>>>);
    impl Write for Lines {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let lines = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = lines.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_target(false)
        .with_writer(move || Lines(sink.clone()))
        .finish();
    tracing::subscriber::with_default(subscriber, run);
    let bytes = lines.lock().unwrap();
    String::from_utf8_lossy(&bytes).to_string()
}

/// The folder of a config file (`.` when the path has none): the desk's files live there.
fn folder_of(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// What a start opens in the config folder before anything else.
struct DeskFiles {
    /// the folder's lock, for a desk and the commands that write into its folder (`Err`: it could
    /// not be made, see `DeskLock::acquire`); none for the other commands
    lock: Option<std::io::Result<DeskLock>>,
    /// kerf.log, for a desk (`Err`: it could not be opened); none for the other commands
    log: Option<std::io::Result<RotatingLog>>,
}

/// What a desk says when it starts without its lock or its log file: it runs anyway, since a
/// folder that cannot be written (read-only, missing, a file held by another program) must not
/// keep a position from being managed. One line per problem, with what to do about it.
fn folder_trouble(
    config_path: &Path,
    lock: Option<&std::io::Error>,
    log: Option<&std::io::Error>,
) -> Vec<String> {
    let folder = folder_of(config_path);
    if (lock.is_some() || log.is_some()) && !folder.is_dir() {
        return vec![format!(
            "the folder {} does not exist: KERF runs, but saves nothing there (no kerf.log, no journal, no settings). Create the folder, or pass --config with a path in an existing one.",
            folder.display()
        )];
    }
    let mut lines = Vec::new();
    if let Some(error) = log {
        lines.push(format!(
            "{} cannot be opened ({error}): this session writes no log file. Close the program that holds it, or make the folder writable, and start KERF again.",
            folder.join(LOG_FILE).display()
        ));
    }
    if let Some(error) = lock {
        lines.push(format!(
            "{} cannot be made ({error}): a second desk started on this folder would not be refused. Make the folder writable, and until then start KERF only once.",
            folder.join(LOCK_FILE).display()
        ));
    }
    lines
}

/// Every command but the two that only describe or measure this binary.
fn reads_config(command: &Command) -> bool {
    !matches!(command, Command::BuildInfo | Command::Bench)
}

/// The commands that write into the config folder (kerf.toml, the agent key): never while a desk
/// runs there, since the desk works from those files. Setup in the desk does the same jobs.
fn writes_desk_folder(command: &Command) -> bool {
    match command {
        Command::Init | Command::AgentNew { .. } => true,
        // reading the lock writes nothing
        Command::MainnetLive { action, .. } => action != "status",
        _ => false,
    }
}

/// Why such a command is refused next to a running desk.
fn beside_desk(running: &RunningDesk, config_path: &Path) -> String {
    let folder = folder_of(config_path);
    if !running.described() {
        return foreign_holder(&folder);
    }
    format!(
        "{}: this command writes into its folder ({}); quit that desk first (QUIT ENGINE), or do it in the desk's Setup",
        running.message(),
        folder.display()
    )
}

/// The lock is held, but what the file says is not a desk's: KERF writes its PID the moment it
/// takes the lock, so another program has the file open.
fn foreign_holder(folder: &Path) -> String {
    format!(
        "{} is held by another program and names no KERF desk. Close the program that has it open and start KERF again, or use a config in another folder (--config).",
        folder.join(LOCK_FILE).display()
    )
}

/// A desk takes its folder's lock first, and only a desk that holds it opens kerf.log (and later
/// its journal, its session file and kerf.network). `Err`: another desk runs on this folder, and
/// nothing of the folder was opened. `init` and `agent-new` hold the lock while they write; the
/// commands that serve no desk take no lock and keep printing to the console only.
fn open_desk(command: &Command, config_path: &Path) -> Result<DeskFiles, RunningDesk> {
    let lock = match command {
        command if matches!(command, Command::Run(_)) || writes_desk_folder(command) => {
            match DeskLock::acquire(&folder_of(config_path)) {
                Ok(lock) => Some(Ok(lock)),
                Err(LockError::Held(running)) => return Err(running),
                Err(LockError::Io(error)) => Some(Err(error)),
            }
        }
        _ => None,
    };
    let log = log_file(command, config_path).map(|path| RotatingLog::open(path, LOG_LIMIT));
    Ok(DeskFiles { lock, log })
}

/// The lock file of a config folder.
const LOCK_FILE: &str = "kerf.lock";

/// One desk per config folder. kerf.log, the journals, kerf.network and the browser-session files
/// live next to the config, and a second desk there - on the same port or another one - would
/// write the same files. A desk keeps `kerf.lock` in its folder open for as long as it runs, in a
/// way no other process can share: on Windows nobody else may open it to write, elsewhere it holds
/// an exclusive `flock`. The operating system lets go of it when the process ends, however it ends,
/// so a desk that crashed never blocks the next start; what the file says (`pid=`, `address=`) is
/// only for the message a second start shows. A desk whose config is in another folder has a lock
/// of its own and runs alongside.
struct DeskLock {
    file: std::fs::File,
}

/// The desk that holds a folder's lock, as its lock file describes it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct RunningDesk {
    pid: Option<u32>,
    address: Option<std::net::SocketAddr>,
}

enum LockError {
    /// another desk runs on this folder
    Held(RunningDesk),
    /// the lock file cannot be made (a folder that does not exist, no right to write there)
    Io(std::io::Error),
}

impl DeskLock {
    fn acquire(dir: &Path) -> Result<DeskLock, LockError> {
        let path = dir.join(LOCK_FILE);
        // A virus scanner or a sync client may hold the file for a moment: asked again for half a
        // second before it counts as another desk's.
        let mut attempts = 0;
        loop {
            match take_lock(&path) {
                Ok(Some(file)) => {
                    let mut lock = DeskLock { file };
                    lock.describe(None);
                    return Ok(lock);
                }
                Ok(None) if attempts < 10 => {
                    attempts += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                Ok(None) => return Err(LockError::Held(read_lock_file(&path))),
                Err(error) => return Err(LockError::Io(error)),
            }
        }
    }

    /// What a second start reports: this process, and the address once the desk listens.
    fn describe(&mut self, address: Option<std::net::SocketAddr>) {
        use std::io::{Seek, SeekFrom};
        let mut text = format!("pid={}\n", std::process::id());
        if let Some(address) = address {
            text.push_str(&format!("address={address}\n"));
        }
        let file = &mut self.file;
        let _ = file
            .set_len(0)
            .and_then(|()| file.seek(SeekFrom::Start(0)))
            .and_then(|_| file.write_all(text.as_bytes()));
    }
}

/// Opens the lock file and takes the lock; `None` while another process holds it.
fn take_lock(path: &Path) -> std::io::Result<Option<std::fs::File>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ alone: others may read what it says, nobody may open it to write.
        options.share_mode(0x1);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        // ERROR_SHARING_VIOLATION: another process has it open
        Err(error) if cfg!(windows) && error.raw_os_error() == Some(32) => return Ok(None),
        Err(error) => return Err(error),
    };
    #[cfg(not(windows))]
    {
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(error)) => return Err(error),
        }
    }
    Ok(Some(file))
}

fn read_lock_file(path: &Path) -> RunningDesk {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let value = |key: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .map(str::trim)
    };
    RunningDesk {
        pid: value("pid").and_then(|v| v.parse().ok()),
        address: value("address").and_then(|v| v.parse().ok()),
    }
}

impl RunningDesk {
    /// "KERF is already running on port 8787 (PID 1234)", with what its lock file says
    fn message(&self) -> String {
        let mut text = String::from("KERF is already running");
        if let Some(address) = self.address {
            text.push_str(&format!(" on port {}", address.port()));
        }
        if let Some(pid) = self.pid {
            text.push_str(&format!(" (PID {pid})"));
        }
        text
    }

    /// The lock file names a desk. One left by a killed desk does too, but then nothing holds it;
    /// a held file that names none (empty, garbage) is some other program's doing.
    fn described(&self) -> bool {
        self.pid.is_some() || self.address.is_some()
    }
}

/// What a second start does about the desk that holds the folder.
#[derive(Debug, PartialEq, Eq)]
enum SecondStart {
    /// A desk answers at the address its lock file names: say so and show it.
    Show(std::net::SocketAddr),
    /// Nothing to show, and nothing wrong: the holder has no address yet (a desk that is just
    /// starting, `init` or `agent-new` at work).
    Wait(String),
    /// The start achieved nothing and the person has to act.
    Failed(String),
}

/// `answers`: whether a KERF desk answers at an address (asked only for the one the file names).
fn second_start(
    running: &RunningDesk,
    folder: &Path,
    answers: impl FnOnce(std::net::SocketAddr) -> bool,
) -> SecondStart {
    if !running.described() {
        return SecondStart::Failed(foreign_holder(folder));
    }
    match running.address {
        Some(address) if answers(address) => SecondStart::Show(address),
        // The lock outlives the listener by the time the shutdown takes; the PID in the file is
        // only what its last desk wrote, so a file held by another program reads the same.
        Some(address) => SecondStart::Failed(format!(
            "{}, but no desk answers at {address}: it is shutting down, or another program holds {}. Wait a few seconds and start KERF again.",
            running.message(),
            folder.join(LOCK_FILE).display()
        )),
        None => SecondStart::Wait(format!("{}: it is starting, or a kerf command is writing into {}. Start KERF again in a moment.", running.message(), folder.display())),
    }
}

/// A second start over a desk that runs on the same config folder: it says so (in a message box
/// for kerf.exe without a console) and opens that desk in the browser, as a second launch always
/// has, unless `--no-open`. It writes nothing; it reads the running desk's session file to open it
/// signed in. A lock holder with no desk to show (see `second_start`) is reported instead.
fn show_running_desk(
    running: &RunningDesk,
    config_path: &Path,
    command: &Command,
    desktop: bool,
) -> ExitCode {
    let args = match command {
        Command::Run(args) => args.clone(),
        _ => RunArgs::default(),
    };
    let cfg = Config {
        path: config_path.to_path_buf(),
        ..Config::default()
    };
    let address = match second_start(running, &folder_of(config_path), is_kerf_listening) {
        SecondStart::Show(address) => address,
        SecondStart::Wait(text) => {
            if desktop {
                info_box(&text);
            } else {
                println!("{text}");
            }
            return ExitCode::SUCCESS;
        }
        SecondStart::Failed(text) => {
            if desktop {
                message_box(&text);
            } else {
                eprintln!("error: {text}");
            }
            return ExitCode::FAILURE;
        }
    };
    let mut lines = vec![running.message()];
    if !show_running(&cfg, address, &args) {
        if let Some(secret) = cfg.load_ui_secret(address.port()) {
            lines.push(format!("  Desk: http://{address}/?k={secret}"));
        }
    } else {
        lines.push("Its desk is shown.".into());
    }
    let asked = args
        .bind
        .as_deref()
        .and_then(|bind| bind.parse::<std::net::SocketAddr>().ok());
    if asked.is_some_and(|asked| asked.port() != address.port()) {
        lines.push(format!("One desk per config folder ({}): a second desk needs a config in another folder (--config).", folder_of(config_path).display()));
    }
    let text = lines.join("\n");
    if desktop {
        info_box(&text);
    } else {
        println!("{text}");
    }
    ExitCode::SUCCESS
}

/// `kerf attach`: the desk that runs on this config folder, found by its lock file (the same way a
/// second launch finds it), opened in the system browser with its sign-in, or only the link with
/// `--print`. A headless desk shows nothing until someone attaches: a page can come and go while
/// the engine keeps working.
fn attach(cfg: &Config, print: bool) -> Result<()> {
    let (link, said) = attach_link(cfg)?;
    if print {
        let server = crate::server_cli::is_server_desk(&cfg.path);
        println!("{}", printed_link(&link, server));
    } else {
        println!("{said}. Opening its page in your browser.");
        open_in_browser(&link);
    }
    Ok(())
}

/// What `attach --print` prints. The page of a desk installed with `kerf server install` is opened on another machine,
/// through an SSH forward, in a browser that may hold the sign-in of a KERF of its own. A browser sends the cookies of
/// `127.0.0.1` to every port of it, so by number the server would be sent the sign-in of that other desk, whatever the
/// cookie is called. The cookies of `localhost` are another host's: the link of a server's desk names it so. That
/// keeps it apart from the desks at `127.0.0.1` and from nothing else: two desks opened by name share their cookies
/// across ports as well, and on one port they are one site to the browser (docs/server.md: each server its own port).
pub(crate) fn printed_link(link: &str, server: bool) -> String {
    match link.strip_prefix("http://127.0.0.1:") {
        Some(rest) if server => format!("http://localhost:{rest}"),
        _ => link.to_string(),
    }
}

/// The sign-in link of the desk that runs on this config, and what its lock file says of it.
pub(crate) fn attach_link(cfg: &Config) -> Result<(String, String)> {
    let folder = folder_of(&cfg.path);
    let lock_path = folder.join(LOCK_FILE);
    // a lock nobody holds is no desk: its file only says what the last one wrote
    if matches!(take_lock(&lock_path), Ok(Some(_))) {
        anyhow::bail!(
            "no desk is running on {}: start one with `kerf run --headless` (the same --config)",
            folder.display()
        );
    }
    let running = read_lock_file(&lock_path);
    let address = match second_start(&running, &folder, is_kerf_listening) {
        SecondStart::Show(address) => address,
        SecondStart::Wait(text) => anyhow::bail!("{text}"),
        SecondStart::Failed(text) => anyhow::bail!("{text}"),
    };
    let secret = cfg.load_ui_secret(address.port()).with_context(|| {
        format!(
            "the desk at {address} is running, but its sign-in is not stored next to {}: it was started from another config folder, or by an older KERF. Quit it and start it again",
            cfg.path.display()
        )
    })?;
    Ok((format!("http://{address}/?k={secret}"), running.message()))
}

/// kerf.log, and the terminal too when the desk was started from one.
struct LogSink {
    log: RotatingLog,
    console: bool,
}

impl std::io::Write for LogSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.console {
            // kerf.exe started with arguments but without a terminal has nowhere to print: fine.
            let _ = std::io::stdout().write_all(buf);
        }
        self.log.write_all(buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.console {
            let _ = std::io::stdout().flush();
        }
        self.log.flush()
    }
}

/// kerf.log rotates at this size: kerf.log and kerf.log.1 never hold more than this each
const LOG_LIMIT: u64 = 8 * 1024 * 1024;

/// An append-only log file that rotates itself: at most two files (kerf.log, kerf.log.1) of at
/// most `limit` bytes each. The size is read from the file before every line, never counted: what
/// another process appended (an older version, a desk restarted while the one before still had the
/// file open) counts too, and what an earlier run left over the limit is cut back at open. It is
/// readable by this account only: a desk that did not open the browser writes its sign-in address
/// into it.
struct RotatingLog {
    path: PathBuf,
    file: Option<std::fs::File>,
    limit: u64,
    /// bytes dropped while the file could not be opened (it is tried again every 64 KiB of them)
    dropped: u64,
}

impl RotatingLog {
    /// `Err`: the file cannot be opened or made now (held by another program without sharing, a
    /// folder that is read-only or missing), with the system's reason.
    fn open(path: PathBuf, limit: u64) -> std::io::Result<Self> {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?;
        let _ = crate::config::restrict_to_owner(&path);
        let mut log = RotatingLog {
            path,
            file: Some(file),
            limit,
            dropped: 0,
        };
        // Over the limit from an earlier run: the archive keeps its newest lines, and a full
        // kerf.log becomes the archive now.
        keep_newest(&log.archive(), limit);
        if !log.fits(1) {
            log.rotate();
        }
        Ok(log)
    }

    fn archive(&self) -> PathBuf {
        self.path.with_extension("log.1")
    }

    /// Opens kerf.log for appending, created if need be; false when that is not possible now.
    fn reopen(&mut self) -> bool {
        self.file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .ok();
        // Never logged from here: this runs inside the logger.
        let _ = crate::config::restrict_to_owner(&self.path);
        self.file.is_some()
    }

    /// Whether `need` more bytes keep the file this handle writes within the limit.
    fn fits(&self, need: u64) -> bool {
        self.file
            .as_ref()
            .and_then(|file| file.metadata().ok())
            .is_some_and(|m| m.len() + need <= self.limit)
    }

    /// Room for `need` more bytes. Another process may have rotated kerf.log already: this handle
    /// then follows kerf.log.1, which must not grow, so the path is looked at again first.
    fn make_room(&mut self, need: u64) {
        if !(self.reopen() && self.fits(need)) {
            self.rotate();
        }
    }

    fn rotate(&mut self) {
        self.file = None;
        // As the journal does: renamed to kerf.log.1, or copied there and emptied while a viewer
        // blocks the rename.
        let archive = self.archive();
        if crate::journal::rotate_file(&self.path, &archive).is_err() {
            // Nor copied: a log that starts over tells more than one that is silent from here on.
            let _ = crate::journal::empty_file(&self.path);
        }
        keep_newest(&archive, self.limit);
        // Neither renamed nor emptied: lines are dropped rather than grow the file past the limit.
        if !(self.reopen() && self.fits(1)) {
            self.file = None;
        }
        self.dropped = 0;
    }
}

/// Cuts a file over `limit` down to its newest whole lines, so that kerf.log.1 stays within the
/// limit whatever an earlier run left. A file that cannot be read or written stays as it is.
fn keep_newest(path: &Path, limit: u64) {
    use std::io::{Seek, SeekFrom};
    let Ok(mut file) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
    else {
        return;
    };
    let length = file.metadata().map_or(0, |m| m.len());
    if length <= limit {
        return;
    }
    // The last `limit` bytes and the one before them: a line break there means they start a line.
    let mut tail = Vec::new();
    let read = file
        .seek(SeekFrom::Start(length - limit - 1))
        .and_then(|_| {
            Read::by_ref(&mut file)
                .take(limit + 1)
                .read_to_end(&mut tail)
        });
    if read.is_err() {
        return;
    }
    let start = tail
        .iter()
        .position(|&b| b == b'\n')
        .map_or(tail.len(), |i| i + 1);
    let kept = &tail[start..];
    let _ = file
        .seek(SeekFrom::Start(0))
        .and_then(|_| file.write_all(kept))
        .and_then(|()| file.set_len(kept.len() as u64));
}

impl std::io::Write for RotatingLog {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        // A line longer than a whole file is cut to fit one.
        let cut;
        let line = if buf.len() as u64 > self.limit {
            cut = [
                &buf[..self.limit.saturating_sub(1) as usize],
                b"\n".as_slice(),
            ]
            .concat();
            &cut[..]
        } else {
            buf
        };
        let need = line.len() as u64;
        if self.file.is_some() && !self.fits(need) {
            self.make_room(need);
        }
        match self.file.as_mut() {
            Some(file) => {
                file.write_all(line)?;
                Ok(buf.len())
            }
            None => {
                // No usable file: the line is dropped, and the rotation is tried again after every
                // 64 KiB of dropped lines (never once per line).
                self.dropped += buf.len() as u64;
                if self.dropped >= 64 * 1024 {
                    self.rotate();
                }
                Ok(buf.len())
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.as_mut().map_or(Ok(()), |f| f.flush())
    }
}

/// Asks the desk at `address` to bring its own window to the front, signed in with its stored
/// browser session. False when it has no window (it shows itself in the browser) or does not answer.
fn show_its_window(address: std::net::SocketAddr, secret: &str) -> bool {
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(800))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!(
        "POST /api/window/show HTTP/1.0\r\nHost: {address}\r\nCookie: kerf_ui_{}={secret}\r\nContent-Length: 0\r\n\r\n",
        address.port()
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response
        .split_whitespace()
        .nth(1)
        .is_some_and(|status| status == "200")
}

/// What a second launch does for the user: the running desk's window to the front, or that desk
/// opened in the browser (`reopen_url`). False when it showed nothing (`--headless`).
fn show_running(cfg: &Config, address: std::net::SocketAddr, args: &RunArgs) -> bool {
    if args.headless || args.no_open {
        return false;
    }
    if !args.browser {
        if let Some(secret) = cfg.load_ui_secret(address.port()) {
            if show_its_window(address, &secret) {
                return true;
            }
        }
    }
    match reopen_url(cfg, address, args) {
        Some(page) => {
            open_in_browser(&page);
            true
        }
        None => false,
    }
}

fn is_kerf_listening(address: std::net::SocketAddr) -> bool {
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(800))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/health HTTP/1.0\r\nHost: {address}\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response.contains("\"app\":\"kerf\"")
}

/// What a second launch opens when a desk already serves `address`: that desk's signed-in page
/// (its session is stored next to the config, one file per port), or the bare address when no
/// session is stored. Starting KERF again means "show me the desk", so `open_browser = false` in
/// kerf.toml does not stop it; only `--no-open` does (`None`).
fn reopen_url(cfg: &Config, address: std::net::SocketAddr, args: &RunArgs) -> Option<String> {
    if args.no_open || args.headless {
        return None;
    }
    let url = format!("http://{address}");
    Some(
        cfg.load_ui_secret(address.port())
            .map(|secret| format!("{url}/?k={secret}"))
            .unwrap_or(url),
    )
}

/// The network a desk starts on. `--network` applies to this run only. Without it a paper desk
/// comes up on mainnet market data (kerf.toml and the header's last choice do not count); a LIVE
/// one where kerf.toml says, and not at all when the header was last switched to the other
/// network (see `Config::live_start_network`).
fn desk_network(cfg: &Config, args: &RunArgs, mode: ExecMode) -> Result<Network> {
    match mode {
        ExecMode::Live => cfg
            .live_start_network(args.network)
            .map_err(anyhow::Error::msg),
        ExecMode::Paper => Ok(cfg.start_network(args.network, false)),
    }
}

/// The one line of kerf.log that says where a PAPER desk's market data comes from, and why:
/// a paper desk on testnet is a choice (`--network`) or a LIVE start that fell back to paper,
/// never the header's old choice.
fn paper_market_line(network: Network, flag: Option<Network>, asked: ExecMode) -> String {
    let why = if flag == Some(network) {
        format!("--network {network}")
    } else if asked == ExecMode::Live {
        "LIVE was asked for and is not available: the network is the one a LIVE start takes".into()
    } else {
        "the default of a PAPER start; --network testnet gives testnet data".into()
    };
    format!("PAPER market data comes from {network} ({why})")
}

/// Where the desk listens: `--bind` (this run only, never written into kerf.toml by a later
/// save), else `bind` from kerf.toml. Loopback only: the desk is one person's, on one machine.
fn listen_address(flag: Option<&str>, cfg: &Config) -> Result<std::net::SocketAddr, String> {
    let shown = |bind: &str| bind.chars().take(64).collect::<String>();
    let (bind, origin, fix) = match flag {
        Some(bind) => (
            bind,
            format!("--bind {}", shown(bind)),
            "pass --bind 127.0.0.1:<port>".to_string(),
        ),
        None => (
            cfg.bind.as_str(),
            format!("bind = \"{}\" in {}", shown(&cfg.bind), cfg.path.display()),
            "set bind = \"127.0.0.1:8787\" there, or pass --bind 127.0.0.1:<port>".to_string(),
        ),
    };
    let Ok(address) = bind.trim().parse::<std::net::SocketAddr>() else {
        return Err(format!("{origin} is not an address to listen on: it takes an IP address and a port, like 127.0.0.1:8787. To fix it, {fix}."));
    };
    if !address.ip().is_loopback() {
        return Err(format!("{origin} would open the desk to the network, and KERF serves this machine only. To fix it, {fix}."));
    }
    Ok(address)
}

/// How a desk shows itself once it listens.
pub(crate) enum Opener {
    /// its own window (`shell.rs`; a build without it never makes one)
    #[cfg_attr(not(kerf_shell), allow(dead_code))]
    Window(crate::window::ShellLink),
    Browser,
    /// `--headless` or `open_browser = false`
    Nothing,
}

/// `frontend`: kerf.exe may have no console at all, with or without arguments. `lock`: this
/// folder's, told the address once the desk listens. `opener`: how the desk is shown.
async fn run(
    cfg: Config,
    args: RunArgs,
    frontend: Frontend,
    lock: Option<&mut DeskLock>,
    opener: Opener,
) -> Result<()> {
    let mode = if args.live {
        ExecMode::Live
    } else if args.paper {
        ExecMode::Paper
    } else {
        cfg.exec_mode
    };
    let network = desk_network(&cfg, &args, mode)?;
    let address = listen_address(args.bind.as_deref(), &cfg).map_err(anyhow::Error::msg)?;
    let url = format!("http://{address}");

    // Bind first, exclusively (see `listen`). A port that a quitting desk is still releasing is
    // asked for again for a moment; one that stays taken ends the start with who holds it.
    let listener = match crate::listen::bind_desk(
        address,
        crate::listen::PATIENCE,
        crate::listen::probe_holder,
    )
    .await
    {
        Ok(listener) => listener,
        Err(crate::listen::BindError::Taken(holder)) => {
            // A desk of this very config folder whose lock could not be taken (a read-only
            // folder) is shown, as a second launch always has; its sign-in is stored next to
            // this config. A desk of another folder is not this one: the message says so.
            let ours = matches!(
                holder,
                crate::listen::Holder::Desk {
                    stopping: false,
                    ..
                }
            ) && cfg.load_ui_secret(address.port()).is_some();
            if ours {
                println!("KERF is already running at {url}");
                if show_running(&cfg, address, &args) {
                    tracing::info!("KERF is already running at {url}; showing it");
                } else if let Some(secret) = cfg.load_ui_secret(address.port()) {
                    // --headless: the console still gets a way in.
                    println!("  Desk: {url}/?k={secret}");
                }
                return Ok(());
            }
            anyhow::bail!(crate::listen::busy_port_message(address, &holder, &cfg.path));
        }
        // Windows reserves port ranges (Hyper-V, WSL) and answers "access denied" for them.
        Err(crate::listen::BindError::Other(error)) => anyhow::bail!("cannot listen on {address} ({error}). Start KERF on another port: --bind 127.0.0.1:<port>, or bind in kerf.toml."),
    };
    let address = listener.local_addr().unwrap_or(address);
    if let Some(lock) = lock {
        lock.describe(Some(address));
    }

    // The flag or the choice kept in kerf.toml (`reference_feeds`): the flag wins, and the
    // page cannot turn off what it holds on (`api_reference.rs`).
    let feeds_on = args.allow_reference_feeds || cfg.reference_feeds;
    if feeds_on {
        hl_core::endpoints::allow_reference_feeds();
        tracing::warn!(
            "reference feeds ON (read-only): public market data of {:?}, no key, no order",
            hl_core::endpoints::REFERENCE_HOSTS
        );
    }
    // The same for Top traders (`--allow-top-traders` or `top_traders` in kerf.toml): the gate of
    // the leaderboard host (`api_top_traders.rs`).
    if args.allow_top_traders || cfg.top_traders {
        hl_core::endpoints::allow_leaderboard();
        tracing::warn!(
            "Top traders ON (read-only): the public leaderboard file of {}, no key, no order",
            hl_core::endpoints::LEADERBOARD_HOST
        );
    }
    let (ui, _) = tokio::sync::broadcast::channel(api::UI_CHANNEL_CAPACITY);
    // the automation API stays off unless enabled in Setup, or by `--api` for this run
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    // a PAUSE BOTS a person left on; a sandbox is started anew by its desk and keeps none
    if let (None, Some(dir)) = (crate::sandbox::secret(), cfg.path.parent()) {
        ext.flags.keep_in(dir);
    }
    if args.api {
        ext.force_on(&cfg).map_err(anyhow::Error::msg)?;
    }
    // `--headless`: the core builds nothing for a page while no page is attached
    let daemon = args.headless || args.no_open;
    crate::window::set_quiet(daemon);
    let handle = core::spawn(cfg.clone(), network, mode, ui.clone(), ext.link())
        .map_err(anyhow::Error::msg)?;
    if mode == ExecMode::Live && handle.exec_mode == ExecMode::Paper {
        tracing::warn!(
            "live trading is not available, running in PAPER mode: {}",
            handle.live_blockers.join("; ")
        );
    }
    if handle.exec_mode == ExecMode::Paper {
        tracing::info!("{}", paper_market_line(network, args.network, mode));
    }
    let ext_enabled = ext.enabled(&cfg);
    let window_settings = cfg.window.clone();
    // the trader's choice of system notifications, for whatever shows this desk
    crate::window::set_notify_mode(window_settings.notify_mode());
    let paths = cfg.clone();
    let state = Arc::new(api::AppState::new(cfg, handle, ui, ext, address));
    state.reference.at_start(
        args.allow_reference_feeds,
        &state.cfg.read().unwrap_or_else(|e| e.into_inner()),
    );
    state.top_traders.at_start(
        args.allow_top_traders,
        &state.cfg.read().unwrap_or_else(|e| e.into_inner()),
    );
    if args.mcp_server {
        state.mcp.force_on().map_err(anyhow::Error::msg)?;
    }
    state.mcp.allow_backtest(args.mcp_allow_backtest);
    if args.mcp_allow_backtest {
        tracing::info!("MCP: backtests may be offered (with read-only off in Setup -> MCP)");
    }
    api::desks_api::spawn_desks_monitor(state.clone());
    stop_on_signals(&state);
    reload_on_sighup(&state);
    // Dropped when this function ends: the desk has stopped, and Windows may end the session.
    #[cfg(windows)]
    let _session_end = stop_on_session_end(&state);
    // This launch's browser session, kept next to the config (owner-only, one file per port) so
    // that a second launch can open the desk signed in.
    let secret = state.session.secret().to_string();
    if let Err(error) = paths.write_ui_secret(address.port(), &secret) {
        tracing::warn!("could not store the browser session for a second launch: {error:#}");
    }
    let signed_in = state.session.sign_in_url(address);

    println!();
    println!(
        "  KERF {}  |  {network}  |  {:?} execution  |  {}",
        env!("CARGO_PKG_VERSION"),
        state.core.read().await.exec_mode,
        crate::config::build_kind()
    );
    if daemon {
        // The sign-in link is a secret of the browser session: it is not printed into a
        // console or a log that outlives it. `kerf attach` finds it.
        let running_mode = state.core.read().await.exec_mode;
        for line in headless_banner(&state, &url, ext_enabled, network, running_mode) {
            println!("{line}");
        }
    } else {
        println!("  Desk: {signed_in}");
        if ext_enabled {
            println!(
                "  Local automation API: {url}/api/ext/v1 (bearer token: Setup -> Extensions & API)"
            );
        }
    }
    println!(
        "  Ctrl+C (or QUIT ENGINE in the desk) stops KERF: it cancels its working limit orders and"
    );
    println!(
        "  disarms the dead man's switch. Exchange stop-losses (Exchange SL) stay on Hyperliquid."
    );
    println!();
    tracing::info!(
        "KERF {} serving {url} ({network})",
        env!("CARGO_PKG_VERSION")
    );
    match opener {
        Opener::Window(link) => {
            crate::window::set_shown(crate::window::Shown::Native, None, true);
            // always listening: the choice (Off, Critical only, All) is asked for every event,
            // so a change in Setup or with the header's bell takes effect at once
            notify_alerts(&state, link.clone(), crate::window::notify_mode);
            link(crate::window::ShellCommand::Ready {
                url: signed_in.clone(),
                control: desk_control(&state),
            });
            let _ = state.shell.set(link);
        }
        Opener::Browser => {
            crate::window::set_shown(crate::window::Shown::Browser, None, false);
            open_in_browser(&signed_in);
        }
        Opener::Nothing => {
            crate::window::set_shown(crate::window::Shown::None, None, false);
            if frontend == Frontend::Desktop {
                // kerf.exe may have no console for the line above: without a window or a browser,
                // the way in is kerf.log (readable by this account only), or starting kerf.exe
                // again.
                if daemon {
                    tracing::warn!("headless: no page is open. `kerf attach` opens this desk in your browser (`kerf attach --print` prints the link)");
                } else {
                    tracing::warn!(
                        "nothing was opened (open_browser = false): open the desk at {signed_in}"
                    );
                }
            }
        }
    }

    let final_state = state.clone();
    serve_until_quit(listener, state).await?;
    // Stop the core last: in live mode this disarms the dead man's switch.
    // (A request that a silent desk never answered may still hold it: the process ends all the same.)
    let end = async { final_state.core.write().await.shutdown().await };
    let _ = tokio::time::timeout(api::desks_api::STOP_WAIT, end).await;
    paths.remove_ui_secret(address.port(), &secret);
    tracing::info!("KERF stopped");
    Ok(())
}

/// The banner of `kerf run --headless`: where the desk listens, the mode and network (the first
/// line says them), how to attach a page, and which interfaces are on with where their token
/// FILES are. Never a token, never the sign-in link.
fn headless_banner(
    state: &api::Shared,
    url: &str,
    api_on: bool,
    network: Network,
    mode: ExecMode,
) -> Vec<String> {
    let cfg = state.cfg.read().unwrap_or_else(|e| e.into_inner());
    let mut lines = vec![
        format!(
            "  Headless: no window, no browser. Serving {url}  |  mode {}  |  network {network}",
            match mode {
                ExecMode::Live => "LIVE",
                ExecMode::Paper => "PAPER",
            }
        ),
        "  Attach a page at any time: kerf attach   (kerf attach --print prints the sign-in link)"
            .to_string(),
    ];
    if api_on {
        lines.push(format!(
            "  Local automation API: {url}/api/ext/v1{}",
            if state.ext.forced() {
                "  (on for this run: --api)"
            } else {
                ""
            }
        ));
        lines.push(format!(
            "    Trade token file:     {}",
            cfg.ext_token_path().display()
        ));
        lines.push(format!(
            "    Read-Only token file: {}",
            cfg.ext_read_token_path().display()
        ));
    } else {
        lines.push(
            "  Local automation API: off (kerf run --headless --api switches it on for a run)"
                .to_string(),
        );
    }
    if state.mcp.settings().enabled {
        lines.push(format!(
            "  MCP server: {url}/mcp{}",
            if state.mcp.forced() {
                "  (on for this run: --mcp-server)"
            } else {
                ""
            }
        ));
        lines.push(format!(
            "    Token file: {}",
            cfg.dir().join(crate::config::MCP_TOKEN_FILE).display()
        ));
    }
    lines
}

/// What the desk's window may ask of it: the stop QUIT ENGINE starts, and CANCEL ALL.
fn desk_control(state: &api::Shared) -> crate::window::DeskControl {
    let (stopping, canceling) = (Arc::downgrade(state), Arc::downgrade(state));
    let runtime = tokio::runtime::Handle::current();
    crate::window::DeskControl {
        stop: Box::new(move || {
            if let Some(state) = stopping.upgrade() {
                request_stop(&state);
            }
        }),
        cancel_all: Box::new(move || {
            if let Some(state) = canceling.upgrade() {
                // every desk: the tray's CANCEL ALL is for the whole process
                runtime.spawn(async move {
                    api::desks_api::cancel_all_desks(&state).await;
                });
            }
        }),
    }
}

/// The desk's events as system notifications, from the same event stream the automation API
/// publishes, spaced out by `ToastGate`. `mode` is asked for every event: none at all when it
/// is Off, the critical alerts in Critical, every alert and every fill in All.
fn notify_alerts(
    state: &api::Shared,
    link: crate::window::ShellLink,
    mode: fn() -> crate::window::NotifyMode,
) {
    use tokio::sync::broadcast::error::RecvError;
    let mut events = state.ext.tx.subscribe();
    tokio::spawn(async move {
        let mut gate = crate::window::ToastGate::default();
        loop {
            let next = match gate.flush_at() {
                Some(at) => {
                    let wait = Duration::from_millis(at.saturating_sub(hl_core::now_ms()));
                    tokio::time::timeout(wait, events.recv()).await.ok()
                }
                None => Some(events.recv().await),
            };
            match next {
                None => {
                    if let Some(summary) = gate.flush(hl_core::now_ms()) {
                        // switched off since they were held back: they are not summed up either
                        if mode() != crate::window::NotifyMode::Off {
                            link(crate::window::ShellCommand::Notify(summary));
                        }
                    }
                }
                Some(Ok(event)) => {
                    if let Some(toast) = crate::window::toast_of(&event, mode()) {
                        if gate.admit(hl_core::now_ms()) {
                            link(crate::window::ShellCommand::Notify(toast));
                        }
                    }
                }
                Some(Err(RecvError::Lagged(_))) => {}
                Some(Err(RecvError::Closed)) => break,
            }
        }
    });
}

/// How long requests already in progress may take to finish once the shutdown has begun (a
/// `/signals` warm-up takes up to 5 s).
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

/// Requests to stop from outside the desk: Ctrl+C, on Windows also Ctrl+Break and closing the
/// console window, on Linux and macOS also SIGTERM (SIGHUP reads the files again, see
/// [`reload_on_sighup`]). They are
/// listened to for as long as the process runs: Windows ends a process at once on a console event
/// that nobody answers, and a second Ctrl+C or a closed console in the middle of the shutdown must
/// not end KERF before its engines are stopped. Once the console is closed, Windows waits about 5 s
/// before it ends the process anyway.
struct StopSignals {
    #[cfg(windows)]
    events: (
        tokio::signal::windows::CtrlC,
        tokio::signal::windows::CtrlBreak,
        tokio::signal::windows::CtrlClose,
    ),
    #[cfg(unix)]
    signals: (tokio::signal::unix::Signal, tokio::signal::unix::Signal),
}

impl StopSignals {
    fn listen() -> std::io::Result<Self> {
        #[cfg(windows)]
        let signals = {
            use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
            StopSignals {
                events: (ctrl_c()?, ctrl_break()?, ctrl_close()?),
            }
        };
        #[cfg(unix)]
        let signals = {
            use tokio::signal::unix::{signal, SignalKind};
            StopSignals {
                signals: (
                    signal(SignalKind::interrupt())?,
                    signal(SignalKind::terminate())?,
                ),
            }
        };
        Ok(signals)
    }

    /// The next request to stop. Never resolves once nothing can be heard any more.
    async fn next(&mut self) {
        #[cfg(windows)]
        let heard = {
            let (ctrl_c, ctrl_break, ctrl_close) = &mut self.events;
            tokio::select! {
                heard = ctrl_c.recv() => heard,
                heard = ctrl_break.recv() => heard,
                heard = ctrl_close.recv() => heard,
            }
        };
        #[cfg(unix)]
        let heard = {
            let (interrupt, terminate) = &mut self.signals;
            tokio::select! {
                heard = interrupt.recv() => heard,
                heard = terminate.recv() => heard,
            }
        };
        if heard.is_none() {
            std::future::pending::<()>().await;
        }
    }
}

/// Every request to stop from outside starts the shutdown QUIT ENGINE starts; the ones that follow
/// change nothing, the shutdown is under way.
fn stop_on_signals(state: &api::Shared) {
    let mut signals = match StopSignals::listen() {
        Ok(signals) => signals,
        Err(error) => {
            tracing::warn!("Ctrl+C cannot stop KERF cleanly ({error}): use QUIT ENGINE");
            return;
        }
    };
    let state = state.clone();
    tokio::spawn(async move {
        loop {
            signals.next().await;
            request_stop(&state);
        }
    });
}

/// SIGHUP on Linux and macOS: the desk reads `kerf-theme.toml` and `kerf.toml` again and takes up
/// what Setup could change in the running desk (`api_reload.rs` says which, and names the keys it
/// leaves alone in the log). A desk that was started in a terminal and has lost it - the terminal
/// was closed, the ssh session dropped - gets the same signal as the hangup it always was, and
/// stops the way Ctrl+C stops it (it used to be killed where it stood). Nothing on Windows.
#[cfg(unix)]
fn reload_on_sighup(state: &api::Shared) {
    use api::reload_api::{hangup, on_terminal, reload_from_disk, Hangup};
    use tokio::signal::unix::{signal, SignalKind};
    let mut hangups = match signal(SignalKind::hangup()) {
        Ok(hangups) => hangups,
        Err(error) => {
            tracing::warn!("SIGHUP cannot read the config files again ({error}): restart KERF");
            return;
        }
    };
    let started_on_terminal = on_terminal();
    let state = state.clone();
    tokio::spawn(async move {
        while hangups.recv().await.is_some() {
            match hangup(started_on_terminal, on_terminal()) {
                Hangup::Stop => {
                    tracing::info!("the desk's terminal is gone (SIGHUP): stopping as Ctrl+C does");
                    request_stop(&state);
                }
                Hangup::Reload => {
                    for (ok, line) in reload_from_disk(&state).await.lines() {
                        if ok {
                            tracing::info!("{line}");
                        } else {
                            tracing::warn!("{line}");
                        }
                    }
                }
            }
        }
    });
}

#[cfg(not(unix))]
fn reload_on_sighup(_state: &api::Shared) {}

/// What every request to stop from outside the desk does: the shutdown QUIT ENGINE starts.
fn request_stop(state: &api::AppState) {
    state.stopping.store(true, Ordering::SeqCst);
    api::say_engine_quit(state);
    state.quit.notify_one();
}

/// Windows logging off or shutting down: the same stop, and the time to finish it (see
/// `session_end`). With the window's handle; `None` when no window could be made.
#[cfg(windows)]
fn stop_on_session_end(state: &api::Shared) -> Option<(session_end::Watching, isize)> {
    let state = Arc::downgrade(state);
    let watching = session_end::watch(move || {
        if let Some(state) = state.upgrade() {
            request_stop(&state);
        }
    });
    if watching.is_none() {
        tracing::warn!(
            "no window for Windows' logoff and shutdown notices: quit KERF before you log off"
        );
    }
    watching
}

/// A desk started by a double-click has no console, and a process that loads user32 gets no
/// CTRL_LOGOFF_EVENT or CTRL_SHUTDOWN_EVENT anyway: Windows tells it of a logoff or a shutdown
/// only through a window. A hidden top-level window on a thread of its own answers
/// WM_QUERYENDSESSION, and at WM_ENDSESSION starts the shutdown QUIT ENGINE starts and answers
/// only once the desk has stopped (or after `WAIT`), since Windows may end the process as soon as
/// it has the answer. After about 5 s Windows names KERF as the program keeping the session open,
/// with a button to end it anyway. The window is never shown and has no taskbar button.
#[cfg(windows)]
mod session_end {
    use std::sync::{Condvar, Mutex, OnceLock, PoisonError};
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, TranslateMessage, MSG,
        WM_ENDSESSION, WM_QUERYENDSESSION, WS_EX_TOOLWINDOW, WS_POPUP,
    };

    /// The desk's own worst case: the requests in progress (10 s), the cancels acknowledged
    /// (3 s), the core stopped (5 s).
    const WAIT: Duration = Duration::from_secs(20);

    struct Watch {
        stop: Box<dyn Fn() + Send + Sync>,
        stopped: Mutex<bool>,
        changed: Condvar,
    }

    static WATCH: OnceLock<Watch> = OnceLock::new();

    /// While it lives, a WM_ENDSESSION waits for the desk; dropped once the desk has stopped.
    pub(super) struct Watching;

    impl Drop for Watching {
        fn drop(&mut self) {
            if let Some(watch) = WATCH.get() {
                *watch.stopped.lock().unwrap_or_else(PoisonError::into_inner) = true;
                watch.changed.notify_all();
            }
        }
    }

    /// Makes the window (once per process); `stop` starts the desk's shutdown.
    pub(super) fn watch(stop: impl Fn() + Send + Sync + 'static) -> Option<(Watching, isize)> {
        WATCH
            .set(Watch {
                stop: Box::new(stop),
                stopped: Mutex::new(false),
                changed: Condvar::new(),
            })
            .ok()?;
        let (made, window) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("kerf-session-end".into())
            .spawn(move || {
                // SAFETY: plain Win32 calls; the strings they get outlive them.
                let hwnd = unsafe { make_window() };
                let _ = made.send(hwnd as isize);
                if hwnd.is_null() {
                    return;
                }
                let mut message = MSG::default();
                // SAFETY: `message` is a valid MSG for as long as the loop runs.
                while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {
                    unsafe {
                        TranslateMessage(&message);
                        DispatchMessageW(&message);
                    }
                }
            })
            .ok()?;
        let hwnd = window.recv().ok().filter(|hwnd| *hwnd != 0)?;
        Some((Watching, hwnd))
    }

    /// `WNDCLASSW`, with `RegisterClassW` below: windows-sys has both only with its
    /// Win32_Graphics_Gdi feature, which this crate does not enable.
    #[repr(C)]
    struct WindowClass {
        style: u32,
        window_proc: Option<unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT>,
        class_extra: i32,
        window_extra: i32,
        instance: *mut core::ffi::c_void,
        icon: *mut core::ffi::c_void,
        cursor: *mut core::ffi::c_void,
        background: *mut core::ffi::c_void,
        menu_name: *const u16,
        class_name: *const u16,
    }

    // Linked as windows-sys links its functions (windows-link): no import library needed.
    #[cfg_attr(
        target_arch = "x86",
        link(
            name = "user32.dll",
            kind = "raw-dylib",
            modifiers = "+verbatim",
            import_name_type = "undecorated"
        )
    )]
    #[cfg_attr(
        not(target_arch = "x86"),
        link(name = "user32.dll", kind = "raw-dylib", modifiers = "+verbatim")
    )]
    extern "system" {
        fn RegisterClassW(class: *const WindowClass) -> u16;
    }

    unsafe fn make_window() -> HWND {
        let wide = |text: &str| {
            text.encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<u16>>()
        };
        let (class_name, title) = (wide("KERF session end"), wide("KERF"));
        let null = std::ptr::null_mut();
        let class = WindowClass {
            style: 0,
            window_proc: Some(window_proc),
            class_extra: 0,
            window_extra: 0,
            instance: null,
            icon: null,
            cursor: null,
            background: null,
            menu_name: std::ptr::null(),
            class_name: class_name.as_ptr(),
        };
        if RegisterClassW(&class) == 0 {
            return null;
        }
        // Top-level: a message-only window never hears of a session's end. Not WS_VISIBLE and
        // never shown; a tool window, which has no taskbar button even when it is.
        CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            null,
            null,
            null,
            std::ptr::null(),
        )
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            // KERF does not keep the session open: it stops when the session ends, not at the
            // question, which another program may still answer no.
            WM_QUERYENDSESSION => 1,
            WM_ENDSESSION => {
                if wparam != 0 {
                    if let Some(watch) = WATCH.get() {
                        (watch.stop)();
                        let stopped = watch.stopped.lock().unwrap_or_else(PoisonError::into_inner);
                        let _ = watch
                            .changed
                            .wait_timeout_while(stopped, WAIT, |stopped| !*stopped);
                    }
                }
                0
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }
}

/// Serves the desk until QUIT ENGINE or a request to stop from outside (`stop_on_signals`), then
/// stops every engine. The order matters: first nothing new may start (`stopping`, no new
/// connection, the requests in progress finished), and only then StopAll - a request arriving
/// during the shutdown can no longer start a task that nobody stops, whose orders would outlive
/// KERF with the dead man's switch disarmed.
pub(crate) async fn serve_until_quit(
    listener: tokio::net::TcpListener,
    state: api::Shared,
) -> std::io::Result<()> {
    crate::sandbox::on_start();
    crate::replay_tape::start_if_asked(state.core.read().await.tx.clone());
    let signal_state = state.clone();
    let (signalled, signal_seen) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(listener, api::router(state.clone()))
        .with_graceful_shutdown(async move {
            signal_state.quit.notified().await;
            signal_state.stopping.store(true, Ordering::SeqCst);
            tracing::info!("shutting down: no new requests; then KERF's working limit orders are canceled (exchange stop-losses stay on Hyperliquid)");
            let _ = signalled.send(());
        })
        .into_future();
    // A client that never finishes its request does not keep the engines running.
    let grace = async {
        if signal_seen.await.is_ok() {
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        served = server => served?,
        () = grace => tracing::warn!("requests still open {} s after the shutdown signal: stopping the engines anyway", SHUTDOWN_GRACE.as_secs()),
    }
    // the strategies first (nothing new may be sent), then every desk at once: one that does not answer keeps
    // none of the others at work
    crate::script_runner::stop_all(&state.strategies).await;
    state.sandbox.stop().await;
    // the forward to a server's desk ends with this one
    state.remote.disconnect();
    let on_screen = async { state.core.read().await.stop_everything().await };
    let on_screen = tokio::time::timeout(api::desks_api::STOP_WAIT, on_screen);
    let (stopped, ()) = tokio::join!(on_screen, api::desks_api::stop_background_desks(&state));
    if stopped.is_err() {
        tracing::warn!("the desk on screen did not answer: look at its orders on Hyperliquid");
    }
    Ok(())
}

pub(crate) fn open_in_browser(url: &str) {
    #[cfg(windows)]
    let result = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
    };
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(url).spawn();
    if let Err(error) = result {
        tracing::debug!("could not open the browser: {error}");
    }
}

/// Shows a folder in the system's file manager (Setup's "Open config folder").
pub(crate) fn open_folder(dir: &std::path::Path) -> Result<(), String> {
    #[cfg(windows)]
    let result = std::process::Command::new("explorer.exe").arg(dir).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(dir).spawn();
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(dir).spawn();
    result
        .map(|_| ())
        .map_err(|error| format!("the file manager could not be started: {error}"))
}

#[cfg(windows)]
fn attach_parent_console() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    // SAFETY: a plain Win32 call without pointers; failure (no parent console) is harmless.
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(not(windows))]
fn attach_parent_console() {}

#[cfg(windows)]
fn message_box(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK};
    show_box(text, MB_OK | MB_ICONERROR);
}

/// A note for kerf.exe without a console (another desk runs on this folder), on top of the browser
/// it may just have opened.
#[cfg(windows)]
fn info_box(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND,
    };
    show_box(text, MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND);
}

#[cfg(windows)]
fn show_box(text: &str, style: u32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW;
    let wide = |s: &str| {
        s.encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let (text, title) = (wide(text), wide("KERF"));
    // SAFETY: both strings are NUL-terminated UTF-16 buffers that outlive the call.
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), style);
    }
}

#[cfg(not(windows))]
fn message_box(text: &str) {
    eprintln!("error: {text}");
}

#[cfg(not(windows))]
fn info_box(text: &str) {
    println!("{text}");
}

#[cfg(all(test, target_os = "linux"))]
#[path = "panics_review_log_tests.rs"]
mod panics_review_log_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{DEFAULT_CONFIG_FILE, LEGACY_CONFIG_FILE};

    /// The desk's window hears of critical alerts only, one notification per gap with a count of
    /// the rest, and its tray can stop the desk; a second launch reaches it at /api/window/show.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_window_is_told_of_critical_alerts_and_can_stop_the_desk() {
        use crate::window::{ShellCommand, ShellLink};
        use std::sync::Mutex;
        let dir = std::env::temp_dir().join(format!(
            "kerf-window-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = api::offline_state(cfg, addr);
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = seen.clone();
        let link: ShellLink = Arc::new(move |command| {
            let line = match command {
                ShellCommand::Notify(toast) => format!("{} | {}", toast.title, toast.body),
                ShellCommand::Show => "show".into(),
                _ => "other".into(),
            };
            sink.lock().unwrap().push(line);
        });
        notify_alerts(&state, link.clone(), || crate::window::NotifyMode::Critical);
        let event = |level: &str, coin: &str, message: &str| -> Arc<str> {
            Arc::from(
                serde_json::json!({ "type": "alert", "t_ms": 1, "data": { "level": level, "coin": coin, "name": coin, "message": message } })
                    .to_string(),
            )
        };
        let tx = state.ext.tx.clone();
        let _ = tx.send(event("info", "BTC", "a note"));
        let _ = tx.send(event("critical", "BTC", "stop hit"));
        let _ = tx.send(Arc::from(
            r#"{"type":"fill","t_ms":1,"data":{"coin":"BTC","side":"BUY","px":1,"sz":1}}"#,
        ));
        let _ = tx.send(event("critical", "ETH", "guard tripped"));
        tokio::time::sleep(Duration::from_millis(crate::window::TOAST_GAP_MS + 600)).await;
        assert_eq!(
            *seen.lock().unwrap(),
            [
                "KERF — Stop | BTC: stop hit".to_string(),
                "KERF — Alerts | 1 more notification held back. See the desk's alert list."
                    .to_string()
            ]
        );
        // Off: the same events reach nobody, not even as a count
        let before = seen.lock().unwrap().len();
        let quiet: Arc<Mutex<Vec<String>>> = Arc::default();
        let quiet_sink = quiet.clone();
        let quiet_link: ShellLink = Arc::new(move |command| {
            if let ShellCommand::Notify(toast) = command {
                quiet_sink.lock().unwrap().push(toast.title);
            }
        });
        notify_alerts(&state, quiet_link, || crate::window::NotifyMode::Off);
        let _ = tx.send(event("critical", "SOL", "stop hit"));
        let _ = tx.send(event("critical", "SOL", "guard tripped"));
        tokio::time::sleep(Duration::from_millis(crate::window::TOAST_GAP_MS + 600)).await;
        assert!(quiet.lock().unwrap().is_empty(), "{quiet:?}");
        // (the first listener, in Critical, heard them: inside its gap, so as one count)
        assert_eq!(seen.lock().unwrap().len(), before + 1);

        // a second launch: no window yet answers 409, with one it is shown
        let server = tokio::spawn(serve_until_quit(listener, state.clone()));
        let secret = state.session.secret().to_string();
        assert!(
            !tokio::task::spawn_blocking(move || show_its_window(addr, &secret))
                .await
                .unwrap()
        );
        let _ = state.shell.set(link);
        let secret = state.session.secret().to_string();
        assert!(
            tokio::task::spawn_blocking(move || show_its_window(addr, &secret))
                .await
                .unwrap()
        );
        assert_eq!(
            seen.lock().unwrap().last().map(String::as_str),
            Some("show")
        );
        // a wrong secret is not signed in
        assert!(
            !tokio::task::spawn_blocking(move || show_its_window(addr, "00"))
                .await
                .unwrap()
        );

        // Quit KERF in the tray is QUIT ENGINE
        let control = desk_control(&state);
        (control.stop)();
        assert!(state.stopping.load(Ordering::SeqCst));
        let _ = tokio::time::timeout(crate::test_timing::fuse_secs(20), server).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn log_rotation_keeps_two_files() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("kerf-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf.log");
        let mut log = RotatingLog::open(path.clone(), 1_000).unwrap();
        for i in 0..100 {
            writeln!(log, "line {i:04} of a long-running desk").unwrap();
        }
        log.flush().unwrap();
        let files: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), 2, "{files:?}");
        assert!(std::fs::metadata(&path).unwrap().len() <= 1_000);
        assert!(std::fs::metadata(dir.join("kerf.log.1")).unwrap().len() <= 1_000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn log_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-log-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// kerf.log and kerf.log.1, each within `limit`, and nothing else in the folder.
    fn assert_log_bounded(dir: &Path, limit: u64, when: &str) {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert!(
            names
                .iter()
                .all(|name| name == "kerf.log" || name == "kerf.log.1"),
            "{when}: {names:?}"
        );
        for name in names {
            let length = std::fs::metadata(dir.join(&name)).unwrap().len();
            assert!(
                length <= limit,
                "{when}: {name} holds {length} bytes, more than {limit}"
            );
        }
    }

    /// Two writers on one kerf.log, each with its own handle - a desk restarted while the one
    /// before still had the file open, a second process: neither file ever holds more than the
    /// limit and no second archive appears. (Each writer used to count only its own lines.)
    #[test]
    fn log_limit_holds_with_two_writers() {
        let dir = log_dir("writers");
        let path = dir.join("kerf.log");
        let mut first = RotatingLog::open(path.clone(), 1_000).unwrap();
        let mut second = RotatingLog::open(path, 1_000).unwrap();
        for i in 0..400 {
            let log = if i % 3 == 0 { &mut second } else { &mut first };
            log.write_all(format!("line {i:04} of a long-running desk\n").as_bytes())
                .unwrap();
            assert_log_bounded(&dir, 1_000, &format!("line {i}"));
        }
        drop((first, second));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A desk that starts after an earlier run left both files over the limit (a crash among two
    /// writers, an older version): both are within the limit at once, the archive holding the
    /// newest whole lines of the full kerf.log.
    #[test]
    fn oversized_log_is_cut_at_open() {
        let dir = log_dir("leftover");
        let path = dir.join("kerf.log");
        let lines = |range: std::ops::Range<u32>| {
            range
                .map(|i| format!("line {i:04} of a long-running desk\n"))
                .collect::<String>()
        };
        std::fs::write(dir.join("kerf.log.1"), lines(0..200)).unwrap();
        std::fs::write(&path, lines(200..400)).unwrap();
        let mut log = RotatingLog::open(path.clone(), 1_000).unwrap();
        writeln!(log, "the desk started again").unwrap();
        assert_log_bounded(&dir, 1_000, "after the start");
        let archive = std::fs::read_to_string(dir.join("kerf.log.1")).unwrap();
        assert!(
            archive.starts_with("line ") && archive.ends_with("line 0399 of a long-running desk\n"),
            "{archive}"
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "the desk started again\n"
        );
        drop(log);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One line longer than a whole file is cut to fit one, rather than take the file past the limit.
    #[test]
    fn log_line_longer_than_the_limit_is_cut() {
        let dir = log_dir("long-line");
        let mut log = RotatingLog::open(dir.join("kerf.log"), 1_000).unwrap();
        writeln!(log, "before").unwrap();
        log.write_all(&[b'x'; 5_000]).unwrap();
        writeln!(log, "after").unwrap();
        assert_log_bounded(&dir, 1_000, "after a 5,000-byte line");
        let text = std::fs::read_to_string(dir.join("kerf.log")).unwrap();
        assert!(text.ends_with("after\n"), "{} bytes", text.len());
        drop(log);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bare_launch_is_mainnet_paper() {
        let cli = Cli::try_parse_from(["kerf"]).unwrap();
        assert_eq!(cli.command, None);
        match resolve(cli.command) {
            Command::Run(args) => {
                assert_eq!(args.network, None, "no flag: paper means mainnet data");
                assert_eq!(
                    Config::default().start_network(args.network, false),
                    Network::Mainnet,
                    "a first launch shows mainnet data"
                );
                assert!(
                    args.paper && !args.live,
                    "never live without an explicit flag"
                );
                assert!(!args.no_open, "the desktop launch opens the browser");
            }
            other => panic!("unexpected default {other:?}"),
        }
    }

    /// A PAPER desk comes up on mainnet market data every way it can be started - a double click,
    /// `run`, `run --paper`, `run --headless` - whatever the header was last switched to and
    /// whatever `network` says in kerf.toml. Only `--network` overrides it; LIVE is unchanged.
    #[test]
    fn paper_restart_is_mainnet_whatever_the_header_says() {
        let start = |cfg: &Config, args: &[&str]| {
            let cli = Cli::try_parse_from(args).unwrap();
            match resolve(cli.command) {
                Command::Run(run) => {
                    let mode = if run.live {
                        ExecMode::Live
                    } else if run.paper {
                        ExecMode::Paper
                    } else {
                        cfg.exec_mode
                    };
                    desk_network(cfg, &run, mode).map_err(|e| e.to_string())
                }
                other => panic!("{other:?}"),
            }
        };
        let network_of = |cfg: &Config, args: &[&str]| start(cfg, args).unwrap();
        // the header was last on testnet and kerf.toml says testnet too: still mainnet for paper
        let testnet = Config {
            last_network: Some(Network::Testnet),
            network: Network::Testnet,
            ..Config::default()
        };
        assert_eq!(network_of(&testnet, &["kerf"]), Network::Mainnet);
        assert_eq!(network_of(&testnet, &["kerf", "run"]), Network::Mainnet);
        assert_eq!(
            network_of(&testnet, &["kerf", "run", "--paper"]),
            Network::Mainnet
        );
        assert_eq!(
            network_of(&testnet, &["kerf", "run", "--headless"]),
            Network::Mainnet
        );
        assert_eq!(
            network_of(&testnet, &["kerf", "run", "--network", "testnet"]),
            Network::Testnet,
            "paper on testnet is one flag away"
        );
        // kerf.toml's `network` is where LIVE goes, not where paper looks
        let toml_testnet = Config {
            network: Network::Testnet,
            last_network: None,
            ..Config::default()
        };
        assert_eq!(
            network_of(&toml_testnet, &["kerf", "run"]),
            Network::Mainnet
        );
        assert_eq!(
            network_of(&toml_testnet, &["kerf", "run", "--headless"]),
            Network::Mainnet
        );
        let mainnet = Config {
            last_network: Some(Network::Mainnet),
            ..Config::default()
        };
        assert_eq!(network_of(&mainnet, &["kerf"]), Network::Mainnet);
        assert_eq!(
            network_of(&mainnet, &["kerf", "run", "--network", "testnet"]),
            Network::Testnet
        );
        // a LIVE start never guesses: the header was last on mainnet, kerf.toml says testnet
        let refused = start(&mainnet, &["kerf", "run", "--live"]).unwrap_err();
        assert!(refused.starts_with("LIVE start refused"), "{refused}");
        assert_eq!(
            network_of(&mainnet, &["kerf", "run", "--live", "--network", "mainnet"]),
            Network::Mainnet
        );
        assert_eq!(
            network_of(&mainnet, &["kerf", "run", "--live", "--network", "testnet"]),
            Network::Testnet
        );
        // the same through kerf.toml's exec_mode, and a double click is always paper
        let live_toml = Config {
            exec_mode: ExecMode::Live,
            ..mainnet.clone()
        };
        assert!(start(&live_toml, &["kerf", "run"]).is_err());
        assert_eq!(
            network_of(&live_toml, &["kerf"]),
            Network::Mainnet,
            "a double click starts paper on mainnet"
        );
        // agreeing header and kerf.toml: LIVE starts where both say
        let agreed = Config {
            last_network: Some(Network::Testnet),
            ..Config::default()
        };
        assert_eq!(
            network_of(&agreed, &["kerf", "run", "--live"]),
            Network::Testnet
        );
    }

    /// The log line of a PAPER start names where its market data comes from, and why.
    #[test]
    fn paper_start_line_names_the_market_data_network() {
        let line = paper_market_line(Network::Mainnet, None, ExecMode::Paper);
        assert!(
            line.starts_with("PAPER market data comes from mainnet"),
            "{line}"
        );
        assert!(line.contains("default of a PAPER start"), "{line}");
        let line = paper_market_line(Network::Testnet, Some(Network::Testnet), ExecMode::Paper);
        assert!(
            line.starts_with("PAPER market data comes from testnet"),
            "{line}"
        );
        assert!(line.contains("--network testnet"), "{line}");
        let line = paper_market_line(Network::Testnet, None, ExecMode::Live);
        assert!(line.contains("LIVE was asked for"), "{line}");
        for line in [
            paper_market_line(Network::Mainnet, None, ExecMode::Paper),
            paper_market_line(Network::Testnet, Some(Network::Testnet), ExecMode::Paper),
        ] {
            assert!(!line.contains('\n'), "one line: {line}");
        }
    }

    /// kerf.log is written whenever a desk is served, with or without arguments; the one-shot
    /// commands keep printing to the console only.
    #[test]
    fn desk_log_for_every_way_of_starting() {
        let parse = |args: &[&str]| resolve(Cli::try_parse_from(args).unwrap().command);
        let config = Path::new("desk").join("kerf.toml");
        let log = Some(Path::new("desk").join("kerf.log"));
        for args in [
            &["kerf"][..],
            &["kerf", "run"],
            &["kerf", "run", "--network", "testnet"],
            &["kerf", "run", "--network", "testnet", "--live", "--no-open"],
        ] {
            assert_eq!(log_file(&parse(args), &config), log, "{args:?}");
        }
        for args in [
            &["kerf", "doctor"][..],
            &["kerf", "bench"],
            &["kerf", "scan"],
            &["kerf", "init"],
            &["kerf", "build-info"],
        ] {
            assert_eq!(log_file(&parse(args), &config), None, "{args:?}");
        }
    }

    #[test]
    fn log_sink_writes_file_either_way() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!(
            "kerf-log-sink-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, console) in [("quiet.log", false), ("mirrored.log", true)] {
            let path = dir.join(name);
            let mut sink = LogSink {
                log: RotatingLog::open(path.clone(), 10_000).unwrap(),
                console,
            };
            writeln!(sink, "KERF serving http://127.0.0.1:8787 (testnet)").unwrap();
            sink.flush().unwrap();
            drop(sink);
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                "KERF serving http://127.0.0.1:8787 (testnet)\n"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn subcommands_keep_working() {
        let parse = |args: &[&str]| resolve(Cli::try_parse_from(args).unwrap().command);
        assert_eq!(
            parse(&["kerf", "doctor"]),
            Command::Doctor {
                network: Network::Testnet
            }
        );
        assert_eq!(
            parse(&["kerf", "doctor", "--network", "testnet"]),
            Command::Doctor {
                network: Network::Testnet
            }
        );
        assert_eq!(
            parse(&["kerf", "doctor", "--network", "mainnet"]),
            Command::Doctor {
                network: Network::Mainnet
            }
        );
        assert!(matches!(parse(&["kerf", "bench"]), Command::Bench));
        assert!(matches!(parse(&["kerf", "build-info"]), Command::BuildInfo));
        let info = build_info();
        assert!(
            info.contains(&format!(
                "builder={}
",
                crate::config::DEFAULT_BUILDER_ADDRESS
            )) && info.contains(
                "repo=https://github.com/kerfdesk/kerf
"
            ),
            "{info}"
        );
        match parse(&["kerf", "run", "--network", "testnet", "--live"]) {
            Command::Run(args) => assert!(args.live && args.network == Some(Network::Testnet)),
            other => panic!("{other:?}"),
        }
        // An explicit `run` without flags follows the config, unlike the bare launch.
        assert_eq!(parse(&["kerf", "run"]), Command::Run(RunArgs::default()));
        assert!(matches!(
            parse(&["kerf", "verify-builder"]),
            Command::VerifyBuilder { .. }
        ));
        assert!(
            Cli::try_parse_from(["kerf", "run", "--paper", "--live"]).is_err(),
            "contradictory flags are refused"
        );
        let cli = Cli::try_parse_from(["kerf", "--config", "desk.toml", "scan"]).unwrap();
        assert_eq!(cli.config.as_deref(), Some(Path::new("desk.toml")));
    }

    #[test]
    fn an_explicit_config_path_wins() {
        let pick = |explicit: Option<&Path>| {
            crate::places::choose(&crate::places::Places::from_environment(explicit), &|_| {
                true
            })
            .path
        };
        assert_eq!(pick(Some(Path::new("x/y.toml"))), PathBuf::from("x/y.toml"));
        let found = pick(None);
        let name = found
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        assert!(
            name == DEFAULT_CONFIG_FILE || name == LEGACY_CONFIG_FILE,
            "{name}"
        );
    }

    /// A viewer that holds kerf.log without FILE_SHARE_DELETE (PowerShell's `Get-Content -Wait`)
    /// makes the rename fail with os error 32: the log is copied to kerf.log.1 and emptied
    /// instead, so a rotation loses no line and neither file outgrows its limit.
    #[cfg(windows)]
    #[test]
    fn log_viewer_blocking_rename_loses_no_line() {
        use std::io::Write;
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("kerf-log-viewer-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf.log");
        std::fs::write(dir.join("kerf.log.1"), "yesterday's session\n").unwrap();
        let mut log = RotatingLog::open(path.clone(), 1_000).unwrap();
        // FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE
        let viewer = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(&path)
            .unwrap();
        assert_eq!(
            std::fs::rename(&path, dir.join("probe"))
                .unwrap_err()
                .raw_os_error(),
            Some(32),
            "the rename is really blocked"
        );
        let numbers = |file: &str| -> Vec<u32> {
            let text = std::fs::read_to_string(dir.join(file)).unwrap_or_default();
            text.lines()
                .filter_map(|line| line.strip_prefix("line ")?.get(..4)?.parse().ok())
                .collect()
        };
        let mut before: Vec<u32> = Vec::new();
        for i in 0..1_000 {
            // one write per line, as the logger writes its events
            log.write_all(format!("line {i:04} of a long-running desk\n").as_bytes())
                .unwrap();
            for file in ["kerf.log", "kerf.log.1"] {
                assert!(
                    std::fs::metadata(dir.join(file)).unwrap().len() <= 1_000,
                    "line {i}: {file}"
                );
            }
            let now = numbers("kerf.log");
            if now.first() != before.first() {
                assert_eq!(
                    numbers("kerf.log.1"),
                    before,
                    "line {i}: the rotation lost what kerf.log held"
                );
            }
            assert_eq!(now.last(), Some(&i));
            before = now;
        }
        drop(viewer);
        drop(log);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// kerf.log may carry the desk's sign-in address, so it is owner-only, also after a rotation
    /// (in a folder that grants Authenticated Users Modify, like a second drive).
    #[cfg(windows)]
    #[test]
    fn log_owner_only() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("kerf-log-acl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let granted = std::process::Command::new("icacls")
            .arg(&dir)
            .args(["/grant", "*S-1-5-11:(OI)(CI)(M)"])
            .output()
            .unwrap();
        assert!(granted.status.success());
        let path = dir.join("kerf.log");
        let owner_only = |file: &Path| {
            let acl = String::from_utf8_lossy(
                &std::process::Command::new("icacls")
                    .arg(file)
                    .output()
                    .unwrap()
                    .stdout,
            )
            .to_string();
            assert!(
                !acl.contains("Authenticated Users") && !acl.contains("(I)"),
                "{acl}"
            );
        };
        let mut log = RotatingLog::open(path.clone(), 1_000).unwrap();
        writeln!(log, "the first line").unwrap();
        owner_only(&path);
        for i in 0..100 {
            writeln!(log, "line {i:04} of a long-running desk").unwrap();
        }
        drop(log);
        owner_only(&path);
        owner_only(&dir.join("kerf.log.1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A second launch opens the running desk signed in, also with `open_browser = false`; only
    /// `--no-open` keeps it closed.
    #[test]
    fn second_launch_reopens_signed_in() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-reopen-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            open_browser: false,
            ..Config::default()
        };
        let address: std::net::SocketAddr = "127.0.0.1:8787".parse().unwrap();
        assert_eq!(
            reopen_url(&cfg, address, &RunArgs::default()).as_deref(),
            Some("http://127.0.0.1:8787"),
            "no session stored: the bare page"
        );
        cfg.write_ui_secret(8787, &"a".repeat(64)).unwrap();
        assert_eq!(
            reopen_url(&cfg, address, &RunArgs::default()),
            Some(format!("http://127.0.0.1:8787/?k={}", "a".repeat(64)))
        );
        assert_eq!(
            reopen_url(
                &cfg,
                address,
                &RunArgs {
                    no_open: true,
                    ..RunArgs::default()
                }
            ),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Each port keeps its own session file next to the config (one desk runs per folder, but it
    /// may be started on 8787 or with `--bind 127.0.0.1:8788`): a second launch opens the desk on
    /// either port signed in.
    #[tokio::test]
    async fn two_desks_reopen_signed_in() {
        use tower::ServiceExt;
        let dir = std::env::temp_dir().join(format!(
            "kerf-two-desks-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let mut desks = Vec::new();
        for port in [8787u16, 8788] {
            let address: std::net::SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
            let desk = api::offline_state(cfg.clone(), address);
            cfg.write_ui_secret(port, desk.session.secret()).unwrap(); // as run() does
            desks.push((address, desk));
        }
        for (address, desk) in &desks {
            let page = reopen_url(&cfg, *address, &RunArgs::default()).unwrap();
            let path = page
                .strip_prefix(&format!("http://{address}"))
                .unwrap()
                .to_string();
            let request = axum::http::Request::builder()
                .uri(path)
                .header(axum::http::header::HOST, address.to_string())
                .body(axum::body::Body::empty())
                .unwrap();
            let answer = api::router(desk.clone()).oneshot(request).await.unwrap();
            assert_eq!(
                answer.status(),
                axum::http::StatusCode::SEE_OTHER,
                "the desk on {address} reopened signed in"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One request on an open keep-alive connection: (status, body).
    async fn exchange(
        stream: &mut tokio::net::TcpStream,
        addr: std::net::SocketAddr,
        path: &str,
        headers: &str,
        body: &str,
    ) -> (u16, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let request = format!("POST {path} HTTP/1.1\r\nHost: {addr}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            match tokio::time::timeout(crate::test_timing::fuse_secs(10), stream.read(&mut byte))
                .await
            {
                Ok(Ok(1)) => head.push(byte[0]),
                other => panic!("{path}: the connection ended before the answer ({other:?})"),
            }
        }
        let head = String::from_utf8_lossy(&head).to_string();
        let status = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let length = head
            .lines()
            .find_map(|line| {
                line.split_once(':')
                    .filter(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.trim().parse().ok())
            })
            .unwrap_or(0);
        let mut answer = vec![0u8; length];
        stream.read_exact(&mut answer).await.unwrap();
        (status, String::from_utf8_lossy(&answer).to_string())
    }

    /// From the QUIT ENGINE click on, nothing that opens risk may start. The requests below reach
    /// the desk a moment after the quit, on the browser's open connection, while the listener is
    /// still open, so only the stopping check refuses them. That keeps StopAll the last word: no
    /// order of a late task outlives KERF. Cancels still go through while KERF stops.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn task_during_quit_never_starts() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!(
            "kerf-quit-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        cfg.extensions.enabled = true;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = api::offline_state(cfg, addr);
        let token = state
            .ext
            .token
            .read()
            .unwrap()
            .clone()
            .expect("created at start");
        let server = tokio::spawn(serve_until_quit(listener, state.clone()));
        let auth = format!("Authorization: Bearer {token}\r\n");
        let cookie = format!("Cookie: {}\r\n", state.session.cookie_header());
        let mut browser = tokio::net::TcpStream::connect(addr).await.unwrap();
        // A pair is running: the shutdown waits for it, as it does for engines slow to confirm.
        let pair = exchange(
            &mut browser,
            addr,
            "/api/ext/v1/tasks/pair",
            &auth,
            r#"{"leg_a":"SOAK0","leg_b":"SOAK2","long_spread":true,"usd_per_leg":20}"#,
        )
        .await;
        assert_eq!(pair.0, 200, "{pair:?}");
        let quit = exchange(&mut browser, addr, "/api/quit", &cookie, "{}").await;
        assert_eq!(quit.0, 200, "{quit:?}");
        // At once, well within the 300 ms before the shutdown proper begins:
        let maker = exchange(
            &mut browser,
            addr,
            "/api/ext/v1/tasks/maker",
            &auth,
            r#"{"coin":"xyz:SOAK1","side":"buy","usd":20}"#,
        )
        .await;
        assert!(
            maker.0 != 200 && maker.1.contains("shutting down"),
            "a script's task after QUIT ENGINE: {maker:?}"
        );
        let demo = exchange(&mut browser, addr, "/api/demo", &cookie, "{}").await;
        assert!(
            demo.0 != 200 && demo.1.contains("shutting down"),
            "a desk task after QUIT ENGINE: {demo:?}"
        );
        let cancel = exchange(&mut browser, addr, "/api/cancel-all", &cookie, "{}").await;
        assert_eq!(cancel.0, 200, "CANCEL ALL while KERF stops: {cancel:?}");
        let emergency = exchange(
            &mut browser,
            addr,
            "/api/ext/v1/emergency/cancel-all",
            &auth,
            "{}",
        )
        .await;
        assert_eq!(
            emergency.0, 200,
            "a script's CANCEL ALL while KERF stops: {emergency:?}"
        );
        drop(browser);
        // Once the shutdown proper has begun, a new connection finds the port closed.
        tokio::time::sleep(Duration::from_millis(700)).await;
        let late = match tokio::net::TcpStream::connect(addr).await {
            Ok(mut stream) => {
                let body = r#"{"coin":"xyz:SOAK1","side":"buy","usd":20}"#;
                let request = format!("POST /api/ext/v1/tasks/maker HTTP/1.1\r\nHost: {addr}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = stream.write_all(request.as_bytes()).await;
                let mut answer = Vec::new();
                let _ = tokio::time::timeout(
                    crate::test_timing::fuse_secs(10),
                    stream.read_to_end(&mut answer),
                )
                .await;
                String::from_utf8_lossy(&answer).to_string()
            }
            Err(_) => String::from("refused"),
        };
        assert!(
            !late.starts_with("HTTP/1.1 200"),
            "a task was accepted after QUIT ENGINE: {late}"
        );
        server.await.unwrap().unwrap();
        let desk = state
            .core
            .read()
            .await
            .request(core::ApiRequest::ExtState)
            .await
            .unwrap();
        assert_eq!(
            desk["tasks"]["smart_maker"].as_array().map(Vec::len),
            Some(0),
            "{desk}"
        );
        let traded = desk["positions"]
            .as_array()
            .is_some_and(|p| p.iter().any(|p| p["coin"] == "xyz:SOAK1"));
        assert!(!traded, "the late task never traded: {desk}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn lock_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-lock-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The real limit, two writers taking turns (a desk restarted while the one before still had
    /// kerf.log open): 20 MiB of lines leave exactly kerf.log and kerf.log.1, neither over 8 MiB,
    /// the archive a full file, every line whole and the newest one last.
    #[test]
    fn full_size_log_with_two_writers() {
        let dir = log_dir("full-size");
        let path = dir.join(LOG_FILE);
        let mut writers = [
            RotatingLog::open(path.clone(), LOG_LIMIT).unwrap(),
            RotatingLog::open(path.clone(), LOG_LIMIT).unwrap(),
        ];
        let line = |i: usize| format!("{i:08} {}\n", "x".repeat(1_014));
        let total = 20 * 1_024;
        for i in 0..total {
            writers[i % 2].write_all(line(i).as_bytes()).unwrap();
            if i % 1_024 == 0 {
                assert_log_bounded(&dir, LOG_LIMIT, &format!("line {i}"));
            }
        }
        drop(writers);
        assert_log_bounded(&dir, LOG_LIMIT, "at the end");
        let archive = std::fs::read_to_string(dir.join("kerf.log.1")).unwrap();
        let current = std::fs::read_to_string(&path).unwrap();
        assert!(
            archive.len() as u64 > LOG_LIMIT - 2 * 1_024,
            "the archive is a full file: {} bytes",
            archive.len()
        );
        let numbers: Vec<usize> = archive
            .lines()
            .chain(current.lines())
            .map(|l| {
                assert_eq!(l.len(), 1_023, "a line was cut");
                l[..8].parse().unwrap()
            })
            .collect();
        assert_eq!(numbers.last(), Some(&(total - 1)));
        assert!(
            numbers.windows(2).all(|w| w[0] + 1 == w[1]),
            "the two files hold the newest lines, none missing or out of order"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// kerf.log that cannot be opened - a folder under its name, a config folder that is not
    /// there: the desk gets no log file, keeps whatever else it can have, and says which file,
    /// why and what to do.
    #[test]
    fn unopenable_log_is_reported_not_fatal() {
        let run = resolve(Cli::try_parse_from(["kerf"]).unwrap().command);
        let dir = log_dir("unopenable");
        let config = dir.join(DEFAULT_CONFIG_FILE);
        std::fs::create_dir(dir.join(LOG_FILE)).unwrap();
        let Ok(desk) = open_desk(&run, &config) else {
            panic!("a free folder")
        };
        assert!(
            matches!(desk.lock, Some(Ok(_))),
            "the lock does not depend on the log"
        );
        let Some(Err(error)) = &desk.log else {
            panic!("a folder was opened as kerf.log")
        };
        let said = folder_trouble(&config, None, Some(error));
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(
            said[0].contains(&dir.join(LOG_FILE).display().to_string())
                && said[0].contains("writes no log file")
                && said[0].contains("start KERF again"),
            "{said:?}"
        );
        drop(desk);
        // No folder at all (`--config` with a path that was never made).
        let nowhere = dir.join("never-made").join(DEFAULT_CONFIG_FILE);
        let Ok(desk) = open_desk(&run, &nowhere) else {
            panic!("nobody holds a folder that is not there")
        };
        let (Some(Err(lock)), Some(Err(log))) = (&desk.lock, &desk.log) else {
            panic!("a lock or a log in a folder that is not there")
        };
        let said = folder_trouble(&nowhere, Some(lock), Some(log));
        assert_eq!(said.len(), 1, "one line for one cause: {said:?}");
        assert!(
            said[0].contains("never-made")
                && said[0].contains("does not exist")
                && said[0].contains("Create the folder"),
            "{said:?}"
        );
        // Nothing wrong: nothing said.
        assert!(folder_trouble(&config, None, None).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// kerf.log held by a program that shares nothing, and a config folder nothing can be created
    /// in: the desk starts without the file (and without the lock), and names each with the
    /// system's reason.
    #[cfg(windows)]
    #[test]
    fn locked_log_and_sealed_folder_reported() {
        use std::os::windows::fs::OpenOptionsExt;
        let run = resolve(Cli::try_parse_from(["kerf"]).unwrap().command);
        let dir = log_dir("locked");
        let config = dir.join(DEFAULT_CONFIG_FILE);
        std::fs::write(dir.join(LOG_FILE), "an earlier session\n").unwrap();
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join(LOG_FILE))
            .unwrap();
        let Ok(desk) = open_desk(&run, &config) else {
            panic!("a free folder")
        };
        let Some(Err(error)) = &desk.log else {
            panic!("a file held without sharing was opened")
        };
        assert_eq!(error.raw_os_error(), Some(32));
        let said = folder_trouble(&config, None, Some(error));
        assert!(
            said.len() == 1
                && said[0].contains("kerf.log cannot be opened")
                && said[0].contains("os error 32"),
            "{said:?}"
        );
        drop((desk, holder));
        let Ok(desk) = open_desk(&run, &config) else {
            panic!("a free folder")
        };
        assert!(
            matches!(desk.log, Some(Ok(_))),
            "opened again once the other program let go"
        );
        drop(desk);
        // Everyone is denied creating files in the folder (S-1-1-0, write data = add file).
        let sealed = dir.join("sealed");
        std::fs::create_dir(&sealed).unwrap();
        let icacls = |args: &[&str]| {
            std::process::Command::new("icacls")
                .arg(&sealed)
                .args(args)
                .output()
                .unwrap()
        };
        assert!(icacls(&["/deny", "*S-1-1-0:(WD)"]).status.success());
        let config = sealed.join(DEFAULT_CONFIG_FILE);
        let opened = open_desk(&run, &config);
        let said = match &opened {
            Ok(DeskFiles {
                lock: Some(Err(lock)),
                log: Some(Err(log)),
            }) => folder_trouble(&config, Some(lock), Some(log)),
            _ => Vec::new(),
        };
        drop(opened);
        assert!(icacls(&["/remove:d", "*S-1-1-0"]).status.success());
        assert_eq!(
            said.len(),
            2,
            "the desk starts, without its log and its lock: {said:?}"
        );
        assert!(
            said[0].contains("kerf.log cannot be opened")
                && said[1].contains("kerf.lock cannot be made")
                && said[1].contains("would not be refused"),
            "{said:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A lock file nobody holds blocks nothing, whatever it says: the PID of a live process that
    /// is not a desk (the number was given out again after a crash), another desk's address,
    /// zeros, garbage, nothing. The next start takes the folder and writes its own line.
    #[test]
    fn stale_lock_file_is_taken_over() {
        let dir = lock_dir("stale");
        let file = dir.join(LOCK_FILE);
        let alive = std::process::id();
        let contents: [Vec<u8>; 6] = [
            format!("pid={alive}\naddress=127.0.0.1:8787\n").into_bytes(),
            b"pid=4\n".to_vec(),
            Vec::new(),
            vec![0u8; 4_096],
            b"\xff\xfe pid=notanumber\naddress=nowhere\n\x00\x01".to_vec(),
            "x".repeat(1 << 20).into_bytes(),
        ];
        for content in contents {
            std::fs::write(&file, &content).unwrap();
            let Ok(lock) = DeskLock::acquire(&dir) else {
                panic!(
                    "a lock file of {} bytes that nobody holds blocked the start",
                    content.len()
                )
            };
            assert_eq!(
                std::fs::read_to_string(&file).unwrap(),
                format!("pid={alive}\n"),
                "the file says who holds it now, and nothing older"
            );
            assert_eq!(
                held_by(&dir),
                Some(RunningDesk {
                    pid: Some(alive),
                    address: None
                })
            );
            drop(lock);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a second start does about a held folder: a desk that answers is shown; one whose
    /// address is silent (it is shutting down, or the file is another program's) and a holder
    /// that names no desk are reported with what to do, and no browser is sent to a dead port.
    #[test]
    fn second_start_tells_desk_from_holder() {
        let folder = Path::new("desk");
        let address: std::net::SocketAddr = "127.0.0.1:8787".parse().unwrap();
        let desk = RunningDesk {
            pid: Some(1_234),
            address: Some(address),
        };
        assert_eq!(
            second_start(&desk, folder, |asked| asked == address),
            SecondStart::Show(address)
        );
        let SecondStart::Failed(silent) = second_start(&desk, folder, |_| false) else {
            panic!("a silent port is no desk to show")
        };
        assert!(silent.starts_with("KERF is already running on port 8787 (PID 1234), but no desk answers at 127.0.0.1:8787"), "{silent}");
        assert!(
            silent.contains("kerf.lock")
                && silent.ends_with("Wait a few seconds and start KERF again."),
            "{silent}"
        );
        let starting = RunningDesk {
            pid: Some(1_234),
            address: None,
        };
        let SecondStart::Wait(wait) =
            second_start(&starting, folder, |_| panic!("no address to ask"))
        else {
            panic!("a holder without an address is starting")
        };
        assert!(
            wait.starts_with("KERF is already running (PID 1234)")
                && wait.ends_with("Start KERF again in a moment."),
            "{wait}"
        );
        let SecondStart::Failed(foreign) = second_start(&RunningDesk::default(), folder, |_| {
            panic!("no address to ask")
        }) else {
            panic!("garbage is not a desk")
        };
        assert!(
            foreign.contains("kerf.lock is held by another program")
                && foreign.contains("--config"),
            "{foreign}"
        );
        assert_eq!(
            beside_desk(&RunningDesk::default(), &folder.join(DEFAULT_CONFIG_FILE)),
            foreign,
            "`init` and `agent-new` say the same"
        );
    }

    /// The health question a second start asks is answered by KERF only: a closed port and
    /// another local server are not a desk.
    #[test]
    fn only_kerf_answers_as_a_desk() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let other = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 512];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(
                b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"app\":\"other\"}",
            );
        });
        assert!(!is_kerf_listening(address), "another program's server");
        other.join().unwrap();
        assert!(
            !is_kerf_listening(address),
            "nothing listens there any more"
        );
    }

    /// A lock file held by a program that is not KERF (here: opened the way a desk holds it, with
    /// garbage inside): the start is refused with that said, not with "KERF is already running".
    #[cfg(windows)]
    #[test]
    fn foreign_lock_holder_is_named() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = lock_dir("foreign");
        std::fs::write(dir.join(LOCK_FILE), [0u8; 64]).unwrap();
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0x1)
            .open(dir.join(LOCK_FILE))
            .unwrap();
        let running = held_by(&dir).expect("the file is held");
        assert!(!running.described(), "{running:?}");
        let SecondStart::Failed(text) = second_start(&running, &dir, |_| true) else {
            panic!("zeros are not a desk")
        };
        assert!(
            text.contains("is held by another program and names no KERF desk"),
            "{text}"
        );
        drop(holder);
        assert_eq!(held_by(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `build-info` and `bench` describe and measure the binary: they run whatever state
    /// kerf.toml is in (the build scripts ask `build-info` in folders that may hold any config).
    /// Every other command reads the config, and refuses to go on with one it cannot use.
    #[test]
    fn build_info_needs_no_config() {
        let parse = |args: &[&str]| resolve(Cli::try_parse_from(args).unwrap().command);
        for args in [&["kerf", "build-info"][..], &["kerf", "bench"]] {
            assert!(!reads_config(&parse(args)), "{args:?}");
        }
        let others = [
            &["kerf"][..],
            &["kerf", "run"],
            &["kerf", "init"],
            &["kerf", "scan"],
            &["kerf", "doctor"],
            &["kerf", "agent-new"],
            &["kerf", "approve-agent"],
            &["kerf", "approve-builder-fee"],
            &["kerf", "verify-builder"],
        ];
        for args in others {
            assert!(reads_config(&parse(args)), "{args:?}");
        }
    }

    /// Where the desk listens, and what a bind it refuses says: where the value came from
    /// (kerf.toml or `--bind`) and how to put it right there.
    #[test]
    fn bind_must_be_a_loopback_address() {
        let toml = Path::new("desk").join(DEFAULT_CONFIG_FILE);
        let cfg = |bind: &str| Config {
            bind: bind.into(),
            path: toml.clone(),
            ..Config::default()
        };
        let ok = |flag: Option<&str>, bind: &str| {
            listen_address(flag, &cfg(bind)).map(|a| a.to_string())
        };
        assert_eq!(ok(None, "127.0.0.1:8787").as_deref(), Ok("127.0.0.1:8787"));
        assert_eq!(
            ok(None, " 127.0.0.1:8790 ").as_deref(),
            Ok("127.0.0.1:8790")
        );
        assert_eq!(ok(None, "[::1]:8787").as_deref(), Ok("[::1]:8787"));
        assert_eq!(
            ok(Some("127.0.0.1:0"), "0.0.0.0:8787").as_deref(),
            Ok("127.0.0.1:0"),
            "--bind replaces the config's value for this run"
        );
        for open in [
            "0.0.0.0:8787",
            "192.168.1.5:8787",
            "[::]:8787",
            "8.8.8.8:80",
        ] {
            let refused = ok(None, open).unwrap_err();
            assert!(
                refused.starts_with(&format!("bind = \"{open}\" in {}", toml.display())),
                "{refused}"
            );
            assert!(
                refused.contains("would open the desk to the network")
                    && refused.contains("set bind = \"127.0.0.1:8787\" there"),
                "{refused}"
            );
            let refused = ok(Some(open), "127.0.0.1:8787").unwrap_err();
            assert!(
                refused.starts_with(&format!("--bind {open} would open the desk"))
                    && refused.ends_with("pass --bind 127.0.0.1:<port>."),
                "{refused}"
            );
        }
        for unusable in [
            "localhost:8787",
            "8787",
            "127.0.0.1",
            "127.0.0.1:99999",
            "http://127.0.0.1:8787",
            "",
        ] {
            let refused = ok(None, unusable).unwrap_err();
            assert!(
                refused.contains("is not an address to listen on")
                    && refused.contains("like 127.0.0.1:8787"),
                "{unusable:?}: {refused}"
            );
        }
        assert!(
            ok(Some(&"9".repeat(10_000)), "127.0.0.1:8787")
                .unwrap_err()
                .len()
                < 300,
            "a long value is not repeated in full"
        );
    }

    /// `kerf --help` and every command's help: each command and each flag says what it is, the
    /// usage line says `kerf` whichever binary runs, and a network that does not exist is refused
    /// with the two that do.
    #[test]
    fn the_mcp_flags_parse() {
        let cli = Cli::try_parse_from(["kerf", "--mcp", "--config", "x.toml"]).unwrap();
        assert!(cli.mcp && cli.command.is_none() && cli.mcp_bind.is_none());
        // the desk was started on another port: the bridge is told where
        let there = ["kerf", "--mcp", "--bind", "127.0.0.1:8788"];
        let cli = Cli::try_parse_from(there).unwrap();
        assert_eq!(cli.mcp_bind.as_deref(), Some("127.0.0.1:8788"));
        assert!(Cli::try_parse_from(["kerf", "--bind", "127.0.0.1:8788"]).is_err());
        let run = Cli::try_parse_from(["kerf", "run", "--bind", "127.0.0.1:8788"]).unwrap();
        assert!(run.mcp_bind.is_none());
        let run = Cli::try_parse_from([
            "kerf",
            "run",
            "--mcp-allow-backtest",
            "--allow-reference-feeds",
        ])
        .unwrap();
        match run.command {
            Some(Command::Run(args)) => {
                assert!(args.mcp_allow_backtest && args.allow_reference_feeds)
            }
            other => panic!("{other:?}"),
        }
        assert!(!Cli::try_parse_from(["kerf"]).unwrap().mcp);
    }

    #[test]
    fn every_command_and_flag_is_explained() {
        use clap::CommandFactory;
        let mut cli = Cli::command();
        cli.build();
        let help = cli.render_help().to_string();
        assert!(help.contains("Usage: kerf [OPTIONS] [COMMAND]"), "{help}");
        let mut commands = 0;
        for command in cli
            .get_subcommands_mut()
            .filter(|command| command.get_name() != "help")
        {
            commands += 1;
            let name = command.get_name().to_string();
            assert!(
                command
                    .get_about()
                    .is_some_and(|about| about.to_string().len() > 10),
                "`kerf {name}` has no description"
            );
            for arg in command.get_arguments() {
                assert!(
                    arg.get_help()
                        .is_some_and(|text| text.to_string().len() > 5),
                    "`kerf {name} --{}` has no description",
                    arg.get_id()
                );
            }
            let help = command.render_help().to_string();
            assert!(help.contains(&format!("Usage: kerf {name}")), "{help}");
            assert!(
                !help.contains("(default: BTC) [default: BTC]"),
                "a default said twice: {help}"
            );
        }
        assert_eq!(commands, 17);
        // the mainnet lock: three actions, nothing else, and only the two that write are kept
        // away from a running desk
        for (action, writes) in [("unlock", true), ("lock", true), ("status", false)] {
            let parsed = Cli::try_parse_from(["kerf", "mainnet-live", action]).unwrap();
            let command = parsed.command.unwrap();
            assert_eq!(writes_desk_folder(&command), writes, "{action}");
            assert!(reads_config(&command));
        }
        assert!(Cli::try_parse_from(["kerf", "mainnet-live", "open"]).is_err());
        assert!(Cli::try_parse_from(["kerf", "mainnet-live"]).is_err());
        let refused = Cli::try_parse_from(["kerf", "run", "--network", "devnet"])
            .unwrap_err()
            .to_string();
        assert!(
            refused.contains(
                "invalid value 'devnet' for '--network <NETWORK>': expected testnet or mainnet"
            ),
            "{refused}"
        );
        for (text, network) in [
            ("mainnet", Network::Mainnet),
            ("TESTNET", Network::Testnet),
            ("main", Network::Mainnet),
        ] {
            assert_eq!(network_arg(text), Ok(network));
        }
        let unknown = Cli::try_parse_from(["kerf", "start"])
            .unwrap_err()
            .to_string();
        assert!(
            unknown.contains("unrecognized subcommand 'start'") && unknown.contains("--help"),
            "{unknown}"
        );
    }

    /// `kerf --help` is read by someone who has just downloaded the program: it says how to start in
    /// its first lines, lists the commands a person uses and leaves out the four that are for testnet
    /// and development (they still run), and the config paragraph is short enough to read.
    #[test]
    fn the_help_starts_with_how_to_start() {
        use clap::CommandFactory;
        let mut cli = Cli::command();
        cli.build();
        let help = cli.render_long_help().to_string();
        let how = help
            .find("To start the desk, run `kerf` with nothing after it")
            .expect("how to start");
        let commands = help.find("Commands:").expect("the command list");
        assert!(
            how < commands,
            "the way to start comes before the commands: {help}"
        );
        assert!(
            help.contains("nothing is sent to the exchange"),
            "it says it is PAPER: {help}"
        );
        // the list of commands: the ones a person uses are there, the four helpers are not
        let list = &help[commands..help.find("Options:").expect("the options")];
        for shown in ["run", "init", "scan", "doctor", "attach", "mainnet-live"] {
            assert!(
                list.contains(&format!("\n  {shown} ")),
                "{shown} is listed: {list}"
            );
        }
        let hidden = [
            "bench",
            "approve-agent",
            "approve-builder-fee",
            "verify-builder",
        ];
        for name in hidden {
            assert!(
                !list.contains(&format!("\n  {name} ")),
                "{name} is left out: {list}"
            );
            assert!(
                help.contains(name),
                "the foot of the help names {name} and says it still runs: {help}"
            );
        }
        assert!(help.contains("They still run"), "{help}");
        assert!(
            help.contains("docs/commands.md"),
            "it says where they are described: {help}"
        );
        // `--mcp`: an agent may propose (a person confirms on the desk) and no tool places an order
        let mcp = cli
            .get_arguments()
            .find(|arg| arg.get_id() == "mcp")
            .and_then(|arg| arg.get_help())
            .map(|text| text.to_string())
            .expect("--mcp is explained");
        assert!(
            mcp.contains("Read-only tools by default")
                && mcp.contains("May propose orders")
                && mcp.contains("confirms on the desk")
                && mcp.contains("No tool places one"),
            "{mcp}"
        );
        assert!(
            !mcp.contains("no order"),
            "the old half-truth is gone: {mcp}"
        );
        // ... and they still parse and run as before
        let parse = |args: &[&str]| Cli::try_parse_from(args).unwrap().command.unwrap();
        assert!(matches!(parse(&["kerf", "bench"]), Command::Bench));
        assert!(matches!(
            parse(&["kerf", "approve-agent"]),
            Command::ApproveAgent { .. }
        ));
        assert!(matches!(
            parse(&["kerf", "approve-builder-fee"]),
            Command::ApproveBuilderFee { .. }
        ));
        assert!(matches!(
            parse(&["kerf", "verify-builder"]),
            Command::VerifyBuilder { .. }
        ));
        // the config paragraph used to run to about 600 characters
        let config = cli
            .get_arguments()
            .find(|arg| arg.get_id() == "config")
            .and_then(|arg| arg.get_help())
            .map(|text| text.to_string())
            .expect("the config option is explained");
        assert!(config.len() < 400, "{} characters: {config}", config.len());
        assert!(config.contains("KERF_CONFIG") && config.contains("never searched"));
    }

    fn held_by(dir: &Path) -> Option<RunningDesk> {
        match DeskLock::acquire(dir) {
            Ok(_) => None,
            Err(LockError::Held(running)) => Some(running),
            Err(LockError::Io(error)) => panic!("{}: {error}", dir.display()),
        }
    }

    /// One desk per config folder, whatever its port: a second lock on the folder is refused with
    /// what the first desk wrote (its PID, its address), while a desk with its config in another
    /// folder runs alongside. Once the first lets go, the folder is free again, whatever the file
    /// still says.
    #[test]
    fn one_desk_per_config_folder() {
        let base = lock_dir("folders");
        let (desk, paper) = (base.join("desk"), base.join("desk-paper"));
        std::fs::create_dir_all(&desk).unwrap();
        std::fs::create_dir_all(&paper).unwrap();
        let pid = Some(std::process::id());
        let Ok(mut first) = DeskLock::acquire(&desk) else {
            panic!("a free folder")
        };
        assert_eq!(
            held_by(&desk),
            Some(RunningDesk { pid, address: None }),
            "starting: no address yet"
        );
        first.describe(Some("127.0.0.1:8787".parse().unwrap()));
        let running = held_by(&desk).expect("the folder is held");
        assert_eq!(
            running.message(),
            format!(
                "KERF is already running on port 8787 (PID {})",
                std::process::id()
            )
        );
        let Ok(alongside) = DeskLock::acquire(&paper) else {
            panic!("another folder is another desk's")
        };
        drop(first);
        assert!(
            std::fs::read_to_string(desk.join(LOCK_FILE))
                .unwrap()
                .contains("address=127.0.0.1:8787"),
            "the file still names the desk that ended"
        );
        assert_eq!(
            held_by(&desk),
            None,
            "a lock file left behind blocks nothing"
        );
        drop(alongside);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A second start over a running desk opens nothing of the folder: no kerf.log, and so no
    /// journal, session file or kerf.network either (a desk opens those only once it holds the
    /// lock). The commands that serve no desk keep working next to it, without a lock or a log.
    #[test]
    fn second_start_opens_nothing_of_the_folder() {
        let dir = lock_dir("second");
        let config = dir.join(DEFAULT_CONFIG_FILE);
        let parse = |args: &[&str]| resolve(Cli::try_parse_from(args).unwrap().command);
        let Ok(running) = DeskLock::acquire(&dir) else {
            panic!("a free folder")
        };
        for args in [
            &["kerf"][..],
            &["kerf", "run", "--network", "testnet"],
            &["kerf", "run", "--bind", "127.0.0.1:8788", "--no-open"],
        ] {
            match open_desk(&parse(args), &config) {
                Err(desk) => assert_eq!(desk.pid, Some(std::process::id()), "{args:?}"),
                Ok(_) => panic!("{args:?}: a second desk on a folder that has one"),
            }
        }
        for args in [
            &["kerf", "doctor"][..],
            &["kerf", "bench"],
            &["kerf", "build-info"],
            &["kerf", "scan"],
            &["kerf", "verify-builder"],
        ] {
            let Ok(files) = open_desk(&parse(args), &config) else {
                panic!("{args:?} is refused next to a desk")
            };
            assert!(files.lock.is_none() && files.log.is_none(), "{args:?}");
        }
        assert!(
            !dir.join("kerf.log").exists(),
            "a refused start opened kerf.log"
        );
        drop(running);
        let Ok(desk) = open_desk(&parse(&["kerf"]), &config) else {
            panic!("the folder is free again")
        };
        assert!(matches!(desk.lock, Some(Ok(_))) && desk.log.is_some());
        assert!(dir.join("kerf.log").exists());
        drop(desk);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The lines a child process prints, as they come.
    fn child_lines(child: &mut std::process::Child) -> std::sync::mpsc::Receiver<String> {
        use std::io::BufRead;
        let (lines, receiver) = std::sync::mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(stdout)
                .lines()
                .map_while(Result::ok)
            {
                let _ = lines.send(line);
            }
        });
        receiver
    }

    /// Whether a line containing `marker` comes within 30 s.
    fn wait_for(lines: &std::sync::mpsc::Receiver<String>, marker: &str) -> bool {
        let until = std::time::Instant::now() + crate::test_timing::fuse_secs(30);
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            match lines.recv_timeout(left) {
                Ok(line) if line.contains(marker) => return true,
                Ok(_) => {}
                Err(_) => return false,
            }
        }
        false
    }

    /// This test binary again, running only `test` (an ignored one) with `env` set.
    fn child_test(test: &str, env: (&str, &std::ffi::OsStr)) -> std::process::Command {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args([
                test,
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(env.0, env.1)
            .stdout(std::process::Stdio::piped());
        command
    }

    /// The desk of `killed_desk_never_blocks_the_next_start`, in a process of its own: it holds
    /// its folder until it is killed.
    #[test]
    #[ignore = "run by killed_desk_never_blocks_the_next_start, in a process of its own"]
    fn hold_desk_lock() {
        let Some(dir) = std::env::var_os("KERF_TEST_LOCK_DIR") else {
            return;
        };
        let Ok(lock) = DeskLock::acquire(Path::new(&dir)) else {
            panic!("the folder is taken")
        };
        println!("child holds the desk lock");
        std::thread::sleep(Duration::from_secs(120));
        drop(lock);
    }

    /// The run flags of a daemon parse, `--headless` still refuses `--browser`, and `kerf attach`
    /// takes `--print`.
    #[test]
    fn the_daemon_flags_and_the_attach_command_parse() {
        let cli = Cli::try_parse_from([
            "kerf",
            "run",
            "--headless",
            "--api",
            "--mcp-server",
            "--paper",
            "--bind",
            "127.0.0.1:8821",
        ])
        .unwrap();
        let Some(Command::Run(args)) = cli.command else {
            panic!("a run");
        };
        assert!(args.headless && args.api && args.mcp_server && args.paper);
        assert_eq!(args.bind.as_deref(), Some("127.0.0.1:8821"));
        // neither is on unless asked for
        let Some(Command::Run(bare)) = Cli::try_parse_from(["kerf", "run"]).unwrap().command else {
            panic!("a run");
        };
        assert!(!bare.api && !bare.mcp_server && !bare.headless);
        assert!(Cli::try_parse_from(["kerf", "run", "--headless", "--browser"]).is_err());
        let attach =
            Cli::try_parse_from(["kerf", "attach", "--print", "--config", "x.toml"]).unwrap();
        assert_eq!(attach.command, Some(Command::Attach { print: true }));
        let plain = Cli::try_parse_from(["kerf", "attach"]).unwrap();
        assert_eq!(plain.command, Some(Command::Attach { print: false }));
    }

    /// Answers `/api/health` the way a desk does, once, for `is_kerf_listening`.
    fn fake_desk() -> std::net::SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            while let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0u8; 512];
                let _ = stream.read(&mut request);
                let _ = stream.write_all(b"HTTP/1.0 200 OK\r\n\r\n{\"app\":\"kerf\"}");
            }
        });
        address
    }

    /// `attach --print` of a server's desk names it `localhost`: the browser on the person's machine keeps the cookies
    /// of that name apart from those of 127.0.0.1, where a desk of its own signs in. Any other desk is printed as it
    /// listens.
    #[test]
    fn attach_print_names_a_servers_desk_localhost() {
        let link = "http://127.0.0.1:8790/?k=0123abcd";
        assert_eq!(
            printed_link(link, true),
            "http://localhost:8790/?k=0123abcd"
        );
        assert_eq!(printed_link(link, false), link);
        // only the address the desk listens on is renamed, never a part of the secret or another host
        let other = "http://[::1]:8790/?k=http://127.0.0.1:1";
        assert_eq!(printed_link(other, true), other);
    }

    /// `kerf attach` finds the desk of this config folder by its lock, as a second launch does, and
    /// builds the sign-in link from the session the desk stored next to the config: nothing runs,
    /// the desk runs but nothing answers at its address, the desk runs without a stored session,
    /// and the one that works.
    #[test]
    fn attach_finds_the_running_desk_and_its_sign_in() {
        let dir = lock_dir("attach");
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let none = attach_link(&cfg).unwrap_err().to_string();
        assert!(none.contains("no desk is running"), "{none}");
        assert!(none.contains("kerf run --headless"), "{none}");

        // a desk that holds the folder but listens nowhere we can reach
        let mut lock = match DeskLock::acquire(&dir) {
            Ok(lock) => lock,
            Err(_) => panic!("the folder is taken"),
        };
        lock.describe(Some("127.0.0.1:9".parse().unwrap()));
        let silent = attach_link(&cfg).unwrap_err().to_string();
        assert!(
            silent.contains("no desk answers at 127.0.0.1:9"),
            "{silent}"
        );

        // the desk answers, but its session was never stored (an older desk, another folder)
        let address = fake_desk();
        lock.describe(Some(address));
        let unsigned = attach_link(&cfg).unwrap_err().to_string();
        assert!(unsigned.contains("its sign-in is not stored"), "{unsigned}");

        cfg.write_ui_secret(
            address.port(),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        let (link, said) = attach_link(&cfg).unwrap();
        assert_eq!(link, format!("http://{address}/?k=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"));
        assert!(
            said.starts_with("KERF is already running on port"),
            "{said}"
        );
        drop(lock);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The banner of a headless desk says where it listens, the mode, the network and where the
    /// token files are - and carries no token and no sign-in link.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_headless_banner_names_the_token_files_and_never_a_token() {
        let dir = lock_dir("banner");
        let mut cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        cfg.extensions.enabled = true;
        let state = api::offline_state(cfg, "127.0.0.1:8821".parse().unwrap());
        *state.ext.token.write().unwrap() = Some("trade-secret-0123".into());
        *state.ext.read_token.write().unwrap() = Some("read-secret-4567".into());
        let lines = headless_banner(
            &state,
            "http://127.0.0.1:8821",
            true,
            Network::Mainnet,
            ExecMode::Paper,
        )
        .join("\n");
        assert!(lines.contains("http://127.0.0.1:8821"), "{lines}");
        assert!(
            lines.contains("PAPER") && lines.contains("mainnet"),
            "{lines}"
        );
        assert!(
            lines.contains("kerf attach"),
            "how to attach a page: {lines}"
        );
        assert!(lines.contains(crate::config::EXT_TOKEN_FILE), "{lines}");
        assert!(
            lines.contains(crate::config::EXT_READ_TOKEN_FILE),
            "{lines}"
        );
        for secret in ["trade-secret-0123", "read-secret-4567", "?k="] {
            assert!(!lines.contains(secret), "{secret} is not printed: {lines}");
        }
        // MCP is named only once it is on, with its own token file
        assert!(!lines.contains("MCP"), "{lines}");
        state.mcp.force_on().unwrap();
        let lines = headless_banner(
            &state,
            "http://127.0.0.1:8821",
            false,
            Network::Testnet,
            ExecMode::Live,
        )
        .join("\n");
        assert!(
            lines.contains("LIVE") && lines.contains("MCP server"),
            "{lines}"
        );
        assert!(lines.contains(crate::config::MCP_TOKEN_FILE), "{lines}");
        assert!(lines.contains("Local automation API: off"), "{lines}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A desk killed without a word (a crash, End task) leaves its folder free: the operating
    /// system lets go of the lock with the process, so the next start never waits for it.
    #[test]
    fn killed_desk_never_blocks_the_next_start() {
        let dir = lock_dir("killed");
        let mut child = child_test(
            "app::tests::hold_desk_lock",
            ("KERF_TEST_LOCK_DIR", dir.as_os_str()),
        )
        .spawn()
        .unwrap();
        let lines = child_lines(&mut child);
        if !wait_for(&lines, "child holds the desk lock") {
            let _ = child.kill();
            panic!("the child desk did not start");
        }
        let running = held_by(&dir);
        if running.as_ref().and_then(|desk| desk.pid) != Some(child.id()) {
            let _ = child.kill();
            panic!("the folder of a running desk was not held by it: {running:?}");
        }
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(held_by(&dir), None, "a killed desk still blocks its folder");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The desk of `console_break_stops_the_desk_cleanly`, in a process of its own: an offline
    /// desk with a Smart Maker working, wired to the console as `run` wires it, saying how far
    /// its shutdown got.
    #[test]
    #[ignore = "run by console_break_stops_the_desk_cleanly, in a process of its own"]
    fn console_break_desk() {
        let Some(dir) = std::env::var_os("KERF_TEST_CONSOLE_DIR") else {
            return;
        };
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let cfg = Config {
                path: PathBuf::from(dir).join(DEFAULT_CONFIG_FILE),
                ..Config::default()
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let state = api::offline_state(cfg, listener.local_addr().unwrap());
            stop_on_signals(&state);
            let chase = serde_json::from_value(
                serde_json::json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": 200 }),
            )
            .unwrap();
            state
                .core
                .read()
                .await
                .request(core::ApiRequest::ChaseStart(chase))
                .await
                .unwrap();
            println!("child desk serving");
            serve_until_quit(listener, state.clone()).await.unwrap();
            let desk = state
                .core
                .read()
                .await
                .request(core::ApiRequest::ExtState)
                .await
                .unwrap();
            if desk["tasks"]["smart_maker"]
                .as_array()
                .is_some_and(Vec::is_empty)
            {
                println!("child desk engines stopped");
            }
            // the rest of the shutdown takes a moment: a second event comes meanwhile
            tokio::time::sleep(Duration::from_millis(1_500)).await;
            state.core.write().await.shutdown().await;
            println!("child desk stopped");
        });
    }

    /// Ctrl+Break, and another one while KERF is stopping, end the desk the way QUIT ENGINE does:
    /// the engines are stopped and the process ends by itself. Windows ends a console process at
    /// once on an event nobody answers: Ctrl+Break used to have no listener, and Ctrl+C lost its
    /// own as soon as the shutdown began. The child desk gets the events alone (a process group
    /// of its own); closing the console window takes the same path.
    #[cfg(windows)]
    #[test]
    fn console_break_stops_the_desk_cleanly() {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Console::{GenerateConsoleCtrlEvent, CTRL_BREAK_EVENT};
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        let dir = lock_dir("console");
        let mut child = child_test(
            "app::tests::console_break_desk",
            ("KERF_TEST_CONSOLE_DIR", dir.as_os_str()),
        )
        .creation_flags(CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .unwrap();
        let lines = child_lines(&mut child);
        // After each line, the next Ctrl+Break: the first one stops the desk, the second comes
        // while it is still stopping.
        for (marker, then_break) in [
            ("child desk serving", true),
            ("child desk engines stopped", true),
            ("child desk stopped", false),
        ] {
            if !wait_for(&lines, marker) {
                let _ = child.kill();
                let status = child.wait().ok();
                panic!("no `{marker}` from the child desk (it ended: {status:?})");
            }
            // SAFETY: a plain Win32 call; the process group is the child's alone.
            if then_break && unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, child.id()) } == 0
            {
                // no console to send it through (a runner without one): nothing to test here
                let _ = child.kill();
                eprintln!("skipped: this process has no console");
                return;
            }
        }
        let status = child.wait().unwrap();
        assert!(status.success(), "{status:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// QUIT ENGINE with a Smart Maker part-filled: once the desk has stopped, its journal holds
    /// the fill and the finished task, in whole lines and nothing else (the journal writes every
    /// record in one go, unbuffered, and the core writes the tasks QUIT ENGINE ended before it goes).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn quit_leaves_the_journal_whole() {
        let dir = lock_dir("journal");
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let (ui, _) = tokio::sync::broadcast::channel(api::UI_CHANNEL_CAPACITY);
        let handle = core::spawn_offline_as(
            cfg.clone(),
            Network::Testnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let state = Arc::new(api::AppState::new(
            cfg,
            handle,
            ui,
            ext,
            listener.local_addr().unwrap(),
        ));
        let server = tokio::spawn(serve_until_quit(listener, state.clone()));
        let info = state
            .core
            .read()
            .await
            .request(core::ApiRequest::JournalInfo)
            .await
            .unwrap();
        let journal = PathBuf::from(info["path"].as_str().unwrap());
        let coin = "xyz:SOAK1";
        let chase =
            serde_json::from_value(serde_json::json!({ "coin": coin, "is_buy": true, "usd": 200 }))
                .unwrap();
        state
            .core
            .read()
            .await
            .request(core::ApiRequest::ChaseStart(chase))
            .await
            .unwrap();
        // a seller trades 2 of its ~11.5 contracts through its bid
        let print = hl_core::ws::Trade {
            coin: coin.into(),
            side: "A".into(),
            px: rust_decimal::Decimal::ONE,
            sz: rust_decimal::Decimal::from(2),
            time: hl_core::now_ms(),
            tid: 41,
            users: None,
        };
        let message = hl_core::ws::WsMessage {
            event: hl_core::ws::WsEvent::Trades(vec![print]),
            recv_at: std::time::Instant::now(),
        };
        state
            .core
            .read()
            .await
            .tx
            .send(core::CoreMsg::Ws(message))
            .map_err(|_| "core gone")
            .unwrap();
        for _ in 0..100 {
            if crate::journal::read(&journal, crate::journal::JOURNAL_LIMIT)
                .fills
                .len()
                == 1
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        state.stopping.store(true, Ordering::SeqCst);
        state.quit.notify_one();
        server.await.unwrap().unwrap();
        state.core.write().await.shutdown().await;
        let text = std::fs::read_to_string(&journal).unwrap();
        assert!(text.ends_with('\n'), "{text}");
        for line in text.lines() {
            assert!(
                serde_json::from_str::<serde_json::Value>(line).is_ok(),
                "a torn line: {line}"
            );
        }
        let data = crate::journal::read(&journal, crate::journal::JOURNAL_LIMIT);
        assert_eq!(
            (data.fills.len(), data.tasks.len(), data.skipped_lines),
            (1, 1, 0),
            "{text}"
        );
        assert_eq!(data.tasks[0].coin, coin);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `agent-new` (forced or not) and `init` write into the config folder: next to a running
    /// desk they are refused with what the desk's lock says, and write nothing. On a free folder
    /// they hold the lock while they write, so that no desk starts on half of it.
    #[test]
    fn folder_writers_refused_beside_a_desk() {
        let dir = lock_dir("writers");
        let config = dir.join(DEFAULT_CONFIG_FILE);
        let parse = |args: &[&str]| resolve(Cli::try_parse_from(args).unwrap().command);
        let Ok(mut running) = DeskLock::acquire(&dir) else {
            panic!("a free folder")
        };
        running.describe(Some("127.0.0.1:8787".parse().unwrap()));
        for args in [
            &["kerf", "agent-new", "--force"][..],
            &["kerf", "agent-new", "--network", "mainnet"],
            &["kerf", "init"],
        ] {
            match open_desk(&parse(args), &config) {
                Err(desk) => {
                    let refusal = beside_desk(&desk, &config);
                    assert!(
                        refusal.starts_with(&format!(
                            "KERF is already running on port 8787 (PID {}): ",
                            std::process::id()
                        )),
                        "{args:?}: {refusal}"
                    );
                }
                Ok(_) => panic!("{args:?} would write next to a running desk"),
            }
        }
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [LOCK_FILE],
            "nothing but the desk's lock is in the folder"
        );
        drop(running);
        let Ok(writing) = open_desk(&parse(&["kerf", "agent-new", "--force"]), &config) else {
            panic!("a free folder")
        };
        assert!(matches!(writing.lock, Some(Ok(_))) && writing.log.is_none());
        assert!(
            open_desk(&parse(&["kerf"]), &config).is_err(),
            "a desk started while agent-new writes"
        );
        drop(writing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Windows logging off or shutting down while a desk runs without a console (a double-clicked
    /// kerf.exe): its window lets the session end, starts the shutdown QUIT ENGINE starts at
    /// WM_ENDSESSION, and answers that only once the desk has stopped - Windows may end the process
    /// as soon as it has the answer. The window is never visible and has no taskbar button.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn session_end_stops_the_desk_first() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, IsWindowVisible, SendMessageW, ENDSESSION_LOGOFF, GWL_EXSTYLE,
            WM_ENDSESSION, WM_QUERYENDSESSION, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
        };
        let dir = lock_dir("session-end");
        let cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let state = api::offline_state(cfg, listener.local_addr().unwrap());
        let chase = serde_json::from_value(
            serde_json::json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": 200 }),
        )
        .unwrap();
        state
            .core
            .read()
            .await
            .request(core::ApiRequest::ChaseStart(chase))
            .await
            .unwrap();
        let (watching, window) = stop_on_session_end(&state).expect("the window is made");
        // SAFETY: plain Win32 calls on a window of this process.
        let (visible, style) = unsafe {
            (
                IsWindowVisible(window as _),
                GetWindowLongPtrW(window as _, GWL_EXSTYLE) as u32,
            )
        };
        assert_eq!(visible, 0, "the window is never shown");
        assert!(
            style & WS_EX_TOOLWINDOW != 0 && style & WS_EX_APPWINDOW == 0,
            "no taskbar button: {style:#x}"
        );
        let server = tokio::spawn(serve_until_quit(listener, state.clone()));
        // The question: yes, and nothing stops yet (another program may still answer no).
        // SAFETY: as above; SendMessageW waits for the window's thread to answer.
        let asked = tokio::task::spawn_blocking(move || unsafe {
            SendMessageW(
                window as _,
                WM_QUERYENDSESSION,
                0,
                ENDSESSION_LOGOFF as isize,
            )
        })
        .await
        .unwrap();
        assert_eq!(asked, 1, "KERF does not keep the session open");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !state.stopping.load(Ordering::SeqCst),
            "the desk stopped at the question"
        );
        // The end: the desk stops, and Windows has its answer only after that.
        let answered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ending = {
            let answered = answered.clone();
            std::thread::spawn(move || {
                // SAFETY: as above.
                unsafe { SendMessageW(window as _, WM_ENDSESSION, 1, ENDSESSION_LOGOFF as isize) };
                answered.store(true, Ordering::SeqCst);
            })
        };
        let served = tokio::time::timeout(crate::test_timing::fuse_secs(30), server).await;
        assert!(
            matches!(served, Ok(Ok(Ok(())))),
            "the session's end did not stop the desk"
        );
        let desk = state
            .core
            .read()
            .await
            .request(core::ApiRequest::ExtState)
            .await
            .unwrap();
        assert_eq!(
            desk["tasks"]["smart_maker"].as_array().map(Vec::len),
            Some(0),
            "{desk}"
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !answered.load(Ordering::SeqCst),
            "Windows had its answer before the desk had stopped"
        );
        state.core.write().await.shutdown().await;
        drop(watching);
        tokio::task::spawn_blocking(move || ending.join())
            .await
            .unwrap()
            .unwrap();
        assert!(answered.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
