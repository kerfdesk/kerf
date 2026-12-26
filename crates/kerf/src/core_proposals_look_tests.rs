// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Themes and layouts an agent proposes, on a PAPER core with no network behind it: what is refused
//! at the call (and makes no proposal), what waits, what applying writes, the kill switches, the
//! limits that count them, and what is kept apart from the orders' numbers. The queue's clock is
//! passed in (`ProposalOp::Clock`), never slept on.

use super::*;
use crate::layouts;
use crate::theme::{self, backup_in, path_in};
use std::path::{Path, PathBuf};

const AGENT: &str = "look-agent";

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-look-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A core whose config folder is `dir` (the theme is watched there, the layouts are saved there,
/// and the audit file is written there).
fn core_in(
    dir: &Path,
) -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(4);
    core.cfg.path = dir.join("kerf.toml");
    core.theme = theme::Watcher::new(dir.to_path_buf());
    (core, rx, ui)
}

fn origin(name: &str) -> Origin {
    Origin {
        source: ProposalSource::Mcp,
        name: name.into(),
    }
}

fn nord() -> Value {
    json!({
        "name": "Nord",
        "author": "an author",
        "colors": {
            "canvas": "#0E1117", "accent": "#88c0d0", "bid": "#a5bf8e",
            "ask": "#d48d92", "fg": "#e5e9f0", "elevated": "#2a303b", "fg-dim": "#123abc"
        },
        "chart": { "up": "#a5bf8e" },
        "shape": { "gap_px": 4 },
        "panels": { "opacity": 0.9 },
        "effects": { "animations": false }
    })
}

fn dusk() -> Value {
    json!({ "name": "Dusk", "colors": { "canvas": "#101018", "accent": "#c49bff" } })
}

fn layout() -> Value {
    json!({
        "v": 2,
        "tab": "smart",
        "workspace": {
            "root": { "type": "split", "dir": "row", "children": [
                { "type": "panel", "id": "p1" }, { "type": "panel", "id": "p2" }
            ] },
            "panels": { "p1": { "kind": "chart" }, "p2": { "kind": "order" } }
        }
    })
}

fn theme_params(agent: &str, theme: Value) -> LookParams {
    LookParams {
        origin: origin(agent),
        kind: LookKind::Theme,
        name: None,
        payload: theme,
        reason: "a calmer look for the evening".into(),
        ttl_s: Some(45),
    }
}

fn layout_params(agent: &str, title: Option<&str>, layout: Value) -> LookParams {
    LookParams {
        origin: origin(agent),
        kind: LookKind::Layout,
        name: title.map(str::to_string),
        payload: layout,
        reason: "the order panel beside the chart".into(),
        ttl_s: Some(45),
    }
}

fn propose(core: &mut Core, p: LookParams) -> Result<Value, String> {
    core.on_api(ApiRequest::McpProposal(McpProposalOp::ProposeLook(p)))
}

fn propose_theme(core: &mut Core, theme: Value) -> Result<Value, String> {
    propose(core, theme_params(AGENT, theme))
}

fn id_of(answer: &Value) -> String {
    answer["proposal_id"].as_str().unwrap().to_string()
}

fn apply(core: &mut Core, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::LookApply {
        id: id.to_string(),
        layout: None,
    }))
}

fn apply_layout(core: &mut Core, id: &str, name: &str, layout: Value) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::LookApply {
        id: id.to_string(),
        layout: Some((name.to_string(), layout)),
    }))
}

fn reject(core: &mut Core, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::Reject { id: id.into() }))
}

fn undo(core: &mut Core, id: &str) -> Result<Value, String> {
    core.on_api(ApiRequest::Proposal(ProposalOp::LookUndo { id: id.into() }))
}

fn mine(core: &mut Core, agent: &str) -> Vec<Value> {
    let answer = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Mine {
            origin: origin(agent),
            id: None,
            limit: 50,
        }))
        .unwrap();
    answer["proposals"].as_array().unwrap().clone()
}

fn row_of(core: &mut Core, agent: &str, id: &str) -> Value {
    mine(core, agent)
        .into_iter()
        .find(|row| row["id"] == id)
        .unwrap_or_else(|| panic!("no row {id}"))
}

fn waiting(core: &Core) -> usize {
    core.proposals.look_pending.len()
}

fn pushed(ui: &mut broadcast::Receiver<Arc<str>>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(text) = ui.try_recv() {
        out.push(serde_json::from_str::<Value>(&text).unwrap());
    }
    out
}

fn png() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend_from_slice(&[7u8; 40]);
    bytes
}

