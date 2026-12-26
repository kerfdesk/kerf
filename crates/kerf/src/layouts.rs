// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Named desk layouts: which tab is open, the charts and their markets, the panels and their
//! sizes, as the page describes them. They are kept next to the config (`kerf-layouts.json`), so
//! the desk's own window, a browser and a pop-out share them. The desk stores what the page sends
//! without reading it, within the limits below.

use crate::schema::{read_json, write_json, Loaded};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

pub const LAYOUTS_FILE: &str = "kerf-layouts.json";
/// The version of the file's format.
pub const LAYOUTS: u32 = 1;
/// The largest layout, as JSON text (a workspace of many panels with its charts and scripts).
pub const MAX_LAYOUT_BYTES: usize = 128 * 1024;
/// There is no limit on how many layouts are saved; the file as a whole stays under this.
pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_NAME_CHARS: usize = 40;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedLayout {
    pub name: String,
    /// what the page sent, an object
    pub layout: Value,
    pub saved_ms: u64,
}

/// One writer at a time: two saves at once must not both read the old file.
static WRITING: Mutex<()> = Mutex::new(());

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join(LAYOUTS_FILE)
}

/// The saved layouts, oldest first. A damaged file is set aside and `note` says so.
pub fn load(dir: &Path) -> (Vec<SavedLayout>, Option<String>) {
    match read_json::<Vec<SavedLayout>>(&path_in(dir), LAYOUTS, |_, data| Ok(data)) {
        Loaded::Missing => (Vec::new(), None),
        Loaded::Read(layouts) => (layouts, None),
        Loaded::SetAside(why) => (Vec::new(), Some(why)),
    }
}

/// Saves `layout` under `name`, replacing a layout of the same name (letter case aside).
pub fn save(
    dir: &Path,
    name: &str,
    layout: Value,
    now_ms: u64,
) -> Result<Vec<SavedLayout>, String> {
    store(dir, name, layout, now_ms, true)
}

/// Saves `layout` under `name` as a layout of its own: a layout that already has the name (letter
/// case aside) is refused, never replaced. What an agent's proposal becomes when a person applies
/// it. The rest is [`save`]'s: the same name rules, the same limits, the same file.
pub fn save_new(
    dir: &Path,
    name: &str,
    layout: Value,
    now_ms: u64,
) -> Result<Vec<SavedLayout>, String> {
    store(dir, name, layout, now_ms, false)
}

fn store(
    dir: &Path,
    name: &str,
    layout: Value,
    now_ms: u64,
    replace: bool,
) -> Result<Vec<SavedLayout>, String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(format!("a layout's name is 1-{MAX_NAME_CHARS} characters"));
    }
    if !layout.is_object() {
        return Err("a layout is a JSON object".into());
    }
    let size = layout.to_string().len();
    if size > MAX_LAYOUT_BYTES {
        return Err(format!(
            "this layout is {size} bytes; a layout holds at most {MAX_LAYOUT_BYTES}"
        ));
    }
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let (mut layouts, _) = load(dir);
    let saved = SavedLayout {
        name: name.to_string(),
        layout,
        saved_ms: now_ms,
    };
    match layouts
        .iter()
        .position(|l| l.name.eq_ignore_ascii_case(name))
    {
        Some(_) if !replace => return Err(format!("a layout is already called {name:?}")),
        Some(at) => layouts[at] = saved,
        None => layouts.push(saved),
    }
    let total: usize = layouts
        .iter()
        .map(|l| l.name.len() + l.layout.to_string().len())
        .sum();
    if total > MAX_FILE_BYTES {
        return Err(format!(
            "the saved layouts would take {total} bytes; together they hold at most {MAX_FILE_BYTES}: remove one before saving another"
        ));
    }
    write_json(&path_in(dir), LAYOUTS, &layouts).map_err(|e| {
        format!(
            "the layout could not be saved in {}: {e}",
            path_in(dir).display()
        )
    })?;
    Ok(layouts)
}

// ------------------------------------------------------------------------------------------
// A layout that comes from outside the page (an agent's proposal)
// ------------------------------------------------------------------------------------------

