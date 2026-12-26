// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.2 tests of the core alone (no exchange): what the live run of 2026-12-08 found - the
//! desk's L2 recording, `live_ready` and an agent that is not approved, the batch line of the
//! execution log, `read_ms` of a markets refresh - and the diagnostics' sanitizer. Each of the
//! first four failed before its fix. (The `exits` of a `chase_exit` intent are in
//! `core_intent_tests.rs`, the Funding Guard's clock and words in `hl-engines`.)

use super::v122::{with_agent_approval, AGENT_NOT_APPROVED};
use super::*;
use crate::l2rec::L2Op;
use hl_core::ws::Trade;
use serde::Deserialize;

// ---- 1. REC: the desk's L2 recording ----

/// The desk's own recorder (REC, `POST /api/l2/record/start`) wrote the book it held at the start
/// and nothing after it: one book in 148 s of a live market. It now keeps every update of its
/// market, as `kerf record` does (an `l2Book` and a `bbo` both reach the core as a book).
#[test]
fn the_desks_recording_keeps_every_book_update() {
    let (mut core, _rx, _ui) = offline_core(4);
    let dir = crate::l2testdata::scratch("desk-rec");
    core.cfg.path = dir.join(crate::config::DEFAULT_CONFIG_FILE);
    core.offline = false;
    let coin = core.selected.clone();
    let other = core.universe.markets[2].coin.clone();
    assert_ne!(coin, other);
    core.fine_subs.insert(coin.clone());
    // a book as the exchange stamps it: with the time of day (a frame of the file closes on age)
    let book = |coin: &str, mid: f64, step: u64| {
        let mut book = synthetic_book(coin, mid, step);
        book.time_ms = now_ms();
        WsEvent::Book(book)
    };
    core.on_ws(book(&coin, 10.0, 1));

    let started = core
        .l2_request(
            L2Op::Start {
                coin: Some(coin.clone()),
                minutes: 5,
            },
            now_ms(),
        )
        .unwrap();
    assert_eq!(started["on"], true, "{started}");
    // 40 updates of its market, and as many of a market it does not record
    for step in 2..42 {
        core.on_ws(book(&coin, 10.0, step));
        core.on_ws(book(&other, 20.0, step));
    }
    core.l2_request(L2Op::Stop, now_ms()).unwrap();
    core.l2.wait();
    let summary = core.l2.summary().expect("the file ended with a summary");
    assert_eq!(
        summary.books, 41,
        "the book held at the start and every update after it, none of the other market"
    );
    assert_eq!(summary.dropped, 0);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- 4. live_ready and an agent that is not approved ----

/// A desk with an account and an agent key, mainnet unlocked: what a start finds nothing against.
fn desk_with_an_agent() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(4);
    core.user = Some(Address([7; 20]));
    core.agent = Some(Arc::new(Wallet::random()));
    core.cfg.allow_mainnet_live = true;
    core.live_blockers = Vec::new();
    (core, rx, ui)
}

fn onboarding(approved: Option<bool>, role: Option<AccountRole>) -> CoreMsg {
    CoreMsg::Onboarding {
        agent_approved: approved,
        approved_tenths: None,
        role,
        mode: None,
    }
}

/// The last `hello` the page was sent.
fn last_hello(ui: &mut broadcast::Receiver<Arc<str>>) -> Value {
    let mut last = Value::Null;
    while let Ok(text) = ui.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        if message["t"] == "hello" {
            last = message;
        }
    }
    last
}

/// A saved account whose agent Hyperliquid does not list said `agent_approved: false` next to
/// `live_ready: true` and no blocker. The desk now says `live_ready: false` and why, in `hello`
/// and in the answer that names the mode, until the agent is approved.
#[test]
fn a_desk_whose_agent_is_not_approved_is_not_live_ready() {
    let (mut core, _rx, mut ui) = desk_with_an_agent();
    // not read yet: what the start found stands
    let view = core.on_api(ApiRequest::LiveReadiness).unwrap();
    assert_eq!(view["live_ready"], true, "{view}");

    core.handle(onboarding(Some(false), Some(AccountRole::Master)));
    let view = core.on_api(ApiRequest::LiveReadiness).unwrap();
    assert_eq!(view["live_ready"], false, "{view}");
    assert_eq!(view["agent_approved"], false);
    assert_eq!(view["live_blockers"], json!([AGENT_NOT_APPROVED]));
    let reason = view["mode_reason"].as_str().unwrap();
    assert!(
        reason.starts_with("LIVE is not possible yet:")
            && reason.contains("agent wallet is not approved on Hyperliquid"),
        "{reason}"
    );
    let hello = last_hello(&mut ui);
    assert_eq!(hello["agent_approved"], false, "{hello}");
    assert_eq!(hello["live_ready"], false);
    assert_eq!(hello["live_blockers"], json!([AGENT_NOT_APPROVED]));
    assert_eq!(hello["mode_reason"], view["mode_reason"]);
    // the summary of the desk for the accounts group says the same
    let summary = core.on_api(ApiRequest::DeskSummary).unwrap();
    assert_eq!(summary["live_blockers"], json!([AGENT_NOT_APPROVED]));
    // what a start decides on is not touched: the line is said, not stored
    assert!(core.live_blockers.is_empty());

    // the mainnet lock closed as well: both are said, the agent's first (Setup's step 2, then 3)
    let latch = core.set_mainnet_latch(false, false);
    assert_eq!(
        latch["live_blockers"],
        json!([AGENT_NOT_APPROVED, MAINNET_LOCKED])
    );
    assert_eq!(latch["live_ready"], false);
    core.set_mainnet_latch(true, false);

    // approved: the line goes and LIVE is one switch away again
    core.handle(onboarding(Some(true), Some(AccountRole::Master)));
    let view = core.on_api(ApiRequest::LiveReadiness).unwrap();
    assert_eq!(view["live_ready"], true, "{view}");
    assert_eq!(view["live_blockers"], json!([]));
    let hello = last_hello(&mut ui);
    assert_eq!(hello["live_ready"], true);
    assert_eq!(hello["live_blockers"], json!([]));
}

