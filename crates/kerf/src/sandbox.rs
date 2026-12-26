// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The sandbox: a PAPER desk with no key, in a process of its own, for the bots whose token is
//! PAPER while this desk trades LIVE. The bot keeps its address and token: the door of the LIVE
//! desk passes its requests and its socket on (`hl_compat.rs`), and the token's rights go with
//! each of them in a header the sandbox takes only with the secret it was started with.
//!
//! - Started the first time a PAPER bot asks, on a free port of 127.0.0.1, with its own folder
//!   (`sandbox/` next to the config: its journal, its bots' memory), `--paper --headless --api`.
//! - It has no agent key and cannot have one: it never reads the key store of this desk, and a
//!   PAPER desk signs nothing.
//! - One allowance of the IP address: while it runs, the sandbox reads with 300 of the 1200
//!   weight a minute and this desk counts its bots' share of 900.
//! - It stops with this desk, however the desk ended: the desk holds the other end of its stdin, and
//!   the system closes that end with the desk. An address is not enough to go by: a desk started
//!   again at once answers at the old one, and the sandbox left behind kept the folder from the new
//!   one's (23.12). It also quits when nobody answers at the desk's address three times in a row.
//! - REPLAY: each recording a bot plays has a sandbox of its own (`sandbox/replay/<name>/`), the
//!   same PAPER desk with the tape in place of that market (`replay_tape.rs`), started whatever
//!   mode this desk is in. It reads with 150 of the weight; at most three tapes play at once.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use crate::replay_tape::TapeStart;
use hl_core::Network;
use std::process::{Child, Command};
use tokio::sync::Mutex;

/// The environment of a sandbox: the secret its door takes a token's rights with.
pub const SECRET_ENV: &str = "KERF_SANDBOX_SECRET";
/// The address of the desk that started it: it quits when that address is gone.
pub const PARENT_ENV: &str = "KERF_SANDBOX_PARENT";
/// Its stdin is held open by the desk that started it: it quits when that ends.
const HELD_ENV: &str = "KERF_SANDBOX_HELD";
/// Its share of the IP address's weight a minute.
pub const WEIGHT_ENV: &str = "KERF_IP_WEIGHT_CAP";
/// What it may read above that share in its first minute.
pub const START_EXTRA_ENV: &str = "KERF_IP_WEIGHT_START";
/// The headers a passed-on request carries.
pub const SECRET_HEADER: &str = "x-kerf-sandbox";
pub const GRANT_HEADER: &str = "x-kerf-grant";

const SANDBOX_WEIGHT: u32 = 300;
/// A REPLAY sandbox reads little of the exchange: the market's description and the candles
/// before its tape.
const REPLAY_WEIGHT: u32 = 150;
const MAX_TAPES: usize = 3;
/// What a sandbox may read above its share while it starts: its own list of every market takes
/// about 300, and without this the first candles a bot asks for wait out the minute and fail.
/// The desk that starts it reads that much less meanwhile, and never under [`DESK_LEAST`].
const START_EXTRA: u32 = 300;
const START_EXTRA_FOR: Duration = Duration::from_secs(60);
const DESK_LEAST: u32 = 600;
const UP_WAIT: Duration = Duration::from_secs(20);
const PARENT_LOOK: Duration = Duration::from_secs(5);