fn audit_rows(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// A proposal waits in a queue of its own kind: nothing is written, nothing is an order, and the
/// page's push carries a description of it and never the payload.
#[test]
fn a_theme_proposal_waits_and_writes_nothing() {
    let dir = scratch("waits");
    let (mut core, _rx, _ui) = core_in(&dir);
    let answer = propose_theme(&mut core, nord()).unwrap();
    assert_eq!(answer["status"], "pending");
    assert_eq!(answer["kind"], "theme");
    assert!(id_of(&answer).starts_with("th-"));
    assert!(answer["note"].as_str().unwrap().contains("not applied"));
    assert_eq!(waiting(&core), 1);
    assert!(core.proposals.pending.is_empty(), "it is not an order");
    assert!(!path_in(&dir).exists(), "the theme file is not written");
    let view = core.proposals_view(now_ms());
    let p = &view["looks"]["pending"][0];
    assert_eq!(p["kind"], "theme");
    assert_eq!(p["title"], "Nord");
    assert_eq!(p["client"], AGENT);
    assert_eq!(p["status"], "pending");
    assert_eq!(p["label"], format!("mcp:{AGENT}"));
    assert_eq!(p["reason"], "a calmer look for the evening");
    assert!(p.get("payload").is_none(), "the push is a description: {p}");
    // the swatches are the colours that tell most, in the validator's spelling
    assert_eq!(p["summary"]["swatches"][0]["token"], "canvas");
    assert_eq!(p["summary"]["swatches"][0]["color"], "#0e1117");
    assert_eq!(p["summary"]["colors"], 7);
    // the orders' own lists do not hold it
    assert_eq!(view["pending"], json!([]));
    assert_eq!(view["used"]["look_pending"], 1);
    assert_eq!(view["used"]["pending"], 0);
    // what the page reads to preview it
    let read = core
        .on_api(ApiRequest::Proposal(ProposalOp::LookRead {
            id: id_of(&answer),
        }))
        .unwrap();
    assert_eq!(read["payload"]["colors"]["canvas"], "#0e1117");
    assert_eq!(read["payload"]["name"], "Nord");
}

/// Refused at the call, with the validator's words, and nothing is made: no proposal, no file, no
/// refusal on an agent's record.
#[test]
fn a_refused_payload_makes_no_proposal() {
    let dir = scratch("refused");
    std::fs::write(dir.join("notes.png"), "this is text, not a picture").unwrap();
    std::fs::write(dir.join("wall.png"), png()).unwrap();
    let (mut core, _rx, _ui) = core_in(&dir);
    let mut huge = json!({ "name": "Big", "colors": {} });
    for i in 0..140 {
        huge["colors"][format!("token-{i}")] = json!("#123456");
    }
    let oversized = json!({ "name": "x".repeat(70_000) });
    let cases: Vec<(&str, Value, &str)> = vec![
        (
            "an unknown key",
            json!({ "colors": { "bid": "#fff" }, "mood": 1 }),
            "mood",
        ),
        (
            "an unknown key in a section",
            json!({ "shape": { "wobble": 3 } }),
            "shape.wobble",
        ),
        (
            "a colour that is not one",
            json!({ "colors": { "bid": "nope" } }),
            "colors.bid",
        ),
        (
            "a colour name in CSS words",
            json!({ "colors": { "bid": "rgb(0,0,0)" } }),
            "colors.bid",
        ),
        (
            "a number out of its range",
            json!({ "shape": { "gap_px": 99 } }),
            "shape.gap_px",
        ),
        (
            "a token name that is not one",
            json!({ "colors": { "Bid; x": "#fff" } }),
            "colors.Bid; x",
        ),
        (
            "more names than a section holds",
            huge,
            "a section holds at most 128 names",
        ),
        (
            "a theme larger than a theme file",
            oversized,
            "a theme is at most",
        ),
        (
            "a font name that is CSS",
            json!({ "fonts": { "numbers": { "family": "Inter, url(http://x/f.woff)" } } }),
            "fonts.numbers.family",
        ),
        (
            "a remote image",
            json!({ "background": { "image": "https://evil.example/wall.png" } }),
            "background.image",
        ),
        (
            "a protocol-relative image",
            json!({ "background": { "image": "//evil.example/wall.png" } }),
            "background.image",
        ),
        (
            "a path out of the folder",
            json!({ "background": { "image": "../secret.png" } }),
            "background.image",
        ),
        (
            "an absolute path",
            json!({ "background": { "image": "/etc/passwd" } }),
            "background.image",
        ),
        (
            "a drive path",
            json!({ "background": { "image": "C:\\Windows\\wall.png" } }),
            "background.image",
        ),
        (
            "a path into a folder",
            json!({ "background": { "image": "sub/wall.png" } }),
            "background.image",
        ),
        (
            "a file that is not an image",
            json!({ "background": { "image": "notes.png" } }),
            "background.image",
        ),
        (
            "an image that is not there",
            json!({ "background": { "image": "missing.png" } }),
            "background.image",
        ),
        (
            "a file that is not an image type",
            json!({ "background": { "image": "kerf.toml" } }),
            "background.image",
        ),
        (
            "a script as a name",
            json!({ "name": "<script>alert(1)</script>" }),
            "name is plain words",
        ),
        (
            "markup as an author",
            json!({ "name": "ok", "author": "<img src=x onerror=alert(1)>" }),
            "author is plain words",
        ),
    ];
    for (what, theme, key) in cases {
        let err = propose_theme(&mut core, theme).unwrap_err();
        assert!(
            err.starts_with("theme_invalid: ") || err.starts_with("bad_look: "),
            "{what}: {err}"
        );
        assert!(err.contains(key), "{what}: {err}");
    }
    // a theme that is not an object at all
    let err = propose_theme(&mut core, json!(["colors"])).unwrap_err();
    assert!(err.starts_with("theme_invalid: "), "{err}");
    // script-like words in the reason of an otherwise good theme
    let mut p = theme_params(AGENT, dusk());
    p.reason = "see <script>alert(1)</script>".into();
    let err = propose(&mut core, p).unwrap_err();
    assert!(err.starts_with("bad_look: reason is plain words"), "{err}");
    assert_eq!(waiting(&core), 0);
    assert!(core.proposals.look_finished.is_empty());
    assert!(core.proposals.refusals.is_empty(), "no refusal is counted");
    assert!(!path_in(&dir).exists());
    // the same theme without its fault is taken (the picture is a real one in the folder)
    let good = json!({ "name": "Wall", "background": { "image": "wall.png", "dim": 0.4 } });
    let made = propose_theme(&mut core, good).unwrap();
    assert_eq!(made["status"], "pending");
    assert_eq!(waiting(&core), 1);
}

/// What the theme file's validator says is what the proposal is refused with: the very words, with
/// the code `POST /api/theme` answers.
#[test]
fn the_refusal_is_the_theme_validators_own() {
    let dir = scratch("same");
    let (mut core, _rx, _ui) = core_in(&dir);
    for bad in [
        json!({ "colors": { "bid": "nope", "ask": "#fff" }, "shape": { "gap_px": 99 } }),
        json!({ "fonts": { "numbers": { "weight": 450 } } }),
        json!({ "background": { "image": "../secret.png" } }),
        json!({ "panels": { "opacity": 0.1 } }),
        json!({ "borders": { "gradient": ["#fff"] } }),
    ] {
        let problems = theme::validate(&dir, &bad).unwrap_err();
        let expected = format!("theme_invalid: {}", theme::problem_words(&problems));
        let err = propose_theme(&mut core, bad.clone()).unwrap_err();
        assert_eq!(err, expected, "{bad}");
        // and the file's own save refuses it the same way
        assert!(matches!(
            theme::save(&dir, &bad),
            Err(theme::SaveError::Invalid(_))
        ));
    }
    assert_eq!(waiting(&core), 0);
}

/// An unknown key is the one thing a file forgives (it is left out, with a warning): a proposal is
/// refused for it, so the agent hears what it got wrong.
#[test]
fn a_key_the_file_only_leaves_out_is_a_refusal_here() {
    let dir = scratch("strict");
    let (mut core, _rx, _ui) = core_in(&dir);
    let theme = json!({ "colors": { "bid": "#fff" }, "mood": "happy" });
    assert!(
        theme::validate(&dir, &theme).is_ok(),
        "a file takes it with a warning"
    );
    let err = propose_theme(&mut core, theme).unwrap_err();
    assert!(err.starts_with("theme_invalid: mood: "), "{err}");
    assert!(err.contains("only what the desk reads"), "{err}");
}

/// Applying is a person's route, and nothing else applies it: not the PAPER auto-confirm, not the
/// clock, not a confirm. The file written is the one Setup's save writes, the earlier file kept.
#[test]
fn a_person_applies_a_theme_and_it_is_written_as_setup_writes_it() {
    let dir = scratch("apply");
    let (mut core, _rx, mut ui) = core_in(&dir);
    // the person has a theme already
    theme::save(&dir, &dusk()).unwrap();
    let earlier = std::fs::read(path_in(&dir)).unwrap();
    // auto-confirm for PAPER orders is on, and it is PAPER
    core.proposals.settings.auto_confirm_paper = true;
    assert_eq!(core.exec_mode, ExecMode::Paper);
    let id = id_of(&propose_theme(&mut core, nord()).unwrap());
    assert_eq!(
        row_of(&mut core, AGENT, &id)["status"],
        "pending",
        "never auto-applied"
    );
    core.proposals_tick(now_ms());
    core.proposals_tick(now_ms() + 1_000);
    assert_eq!(waiting(&core), 1);
    assert_eq!(
        std::fs::read(path_in(&dir)).unwrap(),
        earlier,
        "still the old file"
    );
    // a confirm is for orders
    let err = core
        .on_api(ApiRequest::Proposal(ProposalOp::Confirm {
            id: id.clone(),
            double: true,
        }))
        .unwrap_err();
    assert!(err.starts_with("not_an_order: "), "{err}");
    assert_eq!(waiting(&core), 1);
    let _ = pushed(&mut ui);
    // the person applies it
    let done = apply(&mut core, &id).unwrap();
    assert_eq!(done["changed"], true);
    assert_eq!(done["backed_up"], true);
    assert_eq!(done["can_undo"], true);
    assert_eq!(done["proposal"]["status"], "applied");
    assert_eq!(done["proposal"]["decided_by"], "desk");
    // the bytes are the bytes of the save Setup uses, for the same theme
    let other = scratch("apply-setup");
    theme::save(&other, &nord()).unwrap();
    assert_eq!(
        std::fs::read(path_in(&dir)).unwrap(),
        std::fs::read(path_in(&other)).unwrap(),
        "the same bytes Setup would write"
    );
    assert_eq!(
        std::fs::read(backup_in(&dir)).unwrap(),
        earlier,
        "the earlier theme is the .bak"
    );
    // every page was told, with the new theme
    let told = pushed(&mut ui);
    let theme_msg = told
        .iter()
        .rev()
        .find(|m| m["t"] == "theme")
        .expect("a theme push");
    assert_eq!(theme_msg["theme"]["colors"]["accent"], "#88c0d0");
    // and the agent can read what became of it
    let row = row_of(&mut core, AGENT, &id);
    assert_eq!(row["status"], "applied");
    assert_eq!(row["decided_by"], "desk");
    assert_eq!(row["kind"], "theme");
    assert_eq!(waiting(&core), 0);
    // applying it again: it was decided already
    let err = apply(&mut core, &id).unwrap_err();
    assert!(err.starts_with("not_pending: "), "{err}");
}

/// One step back: the earlier theme returns, only while the file is still the one the proposal
/// wrote, and the proposed one is kept as the backup.
#[test]
fn undo_puts_the_earlier_theme_back_and_only_while_it_is_unchanged() {
    let dir = scratch("undo");
    let (mut core, _rx, mut ui) = core_in(&dir);
    theme::save(&dir, &dusk()).unwrap();
    let earlier = std::fs::read(path_in(&dir)).unwrap();
    let id = id_of(&propose_theme(&mut core, nord()).unwrap());
    apply(&mut core, &id).unwrap();
    let proposed = std::fs::read(path_in(&dir)).unwrap();
    assert_ne!(proposed, earlier);
    let _ = pushed(&mut ui);
    let back = undo(&mut core, &id).unwrap();
    assert_eq!(back["proposal"]["status"], "applied");
    assert_eq!(std::fs::read(path_in(&dir)).unwrap(), earlier);
    assert_eq!(std::fs::read(backup_in(&dir)).unwrap(), proposed);
    let told = pushed(&mut ui);
    assert!(told
        .iter()
        .any(|m| m["t"] == "theme" && m["theme"]["name"] == "Dusk"));
    assert_eq!(row_of(&mut core, AGENT, &id)["undone"], true);
    // not twice
    let err = undo(&mut core, &id).unwrap_err();
    assert!(err.starts_with("not_undoable: "), "{err}");
    // a theme the person changed after the apply is theirs
    let second = id_of(&propose_theme(&mut core, nord()).unwrap());
    apply(&mut core, &second).unwrap();
    std::fs::write(path_in(&dir), "name = \"By hand\"\n").unwrap();
    let err = undo(&mut core, &second).unwrap_err();
    assert!(err.starts_with("undo_refused: "), "{err}");
    assert!(err.contains("was changed"), "{err}");
    assert_eq!(
        std::fs::read_to_string(path_in(&dir)).unwrap(),
        "name = \"By hand\"\n"
    );
}

/// A theme applied on a desk with no theme file goes back to the default look; and the person who
/// already has this very theme is told nothing changed, with nothing to take back.
#[test]
fn undo_with_no_earlier_theme_and_a_theme_that_changes_nothing() {
    let dir = scratch("undo-none");
    let (mut core, _rx, _ui) = core_in(&dir);
    let id = id_of(&propose_theme(&mut core, nord()).unwrap());
    let done = apply(&mut core, &id).unwrap();
    assert_eq!(done["backed_up"], false);
    assert_eq!(done["can_undo"], true);
    assert!(path_in(&dir).exists());
    undo(&mut core, &id).unwrap();
    assert!(!path_in(&dir).exists(), "back to the default look");
    // the same theme twice: the second changes nothing
    let a = id_of(&propose_theme(&mut core, nord()).unwrap());
    apply(&mut core, &a).unwrap();
    let b = id_of(&propose_theme(&mut core, nord()).unwrap());
    let done = apply(&mut core, &b).unwrap();
    assert_eq!(done["changed"], false);
    assert_eq!(done["can_undo"], false);
    let err = undo(&mut core, &b).unwrap_err();
    assert!(err.starts_with("not_undoable: "), "{err}");
}

/// The desk's own checks are made again when a person applies: a picture that is gone since the
/// proposal was made refuses it, with the reason, and the agent reads it as `refused`.
#[test]
fn the_desk_checks_again_when_a_person_applies() {
    let dir = scratch("again");
    let wall = dir.join("wall.png");
    std::fs::write(&wall, png()).unwrap();
    let (mut core, _rx, _ui) = core_in(&dir);
    let id = id_of(
        &propose_theme(
            &mut core,
            json!({ "name": "Wall", "background": { "image": "wall.png" } }),
        )
        .unwrap(),
    );
    std::fs::remove_file(&wall).unwrap();
    let err = apply(&mut core, &id).unwrap_err();
    assert!(err.starts_with("not_applied: "), "{err}");
    assert!(err.contains("background.image"), "{err}");
    assert!(!path_in(&dir).exists());
    let row = row_of(&mut core, AGENT, &id);
    assert_eq!(row["status"], "refused");
    assert!(row["status_reason"]
        .as_str()
        .unwrap()
        .contains("background.image"));
}

/// A disk that does not answer says nothing about the theme: the proposal waits and Apply may be pressed again.
#[test]
fn a_disk_error_leaves_the_proposal_waiting() {
    let dir = scratch("disk");
    let (mut core, _rx, _ui) = core_in(&dir);
    let id = id_of(&propose_theme(&mut core, nord()).unwrap());
    // a folder where the theme file should be: reading it fails
    std::fs::create_dir(path_in(&dir)).unwrap();
    let err = apply(&mut core, &id).unwrap_err();
    assert!(err.starts_with("write_failed: "), "{err}");
    assert_eq!(waiting(&core), 1);
    assert_eq!(row_of(&mut core, AGENT, &id)["status"], "pending");
    std::fs::remove_dir(path_in(&dir)).unwrap();
    assert!(apply(&mut core, &id).is_ok());
    assert_eq!(row_of(&mut core, AGENT, &id)["status"], "applied");
}

#[test]
fn a_theme_is_rejected_with_the_orders_own_route() {
    let dir = scratch("reject");
    let (mut core, _rx, _ui) = core_in(&dir);
    let id = id_of(&propose_theme(&mut core, nord()).unwrap());
    let done = reject(&mut core, &id).unwrap();
    assert_eq!(done["status"], "rejected");
    assert_eq!(done["decided_by"], "desk");
    assert!(!path_in(&dir).exists());
    assert_eq!(row_of(&mut core, AGENT, &id)["status"], "rejected");
    let err = reject(&mut core, &id).unwrap_err();
    assert!(err.starts_with("not_pending: "), "{err}");
    let err = reject(&mut core, "th-00000000").unwrap_err();
    assert!(err.starts_with("not_found: "), "{err}");
}

/// A layout is saved as a NEW layout, never over another one, and without script code.
#[test]
fn a_layout_is_saved_as_a_new_one_and_never_over_another() {
    let dir = scratch("layout");
    let (mut core, _rx, _ui) = core_in(&dir);
    layouts::save(&dir, "Mine", json!({ "v": 1, "tab": "radar" }), 1).unwrap();
    let mut with_code = layout();
    with_code["charts"] = json!({ "layout": "2", "scripts": [[{ "name": "x", "code": "buy()" }]] });
    let answer = propose(&mut core, layout_params(AGENT, Some("Beside"), with_code)).unwrap();
    let id = id_of(&answer);
    assert!(id.starts_with("ly-"));
    assert_eq!(answer["kind"], "layout");
    let view = core.proposals_view(now_ms());
    let p = &view["looks"]["pending"][0];
    assert_eq!(p["title"], "Beside");
    assert_eq!(p["summary"]["panels"], json!(["chart", "order"]));
    // what the page reads has no script code
    let read = core
        .on_api(ApiRequest::Proposal(ProposalOp::LookRead {
            id: id.clone(),
        }))
        .unwrap();
    assert!(read["payload"]["charts"].get("scripts").is_none(), "{read}");
    // a layout without the name and the layout the page read is not applied
    let err = apply(&mut core, &id).unwrap_err();
    assert!(err.starts_with("bad_request: "), "{err}");
    // a name that is taken: refused, and the proposal waits on
    let err = apply_layout(&mut core, &id, "mine", layout()).unwrap_err();
    assert!(err.starts_with("name_taken: "), "{err}");
    assert_eq!(waiting(&core), 1);
    // the person's own layout is as it was
    let (saved, _) = layouts::load(&dir);
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].layout["tab"], "radar");
    // under a name of its own
    let done = apply_layout(&mut core, &id, "look-agent: Beside", layout()).unwrap();
    assert_eq!(done["saved_as"], "look-agent: Beside");
    assert_eq!(done["proposal"]["status"], "applied");
    let (saved, _) = layouts::load(&dir);
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].name, "Mine");
    assert_eq!(
        saved[0].layout["tab"], "radar",
        "the current one is not overwritten"
    );
    assert_eq!(saved[1].name, "look-agent: Beside");
    assert_eq!(saved[1].layout["v"], 2);
    let row = row_of(&mut core, AGENT, &id);
    assert_eq!(row["status"], "applied");
    assert_eq!(row["saved_as"], "look-agent: Beside");
    // a layout is not a theme: no file was written
    assert!(!path_in(&dir).exists());
    let err = undo(&mut core, &id).unwrap_err();
    assert!(err.starts_with("not_undoable: "), "{err}");
}

