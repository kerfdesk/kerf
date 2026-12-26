// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the page keeps across restarts and shares between its windows: the hotkeys, the chart's
//! own switches, how Setup is shown, the workspace. Each lives in a named section of
//! `kerf-prefs.json` next to the config. The desk stores a section as the page sends it, without
//! reading it, within the limits below; the page puts its own version number (`v`) in each.

use crate::schema::{read_json, write_json, Loaded};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

pub const PREFS_FILE: &str = "kerf-prefs.json";
/// The version of the file's format.
pub const PREFS: u32 = 1;
pub const MAX_SECTIONS: usize = 32;
pub const MAX_NAME_CHARS: usize = 32;
/// The largest section, as JSON text.
pub const MAX_SECTION_BYTES: usize = 64 * 1024;

/// One writer at a time: two saves at once must not both read the old file.
static WRITING: Mutex<()> = Mutex::new(());

pub fn path_in(dir: &Path) -> PathBuf {
    dir.join(PREFS_FILE)
}

/// The sections by name. A damaged file is set aside and `note` says so.
pub fn load(dir: &Path) -> (Map<String, Value>, Option<String>) {
    match read_json::<Map<String, Value>>(&path_in(dir), PREFS, |_, data| Ok(data)) {
        Loaded::Missing => (Map::new(), None),
        Loaded::Read(sections) => (sections, None),
        Loaded::SetAside(why) => (Map::new(), Some(why)),
    }
}

/// What `GET /api/prefs` answers and the `prefs` push carries.
pub fn view(sections: &Map<String, Value>) -> Value {
    json!({ "schema_version": PREFS, "sections": sections })
}

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_CHARS
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// Stores `value` as the section `name`, replacing what it held.
pub fn save(dir: &Path, name: &str, value: Value) -> Result<Map<String, Value>, String> {
    if !name_ok(name) {
        return Err(format!(
            "a section's name is 1-{MAX_NAME_CHARS} characters of a-z, 0-9, _ and -"
        ));
    }
    if !value.is_object() {
        return Err("a section is a JSON object".into());
    }
    let size = value.to_string().len();
    if size > MAX_SECTION_BYTES {
        return Err(format!(
            "this section is {size} bytes; a section holds at most {MAX_SECTION_BYTES}"
        ));
    }
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let (mut sections, _) = load(dir);
    if !sections.contains_key(name) && sections.len() >= MAX_SECTIONS {
        return Err(format!("at most {MAX_SECTIONS} sections"));
    }
    sections.insert(name.to_string(), value);
    write_json(&path_in(dir), PREFS, &sections).map_err(|e| {
        format!(
            "the settings could not be saved in {}: {e}",
            path_in(dir).display()
        )
    })?;
    Ok(sections)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-prefs-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sections_are_saved_replaced_and_read_back_with_the_file_version() {
        let dir = folder();
        assert_eq!(load(&dir), (Map::new(), None));
        save(&dir, "hotkeys", json!({ "v": 1, "buy": "Shift+B" })).unwrap();
        save(&dir, "chart", json!({ "v": 1, "lock": true })).unwrap();
        let sections = save(&dir, "hotkeys", json!({ "v": 1, "buy": "Alt+B" })).unwrap();
        assert_eq!(sections.len(), 2);
        assert_eq!(sections["hotkeys"]["buy"], "Alt+B");
        assert_eq!(load(&dir).0, sections, "what was saved is read back");
        let file: Value =
            serde_json::from_str(&std::fs::read_to_string(path_in(&dir)).unwrap()).unwrap();
        assert_eq!(file["schema_version"], PREFS);
        assert_eq!(file["data"]["chart"]["lock"], true);
        assert_eq!(view(&sections)["schema_version"], PREFS);
        assert_eq!(view(&sections)["sections"]["chart"]["v"], 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_a_section_may_not_be() {
        let dir = folder();
        for name in [
            "",
            "Hotkeys",
            "hot keys",
            "\u{43a}\u{43b}\u{44e}\u{447}\u{438}",
            &"x".repeat(MAX_NAME_CHARS + 1),
        ] {
            assert!(
                save(&dir, name, json!({})).unwrap_err().contains("name"),
                "{name:?}"
            );
        }
        assert!(save(&dir, "list", json!([1, 2]))
            .unwrap_err()
            .contains("JSON object"));
        let big = json!({ "blob": "x".repeat(MAX_SECTION_BYTES) });
        assert!(save(&dir, "big", big).unwrap_err().contains("at most"));
        for i in 0..MAX_SECTIONS {
            save(&dir, &format!("s{i}"), json!({ "v": 1 })).unwrap();
        }
        assert!(save(&dir, "one-more", json!({}))
            .unwrap_err()
            .contains("at most 32 sections"));
        // replacing an existing one is still allowed when full
        assert!(save(&dir, "s3", json!({ "v": 2 })).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_damaged_file_is_set_aside_and_the_desk_starts_without_it() {
        let dir = folder();
        std::fs::write(path_in(&dir), "{ not json").unwrap();
        let (sections, note) = load(&dir);
        assert!(sections.is_empty());
        assert!(note.unwrap().contains("damaged"));
        assert!(dir.join(format!("{PREFS_FILE}.bad")).exists());
        // a file from a newer KERF is not interpreted either
        std::fs::write(
            path_in(&dir),
            r#"{"schema_version": 99, "data": {"chart": {"v": 9}}}"#,
        )
        .unwrap();
        let (sections, note) = load(&dir);
        assert!(sections.is_empty());
        assert!(note.is_some());
        let _ = std::fs::remove_dir_all(dir);
    }
}
