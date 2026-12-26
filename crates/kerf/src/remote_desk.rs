// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Connect to my server: the KERF that `kerf server install` put on a person's own server, opened from this desk in
//! one press instead of two commands typed by hand (docs/server.md, "Reach it").
//!
//! The system's `ssh` does the work. One run asks the server for the sign-in link
//! (`sudo -n /usr/local/bin/kerf server as attach --print`); a second one holds the forward
//! `-N -L 127.0.0.1:P:127.0.0.1:P`, the same port on both sides (a desk takes only its own port as the origin of a
//! page). The page is opened in the system browser by the name `localhost`, never `127.0.0.1`: a browser sends the
//! cookies of 127.0.0.1 to every port of it, and the server would be sent the sign-in of this desk.
//!
//! What keeps it safe:
//! * KERF never asks for, types or keeps an SSH password or key: every run is `BatchMode=yes`, the keys are the ones
//!   the person's own `ssh` uses.
//! * The address is `user@host` with an optional port and nothing else ([`Target::parse`]); every argument is its own
//!   element of the argument list, no shell runs on this machine, and the options of every run forbid agent and X11
//!   forwarding, local commands and a shared connection ([`hardening`]).
//! * A server this computer does not know is not connected to: its key is fetched without signing in, its
//!   fingerprint is shown, and only Trust writes it into the desk's own list (`remote-known-hosts`, next to the
//!   config). A key that differs from the one known is refused.
//! * The routes are the desk page's own (behind the browser session, like every `/api/...` of the page): no API
//!   token, MCP tool, extension or bot reaches them.
//! * The sign-in link lives in memory for the moment between the server's answer and the browser's start, is wiped
//!   after it, and is in no log line, no state of this module and no answer of its routes.
//! * The forward ends with Disconnect, with the desk, and with the desk's process however it ends.

use crate::api::Shared;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

/// The desk's own list of the servers a person trusted here, in the format of `known_hosts`.
pub const KNOWN_HOSTS_FILE: &str = "remote-known-hosts";
/// Where `kerf server install` puts the binary: sudo is asked for this one command by its whole path.
const SERVER_KERF: &str = "/usr/local/bin/kerf";
/// What the server is asked. One constant command: nothing a person typed is in it. It runs in `sh` whatever the login
/// shell is, says so when KERF is not there (sudo would ask for a password first and hide it), and never waits for a
/// password (`sudo -n`).
const LINK_COMMAND: &str =
    "sh -c 'test -x /usr/local/bin/kerf || { echo kerf-not-installed >&2; exit 3; }; \
if [ \"$(id -u)\" = 0 ]; then exec /usr/local/bin/kerf server as attach --print; fi; \
exec sudo -n /usr/local/bin/kerf server as attach --print'";
const NOT_INSTALLED: &str = "kerf-not-installed";
/// A run that asks the server something ends by itself or is ended after this long.
const ASK_LIMIT: Duration = Duration::from_secs(30);
/// How long the forward may take to carry the first answer of the server's desk.
const UP_LIMIT: Duration = Duration::from_secs(25);
/// The pauses between tries after the link was lost; the last one repeats.
const PAUSES_S: [u64; 6] = [2, 5, 10, 20, 30, 60];
const STEP: Duration = Duration::from_millis(200);

// ---- the address ----

/// `user@host` and a port: the only thing of a person's that reaches `ssh`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    pub(crate) user: String,
    pub(crate) host: String,
    /// the SSH port, when it is not the one `ssh` would take itself
    pub(crate) port: Option<u16>,
}

impl Target {
    /// `user@host`, `user@host:2222`, `user@[2001:db8::1]:2222`. Letters, digits and `. _ -` only, neither part
    /// starts with `-`, no spaces, quotes or anything a shell or `ssh` could read as more than a name.
    pub(crate) fn parse(text: &str) -> Result<Target, String> {
        const FORM: &str = "write the server as user@host, or user@host:port";
        if text.is_empty() {
            return Err(FORM.into());
        }
        if text.len() > 300 || !text.is_ascii() {
            return Err(format!("this is not the address of a server: {FORM}"));
        }
        let Some((user, rest)) = text.split_once('@') else {
            return Err(format!("the user is missing: {FORM}"));
        };
        let name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
        let user_ok = !user.is_empty()
            && user.len() <= 32
            && user.chars().all(name)
            && !user.starts_with(['-', '.']);
        if !user_ok {
            return Err(format!(
                "the user may hold letters, digits, dot, dash and underscore only: {FORM}"
            ));
        }
        let (host, port) = if let Some(inner) = rest.strip_prefix('[') {
            let Some((v6, after)) = inner.split_once(']') else {
                return Err(format!("the bracket of the address is not closed: {FORM}"));
            };
            let v6_ok = v6.len() <= 45
                && v6.matches(':').count() >= 2
                && v6.chars().all(|c| c.is_ascii_hexdigit() || c == ':');
            if !v6_ok {
                return Err(format!("this is not an IPv6 address: {FORM}"));
            }
            match after.strip_prefix(':') {
                Some(port) => (v6, Some(port)),
                None if after.is_empty() => (v6, None),
                None => return Err(format!("after the bracket comes :port or nothing: {FORM}")),
            }
        } else {
            match rest.split_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (rest, None),
            }
        };
        let label = |part: &str| {
            !part.is_empty()
                && part.len() <= 63
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        let host_ok = host.contains(':')
            || (!host.is_empty() && host.len() <= 253 && host.split('.').all(label));
        if !host_ok {
            return Err(format!(
                "the server's name may hold letters, digits, dots and dashes only: {FORM}"
            ));
        }
        let port = match port {
            None => None,
            Some(digits) => {
                let all_digits = !digits.is_empty()
                    && digits.len() <= 5
                    && digits.bytes().all(|b| b.is_ascii_digit());
                match digits.parse::<u16>() {
                    Ok(port) if all_digits && port != 0 => Some(port),
                    _ => return Err(format!("the port is a number from 1 to 65535: {FORM}")),
                }
            }
        };
        Ok(Target {
            user: user.to_string(),
            host: host.to_string(),
            port,
        })
    }