/// How deep the JSON of a layouts file may nest (the page's `MAX_JSON_DEPTH` in `layoutFile.ts`).
pub const MAX_FILE_JSON_DEPTH: usize = 48;
/// The most parts and levels of a workspace tree the page reads (`WORKSPACE_MAX_NODES` and
/// `WORKSPACE_MAX_DEPTH` in `layoutFile.ts`).
pub const WORKSPACE_MAX_NODES: usize = 120;
pub const WORKSPACE_MAX_DEPTH: usize = 10;
/// The newest layout format this desk reads (`LAYOUT_VERSION` in `layouts.ts`).
pub const LAYOUT_VERSION: u64 = 2;

fn utf8_len(value: &Value) -> usize {
    value.to_string().len()
}

/// The nesting of a JSON value as `jsonDepth` counts the brackets of a text: an object or a list
/// is one level more than its deepest member, and `{}` is one level.
fn json_depth(value: &Value) -> usize {
    let mut deepest = 0;
    let mut todo: Vec<(&Value, usize)> = vec![(value, 0)];
    while let Some((value, level)) = todo.pop() {
        match value {
            Value::Object(map) => {
                deepest = deepest.max(level + 1);
                todo.extend(map.values().map(|v| (v, level + 1)));
            }
            Value::Array(items) => {
                deepest = deepest.max(level + 1);
                todo.extend(items.iter().map(|v| (v, level + 1)));
            }
            _ => {}
        }
    }
    deepest
}

/// The reason a layout's name would be refused on an import, `None` when it is fine: the page's
/// `nameProblem` (`layouts.ts`), in its words.
pub fn name_problem(name: &str) -> Option<String> {
    let clean = name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if clean.is_empty() {
        return Some("give the layout a name".into());
    }
    if clean.chars().count() > MAX_NAME_CHARS {
        return Some(format!(
            "a layout's name is at most {MAX_NAME_CHARS} characters"
        ));
    }
    if clean.chars().any(char::is_control) {
        return Some("a layout's name has no control characters".into());
    }
    None
}

/// Whether a stored tree has more parts or levels than the page reads: how `treeSize` and
/// `workspaceReport` (`layoutFile.ts`) look at it, down to the order the tree is walked in, so a
/// tree that is too big in two ways is refused for the same one.
fn workspace_problem(root: &Value) -> Option<String> {
    let (mut nodes, mut depth) = (0usize, 0usize);
    let mut todo: Vec<(&Value, usize)> = vec![(root, 0)];
    while let Some((node, level)) = todo.pop() {
        let Some(map) = node.as_object() else {
            continue;
        };
        nodes += 1;
        depth = depth.max(level);
        if nodes > WORKSPACE_MAX_NODES || level > WORKSPACE_MAX_DEPTH {
            break;
        }
        if map.get("type").and_then(Value::as_str) == Some("split") {
            if let Some(children) = map.get("children").and_then(Value::as_array) {
                todo.extend(children.iter().map(|child| (child, level + 1)));
            }
        }
    }
    if nodes > WORKSPACE_MAX_NODES {
        return Some(format!(
            "its workspace has more than {WORKSPACE_MAX_NODES} parts"
        ));
    }
    if depth > WORKSPACE_MAX_DEPTH {
        return Some(format!(
            "its workspace nests deeper than {WORKSPACE_MAX_DEPTH} levels"
        ));
    }
    None
}

