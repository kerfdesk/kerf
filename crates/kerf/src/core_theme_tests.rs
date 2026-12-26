// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The core's side of the theme file: what a tick does, what a page that starts gets, what a desk
//! that is off screen does, and who may ask (`core_theme.rs`).

use super::*;
use crate::theme::{path_in, THEME_FILE};

fn scratch(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-core-theme-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// An offline core that watches `dir`, and what it pushes to the pages.
fn core_in(
    dir: &std::path::Path,
) -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(4);
    core.theme = crate::theme::Watcher::new(dir.to_path_buf());
    (core, rx, ui)
}

fn put(dir: &std::path::Path, text: &str, stamp: u64) {
    let path = path_in(dir);
    std::fs::write(&path, text).unwrap();
    let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(2_000_000 + stamp))
        .unwrap();
}

/// What the pages were pushed since the last call, as JSON.
fn pushed(ui: &mut broadcast::Receiver<Arc<str>>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(text) = ui.try_recv() {
        out.push(serde_json::from_str::<Value>(&text).unwrap());
    }
    out
}

fn themes(messages: &[Value]) -> Vec<&Value> {
    messages.iter().filter(|m| m["t"] == "theme").collect()
}

#[test]
fn a_tick_looks_at_the_file_and_a_change_is_pushed_once() {
    let dir = scratch("tick");
    let (mut core, _rx, mut ui) = core_in(&dir);
    // the first look tells the pages what is shown, even a desk with no theme file
    core.theme_tick(0);
    let first = pushed(&mut ui);
    assert_eq!(themes(&first).len(), 1, "{first:?}");
    assert_eq!(first[0]["source"], "default");
    // nothing changes: nothing is pushed, a second later or ten
    core.theme_tick(500);
    core.theme_tick(1_000);
    core.theme_tick(11_000);
    assert!(themes(&pushed(&mut ui)).is_empty());
    // a saved file
    put(&dir, "name = \"A\"\n[colors]\nbid = \"#abc\"\n", 1);
    core.theme_tick(12_000);
    let saved = pushed(&mut ui);
    assert_eq!(themes(&saved).len(), 1, "{saved:?}");
    assert_eq!(saved[0]["theme"]["colors"]["bid"], "#aabbcc");
    assert_eq!(saved[0]["source"], "file");
    assert_eq!(saved[0]["file"], path_in(&dir).display().to_string());
    core.theme_tick(13_000);
    assert!(themes(&pushed(&mut ui)).is_empty(), "unchanged");
    // a value that fails: the rest applies and the problem goes out with it
    put(&dir, "[colors]\nbid = \"#abc\"\nask = \"red\"\n", 2);
    core.theme_tick(14_000);
    let edited = pushed(&mut ui);
    assert_eq!(edited[0]["problems"][0]["key"], "colors.ask");
    assert_eq!(edited[0]["problems"][0]["line"], 3);
    // the file goes away: the default look
    std::fs::remove_file(path_in(&dir)).unwrap();
    core.theme_tick(15_000);
    let gone = pushed(&mut ui);
    assert_eq!(gone[0]["source"], "default");
    assert_eq!(gone[0]["theme"], json!({}));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_page_that_starts_gets_the_theme_right_after_the_hello() {
    let dir = scratch("resync");
    put(&dir, "[colors]\nbid = \"#123456\"\n", 1);
    let (mut core, _rx, mut ui) = core_in(&dir);
    core.theme_tick(0);
    pushed(&mut ui);
    core.on_api(ApiRequest::Resync).unwrap();
    let messages = pushed(&mut ui);
    let kinds: Vec<&str> = messages
        .iter()
        .map(|m| m["t"].as_str().unwrap_or(""))
        .collect();
    let hello = kinds.iter().position(|k| *k == "hello").expect("a hello");
    assert_eq!(kinds[hello + 1], "theme", "{kinds:?}");
    assert_eq!(messages[hello + 1]["theme"]["colors"]["bid"], "#123456");
    assert_eq!(messages[hello + 1]["source"], "file");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_desk_that_is_off_screen_does_not_look_and_looks_at_once_when_it_comes_back() {
    let dir = scratch("muted");
    let (mut core, _rx, mut ui) = core_in(&dir);
    core.theme_tick(0);
    pushed(&mut ui);
    core.on_api(ApiRequest::MuteUi(true)).unwrap();
    put(&dir, "[colors]\nbid = \"#111\"\n", 1);
    core.theme_tick(5_000);
    core.theme_tick(10_000);
    assert!(
        pushed(&mut ui).is_empty(),
        "an off-screen desk does not look"
    );
    core.on_api(ApiRequest::MuteUi(false)).unwrap();
    core.theme_tick(10_001);
    let back = pushed(&mut ui);
    assert_eq!(themes(&back).len(), 1, "{back:?}");
    assert_eq!(back[0]["theme"]["colors"]["bid"], "#111111");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_desk_pages_reload_looks_now_and_answers_with_what_is_shown() {
    let dir = scratch("reload");
    let (mut core, _rx, mut ui) = core_in(&dir);
    core.theme_tick(0);
    pushed(&mut ui);
    put(&dir, "name = \"Now\"\n", 1);
    // a read does not look
    let view = core.on_api(ApiRequest::Theme(ThemeOp::View)).unwrap();
    assert_eq!(view["source"], "default");
    assert!(pushed(&mut ui).is_empty());
    // a reload does, and tells every page
    let view = core.on_api(ApiRequest::Theme(ThemeOp::Reload)).unwrap();
    assert_eq!(view["source"], "file");
    assert_eq!(view["theme"]["name"], "Now");
    assert_eq!(view["file"], path_in(&dir).display().to_string());
    let sent = pushed(&mut ui);
    assert_eq!(themes(&sent).len(), 1, "{sent:?}");
    assert_eq!(sent[0]["theme"]["name"], "Now");
    // the same again says nothing more
    core.on_api(ApiRequest::Theme(ThemeOp::Reload)).unwrap();
    assert!(themes(&pushed(&mut ui)).is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_extension_cannot_reach_the_theme() {
    let dir = scratch("ext");
    let (mut core, _rx, _ui) = core_in(&dir);
    for op in [ThemeOp::View, ThemeOp::Reload] {
        let answer = core.on_api(ApiRequest::Ext {
            label: "script".into(),
            cap_usd: 100.0,
            inner: Box::new(ApiRequest::Theme(op)),
            source: None,
        });
        let error = answer.expect_err("refused");
        assert!(error.contains("desk page's"), "{error}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// With a runtime, the look runs on a blocking thread and comes back as a message of its own; the
/// core's loop does no disk work for it.
#[tokio::test]
async fn with_a_runtime_the_look_comes_back_as_a_message() {
    let dir = scratch("async");
    put(&dir, "[colors]\nbid = \"#222\"\n", 1);
    let (mut core, mut rx, mut ui) = core_in(&dir);
    core.theme_tick(0);
    assert!(
        pushed(&mut ui).is_empty(),
        "nothing is pushed before the look is back"
    );
    let message = tokio::time::timeout(crate::test_timing::fuse_secs(10), rx.recv())
        .await
        .expect("the look comes back")
        .expect("the channel is open");
    assert!(matches!(message, CoreMsg::Theme(_)));
    core.handle(message);
    let sent = pushed(&mut ui);
    assert_eq!(themes(&sent).len(), 1, "{sent:?}");
    assert_eq!(sent[0]["theme"]["colors"]["bid"], "#222222");
    // a look that is out is not asked for twice
    core.theme_tick(500);
    assert!(rx.try_recv().is_err());
    let _ = std::fs::remove_dir_all(dir);
    let _ = THEME_FILE;
}