/// The layout is refused at the call for what the page's import refuses; the cases both sides must
/// agree on are in `testdata/layout_proposal_cases.json` (the page's test runs them too).
#[test]
fn a_layout_the_import_would_refuse_makes_no_proposal() {
    let dir = scratch("layout-refused");
    let (mut core, _rx, _ui) = core_in(&dir);
    for (what, name, bad, reason) in [
        (
            "no version",
            Some("x"),
            json!({ "tab": "smart" }),
            "this layout has no version",
        ),
        ("a newer format", Some("x"), json!({ "v": 3 }), "newer KERF"),
        (
            "a name of controls",
            Some("a\nb"),
            json!({ "v": 1 }),
            "a layout's name has no control characters",
        ),
        (
            "a name too long",
            Some(&"n".repeat(41)[..]),
            json!({ "v": 1 }),
            "at most 40 characters",
        ),
        (
            "a layout that is a list",
            Some("x"),
            json!([1]),
            "it holds no layout object",
        ),
        (
            "more than the layout limit",
            Some("x"),
            json!({ "v": 1, "blob": "x".repeat(layouts::MAX_LAYOUT_BYTES) }),
            "a layout holds at most",
        ),
        (
            "a script as the title",
            Some("<script>alert(1)</script>"),
            json!({ "v": 1 }),
            "name is plain words",
        ),
    ] {
        let payload = bad.clone();
        let err = propose(&mut core, layout_params(AGENT, name, payload)).unwrap_err();
        assert!(err.starts_with("bad_look: "), "{what}: {err}");
        assert!(err.contains(reason), "{what}: {err}");
    }
    // a workspace of more than 120 parts, and one that nests too deep
    let mut children = Vec::new();
    for i in 0..125 {
        children.push(json!({ "type": "panel", "id": format!("p{i}") }));
    }
    let wide =
        json!({ "v": 2, "workspace": { "root": { "type": "split", "children": children } } });
    let err = propose(&mut core, layout_params(AGENT, Some("x"), wide)).unwrap_err();
    assert!(err.contains("more than 120 parts"), "{err}");
    let mut deep = json!({ "type": "panel", "id": "leaf" });
    for _ in 0..12 {
        deep = json!({ "type": "split", "children": [deep] });
    }
    let err = propose(
        &mut core,
        layout_params(
            AGENT,
            Some("x"),
            json!({ "v": 2, "workspace": { "root": deep } }),
        ),
    )
    .unwrap_err();
    assert!(err.contains("nests deeper than 10 levels"), "{err}");
    assert_eq!(waiting(&core), 0);
    assert!(core.proposals.refusals.is_empty());
    // and a layout of a version 1 page, with no title, is taken (the title comes from the reason)
    let made = propose(
        &mut core,
        layout_params(AGENT, None, json!({ "v": 1, "tab": "pairs" })),
    )
    .unwrap();
    assert_eq!(made["title"], "the order panel beside the cha");
}