/// Why a layout that comes from outside would be refused as an entry of a layouts file on the
/// page's import (`readImport` and `fileLayout` in `layoutFile.ts`), in the page's words; `Ok`
/// when the page would take it. This is the part of the import that refuses; what the page then
/// leaves out of a layout it takes (a panel of a kind it does not have, script code) it leaves out
/// again when a person applies the layout. `name` is the entry's name: none when the caller makes
/// the name itself. The cases both sides must agree on are `testdata/layout_proposal_cases.json`,
/// which this file's tests and `ui/tests/v123-look-proposals.test.mjs` both run.
pub fn check_import(name: Option<&str>, layout: &Value) -> Result<(), String> {
    // the file the entry would travel in: {"kerf_layouts", "layouts": [{"name", "layout"}]}
    if 3 + json_depth(layout) > MAX_FILE_JSON_DEPTH {
        return Err(format!(
            "this file nests deeper than {MAX_FILE_JSON_DEPTH} levels: it is not a KERF layouts file"
        ));
    }
    if let Some(problem) = name.and_then(name_problem) {
        return Err(problem);
    }
    let Some(map) = layout.as_object() else {
        return Err("it holds no layout object".into());
    };
    let size = utf8_len(layout);
    if size > MAX_LAYOUT_BYTES {
        return Err(format!(
            "this layout is {size} bytes; a layout holds at most {MAX_LAYOUT_BYTES}"
        ));
    }
    let version = map
        .get("v")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && v.fract() == 0.0 && *v >= 1.0);
    let Some(version) = version else {
        return Err("this layout has no version".into());
    };
    if version > LAYOUT_VERSION as f64 {
        let shown = if version < 1e15 {
            format!("{version:.0}")
        } else {
            format!("{version}")
        };
        return Err(format!(
            "this layout was saved by a newer KERF (format {shown}); this one reads format {LAYOUT_VERSION}"
        ));
    }
    if version >= 2.0 {
        if let Some(workspace) = map.get("workspace").and_then(Value::as_object) {
            if let Some(root) = workspace.get("root").filter(|r| !r.is_null()) {
                if let Some(problem) = workspace_problem(root) {
                    return Err(problem);
                }
            }
        }
    }
    Ok(())
}

/// The layout as a person's apply will take it into the page: a layout of a file never brings
/// script code, so the scripts a chart holds are taken out (`fileLayout` does the same with
/// `scripts: "drop"`).
pub fn without_scripts(layout: &Value) -> Value {
    let mut out = layout.clone();
    if let Some(charts) = out.get_mut("charts").and_then(Value::as_object_mut) {
        charts.remove("scripts");
    }
    out
}