/// What counts as "not approved": an answer of the exchange for an account whose role is known.
/// An approval that was not read, a desk without an agent key (its own blocker says so) and an
/// account whose owner is not known yet add nothing.
#[test]
fn only_an_answer_of_the_exchange_makes_the_agents_line() {
    let none: Vec<String> = Vec::new();
    let line = vec![AGENT_NOT_APPROVED.to_string()];
    assert_eq!(
        with_agent_approval(none.clone(), true, true, true, Some(false)),
        line
    );
    for (account, agent, role, approved) in [
        (true, true, true, None),
        (true, true, true, Some(true)),
        (true, true, false, Some(false)),
        (true, false, true, Some(false)),
        (false, true, true, Some(false)),
    ] {
        assert_eq!(
            with_agent_approval(none.clone(), account, agent, role, approved),
            none,
            "{account} {agent} {role} {approved:?}"
        );
        // and a line that was there goes
        assert_eq!(
            with_agent_approval(line.clone(), account, agent, role, approved),
            none
        );
    }
    // once, and before the lock's and a newer config's lines
    let newer =
        "kerf.toml was written by a newer KERF (config schema 9): update KERF to trade live";
    let found = vec![MAINNET_LOCKED.to_string(), newer.to_string()];
    let said = with_agent_approval(found.clone(), true, true, true, Some(false));
    assert_eq!(said, [AGENT_NOT_APPROVED, MAINNET_LOCKED, newer]);
    assert_eq!(
        with_agent_approval(said.clone(), true, true, true, Some(false)),
        said
    );
    // the page files the line under Setup's step 2 by the word "agent"; "account" would send it
    // to step 1 (`ui/src/modeLine.ts`, `blockerTodo`)
    assert!(AGENT_NOT_APPROVED.contains("agent") && !AGENT_NOT_APPROVED.contains("account"));
    // the mode in words
    let view = mode_view(Network::Mainnet, ExecMode::Paper, &line);
    assert_eq!(view["live_ready"], false);
    assert_eq!(
        view["mode_reason"],
        format!("LIVE is not possible yet: {AGENT_NOT_APPROVED}")
    );
}

/// The routes that answer with the mode ask the core they have just started, and the LIVE switch
/// asks the one it is about to replace: an agent known not to be approved refuses the switch in
/// the same words, and an approved or unread one lets it through.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_to_live_asks_about_the_agent_first() {
    let (mut core, rx, _ui) = desk_with_an_agent();
    core.account_role = AccountRole::Master;
    core.agent_approved = Some(false);
    let handle = run_offline(core, rx, ExtLink::detached());
    let refused = crate::api::agent_allows_live(&handle).await.unwrap_err();
    assert_eq!(
        refused,
        format!("LIVE is not possible yet: {AGENT_NOT_APPROVED}")
    );
    // the answer of a switch to this desk carries the core's words over the start's
    let mut summary = json!({ "network": "mainnet", "exec_mode": "paper", "live_blockers": [] });
    add_mode(&mut summary, handle.mode_view());
    assert_eq!(
        summary["live_ready"], true,
        "what the start alone would say"
    );
    crate::api::note_live_readiness(&handle, &mut summary).await;
    assert_eq!(summary["live_ready"], false, "{summary}");
    assert_eq!(summary["mode"], "paper");
    assert_eq!(summary["live_blockers"], json!([AGENT_NOT_APPROVED]));
    assert!(summary["mode_reason"]
        .as_str()
        .unwrap()
        .contains("agent wallet is not approved"));

    // approved: nothing stands in the way
    assert!(handle
        .tx
        .send(onboarding(Some(true), Some(AccountRole::Master)))
        .is_ok());
    let mut allowed = Err(String::new());
    for _ in 0..200 {
        allowed = crate::api::agent_allows_live(&handle).await;
        if allowed.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(allowed, Ok(()));
    // a route builds its answer from the start's words each time: with the agent approved the
    // core adds nothing to them, and the mode and the start's own blockers are never replaced
    let mut summary = json!({ "network": "mainnet", "exec_mode": "live", "live_blockers": ["a blocker of the start"] });
    add_mode(
        &mut summary,
        json!({ "mode": "live", "mode_reason": null, "live_ready": false }),
    );
    let before = summary.clone();
    crate::api::note_live_readiness(&handle, &mut summary).await;
    assert_eq!(
        summary, before,
        "only the agent's line is the core's to add"
    );
}

// ---- 6. the batch line of the execution log, and read_ms ----

/// The execution log said "Alo - one request" for every batch, also for a ladder placed as plain
/// limits (GTC), which the exchange lists as GTC. The line names what was sent.
#[test]
fn the_log_names_a_batchs_time_in_force_as_sent() {
    let (mut core, mut rx, _ui) = offline_core(4);
    for (market, limit, sent, other) in [(0, true, "Gtc", "Alo"), (2, false, "Alo", "Gtc")] {
        let coin = core.universe.markets[market].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let from = core.exec_log.len();
        core.on_api(ApiRequest::LadderStart(LadderParams {
            coin: coin.clone(),
            is_buy: true,
            total_usd: 300.0,
            orders: 3,
            start_bps: 10.0,
            end_bps: 300.0,
            start_px: None,
            end_px: None,
            profile: Profile::Flat,
            skew: 3.0,
            tp_bps: None,
            exchange_stop: None,
            max_total_usd: None,
            risk_usd: None,
            limit,
        }))
        .unwrap();
        pump(&mut core, &mut rx);
        let lines: Vec<String> = core
            .exec_log
            .iter()
            .skip(from)
            .filter(|row| row.detail.contains("BUY 3 orders"))
            .map(|row| row.detail.clone())
            .collect();
        assert_eq!(lines.len(), 1, "one batch line: {lines:?}");
        assert!(
            lines[0].ends_with(&format!("total, {sent} - one request"))
                && !lines[0].contains(other),
            "limit = {limit}: {}",
            lines[0]
        );
    }
}

/// `read_ms` of `POST /api/markets/refresh` was the time of day the read ended at. It is how
/// long the read took.
#[tokio::test]
async fn a_markets_refresh_says_how_long_the_read_took() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.last_meta_ms = 1;
    let fresh = Universe::from_markets(core.universe.markets.clone());
    core.markets_refreshing = true;
    core.markets_refresh_asked = Instant::now().checked_sub(Duration::from_millis(250));
    assert!(core.markets_refresh_asked.is_some());
    let (reply, answer) = oneshot::channel();
    core.handle(CoreMsg::MarketsRefreshed {
        result: Ok(fresh),
        reply,
    });
    let answer = answer.await.unwrap().unwrap();
    let read_ms = answer["read_ms"].as_u64().unwrap();
    assert!(
        (250..60_000).contains(&read_ms),
        "a duration in ms, not a time of day: {read_ms}"
    );
    assert!(core.markets_refresh_asked.is_none() && !core.markets_refreshing);
    // the desk's own clocks still keep the time of the read
    assert!(core.markets_read_ms > 1_700_000_000_000);
}

// ---- 8. the diagnostics' sanitizer ----

#[derive(Deserialize)]
struct Vector {
    name: String,
    input: String,
    output: String,
}

/// The cases the Rust sanitizer and the page's (`ui/src/diagnostics.ts`) are both held to.
fn secret_vectors() -> Vec<Vector> {
    serde_json::from_str(include_str!("testdata/sanitize_vectors.json")).unwrap()
}

fn amount_vectors() -> Vec<Vector> {
    serde_json::from_str(include_str!("testdata/amount_vectors.json")).unwrap()
}