/// A look proposal is not an order: the dollar limits, the hourly sum and the Agent Scorecard see
/// nothing of it, however many are made, applied or rejected.
#[test]
fn the_dollar_counters_and_the_scorecard_do_not_move() {
    let dir = scratch("counters");
    let (mut core, _rx, _ui) = core_in(&dir);
    let before_hour = core.proposals.hour_usd(now_ms());
    let before_card = core
        .agent_scorecard_of(&origin(AGENT), "all", None, now_ms())
        .unwrap();
    let t = id_of(&propose_theme(&mut core, nord()).unwrap());
    let l = id_of(&propose(&mut core, layout_params(AGENT, Some("L"), layout())).unwrap());
    let view = core.proposals_view(now_ms());
    assert_eq!(view["used"]["hour_usd"], 0.0);
    assert_eq!(core.proposals.hour_usd(now_ms()), before_hour);
    apply(&mut core, &t).unwrap();
    reject(&mut core, &l).unwrap();
    assert_eq!(core.proposals.hour_usd(now_ms()), before_hour);
    assert_eq!(core.proposals_view(now_ms())["used"]["hour_usd"], 0.0);
    let after_card = core
        .agent_scorecard_of(&origin(AGENT), "all", None, now_ms())
        .unwrap();
    assert_eq!(after_card["rows"], before_card["rows"]);
    assert_eq!(
        after_card["rows"],
        json!([]),
        "no row at all: nothing was traded"
    );
    assert!(core.proposals.finished.is_empty(), "no finished order");
    assert!(core.proposals.refusals.is_empty());
    // the full view of the scorecard of every agent is empty too
    let all = core
        .on_api(ApiRequest::Proposal(ProposalOp::Scorecard {
            range: "all".into(),
            mode: None,
        }))
        .unwrap();
    assert_eq!(all["rows"], json!([]));
}