    /// As a person writes it.
    pub(crate) fn shown(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        match self.port {
            Some(port) => format!("{}@{host}:{port}", self.user),
            None => format!("{}@{host}", self.user),
        }
    }

    /// As a command typed in a terminal names it: `-p 2222 user@host`, or `user@host`.
    fn typed(&self) -> String {
        match self.port {
            Some(port) => format!("-p {port} {}@{}", self.user, self.host),
            None => format!("{}@{}", self.user, self.host),
        }
    }

    /// The end of every argument list: the port, the user, `--`, the host. The host is never read as an option.
    fn args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(port) = self.port {
            args.extend(["-p".to_string(), port.to_string()]);
        }
        args.extend([
            "-l".to_string(),
            self.user.clone(),
            "--".to_string(),
            self.host.clone(),
        ]);
        args
    }
}

// ---- the arguments of ssh ----

/// A path as one word of an `ssh` option: in quotes, with what `ssh` would read as an escape or a token doubled.
/// None: the path holds what cannot be written so.
fn option_path(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    if text.contains(['"', '\n', '\r']) {
        return None;
    }
    let text = if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text.replace('\\', "\\\\")
    };
    Some(format!("\"{}\"", text.replace('%', "%%")))
}

fn options(pairs: &[(&str, &str)]) -> Vec<String> {
    pairs
        .iter()
        .flat_map(|(name, value)| ["-o".to_string(), format!("{name}={value}")])
        .collect()
}

/// The options of every run. No password is asked for or typed, nothing of this computer is lent to the server (agent,
/// X11, a shared connection), nothing of the person's SSH settings runs a command here, and a server is talked to only
/// when its key is the one known: in the person's own `known_hosts`, or in the desk's list.
pub(crate) fn hardening(known_hosts: &str) -> Vec<String> {
    let files = format!("~/.ssh/known_hosts ~/.ssh/known_hosts2 {known_hosts}");
    let mut args = vec!["-a".to_string(), "-x".to_string(), "-T".to_string()];
    args.extend(options(&[
        ("BatchMode", "yes"),
        ("StrictHostKeyChecking", "yes"),
        ("UserKnownHostsFile", files.as_str()),
        ("UpdateHostKeys", "no"),
        ("PasswordAuthentication", "no"),
        ("KbdInteractiveAuthentication", "no"),
        ("NumberOfPasswordPrompts", "0"),
        ("ForwardAgent", "no"),
        ("ForwardX11", "no"),
        ("PermitLocalCommand", "no"),
        ("RemoteCommand", "none"),
        ("ControlMaster", "no"),
        ("ControlPath", "none"),
        ("Tunnel", "no"),
        ("GatewayPorts", "no"),
        ("ExitOnForwardFailure", "yes"),
        ("RequestTTY", "no"),
        ("EscapeChar", "none"),
        ("ConnectTimeout", "10"),
        ("ServerAliveInterval", "15"),
        ("ServerAliveCountMax", "3"),
    ]));
    args
}

/// The run that asks the server for its sign-in link.
pub(crate) fn link_args(known_hosts: &str, target: &Target) -> Vec<String> {
    let mut args = hardening(known_hosts);
    // a forward the person's SSH settings name for this server is not ours to open
    args.extend(options(&[("ClearAllForwardings", "yes")]));
    args.extend(target.args());
    args.push(LINK_COMMAND.to_string());
    args
}

/// The run that holds the forward: the server's desk on `port` of this computer, on 127.0.0.1 alone.
pub(crate) fn forward_args(known_hosts: &str, target: &Target, port: u16) -> Vec<String> {
    let mut args = hardening(known_hosts);
    args.extend(["-N".to_string(), "-L".to_string()]);
    args.push(format!("127.0.0.1:{port}:127.0.0.1:{port}"));
    args.extend(target.args());
    args
}

/// The run that fetches the key of a server nobody knows here, into `fresh` (an empty file): it signs in with
/// nothing, so it ends refused, and by then `ssh` has written the key down.
pub(crate) fn key_args(fresh: &str, target: &Target) -> Vec<String> {
    let mut args = vec!["-a".to_string(), "-x".to_string(), "-T".to_string()];
    args.extend(options(&[
        ("BatchMode", "yes"),
        ("StrictHostKeyChecking", "accept-new"),
        ("UserKnownHostsFile", fresh),
        ("UpdateHostKeys", "no"),
        ("PreferredAuthentications", "none"),
        ("PubkeyAuthentication", "no"),
        ("PasswordAuthentication", "no"),
        ("KbdInteractiveAuthentication", "no"),
        ("HostbasedAuthentication", "no"),
        ("GSSAPIAuthentication", "no"),
        ("IdentityAgent", "none"),
        ("IdentitiesOnly", "yes"),
        ("ForwardAgent", "no"),
        ("ForwardX11", "no"),
        ("PermitLocalCommand", "no"),
        ("RemoteCommand", "none"),
        ("ClearAllForwardings", "yes"),
        ("ControlMaster", "no"),
        ("ControlPath", "none"),
        ("RequestTTY", "no"),
        ("EscapeChar", "none"),
        ("ConnectTimeout", "10"),
    ]));
    args.extend(target.args());
    args.push("true".to_string());
    args
}

// ---- what the server said ----

/// The key of a server as `ssh` wrote it down: the lines for the list, and what a person compares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ServerKey {
    lines: Vec<String>,
    pub(crate) kind: String,
    pub(crate) fingerprint: String,
}

