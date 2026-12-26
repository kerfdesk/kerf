// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `kerf server …`: KERF on a Linux server of one's own in one command, and `kerf bots …`, the
//! bots of a running desk from its own shell.
//!
//! `sudo ./kerf server install` makes a system user, puts this binary at [`BIN_PATH`], writes the
//! config in [`DATA_DIR`] (the desk on 127.0.0.1 only, agent keys in the encrypted vault, the agent
//! approved for [`AGENT_DAYS`] days), a vault password readable by that user alone, and a hardened
//! systemd unit that starts the desk headless in PAPER. The person reaches it over an SSH tunnel.
//! Nothing listens on an outside address, and no key leaves the server.

use crate::app::network_arg;
use crate::config::Config;
use crate::keystore::{Backend, VAULT_PASSWORD_FILE_ENV};
use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use hl_core::Network;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command as Proc;

pub const UNIT: &str = "kerf.service";
pub const UNIT_PATH: &str = "/etc/systemd/system/kerf.service";
pub const BIN_PATH: &str = "/usr/local/bin/kerf";
pub const DATA_DIR: &str = "/var/lib/kerf";
pub const SECRET_DIR: &str = "/etc/kerf";
pub const PASS_FILE: &str = "/etc/kerf/vault-password";
/// A server's agent lapses after this many days (owner's rule: at most 30).
pub const AGENT_DAYS: u32 = 30;
const _: () = assert!(AGENT_DAYS <= 30);

#[derive(Args, Debug, PartialEq)]
pub struct ServerArgs {
    #[command(subcommand)]
    pub command: ServerCommand,
}

#[derive(Subcommand, Debug, PartialEq)]
pub enum ServerCommand {
    /// Install KERF as a service of this Linux server (with sudo): a system user, the desk on
    /// 127.0.0.1 in PAPER under systemd, agent keys in the encrypted vault, agents for 30 days
    Install {
        /// the system user the desk runs as
        #[arg(long, default_value = "kerf")]
        user: String,
        /// the desk's port on 127.0.0.1
        #[arg(long, default_value_t = 8787)]
        port: u16,
        /// the network of the desk's account
        #[arg(long, default_value = "mainnet", value_parser = network_arg)]
        network: Network,
        /// print what would be done and change nothing
        #[arg(long)]
        dry: bool,
    },
    /// Is the desk running, on which address, in which world; when its agent lapses
    Status,
    /// Run a kerf command as the desk's user, with its config and vault:
    /// `sudo kerf server as agent-new --network mainnet`, `sudo kerf server as attach --print`,
    /// `sudo kerf server as bots new --name mm --coins BTC`
    As {
        /// the command and its arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        args: Vec<String>,
    },
    /// Start the desk in LIVE (`on`) or back in PAPER (`off`); LIVE needs the mainnet lock open
    /// (`sudo kerf server as mainnet-live unlock`) and confirms in the desk's window
    Live {
        /// on: LIVE; off: PAPER
        #[arg(value_parser = ["on", "off"])]
        action: String,
    },
    /// Stop and remove the service; the data in /var/lib/kerf and the vault password stay
    Uninstall,
}

#[derive(Args, Debug, PartialEq)]
pub struct BotsArgs {
    #[command(subcommand)]
    pub command: BotsCommand,
}

#[derive(Subcommand, Debug, PartialEq)]
pub enum BotsCommand {
    /// Make a bot token on the desk running on this config and print its address
    New {
        /// the bot's name, as the desk shows it
        #[arg(long)]
        name: String,
        /// paper or replay; LIVE is reached through the checklist only
        #[arg(long, default_value = "paper", value_parser = ["paper", "replay"])]
        mode: String,
        /// the recording a REPLAY bot plays (a file of the recordings folder)
        #[arg(long)]
        tape: Option<String>,
        /// markets, comma-separated
        #[arg(long, value_delimiter = ',', default_value = "BTC")]
        coins: Vec<String>,
        /// the largest order, USD
        #[arg(long, default_value_t = 100.0)]
        max_order_usd: f64,
        /// the largest position, USD
        #[arg(long, default_value_t = 500.0)]
        max_position_usd: f64,
        /// the day's loss at which its orders are cancelled, USD
        #[arg(long, default_value_t = 50.0)]
        max_day_loss_usd: f64,
        /// with Chaos on, as the checklist needs before LIVE
        #[arg(long)]
        chaos: bool,
        /// the person knows the bot runs on the same host as the desk
        #[arg(long)]
        ack_host_risk: bool,
    },
    /// The bots of the desk: id, name, world, markets
    List,
    /// A bot's checklist to LIVE
    Checklist {
        /// the bot's id (`kerf bots list`)
        id: u64,
    },
}