/// They count toward the queue's length (orders and looks share the limit), one waiting of each
/// kind; the dollar limits are the orders' alone.
#[test]
fn they_count_toward_the_queue_and_one_waits_of_each_kind() {
    let dir = scratch("limits");
    let (mut core, _rx, _ui) = core_in(&dir);
    core.proposals.settings.max_pending = 2;
    propose_theme(&mut core, nord()).unwrap();
    // one theme waits
    let err = propose_theme(&mut core, dusk()).unwrap_err();
    assert!(err.starts_with("limit_one_per_kind: "), "{err}");
    // and an agent names itself: under another name it has no second one (the audit of 23.12)
    let renamed = propose(&mut core, theme_params("other-agent", dusk()));
    println!("PPV_REACHED a theme under another name: {renamed:?}");
    let err = renamed.expect_err("a second theme under another name");
    assert!(err.starts_with("limit_one_per_kind: "), "{err}");
    assert!(
        err.contains("an agent already has") && !err.contains(AGENT),
        "{err}"
    );
    // one waits, and with a limit of one the other kind is refused by the queue's length
    core.proposals.settings.max_pending = 1;
    let err = propose(&mut core, layout_params("other-agent", Some("L"), layout())).unwrap_err();
    assert!(err.starts_with("limit_pending: "), "{err}");
    assert!(err.contains("1 proposals are waiting"), "{err}");
    // another kind is another proposal
    core.proposals.settings.max_pending = 2;
    propose(&mut core, layout_params(AGENT, Some("L"), layout())).unwrap();
    assert_eq!(waiting(&core), 2);
    // an order is held to the same length
    let coin = core
        .universe
        .markets
        .iter()
        .find(|m| !m.is_hip3)
        .map(|m| m.coin.clone())
        .unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 0)));
    let err = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
            ProposeParams {
                origin: origin("an-order-agent"),
                coin,
                is_buy: true,
                size_usd: 20.0,
                method: ProposalMethod::SmartMaker,
                limit_px: None,
                stop_px: None,
                reason: "x".into(),
                ttl_s: Some(45),
                urgency: None,
            },
        )))
        .unwrap_err();
    assert!(err.starts_with("limit_pending: "), "{err}");
    // a refusal here is nobody's trading record
    assert!(core.proposals.refusals.len() <= 1);
}

