// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

const KEY: &str =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQZrBgJxvD1PdyOWWEppSMgQtzzCNYZBULlB0+MIrUR";
/// What `ssh-keygen -lf` says of [`KEY`].
const PRINT: &str = "SHA256:/crjKS72xAOUpHTONQP8mN9ZNrT0WQtKzOGd0R3r750";
const RSA: &str = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDSw+ZSNVvo4U/khd/OsUQnzEuCjrRnYBeaVwz01HjGj2XsnuKTzMskeJuUZaJ5IXmzYIIjMaV3T72eFygFEZIgGU0r1b+i4FrQzah64PT4dSebHs1yPgJKBZPbA0YZvS2NeVnU3wiNcP2ldf1rHwLo7oFY5ZHfFMr5gykARtnW5NqjTPl1zAiNd5AolxkT5Sq+Q27k711w+pTjvrxNXBBqdVAB9LwEAcQ1B6cOn4QidHVgAiRAx2h/aUg18aWEQEjbCgwzfrM8LgJp28EVftxIMODgt+nbW24BTzjVV5WHtKu7ENc+2MLQuuCP7alFluJQYzDKrvoOzPumasQaJS9N";
const RSA_PRINT: &str = "SHA256:D4UlBLQ2FZPvzQ4NM4oagd4mg9jmz3s4Ub5xn/U/BiI";

const UNKNOWN: &str = "No ED25519 host key is known for server.example and you have requested strict checking.\r\nHost key verification failed.\r\n";
const CHANGED: &str = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nThe fingerprint for the ED25519 key sent by the remote host is\nSHA256:abc.\nAdd correct host key in /home/me/.ssh/known_hosts to get rid of this message.\nOffending ED25519 key in /home/me/.ssh/known_hosts:7\nHost key for server.example has changed and you have requested strict checking.\nHost key verification failed.\n";

/// What the addresses a person may type come to.
#[test]
fn an_address_is_a_user_a_host_and_a_port() {
    let of = |text: &str| Target::parse(text).unwrap();
    let plain = of("me@server.example.com");
    assert_eq!(
        (plain.user.as_str(), plain.host.as_str(), plain.port),
        ("me", "server.example.com", None)
    );
    assert_eq!(of("root@10.0.0.5:2222").port, Some(2222));
    assert_eq!(of("deploy_1@my-host").host, "my-host");
    assert_eq!(of("u@[2001:db8::1]").host, "2001:db8::1");
    let v6 = of("u@[::1]:2222");
    assert_eq!((v6.host.as_str(), v6.port), ("::1", Some(2222)));
    for text in [
        "me@server.example.com",
        "root@10.0.0.5:2222",
        "u@[2001:db8::1]",
        "u@[::1]:2222",
    ] {
        assert_eq!(of(text).shown(), text);
    }
}

/// Everything a person, a page or a paste could put in the address to make `ssh` or a shell do more than connect.
const EVIL: &[&str] = &[
    "-oProxyCommand=calc@host",
    "-oProxyCommand=calc",
    "me@-oProxyCommand=calc",
    "me@host -oProxyCommand=calc",
    "me@host\t-oProxyCommand=calc",
    "me -oProxyCommand=calc@host",
    "me@host;rm -rf ~",
    "me@host|id",
    "me@host&&id",
    "me@host$(id)",
    "me@host`id`",
    "me@ho st",
    " me@host",
    "me@host ",
    "\"me\"@host",
    "me@\"host\"",
    "me@host'",
    "me@host\n",
    "me@host\r\nProxyCommand calc",
    "me@host%0a",
    "me@host\\",
    "me@host/../x",
    "me@host:0",
    "me@host:99999",
    "me@host:22x",
    "me@host:-22",
    "me@host:",
    "@host",
    "me@",
    "me",
    "",
    "me@host@other",
    "me@-host",
    "me@host-",
    "me@host..com",
    "me@.host",
    ".me@host",
    "-me@host",
    "me@[::1",
    "me@[zz::1]",
    "me@[::1]x",
    "me@[-oProxyCommand=calc]",
    "me@\u{445}\u{43e}\u{441}\u{442}",
    "me@host\u{0}",
    "me:pw@host",
    "me@host#x",
    "me@host?x",
    "me@host=x",
    "me@host,other",
    "me@*",
    "me@~",
    "me@{a,b}",
];

#[test]
fn an_evil_address_is_refused_before_ssh() {
    for text in EVIL {
        assert!(Target::parse(text).is_err(), "{text:?} was taken");
    }
    let long = format!("me@{}", "a".repeat(400));
    assert!(Target::parse(&long).is_err());
    // and none of them starts anything
    let script = Arc::new(Script::default());
    let desk = RemoteDesk::with(Box::new(Fake(script.clone())), &folder("evil"), 8787, false);
    for text in EVIL {
        let refused = desk.connect(text, no_browser).unwrap_err();
        assert!(refused.contains("user@host"), "{text:?}: {refused}");
    }
    assert_eq!(desk.view()["state"], "idle");
    assert!(script.asked.lock().unwrap().is_empty());
    assert!(script.held.lock().unwrap().is_empty());
}

fn value_of<'a>(args: &'a [String], name: &str) -> Vec<&'a str> {
    let wanted = format!("{name}=");
    args.windows(2)
        .filter(|pair| pair[0] == "-o")
        .filter_map(|pair| pair[1].strip_prefix(&wanted))
        .collect()
}