const ADDRESS: &str = "0xb8af63b8c34653a353b30c02b90a3c711bfbe12a";
const KEY: &str = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
const LINK_SECRET: &str = "5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8";
const BEARER: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-DEF_123";
const FILE_SECRET: &str = "Zm9vYmFyYmF6cXV4MTIzNDU2";

#[test]
fn the_sanitizer_holds_to_the_shared_vectors() {
    let vectors = secret_vectors();
    assert!(vectors.len() >= 17);
    for vector in &vectors {
        let out = sanitize(&vector.input);
        assert_eq!(out, vector.output, "{}", vector.name);
        assert_eq!(
            sanitize(&out),
            out,
            "twice changes nothing: {}",
            vector.name
        );
    }
}

#[test]
fn an_address_is_cut_out_of_an_error_text() {
    let text = format!("User or API Wallet {ADDRESS} does not exist.");
    let out = sanitize(&text);
    assert_eq!(out, "User or API Wallet 0x... does not exist.");
    // in upper case, in brackets, twice in a line, at the very end
    let upper = ADDRESS.to_uppercase().replace("0X", "0x");
    let out = sanitize(&format!("[{upper}] sent to ({ADDRESS}) and {ADDRESS}"));
    assert_eq!(out, "[0x...] sent to (0x...) and 0x...");
    assert!(!out.to_lowercase().contains(&ADDRESS[2..12]));
}

#[test]
fn a_private_key_is_cut_out_with_0x_and_without() {
    let with = sanitize(&format!("could not sign with 0x{KEY}: bad key"));
    assert_eq!(with, "could not sign with 0x...: bad key");
    let without = sanitize(&format!("could not sign with {KEY}: bad key"));
    assert_eq!(without, "could not sign with [redacted]: bad key");
    // upper case, quoted, as a JSON value, glued to other text
    for text in [
        format!("key=\"{}\"", KEY.to_uppercase()),
        format!("{{\"secret_key\":\"{KEY}\"}}"),
        format!("agent:{KEY};"),
        format!("{KEY}{KEY}"),
    ] {
        let out = sanitize(&text);
        assert!(
            !out.to_lowercase().contains(&KEY[..16]) && out.contains("[redacted]"),
            "{out}"
        );
    }
    // 63 hex digits are no key, and stay
    assert_eq!(sanitize(&KEY[1..]), &KEY[1..]);
}

#[test]
fn the_sign_in_secret_is_cut_out_of_any_url() {
    for (text, expected) in [
        (
            format!("open http://127.0.0.1:8787/?k={LINK_SECRET}"),
            "open http://127.0.0.1:8787/?k=[redacted]".to_string(),
        ),
        (
            format!("GET http://localhost:8912/ws?v=3&k={LINK_SECRET}&t=1 failed"),
            "GET http://localhost:8912/ws?v=3&k=[redacted]&t=1 failed".to_string(),
        ),
        (
            "see <a href=\"/?k=short-one\">link</a>".to_string(),
            "see <a href=\"/?k=[redacted]\">link</a>".to_string(),
        ),
        (
            "(https://desk.example/?k=abc.DEF~1) refused".to_string(),
            "(https://desk.example/?k=[redacted]) refused".to_string(),
        ),
    ] {
        assert_eq!(sanitize(&text), expected);
    }
    // another parameter that only ends in k is not it
    assert_eq!(sanitize("/x?risk=3&book=2"), "/x?risk=3&book=2");
}

#[test]
fn a_bearer_token_is_cut_out() {
    assert_eq!(
        sanitize(&format!("Authorization: Bearer {BEARER}")),
        "Authorization: Bearer [redacted]"
    );
    assert_eq!(
        sanitize(&format!("401 for BEARER\t{KEY} (expired)")),
        "401 for BEARER [redacted] (expired)"
    );
    assert_eq!(
        sanitize("the bearer of bad news"),
        "the bearer [redacted] bad news",
        "a word after it is taken for a token: the safe side"
    );
    assert_eq!(sanitize("forbearer abc"), "forbearer abc");
}

#[test]
fn the_contents_of_token_and_secret_files_are_cut_out() {
    for (text, expected) in [
        (
            format!("kerf-ext.token: {FILE_SECRET} could not be parsed"),
            "kerf-ext.token: [redacted] could not be parsed",
        ),
        (
            format!("kerf-mcp.token = '{FILE_SECRET}'"),
            "kerf-mcp.token = '[redacted]'",
        ),
        (
            format!("read kerf-ui-8787.secret \"{FILE_SECRET}\""),
            "read kerf-ui-8787.secret \"[redacted]\"",
        ),
        (
            format!("C:\\Users\\x\\kerf\\KERF-EXT.TOKEN={FILE_SECRET}"),
            "C:\\Users\\x\\kerf\\KERF-EXT.TOKEN=[redacted]",
        ),
    ] {
        assert_eq!(sanitize(&text), expected);
    }
    // the tokens KERF itself writes are 64 hex digits: cut out wherever they stand
    assert_eq!(
        sanitize(&format!("token {LINK_SECRET} was refused")),
        "token [redacted] was refused"
    );
    // a file's name alone, and a word like it, stay
    assert_eq!(
        sanitize("cannot open kerf-mcp.token (access denied)"),
        "cannot open kerf-mcp.token (access denied)"
    );
    assert_eq!(sanitize("a.tokenizer failed"), "a.tokenizer failed");
}

#[test]
fn amounts_are_masked_in_an_error_text() {
    let vectors = amount_vectors();
    assert!(vectors.len() >= 10);
    for vector in &vectors {
        let out = mask_amounts(&vector.input);
        assert_eq!(out, vector.output, "{}", vector.name);
        assert_eq!(
            mask_amounts(&out),
            out,
            "twice changes nothing: {}",
            vector.name
        );
    }
    assert_eq!(
        sanitize_error(&format!("need $512.40, {ADDRESS} has 498.17 USDC")),
        "need $#, 0x... has # USDC"
    );
}

/// A trace is of use only with its place: the column of a minified bundle (`:41:12873`), the
/// line of a Rust file, the port of the local desk and a version were masked as amounts.
#[test]
fn a_place_in_a_file_a_local_port_and_a_version_are_not_amounts() {
    let frame = "TypeError: e is not a function\n    at Yc (http://127.0.0.1:8787/assets/index-4821abcd.js:41:12873)";
    assert_eq!(sanitize_error(frame), frame);
    let panic = "KERF 1.2.2 panicked at crates/kerf/src/core.rs:9828:17 (ws://localhost:8787/ws)";
    assert_eq!(sanitize_error(panic), panic);
    // the neighbours stay masked: the same numbers away from a place, an amount after a place,
    // another host's port, and the secrets and amounts of the same line
    assert_eq!(
        sanitize_error(&format!(
            "{frame}: column 12873, need $512.40, have 498.17, oid 629200953415, {ADDRESS}, 10.0.0.5:8787, x.js:41:512.40"
        )),
        format!("{frame}: column #, need $#, have #, oid #, 0x..., #.#:#, x.js:41:#")
    );
}

