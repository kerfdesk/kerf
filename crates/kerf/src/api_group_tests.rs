// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Multi-Account Desk through its routes, on offline desks of three saved accounts: the group's
//! limit kept with the settings, the preview of what each follower would do (and why something is
//! cut or left out), the day's figure beside each desk, and FLATTEN ALL ACCOUNTS. The desks are in
//! PAPER: what the real exchange's refusals and slow answers do is in `mock_copy_tests.rs`.

use super::*;
use crate::core::CopyOrderParams;
use tower::ServiceExt;

const MAIN: &str = "0x00000000000000000000000000000000000000a1";
const ONE: &str = "0x00000000000000000000000000000000000000b1";
const TWO: &str = "0x00000000000000000000000000000000000000b2";

fn config_with_three_accounts() -> Config {
    let dir = std::env::temp_dir().join(format!(
        "kerf-group-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        network: Network::Mainnet,
        ..Config::default()
    };
    for (name, address) in [("Main", MAIN), ("Scalps", ONE), ("Hedge", TWO)] {
        cfg.save_account(Network::Mainnet, name, address).unwrap();
    }
    cfg.save().unwrap();
    cfg
}

async fn send(state: &Shared, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(HOST, "127.0.0.1:8787")
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn post(state: &Shared, uri: &str, body: Value) -> (StatusCode, Value) {
    send(state, "POST", uri, body).await
}

async fn get(state: &Shared, uri: &str) -> (StatusCode, Value) {
    send(state, "GET", uri, Value::Null).await
}

/// Three desks: Main on screen, Scalps and Hedge in the background.
async fn three_desks() -> Shared {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    let (status, answer) = post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for address in [ONE, TWO] {
        let (status, answer) =
            post(&state, "/api/desks/start", json!({ "address": address })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    state
}

fn settings(group: Value) -> Value {
    json!({
        "leader": MAIN,
        "slippage_bps": 50,
        "group": group,
        "followers": [
            { "address": ONE, "sizing": { "mode": "fixed", "value": 0.5 }, "max_order_usd": 20.0, "enabled": true },
            { "address": TWO, "sizing": { "mode": "fixed", "value": 2.0 }, "enabled": true },
        ],
    })
}

async fn leader_buys(state: &Shared, coin: &str, size: f64) {
    // the desk follows a market it works on: this one is followed from now on
    let core = state.core.read().await.link(MAIN);
    crate::desks_group::warm(&core, coin, std::time::Duration::from_secs(3))
        .await
        .unwrap();
    let order = CopyOrderParams {
        coin: coin.into(),
        is_buy: true,
        reduce_sz: 0.0,
        open_sz: size,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "the leader's order".into(),
    };
    let answer = state
        .core
        .read()
        .await
        .request(ApiRequest::CopyOrder(order))
        .await;
    assert!(answer.is_ok(), "{answer:?}");
    // the fill reaches the desk's log before anything asks about it
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
}

fn row<'a>(preview: &'a Value, address: &str) -> &'a Value {
    preview["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["address"] == address)
        .unwrap_or_else(|| panic!("no row of {address}: {preview}"))
}

/// The limit of the group is kept with the settings (and asked for in the words of the core), and
/// the settings of KERF 1.0, which had none, still read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_groups_limit_is_saved_with_the_settings_and_checked() {
    let state = three_desks().await;
    let (status, saved) = post(
        &state,
        "/api/copy/config",
        settings(json!({ "daily_loss_usd": 75.0, "flatten_on_breach": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["group"]["daily_loss_usd"], 75.0);
    assert_eq!(saved["data"]["group"]["flatten_on_breach"], false);
    let (_, read) = get(&state, "/api/copy").await;
    assert_eq!(
        read["data"]["config"]["group"]["daily_loss_usd"], 75.0,
        "{read}"
    );
    // a body without a group is a group without a limit that flattens
    let mut plain = settings(Value::Null);
    plain.as_object_mut().unwrap().remove("group");
    let (status, saved) = post(&state, "/api/copy/config", plain).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["group"]["daily_loss_usd"], Value::Null);
    assert_eq!(saved["data"]["group"]["flatten_on_breach"], true);
    for (bad, why) in [
        (json!({ "daily_loss_usd": -5.0 }), "daily loss limit"),
        (json!({ "daily_loss_usd": 0.0 }), "daily loss limit"),
    ] {
        let (status, refused) = post(&state, "/api/copy/config", settings(bad)).await;
        assert_ne!(status, StatusCode::OK);
        assert!(
            refused["error"].as_str().unwrap().contains(why),
            "{refused}"
        );
    }
    let mut ratio = settings(json!({}));
    ratio["followers"][1]["sizing"]["value"] = json!(25.0);
    let (_, refused) = post(&state, "/api/copy/config", ratio).await;
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .ends_with("a fixed multiplier is from 0.01 to 10"),
        "{refused}"
    );
}

/// The preview of the leader's last fill and of an example: each follower's own desk works the
/// order out, and every cut and every drop has its reason.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_preview_says_what_each_follower_would_do_and_why() {
    let state = three_desks().await;
    let (status, saved) = post(&state, "/api/copy/config", settings(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    // no fill yet: the preview asks for an example instead of guessing
    let (_, none) = post(&state, "/api/copy/preview", json!({})).await;
    assert!(
        none["error"].as_str().unwrap().contains("no fill yet"),
        "{none}"
    );
    // the leader buys 2 SOAK2 at about $24.60
    leader_buys(&state, "SOAK2", 2.0).await;
    let (status, preview) = post(&state, "/api/copy/preview", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    let preview = &preview["data"];
    assert_eq!(preview["source"], "last fill");
    assert_eq!(preview["fill"]["coin"], "SOAK2");
    assert_eq!(preview["fill"]["is_buy"], true);
    assert_eq!(preview["fill"]["sz"], 2.0);
    // 0.5x of 2 is 1 ($24.60), over this follower's cap of $20: cut to 0.8. (It was 0.81, sized at the mid: 0.81 at
    // the order's limit, 50 bps beyond the best ask, can cost $20.03. The largest order is what the order can cost.)
    let scalps = row(preview, ONE);
    assert_eq!(scalps["verdict"], "cut", "{scalps}");
    assert_eq!(scalps["ratio"], 0.5);
    assert_eq!(scalps["ratio_words"], "0.5x of every fill");
    assert_eq!(scalps["orders"][0]["size"], "0.8");
    assert!(
        scalps["skipped"][0]
            .as_str()
            .unwrap()
            .starts_with("clipped by the largest order of $20.00: 0.8 instead of 1"),
        "{scalps}"
    );
    // 2x of 2 is 4 ($98.40), nothing in the way
    let hedge = row(preview, TWO);
    assert_eq!(hedge["verdict"], "sends", "{hedge}");
    assert_eq!(hedge["orders"][0]["size"], "4");
    assert_eq!(
        hedge["fee_bps"], 0.0,
        "a copied order takes: no KERF fee on it: {hedge}"
    );
    // nothing was sent by asking
    for address in [ONE, TWO] {
        let (_, listed) = get(&state, "/api/desks").await;
        let desk = listed["data"]["desks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["address"] == address)
            .unwrap()
            .clone();
        assert_eq!(
            desk["positions"].as_array().map(Vec::len),
            Some(0),
            "{desk}"
        );
    }
    // an example: $6 of SOAK0 is under the minimum for 0.5x ($3) and enough for 2x ($12)
    let (_, example) = post(
        &state,
        "/api/copy/preview",
        json!({ "example": { "coin": "SOAK0", "is_buy": true, "sz": 0.6 } }),
    )
    .await;
    let example = &example["data"];
    assert_eq!(example["source"], "example");
    let small = row(example, ONE);
    assert_eq!(small["verdict"], "nothing", "{small}");
    assert!(
        small["skipped"][0]
            .as_str()
            .unwrap()
            .contains("is under the $10 minimum"),
        "{small}"
    );
    assert_eq!(row(example, TWO)["verdict"], "sends");
    // a follower switched off is in the preview as off, with its reason
    let mut off = settings(json!({}));
    off["followers"][1]["enabled"] = json!(false);
    let (_, example) = post(
        &state,
        "/api/copy/preview",
        json!({ "config": off, "example": { "coin": "SOAK0", "is_buy": true, "sz": 1.0 } }),
    )
    .await;
    let hedge = row(&example["data"], TWO);
    assert_eq!(
        (hedge["verdict"].clone(), hedge["note"].clone()),
        (json!("off"), json!("switched off in the settings"))
    );
}

/// The desks list carries what each account made today once more than one desk runs; FLATTEN ALL
/// ACCOUNTS stops the copy and reports on every account of the group.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_accounts_stops_the_copy_and_reports_every_account() {
    let state = three_desks().await;
    let (_, saved) = post(
        &state,
        "/api/copy/config",
        settings(json!({ "daily_loss_usd": 500.0 })),
    )
    .await;
    assert!(saved["error"].is_null(), "{saved}");
    let (status, started) = post(&state, "/api/copy/start", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(started["data"]["group"]["limit_usd"], 500.0);
    // the leader buys; the followers copy it (0.8 and 4 SOAK2)
    leader_buys(&state, "SOAK2", 2.0).await;
    let seen = async {
        loop {
            let (_, listed) = get(&state, "/api/desks").await;
            let desks = listed["data"]["desks"].as_array().unwrap().clone();
            let held: Vec<usize> = desks
                .iter()
                .map(|d| d["positions"].as_array().map_or(0, Vec::len))
                .collect();
            if held.iter().all(|n| *n == 1) {
                return listed;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    };
    let listed = tokio::time::timeout(crate::test_timing::fuse_secs(15), seen)
        .await
        .expect("every desk holds the position");
    for desk in listed["data"]["desks"].as_array().unwrap() {
        assert!(
            desk["day"]["total_usd"].is_number(),
            "today's figure beside each desk: {desk}"
        );
        assert_eq!(desk["day"]["complete"], true);
    }

    let (status, report) = post(&state, "/api/copy/flatten-all", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    let report = &report["data"];
    assert_eq!(report["flattened"], true);
    assert_eq!(report["reason"], "FLATTEN ALL ACCOUNTS");
    let accounts = report["accounts"].as_array().unwrap();
    assert_eq!(accounts.len(), 3, "{report}");
    assert!(
        accounts
            .iter()
            .all(|a| a["ok"] == true && a["settled"] == true),
        "{report}"
    );
    assert_eq!(accounts.iter().filter(|a| a["name"] == "Hedge").count(), 1);
    // the copy ended and says why; the desks are flat
    let (_, listed) = get(&state, "/api/desks").await;
    let copy = &listed["data"]["copy"];
    assert_eq!(copy["running"], false, "{copy}");
    assert!(
        copy["ended"]
            .as_str()
            .unwrap()
            .contains("FLATTEN ALL ACCOUNTS"),
        "{copy}"
    );
    assert_eq!(copy["report"]["accounts"].as_array().map(Vec::len), Some(3));
    for desk in listed["data"]["desks"].as_array().unwrap() {
        assert_eq!(
            desk["positions"].as_array().map(Vec::len),
            Some(0),
            "{desk}"
        );
    }
    // Stop clears the ended copy; pressing again with nothing to flatten is a report of flat desks
    let (_, stopped) = post(&state, "/api/copy/stop", json!({})).await;
    assert_eq!(stopped["data"]["stopped"], true);
    let (status, again) = post(&state, "/api/copy/flatten-all", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    crate::api::desks_api::stop_background_desks(&state).await;
}

/// The emergency button also works with no copy running and no settings: every desk that runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_accounts_without_a_copy_flattens_every_desk_that_runs() {
    let state = three_desks().await;
    let (status, report) = post(&state, "/api/copy/flatten-all", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(
        report["data"]["accounts"].as_array().map(Vec::len),
        Some(3),
        "{report}"
    );
    crate::api::desks_api::stop_background_desks(&state).await;
}

// ---- one-click `Add to Multi-Account Desk` for a master's sub-account ----

const SUB: &str = "0x00000000000000000000000000000000000000c1";

fn follower_of<'a>(config: &'a Value, address: &str) -> &'a Value {
    config["followers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["address"] == address)
        .unwrap_or_else(|| panic!("no follower {address}: {config}"))
}

fn saved_names(state: &Shared) -> Vec<(String, String)> {
    state
        .cfg
        .read()
        .unwrap()
        .accounts(Network::Mainnet)
        .into_iter()
        .map(|a| (a.address.to_lowercase(), a.name))
        .collect()
}

/// A saved account joins the settings as a follower that is switched off, fixed 1x, no cap; with no
/// settings yet the account on screen leads. The answer is what `GET /api/copy` gives.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_saved_account_is_added_as_a_follower_that_is_switched_off() {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    let (status, added) = post(&state, "/api/copy/followers/add", json!({ "address": ONE })).await;
    assert_eq!(status, StatusCode::OK, "{added}");
    let data = &added["data"];
    assert_eq!(
        data["config"]["leader"], MAIN,
        "the account on screen leads: {data}"
    );
    let follower = follower_of(&data["config"], ONE);
    assert_eq!(follower["enabled"], false);
    assert_eq!(follower["sizing"], json!({ "mode": "fixed", "value": 1.0 }));
    assert!(follower["max_order_usd"].is_null() && follower["max_position_usd"].is_null());
    assert_eq!(data["config"]["slippage_bps"], 30.0);
    assert_eq!(data["config"]["group"]["flatten_on_breach"], true);
    assert!(data["status"].is_null());
    let (_, read) = get(&state, "/api/copy").await;
    assert_eq!(
        read["data"], *data,
        "the answer is the copy settings as GET /api/copy gives them"
    );
    // a second one joins the first; the settings keep what they had
    let (_, saved) = post(
        &state,
        "/api/copy/config",
        json!({ "leader": MAIN, "slippage_bps": 77, "group": { "daily_loss_usd": 90.0, "flatten_on_breach": true },
                "followers": [{ "address": ONE, "sizing": { "mode": "fixed", "value": 0.5 }, "max_order_usd": 20.0, "enabled": true }] }),
    )
    .await;
    assert_eq!(saved["ok"], true, "{saved}");
    let (status, added) = post(&state, "/api/copy/followers/add", json!({ "address": TWO })).await;
    assert_eq!(status, StatusCode::OK, "{added}");
    let config = &added["data"]["config"];
    assert_eq!(config["followers"].as_array().unwrap().len(), 2);
    assert_eq!(config["slippage_bps"], 77.0);
    assert_eq!(config["group"]["daily_loss_usd"], 90.0);
    assert_eq!(
        follower_of(config, ONE)["enabled"],
        true,
        "the first follower is as it was"
    );
    assert_eq!(follower_of(config, ONE)["max_order_usd"], 20.0);
    assert_eq!(follower_of(config, TWO)["enabled"], false);
}

/// An account that is not saved yet is saved first (with the name given, or its short address), and
/// never becomes the account on screen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_that_is_not_saved_is_saved_first_and_the_desk_stays_where_it_is() {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    let (status, added) = post(
        &state,
        "/api/copy/followers/add",
        json!({ "address": SUB.to_uppercase().replace("0X", "0x"), "name": "  Sub one  " }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{added}");
    assert!(
        saved_names(&state).contains(&(SUB.to_string(), "Sub one".to_string())),
        "{:?}",
        saved_names(&state)
    );
    assert_eq!(
        follower_of(&added["data"]["config"], SUB)["enabled"],
        false,
        "addresses are lower case"
    );
    let on_screen = state
        .cfg
        .read()
        .unwrap()
        .account_address(Network::Mainnet)
        .map(|a| a.to_hex().to_lowercase());
    assert_eq!(
        on_screen.as_deref(),
        Some(MAIN),
        "saving a follower never switches the desk"
    );
    // without a name the short address names it
    let other = "0x00000000000000000000000000000000000000c2";
    let (status, _) = post(
        &state,
        "/api/copy/followers/add",
        json!({ "address": other }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        saved_names(&state)
            .iter()
            .any(|(a, n)| a == other && n.starts_with("0x0000")),
        "{:?}",
        saved_names(&state)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_refusals_of_a_follower_add_are_in_words_and_save_nothing() {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    let refused = |answer: (StatusCode, Value)| {
        assert_eq!(answer.0, StatusCode::BAD_REQUEST, "{}", answer.1);
        assert_eq!(answer.1["ok"], false);
        answer.1["error"].as_str().unwrap().to_string()
    };
    // not an address
    assert!(refused(
        post(
            &state,
            "/api/copy/followers/add",
            json!({ "address": "0x12" })
        )
        .await
    )
    .contains("is not an account address"));
    // the leader itself
    assert_eq!(
        refused(
            post(
                &state,
                "/api/copy/followers/add",
                json!({ "address": MAIN })
            )
            .await
        ),
        "the leader cannot follow itself"
    );
    // twice
    post(&state, "/api/copy/followers/add", json!({ "address": ONE })).await;
    assert_eq!(
        refused(post(&state, "/api/copy/followers/add", json!({ "address": ONE })).await),
        "0x0000..00b1 follows already: it is in the Multi-Account Desk"
    );
    // nothing was saved for a refusal that came before the account was
    let before = saved_names(&state).len();
    refused(
        post(
            &state,
            "/api/copy/followers/add",
            json!({ "address": MAIN }),
        )
        .await,
    );
    assert_eq!(saved_names(&state).len(), before);
    // more than seven followers: nine saved accounts, a leader and seven followers, the eighth refused
    let mut cfg = config_with_three_accounts();
    for i in 0..5u8 {
        cfg.save_account(
            Network::Mainnet,
            &format!("Extra {i}"),
            &format!("0x000000000000000000000000000000000000d0{i:02x}"),
        )
        .unwrap();
    }
    cfg.save_account(
        Network::Mainnet,
        "Last",
        "0x00000000000000000000000000000000000000e1",
    )
    .unwrap();
    let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    let accounts: Vec<String> = saved_names(&state)
        .into_iter()
        .map(|(a, _)| a)
        .filter(|a| a != MAIN)
        .collect();
    assert_eq!(accounts.len(), 8);
    for address in &accounts[..7] {
        let (status, answer) = post(
            &state,
            "/api/copy/followers/add",
            json!({ "address": address }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    let words = refused(
        post(
            &state,
            "/api/copy/followers/add",
            json!({ "address": accounts[7] }),
        )
        .await,
    );
    assert_eq!(
        words,
        "a leader has 1 to 7 followers: this copy has 7 already"
    );
    let (_, read) = get(&state, "/api/copy").await;
    assert_eq!(
        read["data"]["config"]["followers"]
            .as_array()
            .unwrap()
            .len(),
        7
    );
}

/// While a copy runs its settings are not touched: stop copying first. After the stop it works.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follower_is_not_added_while_copying_runs() {
    let state = three_desks().await;
    let (_, saved) = post(&state, "/api/copy/config", settings(json!({}))).await;
    assert_eq!(saved["ok"], true, "{saved}");
    let (status, started) = post(&state, "/api/copy/start", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let (status, refused) =
        post(&state, "/api/copy/followers/add", json!({ "address": SUB })).await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("copying runs: stop copying first")
        )
    );
    assert!(
        !saved_names(&state).iter().any(|(a, _)| a == SUB),
        "the account was not saved either"
    );
    post(&state, "/api/copy/stop", json!({})).await;
    let (status, added) = post(&state, "/api/copy/followers/add", json!({ "address": SUB })).await;
    assert_eq!(status, StatusCode::OK, "{added}");
    assert_eq!(
        added["data"]["config"]["followers"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    crate::api::desks_api::stop_background_desks(&state).await;
}

/// Which sub-accounts the Multi-Account Desk holds already: the leader and the followers of the
/// settings, and of the copy that runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_sub_accounts_of_a_master_are_marked_when_the_desk_holds_them() {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    let list = || {
        json!({ "master": MAIN, "sub_accounts": [
            { "address": ONE, "in_group": false }, { "address": TWO, "in_group": false },
            { "address": SUB, "in_group": false }, { "address": MAIN.to_uppercase().replace("0X", "0x"), "in_group": false },
        ] })
    };
    // no settings: nobody is in the group
    let mut answer = list();
    crate::api::desks_api::mark_in_group(&state, &mut answer).await;
    assert!(
        answer["sub_accounts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["in_group"] == false),
        "{answer}"
    );
    // the settings name MAIN as the leader and ONE as a follower
    post(&state, "/api/copy/followers/add", json!({ "address": ONE })).await;
    let mut answer = list();
    crate::api::desks_api::mark_in_group(&state, &mut answer).await;
    let held: Vec<bool> = answer["sub_accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["in_group"].as_bool().unwrap())
        .collect();
    assert_eq!(
        held,
        vec![true, false, false, true],
        "ONE follows, the leader is in the group whatever its letter case: {answer}"
    );
    // an answer without a list is left alone
    let mut bare = json!({ "master": MAIN });
    crate::api::desks_api::mark_in_group(&state, &mut bare).await;
    assert_eq!(bare, json!({ "master": MAIN }));
}

#[test]
fn the_group_is_the_leader_and_the_followers_of_what_runs_and_of_what_is_saved() {
    use crate::api::desks_api::group_members;
    use crate::desks::{CopyConfig, Follower, Sizing};
    let config = |leader: &str, followers: &[&str]| CopyConfig {
        stagger_ms: None,
        leader: leader.into(),
        followers: followers
            .iter()
            .map(|a| Follower {
                address: (*a).into(),
                sizing: Sizing::Equity,
                max_order_usd: None,
                max_position_usd: None,
                kill_loss_usd: None,
                enabled: true,
            })
            .collect(),
        slippage_bps: 30.0,
        group: Default::default(),
    };
    assert!(group_members(None, None).is_empty());
    let saved = config(MAIN, &[ONE]);
    let running = config(TWO, &[SUB]);
    let both = group_members(Some(&saved), Some(&running));
    assert_eq!(both.len(), 4);
    assert!(group_members(Some(&saved), None).contains(ONE));
    assert!(!group_members(Some(&saved), None).contains(TWO));
}

// ---- the two read routes of the chart and the positions table ----

/// `GET /api/fills/history` and `GET /api/positions/breakeven` through the router: the envelope, the
/// query, the words of a refusal, and no internal field in the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fills_history_and_breakeven_preview_routes_answer_as_the_contract_says() {
    let state = offline_state(
        config_with_three_accounts(),
        "127.0.0.1:8787".parse().unwrap(),
    );
    let (status, answer) = get(&state, "/api/fills/history?coin=SOAK0").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let data = &answer["data"];
    assert_eq!(data["coin"], "SOAK0");
    assert_eq!(data["source"], "session");
    assert_eq!(data["fills"], json!([]));
    assert_eq!(data["truncated"], false);
    assert!(
        data["note"].as_str().is_some_and(|n| !n.is_empty()),
        "the reason is told: {data}"
    );
    assert!(
        data.get("pending").is_none(),
        "an internal field stays inside: {data}"
    );
    for key in ["account", "from_ms"] {
        assert!(data.get(key).is_some(), "{key} in {data}");
    }
    let (status, refused) = get(&state, "/api/fills/history?coin=NOPE").await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("unknown market NOPE"))
    );
    let (status, _) = get(&state, "/api/fills/history").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "the market is asked for");
    // the preview of BE: GET reads, POST places, on one path
    let (status, preview) = get(&state, "/api/positions/breakeven?coin=SOAK0").await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    let data = &preview["data"];
    assert_eq!(
        (data["ok"].clone(), data["problem"].clone()),
        (json!(false), json!("no position on this market"))
    );
    for key in [
        "coin",
        "entry_px",
        "stop_px",
        "buffer_bps",
        "round_trip_bps",
        "fee_tier",
    ] {
        assert!(data.get(key).is_some(), "{key} in {data}");
    }
    assert_eq!(data["fee_tier"], "standard");
    let (_, placed) = post(
        &state,
        "/api/positions/breakeven",
        json!({ "coin": "SOAK0" }),
    )
    .await;
    assert_eq!(
        placed["error"], "no position on this market",
        "the same path still places"
    );
    let (status, refused) = get(&state, "/api/positions/breakeven?coin=NOPE").await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("unknown market NOPE"))
    );
}

/// (v1.2.2) Three desks run at once, the one on screen among them: each holds three WebSocket
/// connections and Hyperliquid allows an IP address ten. The fourth is refused with that reason,
/// the list says the cap and why, and a copy that would need a fourth desk says so itself instead
/// of asking for a desk that cannot be started.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fourth_desk_is_refused_with_the_exchanges_connection_limit() {
    const THIRD: &str = "0x00000000000000000000000000000000000000e1";
    let mut cfg = config_with_three_accounts();
    cfg.save_account(Network::Mainnet, "Fourth", THIRD).unwrap();
    let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
    post(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    for address in [ONE, TWO] {
        let (status, answer) =
            post(&state, "/api/desks/start", json!({ "address": address })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    let (status, answer) = post(&state, "/api/desks/start", json!({ "address": THIRD })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert_eq!(
        answer["error"],
        "at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): stop one in the desks list"
    );
    let (_, listed) = get(&state, "/api/desks").await;
    assert_eq!(listed["data"]["desks"].as_array().unwrap().len(), 3);
    assert_eq!(listed["data"]["max_desks"], 3);
    assert_eq!(
        listed["data"]["max_desks_why"],
        "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address"
    );

    // the settings may list seven followers; three switched on need four desks
    let followers: Vec<Value> = [ONE, TWO, THIRD]
        .iter()
        .map(|a| json!({ "address": a, "sizing": { "mode": "fixed", "value": 1.0 }, "enabled": true }))
        .collect();
    let config = json!({ "leader": MAIN, "slippage_bps": 50, "group": {}, "followers": followers });
    let (status, saved) = post(&state, "/api/copy/config", config.clone()).await;
    assert_eq!(status, StatusCode::OK, "the settings are saved: {saved}");
    let (status, refused) = post(&state, "/api/copy/start", json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(
        refused["error"],
        "this copy has 3 followers switched on and needs 4 desks; at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): switch followers off until 2 are on"
    );
    // with the third switched off the same settings are past that check: what stands in the way
    // now is the agents these offline accounts do not have, not the number of desks
    let mut fewer = config;
    fewer["followers"][2]["enabled"] = json!(false);
    let (status, saved) = post(&state, "/api/copy/config", fewer).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let (_, next) = post(&state, "/api/copy/start", json!({})).await;
    assert!(
        !next["error"]
            .as_str()
            .unwrap_or_default()
            .contains("desks run at once"),
        "{next}"
    );
}

/// Start of the copy from a window that is behind the desk: the route was called while the desk was in PAPER, and
/// where the copy takes the desk on screen the desk is LIVE. Nothing is armed. (The two other entries that are looked
/// at once, `/api/bots/sample` and `/api/desks/start`, make a PAPER bot and a PAPER desk whatever the window shows.)
#[tokio::test]
async fn the_copy_is_not_started_on_a_desk_its_window_does_not_show() {
    use crate::request_key::{showing, Shown};
    let state = three_desks().await;
    let network = state.core.read().await.network;
    let window = |mode: &str| Shown::read(&format!("{mode} {network} {MAIN}"));
    state.core.write().await.exec_mode = ExecMode::Live;
    let start = || async {
        let response = desks_api::copy_start(State(state.clone())).await;
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 16).await;
        String::from_utf8_lossy(&bytes.unwrap()).to_string()
    };
    let said = showing(window("paper"), state.clone(), start()).await;
    assert!(
        said.contains("This window shows PAPER, the desk is LIVE now. Nothing was sent."),
        "{said}"
    );
    assert!(state.copy.lock().await.is_none(), "no copy runs");
    // the window that shows the desk is answered by the copy itself
    let said = showing(window("live"), state.clone(), start()).await;
    assert!(!said.contains("This window shows"), "{said}");
}

/// A desk that still owes a close of its leader is not stopped: nobody would make that close. Its
/// engines do not hold it, and a desk that does not answer can be stopped.
#[tokio::test]
async fn a_desk_that_owes_a_copied_close_is_not_stopped() {
    use crate::core::{CoreMsg, COPIED_CLOSE_OWED};
    let owed = format!("{COPIED_CLOSE_OWED} on BTC");
    let cases = [
        (vec!["grid on ETH".to_string(), owed.clone()], Some(owed)),
        (vec!["grid on ETH".to_string()], None),
        (Vec::new(), None),
    ];
    for (blockers, said) in cases {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let desk = crate::desks::DeskLink {
            address: ONE.into(),
            tx,
            copy: tokio::sync::broadcast::channel(4).0,
            epoch: Default::default(),
        };
        tokio::spawn(async move {
            if let Some(CoreMsg::Api(_, reply)) = rx.recv().await {
                let _ = reply.send(Ok(json!({ "blockers": blockers })));
            }
        });
        let found = desks_api::copied_close_owed(Some(desk)).await;
        assert_eq!(found, said);
    }
    let (tx, _) = tokio::sync::mpsc::unbounded_channel();
    let gone = crate::desks::DeskLink {
        address: ONE.into(),
        tx,
        copy: tokio::sync::broadcast::channel(4).0,
        epoch: Default::default(),
    };
    assert_eq!(desks_api::copied_close_owed(Some(gone)).await, None);
}