impl ServerKey {
    /// From the text of a `known_hosts` file that holds this one server. The fingerprint is the one `ssh` shows:
    /// SHA256 of the key, base64 without padding.
    pub(crate) fn read(text: &str) -> Option<ServerKey> {
        let lines: Vec<String> = text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with('@'))
            .map(str::to_string)
            .collect();
        // the strongest kind the server has is the one shown
        let rank = |kind: &str| match kind {
            "ssh-ed25519" => 0,
            kind if kind.starts_with("ecdsa-") => 1,
            "ssh-rsa" => 2,
            _ => 3,
        };
        let mut keys: Vec<(String, String)> = Vec::new();
        for line in &lines {
            let mut fields = line.split_whitespace();
            let (_hosts, kind, blob) = (fields.next()?, fields.next()?, fields.next()?);
            let raw = base64::engine::general_purpose::STANDARD
                .decode(blob)
                .ok()?;
            let digest = Sha256::digest(&raw);
            let print = base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest);
            keys.push((kind.to_string(), format!("SHA256:{print}")));
        }
        keys.sort_by_key(|(kind, _)| rank(kind));
        let (kind, fingerprint) = keys.into_iter().next()?;
        let lines = lines
            .into_iter()
            .filter(|line| line.split_whitespace().nth(1) == Some(kind.as_str()))
            .collect();
        Some(ServerKey {
            lines,
            kind,
            fingerprint,
        })
    }
}

/// The sign-in link in the server's answer: its port, and the secret. Only `http://localhost:<port>/?k=<64 hex>` (or
/// the same by 127.0.0.1, as an older server prints it) on the last line is a link; anything else is not opened.
pub(crate) fn read_link(out: &str) -> Option<(u16, Zeroizing<String>)> {
    let line = out.lines().map(str::trim).rfind(|line| !line.is_empty())?;
    let rest = line
        .strip_prefix("http://localhost:")
        .or_else(|| line.strip_prefix("http://127.0.0.1:"))?;
    let (port, secret) = rest.split_once("/?k=")?;
    let digits = !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit());
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|port| digits && *port != 0)?;
    let hex = secret.len() == 64
        && secret
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    hex.then(|| (port, Zeroizing::new(secret.to_string())))
}

/// What went wrong, as the desk tells it: one of a short list, each with its words and its one action.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Trouble {
    /// this computer has no `ssh`
    NoSsh,
    /// no answer at the address: the name, the network, the port, or the server is off
    Unreachable,
    /// the key of the server is not known here (not an error: the person is asked)
    Unknown,
    /// the key of the server is not the one known; the file that holds the old one, when `ssh` named it
    Changed {
        file: Option<String>,
    },
    /// the server took no key of this computer; whether it takes passwords
    KeyRefused {
        passwords: bool,
    },
    NoKerf,
    /// KERF is installed but its desk does not run
    DeskStopped,
    SudoPassword,
    /// the port of the server's desk is taken on this computer; by this desk itself?
    PortBusy {
        port: u16,
        own: bool,
    },
    /// the server answered, and it was not a sign-in link
    NotALink,
    /// the desk's folder has a name `ssh` cannot be given
    Folder,
}

impl Trouble {
    fn code(&self) -> &'static str {
        match self {
            Trouble::NoSsh => "no_ssh",
            Trouble::Unreachable => "unreachable",
            Trouble::Unknown => "unknown_server",
            Trouble::Changed { .. } => "server_changed",
            Trouble::KeyRefused { .. } => "key_refused",
            Trouble::NoKerf => "no_kerf",
            Trouble::DeskStopped => "desk_stopped",
            Trouble::SudoPassword => "sudo_password",
            Trouble::PortBusy { .. } => "port_busy",
            Trouble::NotALink => "not_a_link",
            Trouble::Folder => "folder",
        }
    }

    /// Whether trying again by itself can help: only what the network does.
    fn passes(&self) -> bool {
        matches!(self, Trouble::Unreachable)
    }

    /// The words and the one action: `{"code", "text", "action": {"kind": "copy"|"retry", "label", "copy"?}}`.
    pub(crate) fn view(&self, target: &Target) -> Value {
        let copy =
            |label: &str, text: String| json!({ "kind": "copy", "label": label, "copy": text });
        let retry = || json!({ "kind": "retry", "label": "Try again" });
        let host = &target.host;
        let (text, action) = match self {
            Trouble::NoSsh => {
                let install = if cfg!(windows) {
                    "Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0"
                } else if cfg!(target_os = "macos") {
                    "xcode-select --install"
                } else {
                    "sudo apt install openssh-client"
                };
                (
                    "This computer has no ssh program. KERF reaches your server with the system's ssh and brings none of its own.".to_string(),
                    copy("Copy the command that installs it", install.into()),
                )
            }
            Trouble::Unreachable => (
                format!("The server does not answer at {host}. Check the address and the port, and that the server is on and takes SSH."),
                retry(),
            ),
            Trouble::Unknown => (
                "This computer has not met this server before.".to_string(),
                json!({ "kind": "trust", "label": "Trust" }),
            ),
            Trouble::Changed { file } => {
                let named = match target.port {
                    Some(port) if port != 22 => format!("\"[{host}]:{port}\""),
                    _ => host.clone(),
                };
                let forget = match file {
                    Some(file) => format!("ssh-keygen -R {named} -f \"{file}\""),
                    None => format!("ssh-keygen -R {named}"),
                };
                (
                    format!("The key of {host} is not the one this computer trusted before, so KERF did not connect. Either the server was reinstalled, or something stands between you and it. If you reinstalled it yourself, forget the old key with the command below and connect again: you will be shown the new one."),
                    copy("Copy the command that forgets the old key", forget),
                )
            }
            Trouble::KeyRefused { passwords } => {
                let lead = if *passwords {
                    "The server asks for a password. KERF never asks for, types or keeps SSH passwords: it signs in with a key of this computer."
                } else {
                    "The server took no key of this computer."
                };
                let typed = target.typed();
                let put = if cfg!(windows) {
                    format!("ssh-keygen -t ed25519\ntype $env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh {typed} \"mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys\"")
                } else {
                    format!("ssh-keygen -t ed25519\nssh-copy-id {typed}")
                };
                (
                    format!("{lead} Make a key and put it on the server with the two commands below (the second asks for the server's password once, in your terminal), then connect again."),
                    copy("Copy the two commands", put),
                )
            }
            Trouble::NoKerf => (
                "The server answers, but KERF is not installed on it.".to_string(),
                copy("Copy the install", INSTALL.to_string()),
            ),
            Trouble::DeskStopped => (
                "KERF is installed on the server, but its desk is not running.".to_string(),
                copy("Copy the command that starts it", "sudo systemctl restart kerf".into()),
            ),
            Trouble::SudoPassword => (
                "sudo on the server asks for a password, and KERF does not type passwords. Let this one command run without one: run the line below on the server, once.".to_string(),
                copy(
                    "Copy the line for the server",
                    format!("echo '{} ALL=(root) NOPASSWD: {SERVER_KERF} server as attach --print' | sudo tee /etc/sudoers.d/kerf-attach >/dev/null && sudo chmod 440 /etc/sudoers.d/kerf-attach", target.user),
                ),
            ),
            Trouble::PortBusy { port, own: true } => (
                format!("The server's KERF uses port {port}, the same as this KERF, and one computer cannot show both on one port. Move the server's desk to another port with the line below, run on the server."),
                copy("Copy the line for the server", format!("sudo {SERVER_KERF} server install --port {MOVED_PORT} && sudo systemctl restart kerf")),
            ),
            Trouble::PortBusy { port, own: false } => (
                format!("Port {port} of this computer is taken by another program, and the server's KERF needs it. Close that program (an SSH tunnel left open, most likely), then try again."),
                retry(),
            ),
            Trouble::NotALink => (
                "The server answered, but not with a sign-in link. Its KERF may be older than this one: install the current release there.".to_string(),
                copy("Copy the install", INSTALL.to_string()),
            ),
            Trouble::Folder => (
                "The folder of this desk has a quote or a line break in its name, and ssh cannot be given such a path. Start KERF from a folder without them.".to_string(),
                retry(),
            ),
        };
        json!({ "code": self.code(), "text": text, "action": action })
    }
}