/// The steps of an install, in order: what `--dry` prints and what runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    User(String),
    Binary {
        from: PathBuf,
    },
    SecretDir(String),
    Password(String),
    Config {
        user: String,
        port: u16,
        network: Network,
    },
    Unit(String),
    Start,
}

pub fn plan(user: &str, port: u16, network: Network, from: &Path) -> Vec<Step> {
    vec![
        Step::User(user.into()),
        Step::Binary { from: from.into() },
        Step::SecretDir(user.into()),
        Step::Password(user.into()),
        Step::Config {
            user: user.into(),
            port,
            network,
        },
        Step::Unit(unit_text(user, false)),
        Step::Start,
    ]
}

/// The service: the desk headless with its API, PAPER unless `live`, as `user`, with the vault's
/// password from a file of that user's; it may write its data folder and nothing else.
pub fn unit_text(user: &str, live: bool) -> String {
    let world = if live { "--live" } else { "--paper" };
    format!(
        "[Unit]
Description=KERF desk (headless)
After=network-online.target
Wants=network-online.target

[Service]
User={user}
Group={user}
Environment={VAULT_PASSWORD_FILE_ENV}={PASS_FILE}
ExecStart={BIN_PATH} --config {DATA_DIR}/kerf.toml run --headless --api {world}
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths={DATA_DIR}
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target
"
    )
}

/// The config a server's desk starts with: 127.0.0.1 only, the vault, a 30-day agent, no browser.
pub fn server_config(cfg: &mut Config, port: u16, network: Network) {
    cfg.bind = format!("127.0.0.1:{port}");
    cfg.network = network;
    cfg.open_browser = false;
    cfg.agent_valid_days = AGENT_DAYS;
    cfg.keystore.backend = Backend::Vault;
}

fn say(step: &Step) -> String {
    match step {
        Step::User(user) => format!("system user {user} (home {DATA_DIR}, no login shell)"),
        Step::Binary { from } => format!("{} -> {BIN_PATH}", from.display()),
        Step::SecretDir(user) => format!("{SECRET_DIR}: owner {user}, mode 700"),
        Step::Password(user) => {
            format!("{PASS_FILE}: a random vault password, owner {user}, mode 600 (kept if there is one)")
        }
        Step::Config { port, network, .. } => format!(
            "{DATA_DIR}/kerf.toml: bind 127.0.0.1:{port}, {network}, keys in the vault, agent for {AGENT_DAYS} days"
        ),
        Step::Unit(_) => format!("{UNIT_PATH}: the desk headless with its API, PAPER, hardened"),
        Step::Start => format!("systemctl enable --now {UNIT}"),
    }
}