/// Every number of a JSON view that reads as an amount: with a decimal part, or four digits and
/// more. Times in milliseconds are left out (the report prints the time of an error itself).
fn amounts_of(value: &Value, out: &mut Vec<String>) {
    let mut note = |text: String| {
        let digits = text.chars().filter(char::is_ascii_digit).count();
        let whole_ms = !text.contains('.') && digits >= 12;
        if (text.contains('.') || digits >= 4) && !whole_ms {
            out.push(text.trim_start_matches('-').to_string());
        }
    };
    match value {
        Value::Number(number) => note(number.to_string()),
        Value::String(text) if text.parse::<f64>().is_ok() => note(text.clone()),
        Value::Array(list) => list.iter().for_each(|item| amounts_of(item, out)),
        Value::Object(map) => map.values().for_each(|item| amounts_of(item, out)),
        _ => {}
    }
}

/// `number` stands in `text` as a number of its own (not inside a longer one).
fn holds_number(text: &str, number: &str) -> bool {
    let part_of_number = |c: char| c.is_ascii_digit() || c == '.';
    text.match_indices(number).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + number.len()..].chars().next();
        !before.is_some_and(part_of_number) && !after.is_some_and(|c| c.is_ascii_digit())
    })
}

/// The diagnostics of a desk with a balance, a position and a resting order, whose last errors
/// quote all of it and every kind of secret: the report carries the words of the errors and none
/// of the secrets, the addresses, or the numbers of the account.
#[test]
fn the_diagnostics_hold_no_secret_and_no_number_of_the_account() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.user = Some(Address::from_hex(ADDRESS).unwrap());
    // a position: a passive buy that a seller fills
    let chase = |usd: f64| ChaseParams {
        coin: coin.clone(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    };
    core.on_api(ApiRequest::ChaseStart(chase(517.31))).unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: px::from_f64(9.9).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 8)));
    // and an order that rests
    core.on_api(ApiRequest::ChaseStart(chase(263.77))).unwrap();
    pump(&mut core, &mut rx);
    core.balance = Some(hl_core::account::AccountBalance {
        collateral_usd: Some(48_213.57),
        available_usd: Some(31_877.19),
        perps_value_usd: Some(48_213.57),
        per_dex: vec![(String::new(), 48_213.57)],
        spot_usdc_available: Some(1_204.66),
        perps_available: Some(31_877.19),
        ..Default::default()
    });

    let mut numbers = Vec::new();
    amounts_of(&json!(core.positions_view()), &mut numbers);
    amounts_of(&json!(core.orders_view()), &mut numbers);
    amounts_of(&json!(core.balance), &mut numbers);
    numbers.sort();
    numbers.dedup();
    assert!(
        numbers.len() >= 8 && numbers.iter().any(|n| n == "48213.57"),
        "the test state has a balance, a position and an order: {numbers:?}"
    );
    assert!(!core.positions_view().is_empty() && !core.orders_view().is_empty());

    // the errors an exchange or an engine could word: they quote the state and every secret
    let quoted = numbers.join(" / ");
    core.log_exec(
        "chase#7",
        "place",
        &coin,
        format!("BUY 26.45 @ 9.97 Alo for {ADDRESS}"),
        format!(
            "rejected: Insufficient margin, need $512.40 and the account {ADDRESS} has $31,877.19 \
             (state: {quoted}); oid 629200953415"
        ),
        false,
        Timing::default(),
    );
    core.log_exec(
        "api",
        "auth",
        "",
        "sign-in".into(),
        format!(
            "refused http://127.0.0.1:8787/?k={LINK_SECRET} with Bearer {BEARER}; agent key {KEY} \
             and 0x{KEY}; kerf-ext.token: {FILE_SECRET}"
        ),
        false,
        Timing::default(),
    );

    let report = core.diagnostics(now_ms());
    // the words are there
    assert!(report.contains("last engine errors:"), "{report}");
    assert!(report.contains("rejected: Insufficient margin, need $# and the account 0x... has $#"));
    assert!(report.contains("?k=[redacted] with Bearer [redacted]; agent key [redacted] and 0x...; kerf-ext.token: [redacted]"), "{report}");
    // no secret and no address
    let lower = report.to_lowercase();
    for secret in [&ADDRESS[2..], KEY, LINK_SECRET, BEARER, FILE_SECRET] {
        assert!(
            !lower.contains(&secret.to_lowercase()),
            "{secret} in:\n{report}"
        );
    }
    assert!(!lower.contains(&ADDRESS[2..10]), "{report}");
    // no number of the balance, the position or the order
    for number in numbers.iter().map(String::as_str).chain([
        "31,877.19",
        "31877.19",
        "512.40",
        "629200953415",
        "26.45",
        "9.97",
        "517.31",
        "263.77",
    ]) {
        assert!(!holds_number(&report, number), "{number} in:\n{report}");
    }
}

// ---- 6. the live run of 2026-12-09: FLATTEN ALL before the account is read ----

use super::regression_tests::{account_update, critical, ioc_filled, iocs_out, position_view};
use super::v122::STARTING_UP;

/// A desk that has just gone LIVE: an account on Hyperliquid's own perps and one HIP-3 dex, and
/// no answer from the exchange about it yet. The core, its channel and a market of the dex.
fn just_live() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, String) {
    let (mut core, rx, _ui) = offline_core(8);
    core.universe.dexs = [("", "Hyperliquid", 0), ("xyz", "XYZ", 1)]
        .into_iter()
        .map(|(name, full_name, index)| hip3::DexInfo {
            name: name.into(),
            full_name: full_name.into(),
            deployer: None,
            index,
            loaded: true,
        })
        .collect();
    let coin = core
        .universe
        .markets
        .iter()
        .find(|m| m.dex == "xyz")
        .map(|m| m.coin.clone())
        .unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    core.exec_mode = ExecMode::Live;
    core.user = Some(Address([7; 20]));
    (core, rx, coin)
}

const BOTH_DEXS: [&str; 2] = ["", "xyz"];

fn logged(core: &Core, needle: &str) -> bool {
    core.exec_log.iter().any(|row| row.detail.contains(needle))
}