/// Where a server's desk goes when its port is this desk's own.
const MOVED_PORT: u16 = 8790;

/// The install of docs/server.md, on a port that is not this desk's.
const INSTALL: &str = "v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}\n\
f=kerf-$v-linux-x64.tar.gz; b=https://github.com/kerfdesk/kerf/releases/download/$v\n\
curl -LO $b/$f -O $b/SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt --ignore-missing && tar -xzf $f\n\
cd kerf-$v-linux-x64 && sudo ./kerf server install --port 8790";

/// What a run of `ssh` that did not do its work says of why. `err` is what it wrote to stderr; it is read, never
/// shown and never logged. `ssh` itself ends with 255 (or is ended at its limit); any other code is the server's
/// command's.
pub(crate) fn trouble_of(ran: &Ran) -> Trouble {
    if ran.missing {
        return Trouble::NoSsh;
    }
    if ran.timed_out {
        // nothing came within the time ssh was given
        return Trouble::Unreachable;
    }
    let err = ran.err.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| err.contains(word));
    if !matches!(ran.code, Some(255) | None) {
        // the command on the server
        if has(&[NOT_INSTALLED]) {
            return Trouble::NoKerf;
        }
        if has(&[
            "a password is required",
            "interactive authentication is required",
            "a terminal is required",
            "no tty present",
            "not in the sudoers",
            "is not allowed to",
            "may not run sudo",
            "sudo: not found",
            "sudo: command not found",
        ]) {
            return Trouble::SudoPassword;
        }
        if has(&[
            "no desk is running",
            "no desk answers",
            "sign-in is not stored",
            "is still starting",
        ]) {
            return Trouble::DeskStopped;
        }
        return Trouble::NotALink;
    }
    if has(&[
        "identification has changed",
        "host key has changed",
        "revoked",
    ]) {
        let file = ran.err.lines().find_map(|line| {
            let (_, rest) = line.split_once(" key in ")?;
            let (file, line_no) = rest.trim().rsplit_once(':')?;
            let plain = !file.is_empty()
                && !file.contains(['"', '`', '$'])
                && !file.chars().any(char::is_control);
            (plain && line_no.bytes().all(|b| b.is_ascii_digit())).then(|| file.to_string())
        });
        return Trouble::Changed { file };
    }
    if has(&["host key verification failed", "host key is known"]) {
        return Trouble::Unknown;
    }
    if has(&[
        "permission denied (",
        "too many authentication failures",
        "no supported authentication methods",
    ]) {
        let methods = err
            .lines()
            .find_map(|line| line.split_once("permission denied ("))
            .map(|(_, methods)| methods.to_string())
            .unwrap_or_default();
        let passwords = methods.contains("password") || methods.contains("keyboard-interactive");
        return Trouble::KeyRefused { passwords };
    }
    if has(&[
        "address already in use",
        "cannot listen to port",
        "could not request local forwarding",
    ]) {
        return Trouble::PortBusy {
            port: 0,
            own: false,
        };
    }
    Trouble::Unreachable
}

// ---- running ssh ----

/// What a run that ended left.
#[derive(Default)]
pub(crate) struct Ran {
    pub(crate) code: Option<i32>,
    /// stdout: it may hold the sign-in link, and is wiped when dropped
    pub(crate) out: Zeroizing<String>,
    pub(crate) err: String,
    /// the program is not on this computer
    pub(crate) missing: bool,
    pub(crate) timed_out: bool,
}