fn run(program: &str, args: &[&str]) -> Result<String> {
    let out = Proc::new(program)
        .args(args)
        .output()
        .with_context(|| format!("{program} could not be started"))?;
    if !out.status.success() {
        bail!(
            "{program} {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn root_check() -> Result<()> {
    if !cfg!(target_os = "linux") {
        bail!("kerf server is for a Linux server with systemd");
    }
    if run("id", &["-u"])? != "0" {
        bail!("run it with sudo: it makes a system user and a systemd service");
    }
    if !Path::new("/run/systemd/system").exists() {
        bail!(
            "this system does not run systemd: start the desk by hand, `kerf run --headless --api`"
        );
    }
    Ok(())
}

fn chown(user: &str, path: &str) -> Result<()> {
    run("chown", &["-R", &format!("{user}:{user}"), path]).map(|_| ())
}

fn to_hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_of(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path)?;
    Ok(to_hex(Sha256::digest(&bytes)))
}

fn apply(step: &Step) -> Result<()> {
    match step {
        Step::User(user) => {
            if run("id", &["-u", user]).is_err() {
                run(
                    "useradd",
                    &[
                        "--system",
                        "--home-dir",
                        DATA_DIR,
                        "--create-home",
                        "--shell",
                        "/usr/sbin/nologin",
                        user,
                    ],
                )?;
            }
            std::fs::create_dir_all(DATA_DIR)?;
            chown(user, DATA_DIR)?;
            run("chmod", &["700", DATA_DIR])?;
        }
        Step::Binary { from } => {
            if from != Path::new(BIN_PATH) {
                let temp = format!("{BIN_PATH}.new");
                std::fs::copy(from, &temp).context("the binary could not be copied")?;
                run("chmod", &["755", &temp])?;
                std::fs::rename(&temp, BIN_PATH)?;
            }
        }
        Step::SecretDir(user) => {
            std::fs::create_dir_all(SECRET_DIR)?;
            chown(user, SECRET_DIR)?;
            run("chmod", &["700", SECRET_DIR])?;
        }
        Step::Password(user) => {
            if !Path::new(PASS_FILE).exists() {
                let mut bytes = [0u8; 32];
                rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut bytes);
                std::fs::write(PASS_FILE, format!("{}\n", to_hex(bytes)))?;
            }
            run("chmod", &["600", PASS_FILE])?;
            chown(user, PASS_FILE)?;
        }
        Step::Config {
            user,
            port,
            network,
        } => {
            let path = Path::new(DATA_DIR).join("kerf.toml");
            let mut cfg = Config::load(&path)?;
            server_config(&mut cfg, *port, *network);
            cfg.save()?;
            chown(user, DATA_DIR)?;
        }
        Step::Unit(text) => {
            std::fs::write(UNIT_PATH, text)?;
            run("systemctl", &["daemon-reload"])?;
        }
        Step::Start => {
            run("systemctl", &["enable", "--now", UNIT])?;
        }
    }
    Ok(())
}

pub fn server(args: &ServerArgs) -> Result<()> {
    match &args.command {
        ServerCommand::Install {
            user,
            port,
            network,
            dry,
        } => {
            let from = std::env::current_exe()?;
            let steps = plan(user, *port, *network, &from);
            if *dry {
                for (n, step) in steps.iter().enumerate() {
                    println!("{}. {}", n + 1, say(step));
                }
                if let Some(Step::Unit(text)) = steps.iter().find(|s| matches!(s, Step::Unit(_))) {
                    println!("\n{text}");
                }
                return Ok(());
            }
            root_check()?;
            println!(
                "KERF {} sha256 {}",
                env!("CARGO_PKG_VERSION"),
                sha256_of(&from)?
            );
            for (n, step) in steps.iter().enumerate() {
                println!("{}. {}", n + 1, say(step));
                apply(step).with_context(|| format!("step {} ({})", n + 1, say(step)))?;
            }
            let ready = wait_ready(*port);
            println!(
                "\nThe desk {} on 127.0.0.1:{port} (PAPER).\n\
                 Next:\n\
                 1. On your computer: ssh -N -L {port}:127.0.0.1:{port} <you>@<this server>\n\
                 2. Here: sudo kerf server as attach --print   (open the link on your computer)\n\
                 3. Here: sudo kerf server as agent-new --network {network}; approve it in the desk's Setup (it lapses in {AGENT_DAYS} days)\n\
                 4. Here or in the desk: sudo kerf server as bots new --name mybot --coins BTC --chaos --ack-host-risk",
                if ready { "runs" } else { "is starting" }
            );
            Ok(())
        }
        ServerCommand::Status => status(),
        ServerCommand::As { args } => as_desk_user(args),
        ServerCommand::Live { action } => {
            root_check()?;
            let user = unit_user().unwrap_or_else(|| "kerf".into());
            std::fs::write(UNIT_PATH, unit_text(&user, action == "on"))?;
            run("systemctl", &["daemon-reload"])?;
            run("systemctl", &["restart", UNIT])?;
            println!(
                "{}",
                if action == "on" {
                    "The desk restarts in LIVE now, with no further question (its window: sudo kerf server as attach --print)."
                } else {
                    "The desk starts in PAPER."
                }
            );
            Ok(())
        }
        ServerCommand::Uninstall => {
            root_check()?;
            let _ = run("systemctl", &["disable", "--now", UNIT]);
            if Path::new(UNIT_PATH).exists() {
                std::fs::remove_file(UNIT_PATH)?;
            }
            run("systemctl", &["daemon-reload"])?;
            println!("The service is removed. {DATA_DIR}, {PASS_FILE} and {BIN_PATH} stay; remove them by hand when they are no longer needed.");
            Ok(())
        }
    }
}