/// The panels a version 2 layout puts on screen, by kind, as its workspace names them: what the
/// notice lists before the page has read the layout itself. Plain names only (`a-z`, digits and
/// hyphens, at most 24 characters), in the order of the panels' ids.
pub fn panel_kinds(layout: &Value) -> Vec<String> {
    let Some(panels) = layout
        .get("workspace")
        .and_then(|w| w.get("panels"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let plain = |kind: &str| {
        !kind.is_empty()
            && kind.len() <= 24
            && kind
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    panels
        .values()
        .filter_map(|panel| panel.get("kind").and_then(Value::as_str))
        .filter(|kind| plain(kind))
        .take(40)
        .map(str::to_string)
        .collect()
}

/// Gives the layout `name` the name `to`. Another layout already called `to` is refused: a
/// rename never replaces one.
pub fn rename(dir: &Path, name: &str, to: &str) -> Result<Vec<SavedLayout>, String> {
    let to = to.trim();
    if to.is_empty() || to.chars().count() > MAX_NAME_CHARS || to.chars().any(char::is_control) {
        return Err(format!("a layout's name is 1-{MAX_NAME_CHARS} characters"));
    }
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let (mut layouts, _) = load(dir);
    let Some(at) = layouts
        .iter()
        .position(|l| l.name.eq_ignore_ascii_case(name.trim()))
    else {
        return Err(format!(
            "no layout is called {:?}",
            name.chars().take(MAX_NAME_CHARS).collect::<String>()
        ));
    };
    if layouts
        .iter()
        .enumerate()
        .any(|(i, l)| i != at && l.name.eq_ignore_ascii_case(to))
    {
        return Err(format!("a layout is already called {to:?}"));
    }
    layouts[at].name = to.to_string();
    write_json(&path_in(dir), LAYOUTS, &layouts).map_err(|e| {
        format!(
            "the layout could not be renamed in {}: {e}",
            path_in(dir).display()
        )
    })?;
    Ok(layouts)
}

pub fn remove(dir: &Path, name: &str) -> Result<Vec<SavedLayout>, String> {
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let (mut layouts, _) = load(dir);
    let before = layouts.len();
    layouts.retain(|l| !l.name.eq_ignore_ascii_case(name.trim()));
    if layouts.len() == before {
        return Err(format!(
            "no layout is called {:?}",
            name.chars().take(MAX_NAME_CHARS).collect::<String>()
        ));
    }
    write_json(&path_in(dir), LAYOUTS, &layouts).map_err(|e| {
        format!(
            "the layout could not be removed from {}: {e}",
            path_in(dir).display()
        )
    })?;
    Ok(layouts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn folder() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-layouts-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn layouts_are_saved_replaced_and_removed_by_name() {
        let dir = folder();
        assert_eq!(load(&dir), (Vec::new(), None));
        save(&dir, "Scalping", json!({ "tab": "smart", "charts": 1 }), 10).unwrap();
        save(&dir, "Pairs", json!({ "tab": "pairs" }), 20).unwrap();
        let layouts = save(&dir, "scalping", json!({ "tab": "smart", "charts": 4 }), 30).unwrap();
        assert_eq!(layouts.len(), 2, "the same name, another case, replaces");
        assert_eq!(layouts[0].layout["charts"], 4);
        assert_eq!(layouts[0].saved_ms, 30);
        assert_eq!(load(&dir).0, layouts, "what was saved is read back");
        assert_eq!(remove(&dir, "PAIRS").unwrap().len(), 1);
        assert!(remove(&dir, "Pairs").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_a_layout_may_not_be() {
        let dir = folder();
        assert!(save(&dir, "", json!({}), 1).is_err());
        assert!(save(&dir, &"x".repeat(MAX_NAME_CHARS + 1), json!({}), 1).is_err());
        assert!(save(&dir, "a\nb", json!({}), 1).is_err());
        assert!(save(&dir, "list", json!([1, 2]), 1).is_err());
        let big = json!({ "blob": "x".repeat(MAX_LAYOUT_BYTES) });
        assert!(save(&dir, "big", big, 1).unwrap_err().contains("at most"));
        // no limit on how many: sixty are saved and read back
        for i in 0..60 {
            save(&dir, &format!("l{i}"), json!({ "v": 2, "n": i }), 1).unwrap();
        }
        assert_eq!(load(&dir).0.len(), 60);
        assert!(save(&dir, "l3", json!({ "x": 1 }), 2).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_file_as_a_whole_has_a_ceiling() {
        let dir = folder();
        let fat = json!({ "blob": "x".repeat(MAX_LAYOUT_BYTES - 64) });
        let fits = MAX_FILE_BYTES / MAX_LAYOUT_BYTES;
        let mut refused = None;
        for i in 0..fits + 2 {
            if let Err(error) = save(&dir, &format!("fat{i}"), fat.clone(), 1) {
                refused = Some((i, error));
                break;
            }
        }
        let (at, error) = refused.expect("the ceiling is reached");
        assert!(at >= fits - 1, "refused too early, at {at}");
        assert!(error.contains("remove one"), "{error}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_layout_is_renamed_but_never_onto_another() {
        let dir = folder();
        save(&dir, "Scalping", json!({ "tab": "smart" }), 10).unwrap();
        save(&dir, "Pairs", json!({ "tab": "pairs" }), 20).unwrap();
        let layouts = rename(&dir, "scalping", "Fast hands").unwrap();
        assert_eq!(layouts[0].name, "Fast hands");
        assert_eq!(layouts[0].layout["tab"], "smart");
        assert_eq!(layouts[0].saved_ms, 10, "a rename is not a save");
        assert!(rename(&dir, "Fast hands", "PAIRS")
            .unwrap_err()
            .contains("already called"));
        assert!(rename(&dir, "Gone", "x").unwrap_err().contains("no layout"));
        assert!(rename(&dir, "Pairs", " ").is_err());
        // its own name in another case is a rename
        assert_eq!(rename(&dir, "pairs", "PAIRS").unwrap()[1].name, "PAIRS");
        let _ = std::fs::remove_dir_all(dir);
    }

    fn tree(levels: usize) -> Value {
        let mut node = json!({ "type": "panel", "id": "leaf" });
        for _ in 0..levels {
            node = json!({ "type": "split", "children": [node] });
        }
        node
    }

    /// A layout the fixture names by how it is made (the page's test builds the same ones).
    fn generated(spec: &Value) -> Value {
        let n = spec["n"].as_u64().unwrap_or(0) as usize;
        let levels = spec["levels"].as_u64().unwrap_or(0) as usize;
        match spec["kind"].as_str().unwrap() {
            "blob" => json!({ "v": 1, "blob": "x".repeat(n) }),
            "nest" => {
                let mut deep = json!([]);
                for _ in 1..levels {
                    deep = json!([deep]);
                }
                json!({ "v": 1, "deep": deep })
            }
            "panels" => {
                let panels: Vec<Value> = (0..n)
                    .map(|i| json!({ "type": "panel", "id": format!("p{i}") }))
                    .collect();
                json!({ "v": 2, "workspace": { "root": { "type": "split", "children": panels } } })
            }
            "tree" => json!({ "v": 2, "workspace": { "root": tree(levels) } }),
            "tree-v1" => json!({ "v": 1, "workspace": { "root": tree(levels) } }),
            "wide-and-deep" => {
                let mut children = vec![tree(11)];
                children
                    .extend((0..120).map(|i| json!({ "type": "panel", "id": format!("p{i}") })));
                json!({ "v": 2, "workspace": { "root": { "type": "split", "children": children } } })
            }
            other => panic!("no such generator {other}"),
        }
    }

    /// What the page's import refuses a layout for, and what it takes: the cases the page's own
    /// test runs against `readImport` (`ui/tests/v123-look-proposals.test.mjs`), so the two
    /// cannot drift apart without one of them failing.
    #[test]
    fn a_layout_from_outside_is_refused_for_what_the_page_import_refuses() {
        let cases: Value =
            serde_json::from_str(include_str!("testdata/layout_proposal_cases.json")).unwrap();
        let cases = cases["cases"].as_array().unwrap();
        assert!(cases.len() >= 25);
        for case in cases {
            let id = case["id"].as_str().unwrap();
            let layout = match case.get("layout_gen") {
                Some(spec) => generated(spec),
                None => case["layout"].clone(),
            };
            let name = case["name"].as_str();
            let answer = check_import(name, &layout);
            match case["expect"].as_str().unwrap() {
                "ok" => assert_eq!(answer, Ok(()), "{id}"),
                _ => assert_eq!(
                    answer,
                    Err(case["reason"].as_str().unwrap().to_string()),
                    "{id}"
                ),
            }
        }
    }

    #[test]
    fn a_proposed_layout_is_saved_new_and_never_over_another() {
        let dir = folder();
        save(&dir, "Mine", json!({ "v": 1, "tab": "radar" }), 1).unwrap();
        let err = save_new(&dir, " mine ", json!({ "v": 1 }), 2).unwrap_err();
        assert!(err.contains("already called"), "{err}");
        assert_eq!(load(&dir).0[0].layout["tab"], "radar");
        let all = save_new(&dir, "Theirs", json!({ "v": 2 }), 3).unwrap();
        assert_eq!(all.len(), 2);
        // the same limits as every save
        assert!(save_new(&dir, "", json!({ "v": 1 }), 4).is_err());
        assert!(save_new(&dir, "list", json!([1]), 4).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn script_code_is_taken_out_and_the_panels_are_listed_by_plain_kinds() {
        let layout = json!({
            "v": 2,
            "charts": { "layout": "2", "scripts": [[{ "name": "x" }]] },
            "workspace": { "panels": {
                "a": { "kind": "chart" }, "b": { "kind": "order" },
                "c": { "kind": "<script>" }, "d": { "kind": 5 }, "e": {}
            } }
        });
        let clean = without_scripts(&layout);
        assert!(clean["charts"].get("scripts").is_none());
        assert_eq!(clean["charts"]["layout"], "2");
        assert_eq!(
            layout["charts"]["scripts"][0][0]["name"], "x",
            "the original is not touched"
        );
        assert_eq!(panel_kinds(&layout), ["chart", "order"]);
        assert!(panel_kinds(&json!({ "v": 1 })).is_empty());
    }

    #[test]
    fn a_damaged_file_is_set_aside() {
        let dir = folder();
        std::fs::write(path_in(&dir), "{ not json").unwrap();
        let (layouts, note) = load(&dir);
        assert!(layouts.is_empty());
        assert!(note.unwrap().contains("damaged"));
        assert!(dir.join(format!("{LAYOUTS_FILE}.bad")).exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