/// A forward that runs.
pub(crate) trait Forward: Send {
    /// None while it runs; what it wrote to stderr once it has ended.
    fn ended(&mut self) -> Option<String>;
    /// Ends it and waits until it is gone.
    fn stop(&mut self);
}

/// The system's `ssh` (tests have one of their own).
pub(crate) trait Ssh: Send + Sync {
    /// Runs `ssh` with these arguments to its end, or ends it at `limit`.
    fn ask(&self, args: &[String], limit: Duration) -> Ran;
    /// Starts `ssh` with these arguments and leaves it running. Err: the program is not on this computer.
    fn hold(&self, args: &[String]) -> Result<Box<dyn Forward>, ()>;
    /// Whether the server's desk answers on this port of this computer.
    fn answers(&self, port: u16) -> bool;
    /// Whether this port of this computer is free to listen on.
    fn free(&self, port: u16) -> bool;
}

mod system {
    use super::{Forward, Ran, Ssh};
    use std::io::{Read, Write};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use zeroize::Zeroizing;

    /// stderr of a run is read to its end, and kept to this many bytes.
    const KEPT: usize = 16 * 1024;

    pub(crate) struct SystemSsh;

    fn command(args: &[String]) -> Command {
        let mut command = Command::new("ssh");
        command
            .args(args)
            // its messages are read: they are English whatever the system speaks
            .env("LC_ALL", "C")
            .env("LANG", "C")
            .stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command
    }

    fn drain(mut pipe: impl Read + Send + 'static) -> Arc<Mutex<Vec<u8>>> {
        let kept = Arc::new(Mutex::new(Vec::new()));
        let into = kept.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut kept = into.lock().unwrap_or_else(|e| e.into_inner());
                let room = KEPT.saturating_sub(kept.len());
                kept.extend_from_slice(&buf[..n.min(room)]);
            }
            buf.fill(0);
        });
        kept
    }

    fn text(kept: &Arc<Mutex<Vec<u8>>>) -> String {
        let mut kept = kept.lock().unwrap_or_else(|e| e.into_inner());
        let text = String::from_utf8_lossy(&kept).into_owned();
        kept.fill(0);
        text
    }

    impl Ssh for SystemSsh {
        fn ask(&self, args: &[String], limit: Duration) -> Ran {
            let mut command = command(args);
            command.stdout(Stdio::piped()).stderr(Stdio::piped());
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    return Ran {
                        missing: error.kind() == std::io::ErrorKind::NotFound,
                        err: "ssh could not be started".into(),
                        ..Ran::default()
                    }
                }
            };
            let out = child.stdout.take().map(drain);
            let err = child.stderr.take().map(drain);
            let started = Instant::now();
            let (code, timed_out) = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break (status.code(), false),
                    Ok(None) if started.elapsed() < limit => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break (None, true);
                    }
                }
            };
            // the readers end with the pipes; a moment for the last bytes
            std::thread::sleep(Duration::from_millis(30));
            Ran {
                code,
                out: Zeroizing::new(out.as_ref().map(text).unwrap_or_default()),
                err: err.as_ref().map(text).unwrap_or_default(),
                missing: false,
                timed_out,
            }
        }

        fn hold(&self, args: &[String]) -> Result<Box<dyn Forward>, ()> {
            let mut command = command(args);
            command.stdout(Stdio::null()).stderr(Stdio::piped());
            super::tied::before(&mut command);
            let mut child = command.spawn().map_err(|_| ())?;
            let tie = super::tied::after(&child);
            let err = child.stderr.take().map(drain);
            Ok(Box::new(Held {
                child,
                err,
                _tie: tie,
            }))
        }

        fn answers(&self, port: u16) -> bool {
            let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            let Ok(mut stream) =
                std::net::TcpStream::connect_timeout(&address, Duration::from_millis(800))
            else {
                return false;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let request = format!("GET /api/health HTTP/1.0\r\nHost: localhost:{port}\r\n\r\n");
            if stream.write_all(request.as_bytes()).is_err() {
                return false;
            }
            let mut response = String::new();
            let _ = stream.take(8192).read_to_string(&mut response);
            response.contains("\"app\":\"kerf\"")
        }

        fn free(&self, port: u16) -> bool {
            std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
        }
    }

    struct Held {
        child: Child,
        err: Option<Arc<Mutex<Vec<u8>>>>,
        _tie: super::tied::Tie,
    }

    impl Forward for Held {
        fn ended(&mut self) -> Option<String> {
            match self.child.try_wait() {
                Ok(None) => None,
                _ => {
                    std::thread::sleep(Duration::from_millis(30));
                    Some(self.err.as_ref().map(text).unwrap_or_default())
                }
            }
        }

        fn stop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl Drop for Held {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

/// The forward is tied to the desk's process: it ends when the desk does, however that happens (a crash, a kill).
/// Linux: the kernel signals the child when the thread that started it is gone, and that thread watches the forward
/// for as long as it runs. Windows: a job object that ends its processes when its last handle closes, and the desk
/// holds the only one. Elsewhere the forward ends with Disconnect and with the desk's own shutdown.
mod tied {
    use std::process::{Child, Command};

    #[cfg(target_os = "linux")]
    pub(crate) fn before(command: &mut Command) {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn prctl(option: std::ffi::c_int, ...) -> std::ffi::c_int;
        }
        const PR_SET_PDEATHSIG: std::ffi::c_int = 1;
        const SIGTERM: std::ffi::c_ulong = 15;
        // SAFETY: between fork and exec only prctl is called, which is async-signal-safe and takes two integers here.
        unsafe {
            command.pre_exec(|| {
                prctl(PR_SET_PDEATHSIG, SIGTERM);
                Ok(())
            });
        }
    }

    #[cfg(not(target_os = "linux"))]
    pub(crate) fn before(_command: &mut Command) {}

    #[cfg(windows)]
    pub(crate) struct Tie(windows_sys::Win32::Foundation::HANDLE);

    // SAFETY: a job handle is a number the kernel takes from any thread.
    #[cfg(windows)]
    unsafe impl Send for Tie {}

    #[cfg(windows)]
    impl Drop for Tie {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: the handle is ours, made in `after`, and closed once.
                unsafe {
                    windows_sys::Win32::Foundation::CloseHandle(self.0);
                }
            }
        }
    }

    #[cfg(windows)]
    pub(crate) fn after(child: &Child) -> Tie {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: plain Win32 calls. The structure is zeroed, as the call wants it, and lives across the call; the
        // child's handle is valid while `child` is.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Tie(job);
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            AssignProcessToJobObject(job, child.as_raw_handle() as _);
            Tie(job)
        }
    }

    #[cfg(not(windows))]
    pub(crate) struct Tie;

    #[cfg(not(windows))]
    pub(crate) fn after(_child: &Child) -> Tie {
        Tie
    }
}