/// Whether the desk on this config is the one `kerf server install` made: the service starts it. Such a desk has no
/// browser of its own: its page is opened on another machine, through an SSH forward.
pub fn is_server_desk(config: &Path) -> bool {
    std::fs::read_to_string(UNIT_PATH).is_ok_and(|unit| unit_starts(&unit, config))
}

/// Whether this unit starts the desk on this config.
pub fn unit_starts(unit: &str, config: &Path) -> bool {
    let same = |named: &str| {
        let named = Path::new(named);
        named == config
            || matches!((named.canonicalize(), config.canonicalize()), (Ok(a), Ok(b)) if a == b)
    };
    let starts = |line: &str| {
        let mut words = line.split_whitespace();
        words.by_ref().any(|word| word == "--config") && words.next().is_some_and(same)
    };
    unit.lines()
        .filter_map(|line| line.strip_prefix("ExecStart="))
        .any(starts)
}

fn unit_user() -> Option<String> {
    std::fs::read_to_string(UNIT_PATH)
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix("User=").map(str::to_string))
}

fn wait_ready(port: u16) -> bool {
    for _ in 0..30 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    false
}

/// What one sees of a server's desk, without its secrets.
fn status() -> Result<()> {
    let active = run("systemctl", &["is-active", UNIT]).unwrap_or_else(|_| "inactive".into());
    println!("service: {active}");
    let unit = std::fs::read_to_string(UNIT_PATH).unwrap_or_default();
    let world = if unit.contains("--live") {
        "LIVE"
    } else {
        "PAPER"
    };
    println!("starts in: {world}");
    let cfg = Config::load(&Path::new(DATA_DIR).join("kerf.toml"));
    if let Ok(cfg) = &cfg {
        println!(
            "address: {} ({})",
            cfg.bind,
            if cfg.bind.starts_with("127.") {
                "this machine only"
            } else {
                "OPEN TO OTHER MACHINES"
            }
        );
        println!(
            "network: {}; agent approved for {} days",
            cfg.network, cfg.agent_valid_days
        );
    }
    let listening = run("ss", &["-ltnH"]).unwrap_or_default();
    let port = cfg
        .as_ref()
        .ok()
        .and_then(|c| c.bind.rsplit(':').next().map(str::to_string))
        .unwrap_or_else(|| "8787".into());
    let outside: Vec<&str> = listening
        .lines()
        .filter_map(|l| l.split_whitespace().nth(3))
        .filter(|a| {
            a.ends_with(&format!(":{port}")) && !a.starts_with("127.") && !a.starts_with("[::1]")
        })
        .collect();
    println!(
        "port {port}: {}",
        if outside.is_empty() {
            "only 127.0.0.1".to_string()
        } else {
            format!("ALSO ON {}", outside.join(", "))
        }
    );
    Ok(())
}

/// `kerf server as …`: the same binary as the service's user, with its config and vault password.
fn as_desk_user(args: &[String]) -> Result<()> {
    root_check()?;
    let user = unit_user().unwrap_or_else(|| "kerf".into());
    let config = format!("{DATA_DIR}/kerf.toml");
    let mut command = Proc::new("runuser");
    command
        .args(["-u", &user, "--", "env"])
        .arg(format!("{VAULT_PASSWORD_FILE_ENV}={PASS_FILE}"))
        .arg(BIN_PATH)
        .args(["--config", &config])
        .args(args)
        .current_dir(DATA_DIR);
    // these write into the desk's folder, which the running desk holds: it stops for them
    let holds = stops_the_desk(args) && run("systemctl", &["is-active", UNIT]).is_ok();
    if holds {
        run("systemctl", &["stop", UNIT])?;
    }
    let status = command.status().context("runuser could not be started");
    if holds {
        run("systemctl", &["start", UNIT])?;
        wait_ready(port_of_desk());
    }
    let status = status?;
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1));
    }
    Ok(())
}