/// The program a sandbox is started from: this very program. On Linux, `/proc/self/exe`, which still opens the running
/// file after it was replaced on disk (a new build, `kerf server install` of a new version), where `current_exe()`
/// names a path that now ends in " (deleted)" and starts nothing; the sandbox is then of the desk's own version.
fn this_program() -> std::io::Result<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        let own = std::path::PathBuf::from("/proc/self/exe");
        if own.exists() {
            return Ok(own);
        }
    }
    std::env::current_exe()
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn a_sandbox_starts_from_the_running_program_even_once_it_was_replaced() {
    let dir = std::env::temp_dir().join(format!("kerf-exe-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // a copy of a program, started, then replaced on disk: /proc/<pid>/exe still runs it
    // (a shell: coreutils may be one multi-call program that knows its tools by the file's own name)
    let copy = dir.join("shell");
    std::fs::copy("/bin/bash", &copy).unwrap();
    // two commands: with one, bash may exec `sleep` in its own place and /proc/<pid>/exe names sleep (seen 21.12)
    let mut child = std::process::Command::new(&copy)
        .args(["-c", "sleep 5; :"])
        .spawn()
        .unwrap();
    std::fs::remove_file(&copy).unwrap();
    std::fs::write(&copy, b"not a program").unwrap();
    let own = std::path::PathBuf::from(format!("/proc/{}/exe", child.id()));
    let named = std::fs::read_link(&own).unwrap();
    assert!(named.to_string_lossy().ends_with(" (deleted)"), "{named:?}");
    let status = std::process::Command::new(&own)
        .args(["-c", "exit 0"])
        .status()
        .unwrap();
    assert!(
        status.success(),
        "the replaced program still starts from /proc/<pid>/exe"
    );
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    let program = this_program().unwrap();
    assert_eq!(
        program,
        std::path::PathBuf::from("/proc/self/exe"),
        "{program:?}"
    );
}

/// The secret this process was started with as a sandbox; `None`: it is no sandbox.
pub fn secret() -> Option<&'static str> {
    static SECRET: OnceLock<Option<String>> = OnceLock::new();
    SECRET
        .get_or_init(|| std::env::var(SECRET_ENV).ok().filter(|s| s.len() >= 32))
        .as_deref()
}

/// At the start of a desk: a sandbox takes its share of the weight and watches its parent.
pub fn on_start() {
    if let Some(cap) = std::env::var(WEIGHT_ENV)
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
    {
        use hl_core::client::ip_weight::set_cap;
        let extra = std::env::var(START_EXTRA_ENV)
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0)
            .min(START_EXTRA);
        set_cap(cap + extra);
        if extra > 0 {
            tokio::spawn(async move {
                tokio::time::sleep(START_EXTRA_FOR).await;
                set_cap(cap);
            });
        }
    }
    if secret().is_none() {
        return;
    }
    if std::env::var_os(HELD_ENV).is_some() {
        // a thread of its own: the read lasts as long as the desk does
        std::thread::spawn(|| {
            let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
            tracing::info!("the desk that started this sandbox has ended: the sandbox quits");
            std::process::exit(0);
        });
    }
    let Some(parent) = std::env::var(PARENT_ENV)
        .ok()
        .and_then(|a| a.parse::<SocketAddr>().ok())
    else {
        return;
    };
    tokio::spawn(async move {
        let mut missed = 0;
        loop {
            tokio::time::sleep(PARENT_LOOK).await;
            let up = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::TcpStream::connect(parent),
            )
            .await
            .is_ok_and(|c| c.is_ok());
            missed = if up { 0 } else { missed + 1 };
            if missed >= 3 {
                tracing::info!("the desk that started this sandbox is gone: the sandbox quits");
                std::process::exit(0);
            }
        }
    });
}

struct Running {
    weight: u32,
    /// what it reads above its share, until when
    extra: Option<(u32, tokio::time::Instant)>,
    child: Option<Child>,
    base: String,
    secret: String,
}