/// The fault of the live drill: a position was open on the exchange (0.0083 ETH, from before
/// the desk), the desk had just gone LIVE and had not read the account, FLATTEN ALL was pressed.
/// The first round found nothing, the next look was five seconds away, the press answered "0
/// engines, 0 orders" - and the desk was stopped before those five seconds were over. Now the
/// press says the account is not known, and the answer that shows the position is acted on when
/// it arrives.
#[test]
fn flatten_all_pressed_before_the_account_is_read_closes_what_the_first_answer_shows() {
    let (mut core, mut rx, coin) = just_live();
    let pressed = core
        .on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    assert_eq!(pressed["account_known"], false, "{pressed}");
    assert_eq!(pressed["positions_at_press"], json!([]));
    assert_eq!(pressed["unread_dexs"], json!(BOTH_DEXS));
    let t0 = core.flatten.as_ref().unwrap().started_ms;

    // the first round goes at once (nothing to cancel): nothing is known, nothing is sent
    core.flatten_tick(t0 + 1);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    let progress = core.flatten_progress(t0 + 2);
    assert_eq!(progress["settled"], false, "{progress}");
    assert_eq!(progress["account_read"], false);
    // what the press would answer if it had to answer now: not "taken", and not "flat"
    let mut answer = pressed.clone();
    crate::api::flatten_words(&mut answer, &progress, 2);
    assert_eq!(answer["state"], "unverified", "{answer}");
    assert!(answer["message"].as_str().unwrap().contains("UNKNOWN"));

    // Hyperliquid answers 300 ms after the press: a long of 20 was there all along
    core.handle(CoreMsg::Account(account_update(
        t0 + 300,
        vec![position_view(&coin, "20")],
        &BOTH_DEXS,
        true,
    )));
    assert_eq!(
        core.flatten_progress(now_ms() + 1)["settled"],
        false,
        "the look that follows the read has not been made yet"
    );
    // the very next tick closes it - one second after the press, not five
    core.flatten_tick(t0 + 1_000);
    let mut closes = iocs_out(&mut core, &mut rx);
    assert!(
        matches!(closes.as_slice(), [done] if done.coin == coin && done.detail.starts_with("SELL 20 ") && done.detail.ends_with("reduce-only")),
        "{:?}",
        closes.iter().map(|d| &d.detail).collect::<Vec<_>>()
    );
    let progress = core.flatten_progress(t0 + 1_001);
    assert_eq!(progress["settled"], true, "{progress}");
    assert_eq!(progress["closes"], json!([{ "coin": coin, "szi": "20" }]));
    let mut answer = pressed.clone();
    crate::api::flatten_words(&mut answer, &progress, 1_001);
    assert_eq!(answer["state"], "closing", "{answer}");
    assert_eq!(answer["refused_429"], 0, "{answer}");
    // (the same press while the exchange answers the close with HTTP 429: the answer says so)
    let mut limited = pressed.clone();
    let mut refused = progress.clone();
    refused["refused_429"] = json!(2);
    crate::api::flatten_words(&mut limited, &refused, 1_001);
    assert_eq!(
        (&limited["state"], &limited["refused_429"]),
        (&json!("closing"), &json!(2))
    );
    assert!(
        limited["message"].as_str().unwrap().ends_with("Hyperliquid answered HTTP 429 to 2 close(s) so far - the request limit of this IP address, shared by every program behind it: those orders never reached the book, and the close is sent again as the limit lets it through, for up to 60 s after the press"),
        "{limited}"
    );
    assert_eq!(answer["account_read"], true);
    assert_eq!(answer["closes"], json!([{ "coin": coin, "szi": "20" }]));
    assert!(answer["message"]
        .as_str()
        .unwrap()
        .contains(&format!("closing {coin} 20")));

    ioc_filled(&mut core, closes.remove(0), "20", "9.99");
    core.handle(CoreMsg::Account(account_update(
        t0 + 1_500,
        Vec::new(),
        &BOTH_DEXS,
        true,
    )));
    for at in [t0 + 2_000, t0 + 5_000] {
        core.flatten_tick(at);
        assert!(iocs_out(&mut core, &mut rx).is_empty(), "closed once");
    }
    assert!(core.flatten.is_none());
    let last = core.flat.last.clone().unwrap();
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1);
    let progress = core.flatten_progress(t0 + 5_001);
    assert_eq!(
        (progress["running"].clone(), progress["settled"].clone()),
        (json!(false), json!(true))
    );
}

/// The read sent with the press can fail (HTTP 429 on the day): the account is asked for again
/// two seconds after the press and every two seconds from then on - it used to be asked again
/// only once the run had no round left, five seconds in.
#[test]
fn flatten_all_asks_for_an_unread_account_again_from_the_press_on() {
    let (mut core, mut rx, _coin) = just_live();
    core.on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    let t0 = core.flatten.as_ref().unwrap().started_ms;
    let asked = |core: &Core| core.flatten.as_ref().unwrap().unread_asked_ms;
    for at in [t0 + 1, t0 + 1_999] {
        core.flatten_tick(at);
        assert_eq!(asked(&core), 0);
    }
    assert!(!logged(&core, "has not been read since the press"));
    core.flatten_tick(t0 + 2_000);
    assert_eq!(asked(&core), t0 + 2_000);
    assert!(logged(&core, "has not been read since the press"));
    core.flatten_tick(t0 + 3_999);
    assert_eq!(asked(&core), t0 + 2_000);
    core.flatten_tick(t0 + 4_000);
    assert_eq!(asked(&core), t0 + 4_000);
    assert!(iocs_out(&mut core, &mut rx).is_empty());
    assert!(core.flatten.is_some());
}

/// The words of the answer, case by case. `engines` and `orders` of the press count what was
/// cancelled and say nothing of positions: `state` and `message` do.
#[test]
fn the_answer_of_flatten_all_says_what_was_found() {
    let pressed = json!({ "engines": 0, "orders": 0, "pairs_closing": 0, "unread_dexs": [""] });
    let words = |progress: Value| {
        let mut answer = pressed.clone();
        crate::api::flatten_words(&mut answer, &progress, 120);
        answer
    };
    // read, nothing there
    let flat = words(
        json!({ "account_read": true, "unread_dexs": [], "closes": [], "positions": [], "rounds_sent": 0 }),
    );
    assert_eq!(flat["state"], "flat");
    assert_eq!(flat["unread_dexs"], json!([]));
    // read, a close sent
    let closing = words(
        json!({ "account_read": true, "unread_dexs": [], "closes": [{ "coin": "ETH", "szi": "0.0083" }], "positions": [{ "coin": "ETH", "szi": "0.0083" }], "rounds_sent": 1 }),
    );
    assert_eq!(closing["state"], "closing");
    assert!(closing["message"]
        .as_str()
        .unwrap()
        .contains("closing ETH 0.0083"));
    assert_eq!(
        closing["positions_open"],
        json!([{ "coin": "ETH", "szi": "0.0083" }])
    );
    // read, a position shown and nothing sent for it yet
    let open = words(
        json!({ "account_read": true, "unread_dexs": [], "closes": [], "positions": [{ "coin": "ETH", "szi": "-1" }], "rounds_sent": 0 }),
    );
    assert_eq!(open["state"], "positions_open");
    assert!(open["message"].as_str().unwrap().contains("ETH -1"));
    // not read: never flat, never a bare "taken"
    let unread = words(
        json!({ "account_read": false, "unread_dexs": ["", "xyz"], "closes": [], "positions": [], "rounds_sent": 0 }),
    );
    assert_eq!(unread["state"], "unverified");
    let message = unread["message"].as_str().unwrap();
    assert!(
        message.contains("UNKNOWN, not closed")
            && message.contains("Hyperliquid's own perps, the xyz dex"),
        "{message}"
    );
    // the core did not answer at all: the same, not a guess
    let silent = words(Value::Null);
    assert_eq!(silent["state"], "unverified");
    assert_eq!(silent["account_read"], false);
    assert_eq!(
        silent["unread_dexs"],
        json!([""]),
        "what the press said stays"
    );
    assert_eq!(silent["waited_ms"], 120);
}