// ---- the desk's side ----

/// Where the connection stands.
enum Phase {
    Idle,
    /// asking the server (its key, its link)
    Asking,
    /// a server this computer does not know: its key is shown, nothing more is done until Trust
    Unknown(ServerKey),
    /// the forward is starting
    Starting,
    Connected,
    /// the link was lost: the next try is at this moment
    Lost(Instant),
    Failed(Trouble),
}

struct Inner {
    /// every Connect and Disconnect begins a new run: a worker of an older one stops at its next step
    run: u64,
    phase: Phase,
    target: Option<Target>,
    /// the port of the server's desk, once the server has said it
    port: Option<u16>,
    forward: Option<Box<dyn Forward>>,
    /// the browser is being sent to the server's page
    opening: bool,
    lost: u32,
}

/// The connection of this desk to a server's desk: one at a time.
pub struct RemoteDesk {
    inner: Mutex<Inner>,
    ssh: Box<dyn Ssh>,
    /// the desk's folder
    folder: PathBuf,
    /// the port this desk listens on
    own_port: u16,
    /// whether this desk is itself the one `kerf server install` made
    server: bool,
}

impl RemoteDesk {
    pub fn new(folder: &Path, own_port: u16, server: bool) -> Arc<Self> {
        Self::with(Box::new(system::SystemSsh), folder, own_port, server)
    }