/// Every run of `ssh`: no password, nothing lent to the server, no command of the person's settings, a known server
/// only, and the address as the last words after `--`.
#[test]
fn every_run_of_ssh_is_hardened_and_names_the_server_last() {
    let target = Target::parse("me@server.example:2222").unwrap();
    let known = "\"/home/me/kerf/remote-known-hosts\"";
    let link = link_args(known, &target);
    let forward = forward_args(known, &target, 8790);
    for args in [&link, &forward] {
        for (name, value) in [
            ("BatchMode", "yes"),
            ("StrictHostKeyChecking", "yes"),
            ("ForwardAgent", "no"),
            ("ExitOnForwardFailure", "yes"),
            ("PermitLocalCommand", "no"),
            ("PasswordAuthentication", "no"),
            ("KbdInteractiveAuthentication", "no"),
            ("ControlMaster", "no"),
            ("ForwardX11", "no"),
        ] {
            assert_eq!(value_of(args, name), [value], "{name}");
        }
        let files = value_of(args, "UserKnownHostsFile");
        assert_eq!(
            files,
            [format!("~/.ssh/known_hosts ~/.ssh/known_hosts2 {known}").as_str()]
        );
    }
    let tail = ["-p", "2222", "-l", "me", "--", "server.example"].map(String::from);
    assert_eq!(forward[forward.len() - 6..], tail);
    let at = forward.iter().position(|a| a == "-L").unwrap();
    assert_eq!(forward[at - 1], "-N");
    assert_eq!(forward[at + 1], "127.0.0.1:8790:127.0.0.1:8790");
    assert_eq!(forward.iter().filter(|a| *a == "-L").count(), 1);
    // the question: the same address, then one constant command
    assert_eq!(link[link.len() - 7..link.len() - 1], tail);
    assert_eq!(link.last().unwrap(), LINK_COMMAND);
    assert!(LINK_COMMAND.contains("sudo -n /usr/local/bin/kerf server as attach --print"));
    assert_eq!(value_of(&link, "ClearAllForwardings"), ["yes"]);
    // the fetch of an unknown server's key signs in with nothing and writes into its own file alone
    let key = key_args("\"/tmp/fresh\"", &target);
    assert_eq!(value_of(&key, "UserKnownHostsFile"), ["\"/tmp/fresh\""]);
    assert_eq!(value_of(&key, "StrictHostKeyChecking"), ["accept-new"]);
    for name in [
        "PubkeyAuthentication",
        "PasswordAuthentication",
        "KbdInteractiveAuthentication",
        "ForwardAgent",
    ] {
        assert_eq!(value_of(&key, name), ["no"], "{name}");
    }
    assert_eq!(value_of(&key, "IdentityAgent"), ["none"]);
    assert_eq!(value_of(&key, "BatchMode"), ["yes"]);
    // nothing of the person's is anywhere else in a list
    for args in [&link, &forward, &key] {
        let named: Vec<&String> = args
            .iter()
            .filter(|a| a.contains("server.example"))
            .collect();
        assert_eq!(named, [&"server.example".to_string()]);
    }
}

#[test]
fn a_path_is_one_word_of_an_option() {
    let quoted = |text: &str| option_path(Path::new(text));
    assert_eq!(
        quoted("/home/me/kerf/known").as_deref(),
        Some("\"/home/me/kerf/known\"")
    );
    assert_eq!(
        quoted("/home/my name/100%/known").as_deref(),
        Some("\"/home/my name/100%%/known\"")
    );
    assert_eq!(quoted("/home/a\"b/known"), None);
    assert_eq!(quoted("/home/a\nb/known"), None);
}

/// The fingerprint is the one `ssh` and `ssh-keygen -l` show, and of an ED25519 key when the server has one.
#[test]
fn the_fingerprint_is_the_one_ssh_shows() {
    let key = ServerKey::read(&format!("server.example {KEY}\n")).unwrap();
    assert_eq!(
        (key.kind.as_str(), key.fingerprint.as_str()),
        ("ssh-ed25519", PRINT)
    );
    let hashed = format!("# a comment\n|1|abc=|def= {RSA} test\n\n[server.example]:2222 {KEY}\n");
    let both = ServerKey::read(&hashed).unwrap();
    assert_eq!(both.fingerprint, PRINT);
    assert_eq!(both.lines, [format!("[server.example]:2222 {KEY}")]);
    let rsa = ServerKey::read(&format!("server.example {RSA}\n")).unwrap();
    assert_eq!(
        (rsa.kind.as_str(), rsa.fingerprint.as_str()),
        ("ssh-rsa", RSA_PRINT)
    );
    assert_eq!(ServerKey::read(""), None);
    assert_eq!(
        ServerKey::read("server.example ssh-ed25519 not-base64!\n"),
        None
    );
    assert_eq!(
        ServerKey::read("@revoked server.example ssh-ed25519 AAAA\n"),
        None
    );
}