// ---- 7. the live run of 2026-12-09: the start-up check and PAUSE BOTS ----

/// The start-up check as the tick makes it (the offline core never asks the exchange: the check
/// is made as on a desk that can).
fn check_now(core: &mut Core) {
    core.offline = false;
    core.startup_check(now_ms());
    core.offline = true;
}

fn startup_refusal(core: &mut Core, request: &ApiRequest) -> Option<String> {
    core.offline = false;
    let refusal = core.ext_startup_refusal(request);
    core.offline = true;
    refusal
}

fn account_answer(core: &mut Core, positions: Vec<PositionView>) {
    core.handle(CoreMsg::Account(account_update(
        now_ms(),
        positions,
        &BOTH_DEXS,
        true,
    )));
}

fn orders_answer(core: &mut Core, orders: Vec<OrderView>) {
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "test",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    });
}

fn resting(coin: &str, oid: u64, cloid: Option<Cloid>, t_ms: u64) -> OrderView {
    OrderView {
        oid,
        coin: coin.to_string(),
        is_buy: true,
        px: "9.9".into(),
        sz: "1".into(),
        orig_sz: "1".into(),
        owner: owner_of_cloid(cloid.map(|c| c.to_hex()).as_deref()),
        reduce_only: false,
        t_ms,
        trigger_px: None,
        tpsl: None,
        cloid,
    }
}

fn opens(coin: &str) -> ApiRequest {
    ApiRequest::ChaseStart(ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(50.0),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    })
}

fn api_on(core: &Core) {
    core.ext_flags
        .api_on
        .store(true, std::sync::atomic::Ordering::SeqCst);
}

/// The check is made on answers, not on a clock: until the positions of every dex and the open
/// orders have been read by this core it stays pending, says what it waits for, and the
/// automation API takes nothing new - with a code of its own. What closes is never held.
#[test]
fn the_start_up_check_waits_for_the_account_and_the_orders() {
    let (mut core, _rx, coin) = just_live();
    api_on(&core);
    check_now(&mut core);
    assert!(!core.startup_checked);
    let pending = core.startup.clone().unwrap();
    assert_eq!(pending["pending"], true, "{pending}");
    assert_eq!(
        pending["waiting_for"],
        json!([
            "the positions on Hyperliquid's own perps, the xyz dex",
            "the open orders"
        ])
    );
    // the page's banner reads `clean`: a pending check has none, so it shows nothing
    assert!(pending.get("clean").is_none());
    let refused = startup_refusal(&mut core, &opens(&coin)).unwrap();
    assert!(refused.starts_with(STARTING_UP), "{refused}");
    assert!(refused.contains("the open orders"), "{refused}");
    for closes in [
        ApiRequest::CancelAll,
        ApiRequest::FlattenAll { sell_spot: None },
    ] {
        assert!(startup_refusal(&mut core, &closes).is_none());
    }

    account_answer(&mut core, Vec::new());
    check_now(&mut core);
    assert!(!core.startup_checked, "the open orders are not known yet");
    assert_eq!(
        core.startup.as_ref().unwrap()["waiting_for"],
        json!(["the open orders"])
    );

    orders_answer(&mut core, Vec::new());
    check_now(&mut core);
    assert!(core.startup_checked);
    let done = core.startup.clone().unwrap();
    assert_eq!(done["clean"], true, "{done}");
    assert_eq!(done["bots_paused"], false);
    assert!(done.get("pending").is_none());
    assert!(startup_refusal(&mut core, &opens(&coin)).is_none());
    assert!(!core.ext_flags.is_paused());
    assert_eq!(core.ext_list(true)["startup"]["clean"], true);
    assert_eq!(core.ext_list(true)["pause"], Value::Null);
}

/// The fault of G.2: the check ran three seconds after the switch to LIVE on whatever the desk
/// listed, the run's own Smart Maker order was resting by then, the check took it for an order
/// "found on the exchange" and put the automation API on PAUSE BOTS: the order was pulled, the
/// intent stood in `paused`, and nothing said why. An order this session placed is not a find.
#[test]
fn the_start_up_check_does_not_take_the_sessions_own_order_for_a_find() {
    let (mut core, _rx, coin) = just_live();
    api_on(&core);
    account_answer(&mut core, Vec::new());
    orders_answer(&mut core, Vec::new());
    let own = hl_engines::make_cloid_tagged(5, 0, 1, core.cloid_tag);
    let placed = core.started_ms + 1_500;
    core.live_orders
        .insert(21, resting(&coin, 21, Some(own), placed));
    check_now(&mut core);
    assert!(core.startup_checked);
    let done = core.startup.clone().unwrap();
    assert_eq!(
        (done["orders"].clone(), done["clean"].clone()),
        (json!(0), json!(true)),
        "{done}"
    );
    assert!(
        !core.ext_flags.is_paused(),
        "the desk paused the bots over its own order"
    );
    assert!(!logged(&core, "START-UP CHECK"));
}