/// Commands that write into the desk's folder and so need the desk stopped while they run.
pub fn stops_the_desk(args: &[String]) -> bool {
    matches!(
        args.first().map(String::as_str),
        Some("agent-new" | "mainnet-live" | "init")
    ) && !args.iter().any(|a| a == "status")
}

fn port_of_desk() -> u16 {
    Config::load(&Path::new(DATA_DIR).join("kerf.toml"))
        .ok()
        .and_then(|c| c.bind.rsplit(':').next().and_then(|p| p.parse().ok()))
        .unwrap_or(8787)
}

/// A signed-in client of the desk that runs on this config.
async fn desk(cfg: &Config) -> Result<(reqwest::Client, String, String)> {
    let (link, _) = crate::app::attach_link(cfg)?;
    let base = link.split("/?k=").next().unwrap_or_default().to_string();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let answer = client.get(&link).send().await?;
    let cookie = answer
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|v| v.split(';').next())
        .collect::<Vec<_>>()
        .join("; ");
    if cookie.is_empty() {
        bail!("the desk did not sign this shell in");
    }
    Ok((client, base, cookie))
}

async fn call(
    client: &reqwest::Client,
    url: String,
    cookie: &str,
    body: Option<Value>,
) -> Result<Value> {
    let request = match body {
        Some(body) => client.post(url).json(&body),
        None => client.get(url),
    };
    let answer = request
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await?;
    let status = answer.status();
    let value: Value = answer.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        bail!(
            "{status}: {}",
            value["msg"]
                .as_str()
                .or(value["error"].as_str())
                .unwrap_or("refused")
        );
    }
    Ok(value)
}

pub fn new_bot_body(command: &BotsCommand) -> Option<Value> {
    let BotsCommand::New {
        name,
        mode,
        tape,
        coins,
        max_order_usd,
        max_position_usd,
        max_day_loss_usd,
        ..
    } = command
    else {
        return None;
    };
    let mut body = json!({
        "name": name,
        "mode": mode,
        "max_order_usd": max_order_usd,
        "limits": {"max_position_usd": max_position_usd, "max_day_loss_usd": max_day_loss_usd},
    });
    if mode == "replay" {
        body["tape"] = json!(tape);
    } else {
        body["coins"] = json!(coins);
    }
    Some(body)
}

pub async fn bots(cfg: &Config, args: &BotsArgs) -> Result<()> {
    let (client, base, cookie) = desk(cfg).await?;
    match &args.command {
        command @ BotsCommand::New {
            chaos,
            ack_host_risk,
            ..
        } => {
            let body = new_bot_body(command).unwrap_or_default();
            let made = call(&client, format!("{base}/api/bots"), &cookie, Some(body)).await?;
            let id = made["bot"]["id"].as_u64().unwrap_or_default();
            if *chaos || *ack_host_risk {
                call(
                    &client,
                    format!("{base}/api/bots/{id}/options"),
                    &cookie,
                    Some(json!({"chaos": chaos, "ack_host_risk": ack_host_risk})),
                )
                .await?;
            }
            println!(
                "bot {id}: {}",
                made["bot"]["name"].as_str().unwrap_or_default()
            );
            println!(
                "its address (keep it like a password): {}",
                made["base_url"].as_str().unwrap_or_default()
            );
        }
        BotsCommand::List => {
            let list = call(&client, format!("{base}/api/bots"), &cookie, None).await?;
            for bot in list["bots"].as_array().into_iter().flatten() {
                println!(
                    "{:>4}  {:<20} {:<7} {}",
                    bot["id"],
                    bot["name"].as_str().unwrap_or_default(),
                    bot["mode"].as_str().unwrap_or_default(),
                    bot["coins"]
                        .as_array()
                        .map(|c| c
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(","))
                        .unwrap_or_default()
                );
            }
        }
        BotsCommand::Checklist { id } => {
            let list = call(
                &client,
                format!("{base}/api/bots/{id}/checklist"),
                &cookie,
                None,
            )
            .await?;
            println!("green: {}", list["green"]);
            for item in list["items"].as_array().into_iter().flatten() {
                println!(
                    "{} {} {}",
                    if item["ok"].as_bool().unwrap_or(false) {
                        "OK "
                    } else {
                        "-- "
                    },
                    item["n"],
                    item["what"].as_str().unwrap_or_default()
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "server_cli_tests.rs"]
mod tests;
