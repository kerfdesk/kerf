// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;

#[test]
fn the_service_listens_on_this_machine_only_and_may_write_its_folder_alone() {
    let unit = unit_text("kerf", false);
    assert!(unit.contains("User=kerf") && unit.contains("Group=kerf"));
    assert!(unit.contains("run --headless --api --paper"), "{unit}");
    assert!(unit.contains(&format!("{VAULT_PASSWORD_FILE_ENV}={PASS_FILE}")));
    for hardening in [
        "NoNewPrivileges=yes",
        "ProtectSystem=strict",
        "ProtectHome=yes",
        "UMask=0077",
    ] {
        assert!(unit.contains(hardening), "{hardening}");
    }
    assert!(unit.contains(&format!("ReadWritePaths={DATA_DIR}")));
    assert!(unit_text("kerf", true).contains("run --headless --api --live"));
}

/// The desk `server install` made is known by its unit: its page says "Server" (`remote_desk.rs`), and
/// `attach --print` names it `localhost` (see `app::printed_link`). A desk on any other config is not the server's.
#[test]
fn the_servers_desk_is_the_one_its_unit_starts() {
    let config = PathBuf::from(format!("{DATA_DIR}/kerf.toml"));
    for live in [false, true] {
        assert!(unit_starts(&unit_text("kerf", live), &config));
    }
    let unit = unit_text("kerf", false);
    assert!(!unit_starts(&unit, Path::new("/home/me/kerf.toml")));
    assert!(!unit_starts(&unit, Path::new("kerf.toml")));
    assert!(!unit_starts("", &config));
    // the config is the word after --config of ExecStart, not any line that names it
    let named =
        format!("Description={DATA_DIR}/kerf.toml\nExecStart=/usr/local/bin/kerf run --headless");
    assert!(!unit_starts(&named, &config));
}

#[test]
fn a_servers_config_keeps_the_desk_inside_and_its_agent_short_lived() {
    let mut cfg = Config::default();
    server_config(&mut cfg, 8790, Network::Mainnet);
    assert_eq!(cfg.bind, "127.0.0.1:8790");
    assert_eq!(cfg.agent_valid_days, AGENT_DAYS);
    assert_eq!(cfg.keystore.backend, Backend::Vault);
    assert!(!cfg.open_browser);
    // the agent is approved with its end in its name
    assert_eq!(
        cfg.agent_name(1_000),
        format!("kerf valid_until {}", 1_000 + 30 * 86_400_000_u64)
    );
    assert_eq!(Config::default().agent_name(1_000), "kerf");
}

#[test]
fn the_install_goes_in_order_and_starts_last() {
    let steps = plan("kerf", 8787, Network::Mainnet, Path::new("/tmp/kerf"));
    assert!(matches!(steps.first(), Some(Step::User(_))));
    assert!(matches!(steps.last(), Some(Step::Start)));
    let at = |f: fn(&Step) -> bool| steps.iter().position(f).unwrap();
    // the password is there before the desk could make a vault, the unit before the start
    assert!(at(|s| matches!(s, Step::Password(_))) < at(|s| matches!(s, Step::Unit(_))));
    assert!(at(|s| matches!(s, Step::Config { .. })) < at(|s| matches!(s, Step::Start)));
}

#[test]
fn a_bot_made_from_the_shell_is_paper_or_replay_with_its_limits() {
    let command = BotsCommand::New {
        name: "mm".into(),
        mode: "paper".into(),
        tape: None,
        coins: vec!["BTC".into(), "ETH".into()],
        max_order_usd: 50.0,
        max_position_usd: 300.0,
        max_day_loss_usd: 20.0,
        chaos: true,
        ack_host_risk: true,
    };
    let body = new_bot_body(&command).unwrap();
    assert_eq!(body["mode"], "paper");
    assert_eq!(body["coins"], json!(["BTC", "ETH"]));
    assert_eq!(body["limits"]["max_position_usd"], 300.0);
    let replay = BotsCommand::New {
        name: "r".into(),
        mode: "replay".into(),
        tape: Some("BTC-0035.kl2".into()),
        coins: vec!["BTC".into()],
        max_order_usd: 50.0,
        max_position_usd: 300.0,
        max_day_loss_usd: 20.0,
        chaos: false,
        ack_host_risk: false,
    };
    let body = new_bot_body(&replay).unwrap();
    assert_eq!(body["tape"], "BTC-0035.kl2");
    assert!(body.get("coins").is_none());
}

#[test]
fn what_writes_into_the_desks_folder_stops_the_desk_for_its_time() {
    let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert!(stops_the_desk(&args(&[
        "agent-new",
        "--network",
        "mainnet"
    ])));
    assert!(stops_the_desk(&args(&["mainnet-live", "unlock", "--yes"])));
    assert!(!stops_the_desk(&args(&["mainnet-live", "status"])));
    assert!(!stops_the_desk(&args(&["attach", "--print"])));
    assert!(!stops_the_desk(&args(&["bots", "new", "--name", "x"])));
}
