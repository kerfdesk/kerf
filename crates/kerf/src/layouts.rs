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
