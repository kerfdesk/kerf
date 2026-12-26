// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF Script files: one `.kerf` text file per script in `scripts/` next to the config, its first
//! line `// schema_version: 1`. They are plain text on purpose: a script is imported by putting a
//! file there (or picking it in the page) and exported by copying it.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde::Serialize;

pub const SCRIPTS_DIR: &str = "scripts";
pub const EXTENSION: &str = "kerf";
pub const MAX_SCRIPTS: usize = 200;
pub const MAX_NAME_CHARS: usize = 48;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SavedScript {
    pub name: String,
    pub source: String,
    pub saved_ms: u64,
    /// why the file cannot be used, if it cannot (a newer schema, too large)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// One writer at a time.
static WRITING: Mutex<()> = Mutex::new(());

pub fn dir_in(config_dir: &Path) -> PathBuf {
    config_dir.join(SCRIPTS_DIR)
}

/// A script's name: letters, digits, spaces, `-` and `_`; it is the file's name too.
pub fn checked_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    let ok = !name.is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_'))
        && !name.starts_with(' ');
    if !ok {
        return Err(format!(
            "a script's name is 1-{MAX_NAME_CHARS} letters, digits, spaces, - or _"
        ));
    }
    // names that Windows keeps for devices
    let stem = name.to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        return Err(format!("{name} is a name Windows keeps for itself"));
    }
    Ok(name.to_string())
}

fn path_of(config_dir: &Path, name: &str) -> PathBuf {
    dir_in(config_dir).join(format!("{name}.{EXTENSION}"))
}

/// The saved scripts by name.
pub fn list(config_dir: &Path) -> std::io::Result<Vec<SavedScript>> {
    let dir = dir_in(config_dir);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some(EXTENSION) {
            continue;
        }
        let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if checked_name(name).is_err() || out.len() >= MAX_SCRIPTS {
            continue;
        }
        let meta = entry.metadata()?;
        let saved_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        let (source, problem) = if meta.len() as usize > kerf_script::MAX_SOURCE_BYTES + 64 {
            (
                String::new(),
                Some("the file is larger than a script can be".to_string()),
            )
        } else {
            match std::fs::read_to_string(&path) {
                Ok(text) => match kerf_script::from_file(&text) {
                    Ok(source) => (source, None),
                    Err(why) => (String::new(), Some(why)),
                },
                Err(e) => (String::new(), Some(format!("the file cannot be read: {e}"))),
            }
        };
        out.push(SavedScript {
            name: name.to_string(),
            source,
            saved_ms,
            problem,
        });
    }
    out.sort_by_key(|s| s.name.to_lowercase());
    Ok(out)
}

/// Saves `source` as `name`, replacing the script of that name.
pub fn save(config_dir: &Path, name: &str, source: &str) -> Result<Vec<SavedScript>, String> {
    let name = checked_name(name)?;
    if source.len() > kerf_script::MAX_SOURCE_BYTES {
        return Err(format!(
            "a script is at most {} KiB",
            kerf_script::MAX_SOURCE_BYTES / 1024
        ));
    }
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let existing = list(config_dir).map_err(|e| e.to_string())?;
    let replaces = existing.iter().any(|s| s.name.eq_ignore_ascii_case(&name));
    if !replaces && existing.len() >= MAX_SCRIPTS {
        return Err(format!("at most {MAX_SCRIPTS} scripts are kept"));
    }
    // the same name in another letter case is the same file on Windows: replace it
    for s in existing
        .iter()
        .filter(|s| s.name.eq_ignore_ascii_case(&name) && s.name != name)
    {
        let _ = std::fs::remove_file(path_of(config_dir, &s.name));
    }
    std::fs::create_dir_all(dir_in(config_dir)).map_err(|e| e.to_string())?;
    let text = kerf_script::to_file(source);
    crate::config::write_atomically(&path_of(config_dir, &name), text.as_bytes(), false)
        .map_err(|e| format!("the script could not be saved: {e}"))?;
    list(config_dir).map_err(|e| e.to_string())
}

pub fn remove(config_dir: &Path, name: &str) -> Result<Vec<SavedScript>, String> {
    let name = checked_name(name)?;
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    match std::fs::remove_file(path_of(config_dir, &name)) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("there is no script {name}"))
        }
        Err(e) => return Err(format!("the script could not be removed: {e}")),
    }
    list(config_dir).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-scripts-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn scripts_are_files_with_the_schema_line() {
        let dir = temp_dir();
        assert!(list(&dir).unwrap().is_empty());
        let saved = save(
            &dir,
            "My RSI",
            "let r = rsi(close, 14)\nplot_line(\"r\", r)",
        )
        .unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(
            saved[0].source,
            "let r = rsi(close, 14)\nplot_line(\"r\", r)"
        );
        let text = std::fs::read_to_string(dir.join("scripts").join("My RSI.kerf")).unwrap();
        assert!(text.starts_with("// schema_version: 1\n"));
        // the same name in another case replaces it
        let saved = save(&dir, "my rsi", "plot_line(\"a\", close)").unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name, "my rsi");
        // a file put there by hand is listed; one of a newer schema says why it is not usable
        std::fs::write(
            dir.join("scripts").join("hand.kerf"),
            "plot_line(\"h\", high)",
        )
        .unwrap();
        std::fs::write(
            dir.join("scripts").join("future.kerf"),
            "// schema_version: 9\nplot_line(\"f\", 1)",
        )
        .unwrap();
        std::fs::write(dir.join("scripts").join("notes.txt"), "not a script").unwrap();
        let all = list(&dir).unwrap();
        let names: Vec<&str> = all.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["future", "hand", "my rsi"]);
        assert!(all[0].problem.as_deref().unwrap().contains("schema 9"));
        assert_eq!(all[1].source, "plot_line(\"h\", high)");
        let left = remove(&dir, "hand").unwrap();
        assert_eq!(left.len(), 2);
        assert!(remove(&dir, "hand").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn names_stay_inside_the_folder() {
        for bad in [
            "", " ", "../x", "a/b", "a\\b", "x.kerf", "CON", "com1", "a:b", "\u{1}",
        ] {
            assert!(checked_name(bad).is_err(), "{bad:?}");
        }
        for good in ["RSI", "ema cross 2", "my_script-1"] {
            assert_eq!(checked_name(good).unwrap(), good);
        }
        let long = "x".repeat(MAX_NAME_CHARS + 1);
        assert!(checked_name(&long).is_err());
    }
}