/// What this desk may read a minute beside its sandboxes.
fn desk_cap<'a>(running: impl Iterator<Item = &'a Running>) -> u32 {
    let now = tokio::time::Instant::now();
    let spent: u32 = running
        .map(|r| r.weight + r.extra.filter(|(_, until)| *until > now).map_or(0, |e| e.0))
        .sum();
    hl_core::client::ip_weight::CAP_PER_MIN.saturating_sub(spent)
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// The sandboxes of this desk, started when a bot first needs one: the PAPER one (key `""`) and
/// one for each tape (its path).
#[derive(Default)]
pub struct Sandbox {
    running: std::sync::Arc<Mutex<std::collections::HashMap<String, Running>>>,
    /// how each tape was asked to start, by its path
    starts: std::sync::Mutex<std::collections::HashMap<String, TapeStart>>,
}

impl Sandbox {
    /// A sandbox that is already somewhere (tests: another desk in the same process), for PAPER
    /// bots (`tape` `None`) or for one tape.
    pub fn at(base: String, secret: String, tape: Option<&Path>) -> Sandbox {
        let key = tape.map_or(String::new(), |t| t.to_string_lossy().to_string());
        let running = Running {
            weight: 0,
            extra: None,
            child: None,
            base,
            secret,
        };
        Sandbox {
            running: std::sync::Arc::new(Mutex::new(std::iter::once((key, running)).collect())),
            starts: Default::default(),
        }
    }

    /// The sandbox's address and secret, starting it when it is not running.
    pub async fn reach(
        &self,
        config_dir: &Path,
        network: Network,
        parent: SocketAddr,
        tape: Option<&Path>,
    ) -> Result<(String, String), String> {
        let key = tape.map_or(String::new(), |t| t.to_string_lossy().to_string());
        let mut running = self.running.lock().await;
        if let Some(r) = running.get_mut(&key) {
            let alive = match r.child.as_mut() {
                None => true,
                Some(child) => matches!(child.try_wait(), Ok(None)),
            };
            if alive {
                return Ok((r.base.clone(), r.secret.clone()));
            }
            tracing::warn!("the sandbox has stopped: it is started again");
            running.remove(&key);
        }
        let (dir, weight) = match tape {
            None => (config_dir.join("sandbox"), SANDBOX_WEIGHT),
            Some(tape) => {
                // a tape that ended frees its place for another
                if running.keys().filter(|k| !k.is_empty()).count() >= MAX_TAPES {
                    return Err(format!(
                        "{MAX_TAPES} tapes are playing already: stop a REPLAY bot's tape (move it to PAPER) first"
                    ));
                }
                let name = tape
                    .file_stem()
                    .map_or("tape".into(), |s| s.to_string_lossy().to_string());
                (
                    config_dir.join("sandbox").join("replay").join(name),
                    REPLAY_WEIGHT,
                )
            }
        };
        let when = self.start_of(&key);
        let room = desk_cap(running.values()).saturating_sub(weight);
        let extra = room.saturating_sub(DESK_LEAST).min(START_EXTRA);
        // the desk gives before the sandbox takes
        hl_core::client::ip_weight::set_cap(room - extra);
        let started = start(&dir, network, parent, tape, when, (weight, extra)).await;
        let started = match started {
            Ok(started) => started,
            Err(e) => {
                hl_core::client::ip_weight::set_cap(desk_cap(running.values()));
                return Err(e);
            }
        };
        let reached = (started.base.clone(), started.secret.clone());
        // its first minute over, what it read above its share is the desk's again
        if let Some((_, until)) = started.extra {
            let all = self.running.clone();
            tokio::spawn(async move {
                tokio::time::sleep_until(until).await;
                hl_core::client::ip_weight::set_cap(desk_cap(all.lock().await.values()));
            });
        }
        running.insert(key, started);
        hl_core::client::ip_weight::set_cap(desk_cap(running.values()));
        Ok(reached)
    }

    fn start_of(&self, key: &str) -> TapeStart {
        let starts = self.starts.lock().unwrap_or_else(|e| e.into_inner());
        starts.get(key).copied().unwrap_or_default()
    }

    /// The tape plays from its beginning for the next bot that asks: its sandbox stops, and
    /// starts again as `start` says.
    pub async fn play_from_start(&self, tape: &Path, start: TapeStart) {
        let key = tape.to_string_lossy().to_string();
        if let Ok(mut starts) = self.starts.lock() {
            starts.insert(key.clone(), start);
        }
        self.stop_all_but(|k| k != key).await;
    }

    /// The tapes no bot is on stop: each leaves its place (at most [`MAX_TAPES`] play at once) and
    /// its share of the weight.
    pub async fn let_go_tapes(&self, used: &[PathBuf]) {
        let used: Vec<String> = used
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        self.stop_all_but(|k| k.is_empty() || used.iter().any(|u| u == k))
            .await;
    }

    async fn stop_all_but(&self, stays: impl Fn(&str) -> bool) {
        let mut running = self.running.lock().await;
        let before = running.len();
        running.retain(|k, _| stays(k));
        if running.len() != before {
            hl_core::client::ip_weight::set_cap(desk_cap(running.values()));
        }
    }

    /// The PAPER sandbox stops when no bot is left in PAPER (all moved to LIVE or removed): its share of the address's
    /// weight (300 a minute) comes back to the desk, whose cap was 900 in LIVE while an idle sandbox kept it (RC7, 20.12).
    /// A recording's sandbox (REPLAY) is not touched; the next PAPER bot starts the sandbox again.
    pub async fn let_go_paper(&self) {
        let mut running = self.running.lock().await;
        if running.remove("").is_some() {
            hl_core::client::ip_weight::set_cap(desk_cap(running.values()));
            tracing::info!(
                "no bot is in PAPER: the sandbox stops and gives its share of the weight back"
            );
        }
    }

    /// Whether a sandbox runs now.
    pub async fn is_running(&self) -> bool {
        !self.running.lock().await.is_empty()
    }

    /// Stops the sandboxes (this desk quits).
    pub async fn stop(&self) {
        let mut running = self.running.lock().await;
        if !running.is_empty() {
            running.clear();
            hl_core::client::ip_weight::set_cap(hl_core::client::ip_weight::CAP_PER_MIN);
        }
    }
}

async fn start(
    dir: &PathBuf,
    network: Network,
    parent: SocketAddr,
    tape: Option<&Path>,
    when: TapeStart,
    (weight, extra): (u32, u32),
) -> Result<Running, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("the sandbox's folder: {e}"))?;
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map_err(|e| format!("no free port for the sandbox: {e}"))?
        .port();
    let secret: String = {
        use rand::RngCore;
        let mut bytes = [0u8; 24];
        rand::thread_rng().fill_bytes(&mut bytes);
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    };
    let exe = this_program().map_err(|e| format!("the program's path: {e}"))?;
    let network = match network {
        Network::Mainnet => "mainnet",
        Network::Testnet => "testnet",
    };
    let child = Command::new(exe)
        .arg("--config")
        .arg(dir.join("kerf.toml"))
        .args([
            "run",
            "--paper",
            "--headless",
            "--api",
            "--network",
            network,
        ])
        .arg("--bind")
        .arg(format!("127.0.0.1:{port}"))
        .env(SECRET_ENV, &secret)
        .env(PARENT_ENV, parent.to_string())
        .env(HELD_ENV, "1")
        .env(WEIGHT_ENV, weight.to_string())
        .env(START_EXTRA_ENV, extra.to_string())
        .env(
            crate::replay_tape::TAPE_ENV,
            tape.map(Path::as_os_str).unwrap_or_default(),
        )
        .env(crate::replay_tape::START_ENV, when.word())
        // nothing is ever written to it: it ends when this desk does (see `on_start`)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("the sandbox did not start: {e}"))?;
    // from here on it is stopped with this value, also when it does not come up
    let mut running = Running {
        weight,
        extra: None,
        child: Some(child),
        base: format!("127.0.0.1:{port}"),
        secret,
    };
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let deadline = tokio::time::Instant::now() + UP_WAIT;
    while tokio::net::TcpStream::connect(addr).await.is_err() {
        if let Some(Ok(Some(status))) = running.child.as_mut().map(Child::try_wait) {
            return Err(format!("the sandbox ended as it started ({status})"));
        }
        if tokio::time::Instant::now() > deadline {
            return Err("the sandbox did not come up within 20 s".into());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    match tape {
        Some(tape) => tracing::info!(
            "the sandbox of the tape {} runs on 127.0.0.1:{port}",
            tape.display()
        ),
        None => tracing::info!("the sandbox for PAPER bots runs on 127.0.0.1:{port}"),
    }
    // counted from here: a little longer than the sandbox itself counts, never less
    let until = tokio::time::Instant::now() + START_EXTRA_FOR + Duration::from_secs(5);
    running.extra = (extra > 0).then_some((extra, until));
    Ok(running)
}

#[cfg(test)]
mod left_behind_tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    const PLAYS: &str = "KERF_TEST_PLAYS_SANDBOX";

    /// Not a test of its own: the process the next test starts, a sandbox from `on_start` on.
    #[tokio::test]
    async fn plays_the_sandbox_of_the_next_test() {
        if std::env::var_os(PLAYS).is_none() {
            return;
        }
        on_start();
        println!("the sandbox stands");
        tokio::time::sleep(Duration::from_secs(60)).await;
    }

    /// LEDGER 255: a desk that was killed and started again within a second is at the same address, so the sandbox of
    /// the killed one lived on, held its folder, and every bot of the new desk was answered 503.
    #[test]
    fn a_sandbox_ends_with_its_desk_even_when_another_desk_answers_at_the_address() {
        // the desk that was started again: it answers all along
        let again = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "sandbox::left_behind_tests::plays_the_sandbox_of_the_next_test",
                "--nocapture",
            ])
            .env(PLAYS, "1")
            .env(SECRET_ENV, "s".repeat(48))
            .env(PARENT_ENV, again.local_addr().unwrap().to_string())
            .env(HELD_ENV, "1")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut said = BufReader::new(child.stdout.take().unwrap()).lines();
        assert!(
            said.any(|line| line.is_ok_and(|l| l.contains("the sandbox stands"))),
            "it came up"
        );
        std::thread::sleep(Duration::from_secs(1));
        let while_held = child.try_wait().unwrap();
        assert!(while_held.is_none(), "its desk runs: {while_held:?}");
        // the desk is gone, and with it its end of the pipe
        drop(child.stdin.take());
        let gone = std::time::Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if gone.elapsed() > Duration::from_secs(5) {
                break None;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            status.is_some_and(|s| s.success()),
            "it quits by itself: {status:?}"
        );
    }
}