/// What the check does find - a position, another app's order, an order of an earlier process
/// that happened to draw the same tag - still pauses the bots, and now the pause says why:
/// in `GET /intents`, in the BOTS view of `/state`, and in the refusal of a new intent.
#[test]
fn a_start_up_check_that_finds_something_pauses_the_bots_and_says_why() {
    let (mut core, _rx, coin) = just_live();
    api_on(&core);
    account_answer(&mut core, vec![position_view(&coin, "20")]);
    orders_answer(&mut core, vec![resting(&coin, 31, None, 1)]);
    let same_tag = hl_engines::make_cloid_tagged(5, 0, 1, core.cloid_tag);
    let before = core.started_ms - 60_000;
    core.live_orders
        .insert(32, resting(&coin, 32, Some(same_tag), before));
    check_now(&mut core);
    let done = core.startup.clone().unwrap();
    assert_eq!(
        (
            done["positions"].clone(),
            done["orders"].clone(),
            done["clean"].clone(),
            done["bots_paused"].clone()
        ),
        (json!(1), json!(2), json!(false), json!(true)),
        "{done}"
    );
    assert!(core.ext_flags.is_paused());
    let note = core.ext_flags.pause_note().unwrap();
    assert_eq!(note.code, "startup_check");
    assert!(
        note.text
            .contains("1 position(s), 2 resting order(s) and 0 exchange stop(s)"),
        "{}",
        note.text
    );
    for view in [core.ext_list(true), core.ext_bots_view()] {
        assert_eq!(view["pause"]["reason"], "startup_check", "{view}");
        assert_eq!(view["pause"]["text"], note.text.as_str());
        assert_eq!(view["pause"]["since_ms"], note.since_ms);
    }
    let refused = core.ext_pause_refusal(&opens(&coin)).unwrap();
    assert!(refused.starts_with(intents_desk::BOTS_PAUSED), "{refused}");
    assert!(
        refused.contains("the start-up check found 1 position(s)"),
        "{refused}"
    );
    assert!(logged(&core, "Why: the start-up check found"));

    // RESUME BOTS: the reason goes with the hold
    let resumed = core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    assert_eq!(resumed["pause"], Value::Null);
    assert!(core.ext_flags.pause_note().is_none());
    assert_eq!(core.ext_list(true)["pause"], Value::Null);
}

/// Every way into PAUSE BOTS carries its reason, and a hold that is already on keeps the one it
/// has: asked for (the page, `POST /pause`), and the kill switch.
#[test]
fn a_pause_says_whether_it_was_asked_for_or_the_kill_switch() {
    let (mut core, _rx, _ui) = offline_core(4);
    api_on(&core);
    let asked = core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    assert_eq!(asked["pause"]["reason"], "requested", "{asked}");
    // CANCEL ALL while it is on: the hold keeps the reason it was given
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(core.ext_flags.pause_note().unwrap().code, "requested");
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    assert!(core.ext_flags.pause_note().is_none());
    assert_eq!(core.ext_flags.pause_view(), Value::Null);

    core.on_api(ApiRequest::CancelAll).unwrap();
    let note = core.ext_flags.pause_note().unwrap();
    assert_eq!(note.code, "kill_switch");
    assert!(
        note.text.starts_with("CANCEL ALL was pressed"),
        "{}",
        note.text
    );
    assert_eq!(core.ext_bots_view()["pause"]["reason"], "kill_switch");
}