    pub(crate) fn with(ssh: Box<dyn Ssh>, folder: &Path, own_port: u16, server: bool) -> Arc<Self> {
        Arc::new(RemoteDesk {
            inner: Mutex::new(Inner {
                run: 0,
                phase: Phase::Idle,
                target: None,
                port: None,
                forward: None,
                opening: false,
                lost: 0,
            }),
            ssh,
            // ssh is given the list of trusted servers by its whole path
            folder: std::path::absolute(folder).unwrap_or_else(|_| folder.to_path_buf()),
            own_port,
            server,
        })
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn known_hosts(&self) -> PathBuf {
        self.folder.join(KNOWN_HOSTS_FILE)
    }

    /// What the page shows. Never the sign-in link, and nothing `ssh` wrote.
    pub fn view(&self) -> Value {
        let inner = self.inner();
        let mut view = json!({
            "state": "idle",
            "here": { "server": self.server, "port": self.own_port },
        });
        if let Some(target) = &inner.target {
            view["server"] = json!(target.shown());
        }
        if let Some(port) = inner.port {
            view["port"] = json!(port);
            view["address"] = json!(format!("http://localhost:{port}"));
        }
        view["opening"] = json!(inner.opening);
        let state = match &inner.phase {
            Phase::Idle => "idle",
            Phase::Asking => "asking",
            Phase::Unknown(key) => {
                view["fingerprint"] = json!(key.fingerprint);
                view["key_kind"] = json!(key.kind);
                "unknown_server"
            }
            Phase::Starting => "starting",
            Phase::Connected => "connected",
            Phase::Lost(next) => {
                let wait = next.saturating_duration_since(Instant::now());
                view["retry_in_ms"] = json!(wait.as_millis() as u64);
                view["tries"] = json!(inner.lost);
                "lost"
            }
            Phase::Failed(trouble) => {
                if let Some(target) = &inner.target {
                    view["error"] = trouble.view(target);
                }
                "failed"
            }
        };
        view["state"] = json!(state);
        view
    }

    /// Connect: a person named a server. What runs is ended first.
    pub fn connect(self: &Arc<Self>, server: &str, open: fn(&str)) -> Result<(), String> {
        let target = Target::parse(server)?;
        let run = self.begin(Phase::Asking, Some(target.clone()));
        let desk = self.clone();
        std::thread::spawn(move || desk.work(run, &target, open));
        Ok(())
    }

    /// Trust: the person compared the fingerprint that is shown. Only that one is taken, and only while it is shown.
    pub fn trust(self: &Arc<Self>, fingerprint: &str, open: fn(&str)) -> Result<(), String> {
        let (key, target) = {
            let inner = self.inner();
            match (&inner.phase, &inner.target) {
                (Phase::Unknown(key), Some(target)) if key.fingerprint == fingerprint => {
                    (key.clone(), target.clone())
                }
                (Phase::Unknown(_), _) => {
                    return Err("this is not the fingerprint that is shown: connect again".into())
                }
                _ => return Err("no server waits to be trusted: connect again".into()),
            }
        };
        self.remember(&key).map_err(|error| {
            format!("the server's key could not be written into the desk's folder: {error}")
        })?;
        let run = self.begin(Phase::Asking, Some(target.clone()));
        let desk = self.clone();
        std::thread::spawn(move || desk.work(run, &target, open));
        Ok(())
    }

    /// Opens the server's page in the browser again (the link is asked for anew: it is not kept).
    pub fn open(self: &Arc<Self>, open: fn(&str)) -> Result<(), String> {
        let (run, target) = {
            let mut inner = self.inner();
            match (&inner.phase, inner.target.clone()) {
                (Phase::Connected, Some(target)) if !inner.opening => {
                    inner.opening = true;
                    (inner.run, target)
                }
                (Phase::Connected, _) => return Ok(()),
                _ => return Err("the server is not connected".into()),
            }
        };
        let desk = self.clone();
        std::thread::spawn(move || {
            let asked = desk.ask_link(&target);
            let port = {
                let mut inner = desk.inner();
                if inner.run != run {
                    return;
                }
                inner.opening = false;
                inner.port
            };
            match asked {
                Ok((there, secret)) if Some(there) == port => show(open, there, &secret),
                // the server's desk moved to another port, or the server says no now: the whole of it again
                Ok(_) | Err(_) => {
                    let run = desk.begin(Phase::Asking, Some(target.clone()));
                    desk.work(run, &target, open);
                }
            }
        });
        Ok(())
    }

    /// Disconnect, and the end of the desk: the forward is ended and nothing is tried again.
    pub fn disconnect(&self) {
        self.begin(Phase::Idle, None);
    }

    /// A new run: what the old one held is ended.
    fn begin(&self, phase: Phase, target: Option<Target>) -> u64 {
        let mut inner = self.inner();
        inner.run += 1;
        if let Some(mut forward) = inner.forward.take() {
            forward.stop();
        }
        inner.phase = phase;
        inner.target = target;
        inner.port = None;
        inner.opening = false;
        inner.lost = 0;
        inner.run
    }

    /// Sets the phase of this run; false when the run is over (a newer Connect, a Disconnect).
    fn set(&self, run: u64, phase: Phase) -> bool {
        let mut inner = self.inner();
        if inner.run != run {
            return false;
        }
        inner.phase = phase;
        true
    }

    fn fail(&self, run: u64, trouble: Trouble) {
        tracing::info!("the server's desk is not connected: {}", trouble.code());
        self.set(run, Phase::Failed(trouble));
    }

    /// Appends the key a person trusted to the desk's list.
    fn remember(&self, key: &ServerKey) -> std::io::Result<()> {
        use std::io::Write;
        let path = self.known_hosts();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?;
        let _ = crate::config::restrict_to_owner(&path);
        for line in &key.lines {
            writeln!(file, "{line}")?;
        }
        file.flush()
    }

    /// Asks the server for the sign-in link of its desk.
    fn ask_link(&self, target: &Target) -> Result<(u16, Zeroizing<String>), Trouble> {
        let known = option_path(&self.known_hosts()).ok_or(Trouble::Folder)?;
        let ran = self.ssh.ask(&link_args(&known, target), ASK_LIMIT);
        if ran.code == Some(0) {
            return read_link(&ran.out).ok_or(Trouble::NotALink);
        }
        Err(trouble_of(&ran))
    }

    /// Fetches the key of a server nobody knows here, without signing in to it.
    fn ask_key(&self, target: &Target) -> Result<ServerKey, Trouble> {
        let fresh = self.folder.join(format!("{KNOWN_HOSTS_FILE}.new"));
        let _ = std::fs::remove_file(&fresh);
        let named = option_path(&fresh).ok_or(Trouble::Folder)?;
        let ran = self.ssh.ask(&key_args(&named, target), ASK_LIMIT);
        let written = std::fs::read_to_string(&fresh).unwrap_or_default();
        let _ = std::fs::remove_file(&fresh);
        if ran.missing {
            return Err(Trouble::NoSsh);
        }
        ServerKey::read(&written).ok_or_else(|| match trouble_of(&ran) {
            changed @ Trouble::Changed { .. } => changed,
            _ => Trouble::Unreachable,
        })
    }

    /// One run from Connect (or Trust) on: the link, the forward, the browser, and then the watch over the forward.
    fn work(&self, run: u64, target: &Target, open: fn(&str)) {
        let (port, secret) = match self.ask_link(target) {
            Ok(link) => link,
            Err(Trouble::Unknown) => {
                match self.ask_key(target) {
                    Ok(key) => {
                        self.set(run, Phase::Unknown(key));
                    }
                    Err(trouble) => self.fail(run, trouble),
                }
                return;
            }
            Err(trouble) => return self.fail(run, trouble),
        };
        {
            let mut inner = self.inner();
            if inner.run != run {
                return;
            }
            inner.port = Some(port);
            inner.phase = Phase::Starting;
        }
        if let Err(trouble) = self.start(run, target, port) {
            return self.fail(run, trouble);
        }
        if !self.set(run, Phase::Connected) {
            return;
        }
        tracing::info!("the server's desk is connected on port {port} of this computer");
        show(open, port, &secret);
        drop(secret);
        self.watch(run, target, port);
    }

    /// Starts the forward and waits until the server's desk answers through it.
    fn start(&self, run: u64, target: &Target, port: u16) -> Result<(), Trouble> {
        let own = port == self.own_port;
        if own || !self.ssh.free(port) {
            return Err(Trouble::PortBusy { port, own });
        }
        let known = option_path(&self.known_hosts()).ok_or(Trouble::Folder)?;
        let forward = self
            .ssh
            .hold(&forward_args(&known, target, port))
            .map_err(|()| Trouble::NoSsh)?;
        {
            let mut inner = self.inner();
            if inner.run != run {
                drop(inner);
                let mut forward = forward;
                forward.stop();
                return Ok(());
            }
            inner.forward = Some(forward);
        }
        let started = Instant::now();
        loop {
            let ended = {
                let mut inner = self.inner();
                if inner.run != run {
                    return Ok(());
                }
                let ended = inner.forward.as_mut().and_then(|f| f.ended());
                if ended.is_some() {
                    inner.forward = None;
                }
                ended
            };
            if let Some(err) = ended {
                let ran = Ran {
                    code: Some(255),
                    err,
                    ..Ran::default()
                };
                return Err(match trouble_of(&ran) {
                    Trouble::PortBusy { .. } => Trouble::PortBusy { port, own: false },
                    trouble => trouble,
                });
            }
            if self.ssh.answers(port) {
                return Ok(());
            }
            if started.elapsed() >= UP_LIMIT {
                let mut inner = self.inner();
                if inner.run == run {
                    if let Some(mut forward) = inner.forward.take() {
                        forward.stop();
                    }
                }
                // the forward stands and nothing answers behind it: the server's desk is not there
                return Err(Trouble::DeskStopped);
            }
            std::thread::sleep(STEP);
        }
    }

    /// Watches the forward for as long as this run lasts. When it ends the link is lost: the desk says so and tries
    /// again after a pause, a longer one each time. What trying again cannot mend ends the run with its words.
    fn watch(&self, run: u64, target: &Target, port: u16) {
        loop {
            let ended = {
                let mut inner = self.inner();
                if inner.run != run {
                    return;
                }
                let ended = inner.forward.as_mut().is_none_or(|f| f.ended().is_some());
                if ended {
                    inner.forward = None;
                }
                ended
            };
            if !ended {
                std::thread::sleep(STEP);
                continue;
            }
            let pause = {
                let mut inner = self.inner();
                if inner.run != run {
                    return;
                }
                let at = (inner.lost as usize).min(PAUSES_S.len() - 1);
                inner.lost += 1;
                let pause = Duration::from_secs(PAUSES_S[at]);
                inner.phase = Phase::Lost(Instant::now() + pause);
                pause
            };
            tracing::info!(
                "the link to the server's desk is lost: the next try is in {} s",
                pause.as_secs()
            );
            let until = Instant::now() + pause;
            while Instant::now() < until {
                if self.inner().run != run {
                    return;
                }
                std::thread::sleep(STEP);
            }
            match self.start(run, target, port) {
                Ok(()) => {
                    let mut inner = self.inner();
                    if inner.run != run {
                        return;
                    }
                    inner.phase = Phase::Connected;
                    inner.lost = 0;
                    tracing::info!("the link to the server's desk is back");
                }
                Err(trouble) if trouble.passes() || trouble == Trouble::DeskStopped => {}
                Err(trouble) => return self.fail(run, trouble),
            }
        }
    }
}

impl Drop for RemoteDesk {
    fn drop(&mut self) {
        self.disconnect();
    }
}

/// Sends the browser to the server's page, by name: the link is in this one string, wiped after the call.
fn show(open: fn(&str), port: u16, secret: &str) {
    let link = Zeroizing::new(format!("http://localhost:{port}/?k={secret}"));
    open(&link);
}

// ---- the page's routes ----

#[derive(Deserialize)]
struct ConnectBody {
    server: String,
}

#[derive(Deserialize)]
struct TrustBody {
    fingerprint: String,
}

fn answer(state: &Shared, result: Result<(), String>) -> Response {
    match result {
        Ok(()) => Json(json!({ "ok": true, "data": state.remote.view() })).into_response(),
        Err(error) => (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": error, "data": state.remote.view() })),
        )
            .into_response(),
    }
}

/// Nothing new starts once the desk is shutting down.
fn stopping(state: &Shared) -> Result<(), String> {
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("KERF is shutting down: nothing new starts".into());
    }
    Ok(())
}