/// PAUSE BOTS, CANCEL ALL and FLATTEN ALL clear them like the rest, and say which.
#[test]
fn the_kill_switches_clear_them() {
    for action in ["PAUSE BOTS", "CANCEL ALL", "FLATTEN ALL"] {
        let dir = scratch("kill");
        let (mut core, _rx, _ui) = core_in(&dir);
        let t = id_of(&propose_theme(&mut core, nord()).unwrap());
        let l = id_of(&propose(&mut core, layout_params(AGENT, Some("L"), layout())).unwrap());
        match action {
            "PAUSE BOTS" => {
                core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
                core.proposals_tick(now_ms());
            }
            "CANCEL ALL" => {
                core.on_api(ApiRequest::CancelAll).unwrap();
            }
            _ => {
                core.on_api(ApiRequest::FlattenAll {
                    sell_spot: Some(false),
                })
                .unwrap();
            }
        }
        assert_eq!(waiting(&core), 0, "{action}");
        for id in [&t, &l] {
            let row = row_of(&mut core, AGENT, id);
            assert_eq!(row["status"], "cancelled", "{action}");
            assert!(
                row["status_reason"].as_str().unwrap().contains(action),
                "{action}: {row}"
            );
        }
        assert!(!path_in(&dir).exists(), "{action}: nothing was applied");
        // while PAUSE BOTS holds, no look proposal is taken
        core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
        let err = propose_theme(&mut core, nord()).unwrap_err();
        assert!(err.starts_with("bots_paused: "), "{action}: {err}");
    }
}