#[cfg(test)]
mod let_go_tests {
    use super::*;

    /// A sandbox that starts reads more for a minute, out of what the desk has.
    #[test]
    fn a_sandbox_that_starts_has_more_for_a_minute_and_the_desk_less() {
        let now = tokio::time::Instant::now();
        let run = |until| Running {
            weight: SANDBOX_WEIGHT,
            extra: Some((START_EXTRA, until)),
            child: None,
            base: String::new(),
            secret: String::new(),
        };
        assert_eq!(desk_cap([run(now + START_EXTRA_FOR)].iter()), 600);
        assert_eq!(desk_cap([run(now)].iter()), 900, "its first minute is over");
        assert_eq!(desk_cap([].iter()), 1200);
    }

    /// RC7 (20.12): the last PAPER bot gone, the PAPER sandbox stops; a recording's sandbox stays.
    #[tokio::test]
    async fn the_paper_sandbox_stops_when_no_bot_is_left_in_paper() {
        let paper = Sandbox::at("http://127.0.0.1:1".into(), "s".repeat(32), None);
        assert!(paper.is_running().await);
        paper.let_go_paper().await;
        assert!(!paper.is_running().await);
        assert_eq!(
            hl_core::client::ip_weight::cap(),
            hl_core::client::ip_weight::CAP_PER_MIN
        );
        let tape = Sandbox::at(
            "http://127.0.0.1:1".into(),
            "s".repeat(32),
            Some(Path::new("t.tape")),
        );
        tape.let_go_paper().await;
        assert!(
            tape.is_running().await,
            "a recording's sandbox is not PAPER's"
        );
        // it stops when no bot is on that recording, and to play it from its beginning
        tape.let_go_tapes(&[PathBuf::from("t.tape")]).await;
        assert!(tape.is_running().await, "a bot is on it");
        tape.play_from_start(Path::new("other.tape"), TapeStart::Hour)
            .await;
        assert!(tape.is_running().await, "another recording");
        tape.play_from_start(Path::new("t.tape"), TapeStart::Hour)
            .await;
        assert!(!tape.is_running().await);
        assert_eq!(tape.start_of("t.tape"), TapeStart::Hour);
        let left = Sandbox::at(
            "http://127.0.0.1:1".into(),
            "s".repeat(32),
            Some(Path::new("t.tape")),
        );
        left.let_go_tapes(&[]).await;
        assert!(!left.is_running().await, "nobody is on it");
    }
}