async fn view(State(state): State<Shared>) -> Response {
    answer(&state, Ok(()))
}

async fn connect(State(state): State<Shared>, Json(body): Json<ConnectBody>) -> Response {
    let result = stopping(&state).and_then(|()| state.remote.connect(&body.server, state.opener()));
    answer(&state, result)
}

async fn trust(State(state): State<Shared>, Json(body): Json<TrustBody>) -> Response {
    let result =
        stopping(&state).and_then(|()| state.remote.trust(&body.fingerprint, state.opener()));
    answer(&state, result)
}

async fn open(State(state): State<Shared>) -> Response {
    let result = stopping(&state).and_then(|()| state.remote.open(state.opener()));
    answer(&state, result)
}

async fn disconnect(State(state): State<Shared>) -> Response {
    state.remote.disconnect();
    answer(&state, Ok(()))
}

/// The one switch of Connect to my server. The page has the same one (`CONNECT_SERVER` in `ui/src/connectServer.ts`),
/// and a test holds the two together. The form was switched off on the page alone, and the routes went on answering:
/// a page of another build, or a program with the page's cookie, could have ssh started on this computer through a
/// form nobody can see. Off, the routes say that it is off and start nothing.
pub const CONNECT_SERVER: bool = false;

const SWITCHED_OFF: &str = "Connect to my server is not switched on in this build of KERF";

async fn switched_off() -> Response {
    let body = json!({ "ok": false, "error": SWITCHED_OFF });
    (axum::http::StatusCode::NOT_FOUND, Json(body)).into_response()
}

/// The routes of the desk's own page (behind the browser session, as every `/api/...` that is not the automation API).
pub fn ui_router() -> Router<Shared> {
    // (the tests of the module go through the desk's router: there the form is on)
    router_when(CONNECT_SERVER || cfg!(test))
}

fn router_when(on: bool) -> Router<Shared> {
    if !on {
        return Router::new()
            .route("/api/remote", get(switched_off))
            .route("/api/remote/connect", post(switched_off))
            .route("/api/remote/trust", post(switched_off))
            .route("/api/remote/open", post(switched_off))
            .route("/api/remote/disconnect", post(switched_off));
    }
    Router::new()
        .route("/api/remote", get(view))
        .route("/api/remote/connect", post(connect))
        .route("/api/remote/trust", post(trust))
        .route("/api/remote/open", post(open))
        .route("/api/remote/disconnect", post(disconnect))
}

#[cfg(test)]
#[path = "remote_desk_tests.rs"]
mod tests;