fn secret(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

/// Only a sign-in link of a desk on this computer's own name is a link.
#[test]
fn only_a_sign_in_link_is_a_link() {
    let k = secret(0x5a);
    let (port, read) = read_link(&format!("http://localhost:8790/?k={k}\n")).unwrap();
    assert_eq!((port, read.as_str()), (8790, k.as_str()));
    assert_eq!(
        read_link(&format!("warning\r\nhttp://127.0.0.1:8791/?k={k}\r\n"))
            .unwrap()
            .0,
        8791
    );
    for not in [
        format!("http://evil.example:8790/?k={k}"),
        format!("https://localhost:8790/?k={k}"),
        format!("http://localhost.evil.example:8790/?k={k}"),
        format!("http://localhost:8790@evil.example/?k={k}"),
        format!("http://localhost:8790/?k={k}&next=//evil.example"),
        format!("http://localhost:8790/?k={k} x"),
        format!("http://localhost:8790/x?k={k}"),
        format!("http://localhost:0/?k={k}"),
        format!("http://localhost:99999/?k={k}"),
        format!("http://localhost:8790/?k={}", &k[..63]),
        format!("http://localhost:8790/?k={}", k.to_uppercase()),
        format!("javascript:alert(1)//http://localhost:8790/?k={k}"),
        format!("http://localhost:8790/?k={k}\nand then something else"),
        String::new(),
    ] {
        assert!(read_link(&not).is_none(), "{not:?}");
    }
}

fn ran(code: i32, err: &str) -> Ran {
    Ran {
        code: Some(code),
        err: err.to_string(),
        ..Ran::default()
    }
}

/// What `ssh`, `sudo` and `kerf` really write, and what the desk makes of it.
#[test]
fn what_went_wrong_is_read_from_what_ssh_said() {
    let cases: Vec<(Ran, Trouble)> = vec![
        (ran(255, "ssh: Could not resolve hostname nosuch.example: Name or service not known\r\n"), Trouble::Unreachable),
        (ran(255, "ssh: connect to host 10.0.0.1 port 22: Connection timed out\r\n"), Trouble::Unreachable),
        (ran(255, "ssh: connect to host 127.0.0.1 port 2: Connection refused\r\n"), Trouble::Unreachable),
        (ran(255, "kex_exchange_identification: Connection closed by remote host\n"), Trouble::Unreachable),
        (ran(255, UNKNOWN), Trouble::Unknown),
        (ran(255, CHANGED), Trouble::Changed { file: Some("/home/me/.ssh/known_hosts".into()) }),
        (ran(255, "me@server.example: Permission denied (publickey).\r\n"), Trouble::KeyRefused { passwords: false }),
        (ran(255, "me@server.example: Permission denied (publickey,password).\r\n"), Trouble::KeyRefused { passwords: true }),
        (ran(255, "me@server.example: Permission denied (publickey,keyboard-interactive).\r\n"), Trouble::KeyRefused { passwords: true }),
        (
            ran(255, "bind [127.0.0.1]:8790: Address already in use\r\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 8790\r\nCould not request local forwarding.\r\n"),
            Trouble::PortBusy { port: 0, own: false },
        ),
        (ran(3, "kerf-not-installed\n"), Trouble::NoKerf),
        (ran(1, "sudo: a password is required\n"), Trouble::SudoPassword),
        (ran(1, "sudo: interactive authentication is required\n"), Trouble::SudoPassword),
        (ran(1, "sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper\nsudo: a password is required\n"), Trouble::SudoPassword),
        (ran(1, "Error: no desk is running on /var/lib/kerf: start one with `kerf run --headless` (the same --config)\n"), Trouble::DeskStopped),
        // a refusal on the server is not a refused key
        (ran(1, "cat: /var/lib/kerf/kerf.lock: Permission denied\n"), Trouble::NotALink),
        (ran(1, "error: unrecognized subcommand 'server'\n"), Trouble::NotALink),
    ];
    for (ran, wanted) in &cases {
        assert_eq!(&trouble_of(ran), wanted, "{}", ran.err);
    }
    let gone = Ran {
        missing: true,
        ..Ran::default()
    };
    assert_eq!(trouble_of(&gone), Trouble::NoSsh);
    let late = Ran {
        timed_out: true,
        ..Ran::default()
    };
    assert_eq!(trouble_of(&late), Trouble::Unreachable);
}

/// Each thing that goes wrong has its words and one action, and none of them shows what `ssh` wrote.
#[test]
fn every_trouble_has_its_words_and_one_action() {
    let target = Target::parse("me@server.example:2222").unwrap();
    let all = [
        Trouble::NoSsh,
        Trouble::Unreachable,
        Trouble::Unknown,
        Trouble::Changed {
            file: Some("/home/me/.ssh/known_hosts".into()),
        },
        Trouble::Changed { file: None },
        Trouble::KeyRefused { passwords: true },
        Trouble::KeyRefused { passwords: false },
        Trouble::NoKerf,
        Trouble::DeskStopped,
        Trouble::SudoPassword,
        Trouble::PortBusy {
            port: 8787,
            own: true,
        },
        Trouble::PortBusy {
            port: 8790,
            own: false,
        },
        Trouble::NotALink,
        Trouble::Folder,
    ];
    let mut codes = std::collections::HashSet::new();
    for trouble in &all {
        let view = trouble.view(&target);
        codes.insert(view["code"].as_str().unwrap().to_string());
        let text = view["text"].as_str().unwrap();
        assert!(text.len() > 30 && text.ends_with('.'), "{text}");
        let action = &view["action"];
        let kind = action["kind"].as_str().unwrap();
        assert!(!action["label"].as_str().unwrap().is_empty());
        match kind {
            "copy" => assert!(!action["copy"].as_str().unwrap().is_empty(), "{view}"),
            "retry" | "trust" => assert!(action.get("copy").is_none()),
            other => panic!("an action nobody knows: {other}"),
        }
    }
    assert_eq!(codes.len(), 11, "one code for each kind of trouble");
    let words = |trouble: Trouble| trouble.view(&target).to_string();
    assert!(words(Trouble::KeyRefused { passwords: true })
        .contains("never asks for, types or keeps SSH passwords"));
    assert!(words(Trouble::KeyRefused { passwords: true }).contains("-p 2222 me@server.example"));
    assert!(words(Trouble::Changed { file: None })
        .contains("ssh-keygen -R \\\"[server.example]:2222\\\""));
    assert!(words(Trouble::Changed {
        file: Some("/k".into())
    })
    .contains("-f \\\"/k\\\""));
    assert!(words(Trouble::SudoPassword)
        .contains("me ALL=(root) NOPASSWD: /usr/local/bin/kerf server as attach --print"));
    assert!(words(Trouble::NoKerf).contains("server install --port 8790"));
    assert!(words(Trouble::PortBusy {
        port: 8787,
        own: true
    })
    .contains("the same as this KERF"));
}

// ---- the whole of it, with an ssh of the test's own ----

type Said = (Option<i32>, String, String);

/// An `ssh` that answers as the test says and writes down what it was asked.
#[derive(Default)]
struct Script {
    /// the answers to the question for the link, in order; the last one repeats
    links: Mutex<VecDeque<Said>>,
    /// the server's key, as `ssh` writes it when it fetches one
    key: Mutex<Option<String>>,
    missing: AtomicBool,
    taken: AtomicBool,
    silent: AtomicBool,
    asked: Mutex<Vec<Vec<String>>>,
    held: Mutex<Vec<Vec<String>>>,
    forwards: Mutex<Vec<Arc<Line>>>,
}

/// A forward of the test's `ssh`.
#[derive(Default)]
struct Line {
    ended: Mutex<Option<String>>,
    stopped: AtomicUsize,
}

struct Fake(Arc<Script>);

struct FakeForward(Arc<Line>);

impl Forward for FakeForward {
    fn ended(&mut self) -> Option<String> {
        self.0.ended.lock().unwrap().clone()
    }

    fn stop(&mut self) {
        self.0.stopped.fetch_add(1, Ordering::SeqCst);
        self.0.ended.lock().unwrap().get_or_insert_with(String::new);
    }
}

impl Ssh for Fake {
    fn ask(&self, args: &[String], _limit: Duration) -> Ran {
        self.0.asked.lock().unwrap().push(args.to_vec());
        if self.0.missing.load(Ordering::SeqCst) {
            return Ran {
                missing: true,
                ..Ran::default()
            };
        }
        if value_of(args, "StrictHostKeyChecking") == ["accept-new"] {
            // the fetch of a key: ssh writes it into the file it was given, and is refused
            let file = value_of(args, "UserKnownHostsFile")[0]
                .trim_matches('"')
                .to_string();
            if let Some(key) = self.0.key.lock().unwrap().as_ref() {
                std::fs::write(file, format!("server.example {key}\n")).unwrap();
            }
            return ran(255, "me@server.example: Permission denied (publickey).\r\n");
        }
        let mut links = self.0.links.lock().unwrap();
        let (code, out, err) = if links.len() > 1 {
            links.pop_front().unwrap()
        } else {
            links
                .front()
                .cloned()
                .expect("the test says what the server answers")
        };
        Ran {
            code,
            out: Zeroizing::new(out),
            err,
            ..Ran::default()
        }
    }

    fn hold(&self, args: &[String]) -> Result<Box<dyn Forward>, ()> {
        self.0.held.lock().unwrap().push(args.to_vec());
        let line = Arc::new(Line::default());
        self.0.forwards.lock().unwrap().push(line.clone());
        Ok(Box::new(FakeForward(line)))
    }

    fn answers(&self, _port: u16) -> bool {
        !self.0.silent.load(Ordering::SeqCst)
    }

    fn free(&self, _port: u16) -> bool {
        !self.0.taken.load(Ordering::SeqCst)
    }
}

impl Script {
    fn says(self: &Arc<Self>, answers: &[Said]) {
        *self.links.lock().unwrap() = answers.iter().cloned().collect();
    }

    fn link(port: u16, k: &str) -> Said {
        (
            Some(0),
            format!("http://localhost:{port}/?k={k}\n"),
            String::new(),
        )
    }

    fn refuses(code: i32, err: &str) -> Said {
        (Some(code), String::new(), err.to_string())
    }

    fn line(&self, at: usize) -> Arc<Line> {
        self.forwards.lock().unwrap()[at].clone()
    }
}

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kerf-remote-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// What the browser was sent to, by every test of this file (each has a secret of its own).
static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn browser(url: &str) {
    OPENED.lock().unwrap().push(url.to_string());
}

fn no_browser(_url: &str) {
    panic!("nothing is to be opened here");
}

fn opened_with(k: &str) -> Vec<String> {
    let opened = OPENED.lock().unwrap();
    opened
        .iter()
        .filter(|url| url.contains(k))
        .cloned()
        .collect()
}

/// Waits until the desk's view says `state`; every view on the way is kept.
fn until(desk: &RemoteDesk, state: &str, limit_s: u64) -> Vec<Value> {
    let started = Instant::now();
    let mut seen = Vec::new();
    loop {
        let view = desk.view();
        let there = view["state"] == state;
        seen.push(view);
        if there {
            return seen;
        }
        assert!(
            started.elapsed() < Duration::from_secs(limit_s),
            "not {state} within {limit_s} s: {}",
            seen.last().unwrap()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn desk_of(script: &Arc<Script>, name: &str) -> (Arc<RemoteDesk>, PathBuf) {
    let dir = folder(name);
    (
        RemoteDesk::with(Box::new(Fake(script.clone())), &dir, 8787, false),
        dir,
    )
}

/// Connect to a server this computer knows: the link is asked for, the forward is started, and the browser is sent
/// to the server's page by the name localhost. The link is in no view of the desk.
#[test]
fn connect_opens_the_servers_page_by_name_and_keeps_the_link_to_itself() {
    let k = secret(0x11);
    let script = Arc::new(Script::default());
    // a server of before this release prints the link by number: it is opened by name all the same
    script.says(&[(
        Some(0),
        format!("http://127.0.0.1:8790/?k={k}\n"),
        String::new(),
    )]);
    let (desk, _dir) = desk_of(&script, "connect");
    desk.connect("me@server.example", browser).unwrap();
    let seen = until(&desk, "connected", 5);
    let last = seen.last().unwrap();
    assert_eq!(last["server"], "me@server.example");
    assert_eq!(last["port"], 8790);
    assert_eq!(last["address"], "http://localhost:8790");
    assert_eq!(opened_with(&k), [format!("http://localhost:8790/?k={k}")]);
    for view in &seen {
        assert!(
            !view.to_string().contains(&k),
            "the link is in a view: {view}"
        );
    }
    let held = script.held.lock().unwrap().clone();
    assert_eq!(held.len(), 1);
    assert!(held[0].contains(&"127.0.0.1:8790:127.0.0.1:8790".to_string()));
    assert_eq!(script.asked.lock().unwrap().len(), 1);
    // Open again asks the server anew: nothing was kept
    desk.open(browser).unwrap();
    let started = Instant::now();
    while opened_with(&k).len() < 2 {
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(script.asked.lock().unwrap().len(), 2);
    assert_eq!(script.held.lock().unwrap().len(), 1, "the forward stays");
}

/// A server nobody knows here: its fingerprint is shown and nothing else is done. Only Trust, with the fingerprint
/// that is shown, writes it down and goes on.
#[test]
fn an_unknown_server_waits_for_trust() {
    let k = secret(0x22);
    let script = Arc::new(Script::default());
    script.says(&[Script::refuses(255, UNKNOWN), Script::link(8790, &k)]);
    *script.key.lock().unwrap() = Some(KEY.to_string());
    let (desk, dir) = desk_of(&script, "trust");
    desk.connect("me@server.example", browser).unwrap();
    let shown = until(&desk, "unknown_server", 5).pop().unwrap();
    assert_eq!(shown["fingerprint"], PRINT);
    assert_eq!(shown["key_kind"], "ssh-ed25519");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(desk.view()["state"], "unknown_server", "it waits");
    assert!(
        script.held.lock().unwrap().is_empty(),
        "no forward to a server nobody trusted"
    );
    assert_eq!(
        script.asked.lock().unwrap().len(),
        2,
        "the question and the fetch of the key"
    );
    let list = dir.join(KNOWN_HOSTS_FILE);
    assert!(!list.exists(), "nothing is written before Trust");
    assert!(!dir.join(format!("{KNOWN_HOSTS_FILE}.new")).exists());
    assert!(opened_with(&k).is_empty());
    // another fingerprint is not this server's
    let other = desk.trust(RSA_PRINT, browser).unwrap_err();
    assert!(
        other.contains("not the fingerprint that is shown"),
        "{other}"
    );
    assert!(!list.exists());
    desk.trust(PRINT, browser).unwrap();
    until(&desk, "connected", 5);
    assert_eq!(
        std::fs::read_to_string(&list).unwrap(),
        format!("server.example {KEY}\n")
    );
    assert_eq!(opened_with(&k).len(), 1);
    // Trust is for the server that is shown, and only while it is shown
    let late = desk.trust(PRINT, browser).unwrap_err();
    assert!(late.contains("no server waits"), "{late}");
}

/// A key that is not the one known: no forward, no Trust, and the words say why.
#[test]
fn a_changed_fingerprint_is_refused() {
    let script = Arc::new(Script::default());
    script.says(&[Script::refuses(255, CHANGED)]);
    *script.key.lock().unwrap() = Some(KEY.to_string());
    let (desk, dir) = desk_of(&script, "changed");
    desk.connect("me@server.example", no_browser).unwrap();
    let failed = until(&desk, "failed", 5).pop().unwrap();
    assert_eq!(failed["error"]["code"], "server_changed");
    let text = failed["error"]["text"].as_str().unwrap();
    assert!(
        text.contains("not the one this computer trusted before"),
        "{text}"
    );
    assert!(failed.get("fingerprint").is_none());
    assert!(script.held.lock().unwrap().is_empty());
    assert_eq!(
        script.asked.lock().unwrap().len(),
        1,
        "its new key is not even fetched"
    );
    assert!(desk.trust(PRINT, no_browser).is_err());
    assert!(!dir.join(KNOWN_HOSTS_FILE).exists());
}

/// The link drops: the desk says so, waits, and starts the forward again; the browser is not sent anywhere a second
/// time. Disconnect ends the forward and the tries.
#[test]
fn a_lost_link_is_said_and_tried_again_after_a_pause() {
    let k = secret(0x33);
    let script = Arc::new(Script::default());
    script.says(&[Script::link(8790, &k)]);
    let (desk, _dir) = desk_of(&script, "lost");
    desk.connect("me@server.example", browser).unwrap();
    until(&desk, "connected", 5);
    // the forward dies, and the server stops answering
    script.silent.store(true, Ordering::SeqCst);
    *script.line(0).ended.lock().unwrap() =
        Some("Connection to server.example closed by remote host.\r\n".into());
    let dropped = Instant::now();
    let lost = until(&desk, "lost", 3).pop().unwrap();
    assert_eq!(lost["tries"], 1);
    let wait = lost["retry_in_ms"].as_u64().unwrap();
    assert!(
        wait > 1_000 && wait <= 2_000,
        "the first pause is 2 s: {wait}"
    );
    assert_eq!(script.held.lock().unwrap().len(), 1, "not at once");
    script.silent.store(false, Ordering::SeqCst);
    until(&desk, "connected", 6);
    assert!(
        dropped.elapsed() >= Duration::from_millis(1_900),
        "{:?}",
        dropped.elapsed()
    );
    assert_eq!(script.held.lock().unwrap().len(), 2);
    assert_eq!(
        opened_with(&k).len(),
        1,
        "the page that is open finds the server again by itself"
    );
    assert_eq!(
        script.asked.lock().unwrap().len(),
        1,
        "the link is not asked for again"
    );
    // Disconnect
    desk.disconnect();
    assert_eq!(desk.view()["state"], "idle");
    assert_eq!(script.line(1).stopped.load(Ordering::SeqCst), 1);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        script.held.lock().unwrap().len(),
        2,
        "nothing is tried after Disconnect"
    );
}

/// The forward ends with the desk: when the desk is dropped, and when another server is connected to.
#[test]
fn the_forward_ends_with_the_desk_and_with_the_next_connect() {
    let k = secret(0x44);
    let script = Arc::new(Script::default());
    script.says(&[Script::link(8790, &k)]);
    let (desk, _dir) = desk_of(&script, "ends");
    desk.connect("me@server.example", browser).unwrap();
    until(&desk, "connected", 5);
    desk.connect("me@other.example", browser).unwrap();
    assert_eq!(script.line(0).stopped.load(Ordering::SeqCst), 1);
    until(&desk, "connected", 5);
    assert_eq!(desk.view()["server"], "me@other.example");
    let second = script.line(1);
    assert_eq!(second.stopped.load(Ordering::SeqCst), 0);
    // the desk ends (its shutdown says Disconnect)
    desk.disconnect();
    assert_eq!(second.stopped.load(Ordering::SeqCst), 1);
}

/// What can go wrong on the way, each with its code.
#[test]
fn each_trouble_on_the_way_is_told() {
    let k = secret(0x55);
    let told = |name: &str, set: &dyn Fn(&Arc<Script>), server: &str| -> Value {
        let script = Arc::new(Script::default());
        script.says(&[Script::link(8790, &k)]);
        set(&script);
        let (desk, _dir) = desk_of(&script, name);
        desk.connect(server, no_browser).unwrap();
        let failed = until(&desk, "failed", 5).pop().unwrap();
        assert!(script.forwards.lock().unwrap().iter().all(|line| line
            .ended
            .lock()
            .unwrap()
            .is_some()));
        failed["error"].clone()
    };
    let no_ssh = told(
        "no-ssh",
        &|s| s.missing.store(true, Ordering::SeqCst),
        "me@server.example",
    );
    assert_eq!(no_ssh["code"], "no_ssh");
    let busy = told(
        "busy",
        &|s| s.taken.store(true, Ordering::SeqCst),
        "me@server.example",
    );
    assert_eq!(busy["code"], "port_busy");
    assert_eq!(busy["action"]["kind"], "retry");
    // the server's desk on this desk's own port
    let own = told(
        "own",
        &|s| s.says(&[Script::link(8787, &k)]),
        "me@server.example",
    );
    assert_eq!(own["code"], "port_busy");
    assert!(
        own["text"]
            .as_str()
            .unwrap()
            .contains("the same as this KERF"),
        "{own}"
    );
    let silent = told(
        "silent",
        &|s| {
            s.says(&[Script::refuses(
                255,
                "ssh: connect to host server.example port 22: Connection timed out\r\n",
            )])
        },
        "me@server.example",
    );
    assert_eq!(silent["code"], "unreachable");
    let key = told(
        "key",
        &|s| {
            s.says(&[Script::refuses(
                255,
                "me@server.example: Permission denied (publickey,password).\r\n",
            )])
        },
        "me@server.example",
    );
    assert_eq!(key["code"], "key_refused");
    assert!(
        key["text"]
            .as_str()
            .unwrap()
            .starts_with("The server asks for a password."),
        "{key}"
    );
    let none = told(
        "none",
        &|s| s.says(&[Script::refuses(3, "kerf-not-installed\n")]),
        "me@server.example",
    );
    assert_eq!(none["code"], "no_kerf");
    let sudo = told(
        "sudo",
        &|s| s.says(&[Script::refuses(1, "sudo: a password is required\n")]),
        "me@server.example",
    );
    assert_eq!(sudo["code"], "sudo_password");
    let stopped = told(
        "stopped",
        &|s| {
            s.says(&[Script::refuses(
                1,
                "Error: no desk is running on /var/lib/kerf\n",
            )])
        },
        "me@server.example",
    );
    assert_eq!(stopped["code"], "desk_stopped");
    let not = told(
        "not",
        &|s| s.says(&[(Some(0), "hello\n".into(), String::new())]),
        "me@server.example",
    );
    assert_eq!(not["code"], "not_a_link");
    assert!(opened_with(&k).is_empty());
}

/// The sign-in link is in no line of the log, whatever is logged on the way.
#[test]
fn the_link_is_in_no_log_line() {
    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Lines {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let k = secret(0x66);
    let script = Arc::new(Script::default());
    script.says(&[Script::link(8790, &k)]);
    let (desk, _dir) = desk_of(&script, "log");
    let lines = Lines::default();
    let sink = lines.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || sink.clone())
        .finish();
    // a second subscriber, so that a line first written by another test's thread is not counted as nobody's for
    // the whole process (tracing asks only the thread at hand while there is one subscriber)
    let _other = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    let target = Target::parse("me@server.example").unwrap();
    let run = desk.begin(Phase::Asking, Some(target.clone()));
    let watcher = desk.clone();
    let ender = std::thread::spawn(move || {
        until(&watcher, "connected", 5);
        // the link drops once, so the lines of a lost link are written too
        *watcher.inner().forward.as_mut().unwrap() = Box::new(FakeForward(Arc::new(Line {
            ended: Mutex::new(Some("Connection closed\n".into())),
            ..Line::default()
        })));
        until(&watcher, "lost", 5);
        watcher.disconnect();
    });
    // this thread does the work, so that what it logs is caught here
    tracing::subscriber::with_default(subscriber, || desk.work(run, &target, browser));
    ender.join().unwrap();
    let text = String::from_utf8(lines.0.lock().unwrap().clone()).unwrap();
    assert!(
        text.contains("the server's desk is connected"),
        "the log was caught: {text}"
    );
    assert!(
        text.contains("the link to the server's desk is lost"),
        "{text}"
    );
    assert!(!text.contains(&k), "the link is in the log");
    assert!(!text.contains("?k="), "{text}");
    assert_eq!(opened_with(&k).len(), 1);
    assert!(!format!("{}", desk.view()).contains(&k));
}

// ---- the routes ----

mod routes {
    use super::*;
    use crate::api::{offline_state, router};
    use axum::body::Body;
    use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, HOST, ORIGIN};
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt;

    async fn send(
        state: &Shared,
        method: Method,
        uri: &str,
        headers: &[(axum::http::HeaderName, String)],
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header(HOST, "127.0.0.1:8787");
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let body = match body {
            Some(body) => {
                request = request.header(CONTENT_TYPE, "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = router(state.clone())
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Only the desk's own signed-in page reaches the routes: not a request without the session, not the automation
    /// API's token, not a page of another origin; and neither the automation API nor the bots' door has such a route.
    #[tokio::test]
    async fn only_the_desks_own_page_may_connect() {
        let state = offline_state(
            crate::config::Config::default(),
            "127.0.0.1:8787".parse().unwrap(),
        );
        let token = state.ext.token.read().unwrap().clone();
        let token = token.unwrap_or_else(|| "0123456789abcdef".into());
        let cookie = (COOKIE, state.session.cookie_header());
        let origin = (ORIGIN, "http://127.0.0.1:8787".to_string());
        let body = json!({ "server": "me@server.example" });
        let routes = [
            (Method::GET, "/api/remote"),
            (Method::POST, "/api/remote/connect"),
            (Method::POST, "/api/remote/trust"),
            (Method::POST, "/api/remote/open"),
            (Method::POST, "/api/remote/disconnect"),
        ];
        for (method, uri) in routes.clone() {
            let (status, _) = send(&state, method.clone(), uri, &[], Some(body.clone())).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{uri} without the session"
            );
            let token = (AUTHORIZATION, format!("Bearer {}", token));
            let (status, _) = send(&state, method.clone(), uri, &[token], Some(body.clone())).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{uri} with the automation API's token"
            );
            let foreign = (ORIGIN, "http://127.0.0.1:8790".to_string());
            let (status, _) = send(
                &state,
                method,
                uri,
                &[cookie.clone(), foreign],
                Some(body.clone()),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{uri} from a page of another desk"
            );
        }
        assert_eq!(state.remote.view()["state"], "idle", "nothing started");
        // the automation API and the bots' door have no such thing
        for uri in [
            "/api/ext/v1/remote",
            "/api/ext/v1/remote/connect",
            "/hl/x/remote/connect",
            "/mcp/remote/connect",
        ] {
            let token = (AUTHORIZATION, format!("Bearer {}", token));
            let (status, _) = send(&state, Method::POST, uri, &[token], Some(body.clone())).await;
            assert!(
                matches!(
                    status,
                    StatusCode::NOT_FOUND
                        | StatusCode::UNAUTHORIZED
                        | StatusCode::METHOD_NOT_ALLOWED
                        | StatusCode::FORBIDDEN
                ),
                "{uri}: {status}"
            );
        }
        assert_eq!(state.remote.view()["state"], "idle");
        // the page itself
        let (status, view) = send(
            &state,
            Method::GET,
            "/api/remote",
            &[cookie.clone(), origin.clone()],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["data"]["state"], "idle");
        assert_eq!(
            view["data"]["here"],
            json!({ "server": false, "port": 8787 })
        );
        for evil in EVIL {
            let body = json!({ "server": evil });
            let headers = [cookie.clone(), origin.clone()];
            let (status, said) = send(
                &state,
                Method::POST,
                "/api/remote/connect",
                &headers,
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{evil:?}");
            assert!(
                said["error"].as_str().unwrap().contains("user@host"),
                "{said}"
            );
            assert_eq!(said["data"]["state"], "idle");
        }
        let headers = [cookie.clone(), origin.clone()];
        let trust = json!({ "fingerprint": PRINT });
        let (status, said) = send(
            &state,
            Method::POST,
            "/api/remote/trust",
            &headers,
            Some(trust),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            said["error"].as_str().unwrap().contains("no server waits"),
            "{said}"
        );
        // nothing new once the desk is shutting down
        state
            .stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let (status, said) = send(
            &state,
            Method::POST,
            "/api/remote/connect",
            &headers,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            said["error"].as_str().unwrap().contains("shutting down"),
            "{said}"
        );
        assert_eq!(state.remote.view()["state"], "idle");
    }
}

/// The real thing, against a server of your own: the system's `ssh`, a real forward, the server's desk answering
/// through it. Not run by default: it needs a server where `kerf server install` ran and that takes a key of this
/// computer.
///
/// ```text
/// KERF_REAL_SERVER=user@host:port cargo test -p kerf --lib -- --ignored the_real_ssh
/// ```
///
/// `KERF_REAL_FINGERPRINT`: the fingerprint the server is expected to show when this folder has not met it.
/// `KERF_REAL_HOLD=<seconds>`: stay connected that long before Disconnect, the time to kill this test from outside and
/// see that its `ssh` ended with it.
#[test]
#[ignore = "needs a server: KERF_REAL_SERVER=user@host:port"]
fn the_real_ssh_reaches_a_real_server() {
    use std::io::{Read, Write};
    let server = std::env::var("KERF_REAL_SERVER").expect("KERF_REAL_SERVER=user@host:port");
    let dir = folder("real");
    let desk = RemoteDesk::new(&dir, 8787, false);
    desk.connect(&server, browser).unwrap();
    let started = Instant::now();
    let mut trusted = false;
    let view = loop {
        let view = desk.view();
        match view["state"].as_str().unwrap() {
            "connected" => break view,
            "unknown_server" if !trusted => {
                let shown = view["fingerprint"].as_str().unwrap().to_string();
                assert!(shown.starts_with("SHA256:"), "{view}");
                if let Ok(expected) = std::env::var("KERF_REAL_FINGERPRINT") {
                    assert_eq!(shown, expected, "the fingerprint the server shows");
                }
                // nothing is connected before Trust
                assert!(view["port"].is_null(), "{view}");
                println!("unknown server, fingerprint {shown}: trusted");
                desk.trust(&shown, browser).unwrap();
                trusted = true;
            }
            "failed" => panic!("{}", view["error"]),
            _ => {}
        }
        assert!(started.elapsed() < Duration::from_secs(90), "{view}");
        std::thread::sleep(Duration::from_millis(100));
    };
    let port = view["port"].as_u64().unwrap() as u16;
    assert_eq!(view["address"], format!("http://localhost:{port}"));
    let front = format!("http://localhost:{port}/?k=");
    let link = OPENED
        .lock()
        .unwrap()
        .iter()
        .find(|url| url.starts_with(&front))
        .cloned()
        .expect("the browser was sent to the server's desk by name");
    let ask = |path: &str| {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        write!(
            stream,
            "GET {path} HTTP/1.0\r\nHost: localhost:{port}\r\n\r\n"
        )
        .unwrap();
        let mut answer = String::new();
        let _ = stream.take(4096).read_to_string(&mut answer);
        answer
    };
    // the server's desk answers through the forward, and the link signs a browser in to it
    assert!(ask("/api/health").contains("\"app\":\"kerf\""));
    let signed = ask(link
        .strip_prefix(&format!("http://localhost:{port}"))
        .unwrap());
    assert!(signed.starts_with("HTTP/1.1 303") || signed.starts_with("HTTP/1.0 303"));
    assert!(signed.contains(&format!("kerf_ui_{port}=")));
    assert!(!desk.view().to_string().contains("k="));
    println!("connected: the server's desk answers on localhost:{port} and its link signs in");
    if let Some(hold) = std::env::var("KERF_REAL_HOLD")
        .ok()
        .and_then(|s| s.parse().ok())
    {
        println!("holding for {hold} s");
        std::thread::sleep(Duration::from_secs(hold));
    }
    desk.disconnect();
    let ended = Instant::now();
    while std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
        assert!(
            ended.elapsed() < Duration::from_secs(5),
            "the forward is still there after Disconnect"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(desk.view()["state"], "idle");
    println!("disconnected: nothing listens on {port}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The form is behind one switch on the page; the routes are behind the same one. Off, every route of the form says
/// so and nothing is started: no ssh, no question to a server, no saved address.
#[tokio::test]
async fn the_routes_are_off_when_the_form_is_off() {
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt;
    let page = include_str!("../../../ui/src/connectServer.ts");
    let on_the_page = if page.contains("export const CONNECT_SERVER = true") {
        true
    } else {
        assert!(
            page.contains("export const CONNECT_SERVER = false"),
            "the page's switch is written as this test reads it"
        );
        false
    };
    assert_eq!(
        CONNECT_SERVER, on_the_page,
        "the page and the core have one switch"
    );
    let state = crate::api::offline_state(
        crate::config::Config::default(),
        "127.0.0.1:8900".parse().unwrap(),
    );
    for (method, path) in [
        (Method::GET, "/api/remote"),
        (Method::POST, "/api/remote/connect"),
        (Method::POST, "/api/remote/trust"),
        (Method::POST, "/api/remote/open"),
        (Method::POST, "/api/remote/disconnect"),
    ] {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"address":"me@server.example","port":22}"#))
            .unwrap();
        let response = router_when(false)
            .with_state(state.clone())
            .oneshot(request)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 16).await;
        let text = String::from_utf8_lossy(&bytes.unwrap()).to_string();
        assert!(
            text.contains("is not switched on in this build"),
            "{path}: {text}"
        );
    }
    let view = state.remote.view();
    assert_eq!(view["state"], "idle", "nothing was started: {view}");
}