#[test]
fn the_time_to_live_is_the_orders_own() {
    let dir = scratch("ttl");
    let (mut core, _rx, _ui) = core_in(&dir);
    let mut p = theme_params(AGENT, nord());
    p.ttl_s = Some(5);
    let answer = propose(&mut core, p).unwrap();
    let id = id_of(&answer);
    assert!(answer["expires_in_s"].as_u64().unwrap() <= 5);
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(6_000)))
        .unwrap();
    core.proposals_tick(now_ms());
    assert_eq!(waiting(&core), 0);
    let row = row_of(&mut core, AGENT, &id);
    assert_eq!(row["status"], "expired");
    assert!(row["status_reason"]
        .as_str()
        .unwrap()
        .contains("not decided within 5 s"));
    // a person applying after the time is told so, and nothing is written
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(0)))
        .unwrap();
    let late = id_of(&propose(&mut core, theme_params(AGENT, nord())).unwrap());
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(60_000)))
        .unwrap();
    let err = apply(&mut core, &late).unwrap_err();
    assert!(err.starts_with("expired: "), "{err}");
    assert!(!path_in(&dir).exists());
    assert_eq!(row_of(&mut core, AGENT, &late)["status"], "expired");
    // the default is the desk's own, and the time is held to 5..300
    core.on_api(ApiRequest::Proposal(ProposalOp::Clock(0)))
        .unwrap();
    let mut long = theme_params("another", nord());
    long.ttl_s = Some(9_000);
    let answer = propose(&mut core, long).unwrap();
    assert!(answer["expires_in_s"].as_u64().unwrap() <= MAX_TTL_S);
    // (one theme waits at a time, whatever the agent calls itself: a person decides this one first)
    reject(&mut core, &id_of(&answer)).unwrap();
    let mut default = theme_params("a-third", nord());
    default.ttl_s = None;
    let answer = propose(&mut core, default).unwrap();
    assert!(answer["expires_in_s"].as_u64().unwrap() <= DEFAULT_TTL_S);
}

/// The execution log and the audit file say who proposed and who applied, and say it for an agent
/// that named itself: as that name, with the tool that made it.
#[test]
fn the_log_and_the_audit_say_who_proposed_and_who_applied() {
    let dir = scratch("log");
    let (mut core, _rx, _ui) = core_in(&dir);
    let t = id_of(&propose_theme(&mut core, nord()).unwrap());
    let l = id_of(&propose(&mut core, layout_params(AGENT, Some("L"), layout())).unwrap());
    apply(&mut core, &t).unwrap();
    reject(&mut core, &l).unwrap();
    undo(&mut core, &t).unwrap();
    let log: Vec<String> = core
        .exec_log
        .iter()
        .filter(|e| e.kind == "proposal")
        .map(|e| e.detail.clone())
        .collect();
    let has = |needle: &str| log.iter().any(|line| line.contains(needle));
    assert!(
        has(&format!(
            "theme proposal {t} \"Nord\" (by mcp:{AGENT}): waiting for a person"
        )),
        "{log:?}"
    );
    assert!(has("applied by the person at the desk (desk)"), "{log:?}");
    assert!(
        has("the earlier theme kept") || has("taken back"),
        "{log:?}"
    );
    assert!(
        has(&format!(
            "layout proposal {l} \"L\" (by mcp:{AGENT}): rejected at the desk"
        )),
        "{log:?}"
    );
    let rows = audit_rows(&dir);
    let line = |event: &str, id: &str| {
        rows.iter()
            .find(|r| {
                r["method"] == format!("proposal/{event}")
                    && r["args"].as_str().unwrap().contains(id)
            })
            .cloned()
            .unwrap_or_else(|| panic!("no {event} line of {id}: {rows:?}"))
    };
    let created = line("created", &t);
    assert_eq!(created["client"], AGENT);
    assert_eq!(created["tool"], "propose_theme");
    let applied = line("applied", &t);
    assert_eq!(applied["transport"], "desk");
    assert_eq!(
        applied["client"], AGENT,
        "the proposer's name, the person's route"
    );
    assert_eq!(line("rejected", &l)["tool"], "propose_layout");
    assert_eq!(line("undone", &t)["transport"], "desk");
    // no payload, no path, no secret in a line
    let text = std::fs::read_to_string(dir.join(crate::mcp::AUDIT_FILE)).unwrap();
    assert!(!text.contains("#0e1117") && !text.contains("?k=") && !text.contains("Bearer"));
}