/// (audit of 1.3.0, part 1) A hold a person set, by PAUSE BOTS or by CANCEL ALL, is there after a restart, with its
/// reason; RESUME BOTS ends it for good, and the desk's own hold at a start is made anew by the desk.
#[test]
fn a_pause_a_person_set_is_there_after_a_restart() {
    let dir = std::env::temp_dir().join(format!("kerf-pause-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let after_a_restart = || {
        let flags = ExtFlags::default();
        flags.keep_in(&dir);
        flags.pause_note()
    };
    let (mut core, _rx, _ui) = offline_core(4);
    api_on(&core);
    core.ext_flags.keep_in(&dir);
    assert!(!core.ext_flags.is_paused() && after_a_restart().is_none());

    core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    assert_eq!(after_a_restart(), core.ext_flags.pause_note());
    assert_eq!(after_a_restart().unwrap().code, "requested");
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    assert!(after_a_restart().is_none(), "RESUME BOTS ends it");

    core.on_api(ApiRequest::CancelAll).unwrap();
    let note = after_a_restart().expect("CANCEL ALL holds over a restart");
    assert!(note.code == "kill_switch" && note.text.starts_with("CANCEL ALL was pressed"));
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();

    // the desk's own hold is not a person's, until a person presses on it
    core.ext_pause_because("startup_check", "the account holds something".into(), 7);
    assert!(core.ext_flags.is_paused() && after_a_restart().is_none());
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert!(after_a_restart().is_some());

    // a file nobody can read holds the bots too
    std::fs::write(dir.join(crate::core::PAUSE_FILE), b"{").unwrap();
    assert_eq!(after_a_restart().unwrap().code, "requested");
    assert!(after_a_restart().is_some(), "and it is written again");
    let _ = std::fs::remove_dir_all(&dir);
}

/// (1.3.0) A hold on which CANCEL ALL or FLATTEN ALL was pressed is a person's to lift, not a token's, whatever reason
/// the hold carries, and it is read back so after a restart. A hold that was only asked for is the token's to lift.
#[test]
fn a_hold_the_kill_switch_was_pressed_on_is_a_persons_to_lift_after_a_restart_too() {
    let dir = std::env::temp_dir().join(format!("kerf-pause-kill-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let after_a_restart = || {
        let flags = ExtFlags::default();
        flags.keep_in(&dir);
        (
            flags.pause_note().map(|note| note.code),
            flags.held_by_kill(),
        )
    };
    let (mut core, _rx, _ui) = offline_core(4);
    api_on(&core);
    core.ext_flags.keep_in(&dir);

    // asked for: the token's to lift
    core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    assert_eq!(after_a_restart(), (Some("requested"), false));
    // the kill switch is pressed on it: the reason stays, the token does not lift it, here or after a restart
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(after_a_restart(), (Some("requested"), true));
    let refused = core.on_api(ApiRequest::ExtResumeByToken).unwrap_err();
    assert!(refused.starts_with("person_only: "), "{refused}");
    assert!(core.ext_flags.is_paused(), "the hold stays");
    // a person lifts it, and the next hold that is asked for is the token's to lift again
    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    assert_eq!(after_a_restart(), (None, false));
    core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    assert!(!core.ext_flags.held_by_kill());
    core.on_api(ApiRequest::ExtResumeByToken).unwrap();
    assert!(!core.ext_flags.is_paused());

    // the kill switch's own hold, as this KERF keeps it and as an earlier one kept it (nothing but its reason)
    core.on_api(ApiRequest::CancelAll).unwrap();
    assert_eq!(after_a_restart(), (Some("kill_switch"), true));
    fn without_kill(value: &mut Value) {
        if let Some(map) = value.as_object_mut() {
            map.remove("kill");
            map.values_mut().for_each(without_kill);
        }
    }
    let path = dir.join(crate::core::PAUSE_FILE);
    let mut old: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    without_kill(&mut old);
    assert!(!old.to_string().contains("\"kill\""), "{old}");
    std::fs::write(&path, old.to_string()).unwrap();
    assert_eq!(after_a_restart(), (Some("kill_switch"), true));

    // a file nobody can read: what set the hold is not known, so a person lifts it
    std::fs::write(&path, b"{").unwrap();
    assert_eq!(after_a_restart(), (Some("requested"), true));
    let _ = std::fs::remove_dir_all(&dir);
}

/// One error for a whole batch is every element's answer (Hyperliquid's "Error responses": a
/// payload refused at pre-validation gets ONE error, to be repeated `n` times). Anything else is
/// read by position, and one "resting" is never handed to a second order.
#[test]
fn one_error_for_a_whole_batch_is_every_orders_answer() {
    use hl_core::client::OrderStatus;
    let text = |status: Option<&OrderStatus>| match status {
        Some(OrderStatus::Error(message)) => message.clone(),
        Some(OrderStatus::Resting { oid }) => format!("resting {oid}"),
        Some(other) => format!("{other:?}"),
        None => "none".to_string(),
    };
    let words = |statuses: &[OrderStatus], n: usize| -> Vec<String> {
        super::v122::batch_statuses(statuses, n)
            .into_iter()
            .map(text)
            .collect()
    };
    let far = OrderStatus::Error("Order price too far from oracle".into());
    // the documented case: one error, four orders
    assert_eq!(
        words(std::slice::from_ref(&far), 4),
        vec!["Order price too far from oracle"; 4]
    );
    // a batch of one is not a "whole batch"
    assert_eq!(
        words(std::slice::from_ref(&far), 1),
        ["Order price too far from oracle"]
    );
    // one status per element: by position, a refusal among them stays where it is
    let mixed = [
        OrderStatus::Resting { oid: 7 },
        OrderStatus::Error("Insufficient margin to place order.".into()),
        OrderStatus::Resting { oid: 9 },
    ];
    assert_eq!(
        words(&mixed, 3),
        [
            "resting 7",
            "Insufficient margin to place order.",
            "resting 9"
        ]
    );
    // one "resting" for three orders is one order's: the others have no status (and are refused
    // with "unexpected status"), they are not given an order id that is not theirs
    assert_eq!(
        words(&[OrderStatus::Resting { oid: 7 }], 3),
        ["resting 7", "none", "none"]
    );
    // two errors for three orders is not the documented case either: by position
    assert_eq!(
        words(&[far.clone(), far.clone()], 3),
        [
            "Order price too far from oracle",
            "Order price too far from oracle",
            "none"
        ]
    );
    assert_eq!(words(&[], 2), ["none", "none"]);
}

/// A FLATTEN ALL whose closes the exchange answered with HTTP 429 and that ran out of time says
/// that, not "the book did not take it": the orders never reached the book, and FORCE FLATTEN (a
/// wider cap) would change nothing. The summary and the progress carry the count. A close that
/// comes back refused gives its round back once, however many of the round's closes were
/// refused - and not at all once a minute has passed since the press.
#[test]
fn a_flatten_all_refused_with_429_says_so_and_gives_the_round_back_once() {
    let (mut core, _rx, _ui) = offline_core(4);
    let (coin, other) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[1].coin.clone(),
    );
    let mid = core.mid_of(&coin).expect("the offline core has prices");
    let now = now_ms();
    let run = |core: &mut Core, started_ms: u64| {
        core.flatten = Some(Flatten {
            started_ms,
            sweeps: Vec::new(),
            held: HashSet::new(),
            looked_ms: now,
            closing: HashMap::from([(coin.clone(), now - 40), (other.clone(), now - 40)]),
            // one round, two markets
            unanswered: HashMap::from([
                (71, (coin.clone(), now - 40, 1)),
                (72, (other.clone(), now - 40, 1)),
            ]),
            sends: 1,
            refunded: 0,
            refused_429: 0,
            caps_bps: vec![300.0; 2],
            anchors: HashMap::new(),
            step: 1,
            reason: "FLATTEN ALL",
            first_done: true,
            flat_ms: None,
            dust: HashSet::new(),
            unread_asked_ms: 0,
            stale_from_ms: started_ms,
            found: Vec::new(),
        });
    };
    let refused = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    };

    // both closes of the round come back with HTTP 429: the round is given back once
    run(&mut core, now - 1_000);
    core.flatten_close_answered(71, &refused, now);
    core.flatten_close_answered(72, &refused, now);
    let flatten = core.flatten.as_ref().unwrap();
    assert_eq!(
        (flatten.step, flatten.refunded, flatten.refused_429),
        (0, 1, 2)
    );
    assert!(
        flatten.closing.is_empty(),
        "no market waits for a snapshot after a close that never happened: {:?}",
        flatten.closing
    );
    let said = critical(&core, "the exchange answered HTTP 429 to the close of");
    assert_eq!(said.len(), 1, "said once: {said:?}");
    assert!(
        said[0].contains("request limit of this IP address (1200 of weight a minute, shared by every program behind the address)"),
        "{said:?}"
    );
    assert_eq!(core.flatten_progress(now)["refused_429"], 2);

    // the rate guard's own refusal (its queue is full) gives the round back too, but it is not
    // the exchange's answer and is not counted as one
    run(&mut core, now - 1_000);
    let guard = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: format!("{RATE_GUARD}: backoff - retry in 900 ms"),
    };
    core.flatten_close_answered(71, &guard, now);
    let flatten = core.flatten.as_ref().unwrap();
    assert_eq!(
        (flatten.step, flatten.refunded, flatten.refused_429),
        (0, 1, 0)
    );

    // any other answer reached the exchange: the round stays spent
    run(&mut core, now - 1_000);
    core.flatten_close_answered(
        71,
        &ExecResult::rejected("Order could not immediately match against any resting orders."),
        now,
    );
    let flatten = core.flatten.as_ref().unwrap();
    assert_eq!(
        (flatten.step, flatten.refunded, flatten.refused_429),
        (1, 0, 0)
    );
    assert_eq!(flatten.closing.len(), 2);

    // a minute after the press nothing is given back any more: the rounds run out
    run(&mut core, now - 60_000);
    core.flatten_close_answered(71, &refused, now);
    let flatten = core.flatten.as_mut().unwrap();
    assert_eq!(
        (flatten.step, flatten.refunded, flatten.refused_429),
        (1, 0, 1)
    );
    // ...and the verdict of such a run names the refusals
    flatten.step = 2;
    flatten.refused_429 = 9;
    let size = px::from_f64(400.0 / mid);
    core.flatten_verdict(vec![(coin.clone(), size, true)], now);
    let residual = critical(&core, "RESIDUAL POSITION REMAINS after FLATTEN ALL");
    assert_eq!(residual.len(), 1, "{residual:?}");
    assert!(
        residual[0].contains("the exchange answered HTTP 429 to 9 of its closes")
            && residual[0].contains("those orders never reached the book")
            && residual[0].contains("press FLATTEN ALL again, or close it by hand"),
        "{residual:?}"
    );
    assert!(
        !residual[0].contains("the book did not take it") && !residual[0].contains("FORCE FLATTEN"),
        "{residual:?}"
    );
    let done = core.flatten.take().unwrap();
    core.flatten_finished(done, now);
    let last = core.flat.last.as_ref().unwrap();
    assert_eq!(
        (&last["state"], &last["refused_429"]),
        (&json!("residual"), &json!(9))
    );
}