/// Decided look proposals are kept (as a small record: never the payload) and read back; one that
/// waited when a desk died is finished as cancelled by the next start and never applied.
#[test]
fn what_was_decided_is_kept_and_a_leftover_is_cancelled_at_the_next_start() {
    let dir = scratch("files");
    let (mut core, _rx, _ui) = core_in(&dir);
    core.proposals = ProposalDesk::open(dir.clone());
    let t = id_of(&propose_theme(&mut core, nord()).unwrap());
    let l = id_of(&propose(&mut core, layout_params(AGENT, Some("L"), layout())).unwrap());
    // the pending file holds what waits, without the payloads
    let pending: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with(PENDING_PREFIX)
        })
        .collect();
    assert_eq!(pending.len(), 1);
    let text = std::fs::read_to_string(&pending[0]).unwrap();
    assert!(text.contains(&t) && text.contains(&l));
    assert!(
        !text.contains("#123abc") && !text.contains("\"p1\""),
        "no payload on disk: {text}"
    );
    apply(&mut core, &t).unwrap();
    core.proposals_stop(now_ms());
    let log = std::fs::read_to_string(dir.join(PROPOSALS_LOG_FILE)).unwrap();
    assert!(log.contains(&t) && log.contains("\"applied\""), "{log}");
    assert!(!log.contains("#123abc"), "no payload on disk: {log}");
    // a later start reads them back
    let reopened = ProposalDesk::open(dir.clone());
    let kinds: Vec<(&str, LookStatus)> = reopened
        .look_finished
        .iter()
        .map(|p| (p.id.as_str(), p.status))
        .collect();
    assert!(
        kinds.contains(&(t.as_str(), LookStatus::Applied)),
        "{kinds:?}"
    );
    assert!(
        kinds.contains(&(l.as_str(), LookStatus::Cancelled)),
        "{kinds:?}"
    );
    // a desk that died with one waiting
    let (mut dying, _rx2, _ui2) = core_in(&dir);
    dying.proposals = ProposalDesk::open_in(
        dir.clone(),
        ProcessId {
            pid: 1,
            started_ms: 1,
        },
    );
    let waiting_id = id_of(&propose_theme(&mut dying, dusk()).unwrap());
    drop(dying);
    let (mut next, _rx3, _ui3) = core_in(&dir);
    next.proposals = ProposalDesk::open(dir.clone());
    assert_eq!(next.proposals.look_orphans.len(), 1);
    next.proposals_recover(now_ms());
    let row = next
        .proposals
        .look_finished
        .iter()
        .find(|p| p.id == waiting_id)
        .expect("finished at the start");
    assert_eq!(row.status, LookStatus::Cancelled);
    assert_eq!(row.status_reason.as_deref(), Some(ORPHAN_REASON));
    assert!(
        !std::fs::read_to_string(path_in(&dir))
            .unwrap()
            .contains("Dusk"),
        "a leftover is never applied"
    );
}

/// What an agent reads of the status of its own is its own: another agent's proposals are not in
/// its list, and the order rows say what they are.
#[test]
fn an_agent_reads_only_its_own_rows_and_each_says_its_kind() {
    let dir = scratch("mine");
    let (mut core, _rx, _ui) = core_in(&dir);
    let a = id_of(&propose_theme(&mut core, nord()).unwrap());
    // (another agent's proposal is of another kind: one theme waits at a time, whatever the agent calls itself)
    let b = id_of(
        &propose(
            &mut core,
            layout_params("someone-else", Some("L"), layout()),
        )
        .unwrap(),
    );
    assert_eq!(waiting(&core), 2);
    let theirs = mine(&mut core, "someone-else");
    assert_eq!(theirs.len(), 1);
    assert_eq!(theirs[0]["id"], b.as_str());
    assert_eq!(theirs[0]["kind"], "layout");
    let rows = mine(&mut core, AGENT);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], a.as_str());
    assert_eq!(rows[0]["kind"], "theme");
    assert_eq!(rows[0]["status"], "pending");
    assert!(rows[0]["expires_in_s"].as_u64().is_some());
    let one = core
        .on_api(ApiRequest::McpProposal(McpProposalOp::Mine {
            origin: origin("someone-else"),
            id: Some(a.clone()),
            limit: 5,
        }))
        .unwrap();
    assert_eq!(one["proposals"], json!([]), "not another agent's");
}
